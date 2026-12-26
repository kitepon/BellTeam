import { spawn } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseWaitAlerts } from './wait-alerts.mjs'
import { LATTICE_PROJECT_ID, latticeCliCode, latticeError, latticeRunReads, validLatticeName } from '../lattice-protocol.mjs'

const SEAT_COMMANDS = ['plan', 'todo', 'status', 'session-context', 'help', '--help', '--version']
// stderr keeps 64 KiB: Lattice's JSON refusals (lattice.cli_error.v2) list every problem and run past 4 KiB on a 20-task plan.
// 64 MiB = Lattice's own DISPLAY_CHECKPOINT_MAX_BYTES; bellteam's display read was 17.5 MB on 2026-11-19 (a453, it passed the old 16 MiB cap). A larger output reads as LATTICE_CLI_BAD_JSON (README).
const STDOUT_LIMIT = 64 * 1024 * 1024, STDERR_LIMIT = 64 * 1024
// At most this many Lattice CLI children at once (README L3): 3 x 540 MB, against 8 x 430 MB seen on 2026-11-19 (a466).
const CHILDREN_MAX = 3
// Age at which a list starts a full read behind the kept catalogue (README L6a); above the 60 s sweep, whose own read normally replaces the copy first.
const KEPT_LIST_MS = 90000
// Calls made for a seat or a screen run in this context and take the next free slot ahead of background reads (refresh tick, nudge, list hydration); README L3.
const foreground = new AsyncLocalStorage()
export const urgently = (fn, urgent = true) => foreground.run(urgent, fn)

// Named protection: Lattice's host commands (setup, hooks, bridge, dashboard, run, sensor, charts, chart) would act as the server uid.
// The module calls its own host commands (K1, K2, K4, K7) through `host`, never through a seat's args.
// SEC-173 (d): flags whose value Lattice opens as a FILE. A remote seat or fork must not name a path of the server (`--evidence /etc/passwd`);
// the only file a seat reaches is the tool's own `input` object, written by the module and named by `@input` (README L3). Refused as `--flag`, `--flag=x` and a value other than `@input`.
// shortcut: matches any arg token, so a `--message` text that is exactly `--input` is refused too; upgrade if a caller needs it.
const FILE_FLAGS = new Set(['--input', '--evidence', '--test-result', '--realized', '--planned', '--file', '--plan-input', '--review', '--request', '--witness'])
export function checkSeatArgs(args, input = null) {
  if (args[0] === 'todo' && args[1] === 'block') throw latticeError('LATTICE_COMMAND_NOT_SEAT_SURFACE')
  if (!SEAT_COMMANDS.includes(args[0])) throw Object.assign(latticeError('LATTICE_COMMAND_NOT_SEAT_SURFACE'), { detail: `allowed: ${SEAT_COMMANDS.join(', ')}` })
  if (input !== null && args.includes('--input')) throw latticeError('LATTICE_INPUT_CONFLICT')
  if (input === null && args.includes(INPUT_TOKEN)) throw latticeError('LATTICE_INPUT_CONFLICT')
  args.forEach((arg, i) => {
    if (typeof arg === 'string' && FILE_FLAGS.has(arg.split('=')[0]) && !(arg === arg.split('=')[0] && args[i + 1] === INPUT_TOKEN && input !== null && arg !== '--input'))
      throw Object.assign(latticeError('LATTICE_COMMAND_NOT_SEAT_SURFACE'), { detail: `a file flag (${arg.split('=')[0]}) is not on the seat surface; pass a JSON object as input` })
  })
}
// `@input` in args marks where the input file goes (e.g. `todo structure realize --realized @input`); otherwise `--input <file>` is appended.
export const INPUT_TOKEN = '@input'

export function createLatticeCli({ bin, chartsRoot = '/srv/bellteam/state/lattice', home = '/srv/bellteam/state/lattice-home',
  stateDir = '/srv/bellteam/state/lattice-module', spawnImpl = spawn, timeoutMs = 60000, maxChildren = CHILDREN_MAX, now = Date.now } = {}) {
  // The package is bundled with the module, not installed in every tree, so it is resolved at first use.
  let resolved = bin
  const binPath = () => {
    try { return resolved ??= createRequire(import.meta.url).resolve('@quolu/lattice/bin/lattice.mjs') }
    catch { throw latticeError('LATTICE_BIN_MISSING', 503) }
  }
  async function readRecord(file) {
    const link = await lstat(file).catch(error => failed(error))
    let value = null
    if (link && !link.isSymbolicLink()) try { value = JSON.parse(await readFile(file, 'utf8')) } catch {}
    if (!link) return {}
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
    await rename(file, `${file}.invalid-${Date.now()}`)
    return {}
  }
  async function writeRecord(file, value) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.tmp`
    const handle = await open(temp, 'wx', 0o600)
    try {
      try { await handle.writeFile(JSON.stringify(value) + '\n') } finally { await handle.close() }
      await rename(temp, file)
    } catch (error) { await rm(temp, { force: true }); throw error }
  }
  // BellTeam's own record (README L18), in BellTeam's own state dir, never inside Lattice's charts root (a102).
  const recordFile = join(stateDir, 'owner-decisions.json'), newsFile = join(stateDir, 'connection-news.json'), waitAlertFile = join(stateDir, 'wait-alerts.json') // README L26, L28
  // Only a missing path means "nothing yet"; any other I/O error is LATTICE_UNAVAILABLE and nothing is cached.
  const failed = (error, missing = ['ENOENT', 'ENOTDIR']) => { if (missing.includes(error?.code)) return null; throw Object.assign(latticeError(/^[A-Z0-9]{1,16}$/u.test(error?.code) ? `LATTICE_IO_${error.code}` : 'LATTICE_IO_FAILED', 503), { detail: error?.code ?? 'EIO' }) }

  // Spawn gate (a466f): one child on bellteam is 451-540 MB, and 8 at once pushed the box over its memory bound. A slot is held only while the child runs; waiters go in arrival order.
  // shortcut: foreground waiters always go first, so a flood of them can hold back the background tick; upgrade if the tick is seen starving.
  let running = 0
  const waiting = [], waitingUrgent = []
  const acquire = signal => {
    signal?.throwIfAborted()
    if (running < maxChildren) { running++; return Promise.resolve() }
    const queue = foreground.getStore() === true ? waitingUrgent : waiting
    return new Promise((resolve, reject) => {
      const enter = () => { signal?.removeEventListener('abort', cancel); resolve() }
      const cancel = () => {
        queue.splice(queue.indexOf(enter), 1)
        reject(signal.reason)
      }
      queue.push(enter)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }
  const release = () => { const next = waitingUrgent.shift() ?? waiting.shift(); if (next) next(); else running-- }
  // A probe still waiting for its slot takes the ids of every later caller of the same kind: one process answers them all, and its observation still follows each caller's request.
  // Once its child starts the next caller opens a new one, so an answer is never older than its call. Foreground and background probes stay apart, so a merge never demotes a foreground call.
  const queuedProbes = new Map()
  function joinQueued(kind, ids, run) {
    const key = `${kind}:${foreground.getStore() === true}`
    let entry = queuedProbes.get(key)
    if (!entry) {
      const wanted = new Set()
      entry = { wanted, done: (async () => { await acquire(); queuedProbes.delete(key); try { return await run([...wanted]) } finally { release() } })() }
      queuedProbes.set(key, entry)
    }
    for (const id of ids) entry.wanted.add(id)
    return entry.done
  }
  const spawnRun = async (args, cwd, env, limitMs, signal) => {
    await acquire(signal)
    try { return await spawnOne(args, cwd, env, limitMs, signal) } finally { release() }
  }
  // Code chart maintenance runs one at a time on its own slot, never in the gate above: a 120 s sync must not hold a slot chart reads wait for (d0a42588).
  // It holds no gate slot and the gate never waits for it, so the two cannot deadlock; the peak is maxChildren + 1.
  let maintenance = Promise.resolve()
  const spawnMaintenance = (...args) => {
    const done = maintenance.then(() => spawnOne(...args))
    maintenance = done.catch(() => {})
    return done
  }
  const spawnOne = (args, cwd, env, limitMs = timeoutMs, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const out = [], err = []
    let outBytes = 0, errBytes = 0, done = false
    let child
    try { child = spawnImpl(process.execPath, [binPath(), ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (error) { reject(error); return }
    const finish = (exitCode, stderr) => {
      if (done) return
      done = true; clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolve({ exitCode, stdout: Buffer.concat(out).toString('utf8'), stderr: stderr ?? Buffer.concat(err).subarray(-STDERR_LIMIT).toString('utf8') })
    }
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(null, 'LATTICE_CLI_TIMEOUT') }, limitMs)
    const abort = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', chunk => { if (outBytes < STDOUT_LIMIT) out.push(chunk.subarray(0, STDOUT_LIMIT - outBytes)); outBytes += chunk.length })
    child.stderr.on('data', chunk => {
      err.push(chunk); errBytes += chunk.length
      while (errBytes - err[0].length >= STDERR_LIMIT) errBytes -= err.shift().length
    })
    child.on('error', () => finish(null, 'LATTICE_CLI_SPAWN_FAILED'))
    child.on('close', code => finish(code ?? null))
  })

  // Every call addresses the chart by id (K8): Lattice resolves it under LATTICE_CHARTS_ROOT; BellTeam never builds the chart path.
  const envOf = (id, env) => ({ PATH: process.env.PATH, HOME: home, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_CHARTS_ROOT: chartsRoot, GIT_CONFIG_NOSYSTEM: '1',
    ...(id ? { LATTICE_PROJECT_ID: id } : {}), ...env })
  async function host(id, args, env = {}, limitMs, spawnHost = spawnRun) {
    await mkdir(home, { recursive: true, mode: 0o700 })
    const result = await spawnHost(args, home, envOf(id, env), limitMs)
    let value
    try { value = JSON.parse(result.stdout) } catch {}
    if (result.exitCode !== 0 || value === undefined) throw Object.assign(latticeError(latticeCliCode(result.exitCode, result.stderr), 503), { detail: result.exitCode === null ? result.stderr.trim().slice(0, 64) : `EXIT_${result.exitCode}` })
    return value
  }
  // README L6a. Only this child writes the store (it is the server uid's own), so its own writes say which kept rows are out of date.
  // A kept row with `source: undefined` is being re-read; null stays Lattice's "unreadable".
  let writeSeq = 0, drops = 0, reads = 0, reading = 0, kept, catalogue
  const lastWrite = new Map(), activeWrites = new Map()
  const drop = () => { drops++; kept = catalogue = undefined }
  const patchRow = (id, change) => {
    const at = kept?.rows.findIndex(row => row.id === id) ?? -1
    if (at < 0) return
    const rows = kept.rows.with(at, { ...kept.rows[at], ...change })
    Object.defineProperty(rows, 'waitAlerts', { value: kept.rows.waitAlerts })
    kept = { ...kept, rows }
  }
  const learn = (id, source) => {
    if (!kept) return
    const row = kept.rows.find(item => item.id === id)
    // A chart written after the kept read and missing from it is new: only a full read has its name and creator.
    if (!row) { if (source !== null && lastWrite.get(id) > kept.stamp) drop() }
    else if (source === null && row.source !== null) drop()
    else patchRow(id, { source })
  }

  // K2: change tokens of the given charts in one process; null = no chart. Every answer also brings kept rows up to date.
  async function sources(list) {
    const wanted = list.filter(id => LATTICE_PROJECT_ID.test(id))
    if (!wanted.length) return new Map()
    const value = await joinQueued('source', wanted, async ids => {
      const asked = new Map(ids.map(id => [id, lastWrite.get(id)]))
      const answer = await host(null, ['charts', 'source', ...ids.flatMap(id => ['--project', id]), '--json'], {}, undefined, spawnOne)
      // An answer asked before a later write of the chart never replaces its row.
      for (const id of ids) if (!activeWrites.has(id) && lastWrite.get(id) === asked.get(id)) learn(id, answer.charts?.[id] ?? null)
      return answer
    })
    return new Map(wanted.map(id => [id, value.charts?.[id] ?? null]))
  }
  const reread = id => { if (!activeWrites.has(id)) sources([id]).catch(drop) }

  const touch = id => { lastWrite.set(id, ++writeSeq); patchRow(id, { source: undefined }) }
  const writing = async (id, fn, wrote = () => true) => {
    activeWrites.set(id, (activeWrites.get(id) ?? 0) + 1); touch(id)
    let changed = false
    try { const value = await fn(); changed = wrote(value); return value } finally {
      if (activeWrites.get(id) > 1) activeWrites.set(id, activeWrites.get(id) - 1); else activeWrites.delete(id)
      touch(id)
      if (kept?.rows.some(row => row.id === id)) reread(id)
      else if (changed) drop()
    }
  }
  const hostWrite = (id, ...args) => writing(id, () => host(id, ...args))
  const readCatalogue = async spawnHost => {
    const stamp = writeSeq, era = drops, no = ++reads, readAt = now()
    reading++
    let value
    try { value = await host(null, ['charts', 'list', '--json'], {}, undefined, spawnHost) } finally { reading-- }
    const rows = (value.charts ?? []).filter(chart => LATTICE_PROJECT_ID.test(chart?.project_id ?? '')).map(chart => ({
      id: chart.project_id, name: validLatticeName(chart.name) ? chart.name : null,
      createdBy: typeof chart.created_by === 'string' ? chart.created_by : null, source: chart.source ?? null
    }))
    // README L28: the same answer carries Lattice's wait alerts.
    Object.defineProperty(rows, 'waitAlerts', { value: parseWaitAlerts(value) })
    // A read begun before a drop, or older than the kept one, answers its callers only.
    if (era !== drops || kept?.no > no) return rows
    kept = { rows, no, stamp, readAt }
    const moved = [...lastWrite].filter(([id, seq]) => seq > stamp || activeWrites.has(id)).map(([id]) => id)
    for (const id of moved) patchRow(id, { source: undefined })
    const answer = kept.rows
    for (const id of moved) reread(id)
    return answer
  }
  const readShared = () => {
    if (catalogue) return catalogue
    const read = readCatalogue(spawnOne).finally(() => { if (catalogue === read) catalogue = undefined })
    return catalogue = read
  }
  return {
    // K1: every chart under the root in one process: [{id, name, createdBy, source}] (README K1).
    list({ forSummary = false } = {}) {
      if (!forSummary) return joinQueued('list', [], () => readCatalogue(spawnOne))
      if (!kept) return readShared()
      // Stale-while-revalidate (L6a): answer now; a failed read behind drops the copy, so the next list reports it.
      const { rows, readAt } = kept
      if (!reading && now() - readAt >= KEPT_LIST_MS) readShared().catch(drop)
      return Promise.resolve(rows)
    },
    sources,
    exists: async id => LATTICE_PROJECT_ID.test(id) && (await sources([id])).get(id) !== null,
    // K4: the chart's display name; the creator is Lattice's (the seat whose run created the store).
    async setName(id, name, from) {
      const value = await hostWrite(id, ['chart', 'set', '--name', name, '--json'], { LATTICE_SEAT_ID: from })
      patchRow(id, { name })
      return value
    },
    // K7: a code chart bound to its repo, kept current on request (fast-forward only; Lattice's own git and sensor).
    // K4 (0.107.0): lanes whose tasks skip the enforced start gates 1-3; the same value again answers `unchanged`.
    setNoCodeLanes: (id, lanes) => hostWrite(id, ['chart', 'set', '--no-code-lane', lanes.join(','), '--json'], {}, undefined, spawnMaintenance),
    repoBind: (id, url, branch) => hostWrite(id, ['chart', 'repo', 'bind', '--url', url, '--branch', branch, '--json'], {}, undefined, spawnMaintenance),
    repoSync: id => hostWrite(id, ['chart', 'repo', 'sync', '--json'], {}, 120000, spawnMaintenance),
    // Owner-lane filing record (README L18): one JSON object. Missing = {}.
    // A symlink or malformed file is moved aside (`.invalid-<ms>`) and starts empty; the body adopts a request already filed for the task by its session_label (L18), so nothing is filed twice.
    // README "Coordinator setting": operator-written, read only (never renamed or rewritten).
    async coordinator() {
      const file = join(stateDir, 'coordinator.json')
      try {
        if (!(await lstat(file)).isFile()) return { state: 'invalid', detail: 'NOT_A_FILE' }
        const value = JSON.parse(await readFile(file, 'utf8')), botId = value?.botId
        if (Object.keys(value ?? {}).join() !== 'botId' || botId !== null && !(typeof botId === 'string' && /^[A-Za-z0-9._-]{1,128}$/u.test(botId))) return { state: 'invalid', detail: 'BAD_SHAPE' }
        return { state: 'valid', botId }
      } catch (error) {
        return ['ENOENT', 'ENOTDIR'].includes(error?.code) ? { state: 'absent' } : { state: 'invalid', detail: error?.code ?? 'BAD_JSON' }
      }
    },
    readOwnerRecord: () => readRecord(recordFile),
    writeOwnerRecord: value => writeRecord(recordFile, value),
    // Connection news record (README L26): {<project>/<plan>/<task>/<ref>: {state, content}}, same file rules.
    readNewsRecord: () => readRecord(newsFile),
    writeNewsRecord: value => writeRecord(newsFile, value),
    // README L28: the whole chain of a wait alert (todo waits), and the told record {<id>: {to: [Bot ids]}}.
    waits: id => host(id, ['todo', 'waits', '--all-charts', '--json']),
    readWaitAlertRecord: () => readRecord(waitAlertFile),
    writeWaitAlertRecord: value => writeRecord(waitAlertFile, value),
    // shortcut: one-time move of what BellTeam kept inside Lattice's charts root before a102 (names, creators, the filing record); remove after the release that ran it everywhere.
    async migrateLegacy(rows) {
      const moved = { names: 0, record: false }
      for (const row of rows) {
        const sidecar = join(chartsRoot, row.id, '.bellteam-chart.json')
        const link = await lstat(sidecar).catch(() => null)
        if (!link || link.isSymbolicLink()) continue
        let value = null
        try { value = JSON.parse(await readFile(sidecar, 'utf8')) } catch {}
        const name = validLatticeName(value?.name) && value.name !== row.name ? value.name : null
        const createdBy = typeof value?.createdBy === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(value.createdBy) && !row.createdBy ? value.createdBy : null
        // Name and creator move independently: an unnamed chart keeps its creator without a made-up name (K4 --created-by alone).
        if (name || createdBy) {
          await hostWrite(row.id, ['chart', 'set', ...(name ? ['--name', name] : []), ...(createdBy ? ['--created-by', createdBy] : []), '--json'], { LATTICE_SEAT_ID: createdBy ?? 'scheduler' })
          moved.names++
        }
        await rm(sidecar, { force: true })
      }
      const old = join(chartsRoot, '.bellteam-owner-decisions.json')
      if (await lstat(old).catch(() => null) && !await lstat(recordFile).catch(() => null)) {
        await mkdir(stateDir, { recursive: true, mode: 0o700 })
        await rename(old, recordFile); moved.record = true
      }
      return moved
    },
    async run({ id, args, env = {}, input = null, signal }) {
      checkSeatArgs(args, input)
      if (!LATTICE_PROJECT_ID.test(id)) throw latticeError('LATTICE_PROJECT_INVALID')
      await mkdir(home, { recursive: true, mode: 0o700 })
      // The receipt lookup (L20) reads and is polled: it must not drop the kept catalogue.
      const read = latticeRunReads({ args, input }) || args.slice(0, 3).join(' ') === 'todo operation show'
      // Lattice undoes what a refused command made; no exit code (timeout) may have written.
      const counted = fn => read ? fn() : writing(id, fn, result => result.exitCode === 0 || result.exitCode === null)
      if (input === null) return counted(() => spawnRun(args, home, envOf(id, env), undefined, signal))
      const temp = await mkdtemp(join(tmpdir(), 'lattice-input-'))
      try {
        const file = join(temp, 'input.json')
        await writeFile(file, JSON.stringify(input), { mode: 0o600 })
        return await counted(() => spawnRun(args.includes(INPUT_TOKEN) ? args.map(arg => arg === INPUT_TOKEN ? file : arg) : [...args, '--input', file], home, envOf(id, env)))
      } finally { await rm(temp, { recursive: true, force: true }) }
    },
  }
}
