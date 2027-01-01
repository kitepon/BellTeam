import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createChatRetention } from '../src/chat-retention.mjs'
import { ConversationStore } from '../src/conversation-store.mjs'
import { MachineStream } from '../src/machine-stream.mjs'
import { DEFAULT_POLICY, savePolicy } from '../src/retention/policy.mjs'
import { createRetention } from '../src/retention/run.mjs'
import { RoomTimeline, roomEntry } from '../src/room-timeline.mjs'
import { TimelineIndex, timelinePage } from '../src/timeline-index.mjs'

const bots = new Map([['bot-d', { id: 'bot-d', name: 'D' }]])
const J = value => JSON.stringify(value)
const words = text => J({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
const Q = [{ question: 'Which?', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }]
const ask = J({ type: 'control_request', request_id: 'q1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: Q } } })

// Three days of 20 turns each; the first day also opens a question that nobody answers. 61 records.
async function setup(t, window = 6) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-chat-retention-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'rooms/room-1'), { recursive: true })
  let now = 0, cursor = null, n = 0
  const rows = []
  const ms = new MachineStream({ root, bots, window, now: () => new Date(now++).toISOString(), onRows: (botId, changed) => rows.push(...changed) })
  await ms.initialize()
  const send = async lines => {
    const after = `c${++n}`
    await ms.ingest({ botId: 'bot-d', session: 's', launch_id: 'L', cursor_from: cursor, cursor_after: after, lines, state: { state: 'busy', pending: [{ request_id: 'q1' }] } })
    cursor = after
  }
  for (const day of [1, 2, 3]) {
    now = Date.UTC(2026, 0, day)
    if (day === 1) await send([ask])
    for (let turn = 0; turn < 20; turn++) await send([words(`day ${day} turn ${turn}`)])
  }
  await new Promise(done => setImmediate(done))
  const room = join(root, 'rooms/room-1/timeline.jsonl')
  await writeFile(room, rows.map(item => J(roomEntry(bots.get('bot-d'), item)) + '\n').join(''))
  return { root, ms, room, send, chat: createChatRetention({ root, machineStream: ms }) }
}

async function walk(ms, limit = 7) {
  const items = []
  let url = new URL(`http://x/?limit=${limit}`)
  for (;;) {
    const query = Object.fromEntries(['limit', 'before'].map(key => [key, url.searchParams.get(key)]))
    const { rows, skipped } = await ms.page('bot-d', { ...query, hint: url.searchParams.get('before_at') })
    const page = timelinePage([new TimelineIndex(rows)], url, skipped)
    items.unshift(...page.items)
    if (!page.has_more || !page.items.length) return items.map(item => item.message)
    url = new URL(`http://x/?limit=${limit}&before=${page.items[0].id}&before_at=${encodeURIComponent(page.items[0].at)}`)
  }
}

const drain = async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return Buffer.concat(chunks).toString() }

for (const window of [6, 1e9]) test(`paging after a removal starts at the first record left (window ${window})`, async t => {
  const { root, ms, room, send, chat } = await setup(t, window)
  const before = new Date(Date.UTC(2026, 0, 3, 12))
  assert.deepEqual(await chat.list({ before }), [{ item_id: '2026-01-01' }, { item_id: '2026-01-02' }])
  for (const { item_id } of await chat.list({ before })) {
    const source = await chat.export(item_id)
    assert.ok((await drain(source.stream)).includes('"room":"room-1"'))
    assert.equal(await chat.remove(item_id, { proof: source.proof }), 'removed')
    assert.equal(await chat.remove(item_id), 'gone')
  }
  assert.deepEqual(await chat.list({ before }), [])
  const left = await walk(ms)
  assert.deepEqual([left.length, left[0], left[1], left.at(-1)], [21, 'AskUserQuestion: Which?', 'day 3 turn 0', 'day 3 turn 19']) // the pending card stays
  assert.equal(ms.get('q1').status, 'pending')
  assert.deepEqual((await new RoomTimeline(room).messages()).map(item => item.message), left)
  await send([words('after')])
  const again = new MachineStream({ root, bots, window })
  await again.initialize()
  assert.deepEqual(await walk(again), [...left, 'after'])
  assert.equal(again.cursor('bot-d').cursor, 'c62')
  assert.equal((await readFile(ms.path('bot-d'), 'utf8')).trim().split('\n').map(JSON.parse).at(-1).seq, 62)
})

test('an idle Bot keeps its last record and cursor; a source that changed is not removed', async t => {
  const { root, ms, chat } = await setup(t)
  assert.equal(await chat.remove('2026-01-01', { proof: { hash: 'other' } }), 'changed')
  for (const { item_id } of await chat.list({ before: new Date(Date.UTC(2026, 5, 1)) })) assert.equal(await chat.remove(item_id), 'removed')
  const again = new MachineStream({ root, bots })
  await again.initialize()
  assert.deepEqual([again.cursor('bot-d').cursor, again.state.get('bot-d').seq, ms.cursor('bot-d').cursor], ['c61', 61, 'c61'])
})

// The answer execution saves from a machine seat's turn: kept forever, not drawn while its stream row is drawn.
const saved = (id, at, message) => J({ schema: 'bellteam.direct-message.v1', delivery_id: id, at, from: 'bot-d', target: 'user', message, image: false, delivery: 'delivered', stream: true })
const ownerRow = (id, at) => J({ schema: 'bellteam.direct-message.v1', delivery_id: id, at, from: 'user', target: 'bot-d', message: 'q ' + id, image: false, delivery: 'delivered' })
async function answers(root) {
  await mkdir(join(root, 'logs'), { recursive: true })
  const logPath = join(root, 'logs/direct-messages.jsonl')
  await writeFile(logPath, [ownerRow('u1', '2026-01-01T00:00:00.100Z'), saved('a1', '2026-01-01T00:00:00.500Z', 'day 1 turn 19'),
    ownerRow('u3', '2026-01-03T00:00:00.100Z'), saved('a3', '2026-01-03T00:00:00.500Z', 'day 3 turn 19')].join('\n') + '\n')
  return logPath
}
const messages = async store => (await store.timeline('bot-d')).map(item => item.message)

test('a saved answer is drawn once its stream row has moved away', async t => {
  const { root, chat } = await setup(t)
  const logPath = await answers(root), store = new ConversationStore({ logPath })
  assert.deepEqual(await messages(store), ['q u1', 'q u3'])
  for (const { item_id } of await chat.list({ before: new Date(Date.UTC(2026, 0, 2, 12)) })) assert.equal(await chat.remove(item_id), 'removed')
  const drawn = ['q u1', 'day 1 turn 19', 'q u3']
  assert.deepEqual(await messages(store), drawn)
  assert.deepEqual((await store.timelineView('bot-d', 'main')).snapshot().map(item => item.message), drawn)
  // Across page borders, and after a restart.
  const again = await new ConversationStore({ logPath }).timelineView('bot-d'), url = new URL('http://x/?limit=2')
  const newest = timelinePage([again], url)
  url.searchParams.set('before', newest.items[0].id)
  assert.deepEqual([...timelinePage([again], url).items, ...newest.items].map(item => item.message), drawn)
  // The rooms that held the day's rows show it once, in its place, and a second removal adds nothing.
  const inRoom = (await new RoomTimeline(join(root, 'rooms/room-1/timeline.jsonl')).messages()).map(item => item.message)
  assert.deepEqual([inRoom[0], inRoom[1], inRoom.filter(text => text === 'day 1 turn 19').length], ['AskUserQuestion: Which?', 'day 1 turn 19', 1])
  assert.equal(await chat.remove('2026-01-01'), 'gone')
  assert.deepEqual(await messages(new ConversationStore({ logPath })), drawn)
})

test('an answer saved across midnight from its row, or whose row is kept, is drawn once', async t => {
  const { root, ms, chat, send } = await setup(t)
  const logPath = await answers(root)
  // Saved just before the day turns, its words row comes just after; and the newest row of an idle Bot is kept.
  await writeFile(logPath, [saved('a2', '2026-01-02T23:59:59.000Z', 'day 3 turn 0'), saved('a3', '2026-01-03T00:00:00.500Z', 'day 3 turn 19')].join('\n') + '\n')
  const store = new ConversationStore({ logPath })
  const remove = async day => assert.equal(await chat.remove(`2026-01-0${day}`), 'removed')
  await remove(1); await remove(2)
  assert.deepEqual(await messages(store), [])
  await remove(3)
  assert.equal(ms.timelineView({ botId: 'bot-d' }).snapshot().at(-1).message, 'day 3 turn 19')
  assert.deepEqual(await messages(store), ['day 3 turn 0'])
})

test('the daily run deletes past days through the port', async t => {
  const { root, ms, chat } = await setup(t)
  await savePolicy(root, DEFAULT_POLICY) // the run is held until a policy is saved (data-retention.md)
  const result = await createRetention({ root, owners: [chat], now: () => Date.UTC(2026, 3, 2, 12) }).run() // 90 days before is 2026-01-02 12:00
  assert.deepEqual([result.removed, result.failed, result.blocked], [1, [], null])
  assert.equal((await walk(ms)).includes('day 1 turn 0'), false)
})

const rchar = async () => Number(/rchar: (\d+)/.exec(await readFile('/proc/self/io', 'utf8'))[1])

test('one item is a day of every Bot, and a room log without its rows is read once per run', async t => {
  const { root, ms, chat, room } = await setup(t)
  bots.set('bot-e', { id: 'bot-e', name: 'E' }); t.after(() => bots.delete('bot-e'))
  await writeFile(ms.path('bot-e'), [1, 2].map(seq => J({ seq, type: 'line', at: `2026-01-0${seq}T01:00:00.000Z`, harness: 'claude', line: words(`e${seq}`) })).join('\n') + '\n')
  await ms.initialize()
  const row = (seq, text) => J(roomEntry({ id: 'bot-e', name: 'E' }, { id: `me-${seq}-0`, at: '2026-01-01T01:00:00.000Z', message: text })) + '\n'
  const other = join(root, 'rooms/room-2/timeline.jsonl'), filler = row(0, 'x'.repeat(2000)).replaceAll('bot-e', 'bot-z')
  await mkdir(join(root, 'rooms/room-2'), { recursive: true })
  await writeFile(other, filler.repeat(10000)) // about 20 MB of rows that are no part of any item
  const before = new Date(Date.UTC(2026, 0, 2, 12))
  assert.deepEqual(await chat.list({ before }), [{ item_id: '2026-01-01' }])
  await writeFile(room, (await readFile(room, 'utf8')) + row(1, 'appended after the list'))
  const start = await rchar()
  const source = await chat.export('2026-01-01')
  let copy = ''
  for await (const piece of source.stream) copy += piece
  assert.equal(await chat.remove('2026-01-01', { proof: source.proof }), 'removed')
  assert.ok(await rchar() - start < filler.length * 5000, 'the other room log was read again')
  for (const wanted of ['{"bot":"bot-d"}', '{"bot":"bot-e"}', 'appended after the list']) assert.ok(copy.includes(wanted), wanted)
  assert.equal((await readFile(room, 'utf8')).includes('appended after the list'), false)
  assert.equal((await readFile(other, 'utf8')).length, filler.length * 10000)
})
