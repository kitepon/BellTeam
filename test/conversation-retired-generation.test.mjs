import test from 'node:test'
import assert from 'node:assert/strict'
import { ConversationLifetimes } from '../src/conversation-lifetimes.mjs'
import { createConversationExecutionEffects } from '../src/conversation-execution-effects.mjs'
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const tick = () => new Promise(resolve => setImmediate(resolve))
const register = (gate, root, dispatch = async () => ({ applied: true })) => gate.registerDelivery(root, {
  deliveryId: 'delivery', target: 'bot-a', kinds: ['delivery.status'], dispatch,
})

test('retired real completions survive candidate failure and current admission; old effects fail without new failure', async () => {
  let dispatches = 0, failures = 0
  const gate = new ConversationLifetimes('old', { onProtocolFailure: () => failures++ })
  const root = gate.enter(undefined, 'old-operation'), delivery = register(gate, root, async () => { dispatches++; return { applied: true } })
  const actual = deferred(), rootDone = gate.operationCompletion(root), deliveryDone = gate.deliveryCompletion(delivery)
  gate.claimNative(delivery, { deliveryId: 'delivery', target: 'bot-a', kind: 'notify' })
  const ticket = gate.close()
  gate.recoverFailedGeneration(ticket, 'old', 'candidate')
  gate.trackNativeContinuation(delivery, { mode: 'agent_dispatch', event_cursor: 1, wait_process: 'wait' }, actual.promise)
  gate.finish(delivery); gate.finish(root)
  assert.equal(gate.operationCompletion(root), rootDone); assert.equal(gate.deliveryCompletion(delivery), deliveryDone)
  gate.assertLease(root, { generation: 'old', correlation: 'old-operation' })
  gate.recoverFailedGeneration(ticket, 'candidate', 'new')
  gate.finish(gate.enter()) // the closed ticket and the live retired work do not gate admission
  gate.resume(ticket)
  assert.throws(() => gate.invoke(delivery, 'delivery.status', { delivery: 'running' }), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED', status: 503 })
  assert.throws(() => gate.claimNative(delivery, { deliveryId: 'delivery', target: 'bot-a', kind: 'notify' }))
  assert.throws(() => gate.registerDelivery(root, { deliveryId: 'new-delivery', target: 'bot-b', kinds: [], dispatch() {} }))
  assert.equal(dispatches, 0); assert.equal(failures, 0)
  assert.throws(() => gate.enter(undefined, 'old-operation'))
  const fresh = gate.enter(undefined, 'new-operation'); gate.finish(fresh)
  assert.equal(gate.snapshot().active, 2)
  let ended = false; rootDone.then(() => { ended = true }); await tick(); assert.equal(ended, false)
  // close only observes: it does not wait for the live retired reference
  assert.deepEqual(await gate.drainForClose(gate.close()), { status: 'drained' })
  assert.equal(ended, false); assert.equal(gate.snapshot().active, 2)
  actual.resolve(); await rootDone; await deliveryDone
  assert.equal(gate.snapshot().active, 0)
})

test('failure before retirement does not prevent fresh writer resume; close observes without waiting and the original error is kept', async () => {
  const gate = new ConversationLifetimes('old'), root = gate.enter(), actual = deferred()
  const original = new Error('dead writer'), delivery = register(gate, root, async () => { throw original })
  gate.trackCompletion(delivery, actual.promise)
  await assert.rejects(gate.invoke(delivery, 'delivery.status', { delivery: 'running' }), error => error === original)
  gate.finish(delivery); gate.finish(root)
  const ticket = gate.close(); gate.recoverFailedGeneration(ticket, 'old', 'new'); gate.resume(ticket)
  const fresh = gate.enter(); gate.finish(fresh)
  const closeTicket = gate.close()
  assert.deepEqual(await gate.drain(closeTicket), { status: 'drained' })
  assert.deepEqual(await gate.drainForClose(closeTicket, { timeoutMs: 0 }), { status: 'drained' })
  assert.equal(gate.snapshot().active, 2) // the real reference is still held
  actual.resolve(); await tick(); assert.equal(gate.snapshot().active, 0)
})

test('whole close observes both live generations and waits for none; adopt and recover are not gated by active work', async () => {
  const gate = new ConversationLifetimes('old'), old = gate.enter(), actual = deferred()
  gate.trackCompletion(old, actual.promise); gate.finish(old)
  const ticket = gate.close(); gate.recoverFailedGeneration(ticket, 'old', 'new'); gate.resume(ticket)
  const current = gate.enter(), next = deferred(); gate.trackCompletion(current, next.promise); gate.finish(current)
  const closeTicket = gate.close()
  assert.deepEqual(await gate.drainForClose(closeTicket), { status: 'drained' })
  assert.equal(gate.snapshot().active, 2); assert.equal(gate.snapshot().unconfirmed, false)
  actual.resolve(); next.resolve(); await tick(); assert.equal(gate.snapshot().active, 0)
})

test('fixed execution effect rejects genuine retired context before service access; cleanup keeps original lease', async () => {
  const gate = new ConversationLifetimes('old'), root = gate.enter()
  const ticket = gate.close(); gate.recoverFailedGeneration(ticket, 'old', 'new'); gate.resume(ticket)
  let serviceReads = 0
  const effect = createConversationExecutionEffects({ admission: gate, getServices: () => { serviceReads++; return {} }, getController: () => ({}) })
  await assert.rejects(effect('execution.shown.read', {}, { conversationLease: root, generation: 'old', operationId: root.correlation }),
    { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' })
  assert.equal(serviceReads, 0); gate.finish(root)
  const fresh = gate.enter(); gate.finish(fresh)
})

test('late callback on an actually released retired opaque returns original unknown without failing the current writer', async () => {
  const gate = new ConversationLifetimes('old'), root = gate.enter(), delivery = register(gate, root)
  const ticket = gate.close(); gate.recoverFailedGeneration(ticket, 'old', 'new'); gate.resume(ticket)
  gate.finish(delivery); gate.finish(root); await tick()
  assert.equal(gate.snapshot().active, 0)
  assert.throws(() => gate.invoke(delivery, 'delivery.status', { delivery: 'delivered' }),
    { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED', status: 503, outcome: 'outcome_unknown', effect: 'possible' })
  const fresh = gate.enter(); gate.finish(fresh)
})

test('old callback does not fail the current generation; drain does not wait and real cleanup still follows', async () => {
  const gate = new ConversationLifetimes('old'), root = gate.enter(), delivery = register(gate, root), actual = deferred()
  gate.trackCompletion(delivery, actual.promise); gate.finish(delivery); gate.finish(root)
  const ticket = gate.close(); gate.recoverFailedGeneration(ticket, 'old', 'new'); gate.resume(ticket)
  const closeTicket = gate.close()
  assert.deepEqual(await gate.drain(closeTicket), { status: 'drained' })
  assert.throws(() => gate.invoke(delivery, 'delivery.status', { delivery: 'running' }), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' })
  assert.equal(gate.snapshot().active, 2)
  actual.resolve(); await tick(); assert.equal(gate.snapshot().active, 0)
  gate.finish(gate.enter())
})
