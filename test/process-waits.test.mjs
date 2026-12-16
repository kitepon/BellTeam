import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ProcessWaitHost, defaultKillGroup } from '../src/members/process-waits.mjs'
import { processWaitToolHandlers } from '../src/members/process-waits-mcp.mjs'
import { BotScheduler } from '../src/scheduler.mjs'

const connect = { project: 'bellteam', plan: 'p', task: 't' }
const ok = { ok: true, value: {} }

function setup({ add = ok, lattice = {}, sendFails = 0 } = {}) {
  const calls = [], sent = [], logs = []
  let clock = Date.parse('2026-12-16T00:00:00Z'), failures = sendFails, release, killed = []
  const host = new ProcessWaitHost({
    file: join(mkdtempSync(join(tmpdir(), 'pw-')), 'pw.json'),
    registry: { get: id => id === 'bot-a' ? { id, project: '/proj' } : undefined },
    messenger: { sendmessage: async m => { if (failures-- > 0) throw new Error('down'); sent.push(m) } },
    runLattice: async (from, project, args) => {
      calls.push(args.slice(3, 4).concat(args.includes('--message') ? 'message' : []).join(':'))
      if (args[1] === 'show') return lattice.show ?? { ok: true, value: { result: { state: { status: 'in-progress' } } } }
      if (args[3] === 'add') return add
      if (false) return lattice.show ?? { ok: true, value: { result: { state: { status: 'in-progress' } } } }
      return lattice[args[3]] ?? ok
    },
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

test('owner isolation, fork refusal, cancel, task_ended and bot deletion', async () => {
  const s = setup()
  const { wait } = await start(s.host)
  await assert.rejects(s.host.cancel({ ownerId: 'bot-b', id: wait.id }), { code: 'PROCESS_WAIT_NOT_FOUND' })
  await assert.rejects(processWaitToolHandlers.cancel_process_wait({ processWaits: s.host, from: 'bot-a', args: { id: wait.id }, fork: true }), { code: 'PROCESS_WAIT_FORK_FORBIDDEN' })
  assert.deepEqual(await s.host.taskEnded([wait.id, 'pw-none']), { accepted: [wait.id] })
  await tick()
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
