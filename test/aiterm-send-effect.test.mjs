import test from 'node:test'
import assert from 'node:assert/strict'
import { AitermClient } from '../src/aiterm-client.mjs'
import { captureMcpRequest, sendOutcomeUnknown } from '../src/mcp-request-context.mjs'

const effectMeta = (effect, session_id = 'bot-a') => ({ schema: 'aiterm.send-effect.v1', effect, session_id })
const refuse = async (code, effect) => {
  const client = new AitermClient()
  client.client = { async callTool() { return { isError: true, content: [{ type: 'text', text: 'refused' }], _meta: {
    'aiterm/error_code': { schema: 'aiterm.error-code.v1', code }, ...(effect ? { 'aiterm/send_effect': effect } : {}) } } } }
  return client.call('pty_send', { session_id: 'bot-a', text: 'x' }).catch(error => error)
}

test('typed pty_send refusals are classified from _meta only', async () => {
  for (const [code, expected] of [['AGENT_INPUT_NOT_READY', 'BOT_INPUT_NOT_READY'], ['AGENT_INPUT_TARGET_UNAVAILABLE', 'BOT_INPUT_NOT_READY'],
    ['AGENT_SEND_BUSY', 'BOT_SEND_BUSY'], ['AGENT_SESSION_REQUIRED', 'AGENT_SESSION_REQUIRED'], ['CLAUDE_SELECT_MENU_OPEN', 'BOT_AWAITING_USER'],
    ['REMOTE_IMAGE_UNSUPPORTED', 'BOT_IMAGE_UNSUPPORTED'], ['IMAGE_TOO_LARGE', 'BOT_IMAGE_UNSUPPORTED'], ['PTY_SEND_FAILED', undefined]])
    assert.equal((await refuse(code, effectMeta('not_started'))).code, expected, code)
  assert.equal((await refuse('IMAGE_TOO_LARGE', effectMeta('not_started'))).imageRefusal, 'too-large')
})

test('possible, missing, malformed or other-session send_effect is an unknown outcome', async () => {
  for (const effect of [effectMeta('possible'), null, effectMeta('not_started', 'bot-b'), { ...effectMeta('not_started'), extra: 1 }]) {
    const error = await refuse('AGENT_SEND_BUSY', effect)
    assert.deepEqual([error.code, error.effect, sendOutcomeUnknown(error)], ['BOT_SEND_OUTCOME_UNKNOWN', 'possible', true])
  }
  assert.equal(sendOutcomeUnknown(Object.assign(new Error('x'), { effect: 'possible' })), true)
})

test('a lost answer is an unknown send only for pty_send, the one call that carries the words', () => {
  for (const [tool, expected] of [['pty_send', true], ['pty_close', false], ['pty_observe', false], ['pty_list', false], ['agent_launch', false]])
    assert.equal(sendOutcomeUnknown(captureMcpRequest(new Error('timeout'), 'call', tool)), expected, tool)
})
