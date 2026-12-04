import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CONVERSATION_STATE_COMPATIBILITY as compatibility, assertConversationStateCompatibility } from '../src/conversation/state-compatibility.mjs'
import { ConversationStore } from '../src/conversation-store.mjs'
import { RoomTimeline } from '../src/room-timeline.mjs'
import { MessageAssets } from '../src/message-assets.mjs'
import { SelfTurns } from '../src/self-turns.mjs'

const fixture = JSON.parse(await readFile(new URL('./fixtures/conversation-reader-v1.json', import.meta.url), 'utf8'))
const line = value => JSON.stringify(value) + '\n'
// room-v2: the unified room log row (the member's row, room-unique id, member identity)
const roomRow = { schema: 'bellteam.room-timeline.v1', item: { id: 'bot-a:message-a', kind: 'message', direction: 'incoming', at: '2026-11-03T00:00:00.000Z', message: '部屋の履歴', botId: 'bot-a', bot: { id: 'bot-a', name: 'A' }, optional_future: { keep: true } } }
async function file(t) {
  const root = await mkdtemp(join(tmpdir(), 'conversation-reader-contract-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, path: join(root, 'messages.jsonl') }
}

test('state compatibility is exact seven keys, ordered arrays, and immutable exports', () => {
  assert.equal(Object.keys(compatibility).length, 7)
  assertConversationStateCompatibility(structuredClone(compatibility))
  for (const value of [null, {}, { ...compatibility, extra: true }, { ...compatibility, readerContract: 'unknown' },
    { ...compatibility, imageMimeTypes: [...compatibility.imageMimeTypes].reverse() },
    { ...compatibility, directRecordSchemas: compatibility.directRecordSchemas.slice(1) }])
    assert.throws(() => assertConversationStateCompatibility(value), { code: 'CONVERSATION_STATE_INCOMPATIBLE' })
  const missing = structuredClone(compatibility); delete missing.roomSchema
  assert.throws(() => assertConversationStateCompatibility(missing), { code: 'CONVERSATION_STATE_INCOMPATIBLE' })
  assert.throws(() => compatibility.imageMimeTypes.push('image/unknown'), TypeError)
})

test('direct reader preserves optional fields and accepted/unknown status without changing the disk', async t => {
  const { path } = await file(t), content = line(fixture.direct) + line(fixture.interim) + line(fixture.status)
  await writeFile(path, content)
  const store = new ConversationStore({ logPath: path })
  const [record] = await store.records()
  assert.deepEqual(record.optional_future, { keep: true })
  assert.equal(record.delivery, 'failed')
  const timeline = await store.timeline('bot-a')
  assert.deepEqual(timeline.find(item => item.id === 'delivery-a').deliveryTracking,
    { schema: 'bellteam.delivery-tracking.v1', admission: 'accepted', completion: 'unknown' })
  assert.equal(timeline.find(item => item.id === 'word-a').message, '途中')
  assert.equal(await readFile(path, 'utf8'), content)
})

test('direct reader previews complete JSON without newline exactly once; the room log waits for the newline', async t => {
  const { path } = await file(t)
  await writeFile(path, JSON.stringify(fixture.direct))
  const store = new ConversationStore({ logPath: path })
  assert.equal((await store.records()).length, 1)
  await appendFile(path, '\n')
  assert.equal((await store.records()).length, 1)
  const room = await file(t)
  await writeFile(room.path, JSON.stringify(roomRow))
  const timeline = new RoomTimeline(room.path)
  assert.deepEqual(await timeline.messages(), [])
  await appendFile(room.path, '\n')
  assert.deepEqual((await timeline.messages()).map(item => [item.id, item.optional_future]), [['bot-a:message-a', { keep: true }]])
})

test('an incomplete tail is held by direct and by the room log, never repaired', async t => {
  for (const room of [false, true]) {
    const { path } = await file(t), content = line(room ? roomRow : fixture.direct) + '{"schema":'
    await writeFile(path, content)
    if (room) assert.equal((await new RoomTimeline(path).messages()).length, 1)
    else assert.equal((await new ConversationStore({ logPath: path }).records()).length, 1)
    assert.equal(await readFile(path, 'utf8'), content)
  }
})

test('an unknown schema: direct quarantines the row with a diagnostic, the room log rejects', async t => {
  const { path } = await file(t), found = []
  await writeFile(path, line(fixture.unknownRoom))
  assert.deepEqual(await new ConversationStore({ logPath: path, onCorruption: found.push.bind(found) }).entries(), [])
  assert.deepEqual(found.map(({ code, line, reason }) => ({ code, line, reason })), [{ code: 'MESSAGE_LOG_INVALID', line: 1, reason: 'schema' }])
  await assert.rejects(new RoomTimeline(path).messages(), /ROOM_TIMELINE_INVALID/u)
})

test('an invalid complete line: direct keeps its valid neighbours and reports once, the room log keeps its snapshot and rejects', async t => {
  const direct = await file(t), found = []
  await writeFile(direct.path, line(fixture.direct))
  const store = new ConversationStore({ logPath: direct.path, onCorruption: found.push.bind(found) })
  assert.equal((await store.records()).length, 1)
  await appendFile(direct.path, line({ ...fixture.direct, delivery_id: 'second' }) + 'null\n')
  assert.equal((await store.records()).length, 2)
  assert.equal((await store.records()).length, 2)
  assert.deepEqual(found.map(({ line, reason }) => ({ line, reason })), [{ line: 3, reason: 'schema' }])

  const room = await file(t), initial = line(roomRow)
  await writeFile(room.path, initial)
  const timeline = new RoomTimeline(room.path)
  assert.equal((await timeline.messages()).length, 1)
  await appendFile(room.path, line({ ...roomRow, item: { ...roomRow.item, id: 'second' } }) + 'null\n')
  await assert.rejects(timeline.messages())
  assert.equal(timeline.state.offset, Buffer.byteLength(initial))
  await assert.rejects(timeline.messages())
})

test('missing histories remain empty and an existing self-turn cursor is read without observer calls', async t => {
  const { root, path } = await file(t)
  assert.deepEqual(await new ConversationStore({ logPath: path }).records(), [])
  assert.deepEqual(await new RoomTimeline(path).messages(), [])
  const statePath = join(root, 'self-turns.json'), content = line(fixture.selfTurns)
  await writeFile(statePath, content)
  const forbidden = () => assert.fail('reader fixture must not issue external work')
  const turns = new SelfTurns({ bots: new Map(), statePath, appendAnswer: forbidden, read: forbidden, changed: forbidden })
  await turns.initialize()
  assert.deepEqual(turns.state, fixture.selfTurns.bots)
  assert.equal(await readFile(statePath, 'utf8'), content)
})

test('all declared image signatures keep wx/0600 read behavior and symlink refusal', async t => {
  const { root } = await file(t), assets = new MessageAssets({ root })
  for (const [mime, hex] of Object.entries(fixture.imageSignatures)) {
    const bytes = Buffer.from(hex, 'hex'), saved = await assets.save({ owner: 'user', id: mime.split('/')[1], image: { data: bytes.toString('base64') } })
    assert.equal(saved.mime, mime)
    assert.equal((await stat(join(assets.directory('user'), saved.file))).mode & 0o777, 0o600)
    const opened = await assets.open('user', saved.file), chunks = []
    for await (const chunk of opened.stream) chunks.push(chunk)
    assert.deepEqual(Buffer.concat(chunks), bytes)
    await assert.rejects(assets.save({ owner: 'user', id: mime.split('/')[1], image: { data: bytes.toString('base64') } }), /IMAGE_ASSET_DUPLICATE/u)
  }
  await symlink(join(root, 'owner/messages/assets/png.png'), join(root, 'owner/messages/assets/link.png'))
  await assert.rejects(assets.open('user', 'link.png'), /IMAGE_ASSET_INVALID/u)
})
