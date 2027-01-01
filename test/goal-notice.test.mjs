import assert from 'node:assert/strict'
import test from 'node:test'

import { watchGoals } from '../src/goal-notice.mjs'

const snapshot = status => ({ botId: 'bot-a', availability: 'available', goal: { status }, observedAt: Math.random() })

test('a turn end says once that a watched active goal changed, and reads nothing for other turns', async () => {
  let turn, current = snapshot('active'), reads = 0
  const sent = []
  const goals = watchGoals({ goals: { inspect: async () => { reads++; return current }, list: async () => [current] },
    transport: { watchCurrentTurn: listener => { turn = listener; return () => {} } },
    bots: new Map([['bot-a', { id: 'bot-a' }]]), notify: change => sent.push(change) })
  const end = async id => { turn({ botId: 'bot-a', state: 'working', turnId: id }); turn({ botId: 'bot-a', state: 'idle', turnId: null }); await new Promise(setImmediate) }
  await end('1')
  assert.equal(reads, 0)
  await goals.list([])
  await end('2')
  assert.deepEqual(sent, [])
  current = snapshot('complete')
  await goals.inspect({ id: 'bot-a' })
  await end('3')
  assert.deepEqual(sent, [{ type: 'goals', botId: 'bot-a' }])
  reads = 0
  await end('4')
  assert.equal(reads, 0)
  current = snapshot('active')
  await goals.inspect({ id: 'bot-a' })
  current = { botId: 'bot-a', availability: 'unavailable', reason: 'seat_idle' }
  await end('5')
  await end('6')
  assert.equal(sent.length, 2)
})
