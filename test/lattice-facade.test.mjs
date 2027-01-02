import test from 'node:test'
import assert from 'node:assert/strict'
import { createLatticeFacade, createLatticeEffects, lateAnswerText, MAX_WRITES, NUDGE_MS, QUEUE_WAIT_MS, SEAT_ANSWER_MS, NOTE_HUNG_MS } from '../src/lattice-facade.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
// A reminder store with the shape of lattice/reminders.mjs; `state` may change between calls.
const switches = state => ({ read: async () => state, effective: (store, id) => store.charts[id] ?? store.default, enabledOf: async ids => ids.filter(id => state.charts[id] ?? state.default) })
const snap = (projectId, version) => ({ schema: 'bellteam.lattice-chart.v1', projectId, epoch: 'e', version })

function fixture({ respond = () => null, now, nudgeMs, reminders, onUnavailable } = {}) {
  const calls = [], timers = [], nudges = []
  let gate = null
  const controller = { request: async (method, params) => {
    calls.push([method, params])
    if (gate) await gate
    const value = respond(method, params)
    if (value instanceof Error) throw value
    return value ?? (method === 'refresh' ? { snapshots: [], nextRefreshMs: 2000 } : { method, params })
  } }
  const facade = createLatticeFacade({ controller, nudgeMs, reminders, onUnavailable, ...(now && { now }),
    // The nudge timer (60 s when enabled) and the seat answer timers are kept apart from the refresh loop's timers.
    setTimer: (run, ms) => { const timer = { run, ms }; (ms === NUDGE_MS ? nudges : ms === SEAT_ANSWER_MS ? [] : timers).push(timer); return timer }, clearTimer: timer => { if (timer) timer.cleared = true } })
  const fire = async () => { for (const timer of timers.splice(0)) if (!timer.cleared) timer.run(); await tick(); await tick() }
  return { facade, calls, timers, nudges, fire, hold: () => { let open; gate = new Promise(resolve => { open = resolve }); return () => { gate = null; open() } } }
}

test('writes run one at a time in call order; reads go at once beside a write in flight', async () => {
  const f = fixture()
  const release = f.hold()
  const writes = [f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start'] }), f.facade.run({ from: 'bot-a', projectId: 'alpha', args: [], name: '工程表' })]
  await tick()
  const reads = [f.facade.charts(), f.facade.chart('alpha'), f.facade.blockers(), f.facade.history({ projectId: 'alpha', before: 'h1.a', limit: 20 }), f.facade.history({ projectId: 'alpha' })]
  await tick()
  // The first write is in flight; the reads were sent beside it, the second write waits.
  assert.deepEqual(f.calls.map(([method]) => method), ['run', 'charts', 'chart', 'blockers', 'history', 'history'])
  release()
  assert.deepEqual((await Promise.all([...writes, ...reads])).map(value => value.method), ['run', 'run', 'charts', 'chart', 'blockers', 'history', 'history'])
  assert.deepEqual(f.calls.map(([method, params]) => [method, params]), [['run', { from: 'bot-a', projectId: 'alpha', args: ['todo', 'start'], input: null }],
    ['charts', {}], ['chart', { projectId: 'alpha' }], ['blockers', {}], ['history', { projectId: 'alpha', before: 'h1.a', limit: 20 }], ['history', { projectId: 'alpha', before: null, limit: 50 }],
    ['run', { from: 'bot-a', projectId: 'alpha', args: [], input: null, name: '工程表' }]])
})

test('a seat run that writes nothing goes at once beside a write in flight; a write-looking run still queues', async () => {
  const f = fixture()
  const release = f.hold()
  const write = f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'add', '--plan', 'p', '--task', 't'] })
  await tick()
  const reads = [f.facade.run({ from: 'bot-b', projectId: 'alpha', args: ['--version'] }), f.facade.run({ from: 'bot-b', projectId: 'alpha', args: ['status'] })]
  const queued = f.facade.run({ from: 'bot-b', projectId: 'alpha', args: ['todo', 'note', '--plan', 'p', '--task', 't', '--message', 'm'] })
  // A named run renames the chart: a write even when its args read (Epinel #1393).
  const named = f.facade.run({ from: 'bot-b', projectId: 'alpha', args: ['status'], name: '工程表' })
  await tick()
  assert.deepEqual(f.calls.map(([, params]) => params.args[0] + (params.args[1] ? ' ' + params.args[1] : '')), ['todo add', '--version', 'status'])
  release()
  await Promise.all([write, ...reads, queued, named])
  assert.deepEqual(f.calls.slice(-2).map(([, params]) => params.args[1] ?? params.name), ['note', '工程表'])
})

test('seat writes go before queued background writes of their lane; the write in flight finishes first', async () => {
  const f = fixture()
  const release = f.hold()
  const nudge = f.facade.nudge()
  await tick()
  const later = [f.facade.deliver(), f.facade.link({ projectId: 'alpha', plan: 'p', taskId: 't' })]
  await tick()
  assert.deepEqual(f.calls.map(([method]) => method), ['nudge'])
  release()
  await Promise.all([nudge, ...later])
  assert.deepEqual(f.calls.map(([method]) => method), ['nudge', 'link', 'deliver'])
})

// f20 (Trony 2026-11-26): one write line for every project made a chart edit wait 15-37 s behind the ~40 s writes of the largest plan.
const writeOn = (f, projectId, step) => f.facade.run({ from: 'bot-a', projectId, args: ['todo', step] })

test('f20: writes of different projects run beside each other; one project keeps its order and a slow project holds no other', async () => {
  const f = slowChild()
  const a1 = writeOn(f, 'alpha', 'a1'), a2 = writeOn(f, 'alpha', 'a2'), b1 = writeOn(f, 'beta', 'b1')
  await tick()
  assert.deepEqual(f.sent, ['a1', 'b1'], 'beta is sent beside alpha; the second alpha write waits for the first')
  f.finish[1]()
  assert.equal((await b1).method, 'run')
  const b2 = writeOn(f, 'beta', 'b2')
  await tick()
  assert.deepEqual(f.sent, ['a1', 'b1', 'b2'], 'beta goes on while alpha is still held')
  f.finish[0]()
  await tick(); await tick()
  assert.deepEqual(f.sent, ['a1', 'b1', 'b2', 'a2'])
  f.finish[2](); f.finish[3]()
  await Promise.all([a1, a2, b2])
})

test('f20: a nudge in flight holds no seat write of a project; a seat write of its lane goes before the queued deliver', async () => {
  const f = slowChild()
  const nudge = f.facade.nudge()
  await tick()
  const deliver = f.facade.deliver(), link = f.facade.link({ projectId: 'alpha', plan: 'p', taskId: 't' }), write = writeOn(f, 'alpha', 'a1')
  await tick()
  assert.deepEqual(f.sent, ['nudge', 'a1'], 'the project write is sent beside the sweep; link and deliver wait for the shared lane')
  f.finish[0]()
  await tick(); await tick()
  assert.deepEqual(f.sent, ['nudge', 'a1', 'link'])
  f.finish[2]()
  await tick(); await tick()
  assert.deepEqual(f.sent, ['nudge', 'a1', 'link', 'deliver'])
  f.finish[1](); f.finish[3]()
  await Promise.all([nudge, deliver, link, write])
})

test('f20: at most MAX_WRITES writes are in flight; a freed place goes to the oldest seat write before a background write', async () => {
  const f = slowChild()
  const writes = ['p1', 'p2', 'p3', 'p4', 'p5'].map(id => writeOn(f, id, id))
  const nudge = f.facade.nudge()
  const late = writeOn(f, 'p6', 'p6')
  await tick()
  assert.equal(MAX_WRITES, 4)
  assert.deepEqual(f.sent, ['p1', 'p2', 'p3', 'p4'])
  f.finish[0]()
  await tick(); await tick()
  assert.deepEqual(f.sent, ['p1', 'p2', 'p3', 'p4', 'p5'])
  f.finish[1]()
  await tick(); await tick()
  assert.deepEqual(f.sent.slice(5), ['p6'], 'the seat write is sent before the nudge that was queued earlier')
  f.finish[2]()
  await tick(); await tick()
  assert.deepEqual(f.sent.slice(6), ['nudge'])
  for (const end of f.finish.slice(3)) end()
  await Promise.all([...writes, nudge, late])
})

test('L20: ownerTask, link and unlink queued past the wait bound are still sent in lane order, with no diagnostic', async () => {
  let clock = 0
  const unavailable = []
  const f = fixture({ now: () => clock, onUnavailable: info => unavailable.push(info) })
  const release = f.hold()
  const first = f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'note'] })
  await tick()
  const waiting = [f.facade.ownerTask({ projectId: 'alpha', args: ['todo', 'add'] }), f.facade.link({ projectId: 'alpha', plan: 'p', taskId: 't' }), f.facade.unlink({ projectId: 'alpha', plan: 'p', taskId: 't' })]
  clock = QUEUE_WAIT_MS * 3
  release()
  await first
  assert.deepEqual((await Promise.all(waiting)).map(value => value.method), ['ownerTask', 'link', 'unlink'])
  assert.deepEqual(f.calls.map(([method]) => method).filter(method => method !== 'refresh'), ['run', 'link', 'ownerTask', 'unlink'], 'link and unlink keep their shared-lane order')
  assert.deepEqual(unavailable, [])
})

test('L20: a real child failure on ownerTask is still reported to onUnavailable', async () => {
  const unavailable = []
  const f = fixture({ onUnavailable: info => unavailable.push(info), respond: () => Object.assign(new Error('x'), { code: 'LATTICE_CHILD_EXITED' }) })
  await assert.rejects(f.facade.ownerTask({ projectId: 'alpha', args: ['todo', 'add'] }), { code: 'LATTICE_UNAVAILABLE', status: 503 })
  assert.equal(unavailable.length, 1)
  assert.equal(unavailable[0].method, 'ownerTask')
})

test('a write queued past the wait bound is never sent; the next write is sent at once', async () => {
  let clock = 0
  const f = fixture({ now: () => clock })
  const release = f.hold()
  const first = f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'note'] })
  await tick()
  const stale = f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start'] })
  clock = QUEUE_WAIT_MS + 1
  const fresh = f.facade.unblock({ projectId: 'alpha', stopId: 'b'.repeat(24) })
  release()
  await first
  await assert.rejects(stale, { code: 'LATTICE_UNAVAILABLE', status: 503 })
  assert.equal((await fresh).method, 'unblock')
  assert.deepEqual(f.calls.map(([method, params]) => [method, params.args?.[1] ?? null]), [['run', 'note'], ['unblock', null]], 'the stale run never reached the child')
})

// a162: the seat gets a definite answer before Claude Code aborts the MCP call at 60 s; the write slot follows the child, not the caller.
function slowChild(now = Date.now, onLate = null, harnessOf = null) {
  const sent = [], finish = [], timers = []
  const controller = { request: (method, params) => {
    sent.push(params.args?.[1] ?? method)
    let end
    const completion = new Promise(resolve => { end = resolve })
    const result = completion.then(value => value ?? ({ method, params }))
    Object.defineProperty(result, 'completion', { value: completion })
    finish.push(end)
    return result
  } }
  const facade = createLatticeFacade({ controller, now, onLate, harnessOf, setTimer: (run, ms) => { const timer = { run, ms }; timers.push(timer); return timer }, clearTimer: timer => { if (timer) timer.cleared = true } })
  const bounds = () => timers.filter(timer => timer.ms === SEAT_ANSWER_MS)
  return { facade, sent, finish, bounds }
}
const writeRun = (f, step) => f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', step] })

test('L21 waits through queue and answer bounds and returns one add result without late delivery', async () => {
  let clock = 0
  const late = []
  const f = slowChild(() => clock, event => late.push(event))
  const first = writeRun(f, 'note')
  const add = f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'connect', 'condition', 'add'] }, { waitForCompletion: true })
  assert.equal(f.bounds().length, 1)
  clock = QUEUE_WAIT_MS + 1
  f.bounds()[0].run()
  assert.equal((await first).result.code, 'LATTICE_WRITE_PENDING')
  assert.deepEqual(f.sent, ['note'])
  f.finish[0]()
  await tick()
  const result = { exitCode: 0, result: { unchanged: true } }
  f.finish[1](result)
  assert.equal(await add, result)
  await tick()
  assert.deepEqual(f.sent, ['note', 'connect'])
  assert.deepEqual(late.map(event => event.args[1]), ['note'])
})

test('a sent seat write unanswered at the answer bound resolves PENDING; the slot stays with the child until it finishes', async () => {
  const f = slowChild()
  const first = writeRun(f, 'note'), second = writeRun(f, 'start')
  await tick()
  f.bounds()[0].run()
  const value = await first
  assert.deepEqual([value.exitCode, value.result.code], [null, 'LATTICE_WRITE_PENDING'])
  await tick()
  assert.deepEqual(f.sent, ['note'], 'the next write is not sent beside the one the child still runs')
  f.finish[0]()
  await tick(); await tick()
  assert.deepEqual(f.sent, ['note', 'start'])
  f.finish[1]()
  assert.equal((await second).method, 'run')
})

// a292: a queued seat write at the answer bound is answered PENDING and stays queued, so it still lands (it used to be dropped as LATTICE_WRITE_NOT_SENT).
test('a queued seat write unanswered at the answer bound resolves PENDING, stays queued past the wait bound and is sent in order', async () => {
  let clock = 0
  const f = slowChild(() => clock)
  const first = writeRun(f, 'note'), queued = writeRun(f, 'start'), last = writeRun(f, 'done')
  await tick()
  f.bounds()[1].run(); f.bounds()[2].run()
  for (const value of await Promise.all([queued, last])) assert.deepEqual([value.exitCode, value.result.code], [null, 'LATTICE_WRITE_PENDING'])
  clock = QUEUE_WAIT_MS + 1
  f.finish[0]()
  assert.equal((await first).method, 'run')
  await tick(); await tick()
  assert.deepEqual(f.sent, ['note', 'start'], 'the pending write is sent, not dropped by the wait bound')
  f.finish[1]()
  await tick(); await tick()
  assert.deepEqual(f.sent, ['note', 'start', 'done'])
  f.finish[2]()
})

test('a write answered PENDING whose IPC deadline passes is not failed: the child real answer is its outcome; an unanswered one is still failed', async () => {
  const late = [], unavailable = []
  const timeout = () => Object.assign(new Error('LATTICE_IPC_TIMEOUT'), { code: 'LATTICE_IPC_TIMEOUT', outcome: 'unknown', status: 503 })
  let bound, end
  const controller = { request: () => {
    const completion = new Promise(resolve => { end = resolve })
    return Object.defineProperty(new Promise((_, no) => { bound = () => no(timeout()) }), 'completion', { value: completion })
  } }
  const timers = []
  const facade = createLatticeFacade({ controller, onLate: event => late.push(event), onUnavailable: event => unavailable.push(event),
    setTimer: (run, ms) => { const timer = { run, ms }; timers.push(timer); return timer }, clearTimer: () => {} })
  const write = facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'note'] })
  await tick()
  timers.find(timer => timer.ms === SEAT_ANSWER_MS).run()
  assert.equal((await write).result.code, 'LATTICE_WRITE_PENDING')
  bound(); await tick(); await tick()
  assert.deepEqual([late, unavailable], [[], []], 'the deadline alone reports nothing')
  end({ exitCode: 0, result: {} }); await tick(); await tick()
  assert.deepEqual(late.map(item => item.value.exitCode), [0])
  assert.deepEqual(unavailable, [])
  // Not answered PENDING: the caller still waits, so the unknown outcome is its failure.
  const plain = facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start'] })
  await tick(); bound()
  await assert.rejects(plain, { code: 'LATTICE_UNAVAILABLE', cause: 'CHILD_IPC_TIMEOUT' })
})

test('gemini-web caller: PENDING, too-large and the late answer are plain words with no command syntax; other seats keep the command text', async () => {
  const late = []
  const f = slowChild(Date.now, outcome => late.push(outcome), id => id === 'bot-a' ? 'gemini-web' : 'claude')
  const first = writeRun(f, 'note')
  await tick(); f.bounds()[0].run()
  const pendingText = JSON.stringify((await first).result)
  assert.match(pendingText, /LATTICE_WRITE_PENDING/); assert.doesNotMatch(pendingText, /todo show/)
  f.finish[0]({ exitCode: 1, result: { code: 'X_REFUSED', next_action: 'lattice todo show --plan p' } })
  await tick(); await tick()
  assert.equal(late[0].natural, true)
  const text = lateAnswerText(late[0])
  assert.match(text, /refused \(X_REFUSED\)/); assert.doesNotMatch(text, /todo|--plan|lattice todo/)
  assert.doesNotMatch(lateAnswerText({ projectId: 'alpha', args: ['todo', 'start'], error: {}, natural: true }), /todo/)
  const big = createLatticeFacade({ controller: { request: async () => { throw Object.assign(new Error('x'), { code: 'LATTICE_IPC_MESSAGE_LIMIT' }) } }, harnessOf: id => id === 'bot-a' ? 'gemini-web' : 'claude' })
  await assert.rejects(big.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'display', 'read'] }), error => error.code === 'LATTICE_RESULT_TOO_LARGE' && !/--open|--plan|--task|--limit/.test(error.message + error.next_action))
  await assert.rejects(big.run({ from: 'bot-b', projectId: 'alpha', args: ['todo', 'display', 'read'] }), error => /--open/.test(error.next_action))
})

test('late answer: a write answered PENDING gives its real outcome to onLate once, refusal included; a write answered in time gives none', async () => {
  const late = []
  const f = slowChild(Date.now, outcome => { late.push(outcome); throw new Error('a failing send is swallowed') })
  const first = writeRun(f, 'note'), second = writeRun(f, 'start'), third = writeRun(f, 'done')
  await tick()
  f.finish[0]({ exitCode: 0, result: {} })
  assert.equal((await first).exitCode, 0)
  assert.deepEqual(late, [], 'answered in time: nothing late')
  await tick(); await tick()
  f.bounds()[1].run(); f.bounds()[2].run()
  await Promise.all([second, third])
  f.finish[1]({ exitCode: 1, result: { code: 'TODO_TRANSITION_REFUSED', message: 'enforced_witness_undeclared', next_action: 'declare it' } })
  await tick(); await tick()
  f.finish[2]({ exitCode: 0, result: {} })
  await tick(); await tick()
  assert.deepEqual(late.map(item => [item.from, item.projectId, item.args[1], item.value.exitCode]), [['bot-a', 'alpha', 'start', 1], ['bot-a', 'alpha', 'done', 0]])
  assert.match(lateAnswerText(late[0]), /refused: TODO_TRANSITION_REFUSED enforced_witness_undeclared declare it/)
  assert.match(lateAnswerText({ projectId: 'alpha', args: ['todo', 'start'], error: { code: 'LATTICE_UNAVAILABLE' } }), /may not have landed/)
})

test('f30: the chart list carries the saved 催促 switch per chart; an unreadable setting or no store leaves the rows as the child sent them', async () => {
  const list = () => ({ schema: 'bellteam.lattice-charts.v1', at: 'a', charts: [{ projectId: 'alpha', name: 'A' }, { projectId: 'beta', name: 'B' }] })
  const respond = method => method === 'charts' ? list() : null
  const on = fixture({ respond, reminders: switches({ default: false, charts: { beta: true, gone: true } }) })
  assert.deepEqual((await on.facade.charts()).charts, [{ projectId: 'alpha', name: 'A', reminders: false }, { projectId: 'beta', name: 'B', reminders: true }])
  const followsDefault = fixture({ respond, reminders: switches({ default: true, charts: { alpha: false } }) })
  assert.deepEqual((await followsDefault.facade.charts()).charts.map(chart => chart.reminders), [false, true], 'a chart with no setting follows the default; an explicit OFF stays off')
  const broken = fixture({ respond, reminders: { read: async () => { throw new Error('disk') } } })
  assert.deepEqual((await broken.facade.charts()).charts, list().charts, 'the list never fails for the badge')
  assert.deepEqual((await fixture({ respond }).facade.charts()).charts, list().charts)
})

test('subscribers get only their chart; the loop follows nextRefreshMs and stops with the last subscriber', async () => {
  let next = { snapshots: [snap('alpha', 1), snap('beta', 1)], nextRefreshMs: 2000 }
  const f = fixture({ respond: method => method === 'refresh' ? next : null })
  const alpha = [], beta = []
  const offAlpha = f.facade.subscribe('alpha', value => alpha.push(value))
  const offBeta = f.facade.subscribe('beta', value => beta.push(value))
  await tick(); await tick()
  // The first subscriber starts one refresh at once; a later chart joins at the next tick (its first snapshot is the route's own chart read).
  assert.deepEqual(f.calls, [['refresh', { projectIds: ['alpha'] }]])
  assert.deepEqual([alpha.map(s => s.version), beta.map(s => s.version)], [[1], [1]])
  assert.deepEqual(f.timers.map(timer => timer.ms), [2000])
  next = { snapshots: [snap('beta', 2)], nextRefreshMs: 500 }
  await f.fire()
  assert.deepEqual(f.calls.at(-1), ['refresh', { projectIds: ['alpha', 'beta'] }])
  offAlpha()
  next = { snapshots: [snap('beta', 3)], nextRefreshMs: 500 }
  await f.fire()
  assert.deepEqual(f.calls.at(-1), ['refresh', { projectIds: ['beta'] }])
  assert.deepEqual([alpha.length, beta.map(s => s.version)], [1, [1, 2, 3]])
  assert.equal(f.timers.at(-1).ms, 500)
  offBeta()
  assert.equal(f.timers.at(-1).cleared, true)
  const count = f.calls.length
  await f.fire()
  assert.equal(f.calls.length, count)
})

test('a run refreshes a subscribed chart at once; a failed refresh re-arms and passes codes through', async () => {
  let down = false
  const f = fixture({ respond: (method, params) => down ? Object.assign(new Error('LATTICE_IPC_DISCONNECTED'), { code: 'LATTICE_IPC_DISCONNECTED' })
    : method === 'refresh' ? { snapshots: [snap(params.projectIds[0], 3)], nextRefreshMs: 5000 }
      : method === 'chart' ? Object.assign(new Error('LATTICE_CHART_NOT_FOUND'), { code: 'LATTICE_CHART_NOT_FOUND', status: 404 }) : null })
  const sent = []
  f.facade.subscribe('alpha', value => sent.push(value))
  await tick(); await tick()
  await f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'start'], input: { a: 1 } })
  await tick()
  assert.deepEqual(f.calls.map(([method]) => method), ['refresh', 'run', 'refresh'])
  assert.equal(sent.length, 2)
  await f.facade.run({ from: 'bot-a', projectId: 'other', args: ['status'] })
  await tick()
  assert.deepEqual(f.calls.at(-1)[0], 'run')
  await assert.rejects(f.facade.chart('missing'), { code: 'LATTICE_CHART_NOT_FOUND', status: 404 })
  assert.equal(f.timers.at(-1).ms, 5000)
  down = true
  await assert.rejects(f.facade.charts(), { code: 'LATTICE_UNAVAILABLE', status: 503 })
  await f.fire()
  assert.equal(sent.length, 2)
  assert.deepEqual(f.timers.map(timer => timer.ms), [2000], 'a failed refresh re-arms with the retry delay')
})

test('members.list returns exactly the agreed fields; other effects are refused', async () => {
  const effect = createLatticeEffects({ bots: { listForClient: async () => [{ id: 'a', name: 'A', color: 'red', avatarVersion: 7, deleting: false, secret: 'x', jobTitleId: 't-1' }] } })
  assert.deepEqual(await effect('members.list', {}), { members: [{ id: 'a', name: 'A', color: 'red', avatarVersion: '7', deleting: false }] })
  assert.equal((await effect('members.list', { jobTitle: true })).members[0].jobTitleId, 't-1')
  await assert.rejects(effect('queue.read', {}), { code: 'LATTICE_EFFECT_INVALID' })
})

test('AI stop: the child reads it, chart prompts and clone starts stop, the late answer keeps its path', async () => {
  const aiControl = { paused: false, pauseEpoch: 0 }, sent = []
  const effect = createLatticeEffects({ aiControl, messenger: { sendmessage: async input => (sent.push(input), { delivery: 'queued', delivery_id: 'd' }) },
    seatClones: () => ({ dispatch: async () => ({ spawnedCloneId: 'c' }) }) })
  const send = { from: 'scheduler', target: 'b', message: 'm' }
  await effect('messages.send', { ...send, repeatable: true })
  await effect('messages.send', send)
  assert.deepEqual(sent, [{ ...send, repeatable: true }, send])
  aiControl.paused = true; aiControl.pauseEpoch = 1
  assert.deepEqual(await effect('aiControl.read', {}), { paused: true, epoch: 1 })
  assert.deepEqual(await effect('messages.send', send), { delivery: 'stopped', deliveryId: null })
  assert.deepEqual(await effect('clones.dispatch', {}), { spawnedCloneId: null })
  assert.equal(sent.length, 2)
  await effect('messages.send', send, { late: true })
  assert.equal(sent.length, 3)
})

test('nudge: a null interval disables automatic calls and keeps explicit calls available', async () => {
  const f = fixture({ nudgeMs: null })
  assert.deepEqual([...f.timers, ...f.nudges], [])
  assert.deepEqual(f.calls, [])
  await f.facade.nudge()
  assert.deepEqual(f.calls, [['nudge', { projectIds: [] }]])
  assert.deepEqual([...f.timers, ...f.nudges], [])
})

test('nudge: one 60 s timer from creation, re-armed after each call, failures swallowed', async () => {
  let down = false
  const f = fixture({ respond: method => method === 'nudge' && down ? Object.assign(new Error('x'), { code: 'LATTICE_INVALID' }) : { charts: 1, prompted: 1, skipped: 0, failed: 0 } })
  assert.deepEqual(f.nudges.map(timer => timer.ms), [NUDGE_MS])
  assert.deepEqual(f.calls, [])
  f.nudges.shift().run(); await tick(); await tick()
  assert.deepEqual(f.calls, [['nudge', { projectIds: [] }]])
  assert.equal(f.nudges.length, 1, 're-armed after the call')
  down = true
  f.nudges.shift().run(); await tick(); await tick()
  assert.equal(f.calls.length, 2)
  assert.equal(f.nudges.length, 1, 'an old child refusing nudge does not stop the timer')
})

test('a sweep is one unscoped nudge: the child applies the switches, no chart list is read first', async () => {
  const f = fixture({ reminders: switches({ default: true, charts: {} }) })
  f.nudges.shift().run()
  await tick()
  assert.deepEqual(f.calls, [['nudge', {}]])
})

test('an older child refuses the unscoped nudge: the switches saved at dispatch are sent, and the lane stays held', async () => {
  const state = { default: false, charts: { alpha: true } }
  let f, later
  const respond = (method, params) => {
    if (method === 'charts') return { charts: [{ projectId: 'alpha' }, { projectId: 'beta' }] }
    if (method !== 'nudge' || params.projectIds) return null
    later = f.facade.link({ projectId: 'beta', plan: 'p', taskId: 't' })
    return Object.assign(new Error('old'), { code: 'LATTICE_INVALID' })
  }
  f = fixture({ respond, reminders: switches(state) })
  const release = f.hold()
  const write = f.facade.link({ projectId: 'alpha', plan: 'p', taskId: 't' })
  f.nudges.shift().run()
  assert.deepEqual(f.calls.map(([method]) => method), ['link'])
  state.charts = { beta: true }
  release()
  await write
  for (let i = 0; i < 5; i++) await tick()
  await later
  assert.deepEqual(f.calls.map(([method]) => method), ['link', 'nudge', 'charts', 'nudge', 'link'])
  assert.deepEqual(f.calls[3], ['nudge', { projectIds: ['beta'] }])
})

test('reminders.read: the body\'s switches reach the child; no store is unavailable', async () => {
  const effect = createLatticeEffects({ bots: {}, reminders: switches({ default: true, charts: { a: false } }) })
  assert.deepEqual(await effect('reminders.read', {}), { default: true, charts: { a: false } })
  await assert.rejects(createLatticeEffects({ bots: {} })('reminders.read', {}), { code: 'LATTICE_UNAVAILABLE' })
})

test('turns.read: working and idle pass, anything else or a failed read is unknown', async () => {
  const transport = { currentTurn: id => id === 'w' ? { state: 'working' } : id === 'i' ? Promise.resolve({ state: 'idle' }) : id === 'x' ? Promise.reject(new Error('down')) : { state: 'paused' } }
  const effect = createLatticeEffects({ bots: {}, transport })
  assert.deepEqual(await effect('turns.read', { botIds: ['w', 'i', 'x', 'p'] }), { turns: { w: 'working', i: 'idle', x: 'unknown', p: 'unknown' } })
  assert.deepEqual(await createLatticeEffects({ bots: {} })('turns.read', { botIds: ['w'] }), { turns: { w: 'unknown' } })
})

test('turns.read: runningState counts a command wait; a missing method falls back to currentTurn', async () => {
  // The scheduler reports a command wait while the native turn is idle.
  const transport = { runningState: id => id === 'c' ? 'working' : id === 'x' ? (() => { throw new Error('down') })() : id === 'a' ? Promise.reject(new Error('down')) : 'idle',
    currentTurn: () => ({ state: 'idle' }) }
  assert.deepEqual(await createLatticeEffects({ bots: {}, transport })('turns.read', { botIds: ['c', 'i', 'x', 'a'] }),
    { turns: { c: 'working', i: 'idle', x: 'unknown', a: 'unknown' } })
  assert.deepEqual(await createLatticeEffects({ bots: {}, transport: { currentTurn: () => ({ state: 'working' }) } })('turns.read', { botIds: ['w'] }), { turns: { w: 'working' } })
})

test('turns.lastEndedAt: finite non-negative epoch ms pass; a throw, a rejection, NaN, negative, a string or no port read null', async () => {
  const bad = { lastTurnEndedAt: id => { if (id === 'thr') throw new Error('down'); return Promise.resolve(id === 'ok' ? 42 : null) } }
  assert.deepEqual(await createLatticeEffects({ bots: {}, transport: bad })('turns.lastEndedAt', { botIds: ['ok', 'thr', 'none'] }), { endedAt: { ok: 42, thr: null, none: null } })
  assert.deepEqual(await createLatticeEffects({ bots: {}, transport: { lastTurnEndedAt: id => ({ ok: 1_700_000_000_000, zero: 0, nan: NaN, neg: -5, str: '7', inf: Infinity })[id] } })('turns.lastEndedAt', { botIds: ['ok', 'zero', 'nan', 'neg', 'str', 'inf', 'missing'] }),
    { endedAt: { ok: 1_700_000_000_000, zero: 0, nan: null, neg: null, str: null, inf: null, missing: null } })
  assert.deepEqual(await createLatticeEffects({ bots: {} })('turns.lastEndedAt', { botIds: ['a'] }), { endedAt: { a: null } })
})

// An older lattice module may still ask: the call fails and its nudge dispatches without a grace.
test('turns.workingSince is no longer answered', async () => {
  await assert.rejects(createLatticeEffects({ bots: {} })('turns.workingSince', { botIds: ['a'] }), { code: 'LATTICE_EFFECT_INVALID' })
})

test('claude.load: the Claude seats that work now and the cap (LATTICE_CLAUDE_CAP, default 5); deleting and other harnesses are left out', async () => {
  const bots = { listForClient: async () => [{ id: 'c1', harness: 'claude' }, { id: 'c2', harness: 'claude' }, { id: 'c3', harness: 'claude', deleting: true }, { id: 'k1', harness: 'codex' }, { id: 'g1', harness: 'gemini-web' }, { id: 'g2', harness: 'gemini-web', deleting: true }] }
  const transport = { runningState: id => id === 'c1' || id === 'k1' ? 'working' : 'idle' }
  const saved = process.env.LATTICE_CLAUDE_CAP
  try {
    delete process.env.LATTICE_CLAUDE_CAP
    assert.deepEqual(await createLatticeEffects({ bots, transport })('claude.load', {}), { cap: 5, claude: ['c1', 'c2'], geminiWeb: ['g1'], working: ['c1'] })
    process.env.LATTICE_CLAUDE_CAP = '3'
    assert.equal((await createLatticeEffects({ bots, transport })('claude.load', {})).cap, 3)
    process.env.LATTICE_CLAUDE_CAP = 'x'
    assert.equal((await createLatticeEffects({ bots, transport })('claude.load', {})).cap, 5, 'an unreadable cap is the default')
  } finally { if (saved === undefined) delete process.env.LATTICE_CLAUDE_CAP; else process.env.LATTICE_CLAUDE_CAP = saved }
})

test('messages.send runs the messenger in the actor scope named by from, outside any request scope', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  const scope = new AsyncLocalStorage(), seen = []
  // Like conversation-assembly: a send with no actor in scope is refused (CONVERSATION_CONTEXT_REQUIRED).
  const messenger = { sendmessage: async input => {
    const actor = scope.getStore()
    if (!actor) throw new Error('CONVERSATION_CONTEXT_REQUIRED')
    seen.push([input.from, actor]); return { delivery: 'queued', delivery_id: 'd1' }
  } }
  const effect = createLatticeEffects({ bots: {}, messenger, runAs: (actor, send) => scope.run(actor, send) })
  assert.deepEqual(await effect('messages.send', { from: 'scheduler', target: 'p', message: 'm' }), { delivery: 'queued', deliveryId: 'd1' })
  assert.deepEqual(await effect('messages.send', { from: 'bot-a', target: 'p', message: 'm' }), { delivery: 'queued', deliveryId: 'd1' })
  assert.deepEqual(seen, [['scheduler', { kind: 'scheduler' }], ['bot-a', { kind: 'bot', botId: 'bot-a' }]])
  // Without a scope port the old behavior stays: the error is thrown, the child keeps the notice unacked.
  await assert.rejects(createLatticeEffects({ bots: {}, messenger })('messages.send', { from: 'scheduler', target: 'p', message: 'm' }), /CONVERSATION_CONTEXT_REQUIRED/)
})

test('L20: ownerTask passes the operation/invocation pair; ownerTaskReceipt and ownerLinkState are reads beside a held ownerTask', async () => {
  const f = fixture()
  const release = f.hold()
  const operationId = '123e4567-e89b-42d3-a456-426614174000'
  const write = f.facade.ownerTask({ projectId: 'alpha', args: ['todo', 'add'], input: null, operationId, invocationId: 'inv-1' })
  await tick()
  const reads = [f.facade.ownerTaskReceipt({ projectId: 'alpha', operationId }), f.facade.ownerLinkState({ projectId: 'alpha', plan: 'p', taskId: 't' })]
  await tick()
  assert.deepEqual(f.calls.map(([method]) => method), ['ownerTask', 'ownerTaskReceipt', 'ownerLinkState'], 'reads were sent beside the ownerTask in flight')
  release()
  await Promise.all([write, ...reads])
  assert.deepEqual(f.calls[0], ['ownerTask', { projectId: 'alpha', args: ['todo', 'add'], input: null, operationId, invocationId: 'inv-1' }])
  assert.deepEqual(f.calls[1], ['ownerTaskReceipt', { projectId: 'alpha', operationId }])
  assert.deepEqual(f.calls[2], ['ownerLinkState', { projectId: 'alpha', plan: 'p', taskId: 't' }])
})

// a156 (Flora R3, Approval Box extension): ownerTask and link are seat-queue writes; ownerTask refreshes its chart's subscribers like run;
// the child's LATTICE_OWNER_TASK_REFUSED keeps its code (403 path); an old child's LATTICE_INVALID_METHOD-like failure is 503.
test('a156: ownerTask (its project lane) and link (the shared lane) queue as writes; ownerTask refreshes its subscribers; the refusal code passes', async () => {
  const f = fixture({ respond: (method, params) => method === 'ownerTask' && params.args[0] === 'refused'
    ? Object.assign(new Error('refused'), { code: 'LATTICE_OWNER_TASK_REFUSED', status: 403 }) : method === 'link' && params.taskId === 'old'
      ? Object.assign(new Error('x'), { code: 'SOMETHING_ELSE' }) : null })
  const heard = []
  f.facade.subscribe('alpha', snapshot => heard.push(snapshot.version))
  await tick()
  const release = f.hold()
  const writes = [f.facade.ownerTask({ projectId: 'alpha', args: ['todo', 'add'], input: { a: 1 } }), f.facade.link({ projectId: 'alpha', plan: 'p', taskId: 't' })]
  await tick()
  assert.deepEqual(f.calls.filter(call => ['ownerTask', 'link'].includes(call[0])).map(call => call[0]), ['ownerTask', 'link'], 'two lanes, sent beside each other')
  release(); await Promise.all(writes)
  assert.deepEqual(f.calls.filter(call => ['ownerTask', 'link'].includes(call[0])), [['ownerTask', { projectId: 'alpha', args: ['todo', 'add'], input: { a: 1 } }], ['link', { projectId: 'alpha', plan: 'p', taskId: 't' }]])
  assert.ok(f.calls.some(call => call[0] === 'refresh' && call[1].projectIds?.[0] === 'alpha'), 'ownerTask asks the child for a fresh snapshot')
  await assert.rejects(f.facade.ownerTask({ projectId: 'alpha', args: ['refused'] }), { code: 'LATTICE_OWNER_TASK_REFUSED', status: 403 })
  await assert.rejects(f.facade.link({ projectId: 'alpha', plan: 'p', taskId: 'old' }), { code: 'LATTICE_UNAVAILABLE', status: 503 })
})

test('LATTICE_UNAVAILABLE names the path that fired, to the caller and in one log call', async () => {
  const logged = []
  let error = Object.assign(new Error('x'), { code: 'LATTICE_UNAVAILABLE' })
  const controller = { request: async () => { throw error } }
  const facade = createLatticeFacade({ controller, nudgeMs: null, onUnavailable: row => logged.push(row) })
  const cause = async () => (await facade.charts().catch(e => e)).cause
  assert.equal(await cause(), 'CHILD_UNAVAILABLE')
  error = Object.assign(new Error('x'), { code: 'LATTICE_NOT_ACCEPTED' }); assert.equal(await cause(), 'CHILD_NOT_ACCEPTED')
  error = Object.assign(new Error('x'), { code: 'LATTICE_NOT_ACCEPTING' }); assert.equal(await cause(), 'PARENT_NOT_ACCEPTING')
  error = Object.assign(new Error('x'), { code: 'LATTICE_IPC_INVALID' }); assert.equal(await cause(), 'CHILD_IPC_INVALID')
  error = Object.assign(new Error('x'), { code: 'MODULE_NOT_AVAILABLE' }); assert.equal(await cause(), 'PARENT_MODULE_NOT_AVAILABLE')
  error = new Error('boom'); assert.equal(await cause(), 'PARENT_UNKNOWN')
  error = Object.assign(new Error('x'), { code: 'LATTICE_UNAVAILABLE', cause: 'CLI_EXIT_2' }); assert.equal(await cause(), 'CLI_EXIT_2')
  const seen = await facade.charts().catch(e => e)
  assert.equal(seen.code, 'LATTICE_UNAVAILABLE'); assert.equal(seen.status, 503); assert.match(seen.message, /LATTICE_UNAVAILABLE \(cause CLI_EXIT_2\)/)
  assert.deepEqual(logged.at(-1), { cause: 'CLI_EXIT_2', method: 'charts' })
  // A request error the caller can act on keeps its code and is not an unavailable path.
  error = Object.assign(new Error('x'), { code: 'LATTICE_CHART_NOT_FOUND', status: 404 })
  const before = logged.length
  await assert.rejects(facade.chart('missing'), { code: 'LATTICE_CHART_NOT_FOUND' }); assert.equal(logged.length, before)
})

test('a seat run over the 16 MiB frame answers 413 LATTICE_RESULT_TOO_LARGE with a next_action and files nothing; other paths still read unavailable (BugHub d0a42588 r5)', async () => {
  const logged = []
  const controller = { request: async () => { throw Object.assign(new Error('x'), { code: 'LATTICE_IPC_MESSAGE_LIMIT' }) } }
  const facade = createLatticeFacade({ controller, nudgeMs: null, onUnavailable: row => logged.push(row) })
  const refused = await facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'display', 'read', '--json'] }).catch(e => e)
  assert.equal(refused.code, 'LATTICE_RESULT_TOO_LARGE'); assert.equal(refused.status, 413)
  assert.match(refused.next_action, /--open/); assert.match(refused.message, /^LATTICE_RESULT_TOO_LARGE: /)
  assert.deepEqual(logged, [], 'no LATTICE_UNAVAILABLE row')
  await assert.rejects(facade.charts(), { code: 'LATTICE_UNAVAILABLE', cause: 'CHILD_IPC_MESSAGE_LIMIT' })
  assert.deepEqual(logged, [{ cause: 'CHILD_IPC_MESSAGE_LIMIT', method: 'charts' }])
})

test('the facade\'s own timers are not filed as a refusal, a caller\'s refusal still is (BugHub d0a42588)', async () => {
  const logged = []
  const controller = { request: async () => { throw Object.assign(new Error('x'), { code: 'LATTICE_NOT_ACCEPTED' }) } }
  const facade = createLatticeFacade({ controller, nudgeMs: null, onUnavailable: row => logged.push(row) })
  assert.equal((await facade.nudge().catch(e => e)), null)
  await assert.rejects(facade.charts(), { code: 'LATTICE_UNAVAILABLE', cause: 'CHILD_NOT_ACCEPTED' })
  await facade.deliver()
  assert.deepEqual(logged, [{ cause: 'CHILD_NOT_ACCEPTED', method: 'charts' }], 'only the charts read of a caller is filed')
})

test('messages.send preserves only confirmed scheduler sweep failures and never revises queued receipts', async () => {
  const code = 'BOT_MEMORY_PRESSURE'
  const send = (sendmessage, from = 'scheduler') => createLatticeEffects({ messenger: { sendmessage } })(
    'messages.send', { from, target: 'bot-a', message: 'Lattice: you are not running' })
  const failed = () => ({ delivery: 'failed', delivery_id: 'd', code })
  const refuse = () => { throw Object.assign(new Error('private'), { code }) }
  assert.deepEqual(await send(failed), { delivery: 'failed', deliveryId: 'd', code })
  assert.deepEqual(await send(refuse), { delivery: 'failed', deliveryId: null, code })
  assert.deepEqual(await send(() => ({ ...failed(), delivery: 'queued' })), { delivery: 'queued', deliveryId: 'd' })
  assert.deepEqual(await send(failed, 'bot-b'), { delivery: 'failed', deliveryId: 'd' })
  await assert.rejects(send(refuse, 'bot-b'), { code })
  await assert.rejects(send(() => { throw new Error(code) }), { message: code })
})

test('orphan-wait: unlink is a write on the shared lane beside link; approvals.openCards answers per task and says unknown for anything unclear', async () => {
  const f = fixture()
  const release = f.hold()
  const writes = [f.facade.link({ projectId: 'alpha', plan: 'p', taskId: 't' }), f.facade.unlink({ projectId: 'beta', plan: 'p', taskId: 't' })]
  await tick()
  assert.deepEqual(f.calls.map(([method]) => method), ['link'], 'the shared lane runs one write at a time')
  release()
  await Promise.all(writes)
  assert.deepEqual(f.calls.map(([method, params]) => [method, params]), [['link', { projectId: 'alpha', plan: 'p', taskId: 't' }], ['unlink', { projectId: 'beta', plan: 'p', taskId: 't' }]])
  const tasks = [{ projectId: 'a', plan: 'p', taskId: 'x' }, { projectId: 'a', plan: 'p', taskId: 'y' }, { projectId: 'a', plan: 'p', taskId: 'z' }, { projectId: 'a', plan: 'p', taskId: 'w' }]
  const asked = []
  const answer = async port => createLatticeEffects({ openCards: port })('approvals.openCards', { tasks })
  assert.deepEqual(await answer(() => async params => (asked.push(params), { results: { 'a/p/x': 'open', 'a/p/y': 'deferred', 'a/p/z': 'none', 'a/p/w': 'bogus' } })),
    { results: { 'a/p/x': 'open', 'a/p/y': 'deferred', 'a/p/z': 'none', 'a/p/w': 'unknown' } })
  assert.deepEqual(asked, [{ tasks }])
  const unknown = { results: { 'a/p/x': 'unknown', 'a/p/y': 'unknown', 'a/p/z': 'unknown', 'a/p/w': 'unknown' } }
  for (const port of [null, () => undefined, () => null, () => async () => { throw new Error('APPROVALS_UNAVAILABLE') }, () => async () => ({ nonsense: true })]) assert.deepEqual(await answer(port), unknown)
})

test('routing.decide: the child\'s connection check reaches the real ConversationRouting; no key crosses, every failure is unavailable', async () => {
  const { validateLatticeEffect, validateLatticeEffectResult } = await import('../src/lattice-protocol.mjs')
  const { ConversationRouting } = await import('../src/conversation/routing.mjs')
  const { ask, QUESTIONS } = await import('../src/lattice/connection-check.mjs')
  let enabled = true
  const routing = new ConversationRouting({ read: async () => ({ enabled, epoch: enabled ? 1 : 2, apiKey: enabled ? 'secret-key' : null }),
    fetcher: async () => ({ ok: true, json: async () => ({ answers: Object.fromEntries(Object.keys(QUESTIONS).map(id => [id, { noul: 0.9, extra: 1 }])) }) }) })
  const crossed = []
  // The parent channel's own checks around the handler.
  const through = effects => async (method, params) => {
    validateLatticeEffect(method, params)
    const value = await effects(method, params)
    validateLatticeEffectResult(method, value); crossed.push(params, value)
    return value
  }
  const effect = through(createLatticeEffects({ bots: {}, routing }))
  assert.deepEqual(await ask(effect, { waitingTask: {} }), ['non_release_on_store_review', 'watch_or_unrelated_hold'])
  assert.deepEqual(Object.keys(crossed.at(-1).answers), Object.keys(QUESTIONS))
  assert.ok(!JSON.stringify(crossed).includes('secret-key'))
  enabled = false
  assert.equal(await ask(effect, {}), null)
  assert.deepEqual(crossed.at(-1), { unavailable: true })
  for (const broken of [null, { decide: async () => { throw new Error('CONVERSATION_ROUTING_STALE') } }]) {
    assert.equal(await ask(through(createLatticeEffects({ bots: {}, routing: broken })), {}), null)
    assert.deepEqual(crossed.at(-1), { unavailable: true })
  }
})

test('close stops the timers: no nudge, deliver or refresh starts afterwards', async () => {
  const f = fixture()
  f.facade.subscribe('alpha', () => {})
  await tick()
  const sent = f.calls.length
  f.facade.stop()
  assert.ok(f.nudges[0].cleared)
  assert.equal(await f.facade.nudge(), null)
  assert.equal(await f.facade.deliver(), null)
  f.nudges[0].run(); await f.fire()
  assert.equal(f.calls.length, sent)
})

test('close drops a deliver still queued behind a nudge', async () => {
  const f = slowChild()
  const nudge = f.facade.nudge()
  await tick()
  const deliver = f.facade.deliver()
  await tick()
  const link = f.facade.link({ projectId: 'alpha', plan: 'p', taskId: 't' })
  link.catch(() => {})
  // The sweep and what waits behind its lane do not hold close.
  await f.facade.close()
  assert.equal(await deliver, null)
  assert.deepEqual(f.sent, ['nudge'])
})

test('close waits for the seat writes already accepted, queued ones too, and takes no new one', async () => {
  const f = slowChild()
  const writes = [writeOn(f, 'alpha', 'a1'), writeOn(f, 'alpha', 'a2')]
  await tick()
  let closed = false
  const closing = f.facade.close().then(() => { closed = true })
  await assert.rejects(writeOn(f, 'alpha', 'late'), { code: 'LATTICE_UNAVAILABLE', cause: 'FACADE_CLOSING' })
  f.finish[0]()
  await tick(); await tick()
  assert.deepEqual(f.sent, ['a1', 'a2'])
  assert.equal(closed, false)
  f.finish[1]()
  await closing
  await Promise.all(writes)
})

test('a read cut off by the Body close reaches its caller and is not filed; the same failure before it is filed', async () => {
  const filed = []
  const dropped = Object.assign(new Error('LATTICE_IPC_DISCONNECTED'), { code: 'LATTICE_IPC_DISCONNECTED' })
  const f = fixture({ respond: () => dropped, onUnavailable: item => filed.push(item) })
  await assert.rejects(f.facade.chart('alpha'), { code: 'LATTICE_UNAVAILABLE', cause: 'CHILD_IPC_DISCONNECTED' })
  assert.deepEqual(filed, [{ cause: 'CHILD_IPC_DISCONNECTED', method: 'chart' }])
  f.facade.stop()
  await assert.rejects(f.facade.chart('alpha'), { code: 'LATTICE_UNAVAILABLE', cause: 'CHILD_IPC_DISCONNECTED' })
  assert.equal(filed.length, 1)
})

test('tasksNote writes through tasks.note and turns a refusal into a permanent error', async () => {
  const f = fixture({ respond: (method, params) => method === 'tasks.note' ? (params.taskKey === 'p/x/1' ? { ok: true } : { refused: 'TASK_UNKNOWN' }) : null })
  assert.deepEqual(await f.facade.tasksNote({ botId: 'bot-a', taskKey: 'p/x/1', text: 'folded' }), { ok: true })
  await assert.rejects(f.facade.tasksNote({ botId: 'bot-a', taskKey: 'p/x/2', text: 'folded' }), { code: 'TASK_UNKNOWN', permanent: true })
})

test('tasksStart and tasksRelease: child answers pass, an accepted write pushes the chart, a failure is refused or unknown', async () => {
  let answer
  const f = fixture({ respond: method => method.startsWith('tasks.') ? answer : null })
  const params = { botId: 'bot-a', sessionName: 'bot-a-clone-1', taskKey: 'p/x/1' }
  f.facade.subscribe('p', () => {})
  await tick()
  const pushes = () => f.calls.filter(([method]) => method === 'refresh').length
  const run = async (value, call = () => f.facade.tasksStart(params)) => {
    answer = value
    const before = pushes(), result = await call()
    await tick()
    return [result, pushes() - before]
  }
  const release = () => f.facade.tasksRelease({ ...params, reason: 'not started' })
  assert.deepEqual(await run({ started: true }), [{ started: true }, 1])
  assert.deepEqual(await run({ released: true }, release), [{ released: true }, 1])
  assert.deepEqual(await run({ refused: 'TASK_LEASED_TO_CLONE' }), [{ refused: 'TASK_LEASED_TO_CLONE' }, 0])
  assert.deepEqual(await run({ unknown: true }, release), [{ unknown: true }, 0])
  const failed = (code, extra) => Object.assign(new Error(code), { code, ...extra })
  assert.deepEqual(await run(failed('LATTICE_NOT_ACCEPTED', { outcome: 'not_accepted' })), [{ refused: 'LATTICE_UNAVAILABLE' }, 0])
  assert.deepEqual(await run(failed('LATTICE_CHART_NOT_FOUND', { outcome: 'unknown' })), [{ refused: 'LATTICE_CHART_NOT_FOUND' }, 0])
  assert.deepEqual(await run(failed('LATTICE_IPC_TIMEOUT', { outcome: 'unknown' }), release), [{ unknown: true }, 0])
  answer = failed('LATTICE_INVALID', { outcome: 'not_accepted' })
  await assert.rejects(f.facade.tasksStart(params), { code: 'LATTICE_INVALID' })
  assert.deepEqual(f.calls.find(([method]) => method === 'tasks.release')[1], { ...params, reason: 'not started' })
  await f.facade.close()
  assert.deepEqual(await f.facade.tasksStart(params), { refused: 'LATTICE_UNAVAILABLE' })
})

// d0a42588: a clone write that only waited its turn is not an outage, and a slow tasks.note is not written twice.
test('clone writes behind a busy lane expire unfiled and are never sent; a real child failure is still filed', async () => {
  let clock = 0
  const unavailable = []
  const f = fixture({ now: () => clock, onUnavailable: info => unavailable.push(info), respond: method => method === 'tasks.note' ? Object.assign(new Error('x'), { code: 'LATTICE_CHILD_EXITED' }) : null })
  const release = f.hold()
  const first = f.facade.run({ from: 'bot-a', projectId: 'alpha', args: ['todo', 'note'] })
  await tick()
  const note = assert.rejects(f.facade.tasksNote({ botId: 'bot-a', taskKey: 'alpha/p/t', text: 'done' }), { cause: 'QUEUE_WAIT_EXPIRED' })
  const start = f.facade.tasksStart({ botId: 'bot-a', sessionName: 's-clone-0123456789ab', taskKey: 'alpha/p/t' })
  clock = QUEUE_WAIT_MS + 1
  release()
  await first
  await note
  assert.deepEqual(await start, { refused: 'LATTICE_UNAVAILABLE' })
  assert.deepEqual(f.calls.map(([method]) => method), ['run'])
  assert.deepEqual(unavailable, [])
  await assert.rejects(f.facade.tasksNote({ botId: 'bot-a', taskKey: 'alpha/p/t', text: 'done' }), { code: 'LATTICE_UNAVAILABLE' })
  assert.deepEqual(unavailable.map(info => info.method), ['tasks.note'])
})

test('a tasks.note whose IPC deadline passes waits for the child; a child that never answers is filed once', async () => {
  const unavailable = [], timers = []
  let calls = 0, fail, end
  const controller = { request: () => {
    calls++
    const completion = new Promise(resolve => { end = resolve })
    return Object.defineProperty(new Promise((_, no) => { fail = () => no(Object.assign(new Error('LATTICE_IPC_TIMEOUT'), { code: 'LATTICE_IPC_TIMEOUT', outcome: 'unknown' })) }), 'completion', { value: completion })
  } }
  const facade = createLatticeFacade({ controller, nudgeMs: null, onUnavailable: info => unavailable.push(info), setTimer: (run, ms) => { const timer = { run, ms }; timers.push(timer); return timer }, clearTimer: timer => { if (timer) timer.cleared = true } })
  let settled = false
  const note = facade.tasksNote({ botId: 'bot-a', taskKey: 'alpha/p/t', text: 'done' }).finally(() => { settled = true })
  await tick()
  fail()
  await tick()
  assert.equal(settled, false)
  const [hung] = timers.filter(timer => timer.ms === NOTE_HUNG_MS)
  hung.run()
  assert.deepEqual(unavailable, [{ cause: 'CHILD_IPC_TIMEOUT', method: 'tasks.note' }])
  end({ ok: true })
  await note
  await tick()
  assert.equal(calls, 1)
  assert.equal(hung.cleared, true)
})

test('lane.release: the next write of a lane is sent while the released one is unanswered; MAX_WRITES still counts it, and close() waits for it', async () => {
  const sent = [], calls = []
  const controller = { request: (method, params) => {
    sent.push(params.args[1])
    let release, end
    const completion = new Promise(resolve => { end = resolve })
    const result = Object.defineProperty(completion.then(() => ({ method })), 'completion', { value: completion })
    Object.defineProperty(result, 'laneFree', { value: Promise.race([new Promise(resolve => { release = resolve }), completion]) })
    calls.push({ release, end })
    return result
  } }
  const facade = createLatticeFacade({ controller, nudgeMs: null })
  const writes = ['a', 'b', 'c', 'd', 'e'].map(step => writeRun({ facade }, step))
  await tick()
  assert.deepEqual(sent, ['a'])
  for (let i = 0; i < 3; i++) { calls[i].release(); await tick() }
  assert.deepEqual(sent, ['a', 'b', 'c', 'd'], 'each release passes the lane on before any answer')
  calls[3].release(); await tick()
  assert.equal(sent.length, 4, 'released calls still count against MAX_WRITES')
  calls[0].end(); await tick()
  assert.deepEqual(sent, ['a', 'b', 'c', 'd', 'e'])
  // A late completion of a released write must not free the lane its successor holds.
  const next = writeRun({ facade }, 'f')
  calls[1].end(); await tick()
  assert.equal(sent.length, 5)
  let closed = false
  const closing = facade.close().then(() => { closed = true })
  calls[4].release(); await tick()
  assert.equal(closed, false)
  for (const i of [2, 3, 4]) calls[i].end()
  await tick()
  calls[5].end()
  await Promise.all([...writes, next, closing])
})
