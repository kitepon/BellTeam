import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { UpdateHold } from '../src/update-hold.mjs'
import { createExecutionFacade } from '../src/execution-facade.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'update-hold-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let clock = 1_000_000, timer = null
  const released = [], path = join(root, 'execution-update-hold.json')
  const hold = new UpdateHold({ path, now: () => clock,
    setTimer: (callback, ms) => (timer = { callback, ms }), clearTimer: () => { timer = null }, ...options })
  hold.watch(event => released.push(event))
  return { hold, path, released, read: async () => JSON.parse(await readFile(path, 'utf8')),
    advance: ms => { clock += ms }, get timer() { return timer }, get clock() { return clock } }
}

test('drained quiesce saves the hold and answer first, refuses input as not_started, is idempotent, and expires after the stop window', async t => {
  const f = await fixture(t)
  assert.deepEqual(await f.hold.quiesce({ requestId: 'r1', deadline: f.clock + 300_000 }), { result: 'drained' })
  const saved = await f.read()
  assert.equal(saved.result, 'drained'); assert.equal(saved.requestId, 'r1'); assert.deepEqual(saved.interrupted, [])
  assert.throws(() => f.hold.assertInput(), { code: 'BOT_UPDATE_HOLD', effect: 'not_started', status: 503 })
  assert.deepEqual(await f.hold.quiesce({ requestId: 'r1', deadline: 0 }), { result: 'drained' })
  // Aborted update: the body is still alive after the 120 s window, so the hold ends and input is admitted again.
  assert.equal(f.timer.ms, 120_000)
  f.timer.callback()
  while (!f.released.length) await new Promise(resolve => setTimeout(resolve, 5))
  f.hold.assertInput()
  await assert.rejects(readFile(f.path), { code: 'ENOENT' })
  assert.deepEqual(f.released, [{ released: true, reason: 'expired' }])
})

test('a running delivery is recorded as interrupted and answered at once, without waiting', async t => {
  const running = [{ id: 'job', botId: 'bot-a', groupId: 'delivery-a', status: 'running', startedAt: 'T' }, { botId: 'bot-b', status: 'failed' }]
  const f = await fixture(t, { active: () => running })
  assert.deepEqual(await f.hold.quiesce({ requestId: 'r2', deadline: f.clock + 1_000 }), { result: 'deadline' })
  assert.deepEqual((await f.read()).interrupted, [{ botId: 'bot-a', deliveryId: 'delivery-a', startedAt: 'T' }])
})

test('a hold saved by the replaced box holds input until afterListenReady releases it; shutdown before an answer keeps running work', async t => {
  const f = await fixture(t, { active: () => [{ botId: 'bot-a', groupId: 'd1', status: 'running', startedAt: 'T' }] })
  await writeFile(f.path, JSON.stringify({ schema: 'bellteam.update-hold.v1', requestId: 'old', result: 'drained', answeredAt: 1, interrupted: [] }))
  await f.hold.initialize()
  assert.throws(() => f.hold.assertInput(), { code: 'BOT_UPDATE_HOLD' })
  assert.equal(await f.hold.release('startup'), true)
  f.hold.assertInput(); assert.deepEqual(f.released, [{ released: true, reason: 'startup' }])

  const g = await fixture(t, { active: () => [{ botId: 'bot-a', groupId: 'd1', status: 'running', startedAt: 'T' }] })
  const answer = g.hold.quiesce({ requestId: 'r3', deadline: g.clock + 10_000 })
  await new Promise(resolve => setImmediate(resolve))
  await g.hold.onShutdownSignal()
  assert.deepEqual((await g.read()).interrupted, [{ botId: 'bot-a', deliveryId: 'd1', startedAt: 'T' }])
  await answer
})

test('release admits input even when the hold file cannot be removed', async t => {
  const f = await fixture(t)
  const reports = []
  const hold = new UpdateHold({ path: f.path, report: error => reports.push(error) })
  hold.state = { schema: 'bellteam.update-hold.v1' }
  hold.path = join(f.path, '\0invalid') // rm rejects a path containing NUL
  assert.equal(await hold.release('startup'), true)
  hold.assertInput(); assert.equal(reports.length, 1)
})

test('a quiesce whose hold cannot be saved releases instead of refusing input forever', async t => {
  const f = await fixture(t)
  const hold = new UpdateHold({ path: join(f.path, 'missing-dir', 'hold.json'), now: () => 0 })
  await assert.rejects(hold.quiesce({ requestId: 'r4', deadline: 10 }))
  hold.assertInput()
})

test('input is refused before typing: facade guard and the transport check gate, running work untouched', async t => {
  const calls = []
  const facade = createExecutionFacade({ getController: () => ({ dispatch: request => { calls.push(request.method); return Promise.resolve('ok') }, project: () => 'project', close: async () => {} }),
    client: {}, membersAdmission: {}, requestStop: async () => {}, watchQueue: () => () => {}, hold: { held: true } })
  await assert.rejects(facade.transport.notify({ id: 'bot-a' }, 'x'), { code: 'BOT_UPDATE_HOLD', effect: 'not_started' })
  assert.equal(await facade.transport.stop({ id: 'bot-a' }), 'ok'); assert.equal(facade.transport.session({ id: 'bot-a' }), 'project')
  assert.deepEqual(calls, ['transport.stop'])

  const native = []
  const transport = new AitermTransport({ client: { call: async name => { native.push(name); return { content: [] } }, close: async () => {} },
    handoffContext: async () => '', assertInputAllowed: () => { throw Object.assign(new Error('BOT_UPDATE_HOLD'), { code: 'BOT_UPDATE_HOLD', effect: 'not_started' }) } })
  t.after(() => transport.close())
  // The engine gate's refusal carries the typed not-started marker, so durable receipts requeue the same ID (95f155b7).
  await assert.rejects(transport.turn({ id: 'bot-a', session: 'bot-a', harness: 'codex', project: '/unused' }, 'held input'), error =>
    error.code === 'BOT_UPDATE_HOLD' && error.effect === 'not_started'
    && error.executionError?.code === 'EXECUTION_STALE_GENERATION' && error.executionError.effect === 'not_started')
  assert.equal(native.includes('pty_send'), false)
})

test('browser hold (H7-H10): scoped refusal, idempotent job id, busy for another job, stops running gemini-web turns, release by the holder only, lease self-exit', async t => {
  const stopped = []
  const f = await fixture(t, { browserPath: join(await mkdtemp(join(tmpdir(), 'browser-hold-')), 'execution-browser-hold.json'),
    browserTurns: () => [{ botId: 'bot-gw', deliveryId: 'd1', startedAt: 'T' }], stopBrowserTurns: async ids => { stopped.push(ids) } })
  const answer = await f.hold.holdBrowser({ jobId: 'job-1' })
  assert.deepEqual(answer, { result: 'held', interrupted: [{ botId: 'bot-gw', deliveryId: 'd1', startedAt: 'T' }] })
  assert.deepEqual(stopped, [['bot-gw']])
  assert.equal(f.timer.ms, 180_000)
  assert.equal(JSON.parse(await readFile(f.hold.browserPath, 'utf8')).jobId, 'job-1')
  // Only gemini-web seats are refused, and the body hold is not set.
  assert.throws(() => f.hold.assertBrowserInput(), { code: 'BOT_UPDATE_HOLD', effect: 'not_started', status: 503 })
  f.hold.assertInput(); assert.equal(f.hold.held, false)
  assert.deepEqual(await f.hold.holdBrowser({ jobId: 'job-1' }), answer); assert.equal(stopped.length, 1)
  await assert.rejects(f.hold.holdBrowser({ jobId: 'job-2' }), { code: 'BROWSER_HOLD_BUSY', status: 409, holder: 'job-1' })
  assert.deepEqual(await f.hold.releaseBrowser('job-2'), { result: 'not_holder' })
  assert.throws(() => f.hold.assertBrowserInput(), { code: 'BOT_UPDATE_HOLD' })
  assert.deepEqual(await f.hold.releaseBrowser('job-1'), { result: 'released' })
  f.hold.assertBrowserInput()
  await assert.rejects(readFile(f.hold.browserPath), { code: 'ENOENT' })
  assert.deepEqual(f.released, [{ released: true, scope: 'browser', reason: 'job_end' }])
  assert.deepEqual(await f.hold.releaseBrowser('job-1'), { result: 'not_holder' })
  // The lease: a hung job does not keep seats held.
  await f.hold.holdBrowser({ jobId: 'job-3' })
  f.timer.callback()
  while (f.released.length < 2) await new Promise(resolve => setTimeout(resolve, 5))
  f.hold.assertBrowserInput()
  assert.equal(f.released[1].reason, 'expired')
})

test('browser hold saved by the replaced box holds until releaseStartup, which also releases the body hold', async t => {
  const f = await fixture(t, { browserPath: join(await mkdtemp(join(tmpdir(), 'browser-hold-')), 'execution-browser-hold.json') })
  await writeFile(f.hold.browserPath, JSON.stringify({ schema: 'bellteam.browser-hold.v1', jobId: 'old', leaseUntil: 1, interrupted: [] }))
  await f.hold.initialize()
  assert.throws(() => f.hold.assertBrowserInput(), { code: 'BOT_UPDATE_HOLD' })
  assert.equal(await f.hold.releaseStartup(), false)
  f.hold.assertBrowserInput()
  assert.deepEqual(f.released, [{ released: true, scope: 'browser', reason: 'startup' }])
})

// H11: the body quiesce stops running gemini-web turns after the hold is saved (no row starts meanwhile); a shutdown that was not answered stops them too, before the browser closes.
test('H11: quiesce saves the hold, then stops running gemini-web turns with reason update, then answers; shutdown stops them as well', async t => {
  const calls = []
  let f
  f = await fixture(t, { active: () => [{ id: 'j', botId: 'bot-gw', groupId: 'd1', status: 'running', startedAt: 'T' }],
    browserTurns: () => [{ botId: 'bot-gw', deliveryId: 'd1', startedAt: 'T' }],
    stopBrowserTurns: async (ids, options) => { calls.push({ ids, options, held: f.hold.held, saved: (await f.read()).requestId }) } })
  assert.deepEqual(await f.hold.quiesce({ requestId: 'r1', deadline: f.clock + 300_000 }), { result: 'deadline' })
  assert.deepEqual(calls, [{ ids: ['bot-gw'], options: { reason: 'update' }, held: true, saved: 'r1' }])
  assert.deepEqual((await f.read()).interrupted, [{ botId: 'bot-gw', deliveryId: 'd1', startedAt: 'T' }])
  await f.hold.onShutdownSignal()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].options, { reason: 'update' })
})
