import assert from 'node:assert/strict'
import test from 'node:test'
import { AitermClient, AitermTransport } from '../src/aiterm-transport.mjs'

// BugHub 7681ba25 / b740c850: how a pty_send native-identity refusal is classified (Aiterm 0.70.169 typed, older untyped).
const typed = (input, reason) => ({ schema: 'aiterm.agent-resume-error.v1', code: 'AGENT_RESUME_UNCONFIRMED', session_id: 'bot-a', launch_id: 'a'.repeat(32),
  input, recovery: 'inspect_session', phase: null, readiness: null, vendor_reason: null, ...(reason ? { reason } : {}) })
const sendError = async (meta, text) => {
  const client = new AitermClient()
  client.client = { async request() { return { tools: [] } },
    async callTool() { return { isError: true, content: [{ type: 'text', text }], ...(meta ? { _meta: { 'aiterm/resume_error': meta } } : {}) } } }
  return client.call('pty_send', { session_id: 'bot-a', text: 'x' }).then(() => null, error => error)
}
const REPLACED = 'aiterm: AGENT_RESUME_UNCONFIRMED: 作成したnative端末が置き換わっています。'

test('dispatch retries identity_unknown once only for typed not_sent on a live session', async () => {
  for (const [input, repeat] of [['not_sent', false], ['not_sent', true], ['unknown', false]]) {
    const client = new AitermClient(), calls = []
    client.client = {
      async request() { return { tools: [] } },
      async callTool({ name, arguments: args }) {
        calls.push([name, args])
        if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', launch_id: 'a'.repeat(32), exists: true, state: 'idle', pane_alive: true } }
        assert.equal(name, 'pty_send')
        if (calls.length === 1 || repeat) return { isError: true, content: [{ type: 'text', text: REPLACED }],
          _meta: { 'aiterm/resume_error': typed(input, 'identity_unknown') } }
        return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: { executable: '/node', args: ['wait'] } } }
      },
    }
    const transport = new AitermTransport({ client })
    const delivery = transport.dispatch({ id: 'bot-a', session: 'bot-a', harness: 'codex' }, 'same message', [])
    if (input === 'unknown') await assert.rejects(delivery, { code: 'BOT_SEND_OUTCOME_UNKNOWN' })
    else if (repeat) await assert.rejects(delivery, { code: 'BOT_INPUT_NOT_READY' })
    else assert.equal((await delivery).receipt.mode, 'agent_dispatch')
    assert.deepEqual(calls.map(([name]) => name), input === 'unknown' ? ['pty_send'] : ['pty_send', 'pty_observe', 'pty_send'])
    if (input === 'not_sent') assert.deepEqual(calls[2][1], calls[0][1])
  }
})

test('untyped native-identity refusal on pty_send is an unknown outcome (no replay, no close)', async () => {
  const error = await sendError(null, REPLACED)
  assert.equal(error.code, 'BOT_SEND_OUTCOME_UNKNOWN')
  assert.equal(error.effect, 'possible')
})
test('typed not_sent with a reason stays the redeliverable BOT_INPUT_NOT_READY', async () => {
  const error = await sendError(typed('not_sent', 'native_replaced'), REPLACED)
  assert.equal(error.code, 'BOT_INPUT_NOT_READY')
  assert.equal(error.agentResumeResult.reason, 'native_replaced')
})
test('typed input unknown is an unknown outcome', async () => {
  const error = await sendError(typed('unknown', 'identity_unknown'), REPLACED)
  assert.equal(error.code, 'BOT_SEND_OUTCOME_UNKNOWN')
  assert.equal(error.effect, 'possible')
})
test('a refusal that says the text was not sent keeps its own handling', async () => {
  const error = await sendError(null, 'aiterm: AGENT_RESUME_UNCONFIRMED: 前の復帰処理を確認できません。本文は送信していません。')
  assert.notEqual(error.code, 'BOT_SEND_OUTCOME_UNKNOWN')
})
test('the production AgentResumeError shape (nine keys, reason absent) and the legacy six-key shape are typed; an unknown key is not', async () => {
  assert.equal((await sendError(typed('not_sent'), REPLACED)).code, 'BOT_INPUT_NOT_READY')
  const { phase, readiness, vendor_reason, ...legacy } = typed('not_sent')
  assert.equal((await sendError(legacy, REPLACED)).code, 'BOT_INPUT_NOT_READY')
  assert.equal((await sendError({ ...typed('not_sent'), extra: true }, REPLACED)).code, 'BOT_SEND_OUTCOME_UNKNOWN')
})
