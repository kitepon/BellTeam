import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import { AitermTransport, agentWaitInput, runWaitProcess } from '../src/aiterm-transport.mjs'
import { createSeatProcessRunner } from '../src/seat-process.mjs'

const seatProject = '/synthetic-seat'
const program = source => ({ executable: process.execPath, args: ['-e', source] })
const outcome = (value, code) => program(`process.stdout.write(${JSON.stringify(JSON.stringify(value))});process.exitCode=${code}`)
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }

function syntheticEntry(t) {
  const spawn = childProcess.spawn
  // Replace only the privilege entry; stdout, exit, limits and cancellation use real child processes.
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    if (command !== 'sudo') return spawn(command, args, options)
    assert.equal(args[2], '/usr/local/libexec/bellteam-seat-exec')
    assert.equal(args[6], seatProject)
    const separator = args.indexOf('--', 7)
    assert.notEqual(separator, -1)
    return spawn(args[separator + 1], args.slice(separator + 2), options)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
}

test('wait JSON keeps done and nonzero outcomes on both seat and legacy paths', async t => {
  syntheticEntry(t)
  for (const [name, code] of [['done', 0], ['timeout', 3], ['running', 5], ['closed', 4],
    ['error', 7], ['rate_limited', 6], ['not_taken', 8]]) {
    const value = { outcome: name, turn_id: 'synthetic-turn', detail: { retained: true } }
    for (const project of [null, seatProject])
      assert.deepEqual(await runWaitProcess(outcome(value, code), null, { seatProject: project }), value)
  }
})

test('wait JSON does not relax runner defaults, malformed output, start, abort or buffer failures', async t => {
  syntheticEntry(t)
  const run = createSeatProcessRunner(seatProject)
  const nonzero = outcome({ outcome: 'timeout' }, 3)
  await assert.rejects(run(nonzero.executable, nonzero.args), { code: 'SEAT_PROCESS_FAILED', exitCode: 3 })
  for (const project of [null, seatProject])
    await assert.rejects(runWaitProcess(program("process.stdout.write('invalid');process.exitCode=1"), null, { seatProject: project }),
      { code: 'AITERM_WAIT_INVALID', exitCode: 1, signal: null, waitLayer: 'waiter' })
  // a444: the layer that ended it, from fixed stderr words and the exit code only
  for (const project of [null, seatProject]) {
    await assert.rejects(runWaitProcess(program("process.stderr.write('BELLTEAM_SEAT_COMMAND_FAILED\\n');process.exitCode=1"), null, { seatProject: project }), { waitLayer: 'seat_command' })
    await assert.rejects(runWaitProcess(program("process.exitCode=255"), null, { seatProject: project }), { waitLayer: 'ssh' })
    await assert.rejects(runWaitProcess(program("process.exitCode=1"), null, { seatProject: project }), { waitLayer: 'empty' })
  }
  await assert.rejects(runWaitProcess({ executable: '/synthetic-missing-wait', args: [] }, null, { seatProject }),
    { code: 'SEAT_PROCESS_START_FAILED' })
  const stopped = new AbortController()
  stopped.abort()
  await assert.rejects(runWaitProcess(nonzero, stopped.signal, { seatProject }), { code: 'ABORT_ERR', effect: 'not_started' })
  const active = new AbortController()
  const waiting = runWaitProcess(program('setInterval(() => {}, 1000)'), active.signal, { seatProject })
  active.abort()
  await assert.rejects(waiting, { code: 'ABORT_ERR' })
  await assert.rejects(runWaitProcess(program("process.stdout.write(' '.repeat(17 * 1024 * 1024))"), null, { seatProject }),
    { code: 'SEAT_BUFFER_EXCEEDED' })
})

test('seat timeout and running keep the watch busy until done before configure', { timeout: 10_000 }, async t => {
  syntheticEntry(t)
  const calls = [], results = [], reports = [], gates = [deferred(), deferred()]
  const seen = [deferred(), deferred()]
  t.after(() => gates.forEach(gate => gate.resolve()))
  const descriptor = outcome({ outcome: 'done' }, 0)
  const turn = { state: 'running', turn_id: 'synthetic-turn', wait_process: descriptor }
  let waits = 0
  const transport = new AitermTransport({
    reportError: report => reports.push(report),
    client: { async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_list') return { _meta: { 'aiterm/seat_turns': {
        schema: 'aiterm.seat-turns.v1', seats: [{ session_id: 'bot-a', harness: 'codex-cli', turn }],
      } } }
      assert.equal(name, 'agent_configure')
      return {}
    } },
    waitProcess: async (spec, signal) => {
      assert.equal(spec, descriptor)
      const index = waits++
      assert.ok(index < 3, 'only timeout, running, then done')
      const result = await runWaitProcess(outcome({ outcome: ['timeout', 'running', 'done'][index] }, [3, 5, 0][index]),
        signal, { seatProject })
      results.push(result.outcome)
      if (index < 2) { seen[index].resolve(); await gates[index].promise }
      return result
    },
  })
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', model: 'old-model', reasoningEffort: 'high' }
  await transport.watchSeatTurns([bot])
  const watch = transport.watches.get(bot.id)
  const configured = transport.reconfigure(bot, { ...bot, model: 'new-model' })
  for (let index = 0; index < 2; index++) {
    await seen[index].promise
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(transport.isIdle(bot.id), false)
    assert.equal(transport.watches.get(bot.id), watch)
    assert.equal(calls.some(([name]) => name === 'agent_configure'), false)
    gates[index].resolve()
  }
  await configured
  assert.deepEqual(results, ['timeout', 'running', 'done'])
  assert.deepEqual(reports, [])
  assert.equal(transport.isIdle(bot.id), true)
  assert.deepEqual(calls.filter(([name]) => name === 'agent_configure'), [
    ['agent_configure', { session_id: 'bot-a', model: 'new-model', reasoning_effort: 'high' }],
  ])
})

const receiptOf = args => ({ session_id: 'bot-a', wait_process: { executable: '/node', args: ['/lib/aiterm-wait-cli.js', ...args] } })

test('F9: agentWaitInput maps a plain local aiterm-wait command and refuses anything else', () => {
  assert.deepEqual(agentWaitInput(receiptOf(['--session', 'bot-a', '--cursor', '7', '--operation', 'sha256:' + 'a'.repeat(64)])),
    { session_id: 'bot-a', cursor: 7, operation_id: 'sha256:' + 'a'.repeat(64), wait_ms: 600_000 })
  assert.equal(agentWaitInput(receiptOf(['--session', 'bot-a', '--timeout', '30'])).wait_ms, 30_000)
  // What Aiterm really puts on every local TUI/machine receipt: without this mapping no wait ever used agent_wait.
  assert.deepEqual(agentWaitInput(receiptOf(['--session', 'bot-a', '--cursor', '0', '--launch', 'a'.repeat(32), '--input', 'b'.repeat(32)])),
    { session_id: 'bot-a', cursor: 0, expected_launch_id: 'a'.repeat(32), input_id: 'b'.repeat(32), wait_ms: 600_000 })
  assert.equal(agentWaitInput(receiptOf(['--session', 'other'])), null, 'another session')
  const watched = { wait_process: receiptOf(['--session', 'bot-a']).wait_process } // a seat_turns row has no session_id
  assert.equal(agentWaitInput(watched, 'bot-a').session_id, 'bot-a')
  assert.equal(agentWaitInput(watched), null)
  assert.equal(agentWaitInput(receiptOf(['--session', 'bot-a', '--surprise', 'x'])), null, 'unknown flag')
  assert.equal(agentWaitInput(receiptOf(['--session', 'bot-a', '--timeout', '9999'])), null, 'longer than agent_wait takes')
  assert.equal(agentWaitInput({ session_id: 'bot-a', wait_process: { executable: 'ssh', args: ['host', 'aiterm-wait --session bot-a'] } }), null, 'remote ssh string')
  assert.equal(agentWaitInput({ session_id: 'bot-a', wait_process: {} }), null)
})

test('F9: waitStep waits over the MCP connection when the Aiterm lists agent_wait; else, or on any error, the process path', async () => {
  const calls = [], spawned = []
  const done = { schema: 'aiterm.agent-wait-result.v1', outcome: 'done' }
  let listed = true, fail = false
  const client = { readToolSchemas: async () => (listed ? [{ name: 'pty_list' }, { name: 'agent_wait' }] : [{ name: 'pty_list' }]),
    call: async (name, input) => { calls.push([name, input]); if (fail) throw new Error('boom'); return { structuredContent: done } } }
  const transport = new AitermTransport({ waitProcess: async () => { spawned.push(1); return { outcome: 'done', via: 'process' } } })
  const receipt = receiptOf(['--session', 'bot-a', '--cursor', '3'])
  assert.deepEqual(await transport.waitStep(receipt, null, 'bot-a', client), done)
  assert.deepEqual(calls, [['agent_wait', { session_id: 'bot-a', cursor: 3, wait_ms: 600_000 }]])
  assert.equal(spawned.length, 0, 'no process')
  assert.equal((await transport.waitStep(receipt, null, 'bot-a', null)).via, 'process', 'no pinned client (seat-turn watch)')
  transport.agentWaitSeen = null; listed = false
  assert.equal((await transport.waitStep(receipt, null, 'bot-a', client)).via, 'process', 'older Aiterm')
  transport.agentWaitSeen = null; listed = true; fail = true
  assert.equal((await transport.waitStep(receipt, null, 'bot-a', client)).via, 'process', 'an error of the call')
  assert.equal((await transport.waitStep(receipt, null, 'bot-a', client)).via, 'process', 'and not tried again for a while')
  assert.equal(spawned.length, 4)
})

test('F9: a watched turn (no session_id on the row) waits by agent_wait with its abort signal', async () => {
  const seen = []
  const client = { readToolSchemas: async () => [{ name: 'agent_wait' }],
    call: async (name, input, options) => { seen.push([name, input.session_id, options?.signal]); return { structuredContent: { schema: 'aiterm.agent-wait-result.v1', outcome: 'done' } } } }
  const transport = new AitermTransport({ waitProcess: async () => { throw new Error('process path must not run') } })
  const controller = new AbortController()
  await transport.waitUntilDone({ wait_process: receiptOf(['--session', 'bot-a', '--cursor', '3']).wait_process }, controller.signal, 'bot-a', null, client)
  assert.deepEqual(seen.map(row => row.slice(0, 2)), [['agent_wait', 'bot-a']])
  // The wait gets the watch's signal combined with the engine's leaving signal (body shutdown).
  controller.abort()
  assert.equal(seen[0][2].aborted, true)
})

test('F9: an abort ends the agent_wait wait at once', async () => {
  const controller = new AbortController()
  const client = { readToolSchemas: async () => [{ name: 'agent_wait' }], call: () => new Promise(() => {}) }
  const transport = new AitermTransport({ waitProcess: async () => { throw new Error('process path must not run') } })
  const waiting = transport.waitStep(receiptOf(['--session', 'bot-a']), controller.signal, 'bot-a', client)
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(waiting, { code: 'ABORT_ERR' })
})

