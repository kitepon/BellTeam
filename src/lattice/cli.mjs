import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseWaitAlerts } from './wait-alerts.mjs'
import { gitAuthEnv } from './diagram-gate.mjs'
import { LATTICE_PROJECT_ID, latticeCliCode, latticeError, latticeRunReads, validLatticeName } from '../lattice-protocol.mjs'

export const SEAT_COMMANDS = ['plan', 'todo', 'status', 'session-context', 'help', '--help', '--version']
// stderr keeps 64 KiB: Lattice's JSON refusals (lattice.cli_error.v2) list every problem and run past 4 KiB on a 20-task plan.
// 64 MiB = Lattice's own DISPLAY_CHECKPOINT_MAX_BYTES; bellteam's display read was 17.5 MB on 2026-11-19 (a453, it passed the old 16 MiB cap). A larger output reads as LATTICE_CLI_BAD_JSON (README).
const STDOUT_LIMIT = 64 * 1024 * 1024, STDERR_LIMIT = 64 * 1024
// Age at which a list starts a full read behind the kept catalogue (README L6a); above the 60 s sweep, whose own read normally replaces the copy first.
const KEPT_LIST_MS = 90000
// Age up to which a token already learned answers a chart open and the daily connection check with no K2 (README L4d).
const HELD_MS = 60000
// Who asked for a K1 / K2 / K3 run, for the one count line a minute. A run shared by several callers counts for the one that started it.
const caller = new AsyncLocalStorage()
export const asCaller = (name, fn) => caller.run(name, fn)
// Named protection: Lattice's host commands (setup, hooks, bridge, dashboard, run, sensor, charts, chart) would act as the server uid.
// The module calls its own host commands (K1, K2, K4, K7) through `host`, never through a seat's args.
// SEC-173 (d): flags whose value Lattice opens as a FILE. A remote seat or fork must not name a path of the server (`--evidence /etc/passwd`);
// the only file a seat reaches is the tool's own `input` object, written by the module and named by `@input` (README L3). Refused as `--flag`, `--flag=x` and a value other than `@input`.
// shortcut: matches any arg token, so a `--message` text that is exactly `--input` is refused too; upgrade if a caller needs it.
const FILE_FLAGS = new Set(['--input', '--evidence', '--test-result', '--realized', '--planned', '--file', '--plan-input', '--review', '--request', '--witness'])
export function checkSeatArgs(args, input = null) {
  if (args[0] === 'todo' && args[1] === 'block') throw latticeError('LATTICE_COMMAND_NOT_SEAT_SURFACE')
  if (!SEAT_COMMANDS.includes(args[0])) throw Object.assign(latticeError('LATTICE_COMMAND_NOT_SEAT_SURFACE'), { detail: `allowed: ${SEAT_COMMANDS.join(', ')}` })
  // README K5: these three move files to or from a server path or delete them for good; retention calls them as the host.
  if (args[0] === 'todo' && args[1] === 'archive' && ['export', 'remove', 'restore'].includes(args[2]))
    throw Object.assign(latticeError('LATTICE_COMMAND_NOT_SEAT_SURFACE'), { detail: `todo archive ${args[2]} is not on the seat surface; data retention runs it` })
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
  stateDir = '/srv/bellteam/state/lattice-module', spawnImpl = spawn, timeoutMs = 60000, now = Date.now, diagramEnv = () => ({}),
  countMs = 60000, writeCounts = line => process.stderr.write(line) } = {}) {
  const runs = new Map(), sites = new Map()
  let countTimer = null
  const listCounts = map => [...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, count]) => `${key}=${count}`).join(' ')
  const count = kind => {
    const site = `${kind}@${caller.getStore() ?? 'other'}`
    runs.set(kind, (runs.get(kind) ?? 0) + 1); sites.set(site, (sites.get(site) ?? 0) + 1)
    countTimer ??= setTimeout(() => {
      countTimer = null
      const line = `BellTeam lattice reads ${Math.round(countMs / 1000)}s pid=${process.pid}: ${listCounts(runs)} | ${listCounts(sites)}\n`
      runs.clear(); sites.clear()
      writeCounts(line)
    }, countMs).unref()
  }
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
  const recordFile = join(stateDir, 'owner-decisions.json'), newsFile = join(stateDir, 'connection-news.json'), waitAlertFile = join(stateDir, 'wait-alerts.json') // README L28
  const auditFile = join(stateDir, 'connection-audit.json') // README "Connection checks"
  const archiveFile = join(stateDir, 'archived-charts.json') // README L4c
  const retractHoldFile = join(stateDir, 'retract-holds.json') // README "Retract hold"
  // Only a missing path means "nothing yet"; any other I/O error is LATTICE_UNAVAILABLE and nothing is cached.
  const failed = (error, missing = ['ENOENT', 'ENOTDIR']) => { if (missing.includes(error?.code)) return null; throw Object.assign(latticeError(/^[A-Z0-9]{1,16}$/u.test(error?.code) ? `LATTICE_IO_${error.code}` : 'LATTICE_IO_FAILED', 503), { detail: error?.code ?? 'EIO' }) }

  // No spawn gate (README L3, Owner 2026-12-28): every call starts its child at once.
  // Probes asked in the same turn share one child: it takes the ids of every caller of that turn, so an answer is never older than its call.
  const pendingProbes = new Map()
  function joinQueued(kind, ids, run) {
    let entry = pendingProbes.get(kind)
    if (!entry) {
      const wanted = new Set()
      entry = { wanted, done: Promise.resolve().then(() => { pendingProbes.delete(kind); return run([...wanted]) }) }
      pendingProbes.set(kind, entry)
    }
    for (const id of ids) entry.wanted.add(id)
    return entry.done
  }
  // Code chart maintenance runs one at a time; nothing else waits for it.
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
  const envOf = (id, env) => ({ PATH: process.env.PATH, HOME: home, LATTICE_DASHBOARD_AUTOSTART: '0', LATTICE_CHARTS_ROOT: chartsRoot, GIT_CONFIG_NOSYSTEM: '1', ...diagramEnv(id),
    ...(id ? { LATTICE_PROJECT_ID: id } : {}), ...env })
  async function host(id, args, env = {}, limitMs, spawnHost = spawnOne, signal) {
    await mkdir(home, { recursive: true, mode: 0o700 })
    const result = await spawnHost(args, home, envOf(id, env), limitMs, signal)
    let value
    try { value = JSON.parse(result.stdout) } catch {}
    if (result.exitCode !== 0 || value === undefined) throw Object.assign(latticeError(latticeCliCode(result.exitCode, result.stderr), 503), { detail: result.exitCode === null ? result.stderr.trim().slice(0, 64) : `EXIT_${result.exitCode}` })
    return value
  }
  // README L6a. Only this child writes the store (it is the server uid's own), so its own writes say which kept rows are out of date.
  // A kept row with `source: undefined` is being re-read; null stays Lattice's "unreadable".
  let writeSeq = 0, drops = 0, reads = 0, reading = 0, kept, catalogue
  const lastWrite = new Map(), activeWrites = new Map()
  // README L4d: chart id -> the newest token learned with no write of the chart since ({source: null} = K2 said no chart).
  const tokens = new Map()
  const hold = (id, source, at, listed = false) => { if (!(tokens.get(id)?.at > at)) tokens.set(id, { source, at, listed }) }
  const drop = () => {
    drops++; kept = catalogue = undefined
    for (const [id, token] of tokens) if (token.listed) tokens.delete(id)
  }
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

  // README L4a: chart id -> the running K2 probe that covers it, and the chart's write sequence when it started.
  const probing = new Map()
  // K2: change tokens of the given charts; null = no chart. Every answer also brings kept rows up to date.
  async function sources(list) {
    const wanted = list.filter(id => LATTICE_PROJECT_ID.test(id))
    if (!wanted.length) return new Map()
    const shared = new Map(), missing = []
    for (const id of wanted) {
      const probe = probing.get(id)
      if (probe && probe.seq === lastWrite.get(id)) shared.set(id, probe.answer)
      else missing.push(id)
    }
    if (missing.length) {
      const answer = joinQueued('source', missing, ids => {
        const asked = new Map(ids.map(id => [id, lastWrite.get(id)]))
        count('K2')
        const askedAt = now()
        const run = host(null, ['charts', 'source', ...ids.flatMap(id => ['--project', id]), '--json'], {}).then(value => {
          // An answer asked before a later write of the chart never replaces its row.
          for (const id of ids) if (!activeWrites.has(id) && lastWrite.get(id) === asked.get(id)) {
            if (value.charts && id in value.charts) hold(id, value.charts[id], askedAt)
            learn(id, value.charts?.[id] ?? null)
          }
          return value
        })
        const clear = () => { for (const id of ids) if (probing.get(id)?.answer === run) probing.delete(id) }
        for (const id of ids) probing.set(id, { seq: asked.get(id), answer: run })
        run.then(clear, clear)
        return run
      })
      for (const id of missing) shared.set(id, answer)
    }
    return new Map(await Promise.all(wanted.map(async id => [id, (await shared.get(id)).charts?.[id] ?? null])))
  }
  const reread = id => { if (!activeWrites.has(id)) asCaller('reread', () => sources([id])).catch(drop) }

  const touch = id => { lastWrite.set(id, ++writeSeq); tokens.delete(id); patchRow(id, { source: undefined }) }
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
  const readCatalogue = async () => {
    const stamp = writeSeq, era = drops, no = ++reads, readAt = now()
    reading++
    let value
    count('K1')
    try { value = await host(null, ['charts', 'list', '--json']) } finally { reading-- }
    const rows = (value.charts ?? []).filter(chart => LATTICE_PROJECT_ID.test(chart?.project_id ?? '')).map(chart => ({
      id: chart.project_id, name: validLatticeName(chart.name) ? chart.name : null,
      createdBy: typeof chart.created_by === 'string' ? chart.created_by : null, source: chart.source ?? null
    }))
    // README L28: the same answer carries Lattice's wait alerts.
    Object.defineProperty(rows, 'waitAlerts', { value: parseWaitAlerts(value) })
    // A read begun before a drop, or older than the kept one, answers its callers only.
    if (era !== drops || kept?.no > no) return rows
    kept = { rows, no, stamp, readAt }
    const shown = new Set(rows.map(row => row.id))
    for (const [id, token] of tokens) if (token.source !== null && !shown.has(id) && token.at <= readAt) tokens.delete(id)
    for (const row of rows) if (row.source !== null && !activeWrites.has(row.id) && !((lastWrite.get(row.id) ?? 0) > stamp)) hold(row.id, row.source, readAt, true)
    const moved = [...lastWrite].filter(([id, seq]) => seq > stamp || activeWrites.has(id)).map(([id]) => id)
    for (const id of moved) patchRow(id, { source: undefined })
    const answer = kept.rows
    for (const id of moved) reread(id)
    return answer
  }
  // K1 single-flight (L4a's rule): a running full read is joined while no write has started or ended since it was asked.
  let listing
  const listFresh = () => {
    if (listing && listing.seq === writeSeq && listing.era === drops) return listing.read
    const made = listing = { seq: writeSeq, era: drops, read: readCatalogue() }
    const clear = () => { if (listing === made) listing = undefined }
    made.read.then(clear, clear)
    return made.read
  }
  const readShared = () => {
    if (catalogue) return catalogue
    const read = listFresh().finally(() => { if (catalogue === read) catalogue = undefined })
    return catalogue = read
  }
  return {
    // K1: every chart under the root in one process: [{id, name, createdBy, source}] (README K1).
    list({ forSummary = false } = {}) {
      if (!forSummary) return joinQueued('list', [], listFresh)
      if (!kept) return readShared()
      // Stale-while-revalidate (L6a): answer now; a failed read behind drops the copy, so the next list reports it.
      const { rows, readAt } = kept
      if (!reading && now() - readAt >= KEPT_LIST_MS) readShared().catch(drop)
      return Promise.resolve(rows)
    },
    sources,
    // The tokens with no process: only when every asked chart has one at most HELD_MS old and no write since; otherwise null.
    held(ids) {
      const answer = new Map()
      for (const id of ids) {
        const token = tokens.get(id)
        if (!token || now() - token.at >= HELD_MS) return null
        answer.set(id, token.source)
      }
      return answer
    },
    exists: async id => LATTICE_PROJECT_ID.test(id) && (await sources([id])).get(id) !== null,
    // K4: the chart's display name; the creator is Lattice's (the seat whose run created the store).
    async setName(id, name, from) {
      const value = await hostWrite(id, ['chart', 'set', '--name', name, '--json'], { LATTICE_SEAT_ID: from })
      patchRow(id, { name })
      return value
    },
    // K7: a code chart bound to its repo, kept current on request (fast-forward only; Lattice's own git and sensor).
    // K4 (0.107.0): lanes whose tasks skip the enforced start gates 1-3; the same value again answers `unchanged`.
    setNoCodeLanes: (id, lanes, signal) => hostWrite(id, ['chart', 'set', '--no-code-lane', lanes.join(','), '--json'], {}, undefined, spawnMaintenance, signal),
    repoBind: (id, url, branch, signal) => hostWrite(id, ['chart', 'repo', 'bind', '--url', url, '--branch', branch, '--json'], {}, undefined, spawnMaintenance, signal),
    repoSync: (id, token = null, repo = null, signal) => hostWrite(id, ['chart', 'repo', 'sync', '--json'], token !== null && repo ? gitAuthEnv(repo, token) : {}, 120000, spawnMaintenance, signal),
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
    // README L4c: which charts have had their finished trees moved out of the working store once.
    readArchiveRecord: () => readRecord(archiveFile),
    writeArchiveRecord: value => writeRecord(archiveFile, value),
    readRetractHoldRecord: () => readRecord(retractHoldFile),
    writeRetractHoldRecord: value => writeRecord(retractHoldFile, value),
    readAuditRecord: () => readRecord(auditFile),
    writeAuditRecord: value => writeRecord(auditFile, value),
    // The record of the retired connection news.
    removeNewsRecord: () => rm(newsFile, { force: true }),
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
    // README "Diagram gate": one listed repository into its bare store; the exit code and Lattice's refusal code. No chart is read.
    async fetchDiagrams(repo, seconds, token = null, extraEnv = {}, signal) {
      await mkdir(home, { recursive: true, mode: 0o700 })
      const { exitCode, stderr } = await spawnOne(['diagrams', 'fetch', '--repo', repo, '--limit-seconds', String(seconds), '--json'], home,
        envOf(null, { ...extraEnv, ...(token === null ? {} : gitAuthEnv(repo, token)) }), (seconds + 5) * 1000, signal)
      let code
      try { code = JSON.parse(stderr.trim().split('\n').at(-1)).code } catch {}
      return { exitCode, ...(typeof code === 'string' && { code }) }
    },
    // README L31: the offload port over one chart's archived plans. A removal is a write of the chart.
    async offload(id, args, { limitMs, write = false } = {}) {
      await mkdir(home, { recursive: true, mode: 0o700 })
      const run = () => spawnOne(['todo', 'archive', ...args], home, envOf(id, { LATTICE_SEAT_ID: 'scheduler' }), limitMs)
      return write ? writing(id, run) : run()
    },
    async run({ id, args, env = {}, input = null, signal }) {
      checkSeatArgs(args, input)
      if (!LATTICE_PROJECT_ID.test(id)) throw latticeError('LATTICE_PROJECT_INVALID')
      await mkdir(home, { recursive: true, mode: 0o700 })
      // The receipt lookup (L20) reads and is polled: it must not drop the kept catalogue.
      // A notice ack is host-local and moves no chart token (L11a): it bumps no write sequence and re-reads no row.
      const read = latticeRunReads({ args, input }) || ['todo operation show', 'todo notice ack'].includes(args.slice(0, 3).join(' '))
      if (args[0] === 'todo' && args[1] === 'display' && args[2] === 'read') count('K3')
      // Lattice undoes what a refused command made; no exit code (timeout) may have written.
      const counted = fn => read ? fn() : writing(id, fn, result => result.exitCode === 0 || result.exitCode === null)
      if (input === null) return counted(() => spawnOne(args, home, envOf(id, env), undefined, signal))
      const temp = await mkdtemp(join(tmpdir(), 'lattice-input-'))
      try {
        const file = join(temp, 'input.json')
        await writeFile(file, JSON.stringify(input), { mode: 0o600 })
        return await counted(() => spawnOne(args.includes(INPUT_TOKEN) ? args.map(arg => arg === INPUT_TOKEN ? file : arg) : [...args, '--input', file], home, envOf(id, env)))
      } finally { await rm(temp, { recursive: true, force: true }) }
    },
  }
}
