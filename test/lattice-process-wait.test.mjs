import './helpers/no-live-root.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProcessWaitHost } from '../src/members/process-waits.mjs'
import { deadScheduleWaits } from '../src/lattice/wait-alerts.mjs'
import { readSchedules } from '../src/lattice/schedules-read.mjs'
import { nudgeSweep, nudgeMessage, processWaitEntry } from '../src/lattice/nudge.mjs'
import { validateLatticeEffect, validateLatticeEffectResult } from '../src/lattice-protocol.mjs'

// README L30: process waits ride the schedules.read list as pw-* rows.
const wait = (over = {}) => ({ id: 'pw-1', name: 'build', waitState: 'needs_decision', ownerId: 'bot-a', nextRunAt: '2026-12-16T12:00:00Z', leaseCount: 2, startedAt: '2026-12-16T11:00:00Z',
  connect: { project: 'p', plan: 'pl', task: 't1' }, command: 'secret', tail: 'secret', ...over })
const bots = { listForClient: async () => [{ id: 'bot-a' }], listSchedules: async () => [{ id: 's1', name: 'n', enabled: true, nextRunAt: 'x', command: 'secret' }] }

test('schedules.read adds live pw rows only, never the command or tail, and the validators accept them', async () => {
  const value = await readSchedules(bots, async () => [wait(), wait({ id: 'pw-2', waitState: 'closed' }), wait({ id: 'pw-3', waitState: 'running' })])
  assert.deepEqual(value.schedules.map(item => item.id), ['s1', 'pw-1', 'pw-3'])
  assert.deepEqual(value.schedules[1], { id: 'pw-1', name: 'build', enabled: true, nextRunAt: '2026-12-16T12:00:00Z', source: 'process_wait', waitState: 'needs_decision', ownerId: 'bot-a', leaseCount: 2, startedAt: '2026-12-16T11:00:00Z', connect: { project: 'p', plan: 'pl', task: 't1' } })
  assert.ok(!JSON.stringify(value).includes('secret'))
  validateLatticeEffectResult('schedules.read', value)
  assert.deepEqual((await readSchedules(bots)).schedules.map(item => item.id), ['s1'], 'no provider: the old answer')
  await assert.rejects(readSchedules(bots, async () => { throw new Error('STORE') }), /STORE/u)
  const cloned = await readSchedules(bots, async () => [wait({ cloneId: '0123456789ab' })])
  assert.equal(cloned.schedules[1].cloneId, '0123456789ab')
  validateLatticeEffectResult('schedules.read', cloned)
  assert.throws(() => validateLatticeEffectResult('schedules.read', { schedules: [{ id: 's1', name: 'n', enabled: true, nextRunAt: 'x', cloneId: 'c' }] }), { code: 'LATTICE_IPC_INVALID' })
  const half = { schedules: [{ id: 'pw-1', name: 'n', enabled: true, nextRunAt: 'x', source: 'process_wait' }] }
  assert.throws(() => validateLatticeEffectResult('schedules.read', half), { code: 'LATTICE_IPC_INVALID' })
  validateLatticeEffect('processWaits.taskEnded', { ids: ['pw-1'] })
  assert.throws(() => validateLatticeEffect('processWaits.taskEnded', { ids: ['s1'] }), { code: 'LATTICE_INVALID' })
  validateLatticeEffectResult('processWaits.taskEnded', { accepted: ['pw-1'] })
})

test('a live pw wait is never a dead schedule, even disabled with no next run; a missing one still is', () => {
  const waiting = [{ task_ref: 'task:p/pl/t1', direct_waits: [{ ref: 'schedule:pw-1', kind: 'schedule' }, { ref: 'schedule:pw-gone', kind: 'schedule' }] }]
  const dead = deadScheduleWaits(waiting, [{ id: 'pw-1', name: 'b', enabled: false, nextRunAt: null, source: 'process_wait' }])
  assert.deepEqual(dead.map(item => item.schedule_id), ['pw-gone'])
})

const row = (over = {}) => ({ id: 'pw-1', name: 'build', enabled: true, nextRunAt: 'x', source: 'process_wait', waitState: 'needs_decision', ownerId: 'bot-a', leaseCount: 2, startedAt: new Date(Date.now() - 90_000).toISOString(), connect: { project: 'p', plan: 'pl', task: 't1' }, ...over })
const rig = (opts = {}) => {
  const sent = [], logs = [], clock = { t: 1_000_000 }
  const effect = async (method, params) => method === 'turns.lastEndedAt' ? Promise.reject(new Error('old body')) : method === 'turns.read' ? { turns: opts.turns ?? {} } : method === 'claude.load' ? {} : (sent.push(params), { delivery: 'queued' })
  const again = new Map(), laneOf = id => id === 'bot-a' ? 'bot-a' : id === 'owner' ? 'owner' : null
  return { sent, logs, clock, run: waits => nudgeSweep([], { waits, laneOf, log: line => logs.push(line), effect, again, clock: () => clock.t, fresh: async entries => entries }) }
}

test('needs_decision nudge: ownerId only, the wait text, never can-start; backs off by id and leaseCount; no owner is skipped', async () => {
  const x = rig(), entry = processWaitEntry(row(), Date.now())
  assert.ok(entry.wait.elapsedSec >= 89)
  await x.run([entry])
  assert.equal(x.sent.length, 1); assert.equal(x.sent[0].target, 'bot-a')
  assert.match(x.sent[0].message, /^Lattice: you are not running, and a background process/u)
  assert.match(x.sent[0].message, /pw-1 「build」: lease 2, running \d+s, connected to p\/pl\/t1/u)
  assert.match(x.sent[0].message, /extend_process_wait .* cancel_process_wait/u)
  assert.ok(!/can start|lattice todo/u.test(x.sent[0].message))
  x.clock.t += 10_000; await x.run([entry]); assert.equal(x.sent.length, 1, 'again-window')
  x.clock.t += 60_000; await x.run([processWaitEntry(row({ leaseCount: 3 }), Date.now())]); assert.equal(x.sent.length, 2, 'a new lease resets the window')
  await x.run([processWaitEntry(row({ id: 'pw-9', ownerId: 'bot-gone' }), Date.now()), processWaitEntry(row({ id: 'pw-8', ownerId: 'owner' }), Date.now())])
  assert.equal(x.sent.length, 2); assert.equal(x.logs.filter(line => line.includes('no-owner')).length, 2)
  const busy = rig({ turns: { 'bot-a': 'working' } }); await busy.run([entry]); assert.equal(busy.sent.length, 0, 'a working Bot is not prompted')
})

test('core.nudge: a pw wait whose task is done on a verified chart is reported once as taskEnded; an unread chart or open task is not', async () => {
  const { createLatticeCore } = await import('../src/lattice/core.mjs')
  const read = status => ({ state: 'verified', next_ready: [], store: { members: [{ plan: { plan_key: 'pl', phases: [{ phase_id: 'ph1', title: 'P', gate_policy: 'light' }], tasks: [{ task_id: 't1', kind: 'task', title: 'x', phase_id: 'ph1', lane: 'bot-z' }] },
    tasks: [{ task_id: 't1', status }], phases: [{ phase_id: 'ph1', status: 'open' }], coordination: { mode: 'conversation', declared_by: { agent: 'bot-a' } }, activity: { first: { at: '2026-12-03T00:00:00Z', agent: 'bot-a' } } }] } })
  const run = async (status, rows) => {
    const ended = [], cli = { coordinator: async () => ({ state: 'absent' }), list: async () => [{ id: 'p', name: 'P', createdBy: 'bot-a', source: 't' }], sources: async ids => new Map(ids.map(id => [id, 't'])), readNewsRecord: async () => ({}), writeNewsRecord: async () => {},
      readOwnerRecord: async () => ({}), writeOwnerRecord: async () => {}, runHost: async () => read(status), displayRead: async () => read(status), run: async () => ({ exitCode: 0, stdout: JSON.stringify(read(status)), stderr: '' }) }
    const core = createLatticeCore({ cli, firstNudgeMs: 0, log: () => {} })
    const effect = async (method, params) => method === 'members.list' ? { members: [{ id: 'bot-a', name: 'a', color: 'c', avatarVersion: 'v', deleting: false }] } : method === 'claude.load' ? {} : method === 'turns.read' ? { turns: {} }
      : method === 'schedules.read' ? { schedules: rows } : method === 'processWaits.taskEnded' ? (ended.push(params.ids), { accepted: params.ids }) : { delivery: 'queued' }
    await core.nudge({ projectIds: ['p'] }, effect); await core.nudge({ projectIds: ['p'] }, effect)
    return ended
  }
  const rows = [row({ waitState: 'running' })]
  assert.deepEqual(await run('done', rows), [['pw-1']], 'sent once, not again after it was accepted')
  assert.deepEqual(await run('in-progress', rows), [])
  assert.deepEqual(await run('done', [row({ waitState: 'running', connect: { project: 'other', plan: 'pl', task: 't1' } })]), [], 'a chart that is not read is never judged ended')
})

test('nudgeMessage: waits and tasks share one message within the limit; waits that do not fit are counted without can-start', () => {
  const waits = Array.from({ length: 30 }, (_, i) => processWaitEntry(row({ id: 'pw-' + i, name: 'n'.repeat(80) }), Date.now()))
  const card = { projectId: 'p', card: { plan: 'pl', taskId: 't2', title: 'x', state: 'ready' } }
  const text = nudgeMessage([...waits, card], true)
  assert.ok(text.length <= 4000); assert.match(text, /more process waits: call list_process_waits/u); assert.match(text, /pl\/t2 「x」: can start/u)
  assert.ok(!/can start/u.test(nudgeMessage(waits, false)))
})

// Live bug 2026-12-17 (pw-557cc6e7, pw-eaf7748a): the facade passes the ARRAY ProcessWaitHost.readSchedules() returns; it used to be ignored, so a running wait read as missing (deleted).
test('schedules.read: the real ProcessWaitHost rows reach the list, and a running wait is not a dead schedule', async () => {
  const host = new ProcessWaitHost({ file: join(mkdtempSync(join(tmpdir(), 'pw-')), 'pw.json'), registry: { get: id => ({ id, project: '/proj' }) }, messenger: { sendmessage: async () => {} },
    runLattice: async () => ({ ok: true, value: { result: {} } }), runCommand: () => new Promise(() => {}), bootId: 'b', now: () => new Date('2026-12-16T00:00:00Z'), log() {}, killGroup: async () => {} })
  const { wait: started } = await host.startWait({ ownerId: 'bot-a', name: 'ci', command: 'true', checkAfterMinutes: 5, connect: { project: 'p', plan: 'pl', task: 't1' } })
  const value = await readSchedules(bots, host.readSchedules())
  const row = value.schedules.find(item => item.id === started.id)
  assert.equal(row?.source, 'process_wait')
  assert.equal(row.waitState, 'running')
  validateLatticeEffectResult('schedules.read', value)
  const waiting = [{ task_ref: 'task:p/pl/t1', direct_waits: [{ ref: 'schedule:' + started.id }] }]
  assert.deepEqual(deadScheduleWaits(waiting, value.schedules), [])
  assert.equal(deadScheduleWaits(waiting, [])[0].state, 'missing (deleted)')
  await assert.rejects(readSchedules(bots, [{ id: 'pw-9', status: 'running' }]), { code: 'LATTICE_EFFECT_FAILED' })
})
