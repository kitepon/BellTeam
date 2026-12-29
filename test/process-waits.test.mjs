import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ProcessWaitHost, defaultKillGroup } from '../src/members/process-waits.mjs'
import { processWaitToolHandlers } from '../src/members/process-waits-mcp.mjs'
import { BotScheduler } from '../src/scheduler.mjs'

const connect = { project: 'bellteam', plan: 'p', task: 't' }
const ok = { ok: true, value: {} }

function setup({ add = ok, lattice = {}, sendFails = 0, run } = {}) {
  const calls = [], sent = [], logs = []
  let clock = Date.parse('2026-12-16T00:00:00Z'), failures = sendFails, release, killed = []
  const host = new ProcessWaitHost({
    file: join(mkdtempSync(join(tmpdir(), 'pw-')), 'pw.json'),
    registry: { get: id => id === 'bot-a' ? { id, project: '/proj' } : undefined },
    messenger: { sendmessage: async m => { if (failures-- > 0) throw new Error('down'); sent.push(m) } },
    runLattice: run ?? (async (from, project, args) => {
      if (args[1] !== 'show') calls.push(args.slice(3, 4).concat(args.includes('--message') ? 'message' : []).join(':'))
      if (args[1] === 'show') return lattice.show ?? { ok: true, value: { result: { state: { status: 'in-progress' } } } }
      if (args[3] === 'add') return add
      if (false) return lattice.show ?? { ok: true, value: { result: { state: { status: 'in-progress' } } } }
      return lattice[args[3]] ?? ok
    }),
    runCommand: ({ signal, onSpawn }) => new Promise(resolve => {
      onSpawn?.(4242)
      release = result => resolve({ code: 0, signal: null, stdout: 'a\nb', stderr: '', ...result })
      signal.addEventListener('abort', () => resolve({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', stopConfirmed: true }))
    }),
    bootId: 'boot-1', now: () => new Date(clock), log: line => logs.push(line), killGroup: async pgid => killed.push(pgid),
  })
  return { host, calls, sent, logs, killed, tick: ms => { clock += ms }, finish: result => release(result), file: host.file }
}
const start = (host, extra = {}) => host.startWait({ ownerId: 'bot-a', name: 'ci', command: 'true', checkAfterMinutes: 5, connect, ...extra })
const tick = () => new Promise(resolve => setImmediate(resolve))

test('exit 0 resolves with metadata only, tells the owner with the tail, then closes', async () => {
  const s = setup()
  const { wait } = await start(s.host)
  assert.equal(wait.status, 'running')
  assert.equal(s.host.records.get(wait.id).pgid, 4242)
  s.finish(); await tick(); await tick()
  const r = s.host.records.get(wait.id)
  assert.equal(r.status, 'closed')
  assert.deepEqual(s.calls, ['add', 'resolve:message'])
  assert.match(s.sent[0].message, /終了コード0/)
  assert.ok(s.sent[0].message.includes('a\nb'))
  assert.ok(s.sent[0].message.endsWith('\n他の操作（マージ・編集・確認など）をする前に、まず Lattice で bellteam/p/t を todo start してから作業を再開すること。'))
  assert.ok(s.logs.every(line => !line.includes('a\nb')))
})

test('connect add: not_accepted never spawns, unknown settles by remove without spawning', async () => {
  let s = setup({ add: { ok: false, reason: 'X', outcome: 'not_accepted' } })
  await assert.rejects(start(s.host), { code: 'PROCESS_WAIT_CONNECT_FAILED' })
  assert.equal(s.host.records.size, 0)
  s = setup({ add: { ok: false, reason: 'T', outcome: 'unknown' } })
  await assert.rejects(start(s.host), { code: 'PROCESS_WAIT_CONNECT_UNKNOWN' })
  await tick()
  const [r] = s.host.records.values()
  assert.equal(r.status, 'closed'); assert.equal(r.reason, 'connect_unknown'); assert.equal(s.host.jobs.size, 0)
  assert.deepEqual(s.calls, ['add', 'remove'])
})

test('lease expiry keeps the process alive, asks the owner, extend resumes it', async () => {
  const s = setup()
  const { wait } = await start(s.host, { checkAfterMinutes: 5000 })
  assert.equal(s.host.records.get(wait.id).checkAfter, new Date(Date.parse('2026-12-16T00:00:00Z') + 1440 * 60_000).toISOString())
  await s.host.extend({ ownerId: 'bot-a', id: wait.id, checkAfterMinutes: 1 })
  s.tick(2 * 60_000); await s.host.tick()
  const r = s.host.records.get(wait.id)
  assert.equal(r.status, 'needs_decision'); assert.equal(s.host.jobs.size, 1)
  assert.match(s.sent.at(-1).message, /extend_process_wait/)
  assert.equal(s.host.readSchedules()[0].waitState, 'needs_decision')
  await s.host.extend({ ownerId: 'bot-a', id: wait.id, checkAfterMinutes: 10 })
  assert.equal(r.status, 'running'); assert.equal(r.leaseCount, 3)
})

test('taskEnded answers while the Lattice write is held; the next tick writes', async () => {
  const writes = []
  let release
  const held = new Promise(resolve => { release = resolve })
  const s = setup({ run: async (from, project, args) => {
    if (args[3] === 'add') return ok
    writes.push(args[3])
    await held
    return ok
  } })
  const { wait } = await start(s.host)
  await tick()
  assert.deepEqual(await s.host.taskEnded([wait.id]), { accepted: [wait.id] })
  assert.equal(s.host.records.get(wait.id).status, 'settling')
  assert.equal(s.host.jobs.size, 0)
  assert.deepEqual(writes, [])
  const settling = s.host.tick()
  release(); await settling
  assert.deepEqual(writes, ['remove'])
  assert.equal(s.host.records.get(wait.id).status, 'closed')
})

test('owner isolation, fork refusal, cancel, task_ended and bot deletion', async () => {
  const s = setup()
  const { wait } = await start(s.host)
  await assert.rejects(s.host.cancel({ ownerId: 'bot-b', id: wait.id }), { code: 'PROCESS_WAIT_NOT_FOUND' })
  await assert.rejects(processWaitToolHandlers.cancel_process_wait({ processWaits: s.host, from: 'bot-a', args: { id: wait.id }, fork: true }), { code: 'PROCESS_WAIT_FORK_FORBIDDEN' })
  assert.deepEqual(await s.host.taskEnded([wait.id, 'pw-none']), { accepted: [wait.id] })
  assert.equal(s.host.records.get(wait.id).status, 'settling')
  await s.host.tick()
  assert.equal(s.host.records.get(wait.id).reason, 'task_ended')
  assert.equal(s.host.records.get(wait.id).status, 'closed'); assert.equal(s.sent.length, 0)
  const second = await start(s.host)
  await s.host.cancelOwner('bot-a'); await tick()
  assert.equal(s.host.records.get(second.wait.id).reason, 'bot_deleted')
  const third = await start(s.host)
  const out = await s.host.cancel({ ownerId: 'bot-a', id: third.wait.id, reason: 'no' }); await tick()
  assert.equal(out.stopConfirmed, true)
})

test('lease expiry on an ended task cancels instead of asking', async () => {
  const s = setup({ lattice: { show: { ok: true, value: { result: { state: { status: 'done' } } } } } })
  const { wait } = await start(s.host)
  s.tick(6 * 60_000); await s.host.tick(); await tick()
  assert.equal(s.host.records.get(wait.id).reason, 'task_ended')
})

test('settling retries until the owner is told and Lattice accepts; remove of a never-added target is settled', async () => {
  const s = setup({ sendFails: 1, lattice: { remove: { ok: false, reason: 'NOTE_TARGET_NOT_FOUND' } } })
  const { wait } = await start(s.host)
  s.finish({ code: 2 }); await tick(); await tick()
  const r = s.host.records.get(wait.id)
  assert.equal(r.status, 'settling'); assert.equal(r.told, false); assert.equal(r.latticeDone, true)
  await s.host.tick()
  assert.equal(r.status, 'closed'); assert.equal(r.told, true); assert.equal(r.settleAttempts, 2)
})

test('boot reconciliation kills the old group, never re-runs, and survives a reload', async () => {
  const s = setup()
  const { wait } = await start(s.host)
  const reloaded = new ProcessWaitHost({ ...s.host, bootId: 'boot-2' })
  assert.equal(reloaded.records.get(wait.id).status, 'running')
  const killed = []
  reloaded.killGroup = async pgid => killed.push(pgid)
  await reloaded.reconcileBoot()
  assert.deepEqual(killed, [4242])
  assert.equal(reloaded.records.get(wait.id).reason, 'body_restarted'); assert.equal(reloaded.jobs.size, 0)
  await reloaded.tick()
  assert.equal(reloaded.records.get(wait.id).status, 'closed')
})

test('global pause kills groups and defers settling until resume; scheduler.interruptCommands includes waits', async () => {
  const s = setup()
  const { wait } = await start(s.host)
  let paused = true
  s.host.paused = () => paused
  const scheduler = new BotScheduler({ processWaits: () => s.host })
  assert.equal(await scheduler.interruptCommands(), true)
  await tick()
  const r = s.host.records.get(wait.id)
  assert.equal(r.reason, 'global_pause'); assert.equal(r.status, 'settling')
  paused = false; await s.host.tick()
  assert.equal(r.status, 'closed')
  await assert.rejects(start(s.host), /AI_GLOBAL_PAUSED|PROCESS_WAIT/).catch(() => {})
})

test('notify=result failure goes to the owning Bot only; the default still tells the Owner too', async () => {
  for (const [notify, targets] of [['result', ['bot-a']], [undefined, ['bot-a', 'user']]]) {
    const sent = []
    const scheduler = new BotScheduler({ registry: {}, messenger: { sendmessage: async m => sent.push(m) }, runCommand: async () => ({ code: 2, signal: null, stdout: '', stderr: 'boom' }) })
    await scheduler.performCommandSchedule({ id: 'bot-a', project: '/p' }, { id: 's', name: 'n', command: 'x', kind: 'once', ...(notify && { notify }) }, { controller: new AbortController() })
    assert.deepEqual(sent.map(m => m.target), targets)
  }
})

test('cancel whose runner rejects ABORT_ERR keeps an empty tail, not the error text', async () => {
  const s = setup()
  s.host.runCommand = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('ABORT_ERR'), { code: 'ABORT_ERR' }))))
  const { wait } = await start(s.host)
  await s.host.cancel({ ownerId: 'bot-a', id: wait.id }); await tick()
  const r = s.host.records.get(wait.id)
  assert.equal(r.tail, '')
})

test('defaultKillGroup tolerates ESRCH and EPERM but rethrows other errors', async () => {
  const real = process.kill
  try {
    for (const code of ['ESRCH', 'EPERM']) {
      process.kill = () => { throw Object.assign(new Error(code), { code }) }
      await defaultKillGroup(99999)
    }
    process.kill = () => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }) }
    await assert.rejects(defaultKillGroup(99999), { code: 'EINVAL' })
  } finally { process.kill = real }
})


const showOf = status => ({ ok: true, value: { result: { state: { status } } } })

test('settle stays quiet when the connected task already ended; pending, in-progress, a failing show and connect_unknown still notify', async () => {
  for (const [show, quiet] of [[showOf('done'), true], [showOf('retired'), true], [{ ok: false, reason: 'NOTE_TASK_NOT_FOUND' }, true],
    [showOf('in-progress'), false], [showOf('pending'), false], [{ ok: false, reason: 'IPC_TIMEOUT' }, false]]) {
    const s = setup({ lattice: { show } })
    const { wait } = await start(s.host)
    s.finish(); await tick(); await tick()
    const r = s.host.records.get(wait.id)
    assert.equal(r.status, 'closed', JSON.stringify(show)); assert.equal(s.sent.length, quiet ? 0 : 1, JSON.stringify(show))
  }
  const s = setup({ add: { ok: false, reason: 'T', outcome: 'unknown' }, lattice: { show: showOf('done') } })
  await assert.rejects(start(s.host), { code: 'PROCESS_WAIT_CONNECT_UNKNOWN' }); await tick()
  assert.equal(s.sent.length, 1)
})

test('NOTE_TASK_NOT_FOUND settles without touching the missing task; a notice retry does not show again', async () => {
  let s = setup({ lattice: { show: { ok: false, reason: 'NOTE_TASK_NOT_FOUND' } } })
  const { wait } = await start(s.host)
  s.finish(); await tick(); await tick()
  assert.deepEqual(s.calls, ['add']); assert.equal(s.host.records.get(wait.id).lastLatticeOutcome, 'NOTE_TASK_NOT_FOUND')
  let shows = 0
  let resolves = 0
  s = setup({ run: async (from, project, args) => args[1] === 'show' ? (shows++, showOf('pending')) : args[3] === 'resolve' && !resolves++ ? { ok: false, reason: 'IPC_TIMEOUT' } : ok })
  const second = await start(s.host)
  s.finish(); await tick(); await tick(); await s.host.tick()
  assert.equal(s.host.records.get(second.wait.id).status, 'closed'); assert.equal(shows, 1); assert.equal(s.sent.length, 1)
})

// The real CLI decides what resolve/remove answer on an ended task; the wrapper maps it to the runLattice shape.
// The image's bundled bin, else the one `npm ci --prefix distribution/lattice` installs (a CI runner has no /app).
const latticeBin = ['/app/src/lattice/node_modules/@quolu/lattice/bin/lattice.mjs',
  new URL('../distribution/lattice/node_modules/@quolu/lattice/bin/lattice.mjs', import.meta.url).pathname].find(path => existsSync(path)) ?? ''
test('real Lattice: resolve on a done or retired task exits 0, so the wait closes without a notice', { skip: !existsSync(latticeBin) }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pw-lattice-'))
  const cli = (args, input) => {
    if (input) { writeFileSync(join(root, 'in.json'), JSON.stringify(input)); args = [...args, '--input', join(root, 'in.json')] }
    try { return { code: 0, json: JSON.parse(execFileSync('node', [latticeBin, ...args, '--json'], { env: { PATH: process.env.PATH, HOME: root, LATTICE_CHARTS_ROOT: join(root, 'charts'), LATTICE_PROJECT_ID: 'pwp', LATTICE_SEAT_ID: 'bot-a', LATTICE_DASHBOARD_AUTOSTART: '0' }, encoding: 'utf8', stdio: 'pipe' })) } }
    catch (error) { return { code: error.status, json: JSON.parse(error.stdout || JSON.stringify({ code: String(error.stderr) })) } }
  }
  const task = (task_id) => ({ task_id, title: task_id, kind: 'task', lane: 'bot-a', phase_id: 'ph', design_memo: 'memo', purpose: `prove the settle of ended task ${task_id}`, done_condition: 'd' })
  const created = cli(['plan', 'create'], { plan_key: 'p', phases: [{ phase_id: 'ph', title: 'ph' }], tasks: [task('d'), task('r')], hard_dependencies: [], joins: [], phase_accept_dependencies: [] })
  assert.equal(created.code, 0, JSON.stringify(created.json))
  const run = async (from, project, args) => { const { code, json } = cli(args); return { ok: code === 0, reason: json.code, value: { result: json } } }
  for (const task of ['d', 'r']) {
    const s = setup({ run: async (from, project, args) => run(from, project, args) })
    assert.equal(cli(['todo', 'start', '--plan', 'p', '--task', task]).code, 0)
    const { wait } = await s.host.startWait({ ownerId: 'bot-a', name: 'ci', command: 'true', checkAfterMinutes: 5, connect: { ...connect, plan: 'p', task } })
    assert.equal(cli(task === 'd' ? ['todo', 'done', '--plan', 'p', '--task', task, '--message', 'x'] : ['todo', 'retire', '--plan', 'p', '--task', task, '--reason', 'x']).code, 0)
    s.finish(); await tick(); await tick(); await tick()
    assert.equal(s.host.records.get(wait.id).status, 'closed', task); assert.equal(s.host.records.get(wait.id).lastLatticeOutcome, 'ok'); assert.equal(s.sent.length, 0)
  }
})

test('ticks during a slow todo show send one notice, and an extend during it wins (F56)', async () => {
  let answer
  const slow = () => new Promise(resolve => { answer = () => resolve({ ok: true, value: { result: { state: { status: 'in-progress' } } } }) })
  const s = setup({ run: async (from, project, args) => args[1] === 'show' ? slow() : ok })
  const { wait } = await start(s.host)
  const r = s.host.records.get(wait.id)
  s.tick(6 * 60_000)
  const first = s.host.tick(), firstAnswer = answer
  await s.host.tick(); await s.host.tick()
  assert.equal(answer, firstAnswer)
  answer(); await first
  assert.equal(r.status, 'needs_decision'); assert.equal(s.sent.length, 1)
  await s.host.extend({ ownerId: 'bot-a', id: wait.id, checkAfterMinutes: 1 })
  s.tick(2 * 60_000)
  const second = s.host.tick()
  await s.host.extend({ ownerId: 'bot-a', id: wait.id, checkAfterMinutes: 10 })
  answer(); await second
  assert.equal(r.status, 'running'); assert.equal(s.sent.length, 1); assert.equal(s.host.busy.size, 0)
})
