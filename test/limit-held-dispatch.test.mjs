import assert from 'node:assert/strict'
import test from 'node:test'

import { AitermTransport } from '../src/aiterm-transport.mjs'

// Both Claude slots limited, the member's seat holds a limit-cut turn: the ordinary delivery moves to the temporary provider
// before its input, cancels the hold once, and sends the original input once.
test('an ordinary delivery to a limit-held member selects the temporary provider before the one send', async () => {
  const calls = [], sent = []
  const end = { at: '2026-11-30T12:00:00.000Z', continued: false, hold: 'armed' }
  let held = true
  const client = { call: async (name, args) => {
    calls.push([name, args.key ?? null])
    if (name === 'pty_key') held = false
    if (name === 'pty_list') return { structuredContent: { sessions: [{ session_id: 'bot-a', harness: 'claude-code', last_input_at: '2026-11-30T11:59:59.000Z',
      limit_end: { ...end, hold: held ? 'armed' : 'cancelled' } }] } }
    return {}
  } }
  const accounts = { watch: () => () => {}, close: () => {}, state: { seats: {} }, inputAt: () => null, bothLimited: () => true, freeSlot: async () => null }
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', model: 'sonnet', project: '/tmp' }
  const transport = new AitermTransport({ client, accounts, resolveBot: () => bot })
  transport.holdReleasePollMs = 1
  transport.imageFiles = async () => []
  transport.seatTargetChanged = async () => false
  transport.accountFallback = async () => ({ steps: [{ harness: 'codex' }], index: 0 })
  transport.currentFallback = async () => null
  transport.observeForDispatch = async () => ({ schema: 'aiterm.pty-observe-result.v1', exists: true, state: 'busy', pending_child_deliveries: 0 })
  transport.switchAccount = async () => { transport.sessions.set('bot-a', 'bot-a-1st-fallback1'); return { session: 'bot-a-1st-fallback1' } }
  transport.sendToSession = async (session, message) => { sent.push([session, message]); return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: {} } } }
  transport.removeRetainedImages = async () => {}
  await transport.dispatch(bot, 'original input', [])
  assert.deepEqual(sent, [['bot-a-1st-fallback1', 'original input']])
  assert.deepEqual(calls.filter(([name]) => name === 'pty_key'), [['pty_key', 'Escape']])
  await transport.close()
})
