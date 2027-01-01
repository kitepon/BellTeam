import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConversationStore } from '../src/conversation-store.mjs'
import { DurableMessageReceipts } from '../src/durable-message-receipts.mjs'
import { roomSendMark } from '../src/room-messenger.mjs'
import { RoomTimeline, appendRoomEntries, roomEntry, roomRefusedEntry } from '../src/room-timeline.mjs'
import { newestPage, roomRowPeer, timelinePage } from '../src/timeline-index.mjs'

const at = n => new Date(Date.UTC(2026, 11, 31, 0, 0, n)).toISOString()
const bots = { a: { id: 'bot-a', name: 'A' }, b: { id: 'bot-b', name: 'B' } }
const sent = (bot, delivery, n, extra = {}) => roomEntry(bots[bot], { id: 'd-' + bot, kind: 'message', direction: 'outgoing', at: at(n), message: 'hi', delivery, room_send: 's1', ...extra })
const alone = (id, n) => roomEntry(bots.a, { id, kind: 'message', direction: 'outgoing', at: at(n), message: id, delivery: 'delivered' })
const clone = { to_seat: { kind: 'clone', clone_id: '0123456789ab', number: 2 } }

async function inRoom(t) {
  const dir = await mkdtemp(join(tmpdir(), 'room-send-'))
  const log = join(dir, 'timeline.jsonl'), opened = []
  t.after(async () => { for (const timeline of opened) { await timeline.queue; await timeline.saving } await rm(dir, { recursive: true, force: true }) })
  const open = () => { const timeline = new RoomTimeline(log, { checkpointMinBytes: 1, checkpointStepBytes: 1 }); opened.push(timeline); return timeline }
  return { log, open, add: (...entries) => appendRoomEntries(log, entries) }
}

test('one send is one row with the first recipient id, and later states and refusals never move it', async t => {
  const room = await inRoom(t), timeline = room.open()
  await room.add(alone('old', 0), sent('a', 'queued', 1))
  assert.equal((await timeline.messages())[1].deliveries, undefined, 'one saved row so far is drawn as it is')
  await room.add(sent('b', 'queued', 2, clone), alone('after', 3))
  await timeline.snapshot()
  await room.add(sent('a', 'delivered', 1), sent('b', 'dispatching', 2, clone))
  let items = await timeline.messages()
  assert.deepEqual(items.map(item => item.id), ['bot-a:old', 'bot-a:d-a', 'bot-a:after'])
  assert.equal(items[1].delivery, 'dispatching', 'never delivered while one recipient is open')
  assert.equal(items[1].bot.name, 'A、B（分身2）')
  assert.deepEqual(items[1].deliveries[1], { target: 'bot-b#0123456789ab', name: 'B', delivery: 'dispatching', ...clone })
  assert.equal(items[1].to_seat, undefined)

  await room.add(roomRefusedEntry({ send: 's1', at: at(4), refused: [{ target: 'bot-c#abcdefabcdef', name: 'C', code: 'BOT_NOT_FOUND' }] }))
  items = await timeline.messages()
  assert.equal(items.length, 3)
  assert.equal(items[1].delivery, 'failed')
  assert.deepEqual(items[1].deliveries[2], { target: 'bot-c#abcdefabcdef', name: 'C', delivery: 'failed', delivery_error: { code: 'BOT_NOT_FOUND' }, to_seat: { kind: 'clone', clone_id: 'abcdefabcdef' } })

  // A page never splits the send, and the peer filter keeps it as the Owner's.
  const index = await timeline.view()
  const page = timelinePage([index], new URL('http://x/?limit=1&before=bot-a:after'))
  assert.deepEqual(page.items.map(item => [item.id, item.deliveries.length]), [['bot-a:d-a', 3]])
  assert.equal(newestPage(index, { peer: 'user' }, roomRowPeer).items.length, 3)

  // The checkpoint restores the same rows a full read gives.
  await timeline.saving
  const restored = room.open()
  assert.deepEqual(await restored.messages(), items)
  assert.equal(restored.state.source.value, 'restored')
})

test('accepted-completion-unknown is the overall tracking only when every failure has it', async t => {
  const room = await inRoom(t), deliveryTracking = { schema: 'bellteam.delivery-tracking.v1', admission: 'accepted', completion: 'unknown' }
  await room.add(sent('a', 'failed', 1, { deliveryTracking }), sent('b', 'delivered', 2))
  const [row] = await room.open().messages()
  assert.deepEqual([row.delivery, row.deliveryTracking], ['failed', deliveryTracking])
})

test('the mark is made for two or more recipients and saved on the durable row only for an Owner post to a Bot', async t => {
  assert.equal(roomSendMark({ recipients: ['bot-a'] }), undefined)
  const roomSend = roomSendMark({ recipients: ['bot-a', 'bot-b'] })
  const root = await mkdtemp(join(tmpdir(), 'room-send-receipt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const saved = []
  const receipts = new DurableMessageReceipts({ root, bots: new Map(Object.values(bots).map(bot => [bot.id, bot])), deliveryId: () => 'delivery-1',
    onMessage: record => saved.push(record), admitWork: () => {}, dispatch: async () => ({ delivery: 'running' }) })
  await receipts.enqueueUserTurn({ target: 'bot-a', message: 'hi', roomSend })
  assert.equal(saved[0].room_send, roomSend)
  assert.equal((await new ConversationStore({ logPath: receipts.logPath }).rowsOf(saved[0]))[0].item.room_send, roomSend)
  await assert.rejects(receipts.receive({ from: 'bot-a', target: 'bot-b', message: 'no', roomSend }), /MESSAGE_INPUT_INVALID/u)
})
