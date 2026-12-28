import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { RoomTimeline, ROOM_TIMELINE_SCHEMA } from '../src/room-timeline.mjs'
import { TimelineIndex } from '../src/timeline-index.mjs'

const at = n => new Date(Date.UTC(2026, 11, 29, 0, 0, n)).toISOString()
const line = (id, n, message = 'm' + n) => JSON.stringify({ schema: ROOM_TIMELINE_SCHEMA,
  item: { id, ...(n === null ? {} : { at: at(n) }), direction: n % 2 ? 'outgoing' : 'incoming', bot: { id: 'bot-a', name: 'A' }, message } }) + '\n'
const rows = (from, to) => Array.from({ length: to - from }, (_, i) => line('r' + (from + i), Math.floor((from + i) / 2))).join('')
const small = { checkpointMinBytes: 1, checkpointStepBytes: 1, chunkBytes: 512 }

// Every timeline of a test: its background save must end before the directory is removed.
const opened = []
const open = (log, options = small) => { const timeline = new RoomTimeline(log, options); opened.push(timeline); return timeline }

async function inRoom(run) {
  const dir = await mkdtemp(join(tmpdir(), 'room-checkpoint-'))
  try { await run(join(dir, 'timeline.jsonl'), join(dir, 'timeline.index.json'), dir) } finally {
    for (const timeline of opened.splice(0)) { await timeline.queue; await timeline.saving }
    await rm(dir, { recursive: true, force: true })
  }
}
async function save(log) { const timeline = open(log); await timeline.snapshot(); await timeline.saving; return timeline }
const full = log => open(log, { checkpointMinBytes: Infinity })
async function observe(timeline) {
  const index = await timeline.view()
  return index.nodes.map(node => [node.id, node.at, node.key.peer, index.value(node)])
}
async function breakRef(index, shift) {
  const value = JSON.parse(await readFile(index, 'utf8'))
  value.refs[4][2] += shift(value)
  await writeFile(index, JSON.stringify(value))
}

test('restore plus tail equals a full read (replaced rows, equal times, a row without at), and leftover tmp files go', () => inRoom(async (log, index, dir) => {
  await writeFile(log, rows(0, 60) + line('noat', null) + line('r3', 1, 'changed before'))
  await writeFile(index + '.99999.tmp', 'left by a killed process')
  await save(log)
  assert.deepEqual((await readdir(dir)).sort(), ['timeline.index.json', 'timeline.jsonl'])
  await appendFile(log, line('r5', 2, 'changed after') + line('r7', 90, 'moved') + rows(60, 70))
  const restored = open(log)
  assert.deepEqual(await observe(restored), await observe(full(log)))
  assert.equal(restored.state.restored, true)
}))

test('a row replaced while the save runs is read again from the tail', () => inRoom(async log => {
  await writeFile(log, rows(0, 40))
  const writer = open(log)
  await writer.snapshot()
  await appendFile(log, line('r2', 1, 'during'))
  await writer.snapshot(); await writer.saving
  assert.deepEqual(await observe(open(log)), await observe(full(log)))
}))

test('a wrong restored ref costs one failed call, then the file is gone', () => inRoom(async (log, index) => {
  await writeFile(log, rows(0, 20))
  await save(log)
  await breakRef(index, () => -7)
  const timeline = full(log)
  await assert.rejects(timeline.source('r4'), /ROOM_TIMELINE_INVALID/)
  assert.equal((await timeline.source('r4')).message, 'm2')
  await assert.rejects(readFile(index), { code: 'ENOENT' })
}))

test('a draw failure while an append is being read leaves that read intact', () => inRoom(async (log, index) => {
  await writeFile(log, rows(0, 20))
  await save(log)
  await breakRef(index, () => 7)
  const timeline = full(log)
  const view = await timeline.view()
  await appendFile(log, rows(20, 40))
  const reading = timeline.snapshot()
  assert.throws(() => view.get(timeline.state.keys.get('r4')), /ROOM_TIMELINE_INVALID/)
  await reading
  assert.deepEqual(await observe(timeline), await observe(full(log)))
}))

test('a checkpoint ref the log no longer holds means a full read', () => inRoom(async (log, index) => {
  await writeFile(log, rows(0, 20))
  await save(log)
  await breakRef(index, value => value.offset)
  assert.deepEqual(await observe(open(log)), await observe(full(log)))
}))

test('one setMany per read; rows before a bad line in a later piece stay indexed', () => inRoom(async log => {
  await writeFile(log, rows(0, 60))
  const timeline = open(log, { checkpointMinBytes: Infinity, chunkBytes: 512 })
  const setMany = TimelineIndex.prototype.setMany
  let calls = 0
  TimelineIndex.prototype.setMany = function (entries) { calls++; return setMany.call(this, entries) }
  try { assert.equal((await timeline.view()).length, 60) } finally { TimelineIndex.prototype.setMany = setMany }
  assert.equal(calls, 1)
  await appendFile(log, rows(60, 100) + '{broken\n')
  await assert.rejects(timeline.snapshot())
  const count = timeline.state.index.length
  assert.ok(count > 60)
  assert.ok(timeline.state.index.indexOfId('r' + (count - 1)) >= 0)
}))
