// lattice/README.md "Diagram snapshot": one diagrams.snapshot.v1 per bound chart's main commit.
// The seat user (uid 1000) executes /usr/local/bin/diagrams (zero tokens in uid 1000); for private repos,
// server uid 1001 fetches into the bare store and exports a credential-free git bundle.
import { execFile, spawn } from 'node:child_process'
import { constants, existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, open, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createRunner } from '../diagrams/runner.mjs'
import { LATTICE_PROJECT_ID } from '../lattice-protocol.mjs'
import { ownerOfRepo, repoSlugOf } from './code-chart.mjs'
import machine from './diagram-snapshot.machine.json' with { type: 'json' }
import { SEAT_GROUP_WRAPPER } from './read-diagrams.mjs'

export const SNAPSHOT_SCHEMA = 'diagrams.snapshot.v1'
export const DIAGRAMS_BIN = '/usr/local/bin/diagrams'
export const MAX_BUNDLE_BLOB_BYTES = 2 * 1024 * 1024
const TIP_MARKER = 'bellteam-diagram-tip:'
const RUN_MS = 600000, MAX_BYTES = 16 * 1024 * 1024, MESSAGE_MAX = 4000
const SEAT_EXEC = '/usr/local/libexec/bellteam-seat-exec'
// $1 = diagrams binary, $2 = work directory, $3 = clean HTTPS repo URL, $4 = branch, $5 = optional read-only git bundle path.
// Do NOT remove $2/snapshot.json before running diagrams snapshot (it reads --out for previous_commit/new_findings).
const SCRIPT = `set -eu
umask 022
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
mkdir -p "$2"
[ -f "$2/README.md" ] || echo 'Work directory of the BellTeam diagram snapshot (module lattice, owner Flora). A cache: safe to delete.' > "$2/README.md"
# git does not fsync refs or the checkout: a repo last used before this boot may hold zero-byte files.
BOOT="$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || true)"
if [ "$(cat "$2/boot" 2>/dev/null || true)" != "$BOOT" ]; then
  rm -rf "$2/repo"
  [ -s "$2/snapshot.json" ] || rm -f "$2/snapshot.json"
fi
echo "$BOOT" > "$2/boot"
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
TARGET="$HEAD"
if [ -n "\${5:-}" ]; then
  MARKER="$(git log -1 --format=%s HEAD | sed -n 's/^${TIP_MARKER}\\([0-9a-f]\\{40\\}\\)$/\\1/p')"
  [ -n "$MARKER" ] && TARGET="$MARKER"
fi
# A snapshot without views is rebuilt once the tool is newer than it.
if ! grep -q "\\"commit\\": *\\"$TARGET\\"" "$2/snapshot.json" 2>/dev/null || { ! grep -q "\\"views\\"" "$2/snapshot.json" && [ "$1" -nt "$2/snapshot.json" ]; }; then
  "$1" snapshot --out "$2/snapshot.json"
fi
if [ "$TARGET" != "$HEAD" ] && [ -f "$2/snapshot.json" ]; then
  sed "s/\\"commit\\": *\\"$HEAD\\"/\\"commit\\":\\"$TARGET\\"/g" "$2/snapshot.json" > "$2/snapshot.json.tmp" && mv "$2/snapshot.json.tmp" "$2/snapshot.json"
fi
if [ -f "$2/snapshot.json" ] && ! grep -q "\\"commit\\": *\\"$TARGET\\"" "$2/snapshot.json" 2>/dev/null; then
  rm -f "$2/snapshot.json"
fi
echo "HEAD=$TARGET"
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

// With `base`: two commits for read_diagrams, refs/remotes/origin/rd-base (the merge base of base and ref) and rd-head (ref, its child);
// `commits` returns the real SHAs they stand for and the SHAs made. Names are tried as origin branches first.
// Tip commit only: a full-history bundle (or a tip carrying multi-GB media blobs) outlasts the limit.
// When the tip tree has blobs over maxBlobBytes, pack only the kept small blobs into a synthetic orphan commit whose message
// records the real commit SHA (${TIP_MARKER}<sha>); SCRIPT maps that commit SHA back into snapshot.json and HEAD=.
export function createBundle(storePath, ref, outPath, { spawnImpl = spawn, limitMs = 60000, maxBlobBytes = MAX_BUNDLE_BLOB_BYTES, signal, base } = {}) {
  if (signal?.aborted) return Promise.resolve({ code: null, stderr: '' })
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  const shallow = `${outPath}.shallow`
  let stderr = '', stopped = false
  const active = new Set()
  const stop = () => { stopped = true; for (const child of active) try { child.kill('SIGTERM') } catch {} }
  const timer = setTimeout(stop, limitMs)
  signal?.addEventListener('abort', stop, { once: true })
  const git = (args, { input, captureStdout = false, extraEnv } = {}) => new Promise(resolve => {
    if (stopped) return resolve({ code: null, stdout: Buffer.alloc(0) })
    const child = spawnImpl('git', args, { env: extraEnv ? { ...env, ...extraEnv } : env, stdio: [input === undefined ? 'ignore' : 'pipe', captureStdout ? 'pipe' : 'ignore', 'pipe'] })
    active.add(child)
    const chunks = []
    if (captureStdout) child.stdout?.on('data', chunk => chunks.push(chunk))
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-500) })
    const done = code => { active.delete(child); resolve({ code, stdout: Buffer.concat(chunks) }) }
    child.once('error', () => done(null))
    child.once('close', code => done(code))
    if (input !== undefined) { child.stdin?.on('error', () => {}); child.stdin?.end(input) }
  })
  const gitPipe = (srcArgs, srcInput, dstArgs) => new Promise(resolve => {
    if (stopped) return resolve(null)
    const src = spawnImpl('git', srcArgs, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    const dst = spawnImpl('git', dstArgs, { env, stdio: ['pipe', 'ignore', 'pipe'] })
    active.add(src); active.add(dst)
    src.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-500) })
    dst.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-500) })
    dst.stdin?.on('error', () => {})
    src.stdout?.on('error', () => {})
    src.stdin?.on('error', () => {})
    src.stdout?.pipe(dst.stdin)
    src.stdin?.end(srcInput)
    let left = 2, srcCode = null, dstCode = null
    const finish = () => { if (--left === 0) { active.delete(src); active.delete(dst); resolve(srcCode === 0 && dstCode === 0 ? 0 : (srcCode !== 0 ? srcCode : dstCode)) } }
    src.once('error', () => { srcCode = null; dst.stdin?.destroy(); finish() })
    src.once('close', code => { srcCode = code; finish() })
    dst.once('error', () => { dstCode = null; src.kill('SIGTERM'); finish() })
    dst.once('close', code => { dstCode = code; finish() })
  })
  const commitOf = async name => {
    const found = await git(['-C', storePath, 'rev-parse', '--verify', '-q', '--end-of-options', `${name}^{commit}`], { captureStdout: true })
    return { code: found.code, sha: found.stdout.toString('utf8').trim() }
  }
  const branchOrCommit = async name => {
    const branch = await commitOf(`refs/remotes/origin/${name}`)
    return branch.code === 0 ? branch : commitOf(name)
  }
  const listTree = async commit => {
    const listed = await git(['-C', storePath, 'ls-tree', '-r', '-l', '-z', commit], { captureStdout: true })
    const blobs = []
    let hasLarge = false, start = 0
    const buf = listed.stdout
    while (start < buf.length) {
      const end = buf.indexOf(0, start)
      if (end === -1) break
      const rec = buf.subarray(start, end)
      start = end + 1
      const tab = rec.indexOf(9)
      if (tab === -1) continue
      const [mode, type, sha, sizeText] = rec.subarray(0, tab).toString('utf8').split(/\s+/u)
      if (type !== 'blob') continue
      if (Number(sizeText) > maxBlobBytes) { hasLarge = true; continue }
      blobs.push({ mode, sha, path: rec.subarray(tab + 1) })
    }
    return { code: listed.code, blobs, hasLarge }
  }
  // One commit in the shallow repo holding the small blobs of `real`'s tree.
  const synthesize = async (real, blobs, parent) => {
    let code = (await git(['-C', shallow, 'read-tree', '--empty'])).code
    if (code === 0 && blobs.length > 0) {
      code = await gitPipe(
        ['-C', storePath, 'pack-objects', '-q', '--stdout'],
        Buffer.from(`${[...new Set(blobs.map(blob => blob.sha))].join('\n')}\n`),
        ['-C', shallow, 'index-pack', '--stdin'],
      )
      if (code === 0) {
        const indexInfo = blobs.flatMap(blob => [Buffer.from(`${blob.mode} ${blob.sha}\t`), blob.path, Buffer.from([0])])
        code = (await git(['-C', shallow, 'update-index', '-z', '--index-info'], { input: Buffer.concat(indexInfo) })).code
      }
    }
    if (code !== 0) return { code }
    const wt = await git(['-C', shallow, 'write-tree'], { captureStdout: true })
    if (wt.code !== 0) return { code: wt.code }
    const ct = await git(
      ['-c', 'user.name=diagrams', '-c', 'user.email=diagrams@localhost', '-C', shallow, 'commit-tree', wt.stdout.toString('utf8').trim(), ...(parent ? ['-p', parent] : []), '-m', `${TIP_MARKER}${real}`],
      { extraEnv: { GIT_AUTHOR_DATE: '@0 +0000', GIT_COMMITTER_DATE: '@0 +0000' }, captureStdout: true },
    )
    return { code: ct.code, sha: ct.stdout.toString('utf8').trim() }
  }
  const pack = async refs => (await git(['-C', shallow, 'bundle', 'create', outPath, ...refs])).code
  const setRef = async (name, sha) => (await git(['-C', shallow, 'update-ref', name, sha])).code

  const tipOnly = async () => {
    const tip = await commitOf(ref)
    if (tip.code !== 0) return { code: tip.code, stderr }
    const tree = await listTree(tip.sha)
    if (tree.code !== 0) return { code: tree.code, stderr }
    let code = (await git(['init', '-q', '--bare', shallow])).code
    if (code === 0 && !tree.hasLarge) {
      code = (await git(['-C', shallow, 'fetch', '-q', '--depth=1', `file://${storePath}`, `${ref}:refs/heads/tip`])).code
    } else if (code === 0) {
      const made = await synthesize(tip.sha, tree.blobs)
      code = made.code === 0 ? await setRef('refs/heads/tip', made.sha) : made.code
    }
    if (code === 0) code = await pack(['refs/heads/tip'])
    return { code, stderr }
  }
  const baseAndHead = async () => {
    const head = await branchOrCommit(ref), from = await branchOrCommit(base)
    if (head.code !== 0 || from.code !== 0) return { code: head.code || from.code, stderr, missing: head.code !== 0 ? ref : base }
    const merged = await git(['-C', storePath, 'merge-base', from.sha, head.sha], { captureStdout: true })
    const mergeBase = merged.code === 0 ? merged.stdout.toString('utf8').trim() : from.sha
    let code = (await git(['init', '-q', '--bare', shallow])).code
    if (code !== 0) return { code, stderr }
    const made = []
    for (const real of mergeBase === head.sha ? [head.sha] : [mergeBase, head.sha]) {
      const tree = await listTree(real)
      const commit = tree.code === 0 ? await synthesize(real, tree.blobs, made.at(-1)) : tree
      if (commit.code !== 0) return { code: commit.code, stderr }
      made.push(commit.sha)
    }
    const refs = ['refs/remotes/origin/rd-base', 'refs/remotes/origin/rd-head']
    code = await setRef(refs[0], made[0])
    if (code === 0) code = await setRef(refs[1], made.at(-1))
    if (code === 0) code = await pack(refs)
    return { code, stderr, commits: { base: from.sha, mergeBase, head: head.sha, made: { mergeBase: made[0], head: made.at(-1) } } }
  }
  return (async () => {
    try {
      return await (base === undefined ? tipOnly() : baseAndHead())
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

// A process that ends mid-run never reaches `finally`; a live bundle is gone within RUN_MS, so older files are orphans.
export async function sweepBundles(dir, { now = Date.now(), maxAgeMs = 3600000 } = {}) {
  for (const name of await readdir(dir).catch(() => [])) {
    if (!/\.bundle(\.tmp(\.shallow)?)?(\.lock)?$/u.test(name)) continue
    const found = await stat(join(dir, name)).catch(() => null)
    if (found && now - found.mtimeMs > maxAgeMs) await rm(join(dir, name), { recursive: true, force: true }).catch(() => {})
  }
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

// Lossless: unreachable commits stay (a recorded diagram ref may pin one) and refs are not packed, so a fetch or read of the same store can run beside it.
const GC_ARGS = ['-c', 'gc.pruneExpire=never', '-c', 'gc.packRefs=false', '-c', 'gc.autoDetach=false', '-c', 'pack.threads=1', '-c', 'pack.windowMemory=256m']
export async function gcDiagramStores(storesDir, { now = Date.now(), everyMs = 86_400_000, signal, log = () => {} } = {}) {
  const marker = join(storesDir, '.gc-last')
  const last = await stat(marker).catch(() => null)
  if (last && now - last.mtimeMs < everyMs) return
  const owners = await readdir(storesDir, { withFileTypes: true }).catch(() => [])
  if (!owners.length) return
  await writeFile(marker, '')
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  for (const owner of owners.filter(entry => entry.isDirectory())) {
    for (const name of await readdir(join(storesDir, owner.name)).catch(() => [])) {
      if (!name.endsWith('.git') || signal?.aborted) continue
      await new Promise(resolve => execFile('git', ['--git-dir', join(storesDir, owner.name, name), ...GC_ARGS, 'gc', '--quiet'], { env, signal, timeout: 1_800_000 },
        error => { if (error) log(`lattice-diagram-store-gc ${owner.name}/${name} ${error.code ?? 'FAILED'}`); resolve() }))
    }
  }
}

export function createDiagramSnapshots({ cli, codeCharts, diagramGate, root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam',
  stateDir = join(root, 'state', 'lattice-module'), tool = DIAGRAMS_BIN, run = runAsSeat, bundle = createBundle,
  now = () => Date.now(), log = () => {} }) {
  const snapshotsDir = join(stateDir, 'diagram-snapshots')
  // Placed directly under 0711 state/ (like state/diagram-gate), never inside 0700 state/lattice-module/, so uid 1000 can traverse to open <id>.bundle.
  const bundlesDir = join(root, 'state', 'diagram-bundles')
  const legacyBundlesDir = join(stateDir, 'diagram-bundles')
  const storesDir = join(stateDir, 'diagram-stores')
  let storesGc = null
  const placedOf = id => join(snapshotsDir, `${id}.json`)
  const recordOf = id => join(snapshotsDir, `${id}.delivered.json`)
  const workOf = id => join(root, 'shared', 'tools', 'diagrams-snapshot', id)
  const readRecord = id => { try { return JSON.parse(readFileSync(recordOf(id), 'utf8')) } catch { return {} } }
  // The delivery record is { commit, pending: [[botId, message]] }; the two older forms ({commit} = told, {sending, sent}) are read too.
  const recordFor = (id, current) => {
    const saved = readRecord(id)
    if (Array.isArray(saved.pending)) return saved
    const commit = current?.value.commit ?? null
    if (!current || saved.commit === commit) return { commit, pending: [] }
    const sent = new Set(saved.sending === commit ? saved.sent : [])
    return { commit, pending: [...messagesOf(current.value)].filter(([botId]) => !sent.has(botId)) }
  }
  const stateOf = record => record.pending.length ? 'waiting' : 'idle'
  const writeRecord = (id, record) => replace(recordOf(id), JSON.stringify(record) + '\n')
  // Placing and telling rewrite the same two files across awaits: one at a time per chart.
  const turns = new Map()
  const chartTurn = (id, fn) => {
    const next = (turns.get(id) ?? Promise.resolve()).then(fn, fn)
    turns.set(id, next.then(() => {}, () => {}))
    return next
  }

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
    await sweepBundles(bundlesDir)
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

  const newer = (next, current) => next.value.commit !== current?.value.commit || (next.value.views !== undefined && current.value.views === undefined)

  // Placed only when the bare store already holds its commit (when diagram-gate lists it), or Lattice refuses todo start's diagrams as commit_not_found.
  async function place(id, repository, tokens, alreadyFetched, signal) {
    const built = join(workOf(id), 'snapshot.json')
    const next = await readSnapshot(built, repository)
    if (!next) return 'failed'
    if (!newer(next, await readSnapshot(placedOf(id), repository))) return 'unchanged'
    const { state, repos } = diagramGate.config()
    if (!alreadyFetched && state === 'on' && repos.some(item => item.toLowerCase() === repository.toLowerCase())) {
      const { exitCode } = await fetchStore(repository, tokens, signal)
      if (signal?.aborted) return 'interrupted'
      if (exitCode !== 0) { log(`lattice-diagram-snapshot ${id} fetch ${exitCode}`); return 'failed' }
    }
    return chartTurn(id, async () => {
      const current = await readSnapshot(placedOf(id), repository)
      const record = recordFor(id, current)
      // Findings of a commit already placed were told (or are pending) already.
      const pending = next.value.commit === current?.value.commit ? record.pending : [...record.pending, ...messagesOf(next.value)]
      await on(stateOf(record), 'PLACED', async () => {
        await writeRecord(id, { commit: next.value.commit, pending })
        await replace(placedOf(id), next.raw)
      })
      return 'placed'
    })
  }

  const privateCharts = new Set(), publicCharts = new Set()
  const authRepoOf = id => {
    const entry = codeCharts.get(id)
    const repo = entry ? repoSlugOf(entry.url) : null
    return repo && (privateCharts.has(id) || !publicCharts.has(id)) ? repo : null
  }

  async function build(id, tokens, signal) {
    const entry = codeCharts.get(id)
    if (signal?.aborted) return 'interrupted'
    if (!entry) return 'none'
    const repository = repoSlugOf(entry.url) ?? entry.url
    let result, usedBundle = false
    if (privateCharts.has(id) && repoSlugOf(entry.url)) {
      usedBundle = true
      result = await buildWithBundle(id, entry, repository, tokens, signal)
    } else {
      result = await run([tool, workOf(id), entry.url, entry.branch], { signal })
      if (signal?.aborted) return 'interrupted'
      if (result.code === 0) {
        publicCharts.add(id)
      } else if (repoSlugOf(entry.url)) {
        privateCharts.add(id)
        usedBundle = true
        result = await buildWithBundle(id, entry, repository, tokens, signal)
      }
    }
    if (signal?.aborted) return 'interrupted'
    if (result.code !== 0) {
      if (result.code !== null) log(`lattice-diagram-snapshot ${id} run ${result.code} ${(result.stderr ?? '').trim().split('\n').at(-1) ?? ''}`)
      return 'failed'
    }
    // C1b: if diagrams snapshot wrote nothing or a commit different from HEAD (e.g. repo has no .c4 files), remove stale placed snapshot.
    const head = headOf(result.stdout)
    const next = await readSnapshot(join(workOf(id), 'snapshot.json'), repository)
    if (!next || (head && next.value.commit !== head)) {
      await chartTurn(id, async () => {
        await rm(placedOf(id), { force: true }).catch(() => {})
        await rm(recordOf(id), { force: true }).catch(() => {})
      })
      return 'none'
    }
    return place(id, repository, tokens, usedBundle, signal)
  }

  // One build at a time; a chart has at most one queued build that has not started. A screen's build (front) goes first.
  const queue = []
  let running = null
  async function pump() {
    while (queue.length) {
      const job = queue.shift()
      let result = 'interrupted', commit = null
      if (!job.signal?.aborted) result = await build(job.id, job.tokens, job.signal).catch(error => {
        if (job.signal?.aborted) return 'interrupted'
        log(`lattice-diagram-snapshot ${job.id} ${error?.code ?? 'FAILED'}`)
        return 'failed'
      })
      if (result === 'placed' || result === 'unchanged') commit = (await readSnapshot(placedOf(job.id), repoSlugOf(codeCharts.get(job.id)?.url ?? '') ?? codeCharts.get(job.id)?.url ?? ''))?.value.commit ?? null
      job.done({ result, commit })
    }
    running = null
  }
  function request(id, tokens = null, signal, { front = false } = {}) {
    if (!id || !LATTICE_PROJECT_ID.test(id) || !codeCharts.isCode(id)) return Promise.resolve({ result: 'none', commit: null })
    if (!existsSync(tool)) return Promise.resolve({ result: 'failed', commit: null })
    if (signal?.aborted) return Promise.resolve({ result: 'interrupted', commit: null })
    let job = queue.find(item => item.id === id)
    if (job) {
      if (tokens) job.tokens = new Map([...job.tokens ?? [], ...tokens])
      job.signal = signal
      if (front) queue.splice(queue.indexOf(job), 1)
    } else {
      job = { id, tokens, signal }
      job.promise = new Promise(resolve => { job.done = resolve })
    }
    if (front) queue.unshift(job)
    else if (!queue.includes(job)) queue.push(job)
    // Deferred a tick so the job is the caller's to join before it starts.
    running ??= Promise.resolve().then(pump)
    return job.promise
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
      await rm(placedOf(id), { force: true }).catch(() => {})
      await rm(recordOf(id), { force: true }).catch(() => {})
    },
    authReposFor: id => {
      if (!existsSync(tool)) return []
      const repo = authRepoOf(id)
      return repo ? [repo] : []
    },
    pendingAuthRepos: () => existsSync(tool) ? codeCharts.ids().map(authRepoOf).filter(Boolean) : [],
    async placed(id) {
      const entry = codeCharts.get(id)
      const current = entry && await readSnapshot(placedOf(id), repoSlugOf(entry.url) ?? entry.url)
      return current ? { commit: current.value.commit, path: placedOf(id) } : null
    },
    // Never awaited by a seat. An install without /usr/local/bin/diagrams does nothing.
    // `tokens` is an optional Map<githubOwnerLower, token> pre-fetched while the root RPC was active (never pass a live RPC effect here).
    request,
    refreshAll(tokens = null, signal, ids = codeCharts.ids()) {
      if (!existsSync(tool) || signal?.aborted) return null
      return Promise.all(ids.map(id => request(id, tokens, signal)))
    },
    // Not awaited by the sweep: a repack of a large store takes minutes.
    gcStores(signal) {
      storesGc ??= gcDiagramStores(storesDir, { signal, log }).catch(error => log(`lattice-diagram-store-gc ${error?.code ?? 'FAILED'}`)).finally(() => { storesGc = null })
      return storesGc
    },
    // Inside a sweep (effects need a root call). A stop between a send and its record repeats that message once.
    async deliver(effect) {
      for (const id of codeCharts.ids()) {
        const entry = codeCharts.get(id)
        if (!entry) continue
        const repository = repoSlugOf(entry.url) ?? entry.url
        await chartTurn(id, async () => {
          const current = await readSnapshot(placedOf(id), repository)
          if (!current) return
          const record = recordFor(id, current)
          await on(stateOf(record), 'SWEEP', async () => {
            const pending = [...record.pending]
            while (pending.length) {
              const [botId, message] = pending[0]
              const { delivery } = await effect('messages.send', { from: 'scheduler', target: botId, message })
              if (['failed', 'stopped'].includes(delivery)) return
              pending.shift()
              if (pending.length) await writeRecord(id, { commit: record.commit, pending })
            }
            await on('waiting', 'TOLD', () => writeRecord(id, { commit: record.commit, pending: [] }))
          })
        })
      }
    },
  }
}
