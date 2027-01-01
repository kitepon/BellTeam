import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AitermClient, AitermTransport } from '../src/aiterm-transport.mjs'
import { createBellTeamServer } from '../src/http-server.mjs'
import { BellTeamMessenger } from '../src/messenger.mjs'

const refusal = code => ({ schema: 'aiterm.agent-resume-error.v1', code,
  session_id: 'bot-a', launch_id: 'a'.repeat(32), input: 'not_sent', recovery: 'inspect_session' })
const errorResult = structuredContent => ({ isError: true, structuredContent,
  content: [{ type: 'text', text: 'synthetic resume failure without matching wording' }] })

for (const code of ['AGENT_RESUME_UNCONFIRMED', 'AGENT_RESUME_FAILED']) {
  test(`${code}の型付き未送信は、動いているターンが無ければ休止を挟まず閉じて起こし直し配送を完了する`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'bellteam-resume-error-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const calls = [], classifier = new AitermClient(), receipt = refusal(code)
    const client = { call: (name, args) => classifier.call(name, args) }
    let sendCount = 0
    classifier.client = {
      async request() { return { tools: [{ name: 'pty_close', inputSchema: { type: 'object', properties: { hibernate: { type: 'boolean' } } } }] } },
      async callTool({ name, arguments: args }) {
        calls.push([name, args])
        if (name === 'pty_send' && ++sendCount === 1) return errorResult(receipt)
        if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, harness: 'codex-cli', launch_id: 'a'.repeat(32), state: 'idle', reason: 'startup_dialog', pane_alive: true } }
        if (name === 'pty_close') return { content: [{ type: 'text', text: 'closed' }] }
        if (name === 'agent_launch') return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: 'bot-a', startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
        if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
        if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: '復旧しました' } }
        if (name === 'stream_read') return { content: [], _meta: { 'aiterm/interim_words': { schema: 'aiterm.interim-words.v1', event_cursor: 1, words: [] } } }
        throw new Error(`unexpected ${name}`)
      },
    }
    const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
    const bots = new Map([[bot.id, bot]]), transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
    const messenger = new BellTeamMessenger({ bots, transport, logPath: join(root, 'messages.jsonl') })
    const diagnostics = []
    const server = createBellTeamServer({ bots, transport, messenger, store: messenger.store,
      authorize: async () => true, diagnostics: { async record(value) { diagnostics.push(value) } } })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(resolve => server.close(resolve)))
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/bots/bot-a/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'synthetic unsent body' }),
    })
    assert.equal(response.status, 200)
    await transport.idle(bot.id)
    assert.deepEqual(calls.map(([name]) => name), ['pty_send', 'pty_observe', 'pty_close', 'pty_observe', 'agent_launch', 'pty_send', 'stream_read', 'pty_read'])
    assert.deepEqual(calls[2][1], { session_id: 'bot-a' })
    // idle() releases the delivery slot before the reply row is appended.
    let records
    while ((records = await messenger.store.records()).length < 2) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(records.length, 2)
    assert.equal(records[0].message, 'synthetic unsent body')
    assert.equal(records[0].delivery, 'delivered')
    assert.equal(records[1].message, '復旧しました')
    assert.deepEqual(diagnostics, [])
  })

  test(`${code}の型付き未送信でも、動いているターンが観測される時は閉じずに409を返す`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'bellteam-resume-error-busy-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const calls = [], classifier = new AitermClient(), receipt = refusal(code)
    const client = { call: (name, args) => classifier.call(name, args) }
    classifier.client = { async callTool({ name }) {
      calls.push(name)
      if (name === 'pty_send') return errorResult(receipt)
      if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, harness: 'codex-cli', launch_id: 'a'.repeat(32), state: 'busy', reason: 'agent_busy', pane_alive: true } }
      throw new Error(`unexpected ${name}`)
    } }
    const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
    const bots = new Map([[bot.id, bot]]), transport = new AitermTransport({ client })
    const messenger = new BellTeamMessenger({ bots, transport, logPath: join(root, 'messages.jsonl') })
    const server = createBellTeamServer({ bots, transport, messenger, store: messenger.store, authorize: async () => true })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(resolve => server.close(resolve)))
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/bots/bot-a/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'synthetic unsent body' }),
    })
    assert.equal(response.status, 409)
    const body = await response.json()
    assert.equal(body.error, 'BOT_INPUT_NOT_READY')
    assert.deepEqual(calls, ['pty_send', 'pty_observe'])
    await transport.idle(bot.id)
  })
}

test('応答が途切れてoutcome=unknownになったpty_sendは、端末不在でも観測・再起動・再送を行わない', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-lost-reply-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = [], classifier = new AitermClient()
  const client = { call: (name, args) => classifier.call(name, args) }
  classifier.client = { async callTool({ name }) {
    calls.push(name)
    if (name === 'pty_send') throw new Error('MCP error -32001: Connection closed')
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, harness: 'codex-cli', launch_id: 'a'.repeat(32), state: 'stopping', reason: 'agent_stopping', pane_alive: false } }
    throw new Error(`unexpected ${name}`)
  } }
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  await assert.rejects(transport.turn(bot, 'lost reply body'), /Connection closed/u)
  assert.deepEqual(calls, ['pty_send'])
})

test('休止席のwakeがAGENT_LAUNCH_UNCONFIRMEDを返した時は、起動前の観測で席を閉じたり再起動したりしない', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-hibernated-launch-unconfirmed-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = [], classifier = new AitermClient()
  const client = { call: (name, args) => classifier.call(name, args) }
  classifier.client = { async callTool({ name }) {
    calls.push(name)
    if (name === 'pty_send') return errorResult(refusal('AGENT_RESUME_FAILED'))
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, harness: 'codex-cli', launch_id: 'a'.repeat(32), state: 'hibernated', reason: 'idle_timeout', pane_alive: false } }
    if (name === 'agent_launch') return { isError: true, content: [{ type: 'text', text: 'aiterm: AGENT_LAUNCH_UNCONFIRMED: 新規起動の結果を確認できません。' }] }
    throw new Error(`unexpected ${name}`)
  } }
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'codex', project: root }
  const transport = new AitermTransport({ client, handoffContext: async () => '', waitProcess: async () => ({ outcome: 'done' }) })
  await assert.rejects(transport.turn(bot, 'hibernated wake body'), /AGENT_LAUNCH_UNCONFIRMED/u)
  assert.deepEqual(calls, ['pty_send', 'pty_observe', 'agent_launch'])
})

test('Aiterm 0.70.43以降の_metaに載った型付き復帰拒否も同じに分類する', async () => {
  const client = new AitermClient()
  client.client = { async callTool() { return { isError: true, _meta: { 'aiterm/resume_error': refusal('AGENT_RESUME_FAILED') },
    content: [{ type: 'text', text: 'synthetic resume failure without matching wording' }] } } }
  await assert.rejects(client.call('pty_send', { session_id: 'bot-a' }), error =>
    error.status === 409 && error.code === 'BOT_INPUT_NOT_READY' && error.agentResumeResult?.code === 'AGENT_RESUME_FAILED')
})

test('復帰拒否の分類は完全な同sessionの型だけを受け、欠測や文言から未送信を補わない', async () => {
  const client = new AitermClient()
  let result = errorResult(refusal('AGENT_RESUME_FAILED'))
  client.client = { async callTool() { return result } }
  await assert.rejects(client.call('pty_send', { session_id: 'bot-a' }), error => {
    assert.deepEqual(error.agentResumeResult, refusal('AGENT_RESUME_FAILED'))
    return error.status === 409
  })
  for (const change of [{ schema: 'wrong' }, { code: 'other' }, { session_id: 'bot-b' },
    { launch_id: null }, { launch_id: 'invalid' }, { input: 'sent' }, { reason: 'other' }, { recovery: 'retry' }, { extra: true }]) {
    result = errorResult({ ...refusal('AGENT_RESUME_FAILED'), ...change })
    await assert.rejects(client.call('pty_send', { session_id: 'bot-a' }), error => error.status === undefined && error.agentResumeResult === undefined)
  }
  result = errorResult(undefined)
  result.content[0].text = 'aiterm: AGENT_RESUME_UNCONFIRMED: 本文は送信していません。'
  await assert.rejects(client.call('pty_send', { session_id: 'bot-a' }), error => error.status === undefined)
  result = errorResult(refusal('AGENT_RESUME_FAILED'))
  await assert.rejects(client.call('pty_read', { session_id: 'bot-a' }), error => error.status === undefined)
  result._meta = { 'aiterm/execution_error': { schema: 'aiterm.execution-error.v1',
    code: 'EXECUTION_UNCONFIRMED', effect: 'possible', follow_up: 'status_only' } }
  await assert.rejects(client.call('pty_send', { session_id: 'bot-a' }), error =>
    error.status === undefined && error.agentResumeResult === undefined && error.executionError.effect === 'possible')
})

test('pending resume (Aiterm 0.70.168): no close, launch or send; waits on pty_observe and returns a ready resume', async () => {
  const calls = [], states = ['unknown', 'unknown', 'idle']
  const client = new AitermClient({ pendingResumePollMs: 1 })
  client.client = { request: async () => ({ tools: [{ name: 'agent_launch', inputSchema: { properties: { require_existing_resume: { type: 'boolean' } } } }] }), async callTool({ name }) {
    calls.push(name)
    if (name === 'agent_launch') return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: 'bot-a', startup: { status: 'pending', reason: 'policy_refusal_retrying' },
      initial_prompt: { status: 'not_sent', reason: 'resume_pending', turn_started: false }, event_cursor: null } }
    if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, state: states.shift(), reason: 'agent_resuming' } }
    throw new Error('unexpected ' + name)
  } }
  const result = await client.call('agent_launch', { session_name: 'bot-a', require_existing_resume: true })
  assert.equal(result.structuredContent.startup.status, 'ready')
  assert.equal(result.structuredContent.initial_prompt.status, 'not_requested')
  assert.deepEqual(calls, ['agent_launch', 'pty_observe', 'pty_observe', 'pty_observe'])
})

test('pending resume that Aiterm ends as failed is the existing AGENT_RESUME_FAILED route (typed, nothing sent)', async () => {
  const client = new AitermClient({ pendingResumePollMs: 1 })
  client.client = { request: async () => ({ tools: [{ name: 'agent_launch', inputSchema: { properties: { require_existing_resume: { type: 'boolean' } } } }] }), async callTool({ name }) {
    if (name === 'agent_launch') return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: 'bot-a', startup: { status: 'pending', reason: 'policy_refusal_retrying' } } }
    return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: true, state: 'unknown', reason: 'agent_failed' } }
  } }
  await assert.rejects(client.call('agent_launch', { session_name: 'bot-a', require_existing_resume: true }),
    error => error.aitermErrorCode === 'AGENT_RESUME_FAILED' && error.aitermResponseReturned === true && /^aiterm: AGENT_RESUME_FAILED:/u.test(error.message))
})

test('pty_send refused AGENT_RESUME_PENDING keeps the seat: typed not_started, and dispatch never observes, closes or relaunches', async () => {
  const client = new AitermClient()
  const pending = { schema: 'aiterm.agent-resume-pending.v1', code: 'AGENT_RESUME_PENDING', session_id: 'bot-a', launch_id: 'a'.repeat(32), input: 'not_sent', state: 'pending', reason: 'policy_refusal_retrying' }
  client.client = { async callTool() { return { isError: true, _meta: { 'aiterm/resume_pending': pending }, content: [{ type: 'text', text: 'aiterm: AGENT_RESUME_PENDING: waiting' }] } } }
  await assert.rejects(client.call('pty_send', { session_id: 'bot-a' }), error => error.code === 'AGENT_RESUME_PENDING' && error.status === 409 && error.effect === 'not_started')
})
