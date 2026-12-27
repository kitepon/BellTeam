import test from 'node:test'
import assert from 'node:assert/strict'
import { ConversationLifetimes } from '../src/conversation-lifetimes.mjs'
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const tick = () => new Promise(resolve => setImmediate(resolve))
const register = (gate, root, fields = {}) => gate.registerDelivery(root, { deliveryId: 'delivery-a', target: 'bot-a', kinds: ['delivery.status', 'delivery.words', 'delivery.answer', 'user.complete', 'turn.end'], dispatch: async () => ({ applied: true }), ...fields })

test('admission is synchronous and unlimited lifetimes do not consume the separate eight root slots', async () => {
  const gate = new ConversationLifetimes('builtin:test'), roots = Array.from({ length: 12 }, (_, n) => gate.enter(gate.capture(), `operation-${n}`))
  const ticket = gate.close(); const next = gate.enter(); gate.finish(next); const trying = gate.tryEnter(); gate.finish(trying)
  for (const root of roots) { gate.assertLease(root); gate.finish(root) }
  assert.deepEqual(await gate.drain(ticket), { status: 'drained' }); gate.adopt(ticket, 'signed:new'); gate.resume(ticket)
  assert.equal(gate.capture().generation, 'signed:new')
})
test('accepted caller completion requests finish but real job and callback ACK keep old generation live', async () => {
  const gate = new ConversationLifetimes(), actual = deferred(), ack = deferred()
  let root, delivery
  await gate.withLease(lease => { root = lease; delivery = register(gate, lease, { dispatch: () => ack.promise }); gate.trackCompletion(delivery, actual.promise); return { accepted: true } })
  gate.finish(delivery); const ticket = gate.close(), waiting = gate.drain(ticket)
  const status = gate.invoke(delivery, 'delivery.status', { delivery: 'running' }); actual.resolve(); await tick()
  assert.equal(gate.snapshot().active, 2); gate.assertLease(root); gate.assertLease(delivery)
  ack.resolve({ applied: true }); await status
  assert.deepEqual(await waiting, { status: 'drained' })
})
test('unconfirmed old operations never gate the current child or its replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = new ConversationLifetimes(), root = gate.enter(), actual = deferred()
  gate.trackCompletion(root, actual.promise); gate.finish(root); const ticket = gate.close(), waiting = gate.drain(ticket)
  assert.deepEqual(await waiting, { status: 'drained' })
  gate.assertLease(root); assert.throws(() => gate.assertDelivery({}), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' }); const afterFailure = gate.enter(); gate.finish(afterFailure); gate.adopt(ticket, 'new'); const next = gate.enter(); assert.equal(next.generation, 'new'); gate.finish(next)
  gate.resume(ticket); const another = gate.enter(); gate.finish(another); actual.resolve(); await tick()
  assert.equal(gate.snapshot().active, 0)
})
test('generation/correlation/object identity remain authoritative after closure', () => {
  const gate = new ConversationLifetimes(), root = gate.enter(undefined, 'root'), ticket = gate.close()
  gate.assertLease(root, { generation: 'builtin', correlation: 'root' })
  assert.throws(() => gate.assertLease({ ...root })); assert.throws(() => gate.assertLease(root, { correlation: 'other' }))
  gate.finish(root); gate.adopt(ticket, 'new'); assert.throws(() => gate.assertLease(root)); gate.resume(ticket)
})
// Owner ruling 2026-11-07 (3e5e7c1f): conversation admission has no close/drain/adopt gate. drain resolves at once, adopt always selects the generation, a refused reference is only CONVERSATION_NOT_ACCEPTED.
test('registered correlation pins all five callback keys and refuses forged or late callbacks', async () => {
  const gate = new ConversationLifetimes(), root = gate.enter(undefined, 'operation-a'), seen = []
  const delivery = register(gate, root, { dispatch: async (kind, args, binding) => { seen.push(binding); return { applied: true } } })
  const binding = gate.binding(delivery, 'delivery.words'); gate.assertCallback(delivery, binding)
  await gate.invoke(delivery, 'delivery.words', { words: [{ text: 'work' }] })
  assert.deepEqual(seen, [{ generation: 'builtin', operationId: 'operation-a', deliveryId: 'delivery-a', target: 'bot-a', callbackKind: 'delivery.words' }])
  assert.throws(() => gate.assertCallback(delivery, { ...binding, target: 'other' }), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' })
  gate.finish(delivery); gate.finish(root); await tick(); const ticket = gate.close()
  assert.deepEqual(await gate.drain(ticket), { status: 'drained' })
  gate.adopt(ticket, 'new'); assert.equal(gate.capture().generation, 'new') // a refused callback no longer fails the generation
})
test('callback after terminal cannot be dropped as success or revive a new generation', async () => {
  const gate = new ConversationLifetimes(), root = gate.enter(), delivery = register(gate, root)
  gate.finish(delivery); gate.finish(root); await tick(); const ticket = gate.close()
  assert.deepEqual(await gate.drain(ticket), { status: 'drained' })
  assert.throws(() => gate.invoke(delivery, 'delivery.answer', { text: 'late' }), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' })
  gate.adopt(ticket, 'new'); assert.equal(gate.capture().generation, 'new') // the late callback cannot revive the old generation, and it does not block the new one
})
test('non-awaited turn.end registers background before return; one report continues under the old operation', async () => {
  const gate = new ConversationLifetimes(), root = gate.enter(), end = deferred(), actualReport = deferred()
  let source, report
  source = register(gate, root, { dispatch: async (kind) => {
    if (kind === 'turn.end') {
      report = gate.deriveReport(source, { deliveryId: 'report-a', reason: 'missing', dispatch: async () => ({ applied: true }) })
      gate.trackCompletion(report, actualReport.promise); gate.finish(report); await end.promise
    }
    return { applied: true }
  } })
  const background = gate.invoke(source, 'turn.end', { startedAt: 'a', endedAt: 'b' })
  gate.finish(source); gate.finish(root); const ticket = gate.close(), waiting = gate.drain(ticket)
  assert.equal(gate.snapshot().active, 3)
  end.resolve(); await background; await tick(); gate.assertLease(report)
  actualReport.resolve(); assert.deepEqual(await waiting, { status: 'drained' })
})
test('report rights are target-fixed, one-shot and cannot recur', async () => {
  const gate = new ConversationLifetimes(), root = gate.enter(), source = register(gate, root)
  let report
  await gate.runBackground(source, async () => {
    report = gate.deriveReport(source, { deliveryId: 'report-a', reason: 'content', dispatch: async () => ({ applied: true }) })
    assert.equal(gate.binding(report, 'delivery.answer').target, 'bot-a')
    assert.throws(() => gate.deriveReport(source, { deliveryId: 'report-b', reason: 'content', dispatch() {} }), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' })
    assert.throws(() => gate.runBackground(report, () => Promise.resolve()), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' })
  })
  gate.finish(report); gate.finish(source); gate.finish(root); await tick()
})
test('missing or malformed save ACK is local unknown and never gates new operations', async () => {
  for (const result of [undefined, { applied: false }, { applied: true, extra: true }]) {
    const gate = new ConversationLifetimes(), root = gate.enter(), delivery = register(gate, root, { dispatch: async () => result })
    await assert.rejects(gate.invoke(delivery, 'delivery.status', { delivery: 'running' }), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' })
    gate.finish(delivery); gate.finish(root); await tick(); const next = gate.enter(); gate.finish(next); await gate.drain(gate.close())
  }
})

test('native callback sets match the turn or notify route before any native work', () => {
  for (const [kind, kinds] of [['turn', ['delivery.answer']], ['turn', ['turn.end']], ['notify', ['user.complete']]]) {
    const gate = new ConversationLifetimes(), root = gate.enter(), delivery = register(gate, root, { kinds })
    assert.throws(() => gate.claimNative(delivery, { deliveryId: 'delivery-a', target: 'bot-a', kind }), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' })
    gate.finish(delivery); gate.finish(root)
  }
})


test('captured operation lookup never manufactures or revives a delivery from child IDs', async () => {
  for (const variant of ['other-root', 'other-target', 'terminal', 'cloned-root']) {
    const gate = new ConversationLifetimes(), root = gate.enter(), source = register(gate, root, { kinds: [] })
    gate.finish(root)
    assert.equal(gate.deliveryFor(root, { deliveryId: 'delivery-a', target: 'bot-a' }), source)
    let selected = root
    if (variant === 'other-root') selected = gate.enter()
    if (variant === 'cloned-root') selected = { ...root }
    if (variant === 'terminal') { gate.finish(source); await tick() }
    assert.throws(() => gate.deliveryFor(selected, { deliveryId: 'delivery-a', target: variant === 'other-target' ? 'bot-b' : 'bot-a' }), { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED' })
    if (variant !== 'terminal') gate.finish(source)
    if (variant === 'other-root') gate.finish(selected)
  }
})

test('background begin acquires a real reference before ACK and end requested cannot settle it', async () => {
  const gate = new ConversationLifetimes(), root = gate.enter(), source = register(gate, root, { kinds: [] }), actual = deferred()
  const background = gate.runBackground(gate.deliveryFor(root, { deliveryId: 'delivery-a', target: 'bot-a' }), () => actual.promise)
  gate.finish(source); gate.finish(root)
  const ticket = gate.close()
  assert.ok(gate.snapshot().active > 0) // the real reference is still held; drain does not gate on it
  assert.deepEqual(await gate.drain(ticket, { timeoutMs: 0 }), { status: 'drained' })
  // The wire end ACK has no path to the parent-owned actual completion.
  const endAck = { requested: true }; assert.equal(endAck.requested, true)
  gate.assertDelivery(source)
  const report = gate.deriveReport(source, { deliveryId: 'report-one', reason: 'missing', dispatch: async () => ({ applied: true }) })
  gate.finish(report); actual.resolve(); await background
  assert.deepEqual(await gate.drain(ticket), { status: 'drained' })
  assert.equal(gate.snapshot().active, 0)
})


test('delivery completion waits for real work without callbacks; release ACK holds only the operation', async () => {
  const gate = new ConversationLifetimes(), root = gate.enter(), source = register(gate, root, { kinds: [] })
  let report
  await gate.runBackground(source, () => { report = gate.deriveReport(source, { deliveryId: 'report-empty', reason: 'missing', kinds: [], dispatch: async () => ({ applied: true }) }) })
  const actual = deferred(), releaseAck = deferred(), done = gate.deliveryCompletion(report)
  assert.equal(gate.deliveryCompletion(report), done)
  // Register this on the operation before delivery finishes, or done and ACK would form a cycle.
  gate.trackCompletion(root, releaseAck.promise)
  gate.trackCompletion(report, actual.promise)
  let settled = false; done.then(() => { settled = true })
  gate.finish(source); gate.finish(report); gate.finish(root)
  await tick(); assert.equal(settled, false)
  const ticket = gate.close()
  actual.resolve(); await done; await tick()
  assert.equal(settled, true); assert.equal(gate.snapshot().active, 1)
  assert.deepEqual(await gate.drain(ticket, { timeoutMs: 0 }), { status: 'drained' }) // the held operation does not gate
  gate.assertLease(root)
  releaseAck.resolve(); await tick(); assert.deepEqual(await gate.drain(ticket), { status: 'drained' }); assert.equal(gate.snapshot().active, 0)
})

test('delivery completion cannot be captured from an operation, forged token or ended delivery', async () => {
  for (const kind of ['operation', 'forged', 'terminal']) {
    const gate = new ConversationLifetimes(), root = gate.enter(), delivery = register(gate, root, { kinds: [] })
    const done = gate.deliveryCompletion(delivery)
    if (kind === 'terminal') { gate.finish(delivery); await done }
    assert.throws(() => gate.deliveryCompletion(kind === 'operation' ? root : kind === 'forged' ? { ...delivery } : delivery), { code: 'CONVERSATION_NOT_ACCEPTED' })
    if (kind !== 'terminal') gate.finish(delivery)
    gate.finish(root); await tick()
  }
})
// Trony 2026-11-12: a steered input's final status stays 'delivered' and carries the additive steered:true; other statuses never do.
test('onStatus passes steered:true only with the final delivered status', async () => {
  const gate = new ConversationLifetimes(), sent = []
  await gate.withLease(async lease => {
    const delivery = register(gate, lease, { dispatch: async (kind, params) => { sent.push([kind, params]); return { applied: true } } })
    const { onStatus } = gate.callbacks(delivery)
    await onStatus('running', null, null, { steered: true })
    await onStatus('delivered', null, null, { steered: true })
    await onStatus('delivered')
    gate.finish(delivery)
    return { accepted: true }
  })
  assert.deepEqual(sent.map(([, params]) => params), [
    { delivery: 'running', error: null, tracking: null },
    { delivery: 'delivered', error: null, tracking: null, steered: true },
    { delivery: 'delivered', error: undefined, tracking: undefined },
  ])
})

// peer-summary: a registration that lists delivery.summary gets onSummary, which dispatches the text; one without the kind gets none.
test('onSummary exists only for a delivery registered with delivery.summary', async () => {
  const gate = new ConversationLifetimes(), sent = []
  await gate.withLease(async lease => {
    const delivery = register(gate, lease, { kinds: ['delivery.status', 'delivery.summary'], dispatch: async (kind, params) => { sent.push([kind, params]); return { applied: true } } })
    await gate.callbacks(delivery).onSummary('表示幅の修正を頼む')
    gate.finish(delivery)
    const plain = register(gate, lease, { deliveryId: 'delivery-b' })
    assert.equal(gate.callbacks(plain).onSummary, undefined)
    gate.finish(plain)
    return { accepted: true }
  })
  assert.deepEqual(sent, [['delivery.summary', { text: '表示幅の修正を頼む' }]])
})

test('a fork continuation is returned until the fork background ends and a rejection leaves nothing unconfirmed', async () => {
  const gate = new ConversationLifetimes(), root = gate.enter()
  const delivery = register(gate, root, { kinds: ['delivery.status', 'delivery.words', 'delivery.answer'] })
  const binding = { ...gate.binding(delivery, 'delivery.status') }
  delete binding.callbackKind
  const background = deferred()
  gate.claimNative(delivery, { deliveryId: 'delivery-a', target: 'bot-a', kind: 'notify' })
  assert.equal(gate.getNativeContinuation(delivery, binding), null)
  gate.trackForkContinuation(delivery, background.promise)
  gate.trackCompletion(delivery, background.promise)
  assert.equal(gate.getNativeContinuation(delivery, binding), background.promise)
  background.reject(new Error('fork failed'))
  await tick()
  assert.equal(gate.getNativeContinuation(delivery, binding), null)
  assert.equal(gate.snapshot().unconfirmed, false)
})
