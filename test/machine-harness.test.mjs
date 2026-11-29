import assert from 'node:assert/strict'
import test from 'node:test'
import { AitermClient } from '../src/aiterm-client.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { authenticationPreflightFailure, baseHarness } from '../src/agent-launch-error.mjs'
import { configurationReceipt } from '../src/configuration-request.mjs'

// remote-seat.md "Claude machine mode": machine mode is Aiterm's harness claude-machine (Elegg a471-harness-split).
test('the client asks the container Aiterm for the harness before it sends anything', async () => {
  const client = new AitermClient()
  let sent = 0
  client.client = { request: async () => ({ tools: [{ name: 'agent_launch', inputSchema: { properties: { harness: { enum: ['claude-code', 'codex-cli'] } } } }] }), callTool: async () => { sent++ } }
  await assert.rejects(client.call('agent_launch', { harness: 'claude-machine', session_name: 's' }), { code: 'AGENT_HARNESS_UNAVAILABLE', effect: 'not_started' })
  await assert.rejects(client.call('agent_launch', { harness: 'codex-machine', session_name: 's' }), { code: 'AGENT_HARNESS_UNAVAILABLE', effect: 'not_started' })
  assert.equal(sent, 0)
  client.client.request = async () => ({ tools: [{ name: 'agent_launch', inputSchema: { properties: { harness: { enum: ['claude-code', 'claude-machine'] } } } }] })
  client.client.callTool = async () => { sent++; return { content: [], structuredContent: { schema: 'aiterm.agent-launch-result.v1', harness: 'claude-machine' } } }
  assert.equal((await client.call('agent_launch', { harness: 'claude-machine', session_name: 's' })).structuredContent.harness, 'claude-machine')
  assert.equal(sent, 1)
})

test('validators of an Aiterm value read claude-machine as claude-code', () => {
  assert.deepEqual([baseHarness('claude-machine'), baseHarness('claude-code'), baseHarness('codex-cli'), baseHarness(undefined)], ['claude-code', 'claude-code', 'codex-cli', undefined])
  const error = harness => ({ schema: 'aiterm.agent-launch-error.v1', harness, code: 'CLAUDE_AUTH_NOT_AUTHENTICATED', phase: 'authentication_preflight', effect: 'not_issued', session_created: false })
  assert.equal(authenticationPreflightFailure(error('claude-machine'))?.code, 'CLAUDE_AUTH_NOT_AUTHENTICATED')
  assert.equal(authenticationPreflightFailure(error('codex-cli')), null)
})

test('a model change of a machine seat: agent_configure answers harness claude-machine for provider claude', () => {
  const binding = { id: 'a1234567-1234-4123-8123-123456789abc', session_id: 'bot-m', launch_id: '1'.repeat(32), digest: '2'.repeat(64) }
  const receipt = harness => ({ schema: 'aiterm.agent-configure-request-result.v1', binding, request_state: 'terminal', outcome: 'applied', later_effect: 'unconfirmed',
    terminal_at: '2026-11-03T07:00:00.000Z', current: { availability: 'unsupported' }, observed_at: '2026-11-03T07:00:01.000Z',
    result: { schema: 'aiterm.agent-configure-result.v1', session_id: 'bot-m', provider: 'claude', harness, model: 'opus', reasoning_effort: 'high', fast: null } })
  for (const harness of ['claude-code', 'claude-machine']) assert.equal(configurationReceipt(receipt(harness), binding).result.harness, harness)
  assert.throws(() => configurationReceipt(receipt('codex-cli'), binding), { code: 'CONFIGURATION_RESULT_UNCONFIRMED' })
})

test('a restart resumes a machine seat with the machine harness and a TUI seat with its own', async () => {
  for (const [provider, base, machine, expected] of [['claude', 'claude-code', true, 'claude-machine'], ['claude', 'claude-code', false, 'claude-code'], ['codex', 'codex-cli', true, 'codex-machine'], ['codex', 'codex-cli', false, 'codex-cli']]) {
    const launched = []
    const transport = new AitermTransport({ runtimeLaunchesPath: '/nowhere/runtime-launches.json', captureRuntime: async () => ({ generation: 'g' }),
      client: { launchOptions: async () => ({}), async call(name, args) {
        launched.push([name, args.harness])
        return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
      } } })
    transport.runtimeLaunches = { 'bot-m': { machine, harness: base } }
    const bot = { id: 'bot-m', session: 'bot-m', harness: provider, project: '/tmp' }
    await transport.resumePreviouslyActive(bot, { harness: base, sessionId: 'bot-m', launchId: 'a'.repeat(32) })
    assert.deepEqual(launched, [['agent_launch', expected]])
    await transport.close?.()
  }
  // an Aiterm without the harness: the typed refusal the restart path already turns into a fresh continuation
  const old = new AitermTransport({ runtimeLaunchesPath: '/nowhere/runtime-launches.json', captureRuntime: async () => ({ generation: 'g' }),
    client: { launchOptions: async () => ({}), async call() { throw Object.assign(new Error('AGENT_HARNESS_UNAVAILABLE: claude-machine'), { code: 'AGENT_HARNESS_UNAVAILABLE', effect: 'not_started' }) } } })
  old.runtimeLaunches = { 'bot-m': { machine: true, harness: 'claude-code' } }
  await assert.rejects(old.resumePreviouslyActive({ id: 'bot-m', session: 'bot-m', harness: 'claude', project: '/tmp' }, { harness: 'claude-code', sessionId: 'bot-m', launchId: 'a'.repeat(32) }),
    { code: 'RESUME_CAPABILITY_UNAVAILABLE', effect: 'not_started' })
})

test('recorded Codex machine wake falls back only on a no-seat refusal and preserves the session', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const project = await mkdtemp(join(tmpdir(), 'machine-compat-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const bot = { id: 'bot-m', session: 'bot-m', harness: 'codex', project }
  const proof = { schema: 'aiterm.agent-launch-error.v1', harness: 'codex-machine', code: 'REMOTE_AITERM_TOO_OLD',
    phase: 'terminal', effect: 'not_started', session_created: false, action: 'Update Aiterm' }
  for (const [error, fallback] of [
    [Object.assign(Error('runtime'), { launchRefusal: proof }), true],
    [Object.assign(Error('AGENT_RESUME_UNCONFIRMED: saved launch'), { aitermResponseReturned: true }), false],
    [Object.assign(Error('REMOTE_AITERM_TOO_OLD: effect unknown'), { code: proof.code, effect: 'possible', aitermResponseReturned: true }), false],
    [Object.assign(Error('REMOTE_AITERM_TOO_OLD: first input answered'), { code: proof.code, launch: { initial_prompt: { status: 'started' } }, aitermResponseReturned: true }), false],
  ]) {
    const calls = []
    const transport = new AitermTransport({ runtimeLaunchesPath: join(project, 'launches.json'), handoffContext: async () => '',
      captureRuntime: async () => ({ generation: 'g' }), client: { launchOptions: async () => ({}), async call(name, args) {
        calls.push([name, args.harness, args.session_name])
        if (args.harness === 'codex-machine') throw error
        return { structuredContent: { session_id: args.session_name, harness: args.harness, startup: { status: 'ready' } } }
      } } })
    transport.runtimeLaunches = { [bot.session]: { machine: true, harness: 'codex-cli' } }
    if (fallback) await transport.wake(bot); else await assert.rejects(transport.wake(bot), failure => failure === error)
    assert.deepEqual(calls, [['agent_launch', 'codex-machine', bot.session], ...(fallback ? [['agent_launch', 'codex-cli', bot.session]] : [])])
    await transport.close()
  }
})

test('an unconfirmed old-runtime delivery never retries even if a subsequent pane read could be missing', async () => {
  const error = Object.assign(Error('result unknown'), { effect: 'possible' })
  const calls = []
  const transport = new AitermTransport({ client: { async call(name) { calls.push(name); throw error } } })
  await assert.rejects(transport.dispatch({ id: 'bot-m', harness: 'codex' }, 'once', []), failure => failure === error)
  assert.deepEqual(calls, ['pty_send'])
})

test('Codex machine uses the native waiter and base identity even with a TUI wait label', async () => {
  const launchId = 'a'.repeat(32)
  const turn = { state: 'running', turn_id: 'vendor-turn', started_at: new Date().toISOString(),
    event_cursor: 7, interim_from: null, wait_process: { executable: 'old-wait', args: [] } }
  const transport = new AitermTransport({ client: { async call() {
    return { structuredContent: { sessions: [{ session_id: 'bot-m', launch_id: launchId, harness: 'codex-machine', turn }] } }
  } }, waitProcess: async () => ({ outcome: 'done', harness: 'codex-cli', vendor: 'codex', turn_id: 'vendor-turn' }) })
  const view = await transport.seatTurns([{ id: 'bot-m', session: 'bot-m', harness: 'codex' }])
  assert.equal(view.get('bot-m').wait_process.executable, 'old-wait')
  assert.equal((await transport.waitUntilDone(view.get('bot-m'), null, 'bot-m')).outcome, 'done')
  assert.equal(baseHarness('codex-machine'), 'codex-cli')
  await transport.close()
})

test('a fenced answer requires 0.70.125 on the caller and preserves typed native no-effect refusals', async () => {
  const client = new AitermClient()
  const transport = new AitermTransport({ client })
  const bot = { id: 'bot-stream', session: 'bot-stream', harness: 'codex' }
  const launch = 'a'.repeat(32)
  const lines = [{ type: 'response', request_id: 'request-on-seat', result: { answers: {} } }]
  const args = { session_id: bot.session, expected_launch_id: launch, lines }
  const calls = []
  let version = '0.70.124', hasFence = true
  let reply
  client.client = {
    getServerVersion: () => ({ version }),
    request: async () => ({ tools: [{ name: 'stream_send', inputSchema: {
      type: 'object', properties: hasFence ? { expected_launch_id: { type: 'string' } } : {},
    } }] }),
    callTool: async input => { calls.push(input.arguments); if (reply instanceof Error) throw reply; return reply },
  }
  const answer = () => transport.streamSend(bot, args)
  await assert.rejects(answer(), { code: 'STREAM_LAUNCH_FENCE_UNAVAILABLE', effect: 'not_started' })
  version = '0.70.125'
  hasFence = false
  await assert.rejects(answer(), { code: 'STREAM_LAUNCH_FENCE_UNAVAILABLE', effect: 'not_started' })
  assert.deepEqual(calls, [])
  hasFence = true

  reply = { isError: true, content: [], _meta: { 'aiterm/stream_error': {
    schema: 'aiterm.stream-error.v1', code: 'STREAM_LAUNCH_MISMATCH', effect: 'not_started',
    session_id: bot.session, expected_launch_id: launch, current_launch_id: 'b'.repeat(32),
  } } }
  await assert.rejects(answer(), { code: 'STREAM_LAUNCH_MISMATCH', effect: 'not_started' })
  assert.deepEqual(calls.splice(0), [args])

  reply = { isError: true, content: [], _meta: { 'aiterm/error_code': { schema: 'aiterm.error-code.v1', code: 'REMOTE_AITERM_TOO_OLD' } } }
  await assert.rejects(answer(), { code: 'STREAM_LAUNCH_FENCE_UNAVAILABLE', effect: 'not_started' })
  assert.deepEqual(calls.splice(0), [args])

  reply = new Error('native connection lost')
  await assert.rejects(answer(), { code: 'STREAM_SEND_OUTCOME_UNKNOWN', effect: 'possible' })
  assert.deepEqual(calls.splice(0), [args])

  const receipt = { schema: 'aiterm.stream-send.v1', session_id: bot.session, launch_id: launch,
    accepted: 1, consumed: false, items: [{ type: 'response', request_id: lines[0].request_id, input_cursor: 81 }] }
  for (const invalid of [
    { ...receipt, accepted: 0 },
    { ...receipt, items: [{ ...receipt.items[0], type: 'control' }] },
    { ...receipt, items: [{ ...receipt.items[0], request_id: 'different' }] },
    { ...receipt, items: [...receipt.items, receipt.items[0]] },
  ]) {
    reply = { content: [], structuredContent: invalid }
    await assert.rejects(answer(), { code: 'STREAM_SEND_OUTCOME_UNKNOWN', effect: 'possible' })
    assert.deepEqual(calls.splice(0), [args])
  }
  reply = { content: [], structuredContent: receipt }
  assert.deepEqual(await answer(), receipt)
  assert.deepEqual(calls.splice(0), [args])

  const second = { type: 'response', request_id: 'another-request', result: {} }
  const both = { ...args, lines: [lines[0], second] }
  reply.structuredContent = { ...receipt, accepted: 2, items: [
    { ...receipt.items[0], request_id: second.request_id }, receipt.items[0],
  ] }
  await assert.rejects(transport.streamSend(bot, both), { code: 'STREAM_SEND_OUTCOME_UNKNOWN', effect: 'possible' })
  assert.deepEqual(calls.splice(0), [both])

  version = '0.70.124'
  await transport.streamSend(bot, { lines })
  assert.deepEqual(calls, [{ session_id: bot.session, lines }])
})

test('the isolated Codex switch uses the fixture only and falls back only after no effect', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const project = await mkdtemp(join(tmpdir(), 'codex-switch-fixture-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const calls = []
  let rejectMachine = false
  const transport = new AitermTransport({ captureRuntime: async () => ({ generation: null }), client: {
    async launchOptions() { return {} },
    async call(tool, args) {
      assert.equal(tool, 'agent_launch')
      calls.push([args.session_name, args.harness])
      if (rejectMachine && args.harness === 'codex-machine')
        throw Object.assign(new Error('unsupported'), { code: 'AGENT_HARNESS_UNAVAILABLE', effect: 'not_started' })
      return { structuredContent: { session_id: args.session_name, harness: args.harness,
        launch_id: 'a'.repeat(32), startup: { status: 'ready' } } }
    },
  } })
  t.after(() => transport.close())
  const seat = { id: 'bot-0e7c8dd3', project, harness: 'codex' }
  assert.equal(await transport.wake(seat), seat.id)
  rejectMachine = true
  assert.equal(await transport.wake(seat), seat.id)
  const ordinary = { ...seat, id: 'bot-bbbbbbbb' }
  assert.equal(await transport.wake(ordinary), ordinary.id)
  assert.deepEqual(calls, [[seat.id, 'codex-machine'], [seat.id, 'codex-machine'],
    [seat.id, 'codex-cli'], [ordinary.id, 'codex-cli']])
})
