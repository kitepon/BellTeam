import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BotRegistry } from '../src/bot-registry.mjs'
import { HarnessAuth } from '../src/harness-auth.mjs'
import { Onboarding } from '../src/onboarding.mjs'
import { Subscriptions } from '../src/subscriptions.mjs'
import { usageEffectValid, usageEffectResultValid } from '../src/usage/channel-protocol.mjs'
import { usageResultValid } from '../src/usage/process-results.mjs'

const context = (method, actor = 'owner') => ({ generation: 'g', rootId: '1', kind: 'root', method, mode: null, actor: { kind: actor, botId: null }, continuation: false })
const claudeStart = { harness: 'claude-code', action: 'start', login: 'oauth_token', token_file: '/srv/accounts/claude/1st/oauth-token', configuration_root: '/srv/accounts/claude/1st' }
const receipt = value => ({ structuredContent: { schema: 'aiterm.agent-auth-result.v1', session_id: null, url: null, user_code: null, input_required: false, message: null, ...value } })

test('setup roots may run the Claude slot login, but never name a terminal, a second slot or a relogin', () => {
  const setup = context('onboarding.select')
  assert.equal(usageEffectValid('auth.prepareAccount', { harness: 'claude', slot: '1st', tokenFile: true }, setup, { harness: 'claude' }), true)
  assert.equal(usageEffectValid('auth.prepareAccount', { harness: 'claude', slot: '2nd', tokenFile: true }, setup, { harness: 'claude' }), false)
  assert.equal(usageEffectValid('auth.prepareAccount', { harness: 'claude', slot: '1st' }, context('onboarding.status'), {}), true)
  assert.equal(usageEffectValid('auth.listAccounts', {}, context('onboarding.status'), {}), true)
  assert.equal(usageEffectValid('auth.call', claudeStart, setup, { harness: 'claude' }), true)
  assert.equal(usageEffectValid('auth.call', { ...claudeStart, terminalId: 't' }, setup, { harness: 'claude' }), false)
  assert.equal(usageEffectValid('auth.call', { harness: 'codex-cli', action: 'start', relogin: true }, setup, { harness: 'codex' }), true)
  assert.equal(usageEffectValid('auth.call', { harness: 'antigravity-cli', action: 'start', relogin: true }, setup, { harness: 'antigravity' }), false)
})

test('auth.removeAccountLogin is the Owner remove root deleting Claude\'s own slot login, nothing else', () => {
  const remove = context('auth.remove'), root = { harness: 'claude', slot: '2nd' }
  assert.equal(usageEffectValid('auth.removeAccountLogin', { harness: 'claude', slot: '2nd' }, remove, root), true)
  assert.equal(usageEffectValid('auth.removeAccountLogin', { harness: 'claude', slot: '1st' }, remove, root), false)
  assert.equal(usageEffectValid('auth.removeAccountLogin', { harness: 'claude', slot: '2nd' }, remove, { ...root, terminalId: 't' }), false)
  assert.equal(usageEffectValid('auth.removeAccountLogin', { harness: 'claude', slot: '2nd' }, context('auth.start'), root), false)
  assert.equal(usageEffectValid('auth.removeAccountLogin', { harness: 'claude', slot: '2nd' }, context('auth.remove', 'bot'), root), false)
  assert.equal(usageEffectValid('auth.prepareAccount', { harness: 'claude', slot: '2nd', tokenFile: true }, remove, root), true)
  assert.equal(usageEffectResultValid('auth.removeAccountLogin', { harness: 'claude', slot: '2nd', loggedIn: false }), true)
  assert.equal(usageEffectResultValid('auth.removeAccountLogin', { harness: 'claude', slot: '2nd', loggedIn: true }), false)
  assert.equal(usageEffectValid('auth.call', { harness: 'codex-cli', action: 'logout', terminalId: 't' }, remove, { harness: 'codex', terminalId: 't' }), true)
})

test('action input takes a session and exactly one of text/key; no other action carries them', () => {
  const root = { harness: 'codex' }, input = context('auth.input'), call = extra => ({ harness: 'codex-cli', action: 'input', session_id: 's', ...extra })
  assert.equal(usageEffectValid('auth.call', call({ text: 'abc', submit: true }), input, root), true)
  assert.equal(usageEffectValid('auth.call', call({ key: 'Ctrl+C' }), input, root), true)
  for (const bad of [{}, { text: 'a', key: 'Enter' }, { key: 'F5' }, { key: 'Enter', submit: true }, { text: '' }, { text: 'a', submit: 'x' }, { text: 'x'.repeat(8193) }])
    assert.equal(usageEffectValid('auth.call', call(bad), input, root), false, JSON.stringify(bad).slice(0, 40))
  assert.equal(usageEffectValid('auth.call', { harness: 'codex-cli', action: 'input', text: 'a' }, input, root), false, 'a session is required')
  assert.equal(usageEffectValid('auth.call', { harness: 'codex-cli', action: 'status', text: 'a' }, context('auth.status'), root), false)
  assert.equal(usageEffectValid('auth.call', call({ key: 'Enter' }), context('auth.status'), root), false, 'input only from the input roots')
})

test('auth results may carry terminal, removable and startWarning; a malformed terminal is refused', () => {
  const auth = { status: 'waiting', url: null, user_code: null, input_required: false, message: null, session_id: 's', auth_ui: {} }
  const params = { harness: 'codex' }
  const ok = value => usageResultValid('auth.status', value, params)
  assert.equal(ok({ harness: 'codex', auth }), true)
  assert.equal(ok({ harness: 'codex', removable: true, startWarning: null, auth: { ...auth, terminal: { screen: '$ login', cols: 120, rows: 40, seq: 3, alive: true, redacted: false } } }), true)
  assert.equal(ok({ harness: 'codex', removable: 'yes', auth }), false)
  assert.equal(ok({ harness: 'codex', auth: { ...auth, terminal: { screen: 5, alive: true } } }), false)
  assert.equal(ok({ harness: 'codex', extra: 1, auth }), false)
  assert.equal(usageResultValid('auth.status', { harness: 'claude', slot: '1st', account_label: null, removable: false, auth }, { harness: 'claude' }), true)
  assert.equal(usageResultValid('auth.status', { harness: 'codex', terminalId: 't', removable: true, startWarning: 'w', auth }, { harness: 'codex', terminalId: 't' }), true)
})

async function setup(t, { agy = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-onboarding-agy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const seedPath = join(root, 'bots.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') })
  await bots.initialize()
  const subscriptions = new Subscriptions({ path: join(root, 'shared/subscription.json') })
  await subscriptions.initialize()
  const calls = []
  const client = { async call(name, args) {
    calls.push(args)
    if (args.action === 'start') return receipt({ status: 'waiting', session_id: 'agy-1', url: 'https://accounts.google.com/o/oauth2/auth', terminal: { screen: 'Open the URL', cols: 120, rows: 40, seq: 1, alive: true, redacted: false } })
    return receipt({ status: args.session_id ? 'waiting' : 'blocked', session_id: args.session_id ?? null })
  } }
  const cli = { supported: true, absent: () => false, notice: () => null, view: id => id === 'antigravity' && !agy ? null : { state: 'installed' } }
  const auth = new HarnessAuth({ bots, client, cli })
  const onboarding = new Onboarding({ root, bots, auth, cli, subscriptions, startConversation: async () => {} })
  await onboarding.initialize()
  return { onboarding, auth, calls, bots }
}

test('setup does not ask a Claude slot that already works to sign in again', async t => {
  const f = await setup(t)
  f.auth.client.call = async (_, args) => { f.calls.push(args); return receipt({ status: args.action === 'status' ? 'authenticated' : 'waiting', session_id: null }) }
  const selected = await f.onboarding.select('claude')
  assert.deepEqual(f.calls.map(call => call.action), ['status'])
  assert.deepEqual([selected.auth.status, selected.auth.session_id], ['authenticated', null])
  assert.equal(usageEffectValid('auth.call', { harness: 'claude-code', action: 'status' }, context('onboarding.select'), { harness: 'claude' }), true)
})

test('Antigravity is a first-run choice only while host agy exists, and starts a plain login (no relogin)', async t => {
  const without = await setup(t, { agy: false })
  assert.deepEqual(without.onboarding.snapshot().harnesses.map(item => item.id), ['claude', 'codex', 'grok', 'cursor', 'opencode'])
  await assert.rejects(without.onboarding.select('antigravity'), { code: 'SETUP_HARNESS_INVALID', status: 400 })
  const f = await setup(t)
  assert.deepEqual(f.onboarding.snapshot().harnesses.map(item => item.id), ['claude', 'codex', 'grok', 'cursor', 'antigravity', 'opencode'])
  const selected = await f.onboarding.select('antigravity')
  assert.equal(f.bots.get('bot-guide').harness, 'antigravity')
  assert.deepEqual(f.calls.map(call => [call.harness, call.action, Object.hasOwn(call, 'relogin')]), [['antigravity-cli', 'start', false]])
  assert.deepEqual([selected.phase, selected.auth.session_id, selected.auth.terminal.screen], ['authenticate', 'agy-1', 'Open the URL'])
  assert.equal(JSON.parse(await (await import('node:fs/promises')).readFile(f.onboarding.path, 'utf8')).authSession, 'agy-1')
  // typing reaches the same login through the driver, and the saved setup file never holds what was typed or the screen
  const typed = await f.onboarding.input({ session_id: 'agy-1', text: 'code-from-google', submit: true })
  assert.equal(f.calls.at(-1).action, 'input')
  assert.equal(typed.auth.session_id, 'agy-1')
  const saved = await (await import('node:fs/promises')).readFile(f.onboarding.path, 'utf8')
  assert.equal(saved.includes('code-from-google') || saved.includes('Open the URL'), false)
})

test('a setup login that Aiterm no longer holds returns the setup to a startable state; a restart re-adopts a running one', async t => {
  const f = await setup(t)
  await f.onboarding.select('codex')
  assert.equal(f.onboarding.state.authSession, 'agy-1')
  // Aiterm reports the expired login as blocked without a session
  f.auth.client.call = async () => receipt({ status: 'blocked', session_id: null, message: 'timed out' })
  const expired = await f.onboarding.status()
  assert.deepEqual([expired.auth.status, expired.auth.session_id, f.onboarding.state.authSession], ['blocked', null, null])
  await assert.rejects(f.onboarding.input({ session_id: 'agy-1', key: 'Enter' }), { code: 'SETUP_AUTH_NOT_RUNNING' })
  // restart: a fresh driver adopts the stored session id
  f.onboarding.state.authSession = 'agy-2'; await f.onboarding.save()
  const restarted = new HarnessAuth({ bots: f.bots, client: f.auth.client })
  const again = new Onboarding({ root: f.onboarding.path.replace(/shared\/onboarding.json$/u, ''), bots: f.bots, auth: restarted, subscriptions: {}, startConversation: async () => {} })
  await again.initialize()
  assert.equal(restarted.sessions.get('codex'), 'agy-2')
})
