import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createAitermCallCounts } from '../src/aiterm-client.mjs'

test('Aiterm calls are counted per tool and written once per interval, the heavy pty_list apart', async () => {
  const lines = []
  const counts = createAitermCallCounts({ intervalMs: 20, write: line => lines.push(line) })
  counts.note('pty_observe', { session_id: 'a' })
  counts.note('pty_list', {})
  counts.note('pty_list', { include: ['turn', 'own_work'] })
  counts.note('pty_observe', { session_id: 'b' })
  await delay(60)
  assert.deepEqual(lines, [`BellTeam aiterm calls 0s pid=${process.pid}: pty_observe=2 pty_list=1 pty_list+own_work+turn=1\n`])
  // A quiet interval writes nothing; the next call starts a new one.
  await delay(40)
  assert.equal(lines.length, 1)
  counts.note('stream_read', {})
  await delay(60)
  assert.equal(lines[1], `BellTeam aiterm calls 0s pid=${process.pid}: stream_read=1\n`)
})
