import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { noteOperation, watchLoopStalls } from '../src/loop-stall-log.mjs'

test('a blocked loop writes one line with the call that ran', async t => {
  const lines = []
  t.after(watchLoopStalls({ processName: 'conversation', thresholdMs: 200, intervalMs: 20, write: line => lines.push(line) }))
  await sleep(60)
  noteOperation('history.page', { id: 'room-a' })
  for (const until = Date.now() + 300; Date.now() < until;);
  await sleep(60)
  assert.equal(lines.length, 1)
  const stall = JSON.parse(lines[0].slice(lines[0].indexOf('{')))
  assert.ok(stall.ms >= 200)
  assert.deepEqual([stall.process, stall.operations], ['conversation', ['history.page room-a']])
})
