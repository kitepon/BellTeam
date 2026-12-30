import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { serialize, deserialize } from 'node:v8'
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { ConversationStore } from '../src/conversation-store.mjs'
import { createConversationDispatcher } from '../src/conversation/dispatcher.mjs'
import { createConversationFacade } from '../src/conversation-facade.mjs'
import { createConversationParentChannel, createConversationChildChannel } from '../src/conversation-ipc.mjs'
import { ConversationLifetimes } from '../src/conversation-lifetimes.mjs'
import { validateConversationRequest } from '../src/conversation/requests.mjs'
import { validateConversationResult } from '../src/conversation/results.mjs'

const input = { deliveryId: 'f30ba6d8-6f43-4837-9112-3e8126739ec7', target: 'bot-a', context: 'direct', contextId: 'bot-a' }
const direct = { schema: 'bellteam.direct-message.v1', delivery_id: input.deliveryId, from: 'user', target: input.target,
  at: '2026-11-04T12:00:00.000Z', message: 'private original content', image: false, delivery: 'running' }
const roomInput = { ...input, context: 'room', contextId: 'room-a' }
const room = { schema: 'bellteam.room-message.v1', id: input.deliveryId, room: { id: 'room-a' }, sender: { id: 'bot-b' },
  at: direct.at, message: direct.message, routing: { status: 'ready', responders: [] },
  deliveries: [{ target: 'bot-a', delivery: 'running' }, { target: 'bot-b', delivery: 'running' }] }
const line = value => `${JSON.stringify(value)}\n`
async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'delivery-anchor-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

const generation = 'anchor-generation', control = { generation, operationId: null }
async function setup(t) {
  const root = await directory(t), fixture = JSON.parse(await readFile(new URL('../src/conversation/probe-fixture.json', import.meta.url), 'utf8'))
  for (const [relative, value] of Object.entries(fixture.files)) {
    const path = join(root, relative); await mkdir(dirname(path), { recursive: true }); await writeFile(path, line(value))
  }
  const target = fixture.bots[0].id, bot = { kind: 'bot', botId: target }, roomId = 'room-conversation-probe'
  const directInput = { ...input, target, contextId: target }, roomRequest = { ...directInput, context: 'room', contextId: roomId }
  const directPath = join(root, 'logs/direct-messages.jsonl'), roomPath = join(root, 'rooms', roomId, 'messages.jsonl')
  await writeFile(directPath, line({ ...direct, target }))
  await writeFile(roomPath, line({ ...room, room: { id: roomId }, deliveries: [{ target, delivery: 'running' }] }))
  let bots = fixture.bots, child
  const effects = [], tokens = new WeakMap(), endpoints = [new EventEmitter(), new EventEmitter()]
  for (const [i, endpoint] of endpoints.entries()) {
    endpoint.connected = true
    endpoint.send = (frame, callback) => {
      const value = deserialize(serialize(frame))
      setImmediate(() => { if (endpoint.connected) endpoints[1 - i].emit('message', value); callback?.(endpoint.connected ? null : new Error('disconnected')) })
    }
    endpoint.disconnect = () => { for (const peer of endpoints) if (peer.connected) { peer.connected = false; peer.emit('disconnect') } }
  }
  const dispatcher = createConversationDispatcher({ root, diagnostic: async () => {},
    effect: async (method, params, context) => {
      if (child) return child.effect(method, params, context)
      assert.equal(method, 'members.profiles.read'); effects.push(method); return { bots }
    }, event: async () => { throw new Error('unexpected write') }, trackBackground: () => { throw new Error('unexpected background') } })
  const gate = new ConversationLifetimes(generation)
  const parent = createConversationParentChannel(endpoints[0], { generation, admission: gate,
    authorizeActor: (_method, token) => tokens.get(token), onEffect: async method => {
      assert.equal(method, 'members.profiles.read'); effects.push(method); return { bots }
    } })
  t.after(async () => { endpoints[0].disconnect(); await parent.drainIncoming(); await parent.reaped() })
  return { root, fixture, bot, directInput, roomRequest, directPath, roomPath, dispatcher, parent, gate, effects,
    enableIpc() { child = createConversationChildChannel({ dispatcher, endpoint: endpoints[1], versionId: null }) },
    setBots(value) { bots = value },
    token() { const token = {}; tokens.set(token, bot); return token } }
}


const work = anchor => ({ botId: anchor.target, sessionId: 'session-original', launchId: 'launch-original',
  inputRevision: 'job-original', deliveryId: anchor.deliveryId, context: anchor.context, contextId: anchor.contextId })

test('work input carries the newest in-turn words and machine tool rows under the status', async t => {
  const root = await directory(t), path = join(root, 'direct.jsonl'), at = n => `2026-11-04T12:00:0${n}.000Z`
  const words = (n, text, extra = {}) => ({ schema: 'bellteam.interim-word.v1', id: `w${n}`, at: at(n), bot: input.target, group_id: input.deliveryId, text, ...extra })
  await writeFile(path, [direct, words(1, 'looking at the log'), words(2, 'final', { kind: 'answer' }), words(3, 'fork', { seat: { kind: 'fork', fork_id: 'f' } })].map(line).join(''))
  const calls = [], store = new ConversationStore({ logPath: path, onCorruption: () => {},
    machineRecent: async (bot, since, limit) => { calls.push([bot, since, limit]); return [{ at: at(4), text: 'Bash: npm test' }, { at: at(5), text: 'x'.repeat(500) }] } })
  const result = await store.workInput(work(input))
  assert.deepEqual(calls, [[input.target, direct.at, 5]])
  assert.equal(result.progress.split('\n').slice(0, 3).join('|'), 'running|- looking at the log|- Bash: npm test')
  assert.ok(result.progress.length <= 1000)
  const failing = new ConversationStore({ logPath: path, onCorruption: () => {}, machineRecent: async () => { throw new Error('down') } })
  assert.equal((await failing.workInput(work(input))).progress, 'running\n- looking at the log')
})

test('work input reads only committed unique target originals and closed saved status', async t => {
  const root = await directory(t), path = join(root, 'direct.jsonl')
  const store = new ConversationStore({ logPath: path, onCorruption: () => {} })
  const expected = work(input)
  await writeFile(path, JSON.stringify(direct))
  assert.equal(await store.workInput(expected), null)
  await appendFile(path, '\n')
  assert.deepEqual(await store.workInput(expected), { ...expected, text: direct.message, progress: 'running' })
  assert.equal(await store.workInput({ ...expected, botId: 'bot-other', contextId: 'bot-other' }), null)
  await appendFile(path, line({ schema: 'bellteam.delivery-status.v1', delivery_id: input.deliveryId, delivery: 'failed', error: 'private error' }))
  assert.equal((await store.workInput(expected)).progress, 'failed')
  await appendFile(path, line(direct))
  assert.equal(await store.workInput(expected), null)
  await writeFile(path, line({ ...direct, message: '😀'.repeat(4001), delivery: 'private-status' }))
  const replaced = new ConversationStore({ logPath: path, onCorruption: () => {} })
  const bounded = await replaced.workInput(expected)
  assert.equal([...bounded.text].length, 4000); assert.equal(bounded.progress, '')
  await appendFile(path, '{broken}\n')
  assert.deepEqual(await replaced.workInput(expected), bounded)
})

test('work-input dispatcher and real V8 IPC preserve closed binding and actual completion', async t => {
  const h = await setup(t); h.enableIpc()
  await h.parent.control('initialize', { generation, mode: 'restore', bots: h.fixture.bots }); await h.parent.ready; await h.parent.control('resume')
  const lease = h.gate.enter(), token = h.token()
  const facade = createConversationFacade({ getController: () => h.parent, context: method => {
    assert.equal(method, 'history.workInput'); return { conversationLease: lease, capturedAuthority: token }
  } })
  const expected = work(h.directInput), roomExpected = work(h.roomRequest)
  const before = await readFile(h.directPath), beforeStat = await stat(h.directPath, { bigint: true })
  const attempt = facade.store.workInput(expected)
  assert(attempt.completion instanceof Promise)
  assert.deepEqual(await attempt, { ...expected, text: direct.message, progress: 'running' }); await attempt.completion
  // room-v2: a room has no deliveries of its own, so a room context has no work input.
  assert.equal(await facade.store.workInput(roomExpected), null)
  assert.deepEqual(await readFile(h.directPath), before)
  assert.equal((await stat(h.directPath, { bigint: true })).mtimeNs, beforeStat.mtimeNs)
  const context = { generation, operationId: 'schema', actor: h.bot, continuation: false }
  for (const actor of [{kind:'owner'}, h.bot, {kind:'scheduler'}])
    validateConversationRequest('history.workInput', expected, { ...context, actor })
  for (const actor of [{kind:'usage',botId:h.bot.botId,source:'secret'}, {kind:'onboarding',botId:h.bot.botId}, {kind:'observer'}, {kind:'bridge'}])
    assert.throws(() => validateConversationRequest('history.workInput', expected, { ...context, actor }))
  assert.throws(() => validateConversationRequest('history.workInput', { ...expected, authority: true }, context))
  for (const progress of ['running\n- Bash: ls', '- Bash: ls', 'failed\n- a\n- b'])
    assert.equal(validateConversationResult('history.workInput', { ...expected, text: 'x', progress }), true)
  for (const progress of ['private error', 'running\nprivate error', '- a\nx', 'x'.repeat(1001)])
    assert.throws(() => validateConversationResult('history.workInput', { ...expected, text: 'x', progress }))
  assert.throws(() => validateConversationResult('history.workInput', { ...expected, text: 'x', progress: 'private error' }))
  h.gate.finish(lease)
})

test('facade refuses mismatched work input and preserves the real completion on rejection', async () => {
  const actual = Promise.withResolvers(), expected = work(input)
  const result = Promise.resolve({ ...expected, inputRevision: 'other', text: 'work', progress: '' })
  result.completion = actual.promise
  const facade = createConversationFacade({ getController: () => ({ request: () => result }), context: () => ({}) })
  const attempt = facade.store.workInput(expected)
  assert.equal(attempt.completion, actual.promise)
  await assert.rejects(attempt, { code: 'CONVERSATION_RESULT_INVALID' })
  actual.resolve(); await attempt.completion
})

test('work-input rejects oversized or non-closed output', async () => {
  const request = work({ ...input, context: 'direct', contextId: input.target })
  for (const value of [{ ...request, text: '😀'.repeat(4001), progress: '' },
    { ...request, text: 'work', progress: '', secret: 'no' }])
    assert.throws(() => validateConversationResult('history.workInput', value), { code: 'CONVERSATION_RESULT_INVALID' })
})
