import assert from 'node:assert/strict'
import test from 'node:test'
import { BotGoals } from '../src/bot-goals.mjs'

const fake = (seat, observation) => {
  const calls = []
  return { calls, transport: { session: bot => bot.id, goalSeat: async () => seat,
    goalTargets: async bots => { calls.push('pty_list'); return new Map(bots.map(bot => [bot.id, { session_id: bot.id }])) },
    observe: async (_bot, _cursor, options) => { calls.push(`observe:${options?.timeoutMs}`); return observation },
    client: { call: async name => { calls.push(name); throw new Error('unexpected') } } } }
}
const bot = harness => ({ id: 'bot-a', harness })

test('goal reads that cannot succeed make no Aiterm goal call and file nothing', async () => {
  const rows = [
    ['non-goal harness', 'cursor', null, null, 'unsupported', null, []],
    ['known idle terminal seat', 'claude', { live: false, remoteRoute: false }, null, 'unavailable', 'seat_idle', []],
    ['live remote-route seat', 'claude', { live: true, remoteRoute: true }, null, 'unavailable', 'read_failed', []],
    ['unknown remote-route seat that is dormant', 'claude', { live: null, remoteRoute: true },
      { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-a', exists: false }, 'unavailable', 'seat_idle', ['observe:15000']],
  ]
  for (const [name, harness, seat, observation, availability, reason, expected] of rows) {
    for (const read of ['inspect', 'list']) {
      const { calls, transport } = fake(seat, observation), reports = []
      const goals = new BotGoals({ transport, reportError: async error => { reports.push(error) } })
      const result = read === 'list' ? (await goals.list([bot(harness)]))[0] : await goals.inspect(bot(harness))
      assert.deepEqual([result.availability, result.reason ?? null], [availability, reason], `${name} ${read}`)
      assert.deepEqual(calls.filter(call => call !== 'pty_list'), expected, `${name} ${read}`)
      assert.equal(reports.length, 0)
    }
  }
})

test('a remote-route seat refuses a goal change without calling Aiterm', async () => {
  const { calls, transport } = fake({ live: true, remoteRoute: true })
  const goals = new BotGoals({ transport })
  await assert.rejects(goals.mutate(bot('claude'), { action: 'pause', binding: {} }, { origin: 'user' }), { code: 'GOAL_UNAVAILABLE' })
  assert.deepEqual(calls, [])
})
