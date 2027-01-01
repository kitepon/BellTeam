import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { BotAdministration } from '../src/bot-administration.mjs'
import { Diagnostics } from '../src/diagnostics.mjs'
import { executionFailureReport, reportExecutionFailure } from '../src/execution-failure-report.mjs'
import { runWaitProcess } from '../src/aiterm-wait-process.mjs'

const root = process.env.BELLTEAM_EXECUTION_FAILURE_SOURCE
  ? pathToFileURL(process.env.BELLTEAM_EXECUTION_FAILURE_SOURCE + '/') : new URL('../', import.meta.url)
const { AitermTransport } = await import(new URL('src/aiterm-transport.mjs', root))
const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', model: 'old', reasoningEffort: 'high', fastMode: false }
const running = id => ({ state: 'running', turn_id: id, wait_process: { executable: process.execPath, args: [] } })
const failedProcess = () => Object.assign(new Error('synthetic-secret-message'), {
  code: 'SEAT_PROCESS_FAILED', exitCode: 3, signal: null, stderr: 'synthetic-secret-stderr', stack: 'synthetic-secret-stack',
})

function watchFixture(t, waitProcess, reportError = () => {}, configure = () => ({})) {
  const calls = []
  let turn = running('turn-a')
  const transport = new AitermTransport({ waitProcess, reportError,
    client: { async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_list') return { _meta: { 'aiterm/seat_turns': {
        schema: 'aiterm.seat-turns.v1', seats: [{ session_id: bot.session, harness: 'codex-cli', turn }],
      } } }
      assert.equal(name, 'agent_configure')
      return configure(turn)
    } },
  })
  t.after(() => transport.close())
  return { transport, calls, setTurn: value => { turn = value } }
}

test('waiter failures retain watch until native idle before configure', { timeout: 10_000 }, async t => {
  const failed = deferred(), reports = []
  const f = watchFixture(t, async () => { failed.resolve(); throw failedProcess() }, report => {
    reports.push(report); throw Error('diagnostic fixture failure')
  })
  await f.transport.watchSeatTurns([bot]); await failed.promise; await tick()
  const configure = f.transport.reconfigure(bot, { ...bot, model: 'next' })
  await tick()
  assert.equal(f.transport.isIdle(bot.id), false)
  assert.equal(f.calls.some(([name]) => name === 'agent_configure'), false)
  f.setTurn(null); await f.transport.watchSeatTurns([bot]); await tick()
  assert.equal(f.transport.isIdle(bot.id), false)
  assert.equal(f.calls.some(([name]) => name === 'agent_configure'), false)
  f.setTurn({ state: 'unknown' }); await f.transport.watchSeatTurns([bot]); await tick()
  assert.equal(f.transport.isIdle(bot.id), false)
  assert.equal(f.calls.some(([name]) => name === 'agent_configure'), false)
  f.setTurn({ state: 'idle' }); await f.transport.watchSeatTurns([bot]); await configure
  assert.equal(f.calls.filter(([name]) => name === 'agent_configure').length, 1)
  assert.equal(reports.length, 1)
  assert.deepEqual(JSON.parse(reports[0].diagnostic_log), {
    schema: 'bellteam.execution-failure.v1', botId: bot.id, phase: 'seat_watch',
    errorCode: 'SEAT_PROCESS_FAILED', exitCode: 3, signal: null,
  })
  assert.doesNotMatch(JSON.stringify(reports), /synthetic-secret/u)
})

test('a replacement running turn stays busy and survives the previous watch finally', { timeout: 10_000 }, async t => {
  let waits = 0, refused = 0
  const nextDone = deferred()
  // a53 (configuration-delivery.md): the apply runs at the captured turn's end; Aiterm refuses it unissued while a newer turn runs.
  const f = watchFixture(t, async () => {
    if (++waits === 1) throw failedProcess()
    return nextDone.promise
  }, () => {}, turn => {
    if (turn?.state !== 'running') return {}
    refused++
    throw Object.assign(new Error('CONFIGURATION_NOT_APPLIED'), { code: 'CONFIGURATION_NOT_APPLIED', effect: 'not_started' })
  })
  t.after(() => nextDone.resolve({ outcome: 'done' }))
  await f.transport.watchSeatTurns([bot]); await tick()
  const old = f.transport.activity.watches.get(bot.id)
  const configure = f.transport.reconfigure(bot, { ...bot, model: 'next' })
  f.setTurn(running('turn-b')); await f.transport.watchSeatTurns([bot]); await tick()
  const next = f.transport.activity.watches.get(bot.id)
  assert.notEqual(next, old)
  assert.equal(next.turnId, 'turn-b')
  assert.equal(f.transport.isIdle(bot.id), false)
  f.setTurn(null); nextDone.resolve({ outcome: 'done' }); await configure
  assert.equal(f.transport.activity.watches.size, 0)
  assert.equal(refused, 1)
  assert.equal(f.calls.filter(([name]) => name === 'agent_configure').length, 2)
})

test('malformed real waiter output records a safe diagnostic and holds until native absence', { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'execution-wait-diagnostic-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'diagnostics.json'), diagnostics = new Diagnostics(path)
  await diagnostics.initialize()
  const recorded = deferred()
  const f = watchFixture(t, (_process, signal) => runWaitProcess({ executable: process.execPath,
    args: ['-e', "process.stdout.write('synthetic-secret-invalid-json');process.exitCode=1"] }, signal),
  async report => { await diagnostics.record(report); recorded.resolve() })
  await f.transport.watchSeatTurns([bot]); await recorded.promise
  assert.equal(f.transport.isIdle(bot.id), false)
  const [row] = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(row.category, 'SERVER_TURN_TRACKING_FAILED')
  assert.equal(JSON.parse(row.diagnostic_log).errorCode, 'AITERM_WAIT_INVALID')
  assert.equal(JSON.parse(row.diagnostic_log).exitCode, 1)
  assert.equal(JSON.parse(row.diagnostic_log).signal, null)
  assert.equal(JSON.parse(row.diagnostic_log).waitLayer, 'waiter')
  assert.doesNotMatch(JSON.stringify(row), /synthetic-secret/u)
  f.setTurn(undefined); await f.transport.watchSeatTurns([bot]); await f.transport.idle(bot.id)
})

test('configuration failure reaches Diagnostics with the original typed effect and no raw text', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'execution-config-diagnostic-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'diagnostics.json'), diagnostics = new Diagnostics(path)
  await diagnostics.initialize()
  const bots = new Map([[bot.id, bot]]), logs = []
  bots.previewUpdate = async (id, changes) => ({ ...bots.get(id), ...changes })
  bots.update = async (id, changes) => { const value = { ...bots.get(id), ...changes }; bots.set(id, value); return value }
  let calls = 0
  const admin = new BotAdministration({ bots, writeLog: line => logs.push(line), reportError: report => diagnostics.record(report),
    transport: { async isRunning() { return true }, async reconfigure() {
      calls++
      throw Object.assign(failedProcess(), { effect: 'not_started' })
    } },
  })
  await admin.update(bot.id, { model: 'next' }); await tick(); await diagnostics.pending
  const application = admin.view(bots.get(bot.id)).configurationApplication
  assert.deepEqual([application.state, application.outcome, application.effect], ['failed', 'not_applied', 'not_started'])
  const [row] = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(row.category, 'SERVER_MODEL_CONFIGURATION_FAILED')
  const detail = JSON.parse(row.diagnostic_log)
  assert.deepEqual([detail.errorCode, detail.exitCode, detail.signal, detail.outcome, detail.effect],
    ['SEAT_PROCESS_FAILED', 3, null, 'not_applied', 'not_started'])
  assert.doesNotMatch(JSON.stringify([row, logs]), /synthetic-secret/u)
  assert.equal(calls, 1)
})

test('diagnostic and stderr failures cannot change configuration failure or retry it', async () => {
  const bots = new Map([[bot.id, bot]])
  bots.previewUpdate = async (id, changes) => ({ ...bots.get(id), ...changes })
  bots.update = async (id, changes) => { const value = { ...bots.get(id), ...changes }; bots.set(id, value); return value }
  let calls = 0, reports = 0
  const admin = new BotAdministration({ bots, writeLog() { throw Error('logging failed') },
    reportError() { reports++; throw Error('diagnostics failed') },
    transport: { async isRunning() { return true }, async reconfigure() { calls++; throw failedProcess() } },
  })
  await admin.update(bot.id, { model: 'next' }); await tick()
  assert.deepEqual(admin.view(bots.get(bot.id)).configurationApplication.outcome, 'outcome_unknown')
  assert.equal(calls, 1); assert.equal(reports, 1)
})

test('diagnostics omit absent/unsafe fields and ignore normal or completed wait outcomes', async () => {
  const raw = Object.assign(new Error('synthetic-secret'), { code: 'SYNTHETIC_SECRET', signal: 'synthetic-secret',
    stdout: 'synthetic-secret', waitOutcome: 'synthetic-secret' })
  assert.deepEqual(JSON.parse(executionFailureReport(bot.id, 'seat_watch', raw).diagnostic_log),
    { schema: 'bellteam.execution-failure.v1', botId: bot.id, phase: 'seat_watch', waitOutcome: 'unknown' })
  for (const waitOutcome of ['timeout', 'running'])
    assert.equal(executionFailureReport(bot.id, 'seat_watch', { waitOutcome }), null)
  assert.equal(executionFailureReport(bot.id, 'seat_watch', { waitOutcome: 'error', turnCompleted: true }), null)
  assert.equal(JSON.parse(executionFailureReport(bot.id, 'configuration', raw).diagnostic_log).effect, 'possible')
  let called = 0
  await reportExecutionFailure(() => { called++; throw Error('synthetic-secret') }, bot.id, 'seat_watch', failedProcess())
  assert.equal(called, 1)
})

test('delivery wait keeps the original exception when diagnostic reporting fails', async () => {
  const original = failedProcess(), reports = []
  const transport = new AitermTransport({ waitProcess: async () => { throw original },
    reportError(report) { reports.push(report); throw Error('diagnostic fixture failure') },
  })
  await assert.rejects(transport.waitForTurnCompletion({ bot, follows: false, controller: new AbortController() },
    { receipt: { wait_process: {} } }), error => error === original)
  assert.equal(reports.length, 1)
  assert.equal(JSON.parse(reports[0].diagnostic_log).phase, 'delivery_wait')
})

test('b5159a79: a code bug in the configuration path names only its src file:line:col; a plain Error and peer text add nothing', () => {
  const bug = new TypeError("Cannot read properties of undefined (reading 'catch') secret-text")
  bug.stack = "TypeError: Cannot read properties of undefined (reading 'catch') secret-text\n    at Array.map (<anonymous>)\n    at file:///app/src/aiterm-transport.mjs:609:77\n    at async next (file:///app/node_modules/x/y.js:1:1)"
  const withSite = JSON.parse(executionFailureReport('bot-a', 'configuration', bug).diagnostic_log)
  assert.equal(withSite.failure.error_type, 'TypeError')
  assert.equal(withSite.failure.site, 'src/aiterm-transport.mjs:609:77')
  assert.doesNotMatch(JSON.stringify(withSite), /secret-text|properties of undefined/u)
  const plain = new Error('boom'); plain.stack = 'Error: boom\n    at file:///app/src/aiterm-transport.mjs:1:1'
  assert.equal(JSON.parse(executionFailureReport('bot-a', 'configuration', plain).diagnostic_log).failure.site, undefined)
  const outside = new TypeError('x'); outside.stack = 'TypeError: x\n    at file:///app/node_modules/x/y.js:1:1'
  assert.equal(JSON.parse(executionFailureReport('bot-a', 'configuration', outside).diagnostic_log).failure.site, undefined)
})

test('b5159a79 (a401): a configuration failure Aiterm returned keeps only its symbolic code, never the text', () => {
  const failure = error => JSON.parse(executionFailureReport('bot-a', 'configuration', error).diagnostic_log).failure
  const meta = Object.assign(new Error('aiterm: secret-text'), { aitermResponseReturned: true, aitermErrorCode: 'AGENT_CONFIGURE_TIMEOUT' })
  assert.equal(failure(meta).aiterm_error_code, 'AGENT_CONFIGURE_TIMEOUT')
  const text = Object.assign(new Error('aiterm: SESSION_NOT_FOUND: secret-text'), { aitermResponseReturned: true })
  assert.equal(failure(text).aiterm_error_code, 'SESSION_NOT_FOUND')
  assert.doesNotMatch(JSON.stringify(failure(text)), /secret-text/u)
  // Not returned by Aiterm (connection loss, timeout): no code is read from the text.
  assert.equal(failure(new Error('SESSION_NOT_FOUND: local')).aiterm_error_code, undefined)
  assert.equal(failure(Object.assign(new Error('plain words'), { aitermResponseReturned: true })).aiterm_error_code, undefined)
})

test('a delivery_completion failure keeps only a listed send step', () => {
  const step = failedStep => JSON.parse(executionFailureReport('bot-a', 'delivery_completion', Object.assign(new Error('x'), { failedStep })).diagnostic_log).failedStep
  for (const name of ['no_input', 'no_send_button', 'pictures_not_uploaded', 'send_not_submitted']) assert.equal(step(name), name)
  assert.equal(step('page text'), undefined)
})

// BugHub b5159a79: a confirmed stop that ends a model change is not a configuration failure; any other configuration failure still files.
test('a confirmed stop during a model change files nothing; another failure still files', () => {
  assert.equal(executionFailureReport('bot-a', 'configuration', Object.assign(new Error('stopped'), { code: 'BOT_STOPPED' })), null)
  assert.equal(executionFailureReport('bot-a', 'configuration', Object.assign(new Error('x'), { code: 'CONFIGURATION_STORAGE_INVALID' })).code, 'SERVER_MODEL_CONFIGURATION_FAILED')
})

// BugHub 7681ba25: a wait row names which failure it was instead of a bare 'unknown'.
test('a delivery_wait failure keeps unsettled, its AITERM_TURN code and the wait envelope code, never free text', () => {
  const row = error => JSON.parse(executionFailureReport('bot-a', 'delivery_wait', error).diagnostic_log)
  const unsettled = row(Object.assign(new Error('AITERM_TURN_UNSETTLED: the seat stream says idle'), { waitOutcome: 'unsettled' }))
  assert.equal(unsettled.waitOutcome, 'unsettled'); assert.equal(unsettled.turnCode, 'AITERM_TURN_UNSETTLED')
  const envelope = row(Object.assign(new Error('AITERM_TURN_UNDEFINED'), { waitOutcome: undefined, waitFailureCode: 'AITERM_WAIT_FAILED' }))
  const probe = row(Object.assign(new Error('AITERM_TURN_UNDEFINED'), { waitFailureCode: 'AITERM_WAIT_FAILED', waitFailure: { kind: 'process_probe', code: 'ETIMEDOUT' } }))
  assert.deepEqual(probe.waitFailure, { kind: 'process_probe', code: 'ETIMEDOUT' })
  assert.equal(envelope.waitOutcome, 'unknown'); assert.equal(envelope.turnCode, 'AITERM_TURN_UNDEFINED'); assert.equal(envelope.waitFailureCode, 'AITERM_WAIT_FAILED')
  const uncoded = row(Object.assign(new Error('AITERM_TURN_UNDEFINED'), { waitFailure: { kind: 'metadata', code: null } }))
  assert.deepEqual(uncoded.waitFailure, { kind: 'metadata', code: null })
  const waitFailure = (kind, code) => row(Object.assign(new Error('AITERM_TURN_UNDEFINED'), { waitFailure: { kind, code } })).waitFailure
  assert.deepEqual(waitFailure('other', 'ERR_STRING_TOO_LONG'), { kind: 'other', code: 'ERR_STRING_TOO_LONG' })
  assert.deepEqual(waitFailure('input_changed', null), { kind: 'input_changed', code: null })
  for (const code of ['secret words', 'ENV=1', 'ENOENT\n', 1]) assert.deepEqual(waitFailure('metadata', code), { kind: 'metadata', code: 'UNKNOWN' })
  assert.equal(waitFailure('secret words', 'ENOENT'), undefined)
  const hostile = row(Object.assign(new Error('secret words'), { waitOutcome: 'x', waitFailureCode: 'secret words' }))
  assert.equal(hostile.turnCode, undefined); assert.equal(hostile.waitFailureCode, undefined); assert.doesNotMatch(JSON.stringify(hostile), /secret/u)
})
