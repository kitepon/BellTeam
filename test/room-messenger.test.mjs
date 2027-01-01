import assert from 'node:assert/strict'
import test from 'node:test'

import { RoomMessenger, postResult } from '../src/room-messenger.mjs'
import { chooseRoomMember } from '../src/room-routing.mjs'
import { validateConversationResult } from '../src/conversation/results.mjs'

const bots = new Map([['bot-a', { id: 'bot-a', name: 'A', position: '統括', role: '全体の相談' }], ['bot-b', { id: 'bot-b', name: 'B', position: '実装', role: '会話の実装' }], ['bot-c', { id: 'bot-c', name: 'C', position: '試験', role: '試験' }]])
const room = { id: 'room-a', name: '相談', purpose: '開発', memberIds: ['bot-a', 'bot-b', 'bot-c'], defaultBotId: 'bot-a' }
function fixture(options = {}) {
  const sent = []
  const messenger = new RoomMessenger({ rooms: new Map([[room.id, room]]), bots,
    send: async value => { if (options.fail?.includes(value.target)) throw Object.assign(new Error('x'), { code: 'BOT_STOPPED' }); sent.push(value); return { delivery: 'running', delivery_id: `d-${value.target}` } },
    chooseMember: options.chooseMember ?? (async ({ defaultBotId }) => ({ botId: 'bot-b', routedBy: 'jev', defaultBotId })), ...options.dependencies })
  return { messenger, sent }
}
const post = (f, input) => f.messenger.sendroommessage({ from: 'user', room: room.id, message: 'こんにちは', ...input })

test('宛先を省くと既定の宛先へ通常の直接送信を一通だけ送る', async () => {
  const f = fixture(), result = await post(f)
  assert.deepEqual(f.sent.map(item => [item.target, item.message, item.from]), [['bot-a', 'こんにちは', 'user']])
  assert.deepEqual([result.ok, result.mode, result.recipients, result.routedBy], [true, 'default', ['bot-a'], 'default'])
  assert.deepEqual(result.deliveries, [{ target: 'bot-a', delivery: 'running', delivery_id: 'd-bot-a' }])
  assert.equal(result.id, 'bot-a:d-bot-a') // clients (iOS/Mac/Windows) match the room row by this id
  validateConversationResult('room.post', result)
})

test('メンバー指定: targetBotIdと旧targets配列はそのメンバーだけへ送り、メンバー外は拒否する', async () => {
  const f = fixture()
  assert.deepEqual((await post(f, { targetBotId: 'bot-c' })).recipients, ['bot-c'])
  assert.deepEqual((await post(f, { targets: ['bot-b'] })).routedBy, 'member')
  assert.deepEqual(f.sent.map(item => item.target), ['bot-c', 'bot-b'])
  await assert.rejects(post(f, { targetBotId: 'bot-x' }), { code: 'ROOM_TARGET_INVALID', status: 400 })
  await assert.rejects(post(f, { mode: 'member' }), { code: 'ROOM_MODE_INVALID' })
  assert.equal(f.sent.length, 2)
})

test('全員: 全メンバーへそれぞれ通常の直接送信を送り、一人の失敗は他を止めず結果に残る', async () => {
  const f = fixture({ fail: ['bot-b'] }), result = await post(f, { mode: 'all' })
  assert.deepEqual(f.sent.map(item => item.target), ['bot-a', 'bot-c'])
  assert.deepEqual([result.routedBy, result.recipients], ['all', ['bot-a', 'bot-b', 'bot-c']])
  assert.deepEqual(result.failed, [{ target: 'bot-b', code: 'BOT_STOPPED' }])
  await assert.rejects(fixture({ fail: ['bot-a', 'bot-b', 'bot-c'] }).messenger.sendroommessage({ from: 'user', room: room.id, message: 'x', mode: 'all' }), { code: 'BOT_STOPPED' })
})

test('自動: Jevが選んだ一人へ送る。自動選択OFFや選べない時は既定の宛先へ戻る', async () => {
  const f = fixture(), result = await post(f, { mode: 'auto' })
  assert.deepEqual([result.recipients, result.routedBy], [['bot-b'], 'jev'])
  const off = fixture({ dependencies: { automaticRouting: () => false } })
  assert.deepEqual([(await post(off, { mode: 'auto' })).recipients, (await post(off, { mode: 'auto' })).routedBy], [['bot-a'], 'jev-fallback'])
})

test('Botとスケジューラの扱い: Botはルームへ投稿できず、スケジューラは通常の直接送信になる', async () => {
  const f = fixture()
  await assert.rejects(f.messenger.sendroommessage({ from: 'bot-a', room: room.id, message: 'x' }), { code: 'ROOM_SENDER_INVALID' })
  await f.messenger.sendroommessage({ from: 'scheduler', room: room.id, message: '朝会', mode: 'all' })
  assert.deepEqual(f.sent.map(item => [item.from, item.target]), [['scheduler', 'bot-a'], ['scheduler', 'bot-b'], ['scheduler', 'bot-c']])
  await assert.rejects(post(f, { room: 'none' }), { code: 'ROOM_NOT_FOUND', status: 404 })
  await assert.rejects(f.messenger.sendroommessage({ from: 'user', room: room.id, message: 3 }), { code: 'MESSAGE_REQUIRED' })
})

test('メンバーのいない部屋と停止中の全体設定は何も送らない', async () => {
  const empty = new RoomMessenger({ rooms: new Map([['room-e', { ...room, id: 'room-e', memberIds: [], defaultBotId: null }]]), bots, send: async () => assert.fail('no send') })
  await assert.rejects(empty.sendroommessage({ from: 'user', room: 'room-e', message: 'x' }), { code: 'ROOM_NO_RECIPIENT', status: 409 })
  const paused = fixture({ dependencies: { requireAccess: async () => { throw Object.assign(new Error('AI_GLOBAL_PAUSED'), { code: 'AI_GLOBAL_PAUSED' }) } } })
  await assert.rejects(post(paused), { code: 'AI_GLOBAL_PAUSED' }); assert.equal(paused.sent.length, 0)
})

// room-routing.mjs: the single-owner choice and its fallbacks.
const members = [...bots.values()]
const jev = answers => async () => ({ ok: true, json: async () => ({ answers }) })
const choose = (fetcher, extra = {}) => chooseRoomMember({ room, message: '実装の相談', members, defaultBotId: 'bot-a', fetcher, apiKey: 'key', ...extra })

test('Jevは役割が一人に決まる時だけその人を選び、継続の問いは送らない', async () => {
  let body
  const fetcher = async (_url, init) => { body = JSON.parse(init.body); return { ok: true, json: async () => ({ answers: { clear: { noul: 0.9 }, owner: { choice: 'bot-b' } } }) } }
  assert.deepEqual(await choose(fetcher), { botId: 'bot-b', routedBy: 'jev' })
  assert.deepEqual(Object.keys(body.questions).sort(), ['clear', 'owner'])
  assert.equal(body.state.members.find(member => member.id === 'bot-a').coordinator, true)
})

test('Jevには役職（jobTitle.name）と担当（assignment）を別に渡し、旧positionも残す', async () => {
  let body
  const fetcher = async (_url, init) => { body = JSON.parse(init.body); return { ok: true, json: async () => ({ answers: {} }) } }
  const withTitle = [{ id: 'bot-a', name: 'A', position: '会話', assignment: '会話', jobTitle: { id: 'jt1', name: '統括' }, role: '全体' }, members[1]]
  await choose(fetcher, { members: withTitle })
  assert.match(body.questions.owner.criteria['bot-a'], /役職: 統括\n担当: 会話\n役割: 全体/u)
  assert.match(body.questions.owner.criteria['bot-b'], /役職: 未設定\n担当: 実装/u)
  assert.deepEqual(body.state.members[0], { id: 'bot-a', name: 'A', position: '会話', assignment: '会話', jobTitle: '統括', role: '全体', coordinator: true })
})

test('曖昧・横断・低い確信・不正な答え・Jevのエラー・キー無しは既定の宛先へ戻る', async () => {
  const fallback = { botId: 'bot-a', routedBy: 'jev-fallback' }
  assert.deepEqual(await choose(jev({ clear: { noul: 0.3 }, owner: { choice: 'bot-b' } })), fallback)
  assert.deepEqual(await choose(jev({ clear: { noul: 0.9 }, owner: { choice: 'bot-zzz' } })), fallback)
  assert.deepEqual(await choose(jev({})), fallback)
  assert.deepEqual(await choose(async () => ({ ok: false, status: 503 })), fallback)
  assert.deepEqual(await choose(async () => { throw new Error('network') }), fallback)
  assert.deepEqual(await choose(jev({ clear: { noul: 0.9 }, owner: { choice: 'bot-b' } }), { apiKey: '' }), fallback)
  assert.deepEqual(await choose(jev({}), { members: [members[0]] }), fallback)
})

test('a Jev call that never answers falls back to the default recipient after the timeout (F24)', async t => {
  // The 1500 ms limit is the requirement. The test checks the limit asked for and fires it itself, not the host's elapsed time.
  const timeout = new AbortController()
  t.mock.method(AbortSignal, 'timeout', ms => { assert.equal(ms, 1500); setImmediate(() => timeout.abort()); return timeout.signal })
  const hung = (_url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  assert.deepEqual(await choose(hung), { botId: 'bot-a', routedBy: 'jev-fallback' })
  assert.equal(timeout.signal.aborted, true)
})

test('route picks the recipients only: nothing is sent and the AI-global-pause check is skipped (the Owner post queues like a direct post)', async () => {
  const paused = () => { throw Object.assign(new Error('AI_GLOBAL_PAUSED'), { code: 'AI_GLOBAL_PAUSED' }) }
  const f = fixture({ dependencies: { requireAccess: paused } })
  const route = await f.messenger.route({ from: 'user', room: room.id, message: 'x', mode: 'auto' })
  assert.deepEqual(route, { room: room.id, mode: 'auto', recipients: ['bot-b'], routedBy: 'jev' })
  assert.equal(f.sent.length, 0)
  validateConversationResult('room.route', route)
  await assert.rejects(post(f), { code: 'AI_GLOBAL_PAUSED' }) // the scheduler-side room.post keeps the check
  await assert.rejects(f.messenger.route({ from: 'user', room: 'none', message: 'x' }), { code: 'ROOM_NOT_FOUND', status: 404 })
  await assert.rejects(f.messenger.route({ from: 'user', room: room.id, message: 'x', targetBotId: 'bot-x' }), { code: 'ROOM_TARGET_INVALID' })
})

test('postResult: queued receipts, partial failure kept, all-rejected rethrows the first reason intact', () => {
  const route = { room: room.id, mode: 'all', recipients: ['bot-a', 'bot-b'], routedBy: 'all' }
  const ok = { status: 'fulfilled', value: { delivery: 'queued', delivery_id: 'q1' } }
  const result = postResult(route, [ok, { status: 'rejected', reason: Object.assign(new Error('x'), { code: 'BOT_STOPPED' }) }])
  assert.deepEqual([result.id, result.deliveries, result.failed], ['bot-a:q1', [{ target: 'bot-a', delivery: 'queued', delivery_id: 'q1' }], [{ target: 'bot-b', code: 'BOT_STOPPED' }]])
  validateConversationResult('room.post', result)
  const reason = Object.assign(new Error('MESSAGE_REQUIRED'), { code: 'MESSAGE_REQUIRED', status: 400 })
  assert.throws(() => postResult(route, [{ status: 'rejected', reason }, { status: 'rejected', reason: new Error('y') }]), error => error === reason)
})
