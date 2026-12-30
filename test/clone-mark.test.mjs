import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ConversationStore } from '../src/conversation-store.mjs'
import { validateDirectLogRecord } from '../src/direct-log-record.mjs'
import { composeOrigin, roomForwardSource } from '../src/origin-reference.mjs'
import { snapshotReply } from '../src/reply-reference.mjs'
import { appendRoomEntries, roomEntry, RoomTimeline } from '../src/room-timeline.mjs'

const at = '2026-12-30T00:00:00.000Z'
const who = id => ({ id, name: id, position: '', role: '' })
const seat = { kind: 'clone', clone_id: 'aaaaaaaaaaaa', number: 2 }
const row = (delivery_id, from, target, extra = {}) => ({ schema: 'bellteam.direct-message.v1', delivery_id, at, from, target,
  from_identity: who(from), target_identity: who(target), message: 'hi', image: false, delivery: 'delivered', ...extra })

test('a reply quote and a forward of a clone row keep the clone mark; other rows do not', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clone-mark-')); t.after(() => rm(root, { recursive: true, force: true }))
  const log = join(root, 'direct.jsonl')
  await writeFile(log, [
    row('to-owner', 'bot-a', 'user', { from_seat: seat }),
    row('peer', 'bot-a', 'bot-b', { from_seat: seat }),
    row('main', 'bot-a', 'user'),
    { schema: 'bellteam.interim-word.v1', id: 'turn', at, bot: 'bot-a', group_id: 'g', text: 'words', from_seat: { kind: 'clone', clone_id: seat.clone_id }, from_identity: who('bot-a') },
  ].map(value => JSON.stringify(value) + '\n').join(''))
  const store = new ConversationStore({ logPath: log })
  // [viewed Bot, row id, expected mark]: to the Owner, sent peer, received peer, clone turn row without a number, main row
  for (const [bot, id, clone] of [['bot-a', 'to-owner', { number: 2 }], ['bot-a', 'peer', { number: 2 }], ['bot-b', 'peer', { number: 2 }],
    ['bot-a', 'turn', {}], ['bot-a', 'main', undefined]]) {
    const sources = [await store.forwardSource(bot, id), ...(id === 'peer' ? [] : [await store.quoteSource(bot, id)])]
    for (const source of sources) {
      const { origin } = composeOrigin({ forward: {}, source })
      const reply = snapshotReply(id, source)
      assert.deepEqual([origin.from.clone, reply.sender.clone], [clone, clone], `${bot} ${id}`)
      validateDirectLogRecord(row('new', 'user', 'bot-b', { origin }))
      validateDirectLogRecord(row('new', 'user', 'bot-b', { reply_to: reply }))
      // a forward of a forward keeps the first author's mark
      assert.deepEqual(composeOrigin({ forward: {}, source: { sender: { id: 'user', name: 'u' }, at, text: 'x', origin } }).origin.from.clone, clone)
    }
  }
  const path = join(root, 'timeline.jsonl'), bot = { id: 'bot-a', name: 'A' }
  await appendRoomEntries(path, [roomEntry(bot, { id: 'w', kind: 'message', direction: 'incoming', at, message: 'm', from_seat: seat })])
  const source = roomForwardSource(await new RoomTimeline(path).source('bot-a:w'))
  assert.deepEqual(composeOrigin({ forward: {}, source }).origin.from, { id: 'bot-a', name: 'A', clone: { number: 2 } })
})
