import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, appendFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { MachineStream, project, toolSummary, displayOf, omittedOf } from '../src/machine-stream.mjs'
import { createSeatRequestApi } from '../src/http-seat-request-api.mjs'
import { createMessageViews } from '../src/http-messages.mjs'
import { listRecent } from '../src/members/profiles-http.mjs'
import { recentTimeline } from '../src/timeline-index.mjs'
import { ConversationStore } from '../src/conversation-store.mjs'
import { SelfTurns } from '../src/self-turns.mjs'
import { validateConversationCallback, normalizeConversationCallback } from '../src/conversation/callbacks.mjs'
import { ConversationWriter } from '../src/conversation-writer.mjs'
import { validateDirectLogRecord } from '../src/direct-log-record.mjs'
import { validateConversationEffectResult } from '../src/conversation/effects.mjs'

const bots = new Map([['bot-d', { id: 'bot-d', name: 'ドリリー' }]])
const J = value => JSON.stringify(value)
const ask = (id, questions) => J({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions } } })
const Q = [{ header: 'H', question: 'Which?', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B' }] }]
const pending = (...ids) => ({ state: 'blocked', reason: null, pending: ids.map(request_id => ({ request_id, subtype: 'can_use_tool', tool_name: 'AskUserQuestion' })) })
const env = (lines, from, after, state = { state: 'busy', reason: null, pending: [] }, launch = 'L1') =>
  ({ botId: 'bot-d', session: 's1', launch_id: launch, cursor_from: from, cursor_after: after, lines, state })

const defaults = (await import('../src/machine-display-rules.json', { with: { type: 'json' } })).default
const keepAll = { ...defaults, omit: [] } // a table that omits nothing: the projection tests read the rows the default table leaves out of the page

async function service(t, streamSend = async () => ({ accepted: true }), rules = defaults, streamSendBound) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-machine-stream-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const requested = [], changes = [], sent = []
  const make = (getStreamSendBound = () => streamSendBound) => new MachineStream({ root, bots, rules, getStreamSendBound, streamSend: async (id, input) => { sent.push([id, input]); return streamSend(id, input) }, onRequest: item => requested.push(item.id), now: () => '2026-11-20T00:00:00.000Z' })
  const ms = make(); await ms.initialize(); ms.watch(change => changes.push(change))
  return { ms, root, requested, changes, sent, make }
}

test('project: tool.detail carries supplier edit diffs and command exit codes only; absent otherwise', () => {
  const tool = (line, harness) => project(J(line), harness)[0].tool
  const use = (name, input) => tool({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name, input }] } })
  assert.deepEqual(use('Edit', { file_path: '/a', old_string: 'x', new_string: 'y' }).detail, { kind: 'edit', files: [{ path: '/a', old_text: 'x', new_text: 'y' }] })
  assert.equal(use('Write', { file_path: '/a', content: 'z' }).detail.files[0].new_text, 'z')
  assert.equal(use('MultiEdit', { file_path: '/a', edits: [{ old_string: 'a', new_string: 'b' }, {}] }).detail.files.length, 1)
  assert.equal(use('Bash', { command: 'ls' }).detail, undefined)
  assert.equal(use('Edit', { file_path: '/a' }).detail, undefined)
  assert.equal(use('Write', { file_path: '/a', content: 'q'.repeat(30000) }).detail.files[0].truncated, true)
  const item = (method, data) => tool({ method, params: { item: data } }, 'codex-machine')
  assert.deepEqual(item('item/completed', { type: 'commandExecution', id: 'c', command: 'false', exitCode: 1, status: 'failed' }).detail, { kind: 'command', exit_code: 1 })
  assert.deepEqual(item('item/completed', { type: 'fileChange', id: 'f', changes: [{ path: '/a', diff: '@@ -1 +1 @@' }] }).detail.files, [{ path: '/a', diff: '@@ -1 +1 @@' }])
  assert.equal(item('item/started', { type: 'commandExecution', id: 'c', command: 'ls' }).detail, undefined)
  assert.equal(item('item/completed', { type: 'commandExecution', id: 'c', command: 'ls' }).detail, undefined)
})

test('project: a Codex hook/completed warning entry is one shown system row; other hook events stay omitted (Ratchet wait-ci-in-foreground, seq 6017 shape)', () => {
  const run = (entries, status = 'completed') => J({ method: 'hook/completed', params: { threadId: 't', turnId: 'u', run: { id: 'h', eventName: 'preToolUse', status, statusMessage: null, entries } } })
  const [warn] = project(run([{ kind: 'warning', text: 'wait-ci-in-foreground: do not wait on CI in the foreground' }]), 'codex-machine')
  assert.equal(warn.view, 'system')
  assert.equal(warn.title, 'hook warning')
  assert.equal(warn.text, 'wait-ci-in-foreground: do not wait on CI in the foreground')
  assert.equal(displayOf(warn), 'show')
  assert.equal(omittedOf(warn), false)
  assert.equal(project(run([{ kind: 'warning', text: 'a' }, { kind: 'warning', text: 'b' }]), 'codex-machine')[0].text, 'a\nb')
  for (const entries of [[], [{ kind: 'context', text: 'x' }], [{ kind: 'warning', text: '  ' }], undefined]) {
    const [other] = project(run(entries), 'codex-machine')
    assert.equal(other.view, 'unknown')
    assert.equal(omittedOf(other), true)
  }
  assert.equal(project(J({ method: 'hook/started', params: { run: { entries: [{ kind: 'warning', text: 'w' }] } } }), 'codex-machine')[0].view, 'unknown')
})

test('a Codex hook warning reaches the Bot timeline once, in its turn; the other hook notifications stay off the page', async t => {
  const { ms } = await service(t)
  const hook = entries => J({ method: 'hook/completed', params: { threadId: 't', turnId: 'u', run: { id: 'h', eventName: 'preToolUse', status: 'completed', entries } } })
  await ms.ingest({ ...env([hook([]), hook([{ kind: 'warning', text: 'wait-ci-in-foreground' }]), hook([])], null, 'codex:300'), harness: 'codex-machine' })
  const rows = ms.timeline({ botId: 'bot-d' })
  assert.equal(rows.filter(r => r.machine_event.text === 'wait-ci-in-foreground').length, 1)
  assert.equal(rows.length, 1)
})

test('project: tool.input carries only the input the supplier gave (Claude, Codex, ACP); absent otherwise', () => {
  const tool = (line, harness) => project(J(line), harness, harness === 'cursor-machine' ? { acp_live: true } : undefined)[0].tool
  assert.equal(tool({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'ls -la' } }] } }).input, 'ls -la')
  assert.equal(tool({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Mcp', input: { a: 1 } }] } }).input, '{"a":1}')
  assert.equal('input' in tool({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'X', input: {} }] } }), false)
  assert.equal('input' in tool({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'X' }] } }), false)
  const item = data => tool({ method: 'item/started', params: { item: data } }, 'codex-machine')
  assert.equal(item({ type: 'commandExecution', id: 'c', command: 'npm test' }).input, 'npm test')
  assert.equal(item({ type: 'mcpToolCall', id: 'm', server: 's', tool: 'search', arguments: { query: 'cats' } }).input, 'cats')
  const noArgs = item({ type: 'mcpToolCall', id: 'm', server: 's', tool: 'search', arguments: null })
  assert.equal(noArgs.summary, 'search') // unchanged
  assert.equal('input' in noArgs, false) // a tool name is not an input
  const acp = update => tool({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Run ls', kind: 'execute', ...update } } }, 'cursor-machine')
  assert.equal(acp({ rawInput: { command: 'ls' } }).input, 'ls')
  const bare = acp({})
  assert.equal(bare.summary, 'execute')
  assert.equal('input' in bare, false) // a kind/title is not an input
})

test('tool.input reaches the Bot timeline row with the folded tool_use', async t => {
  const { ms } = await service(t, undefined, keepAll)
  await ms.ingest(env([J({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'make test' } }] } })], null, 'L1:1'))
  const [row] = ms.timeline({ botId: 'bot-d' })
  assert.equal(row.machine_event.tool.input, 'make test')
  assert.equal(row.machine_event.tool.summary, 'make test')
})

test('room-v2: the rows the Bot chat draws (not omitted, not thinking) go to onRows, including a card redrawn when answered', async t => {
  const batches = [], root = await mkdtemp(join(tmpdir(), 'bellteam-machine-rows-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ms = new MachineStream({ root, bots, rules: defaults, getStreamSendBound: () => undefined,
    streamSend: async () => ({ accepted: true }), onRequest: () => {}, now: () => '2026-11-20T00:00:00.000Z', onRows: (botId, rows) => batches.push([botId, rows.map(row => row.id + ':' + row.machine_event.view)]) })
  await ms.initialize()
  await ms.ingest(env([
    J({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'hello' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }),
    J({ type: 'system', subtype: 'init' }),
    ask('r1', Q)], null, 'L1:3', pending('r1')))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(batches, [['bot-d', ['me-1-1:words', 'me-1-2:tool_use', 'me-3-0:question']]])
})

test('project: every kind has a view; unknown and non-JSON are shown, never dropped', () => {
  const views = line => project(typeof line === 'string' ? line : J(line)).map(p => p.view)
  assert.deepEqual(views({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'hi' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }), ['thinking', 'words', 'tool_use'])
  assert.deepEqual(views({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'out' }] } }), ['tool_result'])
  assert.deepEqual(views({ type: 'system', subtype: 'init' }), ['system'])
  assert.deepEqual(views({ type: 'system', subtype: 'hook_response' }), ['hook'])
  assert.deepEqual(views({ type: 'result', subtype: 'success' }), ['result'])
  assert.deepEqual(views({ type: 'rate_limit_event' }), ['rate_limit'])
  assert.deepEqual(views({ type: 'stream_event' }), ['control'])
  assert.deepEqual(views({ type: 'control_request', request_id: 'r', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } }), ['approval'])
  assert.deepEqual(views({ type: 'something_new', x: 1 }), ['unknown'])
  assert.deepEqual(views('not json {'), ['unknown'])
  assert.deepEqual(views({ type: 'assistant', message: { content: [{ type: 'future_block' }] } }), ['unknown'])
  assert.deepEqual(views(ask('r', [{ question: '', options: [] }])), ['unknown'])
})

test('Codex segment projection survives reload, shares history actions and never turns unbound requests into cards', async t => {
  assert.equal(MachineStream.supportsHarnessIdentity, true)
  const { ms, changes, requested, sent, make } = await service(t)
  const item = (type, data) => J({ method: 'item/completed', params: { item: { type, ...data } } })
  const lines = [
    J({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'Working' } }),
    item('agentMessage', { id: 'm1', text: 'Working', phase: 'commentary' }),
    item('reasoning', { summary: ['Reading the result'] }),
    J({ method: 'item/started', params: { item: { type: 'commandExecution', id: 't1', command: 'pwd' } } }),
    item('commandExecution', { id: 't1', aggregatedOutput: '/workspace', status: 'completed' }),
    J({ id: 1, method: 'item/tool/requestUserInput', params: { questions: Q } }),
    ask('claude-shaped', Q),
    item('agentMessage', { id: 'm2', text: 'Done', phase: 'final_answer' }),
  ]
  await ms.ingest({ ...env(lines, null, 'codex:120', pending('1', 'claude-shaped'), 'codex'), harness: 'codex-machine' })
  const rows = (await ms.page('bot-d', { limit: 20 })).rows
  assert.deepEqual(rows.map(row => row.machine_event.view), ['words', 'thinking', 'tool_use', 'tool_result', 'words'])
  assert.deepEqual(rows.filter(row => row.machine_event.bubble).map(row => row.machine_event.subtype), ['commentary', 'final_answer'])
  assert.equal(rows[2].machine_event.tool.id, rows[3].machine_event.tool.id)
  assert.deepEqual(await ms.line('bot-d', 6), { seq: 6, line: lines[5] })
  assert.equal((await ms.rowSource('bot-d', rows[0].id)).text, 'Working')
  assert.deepEqual(ms.recentRows('bot-d', '', 2).map(row => row.at), rows.filter(row => ['tool_use', 'words'].includes(row.machine_event.view)).slice(-2).map(row => row.at))
  assert.equal(ms.recentRows('bot-d', '', 20).length, 3) // words, tool_use, words; not thinking or tool_result
  assert.deepEqual(changes.at(-1), { all: false, topics: ['timeline'], botIds: ['bot-d'], roomIds: [] })
  assert.deepEqual(requested, [])
  await assert.rejects(() => ms.answer('1', { decision: 'allow' }), { code: 'SEAT_REQUEST_NOT_FOUND' })
  assert.deepEqual(sent, [])

  await ms.ingest({ ...env([ask('unknown', Q)], null, 'unknown:20', pending('unknown'), 'unknown'), harness: null })
  const restored = make()
  await restored.initialize()
  assert.deepEqual((await restored.page('bot-d', { limit: 20 })).rows, rows)
})

test('Codex question preserves native IDs, accepts existing free text, and closes only on matching pending state', async t => {
  const launch = 'a'.repeat(32), sent = []
  const bound = async (botId, input) => {
    sent.push({ botId, ...input })
    return { schema: 'aiterm.stream-send.v1', session_id: 's1', launch_id: launch, accepted: 1, items: [{ type: 'response', request_id: '7' }] }
  }
  const { ms, make, requested } = await service(t, undefined, defaults, bound)
  const question = J({ id: 7, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q', question: 'How should I proceed?', isOther: true, options: null }] } })
  const codex = (lines, from, after, state) => ({ ...env(lines, from, after, state, launch), harness: 'codex-machine', current_launch_id: launch })
  const retained = { ...codex([question], null, 'r:10', pending('7')), launch_id: 'c'.repeat(32) }
  await ms.ingest(retained)
  assert.deepEqual(requested, [])
  await ms.ingest(codex([question], null, 'a:10', pending('7')))
  const id = requested[0], body = { answers: [{ indexes: [], other: 'free text' }] }
  assert.match(id, /^codex-[a-f0-9]{64}$/)
  let activeSend = bound
  const exchanged = make(() => activeSend)
  await exchanged.initialize()
  activeSend = undefined
  await assert.rejects(() => exchanged.answer(id, body), { code: 'STREAM_LAUNCH_FENCE_UNAVAILABLE' })
  const olderEngineLine = question.replace('"id":7', '"id":8')
  await exchanged.ingest(codex([olderEngineLine], 'a:10', 'a:20', pending('7', '8')))
  assert.deepEqual(requested, [id])
  assert.deepEqual(sent, [])
  activeSend = bound
  assert.equal((await exchanged.answer(id, body)).status, 'pending')
  assert.deepEqual(sent, [{ botId: 'bot-d', expected_launch_id: launch, lines: [
    { type: 'response', request_id: '7', result: { answers: { q: { answers: ['free text'] } } } }
  ] }])
  const reopened = make()
  await reopened.initialize()
  await assert.rejects(() => reopened.answer(id, body), { code: 'SEAT_REQUEST_CLOSED' })
  await reopened.ingest(codex([], 'a:20', 'a:20', pending()))
  assert.equal(reopened.get(id).status, 'answered')
  assert.deepEqual(reopened.get(id).answers, body.answers)
  assert.equal(sent.length, 1)
})

test('Codex approval preserves launch identity when a native request ID is reused', async t => {
  const first = 'a'.repeat(32), second = 'b'.repeat(32), sent = []
  let failCode = 'STREAM_SEND_OUTCOME_UNKNOWN'
  const bound = async (botId, input) => {
    sent.push(input)
    throw Object.assign(new Error(failCode), { code: failCode })
  }
  const { ms, requested } = await service(t, undefined, defaults, bound)
  const approval = J({ id: 7, method: 'item/commandExecution/requestApproval', params: { itemId: 'tool', command: 'pwd' } })
  const codex = (launch, after) => ({ ...env([approval], null, after, pending('7'), launch), harness: 'codex-machine', current_launch_id: launch })
  await ms.ingest(codex(first, 'a:10'))
  const old = requested[0]
  await assert.rejects(() => ms.answer(old, { decision: 'deny' }), { code: 'STREAM_SEND_OUTCOME_UNKNOWN' })
  assert.equal(ms.get(old).status, 'pending')
  await assert.rejects(() => ms.answer(old, { decision: 'deny' }), { code: 'STREAM_SEND_OUTCOME_UNKNOWN' })
  await ms.ingest(codex(second, 'b:10'))
  assert.equal(ms.get(old).status, 'expired')
  assert.notEqual(requested[1], old)
  failCode = 'STREAM_LAUNCH_MISMATCH'
  await assert.rejects(() => ms.answer(requested[1], { decision: 'allow' }), { code: 'REQUEST_NOT_PENDING' })
  assert.deepEqual(sent, [
    { expected_launch_id: first, lines: [{ type: 'response', request_id: '7', result: { decision: 'decline' } }] },
    { expected_launch_id: second, lines: [{ type: 'response', request_id: '7', result: { decision: 'accept' } }] },
  ])
  assert.deepEqual(ms.pendingApprovals('bot-d'), [])
})

test('Codex does not attribute an ambiguous receipt to a card that closes while sending', async t => {
  const launch = 'a'.repeat(32)
  let supply
  const receipt = new Promise(resolve => { supply = resolve })
  const { ms, requested } = await service(t, undefined, defaults, () => receipt)
  const approval = J({ id: 7, method: 'item/fileChange/requestApproval', params: { itemId: 'tool' } })
  const codex = (lines, from, state) => ({ ...env(lines, from, 'a:10', state, launch), harness: 'codex-machine', current_launch_id: launch })
  await ms.ingest(codex([approval], null, pending('7')))
  const answer = ms.answer(requested[0], { decision: 'allow' })
  await ms.ingest(codex([], 'a:10', pending()))
  supply({ schema: 'aiterm.stream-send.v1', session_id: 's1', launch_id: launch, accepted: 1, items: [{ type: 'response', request_id: '8' }] })
  await assert.rejects(answer, { code: 'STREAM_SEND_OUTCOME_UNKNOWN' })
  assert.equal(ms.get(requested[0]).status, 'expired')
  assert.equal(ms.get(requested[0]).decision, null)
})

const acpUpdateLine = (sessionUpdate, update) => J({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'native', update: { sessionUpdate, ...update } } })
const chunk = (kind, text) => acpUpdateLine(kind, { content: { type: 'text', text } })
const opened = J({ aiterm: 'session_opened', session_id: 'native' })
const promptDone = J({ aiterm: 'prompt_completed', stop_reason: 'end_turn', is_error: false })
const acpPermission = J({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { sessionId: 'native',
  toolCall: { toolCallId: 'call-1', title: 'Run tests' },
  options: [{ kind: 'allow_once', name: 'Once', optionId: 'allow-7' }, { kind: 'reject_once', name: 'Reject', optionId: 'deny-7' }]
} })

for (const harness of ['cursor-machine', 'grok-machine', 'antigravity-machine']) {
  test(`${harness}: preserves replay, combines live chunks across restart and submits exact native permission`, async t => {
    const launch = 'c'.repeat(32), sent = []
    const bound = async (_botId, input) => {
      sent.push(input)
      return { schema: 'aiterm.stream-send.v1', session_id: 's1', launch_id: launch, accepted: 1, items: [{ type: 'response', request_id: '7' }] }
    }
    const { ms, make, requested } = await service(t, undefined, defaults, bound)
    const acp = (lines, from, after, state) => ({ ...env(lines, from, after, state, launch), harness, current_launch_id: launch })
    const replay = chunk('agent_message_chunk', 'Saved answer')
    await ms.ingest(acp([replay, opened, chunk('agent_message_chunk', 'I will ')], null, 'c:30', pending()))
    assert.deepEqual(ms.timeline({ botId: 'bot-d' }), [])
    const restored = make()
    await restored.initialize()
    await restored.ingest(acp([chunk('agent_message_chunk', 'run tests.'),
      acpUpdateLine('tool_call', { toolCallId: 'call-1', title: 'Run tests', kind: 'execute', status: 'pending' }),
      acpPermission], 'c:30', 'c:60', pending('7')))
    const rows = restored.timeline({ botId: 'bot-d' })
    assert.deepEqual(rows.map(row => row.machine_event.view), ['words', 'tool_use', 'approval'])
    assert.equal((await restored.rowSource('bot-d', rows[0].id)).text, 'I will run tests.')
    assert.equal((await restored.line('bot-d', 1)).line, replay)
    assert.equal(requested.length, 1)
    const requestId = requested[0]
    assert.equal((await restored.answer(requestId, { decision: 'allow' })).status, 'pending')
    assert.deepEqual(sent, [{ expected_launch_id: launch, lines: [{ type: 'response', request_id: '7',
      result: { outcome: { outcome: 'selected', optionId: 'allow-7' } } }] }])
    await restored.ingest(acp([chunk('agent_message_chunk', 'Finished.'),
      acpUpdateLine('tool_call_update', { toolCallId: 'call-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '1 test passed' } }] }),
      promptDone], 'c:60', 'c:90', pending()))
    assert.equal(restored.get(requestId).status, 'answered')
    assert.deepEqual(restored.timeline({ botId: 'bot-d' }).slice(-2).map(row => row.machine_event.text), ['Finished.', '1 test passed'])
    await restored.ingest(acp([J({ aiterm: 'response_not_pending', request_id: '7' })], 'c:90', 'c:91', pending()))
    assert.equal(restored.get(requestId).status, 'expired')
    assert.equal(restored.timeline({ botId: 'bot-d' }).find(row => row.machine_event.request)?.machine_event.request.status, 'expired')
  })
}

test('ACP recovery preserves a new unfinished chunk when the previous flush anchors the history window', async t => {
  const launch = 'e'.repeat(32), { ms, root } = await service(t)
  const acp = (lines, from, after) => ({ ...env(lines, from, after, pending(), launch),
    harness: 'antigravity-machine', current_launch_id: launch })
  await ms.ingest(acp([opened, chunk('agent_message_chunk', 'First'), chunk('agent_thought_chunk', 'Still'), chunk('agent_thought_chunk', ' thinking')], null, 'e:40'))
  const restored = new MachineStream({ root, bots, window: 1 })
  await restored.initialize()
  await restored.ingest(acp([promptDone], 'e:40', 'e:50'))
  const row = restored.timeline({ botId: 'bot-d' }).at(-1)
  assert.equal(row.machine_event.view, 'thinking')
  assert.equal(row.machine_event.text, 'Still thinking')
})

test('a live ACP card with unknown delivery waits for another snapshot before a fresh answer', async t => {
  const launch = 'd'.repeat(32)
  let sends = 0
  const { ms, make, requested } = await service(t, undefined, defaults, async () => {
    sends++
    throw Object.assign(new Error(), { code: 'STREAM_SEND_OUTCOME_UNKNOWN' })
  })
  const acp = (lines, from, state, current = launch) => ({ ...env(lines, from, 'd:10', state, launch),
    harness: 'grok-machine', current_launch_id: current })
  await ms.ingest(acp([opened, acpPermission], null, pending('7')))
  const id = requested[0], before = await readFile(ms.path('bot-d'), 'utf8')
  await ms.ingest(acp([], 'd:10', pending('7')))
  assert.equal(await readFile(ms.path('bot-d'), 'utf8'), before)
  await assert.rejects(() => ms.answer(id, { decision: 'deny' }), { code: 'STREAM_SEND_OUTCOME_UNKNOWN' })
  const restored = make()
  await restored.initialize()
  await restored.ingest(acp([], 'd:10', pending('7'), null))
  await assert.rejects(() => restored.answer(id, { decision: 'deny' }), { code: 'STREAM_SEND_OUTCOME_UNKNOWN' })
  assert.equal(sends, 1)
  await restored.ingest(acp([], 'd:10', pending('7')))
  await assert.rejects(() => restored.answer(id, { decision: 'deny' }), { code: 'STREAM_SEND_OUTCOME_UNKNOWN' })
  assert.equal(sends, 2)
})

test('ACP permission with a replay launch or persistent-only choices stays in the raw history', async t => {
  const launch = 'a'.repeat(32), { ms, requested } = await service(t, undefined, defaults, async () => { assert.fail('unexpected send') })
  const permanent = acpPermission.replace('allow_once', 'allow_always')
  await ms.ingest({ ...env([opened, acpPermission], null, 'a:20', pending('7'), launch), harness: 'cursor-machine', current_launch_id: 'b'.repeat(32) })
  await ms.ingest({ ...env([opened, permanent], null, 'b:20', pending('7'), 'b'.repeat(32)), harness: 'cursor-machine', current_launch_id: 'b'.repeat(32) })
  assert.deepEqual(requested, [])
  assert.equal(ms.timeline({ botId: 'bot-d' }).length, 0)
  assert.equal((await ms.line('bot-d', 4)).line, permanent)
})

test('ingest: stores raw lines, advances the cursor, resyncs on a gap or replay, starts a new segment on a new launch', async t => {
  const { ms, root, changes, make } = await service(t, undefined, keepAll)
  assert.equal(ms.cursor('bot-d'), null)
  const first = ['{"type":"system","subtype":"init"}', '{"type":"mystery"}']
  assert.deepEqual(await ms.ingest(env(first, null, 'L1:100')), { status: 'stored', cursor: 'L1:100' })
  assert.deepEqual(ms.cursor('bot-d'), { session: 's1', launch_id: 'L1', cursor: 'L1:100' })
  assert.deepEqual(changes.at(-1), { all: false, topics: ['timeline'], botIds: ['bot-d'], roomIds: [] })
  assert.deepEqual(await ms.ingest(env(first, null, 'L1:100')), { status: 'resync', cursor: 'L1:100' }) // replay
  assert.deepEqual(await ms.ingest(env(['{"type":"x"}'], 'L1:999', 'L1:1000')), { status: 'resync', cursor: 'L1:100' }) // gap
  assert.deepEqual(await ms.ingest(env(['{"type":"x"}'], 'L1:100', 'L1:150')), { status: 'stored', cursor: 'L1:150' })
  assert.deepEqual(await ms.ingest(env([], 'L1:150', 'L1:150')), { status: 'stored', cursor: 'L1:150' }) // idle poll writes nothing
  assert.deepEqual(await ms.ingest(env(['{"type":"y"}'], null, 'L2:10', undefined, 'L2')), { status: 'stored', cursor: 'L2:10' }) // new launch
  assert.equal((await ms.line('bot-d', 2)).line, '{"type":"mystery"}')
  // unknown kind is in the log (visible), init is stored but hidden by the rule table
  assert.deepEqual(ms.timeline({ botId: 'bot-d' }).map(r => r.machine_event.view), ['system', 'unknown', 'unknown', 'unknown'])
  assert.equal(ms.timelineView({ botId: 'bot-d' }, { all: true }).length, 4)
  assert.deepEqual(ms.timeline({ roomId: 'room-x' }), [])
  await assert.rejects(ms.ingest({ ...env([], null, 'x'), botId: 'bot-zz' }), { code: 'MACHINE_STREAM_INVALID' })
  // restart: the cursor and the entries come back from the log; a torn tail batch is cut
  await appendFile(join(root, 'state/machine-stream/bot-d.jsonl'), J({ seq: 99, type: 'line', at: 'x', session: 's1', launch_id: 'L2', cursor_after: null, line: '{}' }) + '\n{"seq":100,"ty')
  const again = make(); await again.initialize()
  assert.deepEqual(again.cursor('bot-d'), { session: 's1', launch_id: 'L2', cursor: 'L2:10' })
  assert.equal(again.timelineView({ botId: 'bot-d' }, { all: true }).length, 4)
})

test('default table shows every kind, folds tool results and empty thinking, hides nothing; the table is read at display time and stored data does not change', async t => {
  const { ms, root } = await service(t, undefined, keepAll)
  const lines = [J({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'I am checking' }, { type: 'thinking', thinking: '' }, { type: 'text', text: 'answer' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }),
    J({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a\nb' }] } }), J({ type: 'result', subtype: 'success' }), J({ type: 'result', subtype: 'error_during_execution' })]
  await ms.ingest(env(lines, null, 'L1:1'))
  const shown = ms.timeline({ botId: 'bot-d' }).map(r => [r.machine_event.view, r.machine_event.display])
  assert.deepEqual(shown, [['thinking', 'show'], ['thinking', 'fold'], ['words', 'show'], ['tool_use', 'fold'], ['tool_result', 'fold'], ['result', 'fold'], ['result', 'show']])
  assert.equal(ms.timeline({ botId: 'bot-d' })[1].message, 'thinking (no text)') // an empty thinking block is a folded line, never removed
  const before = await readFile(join(root, 'state/machine-stream/bot-d.jsonl'), 'utf8')
  const hidden = new MachineStream({ root, bots, streamSend: async () => ({}), rules: { ...(await import('../src/machine-display-rules.json', { with: { type: 'json' } })).default, thinking: 'hide', tool_use: 'fold', refine: [] } })
  await hidden.initialize({ readOnly: true })
  assert.deepEqual(hidden.timeline({ botId: 'bot-d' }).slice(0, 4).map(r => r.machine_event.display), ['show', 'show', 'show', 'fold']) // same data, another table; a 'hide' in a table shows (there is no hide)
  assert.equal(await readFile(join(root, 'state/machine-stream/bot-d.jsonl'), 'utf8'), before)
})

test('every words entry of the seat is a bubble from the moment it is stored: interim and final, not the replayed input, not empty; no later change (a479-interim-bubble)', async t => {
  const { ms, root } = await service(t, undefined, keepAll)
  const words = text => J({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  const bubbles = m => m.timeline({ botId: 'bot-d' }).filter(r => r.machine_event.view === 'words').map(r => r.machine_event.bubble === true)
  await ms.ingest(env([J({ type: 'user', message: { content: [{ type: 'text', text: 'hi' }] } }), words('わかった'), words('   '), words('answer')], null, 'L1:1'))
  assert.deepEqual(bubbles(ms), [false, true, false, true]) // the turn is still open and both are already bubbles; input and the empty words are not
  const ids = ms.timeline({ botId: 'bot-d' }).map(r => r.id)
  await ms.ingest(env([J({ type: 'result', subtype: 'success' })], 'L1:1', 'L1:2'))
  assert.deepEqual(bubbles(ms), [false, true, false, true])
  assert.deepEqual(ms.timeline({ botId: 'bot-d' }).slice(0, ids.length).map(r => r.id), ids) // the result changes no earlier row
  const again = new MachineStream({ root, bots, streamSend: async () => ({}), rules: keepAll }); await again.initialize({ readOnly: true })
  assert.deepEqual(bubbles(again), [false, true, false, true])
})

test('the default table leaves background rows and the replayed input out of every page; errors, rejections, cards and tool lines stay; stored lines and tool-run groups are unchanged (a481-hide-background-input)', async t => {
  const { ms, root } = await service(t)
  const call = (id, name) => J({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: { command: 'ls' } }] } })
  const back = id => J({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
  const lines = [J({ type: 'system', subtype: 'init', model: 'm' }), J({ type: 'user', message: { content: [{ type: 'text', text: 'replayed' }] } }), J({ type: 'system', subtype: 'hook_started', hook_name: 'Stop' }),
    call('t1', 'Bash'), J({ type: 'system', subtype: 'hook_started', hook_name: 'PreToolUse:Bash' }), back('t1'), call('t2', 'Read'), J({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }), back('t2'),
    J({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }), J({ type: 'system', subtype: 'api_error', error: 'boom' }), J({ type: 'mystery' }), J({ type: 'stream_event' }),
    J({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } }), J({ type: 'result', subtype: 'success' }), J({ type: 'result', subtype: 'error_during_execution' }), ask('q1', Q)]
  await ms.ingest(env(lines, null, 'L1:1', pending('q1')))
  const rows = ms.timeline({ botId: 'bot-d' })
  assert.deepEqual(rows.map(r => [r.machine_event.view, r.machine_event.fold_group, r.machine_event.fold_count]), [
    ['tool_use', 'tools', 1], ['tool_result', 'tools', 0], ['tool_use', 'tools', 1], ['tool_result', 'tools', 0], // the hook line inside the run is gone; the run still counts 2 tools
    ['rate_limit', undefined, undefined], ['system', undefined, undefined], ['words', undefined, undefined], ['result', undefined, undefined], ['question', undefined, undefined]])
  assert.deepEqual(rows.filter(r => r.machine_event.view === 'rate_limit').map(r => r.machine_event.title), ['rate limit: rejected'])
  assert.deepEqual(ms.timelineView({ botId: 'bot-d' }, { recent: true }).snapshot().map(r => r.machine_event.view), ['rate_limit', 'system', 'words', 'result', 'question']) // the preview follows the shown rows
  assert.equal((await ms.line('bot-d', 1)).line, lines[0]) // the omitted line is still stored and readable by seq
  const all = new MachineStream({ root, bots, streamSend: async () => ({}), rules: keepAll }); await all.initialize({ readOnly: true })
  assert.equal(all.timeline({ botId: 'bot-d' }).length, lines.length) // the same stored lines, a table that omits nothing brings every row back
})

test('thinking follows the Owner setting: hidden by default in the page and the preview, shown when on, stored lines unchanged, a failed read is hidden (a479-thinking-setting)', async t => {
  const { root, changes } = await service(t)
  let on = false
  const ms = new MachineStream({ root, bots, streamSend: async () => ({}), showThinking: () => on })
  await ms.initialize()
  ms.watch(change => changes.push(change))
  const lines = [J({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'secret thoughts' }, { type: 'text', text: 'answer' }] } }), J({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }] } })]
  await ms.ingest(env(lines, null, 'L1:1'))
  const views = () => ms.timeline({ botId: 'bot-d' }).map(r => r.machine_event.view)
  const recent = () => ms.timelineView({ botId: 'bot-d' }, { recent: true }).snapshot().map(r => r.machine_event.view)
  assert.deepEqual(views(), ['words']) // hidden: the shown and the empty (folded) thinking rows are both left out, nothing else moves
  assert.deepEqual(recent(), ['words'])
  const before = changes.length
  on = true; ms.displayChanged()
  assert.equal(changes.length, before + 1) // the usual timeline change event for the machine seat
  assert.deepEqual(views(), ['thinking', 'words', 'thinking']) // rows keep their order and ids
  assert.deepEqual(recent(), ['thinking', 'words'])
  assert.equal(ms.timeline({ botId: 'bot-d' })[0].id, 'me-1-0')
  on = false
  assert.deepEqual(views(), ['words'])
  assert.equal(JSON.parse((await readFile(join(root, 'state/machine-stream/bot-d.jsonl'), 'utf8')).split('\n')[0]).line, lines[0]) // stored line untouched
  ms.showThinking = () => { throw new Error('FEATURE_NOT_FOUND') }
  assert.deepEqual(views(), ['words']) // a failed read is hidden
})

test('tool runs: a folded tool_use and defaults folded after it to the next shown entry or the turn result is one group, in time order; the use counts 1', async t => {
  const { ms } = await service(t, undefined, keepAll)
  const use = (id, name) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: { a: 1 } }] } })
  const res = id => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })
  const hook = subtype => ({ type: 'system', subtype, hook_name: 'PreToolUse:X' })
  const lines = [hook('hook_started'), // before any tool: background
    use('t1', 'ToolSearch'), hook('hook_started'), hook('hook_response'), res('t1'), { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
    use('t2', 'x_home_timeline'), hook('hook_started'), res('t2'),
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'ok then' }] } }, // shown: closes the run
    use('t3', 'Bash'), res('t3'), { type: 'result', subtype: 'success' }, hook('hook_response'), // the result is the last member; the next hook is background again
  ]
  await ms.ingest(env(lines.map(J), null, 'L1:1'))
  const rows = ms.timeline({ botId: 'bot-d' }).map(r => r.machine_event)
  assert.deepEqual(rows.map(e => e.seq), rows.map(e => e.seq).slice().sort((a, b) => a - b)) // nothing is moved
  assert.deepEqual(rows.map(e => [e.fold_group, e.fold_count]), [
    ['background', undefined],
    ['tools', 1], ['tools', 0], ['tools', 0], ['tools', 0], ['tools', 0],
    ['tools', 1], ['tools', 0], ['tools', 0],
    [undefined, undefined],
    ['tools', 1], ['tools', 0], ['tools', 0], ['background', undefined]])
})

test("Tronie's default table: what is shown open and what is folded to one line", async t => {
  const { ms } = await service(t, undefined, keepAll)
  const cases = [
    [{ type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }] } }, 'show'],
    [{ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'why' }] } }, 'show'],
    [{ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }] } }, 'fold', 'thinking (no text)'],
    [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } }, 'fold'],
    [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] } }, 'fold'],
    [{ type: 'user', message: { content: [{ type: 'text', text: 'replayed bubble' }] } }, 'fold'],
    [{ type: 'system', subtype: 'init', model: 'claude-x', tools: ['a', 'b', 'c'] }, 'fold', 'start: claude-x, 3 tools'],
    [{ type: 'system', subtype: 'hook_started', hook_name: 'Stop' }, 'fold'],
    [{ type: 'system', subtype: 'hook_response' }, 'fold'],
    [{ type: 'system', subtype: 'api_retry' }, 'fold'],
    [{ type: 'system', subtype: 'api_error', error: 'overloaded' }, 'show'],
    [{ type: 'system', subtype: 'command_lifecycle' }, 'fold'],
    [{ type: 'result', subtype: 'success', duration_ms: 12345 }, 'fold', 'done: 12.3s'],
    [{ type: 'result', subtype: 'error_during_execution' }, 'show'],
    [{ type: 'result', subtype: 'success', is_error: true }, 'show'],
    [{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }, 'fold'],
    [{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning' } }, 'fold'],
    [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }, 'show'],
    [{ type: 'control_response', response: { subtype: 'success', request_id: 'cfg' } }, 'fold'],
    [{ type: 'control_cancel_request', request_id: 'zz' }, 'fold'],
    [{ type: 'brand_new_kind' }, 'fold', 'brand_new_kind'],
    [JSON.parse(ask('q', Q)), 'show'],
    [{ type: 'control_request', request_id: 'ap', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'p' } } }, 'show'],
  ]
  await ms.ingest(env(cases.map(([line]) => J(line)), null, 'L1:1', pending('q', 'ap')))
  const rows = ms.timeline({ botId: 'bot-d' })
  assert.deepEqual(rows.map(r => r.machine_event.display), cases.map(c => c[1]))
  cases.forEach(([, , title], i) => { if (title) assert.equal(rows[i].machine_event.title, title) })
  assert.ok(rows.every(r => r.machine_event.display === 'show' || r.machine_event.fold_group), 'folded rows carry fold_group for optional same-kind grouping')
})

test('question card: pending, answer builds the control_response, answered only after Aiterm took it', async t => {
  const { ms, requested, sent } = await service(t)
  await ms.ingest(env([ask('r1', Q)], null, 'L1:1', pending('r1')))
  assert.deepEqual(requested, ['r1'])
  const row = ms.timeline({ botId: 'bot-d' }).at(-1)
  assert.deepEqual([row.machine_event.view, row.machine_event.display, row.machine_event.request.status], ['question', 'show', 'pending'])
  assert.equal(row.machine_event.request.questions[0].allowOther, true)
  for (const bad of [{}, { answers: [] }, { answers: [{ indexes: [3] }] }, { answers: [{ indexes: [1, 2] }] }, { answers: [{ indexes: [] }] }, { answers: [{ indexes: [1], other: 'x' }] }])
    await assert.rejects(ms.answer('r1', bad), { code: 'SEAT_REQUEST_ANSWER_INVALID' })
  assert.deepEqual(sent, [])
  const done = await ms.answer('r1', { answers: [{ indexes: [2] }] })
  assert.equal(done.status, 'answered')
  assert.deepEqual(sent, [['bot-d', { lines: [{ type: 'control_response', response: { subtype: 'success', request_id: 'r1',
    response: { behavior: 'allow', updatedInput: { questions: Q, answers: { 'Which?': 'B' } } } } }] }]])
  assert.equal(ms.timeline({ botId: 'bot-d' }).at(-1).machine_event.request.status, 'answered')
  await assert.rejects(ms.answer('r1', { answers: [{ indexes: [1] }] }), { code: 'SEAT_REQUEST_CLOSED' })
  await assert.rejects(ms.answer('nope', {}), { code: 'SEAT_REQUEST_NOT_FOUND' })
})

test('multiSelect and Other build the value joined with ", "; approval cards take allow / deny', async t => {
  const { ms, sent } = await service(t)
  const multi = [{ question: 'Pick', multiSelect: true, options: [{ label: 'Apple' }, { label: 'Banana' }] }]
  await ms.ingest(env([ask('m1', multi), J({ type: 'control_request', request_id: 'a1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } })], null, 'L1:1', pending('m1', 'a1')))
  await ms.answer('m1', { answers: [{ indexes: [1, 2], other: ' Cherry ' }] })
  assert.equal(sent[0][1].lines[0].response.response.updatedInput.answers.Pick, 'Apple, Banana, Cherry')
  await assert.rejects(ms.answer('a1', { decision: 'maybe' }), { code: 'SEAT_REQUEST_ANSWER_INVALID' })
  await ms.answer('a1', { decision: 'deny' })
  assert.deepEqual(sent[1][1].lines[0].response.response, { behavior: 'deny', message: 'Denied by the Owner' })
})

test('a request leaves pending by cancel, by state.pending, by exit, or by REQUEST_NOT_PENDING; other failures keep it pending', async t => {
  let failure = null
  const { ms } = await service(t, async () => { throw failure })
  await ms.ingest(env([ask('c1', Q), ask('c2', Q), ask('c3', Q), ask('c4', Q)], null, 'L1:1', pending('c1', 'c2', 'c3', 'c4')))
  await ms.ingest(env([J({ type: 'control_cancel_request', request_id: 'c1' })], 'L1:1', 'L1:2', pending('c2', 'c3', 'c4')))
  assert.equal(ms.get('c1').status, 'expired')
  await ms.ingest(env([], 'L1:2', 'L1:2', pending('c3', 'c4')))
  assert.equal(ms.get('c2').status, 'expired') // no longer in state.pending
  failure = Object.assign(new Error('x'), { code: 'STREAM_SEND_FAILED' })
  await assert.rejects(ms.answer('c3', { answers: [{ indexes: [1] }] }), { code: 'STREAM_SEND_FAILED' })
  assert.equal(ms.get('c3').status, 'pending')
  failure = Object.assign(new Error('x'), { code: 'STREAM_REQUEST_NOT_PENDING' })
  await assert.rejects(ms.answer('c3', { answers: [{ indexes: [1] }] }), { code: 'REQUEST_NOT_PENDING' })
  assert.equal(ms.get('c3').status, 'expired')
  await ms.ingest(env([], 'L1:2', 'L1:2', { state: 'exited', reason: null, pending: [] }))
  assert.equal(ms.get('c4').status, 'expired')
  // a request opened and not listed in the same envelope was answered by the seat itself (a471-auto-approval-noise)
  await ms.ingest(env([ask('c5', Q)], 'L1:2', 'L1:3', { state: 'idle', reason: null, pending: [] }))
  assert.equal(ms.get('c5').status, 'auto')
})

const bash = (id, input) => J({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input } })

test('a request the seat answers itself pushes nothing and is one folded line; a waiting one pushes and stays a card (a471-auto-approval-noise)', async t => {
  const { ms, requested, make, root } = await service(t, undefined, keepAll)
  const input = { command: 'sed -n 1,140p server.js | head -8', description: 'Read se' }
  await ms.ingest(env([bash('b1', input)], null, 'L1:1', { state: 'busy', reason: null, pending: [] }))
  assert.deepEqual(requested, []) // no push
  assert.equal(ms.get('b1').status, 'auto')
  const [row] = ms.timeline({ botId: 'bot-d' }).filter(r => r.machine_event.seq === 1)
  assert.deepEqual([row.machine_event.view, row.machine_event.display, row.machine_event.fold_group, row.machine_event.request], ['control', 'fold', 'background', undefined])
  assert.equal(row.message, 'Bash allowed automatically: sed -n 1,140p server.js | head -8') // the command, never the raw JSON
  // a request the seat lists as waiting pushes once and stays a card with the plain summary
  await ms.ingest(env([bash('b2', input)], 'L1:1', 'L1:2', { state: 'blocked', reason: 'tool_approval', pending: [{ request_id: 'b2', subtype: 'can_use_tool', tool_name: 'Bash' }] }))
  assert.deepEqual(requested, ['b2'])
  const card = ms.timeline({ botId: 'bot-d' }).find(r => r.machine_event.seq === 2).machine_event
  assert.deepEqual([card.view, card.request.status, card.tool.summary], ['approval', 'pending', 'sed -n 1,140p server.js | head -8'])
  // the state file can trail the line: a later state that lists it turns it back into a waiting request (and it pushes then)
  const listed = id => ({ request_id: id, subtype: 'can_use_tool', tool_name: 'Bash' })
  await ms.ingest(env([bash('b3', input)], 'L1:2', 'L1:3', { state: 'blocked', reason: 'tool_approval', pending: [listed('b2')] }))
  assert.equal(ms.get('b3').status, 'auto')
  await ms.ingest(env([], 'L1:3', 'L1:3', { state: 'blocked', reason: 'tool_approval', pending: [listed('b2'), listed('b3')] }))
  assert.deepEqual([ms.get('b3').status, requested], ['pending', ['b2', 'b3']])
  // all of it survives a restart and pushes nothing while loading
  const again = make(); await again.initialize()
  assert.deepEqual([again.get('b1').status, again.get('b2').status, again.get('b3').status], ['auto', 'pending', 'pending'])
  assert.equal(requested.length, 2)
  void root
})

test('toolSummary: the command or the file in plain form, never the raw JSON', () => {
  assert.equal(toolSummary({ command: 'ls -la', description: 'x' }), 'ls -la')
  assert.equal(toolSummary({ file_path: '/a/b.js', offset: 3 }), '/a/b.js')
  assert.equal(toolSummary({ pattern: 'foo', path: '/srv' }), 'foo in /srv')
  assert.equal(toolSummary({ url: 'https://x' }), 'https://x')
  assert.equal(toolSummary({ n: 1 }), '{"n":1}') // no known key: the compact JSON, as before
  assert.equal(toolSummary(null), '')
})

test('views merge the machine source only when the Bot has entries; route is Owner-only', async t => {
  const { ms } = await service(t)
  const views = createMessageViews({ rooms: {}, store: { timeline: async () => [] }, machineStream: ms })
  assert.deepEqual((await views.timeline('bots', 'bot-d')).map(e => e.kind), [])
  await ms.ingest(env([ask('r1', Q)], null, 'L1:1', pending('r1')))
  assert.deepEqual((await views.timeline('bots', 'bot-d')).map(e => e.kind), ['machine_event'])
  const call = async (api, { method = 'POST', path = '/api/seat-requests/r1/answer', body = { answers: [{ indexes: [1] }] } } = {}) => {
    const out = {}
    const request = Object.assign((async function* () { yield Buffer.from(J(body)) })(), { method })
    const response = { writeHead(code) { out.code = code }, end(data) { out.body = JSON.parse(data) } }
    out.handled = await api(request, response, new URL(path, 'http://x'))
    return out
  }
  assert.equal((await call(createSeatRequestApi({ machineStream: ms, internal: true }))).code, 403)
  const api = createSeatRequestApi({ machineStream: ms, internal: false })
  assert.equal((await call(api, { path: '/api/other' })).handled, false)
  assert.equal((await call(api, { body: { answers: [{ indexes: [9] }] } })).code, 400)
  assert.equal((await call(api, { path: '/api/seat-requests/none/answer' })).code, 404)
  assert.equal((await call(api, { method: 'GET', path: '/api/bots/bot-d/machine-events/1' })).body.line, ask('r1', Q))
  assert.equal((await call(api, { method: 'GET', path: '/api/bots/bot-d/machine-events/99' })).code, 404)
  const ok = await call(api)
  assert.deepEqual([ok.code, ok.body.request.status], [200, 'answered'])
  assert.equal((await call(api)).code, 409)
})

test('chat from the stream: the saved final answer is kept but not drawn; stream rows are quotable and forwardable', async t => {
  const { ms, root } = await service(t)
  await ms.ingest(env([J({ type: 'assistant', message: { content: [{ type: 'text', text: 'the words' }] } })], null, 'L1:1'))
  const logPath = join(root, 'direct.jsonl')
  const record = (id, from, target, message, extra = {}) => ({ schema: 'bellteam.direct-message.v1', delivery_id: id, at: '2026-11-20T00:00:0' + id.length + '.000Z', from, target,
    from_identity: { id: from, name: from, position: '', role: '' }, target_identity: { id: target, name: target, position: '', role: '' }, message, image: false, delivery: 'delivered', ...extra })
  await appendFile(logPath, [record('q1', 'user', 'bot-d', 'question'), record('a1', 'bot-d', 'user', 'the words', { stream: true }), record('n11', 'bot-d', 'user', 'a note from the Bot (sendmessage)')].map(J).join('\n') + '\n')
  const store = new ConversationStore({ logPath, machineRow: async (botId, id) => ms.rowSource(botId, id) })
  assert.deepEqual((await store.timeline('bot-d')).map(item => item.id), ['q1', 'n11']) // the stream:true answer row is not drawn
  assert.equal((await store.records()).length, 3) // still in the log
  const quote = await store.quoteSource('bot-d', 'me-1-0')
  assert.deepEqual([quote.text, quote.sender.id, quote.image], ['the words', 'bot-d', false])
  assert.deepEqual((await store.forwardSource('bot-d', 'me-1-0')).imageAssets, [])
  assert.equal(await store.quoteSource('bot-d', 'me-9-0'), null)
  assert.equal((await ms.rowSource('bot-d', 'me-1-0')).text, 'the words')
})

test('user.complete may carry stream:true; shown.read may carry stream:true; a machine seat self-started answer is not written but consumed', async () => {
  validateConversationCallback('user.complete', { reply: 'x', stream: true })
  assert.deepEqual(normalizeConversationCallback('user.complete', { reply: 'x', stream: true }), { reply: 'x', stream: true })
  assert.throws(() => validateConversationCallback('user.complete', { reply: 'x', stream: false }))
  validateConversationEffectResult('execution.shown.read', { shownId: 's', words: [], endedAt: null, stream: true })
  assert.throws(() => validateConversationEffectResult('execution.shown.read', { shownId: 's', words: [], endedAt: null, stream: 'yes' }))
  const appended = [], consumed = []
  const selfTurns = new SelfTurns({ bots, statePath: '/nonexistent/self.json', appendAnswer: async (...a) => appended.push(a), shown: async () => ({ words: ['w'], endedAt: null, stream: true }),
    consumeShown: async (...a) => consumed.push(a) })
  selfTurns.assertCurrent = () => {}; selfTurns.startedOutsideDelivery = async () => true
  const current = { seen: [], lastCompletedAt: null }
  await selfTurns.accept(bots.get('bot-d'), current, { source_sha256: 'k', assistant: 'self answer', completed_at: 1 }, null)
  assert.deepEqual([appended.length, consumed.length, current.seen], [0, 1, ['k']])
})

test('Bot list preview follows the stream rows the chat draws open, not folded ones', async t => {
  const { ms } = await service(t)
  const views = createMessageViews({ rooms: {}, store: { timeline: async () => [{ id: 'q1', kind: 'message', direction: 'outgoing', message: 'question', at: '2026-11-19T00:00:00.000Z' }] }, machineStream: ms })
  const last = async () => recentTimeline(await views.sources('bots', 'bot-d', null, true))
  assert.equal((await last()).id, 'q1') // nothing from the stream yet
  await ms.ingest(env([J({ type: 'assistant', message: { content: [{ type: 'text', text: 'first line\nsecond' }] } }), J({ type: 'result', subtype: 'success', duration_ms: 1000 }), J({ type: 'system', subtype: 'hook_response' })], null, 'L1:1'))
  const preview = listRecent(await last())
  assert.deepEqual([preview.kind, preview.direction, preview.message, preview.image], ['message', 'incoming', 'first line', false]) // the folded result and hook rows do not become the preview
  assert.equal(listRecent({ id: 'q1', kind: 'message', direction: 'outgoing', message: 'm', image: false, at: 'a' }).direction, 'outgoing')
})

test('an answer in flight is not closed by the envelope the seat sends once it took the answer; seq stays in one order', async t => {
  let service1
  const { ms, make } = service1 = await service(t, async () => { await service1.ms.ingest(env([], 'L1:1', 'L1:2', pending())) ; return { accepted: true } })
  await ms.ingest(env([ask('r1', Q)], null, 'L1:1', pending('r1')))
  const done = await ms.answer('r1', { answers: [{ indexes: [1] }] })
  assert.equal(done.status, 'answered')
  assert.equal(ms.timeline({ botId: 'bot-d' }).find(row => row.id === 'me-1-0').machine_event.request.status, 'answered')
  assert.equal(ms.cursor('bot-d').cursor, 'L1:2') // the envelope was stored, only its closing was held back
  const reloaded = make(); await reloaded.initialize({ readOnly: true })
  assert.equal(reloaded.get('r1').status, 'answered')
  const log = (await readFile(join(service1.root, 'state/machine-stream/bot-d.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(log.map(r => r.seq), log.map((_, i) => i + 1)) // no seq taken twice
  // not in flight any more: the next envelope without it does not reopen it, and a card that never got an answer is still closed
  await ms.ingest(env([ask('r2', Q)], 'L1:2', 'L1:3', pending('r2')))
  await ms.ingest(env([], 'L1:3', 'L1:4', pending()))
  assert.deepEqual([ms.get('r1').status, ms.get('r2').status], ['answered', 'expired'])
})

test('hook rows, the rate_limit / system / control lines between them and the end-of-turn result / unknown lines share one fold group; tool_result keeps its own', async t => {
  const { ms } = await service(t, undefined, keepAll)
  const lines = [{ type: 'system', subtype: 'hook_started', hook_name: 'PreToolUse:AskUserQuestion' }, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
    { type: 'system', subtype: 'hook_response', hook_name: 'PreToolUse:AskUserQuestion' }, { type: 'system', subtype: 'init', model: 'm', tools: [] }, { type: 'control_response', response: { request_id: 'c' } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'x' }] } }, { type: 'result', subtype: 'success' }, { type: 'command_lifecycle', phase: 'x' }, { type: 'system', subtype: 'hook_response', hook_name: 'Stop' }, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }]
  await ms.ingest(env(lines.map(J), null, 'L1:1'))
  const rows = ms.timeline({ botId: 'bot-d' }).map(r => r.machine_event)
  assert.deepEqual(rows.map(e => e.fold_group), ['background', 'background', 'background', 'background', 'background', 'tools', 'background', 'background', 'background', undefined]) // an orphan tool_result has the table's group; a shown rejected limit has no group and breaks the run
  assert.equal(new MachineStream({ root: '/x', bots, streamSend: async () => ({}), rules: { hook: 'fold' } }).row(ms.bot('bot-d'), 'bot-d', { seq: 1, at: 'a', launch_id: 'L' }, 0, project(J(lines[0]))[0]).machine_event.fold_group, 'hook') // no fold_group in the table: the view itself
})

// a471-raw-lifecycle-row: the one-line label of an unknown kind is a plain word, never the raw JSON (the raw line stays in text).
test('an unknown line has a plain one-line label and keeps its raw JSON in text', async t => {
  const { ms } = await service(t, undefined, keepAll)
  const raw = J({ type: 'command_lifecycle', command_uuid: 'c-1', state: 'queued', uuid: 'u-1' })
  await ms.ingest(env([raw, J({ type: 'command_lifecycle', phase: 'x' }), J({ type: 'brand_new_kind' }), 'not json at all'], null, 'L1:1'))
  const rows = ms.timeline({ botId: 'bot-d' })
  assert.deepEqual(rows.map(r => r.message), ['command_lifecycle: queued', 'command_lifecycle: x', 'brand_new_kind', 'not-json: not json at all'])
  assert.equal(rows[0].machine_event.text, raw)
  assert.ok(rows.every(r => !r.message.includes('{')))
})

// a471-raw-ratelimit-row: a rate_limit row's label is its title only; the info JSON stays in text.
test('a rate_limit row has a plain one-line label and keeps its info JSON in text', async t => {
  const { ms } = await service(t, undefined, keepAll)
  await ms.ingest(env([J({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1790000000 } })], null, 'L1:1'))
  const [row] = ms.timeline({ botId: 'bot-d' })
  assert.equal(row.message, 'rate limit: allowed')
  assert.equal(row.machine_event.text, JSON.stringify({ status: 'allowed', resetsAt: 1790000000 }))
})

test('seat-approvals: pendingApprovals lists the open tool approvals oldest first with the command and Claude Code\'s own reason; a question is not one', async t => {
  const { ms } = await service(t)
  const request = (id, input, extra = {}) => J({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input, ...extra } })
  await ms.ingest(env([request('a1', { command: 'rm -rf ./x' }, { decision_reason: 'Dangerous rm operation on working directory or its ancestor: /x', classifier_approvable: false }),
    ask('q1', Q), request('a2', { command: 'ls' })], null, 'L1:3', { state: 'blocked', reason: 'tool_approval',
      pending: ['a1', 'q1', 'a2'].map(request_id => ({ request_id, subtype: 'can_use_tool', tool_name: request_id === 'q1' ? 'AskUserQuestion' : 'Bash' })) }))
  assert.deepEqual(ms.pendingApprovals('bot-d'), [
    { id: 'a1', tool: 'Bash', command: 'rm -rf ./x', reason: 'Dangerous rm operation on working directory or its ancestor: /x' },
    { id: 'a2', tool: 'Bash', command: 'ls', reason: null }])
  assert.deepEqual(ms.pendingApprovals('bot-unknown'), [])
})

test('opencode-machine: live chunks, tool steps and the 429 retry wait are shown in order', async t => {
  const launch = 'f'.repeat(32), { ms } = await service(t)
  const retry = value => acpUpdateLine('session_info_update', { _meta: { 'opencode/retry': value } })
  await ms.ingest({ ...env([opened, chunk('agent_message_chunk', 'Trying.'),
    retry({ attempt: 1, nextRetryAt: '2026-12-31T12:00:05.000Z', error: { type: 'provider.rate-limit', message: 'Rate limit exceeded' } }), retry(null),
    acpUpdateLine('tool_call', { toolCallId: 'c1', title: 'Run ls', kind: 'execute', status: 'pending' }), promptDone], null, 'f:1', pending(), launch),
    harness: 'opencode-machine', current_launch_id: launch })
  const rows = ms.timeline({ botId: 'bot-d' }).map(row => row.machine_event)
  assert.deepEqual(rows.map(row => [row.view, row.display]), [['words', 'show'], ['system', 'show'], ['tool_use', 'fold']])
  assert.equal(rows[1].text, 'Rate limit exceeded\n次の再試行 21:00:05 (JST)')
})

test('a failed OpenCode turn adds no stream row; other ACP harnesses keep theirs', async t => {
  const failed = J({ aiterm: 'prompt_completed', stop_reason: 'error', is_error: true, error: { message: 'Provider is unavailable' } })
  for (const [harness, shown] of [['opencode-machine', []], ['grok-machine', ['Provider is unavailable']]]) {
    const launch = 'f'.repeat(32), { ms } = await service(t)
    await ms.ingest({ ...env([opened, failed], null, 'f:1', pending(), launch), harness, current_launch_id: launch })
    assert.deepEqual(ms.timeline({ botId: 'bot-d' }).map(row => row.machine_event.text), shown, harness)
    assert.equal((await ms.line('bot-d', 2)).line, failed)
  }
})

test('an error word keeps its code through the callback, the log and the row; other kinds drop it', async t => {
  const word = { text: '鍵', kind: 'error', code: 'OPENCODE_KEY_PROBLEM' }
  assert.deepEqual(normalizeConversationCallback('delivery.words', { words: [word] }), { words: [word] })
  assert.throws(() => validateConversationCallback('delivery.words', { words: [{ ...word, code: 429 }] }), { code: 'CONVERSATION_CALLBACK_INVALID' })
  const written = []
  await ConversationWriter.prototype.appendInterimWords.call({ append: async record => written.push(record), deliveryId: () => 'w1', now: () => '2026-12-31T00:00:00.000Z' },
    'bot-d', 'g1', [word, { text: 'x', code: 'OPENCODE_KEY_PROBLEM' }])
  assert.deepEqual(written.map(record => record.code), ['OPENCODE_KEY_PROBLEM', undefined])
  assert.ok(written.every(record => validateDirectLogRecord(record)))
  const root = await mkdtemp(join(tmpdir(), 'bellteam-word-code-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'direct.jsonl'), J(written[0]) + '\n')
  const [row] = await new ConversationStore({ logPath: join(root, 'direct.jsonl') }).timeline('bot-d')
  assert.equal(row.code, 'OPENCODE_KEY_PROBLEM')
})

test('a stored line with nothing to draw notifies no app; a drawn row, a closed card and a new launch do', async t => {
  const { ms, changes } = await service(t)
  const told = async (...args) => { const before = changes.length; await ms.ingest(env(...args)); return changes.length - before }
  const init = '{"type":"system","subtype":"init"}', result = '{"type":"result","subtype":"success"}'
  assert.equal(await told([init], null, 'L1:1'), 1, 'first envelope of a launch')
  assert.equal(await told([init], 'L1:1', 'L1:2'), 0)
  assert.equal(await told([result], 'L1:2', 'L1:3'), 0)
  assert.equal(await told([], 'L1:3', 'L1:4'), 0, 'cursor-only record')
  assert.equal(await told([ask('c1', Q)], 'L1:4', 'L1:5', pending('c1')), 1)
  assert.equal(await told([J({ type: 'control_cancel_request', request_id: 'c1' })], 'L1:5', 'L1:6', pending()), 1)
  assert.equal(await told([J({ type: 'control_cancel_request', request_id: 'c1' })], 'L1:6', 'L1:7', pending()), 0, 'the card is already closed')
  assert.equal(await told([init], null, 'L2:1', undefined, 'L2'), 1, 'new launch')
})
