// Read-only read_diagrams backend (docs/architecture/modules/lattice/README.md, d2a-flora-design, Eternity a0 C1/C2/C3/C4/C6).
// Fast path (<50 ms): reads cached diagram-snapshots/<projectId>.json.
// Live path (non-HEAD ref or check): public HTTPS or uid-1001 credential-free git bundle -> uid-1000 detached process-group wrapper inside bellteam-seat-exec.
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, rename, rm, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { READ_DIAGRAMS_SCHEMA, validDiagramRepo } from '../lattice-protocol.mjs'
import { ownerOfRepo } from './code-chart.mjs'
import { DIAGRAMS_BIN, createBundle, readSnapshot, sweepBundles } from './diagram-snapshot.mjs'

const SEAT_EXEC = '/usr/local/libexec/bellteam-seat-exec'
const RUN_MS = 180_000
const OUTPUT_MAX = 2 * 1024 * 1024
const covers = (entry, file) => file === entry.replace(/\/$/u, '') || file.startsWith(entry.endsWith('/') ? entry : `${entry}/`)

/** Longest-prefix ownership matching identical to diagrams/lib/model.mjs#ownerIn. A tie belongs to nobody. */
export function ownerIn(units, file) {
  let best = -1, owners = []
  for (const { id, source } of units) for (const entry of source ?? []) if (covers(entry, file)) {
    const weight = entry.replace(/\/$/u, '').length
    if (weight > best) { best = weight; owners = [id] } else if (weight === best && !owners.includes(id)) owners.push(id)
  }
  return owners.length === 1 ? owners[0] : null
}

const refusal = (code, message) => ({ schema: READ_DIAGRAMS_SCHEMA, ok: false, error: { code, message } })

const machineFileMap = snapshot => new Map((snapshot.model?.machines ?? []).map(m => [m.id, m.file ?? null]))

function formatModuleSummary(snapshot, mod, machineFiles) {
  const findingCount = (snapshot.findings ?? []).filter(f => Array.isArray(f.modules) && f.modules.includes(mod.id)).length
  return {
    id: mod.id,
    botId: mod.botId ?? '',
    file: mod.file ?? '',
    moved: mod.moved === true,
    functionView: mod.functionView ?? '',
    flows: (mod.flows ?? []).map(f => ({ view: f.view, anchors: f.anchors ?? [] })),
    machines: (mod.machines ?? []).map(id => ({ id, file: machineFiles.get(id) ?? null })),
    neighbours: mod.neighbours ?? [],
    findingCount,
  }
}

export function formatFromSnapshot(snapshot, params, { source = 'snapshot', extra = {} } = {}) {
  const machineFiles = machineFileMap(snapshot)
  const base = { schema: READ_DIAGRAMS_SCHEMA, ok: true, source, repository: snapshot.repository, commit: snapshot.commit, ...extra }
  if (params.action === 'summary') {
    const wanted = params.modules?.length ? new Set(params.modules) : null
    const modules = (snapshot.modules ?? []).filter(m => !wanted || wanted.has(m.id)).map(m => formatModuleSummary(snapshot, m, machineFiles))
    const ids = new Set(modules.map(m => m.id))
    const findings = (snapshot.findings ?? []).filter(f => !wanted || (f.modules ?? []).some(id => ids.has(id)))
    return { ...base, previousCommit: snapshot.previous_commit ?? null, modules, findings }
  }
  if (params.action === 'show') {
    const mermaid = snapshot.mermaid ?? {}
    let ids = []
    if (params.views?.length) ids = params.views
    else if (params.modules?.length) {
      const wanted = new Set(params.modules)
      for (const mod of snapshot.modules ?? []) {
        if (!wanted.has(mod.id)) continue
        if (mod.functionView) ids.push(mod.functionView)
        for (const f of mod.flows ?? []) if (f.view) ids.push(f.view)
        for (const m of mod.machines ?? []) ids.push(m)
      }
      ids = [...new Set(ids)]
    } else ids = Object.keys(mermaid)
    const views = ids.filter(id => Object.hasOwn(mermaid, id)).map(id => ({
      id,
      kind: machineFiles.has(id) ? 'machine' : 'view',
      ...(machineFiles.has(id) ? { file: machineFiles.get(id) } : {}),
      mermaid: mermaid[id],
    }))
    return { ...base, views }
  }
  // action === 'file'
  const path = params.path ?? ''
  const units = (snapshot.model?.modules ?? []).map(m => ({ id: m.id, source: [...(m.source ?? []), `docs/architecture/modules/${m.id}/`] }))
  const moduleId = ownerIn(units, path)
  const mod = moduleId ? (snapshot.modules ?? []).find(m => m.id === moduleId) ?? null : null
  const machines = (mod?.machines ?? []).map(id => ({ id, file: machineFiles.get(id) ?? null, mermaid: snapshot.mermaid?.[id] ?? null }))
  const findings = moduleId ? (snapshot.findings ?? []).filter(f => (f.modules ?? []).includes(moduleId)) : []
  return {
    ...base,
    path,
    module: moduleId,
    botId: mod?.botId ?? '',
    file: mod?.file ?? null,
    functionView: mod?.functionView ?? null,
    flows: (mod?.flows ?? []).map(f => ({ view: f.view, anchors: f.anchors ?? [] })),
    machines,
    neighbours: mod?.neighbours ?? [],
    findings,
  }
}

// C3: runs inside bellteam-seat-exec as uid 1000 so it owns the detached process group and can kill -child.pid on SIGTERM/SIGHUP/stdin EOF.
export const SEAT_GROUP_WRAPPER = `
const { spawn } = require('node:child_process');
const child = spawn('/bin/sh', ['-c', process.argv[1], 'bellteam-seat', ...process.argv.slice(2)], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
let stopping = false;
function killGroup(sig) { try { if (child.pid) process.kill(-child.pid, sig); } catch {} }
function stop(sig) {
  if (stopping) return;
  stopping = true;
  killGroup(sig || 'SIGTERM');
  setTimeout(() => killGroup('SIGKILL'), 250).unref();
}
for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(sig, () => stop(sig));
process.stdin.resume();
process.stdin.on('end', () => stop('SIGTERM'));
process.stdin.on('error', () => stop('SIGTERM'));
child.on('error', () => process.exit(127));
child.on('close', (code, signal) => process.exit(code ?? (signal ? 128 : 1)));
`

// C2: fetch +refs/remotes/origin/*:refs/remotes/origin/* when bundle is given, resolve commits with --end-of-options <candidate>^{commit}.
const GIT_SCRIPT = `set -eu
umask 022
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
TOOL="$1"
WORK="$2"
URL="$3"
BASE_REF="$4"
HEAD_REF="$5"
ACTION="$6"
ALL_FLAG="$7"
MODULE_ID="$8"
BUNDLE="\${9:-}"
mkdir -p "$WORK"
# git does not fsync refs or the checkout: a repo last used before this boot may hold zero-byte files.
BOOT="$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)"
[ "$(cat "$WORK/boot" 2>/dev/null || true)" = "$BOOT" ] || rm -rf "$WORK/repo"
echo "$BOOT" > "$WORK/boot"
if [ -n "$BUNDLE" ]; then
  if [ ! -d "$WORK/repo/.git" ]; then
    git init -q "$WORK/repo"
    git -C "$WORK/repo" remote add origin "$URL"
  else
    git -C "$WORK/repo" remote set-url origin "$URL"
  fi
  cd "$WORK/repo"
  git fetch -q "$BUNDLE" "+refs/remotes/origin/*:refs/remotes/origin/*"
else
  [ -d "$WORK/repo/.git" ] || git clone -q "$URL" "$WORK/repo"
  cd "$WORK/repo"
  git remote set-url origin "$URL"
  git fetch -q origin "+refs/heads/*:refs/remotes/origin/*"
fi
resolve_commit() {
  cand="$1"
  if git rev-parse --verify --end-of-options "refs/remotes/origin/$cand^{commit}" >/dev/null 2>&1; then
    git rev-parse --verify --end-of-options "refs/remotes/origin/$cand^{commit}"
  else
    git rev-parse --verify --end-of-options "$cand^{commit}"
  fi
}
BASE_COMMIT="$(resolve_commit "$BASE_REF")"
HEAD_COMMIT="$(resolve_commit "$HEAD_REF")"
MERGE_BASE="$(git merge-base "$BASE_COMMIT" "$HEAD_COMMIT" 2>/dev/null || echo "$BASE_COMMIT")"
git checkout -q -f --detach "$HEAD_COMMIT"
git clean -q -f -d -x
echo "__RD_META__=$BASE_COMMIT $HEAD_COMMIT $MERGE_BASE"
if [ "$ACTION" = "check" ]; then
  set +e
  if [ "$ALL_FLAG" = "1" ]; then
    if [ -n "$MODULE_ID" ]; then
      "$TOOL" check --all --module "$MODULE_ID" 2>&1
    else
      "$TOOL" check --all 2>&1
    fi
  else
    "$TOOL" check --base "$MERGE_BASE" 2>&1
  fi
  EXIT_CODE=$?
  set -e
  echo "__RD_EXIT__=$EXIT_CODE"
  exit 0
fi
rm -f "$WORK/read-snapshot.json"
"$TOOL" snapshot --out "$WORK/read-snapshot.json" >/dev/null 2>&1
echo "__RD_EXIT__=0"
`

function runAsSeatGroup(args, { spawnImpl = spawn, limitMs = RUN_MS, signal } = {}) {
  return new Promise(resolve => {
    const child = spawnImpl('sudo', ['-n', '--', SEAT_EXEC, '--', process.execPath, '-e', SEAT_GROUP_WRAPPER, GIT_SCRIPT, ...args],
      { env: { PATH: '/usr/local/bin:/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', err = '', truncated = false, timedOut = false, aborted = false, finished = false
    const append = (chunk, isOut) => {
      const text = chunk.toString('utf8')
      if (isOut) {
        if (out.length < OUTPUT_MAX) out += text.slice(0, OUTPUT_MAX - out.length)
        if (out.length >= OUTPUT_MAX) truncated = true
      } else err = (err + text).slice(-2000)
    }
    child.stdout?.on('data', chunk => append(chunk, true))
    child.stderr?.on('data', chunk => append(chunk, false))
    const terminate = () => {
      try { child.stdin?.end() } catch {}
      try { child.kill('SIGTERM') } catch {}
    }
    const timer = setTimeout(() => { timedOut = true; terminate() }, limitMs)
    const onAbort = () => { aborted = true; terminate() }
    signal?.addEventListener('abort', onAbort, { once: true })
    const done = code => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout: out, stderr: err, truncated, timedOut, aborted })
    }
    child.once('error', () => done(null))
    child.once('close', code => done(code))
  })
}

function parseMeta(stdout) {
  const lines = stdout.split('\n')
  let baseCommit = '', headCommit = '', mergeBaseCommit = '', exitCode = 2
  const body = []
  for (const line of lines) {
    if (line.startsWith('__RD_META__=')) {
      const parts = line.slice('__RD_META__='.length).trim().split(' ')
      ;[baseCommit = '', headCommit = '', mergeBaseCommit = ''] = parts
    } else if (line.startsWith('__RD_EXIT__=')) {
      const n = Number.parseInt(line.slice('__RD_EXIT__='.length).trim(), 10)
      if (Number.isInteger(n)) exitCode = n
    } else body.push(line)
  }
  return { baseCommit, headCommit, mergeBaseCommit, exitCode, output: body.join('\n').trim() }
}

const parseAllowedOwners = raw => new Set(String(raw ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean))

export function isRepoAdmitted(repo, { codeCharts, diagramGate, allowedOwners = new Set() }) {
  if (!validDiagramRepo(repo)) return false
  const lower = repo.toLowerCase()
  if (codeCharts?.ids?.().some(id => codeCharts.repoOf(id)?.toLowerCase() === lower)) return true
  if (diagramGate?.config?.().repos?.some(item => item.toLowerCase() === lower)) return true
  const owner = ownerOfRepo(repo)
  return Boolean(owner && allowedOwners.has(owner))
}

export function createReadDiagrams({ cli, codeCharts, diagramGate, root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam',
  stateDir = join(root, 'state', 'lattice-module'), tool = DIAGRAMS_BIN, run = runAsSeatGroup, bundle = createBundle,
  allowedOwners = parseAllowedOwners(process.env.BELLTEAM_DIAGRAM_ALLOWED_OWNERS), log = () => {}, tip = null }) {
  const snapshotsDir = join(stateDir, 'diagram-snapshots')
  const bundlesDir = join(root, 'state', 'diagram-bundles')
  const storesDir = join(stateDir, 'diagram-stores')
  const locks = new Map()
  const withRepoLock = (key, fn) => {
    const next = (locks.get(key) ?? Promise.resolve()).then(fn, fn)
    locks.set(key, next.then(() => { if (locks.get(key) === next) locks.delete(key) }, () => { if (locks.get(key) === next) locks.delete(key) }))
    return next
  }
  const findChartForRepo = repo => {
    const lower = repo.toLowerCase()
    return codeCharts?.ids?.().find(id => codeCharts.repoOf(id)?.toLowerCase() === lower) ?? null
  }
  const workDirOf = repo => {
    const [owner, name] = repo.split('/')
    return join(root, 'shared', 'tools', 'diagrams-read', `${owner}__${name}`)
  }

  async function fetchStore(repository, tokens) {
    const listed = diagramGate?.config?.().repos ?? []
    const repos = listed.some(item => item.toLowerCase() === repository.toLowerCase()) ? listed : [...listed, repository]
    const extraEnv = { LATTICE_DIAGRAM_STORES: storesDir, LATTICE_DIAGRAM_REPOS: repos.join(',') }
    const first = await cli.fetchDiagrams(repository, 120, null, extraEnv)
    if (first.code !== 'DIAGRAM_REPO_AUTH_FAILED') return first
    const token = tokens instanceof Map ? tokens.get(ownerOfRepo(repository)) ?? null : null
    if (token === null) return first
    return cli.fetchDiagrams(repository, 120, token, extraEnv)
  }

  // The branch tip after a fetch of the store; null when it cannot be told.
  async function storeTip(repository, branch, tokens) {
    if ((await fetchStore(repository, tokens)).exitCode !== 0) return null
    const store = diagramGate?.store ? diagramGate.store(repository) : join(storesDir, `${repository.toLowerCase()}.git`)
    return new Promise(resolve => execFile('git', ['-C', store, 'rev-parse', '--verify', '-q', '--end-of-options', `refs/remotes/origin/${branch}^{commit}`],
      { env: { PATH: '/usr/local/bin:/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, timeout: 10_000 }, (error, stdout) => resolve(error ? null : stdout.trim())))
  }

  return {
    resolveRepo(params) {
      if (params.project) {
        const repo = codeCharts?.repoOf?.(params.project)
        return repo ? { repo, projectId: params.project } : { error: refusal('DIAGRAM_CHART_UNBOUND', `Chart "${params.project}" has no bound GitHub repository.`) }
      }
      if (!isRepoAdmitted(params.repo, { codeCharts, diagramGate, allowedOwners })) {
        return { error: refusal('DIAGRAM_REPO_NOT_ALLOWED', `Repository "${params.repo}" is not admitted by codeCharts, diagram-gate, or BELLTEAM_DIAGRAM_ALLOWED_OWNERS.`) }
      }
      return { repo: params.repo, projectId: findChartForRepo(params.repo) }
    },
    async read(params, { tokens = null, signal } = {}) {
      if (params.action === 'file' && !params.path) return refusal('DIAGRAM_PATH_INVALID', 'action "file" requires path.')
      const resolved = this.resolveRepo(params)
      if (resolved.error) return resolved.error
      const { repo, projectId } = resolved
      const boundEntry = projectId ? codeCharts?.get?.(projectId) : null
      const defaultBranch = boundEntry?.branch ?? 'main'
      const url = boundEntry?.url ?? `https://github.com/${repo}.git`

      // Fast path (<50 ms) from cached diagram-snapshots/<projectId>.json.
      if (['summary', 'show', 'file'].includes(params.action) && projectId) {
        const snapPath = join(snapshotsDir, `${projectId}.json`)
        const cached = await readSnapshot(snapPath, repo)
        // Nothing builds on a timer, so without `ref` the cache serves only while it is the branch tip.
        const wanted = cached && (params.ref ?? await (tip ?? storeTip)(repo, defaultBranch, tokens))
        if (cached && wanted?.toLowerCase() === cached.value.commit.toLowerCase()) {
          return formatFromSnapshot(cached.value, params, { source: 'snapshot' })
        }
      }

      if (!existsSync(tool)) return refusal('DIAGRAM_UNAVAILABLE', `${tool} is not installed on this server.`)
      const baseRef = params.baseRef ?? defaultBranch
      const headRef = params.ref ?? defaultBranch
      const [owner, name] = repo.split('/')
      const key = `${owner.toLowerCase()}__${name.toLowerCase()}`
      const workDir = workDirOf(repo)

      return withRepoLock(key, async () => {
        const baseArgs = [tool, workDir, url, baseRef, headRef, params.action, params.all ? '1' : '0', params.module ?? '']
        // Try anonymous public HTTPS first; fall back to uid-1001 credential-free bundle on auth failure.
        let result = await run(baseArgs, { signal }), commits = null
        if (result.aborted) return refusal('DIAGRAM_TIMEOUT', 'read_diagrams cancelled.')
        if (result.timedOut) return refusal('DIAGRAM_TIMEOUT', 'read_diagrams exceeded 180 s limit.')
        if (result.code !== 0) {
          const fetched = await fetchStore(repo, tokens)
          if (fetched.exitCode !== 0) {
            log(`lattice-read-diagrams ${repo} fetch ${fetched.exitCode}`)
            return refusal(fetched.code === 'DIAGRAM_REPO_AUTH_FAILED' ? 'DIAGRAM_AUTH_FAILED' : 'DIAGRAM_UNAVAILABLE', `Failed to fetch ${repo}.`)
          }
          const storePath = diagramGate?.store ? diagramGate.store(repo) : join(storesDir, `${repo.toLowerCase()}.git`)
          await mkdir(bundlesDir, { recursive: true, mode: 0o711 })
          await chmod(bundlesDir, 0o711)
          await sweepBundles(bundlesDir)
          await rmdir(join(stateDir, 'diagram-bundles')).catch(() => {})
          // C2: unique per-call bundle filename so concurrent reads of different refs never collide.
          const nonce = randomBytes(6).toString('hex')
          const bundleTmp = join(bundlesDir, `read-${key}.${process.pid}.${nonce}.bundle.tmp`)
          const bundlePath = join(bundlesDir, `read-${key}.${process.pid}.${nonce}.bundle`)
          try {
            // Only the two trees the action reads, small files only: history and media of a large repository do not fit the limit.
            const created = await bundle(storePath, headRef, bundleTmp, { base: baseRef, signal })
            if (signal?.aborted) return refusal('DIAGRAM_TIMEOUT', 'read_diagrams cancelled.')
            if (created.missing !== undefined) return refusal('DIAGRAM_UNAVAILABLE', `${repo} has no commit ${created.missing}.`)
            if (created.code !== 0) {
              log(`lattice-read-diagrams ${repo} bundle ${created.code}`)
              return refusal('DIAGRAM_UNAVAILABLE', `Failed to bundle ${repo}.`)
            }
            await chmod(bundleTmp, 0o644)
            await rename(bundleTmp, bundlePath)
            commits = created.commits
            result = await run([tool, workDir, url, 'rd-base', 'rd-head', ...baseArgs.slice(5), bundlePath], { signal })
          } finally {
            await rm(bundleTmp, { force: true }).catch(() => {})
            await rm(bundlePath, { force: true }).catch(() => {})
          }
        }
        if (result.aborted) return refusal('DIAGRAM_TIMEOUT', 'read_diagrams cancelled.')
        if (result.timedOut) return refusal('DIAGRAM_TIMEOUT', 'read_diagrams exceeded 180 s limit.')
        if (result.code !== 0) {
          log(`lattice-read-diagrams ${repo} run ${result.code}`)
          return refusal('DIAGRAM_UNAVAILABLE', `diagrams ${params.action} failed for ${repo}.`)
        }
        const meta = parseMeta(result.stdout)
        if (commits) {
          for (const key of ['mergeBase', 'head']) meta.output = meta.output.replaceAll(commits.made[key], commits[key]).replaceAll(commits.made[key].slice(0, 9), commits[key].slice(0, 9))
          Object.assign(meta, { baseCommit: commits.base, headCommit: commits.head, mergeBaseCommit: commits.mergeBase })
        }
        if (params.action === 'check') {
          return {
            schema: READ_DIAGRAMS_SCHEMA,
            ok: true,
            source: 'git',
            repository: repo,
            baseCommit: meta.baseCommit,
            headCommit: meta.headCommit,
            mergeBaseCommit: meta.mergeBaseCommit,
            exitCode: meta.exitCode,
            output: meta.output,
            ...(result.truncated ? { truncated: true } : {}),
          }
        }
        // C2: non-HEAD summary/show/file passes diagrams snapshot output through the exact same formatter as the fast path.
        const built = await readSnapshot(join(workDir, 'read-snapshot.json'), repo)
        if (!built) return refusal('DIAGRAM_UNAVAILABLE', `Repository ${repo} has no .c4 diagrams at ${headRef}.`)
        return formatFromSnapshot(commits ? { ...built.value, commit: commits.head } : built.value, params, {
          source: 'git',
          extra: {
            baseCommit: meta.baseCommit,
            headCommit: meta.headCommit,
            mergeBaseCommit: meta.mergeBaseCommit,
            exitCode: 0,
            output: '',
          },
        })
      })
    },
  }
}
