import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AitermTransport } from '../src/aiterm-transport.mjs'

const unknown = { schema: 'bellteam.delivery-tracking.v1', admission: 'accepted', completion: 'unknown' }
// The status carries the safe failure fields only, never the original error object (aiterm-transport statusFailure).
const failedStatus = { code: 'BOT_DELIVERY_FAILED', delivery_error: { code: 'BOT_DELIVERY_FAILED' } }

async function fixture(t, { mode = 'agent_dispatch', sendError, wait, readError, statusError } = {}) {
  const project = await mkdtemp(join(tmpdir(), 'bellteam-tracking-status-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const calls = [], statuses = []
  const transport = new AitermTransport({ handoffContext: async () => '', waitProcess: wait,
    client: { async call(name) {
      calls.push(name)
      if (name === 'pty_send') {
        if (sendError) throw sendError
        return { structuredContent: { mode, event_cursor: 1,
          wait_process: { executable: 'fixture-only', args: [] } },
          ...(mode === 'agent_steer' ? { _meta: { 'aiterm/steer': {
            schema: 'aiterm.steer-ref.v1', input_ref: '0123456789abcdef', interim_from: 'v1:1:b:1',
          } } } : {}) }
      }
      if (name === 'pty_read') {
        if (readError) throw readError
        return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'fixture answer' } }
      }
      assert.fail(`unexpected operation ${name}`)
    } } })
  const bot = { id: 'bot-fixture', session: 'fixture-session', harness: 'codex', project }
  const start = (options = {}) => transport.turn(bot, 'fixture input', { ...options, onStatus: (...args) => {
    statuses.push(args)
    if (statusError && args[0] === 'running') throw statusError
  } })
  return { transport, bot, calls, statuses, start }
}

test('accepted input with a broken waiter keeps the original error and reports unknown completion once', async t => {
  const error = Object.assign(new Error('private canary'), { code: 'SEAT_PROCESS_FAILED', exitCode: 1, signal: null })
  const f = await fixture(t, { wait: async () => { throw error } })
  const completion = f.start()
  const rejected = assert.rejects(completion, value => value === error)
  assert.deepEqual(await completion.accepted, { delivery: 'running' })
  await rejected
  assert.deepEqual(f.statuses, [['running'], ['failed', { ...failedStatus, execution_failure: { step: 'wait', errorCode: 'SEAT_PROCESS_FAILED' } }, unknown]])
  assert.deepEqual(f.calls, ['pty_send'])
  assert.equal(Object.hasOwn(error, 'delivery_tracking'), false)
})

for (const [name, options] of [
  ['pre-admission refusal', { sendError: new Error('REFUSED') }],
  ['answer read failure after completion', { readError: new Error('READ_FAILED'), wait: async () => ({ outcome: 'done' }) }],
  ['native terminal error', { wait: async () => ({ outcome: 'error', error: 'fixture vendor failure' }) }],
]) test(`${name} has no tracking-unknown attribution`, async t => {
  const f = await fixture(t, options)
  const completion = f.start()
  await assert.rejects(completion)
  const failed = f.statuses.find(([status]) => status === 'failed')
  assert.ok(failed)
  assert.equal(failed[2], undefined)
  assert.equal(f.calls.filter(name => name === 'pty_send').length, 1)
})

// The input was accepted, so a failed running-status save reports accepted + unknown completion (never a replayable failure).
test('running status persistence failure is attributed as accepted with unknown completion', async t => {
  const f = await fixture(t, { statusError: new Error('SAVE_FAILED') })
  await assert.rejects(f.start())
  assert.deepEqual(f.statuses.find(([status]) => status === 'failed')?.[2], unknown)
  assert.equal(f.calls.filter(name => name === 'pty_send').length, 1)
})

// a526: the seat took the text and only the turn stopped at the limit, so the delivery is delivered.
test('native terminal rate limit is delivered without tracking-unknown attribution', async t => {
  const f = await fixture(t, { wait: async () => ({ outcome: 'rate_limited', rate_limit: 'fixture limit' }) })
  await assert.rejects(f.start())
  assert.deepEqual(f.statuses, [['running'], ['delivered']])
  assert.equal(f.calls.filter(name => name === 'pty_send').length, 1)
})

test('normal timeout and running continue to completion without tracking-unknown attribution', async t => {
  const outcomes = ['timeout', 'running', 'done']
  const f = await fixture(t, { wait: async () => ({ outcome: outcomes.shift() }) })
  assert.equal(await f.start(), 'fixture answer')
  assert.deepEqual(f.statuses, [['running'], ['delivered']])
  assert.deepEqual(outcomes, [])
  assert.equal(f.calls.filter(name => name === 'pty_send').length, 1)
})

test('a confirmed stopped job does not become tracking unknown', async t => {
  let failWait
  const f = await fixture(t, { wait: () => new Promise((_, reject) => { failWait = reject }) })
  const completion = f.start()
  const rejected = assert.rejects(completion, { code: 'BOT_STOPPED' })
  await completion.accepted
  const job = [...f.transport.active.values()][0]
  job.markStopped()
  failWait(new Error('wait aborted'))
  await rejected
  assert.equal(f.statuses.at(-1)[0], 'stopped')
  assert.equal(f.statuses.at(-1)[2], undefined)
})

test('an accepted steer with invalid wait JSON has unknown completion', async t => {
  const error = Object.assign(new Error('AITERM_WAIT_INVALID'), { code: 'AITERM_WAIT_INVALID', exitCode: 0 })
  const f = await fixture(t, { mode: 'agent_steer', wait: async () => { throw error } })
  const completion = f.start()
  const rejected = assert.rejects(completion, value => value === error)
  assert.deepEqual(await completion.accepted, { delivery: 'steered' })
  await rejected
  assert.deepEqual(f.statuses.at(-1), ['failed', { ...failedStatus, execution_failure: { step: 'wait', errorCode: 'AITERM_WAIT_INVALID' } }, unknown])
  assert.deepEqual(f.calls, ['pty_send'])
})

for (const waitFails of [false, true]) test(`interim persistence failure is not attributed to tracking (wait failure=${waitFails})`, async t => {
  const saveError = new Error('SAVE_INTERIM_FAILED')
  const waitError = new Error('WAIT_FAILED')
  const f = await fixture(t, { wait: async () => {
    if (waitFails) throw waitError
    return { outcome: 'done' }
  } })
  f.transport.followInterim = () => ({ stop: async () => { throw saveError } })
  const completion = f.start({ onInterim: () => {} })
  await assert.rejects(completion, value => value === saveError)
  assert.deepEqual(f.statuses.at(-1), waitFails ? ['failed', { ...failedStatus, execution_failure: { step: 'wait' } }, unknown] : ['failed', failedStatus])
})

test('accepted wait failure projects only known outcome and envelope codes', async t => {
  const f = await fixture(t, { wait: async () => ({ ok: false, code: 'AITERM_WAIT_FAILED', error: 'private canary' }) })
  await assert.rejects(f.start())
  assert.deepEqual(f.statuses.at(-1), ['failed', { ...failedStatus, execution_failure: {
    step: 'wait', turnCode: 'AITERM_TURN_UNDEFINED', waitFailureCode: 'AITERM_WAIT_FAILED',
  } }, unknown])
})

test('an accepted wait failure keeps its kind when Aiterm sends code null', async t => {
  const f = await fixture(t, { wait: async () => ({ ok: false, code: 'AITERM_WAIT_FAILED', failure: { kind: 'metadata', probe: null, code: null, signal: null } }) })
  await assert.rejects(f.start(), error => error.waitFailure?.kind === 'metadata' && error.waitFailure.code === null)
})

test('the transport keeps input_changed and a long ERR code from the wait envelope', async t => {
  const f = await fixture(t, { wait: async () => ({ ok: false, code: 'AITERM_WAIT_FAILED', failure: { kind: 'input_changed', code: 'ERR_STRING_TOO_LONG' } }) })
  await assert.rejects(f.start(), error => error.waitFailure?.kind === 'input_changed' && error.waitFailure.code === 'ERR_STRING_TOO_LONG')
})

test('unrecognized wait fields and message text do not enter status diagnostics', async t => {
  const failure = Object.assign(new Error('AITERM_TURN_PRIVATE: private canary'), {
    waitOutcome: 'private', code: 'PRIVATE', waitFailureCode: 'PRIVATE',
  })
  const f = await fixture(t, { wait: async () => { throw failure } })
  await assert.rejects(f.start())
  assert.deepEqual(f.statuses.at(-1), ['failed', { ...failedStatus, execution_failure: { step: 'wait' } }, unknown])
})

test('a turn that ended with its seat keeps the accepted / completion-unknown label and files nothing', async t => {
  const error = Object.assign(new Error('AITERM_TURN_CLOSED'), { waitOutcome: 'closed', turnCompleted: true })
  const f = await fixture(t, { wait: async () => { throw error } })
  const reports = []
  f.transport.reportError = report => reports.push(report)
  const completion = f.start()
  await assert.rejects(completion, value => value === error)
  const [status, detail, ...tracking] = f.statuses.at(-1)
  assert.equal(status, 'failed')
  assert.equal(detail.turnCompleted, true)
  assert.deepEqual(tracking, [unknown])
  assert.deepEqual(reports, [])
})
