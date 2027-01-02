// lattice/README.md "Diagram snapshot": one diagrams.snapshot.v1 per bound chart's main commit.
// The seat user (uid 1000) executes /usr/local/bin/diagrams (zero tokens in uid 1000); for private repos,
// server uid 1001 fetches into the bare store and exports a credential-free git bundle.
import { spawn } from 'node:child_process'
import { constants, existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, open, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createRunner } from '../diagrams/runner.mjs'
import { LATTICE_PROJECT_ID } from '../lattice-protocol.mjs'
import { ownerOfRepo, repoSlugOf } from './code-chart.mjs'
import machine from './diagram-snapshot.machine.json' with { type: 'json' }
import { SEAT_GROUP_WRAPPER } from './read-diagrams.mjs'

export const SNAPSHOT_SCHEMA = 'diagrams.snapshot.v1'
export const DIAGRAMS_BIN = '/usr/local/bin/diagrams'
const DUE_MS = 120000, RUN_MS = 600000, MAX_BYTES = 16 * 1024 * 1024, MESSAGE_MAX = 4000
const SEAT_EXEC = '/usr/local/libexec/bellteam-seat-exec'
// $1 = diagrams binary, $2 = work directory, $3 = clean HTTPS repo URL, $4 = branch, $5 = optional read-only git bundle path.
// Do NOT remove $2/snapshot.json before running diagrams snapshot (it reads --out for previous_commit/new_findings).
const SCRIPT = `set -eu
umask 022
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
mkdir -p "$2"
[ -f "$2/README.md" ] || echo 'Work directory of the BellTeam diagram snapshot (module lattice, owner Flora). A cache: safe to delete.' > "$2/README.md"
if [ -n "\${5:-}" ]; then
  if [ ! -d "$2/repo/.git" ]; then
    git init -q "$2/repo"
    git -C "$2/repo" remote add origin "$3"
  else
    git -C "$2/repo" remote set-url origin "$3"
  fi
  cd "$2/repo"
  tip="$(git bundle list-heads "$5" | cut -d' ' -f1)"
  grep -qx "$tip" .git/shallow 2>/dev/null || echo "$tip" >> .git/shallow
  git fetch -q "$5" refs/heads/tip
else
  [ -d "$2/repo/.git" ] || git clone -q --branch "$4" "$3" "$2/repo"
  cd "$2/repo"
  git remote set-url origin "$3"
  git fetch -q origin "$4"
fi
git checkout -q -f --detach FETCH_HEAD
git clean -q -f -d -x
HEAD="$(git rev-parse HEAD)"
grep -q "\\"commit\\": *\\"$HEAD\\"" "$2/snapshot.json" 2>/dev/null || "$1" snapshot --out "$2/snapshot.json"
if [ -f "$2/snapshot.json" ] && ! grep -q "\\"commit\\": *\\"$HEAD\\"" "$2/snapshot.json" 2>/dev/null; then
  rm -f "$2/snapshot.json"
fi
echo "HEAD=$HEAD"
`

// Resolves {code, stdout, stderr}; code null = it could not start or was stopped at the limit/abort.
// Runs inside SEAT_GROUP_WRAPPER with piped stdin so aborting or timing out reaps the detached seat process group via stdin EOF.
function runAsSeat(args, { spawnImpl = spawn, limitMs = RUN_MS, signal } = {}) {
  if (signal?.aborted) return Promise.resolve({ code: null, stdout: '', stderr: '' })
  return new Promise(resolve => {
    const child = spawnImpl('sudo', ['-n', '--', SEAT_EXEC, '--', process.execPath, '-e', SEAT_GROUP_WRAPPER, SCRIPT, ...args],
      { env: { PATH: '/usr/local/bin:/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', finished = false
    child.stdout?.on('data', chunk => { stdout = (stdout + chunk).slice(-500) })
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-500) })
    const terminate = () => {
      try { child.stdin?.end() } catch {}
      try { child.kill('SIGTERM') } catch {}
    }
    const timer = setTimeout(terminate, limitMs)
    const onAbort = () => terminate()
    signal?.addEventListener('abort', onAbort, { once: true })
    const done = code => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr })
    }
    child.once('error', () => done(null))
    child.once('close', code => done(code))
  })
}

// Tip commit only: a full-history bundle of a multi-GB repo outlasts the limit. The bundle comes from a depth-1 clone (no prerequisites);
// the seat script marks that tip shallow before it fetches the bundle, so the missing parents are not demanded.
export function createBundle(storePath, ref, outPath, { spawnImpl = spawn, limitMs = 60000, signal } = {}) {
  if (signal?.aborted) return Promise.resolve({ code: null, stderr: '' })
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  const shallow = `${outPath}.shallow`
  let stderr = '', stopped = false, current = null
  const stop = () => { stopped = true; current?.kill('SIGTERM') }
  const timer = setTimeout(stop, limitMs)
  signal?.addEventListener('abort', stop, { once: true })
  const git = args => new Promise(resolve => {
    if (stopped) return resolve(null)
    current = spawnImpl('git', args, { env, stdio: ['ignore', 'ignore', 'pipe'] })
    current.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-500) })
    current.once('error', () => resolve(null))
    current.once('close', code => resolve(code))
  })
  return (async () => {
    try {
      let code = await git(['init', '-q', '--bare', shallow])
      if (code === 0) code = await git(['-C', shallow, 'fetch', '-q', '--depth=1', `file://${storePath}`, `${ref}:refs/heads/tip`])
      if (code === 0) code = await git(['-C', shallow, 'bundle', 'create', outPath, 'refs/heads/tip'])
      return { code, stderr }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      await rm(shallow, { recursive: true, force: true }).catch(() => {})
    }
  })()
}

const headOf = stdout => {
  const match = /^HEAD=([0-9a-f]{40})$/mu.exec(stdout ?? '')
  return match ? match[1] : null
}

const text = value => typeof value === 'string'
// The seat can write this file: no link, a size cap and the shape that is used here and by Lattice. null = not usable.
export async function readSnapshot(path, repository) {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > MAX_BYTES) return null
    const raw = await handle.readFile('utf8')
    const value = JSON.parse(raw)
    const ok = value?.schema === SNAPSHOT_SCHEMA && text(value.repository) && value.repository.toLowerCase() === repository.toLowerCase()
      && /^[0-9a-f]{40}$/u.test(value.commit) && Array.isArray(value.modules) && value.modules.every(item => text(item?.id))
      && Array.isArray(value.findings) && value.findings.every(item => text(item?.code) && Array.isArray(item.modules))
      && Array.isArray(value.new_findings) && value.new_findings.every(index => Number.isInteger(index) && index >= 0 && index < value.findings.length)
    return ok ? { raw, value } : null
  } catch { return null } finally { await handle?.close() }
}

// Bot id -> the message about the new findings that touch a module it owns (an end without botId gets none).
export function messagesOf(snapshot) {
  const owners = new Map(snapshot.modules.map(item => [item.id, item.botId]))
  const rows = new Map()
  for (const finding of snapshot.new_findings.map(index => snapshot.findings[index])) {
    const row = [`- ${finding.code} [${finding.modules.join(', ')}] ${finding.path ?? ''}:${finding.line ?? ''}`,
      finding.detail && `  ${finding.detail}`, finding.write && `  write: ${finding.write}`].filter(Boolean).join('\n')
    for (const botId of new Set(finding.modules.map(id => owners.get(id)))) if (botId) rows.set(botId, [...rows.get(botId) ?? [], row])
  }
  return new Map([...rows].map(([botId, list]) => {
    const head = `Diagram and code disagree on main (${snapshot.repository}@${snapshot.commit.slice(0, 9)}), in a module you own. Fix it as a kind:"bug" task. Full list: diagrams check --all.`
    const body = [head, ...list].join('\n')
    return [botId, body.length > MESSAGE_MAX ? body.slice(0, MESSAGE_MAX - 4) + '\n...' : body]
  }))
}

// One event of the delivery (diagram-snapshot.machine.json): the two files say where it stands; work runs only where the state has the event.
async function on(value, type, work) {
  let done
  const act = () => { done = work() }
  createRunner(machine, { actions: { build: act, place: act, deliver: act, record: act }, saved: { id: machine.id, version: machine.version, value, timers: [] } }).send({ type })
  await done
}

export function createDiagramSnapshots({ cli, codeCharts, diagramGate, root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam',
  stateDir = join(root, 'state', 'lattice-module'), tool = DIAGRAMS_BIN, run = runAsSeat, bundle = createBundle,
  now = () => Date.now(), log = () => {} }) {
  const snapshotsDir = join(stateDir, 'diagram-snapshots')
  // Placed directly under 0711 state/ (like state/diagram-gate), never inside 0700 state/lattice-module/, so uid 1000 can traverse to open <id>.bundle.
  const bundlesDir = join(root, 'state', 'diagram-bundles')
  const legacyBundlesDir = join(stateDir, 'diagram-bundles')
  const storesDir = join(stateDir, 'diagram-stores')
  const placedOf = id => join(snapshotsDir, `${id}.json`)
  const recordOf = id => join(snapshotsDir, `${id}.delivered.json`)
  const workOf = id => join(root, 'shared', 'tools', 'diagrams-snapshot', id)
  const readRecord = id => { try { return JSON.parse(readFileSync(recordOf(id), 'utf8')) } catch { return {} } }
  const stateOf = (id, current) => current && readRecord(id).commit !== current.value.commit ? 'waiting' : 'idle'

  async function replace(path, content) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(`${path}.tmp`, content, { mode: 0o644 })
    await rename(`${path}.tmp`, path)
  }

  async function fetchStore(repository, tokens, signal) {
    if (signal?.aborted) return { exitCode: null }
    const listed = diagramGate.config().repos
    const repos = listed.some(item => item.toLowerCase() === repository.toLowerCase()) ? listed : [...listed, repository]
    const extraEnv = { LATTICE_DIAGRAM_STORES: storesDir, LATTICE_DIAGRAM_REPOS: repos.join(',') }
    const first = await cli.fetchDiagrams(repository, 120, null, extraEnv, signal)
    if (signal?.aborted || first.code !== 'DIAGRAM_REPO_AUTH_FAILED') return first
    const token = tokens instanceof Map ? tokens.get(ownerOfRepo(repository)) ?? null : null
    if (token === null) {
      log(`lattice-diagram-snapshot fetch-no-token ${repository}`)
      return first
    }
    return cli.fetchDiagrams(repository, 120, token, extraEnv, signal)
  }

  async function buildWithBundle(id, entry, repository, tokens, signal) {
    const fetched = await fetchStore(repository, tokens, signal)
    if (signal?.aborted) return { code: null, stdout: '', stderr: '' }
    if (fetched.exitCode !== 0) {
      log(`lattice-diagram-snapshot ${id} fetch ${fetched.exitCode}`)
      return { code: null, stdout: '', stderr: 'fetch failed' }
    }
    const storePath = diagramGate.store ? diagramGate.store(repository) : join(storesDir, `${repository.toLowerCase()}.git`)
    await mkdir(bundlesDir, { recursive: true, mode: 0o711 })
    await chmod(bundlesDir, 0o711)
    await rmdir(legacyBundlesDir).catch(() => {})
    const bundleTmp = join(bundlesDir, `${id}.${process.pid}.${Date.now()}.bundle.tmp`)
    const bundlePath = join(bundlesDir, `${id}.bundle`)
    try {
      // C1a: lattice diagrams fetch stores branches at refs/remotes/origin/<branch> (never refs/heads/<branch>).
      const created = await bundle(storePath, `refs/remotes/origin/${entry.branch}`, bundleTmp, { signal })
      if (signal?.aborted) return { code: null, stdout: '', stderr: '' }
      if (created.code !== 0) {
        log(`lattice-diagram-snapshot ${id} bundle ${created.code}`)
        return { code: null, stdout: '', stderr: created.stderr ?? '' }
      }
      await chmod(bundleTmp, 0o644)
      await rename(bundleTmp, bundlePath)
      return await run([tool, workOf(id), entry.url, entry.branch, bundlePath], { signal })
    } finally {
      await rm(bundleTmp, { force: true }).catch(() => {})
      await rm(bundlePath, { force: true }).catch(() => {})
    }
  }

  // Placed only when the bare store already holds its commit (when diagram-gate lists it), or Lattice refuses todo start's diagrams as commit_not_found.
  // true = the built file is newer than the placed one, whether or not it could be placed now.
  async function place(id, repository, current, tokens = null, alreadyFetched = false, signal) {
    const built = join(workOf(id), 'snapshot.json')
    const next = await readSnapshot(built, repository)
    if (!next || next.value.commit === current?.value.commit) return false
    const { state, repos } = diagramGate.config()
    if (!alreadyFetched && state === 'on' && repos.some(item => item.toLowerCase() === repository.toLowerCase())) {
      const { exitCode } = await fetchStore(repository, tokens, signal)
      if (signal?.aborted) return true
      if (exitCode !== 0) { log(`lattice-diagram-snapshot ${id} fetch ${exitCode}`); return true }
    }
    await on('idle', 'PLACED', () => replace(placedOf(id), next.raw))
    return true
  }

  const last = new Map(), privateCharts = new Set(), publicCharts = new Set()
  let running = null
  const isDue = id => now() - (last.get(id) ?? -Infinity) >= DUE_MS
  const authRepoOf = id => {
    const entry = codeCharts.get(id)
    const repo = entry ? repoSlugOf(entry.url) : null
    return repo && isDue(id) && (privateCharts.has(id) || !publicCharts.has(id)) ? repo : null
  }

  async function build(id, tokens, signal) {
    const entry = codeCharts.get(id)
    if (!entry || signal?.aborted) return
    const repository = repoSlugOf(entry.url) ?? entry.url
    const placed = placedOf(id), built = join(workOf(id), 'snapshot.json')
    const current = await readSnapshot(placed, repository)
    // A snapshot whose findings are not told yet is not replaced (no REFRESH while waiting): the next one would no longer call them new.
    await on(stateOf(id, current), 'REFRESH', async () => {
      if (await place(id, repository, current, tokens, false, signal) || signal?.aborted) return
      let result, usedBundle = false
      if (privateCharts.has(id) && repoSlugOf(entry.url)) {
        usedBundle = true
        result = await buildWithBundle(id, entry, repository, tokens, signal)
      } else {
        result = await run([tool, workOf(id), entry.url, entry.branch], { signal })
        if (signal?.aborted) return
        if (result.code === 0) {
          publicCharts.add(id)
        } else if (repoSlugOf(entry.url)) {
          privateCharts.add(id)
          usedBundle = true
          result = await buildWithBundle(id, entry, repository, tokens, signal)
        }
      }
      if (signal?.aborted) return
      if (result.code !== 0) {
        if (result.code !== null) log(`lattice-diagram-snapshot ${id} run ${result.code} ${(result.stderr ?? '').trim().split('\n').at(-1) ?? ''}`)
        return
      }
      // C1b: if diagrams snapshot wrote nothing or a commit different from HEAD (e.g. repo has no .c4 files), remove stale placed snapshot.
      const head = headOf(result.stdout)
      const next = await readSnapshot(built, repository)
      if (!next || (head && next.value.commit !== head)) {
        await rm(placed, { force: true }).catch(() => {})
        await rm(recordOf(id), { force: true }).catch(() => {})
        return
      }
      await place(id, repository, current, tokens, usedBundle, signal)
    })
  }

  const enqueue = fn => {
    const next = (running ?? Promise.resolve()).then(fn, fn)
    running = next.then(() => { if (running === next) running = null }, () => { if (running === next) running = null })
    return next
  }

  return {
    // C1b: only expose snapshot to a chart that is currently bound and has a placed snapshot.
    env: id => {
      if (!id || !LATTICE_PROJECT_ID.test(id) || !codeCharts.isCode(id)) return {}
      const placed = placedOf(id)
      return existsSync(placed) ? { LATTICE_DIAGRAM_SNAPSHOT: placed } : {}
    },
    async clear(id) {
      if (!id || !LATTICE_PROJECT_ID.test(id)) return
      privateCharts.delete(id)
      publicCharts.delete(id)
      last.delete(id)
      await rm(placedOf(id), { force: true }).catch(() => {})
      await rm(recordOf(id), { force: true }).catch(() => {})
    },
    authReposFor: id => {
      if (!existsSync(tool)) return []
      const repo = authRepoOf(id)
      return repo ? [repo] : []
    },
    pendingAuthRepos: () => existsSync(tool) ? codeCharts.ids().map(authRepoOf).filter(Boolean) : [],
    // Never awaited by a seat: one build at a time, at most once per DUE_MS per chart. An install without /usr/local/bin/diagrams does nothing.
    // `tokens` is an optional Map<githubOwnerLower, token> pre-fetched while the root RPC was active (never pass a live RPC effect here).
    refresh(id, tokens = null, signal) {
      if (!id || !LATTICE_PROJECT_ID.test(id) || !codeCharts.isCode(id) || !existsSync(tool) || signal?.aborted) return running
      if (!isDue(id)) return running
      last.set(id, now())
      return enqueue(() => signal?.aborted ? undefined : build(id, tokens, signal).catch(error => { if (!signal?.aborted) log(`lattice-diagram-snapshot ${id} ${error?.code ?? 'FAILED'}`) }))
    },
    refreshAll(tokens = null, signal) {
      if (!existsSync(tool) || signal?.aborted) return running
      const ids = codeCharts.ids().filter(isDue)
      if (!ids.length) return running
      for (const id of ids) last.set(id, now())
      return enqueue(async () => {
        for (const id of ids) {
          if (signal?.aborted) break
          await build(id, tokens, signal).catch(error => { if (!signal?.aborted) log(`lattice-diagram-snapshot ${id} ${error?.code ?? 'FAILED'}`) })
        }
      })
    },
    // Inside a sweep (effects need a root call). A stop between a send and its record repeats that message once.
    async deliver(effect) {
      for (const id of codeCharts.ids()) {
        const entry = codeCharts.get(id)
        if (!entry) continue
        const repository = repoSlugOf(entry.url) ?? entry.url
        const current = await readSnapshot(placedOf(id), repository)
        if (!current) continue
        await on(stateOf(id, current), 'SWEEP', async () => {
          const { commit } = current.value, saved = readRecord(id)
          const sent = new Set(saved.sending === commit ? saved.sent : [])
          for (const [botId, message] of messagesOf(current.value)) {
            if (sent.has(botId)) continue
            const { delivery } = await effect('messages.send', { from: 'scheduler', target: botId, message })
            if (['failed', 'stopped'].includes(delivery)) return
            sent.add(botId)
            await replace(recordOf(id), JSON.stringify({ sending: commit, sent: [...sent] }) + '\n')
          }
          await on('waiting', 'TOLD', () => replace(recordOf(id), JSON.stringify({ commit }) + '\n'))
        })
      }
    },
  }
}
