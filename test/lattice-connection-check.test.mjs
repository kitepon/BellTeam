import './helpers/no-live-root.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ask, auditTick, connectionState, createEntryCheck, rulesOf, scheduleReason, QUESTIONS, REJECTED_CODE } from '../src/lattice/connection-check.mjs'
import { createLatticeCli } from '../src/lattice/cli.mjs'
import { createLatticeCore } from '../src/lattice/core.mjs'
import { validateLatticeEffect, validateLatticeEffectResult } from '../src/lattice-protocol.mjs'

const answers = (blocks, review = 0, watch = 0) => ({ answers: { blocks_start: { noul: blocks }, non_release_on_store_review: { noul: review }, watch_or_unrelated_hold: { noul: watch } } })
const H = 3_600_000, DAY = 24 * H

test('truth table: the middle band is ok; an answer out of range or missing is unavailable', () => {
  assert.deepEqual(rulesOf(answers(0.5, 0.69, 0.69).answers), [])
  assert.deepEqual(rulesOf(answers(0.3, 0.7, 0.7).answers), ['non_release_on_store_review', 'watch_or_unrelated_hold', 'blocks_start'])
  assert.equal(rulesOf(answers(1.2).answers), null)
  assert.equal(rulesOf({ blocks_start: { noul: 0.1 } }), null)
})

test('routing.decide: every failure is unavailable, and the request passes the effect validator', async () => {
  const sent = []
  assert.deepEqual(await ask(async (method, params) => { validateLatticeEffect(method, params); sent.push(params); return answers(0.1) }, { waitingTask: {} }), ['blocks_start'])
  assert.deepEqual([sent[0].questions, sent[0].feature, sent[0].timeoutMs], [QUESTIONS, 'connectionCheck', 1500])
  assert.equal(await ask(async () => ({ unavailable: true }), {}), null)
  assert.equal(await ask(async () => { throw new Error('old body') }, {}), null)
  assert.equal(await ask(() => new Promise(() => {}), {}, 10), null)
  for (const value of [{ unavailable: true }, answers(0.1)]) validateLatticeEffectResult('routing.decide', value)
  assert.throws(() => validateLatticeEffectResult('routing.decide', { answers: { a: { noul: 'x' } } }), { code: 'LATTICE_IPC_INVALID' })
})

test('what leaves: never a schedule command, only a name or plain words for a not yet named schedule', async () => {
  assert.equal(scheduleReason('curl -H token https://x', ''), null)
  assert.equal(scheduleReason('deploy.sh', 'nightly'), null)
  assert.equal(scheduleReason('command schedule', ''), null)
  assert.equal(scheduleReason('審査の結果を待つ --token abc', ''), null)
  assert.equal(scheduleReason('審査の結果を待つ', ''), '審査の結果を待つ')
  const show = async (project, plan, task) => ({ title: task, purpose: null, done_condition: 'done', lane: 'bot-a' })
  const deps = { show, laneName: () => 'フローラ', rows: async () => [{ id: 's1', name: '', kind: 'interval_hours', nextRunAt: 'x' }, { id: 's2', name: 'store review', kind: 'once', at: '2027-01-09', nextRunAt: '2027-01-08' }] }
  const wait = { project: 'a', plan: 'p', task: 't', to: 'schedule:s1', reason: 'run --secret' }
  assert.equal(await connectionState(wait, deps), null, 'nothing is known about it: not judged')
  assert.equal(await connectionState({ ...wait, to: 'schedule:pw-1' }, deps), null)
  assert.deepEqual(await connectionState({ ...wait, to: 'schedule:s2' }, deps), { waitingTask: { project: 'a', plan: 'p', task: 't', title: 't', doneCondition: 'done', lane: 'フローラ' },
    target: { kind: 'schedule', ref: 'schedule:s2', titleOrName: 'store review', scheduleKind: 'once', atOrUntil: '2027-01-09' } })
})

test('entry check: one refusal per reason; the same reason stays refused, a new one passes, and the memory ends by itself', async () => {
  const clock = { now: 0 }, check = createEntryCheck({ now: () => clock.now })
  const args = reason => ['todo', 'connect', 'condition', 'add', '--plan', 'p', '--task', 't', '--to', 'task:b/q/u', '--reason', reason]
  let asked = 0
  const suspicious = async () => (asked++, ['blocks_start']), go = (reason, judge = suspicious) => check({ project: 'a', args: args(reason) }, judge)
  assert.deepEqual(await go('one'), ['blocks_start'])
  assert.deepEqual(await go('one'), ['blocks_start'])
  assert.equal(asked, 1)
  assert.equal(await go('two'), null)
  assert.deepEqual(await go('one'), ['blocks_start'])
  clock.now = 31 * 60_000
  assert.equal(await go('one', async () => null), null, 'unavailable writes')
})

test('daily scan: sequential, stops at the first unavailable answer, tells each owner once a week, and expires by itself', async () => {
  const clock = { now: 10 * DAY }, record = {}, sent = [], judged = []
  const waits = ['t1', 't2', 't3'].map(task => ({ project: 'a', plan: 'p', task, to: 'task:b/q/u', reason: 'r', owner: task === 't3' ? 'bot-b' : 'bot-a' }))
  let down = 't2', accepted = 'queued'
  const tick = () => auditTick(record, { now: () => clock.now, log() {}, save: async () => {}, webSeats: async () => ({ ids: new Set(), unknown: false }), collect: async () => structuredClone(waits),
    judge: async item => (judged.push(item.task), item.task === down ? null : ['blocks_start']),
    effect: async (method, params) => (sent.push(params), { delivery: accepted }) })
  await tick()
  assert.deepEqual([record.state, judged.length], ['judging', 0])
  await tick()
  assert.deepEqual([judged, record.state], [['t1', 't2'], 'judging'])
  down = null
  await tick()
  assert.deepEqual([record.state, sent.map(mail => mail.target)], ['idle', ['bot-a', 'bot-b']])
  assert.match(sent[0].message, /a\/p\/t1 waits for task:b\/q\/u \(blocks_start\)[\s\S]*"condition","remove"/)
  clock.now += DAY
  await tick(); await tick()
  assert.equal(sent.length, 3, 'bot-a now has one more wait than it was told (t2); bot-b is not told the same again')
  clock.now += DAY
  accepted = 'failed'
  waits.push({ ...waits[2], task: 't4' })
  await tick(); await tick()
  assert.equal(record.state, 'sending')
  clock.now += H
  await tick()
  assert.equal(record.state, 'idle', 'EXPIRED')
})

const bin = join(import.meta.dirname, '..', 'distribution', 'lattice', 'node_modules', '.bin', 'lattice')
test('real Lattice: a suspicious wait is refused before it is written, an accepted one is scanned after a day', { skip: !existsSync(bin) && 'distribution/lattice not installed' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'lattice-check-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const clock = { offset: 0 }, logs = []
  const core = createLatticeCore({ cli: createLatticeCli({ bin, chartsRoot: join(root, 'charts'), home: join(root, 'home'), stateDir: join(root, 'state') }), firstNudgeMs: 0, now: () => Date.now() + clock.offset, log: line => logs.push(line) })
  let verdict = answers(0.1)
  const states = [], sent = []
  const effect = async (method, params) => {
    if (method === 'routing.decide') { validateLatticeEffect(method, params); states.push(params.state); return verdict }
    if (method === 'members.list') return { members: [{ id: 'bot-a', name: 'フローラ', color: 'c', avatarVersion: 'v', deleting: false }] }
    if (method === 'schedules.read') return { schedules: [] }
    if (method === 'messages.send') { sent.push(params); return { delivery: 'queued', deliveryId: 'd' } }
    if (method === 'reminders.read') return { default: false, charts: {} }
    return {}
  }
  const run = (project, args, input = null) => core.run({ from: 'bot-a', projectId: project, args, input }, effect)
  for (const project of ['alpha', 'beta']) assert.equal((await run(project, ['plan', 'create', '--json'], { schema: 'lattice.plan_create_input.v5', plan_key: 'p1', phases: [{ phase_id: 'a', title: 'A' }],
    tasks: [{ task_id: 't1', kind: 'task', title: project + ' work', phase_id: 'a', design_memo: 'm', lane: 'bot-a' }], hard_dependencies: [] })).exitCode, 0)
  const add = reason => run('alpha', ['todo', 'connect', 'condition', 'add', '--plan', 'p1', '--task', 't1', '--to', 'task:beta/p1/t1', '--reason', reason])
  const refused = await add('first')
  assert.deepEqual([refused.exitCode, refused.result.code, refused.result.rules], [1, REJECTED_CODE, ['blocks_start']])
  assert.deepEqual([states[0].waitingTask.title, states[0].waitingTask.lane, states[0].target.titleOrName], ['alpha work', 'フローラ', 'beta work'])
  verdict = answers(0.9)
  const written = await add('needs the beta build')
  assert.equal(written.exitCode, 0, written.stderr)
  verdict = answers(0.1)
  clock.offset = 2 * DAY
  await core.nudge({}, effect)
  await core.nudge({}, effect)
  assert.equal(sent.filter(mail => mail.message.includes('alpha/p1/t1 waits for task:beta/p1/t1')).length, 1, logs.join('\n'))
})
