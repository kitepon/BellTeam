import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTerminalRegistry } from '../src/terminals/registry.mjs'
import { createTerminalConnection } from '../src/terminals/connection.mjs'
import { createCredentialAgent, socketPath, AGENT_ROOT } from '../src/terminals/credential-agent.mjs'
import { createTrustFile, trustFilePath } from '../src/terminals/trust-file.mjs'
import { EXPORT_SCHEMA, parseExport } from '../src/terminals/trust-copy.mjs'
import { fakeNative, fakeSecrets } from './helpers/terminals-native-double.mjs'

const sshKeyRef = 'a1b2c3d4-1234-4234-8234-123456789abc'
const revision = `sha256:${'b'.repeat(64)}`
const LINE = `[192.168.1.12]:22 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(40)}`
const REF = 'native-' + sshKeyRef
const exported = (over = {}) => ({ schema: EXPORT_SCHEMA, ref: REF, target: { host: '192.168.1.12', user: 'kite', port: 22 }, host_key_alias: 'bt-mac', known_hosts_lines: [LINE],
  fingerprints: ['SHA256:abc'], trust_revision: revision, seat_forward_port: 41000, seat_ingress_port: 4183, ...over })
const request = { terminalId: 'owner-macbook', memberId: 'bot-1', projectRoot: '/Users/kite/work/app', harness: 'claude-code' }
const base = { terminalId: 'owner-macbook', host: '192.168.1.12', user: 'kite', port: 22, os: 'macos', accountOwner: 'owner', sshKeyRef, hostTrust: { provider: 'aiterm.known-hosts.v1', revision } }

async function setup(t, { native = fakeNative(), changes = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'trust-copy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const registry = createTerminalRegistry({ stateRoot: root, onChange: event => changes.push(event) })
  await registry.register(base)
  changes.length = 0
  const connection = createTerminalConnection({ registry, secrets: fakeSecrets(), native, probeDelays: { first: 5, max: 10 } })
  t.after(() => connection.dispose())
  return { root, registry, connection, native }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

test('parseExport stores only public host-key lines of the asked ref', () => {
  const copy = parseExport(exported(), REF, '2026-11-23T00:00:00.000Z')
  assert.deepEqual(copy, { ref: REF, alias: 'bt-mac', lines: [LINE], fingerprints: ['SHA256:abc'], revision, copiedAt: '2026-11-23T00:00:00.000Z' })
  for (const bad of [{ schema: 'other' }, { ref: 'native-other' }, { known_hosts_lines: [] }, { known_hosts_lines: Array(9).fill(LINE) }, { known_hosts_lines: ['-----BEGIN OPENSSH PRIVATE KEY-----'] },
    { known_hosts_lines: ['host ssh-ed25519 short'] }, { trust_revision: 'sha256:short' }, { fingerprints: 'x' }, { host_key_alias: 'a b' }])
    assert.throws(() => parseExport(exported(bad), REF, 'now'), { code: 'TRUST_EXPORT_INVALID' })
  assert.throws(() => parseExport(null, REF, 'now'), { code: 'TRUST_EXPORT_INVALID' })
})

test('registry: the copy is derived data (no revision bump, no change event), hidden from the lists, cleared when the target changes, dropped when the record moved', async t => {
  const changes = []
  const { registry, root } = await setup(t, { changes })
  const copy = parseExport(exported(), REF, '2026-11-23T00:00:00.000Z')
  assert.equal(await registry.setTrustCopy('owner-macbook', copy, 1), true)
  assert.deepEqual(changes, [], 'no change event: it would re-target every launch in flight')
  assert.equal((await registry.target('owner-macbook')).revision, 1)
  assert.deepEqual((await registry.target('owner-macbook')).trustCopy, copy)
  assert.equal('trustCopy' in (await registry.get('owner-macbook')), false)
  assert.equal(JSON.stringify(await registry.list()).includes(LINE), false)
  assert.equal(await registry.setTrustCopy('owner-macbook', copy, 2), false, 'a copy made for an older revision is dropped')
  assert.equal(await registry.setTrustCopy('nope', copy, 1), false)
  await registry.update('owner-macbook', { port: 2222 })
  assert.equal('trustCopy' in (await registry.target('owner-macbook')), false, 'a different machine is a different host identity')
  await assert.rejects(registry.update('owner-macbook', { trustCopy: copy }), { code: 'INVALID_TERMINAL' })
  assert.match(await readFile(join(root, 'terminals.json'), 'utf8'), /"terminals"/)
})

test('C8 copies the host trust once in the background, joins concurrent launches, and a launch never waits for it', async t => {
  const native = fakeNative(); native.localVersion = native.remoteVersion = '0.70.113'
  const gate = Promise.withResolvers()
  let exports = 0
  native.exportBinding = async ({ ref }) => { exports++; assert.equal(ref, REF); await gate.promise; return exported() }
  const { registry, connection } = await setup(t, { native })
  const [a, b] = await Promise.all([connection.target(request), connection.target({ ...request, harness: 'codex-cli' })])
  assert.ok(a.terminal && b.terminal, 'launches went on while the export was still running')
  assert.equal(exports, 1)
  gate.resolve(); await settle()
  assert.equal((await registry.target('owner-macbook')).trustCopy.revision, revision)
  assert.equal(connection.maintenance.last('owner-macbook', 'claude-code').trust.outcome, 'copied')
  await connection.target(request)
  assert.equal(exports, 1, 'the next open sees the copy equal to Aiterm\'s revision')
  assert.equal(connection.maintenance.last('owner-macbook', 'claude-code').trust.outcome, 'current')
})

test('a failed or stale export never vetoes a launch, stores nothing, and the next open retries', async t => {
  const native = fakeNative()
  const answers = [() => { throw Object.assign(new Error('x'), { code: 'REMOTE_AITERM_UNAVAILABLE' }) }, () => exported({ trust_revision: `sha256:${'c'.repeat(64)}` }), () => ({ schema: 'wrong' }), () => exported()]
  native.exportBinding = async () => answers.shift()()
  const { registry, connection } = await setup(t, { native })
  const expected = [['failed', 'REMOTE_AITERM_UNAVAILABLE'], ['failed', 'TRUST_REVISION_CHANGED'], ['failed', 'TRUST_EXPORT_INVALID'], ['copied', undefined]]
  for (const [outcome, reason] of expected) {
    assert.ok((await connection.target(request)).terminal)
    await settle()
    const trust = connection.maintenance.last('owner-macbook', 'claude-code').trust
    assert.equal(trust.outcome, outcome); assert.equal(trust.reason, reason)
    assert.equal(Boolean((await registry.target('owner-macbook')).trustCopy), outcome === 'copied')
  }
})

test('without Aiterm 0.70.101 (no export) or a registry that cannot store the copy nothing changes', async t => {
  const { connection, registry } = await setup(t)
  assert.ok((await connection.target(request)).terminal)
  assert.equal('trust' in connection.maintenance.last('owner-macbook', 'claude-code'), false)
  assert.equal('trustCopy' in (await registry.target('owner-macbook')), false)
})

test('socket path: a registry slug is kept, anything else is hashed, never a separator', () => {
  assert.equal(socketPath('owner-macbook'), `${AGENT_ROOT}/owner-macbook.sock`)
  for (const odd of ['../etc/passwd', 'A/B', 'x y', '', 'é', 'a'.repeat(80)]) {
    const path = socketPath(odd)
    assert.match(path, /^\/tmp\/bellteam-terminals\/agent\/[0-9a-f]{32}\.sock$/)
  }
  assert.equal(socketPath('A/B'), socketPath('A/B'))
  assert.notEqual(socketPath('A/B'), socketPath('A/C'))
})

function fakeRun({ liveCodes = [2, 0], addCode = 0 } = {}) {
  const calls = []
  const run = async (command, args, options = {}) => {
    calls.push({ command, args, input: options.input })
    const script = args[1]
    if (script.includes('ssh-add -l')) return { code: liveCodes.shift() ?? 0 }
    if (script.includes('ssh-add - ')) return { code: addCode, stderr: 'key text must never surface' }
    return { code: 0 }
  }
  return { run, calls }
}

test('agent: started only when none answers, old identities deleted, the key only on stdin, never in argv', async () => {
  const { run, calls } = fakeRun()
  const agent = createCredentialAgent({ run })
  const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET\n-----END OPENSSH PRIVATE KEY-----\n'
  await agent.load('owner-macbook', key)
  const used = calls.filter(call => /ssh-agent|ssh-add/.test(call.args[1]))
  const scripts = used.map(call => call.args[1])
  assert.deepEqual(scripts.map(script => /ssh-agent|ssh-add -l|ssh-add -D|ssh-add - /.exec(script)[0]), ['ssh-add -l', 'ssh-agent', 'ssh-add -l', 'ssh-add -D', 'ssh-add - '])
  assert.ok(scripts[1].includes('ssh-agent -a'))
  assert.ok(scripts[3].includes('ssh-add -D') && scripts[4].includes('ssh-add -'))
  assert.equal(calls.every(call => call.command === '/bin/sh' && call.args[3] === `${AGENT_ROOT}/owner-macbook.sock`), true)
  assert.equal(JSON.stringify(calls.map(call => call.args)).includes('SECRET'), false, 'the key is never in argv')
  assert.equal(used[4].input, key)
  assert.equal(calls.filter(call => call.input !== undefined).length, 1)
})

test('agent: a live agent is reused (no second start); a failed add reports a code and never the output', async () => {
  const live = fakeRun({ liveCodes: [1] })
  await createCredentialAgent({ run: live.run }).load('owner-macbook', 'KEY')
  assert.equal(live.calls.filter(call => call.args[1].includes('ssh-agent -a')).length, 0)
  const bad = fakeRun({ liveCodes: [0], addCode: 1 })
  await assert.rejects(createCredentialAgent({ run: bad.run }).load('owner-macbook', 'KEY'), error => error.code === 'AGENT_LOAD_FAILED' && !String(error.message + error.stack).includes('key text'))
  const none = fakeRun({ liveCodes: [2, 2] })
  await assert.rejects(createCredentialAgent({ run: none.run }).load('owner-macbook', 'KEY'), { code: 'AGENT_START_FAILED' })
  await assert.rejects(createCredentialAgent({ run: live.run }).load('owner-macbook', ''), { code: 'CREDENTIAL_UNUSABLE' })
})

test('loadKey feeds the same bytes to the agent after Aiterm took them; an agent failure never fails the launch and shows in the evidence', async t => {
  const native = fakeNative()
  const fed = []
  native.loadAgent = async ({ terminalId, key }) => { fed.push([terminalId, key.length]); if (native.agentFails) throw Object.assign(new Error('x'), { code: 'AGENT_LOAD_FAILED' }) }
  const root = await mkdtemp(join(tmpdir(), 'trust-copy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const registry = createTerminalRegistry({ stateRoot: root })
  await registry.register({ ...base, keySource: 'terminal-native' })
  const secrets = { async withResolved(handle, context, consume) { return consume('KEY-BYTES') }, credential: async handle => ({ handle, revision: 2, available: true }) }
  const keyless = { ...base, keySource: 'secret', bindingRef: sshKeyRef }
  const target = { ...keyless }; await registry.remove('owner-macbook'); await registry.register(target)
  const connection = createTerminalConnection({ registry, secrets, native, probeDelays: { first: 5, max: 10 } })
  t.after(() => connection.dispose())
  assert.ok((await connection.target(request)).terminal)
  assert.deepEqual(fed, [['owner-macbook', 9]])
  assert.equal(connection.maintenance.last('owner-macbook', 'claude-code').agent.outcome, 'loaded')
  native.agentFails = true
  assert.ok((await connection.target(request)).terminal, 'the launch goes on')
  assert.deepEqual(connection.maintenance.last('owner-macbook', 'claude-code').agent, { outcome: 'failed', reason: 'AGENT_LOAD_FAILED' })
  assert.equal(native.calls.filter(call => call.op === 'loadCredential').length >= 2, true, 'Aiterm still got the key every time')
})

test('the agent directory must be this user\'s own, mode 700, before its socket is trusted (Epinel #2421); held() says whether a key is in it', async () => {
  const calls = []
  const run = async (command, args) => { calls.push(args[1]); return { code: args[1].includes('stat -c') ? 1 : 0 } }
  const agent = createCredentialAgent({ run })
  await assert.rejects(agent.load('owner-macbook', 'KEY'), { code: 'AGENT_START_FAILED' })
  assert.equal(calls.some(script => script.includes('ssh-add -')), false, 'no key is sent while the directory is not ours')
  assert.equal(await agent.held('owner-macbook'), false)
  const ok = fakeRun({ liveCodes: [0, 1] })
  const held = createCredentialAgent({ run: ok.run })
  assert.equal(await held.held('owner-macbook'), true)
})

test('trust file: rewritten from the copy at every target as UID1000 (tmp, then mv), the directory must be ours and 700, a planted file is never reused', async () => {
  const calls = []
  let exists = false, dirOurs = true
  const run = async (command, args, options = {}) => {
    calls.push({ script: args[1], path: args[3], input: options.input })
    exists = true
    return { code: dirOurs ? 0 : 1 }
  }
  const files = createTrustFile({ run })
  const request = { terminalId: 'owner-macbook', revision, lines: [LINE] }
  const path = await files.ensure(request)
  assert.equal(path, `/tmp/bellteam-terminals/trust/owner-macbook.${'b'.repeat(16)}.known_hosts`)
  assert.equal(calls.at(-1).input, `${LINE}\n`)
  assert.ok(calls[0].script.includes('stat -c %u,%a') && calls[0].script.includes('mv -f'))
  await files.ensure(request)
  assert.equal(calls.filter(call => call.input !== undefined).length, 2, 'an existing file of the same name is rewritten, not trusted')
  dirOurs = false
  await assert.rejects(files.ensure(request), { code: 'TRUST_FILE_FAILED' })
  for (const bad of [{ revision: 'x' }, { lines: [] }, { lines: ['a\nb'] }]) await assert.rejects(files.ensure({ ...request, ...bad }), { code: 'TRUST_FILE_INVALID' })
  assert.match(trustFilePath('../x', revision), /^\/tmp\/bellteam-terminals\/trust\/[0-9a-f]{32}\./)
})

function switched(extra = {}) {
  const native = fakeNative(); native.localVersion = native.remoteVersion = '0.70.113'
  Object.assign(native, { async exportBinding({ ref }) { return exported({ ref }) }, async loadAgent() {}, async agentHeld() { return true }, agentSocket: ({ terminalId }) => `/tmp/bellteam-terminals/agent/${terminalId}.sock`,
    async trustFile({ terminalId, revision: rev }) { return `/tmp/bellteam-terminals/trust/${terminalId}.${rev.slice(7, 23)}.known_hosts` } }, extra)
  return native
}
// A secret-handle key: the key bytes reach the agent, so the generic input can carry it.
async function switchedSetup(t, { native, launchInput = 'remote', trustCopy = true, keyReader = null, memberTerminal = null, botsRoot, sharedRoot, workspaceRoot, report = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'trust-copy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const registry = createTerminalRegistry({ stateRoot: root })
  await registry.register({ ...base, keySource: 'secret', bindingRef: sshKeyRef })
  if (launchInput) await registry.update('owner-macbook', { launchInput })
  if (workspaceRoot) await registry.update('owner-macbook', { workspaceRoot })
  if (trustCopy) await registry.setTrustCopy('owner-macbook', parseExport(exported({ ref: sshKeyRef }), sshKeyRef, 'now'), (await registry.target('owner-macbook')).revision)
  const secrets = { async withResolved(handle, context, consume) { return consume('KEY') }, credential: async handle => ({ handle, revision: 2, available: true }) }
  const connection = createTerminalConnection({ registry, secrets, native, keyReader, memberTerminal, ...(botsRoot ? { botsRoot } : {}), ...(sharedRoot ? { sharedRoot } : {}), ...(report ? { report } : {}), probeDelays: { first: 5, max: 10 } })
  t.after(() => connection.dispose())
  return { registry, connection }
}

test('codex-home: a failed preparation launches with the host CODEX_HOME and names why; the next target prepares again; other harnesses are untouched', async t => {
  const answers = [{ exitCode: 1, stdout: '', stderr: '' }, { exitCode: 0, stdout: '{"error":"DOCS_AUTH_NOT_LINKED"}\n', stderr: '' }, 'throw',
    { exitCode: 0, stdout: '{"ok":{"codexHome":"/Users/kite/BellTeam/codex-home"}}\n', stderr: '' }]
  const runs = []
  const native = switched({ async runRemote(req) { runs.push(req.args[2]); const a = answers.shift(); if (a === 'throw') throw new Error('ssh down'); return a } })
  const reports = []
  const { connection } = await switchedSetup(t, { native, report: dto => reports.push(dto) })
  const codex = { ...request, harness: 'codex-cli' }
  const fell = []
  for (const reason of ['DOCS_IO_FAILED', 'DOCS_AUTH_NOT_LINKED', 'TERMINAL_UNAVAILABLE']) {
    const target = await connection.target(codex)
    fell.push([target.codexHome, target.codexHomeFallback, Boolean(target.terminal)])
    assert.equal(target.codexHomeFallback, reason)
  }
  assert.deepEqual(fell.map(f => [f[0], f[2]]), [[undefined, true], [undefined, true], [undefined, true]], 'the seat still launches, with the host CODEX_HOME')
  const ok = await connection.target(codex)
  assert.deepEqual([ok.codexHome, ok.codexHomeFallback], ['/Users/kite/BellTeam/codex-home', undefined], 'the fallback leaves by itself')
  assert.deepEqual(reports.map(r => [r.code, r.terminalId, r.cause_code]), ['DOCS_IO_FAILED', 'DOCS_AUTH_NOT_LINKED', 'TERMINAL_UNAVAILABLE'].map(c => ['TERMINAL_CODEX_HOME_FALLBACK', 'owner-macbook', c]), 'one diagnostic per reason change')
  assert.deepEqual(runs, ['codex-home', 'codex-home', 'codex-home', 'codex-home'])
  const other = await connection.target(request)
  assert.deepEqual([other.codexHome, other.codexHomeFallback, runs.length], [undefined, undefined, 4], 'a non-Codex harness never prepares')
})

test('a switched terminal gets remote + ssh + forward beside terminal; every unmet condition keeps terminal alone and names why', async t => {
  const { connection } = await switchedSetup(t, { native: switched() })
  const target = await connection.target(request)
  assert.ok(target.terminal, 'terminal stays: the fallback and the old engine')
  assert.deepEqual(target.remote, { host: '192.168.1.12', user: 'kite', port: 22,
    ssh: { known_hosts_file: `/tmp/bellteam-terminals/trust/owner-macbook.${'b'.repeat(16)}.known_hosts`, host_key_alias: 'bt-mac', identity_agent: '/tmp/bellteam-terminals/agent/owner-macbook.sock', strict_host_key: true } })
  assert.deepEqual(target.forward, { id: sshKeyRef, to: { host: '127.0.0.1' } })
  assert.deepEqual(connection.maintenance.last('owner-macbook', 'claude-code').input, { outcome: 'remote' })
  const cases = [
    ['AITERM_TOO_OLD', { native: switched(), mutate: native => { native.remoteVersion = '0.70.100' } }],
    ['AITERM_TOO_OLD', { native: switched(), mutate: native => { native.localVersion = '0.70.100' } }],
    ['AGENT_EMPTY', { native: switched({ async agentHeld() { return false } }) }],
    ['TRUST_FILE_FAILED', { native: switched({ async trustFile() { throw new Error('x') } }) }],
    ['TRUST_COPY_MISSING', { native: switched(), trustCopy: false }],
    ['UNSUPPORTED', { native: (() => { const native = fakeNative(); native.localVersion = native.remoteVersion = '0.70.113'; return native })() }]
  ]
  for (const [reason, { native, mutate, trustCopy }] of cases) {
    mutate?.(native)
    const { connection: other } = await switchedSetup(t, { native, trustCopy })
    const result = await other.target(request)
    assert.ok(result.terminal)
    assert.equal('remote' in result || 'forward' in result, false, reason)
    assert.deepEqual(other.maintenance.last('owner-macbook', 'claude-code').input, { outcome: 'terminal', reason })
  }
  const { connection: off } = await switchedSetup(t, { native: switched(), launchInput: null })
  assert.equal('remote' in (await off.target(request)), false, 'a terminal that is not switched never gets the new input')
  assert.equal('input' in off.maintenance.last('owner-macbook', 'claude-code'), false)
})

test('the production core forwards the stage 2-3 native methods and the launchInput switch writes the registry', async t => {
  const { createTerminalsCore } = await import('../src/terminals/core.mjs')
  const root = await mkdtemp(join(tmpdir(), 'trust-core-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const native = switched()
  const seen = []
  for (const name of ['exportBinding', 'loadAgent', 'agentHeld', 'trustFile']) { const original = native[name]; native[name] = async (...args) => { seen.push(name); return original(...args) } }
  const credentials = { async withResolved(handle, context, consume) { return consume('KEY') }, credential: async handle => ({ handle, revision: 2, available: true }), watchCredentials() { return () => {} }, current: () => null }
  const core = createTerminalsCore({ stateRoot: root, credentials, adapter: native, probeDelays: { first: 5, max: 10 } })
  t.after(() => core.close())
  await core.ready
  const registry = createTerminalRegistry({ stateRoot: root })
  await registry.register({ ...base, keySource: 'secret', bindingRef: sshKeyRef })
  await core.launchInput.set('owner-macbook', 'remote')
  assert.equal((await registry.target('owner-macbook')).launchInput, 'remote')
  await core.connection.target(request); await settle()
  assert.deepEqual([...new Set(seen)].sort(), ['exportBinding', 'loadAgent'])
  const second = await core.connection.target(request)
  assert.ok(second.remote && second.forward, 'after the copy and the agent load the switched terminal gets the new input')
  assert.ok(seen.includes('agentHeld') && seen.includes('trustFile'))
  await core.launchInput.set('owner-macbook', null)
  assert.equal('launchInput' in (await registry.target('owner-macbook')), false)
})

test('set_terminal_launch_input is a listed tool that only takes a terminal and remote|terminal', async () => {
  const { terminalTools, callTerminalTool } = await import('../src/terminals-mcp.mjs')
  assert.ok(terminalTools.some(tool => tool.name === 'set_terminal_launch_input'))
  const calls = []
  const terminals = () => ({ launchInput: { set: async (id, input) => { calls.push([id, input]); return { terminalId: id } } } })
  await callTerminalTool({ name: 'set_terminal_launch_input', args: { terminalId: 'owner-macbook', input: 'remote' }, terminals })
  await callTerminalTool({ name: 'set_terminal_launch_input', args: { terminalId: 'owner-macbook', input: 'terminal' }, terminals })
  assert.deepEqual(calls, [['owner-macbook', 'remote'], ['owner-macbook', 'terminal']])
  await assert.rejects(callTerminalTool({ name: 'set_terminal_launch_input', args: { terminalId: 'owner-macbook', input: 'other' }, terminals }), { code: 'INVALID_TERMINAL' })
  await assert.rejects(callTerminalTool({ name: 'set_terminal_launch_input', args: { terminalId: 'owner-macbook', input: 'remote', extra: 1 }, terminals }))
})

test('remoteFor: the remote input of a switched terminal by id, no launch, no C8, no member; reasons otherwise (Tronie ruling B)', async t => {
  const native = switched()
  const { connection } = await switchedSetup(t, { native })
  const result = await connection.remoteFor('owner-macbook')
  assert.deepEqual(Object.keys(result).sort(), ['forward', 'remote', 'revision'])
  assert.equal(result.remote.ssh.identity_agent, '/tmp/bellteam-terminals/agent/owner-macbook.sock')
  assert.deepEqual(result.forward, { id: sshKeyRef, to: { host: '127.0.0.1' } })
  assert.match(result.revision, /^\d+:sha256:[0-9a-f]{64}$/)
  assert.equal(native.calls.some(call => call.op === 'open' || call.op === 'command'), false, 'no C8, no launch')
  assert.deepEqual(await connection.remoteFor('nope'), { reason: 'TERMINAL_NOT_FOUND' })
  const { connection: off } = await switchedSetup(t, { native: switched(), launchInput: null })
  assert.deepEqual(await off.remoteFor('owner-macbook'), { reason: 'NOT_SWITCHED' })
  const { connection: bare } = await switchedSetup(t, { native: switched(), trustCopy: false })
  assert.deepEqual(await bare.remoteFor('owner-macbook'), { reason: 'TRUST_COPY_MISSING' })
})

test('a key-reader terminal with agentSocket: the remote input takes the module agent per call on its own forward id; a dead holder or a non-string socket is AGENT_EMPTY', async t => {
  const holder = { up: true, socket: '/tmp/bellteam-terminals/agent/module.sock' }
  const keyReader = { owns: id => id === 'owner-macbook', available: async () => ({ available: holder.up, revision: 1 }), agentSocket: async () => holder.socket }
  const native = switched({ async agentHeld() { throw new Error('Aiterm agent is not consulted') }, agentSocket() { throw new Error('Aiterm agent is not consulted') }, async loadAgent() { throw new Error('nothing is loaded') } })
  const { connection } = await switchedSetup(t, { native, keyReader })
  const first = await connection.remoteFor('owner-macbook')
  assert.equal(first.remote.ssh.identity_agent, '/tmp/bellteam-terminals/agent/module.sock')
  assert.deepEqual(first.forward, { id: 'module-owner-macbook', to: { host: '127.0.0.1' } }, 'a binding ref as forward id would make the keeper ignore remote')
  holder.socket = 42
  assert.deepEqual(await connection.remoteFor('owner-macbook'), { reason: 'AGENT_EMPTY' })
  holder.socket = '/tmp/bellteam-terminals/agent/module.sock'; holder.up = false
  assert.deepEqual(await connection.remoteFor('owner-macbook'), { reason: 'CREDENTIAL_UNAVAILABLE' }) // resolveBinding gates first
})

test('a key-reader terminal whose port has no agentSocket still loads through load() and uses Aiterm\'s agent', async t => {
  const loads = []
  const keyReader = { owns: () => true, available: async () => ({ available: true, revision: 1 }), async load(request) { loads.push(request); return {} } }
  const native = switched()
  const { connection } = await switchedSetup(t, { native, keyReader })
  const result = await connection.remoteFor('owner-macbook')
  assert.equal(result.remote.ssh.identity_agent, '/tmp/bellteam-terminals/agent/owner-macbook.sock')
  assert.deepEqual(result.forward, { id: sshKeyRef, to: { host: '127.0.0.1' } })
  let held = false
  const empty = switched({ async agentHeld() { return held } })
  const { connection: again } = await switchedSetup(t, { native: empty, keyReader: { ...keyReader, async load(request) { loads.push(request); held = true; return {} } } })
  assert.ok((await again.remoteFor('owner-macbook')).remote)
  assert.equal(loads.length, 1, 'the empty agent was loaded through load()')
})

test('remoteFor after a body restart: an empty agent gets the key again first; if it stays empty the reason is AGENT_EMPTY and nothing falls back', async t => {
  let held = false
  const loaded = []
  const native = switched({ async agentHeld() { return held }, async loadAgent({ terminalId, key }) { loaded.push([terminalId, key]); held = true } })
  const { connection } = await switchedSetup(t, { native })
  const result = await connection.remoteFor('owner-macbook')
  assert.ok(result.remote)
  assert.deepEqual(loaded, [['owner-macbook', 'KEY']], 'the key came from the same callback as a launch')
  const stuck = switched({ async agentHeld() { return false }, async loadAgent() { throw new Error('x') } })
  const { connection: other } = await switchedSetup(t, { native: stuck })
  assert.deepEqual(await other.remoteFor('owner-macbook'), { reason: 'AGENT_EMPTY' })
})

test('every terminal needs Aiterm 0.70.113 on both sides before it gets the remote input (execution\'s route); the paths are the same for the same revision', async t => {
  const winRequest = { ...request, projectRoot: 'C:\\Users\\kite\\work' }
  const run = async (remoteVersion, localVersion) => {
    const native = switched(); native.remoteVersion = remoteVersion; native.localVersion = localVersion
    const root = await mkdtemp(join(tmpdir(), 'trust-win-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const registry = createTerminalRegistry({ stateRoot: root })
    await registry.register({ ...base, os: 'windows', keySource: 'secret', bindingRef: sshKeyRef })
    await registry.update('owner-macbook', { launchInput: 'remote' })
    await registry.setTrustCopy('owner-macbook', parseExport(exported({ ref: sshKeyRef }), sshKeyRef, 'now'), (await registry.target('owner-macbook')).revision)
    const connection = createTerminalConnection({ registry, secrets: { async withResolved(h, c, consume) { return consume('KEY') }, credential: async handle => ({ handle, revision: 2, available: true }) }, native, probeDelays: { first: 5, max: 10 } })
    t.after(() => connection.dispose())
    return connection
  }
  const old = await run('0.70.112', '0.70.113')
  assert.equal('remote' in await old.target(winRequest), false)
  assert.deepEqual(old.maintenance.last('owner-macbook', 'claude-code').input, { outcome: 'terminal', reason: 'AITERM_TOO_OLD' })
  const oldLocal = await run('0.70.113', '0.70.112')
  assert.equal('remote' in await oldLocal.target(winRequest), false)
  const mac = await (async () => { const native = switched(); native.remoteVersion = '0.70.112'; native.localVersion = '0.70.113'; const { connection } = await switchedSetup(t, { native }); return connection })()
  assert.equal('remote' in await mac.target(request), false, 'macOS and Linux need 0.70.113 too, not only Windows')
  assert.deepEqual(mac.maintenance.last('owner-macbook', 'claude-code').input, { outcome: 'terminal', reason: 'AITERM_TOO_OLD' })
  const ok = await run('0.70.113', '0.70.113')
  const first = await ok.target(winRequest), again = await ok.remoteFor('owner-macbook')
  assert.ok(first.remote)
  assert.equal(again.remote.ssh.known_hosts_file, first.remote.ssh.known_hosts_file, 'remoteFor names the same file for the same revision')
  assert.equal(again.remote.ssh.identity_agent, first.remote.ssh.identity_agent)
})

test('overlapping remoteFor calls for one terminal share one run: the agent is reloaded once and every caller gets the route', async t => {
  let held = false, loads = 0
  const gate = Promise.withResolvers()
  const native = switched({ async agentHeld() { return held }, async loadAgent() { loads++; await gate.promise; held = true } })
  const { connection } = await switchedSetup(t, { native })
  const calls = [connection.remoteFor('owner-macbook'), connection.remoteFor('owner-macbook'), connection.remoteFor('owner-macbook')]
  await settle(); gate.resolve()
  const results = await Promise.all(calls)
  assert.equal(loads, 1)
  assert.equal(results.every(result => result.remote && result.revision === results[0].revision), true)
  assert.ok((await connection.remoteFor('owner-macbook')).remote, 'the next call after the run starts a new one')
})

test('resolveAuthTarget: pinned remote + os + accountOwner + version for a switched, reachable terminal; fixed reasons otherwise; no key in the answer', async t => {
  const closed = []
  const probe = (version, fail) => async ({ remote }) => { if (fail) throw Object.assign(new Error('secret-native-text'), { code: fail }); assert.equal(remote.ssh.strict_host_key, true); return { remoteVersion: version, close: async () => closed.push(1) } }
  const ask = async (extra, setup) => { const { connection } = await switchedSetup(t, { native: switched(extra), ...setup }); return connection.resolveAuthTarget({ terminalId: 'owner-macbook' }) }
  const ok = await ask({ connectRemote: probe('0.70.114') })
  assert.deepEqual(Object.keys(ok).sort(), ['accountOwner', 'aitermVersion', 'os', 'remote', 'revision'])
  assert.equal(ok.os, base.os); assert.equal(ok.accountOwner, base.accountOwner); assert.equal(ok.aitermVersion, '0.70.114')
  assert.equal(ok.remote.ssh.identity_agent, '/tmp/bellteam-terminals/agent/owner-macbook.sock')
  assert.equal(JSON.stringify(ok).includes('KEY'), false); assert.equal(closed.length, 1)
  assert.deepEqual(await ask({ connectRemote: probe('0.70.100') }), { reason: 'AITERM_TOO_OLD' })
  assert.deepEqual(await ask({ connectRemote: probe(null, 'REMOTE_AITERM_TOO_OLD') }), { reason: 'AITERM_TOO_OLD' })
  assert.deepEqual(await ask({ connectRemote: probe(null, 'CONNECTION_LOST') }), { reason: 'TERMINAL_UNAVAILABLE' })
  assert.deepEqual(await ask({ connectRemote: probe('0.70.114'), async exportBinding() { throw new Error('no export') } }, { trustCopy: false }), { reason: 'TRUST_COPY_MISSING' })
  const { connection } = await switchedSetup(t, { native: switched({ connectRemote: probe('0.70.114') }) })
  assert.deepEqual(await connection.resolveAuthTarget({ terminalId: 'nope' }), { reason: 'TERMINAL_NOT_FOUND' })
  assert.deepEqual(await connection.resolveAuthTarget({}), { reason: 'TERMINAL_UNAVAILABLE' })
})

test('resolveAuthTarget: a newly registered terminal (no launch switch, no trust copy) signs in; concurrent calls share one run', async t => {
  let exports = 0, probes = 0
  const native = switched({
    async exportBinding({ ref }) { exports++; return exported({ ref }) },
    async connectRemote() { probes++; return { remoteVersion: '0.70.114', localVersion: '0.70.114', close: async () => {} } },
    async provision() { throw new Error('current Aiterm is never provisioned') }
  })
  const { registry, connection } = await switchedSetup(t, { native, launchInput: null, trustCopy: false })
  const answers = await Promise.all([1, 2, 3].map(() => connection.resolveAuthTarget({ terminalId: 'owner-macbook' })))
  assert.ok(answers.every(answer => answer.remote && answer === answers[0]))
  assert.deepEqual([exports, probes, Boolean((await registry.target('owner-macbook')).trustCopy)], [1, 1, true])
  assert.deepEqual(await connection.remoteFor('owner-macbook'), { reason: 'NOT_SWITCHED' }, 'the seat route still needs the switch')
})

test('resolveAuthTarget: an absent or older remote Aiterm is updated in the background over the pinned remote', async t => {
  for (const [version, fail, expected] of [['0.70.114', null, null], ['0.70.100', null, 'AITERM_TOO_OLD'], [null, 'REMOTE_AITERM_UNAVAILABLE', 'TERMINAL_UNAVAILABLE']]) {
    const runs = []
    const native = switched({
      async connectRemote() { if (fail) throw Object.assign(new Error('x'), { code: fail }); return { remoteVersion: version, localVersion: '0.70.200', close: async () => {} } },
      async provision(request) { runs.push(request); throw new Error('background failures stay quiet') }
    })
    const { connection } = await switchedSetup(t, { native })
    const answer = await connection.resolveAuthTarget({ terminalId: 'owner-macbook' })
    assert.equal(answer.reason ?? null, expected)
    assert.equal(runs.length, 1)
    assert.equal(runs[0].remote.ssh.strict_host_key, true)
  }
})

test('resolveAuthTarget: a trust revision Aiterm moved past the registry is rebound and the next call succeeds', async t => {
  const next = `sha256:${'c'.repeat(64)}`
  const native = switched({
    async exportBinding({ ref }) { return { ...exported({ ref }), trust_revision: next } },
    async trust() { return { provider: base.hostTrust.provider, revision: next } },
    async connectRemote() { return { remoteVersion: '0.70.114', localVersion: '0.70.114', close: async () => {} } }
  })
  const { registry, connection } = await switchedSetup(t, { native, trustCopy: false })
  assert.deepEqual(await connection.resolveAuthTarget({ terminalId: 'owner-macbook' }), { reason: 'TRUST_COPY_MISSING' })
  assert.equal((await registry.target('owner-macbook')).hostTrust.revision, next)
  assert.ok((await connection.resolveAuthTarget({ terminalId: 'owner-macbook' })).remote)
})

test('runOnTerminalStdin: the value is the ssh stdin only, on the Bot\'s own terminal and folder; any other terminal or folder is refused before a connection', async t => {
  const runs = []
  const native = switched({ async runRemote(request) { runs.push(request); return { exitCode: 0, stdout: 'ok', stderr: '' } } })
  const own = { terminalId: 'owner-macbook', projectRoot: '/Users/kite/BellTeam/rabbit' }
  const { connection } = await switchedSetup(t, { native, memberTerminal: async botId => botId === 'bot-1' ? own : null })
  const ask = extra => connection.runOnTerminalStdin({ botId: 'bot-1', terminalId: 'owner-macbook', cwd: own.projectRoot, command: 'adb', args: ['-s', 'emu'], stdin: 'SECRET', timeoutMs: 1000, ...extra })
  assert.deepEqual(await ask(), { exitCode: 0, stdout: 'ok', stderr: '' })
  assert.equal(runs.length, 1)
  assert.equal(runs[0].input, 'SECRET')
  assert.equal(runs[0].remote.host, base.host)
  assert.equal(JSON.stringify({ ...runs[0], input: undefined }).includes('SECRET'), false, 'nothing but input carries the value')
  for (const bad of [{ botId: 'bot-2' }, { terminalId: 'other' }, { cwd: '/etc' }, { botId: undefined }]) await assert.rejects(ask(bad), { code: 'TERMINAL_NOT_REGISTERED' })
  for (const bad of [{ command: '' }, { args: [1] }, { stdin: 1 }, { timeoutMs: 0 }, { command: 'a\0b' }]) await assert.rejects(ask(bad), { code: 'COMMAND_INVALID' })
  assert.equal(runs.length, 1, 'refusals never reach ssh')
  const { connection: off } = await switchedSetup(t, { native, launchInput: null, memberTerminal: async () => own })
  await assert.rejects(off.runOnTerminalStdin({ botId: 'bot-1', terminalId: 'owner-macbook', cwd: own.projectRoot, command: 'x', stdin: 's' }), { code: 'TERMINAL_UNAVAILABLE' })
})

test('docsSync: container <-> terminal over the pinned ssh with the one script; conflicts kept; bad sides refused; the terminal is checked first (h01)', async t => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtemp: mk, mkdir, readFile, writeFile } = await import('node:fs/promises')
  const bots = await mk(join(tmpdir(), 'docs-bots-')), terminalRoot = await mk(join(tmpdir(), 'docs-terminal-'))
  t.after(() => Promise.all([rm(bots, { recursive: true, force: true }), rm(terminalRoot, { recursive: true, force: true })]))
  const runs = []
  const native = switched({ async runRemote(request) {
    runs.push(request)
    const ran = spawnSync(request.command, request.args, { input: request.input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    return { exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr }
  } })
  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: true, writable: true })
  const { connection } = await switchedSetup(t, { native, botsRoot: bots, workspaceRoot: terminalRoot })
  await mkdir(join(bots, 'bot-1/docs'), { recursive: true })
  await writeFile(join(bots, 'bot-1/docs/a.md'), 'container a'); await writeFile(join(bots, 'bot-1/docs/c.md'), 'container c')
  const terminalDocs = join(terminalRoot, 'bots/bot-1/docs')

  const up = await connection.docsSync({ botId: 'bot-1', from: 'container', to: 'owner-macbook' })
  assert.deepEqual([up.reason, up.written.sort(), up.conflicts], [null, ['a.md', 'c.md'], []])
  assert.equal(await readFile(join(terminalDocs, 'a.md'), 'utf8'), 'container a')
  assert.deepEqual([runs[0].command, runs[0].args[0], runs[0].args[2], runs[0].args[3], runs[0].os, runs[0].cwd], ['node', '-e', 'import', terminalDocs, 'macos', terminalRoot])

  await writeFile(join(terminalDocs, 'a.md'), 'terminal a'); await writeFile(join(terminalDocs, 'b.md'), 'terminal b')
  const down = await connection.docsSync({ botId: 'bot-1', from: 'owner-macbook', to: 'container' })
  assert.deepEqual([down.reason, down.written, down.same.sort(), down.conflicts.map(c => c.path)], [null, ['b.md'], ['c.md'], ['a.md']])
  assert.equal(await readFile(join(bots, 'bot-1/docs/a.md'), 'utf8'), 'container a', 'a differing file is never overwritten')
  assert.equal(await readFile(join(terminalDocs, 'a.md'), 'utf8'), 'terminal a', 'the source is untouched')

  for (const bad of [{ botId: '../x', from: 'container', to: 'owner-macbook' }, { botId: 'bot-1', from: 'container', to: 'container' }, { botId: 'bot-1', from: 'a/b', to: 'container' }, {}])
    await assert.rejects(connection.docsSync(bad), { code: 'INVALID_DOCS_SYNC' })
  assert.equal((await connection.docsSync({ botId: 'bot-1', from: 'container', to: 'nope' })).reason, 'TERMINAL_NOT_FOUND')
  native.pathResult = (op, { path }) => ({ exists: path === '/.git' || !path.endsWith('.git'), directory: true, writable: true })
  const before = runs.length
  const inside = await connection.docsSync({ botId: 'bot-1', from: 'container', to: 'owner-macbook' })
  assert.deepEqual([inside.reason, runs.length], ['FOLDER_INSIDE_GIT_REPO', before], 'a root inside a Git work tree gets no files')
})

test('toolsMirror: the container tool folder replaces differing files on the terminal, keeps terminal-only files, and refuses bad input, a missing tool and a Git root', async t => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtemp: mk, mkdir, readFile, writeFile } = await import('node:fs/promises')
  const shared = await mk(join(tmpdir(), 'tools-shared-')), terminalRoot = await mk(join(tmpdir(), 'tools-terminal-'))
  t.after(() => Promise.all([rm(shared, { recursive: true, force: true }), rm(terminalRoot, { recursive: true, force: true })]))
  const native = switched({ async runRemote(request) {
    const ran = spawnSync(request.command, request.args, { input: request.input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    return { exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr }
  } })
  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: true, writable: true })
  const { connection } = await switchedSetup(t, { native, sharedRoot: shared, workspaceRoot: terminalRoot })
  await mkdir(join(shared, 'tools/assign-owner'), { recursive: true })
  await writeFile(join(shared, 'tools/assign-owner/SKILL.md'), 'skill v1'); await writeFile(join(shared, 'tools/assign-owner/who-owns.mjs'), 'same')
  const mirror = join(terminalRoot, 'shared/tools/assign-owner')

  const first = await connection.toolsMirror({ terminalId: 'owner-macbook', toolId: 'assign-owner' })
  assert.deepEqual([first.reason, first.written.sort(), first.updated], [null, ['SKILL.md', 'who-owns.mjs'], []])
  await writeFile(join(shared, 'tools/assign-owner/SKILL.md'), 'skill v2'); await writeFile(join(mirror, 'local-only.txt'), 'mine')
  const second = await connection.toolsMirror({ terminalId: 'owner-macbook', toolId: 'assign-owner' })
  assert.deepEqual([second.reason, second.updated, second.same, second.written], [null, ['SKILL.md'], ['who-owns.mjs'], []])
  assert.equal(await readFile(join(mirror, 'SKILL.md'), 'utf8'), 'skill v2', 'the container copy wins')
  assert.equal(await readFile(join(mirror, 'local-only.txt'), 'utf8'), 'mine', 'nothing is deleted')

  for (const bad of [{ terminalId: 'owner-macbook', toolId: '../x' }, { terminalId: 'a/b', toolId: 'assign-owner' }, {}])
    await assert.rejects(connection.toolsMirror(bad), { code: 'INVALID_TOOL_MIRROR' })
  assert.equal((await connection.toolsMirror({ terminalId: 'owner-macbook', toolId: 'nope' })).reason, 'TOOL_MISSING')
  assert.equal((await connection.toolsMirror({ terminalId: 'nope', toolId: 'assign-owner' })).reason, 'TERMINAL_NOT_FOUND')
  native.pathResult = (op, { path }) => ({ exists: path === '/.git' || !path.endsWith('.git'), directory: true, writable: true })
  assert.equal((await connection.toolsMirror({ terminalId: 'owner-macbook', toolId: 'assign-owner' })).reason, 'FOLDER_INSIDE_GIT_REPO')
})

test('writeClaudeHooks: only the hooks key of <botDir>/.claude/settings.json changes; bad input, Git root and a moved target give reasons; thrown codes keep their name', async t => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtemp: mk, readFile, mkdir, writeFile } = await import('node:fs/promises')
  const terminalRoot = await mk(join(tmpdir(), 'project-hooks-')), shared = await mk(join(tmpdir(), 'project-hooks-shared-'))
  t.after(() => Promise.all([rm(terminalRoot, { recursive: true, force: true }), rm(shared, { recursive: true, force: true })]))
  const native = switched({ async runRemote(request) {
    const ran = spawnSync(request.command, request.args, { input: request.input, encoding: 'utf8' })
    return { exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr }
  } })
  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: true, writable: true })
  const { connection } = await switchedSetup(t, { native, workspaceRoot: terminalRoot, sharedRoot: shared })
  const file = join(terminalRoot, 'bots/bot-1/.claude/settings.json'), hooks = { Stop: [{ hooks: [{ type: 'command', command: 'echo' }] }] }
  await mkdir(join(terminalRoot, 'bots/bot-1/.claude'), { recursive: true })
  await writeFile(file, JSON.stringify({ model: 'm', hooks: { Old: [] } }))
  const done = await connection.writeClaudeHooks({ terminalId: 'owner-macbook', botId: 'bot-1', hooks })
  assert.deepEqual([done.reason, done.bytes > 0], [null, true])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { model: 'm', hooks })
  for (const bad of [{ terminalId: 'owner-macbook', botId: '../x', hooks }, { terminalId: 'a/b', botId: 'bot-1', hooks }, { terminalId: 'owner-macbook', botId: 'bot-1', hooks: [] }, { terminalId: 'owner-macbook', botId: 'bot-1' }, {}])
    await assert.rejects(connection.writeClaudeHooks(bad), { code: 'INVALID_PROJECT_HOOKS' })
  const cursor = await connection.writeHarnessHooks({ terminalId: 'owner-macbook', botId: 'bot-1', harness: 'cursor', hooks: { preToolUse: [] } })
  assert.deepEqual([cursor.reason, cursor.harness, cursor.bytes > 0], [null, 'cursor', true])
  assert.deepEqual(JSON.parse(await readFile(join(terminalRoot, 'bots/bot-1/.cursor/hooks.json'), 'utf8')), { version: 1, hooks: { preToolUse: [] } })
  await assert.rejects(connection.writeHarnessHooks({ terminalId: 'owner-macbook', botId: 'bot-1', harness: 'claude', hooks }), { code: 'INVALID_PROJECT_HOOKS' })
  await writeFile(file, '[]')
  assert.equal((await connection.writeClaudeHooks({ terminalId: 'owner-macbook', botId: 'bot-1', hooks })).reason, 'DOCS_SETTINGS_INVALID')
  assert.equal((await connection.writeClaudeHooks({ terminalId: 'nope', botId: 'bot-1', hooks })).reason, 'TERMINAL_NOT_FOUND')
  native.pathResult = (op, { path }) => ({ exists: path === '/.git' || !path.endsWith('.git'), directory: true, writable: true })
  assert.equal((await connection.writeClaudeHooks({ terminalId: 'owner-macbook', botId: 'bot-1', hooks })).reason, 'FOLDER_INSIDE_GIT_REPO')
})

test('toolsMirror keeps the real code of a thrown transfer error (an oversize tool folder is DOCS_TOO_LARGE, not TERMINAL_UNAVAILABLE)', async t => {
  const { mkdtemp: mk, mkdir, writeFile } = await import('node:fs/promises')
  const terminalRoot = await mk(join(tmpdir(), 'mirror-code-')), shared = await mk(join(tmpdir(), 'mirror-code-shared-'))
  t.after(() => Promise.all([rm(terminalRoot, { recursive: true, force: true }), rm(shared, { recursive: true, force: true })]))
  await mkdir(join(shared, 'tools/big'), { recursive: true })
  await writeFile(join(shared, 'tools/big/a.bin'), Buffer.alloc(4 * 1024 * 1024 + 1))
  const native = switched({})
  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: true, writable: true })
  const { connection } = await switchedSetup(t, { native, workspaceRoot: terminalRoot, sharedRoot: shared })
  assert.equal((await connection.toolsMirror({ terminalId: 'owner-macbook', toolId: 'big' })).reason, 'DOCS_TOO_LARGE')
})

test('docsSync binds the checked workspace and the native target to one terminal state (Molly review of #3867)', async t => {
  const { mkdtemp: mk, mkdir, writeFile } = await import('node:fs/promises')
  const bots = await mk(join(tmpdir(), 'docs-pin-bots-')), terminalRoot = await mk(join(tmpdir(), 'docs-pin-terminal-'))
  t.after(() => Promise.all([rm(bots, { recursive: true, force: true }), rm(terminalRoot, { recursive: true, force: true })]))
  await mkdir(join(bots, 'bot-1/docs'), { recursive: true }); await writeFile(join(bots, 'bot-1/docs/a.md'), 'a')
  const runs = []
  let change = null
  const native = switched({ async runRemote(request) { runs.push(request); return { exitCode: 0, stdout: '{"ok":{"written":[],"same":[],"conflicts":[]}}\n', stderr: '' } } })
  for (const hook of ['exportBinding', 'agentHeld']) { const original = native[hook]; native[hook] = async (...args) => { if (change) { const run = change; change = null; await run() } return original(...args) } }
  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: true, writable: true })
  const { connection, registry } = await switchedSetup(t, { native, botsRoot: bots, workspaceRoot: terminalRoot })

  assert.equal((await connection.docsSync({ botId: 'bot-1', from: 'container', to: 'owner-macbook' })).reason, null)
  const before = runs.length
  change = () => registry.update('owner-macbook', { host: '192.168.1.99' })
  const moved = await connection.docsSync({ botId: 'bot-1', from: 'container', to: 'owner-macbook' })
  assert.deepEqual([moved.reason, runs.length], ['TERMINAL_TARGET_CHANGED', before], 'the host changed after the workspace was checked: no ssh, no files')
})

test('writeInstructions: <workspaceRoot>/bots/<botId>/AGENTS.md replaced over the pinned ssh; Git root, bad input, size and a moved target give reasons', async t => {
  const { spawnSync } = await import('node:child_process')
  const { mkdtemp: mk, readFile } = await import('node:fs/promises')
  const terminalRoot = await mk(join(tmpdir(), 'project-instructions-'))
  t.after(() => rm(terminalRoot, { recursive: true, force: true }))
  const runs = []
  let change = null
  const native = switched({ async runRemote(request) {
    runs.push(request)
    const ran = spawnSync(request.command, request.args, { input: request.input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    return { exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr }
  } })
  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: true, writable: true })
  for (const hook of ['exportBinding', 'agentHeld']) { const original = native[hook]; native[hook] = async (...args) => { if (change) { const run = change; change = null; await run() } return original(...args) } }
  const { connection, registry } = await switchedSetup(t, { native, workspaceRoot: terminalRoot })
  const file = join(terminalRoot, 'bots/bot-1/AGENTS.md')
  await (await import('node:fs/promises')).mkdir(join(terminalRoot, 'bots/bot-1'), { recursive: true }) // the mocked make_dir does not create it; the real one does

  const big = 'あ'.repeat(1024 * 1024) // 3 MiB
  const first = await connection.writeInstructions({ terminalId: 'owner-macbook', botId: 'bot-1', body: big })
  assert.deepEqual([first.reason, first.bytes], [null, Buffer.byteLength(big)])
  assert.equal(await readFile(file, 'utf8'), big)
  assert.deepEqual([runs[0].command, runs[0].args[2], runs[0].args[3], runs[0].cwd], ['node', 'write', file, terminalRoot])
  assert.equal((await connection.writeInstructions({ terminalId: 'owner-macbook', botId: 'bot-1', body: 'short' })).bytes, 5)
  assert.equal(await readFile(file, 'utf8'), 'short', 'replaced whole')

  for (const bad of [{ terminalId: 'owner-macbook', botId: '../x', body: 'a' }, { terminalId: 'a/b', botId: 'bot-1', body: 'a' }, { terminalId: 'owner-macbook', botId: 'bot-1', body: 1 }, {}])
    await assert.rejects(connection.writeInstructions(bad), { code: 'INVALID_PROJECT_INSTRUCTIONS' })
  const before = runs.length
  assert.equal((await connection.writeInstructions({ terminalId: 'owner-macbook', botId: 'bot-1', body: 'x'.repeat(4 * 1024 * 1024 + 1) })).reason, 'DOCS_TOO_LARGE')
  assert.equal((await connection.writeInstructions({ terminalId: 'nope', botId: 'bot-1', body: 'a' })).reason, 'TERMINAL_NOT_FOUND')
  change = () => registry.update('owner-macbook', { host: '192.168.1.99' })
  assert.equal((await connection.writeInstructions({ terminalId: 'owner-macbook', botId: 'bot-1', body: 'moved' })).reason, 'TERMINAL_TARGET_CHANGED')
  native.pathResult = (op, { path }) => ({ exists: path === '/.git' || !path.endsWith('.git'), directory: true, writable: true })
  assert.equal((await connection.writeInstructions({ terminalId: 'owner-macbook', botId: 'bot-1', body: 'a' })).reason, 'FOLDER_INSIDE_GIT_REPO')
  assert.equal(runs.length, before, 'no refusal reached ssh')
})
