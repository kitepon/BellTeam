import { directEnvelope, forkSeatLabel } from '../src/messenger.mjs'
import { cloneName } from '../src/direct-log-record.mjs'
import { ConversationStore } from '../src/conversation-store.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DurableMessageReceipts } from '../src/durable-message-receipts.mjs'
import { createDirectReceiptAssembly } from '../src/direct-receipt-assembly.mjs'
import { validateDirectLogRecord } from '../src/direct-log-record.mjs'
import { validateConversationInput } from '../src/conversation/requests.mjs'

const CLONE = '0123456789ab'
const members = () => new Map([['bot-a', { id: 'bot-a', name: 'A' }], ['bot-b', { id: 'bot-b', name: 'B' }]])
const settled = async predicate => { for (let n = 0; n < 1000; n++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 2)) }; assert.fail('did not settle') }
const to = (message, target = `bot-b#${CLONE}`) => ({ from: 'bot-a', target, message })

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'clone-route-'))
  let serial = 0
  const sent = [], held = new Set()
  const route = { answer: { route: 'wait' } }
  const service = new DurableMessageReceipts({ root, bots: members(), deliveryId: () => `delivery-${++serial}`, onError: error => { throw error },
    cloneRoute: { resolveTarget: async () => route.answer }, deferred: target => held.has(target),
    dispatch: async ({ record, route: chosen, callbacks }) => {
      sent.push({ message: record.message, route: chosen?.route ?? null })
      await callbacks.onStatus('running')
      return { delivery: 'running' }
    }, ...overrides })
  t.after(async () => { await service.appendQueue; await rm(root, { recursive: true, force: true }) })
  return { service, sent, route, held }
}

test('a clone address is saved as target + to_seat; a waiting clone holds its lane in order and never delays main', async t => {
  const f = await fixture(t)
  const first = await f.service.receive(to('one'))
  await f.service.receive(to('two'))
  await f.service.receive(to('main', 'bot-b'))
  const rows = (await readFile(f.service.logPath, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(first.target, 'bot-b'); assert.deepEqual(rows[0].to_seat, { kind: 'clone', clone_id: CLONE })
  rows.forEach(validateDirectLogRecord)
  await f.service.drain()
  assert.deepEqual(f.sent, [{ message: 'main', route: null }])
  assert.equal((await f.service.pending()).length, 2)
  f.route.answer = { route: 'clone', sessionName: 's' }
  f.service.releaseCloneDeliveries('bot-b', CLONE)
  await f.service.drain()
  assert.deepEqual(f.sent.slice(1), [{ message: 'one', route: 'clone' }, { message: 'two', route: 'clone' }])
})

test('a definite main answer moves the row to the main lane, under the main hold', async t => {
  const f = await fixture(t)
  f.route.answer = { route: 'main', taskKeys: ['p/t'], state: 'folded' }
  f.held.add('bot-b')
  await f.service.receive(to('late'))
  await f.service.drain()
  await f.service.drain()
  assert.deepEqual(f.sent, [])
  f.held.clear()
  await f.service.drain()
  assert.deepEqual(f.sent, [{ message: 'late', route: 'main' }])
})

test('a hung resolveTarget keeps the row queued; an absent port means main', async t => {
  const hung = await fixture(t, { cloneRoute: { resolveTarget: () => new Promise(() => {}) }, cloneRouteDeadlineMs: 5 })
  await hung.service.receive(to('x'))
  await hung.service.drain()
  assert.equal(hung.sent.length, 0); assert.equal((await hung.service.pending()).length, 1)
  const absent = await fixture(t, { cloneRoute: null })
  await absent.service.receive(to('y'))
  await absent.service.drain(); await absent.service.drain()
  assert.deepEqual(absent.sent, [{ message: 'y', route: 'main' }])
})

test('a fold handoff is saved once per handoffId and only for its Bot', async t => {
  const f = await fixture(t)
  const handoff = { handoffId: 'h1', cloneId: CLONE, cloneNumber: 2, taskKeys: ['p/t'], message: 'folded work' }
  const [a, b] = await Promise.all([f.service.deliverFoldHandoff('bot-b', handoff), f.service.deliverFoldHandoff('bot-b', handoff)])
  assert.deepEqual(a, { accepted: true, delivery_id: 'handoff-h1' }); assert.deepEqual(b, a)
  const rows = await f.service.pending()
  assert.equal(rows.length, 1); assert.match(rows[0].from_identity.name, /（分身2）$/u); validateDirectLogRecord(rows[0])
  await assert.rejects(f.service.deliverFoldHandoff('bot-a', handoff), /HANDOFF_TARGET_MISMATCH/)
  await assert.rejects(f.service.deliverFoldHandoff('bot-z', { ...handoff, handoffId: 'h2' }), /BOT_NOT_FOUND/)
})

test('requests accept a clone address, a clone asker and the Owner answer cloneId', () => {
  const bot = { kind: 'bot', botId: 'bot-a' }
  validateConversationInput('direct.post', { from: 'bot-a', target: `bot-b#${CLONE}`, message: 'm', images: [], askerSeat: { kind: 'clone', cloneId: CLONE, cloneNumber: 2 } }, bot)
  validateConversationInput('user.post', { target: 'bot-b', message: 'm', images: [], cloneId: CLONE }, { kind: 'owner' })
  assert.throws(() => validateConversationInput('direct.post', { from: 'bot-a', target: 'bot-b#x', message: 'm', images: [] }, bot))
})

test('clone rows go to the clone seat; main envelopes carry the reply address, the banner and the active list', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clone-assembly-'))
  const bots = members()
  bots.refresh = async () => {}; bots.readMember = async () => {}
  const sent = [], answer = { route: { route: 'clone', sessionName: 'seat-x' } }
  const transport = { membersAdmission: { withLease: run => run({}) }, watchQueue: () => () => {}, isIdle: () => true,
    async notify(bot, envelope, options) { sent.push({ envelope, clone: options.clone }); options.onStatus('running'); return { delivery: 'running' } } }
  const direct = createDirectReceiptAssembly({ root, bots, legacy: {}, transport, exchangeMutex: { waitForIdle: async () => {} },
    aiControl: { paused: false, watch: () => () => {}, admit: () => () => {} }, onMessage: () => {}, onTurnEnd: () => {},
    cloneRoute: { resolveTarget: async () => answer.route, listActive: async () => [{ cloneId: CLONE, taskKeys: [], state: 'running' }] } })
  t.after(async () => { await direct.close(); await rm(root, { recursive: true, force: true }) })
  direct.start()
  await direct.receipts.receive(to('to clone'))
  await settled(() => sent.length === 1)
  assert.deepEqual(sent[0].clone, { cloneId: CLONE, sessionName: 'seat-x' }); assert.doesNotMatch(sent[0].envelope, /進行中の分身/)
  answer.route = { route: 'main', taskKeys: ['p/t', 'p/u'], state: 'folded' }
  await direct.receipts.receive({ ...to('late'), askerSeat: { kind: 'clone', cloneId: CLONE, cloneNumber: 2 } })
  await settled(() => sent.length === 2)
  assert.equal(sent[1].clone, undefined)
  assert.match(sent[1].envelope, /「A（分身2）」/u)
  assert.match(sent[1].envelope, /タスク p\/t、p\/u）は終了しているため/); assert.match(sent[1].envelope, /（タスクなし、running）/); assert.match(sent[1].envelope, new RegExp(`target に bot-a#${CLONE}`)); assert.match(sent[1].envelope, /進行中の分身/)
})

test('a clone is named 「<BotName>（分身N）」 in its saved seat, envelope and rows; without a number 「（分身）」', () => {
  const seat = forkSeatLabel({ kind: 'clone', cloneId: CLONE, cloneNumber: 1 })
  assert.deepEqual(seat, { kind: 'clone', clone_id: CLONE, number: 1 })
  assert.match(directEnvelope({ id: 'user-x', name: 'トロニー' }, 'm', { fork: true, cloneNumber: 1 }), /^「トロニー（分身1）」/u)
  assert.match(directEnvelope({ id: 'user-x', name: 'トロニー' }, 'm', { fork: true }), /^「トロニー（分身）」/u)
  assert.equal(cloneName('トロニー', 3), 'トロニー（分身3）')
  for (const bad of [0, -1, 1.5, '1']) assert.equal('number' in forkSeatLabel({ kind: 'clone', cloneId: CLONE, cloneNumber: bad }), false)
})

test('the receiver\'s row and the clone\'s row to the Owner carry the numbered name', async t => {
  const f = await fixture(t), askerSeat = { kind: 'clone', cloneId: CLONE, cloneNumber: 2 }
  await f.service.receive({ from: 'bot-a', target: 'bot-b', message: 'to a Bot', askerSeat })
  await f.service.receive({ from: 'bot-a', target: 'user', message: 'to the Owner', askerSeat })
  const store = new ConversationStore({ logPath: f.service.logPath })
  const [peer] = (await store.timeline('bot-b')), own = (await store.timeline('bot-a')).find(row => row.kind === 'message')
  assert.match(peer.peerName, /（分身2）$/u)
  assert.match(own.sender.name, /（分身2）$/u)
  for (const line of (await readFile(f.service.logPath, 'utf8')).trim().split('\n')) validateDirectLogRecord(JSON.parse(line))
})
