import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { HarnessAuth } from '../src/harness-auth.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import { createUsageParentEffects, remoteSupportsRelogin } from '../src/usage-parent-effects.mjs'
import { usageEffectValid, usageEffectResultValid } from '../src/usage/channel-protocol.mjs'
import { respondHttpError } from '../src/http-errors.mjs'

const receipt = value => ({ structuredContent: { schema: 'aiterm.agent-auth-result.v1', session_id: null, url: null, user_code: null, input_required: false, message: null, ...value } })
const bots = new Map([['bot-c', { id: 'bot-c', harness: 'claude', project: '/srv/bellteam/bots/bot-c' }], ['bot-x', { id: 'bot-x', harness: 'codex', project: '/srv/bellteam/bots/bot-x' }]])

function fixture() {
  const calls = [], prepared = []
  const client = { calls, authOptions: () => ({}), async call(name, args) {
    calls.push(args)
    if (args.action === 'start') return receipt({ status: 'waiting', session_id: `s-${args.terminalId ?? 'local'}`, url: 'https://auth.example.invalid/x', ...(args.login ? { login: args.login } : {}) })
    // A live session is echoed by its status (as Aiterm does); without one the official state is blocked.
    return receipt({ status: args.session_id ? 'waiting' : 'blocked', ...(args.session_id ? { session_id: args.session_id } : {}), ...(args.login ? { login: args.login } : {}) })
  } }
  const accounts = { async prepare() { prepared.push(1); return { configurationRoot: '/srv/accounts/claude/1st', tokenFile: '/srv/accounts/claude/1st/oauth-token' } }, async list() { return { harnesses: [] } } }
  return { calls, prepared, auth: new HarnessAuth({ bots, client, accounts }) }
}

test('a terminal login names the terminal on every call, sends no server path or cwd, and keeps its own state', async () => {
  const { calls, prepared, auth } = fixture()
  const remote = await auth.start('claude', {}, { terminalId: 'term-1' })
  assert.equal(remote.terminalId, 'term-1')
  assert.ok(!('slot' in remote) && !('account_label' in remote), 'a terminal Claude has no server slot')
  assert.equal(remote.auth.session_id, 's-term-1')
  for (const call of calls) {
    assert.equal(call.terminalId, 'term-1')
    for (const key of ['cwd', 'configuration_root', 'login', 'token_file']) assert.ok(!(key in call), `no ${key} for a terminal`)
  }
  assert.equal(prepared.length, 0, 'accounts.prepare is never asked for a terminal')
  // the same harness locally and on another terminal do not share a session
  const local = await auth.start('claude')
  const other = await auth.start('claude', {}, { terminalId: 'term-2' })
  assert.deepEqual([local.auth.session_id, other.auth.session_id], ['s-local', 's-term-2'])
  assert.equal((await auth.status('claude', {}, { terminalId: 'term-1' })).auth.session_id, 's-term-1')
  const cancelled = await auth.cancel('claude', {}, { terminalId: 'term-1' })
  assert.deepEqual(cancelled, { harness: 'claude', terminalId: 'term-1', auth: null })
  assert.equal(auth.sessions.has('claude@term-1'), false)
  assert.equal(auth.sessions.has('claude'), true)
  // a non-Claude harness on a terminal does not need the server's CLI
  const codex = await new HarnessAuth({ bots, client: fixture().auth.client, cli: { absent: () => true, view: () => null, notice: () => 'absent' } }).status('codex', {}, { terminalId: 'term-1' })
  assert.equal(codex.terminalId, 'term-1')
})

test('a terminal is refused with a slot and with a bad id; remove signs out through the own CLI of the terminal; the wrong-target error forgets the session', async () => {
  const { auth } = fixture()
  await assert.rejects(auth.start('claude', {}, { terminalId: 'term-1', slot: '2nd' }), { code: 'HARNESS_AUTH_TERMINAL_SLOT_CONFLICT', status: 400 })
  for (const terminalId of ['', 'a b', 'x'.repeat(201), 5]) await assert.rejects(auth.status('codex', {}, { terminalId }), { code: 'HARNESS_AUTH_TERMINAL_INVALID', status: 400 })
  const removed = await auth.remove('codex', {}, { terminalId: 'term-1' })
  assert.deepEqual([removed.harness, removed.terminalId, removed.auth.status, removed.removable], ['codex', 'term-1', 'blocked', false])
  const calls = []
  const changed = new HarnessAuth({ bots, accounts: null, client: { authOptions: () => ({}), async call(name, args) {
    calls.push(args)
    if (args.action === 'start') return receipt({ status: 'waiting', session_id: 'r1' })
    throw Object.assign(new Error('HARNESS_AUTH_REMOTE_TARGET_CHANGED'), { code: 'HARNESS_AUTH_REMOTE_TARGET_CHANGED', status: 409 })
  } } })
  await changed.start('codex', {}, { terminalId: 't' })
  await assert.rejects(changed.status('codex', {}, { terminalId: 't' }), { code: 'HARNESS_AUTH_REMOTE_TARGET_CHANGED' })
  assert.equal(changed.sessions.has('codex@t'), false)
})

const context = { generation: 'g', rootId: '1', kind: 'root', method: 'auth.start', mode: null, actor: { kind: 'owner', botId: null }, continuation: false }

test('the private auth.call effect names exactly the root terminal for the Owner, with no server path', () => {
  const params = { harness: 'codex-cli', action: 'start', terminalId: 't1' }, root = { harness: 'codex', terminalId: 't1' }
  assert.equal(usageEffectValid('auth.call', params, context, root), true)
  assert.equal(usageEffectValid('auth.call', params, context, { harness: 'codex' }), false, 'a local root never names a terminal')
  assert.equal(usageEffectValid('auth.call', { harness: 'codex-cli', action: 'start' }, context, root), false, 'a terminal root cannot drop the terminal and hit the server')
  assert.equal(usageEffectValid('auth.call', { ...params, terminalId: 't2' }, context, root), false)
  assert.equal(usageEffectValid('auth.call', params, { ...context, actor: { kind: 'bot', botId: 'b' } }, root), false)
  assert.equal(usageEffectValid('auth.call', { harness: 'claude-code', action: 'start', terminalId: 't1', configuration_root: '/srv/x' }, context, { harness: 'claude', terminalId: 't1' }), false)
  assert.equal(usageEffectValid('auth.prepareAccount', { harness: 'claude', slot: '1st' }, context, { harness: 'claude', terminalId: 't1' }), false)
  assert.equal(usageEffectValid('auth.listAccounts', {}, context, { harness: 'claude', terminalId: 't1' }), false)
  assert.equal(usageEffectResultValid('auth.call', { structuredContent: {}, reloginSupported: true }), true)
  assert.equal(usageEffectResultValid('auth.call', { structuredContent: {}, reloginSupported: 'yes' }), false)
})

const target = (revision = 'r1', extra = {}) => ({ remote: { host: 'h', user: 'u', port: 22, ssh: { strict_host_key: true } }, revision, os: 'linux', aitermVersion: '0.70.155', ...extra })

test('the parent resolves the terminal on every call, passes remote and no cwd, and refuses a session whose revision changed', async () => {
  let revision = 'r1', resolved = [], sent = [], pinned = 0, session = 'sess-1'
  const services = { bots: { refresh: async () => {}, values: () => [], [Symbol.iterator]: function* () {} }, terminals: { connection: { resolveAuthTarget: async ({ terminalId }) => { resolved.push(terminalId); return target(revision) } } },
    transport: { client: { pin: () => { pinned++; return { call: async () => {}, release() {} } }, authOptions: () => ({}),
      call: async (name, args) => { sent.push(args); return { structuredContent: { schema: 'aiterm.agent-auth-result.v1', status: 'waiting', session_id: session } } } } } }
  services.bots.values = () => []
  const effect = createUsageParentEffects({ getServices: () => services })
  const start = await effect('auth.call', { harness: 'codex-cli', action: 'start', terminalId: 't1' }, context)
  assert.equal(start.structuredContent.session_id, 'sess-1')
  assert.deepEqual(sent[0].remote, target().remote)
  assert.ok(!('terminalId' in sent[0]) && !('cwd' in sent[0]))
  await effect('auth.call', { harness: 'codex-cli', action: 'status', session_id: 'sess-1', terminalId: 't1' }, context)
  assert.deepEqual(resolved, ['t1', 't1'], 'resolved on every call')
  revision = 'r2'
  const before = sent.length
  await assert.rejects(effect('auth.call', { harness: 'codex-cli', action: 'status', session_id: 'sess-1', terminalId: 't1' }, context), { code: 'HARNESS_AUTH_REMOTE_TARGET_CHANGED', status: 409 })
  assert.equal(sent.length, before, 'nothing was sent to the new target')
  await assert.rejects(effect('auth.call', { harness: 'codex-cli', action: 'cancel', session_id: 'never-seen', terminalId: 't1' }, context), { code: 'HARNESS_AUTH_REMOTE_TARGET_CHANGED' })
  assert.equal(pinned, 0)
  // resolution failure or a missing port is one fixed code
  services.terminals.connection.resolveAuthTarget = async () => { throw new Error('boom') }
  await assert.rejects(effect('auth.call', { harness: 'codex-cli', action: 'status', terminalId: 't1' }, context), { code: 'HARNESS_AUTH_TERMINAL_UNAVAILABLE', status: 503 })
  delete services.terminals
  await assert.rejects(effect('auth.call', { harness: 'codex-cli', action: 'status', terminalId: 't1' }, context), { code: 'HARNESS_AUTH_TERMINAL_UNAVAILABLE' })
})

test('antigravity relogin on a terminal follows that terminal\'s Aiterm version (0.70.155 on every OS)', async () => {
  assert.deepEqual([['linux', '0.70.155'], ['macos', '0.70.156'], ['linux', '0.70.154'], ['linux', '0.70.129'], ['macos', '1.0.0'], ['windows', '0.70.154'], ['windows', '0.70.155'], [undefined, '0.70.155'], ['linux', 'x'], ['linux', undefined]]
    .map(([os, aitermVersion]) => remoteSupportsRelogin({ os, aitermVersion })), [true, true, false, false, true, false, true, true, false, false])
  const services = { terminals: { connection: { resolveAuthTarget: async () => target('r1', { aitermVersion: '0.70.154' }) } },
    transport: { client: { authOptions: () => ({}), call: async () => ({ structuredContent: { schema: 'aiterm.agent-auth-result.v1', status: 'blocked', session_id: null } }) } } }
  const effect = createUsageParentEffects({ getServices: () => services })
  await assert.rejects(effect('auth.call', { harness: 'antigravity-cli', action: 'start', relogin: true, terminalId: 't1' }, context), { code: 'HARNESS_AUTH_RELOGIN_UNSUPPORTED', status: 409 })
  const status = await effect('auth.call', { harness: 'antigravity-cli', action: 'status', terminalId: 't1' }, context)
  assert.equal(status.reloginSupported, false)
  services.terminals.connection.resolveAuthTarget = async () => target()
  assert.equal((await effect('auth.call', { harness: 'antigravity-cli', action: 'start', relogin: true, terminalId: 't1' }, context)).reloginSupported, true)
})

async function http(api, path, { method = 'GET', language } = {}) {
  const request = Object.assign(Readable.from([Buffer.from('{}')]), { method, headers: { 'content-type': 'application/json', ...(language ? { 'accept-language': language } : {}) } })
  const response = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
  try { await api(request, response, new URL(path, 'https://box.example.invalid')) } catch (error) { await respondHttpError(request, response, error) }
  return response
}

test('HTTP: ?terminalId= is Owner-only, single, never with ?slot=, and not for install', async () => {
  const seen = []
  const harnessAuth = { list: () => ({ harnesses: [{ id: 'codex' }] }), prepareAntigravity: async () => {},
    status: async (harness, ctx, options) => { seen.push(['status', harness, options]); return { harness, auth: null } },
    start: async (harness, ctx, options) => { seen.push(['start', harness, options]); return { harness, auth: null } },
    remove: async (harness, ctx, options) => { seen.push(['remove', harness, options]); return { harness, auth: null } } }
  const make = internal => createUsageApi({ harnessAuth, internal, captureUsageContext: () => ({ kind: 'owner', botId: null }) })
  const api = make(false)
  assert.equal((await http(api, '/api/harness-auth/codex?terminalId=term-1')).status, 200)
  assert.equal((await http(api, '/api/harness-auth/codex/start?terminalId=term-1', { method: 'POST' })).status, 200)
  assert.equal((await http(api, '/api/harness-auth/antigravity/start?terminalId=term-1', { method: 'POST' })).status, 200)
  assert.equal((await http(api, '/api/harness-auth/codex/remove?terminalId=term-1', { method: 'POST' })).status, 200)
  assert.deepEqual(seen, [['status', 'codex', { terminalId: 'term-1' }], ['start', 'codex', { terminalId: 'term-1' }], ['start', 'antigravity', { terminalId: 'term-1', antigravityRelogin: true }], ['remove', 'codex', { terminalId: 'term-1' }]])
  for (const [path, method, code] of [
    ['/api/harness-auth/codex?terminalId=a&terminalId=b', 'GET', 'HARNESS_AUTH_TERMINAL_INVALID'],
    ['/api/harness-auth/codex?terminalId=a%20b', 'GET', 'HARNESS_AUTH_TERMINAL_INVALID'],
    ['/api/harness-auth?terminalId=a%20b', 'GET', 'HARNESS_AUTH_TERMINAL_INVALID'],
    ['/api/harness-auth?terminalId=a&terminalId=b', 'GET', 'HARNESS_AUTH_TERMINAL_INVALID'],
    ['/api/harness-auth?terminalId=a', 'POST', 'HARNESS_AUTH_TERMINAL_INVALID'],
    ['/api/harness-auth?terminalId=a&slot=1st', 'GET', 'HARNESS_AUTH_TERMINAL_SLOT_CONFLICT'],
    ['/api/harness-auth/codex/install?terminalId=a', 'POST', 'HARNESS_AUTH_TERMINAL_INVALID'],
    ['/api/harness-auth/claude?terminalId=a&slot=2nd', 'GET', 'HARNESS_AUTH_TERMINAL_SLOT_CONFLICT'],
  ]) { const got = await http(api, path, { method }); assert.deepEqual([got.status, got.body.error], [400, code], path) }
  const listed = await http(api, '/api/harness-auth?terminalId=rabbit-linux')
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.harnesses.map(row => row.id), ['claude', 'codex', 'grok', 'cursor', 'antigravity', 'opencode'])
  assert.ok(listed.body.harnesses.every(row => !('install' in row)))
  assert.equal((await http(make(true), '/api/harness-auth?terminalId=rabbit-linux')).status, 403)
  const refused = await http(make(true), '/api/harness-auth/codex?terminalId=term-1')
  assert.deepEqual([refused.status, refused.body.error], [403, 'HARNESS_AUTH_OWNER_REQUIRED'])
  assert.equal((await http(api, '/api/harness-auth/codex?terminalId=a&slot=1st', { language: 'de' })).body.message, (await import('../src/usage/messages.mjs')).message('auth.terminalSlotConflict', {}, 'de'))
})
