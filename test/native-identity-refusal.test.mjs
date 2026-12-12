import assert from 'node:assert/strict'
import test from 'node:test'
import { AitermClient } from '../src/aiterm-transport.mjs'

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
