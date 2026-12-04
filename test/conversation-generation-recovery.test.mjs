import test from 'node:test'
import assert from 'node:assert/strict'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { ConversationLifetimes } from '../src/conversation-lifetimes.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => Promise.withResolvers()
const register = (gate, root, dispatch = async () => ({ applied: true })) => gate.registerDelivery(root,
  { deliveryId: 'delivery-a', target: 'bot-a', kinds: ['delivery.words'], dispatch })
const unknown = { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' }
const refused = { code: 'CONVERSATION_NOT_ACCEPTED' }
const settled = async promise => { let done = false; promise.then(() => { done = true }, () => { done = true }); await tick(); return done }

async function failedGeneration() {
  const failures = [], gate = new ConversationLifetimes('old', { onProtocolFailure: value => failures.push(value) })
  const root = gate.enter(), delivery = register(gate, root, async () => ({ applied: false })), callbacks = gate.callbacks(delivery)
  await assert.rejects(callbacks.onInterim(['old']), unknown)
  gate.finish(delivery); gate.finish(root); await tick()
  return { gate, root, delivery, callbacks, failures, ticket: gate.close() }
}

test('failed generation recovers without gating; retired callbacks fail without poisoning a new root or drain', async () => {
  const { gate, root, delivery, callbacks, failures, ticket } = await failedGeneration()
  assert.deepEqual(await gate.drain(ticket), { status: 'drained' })
  gate.recover(ticket, 'old', 'new')
  assert.deepEqual(gate.snapshot(), { generation: 'new', closed: false, active: 0, unconfirmed: false })
  const fresh = gate.enter(), actual = deferred()
  gate.trackCompletion(fresh, actual.promise); gate.finish(fresh)
  const freshTicket = gate.close(), draining = gate.drain(freshTicket)
  for (const operation of [
    () => callbacks.onInterim(['late']),
    () => gate.assertCallback(delivery, { generation: 'new' }),
    () => gate.deliveryFor(root, { deliveryId: 'delivery-a', target: 'bot-a' }),
  ]) assert.throws(operation, unknown)
  assert.throws(() => gate.runBackground(delivery, () => Promise.resolve()), refused) // released lease: not live, no new failure
  assert.deepEqual(failures, [{ code: unknown.code, generation: 'old' }])
  // drain only observes: it does not wait for the live fresh operation
  assert.deepEqual(await draining, { status: 'drained' }); assert.equal(gate.snapshot().active, 1)
  actual.resolve(); await tick(); assert.equal(gate.snapshot().active, 0)
  gate.adopt(freshTicket, 'third'); gate.finish(gate.enter())
})

test('recovery does not wait; real native, parent effect and release ACK still hold the original completion; original native rejection is preserved', async () => {
  const gate = new ConversationLifetimes('old'), root = gate.enter(), delivery = register(gate, root)
  const native = deferred(), effect = deferred(), releaseAck = deferred(), nativeError = new Error('original native unknown')
  const nativeResult = native.promise.catch(error => error), receipt = { mode: 'agent_dispatch', event_cursor: 3, wait_process: 'original' }
  gate.claimNative(delivery, { deliveryId: 'delivery-a', target: 'bot-a', kind: 'notify' })
  gate.trackCompletion(root, effect.promise); gate.trackCompletion(root, releaseAck.promise)
  gate.trackNativeContinuation(delivery, receipt, native.promise)
  const originalDone = gate.operationCompletion(root)
  assert.throws(() => gate.assertCallback(delivery, {}), unknown)
  gate.finish(delivery); gate.finish(root); const ticket = gate.close()
  gate.recover(ticket, 'old', 'new'); gate.resume(ticket)
  assert.equal(gate.operationCompletion(root), originalDone); assert.equal(await settled(originalDone), false)
  native.reject(nativeError); assert.equal(await nativeResult, nativeError); await tick()
  assert.equal(gate.snapshot().unconfirmed, true) // unknown native outcome stays recorded
  effect.resolve(); await tick()
  releaseAck.reject(new Error('old ACK missing')); await tick()
  assert.equal(await settled(originalDone), false) // unknown native keeps the slot until the seat is observed settled
  assert.equal(gate.confirmNativeSettled(delivery, receipt), true); await originalDone
  assert.equal(gate.snapshot().active, 0); assert.equal(gate.snapshot().unconfirmed, false)
})

test('recovery refuses an invalid next generation id and keeps the current writer', async () => {
  const { gate, ticket } = await failedGeneration()
  for (const next of ['', 'invalid generation']) {
    assert.throws(() => gate.recover(ticket, 'old', next), refused)
    assert.deepEqual(gate.snapshot(), { generation: 'old', closed: true, active: 0, unconfirmed: true })
  }
  gate.recover(ticket, 'old', 'new')
  assert.deepEqual(gate.snapshot(), { generation: 'new', closed: false, active: 0, unconfirmed: false })
})

test('self-declared retired generation does not exempt a forged capability from current protocol failure', async () => {
  const { gate, delivery, failures, ticket } = await failedGeneration()
  gate.recover(ticket, 'old', 'new'); gate.resume(ticket)
  assert.throws(() => gate.invoke({ ...delivery }, 'delivery.words', { words: ['forged'] }), unknown)
  assert.equal(gate.snapshot().unconfirmed, true)
  assert.deepEqual(failures.map(value => value.generation), ['old', 'new'])
})

test('abnormal exit recovers at once while the dying operation keeps its real completion', async () => {
  const gate = new ConversationLifetimes('old'), root = gate.enter(), ticket = gate.close()
  const done = gate.operationCompletion(root)
  gate.recover(ticket, 'old', 'new'); gate.resume(ticket)
  assert.equal(gate.snapshot().active, 1); assert.equal(await settled(done), false)
  const next = gate.enter(); gate.finish(next)
  gate.finish(root); await done
  assert.deepEqual(gate.snapshot(), { generation: 'new', closed: false, active: 0, unconfirmed: false })
})

test('accepted transport native is not waited on by recovery and never sends again', async t => {
  const gate = new ConversationLifetimes('old'), root = gate.enter(), waiting = deferred()
  const delivery = gate.registerDelivery(root, { deliveryId: 'native-a', target: 'bot-a', kinds: [], dispatch() {} })
  let sends = 0
  const transport = new AitermTransport({ conversationAdmission: gate,
    waitProcess: () => waiting.promise, client: { async call(name) {
      if (name === 'pty_send') { sends++; return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1,
        wait_process: { executable: 'synthetic-only', args: [] } } } }
      assert.equal(name, 'pty_read')
      return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', turn_id: 'native-turn', text: 'original' } }
    }, async close() {} } })
  t.after(async () => { waiting.resolve({ outcome: 'done', turn_id: 'native-turn' }); await transport.close() })
  const result = transport.turn({ id: 'bot-a', session: 'bot-a' }, 'synthetic only', {
    queue: { groupId: 'native-a' }, conversationDelivery: delivery })
  await result.accepted
  const original = gate.operationCompletion(root), ticket = gate.close()
  gate.finish(root)
  gate.recover(ticket, 'old', 'new'); gate.resume(ticket)
  assert.equal(gate.operationCompletion(root), original); assert.equal(await settled(original), false)
  waiting.resolve({ outcome: 'done', turn_id: 'native-turn' })
  assert.equal(await result, 'original'); await original
  assert.equal(sends, 1)
})

test('unopened recovered candidate can be replaced with ordinary adopt', async () => {
  const { gate, ticket, callbacks } = await failedGeneration()
  gate.recover(ticket, 'old', 'candidate-a')
  // Runtime has reaped the failed restore/ready candidate; no root was ever admitted.
  gate.adopt(ticket, 'candidate-b')
  assert.throws(() => callbacks.onInterim(['late']), unknown)
  assert.deepEqual({ ...gate.snapshot(), unconfirmed: undefined }, { generation: 'candidate-b', closed: false, active: 0, unconfirmed: undefined })
  gate.finish(gate.enter())
})
