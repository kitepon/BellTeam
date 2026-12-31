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
  for (const error of [killed(null, 1), killed(null, 255), killed('SIGABRT'), killed('SIGSEGV')]) {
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
