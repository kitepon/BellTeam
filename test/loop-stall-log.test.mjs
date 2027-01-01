import test from 'node:test'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { beginOperation, noteOperation, timeOperation, watchLoopStalls } from '../src/loop-stall-log.mjs'
import { maskStderrLine } from '../src/module-child-restart.mjs'

// Waits for the stall line this test caused. A slow host may add other lines; the 200 ms threshold itself is the product behaviour.
const lineWith = async (lines, text) => { while (!lines.some(line => line.includes(text))) await sleep(20); return lines.find(line => line.includes(text)) }
const fields = line => Object.fromEntries(line.trim().replace('BellTeam loop stall: ', '').split(' ').map(pair => pair.split('=')))

test('a blocked loop writes one line with the call that ran', async t => {
  const lines = []
  t.after(watchLoopStalls({ processName: 'conversation', thresholdMs: 200, intervalMs: 20, write: line => lines.push(line) }))
  await sleep(60)
  noteOperation('history.page', { id: 'room-a' })
  for (let n = 0; n < 7; n++) noteOperation('history.page', { botId: `123e4567-e89b-12d3-a456-42661417400${n}` })
  for (const until = Date.now() + 300; Date.now() < until;);
  const line = await lineWith(lines, 'ops=history.page')
  // the production record keeps every field and the newest calls: nothing masked, only the oldest calls cut at 300
  const recorded = maskStderrLine(line.trim()), stall = fields(recorded)
  assert.equal(recorded, line.trim().slice(0, 300))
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
  assert.deepEqual([stall.cpuMs, stall.runqueueMs, stall.majflt, stall.ioKb, stall.memMs], ['-', '-', '-', '-/-', '-/-'])
})

const block = ms => { for (const until = Date.now() + ms; Date.now() < until;); }

test('a stall names the blocking call (even one that throws) and what was in flight, with the kernel counters', async t => {
  const lines = []
  timeOperation('before.watch', () => 1)
  beginOperation('before.watch')
  t.after(watchLoopStalls({ processName: 'body', thresholdMs: 200, intervalMs: 20, write: line => lines.push(line) }))
  await sleep(60)
  const slow = beginOperation('accounts.list'), done = beginOperation('a b:c,d"e')
  await sleep(60) // in flight before the stall begins
  assert.equal(timeOperation('quick', () => 7), 7)
  assert.throws(() => timeOperation('seat.spawn', () => { block(300); throw new Error('boom') }), /boom/)
  done(); done()
  const stall = fields(await lineWith(lines, 'sync=seat.spawn'))
  slow()
  assert.match(stall.sync, /^seat\.spawn:\d+,quick:\d+$/)
  assert.match(stall.running, /^accounts\.list:\d+\+,a_b_c_d_e:\d+$/)
  if (process.platform === 'linux') {
    assert.match(stall.majflt, /^\d+$/)
    assert.match(stall.ioKb, /^\d+\/\d+$/)
  }
  assert.match(stall.memMs, /^(\d+\/\d+|-\/-)$/)
})

test('nothing is collected once the last watcher stopped', async t => {
  watchLoopStalls({ processName: 'body', write: () => {} })()
  timeOperation('after.stop', () => 1)
  beginOperation('after.stop')()
  const lines = []
  t.after(watchLoopStalls({ processName: 'body', thresholdMs: 200, intervalMs: 20, write: line => lines.push(line) }))
  await sleep(60)
  block(300)
  await sleep(100)
  assert.doesNotMatch(lines[0], / (sync|running)=/)
})
