import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BellTeamMessenger } from '../src/messenger.mjs'
import { RoomMessenger } from '../src/room-messenger.mjs'

const opaque = () => Object.freeze({ secret: 'private-lease', toJSON() { throw new Error('lease must not serialize') } })

test('直接予定は第2引数の同opaque leaseだけをnotifyへ渡し、保存/queue/本文へ出さない', async t => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-lease-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const logPath = join(root, 'messages.jsonl'), bots = new Map([['bot-a', { id: 'bot-a', name: 'A' }]])
  const refreshed = Promise.withResolvers(), release = Promise.withResolvers(), calls = []
  bots.refresh = async () => { refreshed.resolve(); await release.promise }
  const messenger = new BellTeamMessenger({ bots, logPath,
    transport: { async notify(bot, text, options) { calls.push({ bot, text, options }); return { delivery: 'running' } } } })
  const lease = opaque(), options = { membersLease: lease }
  const result = messenger.sendmessage({ from: 'scheduler', target: 'bot-a', message: 'scheduled', membersLease: opaque() }, options)
  await refreshed.promise
  options.membersLease = opaque()
  release.resolve()
  assert.equal((await result).delivery, 'running')
  assert.equal(calls[0].options.membersLease, lease)
  assert.doesNotMatch(calls[0].text + JSON.stringify(calls[0].options.queue) + await readFile(logPath, 'utf8'), /private-lease|membersLease/u)
  await messenger.sendmessage({ from: 'scheduler', target: 'bot-a', message: 'ordinary', membersLease: opaque() })
  assert.equal(Object.hasOwn(calls[1].options, 'membersLease'), false)
})

// room-v2: a room post only picks recipients and hands each one to the direct send; it carries no members lease and no ordering of its own.
test('部屋投稿は宛先ごとに直接送信へ渡し、leaseも順序待ちも持たない。一部失敗は failed に残る', async () => {
  const bots = new Map(['bot-a', 'bot-b'].map(id => [id, { id, name: id }]))
  const room = { id: 'room-a', name: 'fixture', purpose: '', memberIds: [...bots.keys()], defaultBotId: 'bot-a' }
  const rooms = new Map([[room.id, room]]), sent = []
  const messenger = new RoomMessenger({ bots, rooms,
    send: async ({ target, ...input }) => { sent.push({ target, ...input }); if (target === 'bot-b') throw Object.assign(new Error('x'), { code: 'FIXTURE_FAILED' }); return { delivery: 'running', delivery_id: 'd-' + target } } })
  const result = await messenger.sendroommessage({ from: 'scheduler', room: room.id, message: 'hi', mode: 'all' })
  assert.deepEqual(sent.map(item => item.target), ['bot-a', 'bot-b'])
  assert.ok(sent.every(item => item.from === 'scheduler' && item.message === 'hi'))
  assert.deepEqual(result.failed, [{ target: 'bot-b', code: 'FIXTURE_FAILED' }])
  assert.equal(result.id, 'bot-a:d-bot-a')
  const all = new RoomMessenger({ bots, rooms, send: async () => { throw new Error('all failed') } })
  await assert.rejects(all.sendroommessage({ from: 'scheduler', room: room.id, message: 'hi', mode: 'all' }), /all failed/u)
})

test('notify拒否は同leaseの一回だけで返し、会話側で再発行しない', async t => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-lease-fail-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const lease = opaque(), failure = new Error('lease rejected'), calls = []
  const messenger = new BellTeamMessenger({ bots: new Map([['bot-a', { id: 'bot-a' }]]), logPath: join(root, 'messages.jsonl'),
    transport: { async notify(bot, text, options) { calls.push(options.membersLease); throw failure } } })
  await assert.rejects(messenger.sendmessage({ from: 'scheduler', target: 'bot-a', message: 'fixture' }, { membersLease: lease }), error => error === failure)
  assert.deepEqual(calls, [lease])
})

test('交換中のfresh refreshも同既受付leaseで継続する', async t => {
  const root = await mkdtemp(join(tmpdir(), 'conversation-refresh-lease-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const lease = opaque(), reads = [], notified = []
  const bots = new Map([['bot-a', { id: 'bot-a', name: 'A' }]])
  bots.refresh = async context => {
    if (context?.membersLease !== lease) throw Object.assign(new Error('new root closed'), { status: 503 })
    reads.push(context.membersLease)
  }
  const transport = { async notify(bot, text, options) {
    assert.equal(options.membersLease, lease)
    notified.push(options.queue)
    return { delivery: 'running' }
  } }
  const messenger = new BellTeamMessenger({ bots, transport, logPath: join(root, 'messages.jsonl') })
  const send = options => messenger.sendmessage({ from: 'scheduler', target: 'bot-a', message: 'fixture', membersLease: lease }, options)
  await assert.rejects(send(), { status: 503 })
  assert.equal(notified.length, 0)
  assert.equal((await send({ membersLease: lease })).delivery, 'running')
  assert.deepEqual(reads, [lease])
  assert.equal(notified.length, 1)
  assert.doesNotMatch(JSON.stringify(notified), /membersLease|private-lease/u)
})
