import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConversationAssembly } from '../src/conversation-assembly.mjs'
import { createModuleExchangeMutex } from '../src/module-exchange-mutex.mjs'
import { MembersAdmission } from '../src/members-admission.mjs'

const fail = admission => assert.throws(() => admission.deliveryFor({}, { deliveryId: 'missing', target: 'bot-fixture' }),
  { code: 'CONVERSATION_PROTOCOL_UNCONFIRMED', outcome: 'outcome_unknown' })
function fixture(exchangeMutex, retire) {
  const diagnostics = [], calls = []
  const assembly = createConversationAssembly({ root: '/synthetic', membersAdmission: new MembersAdmission(), exchangeMutex,
    getServices: () => ({}), createFacade: () => ({ assets: {} }), onDiagnostic: row => { diagnostics.push(row); return Promise.reject(Error('diagnostic unavailable')) },
    createProcess: ({ admission }) => ({ snapshot: () => ({ generation: admission.capture().generation }), close: async () => {},
      retireProtocolFailedWriter: input => { calls.push(input); return retire?.(input) ?? Promise.resolve({ available: false }) } }) })
  return { assembly, calls, diagnostics }
}

test('protocol failure no longer notifies the assembly to retire the writer, even after the exchange goes idle', async () => {
  const mutex = createModuleExchangeMutex(), release = mutex.reserve()
  const { assembly, calls, diagnostics } = fixture(mutex, async () => ({ available: false }))
  fail(assembly.admission); fail(assembly.admission)
  assert.equal(assembly.admission.inspectAdmission().failed, true)
  release(); await setImmediate(); await mutex.runExclusive(() => {})
  assert.deepEqual(calls, [])
  assert.deepEqual(diagnostics, [])
  assert.doesNotThrow(() => assembly.admission.finish(assembly.admission.enter()))
  await assembly.close()
})

test('stale generation or parent close discards a pending notification without retiring another writer', async () => {
  for (const stale of ['generation', 'close']) {
    const mutex = createModuleExchangeMutex(), release = mutex.reserve()
    const { assembly, calls } = fixture(mutex)
    fail(assembly.admission)
    if (stale === 'close') await assembly.close()
    else {
      const ticket = assembly.admission.close()
      assembly.admission.recoverFailedGeneration(ticket, 'builtin', 'new-writer')
      assembly.admission.resume(ticket)
    }
    release(); await setImmediate()
    assert.deepEqual(calls, [])
    await assembly.close()
  }
})

test('protocol failure leaves no retirement or diagnostic to replay and does not gate new operations', async () => {
  const mutex = createModuleExchangeMutex()
  const { assembly, calls, diagnostics } = fixture(mutex, () => Promise.reject(Error('private provider detail')))
  fail(assembly.admission)
  await setImmediate()
  fail(assembly.admission)
  await mutex.runExclusive(() => {})
  await setImmediate()
  assert.deepEqual(calls, [])
  assert.deepEqual(diagnostics, [])
  assert.equal(assembly.admission.inspectAdmission().failed, true)
  assembly.admission.finish(assembly.admission.enter())
  await assembly.close()
})

test('actual protocol failure keeps its real child and writer, releases nothing early, and old native stays held', { timeout: 6000 }, async t => {
  t.mock.method(console, 'error', () => {})
  const root = await mkdtemp(join(tmpdir(), 'protocol-parent-'))
  await mkdir(join(root, 'state'))
  const mutex = createModuleExchangeMutex(), children = [], native = Promise.withResolvers()
  let initialGeneration, lease, delivery
  const assembly = createConversationAssembly({ root, membersAdmission: new MembersAdmission(), exchangeMutex: mutex,
    getServices: () => ({ bots: { refresh: async () => {}, values: () => [], readRemovalStates: async () => ({ removals: [] }) } }),
    createFacade: () => ({ assets: {} }),
    spawnProcess: (_entry, args, options) => {
      const child = spawn(process.execPath, [new URL('./fixtures/conversation-channel-child.mjs', import.meta.url).pathname, root, args[0]], options)
      children.push(child); return child
    } })
  t.after(async () => {
    native.resolve()
    for (const retained of [delivery, lease]) if (retained) { try { assembly.admission.finish(retained) } catch {} }
    await setImmediate(); await assembly.close().catch(() => {}); await rm(root, { recursive: true, force: true })
  })
  await assembly.initialize()
  lease = assembly.admission.enter()
  initialGeneration = lease.generation
  delivery = assembly.admission.registerDelivery(lease, { deliveryId: 'old-native', target: 'bot-fixture', dispatch: async () => {}, kinds: [] })
  assembly.admission.claimNative(delivery, { deliveryId: 'old-native', target: 'bot-fixture', kind: 'turn' })
  assembly.admission.trackNativeContinuation(delivery, { mode: 'agent_dispatch', event_cursor: 1, wait_process: 'old' }, native.promise)
  assembly.admission.finish(delivery); assembly.admission.finish(lease)
  const release = mutex.reserve()
  fail(assembly.admission)
  assert.equal(children.length, 1)
  assert.equal(children[0].exitCode, null)
  release(); await setImmediate(); await mutex.runExclusive(() => {})
  assert.equal(children.length, 1)
  assert.equal(children[0].exitCode, null)
  assert.equal(assembly.admission.capture().generation, initialGeneration)
  assert.equal(assembly.admission.inspectAdmission().failed, true)
  assert.equal(assembly.admission.assertLease(delivery), delivery)
  assert.equal(assembly.admission.snapshot().active, 2)
  assert.equal(assembly.admission.snapshot().unconfirmed, true)
  const current = assembly.admission.enter()
  assert.equal(current.generation, initialGeneration)
  assembly.admission.finish(current)
  await mutex.waitForIdle()
  await mutex.runExclusive(() => {})
})
