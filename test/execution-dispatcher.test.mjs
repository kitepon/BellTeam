import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createExecutionDispatcher, EXECUTION_METHODS, EXECUTION_NATIVE_METHODS, EXECUTION_SEAT_STREAM_FENCED_SEND } from '../src/execution-dispatcher.mjs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AitermGenerationClient } from '../src/aiterm-generation-client.mjs'
import { MembersAdmission } from '../src/members-admission.mjs'
import { createExecutionFacade } from '../src/execution-facade.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const tick = () => new Promise(resolve => setImmediate(resolve))
const bot = { id: 'bot-synthetic', session: 'bot-synthetic', harness: 'codex', project: '/synthetic' }
const request = (method, ...args) => ({ method, args })
async function fixture(t, nativeCall, { handoff, generation = 'first', waitProcess = async () => ({ outcome: 'done', turn_id: 'turn' }), continuation, harnessCli, nativePin, initialize = true, limits = [], remote = null } = {}) {
  const storageRoot = await mkdtemp(join(tmpdir(), 'execution-factory-'))
  t.after(() => rm(storageRoot, { recursive: true, force: true }))
  const bots = new Map([[bot.id, bot]]), calls = []
  bots.refresh = async () => {}
  let closes = 0
  const ports = { native: { async call(name, args, options) {
    calls.push(name)
    if (nativeCall) { const value = await nativeCall(name, args, options); if (value !== undefined) return value }
    if (name === 'pty_list') return { content: [{ type: 'text', text: `${bot.session}\tstub` }] }
    if (name === 'pty_observe') return { structuredContent: { exists: true, state: 'idle' } }
    if (name === 'pty_send') return { structuredContent: { mode: 'agent_dispatch', session_id: bot.session,
      vendor: 'codex', launch_id: 'a'.repeat(32), event_cursor: 1, wait_process: { executable: 'stub', args: [] } } }
    if (name === 'pty_read') return { structuredContent: { schema: 'aiterm.pty-read-result.v1', mode: 'agent_transcript', text: 'synthetic answer', turn_id: 'turn' } }
    throw Error(`unexpected ${name}`)
  }, ...(nativePin ? { pin: nativePin } : {}), async close() { closes++ } }, bots, rooms: {}, membersAdmission: new MembersAdmission(),
    configurationStorage: { root: join(storageRoot, 'intents'), ownerUid: process.getuid() }, access: { assertWorkAllowed() {} },
    seat: { waitProcess },
    observer: { report() {} }, diagnostics: { record() {} }, ...(continuation ? { continuation } : {}), ...(harnessCli ? { harnessCli } : {}) }
  if (limits.length) await writeFile(join(storageRoot, 'harness-accounts.json'),
    JSON.stringify({ schema: 'bellteam.harness-accounts.v1', limits }))
  if (remote) {
    bots.launchContext = async () => ({})
    Object.assign(ports, { terminals: { connection: { target: remote.target, remoteFor: remote.remoteFor } }, ingress: { seatCredential: {} } })
    await writeFile(join(storageRoot, 'execution-runtime-launches.json'), JSON.stringify({ launches: remote.launches }))
  }
  const engine = createExecutionDispatcher({ generation, ports, handoff })
  t.after(async () => {
    try { await engine.control('quiesce', { timeoutMs: 200 }); await engine.disconnect() } catch {}
  })
  if (initialize) await engine.control('initialize')
  return { engine, ports, bots, calls, closes: () => closes }
}

test('factory owns real engine and preserves synchronous projections; retire fences captured calls without closing shared native', async t => {
  const f = await fixture(t)
  const project = f.engine.project
  assert.equal(project(request('transport.session', bot)), bot.session)
  assert.equal(project(request('transport.isIdle', bot.id)), true)
  assert.throws(() => f.engine.validateRequest(request('transport.dispatch', bot, 'body')), { code: 'EXECUTION_REQUEST_INVALID' })
  assert.throws(() => f.engine.project(request('constructor.constructor')), { code: 'EXECUTION_REQUEST_INVALID' })
  assert.ok(EXECUTION_METHODS.dispatch.includes('administration.remove'))
  await f.engine.control('quiesce')
  const handoff = f.engine.exportState()
  await f.engine.disconnect()
  assert.equal(f.closes(), 0)
  assert.throws(() => project(request('transport.session', bot)), { code: 'EXECUTION_NOT_ACCEPTING' })
  const next = await fixture(t, null, { generation: 'second', handoff })
  assert.equal(next.engine.project(request('transport.session', bot)), bot.session)
})

test('the parent accounts facade can clear a legacy observation on only the selected slot', async t => {
  const legacy = { harness: 'claude', scope: 'all', since: '2026-11-30T20:00:00.000Z', resetAt: null, resetSource: null }
  const slots = ['1st', '2nd']
  const { engine, ports } = await fixture(t, null, { limits: slots.map(slot => ({ ...legacy, slot })) })
  const { accounts } = createExecutionFacade({ getController: () => ({ ...engine, close: engine.disconnect }), client: ports.native,
    membersAdmission: ports.membersAdmission, requestStop() {}, watchQueue: () => () => {} })
  const [{ scope, limitId }] = (await accounts.list()).harnesses[0].slots[0].limits
  await assert.rejects(accounts.resetLimits('other', [{ scope, limitId }]), { code: 'ACCOUNT_SLOT_INVALID' })
  await assert.rejects(accounts.resetLimits('1st', [{ scope }]), { code: 'ACCOUNT_LIMIT_RESET_INVALID' })
  assert.deepEqual(await accounts.resetLimits('1st', [{ scope, limitId }]), { slot: '1st', clearedScopes: ['all'], limits: [] })
  const [second] = (await accounts.list()).harnesses[0].slots[1].limits
  assert.notEqual(second.limitId, limitId)
  assert.deepEqual(await accounts.resetLimits('2nd', [{ scope, limitId }]), { slot: '2nd', clearedScopes: [], limits: [second] })
})

test('the parent reads the slot in use through the real accounts facade, also while the engine quiesces (summary sign-in)', async t => {
  const { engine, ports } = await fixture(t)
  const { accounts } = createExecutionFacade({ getController: () => ({ ...engine, close: engine.disconnect }), client: ports.native,
    membersAdmission: ports.membersAdmission, requestStop() {}, watchQueue: () => () => {} })
  assert.ok(['1st', '2nd'].includes(await accounts.effectiveSlot('claude', 'sonnet')))
  await engine.control('quiesce')
  assert.ok(['1st', '2nd'].includes(await accounts.effectiveSlot('claude', 'sonnet')))
})

test('an open keeper call does not hold up a quiesce or the exit of the engine', async t => {
  let kept = 0
  const { engine } = await fixture(t, name => name === 'ensure_forward' ? (kept++, new Promise(() => {})) : undefined, { remote: {
    remoteFor: async () => ({ remote: { host: 'mac' }, forward: { id: 'mac' }, revision: 'r1' }),
    launches: { 'bot-remote-1st-fallback': { route: 'remote', botId: 'bot-remote', target: 'mac-1\n/work' } } } })
  await tick(); assert.equal(kept, 1)
  await engine.control('quiesce', { timeoutMs: 200 })
  await engine.disconnect()
})

test('the engine native allowlist lets the machine seat stream_send through (a471-card-missing)', async t => {
  const f = await fixture(t, name => name === 'stream_send' ? { structuredContent: { accepted: 1 } } : undefined)
  assert.deepEqual(await f.engine.dispatch(request('transport.streamSend', bot, { lines: [{ type: 'control_response' }] })), { accepted: 1 })
  assert.ok(f.calls.includes('stream_send'))
})

test('seat capabilities use only a pinned resident schema with matching observed identity', async t => {
  const session_id = bot.session
  const launch_id = 'a'.repeat(32)
  const harness = 'codex-machine'
  const calls = []
  let listedLaunch = launch_id
  let hasSchemas = true
  const f = await fixture(t, null, { nativePin: () => ({
    generation: 'resident-1',
    async call(tool) {
      calls.push(tool)
      if (tool === 'pty_observe') {
        return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id, launch_id, harness, exists: true, state: 'idle' } }
      }
      assert.equal(tool, 'pty_list')
      return { structuredContent: { schema: 'aiterm.pty-list-result.v1', sessions: [{ session_id, launch_id: listedLaunch, harness }] } }
    },
    ...(hasSchemas ? { readToolSchemas: async () => {
      calls.push('tools/list')
      return [{ name: 'stream_read', inputSchema: { type: 'object', properties: {
        session_id: { type: 'string' }, cursor: { type: 'string' }, max_lines: { type: 'integer' }, wait_ms: { type: 'integer' },
      } } }]
    } } : {}),
    release() { calls.push('release') },
  }) })
  const read = target => f.engine.dispatch(request('transport.seatCapabilities', target))
  const local = await read(bot)
  assert.equal(local.launch_id, launch_id)
  assert.equal(local.evidence.runtime.generation, 'resident-1')
  assert.equal(local.capabilities.stream_read.status, 'supported')
  assert.equal(local.capabilities.stream_answer.status, 'unavailable')
  assert.deepEqual(calls.splice(0), ['pty_observe', 'pty_list', 'tools/list', 'release'])

  listedLaunch = 'b'.repeat(32)
  assert.equal((await read(bot)).capabilities.stream_read.status, 'unavailable')
  assert.deepEqual(calls.splice(0), ['pty_observe', 'pty_list', 'release'])
  const remoteBot = { ...bot, terminalId: 'remote-host', projectRoot: '/workspace' }
  f.bots.set(bot.id, remoteBot)
  listedLaunch = launch_id
  const remote = await read(remoteBot)
  assert.equal(remote.evidence.runtime.route, 'remote')
  assert.equal(remote.capabilities.stream_read.status, 'unavailable')
  assert.deepEqual(calls.splice(0), ['pty_observe', 'release'])
  f.bots.set(bot.id, bot)
  hasSchemas = false
  assert.equal((await read(bot)).capabilities.stream_read.status, 'unavailable')
  assert.deepEqual(calls, ['pty_observe', 'release'])
})

test('the initial pinned native client proves built-in seat capabilities without a generation hash', async t => {
  const launch_id = 'a'.repeat(32), harness = 'claude-machine', session_id = bot.session
  const row = { launch_id, harness, session_id }
  const calls = []
  const string = { type: 'string' }, integer = { type: 'integer' }
  const tools = [
    { name: 'stream_read', inputSchema: { type: 'object', properties: {
      session_id: string, cursor: string, max_lines: integer, wait_ms: integer,
    } } },
    { name: 'claude_approval', inputSchema: { type: 'object', properties: {
      session_id: string, observed_prompt_digest: string, action: { enum: ['inspect', 'respond'] },
      approval_choice: { enum: ['approve_once', 'deny'] },
    } } },
  ]
  const client = {
    async call(name) {
      calls.push(name)
      if (name === 'pty_observe') return { structuredContent: {
        schema: 'aiterm.pty-observe-result.v1', ...row, exists: true, state: 'idle',
      } }
      assert.equal(name, 'pty_list')
      return { structuredContent: { schema: 'aiterm.pty-list-result.v1', sessions: [row] } }
    },
    async readToolSchemas() { calls.push('tools/list'); return tools },
  }
  const native = new AitermGenerationClient({ client, runtimeCapture: null })
  const f = await fixture(t, null, { nativePin: () => native.pin() })
  const result = await f.engine.dispatch(request('transport.seatCapabilities', bot))
  assert.deepEqual(result.evidence.runtime, { ok: true, reason: null, route: 'local', generation: null, scope: 'resident' })
  assert.equal(result.capabilities.stream_read.status, 'supported')
  assert.equal(result.capabilities.approval_inspect_respond.status, 'supported')
  assert.deepEqual(calls, ['pty_observe', 'pty_list', 'tools/list'])
  assert.equal(native.references()[0].references, 0)
})

test('the dedicated bound send advertises the fence and will not strip or omit the launch ID', async t => {
  const launch_id = 'a'.repeat(32)
  const lines = [{ type: 'response', request_id: 'r', result: {} }]
  const writes = []
  const f = await fixture(t, (name, args) => {
    if (name !== 'stream_send') return
    writes.push(args)
    return { structuredContent: { schema: 'aiterm.stream-send.v1', session_id: bot.session, launch_id,
      accepted: 1, consumed: true, items: [{ type: 'response', request_id: 'r', input_cursor: 17 }] } }
  })
  assert.equal(EXECUTION_SEAT_STREAM_FENCED_SEND, true)
  const send = input => f.engine.dispatch(request('transport.streamSendBound', bot, input))
  await assert.rejects(send({ lines }), { code: 'STREAM_SEND_INVALID', effect: 'not_started' })
  assert.deepEqual(writes, [])
  assert.equal((await send({ lines, expected_launch_id: launch_id })).accepted, 1)
  assert.deepEqual(writes, [{ session_id: bot.session, lines, expected_launch_id: launch_id }])
})

test('a521: the engine dispatches readSeatImage and image_read passes its native allowlist', async t => {
  const data = Buffer.from('png-bytes')
  const f = await fixture(t, name => name === 'image_read' ? { structuredContent: { chunk_base64: data.toString('base64'), offset: 0, total_bytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'), mime_type: 'image/png', path: '/a.png' } } : undefined)
  assert.ok((await f.engine.dispatch(request('transport.readSeatImage', bot, '/a.png', 1024))).equals(data))
  assert.ok(f.calls.includes('image_read'))
})

test('quiesce does not retire an actual native read after its caller has stopped waiting, and old engine can resume', async t => {
  const read = deferred()
  const f = await fixture(t, name => name === 'pty_observe' ? read.promise : undefined)
  const operation = f.engine.dispatch(request('transport.observe', bot))
  await tick()
  await assert.rejects(f.engine.control('quiesce', { timeoutMs: 0 }), { code: 'EXECUTION_BUSY' })
  assert.throws(() => f.engine.exportState(), { code: 'EXECUTION_BUSY' })
  assert.throws(() => f.engine.dispatch(request('transport.observe', bot)), { code: 'EXECUTION_NOT_ACCEPTING' })
  await assert.rejects(f.engine.disconnect(), { code: 'EXECUTION_BUSY' })
  assert.deepEqual(await f.engine.control('resume'), { resumed: true })
  read.resolve({ structuredContent: { exists: true, state: 'idle' } }); await operation
  await f.engine.control('quiesce')
  await f.engine.disconnect(); assert.equal(f.closes(), 0)
})

test('accepted delivery remains live through the real waiter and delayed saved answer ACK', async t => {
  const wait = deferred(), answer = deferred()
  const f = await fixture(t)
  f.ports.seat.waitProcess = () => wait.promise
  // A new generation constructs its own Transport with the fixed wait port.
  await f.engine.control('quiesce'); const state = f.engine.exportState(); await f.engine.disconnect()
  const engine = createExecutionDispatcher({ generation: 'second', ports: f.ports, handoff: state })
  await engine.control('initialize')
  const accepted = await engine.dispatch(request('transport.notify', bot, 'SYNTHETIC_BODY', { onAnswer: () => answer.promise }))
  assert.equal(accepted.delivery, 'running')
  await assert.rejects(engine.control('quiesce', { timeoutMs: 0 }), { code: 'EXECUTION_BUSY' })
  wait.resolve({ outcome: 'done', turn_id: 'turn' }); await tick()
  await assert.rejects(engine.control('quiesce', { timeoutMs: 0 }), { code: 'EXECUTION_BUSY' })
  answer.resolve(); await engine.control('quiesce', { timeoutMs: 200 })
  await engine.disconnect(); assert.equal(f.closes(), 0)
})

test('handoff keeps session, stop versions, original request identity and CurrentWork metadata without recreating missing stage', async t => {
  const f = await fixture(t)
  await f.engine.control('quiesce')
  const state = f.engine.exportState(), m = state.metadata
  const original = { binding: { id: 'old-request' } }
  m.sessions.set(bot.id, 'preserved-session'); m.stopVersions.set(bot.id, 9)
  m.requests.pending.set(bot.id, original); m.requests.latest.set(bot.id, { intent: original, receipt: null })
  // 02e7f51a: uncertainty is an empty legacy field, never admission state; rejectedPreparations no longer exists.
  assert.deepEqual([m.uncertainty.size, m.uncertaintyVersions.size, m.requests.rejectedPreparations], [0, 0, undefined])
  await f.engine.disconnect()
  const n = await fixture(t, null, { generation: 'second', handoff: state })
  assert.equal(n.engine.project(request('transport.session', bot)), 'preserved-session')
  await n.engine.control('quiesce')
  const after = n.engine.exportState().metadata
  assert.equal(after.stopVersions.get(bot.id), 9)
  assert.equal(after.requests.latest.get(bot.id).intent, after.requests.pending.get(bot.id))
  assert.equal(after.requests.latest.get(bot.id).preparation, undefined)
})

test('handoff carries lastTurnEndedAt; a predecessor that exports none starts the successor empty (null)', async t => {
  const f = await fixture(t)
  await f.engine.control('quiesce')
  const state = f.engine.exportState()
  assert.ok(state.metadata.lastTurnEndedAt instanceof Map)
  state.metadata.lastTurnEndedAt.set(bot.id, 1_800_000_000_000)
  const n = await fixture(t, null, { generation: 'second', handoff: state })
  assert.equal(n.engine.project(request('transport.lastTurnEndedAt', bot.id)), 1_800_000_000_000)
  const older = f.engine.exportState(); delete older.metadata.lastTurnEndedAt
  const o = await fixture(t, null, { generation: 'third', handoff: older })
  assert.equal(o.engine.project(request('transport.lastTurnEndedAt', bot.id)), null)
})

test('workingSince is a project port and its Map survives a handover; a predecessor that exports none starts empty', async t => {
  const f = await fixture(t)
  const facade = createExecutionFacade({ getController: () => ({ ...f.engine, close: f.engine.disconnect }), client: {}, membersAdmission: {}, requestStop() {}, watchQueue: () => () => {} })
  await f.engine.control('quiesce')
  const state = f.engine.exportState()
  assert.equal(f.engine.project(request('transport.workingSince', bot.id)), null)
  assert.equal(facade.transport.workingSince(bot.id), null)
  state.metadata.workingSince.set(bot.id, 1_800_000_000_000)
  const n = await fixture(t, null, { generation: 'second', handoff: state })
  const nextFacade = createExecutionFacade({ getController: () => ({ ...n.engine, close: n.engine.disconnect }), client: {}, membersAdmission: {}, requestStop() {}, watchQueue: () => () => {} })
  // The successor adopted this very Map: its read of a seat that is not working drops the entry.
  assert.equal(nextFacade.transport.workingSince(bot.id), null)
  assert.equal(state.metadata.workingSince.has(bot.id), false)
  const older = f.engine.exportState(); delete older.metadata.workingSince
  const o = await fixture(t, null, { generation: 'third', handoff: older })
  assert.equal(o.engine.project(request('transport.workingSince', bot.id)), null)
})

test('an engine handover warms the recorded remote seats again (routes are not exported)', async t => {
  const f = await fixture(t)
  await f.engine.control('quiesce')
  const state = f.engine.exportState()
  await f.engine.disconnect()
  const warmed = []
  await fixture(t, null, { generation: 'second', handoff: state, remote: {
    target: async ({ terminalId }) => { warmed.push(terminalId); return {} },
    launches: { 'bot-remote-1st-fallback': { route: 'remote', botId: 'bot-remote', target: 'mac-1\n/work' } },
  } })
  assert.deepEqual(warmed, ['mac-1'])
})

test('retirement cancels producer timers and old callback handles cannot issue new native work', async t => {
  const listeners = new Set()
  const f = await fixture(t, null, { harnessCli: { watch(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  } } })
  assert.equal(listeners.size, 1)
  await tick()
  await f.engine.control('quiesce')
  const before = f.calls.length
  await f.engine.disconnect()
  assert.equal(listeners.size, 0)
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(f.calls.length, before)
  await assert.rejects(f.engine.control('resume'), { code: 'EXECUTION_GENERATION_RETIRED' })
  assert.throws(() => createExecutionDispatcher({ generation: 'bad', ports: { ...f.ports, arbitraryRpc() {} } }), { code: 'EXECUTION_PORTS_INVALID' })
  assert.throws(() => createExecutionDispatcher({ generation: 'bad', ports: { ...f.ports, memoryBudget: {} } }), { code: 'EXECUTION_PORTS_INVALID' })
})

test('202 deletion keeps the engine live until background cleanup and its final callback really finish', async t => {
  const removal = deferred()
  const f = await fixture(t)
  // Existing retired member cleanup does not issue native stop.
  f.bots.delete(bot.id)
  f.bots.hasPendingRemoval = async () => true
  f.bots.remove = () => removal.promise
  assert.deepEqual(await f.engine.dispatch(request('administration.remove', bot.id)), { deleting: bot.id })
  await assert.rejects(f.engine.control('quiesce', { timeoutMs: 0 }), { code: 'EXECUTION_BUSY' })
  removal.resolve({ removed: true }); await f.engine.control('quiesce', { timeoutMs: 200 })
  await f.engine.disconnect(); assert.equal(f.closes(), 0)
})

test('an observer admitted before quiesce cannot create a new watch after its native await', async t => {
  const observed = deferred(), read = deferred()
  let waits = 0
  const f = await fixture(t, name => name === 'pty_list' ? observed.promise : undefined,
    { waitProcess: () => { waits++; return new Promise(() => {}) } })
  // The real timer has already entered its native read when the root closes.
  await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(f.calls.includes('pty_list'))
  await assert.rejects(f.engine.control('quiesce', { timeoutMs: 0 }), { code: 'EXECUTION_BUSY' })
  observed.resolve({ _meta: { 'aiterm/seat_turns': { schema: 'aiterm.seat-turns.v1', seats: [{
    session_id: bot.session, turn: { state: 'running', turn_id: 'unowned', wait_process: { executable: 'stub', args: [] } },
  }] } } })
  await f.engine.control('quiesce', { timeoutMs: 200 })
  assert.equal(waits, 0)
  await f.engine.disconnect()
})

 test('a failure completed during drain defers its new recovery root until old-generation resume', async t => {
  const wait = deferred(); let authCalls = 0
  const f = await fixture(t, null, { waitProcess: () => wait.promise,
    continuation: { models: {}, messenger: {}, harnessAuth: { status: async () => { authCalls++; return { status: 'unauthenticated' } } } } })
  await f.engine.dispatch(request('transport.notify', bot, 'synthetic', { queue: { groupId: '11111111-1111-4111-8111-111111111111' } }))
  await assert.rejects(f.engine.control('quiesce', { timeoutMs: 0 }), { code: 'EXECUTION_BUSY' })
  wait.resolve({ schema: 'aiterm.agent-wait-result.v1', outcome: 'error', error: 'synthetic capacity', vendor: 'codex',
    session_id: bot.session, launch_id: 'a'.repeat(32), operation_id: null, turn_id: 'turn',
    failure: { category: 'capacity', execution: 'unknown', terminal: true, future_effects: 'unknown',
      boundary: { event_cursor: 1, operation_id: null, turn_id: 'turn' } } })
  await tick(); await tick()
  await assert.rejects(f.engine.control('quiesce', { timeoutMs: 0 }), { code: 'EXECUTION_BUSY' })
  assert.equal(authCalls, 0)
  await f.engine.control('resume'); await tick(); await tick()
  assert.ok(authCalls > 0)
  await f.engine.control('quiesce', { timeoutMs: 200 }); await f.engine.disconnect()
})


test('a forwarding gap and a discarded candidate keep the shared capacity intent for one running successor', async t => {
  let authorizationCalls = 0
  const f = await fixture(t, null, { continuation: { models: {}, messenger: {}, harnessAuth: { status: async () => {
    authorizationCalls++
    return { status: 'unauthenticated' }
  } } } })
  await f.engine.control('quiesce', { handover: true })
  const state = f.engine.exportState({ handover: true })
  state.activity.recoverCapacity({ bot, deliveryId: '11111111-1111-4111-8111-111111111111',
    failure: { category: 'capacity' }, check() {} })
  const candidate = createExecutionDispatcher({ generation: 'discarded-candidate', ports: f.ports, handoff: state })
  await candidate.disconnect()
  await state.released
  await f.engine.disconnect()
  assert.equal(authorizationCalls, 0)
  assert.equal(state.activity.deferredCapacity.length, 1)
  const successor = createExecutionDispatcher({ generation: 'successor', ports: f.ports, handoff: state })
  await successor.control('initialize')
  await tick()
  assert.equal(state.activity.deferredCapacity.length, 0)
  assert.equal(authorizationCalls, 4, 'one continuation considers the four other harnesses once')
  await successor.control('quiesce', { timeoutMs: 200 })
  await successor.disconnect()
})

test('an uninitialized candidate can be discarded once without closing the shared native client', async t => {
  const f = await fixture(t, null, { initialize: false })
  const cleanup = f.engine.disconnect()
  await assert.rejects(f.engine.control('initialize'), { code: 'EXECUTION_GENERATION_RETIRED' })
  assert.deepEqual(await cleanup, { closed: true })
  assert.deepEqual(await f.engine.disconnect(), { closed: true })
  await assert.rejects(f.engine.control('initialize'), { code: 'EXECUTION_GENERATION_RETIRED' })
  assert.equal(f.calls.length, 0); assert.equal(f.closes(), 0)
})

// 02e7f51a removed the configuration restore from initialize; the restart-activity read is its first real step now.
test('a failed real initialization can be discarded and does not keep observer timers', async t => {
  const f = await fixture(t, null, { initialize: false })
  const { CurrentWork } = await import('../src/current-work.mjs')
  const original = CurrentWork.prototype.takeRestartActivity
  t.after(() => { CurrentWork.prototype.takeRestartActivity = original })
  CurrentWork.prototype.takeRestartActivity = async () => { throw Error('synthetic restart activity failure') }
  await assert.rejects(f.engine.control('initialize'), /synthetic restart activity failure/)
  const before = f.calls.length
  assert.deepEqual(await f.engine.disconnect(), { closed: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(f.calls.length, before); assert.equal(f.closes(), 0)
})

test('an initialization still awaiting its real read cannot be discarded after a caller timeout', async t => {
  const f = await fixture(t, null, { initialize: false })
  const { CurrentWork } = await import('../src/current-work.mjs')
  const original = CurrentWork.prototype.takeRestartActivity, read = deferred(), reading = deferred()
  t.after(() => { CurrentWork.prototype.takeRestartActivity = original })
  CurrentWork.prototype.takeRestartActivity = () => { reading.resolve(); return read.promise }
  const initializing = f.engine.control('initialize')
  await reading.promise // reject only once initialize really awaits the read
  await assert.rejects(f.engine.disconnect(), { code: 'EXECUTION_BUSY' })
  read.reject(Error('synthetic late read failure'))
  await assert.rejects(initializing, /synthetic late read failure/)
  assert.deepEqual(await f.engine.disconnect(), { closed: true })
  assert.equal(f.closes(), 0)
})

test('resume ACK retry is idempotent for the already running retained engine', async t => {
  const f = await fixture(t)
  await f.engine.control('quiesce')
  assert.deepEqual(await f.engine.control('resume'), { resumed: true })
  const calls = [...f.calls]
  assert.deepEqual(await f.engine.control('resume'), { resumed: true })
  assert.deepEqual(f.calls, calls, 'an ACK retry performs no native/recovery replay')
})

test('busy exchange hands an accepted running turn to the successor instead of refusing, and reads stay available', async t => {
  const wait = deferred(), answer = deferred()
  const f = await fixture(t)
  f.ports.seat.waitProcess = () => wait.promise
  const accepted = await f.engine.dispatch(request('transport.notify', bot, 'SYNTHETIC_BODY', { onAnswer: () => answer.promise }))
  assert.equal(accepted.delivery, 'running')
  // The full drain (close / install proof) still refuses while the turn runs.
  await assert.rejects(f.engine.control('quiesce', { timeoutMs: 0 }), { code: 'EXECUTION_BUSY' })
  await f.engine.control('resume')
  await f.engine.control('quiesce', { timeoutMs: 200, handover: true })
  // Reads keep answering from the old engine during the exchange; new work does not.
  assert.equal(f.engine.project(request('transport.queueItems')).length, 1)
  assert.deepEqual([...await f.engine.dispatch(request('transport.runningBots', [bot]))], [bot.id])
  assert.throws(() => f.engine.dispatch(request('transport.notify', bot, 'LATE')), { code: 'EXECUTION_NOT_ACCEPTING' })
  const state = f.engine.exportState({ handover: true })
  const next = createExecutionDispatcher({ generation: 'second', ports: f.ports, handoff: state })
  t.after(async () => { try { await next.control('quiesce', { timeoutMs: 200 }); await next.disconnect() } catch {} })
  await next.control('initialize')
  // The successor sees the same live turn (stop/queue/isIdle) and is not blocked by it.
  assert.equal(next.project(request('transport.queueItems')).length, 1)
  assert.equal(next.project(request('transport.isIdle', bot.id)), false)
  await next.control('quiesce', { timeoutMs: 200 }); await next.control('resume')
  let released = false
  void state.released.then(() => { released = true })
  await tick(); assert.equal(released, false)
  wait.resolve({ outcome: 'done', turn_id: 'turn' }); answer.resolve()
  await state.released
  assert.deepEqual(await f.engine.disconnect(), { closed: true })
  assert.equal(next.project(request('transport.queueItems')).length, 0)
  assert.equal(next.project(request('transport.isIdle', bot.id)), true)
  assert.equal(f.closes(), 0)
})

test('a module update swaps at once while a delivery is still being typed; the old engine finishes it on shared state', async t => {
  const sending = deferred()
  const f = await fixture(t, name => name === 'pty_send' ? sending.promise : undefined)
  const delivery = f.engine.dispatch(request('transport.notify', bot, 'IN_FLIGHT_BODY'))
  await tick()
  // Owner 2026-11-08: no drain wait and no EXECUTION_BUSY for running work.
  await f.engine.control('quiesce', { timeoutMs: 0, handover: true })
  const state = f.engine.exportState({ handover: true })
  const next = createExecutionDispatcher({ generation: 'second', ports: f.ports, handoff: state })
  t.after(async () => { try { await next.control('quiesce', { timeoutMs: 200 }); await next.disconnect() } catch {} })
  await next.control('initialize')
  assert.equal(next.project(request('transport.isIdle', bot.id)), false)
  sending.resolve(undefined)
  assert.equal((await delivery).delivery, 'running')
  await state.released
  assert.deepEqual(await f.engine.disconnect(), { closed: true })
  assert.equal(next.project(request('transport.isIdle', bot.id)), true)
})

test('a handover from a predecessor without sessionChanges keeps a working session map, so a wake still runs', async t => {
  const f = await fixture(t)
  await f.engine.control('quiesce', { timeoutMs: 0, handover: true })
  const state = f.engine.exportState({ handover: true })
  // An engine older than the live-state handover exports the cloned maps only.
  delete state.metadata.sessionChanges
  const next = createExecutionDispatcher({ generation: 'second', ports: f.ports, handoff: state })
  t.after(async () => { try { await next.control('quiesce', { timeoutMs: 200 }); await next.disconnect() } catch {} })
  await next.control('initialize')
  assert.equal((await next.dispatch(request('transport.notify', bot, 'AFTER_LEGACY_HANDOFF'))).delivery, 'running')
  while (!next.project(request('transport.isIdle', bot.id))) await tick()
  await state.released
  assert.deepEqual(await f.engine.disconnect(), { closed: true })
  await next.control('quiesce', { timeoutMs: 200 }); await next.disconnect()
})

test('a532b2s2f: every Aiterm tool the remote route and seat readers call passes the engine native allowlist', async () => {
  const { readFile } = await import('node:fs/promises')
  for (const file of ['remote-route', 'remote-seats', 'machine-stream-reader', 'aiterm-transport']) {
    const source = await readFile(new URL(`../src/${file}.mjs`, import.meta.url), 'utf8')
    for (const [, name] of source.matchAll(/(?:client|this\.client)\.call\('([a-z_]+)'/gu)) assert.ok(EXECUTION_NATIVE_METHODS.has(name), `${file}: ${name}`)
  }
  // screenApproval picks its tool from a table, so the scan above cannot see it.
  for (const name of ['claude_approval', 'agent_approval']) assert.ok(EXECUTION_NATIVE_METHODS.has(name), name)
})

test('seat-approvals: the engine native allowlist lets the screen approval tools through (Centi\'s lab: inspect answered none because claude_approval / agent_approval were refused)', async t => {
  const digest = `sha256:${'a'.repeat(64)}`
  const f = await fixture(t, name => name === 'agent_approval'
    ? { structuredContent: { status: 'approval_required', prompt_digest: digest, choices: [{ decision: 'approve_once', label: 'Yes' }, { decision: 'deny', label: 'No' }], prompt: 'Run: ls', kind: 'command' } } : undefined)
  const result = await f.engine.dispatch(request('transport.screenApproval', bot, { action: 'inspect' }))
  assert.equal(result.status, 'approval_required')
  assert.equal(result.promptDigest, digest)
  assert.ok(f.calls.includes('agent_approval'))
})

// bug-ade188e47021: a hot swap hands over the previous release's SeatActivity, whose class lacks newer methods and fields.
test('handover rebinds an older release SeatActivity in place and names the session of its watches', async t => {
  const f = await fixture(t)
  await f.engine.control('quiesce', { handover: true })
  const state = f.engine.exportState({ handover: true })
  const activity = state.activity
  class OlderSeatActivity {}
  for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(activity)))
    if (!['constructor', 'sessionInUse'].includes(name)) Object.defineProperty(OlderSeatActivity.prototype, name,
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(activity), name))
  Object.setPrototypeOf(activity, OlderSeatActivity.prototype)
  delete activity.forks
  state.metadata.sessions.set(bot.id, 'bot-synthetic-1st-adopted')
  const watch = { id: 'watch-1', bot, turnId: 'turn', shown: {}, info: {} }
  activity.watches.set(bot.id, watch); activity.active.set(watch.id, watch)
  const next = await fixture(t, null, { generation: 'second', handoff: state, initialize: false })
  assert.equal(state.activity, activity)
  assert.equal(activity.sessionInUse(bot.id, 'bot-synthetic-1st-adopted'), true)
  assert.ok(activity.forks instanceof Map)
  activity.endWatch(watch)
  assert.equal(activity.sessionInUse(bot.id, 'bot-synthetic-1st-adopted'), false)
  await next.engine.disconnect(); await f.engine.disconnect()
})

test('a retired generation drops its error report without recording or throwing', async t => {
  let transport
  const resume = AitermTransport.prototype.resumeMachineStreams
  t.mock.method(AitermTransport.prototype, 'resumeMachineStreams', function () { transport = this; return resume.call(this) })
  const f = await fixture(t), recorded = []
  f.ports.diagnostics.record = report => { recorded.push(report.code) }
  await transport.reportError({ code: 'BEFORE', module: 'execution' })
  await f.engine.control('quiesce')
  await f.engine.disconnect()
  await transport.reportError({ code: 'AFTER', module: 'execution' })
  assert.deepEqual(recorded, ['BEFORE'])
})
