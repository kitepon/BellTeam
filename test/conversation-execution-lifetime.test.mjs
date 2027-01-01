import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApplicationRuntime } from '../src/application-runtime.mjs'
import { createConversationAssembly } from '../src/conversation-assembly.mjs'
import { createExecutionFactoryLoader } from '../src/execution-loader.mjs'
import { BotRegistry } from '../src/bot-registry.mjs'
import { FeatureSettings } from '../src/feature-settings.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'
import { createSyntheticNotificationsProcess } from './helpers/notifications-process.mjs'
import { createConversationExecutionLifetimeFixture } from './helpers/conversation-execution-lifetime.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
const version = 'b'.repeat(64)
// The product's 60-second limits on a shorter clock, in this process and in the conversation child: a timer armed for 50-60 s
// fires after a twelfth of it. The limit's expiry still happens; only the wait for it is shorter.
const COMPRESSION = 12, LIMIT_MS = 60_000 / COMPRESSION
function compressLimits(t) {
  const real = globalThis.setTimeout, armed = { count: 0 }
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const long = ms > 50_000 && ms <= 60_000
    if (long) armed.count++
    return real(fn, long ? ms / COMPRESSION : ms, ...args)
  })
  return armed
}
async function setup(t, { compression } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'conversation-execution-lifetime-'))
  await mkdir(join(root, 'state'), { mode: 0o700 })
  const seedPath = join(root, 'seed.json'), botId = 'bot-lifetime-fixture', children = []
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [{ id: botId, name: 'Synthetic lifetime', harness: 'codex', session: botId, project: join(root, 'bots', botId) }] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') }), settings = new FeatureSettings({ root, environment: {} })
  const ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  for (const value of [bots, settings, ownerProfile, userRules]) await value.initialize()
  const fixture = createConversationExecutionLifetimeFixture({ botId })
  // Local I/O fixtures use real loader/Assembly/channel code; fixed C/root/default import stay in Centi's image test.
  const loadExecutionFactory = createExecutionFactoryLoader({ builtinIdentity: async () => 'a'.repeat(40),
    importFactory: async url => { assert.equal(url, 'file:///app/src/execution-dispatcher.mjs'); return import('../src/execution-dispatcher.mjs') } })
  const runtime = await createApplicationRuntime({ root, appRoot: new URL('../', import.meta.url).pathname, home: join(root, 'home'),
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: '0', BELLTEAM_REMOTE_SEAT_PORT: '0' }, client: fixture.client,
    bootstrap: { bots, settings, ownerProfile, userRules, refreshGlobalInstructions: async () => {}, aiterm: { command: 'synthetic', args: [] },
      createNotificationsProcess: createSyntheticNotificationsProcess, olrwManagement: null,
      createExecutionAssembly: fixture.createExecutionAssembly, loadExecutionFactory,
      createConversationAssembly: options => createConversationAssembly({ ...options,
        prepareRelease: async versionId => ({ versionId, appRoot: `/run/bellteam-maintenance/conversation/releases/${versionId}/payload` }),
        spawnProcess: (_entry, args, options) => {
          if (compression) options = { ...options, env: { ...(options.env ?? process.env), BELLTEAM_TEST_COMPRESSION: String(compression) } }
          const child = spawn(process.execPath, [new URL('./fixtures/conversation-channel-child.mjs', import.meta.url).pathname, root, args[0]], options)
          children.push(child); return child
        } }),
    } })
  await runtime.services.execution.controller.start() // run() does this; these cases drive the runtime without listening
  fixture.attach(runtime)
  // Mocked setTimeout must be off before closing (a case that failed with it on would wait forever in close), and no child may outlive the case, or the file never exits.
  t.after(async () => { t.mock.timers.reset(); await fixture.close(); await runtime.close(); for (const child of children) child.kill('SIGKILL'); await rm(root, { recursive: true, force: true }) })
  return { fixture, runtime, children }
}

test('lifetime helper is dormant and rejects missing runtime, invalid target and synthetic success', async () => {
  assert.throws(() => createConversationExecutionLifetimeFixture({ botId: 'bad target' }), { code: 'CONVERSATION_LIFETIME_BOT_INVALID' })
  const f = createConversationExecutionLifetimeFixture({ botId: 'bot-fixture' })
  assert.equal(f instanceof Promise, false); assert.equal(f.snapshot().sourceSends, 0)
  await assert.rejects(f.hold('ai'), /CONVERSATION_LIFETIME_NOT_ATTACHED/)
  await f.close(); assert.equal(f.snapshot().closed, true)
})

for (const kind of ['ai', 'callback']) test(`actual AppRuntime RPC ${kind} survives a planned exchange: no gate, no replay, unknown outcome only for the dying child's callers`, { timeout: 15_000 }, async t => {
  const { fixture, runtime, children } = await setup(t)
  const controller = runtime.services.conversationAssembly.controller, before = controller.snapshot()
  const held = await fixture.hold(kind), pending = held.snapshot()
  assert.equal(pending.originalOperationLive, true)
  if (kind === 'callback') assert.equal(pending.callbackPending, true)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const replacing = controller.replace(version); let settled = false
  replacing.then(() => { settled = true }, () => { settled = true })
  for (let n = 0; n < 100 && controller.snapshot().phase !== 'quiescing'; n++) await tick()
  await tick()
  // The bound timer can be armed later on a slow runner (CI 4 vCPU): then the one advance came too early and the exchange waited for ever. Advance again only while it is still stuck in 'quiescing' a real second after the last advance (a later advance would also fire the new child's own timers).
  for (let start = Date.now(), last = 0; !settled && Date.now() - start < 8_000;) {
    if (controller.snapshot().phase === 'quiescing' && Date.now() - last > 1_000) { t.mock.timers.tick(60_000); last = Date.now() }
    await tick()
  }
  await replacing // the exchange is no longer vetoed by the live turn: quiesce bound passes, the old child is replaced
  t.mock.timers.reset()
  assert.equal(children.length, 2); assert.notEqual(controller.snapshot().generation, before.generation)
  assert.equal(held.snapshot().originalOperationLive, true)
  // The dying child's own callers end with unknown outcome. Which code names it depends on which comes first at the mocked 60 s tick: the call's own deadline (TIMEOUT) or the quiesce bound that closes the child (DISCONNECTED). Both fail every pending caller of the one channel, so both are the contract.
  const outcome = await held.release().then(() => 'ok', error => error.code)
  assert.ok(['CONVERSATION_IPC_TIMEOUT', 'CONVERSATION_IPC_DISCONNECTED'].includes(outcome), outcome)
  assert.equal(held.snapshot().originalOperationLive, false)
  assert.equal(fixture.snapshot().sourceSends, 1); assert.equal(fixture.snapshot().bodyResends, 0)
  assert.equal(fixture.snapshot().nativeAborts, 0); assert.equal(fixture.snapshot().nativeStops, 0)
  assert.equal(fixture.snapshot().sdkCloses, 0); assert.equal(fixture.snapshot().ptyCloses, 0)
  await controller.replace(version); await controller.replace('builtin')
  assert.equal(children.length, 3); assert.equal(controller.snapshot().currentVersionId, null)
  t.diagnostic(JSON.stringify({ kind, clock: 'local setTimeout advanced; native image must measure actual 60 seconds', ...fixture.snapshot() }))
})

test('both same-root phases finish their own operation after earlier replies', { timeout: 15_000 }, async t => {
  const { fixture } = await setup(t)
  for (const kind of ['ai', 'callback']) {
    const held = await fixture.hold(kind)
    assert.equal(held.snapshot().originalOperationLive, true)
    await held.release()
    assert.equal(held.snapshot().originalOperationLive, false)
  }
  const state = fixture.snapshot()
  assert.equal(state.holds, 2); assert.equal(state.released, 2)
  assert.equal(state.sourceSends, 2)
  assert.equal(state.nativeDone, 2)
  assert.equal(state.nativeAborts, 0); assert.equal(state.bodyResends, 0)
  t.diagnostic(JSON.stringify({ scope: 'same-root-after-two-phases', ...state }))
})

test('caller rejection still waits a separate real callback ACK and original operation done before preserving the same error', { timeout: 15_000 }, async t => {
  const { fixture, runtime } = await setup(t)
  const refused = Promise.withResolvers(), entered = Promise.withResolvers(), ack = Promise.withResolvers()
  refused.promise.catch(() => {})
  const userTurn = runtime.services.messenger.userTurn
  runtime.services.messenger.userTurn = (...args) => {
    const original = userTurn(...args), caller = Promise.race([original, refused.promise])
    caller.accepted = original.accepted; caller.completion = original.completion
    return caller
  }
  let armed = false
  const unsubscribe = runtime.services.conversationAssembly.watch(async change => {
    if (armed && (change.all === true || change.botIds?.includes('bot-lifetime-fixture'))) { entered.resolve(); await ack.promise }
  })
  t.after(() => { ack.resolve(); unsubscribe() })
  const held = await fixture.hold('ai'), originalError = Object.assign(Error('caller deadline'), { code: 'CONVERSATION_IPC_TIMEOUT' })
  armed = true; refused.reject(originalError); await tick()
  assert.equal(held.snapshot().rootResultSettled, true)
  assert.equal(held.snapshot().rootRPCSettled, false)
  let released = false
  const releasing = held.release()
  const rejected = assert.rejects(releasing, error => { assert.equal(error, originalError); return true })
  releasing.then(() => { released = true }, () => { released = true })
  await entered.promise; await tick()
  assert.equal(released, false); assert.equal(held.snapshot().originalOperationLive, true)
  ack.resolve(); await rejected
  assert.equal(held.snapshot().originalOperationLive, false)
  assert.equal(held.snapshot().rootRPCSettled, true)
  assert.equal(held.snapshot().released, 1)
  assert.equal(held.release(), releasing)
  t.diagnostic(JSON.stringify({ scope: 'caller-error-after-actual-done', ...fixture.snapshot() }))
})

test('original accepted native survives the channel 60-second boundary then ends its real AppRuntime RPC', async t => {
  const armed = compressLimits(t)
  const { fixture, runtime, children } = await setup(t, { compression: COMPRESSION })
  const controller = runtime.services.conversationAssembly.controller, generation = controller.snapshot().generation
  const held = await fixture.hold('ai'), before = held.snapshot(), began = performance.now(), pid = children[0].pid
  assert.equal(before.rootResultSettled, false); assert.equal(before.rootRPCSettled, false)
  await new Promise(resolve => setTimeout(resolve, LIMIT_MS + 100))
  const elapsed = performance.now() - began, retained = held.snapshot()
  assert.ok(elapsed >= LIMIT_MS && armed.count > 0, 'the caller deadline was armed and has passed')
  assert.equal(retained.rootResultSettled, false); assert.equal(retained.rootRPCSettled, false)
  assert.equal(retained.originalOperationLive, true); assert.equal(retained.nativeDone, 0)
  assert.equal(children.length, 1); assert.equal(children[0].pid, pid); assert.equal(children[0].exitCode, null)
  assert.equal(controller.snapshot().generation, generation)
  await held.release()
  const ended = held.snapshot()
  assert.equal(ended.rootResultSettled, true); assert.equal(ended.rootRPCSettled, true)
  assert.equal(ended.originalOperationLive, false); assert.equal(ended.nativeDone, 1)
  assert.equal(ended.sourceSends, 1); assert.equal(ended.nativeAborts, 0); assert.equal(ended.nativeStops, 0); assert.equal(ended.bodyResends, 0)
  t.diagnostic(JSON.stringify({ scope: 'actual-AppRuntime-original-native61s', elapsedMilliseconds: elapsed, before, retained, ended }))
})

test('original callback ACK across a 60s planned exchange: old child replaced, its caller ends unknown, no resume or replay', async t => {
  compressLimits(t)
  const { fixture, runtime, children } = await setup(t, { compression: COMPRESSION })
  const assembly = runtime.services.conversationAssembly, controller = assembly.controller
  const held = await fixture.hold('callback'), before = held.snapshot(), generation = controller.snapshot().generation, pid = children[0].pid
  assert.equal(before.callbackPending, true); assert.equal(before.nativeDone, 1)
  const began = performance.now()
  await controller.replace(version)
  const elapsedMilliseconds = performance.now() - began, retained = held.snapshot()
  assert.ok(elapsedMilliseconds >= LIMIT_MS * 59 / 60, 'the exchange waited for the bound')
  assert.equal(retained.originalOperationLive, true)
  assert.equal(children.length, 2); assert.ok(children[0].exitCode !== null || children[0].signalCode !== null); assert.notEqual(children[1].pid, pid)
  assert.notEqual(controller.snapshot().generation, generation)
  const outcome = await held.release().then(() => 'ok', error => error.code)
  assert.equal(outcome, 'CONVERSATION_IPC_TIMEOUT')
  const ended = held.snapshot()
  assert.equal(ended.callbackPending, false); assert.equal(ended.originalOperationLive, false)
  assert.equal(ended.resumed, 0); assert.equal(ended.released, 1)
  assert.equal(ended.sourceSends, 1); assert.equal(ended.nativeDone, 1)
  for (const key of ['nativeAborts', 'nativeStops', 'bodyResends', 'sdkCloses', 'ptyCloses']) assert.equal(ended[key], 0)
  t.diagnostic(JSON.stringify({ scope: 'actual-AppRuntime-original-callback60s-resume', elapsedMilliseconds, before, retained, ended }))
})
