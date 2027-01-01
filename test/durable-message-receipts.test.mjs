import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, readFile, writeFile, appendFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { DurableMessageReceipts } from '../src/durable-message-receipts.mjs'
import { createConversationParentEffects } from '../src/conversation-parent-effects.mjs'
import { validateConversationEffect } from '../src/conversation/effects.mjs'
import { createConversationDispatcher } from '../src/conversation/dispatcher.mjs'
import { MessageAssets } from '../src/message-assets.mjs'

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'durable-receipt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a', name: 'A' }], ['bot-b', { id: 'bot-b', name: 'B' }]])
  let serial = 0
  const notices = []
  const options = { root, bots, deliveryId: () => `delivery-${++serial}`, onMessage: record => notices.push(record),
    admitWork: () => { throw Error('child admission unavailable') }, dispatch: async () => ({ delivery: 'running' }), ...overrides }
  return { root, bots, options, notices, service: new DurableMessageReceipts(options), input: { from: 'bot-a', target: 'bot-b', message: 'saved once' } }
}

test('receipt survives unavailable execution and notification; recreated parent dispatches the same saved ID once', async t => {
  let dispatches = 0, pending = 0
  const f = await fixture(t, { onMessage: () => { throw Error('notification unavailable') }, onError: () => {}, onPending: () => { pending++ } })
  const receipt = await f.service.receive(f.input)
  assert.equal(receipt.delivery, 'queued'); assert.equal(pending, 1)
  const rows = (await readFile(f.service.logPath, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(rows.length, 1); assert.equal(rows[0].delivery, 'queued')
  const restored = new DurableMessageReceipts({ ...f.options, dispatch: async ({ record, queue, callbacks }) => {
    dispatches++; assert.equal(record.delivery_id, receipt.delivery_id); assert.equal(queue.groupId, receipt.delivery_id)
    await callbacks.onStatus('running')
    return { delivery: 'running' }
  } })
  await Promise.all([restored.drain(), restored.drain()])
  await restored.dispatchSaved(receipt.delivery_id)
  assert.equal(dispatches, 1); assert.deepEqual(await restored.pending(), [])
})

test('a user.complete that says stream:true marks the prepared turn, so the saved answer row is labelled stream:true', async t => {
  let seen = null
  const f = await fixture(t, { dispatch: async ({ callbacks }) => {
    await callbacks.onStatus('running'); callbacks.onStreamReply(); await callbacks.onUserComplete('PONG')
    return { delivery: 'running' }
  } })
  f.service.finishUserTurn = async (prepared, reply) => { seen = { stream: prepared.stream, reply } }
  const receipt = await f.service.receive(f.input)
  await f.service.dispatchSaved(receipt.delivery_id)
  assert.deepEqual(seen, { stream: true, reply: 'PONG' })
})

test('an Owner delivery reports once, from execution\'s onTurnEnd, after the reply row (r50 B4)', async t => {
  const turns = []
  let callTurnEnd = true
  const f = await fixture(t, { onTurnEnd: turn => turns.push(turn), dispatch: async ({ callbacks }) => {
    await callbacks.onStatus('running')
    if (callTurnEnd) callbacks.onTurnEnd({ startedAt: '2000-01-01T00:00:00.000Z', endedAt: '2000-01-01T00:00:01.000Z' })
    await new Promise(setImmediate)
    assert.equal(turns.length, 0, 'held until the reply row is saved')
    await callbacks.onUserComplete('answer')
    return { delivery: 'running' }
  } })
  const send = async () => f.service.dispatchSaved((await f.service.receive({ ...f.input, from: 'user' })).delivery_id)
  await send()
  const rows = (await readFile(f.service.logPath, 'utf8')).trim().split('\n').map(JSON.parse)
  const reply = rows.find(row => row.message === 'answer')
  assert.equal(turns.length, 1)
  assert.equal(turns[0].context, 'owner')
  assert.equal(turns[0].startedAt, '2000-01-01T00:00:00.000Z')
  assert.ok(turns[0].endedAt >= reply.at)
  turns.length = 0; callTurnEnd = false // a follow-up is queued: execution keeps the report, finishUserTurn must not fire its own
  await send()
  assert.equal(turns.length, 0)
})

test('write failure rejects receipt; failed claim does not call execution', async t => {
  let dispatches = 0
  const f = await fixture(t, { dispatch: async () => { dispatches++; return { delivery: 'running' } } })
  await writeFile(join(f.root, 'not-directory'), 'x')
  const bad = new DurableMessageReceipts({ ...f.options, logPath: join(f.root, 'not-directory/log') })
  await assert.rejects(bad.receive(f.input), error => ['EEXIST', 'ENOTDIR'].includes(error.code))
  const receipt = await f.service.receive(f.input)
  f.service.appendDeliveryStatus = async () => { throw Object.assign(Error('full disk'), { code: 'ENOSPC' }) }
  await assert.rejects(f.service.dispatchSaved(receipt.delivery_id), { code: 'ENOSPC' })
  assert.equal(dispatches, 0)
})

test('only proven not_started requeues; unknown and restart after claim never resend old input', async t => {
  let count = 0, failure = Object.assign(Error('busy'), { effect: 'not_started' })
  const f = await fixture(t, { dispatch: async () => { count++; throw failure } })
  const receipt = await f.service.receive(f.input)
  assert.equal((await f.service.dispatchSaved(receipt.delivery_id)).delivery, 'queued')
  failure = Error('input outcome unknown')
  assert.equal((await f.service.dispatchSaved(receipt.delivery_id)).delivery, 'unknown')
  const second = await f.service.receive(f.input)
  await f.service.appendDeliveryStatus(second.delivery_id, 'dispatching')
  const restored = new DurableMessageReceipts(f.options)
  await restored.drain()
  assert.equal((await restored.dispatchSaved(second.delivery_id)).dispatched, false)
  assert.equal(count, 2)
  const completed = await f.service.receive(f.input)
  restored.dispatch = async ({ callbacks }) => { await callbacks.onStatus('delivered'); throw Object.assign(Error('late error'), { effect: 'not_started' }) }
  assert.equal((await restored.dispatchSaved(completed.delivery_id)).delivery, 'delivered')
  const old = { ...f.service.record({ deliveryId: 'legacy', from: 'bot-a', target: 'bot-b', message: 'old', delivery: 'running' }) }
  await f.service.append(old)
  assert.deepEqual(await restored.pending(), [])
})

test('saved image references and owner/Bridge metadata survive recreation; unterminated preview grants no dispatch', async t => {
  const f = await fixture(t)
  const assets = new MessageAssets({ root: f.root })
  const service = new DurableMessageReceipts({ ...f.options, assets })
  const originalPath = join(f.root, 'incoming.png')
  const imageBytes = Buffer.from('iVBORw0KGgo=', 'base64')
  await writeFile(originalPath, imageBytes)
  const receipt = await service.enqueueUserTurn({ target: 'bot-b', message: 'image', images: [{ path: originalPath }] })
  await rm(originalPath)
  const bridge = await service.receiveCallBridge({ event: 'session.message', session_id: 'call-1', target_id: 'bot-b', source_system: 'bridge', source_id: 'caller', source_label: 'Caller', message: 'hello', reply_required: false })
  let dispatched = 0
  const restored = new DurableMessageReceipts({ ...f.options, assets, dispatch: async ({ record, images, queue }) => {
    dispatched++
    if (record.delivery_id === receipt.delivery_id) {
      assert.equal(record.from, 'user'); assert.equal(images.length, 1)
      assert.equal(images[0].mime, 'image/png'); assert.equal(images[0].path, undefined)
      assert.deepEqual(Buffer.from(images[0].data, 'base64'), imageBytes)
    }
    else { assert.equal(record.delivery_id, bridge.delivery_id); assert.equal(record.call_reply_required, false); assert.equal(queue.call.sessionId, 'call-1') }
    return { delivery: 'running' }
  } })
  const results = await restored.drain()
  assert.ok(results.every(result => result.dispatched)); assert.equal(dispatched, 2)
  const missing = await service.enqueueUserTurn({ target: 'bot-b', message: 'missing saved image', images: [{ data: imageBytes.toString('base64') }] })
  const saved = (await service.store.records()).find(record => record.delivery_id === missing.delivery_id).image_assets[0]
  await rm(join(assets.directory(saved.owner), saved.file))
  assert.deepEqual(await restored.dispatchSaved(missing.delivery_id), { delivery_id: missing.delivery_id, delivery: 'unknown', dispatched: false })
  assert.equal(dispatched, 2)
  const preview = { ...service.record({ deliveryId: 'preview', from: 'bot-a', target: 'bot-b', message: 'uncommitted', delivery: 'queued' }), durable_receipt: true }
  await appendFile(service.logPath, JSON.stringify(preview))
  assert.deepEqual(await restored.pending(), [])
  await assert.rejects(restored.dispatchSaved('preview'), { code: 'DURABLE_RECEIPT_NOT_FOUND' })
})

test('child append effect uses the sole parent writer and denies malformed records without fallback', async t => {
  const f = await fixture(t)
  const effect = createConversationParentEffects({ getServices: () => ({ directReceipts: f.service }) })
  const context = { generation: 'gen-1', operationId: 'op-1', actor: { kind: 'owner' }, continuation: false }
  const record = f.service.record({ deliveryId: 'child-id', from: 'bot-a', target: 'bot-b', message: 'child', delivery: 'running' })
  assert.deepEqual(await effect('direct.log.append', { record }, context), { applied: true })
  assert.equal((await f.service.store.records())[0].delivery_id, 'child-id')
  assert.equal(f.notices.length, 0)
  assert.throws(() => validateConversationEffect('direct.log.append', { record: { ...record, private: 'no' } }, context))
  const missing = createConversationParentEffects({ getServices: () => ({}) })
  await assert.rejects(missing('direct.log.append', { record }, context), { code: 'CONVERSATION_EFFECT_UNAVAILABLE' })
})


test('actual dispatcher sends direct append through the parent writer and emits one saved notification', async t => {
  const f = await fixture(t), fixtureData = JSON.parse(await readFile(new URL('../src/conversation/probe-fixture.json', import.meta.url), 'utf8'))
  for (const [relative, value] of Object.entries(fixtureData.files)) {
    const path = join(f.root, relative); await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value) + '\n')
  }
  const events = [], methods = []
  const parent = createConversationParentEffects({ getServices: () => ({ directReceipts: f.service }) })
  const dispatcher = createConversationDispatcher({ root: f.root, event: async event => events.push(event), trackBackground: () => assert.fail('unexpected background'),
    effect: async (method, params, context) => {
      methods.push(method)
      if (method === 'members.profiles.read') return { bots: fixtureData.bots }
      if (method === 'execution.assertAccess') return { allowed: true }
      if (method === 'usage.notify.direct') return { accepted: true }
      return parent(method, params, context)
    } })
  const generation = 'receipt-test', control = { generation, operationId: null }
  await dispatcher.control('initialize', { generation, mode: 'restore', bots: fixtureData.bots }, control)
  await dispatcher.control('resume', {}, control)
  const input = { from: fixtureData.bots[0].id, target: 'user', message: 'child saved', images: [] }
  const result = await dispatcher.dispatch('direct.post', input, { generation, operationId: 'receipt-child', actor: { kind: 'owner' }, continuation: false })
  assert.equal((await f.service.store.records()).find(row => row.delivery_id === result.delivery_id).message, input.message)
  assert.equal(methods.filter(method => method === 'direct.log.append').length, 1)
  assert.equal(events.filter(event => !event.roomIds.length).length, 1); assert.equal(f.notices.length, 0)
  // room-v2: the same saved row is written once into the unified log of the room the Bot is in, and that room is told.
  const lines = (await readFile(join(f.root, 'rooms/room-conversation-probe/timeline.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(lines.length, 1)
  assert.deepEqual([lines[0].item.botId, lines[0].item.id, lines[0].item.message], [fixtureData.bots[0].id, `${fixtureData.bots[0].id}:${result.delivery_id}`, 'child saved'])
  assert.deepEqual(events.filter(event => event.roomIds.length).map(event => event.roomIds), [['room-conversation-probe']])
})

const until = async predicate => { for (let n = 0; n < 2000 && !await predicate(); n++) await new Promise(resolve => setTimeout(resolve, 1)); assert.ok(await predicate(), 'did not settle') }

test('one target\'s pending acceptance never delays another target; same-target order holds and a late record joins its lane', async t => {
  const hold = Promise.withResolvers(), order = []
  const f = await fixture(t, { dispatch: async ({ record, callbacks }) => {
    order.push(record.message)
    if (record.target === 'bot-b') await hold.promise
    await callbacks.onStatus('running')
    return { delivery: 'running' }
  } })
  f.bots.set('bot-c', { id: 'bot-c', name: 'C' }); f.bots.set('bot-d', { id: 'bot-d', name: 'D' })
  await f.service.receive({ from: 'bot-a', target: 'bot-b', message: 'b1' })
  await f.service.receive({ from: 'bot-a', target: 'bot-c', message: 'c1' })
  const first = f.service.drain()
  await until(() => order.includes('c1'))
  assert.deepEqual(order, ['b1', 'c1'])
  await f.service.receive({ from: 'bot-a', target: 'bot-b', message: 'b2' })
  await f.service.receive({ from: 'bot-a', target: 'bot-d', message: 'd1' })
  const second = f.service.drain()
  await until(() => order.includes('d1'))
  assert.deepEqual(order, ['b1', 'c1', 'd1'])
  hold.resolve()
  await Promise.all([first, second])
  assert.deepEqual(order, ['b1', 'c1', 'd1', 'b2'])
  assert.deepEqual(await f.service.pending(), [])
  assert.equal(f.service.lanes.size, 0)
})

test('a saved failed status stays failed only with a typed not-started frame; an unproven failure stays unknown', async t => {
  let frame = { schema: 'aiterm.execution-error.v1', code: 'EXECUTION_STATE_UNAVAILABLE', effect: 'not_started', follow_up: 'none' }
  const f = await fixture(t, { dispatch: async ({ callbacks }) => {
    await callbacks.onStatus('failed', { code: 'BOT_SEND_FAILED', delivery_error: { code: 'BOT_SEND_FAILED' } })
    throw Object.assign(Error('acceptance rejected'), { code: 'BOT_SEND_FAILED', effect: 'unknown', ...(frame ? { executionError: frame } : {}) })
  } })
  const status = async id => (await f.service.store.records()).find(row => row.delivery_id === id).delivery
  const unsent = await f.service.receive(f.input)
  assert.deepEqual(await f.service.dispatchSaved(unsent.delivery_id), { delivery_id: unsent.delivery_id, delivery: 'failed', dispatched: false })
  assert.equal(await status(unsent.delivery_id), 'failed')
  frame = null
  const uncertain = await f.service.receive(f.input)
  assert.equal((await f.service.dispatchSaved(uncertain.delivery_id)).delivery, 'unknown')
  assert.equal(await status(uncertain.delivery_id), 'unknown')
  assert.deepEqual(await f.service.pending(), [])
})

// lattice README "AI stop" S3: at resume the queued chart prompts are closed; everything else is delivered.
test('settleRepeatable closes only queued repeatable rows, also against an attempt still in flight', async t => {
  const root = await mkdtemp(join(tmpdir(), 'receipt-settle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-sender', { id: 'bot-sender', name: 'S' }], ['bot-target', { id: 'bot-target', name: 'T' }]])
  let n = 0, refuse
  const entered = Promise.withResolvers()
  const delivered = []
  const receipts = new DurableMessageReceipts({ root, bots, requireAccess: () => {}, deliveryId: () => `0000000${++n}-2222-4222-8222-222222222222`, onPending: () => {},
    dispatch: async input => {
      if (refuse) { entered.resolve(); await refuse.promise }
      delivered.push(input.record.message)
      await input.callbacks.onStatus('running'); return { delivery: 'running' }
    } })
  const send = (message, extra) => receipts.sendmessage({ from: 'bot-sender', target: 'bot-target', message, ...extra })
  await assert.rejects(send('bad', { repeatable: 'yes' }), { code: 'MESSAGE_INPUT_INVALID' })
  const inFlight = await send('in flight', { repeatable: true })
  const waiting = await send('waiting', { repeatable: true })
  await send('news', { repeatable: false })
  await send('plain')
  refuse = Promise.withResolvers()
  const attempt = receipts.dispatchSaved(inFlight.delivery_id) // as a drain that the stop refuses
  await entered.promise
  const settle = receipts.settleRepeatable()
  refuse.reject(Object.assign(new Error('AI_GLOBAL_PAUSED'), { code: 'AI_GLOBAL_PAUSED', effect: 'not_started' }))
  assert.equal((await attempt).delivery, 'queued')
  assert.deepEqual(await settle, [inFlight.delivery_id, waiting.delivery_id])
  refuse = undefined
  await receipts.drain()
  assert.deepEqual(delivered, ['news', 'plain'])
  for (const { delivery_id } of [inFlight, waiting]) assert.equal((await receipts.store.durableOf(delivery_id))[0].delivery, 'stopped')
  assert.deepEqual(await receipts.settleRepeatable(), [])
})

test('a target lane sends the Owner rows first, each group in saved order', async t => {
  const hold = Promise.withResolvers(), order = []
  const f = await fixture(t, { dispatch: async ({ record, callbacks }) => {
    order.push(record.message)
    if (record.message === 'm1') await hold.promise
    await callbacks.onStatus('running')
    return { delivery: 'running' }
  } })
  await f.service.receive({ from: 'bot-a', target: 'bot-b', message: 'm1' })
  const draining = f.service.drain()
  await until(() => order.includes('m1'))
  for (const [from, message] of [['bot-a', 'm2'], ['scheduler', 's1'], ['user', 'o1'], ['user', 'o2']]) await f.service.receive({ from, target: 'bot-b', message })
  hold.resolve()
  await draining
  assert.deepEqual(order, ['m1', 'o1', 'o2', 'm2', 's1'])
})
