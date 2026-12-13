import assert from 'node:assert/strict'
import { access, appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { RoomRegistry } from '../src/room-registry.mjs'
import { RoomTimeline, ROOM_TIMELINE_SCHEMA, roomEntry } from '../src/room-timeline.mjs'

test('ルーム設定と予定をルーム別ファイルへ保存し、退室した代表を未設定にする', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-rooms-'))
  const bots = new Map([['bot-a', { id: 'bot-a' }], ['bot-b', { id: 'bot-b' }]])
  const rooms = new RoomRegistry({
    roomsRoot: join(root, 'rooms'), bots,
    roomId: () => 'room-work', id: () => 'schedule-1',
    now: () => new Date('2026-08-31T00:00:00.000Z'),
  })
  await rooms.initialize()

  const room = await rooms.create({
    name: '開発室', purpose: '仕事を共有する', memberIds: ['bot-a', 'bot-b'],
  })
  assert.equal(room.id, 'room-work')
  const schedule = await rooms.setSchedule(room.id, {
    kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Tokyo', prompt: '朝会', targets: ['bot-b'],
  })
  assert.deepEqual(schedule.targets, ['bot-b'])

  const updated = await rooms.update(room.id, { memberIds: ['bot-b'] })
  assert.equal(Object.hasOwn(updated, 'representativeId'), false)
  const persisted = JSON.parse(await readFile(join(root, 'rooms/room-work/room.json'), 'utf8'))
  assert.equal(persisted.schema, 'bellteam.room.v1')
  assert.equal(JSON.parse(await readFile(join(root, 'rooms/room-work/schedule.json'), 'utf8')).schedules.length, 1)
})

test('廃止した代表Botの項目は、古いクライアントが送っても、古いroom.jsonに残っていても無視される', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-rooms-legacy-'))
  const bots = new Map([['bot-a', { id: 'bot-a' }], ['bot-b', { id: 'bot-b' }]])
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, roomId: () => 'room-work' })
  await rooms.initialize()
  const created = await rooms.create({ name: '部屋', purpose: '', representativeId: 'bot-b', memberIds: ['bot-a'] })
  assert.equal(Object.hasOwn(created, 'representativeId'), false)
  assert.equal(Object.hasOwn(await rooms.update('room-work', { representativeId: 'bot-a', purpose: 'x' }), 'representativeId'), false)
  const path = join(root, 'rooms/room-work/room.json'), definition = JSON.parse(await readFile(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...definition, representativeId: 'bot-b' }))
  const reread = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots })
  await reread.initialize()
  assert.equal(Object.hasOwn(reread.get('room-work'), 'representativeId'), false)
})

test('削除するBotをルームのメンバー・予定宛先から外す', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-rooms-remove-bot-'))
  const bots = new Map([['bot-a', { id: 'bot-a' }], ['bot-b', { id: 'bot-b' }]])
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, roomId: () => 'room-work' })
  await rooms.initialize()
  await rooms.create({ name: '開発室', purpose: '', memberIds: ['bot-a', 'bot-b'] })
  await rooms.setSchedule('room-work', { kind: 'cron', expression: '0 9 * * *', prompt: '朝会', targets: ['bot-b'] })

  await rooms.removeBot('bot-b')

  assert.deepEqual(rooms.get('room-work').memberIds, ['bot-a'])
  assert.deepEqual((await rooms.listSchedules('room-work'))[0].targets, [])
})

test('統合ログ: 追記した行を一つのログから読み、同じ行IDの後の追記が前の行を置き換える', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-room-timeline-'))
  const bot = { id: 'bot-a', name: 'A' }
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots: new Map([['bot-a', bot]]), roomId: () => 'room-work' })
  await rooms.initialize()
  await rooms.create({ name: '開発室', purpose: '', memberIds: ['bot-a'] })
  const row = { id: 'd1', kind: 'message', direction: 'incoming', at: '2026-12-04T00:00:00.000Z', message: '確認して', delivery: 'running' }
  await rooms.appendEntries('room-work', [roomEntry(bot, row)])
  await rooms.appendEntries('room-work', [roomEntry(bot, { ...row, delivery: 'failed' }), roomEntry(bot, { ...row, id: 'd2', at: '2026-12-04T00:00:01.000Z', message: '次' })])
  const messages = await rooms.messages('room-work')
  assert.deepEqual(messages.map(item => [item.id, item.botId, item.delivery ?? null]), [['bot-a:d1', 'bot-a', 'failed'], ['bot-a:d2', 'bot-a', 'running']])
  assert.deepEqual(messages[0].bot, { id: 'bot-a', name: 'A' })
  // forward.md / reply.md read the same rows.
  assert.deepEqual(await rooms.quoteSource('room-work', 'bot-a:d2'), { sender: { id: 'bot-a', name: 'A' }, at: '2026-12-04T00:00:01.000Z', text: '次', image: false })
  assert.equal(await rooms.quoteSource('room-work', 'none'), null)
})

test('既定の宛先は手動で決め、未設定なら最初のメンバー、外れたら最初の残りのメンバーへ戻る', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-room-default-'))
  const bots = new Map([['bot-a', { id: 'bot-a' }], ['bot-b', { id: 'bot-b' }], ['bot-c', { id: 'bot-c' }]])
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, roomId: () => 'room-work' })
  await rooms.initialize()
  assert.equal((await rooms.create({ name: '開発室', memberIds: ['bot-b', 'bot-c'] })).defaultBotId, 'bot-b')
  assert.equal((await rooms.update('room-work', { defaultBotId: 'bot-c' })).defaultBotId, 'bot-c')
  await assert.rejects(rooms.update('room-work', { defaultBotId: 'bot-a' }), /ROOM_DEFAULT_BOT_INVALID/u)
  assert.equal((await rooms.update('room-work', { memberIds: ['bot-b', 'bot-a'] })).defaultBotId, 'bot-b')
})

test('起動時に旧ルームのmessages.jsonlを捨てる（統合ログは別ファイル）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-room-legacy-'))
  const bots = new Map([['bot-a', { id: 'bot-a' }]])
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, roomId: () => 'room-work' })
  await rooms.initialize()
  await rooms.create({ name: '開発室', memberIds: ['bot-a'] })
  await writeFile(join(root, 'rooms/room-work/messages.jsonl'), '{"schema":"bellteam.room-message.v1","id":"old"}\n')
  await new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots }).initialize()
  await assert.rejects(access(join(root, 'rooms/room-work/messages.jsonl')), /ENOENT/u)
})

test('ルームの設定・会話履歴・予定を保存領域ごと削除する', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-rooms-remove-'))
  const rooms = new RoomRegistry({
    roomsRoot: join(root, 'rooms'), bots: new Map([['bot-a', { id: 'bot-a' }]]), roomId: () => 'room-work',
  })
  await rooms.initialize()
  await rooms.create({ name: '開発室', purpose: '', memberIds: ['bot-a'] })
  await rooms.appendEntries('room-work', [roomEntry({ id: 'bot-a', name: 'A' }, { id: 'message-1', kind: 'message', at: '2026-12-04T00:00:00.000Z', message: '進めよう' })])
  await rooms.setSchedule('room-work', { kind: 'cron', expression: '0 9 * * *', prompt: '朝会' })

  assert.deepEqual(await rooms.remove('room-work'), { id: 'room-work' })
  assert.equal(rooms.has('room-work'), false)
  await assert.rejects(access(join(root, 'rooms/room-work')), /ENOENT/u)
  await assert.rejects(rooms.remove('room-work'), /ROOM_NOT_FOUND/u)
})

test('ルームはBotと同じ形式のアバターを持ち、不正な値は保存しない', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-room-avatar-'))
  const bots = new Map([['bot-a', { id: 'bot-a' }]])
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, roomId: () => 'room-a' })
  await rooms.initialize()
  const created = await rooms.create({ name: '秘書室', memberIds: ['bot-a'] })
  assert.equal(created.avatar, '')
  const avatar = 'data:image/png;base64,iVBORw0KGgo='
  const updated = await rooms.update('room-a', { avatar })
  assert.equal(updated.avatar, avatar)
  assert.equal(JSON.parse(await readFile(join(root, 'rooms/room-a/room.json'), 'utf8')).avatar, avatar)
  await assert.rejects(rooms.update('room-a', { avatar: 'https://example.com/a.png' }), /ROOM_AVATAR_INVALID/u)
  await assert.rejects(rooms.update('room-a', { color: 'red' }), /ROOM_UPDATE_FIELD_INVALID/u)
})

test('clearing the avatar with "" is saved, listed as unset and read back from room.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-rooms-avatar-'))
  const bots = new Map([['bot-a', { id: 'bot-a' }]])
  const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, roomId: () => 'room-work' })
  await rooms.initialize()
  const png = 'data:image/png;base64,iVBORw0KGgo='
  assert.equal((await rooms.create({ name: '部屋', memberIds: ['bot-a'], avatar: png })).avatar, png)
  assert.equal((await rooms.update('room-work', { avatar: '' })).avatar, '')
  assert.equal(JSON.parse(await readFile(join(root, 'rooms/room-work/room.json'), 'utf8')).avatar, '')
  assert.equal((await new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots }).refresh()).get('room-work').avatar, '')
  assert.equal((await rooms.update('room-work', { name: '改名' })).avatar, '', 'a later update keeps it unset')
})

// ERR_STRING_TOO_LONG on GET /api/rooms (2026-12-13): the first read turned the whole log into one string. Pieces must give the same view for any piece size.
test('部屋のログは小さな区切りで読んでも同じ行になり、区切りより長い行と書込み中の末尾も扱う', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'room-timeline-chunks-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'timeline.jsonl')
  const line = (n, text = 'x') => JSON.stringify({ schema: ROOM_TIMELINE_SCHEMA, item: { id: `bot-a:${n}`, botId: 'bot-a', bot: { id: 'bot-a', name: 'A' }, kind: 'message', direction: 'incoming', at: '2026-12-13T00:00:00.000Z', message: text } }) + '\n'
  const ids = timeline => timeline.messages().then(items => items.map(item => item.id))
  await writeFile(path, line(1) + line(2, 'あ'.repeat(500)) + line(3) + line(4, 'long '.repeat(400)) + line(5))
  const expected = ['bot-a:1', 'bot-a:2', 'bot-a:3', 'bot-a:4', 'bot-a:5']
  for (const chunkBytes of [1, 64, 300, 1 << 20]) assert.deepEqual(await ids(new RoomTimeline(path, { chunkBytes })), expected, 'chunkBytes=' + chunkBytes)
  const small = new RoomTimeline(path, { chunkBytes: 64 })
  assert.deepEqual(await ids(small), expected)
  await appendFile(path, line(6) + line(7).slice(0, 20)) // a line still being written
  assert.deepEqual(await ids(small), [...expected, 'bot-a:6'])
  await appendFile(path, line(7).slice(20))
  assert.deepEqual(await ids(small), [...expected, 'bot-a:6', 'bot-a:7'])
})

// rooms.md "索引は行の本文を持たない": the index keeps a Ref, the time and the id; a row is read from the log when it is drawn.
test('部屋の索引は本文を持たず、同じIDの後の行と時刻の変更を反映し、動いたログは拒否する', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'room-timeline-lazy-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'timeline.jsonl')
  const line = (n, at, text) => JSON.stringify({ schema: ROOM_TIMELINE_SCHEMA, item: { id: `bot-a:${n}`, botId: 'bot-a', bot: { id: 'bot-a', name: 'A' }, kind: 'message', direction: 'incoming', at, message: text } }) + '\n'
  await writeFile(path, line(1, '2026-12-13T00:00:01.000Z', 'one') + line(2, '2026-12-13T00:00:02.000Z', 'two') + line(3, '2026-12-13T00:00:03.000Z', 'three'))
  const timeline = new RoomTimeline(path, { chunkBytes: 64 })
  const view = await timeline.view()
  assert.ok(view.nodes.every(node => node.item !== null), 'a small first batch stays drawn (not parsed again)')
  const bulkPath = join(dir, 'bulk.jsonl')
  await writeFile(bulkPath, Array.from({ length: 40 }, (_, n) => line(100 + n, `2026-12-13T01:00:${String(n).padStart(2, '0')}.000Z`, 'bulk')).join(''))
  assert.ok((await new RoomTimeline(bulkPath).view()).nodes.every(node => node.item === null), 'a bulk first read keeps no body')
  assert.deepEqual((await timeline.messages()).map(row => row.message), ['one', 'two', 'three'])
  assert.equal((await timeline.messages())[1].sender.id, 'bot-a') // withSender still applies when a row is drawn
  await appendFile(path, line(2, '2026-12-13T00:00:02.000Z', 'two again')) // same id, later line: replaces
  assert.deepEqual((await timeline.messages()).map(row => row.message), ['one', 'two again', 'three'])
  await appendFile(path, line(1, '2026-12-13T00:00:09.000Z', 'one moved')) // same id, new time: reordered
  assert.deepEqual((await timeline.messages()).map(row => row.message), ['two again', 'three', 'one moved'])
  assert.equal((await timeline.source('bot-a:3')).message, 'three')
  await writeFile(path, (await readFile(path, 'utf8')).replaceAll('bot-a:3', 'bot-a:9')) // same size, new time: the log is read again from its start
  assert.deepEqual((await timeline.messages()).map(row => row.id).sort(), ['bot-a:1', 'bot-a:2', 'bot-a:9'])
})
