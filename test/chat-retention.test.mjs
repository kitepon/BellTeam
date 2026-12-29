import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createChatRetention } from '../src/chat-retention.mjs'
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
  assert.deepEqual(await chat.list({ before }), [{ item_id: 'bot-d.2026-01-01' }, { item_id: 'bot-d.2026-01-02' }])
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
  assert.equal(await chat.remove('bot-d.2026-01-01', { proof: { hash: 'other' } }), 'changed')
  for (const { item_id } of await chat.list({ before: new Date(Date.UTC(2026, 5, 1)) })) assert.equal(await chat.remove(item_id), 'removed')
  const again = new MachineStream({ root, bots })
  await again.initialize()
  assert.deepEqual([again.cursor('bot-d').cursor, again.state.get('bot-d').seq, ms.cursor('bot-d').cursor], ['c61', 61, 'c61'])
})

test('the daily run deletes past days through the port', async t => {
  const { root, ms, chat } = await setup(t)
  await savePolicy(root, DEFAULT_POLICY) // the run is held until a policy is saved (data-retention.md)
  const result = await createRetention({ root, owners: [chat], now: () => Date.UTC(2026, 3, 2, 12) }).run() // 90 days before is 2026-01-02 12:00
  assert.deepEqual([result.removed, result.failed, result.blocked], [1, [], null])
  assert.equal((await walk(ms)).includes('day 1 turn 0'), false)
})
