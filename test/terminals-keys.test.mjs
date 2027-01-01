import test from 'node:test'
import { createUsageServices } from '../src/usage/services.mjs'
import { createUsageAssembly } from '../src/usage-assembly.mjs'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTerminalsCore } from '../src/terminals/core.mjs'
import { createTerminalsApi } from '../src/http-terminals-api.mjs'
import { fakeNative } from './helpers/terminals-native-double.mjs'

const requestId = 'e1b2c3d4-1234-4234-8234-123456789abc'
const requestB = 'e2b2c3d4-1234-4234-8234-123456789abc'
const nativeHandle = 'a9b2c3d4-1234-4234-8234-123456789abc'
const fingerprint = `SHA256:${'A'.repeat(43)}`
const handle = 'f1b2c3d4-1234-4234-8234-123456789abc'
const terminal = { terminalId: 'friend-mac', host: '192.168.1.40', user: 'yui', os: 'macos', accountOwner: 'terminal-owner' }

// Mika's contract (2026-11-09): requestTerminalKey / watchCredentials event / current / unbind.
function fakeCredentials() {
  const listeners = new Set()
  const calls = []
  let current = null
  const ids = [requestId, requestB]
  let next = 0
  return {
    calls,
    setCurrent(value) { current = value },
    emit(event) { for (const listener of listeners) listener(event) },
    async requestTerminalKey(input) { calls.push({ op: 'request', input }); return { secretRequest: { id: ids[next++ % ids.length], label: input.label, inputOptions: { preferred: 'onepassword' } } } },
    watchCredentials(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    current(scope) { calls.push({ op: 'current', scope }); return typeof current === 'function' ? current() : current },
    async unbind(ref, scope) { calls.push({ op: 'unbind', ref, scope }) },
    credential(ref) { return { handle: ref, revision: 1, available: true } },
    // Native handle -> Aiterm ref (registerNative); a card handle -> its value, only for terminals' own credential-load.
    async withResolved(ref, context, consume) { calls.push({ op: 'resolve', ref }); return consume(ref === nativeHandle ? { nativeKeyRef: 'native-binding', revision: 3 } : 'KEYBYTES') }
  }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 5))
// For a state that must be reached: a loaded host takes longer than any fixed wait over the registry's file writes.
const until = async done => { for (const end = Date.now() + 30_000; Date.now() < end && !await done();) await settle() }

test('the app sets a key through the secret card; terminals never sees the value', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-keys-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const native = fakeNative()
  const credentials = fakeCredentials()
  const core = createTerminalsCore({ stateRoot, credentials, adapter: native })
  t.after(() => core.close())
  await core.registry.put(terminal)
  await assert.rejects(core.registry.put({ terminalId: 'friend-mac', keySource: 'secret' }), { code: 'INVALID_TERMINAL', status: 400 })

  const { secretRequest } = await core.keys.request('friend-mac', 'ssh')
  assert.equal(secretRequest.id, requestId)
  assert.deepEqual(credentials.calls[0].input, { terminalId: 'friend-mac', purpose: 'terminal.ssh', label: '端末 friend-mac のSSH鍵' })
  assert.deepEqual(native.calls.find(call => call.op === 'register').target, { host: '192.168.1.40', user: 'yui', port: 22 }, 'keyless Aiterm binding')
  assert.equal((await core.registry.get('friend-mac')).sshKeyPending, true)

  credentials.emit({ terminalId: 'other', purpose: 'terminal.ssh', handle, revision: 1, available: true, reason: 'revision', requestId })
  credentials.emit({ terminalId: 'friend-mac', purpose: 'terminal.ssh', handle, revision: 1, available: true, reason: 'revision', requestId: requestB })
  await settle()
  assert.equal((await core.registry.get('friend-mac')).sshKeyConfigured, false, 'another request id is not the pending one')
  credentials.emit({ terminalId: 'friend-mac', purpose: 'terminal.ssh', handle, revision: 1, available: true, reason: 'revision', requestId })
  await until(async () => (await core.registry.get('friend-mac')).sshKeyConfigured)
  const keyed = await core.registry.get('friend-mac')
  assert.deepEqual([keyed.sshKeyConfigured, keyed.keySource, keyed.sshKeyPending], [true, 'secret', false])
  assert.equal(JSON.stringify(keyed).includes(handle), false, 'the handle stays internal')
  assert.equal(await core.registry.get('other'), null)

  const removed = await core.keys.remove('friend-mac', 'ssh')
  assert.deepEqual(credentials.calls.find(call => call.op === 'unbind'), { op: 'unbind', ref: handle, scope: { terminalId: 'friend-mac', purpose: 'terminal.ssh' } })
  assert.deepEqual([removed.sshKeyConfigured, removed.keySource], [false, null])
  for (const kind of ['root', 'constructor', '__proto__']) await assert.rejects(core.keys.request('friend-mac', kind), { code: 'INVALID_KEY_KIND', status: 400 })
  await assert.rejects(core.keys.request('nobody', 'ssh'), { code: 'TERMINAL_NOT_FOUND', status: 404 })

  // An event missed while BellTeam was down is recovered from Mika's current handle at start.
  await core.keys.request('friend-mac', 'sudo')
  credentials.setCurrent({ handle, revision: 1, available: true, requestId: requestB })
  const restarted = createTerminalsCore({ stateRoot, credentials, adapter: native })
  t.after(() => restarted.close())
  await restarted.ready
  const recovered = await restarted.registry.get('friend-mac')
  assert.deepEqual([recovered.sudoKeyConfigured, recovered.sudoKeySource, recovered.sudoKeyPending], [true, 'secret', false])
})

test('the key route refuses any key or reference in the request body', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-keys-http-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const core = createTerminalsCore({ stateRoot, credentials: fakeCredentials(), adapter: fakeNative() })
  t.after(() => core.close())
  await core.registry.put(terminal)
  const api = createTerminalsApi({ terminals: () => core, internal: false })
  const call = async (method, path, body) => {
    const request = Readable.from(body ? [Buffer.from(body)] : [])
    request.method = method
    request.headers = {}
    let status, payload
    const response = { writeHead(code) { status = code }, setHeader() {}, end(text) { payload = JSON.parse(text) } }
    await api(request, response, new URL(`http://h${path}`))
    return { status, payload }
  }
  const refused = await call('POST', '/api/terminals/friend-mac/keys/ssh', JSON.stringify({ key: '-----BEGIN OPENSSH PRIVATE KEY-----' }))
  assert.equal(refused.status, 400)
  assert.equal(refused.payload.error, 'KEY_IN_REQUEST_REFUSED')
  assert.equal(JSON.stringify(refused.payload).includes('BEGIN'), false)
  const opened = await call('POST', '/api/terminals/friend-mac/keys/ssh')
  assert.equal(opened.status, 200)
  assert.equal(opened.payload.secretRequest.id, requestId)
  assert.equal((await call('DELETE', '/api/terminals/friend-mac/keys/ssh')).payload.terminal.sshKeyConfigured, false)
})

test('DELETE, replacement and a target change win over a late card; close joins in-flight key work', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-keys-stale-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const native = fakeNative()
  const credentials = fakeCredentials()
  const core = createTerminalsCore({ stateRoot, credentials, adapter: native })
  t.after(() => core.close())
  await core.registry.put(terminal)
  const late = id => credentials.emit({ terminalId: 'friend-mac', purpose: 'terminal.ssh', handle, revision: 1, available: true, reason: 'revision', requestId: id })

  await core.keys.request('friend-mac', 'ssh') // A
  await core.keys.remove('friend-mac', 'ssh')
  assert.deepEqual(credentials.calls.findLast(call => call.op === 'unbind'), { op: 'unbind', ref: null, scope: { terminalId: 'friend-mac', purpose: 'terminal.ssh' } }, 'pending-only DELETE cancels the scope')
  late(requestId)
  await settle()
  assert.equal((await core.registry.get('friend-mac')).sshKeyConfigured, false, 'DELETE wins over the late card')

  await core.keys.request('friend-mac', 'ssh') // B replaces nothing pending; then A again replaces B
  await core.keys.request('friend-mac', 'ssh')
  late(requestB)
  await settle()
  assert.equal((await core.registry.get('friend-mac')).sshKeyConfigured, false, 'a replaced request does not bind')

  const bound = await core.registry.get('friend-mac')
  await core.registry.put({ terminalId: 'friend-mac', host: '192.168.1.41' })
  const moved = await core.registry.get('friend-mac')
  assert.deepEqual([moved.sshKeyPending, moved.hostTrust], [false, undefined], 'a new target drops the old pending request and trust')
  late(requestId)
  await settle()
  assert.equal((await core.registry.get('friend-mac')).sshKeyConfigured, false, 'a late card for the old target is ignored')
  const registers = native.calls.filter(call => call.op === 'register').length
  await core.keys.request('friend-mac', 'ssh')
  assert.equal(native.calls.filter(call => call.op === 'register').length, registers + 1, 'the new target gets its own Aiterm binding')
  assert.deepEqual(native.calls.filter(call => call.op === 'register').at(-1).target, { host: '192.168.1.41', user: 'yui', port: 22 })
  await assert.rejects(core.registry.put({ terminalId: 'friend-mac', host: '192.168.1.42', confirmHostKey: `SHA256:${'A'.repeat(43)}` }), { code: 'INVALID_TERMINAL' })
  void bound

  // close joins startup reconciliation before the credential provider may close.
  let release
  credentials.setCurrent(() => new Promise(resolve => { release = () => resolve({ handle, revision: 1, available: true, requestId }) }))
  const restarted = createTerminalsCore({ stateRoot, credentials, adapter: native })
  let closed = false
  const closing = restarted.close().then(() => { closed = true })
  await until(() => release)
  await settle()
  assert.equal(closed, false, 'close waits for reconciliation in flight')
  release()
  await closing
})

test('mounted core: a card key is loaded into Aiterm before its own check; a native terminal moved to a new host gets a new binding', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-keys-core-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const native = fakeNative()
  const credentials = fakeCredentials()
  const core = createTerminalsCore({ stateRoot, credentials, adapter: native })
  t.after(() => core.close())
  const registered = 'd1b2c3d4-1234-4234-8234-123456789abc'

  // Card key through the real core seam (lazy adapter forwards loadCredential).
  await core.registry.put(terminal)
  await core.keys.request('friend-mac', 'ssh')
  credentials.emit({ terminalId: 'friend-mac', purpose: 'terminal.ssh', handle, revision: 1, available: true, reason: 'revision', requestId })
  await settle()
  await core.registry.put({ terminalId: 'friend-mac', confirmHostKey: fingerprint })
  assert.equal(native.calls.find(call => call.op === 'confirmHostKey').ref, registered)
  assert.equal((await core.reachability.check('friend-mac')).reachable, true)
  const load = native.calls.findIndex(call => call.op === 'loadCredential')
  assert.ok(load >= 0 && load < native.calls.findIndex(call => call.op === 'open'), 'key loaded before the open')
  assert.deepEqual((({ op, ref, handle: h, purpose }) => ({ op, ref, h, purpose }))(native.calls[load]), { op: 'loadCredential', ref: registered, h: handle, purpose: 'ssh-key' })

  // Native Owner terminal -> host change: the old native binding is neither reused nor auto-trusted.
  await core.registry.put({ terminalId: 'owner-mac', host: '192.168.1.12', user: 'kite', os: 'macos', accountOwner: 'owner', sshKeyRef: nativeHandle })
  assert.equal((await core.registry.get('owner-mac')).keySource, 'terminal-native')
  const moved = await core.registry.put({ terminalId: 'owner-mac', host: '192.168.1.13' })
  assert.deepEqual([moved.sshKeyConfigured, moved.keySource, moved.hostTrust], [false, null, undefined])
  assert.deepEqual(credentials.calls.find(call => call.op === 'unbind'), { op: 'unbind', ref: nativeHandle, scope: { terminalId: 'owner-mac', purpose: 'terminal.ssh' } })
  const trustsBefore = native.calls.filter(call => call.op === 'trust').length
  await core.registry.put({ terminalId: 'owner-mac', user: 'kite' })
  assert.equal(native.calls.filter(call => call.op === 'trust').length, trustsBefore, 'no auto-trust from the old binding')
  await core.keys.request('owner-mac', 'ssh')
  assert.deepEqual(native.calls.filter(call => call.op === 'register').at(-1).target, { host: '192.168.1.13', user: 'kite', port: 22 }, 'a new binding for the new target')
  assert.equal(native.calls.some(call => call.op === 'confirmHostKey' && call.ref === 'native-binding'), false)
})

test('S2 trust attest: keyless binding first, trust only on Aiterm equality, key setting reuses the binding', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-trust-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const native = fakeNative()
  const core = createTerminalsCore({ stateRoot, credentials: fakeCredentials(), adapter: native })
  t.after(() => core.close())
  await core.registry.put(terminal)
  const api = createTerminalsApi({ terminals: () => core, internal: false })
  const call = async (method, path, body) => {
    const request = Readable.from(body ? [Buffer.from(body)] : [])
    request.method = method
    request.headers = {}
    let status, payload
    const response = { writeHead(code) { status = code }, setHeader() {}, end(text) { payload = JSON.parse(text) } }
    try { await api(request, response, new URL(`http://h${path}`)) } catch (error) { status = error.status; payload = { error: error.code } }
    return { status, payload }
  }

  assert.equal((await call('POST', '/api/terminals/friend-mac/trust', JSON.stringify({ fingerprint, host: 'x' }))).status, 400)
  assert.deepEqual((await call('POST', '/api/terminals/nope/trust', JSON.stringify({ fingerprint }))).payload, { error: 'TERMINAL_NOT_FOUND' })

  // Unreachable scan: nothing written, 503.
  native.confirmHostKey = async () => { throw Object.assign(new Error('x'), { code: 'UNREACHABLE' }) }
  assert.deepEqual(await call('POST', '/api/terminals/friend-mac/trust', JSON.stringify({ fingerprint })), { status: 503, payload: { error: 'TERMINAL_UNAVAILABLE' } })
  // Another machine answers: 409, nothing written.
  native.confirmHostKey = async () => { throw Object.assign(new Error('x'), { code: 'HOST_KEY_FINGERPRINT_MISMATCH' }) }
  assert.deepEqual(await call('POST', '/api/terminals/friend-mac/trust', JSON.stringify({ fingerprint })), { status: 409, payload: { error: 'HOST_KEY_FINGERPRINT_MISMATCH' } })
  assert.equal((await core.registry.get('friend-mac')).hostTrust, undefined)

  delete native.confirmHostKey
  native.confirmHostKey = async (ref, value) => { native.calls.push({ op: 'confirmHostKey', ref, fingerprint: value }); return { provider: 'aiterm.known-hosts.v1', revision: `sha256:${'b'.repeat(64)}` } }
  const ok = await call('POST', '/api/terminals/friend-mac/trust', JSON.stringify({ fingerprint }))
  assert.equal(ok.status, 200)
  assert.equal(ok.payload.terminal.hostTrust.revision, `sha256:${'b'.repeat(64)}`)
  assert.equal(ok.payload.terminal.bindingRef, undefined, 'binding ref stays internal')
  const registered = 'd1b2c3d4-1234-4234-8234-123456789abc'
  assert.equal(native.calls.find(c => c.op === 'confirmHostKey').ref, registered)
  await core.keys.request('friend-mac', 'ssh')
  assert.equal(native.calls.filter(c => c.op === 'register').length, 1, 'key setting reuses the attest binding')
})

test('first-use trust (accept-new): no held trust -> scanned fingerprint goes to trust-confirm; a held trust is bound, never overwritten', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-accept-new-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const native = fakeNative()
  const scanned = `SHA256:${'Q'.repeat(43)}`
  native.trust = async ref => { native.calls.push({ op: 'trust', ref }); return null }
  native.scanHostKey = async target => { native.calls.push({ op: 'scan', target }); return scanned }
  const credentials = fakeCredentials()
  const core = createTerminalsCore({ stateRoot, credentials, adapter: native })
  t.after(() => core.close())
  await core.registry.put({ ...terminal, os: 'windows', host: '192.168.1.11', user: 'kite_' })
  assert.equal(native.calls.some(call => call.op === 'scan'), false, 'no binding yet: nothing to trust')
  await core.keys.request('friend-mac', 'ssh')
  credentials.emit({ terminalId: 'friend-mac', purpose: 'terminal.ssh', handle, revision: 1, available: true, reason: 'revision', requestId })
  // The card's key is applied by several file writes after the event; wait for the trust, not for a fixed time.
  for (let i = 0; i < 400 && !(await core.registry.get('friend-mac')).hostTrust; i++) await settle()
  assert.deepEqual(native.calls.find(call => call.op === 'scan').target, { host: '192.168.1.11', port: 22 })
  assert.equal(native.calls.find(call => call.op === 'confirmHostKey').fingerprint, scanned)
  assert.equal((await core.registry.get('friend-mac')).hostTrust.revision, `sha256:${'b'.repeat(64)}`, 'trusted without the Owner typing a fingerprint')

  // A key Aiterm already holds wins: bound as-is, no scan (a changed key keeps stopping at HOST_KEY_MISMATCH).
  const held = fakeNative({ trustRevision: `sha256:${'c'.repeat(64)}` })
  held.scanHostKey = async () => { held.calls.push({ op: 'scan' }); return scanned }
  const root2 = await mkdtemp(join(tmpdir(), 'terminals-accept-held-'))
  t.after(() => rm(root2, { recursive: true, force: true }))
  const credentials2 = fakeCredentials()
  const core2 = createTerminalsCore({ stateRoot: root2, credentials: credentials2, adapter: held })
  t.after(() => core2.close())
  await core2.registry.put(terminal)
  await core2.keys.request('friend-mac', 'ssh')
  assert.equal((await core2.reachability.check('friend-mac')).reachable !== undefined, true)
  assert.equal((await core2.registry.get('friend-mac')).hostTrust.revision, `sha256:${'c'.repeat(64)}`)
  assert.equal(held.calls.some(call => call.op === 'scan' || call.op === 'confirmHostKey'), false)

  // Scan fails (asleep): nothing trusted, check still answers.
  native.scanHostKey = async () => { throw Object.assign(new Error('x'), { code: 'UNREACHABLE' }) }
  await core.registry.put({ terminalId: 'other-pc', host: '192.168.1.50', user: 'a', os: 'linux', accountOwner: 'terminal-owner' })
  await core.keys.request('other-pc', 'ssh')
  await core.reachability.check('other-pc')
  assert.equal((await core.registry.get('other-pc')).hostTrust, undefined)
})

test('one save that moves the target and sets a sudo key; a bound sudo key leaves its open card pending', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-keys-machine-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const core = createTerminalsCore({ stateRoot, credentials: fakeCredentials(), adapter: fakeNative() })
  t.after(() => core.close())
  await core.registry.put(terminal)
  await core.keys.request('friend-mac', 'sudo')
  const bound = await core.registry.put({ terminalId: 'friend-mac', sudoKeyRef: handle })
  assert.deepEqual([bound.sudoKeyConfigured, bound.sudoKeyPending], [true, true])
  const moved = await core.registry.put({ terminalId: 'friend-mac', host: '192.168.1.41' })
  assert.deepEqual([moved.sudoKeyConfigured, moved.sudoKeyPending], [true, false], 'a sudo key stays; its open card is dropped')
})

// Through the real usage services and assembly: card cancel -> projection -> terminals credentials port.
async function usageFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'terminals-cancel-'))
  const bots = new Map()
  let ports
  const service = createUsageServices({ root, bots, rooms: new Map(), effect: async () => {},
    onProjection: async row => { await ports.onProjection(row, { phase: 'update', generation: 'cancel-test' }) } })
  const assembly = createUsageAssembly({ root, getServices: () => ({ bots }), onEffect() {},
    createProcess(value) {
      ports = value
      return { async initialize() {}, async activate() {},
        request(method, params, options) {
          const run = service.request(method, params, value.authorizeActor(method, options.capturedAuthorization))
          Object.defineProperty(run, 'completion', { value: run }); return run
        }, async close() { await service.quiesce(); service.close() } }
    } })
  await service.initializeSettings(); await service.initialize()
  ports.onSnapshotStart({ generation: 'cancel-test' })
  for (const row of service.snapshot()) await ports.onProjection(row, { phase: 'snapshot', generation: 'cancel-test' })
  ports.onSnapshotEnd({ generation: 'cancel-test' })
  t.after(async () => { await assembly.close(); await rm(root, { recursive: true, force: true }) })
  const cancel = id => service.request('secrets.cancel', { id }, { kind: 'owner', botId: null })
  return { root, assembly, cancel }
}

test('a cancelled key card does not leave the terminal pending; a configured key stays', async t => {
  const { root, assembly, cancel } = await usageFixture(t)
  await assembly.initializeServices()
  const core = createTerminalsCore({ stateRoot: root, credentials: assembly.credentials, adapter: fakeNative() })
  t.after(() => core.close())
  await core.registry.put(terminal)
  const state = async () => { const item = await core.registry.get('friend-mac'); return [item.sshKeyConfigured, item.sshKeyPending] }

  const first = await core.keys.request('friend-mac', 'ssh')
  await cancel(first.secretRequest.id)
  await until(async () => !(await state())[1])
  assert.deepEqual(await state(), [false, false])

  await core.registry.put({ terminalId: 'friend-mac', sshKeyRef: nativeHandle })
  const replacing = await core.keys.request('friend-mac', 'ssh')
  assert.deepEqual(await state(), [true, true])
  await cancel(replacing.secretRequest.id)
  await until(async () => !(await state())[1])
  assert.deepEqual(await state(), [true, false])
})

test('a card cancelled while terminals was down is cleared at start, after the usage services are up', async t => {
  const { root, assembly, cancel } = await usageFixture(t)
  await assembly.initializeServices()
  const before = createTerminalsCore({ stateRoot: root, credentials: { ...assembly.credentials, watchCancelled: undefined }, adapter: fakeNative() })
  await before.registry.put(terminal)
  const { secretRequest } = await before.keys.request('friend-mac', 'sudo')
  await cancel(secretRequest.id)
  assert.equal((await before.registry.get('friend-mac')).sudoKeyPending, true)
  await before.close()
  const restarted = createTerminalsCore({ stateRoot: root, credentials: assembly.credentials, adapter: fakeNative() })
  t.after(() => restarted.close())
  await restarted.ready
  assert.equal((await restarted.registry.get('friend-mac')).sudoKeyPending, false)
})

test('close() does not wait for a usage assembly that never initialized', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-cancel-close-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const credentials = fakeCredentials()
  const first = createTerminalsCore({ stateRoot, credentials, adapter: fakeNative() })
  await first.registry.put(terminal)
  await first.keys.request('friend-mac', 'ssh')
  await first.close()
  credentials.calls.length = 0
  const stuck = createTerminalsCore({ stateRoot, credentials: { ...credentials, requestStatus: () => new Promise(() => {}) }, adapter: fakeNative() })
  await settle()
  await stuck.close()
  assert.deepEqual(credentials.calls.filter(call => call.op === 'current'), [], 'current() is not asked before the services are up')
})

test('a cancelled login card ends the wait for its password', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-cancel-login-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const listeners = new Set()
  const credentials = { ...fakeCredentials(), watchCancelled: listener => { listeners.add(listener); return () => listeners.delete(listener) } }
  const core = createTerminalsCore({ stateRoot, credentials, adapter: fakeNative() })
  t.after(() => core.close())
  await core.registry.put({ ...terminal, sshKeyRef: nativeHandle })
  await core.keys.authorize('friend-mac')
  const pending = async () => (await core.registry.get('friend-mac')).keyAuthorizationPending
  assert.equal(await pending(), true)
  const cancelled = id => { for (const listener of listeners) listener({ terminalId: 'friend-mac', purpose: 'terminal.login', requestId: id }) }
  cancelled(requestB)
  await settle()
  assert.equal(await pending(), true, 'another request id is not the open one')
  cancelled(requestId)
  await until(async () => !await pending())
  assert.equal(await pending(), false)
})
