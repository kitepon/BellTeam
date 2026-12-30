import test from 'node:test'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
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

test('an allocating stall reports its GC time', async t => {
  const lines = []
  t.after(watchLoopStalls({ processName: 'body', thresholdMs: 200, intervalMs: 20, write: line => lines.push(line) }))
  await sleep(60)
  let kept = []
  for (const until = Date.now() + 300; Date.now() < until;) { kept.push(new Array(1000).fill({})); if (kept.length > 1000) kept = [] }
  await sleep(100)
  assert.ok(JSON.parse(lines[0].slice(lines[0].indexOf('{'))).gcMs > 0)
})

test('a failed second schedstat read leaves the times empty and does not throw', async t => {
  let reads = 0
  t.mock.method(fs, 'readFileSync', () => { if (++reads > 1) throw new Error('gone'); return '1 1 1' })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const lines = []
  t.after(watchLoopStalls({ processName: 'body', thresholdMs: 200, intervalMs: 20, write: line => lines.push(line) }))
  for (const until = Date.now() + 300; Date.now() < until;);
  await sleep(100)
  const stall = JSON.parse(lines[0].slice(lines[0].indexOf('{')))
  assert.deepEqual([stall.cpuMs, stall.runqueueMs], [null, null])
})
