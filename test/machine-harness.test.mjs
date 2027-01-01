import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  const receipt = (provider, harness, extra = {}) => ({ schema: 'aiterm.agent-configure-request-result.v1', binding, request_state: 'terminal', outcome: 'applied', later_effect: 'unconfirmed',
    terminal_at: '2026-11-03T07:00:00.000Z', current: { availability: 'unsupported' }, observed_at: '2026-11-03T07:00:01.000Z',
    result: { schema: 'aiterm.agent-configure-result.v1', session_id: 'bot-m', provider, harness, model: 'opus', reasoning_effort: 'high', fast: null, ...extra } })
  for (const harness of ['claude-code', 'claude-machine']) assert.equal(configurationReceipt(receipt('claude', harness), binding).result.harness, harness)
  for (const [provider, harness] of [['codex', 'codex-machine'], ['cursor', 'cursor-machine'], ['grok', 'grok-machine'], ['antigravity', 'antigravity-machine']]) {
    assert.equal(configurationReceipt(receipt(provider, harness, { applies_from: 'next_turn' }), binding).result.harness, harness)
  }
  assert.throws(() => configurationReceipt(receipt('claude', 'codex-cli'), binding), { code: 'CONFIGURATION_RESULT_UNCONFIRMED' })
  assert.throws(() => configurationReceipt(receipt('codex', 'codex-machine', { applies_from: 'bogus' }), binding), { code: 'CONFIGURATION_RESULT_UNCONFIRMED' })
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
  const project = await mkdtemp(join(tmpdir(), 'machine-compat-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const bot = { id: 'bot-m', session: 'bot-m', harness: 'codex', project }
  const proof = { schema: 'aiterm.agent-launch-error.v1', harness: 'codex-machine', code: 'REMOTE_AITERM_TOO_OLD',
    phase: 'terminal', effect: 'not_started', session_created: false, action: 'Update Aiterm' }
  for (const [error, mode] of [
    [Object.assign(Error('runtime'), { launchRefusal: proof }), 'fallback'],
    [Object.assign(Error('AGENT_RESUME_UNCONFIRMED: saved launch'), { aitermResponseReturned: true }), 'fresh'],
    [Object.assign(Error('REMOTE_AITERM_TOO_OLD: effect unknown'), { code: proof.code, effect: 'possible', aitermResponseReturned: true }), 'fail'],
    [Object.assign(Error('REMOTE_AITERM_TOO_OLD: first input answered'), { code: proof.code, launch: { initial_prompt: { status: 'started' } }, aitermResponseReturned: true }), 'fail'],
  ]) {
    const calls = []
    let machineAttempts = 0
    const transport = new AitermTransport({ runtimeLaunchesPath: join(project, 'launches.json'), handoffContext: async () => '',
      captureRuntime: async () => ({ generation: 'g' }), client: { launchOptions: async () => ({}), async call(name, args) {
        calls.push([name, args.harness, args.session_name])
        if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
        if (args.harness === 'codex-machine' && ++machineAttempts === 1) throw error
        return { structuredContent: { session_id: args.session_name, harness: args.harness, startup: { status: 'ready' } } }
      } } })
    transport.runtimeLaunches = { [bot.session]: { machine: true, harness: 'codex-cli' } }
    if (mode === 'fail') await assert.rejects(transport.wake(bot), failure => failure === error)
    else await transport.wake(bot)
    // A wake with no observation yet observes once (a hibernated record resumes without env_vars; delivery-details.md).
    const observe = ['pty_observe', undefined, undefined]
    const expected = mode === 'fallback'
      ? [observe, ['agent_launch', 'codex-machine', bot.session], ['agent_launch', 'codex-cli', bot.session]]
      : mode === 'fresh'
        ? [observe, ['agent_launch', 'codex-machine', bot.session], ['pty_close', undefined, undefined], ['agent_launch', 'codex-machine', bot.session]]
        : [observe, ['agent_launch', 'codex-machine', bot.session]]
    assert.deepEqual(calls, expected)
    await transport.close()
  }
})

test('a member switched to Codex starts on the machine harness, also through a restart', async t => {
  const project = await mkdtemp(join(tmpdir(), 'machine-switch-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const bot = { id: 'bot-m', session: 'bot-m', harness: 'codex', project }
  for (const options of [{}, { allowFreshAcp: false }]) {
    const launched = []
    const transport = new AitermTransport({ runtimeLaunchesPath: join(project, 'switch.json'), handoffContext: async () => '',
      captureRuntime: async () => ({ generation: 'g' }), client: { launchOptions: async () => ({}), async call(name, args) {
        if (name === 'agent_launch') launched.push(args.harness)
        return { structuredContent: { session_id: args.session_name, harness: args.harness, startup: { status: 'ready' } } }
      } } })
    transport.runtimeLaunches = { [bot.session]: { machine: true, harness: 'cursor-cli' } }
    await transport.wake(bot, options)
    assert.deepEqual(launched, ['codex-machine'])
    await transport.close()
  }
})

test('Antigravity auto approval uses the actual launch schema', async () => {
  const client = new AitermClient()
  const calls = []
  let approval
  client.client = {
    request: async () => ({ tools: [{ name: 'agent_launch', inputSchema: { properties: {
      harness: { enum: ['antigravity-machine'] }, auto_approve: approval,
    } } }] }),
    callTool: async ({ arguments: args }) => { calls.push(args); return { content: [] } },
  }
  const launch = { harness: 'antigravity-machine', session_name: 's', auto_approve: true }
  await client.call('agent_launch', launch)
  approval = { type: 'string' }
  await client.call('agent_launch', launch)
  approval = { type: 'boolean' }
  await client.call('agent_launch', launch)
  assert.deepEqual(calls.map(args => args.auto_approve), [undefined, undefined, true])
})

test('Antigravity dispatches after a published ready receipt without a launch ID and strictly resumes', async t => {
  const project = await mkdtemp(join(tmpdir(), 'antigravity-seat-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const bot = { id: 'bot-agy', session: 'bot-agy', harness: 'antigravity', project, reasoningEffort: 'medium', fastMode: true }
  const launch = 'a'.repeat(32), wait = { executable: 'aiterm-wait', args: ['--cursor', '17'] }
  const calls = [], waited = []
  let launched = false, accepted = 0, bridgeEnabled = true
  const transport = new AitermTransport({ localSeatMcp: { internalPort: 4187, callBridgeEnabled: () => bridgeEnabled }, runtimeLaunchesPath: join(project, 'launches.json'), handoffContext: async () => '',
    captureRuntime: async () => ({ generation: 'g' }), waitProcess: async request => { waited.push(request); return { outcome: 'done' } },
    client: { launchOptions: async () => ({}), async call(name, args) {
      calls.push([name, args])
      if (name === 'agent_launch') {
        launched = true
        return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name,
          harness: 'antigravity-machine', ...(args.require_existing_resume ? { launch_id: null } : {}),
          startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
      }
      if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: bot.session,
        harness: launched ? 'antigravity-machine' : null, exists: launched, pane_alive: launched, launch_id: launched ? launch : null,
        state: launched ? 'idle' : 'missing' } }
      assert.equal(name, 'pty_send')
      if (!launched) throw Object.assign(new Error('seat is missing'), { code: 'AGENT_SESSION_REQUIRED', effect: 'not_started' })
      accepted++
      return { structuredContent: { mode: 'agent_dispatch', session_id: bot.session, launch_id: launch,
        event_cursor: 17, wait_process: wait, harness: 'antigravity-machine' } }
    } } })
  t.after(() => transport.close())
  const delivery = await transport.dispatch(bot, 'once', [])
  assert.equal(delivery.receipt.event_cursor, 17)
  assert.equal(delivery.receipt.launch_id, launch)
  assert.deepEqual(await transport.screen(bot), { online: true, screen: '', machine: true })
  assert.equal((await transport.readRuntimeLaunches())[bot.session].launchId, null, 'observation does not rewrite the original receipt')
  assert.equal((await transport.waitUntilDone(delivery.receipt)).outcome, 'done')
  assert.deepEqual(waited, [wait])
  bridgeEnabled = false
  await transport.resumePreviouslyActive(bot, { harness: 'antigravity-machine', sessionId: bot.session, launchId: launch })
  assert.equal((await transport.readRuntimeLaunches())[bot.session].launchId, null)
  await assert.rejects(transport.forkInquiry(bot, 'read-only inquiry', { forkId: 'fork1' }), { code: 'FORK_UNAVAILABLE', effect: 'not_started' })
  const launchArgs = calls.filter(([name]) => name === 'agent_launch').map(([, args]) => args)
  assert.deepEqual(launchArgs.map(args => [args.harness, args.session_name, args.require_existing_resume, args.fast]), [
    ['antigravity-machine', bot.session, undefined, undefined], ['antigravity-machine', bot.session, true, undefined],
  ])
  const headers = { 'X-Bellteam-Seat': '${AITERM_SESSION_ID}', 'X-Bellteam-Launch-Id': '${AITERM_AGENT_LAUNCH_ID}' }
  const bellteam = { type: 'http', url: 'http://127.0.0.1:4187/mcp', headers, replace: true }
  assert.deepEqual(launchArgs[0].mcp_config, { mcpServers: { bellteam,
    'call-bridge': { ...bellteam, url: 'http://127.0.0.1:4187/mcp/call-bridge' } } })
  assert.deepEqual(launchArgs[1].mcp_config, { mcpServers: { bellteam } })
  assert.deepEqual(launchArgs.map(args => args.auto_approve), [true, undefined])
  assert.equal(launchArgs[0].reasoning_effort, 'medium')
  assert.equal(accepted, 1)
})

test('Switching to Antigravity requests Turbo for the existing suffixed seat', async t => {
  const project = await mkdtemp(join(tmpdir(), 'antigravity-switch-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const current = { id: 'bot-agy', session: 'bot-agy-1st-switch', harness: 'codex', project }
  const next = { ...current, harness: 'antigravity' }
  const calls = []
  const transport = new AitermTransport({ handoffContext: async () => '', captureRuntime: async () => ({ generation: null }),
    client: { launchOptions: async () => ({}), async call(name, args) {
      calls.push([name, args])
      if (name === 'pty_close') return {}
      assert.equal(name, 'agent_launch')
      return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name,
        harness: args.harness, startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
    } } })
  t.after(() => transport.close())
  assert.deepEqual(await transport.reconfigure(current, next), { botId: next.id, session: next.session, mode: 'restart' })
  assert.deepEqual(calls.map(([name]) => name), ['pty_close', 'agent_launch'])
  assert.equal(calls[1][1].session_name, next.session)
  assert.equal(calls[1][1].harness, 'antigravity-machine')
  assert.equal(calls[1][1].auto_approve, true)
  await transport.wake(next, { setupTest: true })
  assert.equal(calls[2][1].auto_approve, undefined)
})

test('Antigravity does not fall back or replace a saved seat after a pre-launch refusal', async t => {
  const project = await mkdtemp(join(tmpdir(), 'antigravity-refusal-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const bot = { id: 'bot-agy', session: 'bot-agy', harness: 'antigravity', project }
  const calls = []
  let code = 'AGENT_HARNESS_UNAVAILABLE'
  const transport = new AitermTransport({ handoffContext: async () => '',
    client: { async call(name, args) { if (name === 'agent_launch') calls.push([name, args.harness]); throw Object.assign(new Error(code), { code, effect: 'not_started' }) } } })
  t.after(() => transport.close())
  await assert.rejects(transport.wake(bot), { code, effect: 'not_started' })
  code = 'AGENT_RESUME_CONFLICT'
  await assert.rejects(transport.wake(bot), { code, effect: 'not_started' })
  assert.deepEqual(calls, [['agent_launch', 'antigravity-machine'], ['agent_launch', 'antigravity-machine']])
})

test('dispatch closes a hibernated seat of another harness before launching antigravity', async t => {
  const project = await mkdtemp(join(tmpdir(), 'antigravity-cross-harness-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const bot = { id: 'bot-ingrid', session: 'bot-ingrid-1st-mx3x1zqi', harness: 'antigravity', model: 'gemini-4-carbon-high', reasoningEffort: 'high', project }
  const calls = []
  let sent = 0
  const transport = new AitermTransport({
    handoffContext: async () => '',
    client: {
      async call(name, args) {
        calls.push([name, args])
        if (name === 'pty_send') {
          if (sent++ === 0) throw Object.assign(new Error('AGENT_SESSION_REQUIRED: hibernated'), { code: 'AGENT_SESSION_REQUIRED', aitermResponseReturned: true })
          return { structuredContent: { schema: 'aiterm.pty-send-result.v1', session_id: args.session_id, launch_id: 'b'.repeat(32), input_id: 'in1', accepted: true } }
        }
        if (name === 'pty_observe') {
          return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: bot.session, exists: true, state: 'hibernated', harness: 'claude-machine', launch_id: 'a'.repeat(32), pane_alive: false } }
        }
        if (name === 'pty_close') {
          return { structuredContent: { schema: 'aiterm.pty-close-result.v1', session_id: args.session_id, outcome: 'closed' } }
        }
        if (name === 'agent_launch') {
          return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, harness: 'antigravity-machine', launch_id: 'b'.repeat(32), startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
        }
        throw new Error(`unexpected tool ${name}`)
      },
    },
  })
  t.after(() => transport.close())
  await transport.dispatch(bot, 'hello', [])
  assert.deepEqual(calls.map(([name]) => name), ['pty_send', 'pty_observe', 'pty_close', 'agent_launch', 'pty_send'])
  assert.equal(calls[2][1].hibernate, undefined)
  assert.equal(calls[3][1].harness, 'antigravity-machine')
})

test('dispatch closes a hibernated codex seat before sending when the saved harness is claude (pty_send would resume it)', async t => {
  const project = await mkdtemp(join(tmpdir(), 'cross-harness-send-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const runtimeLaunchesPath = join(project, 'launches.json')
  await writeFile(runtimeLaunchesPath, JSON.stringify({ launches: { 'bot-guide': { harness: 'codex-cli' } } }))
  const bot = { id: 'bot-guide', session: 'bot-guide', harness: 'claude', project }
  const calls = []
  const transport = new AitermTransport({
    runtimeLaunchesPath,
    handoffContext: async () => '',
    client: {
      async call(name, args) {
        calls.push([name, args])
        if (name === 'pty_observe') {
          return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: bot.session, exists: true, state: 'hibernated', harness: 'codex-cli', launch_id: 'a'.repeat(32), pane_alive: false } }
        }
        if (name === 'pty_close') return { structuredContent: { schema: 'aiterm.pty-close-result.v1', session_id: args.session_id, outcome: 'closed' } }
        if (name === 'agent_launch') {
          return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, harness: args.harness, launch_id: 'b'.repeat(32), startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
        }
        if (name === 'pty_send') return { structuredContent: { schema: 'aiterm.pty-send-result.v1', session_id: args.session_id, launch_id: 'b'.repeat(32), input_id: 'in1', accepted: true } }
        throw new Error(`unexpected tool ${name}`)
      },
    },
  })
  t.after(() => transport.close())
  await transport.dispatch(bot, 'hello', [])
  const names = calls.map(([name]) => name)
  assert.ok(names.indexOf('pty_close') < names.indexOf('pty_send'), names.join())
  assert.equal(names.filter(name => name === 'pty_send').length, 1)
  assert.equal(calls.find(([name]) => name === 'agent_launch')[1].harness, 'claude-machine')
})

test('Grok and Cursor use ACP only for a proved fresh seat or a matching saved machine launch', async t => {
  const project = await mkdtemp(join(tmpdir(), 'optional-acp-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  for (const provider of ['grok', 'cursor']) await t.test(provider, async t => {
    const bot = { id: `bot-${provider}`, session: `bot-${provider}`, harness: provider, project, model: 'selected-model', reasoningEffort: 'high' }
    const tui = `${provider}-cli`, machine = `${provider}-machine`, launch = 'a'.repeat(32), resumed = 'b'.repeat(32)
    const calls = []
    let observation, refusal, returnedHarness
    const transport = new AitermTransport({ runtimeLaunchesPath: join(project, `${provider}.json`), handoffContext: async () => '',
      localSeatMcp: { internalPort: 4187, callBridgeEnabled: () => true }, captureRuntime: async () => ({ generation: 'g' }), client: { async call(tool, args) {
        calls.push([tool, args])
        if (tool === 'pty_observe') return { structuredContent: observation }
        assert.equal(tool, 'agent_launch')
        if (args.harness === machine && refusal) throw refusal
        return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name,
          harness: returnedHarness ?? args.harness, launch_id: args.require_existing_resume ? resumed : launch,
          startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
      } } })
    t.after(() => transport.close())
    const launchCalls = () => calls.filter(([tool]) => tool === 'agent_launch').map(([, args]) => args)
    const wake = async () => { calls.length = 0; await transport.wakeNow(bot); return launchCalls().map(args => args.harness) }
    assert.deepEqual(await wake(), [tui], 'an unconfirmed pre-existing seat retains TUI selection')
    observation = { schema: 'aiterm.pty-observe-result.v1', session_id: bot.session, exists: false, state: 'missing', launch_id: null }
    assert.deepEqual(await wake(), [tui], 'a recorded TUI launch is still TUI even if absent now')
    delete transport.runtimeLaunches[bot.session]
    refusal = Object.assign(new Error('old recipient'), { code: 'AGENT_HARNESS_UNAVAILABLE', effect: 'not_started' })
    assert.deepEqual(await wake(), [machine, tui], 'only a proved pre-effect refusal permits a fresh fallback')
    delete transport.runtimeLaunches[bot.session]
    refusal = null
    returnedHarness = tui
    calls.length = 0
    await assert.rejects(transport.wakeNow(bot), { message: `AITERM_LAUNCH_RECEIPT_INVALID: ${machine}`, effect: 'possible' })
    assert.deepEqual(launchCalls().map(args => args.harness), [machine])
    returnedHarness = null
    assert.deepEqual(await wake(), [machine])
    assert.equal(launchCalls()[0].reasoning_effort, 'high')
    assert.equal(launchCalls()[0].model, 'selected-model')
    assert.equal('write_scope' in launchCalls()[0], false)
    assert.deepEqual(await wake(), [machine], 'a recorded machine launch stays machine')
    calls.length = 0
    await transport.resumePreviouslyActive(bot, { harness: machine, sessionId: bot.session, launchId: launch })
    assert.deepEqual(launchCalls().map(args => [args.harness, args.require_existing_resume]), [[machine, true]])
    const headers = { 'X-Bellteam-Seat': '${AITERM_SESSION_ID}', 'X-Bellteam-Launch-Id': '${AITERM_AGENT_LAUNCH_ID}' }
    const entry = path => ({ type: 'http', url: `http://127.0.0.1:4187${path}`, headers, replace: true })
    assert.deepEqual(launchCalls()[0].mcp_config, provider === 'grok'
      ? { mcpServers: { bellteam: entry('/mcp'), 'call-bridge': entry('/mcp/call-bridge') } } : undefined)
    assert.equal(transport.runtimeLaunches[bot.session].launchId, resumed)
    calls.length = 0
    await assert.rejects(transport.forkInquiry(bot, 'fork', { forkId: 'one' }), { code: 'FORK_UNAVAILABLE', effect: 'not_started', status: 409 })
    refusal = Object.assign(new Error('saved conversation missing'), { code: 'AGENT_RESUME_CONFLICT', effect: 'not_started' })
    await assert.rejects(transport.wakeNow(bot), refusal)
    assert.deepEqual(calls.map(([tool, args]) => [tool, args.harness]), [['pty_observe', undefined], ['agent_launch', machine]], 'no TUI or close/retry after failed saved wake')
  })
})

test('observed-only ACP seats use observation for screen and refuse forks before dispatch', async t => {
  for (const provider of ['grok', 'cursor']) await t.test(provider, async t => {
    const bot = { id: `bot-${provider}`, session: `bot-${provider}`, harness: provider, project: '/tmp' }
    const observed = { schema: 'aiterm.pty-observe-result.v1', session_id: bot.session, exists: true, state: 'idle',
      harness: `${provider}-machine`, launch_id: 'a'.repeat(32), pane_alive: true, harness_alive: true }
    let observation = observed
    const calls = []
    const transport = new AitermTransport({ screenShareMs: 0, captureRuntime: async () => ({ generation: null }),
      client: { launchOptions: async () => ({}), async call(name, args) {
        calls.push([name, args])
        if (name === 'pty_observe') return { structuredContent: observation }
        if (name === 'pty_read') return { content: [{ type: 'text', text: 'TUI screen' }] }
        assert.equal(name, 'agent_launch')
        throw Object.assign(new Error('legacy fork unavailable'), { code: 'FORK_UNSUPPORTED', effect: 'not_started' })
      } } })
    t.after(() => transport.close())
    assert.deepEqual(await transport.readRuntimeLaunches(), {})
    assert.deepEqual(await transport.screen(bot), { online: true, screen: '', machine: true })
    await assert.rejects(transport.forkInquiry(bot, 'fork', { forkId: 'one' }),
      { code: 'FORK_UNAVAILABLE', reason: 'unsupported_harness', effect: 'not_started', status: 409 })
    assert.deepEqual(calls.splice(0), [['pty_observe', { session_id: bot.session }], ['pty_observe', { session_id: bot.session }]])

    for (const ambiguous of [{ session_id: 'different-seat' }, { launch_id: null }, { harness: 'antigravity-machine' }]) {
      observation = { ...observed, ...ambiguous }
      assert.deepEqual(await transport.screen(bot), { online: true, screen: 'TUI screen', machine: false })
      await assert.rejects(transport.forkInquiry(bot, 'fork', { forkId: 'fallback' }), { code: 'FORK_UNSUPPORTED' })
      assert.deepEqual(calls.map(([name]) => name), ['pty_observe', 'pty_read', 'pty_observe', 'agent_launch'])
      const args = calls.pop()[1]
      assert.equal(args.harness, `${provider}-cli`)
      assert.equal(args.fork_from.session_id, bot.session)
      calls.length = 0
    }
  })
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

test('a recorded Antigravity fallback uses ACP for screen and refuses a fork before dispatch', async t => {
  const bot = { id: 'bot-home', session: `bot-home-1st-fallback${'f'.repeat(32)}`,
    harness: 'claude', model: 'saved-model', project: '/tmp' }
  const calls = []
  const transport = new AitermTransport({ client: { async call(name, args) {
    calls.push([name, args])
    if (name === 'pty_read') return { content: [{ type: 'text', text: 'unexpected TUI screen' }] }
    assert.equal(name, 'pty_observe')
    return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: bot.session, exists: true,
      state: 'idle', harness: 'antigravity-machine', launch_id: 'a'.repeat(32), pane_alive: true, harness_alive: true } }
  } } })
  t.after(() => transport.close())
  transport.runtimeLaunches = { [bot.session]: { harness: 'antigravity-machine', machine: true,
    fallback: { home: { harness: bot.harness, model: bot.model, reasoningEffort: null }, index: 1,
      steps: [{ harness: bot.harness, model: bot.model }, { harness: 'antigravity', model: 'configured-target' }] } } }

  assert.deepEqual(await transport.screen(bot), { online: true, screen: '', machine: true })
  await assert.rejects(transport.forkInquiry(bot, 'fork', { forkId: 'one' }),
    { code: 'FORK_UNAVAILABLE', reason: 'unsupported_harness', effect: 'not_started', status: 409 })
  assert.deepEqual(calls, [['pty_observe', { session_id: bot.session }]])
})

// A receiver older than Aiterm 0.70.136 ignores Codex approvalPolicy: Supervised counts only when state.effective reads it back, before any input.
test('a supervised Codex machine launch is refused until the seat reads the policy back', async () => {
  for (const [autoApprove, refused] of [[true, true], [false, false]]) {
    const calls = []
    const transport = new AitermTransport({ runtimeLaunchesPath: '/nowhere/runtime-launches.json', captureRuntime: async () => ({ generation: 'g' }),
      client: { launchOptions: async () => ({}), async call(name, args) {
        calls.push(name === 'pty_close' ? `pty_close:${args.session_id}` : name)
        if (name === 'stream_read') return { structuredContent: { state: { effective: { mode: 'default', auto_approve: autoApprove } } } }
        return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, harness: args.harness, startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
      } } })
    transport.runtimeLaunches = { 'bot-m': { machine: true, harness: 'codex-cli' } }
    const bot = { id: 'bot-m', session: 'bot-m', harness: 'codex', project: '/tmp', runtimeMode: 'supervised' }
    const run = transport.resumePreviouslyActive(bot, { harness: 'codex-cli', sessionId: 'bot-m', launchId: 'a'.repeat(32) })
    if (refused) await assert.rejects(run, { code: 'SEAT_MODE_NOT_EFFECTIVE', effect: 'not_started' })
    else await run
    assert.ok(calls.includes('stream_send'))
    // a refused mode leaves no running seat for the next delivery to use
    assert.equal(calls.includes('pty_close:bot-m'), refused)
    await transport.close?.()
  }
})

// Aiterm 0.70.137: Claude Plan carries its own approval choice; both effective fields prove it before input.
test('a supervised Claude Plan launch needs mode plan and auto_approve false read back', async () => {
  for (const [effective, refused] of [[{ mode: 'plan', auto_approve: true }, true], [{ mode: 'plan', auto_approve: false }, false]]) {
    const sent = []
    const transport = new AitermTransport({ runtimeLaunchesPath: '/nowhere/runtime-launches.json', captureRuntime: async () => ({ generation: 'g' }),
      client: { launchOptions: async () => ({}), async call(name, args) {
        if (name === 'stream_send') sent.push(...args.lines.map(line => line.request.subtype + (line.request.enabled === undefined ? '' : `:${line.request.enabled}`)))
        if (name === 'stream_read') return { structuredContent: { state: { effective } } }
        return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, harness: args.harness, startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
      } } })
    transport.runtimeLaunches = { 'bot-m': { machine: true, harness: 'claude-code' } }
    const bot = { id: 'bot-m', session: 'bot-m', harness: 'claude', project: '/tmp', interactionMode: 'plan', runtimeMode: 'supervised' }
    const run = transport.resumePreviouslyActive(bot, { harness: 'claude-code', sessionId: 'bot-m', launchId: 'a'.repeat(32) })
    if (refused) await assert.rejects(run, { code: 'SEAT_MODE_NOT_EFFECTIVE' })
    else await run
    assert.deepEqual(sent, ['set_permission_mode', 'set_auto_approve:false'])
    await transport.close?.()
  }
})
