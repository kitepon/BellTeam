import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTerminalConnection } from '../src/terminals/connection.mjs'
import { createTerminalsCore } from '../src/terminals/core.mjs'
import { fakeNative, fakeSecrets, fastClock } from './helpers/terminals-native-double.mjs'
import { launchRefusal } from '../src/agent-launch-error.mjs'
import { notStarted } from '../src/remote-seats.mjs'

const sshKeyRef = 'a1b2c3d4-1234-4234-8234-123456789abc'
const hostTrust = { provider: 'aiterm.known-hosts.v1', revision: `sha256:${'a'.repeat(64)}` }
const base = { terminalId: 'owner-macbook', host: '192.168.1.12', user: 'kite', port: 22, os: 'macos', accountOwner: 'owner', sshKeyRef, hostTrust, revision: 1 }
const request = { terminalId: 'owner-macbook', memberId: 'bot-1', projectRoot: '/Users/kite/work/app', harness: 'claude-code' }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

function setup(t, { target = base, native = fakeNative(), secrets = fakeSecrets(), ...options } = {}) {
  const updates = []
  const registry = {
    async target(id) { return id === target?.terminalId ? structuredClone(target) : null },
    async update(id, patch) { updates.push({ id, patch }) }
  }
  const connection = createTerminalConnection({ registry, secrets, native, probeClock: fastClock, ...options })
  t.after(() => connection.dispose())
  return { connection, native, secrets, updates }
}

test('target hands execution the Aiterm launch target and runs C8 once per Claude Code launch', async t => {
  const { connection, native, secrets } = setup(t)
  assert.deepEqual(await connection.target(request), {
    terminal: { ref: `native-${sshKeyRef}`, target: { host: '192.168.1.12', user: 'kite', port: 22 }, trustRevision: hostTrust.revision, credentialRevision: 3 },
    cwd: '/Users/kite/work/app',
    os: 'macos',
    accountOwner: 'owner'
  })
  assert.deepEqual(secrets.calls[0], { handle: sshKeyRef, context: { terminalId: 'owner-macbook', memberId: 'bot-1', purpose: 'terminal.ssh' } })
  assert.deepEqual(native.calls.filter(call => call.op === 'command').map(call => call.command), ['claude_version', 'claude_update', 'claude_version'])
  assert.equal(native.sessions.every(session => session.closed), true, 'C8 process is transient')
  assert.deepEqual((({ before, after, outcome }) => ({ before, after, outcome }))(connection.maintenance.last('owner-macbook')), { before: '1.0.0', after: '1.0.1', outcome: 'updated' })

  const before = native.sessions.length
  await connection.target({ ...request, harness: 'codex' })
  assert.equal(native.sessions.length, before, 'no upkeep for other CLIs')
  await Promise.all([connection.target(request), connection.target(request)])
  assert.equal(native.sessions.length, before + 1, 'concurrent launches share one upkeep run')
})

test('a key-reader terminal needs no key load: availability comes from the reader, no Mika call, nothing loaded', async t => {
  const bindingRef = 'b1b2c3d4-1234-4234-8234-123456789abc'
  const sudoKeyRef = 'c1b2c3d4-1234-4234-8234-123456789abc'
  const state = { available: true }
  const keyReader = { owns: id => id === 'owner-macbook', available: async () => ({ available: state.available, revision: 4 }), agentSocket: () => '/tmp/bellteam-terminals/agent/module.sock' }
  const sudoCalls = []
  const secrets = { ...fakeSecrets(), credential(handle, context) { sudoCalls.push(context.purpose); return { handle, revision: 2, available: true } }, withResolved() { throw new Error('no value may be resolved here') } }
  const { connection, native } = setup(t, { target: { ...base, keySource: 'secret', bindingRef, sudoKeyRef }, secrets, keyReader })
  const { terminal } = await connection.target({ ...request, harness: 'codex' })
  assert.deepEqual(terminal.credential, { handle: sshKeyRef, revision: 4 })
  assert.deepEqual(sudoCalls, ['terminal.sudo'], 'only the optional sudo key still asks Mika')
  await connection.target(request)
  assert.equal(native.calls.some(call => call.op === 'loadCredential' || call.op === 'loadAgent'), false, 'nothing is loaded into Aiterm or an agent')
  state.available = false
  await assert.rejects(connection.target(request), error => error.code === 'CREDENTIAL_UNAVAILABLE' || error.effect === 'not_started')
})

test('a secret-key terminal hands the Mika handle, never a value; optional sudo never gates', async t => {
  const bindingRef = 'b1b2c3d4-1234-4234-8234-123456789abc'
  const sudoKeyRef = 'c1b2c3d4-1234-4234-8234-123456789abc'
  const cardSecrets = { ...fakeSecrets(), calls: [], credential(handle, context) { this.calls.push({ op: 'credential', handle, context }); return { handle, revision: 2, available: true } },
    async withResolved(handle, context, consume) { this.calls.push({ op: 'resolve', handle, context }); return consume('KEYBYTES') } }
  const secret = setup(t, { target: { ...base, keySource: 'secret', bindingRef, sudoKeyRef }, secrets: cardSecrets })
  const { terminal } = await secret.connection.target({ ...request, harness: 'codex' })
  assert.deepEqual(terminal, { ref: bindingRef, target: { host: '192.168.1.12', user: 'kite', port: 22 }, trustRevision: hostTrust.revision,
    credential: { handle: sshKeyRef, revision: 2 }, sudoCredential: { handle: sudoKeyRef, revision: 2 } })
  assert.equal(secret.secrets.calls.some(call => call.op !== 'credential'), false, 'the target itself resolves no key value')
  await secret.connection.target(request)
  assert.deepEqual(secret.native.calls.find(call => call.op === 'loadCredential'), { op: 'loadCredential', ref: bindingRef, terminalId: 'owner-macbook', handle: sshKeyRef, revision: 2, purpose: 'ssh-key', keyLength: 8 },
    'C8 open loads the key into Aiterm first (stdin), never into the target')
  assert.ok(secret.native.calls.findIndex(call => call.op === 'loadCredential') < secret.native.calls.findIndex(call => call.op === 'open'))
  assert.deepEqual(secret.native.calls.find(call => call.op === 'open').binding.credential, { handle: sshKeyRef, revision: 2 })
  // Resolution suspended across a revision: no stale credential-load.
  const gate = deferred()
  const slow = { ...cardSecrets, calls: [], async withResolved(handle, context, consume) { await gate.promise; return consume('KEYBYTES') } }
  const suspended = setup(t, { target: { ...base, keySource: 'secret', bindingRef }, secrets: slow })
  const stale = suspended.connection.target(request)
  await wait(1)
  suspended.connection.onRegistryChange({ terminalId: 'owner-macbook', revision: 2, removed: false })
  gate.resolve()
  await assert.rejects(stale, { code: 'TERMINAL_UNAVAILABLE' })
  assert.equal(suspended.native.calls.some(call => call.op === 'loadCredential'), false)
  // The handle's revision changed between the target read and resolution: Mika refuses, nothing is loaded.
  const refreshed = { ...cardSecrets, calls: [], async withResolved(handle, context, consume) {
    if (context.expectedRevision !== 3) throw Object.assign(new Error('stale'), { code: 'SECRET_CREDENTIAL_STALE' })
    return consume('NEWERBYTES') } }
  const changed = setup(t, { target: { ...base, keySource: 'secret', bindingRef }, secrets: refreshed })
  await assert.rejects(changed.connection.target(request), { code: 'CREDENTIAL_UNAVAILABLE' })
  assert.equal(changed.native.calls.some(call => call.op === 'loadCredential'), false)
  const unbound = setup(t, { target: { ...base, keySource: 'secret' } })
  await assert.rejects(unbound.connection.target(request), { code: 'CREDENTIAL_UNAVAILABLE', reason: 'BINDING_UNSET' })
  const sudoDown = { ...fakeSecrets(), credential: (handle, context) => ({ handle, revision: 2, available: context.purpose !== 'terminal.sudo' }), withResolved: fakeSecrets().withResolved }
  const native = setup(t, { target: { ...base, sudoKeyRef }, secrets: sudoDown })
  assert.equal('sudoCredential' in (await native.connection.target({ ...request, harness: 'codex' })).terminal, false)
})

test('C8 covers the other harnesses with cli_* and refuses a logged-out codex/grok like Aiterm refuses the rest', async t => {
  const { connection, native } = setup(t)
  await connection.target({ ...request, harness: 'cursor-cli' })
  assert.deepEqual(native.calls.filter(call => call.op === 'command').map(call => [call.command, call.args?.harness]),
    [['cli_version', 'cursor-cli'], ['cli_update', 'cursor-cli'], ['cli_version', 'cursor-cli']], 'no auth check where Aiterm preflights')
  assert.equal(connection.maintenance.last('owner-macbook', 'cursor-cli').loggedIn, null)
  assert.equal(connection.maintenance.last('owner-macbook'), null, 'claude-code record untouched')
  await connection.target({ ...request, harness: 'codex-cli' })
  assert.equal(connection.maintenance.last('owner-macbook', 'codex-cli').loggedIn, true)

  const out = setup(t, { native: fakeNative({ loggedIn: false }) })
  const error = await out.connection.target({ ...request, harness: 'grok-cli' }).catch(error => error)
  assert.equal(error.code, 'AGENT_AUTH_REQUIRED')
  assert.equal(launchRefusal(error.launchRefusal)?.code, error.code, 'execution reads it as a launch refusal')
  assert.equal(notStarted(error).effect, 'not_started')
  assert.match(error.action, /^MacのGrok CLIにログインが必要です/)
  await wait(20)
  assert.equal(out.native.sessions.length, 1, 'no availability observer for a login')
  const unclear = setup(t, { native: fakeNative({ loggedIn: 'maybe' }) })
  assert.equal((await unclear.connection.target({ ...request, harness: 'codex-cli' })).cwd, request.projectRoot, 'unclear answer never vetoes')
})

test('installs when Claude is missing and a failed update still returns the target', async t => {
  const missing = setup(t, { native: fakeNative({ versions: [null, '2.0.0'] }) })
  await missing.connection.target(request)
  assert.equal(missing.native.calls.filter(call => call.op === 'command')[1].command, 'claude_install')
  assert.equal(missing.connection.maintenance.last('owner-macbook').outcome, 'updated')
  const failing = setup(t, { native: fakeNative({ updateCode: 1 }) })
  assert.equal((await failing.connection.target(request)).cwd, request.projectRoot)
  assert.equal(failing.connection.maintenance.last('owner-macbook').outcome, 'failed')
})

test('classifies failures as not_started without echoing native or secret text', async t => {
  const leaking = setup(t, { native: fakeNative({ connectError: new Error(`ssh: native-${sshKeyRef} key body`) }) })
  await assert.rejects(leaking.connection.target(request), error => error.code === 'TERMINAL_UNAVAILABLE' && error.effect === 'not_started' && !error.message.includes('native-'))
  const mismatch = setup(t, { native: fakeNative({ connectError: Object.assign(new Error('x'), { code: 'HOST_KEY_MISMATCH', action: 'confirm the new host key' }) }) })
  await assert.rejects(mismatch.connection.target(request), { code: 'TARGET_MISMATCH', reason: 'HOST_KEY_MISMATCH', action: '192.168.1.12 のMacを確かめてください。Webの「端末」でこの端末の指紋を確かめて「この指紋を信用する」を押すと使えます' })
  const stale = setup(t, { native: fakeNative({ connectError: Object.assign(new Error('x'), { code: 'HOST_TRUST_STALE' }) }) })
  await assert.rejects(stale.connection.target(request), { code: 'TARGET_MISMATCH' })
  assert.deepEqual(stale.updates, [{ id: 'owner-macbook', patch: { hostTrust: { provider: 'aiterm.known-hosts.v1', revision: `sha256:${'b'.repeat(64)}` } } }])
  const auth = setup(t, { native: fakeNative({ connectError: Object.assign(new Error('x'), { code: 'AUTH_FAILED' }) }) })
  await assert.rejects(auth.connection.target(request), { code: 'CREDENTIAL_UNAVAILABLE' })
  const keyless = setup(t, { target: { ...base, sshKeyRef: undefined } })
  await assert.rejects(keyless.connection.target(request), { code: 'CREDENTIAL_UNAVAILABLE', reason: 'SSH_KEY_UNSET' })
  assert.equal(keyless.native.calls.length + keyless.secrets.calls.length, 0)
  const untrusted = setup(t, { target: { ...base, hostTrust: undefined } })
  await assert.rejects(untrusted.connection.target(request), { code: 'TARGET_MISMATCH', reason: 'HOST_TRUST_MISSING', action: '192.168.1.12 のMacを確かめてください。そのMacでBellTeamアプリを開くと、自動で確かめます' })
  assert.equal(untrusted.native.calls.length, 0)
  // The Windows app attests its own PC like the Mac app (Trony ruling 2026-11-11); Linux has no app.
  const untrustedPc = setup(t, { target: { ...base, os: 'windows', hostTrust: undefined } })
  await assert.rejects(untrustedPc.connection.target({ ...request, projectRoot: 'C:\\Users\\kite_\\BellTeam' }), { code: 'TARGET_MISMATCH', reason: 'HOST_TRUST_MISSING', action: '192.168.1.12 のWindowsを確かめてください。そのWindowsでBellTeamアプリを開くと、自動で確かめます' })
  const untrustedLinux = setup(t, { target: { ...base, os: 'linux', hostTrust: undefined } })
  await assert.rejects(untrustedLinux.connection.target(request), { code: 'TARGET_MISMATCH', reason: 'HOST_TRUST_MISSING', action: '192.168.1.12 のLinuxを確かめてください。Webの「端末」でこの端末の指紋を確かめて「この指紋を信用する」を押すと使えます' })
  await assert.rejects(setup(t, { secrets: fakeSecrets({ unavailable: true }) }).connection.target(request), { code: 'CREDENTIAL_UNAVAILABLE' })
  const keyValue = setup(t, { secrets: { withResolved: (handle, context, consume) => consume('-----BEGIN key') } })
  await assert.rejects(keyValue.connection.target(request), { code: 'CREDENTIAL_UNAVAILABLE' })
  const { connection } = setup(t)
  await assert.rejects(connection.target({ ...request, projectRoot: 'work/app' }), { code: 'TARGET_MISMATCH' })
  await assert.rejects(connection.target({ ...request, memberId: undefined }), { code: 'TARGET_MISMATCH' })
  assert.equal((await setup(t, { target: { ...base, accountOwner: 'terminal-owner' } }).connection.target(request)).accountOwner, 'terminal-owner')
})

test('emits available on credential, observer and registry exits', async t => {
  const native = fakeNative({ connectError: Object.assign(new Error('x'), { code: 'UNREACHABLE' }) })
  const { connection } = setup(t, { native })
  const seen = []
  connection.onAvailable(event => seen.push(event.terminalId))
  await assert.rejects(connection.target(request), { code: 'TERMINAL_UNAVAILABLE' })
  await connection.onCredentialEvent({ handle: sshKeyRef, available: true, reason: 'availability' })
  assert.deepEqual(seen, ['owner-macbook'])

  await assert.rejects(connection.target(request))
  native.connectError = undefined
  await wait(30)
  assert.deepEqual(seen, ['owner-macbook', 'owner-macbook'], 'observer check succeeded once and stopped')
  connection.onRegistryChange({ terminalId: 'owner-macbook', revision: 2, removed: false })
  assert.equal(seen.length, 3)

  // observe: execution arms the same observer after Aiterm's launch failed; idempotent while armed.
  native.connectError = Object.assign(new Error('x'), { code: 'UNREACHABLE' })
  connection.observe('owner-macbook')
  connection.observe('owner-macbook')
  await wait(8)
  native.connectError = undefined
  await wait(30)
  assert.equal(seen.length, 4, 'one available edge for the armed observer')
})

test('core self-check: changes while one runs ask for exactly one more, and close joins it', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-selfcheck-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const native = fakeNative()
  const opens = []
  const connect = native.connect
  let release
  native.connect = async request => { opens.push(request); await new Promise(resolve => { release = resolve }); return connect(request) }
  const core = createTerminalsCore({ stateRoot, credentials: fakeSecrets(), adapter: native, probeClock: fastClock })
  const until = async count => { while (opens.length < count) await new Promise(resolve => setTimeout(resolve, 5)) }
  await core.registry.put({ terminalId: 'owner-macbook', host: '192.168.1.12', user: 'kite', os: 'macos', accountOwner: 'owner', sshKeyRef })
  await until(1)
  await core.registry.put({ terminalId: 'owner-macbook', user: 'kite2' })
  await core.registry.put({ terminalId: 'owner-macbook', sshKeyRef })
  assert.equal(opens.length, 1, 'joins the running check')
  release()
  await until(2)
  const closed = core.close()
  release()
  await closed
  assert.equal(opens.length, 2)
})

test('core mounts registry put/enroll, watch and target-mismatch reporting', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-core-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const native = fakeNative()
  const reports = []
  const core = createTerminalsCore({ stateRoot, credentials: fakeSecrets(), adapter: native, report: dto => reports.push(dto), probeClock: fastClock })
  t.after(() => core.close())
  const events = []
  core.watch(event => events.push(event))
  const fingerprint = `SHA256:${'A'.repeat(43)}`
  const created = await core.registry.put({ terminalId: 'owner-macbook', host: '192.168.1.12', user: 'kite', os: 'macos', accountOwner: 'owner', sshKeyRef })
  assert.equal(created.hostTrust.revision, `sha256:${'b'.repeat(64)}`, 'binds the trust Aiterm already holds')
  assert.deepEqual(native.calls[0], { op: 'trust', ref: `native-${sshKeyRef}` })
  await core.registry.put({ terminalId: 'owner-macbook', confirmHostKey: fingerprint })
  assert.deepEqual(native.calls.find(call => call.op === 'confirmHostKey'), { op: 'confirmHostKey', ref: `native-${sshKeyRef}`, fingerprint })
  assert.equal(created.sshKeyConfigured, true)
  assert.equal((await core.registry.get('owner-macbook')).maintenance, null)
  assert.equal('sshKeyRef' in created, false)
  assert.deepEqual(events.map(event => [event.terminalId, event.reachable]), [['owner-macbook', true], ['owner-macbook', true]], 'each registry revision publishes availability')
  const checked = await core.reachability.check('owner-macbook')
  assert.equal(checked.reachable, true)
  // The open inside the check records its own time, a few ms after observedAt; the newest wins.
  const shown = (await core.registry.get('owner-macbook')).lastCheck
  assert.deepEqual({ ...shown, checkedAt: null }, { reachable: true, reason: null, checkedAt: null }, 'the last check rides on the projection')
  assert.ok(shown.checkedAt >= checked.observedAt)
  native.connectError = Object.assign(new Error('x'), { code: 'UNREACHABLE' })
  const asleep = await core.reachability.check('owner-macbook')
  assert.deepEqual((await core.registry.list())[0].lastCheck, { reachable: false, reason: 'UNREACHABLE', action: asleep.action, checkedAt: asleep.observedAt })
  native.connectError = undefined
  // The server's own check runs in the background: wait for its record, not for a fixed time (a busy machine is slower).
  const selfChecked = async terminals => {
    let seen
    for (let i = 0; i < 2000 && !(seen = (await terminals.registry.get('owner-macbook')).lastCheck); i++) await wait(5)
    return seen
  }
  await core.registry.put({ terminalId: 'owner-macbook', accountOwner: 'terminal-owner' })
  assert.equal((await selfChecked(core)).reachable, true, 'the server re-checks the changed terminal on its own')
  await core.registry.put({ terminalId: 'owner-macbook', accountOwner: 'owner' })
  await selfChecked(core)

  native.connectError = Object.assign(new Error('x'), { code: 'HOST_KEY_MISMATCH', action: 'confirm the new host key' })
  await assert.rejects(core.connection.target(request), { code: 'TARGET_MISMATCH' })
  assert.deepEqual(reports, [{ module: 'terminals', code: 'TERMINAL_TARGET_MISMATCH', terminalId: 'owner-macbook', action: '192.168.1.12 のMacを確かめてください。Webの「端末」でこの端末の指紋を確かめて「この指紋を信用する」を押すと使えます' }])
  const noCredentials = createTerminalsCore({ stateRoot, adapter: native })
  t.after(() => noCredentials.close())
  native.connectError = undefined
  await assert.rejects(noCredentials.connection.target(request), { code: 'CREDENTIAL_UNAVAILABLE' })
  await noCredentials.ready
  assert.equal((await selfChecked(noCredentials)).reachable, false, 'a started server checks each registered terminal once')
})

test('a failed lastCheck never stays shown: opens record it and the observer re-checks (Trony 11/13)', async t => {
  // Production 2026-11-13: the start-up self-check failed (credential not ready); the terminal was used after, the list kept the failure.
  const secrets = fakeSecrets({ unavailable: true })
  const native = fakeNative()
  let tick = Date.parse('2026-11-13T14:03:23Z')
  const { connection } = setup(t, { native, secrets, now: () => new Date(tick += 1000) })
  assert.equal((await connection.check('owner-macbook')).reason, 'CREDENTIAL_UNAVAILABLE')
  assert.equal(connection.lastCheck('owner-macbook').reachable, false)
  const credentialReady = fakeSecrets()
  secrets.withResolved = credentialReady.withResolved
  await connection.target(request)
  assert.equal(connection.lastCheck('owner-macbook').reachable, true, 'a launch upkeep open replaces the start-up failure')
  assert.equal((await connection.folders({ terminalId: 'owner-macbook' })).reason, null)
  assert.equal(connection.lastCheck('owner-macbook').reachable, true)

  // A slow check that started before a successful open does not hide it.
  const gate = deferred()
  native.connectError = Object.assign(new Error('x'), { code: 'UNREACHABLE' })
  const connect = native.connect
  native.connect = async request => { await gate.promise; return connect(request) }
  const slow = connection.check('owner-macbook')
  await wait(1)
  native.connect = connect
  native.connectError = undefined
  await connection.folder({ terminalId: 'owner-macbook', path: '/Users/kite' })
  native.connectError = Object.assign(new Error('x'), { code: 'UNREACHABLE' })
  gate.resolve()
  assert.equal((await slow).reachable, false)
  assert.equal(connection.lastCheck('owner-macbook').reachable, true, 'newest observation wins')
})

test('the observer re-checks a failed check until it reaches the terminal; registry-fixed failures are not probed', async t => {
  const native = fakeNative({ connectError: Object.assign(new Error('x'), { code: 'UNREACHABLE' }) })
  const { connection } = setup(t, { native })
  const seen = []
  connection.onAvailable(event => seen.push(event.terminalId))
  await connection.check('owner-macbook')
  assert.equal(connection.lastCheck('owner-macbook').reachable, false)
  await wait(12)
  assert.equal(connection.lastCheck('owner-macbook').reachable, false, 'still asleep: still shown as failed')
  native.connectError = undefined
  await wait(30)
  assert.equal(connection.lastCheck('owner-macbook').reachable, true, 'the observer replaced the failure on its own')
  assert.deepEqual(seen, ['owner-macbook'], 'one available edge, then the observer ends')
  const opens = native.calls.filter(call => call.op === 'open').length
  await wait(30)
  assert.equal(native.calls.filter(call => call.op === 'open').length, opens, 'no probe after reaching the terminal')

  native.connectError = Object.assign(new Error('x'), { code: 'HOST_KEY_MISMATCH' })
  assert.equal((await connection.check('owner-macbook')).reachable, false)
  await wait(30)
  assert.equal(native.calls.filter(call => call.op === 'open').length, opens + 1, 'a trust mismatch waits for the registry change, not a probe')
})

test('a credential event for the waiting key re-checks so the list follows the key', async t => {
  const secrets = fakeSecrets({ unavailable: true })
  const { connection } = setup(t, { secrets })
  await connection.check('owner-macbook')
  assert.equal(connection.lastCheck('owner-macbook').reason, 'CREDENTIAL_UNAVAILABLE')
  secrets.withResolved = fakeSecrets().withResolved
  await connection.onCredentialEvent({ handle: sshKeyRef, available: true })
  await wait(5)
  assert.equal(connection.lastCheck('owner-macbook').reachable, true)
})

test('a target read across a registry change is never handed out; dispose awaits in-flight runs', async t => {
  const native = fakeNative()
  const targetGate = deferred()
  const closeGate = deferred()
  let gateNext = true
  const registry = { async target(id) { if (gateNext) { gateNext = false; await targetGate.promise } return id === base.terminalId ? structuredClone(base) : null } }
  const connection = createTerminalConnection({ registry, secrets: fakeSecrets(), native, probeClock: fastClock })
  t.after(() => connection.dispose())
  const acrossChange = connection.target(request)
  await wait(1)
  connection.onRegistryChange({ terminalId: 'owner-macbook', revision: 2, removed: false })
  targetGate.resolve()
  await assert.rejects(acrossChange, { code: 'TERMINAL_UNAVAILABLE', effect: 'not_started' })
  assert.equal(native.sessions.length, 0, 'no upkeep against the old revision')

  const realConnect = native.connect
  native.connect = async req => { const session = await realConnect(req); const close = session.close; session.close = async () => { await closeGate.promise; return close() }; return session }
  const probe = connection.check('owner-macbook')
  await wait(1)
  let disposed = false
  const disposing = connection.dispose().then(() => { disposed = true })
  await wait(1)
  assert.equal(disposed, false, 'dispose waits for the probe close')
  closeGate.resolve()
  await disposing
  assert.equal((await probe).reachable, true)
  const before = native.sessions.length
  await assert.rejects(connection.target(request), { code: 'TERMINAL_UNAVAILABLE' })
  assert.equal((await connection.check('owner-macbook')).reachable, false)
  assert.equal(native.sessions.length, before, 'nothing starts after dispose')
  const seen = []
  connection.onAvailable(event => seen.push(event))
  await connection.onCredentialEvent({ handle: sshKeyRef, available: true })
  await wait(20)
  assert.deepEqual(seen, [], 'no wanted terminal or observer after dispose')
})

test('a connect suspended across a registry change or dispose runs no C8 command and is closed before dispose resolves', async t => {
  const native = fakeNative()
  const realConnect = native.connect
  let gate = deferred()
  native.connect = async req => { const session = await realConnect(req); await gate.promise; return session }
  const { connection } = setup(t, { native })
  const revised = connection.target(request)
  const probe = connection.check('owner-macbook')
  await wait(1)
  connection.onRegistryChange({ terminalId: 'owner-macbook', revision: 2, removed: false })
  gate.resolve()
  await assert.rejects(revised, { code: 'TERMINAL_UNAVAILABLE', effect: 'not_started' })
  assert.equal((await probe).reachable, false)
  assert.equal(native.calls.some(call => call.op === 'command'), false, 'no claude_* against the old revision')
  assert.equal(connection.maintenance.last('owner-macbook'), null, 'no C8 record for a discarded run')
  assert.ok(native.sessions.every(session => session.closed))

  gate = deferred()
  const closeGate = deferred()
  native.connect = async req => { const session = await realConnect(req); const close = session.close; session.close = async () => { await closeGate.promise; return close() }; await gate.promise; return session }
  const inFlight = connection.target(request)
  await wait(1)
  let disposed = false
  const disposing = connection.dispose().then(() => { disposed = true })
  gate.resolve()
  await wait(1)
  assert.equal(disposed, false, 'dispose waits for the discard-close')
  closeGate.resolve()
  await disposing
  await assert.rejects(inFlight, { code: 'TERMINAL_UNAVAILABLE' })
  assert.equal(native.calls.some(call => call.op === 'command'), false, 'no C8 command after dispose')
  assert.equal(connection.maintenance.last('owner-macbook'), null)
  assert.ok(native.sessions.every(session => session.closed))

  // First claude_version suspended across a revision: no later C8 command starts, no stale record.
  const later = fakeNative()
  const versionGate = deferred()
  const realLaterConnect = later.connect
  later.connect = async req => { const session = await realLaterConnect(req); const command = session.command; session.command = async op => { const result = await command(op); if (op === 'claude_version') await versionGate.promise; return result }; return session }
  const second = setup(t, { native: later })
  const suspended = second.connection.target(request)
  await wait(1)
  second.connection.onRegistryChange({ terminalId: 'owner-macbook', revision: 2, removed: false })
  versionGate.resolve()
  await assert.rejects(suspended, { code: 'TERMINAL_UNAVAILABLE' })
  assert.deepEqual(later.calls.filter(call => call.op === 'command').map(call => call.command), ['claude_version'])
  assert.equal(second.connection.maintenance.last('owner-macbook'), null)
  assert.ok(later.sessions.every(session => session.closed))
})


test('an older terminal Aiterm that opened launches at once; provision runs in the background and completes the evidence (Trony 2026-11-19 a442j)', async t => {
  const { connection, native } = setup(t)
  Object.assign(native, { remoteVersion: '0.70.74', localVersion: '0.70.77' })
  const gate = deferred()
  native.provision = async req => { native.calls.push({ op: 'provision', ...req }); await gate.promise; native.remoteVersion = native.localVersion; return { schema: 'aiterm.remote-provision.v1', result: 'PROVISIONED', version: '0.70.77' } }

  // The provision is stalled; the launch still returns, on one open, with no close/reopen around it.
  const launched = await connection.target(request)
  assert.ok(launched.terminal)
  assert.equal(launched.aitermVersion, '0.70.74', 'the receiver version of the same open')
  const ops = native.calls.map(c => c.op === 'command' ? 'command' : c.op).filter(op => ['open', 'close', 'provision', 'command'].includes(op))
  assert.deepEqual(ops.filter(op => op !== 'provision'), ['open', 'command', 'command', 'command', 'close'], 'one open, no close and reopen around a provision')
  assert.equal(ops.filter(op => op === 'provision').length, 1)
  assert.equal(native.calls.filter(c => c.op === 'open').length, 1)
  assert.deepEqual(connection.maintenance.last('owner-macbook').aiterm, { before: '0.70.74', after: '0.70.74', outcome: 'updating' })

  // Another harness on the same terminal joins the running provision; no second install, no wait.
  await connection.target({ ...request, harness: 'codex-cli' })
  assert.equal(native.calls.filter(c => c.op === 'provision').length, 1, 'one provision per terminal at a time')

  gate.resolve()
  await wait(10)
  assert.deepEqual(connection.maintenance.last('owner-macbook').aiterm, { before: '0.70.74', after: '0.70.77', outcome: 'updated' }, 'the run completes the evidence')

  native.calls.length = 0
  await connection.target(request)
  assert.equal(native.calls.some(c => c.op === 'provision'), false, 'next launch: already the container version')
  assert.deepEqual(connection.maintenance.last('owner-macbook').aiterm, { before: '0.70.77', after: '0.70.77', outcome: 'current' })
})

test('a failed background provision never vetoes or holds a launch; the next launch retries (Trony 2026-11-19)', async t => {
  const { connection, native } = setup(t)
  Object.assign(native, { remoteVersion: '0.70.74', localVersion: '0.70.77' })
  native.provision = async req => { native.calls.push({ op: 'provision', ...req }); throw Object.assign(new Error('x'), { code: 'PROVISION_FAILED' }) }
  assert.ok((await connection.target(request)).terminal)
  await wait(10)
  assert.deepEqual(connection.maintenance.last('owner-macbook').aiterm, { before: '0.70.74', after: '0.70.74', outcome: 'failed', reason: 'PROVISION_FAILED' })
  await connection.target(request)
  await wait(10)
  assert.equal(native.calls.filter(c => c.op === 'provision').length, 2, 'retried on the next launch')
})

test('an unreadable or newer terminal version never installs; a check and the folder picker never provision (Trony 2026-11-19)', async t => {
  const { connection, native } = setup(t)
  await connection.target(request)
  assert.equal(connection.maintenance.last('owner-macbook').aiterm.outcome, 'unknown')
  Object.assign(native, { remoteVersion: '0.70.78', localVersion: '0.70.77' })
  await connection.target(request)
  assert.equal(connection.maintenance.last('owner-macbook').aiterm.outcome, 'current')
  Object.assign(native, { remoteVersion: '0.70.74' })
  await connection.check('owner-macbook')
  await connection.folders({ terminalId: 'owner-macbook' })
  assert.equal(native.calls.some(c => c.op === 'provision'), false, 'only a launch brings the terminal current')
})

for (const harness of ['antigravity-machine', 'opencode-machine']) test(`${harness} on a switched terminal returns the pinned remote input and forward id with no terminal CLI command`, async t => {
  const bindingRef = '11111111-1111-4111-8111-111111111111'
  const trustCopy = { ref: bindingRef, revision: base.hostTrust.revision, lines: ['192.168.1.12 ssh-ed25519 AAAA'] }
  const native = fakeNative()
  Object.assign(native, { remoteVersion: '0.70.132', localVersion: '0.70.132', trustFile: async () => '/tmp/owner-macbook.known_hosts', agentHeld: async () => true, agentSocket: () => '/tmp/agent.sock' })
  const { connection } = setup(t, { target: { ...base, keySource: 'secret', bindingRef, launchInput: 'remote', trustCopy }, native })
  const target = await connection.target({ ...request, harness })
  assert.deepEqual(native.calls.filter(call => call.op === 'command'), [], 'no agy, opencode or other CLI command runs on the terminal')
  assert.equal(target.remote?.host, '192.168.1.12')
  assert.equal(target.remote?.ssh?.known_hosts_file, '/tmp/owner-macbook.known_hosts')
  assert.equal(target.remote?.ssh?.strict_host_key, true)
  assert.ok(target.forward?.id)
})

test('workspace receipt pin: a stale pin is refused by workspace and target; a registry change mid-run never yields ready (r03c)', async t => {
  const live = structuredClone(base)
  const { connection, native } = setup(t, { target: live })
  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: true, writable: true })
  const commands = () => native.calls.filter(call => call.op === 'command').length
  const first = await connection.workspace({ terminalId: 'owner-macbook', botId: 'bot-1' })
  assert.deepEqual([first.reason, first.botDir.ready, typeof first.workspaceRevision], [null, true, 'string'])
  assert.equal((await connection.workspace({ terminalId: 'owner-macbook', botId: 'bot-1', workspaceRevision: first.workspaceRevision })).botDir.ready, true)
  assert.equal((await connection.target({ ...request, workspaceRevision: first.workspaceRevision })).cwd, request.projectRoot)
  assert.ok(await connection.target(request), 'no pin = legacy callers unchanged')

  live.revision = 2
  const before = commands()
  const stale = await connection.workspace({ terminalId: 'owner-macbook', botId: 'bot-1', workspaceRevision: first.workspaceRevision })
  assert.deepEqual([stale.reason, stale.botDir, commands()], ['TERMINAL_TARGET_CHANGED', undefined, before], 'refused before any terminal command')
  assert.notEqual(stale.workspaceRevision, first.workspaceRevision)
  await assert.rejects(connection.target({ ...request, workspaceRevision: first.workspaceRevision }), { code: 'TERMINAL_TARGET_CHANGED' })
  assert.ok(await connection.target({ ...request, workspaceRevision: stale.workspaceRevision }))

  // Removed and registered again under the same ID: revision restarts at 1, same root, other host.
  const replaced = await connection.workspace({ terminalId: 'owner-macbook', workspaceRevision: stale.workspaceRevision })
  assert.equal(replaced.reason, null)
  connection.onRegistryChange({ terminalId: 'owner-macbook', removed: true })
  Object.assign(live, { revision: 2, host: '192.168.1.99' })
  assert.equal((await connection.workspace({ terminalId: 'owner-macbook', workspaceRevision: stale.workspaceRevision })).reason, 'TERMINAL_TARGET_CHANGED')
  await assert.rejects(connection.target({ ...request, workspaceRevision: stale.workspaceRevision }), { code: 'TERMINAL_TARGET_CHANGED' })
  Object.assign(live, { host: base.host })
  assert.equal((await connection.workspace({ terminalId: 'owner-macbook', workspaceRevision: stale.workspaceRevision })).reason, 'TERMINAL_TARGET_CHANGED', 'same host and root again: the generation still differs')
  live.workspaceRoot = '/Volumes/Work/BellTeam'
  assert.equal((await connection.workspace({ terminalId: 'owner-macbook', workspaceRevision: stale.workspaceRevision })).reason, 'TERMINAL_TARGET_CHANGED', 'the root is part of the pin')

  live.workspaceRoot = undefined
  let seen = 0
  native.pathResult = (op, { path }) => {
    if (op === 'make_dir' && ++seen === 3) connection.onRegistryChange({ terminalId: 'owner-macbook', revision: 3 })
    return { exists: !path.endsWith('/.git'), directory: true, writable: true }
  }
  const raced = await connection.workspace({ terminalId: 'owner-macbook', botId: 'bot-1' })
  assert.deepEqual([raced.reason, raced.botDir.ready, seen], ['TERMINAL_UNAVAILABLE', false, 3], 'no ready receipt for the old workspace and no further make_dir')
})

test('workspace: a registry change while the session closes clears ready on the receipt (r03c review)', async t => {
  const { connection, native } = setup(t)
  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: true, writable: true })
  const gate = deferred(), closing = deferred()
  const open = native.connect
  native.connect = async request => {
    const session = await open(request)
    const close = session.close
    session.close = async () => { closing.resolve(); await gate.promise; return close() }
    return session
  }
  const run = connection.workspace({ terminalId: 'owner-macbook', botId: 'bot-1' })
  await closing.promise
  connection.onRegistryChange({ terminalId: 'owner-macbook', revision: 2 })
  gate.resolve()
  const receipt = await run
  assert.deepEqual([receipt.reason, receipt.botDir.ready], ['TERMINAL_UNAVAILABLE', false])
})

test('a transport failure of a folder command is TERMINAL_UNAVAILABLE and watched; a path or other coded failure keeps its code', async t => {
  for (const [code, transport] of [['AITERM_FAILED', true], ['REMOTE_CALL_TIMEOUT', true], ['CONNECTION_LOST', true], [-32001, true], [undefined, true], ['COMMAND_FAILED', false], ['PATH_UNAVAILABLE', false], ['REMOTE_TERMINAL_CALL_FAILED', false]]) {
    const native = fakeNative()
    const connect = native.connect
    let failing = true
    native.connect = async request => { const session = await connect(request); const command = session.command; session.command = async (...args) => { if (failing) throw Object.assign(new Error('secret-native-text'), { code }); return command(...args) }; return session }
    const { connection } = setup(t, { native })
    const available = []
    connection.onAvailable(({ terminalId }) => available.push(terminalId))
    const answer = await connection.workspace({ terminalId: 'owner-macbook', botId: 'bot-1' })
    assert.equal(answer.reason, transport ? 'TERMINAL_UNAVAILABLE' : code, String(code))
    assert.equal(JSON.stringify(answer).includes('secret-native-text'), false)
    if (transport && typeof code === 'string') assert.ok(answer.action.includes(code))
    failing = false
    await wait(60)
    assert.deepEqual(available, transport ? ['owner-macbook'] : [], String(code))
  }
})

test('a folder command that fails after the registry changed arms nothing', async t => {
  const native = fakeNative()
  const connect = native.connect
  const gate = deferred()
  native.connect = async request => { const session = await connect(request); session.command = async () => { await gate.promise; throw Object.assign(new Error('x'), { code: 'AITERM_FAILED' }) }; return session }
  const { connection } = setup(t, { native })
  const available = []
  connection.onAvailable(({ terminalId }) => available.push(terminalId))
  const pending = connection.workspace({ terminalId: 'owner-macbook' })
  await wait(10)
  connection.onRegistryChange({ terminalId: 'owner-macbook' })
  gate.resolve()
  assert.equal((await pending).reason, 'TERMINAL_UNAVAILABLE')
  await wait(60)
  assert.deepEqual(available, ['owner-macbook'], 'only the registry change\'s own edge; no observer was armed to fire a second one')
})
