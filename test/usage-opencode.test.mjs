import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { FeatureSettings } from '../src/feature-settings.mjs'
import { HarnessAuth } from '../src/harness-auth.mjs'
import { usageEffectValid } from '../src/usage/channel-protocol.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import { validateUsageRequest } from '../src/usage/process-schema.mjs'

// docs/architecture/opencode-seat.md, usage's side: the switch, the install and sign-in row, and their developer gate.
const owner = { kind: 'owner', botId: null }

async function http(api, method, path, body) {
  const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  Object.assign(request, { method, headers: { 'content-type': 'application/json' } })
  const response = { writeHead(status) { this.status = status }, end(text) { this.body = JSON.parse(text) } }
  await api(request, response, new URL(path, 'http://fixture.local'))
  return response
}

test('openCodeCredit is off by default and is on disk only while on, so an older server can read the file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-opencode-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const stored = async () => JSON.parse(await readFile(join(root, 'shared/tools/bellteam-settings/settings.json'), 'utf8'))
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  assert.deepEqual(settings.configuration('openCodeCredit'), { enabled: false })
  assert.equal(Object.hasOwn(await stored(), 'openCodeCredit'), false)
  await settings.update('openCodeCredit', { enabled: true })
  const reread = new FeatureSettings({ root, environment: {} })
  await reread.initialize()
  assert.equal(reread.configuration('openCodeCredit').enabled, true)
  await reread.update('openCodeCredit', { enabled: false })
  assert.equal(Object.hasOwn(await stored(), 'openCodeCredit'), false)
})

test('only the Owner of the developer distribution sees and changes the switch', async () => {
  const updates = []
  const settings = { list: () => [{ id: 'openCodeCredit' }, { id: 'routing' }], update: async id => { updates.push(id); return { id } } }
  const api = (developerAccessAllowed, internal = false) => createUsageApi({ settings, internal, developerAccessAllowed })
  const ids = async value => (await http(api(value), 'GET', '/api/settings')).body.settings.map(item => item.id)
  assert.deepEqual(await ids(true), ['openCodeCredit', 'routing'])
  assert.deepEqual(await ids(false), ['routing'])
  const patch = async (...args) => (await http(api(...args), 'PATCH', '/api/settings/openCodeCredit', { enabled: true })).status
  assert.equal(await patch(false), 404)
  assert.equal(await patch(true, true), 403)
  assert.deepEqual(updates, [])
  assert.equal(await patch(true), 200)
  assert.deepEqual(updates, ['openCodeCredit'])
})

test('the OpenCode row signs in through opencode-machine with the trial provider only, on this server only', async () => {
  const calls = []
  const client = { async call(name, args) {
    calls.push(args)
    const running = args.action === 'start'
    return { structuredContent: { schema: 'aiterm.agent-auth-result.v1', status: running ? 'waiting' : 'blocked',
      session_id: running ? 'auth-1' : null, url: running ? 'https://accounts.google.com/o' : null, user_code: null, input_required: running, message: 'aiterm text' } }
  } }
  const bots = new Map([['bot-o', { id: 'bot-o', harness: 'opencode', project: '/p' }]])
  assert.equal(new HarnessAuth({ bots, client }).list().harnesses.some(row => row.id === 'opencode'), false)
  const cli = { view: id => id === 'opencode' ? { state: 'installed' } : null, absent: () => false }
  const auth = new HarnessAuth({ bots, client, cli })
  const row = auth.list().harnesses.find(item => item.id === 'opencode')
  assert.deepEqual([row.name, row.members], ['OpenCode', 1])
  await assert.rejects(auth.start('opencode', { terminalId: 't1' }), { code: 'HARNESS_AUTH_HARNESS_INVALID' })
  const started = await auth.start('opencode')
  assert.equal(calls.at(-1).harness, 'opencode-machine')
  assert.deepEqual(calls.at(-1).allowed_providers, ['google-ai-plan'])
  assert.match(started.auth.message, /127\.0\.0\.1/u)

  validateUsageRequest('auth.start', { harness: 'opencode' }, owner)
  const context = { generation: 'g', rootId: '1', kind: 'root', method: 'auth.start', mode: null, actor: owner, continuation: false }
  const effect = { harness: 'opencode-machine', action: 'start', allowed_providers: ['google-ai-plan'] }
  assert.equal(usageEffectValid('auth.call', effect, context, { harness: 'opencode' }), true)
  assert.equal(usageEffectValid('auth.call', { ...effect, allowed_providers: ['google'] }, context, { harness: 'opencode' }), false)
  assert.equal(usageEffectValid('auth.call', { ...effect, harness: 'codex-cli' }, context, { harness: 'codex' }), false)

  for (const developerAccessAllowed of [true, false]) {
    const api = createUsageApi({ harnessAuth: auth, bots, developerAccessAllowed })
    const listed = (await http(api, 'GET', '/api/harness-auth')).body.harnesses.some(item => item.id === 'opencode')
    assert.equal(listed, developerAccessAllowed)
  }
  await assert.rejects(http(createUsageApi({ harnessAuth: auth, bots, developerAccessAllowed: false }), 'POST', '/api/harness-auth/opencode/start'), { code: 'HARNESS_AUTH_HARNESS_INVALID' })
})

test('the OpenCode row is corrected on the Antigravity relogin list too', async () => {
  const bots = new Map([['bot-o', { id: 'bot-o', harness: 'opencode' }]])
  const list = () => ({ harnesses: [{ id: 'antigravity' }, { id: 'opencode', members: 0 }] })
  const harnessAuth = { list, listWithAntigravityRelogin: async () => list() }
  const transport = { client: { connect: async () => {}, sdk: { getServerVersion: () => ({ name: 'aiterm', version: '0.70.183' }) } } }
  const rows = async developerAccessAllowed => (await http(createUsageApi({ harnessAuth, bots, transport, developerAccessAllowed }), 'GET', '/api/harness-auth')).body.harnesses
  assert.equal((await rows(true)).find(row => row.id === 'opencode').members, 1)
  assert.deepEqual((await rows(false)).map(row => row.id), ['antigravity'])
})

test('OpenCode is not offered for removal: Aiterm has no logout for it, and remove is refused before anything is sent', async () => {
  const calls = []
  const client = { async call(name, args) {
    calls.push(args.action)
    return { structuredContent: { schema: 'aiterm.agent-auth-result.v1', status: 'authenticated', session_id: null, url: null, user_code: null, input_required: false, message: null } }
  } }
  const auth = new HarnessAuth({ bots: new Map(), client, cli: { view: () => ({ state: 'installed' }), absent: () => false } })
  assert.equal(auth.list().harnesses.find(item => item.id === 'opencode').removable, false)
  assert.equal((await auth.status('opencode')).removable, false)
  await assert.rejects(auth.remove('opencode'), { code: 'HARNESS_AUTH_LOGOUT_UNSUPPORTED', status: 409 })
  assert.deepEqual(calls, ['status'])
})
