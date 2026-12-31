import test from 'node:test'
import assert from 'node:assert/strict'
import { AitermTransport } from '../src/aiterm-transport.mjs'

const receipt = { session_id: 'synthetic', wait_process: { executable: 'stub', args: [] } }
const killed = (signal = 'SIGKILL', exitCode = null) => Object.assign(new Error('AITERM_WAIT_INVALID'), { code: 'AITERM_WAIT_INVALID', signal, exitCode })
const done = { outcome: 'done' }

// Each step is an Error (rejects) or a result; the last one repeats.
function fixture({ steps, delays = [1, 1, 1, 1], onWait = () => {} }) {
  const calls = [], seat = { idleMs: null }
  const transport = new AitermTransport({ killedWaitDelays: delays, waitProcess: async () => {
    const step = steps[Math.min(calls.length, steps.length - 1)]
    calls.push(step)
    onWait(calls.length, seat)
    if (step instanceof Error) throw step
    return step
  } })
  transport.machineStreams.idleFor = () => seat.idleMs
  // A lost wait followed by timeout/running observes the seat: it is still there unless a test says otherwise.
  transport.client = { call: async () => ({ structuredContent: { exists: true, state: 'busy' } }) }
  return { transport, calls, seat }
}

test('a wait killed from outside is read again from the same receipt', async () => {
  for (const signal of ['SIGKILL', 'SIGTERM', 'SIGHUP', 'SIGINT']) {
    const f = fixture({ steps: [killed(signal), done] })
    assert.equal(await f.transport.waitUntilDone(receipt), done)
    assert.equal(f.calls.length, 2)
  }
})

test('a waiter that exits or crashes without JSON still fails', async () => {
  for (const error of [killed(null, 1), killed(null, 255), Object.assign(killed(null, 1), { waitLayer: 'seat_command' }), killed('SIGABRT'), killed('SIGSEGV')]) {
    const f = fixture({ steps: [error, done] })
    await assert.rejects(f.transport.waitUntilDone(receipt), error)
    assert.equal(f.calls.length, 1)
  }
})

test('kills 1 to 3 on an idle seat do not end the delivery, kill 4 does', async () => {
  const three = fixture({ steps: [killed(), killed(), killed(), done] })
  three.seat.idleMs = 200_000
  assert.equal(await three.transport.waitUntilDone(receipt), done)
  const four = fixture({ steps: [killed()] })
  four.seat.idleMs = 200_000
  await assert.rejects(four.transport.waitUntilDone(receipt), { waitOutcome: 'unsettled' })
  assert.equal(four.calls.length, 4)
})

test('a wait that returns JSON resets the kill count', async () => {
  const f = fixture({ steps: [killed(), killed(), killed(), { outcome: 'timeout' }, killed(), done],
    onWait: (n, seat) => { if (n > 4) seat.idleMs = 200_000 } })
  assert.equal(await f.transport.waitUntilDone(receipt), done)
})

test('the caller\'s abort ends the delay', async () => {
  const stop = new AbortController()
  const f = fixture({ steps: [killed(), done], delays: [60_000], onWait: () => setImmediate(() => stop.abort()) })
  await assert.rejects(f.transport.waitUntilDone(receipt, stop.signal), /AITERM_WAIT_STOPPED/)
  assert.equal(f.calls.length, 1)
})

test('leaving during the delay parks a wait without a caller signal (fork)', async () => {
  let settled = false
  const f = fixture({ steps: [killed(), done], delays: [60_000], onWait: () => setImmediate(() => f.transport.endTurnWaits()) })
  f.transport.waitUntilDone(receipt).then(() => { settled = true }, () => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(settled, false)
  assert.equal(f.calls.length, 1)
})

test('a kill while our own restart closes the seat ends as stopped with no diagnostic', async () => {
  const job = { id: 'job', bot: { id: 'bot-synthetic' }, controller: new AbortController(), follows: false, seatClosing: true, stopped: false,
    markStopped() { this.stopped = true } }
  const f = fixture({ steps: [killed(), { outcome: 'closed' }] })
  const reports = []
  f.transport.reportError = report => reports.push(report)
  await assert.rejects(f.transport.waitForTurnCompletion(job, { session: 'synthetic', receipt }, null, null), { code: 'BOT_STOPPED' })
  assert.equal(job.stopped, true)
  assert.deepEqual(reports, [])
})

const lostHop = () => Object.assign(killed(null, 255), { waitLayer: 'ssh' })
const launched = { ...receipt, launch_id: 'launch-1' }
const observing = (f, ...answers) => {
  let n = 0
  f.transport.client = { call: async name => {
    assert.equal(name, 'pty_observe')
    const answer = answers[Math.min(n++, answers.length - 1)]
    if (answer instanceof Error) throw answer
    return { structuredContent: answer }
  } }
  return () => n
}

test('a lost SSH hop is read again, and no seat is observed without a loss', async () => {
  const f = fixture({ steps: [lostHop(), done] })
  assert.equal(await f.transport.waitUntilDone(launched), done)
  const quiet = fixture({ steps: [{ outcome: 'timeout' }, done] })
  const asked = observing(quiet, {})
  assert.equal(await quiet.transport.waitUntilDone(launched), done)
  assert.equal(asked(), 0)
})

test('once restart or removal has begun a lost wait is not read again', async () => {
  for (const [error, during] of [[lostHop(), false], [killed(), false], [lostHop(), true]]) {
    const job = { id: 'job', bot: { id: 'bot-synthetic' }, controller: new AbortController(), follows: false, seatClosing: !during, stopped: false,
      markStopped() { this.stopped = true } }
    const f = fixture({ steps: [error, done], delays: [20], onWait: () => { if (during) setImmediate(() => { job.seatClosing = true }) } })
    await assert.rejects(f.transport.waitForTurnCompletion(job, { session: 'synthetic', receipt: launched }, null, null), { code: 'BOT_STOPPED' })
    assert.equal(f.calls.length, 1)
  }
})

test('after a loss a seat that is gone, dead, hibernated or relaunched ends the turn closed', async () => {
  for (const seat of [{ exists: false, state: 'missing' }, { exists: true, state: 'dead', launch_id: 'launch-1' },
    { exists: true, state: 'hibernated' }, { exists: true, state: 'busy', launch_id: 'launch-2' }]) {
    const f = fixture({ steps: [lostHop(), { outcome: 'timeout' }, done] })
    observing(f, seat)
    await assert.rejects(f.transport.waitUntilDone(launched), { waitOutcome: 'closed' })
  }
  const other = fixture({ steps: [{ outcome: 'done', launch_id: 'launch-2' }] })
  await assert.rejects(other.transport.waitUntilDone(launched), { waitOutcome: 'closed' })
  // The receipt names no launch: the observed one is compared with the wait result's.
  const unnamed = fixture({ steps: [lostHop(), { outcome: 'timeout', launch_id: 'launch-1' }, done] })
  observing(unnamed, { exists: true, state: 'idle', launch_id: 'launch-2' })
  await assert.rejects(unnamed.transport.waitUntilDone(receipt), { waitOutcome: 'closed' })
})

test('a present seat clears the loss; unknown or a failed observe keeps it', async () => {
  const there = fixture({ steps: [lostHop(), { outcome: 'timeout' }, { outcome: 'timeout' }, done] })
  const once = observing(there, { exists: true, state: 'busy', launch_id: 'launch-1' })
  assert.equal(await there.transport.waitUntilDone(launched), done)
  assert.equal(once(), 1)
  const unproven = fixture({ steps: [lostHop(), { outcome: 'timeout' }, { outcome: 'running' }, done] })
  const twice = observing(unproven, new Error('unreachable'), { exists: false, state: 'unknown' })
  assert.equal(await unproven.transport.waitUntilDone(launched), done)
  assert.equal(twice(), 2)
})

test('only a seat proven gone after a lost hop, on a read of the turn\'s own launch, ends the turn as completed', async () => {
  const own = { outcome: 'timeout', launch_id: 'launch-1' }
  const gone = { exists: false, state: 'missing' }
  const end = async (steps, ...seats) => {
    const f = fixture({ steps })
    observing(f, ...seats)
    const error = await f.transport.waitUntilDone(launched).then(() => assert.fail('ended done'), error => error)
    assert.equal(error.waitOutcome, 'closed')
    return error.turnCompleted === true
  }
  const slept = reason => ({ exists: true, state: 'hibernated', reason })
  assert.equal(await end([lostHop(), own], gone), true)
  assert.equal(await end([lostHop(), own], slept('native_vanished')), true)
  assert.equal(await end([lostHop(), own], { exists: true, state: 'busy', launch_id: 'launch-2' }), true)
  assert.equal(await end([lostHop(), killed(), own], gone), true)
  assert.equal(await end([lostHop(), own, killed(), own], { exists: true, state: 'busy', launch_id: 'launch-1' }, gone), false)
  assert.equal(await end([lostHop(), own], slept('idle_timeout')), false)
  assert.equal(await end([lostHop(), own], { exists: true, state: 'dead', launch_id: 'launch-1' }), false)
  assert.equal(await end([killed(), own], gone), false)
  assert.equal(await end([lostHop(), { outcome: 'done', launch_id: 'launch-2' }], gone), false)
  assert.equal(await end([lostHop(), { outcome: 'timeout' }], gone), false)
})
