import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createChatRetention } from '../src/chat-retention.mjs'
import { MachineStream } from '../src/machine-stream.mjs'
import { appendRoomEntries, roomEntry, RoomTimeline } from '../src/room-timeline.mjs'

const bot = { id: 'bot-d', name: 'D' }
const row = id => roomEntry(bot, { id, kind: 'message', direction: 'incoming', at: '2026-01-01T00:00:00.000Z', message: id })
const text = id => JSON.stringify(row(id)) + '\n'
const zeros = '\0'.repeat(40)
async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'bad-line-')); t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'rooms/room-1'), { recursive: true })
  return { root, log: join(root, 'rooms/room-1/timeline.jsonl') }
}
const ids = async timeline => (await timeline.messages()).map(item => item.id.split(':')[1]).sort()

test('a room log skips and reports bad ranges, keeps the row joined to zeros, and a checkpoint covers them', async t => {
  const { log } = await directory(t), found = [], printed = []
  t.mock.method(console, 'error', line => printed.push(line))
  await writeFile(log, text('a') + zeros + text('b') + '{"schema":"bellteam.ro' + text('c') + zeros + '\n' + text('d'))
  const options = { onCorruption: value => found.push(value), checkpointMinBytes: 1, checkpointStepBytes: 1 }
  const first = new RoomTimeline(log, options)
  assert.deepEqual(await ids(first), ['a', 'b', 'c', 'd'])
  await first.reporting; await first.saving
  assert.deepEqual(found.map(({ line, length, reason }) => [line, length, reason]), [[2, 40, 'nul'], [3, 22, 'syntax'], [4, 40, 'nul']])
  assert.equal(found[0].offset, Buffer.byteLength(text('a')))
  assert.equal(printed[0], `BellTeam room log invalid: room=room-1 offset=${found[0].offset} length=40 reason=nul`)
  // after a restart the checkpoint covers them: not read again, not reported again
  const again = new RoomTimeline(log, options)
  assert.deepEqual(await ids(again), ['a', 'b', 'c', 'd'])
  assert.equal(again.reporting, null)
})

test('a writer never joins a row to a crash fragment', async t => {
  const { log } = await directory(t)
  await writeFile(log, text('a') + zeros)
  await appendRoomEntries(log, [row('b')])
  assert.equal(await readFile(log, 'utf8'), text('a') + zeros + '\n' + text('b'))
})

test('machine stream reads and retention see records and room rows already joined to zeros', async t => {
  const { root, log } = await directory(t)
  let now = Date.UTC(2026, 0, 1), cursor = null, n = 0
  const rows = []
  const open = async () => { const ms = new MachineStream({ root, bots: new Map([[bot.id, bot]]), now: () => new Date(now++).toISOString(), onRows: (_, changed) => rows.push(...changed) }); await ms.initialize(); return ms }
  const send = async (ms, words) => {
    const after = `c${++n}`
    await ms.ingest({ botId: bot.id, session: 's', launch_id: 'L', cursor_from: cursor, cursor_after: after, lines: [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: words }] } })], state: { state: 'busy', pending: [] } })
    cursor = after
  }
  let ms = await open()
  for (const words of ['one', 'two']) await send(ms, words)
  now = Date.UTC(2026, 0, 2)
  await send(ms, 'next day')
  await new Promise(done => setImmediate(done))
  const path = ms.path(bot.id), lines = (await readFile(path, 'utf8')).split('\n')
  lines[1] = zeros + lines[1]
  await writeFile(path, lines.join('\n'))
  await writeFile(log, rows.map((item, i) => (i === 1 ? zeros : '') + JSON.stringify(roomEntry(bot, item)) + '\n').join(''))
  ms = await open()
  assert.equal(JSON.parse((await ms.line(bot.id, 2)).line).message.content[0].text, 'two')
  const chat = createChatRetention({ root, machineStream: ms })
  const source = await chat.export('bot-d.2026-01-01')
  const chunks = []; for await (const chunk of source.stream) chunks.push(chunk)
  const exported = Buffer.concat(chunks)
  assert.equal(exported.includes(0), false)
  assert.equal(exported.toString().trim().split('\n').map(JSON.parse).filter(value => value.room).length, 2)
  assert.equal(await chat.remove('bot-d.2026-01-01', { proof: source.proof }), 'removed')
  assert.deepEqual((await new RoomTimeline(log).messages()).map(item => item.message), ['next day'])
  assert.doesNotMatch(await readFile(path, 'utf8'), /"one"|"two"/u)
})
