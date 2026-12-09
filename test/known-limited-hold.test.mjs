import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { AitermTransport } from '../src/aiterm-transport.mjs'

// harness-accounts.md "Known-limited hold": every usable Claude slot limited and no fallback step -> BOT_RATE_LIMIT_WAIT before any Aiterm call.
function setup({ limited }) {
  const calls = [], sent = []
  const client = { call: async name => { calls.push(name); return {} } }
  const accounts = { watch: () => () => {}, close: () => {}, state: { seats: {} }, inputAt: () => null, freeSlot: async () => null,
    bothLimited: async () => Boolean(limited), knownLimit: async () => limited, renewDue: async () => false }
  const bot = { id: 'bot-a', session: 'bot-a', harness: 'claude', model: 'sonnet', project: '/tmp' }
  const transport = new AitermTransport({ client, accounts, resolveBot: () => bot })
  transport.imageFiles = async () => []
  transport.accountFallback = async () => null
  transport.currentFallback = async () => null
  transport.ownerAccountDomain = async () => true
  transport.seatTargetChanged = async () => false
  transport.hibernatedOtherHarness = async () => false
  transport.sendToSession = async (session, message) => { sent.push([session, message]); return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: {} } } }
  transport.removeRetainedImages = async () => {}
  return { transport, bot, calls, sent }
}

test('known-limited with no fallback: dispatch throws BOT_RATE_LIMIT_WAIT with resetAt and makes zero Aiterm calls', async () => {
  const resetAt = '2026-12-09T19:00:00.000Z'
  const { transport, bot, calls, sent } = setup({ limited: { resetAt } })
  await assert.rejects(() => transport.dispatch(bot, 'hello', []), error =>
    error.code === 'BOT_RATE_LIMIT_WAIT' && error.effect === 'not_started' && error.resetAt === resetAt)
  assert.deepEqual(calls, [])
  assert.deepEqual(sent, [])
  await transport.close()
})

test('not limited (a slot or the limit freed): the same dispatch sends', async () => {
  const { transport, bot, sent } = setup({ limited: null })
  await transport.dispatch(bot, 'hello', [])
  assert.deepEqual(sent, [['bot-a', 'hello']])
  await transport.close()
})
