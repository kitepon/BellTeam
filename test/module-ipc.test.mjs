import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { createModuleEndpoint, MODULE_CONCURRENCY, moduleFrameBytes } from '../src/module-ipc.mjs'
import { createModuleStreams, encodeModuleJson, moduleJsonBytes } from '../src/module-streams.mjs'

function pair() {
  const a = new EventEmitter(), b = new EventEmitter()
  for (const [local, peer] of [[a, b], [b, a]]) {
    local.connected = true
    local.send = (frame, callback) => queueMicrotask(() => { peer.emit('message', frame); callback() })
    local.disconnect = () => { local.connected = false; local.emit('disconnect') }
  }
  return [a, b]
}

test('a shared endpoint keeps root credit and real completion until the streamed result body ends', async t => {
  const [parent, child] = pair(), body = Promise.withResolvers()
  const a = createModuleEndpoint(parent, { streamed: true, errorPrefix: 'DIAGNOSTICS', validateResult: () => true,
    onRequest: () => assert.fail(), afterResult: () => body.promise })
  const b = createModuleEndpoint(child, { streamed: true, errorPrefix: 'DIAGNOSTICS', validateResult: () => true,
    onRequest: () => () => ({ streamed: true }) })
  t.after(() => { a.reaped(); b.reaped() })
  const request = a.call('root', 'list', {}, { generation: 'fixture' })
  assert.deepEqual(await request, { streamed: true })
  assert.equal(a.snapshot().root, 1)
  let complete = false; request.completion.then(() => { complete = true })
  await Promise.resolve(); assert.equal(complete, false)
  body.resolve(); await request.completion
  assert.equal(a.snapshot().root, 0)
})

test('RPC and chunk frames share an endpoint without consuming one another', async t => {
  const [parent, child] = pair(), chunks = []
  const a = createModuleEndpoint(parent, { streamed: true, errorPrefix: 'USAGE', validateResult: () => true, onRequest: () => assert.fail() })
  const b = createModuleEndpoint(child, { streamed: true, errorPrefix: 'USAGE', validateResult: () => true, onRequest: () => () => ({ applied: true }) })
  const sender = createModuleStreams(parent, { rpcFrames: true, onStream: () => assert.fail(), onFailure: assert.fail })
  const receiver = createModuleStreams(child, { rpcFrames: true, onFailure: assert.fail,
    onStream: async (_meta, body) => { for await (const bytes of body) chunks.push(bytes) } })
  t.after(() => { a.reaped(); b.reaped(); sender.close(); receiver.close() })
  const buffer = Buffer.alloc(700000, 'a')
  const [value] = await Promise.all([
    a.call('root', 'read', {}, { generation: 'fixture' }),
    sender.write([buffer], { lane: 'history', operation: 1, length: buffer.length }),
  ])
  assert.deepEqual(value, { applied: true })
  assert.deepEqual(Buffer.concat(chunks), buffer)
  assert.equal(a.snapshot().root, 0)
  assert.equal(receiver.snapshot().unconsumedBytes, 0)
})

test('legacy endpoints still reject a foreign stream and keep their error prefix', async t => {
  const endpoint = new EventEmitter(); endpoint.connected = true
  endpoint.send = (_frame, callback) => callback()
  endpoint.disconnect = () => { endpoint.connected = false; endpoint.emit('disconnect') }
  const rpc = createModuleEndpoint(endpoint, { errorPrefix: 'MEMBERS', validateResult: () => true, onRequest: () => () => null })
  t.after(() => rpc.reaped())
  endpoint.emit('message', { type: 'open', stream: 1, lane: 'history', operation: 1, length: 0 })
  assert.equal(endpoint.connected, false)
  await assert.rejects(rpc.call('root', 'read', {}, {}), { code: 'MEMBERS_IPC_DISCONNECTED' })
})

test('new module wire preserves HTTP error status while a legacy endpoint can retain its closed status set', async t => {
  for (const [status, statusCodes, expected] of [[426, undefined, 426], [500, undefined, 500], [502, undefined, 502], [500, [400, 403, 404, 409, 503], 503]]) {
    const [parent, child] = pair()
    const a = createModuleEndpoint(parent, { validateResult: () => true, onRequest: () => assert.fail(), statusCodes })
    const b = createModuleEndpoint(child, { validateResult: () => true, statusCodes,
      onRequest: () => () => { throw Object.assign(new Error('private message'), { code: 'USAGE_REJECTED', status }) } })
    t.after(() => { a.reaped(); b.reaped() })
    await assert.rejects(a.call('root', 'test', {}, {}), error => error.status === expected && error.code === 'USAGE_REJECTED' && error.message === 'USAGE_REJECTED')
  }
})

test('a body failure after metadata keeps credit and actual completion until the OS reaping barrier', async t => {
  const [parent, child] = pair(), body = Promise.withResolvers()
  const a = createModuleEndpoint(parent, { streamed: true, validateResult: () => true, onRequest: () => assert.fail(), afterResult: () => body.promise })
  const b = createModuleEndpoint(child, { streamed: true, validateResult: () => true, onRequest: () => () => ({ streamed: true }) })
  t.after(() => { a.reaped(); b.reaped() })
  const request = a.call('root', 'list', {}, {})
  await request
  let completed = false
  request.completion.then(() => { completed = true }, () => { completed = true })
  body.reject(new Error('stream disconnected'))
  await Promise.resolve(); await Promise.resolve()
  assert.equal(a.snapshot().root, 1)
  assert.equal(completed, false)
  const reaped = assert.rejects(request.completion, { code: 'MODULE_CHILD_EXITED' })
  a.reaped(); await reaped
})

test('parent drain holds incoming effects and result commit work after IPC disconnect', async t => {
  for (const bodyCommit of [false, true]) {
    const [parent, child] = pair(), work = Promise.withResolvers(), started = Promise.withResolvers()
    const a = createModuleEndpoint(parent, { validateResult: () => true,
      onRequest: () => async () => { started.resolve(); await work.promise; return {} },
      ...(bodyCommit ? { afterResult: () => { started.resolve(); return work.promise } } : {}),
    })
    const b = createModuleEndpoint(child, { validateResult: () => true, onRequest: () => () => ({}) })
    t.after(() => { a.reaped(); b.reaped() })
    const request = bodyCommit ? a.call('root', 'list', {}, {}) : b.call('effect', 'write', {}, {})
    request.catch(() => {}); request.completion.catch(() => {})
    await started.promise
    parent.disconnect()
    let settled = false; const draining = a.drainIncoming().then(() => { settled = true })
    await Promise.resolve(); await Promise.resolve(); assert.equal(settled, false)
    work.resolve(); await draining; assert.equal(settled, true)
  }
})

test('JSONの符号化は小さな断片を枠の上限までまとめ、行数に比例した枠を作らない', async () => {
  const rows = Array.from({ length: 20000 }, (_, index) => ({ id: `row-${index}`, at: '2026-11-04T08:00:00+09:00', text: '日本語', images: [] }))
  const iterable = { async *[Symbol.asyncIterator]() { yield* rows } }
  const chunks = []
  for await (const chunk of encodeModuleJson(iterable)) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  assert.deepEqual(JSON.parse(body.toString('utf8')), rows)
  assert.ok(chunks.length <= Math.ceil(body.length / (256 * 1024)) + 1, `${chunks.length} chunks`)
})

test('the one-pass JSON bytes equal the incremental encoding, and a stream, a promise in an array or a very large value is left to the incremental encoder', async () => {
  const incremental = async value => { const chunks = []; for await (const chunk of encodeModuleJson(value)) chunks.push(chunk); return Buffer.concat(chunks) }
  const values = [null, 0, -0, 1e21, NaN, 'a"b\\\n\u2028', '\ud800', true, [], {}, [[], {}, [null]], { a: undefined, b: null, 'k"\n': [1, 'x', { c: false }] },
    { at: new Date(0), bytes: Buffer.from('ab'), set: new Set([1]), map: new Map([[1, 2]]), promise: Promise.resolve(1) },
    { members: Array.from({ length: 50 }, (_, i) => ({ id: `bot-${i}`, name: `日本語${i}`, avatar: null, nested: { list: [i, `${i}`] } })) }]
  for (const value of values) assert.deepEqual(moduleJsonBytes(value), await incremental(value), JSON.stringify(value))
  for (const value of [undefined, [undefined], [() => {}], new Array(2)]) {
    assert.throws(() => moduleJsonBytes(value), { code: 'CONVERSATION_JSON_INVALID' })
    await assert.rejects(incremental(value), { code: 'CONVERSATION_JSON_INVALID' })
  }
  const stream = { async *[Symbol.asyncIterator]() { yield 1 } }
  assert.equal(moduleJsonBytes(stream), null)
  assert.equal(moduleJsonBytes({ rows: [{ page: stream }] }), null)
  assert.equal(moduleJsonBytes([Promise.resolve(1)]), null)
  assert.equal(moduleJsonBytes(['x'.repeat(4 * 1024 * 1024)]), null)
})

test('a call\'s params and a result\'s value are written out once per side to be measured, and the frame size is still exact', async t => {
  const [parent, child] = pair()
  const counted = fields => { let writes = 0; return { value: Object.defineProperty({ ...fields }, 'toJSON', { value() { writes++; return fields } }), writes: () => writes } }
  const params = counted({ text: '日本語'.repeat(100) }), answer = counted({ rows: Array.from({ length: 50 }, (_, i) => ({ i })) })
  const a = createModuleEndpoint(parent, { validateResult: () => true, onRequest: () => assert.fail() })
  const b = createModuleEndpoint(child, { validateResult: () => true, onRequest: () => async () => answer.value })
  t.after(() => { a.reaped(); b.reaped() })
  await a.call('root', 'read', params.value, {})
  assert.deepEqual([params.writes(), answer.writes()], [2, 2])
  for (const [message, key] of [[{ type: 'call', kind: 'root', id: 7, method: 'read', params: { a: ['é', null] }, context: { x: 1 } }, 'params'],
    [{ type: 'result', kind: 'root', id: 7, ok: true, value: null }, 'value'], [{ type: 'result', kind: 'effect', id: 9, ok: true, value: 'x'.repeat(70000) }, 'value']])
    assert.equal(moduleFrameBytes(message, key, Buffer.byteLength(JSON.stringify(message[key]))), Buffer.byteLength(JSON.stringify(message)))
})

test('shared business lanes admit 64 each, root overflow waits and the others reject, and retain completion independently of control', async t => {
  const [parent, child] = pair(), held = Promise.withResolvers()
  const a = createModuleEndpoint(parent, { validateResult: () => true, onRequest: () => assert.fail() })
  const b = createModuleEndpoint(child, { validateResult: () => true, onRequest: () => () => held.promise })
  t.after(() => { held.resolve({}); a.reaped(); b.reaped() })
  const calls = []
  for (const [kind, limit] of [['root', MODULE_CONCURRENCY], ['effect', MODULE_CONCURRENCY], ['callback', MODULE_CONCURRENCY], ['projection', 1], ['control', 16]]) {
    calls.push(...Array.from({ length: limit }, () => a.call(kind, 'fixture', {}, kind === 'control' ? null : {})))
    if (kind === 'root') calls.push(a.call(kind, 'overflow', {}, {}))
    else await assert.rejects(a.call(kind, 'overflow', {}, kind === 'control' ? null : {}), { code: 'MODULE_IPC_CAPACITY', outcome: 'not_accepted' })
    assert.equal(a.snapshot()[kind], limit)
  }
  held.resolve({}); await Promise.all(calls.map(call => call.completion))
  for (const kind of ['root', 'effect', 'callback', 'projection', 'control']) assert.equal(a.snapshot()[kind], 0)
})

// BugHub ef83d4ee: 123 avatar reads at once must wait for the 64 slots, not fail with 503.
test('root calls beyond 64 wait in order, all resolve, and the in-flight count never passes 64', async t => {
  const [parent, child] = pair(); let live = 0, peak = 0; const release = []
  const a = createModuleEndpoint(parent, { validateResult: () => true, onRequest: () => assert.fail() })
  const b = createModuleEndpoint(child, { validateResult: () => true, onRequest: () => () => { peak = Math.max(peak, ++live); return new Promise(resolve => release.push(() => { live--; resolve({}) })) } })
  t.after(() => { a.reaped(); b.reaped() })
  const order = [], calls = Array.from({ length: 130 }, (_, index) => a.call('root', 'read', { index }, {}).then(() => order.push(index)))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(a.snapshot().root, MODULE_CONCURRENCY); assert.equal(release.length, MODULE_CONCURRENCY)
  while (order.length < 130) { release.splice(0).forEach(done => done()); await new Promise(resolve => setImmediate(resolve)) }
  await Promise.all(calls)
  assert.equal(peak, MODULE_CONCURRENCY); assert.equal(a.snapshot().root, 0)
  assert.deepEqual([...order].sort((x, y) => x - y), Array.from({ length: 130 }, (_, index) => index))
})

test('a root waiter past its own timeout fails not_accepted without being sent, and leaves the queue', async t => {
  const [parent, child] = pair(), sent = []
  const a = createModuleEndpoint(parent, { validateResult: () => true, onRequest: () => assert.fail() })
  const b = createModuleEndpoint(child, { validateResult: () => true, onRequest: message => { sent.push(message.params.index); return () => new Promise(() => {}) } })
  t.after(() => { a.reaped(); b.reaped() })
  Array.from({ length: MODULE_CONCURRENCY }, (_, index) => a.call('root', 'read', { index }, {}, { timeout: 5000 }).catch(() => {}))
  const late = a.call('root', 'read', { index: 'late' }, {}, { timeout: 30 })
  await assert.rejects(late, { code: 'MODULE_IPC_TIMEOUT', outcome: 'not_accepted' })
  assert.equal(sent.includes('late'), false); assert.equal(a.snapshot().root, MODULE_CONCURRENCY)
})

test('a slot held by an in-flight call that already timed out still reaches the next waiter when its result arrives', async t => {
  const [parent, child] = pair(), gates = []
  const a = createModuleEndpoint(parent, { validateResult: () => true, onRequest: () => assert.fail() })
  const b = createModuleEndpoint(child, { validateResult: () => true, onRequest: () => () => new Promise(resolve => gates.push(resolve)) })
  t.after(() => { a.reaped(); b.reaped() })
  const first = a.call('root', 'read', {}, {}, { timeout: 20 })
  const rest = Array.from({ length: MODULE_CONCURRENCY - 1 }, () => a.call('root', 'read', {}, {}))
  await assert.rejects(first, { code: 'MODULE_IPC_TIMEOUT' })
  const waiter = a.call('root', 'read', {}, {})
  await new Promise(resolve => setImmediate(resolve)); assert.equal(gates.length, MODULE_CONCURRENCY)
  gates[0]({}); await first.completion
  await new Promise(resolve => setImmediate(resolve)); assert.equal(gates.length, MODULE_CONCURRENCY + 1)
  gates.slice(1).forEach(done => done({})); await Promise.all([waiter, ...rest])
})

test('a lost connection drains every waiting root call as not_accepted', async t => {
  const [parent, child] = pair()
  const a = createModuleEndpoint(parent, { validateResult: () => true, onRequest: () => assert.fail() })
  const b = createModuleEndpoint(child, { validateResult: () => true, onRequest: () => () => new Promise(() => {}) })
  t.after(() => { a.reaped(); b.reaped() })
  Array.from({ length: MODULE_CONCURRENCY }, () => a.call('root', 'read', {}, {}).catch(() => {}))
  const waiter = a.call('root', 'read', {}, {})
  a.fail()
  await assert.rejects(waiter, { code: 'MODULE_IPC_DISCONNECTED', outcome: 'not_accepted' })
})

// a399: the two halves ship apart; a result one side cannot read is that call's failure, not the channel's.
test('a result this side cannot read fails that call only and the channel keeps working', async t => {
  const [parent, child] = pair(), disconnected = []
  const a = createModuleEndpoint(parent, { errorPrefix: 'USAGE', onRequest: () => assert.fail(), onDisconnect: () => disconnected.push('parent'),
    validateResult: (_kind, method, value) => method !== 'newer' && value.ok === true })
  const b = createModuleEndpoint(child, { errorPrefix: 'USAGE', validateResult: () => true, onDisconnect: () => disconnected.push('child'),
    onRequest: message => () => message.method === 'newer' ? { ok: true, added: 1 } : { ok: true } })
  t.after(() => { a.reaped(); b.reaped() })
  const refused = a.call('root', 'newer', {}, { generation: 'fixture' })
  await assert.rejects(refused, { code: 'USAGE_RESULT_INVALID', outcome: 'unknown', status: 503 })
  await assert.rejects(refused.completion, { code: 'USAGE_RESULT_INVALID' })
  assert.equal(a.snapshot().root, 0)
  assert.deepEqual(await a.call('root', 'read', {}, { generation: 'fixture' }), { ok: true })
  assert.deepEqual(disconnected, [])
})

test('a per-endpoint payloadLimit carries a business message above 16 MiB, the default endpoint still refuses it, and the limit cannot go below the default', async t => {
  const big = { text: 'x'.repeat(20 * 1024 * 1024) }, limit = 40 * 1024 * 1024
  for (const [payloadLimit, accepted] of [[limit, true], [undefined, false]]) {
    const [parent, child] = pair()
    const a = createModuleEndpoint(parent, { errorPrefix: 'FIX', validateResult: () => true, onRequest: () => assert.fail(), ...(payloadLimit ? { payloadLimit } : {}) })
    const b = createModuleEndpoint(child, { errorPrefix: 'FIX', validateResult: () => true, onRequest: message => () => ({ length: message.params.text.length }), ...(payloadLimit ? { payloadLimit } : {}) })
    t.after(() => { a.reaped(); b.reaped() })
    const request = a.call('root', 'echo', big, { generation: 'fixture' })
    if (accepted) assert.deepEqual(await request, { length: big.text.length })
    else await assert.rejects(request, { code: 'FIX_IPC_MESSAGE_LIMIT' })
  }
  assert.throws(() => createModuleEndpoint(pair()[0], { validateResult: () => true, onRequest: () => assert.fail(), payloadLimit: 1024 }), /MODULE_PAYLOAD_LIMIT_INVALID/u)
})

const MiB = 1024 * 1024
// A pipe that delivers one frame per tick in order and reports it flushed only then, so unsent bytes pile up as on a real channel (pair() flushes at once).
function slowPair() {
  const a = new EventEmitter(), b = new EventEmitter()
  for (const [local, peer] of [[a, b], [b, a]]) {
    let tail = Promise.resolve()
    local.connected = true
    local.send = (frame, callback) => { tail = tail.then(() => new Promise(resolve => setTimeout(() => { peer.emit('message', frame); callback(); resolve() }, 2))) }
    local.disconnect = () => { local.connected = false; local.emit('disconnect') }
  }
  return [a, b]
}
const linked = (t, onParent = () => assert.fail(), onChild = () => () => ({ ok: true })) => {
  const [parent, child] = slowPair(), options = { errorPrefix: 'FIX', validateResult: () => true }
  const a = createModuleEndpoint(parent, { ...options, onRequest: onParent })
  const b = createModuleEndpoint(child, { ...options, onRequest: message => onChild(message, b) })
  t.after(() => { a.reaped(); b.reaped() })
  return { a, parent }
}
const text = mib => ({ text: 'x'.repeat(mib * MiB) })

test('large roots beyond the byte budget wait and all resolve, and an effect result still fits meanwhile', async t => {
  const half = 'y'.repeat(MiB / 2)
  const { a } = linked(t, () => async () => ({ half }),
    (message, b) => async () => ({ n: (await b.call('effect', 'read', {}, { operation: message.id })).half.length }))
  const results = await Promise.all(Array.from({ length: 12 }, () => a.call('root', 'run', text(9), { generation: 'fixture' })))
  assert.deepEqual(results, Array(12).fill({ n: half.length }))
})

test('a small root behind an expired large head is issued, and disconnect rejects byte waiters', async t => {
  const { a, parent } = linked(t)
  const call = (mib, options) => a.call('root', 'run', text(mib), { generation: 'fixture' }, options)
  const first = [call(15), call(15), call(15)]
  const head = assert.rejects(call(15, { timeout: 1 }), { code: 'FIX_IPC_TIMEOUT', outcome: 'not_accepted' })
  const follower = call(1)
  await head
  assert.deepEqual(await follower, { ok: true })
  await Promise.all(first)
  const issued = [call(15), call(15), call(15)], waiting = call(15)
  const rejected = assert.rejects(waiting, { code: 'FIX_IPC_DISCONNECTED', outcome: 'not_accepted' })
  for (const entry of issued) entry.catch(() => {})
  parent.disconnect()
  await rejected
})

// Results stay in flight until flush(), so the sender's byte budget stays taken.
function held() {
  const [a, b] = pair(), frames = [], pass = b.send
  b.send = (frame, callback) => { frames.push(frame); if (frame.type === 'result') parked.push(() => pass(frame, callback)); else pass(frame, callback) }
  const parked = []
  return { a, b, frames, flush: () => { for (const deliver of parked.splice(0)) deliver() } }
}
const BIG = 'x'.repeat(15 * 1024 * 1024)
const turn = () => new Promise(resolve => setImmediate(resolve))
async function answering(t, answer) {
  const wire = held(), finished = []
  const caller = createModuleEndpoint(wire.a, { validateResult: () => true, onRequest: () => () => ({}) })
  const answerer = createModuleEndpoint(wire.b, { validateResult: () => true, onRequest: message => {
    const operation = () => answer(message.method)
    operation.finish = () => finished.push(message.method)
    return operation
  } })
  t.after(() => { caller.reaped(); answerer.reaped() })
  return { ...wire, caller, answerer, finished, results: () => wire.frames.filter(f => f.type === 'result' && f.kind === 'root').map(f => f.id) }
}

test('root results that do not fit wait in order; small and error replies do not pass them', async t => {
  let measured = 0
  const run = await answering(t, method => {
    if (method === 'small') return { ok: true }
    if (method === 'broken') throw Object.assign(new Error('x'), { code: 'BROKEN', status: 500 })
    return method === 'counted' ? { toJSON: () => { measured++; return { body: BIG } } } : { body: BIG }
  })
  const call = method => run.caller.call('root', method, {}, {})
  const calls = []
  for (const method of ['a', 'b', 'c', 'd', 'counted', 'small', 'broken']) { calls.push(call(method)); calls.at(-1).catch(() => {}); await turn() }
  const outcome = Promise.allSettled(calls)
  assert.deepEqual(run.results(), [1, 2, 3, 4])
  // The frames that cannot wait still pass, and no new root is issued from this side.
  await run.answerer.call('effect', 'secret', {}, {})
  const nested = run.answerer.call('root', 'back', {}, {}); nested.catch(() => {})
  assert.equal(run.frames.some(f => f.type === 'call' && f.kind === 'root'), false)
  await turn()
  assert.equal(measured, 1) // one write serves the value check and the frame size; a release never measures a waiting frame again
  while (run.caller.counts.root) { run.flush(); await turn() }
  assert.deepEqual(run.results(), [1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual((await outcome).map(r => r.status), [...Array(6).fill('fulfilled'), 'rejected'])
  assert.equal((await outcome)[6].reason.code, 'BROKEN')
})

test('a disconnect ends a waiting result at once and its operation finishes', async t => {
  const run = await answering(t, () => ({ body: BIG }))
  for (const method of ['a', 'b', 'c', 'd', 'e']) run.caller.call('root', method, {}, {}).catch(() => {})
  for (let i = 0; i < 5; i++) await turn()
  assert.deepEqual(run.finished, [])
  run.b.disconnect()
  await turn()
  assert.deepEqual(run.finished, ['e'])
  run.flush()
  await run.answerer.drainIncoming()
})
