import test from 'node:test'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { noteOperation, watchLoopStalls } from '../src/loop-stall-log.mjs'
import { maskStderrLine } from '../src/module-child-restart.mjs'

const fields = line => Object.fromEntries(line.trim().replace('BellTeam loop stall: ', '').split(' ').map(pair => pair.split('=')))

test('a blocked loop writes one line with the call that ran', async t => {
  const lines = []
  t.after(watchLoopStalls({ processName: 'conversation', thresholdMs: 200, intervalMs: 20, write: line => lines.push(line) }))
  await sleep(60)
  noteOperation('history.page', { id: 'room-a' })
  for (let n = 0; n < 7; n++) noteOperation('history.page', { botId: `123e4567-e89b-12d3-a456-42661417400${n}` })
  for (const until = Date.now() + 300; Date.now() < until;);
  await sleep(60)
  assert.equal(lines.length, 1)
  // the production record keeps every field and the newest calls: nothing masked, only the oldest calls cut at 300
  const recorded = maskStderrLine(lines[0].trim()), stall = fields(recorded)
  assert.equal(recorded, lines[0].trim().slice(0, 300))
  assert.ok(Number(stall.ms) >= 200)
  assert.equal(stall.process, 'conversation')
  assert.ok(stall.ops.startsWith('history.page:123e4567-e89b-12d3-a456-426614174006,'))
})

test('an allocating stall reports its GC time', async t => {
  const lines = []
  t.after(watchLoopStalls({ processName: 'body', thresholdMs: 200, intervalMs: 20, write: line => lines.push(line) }))
  await sleep(60)
  let kept = []
  for (const until = Date.now() + 300; Date.now() < until;) { kept.push(new Array(1000).fill({})); if (kept.length > 1000) kept = [] }
  await sleep(100)
  assert.ok(Number(fields(lines[0]).gcMs) > 0)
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
  const stall = fields(lines[0])
  assert.deepEqual([stall.cpuMs, stall.runqueueMs], ['-', '-'])
})
