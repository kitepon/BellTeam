import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FeatureSettings, FeatureSettingsError } from '../src/feature-settings.mjs'
import { SecretRequests } from '../src/secret-requests.mjs'
import { usageSettingValid } from '../src/usage/projection.mjs'
import { createApplicationFeatures } from '../src/usage/application-features.mjs'

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-settings-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const settings = new FeatureSettings({ root, environment: {}, ...options })
  await settings.initialize()
  return { root, settings }
}

function errorCode(code) {
  return error => error instanceof FeatureSettingsError && error.code === code
}

test('未設定で起動でき、全機能は未設定・無効で秘密の値を返さない', async t => {
  const { settings, root } = await fixture(t)
  assert.deepEqual(settings.list().map(item => item.id), ['routing', 'callBridge', 'cloudflare', 'diagnostics', 'notifications', 'thinkingDisplay', 'openCodeCredit'])
  for (const item of settings.list()) {
    assert.equal(item.enabled, false)
    // a479: the field-less switch is always configured, so it reads disabled (hidden), never unconfigured
    assert.equal(item.status, ['thinkingDisplay', 'openCodeCredit'].includes(item.id) ? 'disabled' : 'unconfigured')
    assert.ok(item.fields.every(field => field.value === '' && !field.configured && typeof field.secret === 'boolean'))
  }
  assert.equal((await stat(join(root, 'shared/tools/bellteam-settings/settings.json'))).mode & 0o777, 0o600)
  await assert.rejects(settings.update('routing', { enabled: true }), errorCode('FEATURE_UNCONFIGURED'))
})

test('既存envを初回だけ取り込み、橋の認証ファイルは読まず、保存後はenvで上書きしない', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-settings-env-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'shared/tools/call-bridge'), { recursive: true })
  await writeFile(join(root, 'shared/tools/call-bridge/headers'), 'Authorization: Bearer bridge-secret\n')
  const environment = {
    TYPESAFE_API_KEY: 'routing-secret', BELLTEAM_CALL_BRIDGE_MCP_URL: 'http://localhost:18910/mcp',
    BELLTEAM_CF_TEAM_DOMAIN: 'example.cloudflareaccess.com', BELLTEAM_CF_AUD: 'test-audience',
    BELLTEAM_BUGHUB_KEY: 'diagnostic-secret',
  }
  const settings = new FeatureSettings({ root, environment })
  await settings.initialize()
  assert.deepEqual(settings.list().map(item => item.status), ['enabled', 'enabled', 'enabled', 'enabled', 'unconfigured', 'disabled', 'disabled'])
  // the token is no field any more (the auth module adds the bearer) and the Bridge-written file is never read.
  assert.deepEqual(settings.configuration('callBridge'), { enabled: true, url: environment.BELLTEAM_CALL_BRIDGE_MCP_URL })
  assert.equal(settings.configuration('cloudflare').publicUrl, '')
  const visible = JSON.stringify(settings.list())
  for (const value of ['routing-secret', 'bridge-secret', 'diagnostic-secret']) assert.ok(!visible.includes(value))
  await settings.update('routing', { enabled: false })
  await writeFile(join(root, 'shared/tools/call-bridge/headers'), 'Authorization: Bearer replacement\n')
  const restored = new FeatureSettings({ root, environment: { ...environment, TYPESAFE_API_KEY: 'replacement' } })
  await restored.initialize()
  assert.equal(restored.configuration('routing').apiKey, 'routing-secret')
  assert.equal(restored.configuration('routing').enabled, false)
  assert.equal(Object.hasOwn(restored.configuration('callBridge'), 'token'), false)
})

test('設定不足の機能は移行後も無効になり、既存の値は保持する', async t => {
  const { settings } = await fixture(t, { environment: {
    BELLTEAM_CALL_BRIDGE_MCP_URL: 'http://localhost:18910/mcp', BELLTEAM_CF_TEAM_DOMAIN: 'example.cloudflareaccess.com',
  } })
  assert.equal(settings.configuration('callBridge').url, 'http://localhost:18910/mcp')
  assert.equal(settings.configuration('callBridge').enabled, true) // 2026-11-28: the URL is all it needs; the bearer is the auth module's
  assert.equal(settings.configuration('cloudflare').enabled, false)
})

test('秘密の登録・無効化・読戻しとUIからの明示削除を扱う', async t => {
  const { settings, root } = await fixture(t)
  const enabled = await settings.update('routing', { enabled: true, values: { apiKey: '  routing-secret  ' } }, { allowSecretValues: true })
  assert.equal(enabled.status, 'enabled')
  assert.deepEqual(enabled.fields[0], { key: 'apiKey', label: 'TypeSafe APIキー', secret: true, value: '', configured: true, required: true })
  assert.equal((await settings.update('routing', { enabled: false })).status, 'disabled')
  const restored = new FeatureSettings({ root, environment: {} })
  await restored.initialize()
  assert.deepEqual(restored.configuration('routing'), { enabled: false, apiKey: '  routing-secret  ' })
  const configuration = restored.configuration('routing')
  configuration.apiKey = '外部で変更'
  assert.equal(restored.configuration('routing').apiKey, '  routing-secret  ')
  const deleted = await restored.update('routing', { values: { apiKey: '' } }, { allowSecretValues: true })
  assert.equal(deleted.status, 'unconfigured')
  assert.equal(deleted.fields[0].configured, false)
  assert.equal((await stat(join(root, 'shared/tools/bellteam-settings/settings.json'))).mode & 0o777, 0o600)
})

test('既存SecretRequestsの提出値を依頼Botと登録先を照合して取り込む', async t => {
  const { settings, root } = await fixture(t)
  const secrets = new SecretRequests({ root, bots: new Map([['bot-a', {}]]), rooms: new Map(), notify: () => {} })
  await secrets.initialize()
  const request = await secrets.create({ botId: 'bot-a', toolId: 'bellteam-settings', label: 'APIキー', message: '入力してください。' })
  await assert.rejects(settings.update('routing', { enabled: true, secretRequestId: request.id }, { secretRequests: secrets, botId: 'bot-a' }), errorCode('FEATURE_SECRET_REQUEST_INVALID'))
  const submitted = await secrets.submit(request.id, 'submitted-secret')
  const result = await settings.update('routing', { enabled: true, secretRequestId: request.id }, { secretRequests: secrets, botId: 'bot-a' })
  assert.equal(settings.configuration('routing').apiKey, 'submitted-secret')
  assert.equal(result.status, 'enabled')
  const visible = JSON.stringify(result)
  for (const value of ['submitted-secret', submitted.path, request.id]) assert.ok(!visible.includes(value))
  await assert.rejects(settings.update('diagnostics', { secretRequestId: request.id }, { secretRequests: secrets, botId: 'bot-b' }), errorCode('FEATURE_SECRET_REQUEST_INVALID'))
  const other = await secrets.create({ botId: 'bot-a', toolId: 'another-tool', label: 'APIキー', message: '入力してください。' })
  await secrets.submit(other.id, 'wrong-tool-secret')
  await assert.rejects(settings.update('diagnostics', { secretRequestId: other.id }, { secretRequests: secrets, botId: 'bot-a' }), errorCode('FEATURE_SECRET_REQUEST_INVALID'))
  await assert.rejects(settings.update('notifications', { secretRequestId: request.id }, { secretRequests: secrets, botId: 'bot-a' }), errorCode('FEATURE_SECRET_REQUEST_INVALID'))
})

test('MCPからの秘密の生値・消去と二重の秘密指定を拒否する', async t => {
  const { settings } = await fixture(t)
  for (const apiKey of ['direct-secret', '']) {
    await assert.rejects(settings.update('routing', { values: { apiKey } }), errorCode('FEATURE_SECRET_VALUE_FORBIDDEN'))
  }
  await assert.rejects(settings.update('routing', { values: { apiKey: 'direct-secret' }, secretRequestId: 'request' }, { allowSecretValues: true, botId: 'bot-a', secretRequests: { get: () => {} } }), errorCode('FEATURE_SECRET_REQUEST_INVALID'))
})

test('外部入力の未知項目・形式・URL・ドメインをtyped errorで拒否する', async t => {
  const { settings } = await fixture(t)
  assert.throws(() => settings.configuration('unknown'), errorCode('FEATURE_NOT_FOUND'))
  await assert.rejects(settings.update('unknown', {}), errorCode('FEATURE_NOT_FOUND'))
  for (const input of [null, [], { unknown: true }, { enabled: 'yes' }, { values: null }, { values: [] }, { values: { unknown: 'x' } }]) {
    await assert.rejects(settings.update('cloudflare', input), errorCode('FEATURE_INPUT_INVALID'))
  }
  for (const values of [{ audience: 12 }, { audience: 'a\0b' }, { publicUrl: 'not-url' }, { publicUrl: 'file:///tmp/example' }, { teamDomain: 'https://example.com' }, { teamDomain: 'example.com/path' }]) {
    await assert.rejects(settings.update('cloudflare', { values }), errorCode('FEATURE_VALUE_INVALID'))
  }
  await settings.update('cloudflare', { enabled: true, values: { teamDomain: 'example.cloudflareaccess.com', audience: 'audience' } })
  await assert.rejects(settings.update('cloudflare', { values: { audience: '' } }), errorCode('FEATURE_UNCONFIGURED'))
  assert.equal(settings.configuration('cloudflare').audience, 'audience')
  await settings.update('notifications', { enabled: true, values: { relayUrl: 'https://relay.example.com' } })
  assert.equal(settings.list().find(item => item.id === 'notifications').status, 'enabled')
})

test('変更の保存と反映を直列に実行し、反映が終わるまで成功を返さない', async t => {
  let release
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const barrier = new Promise(resolve => { release = resolve })
  const applied = []
  const { settings, root } = await fixture(t, { onChange: async (id, values) => {
    applied.push({ id, values })
    if (applied.length === 1) { entered(); await barrier }
  } })
  let firstCompleted = false
  const first = settings.update('notifications', { enabled: true, values: { relayUrl: 'https://relay.example.com' } }).then(value => { firstCompleted = true; return value })
  await started
  const second = settings.update('cloudflare', { enabled: true, values: { teamDomain: 'example.cloudflareaccess.com', audience: 'audience' } })
  assert.equal(firstCompleted, false)
  assert.equal(applied.length, 1)
  const saved = JSON.parse(await readFile(join(root, 'shared/tools/bellteam-settings/settings.json'), 'utf8'))
  assert.equal(saved.notifications.enabled, true)
  assert.equal(saved.cloudflare.enabled, false)
  release()
  await Promise.all([first, second])
  assert.deepEqual(applied.map(item => item.id), ['notifications', 'cloudflare'])
  assert.equal(applied[0].values.relayUrl, 'https://relay.example.com')
})

test('反映失敗は原因を保持して報告し、保存済み状態と次の変更を扱える', async t => {
  const cause = Object.assign(new Error('内部の詳細'), { code: 'RELAY_CONNECTION_FAILED' })
  let failure = true
  const { settings, root } = await fixture(t, { onChange: async () => { if (failure) throw cause } })
  await assert.rejects(settings.update('notifications', { enabled: true, values: { relayUrl: 'https://relay.example.com' } }), error => {
    assert.equal(error.code, 'FEATURE_APPLY_FAILED')
    assert.equal(error.status, 500)
    assert.equal(error.cause, cause)
    assert.ok(!error.message.includes(cause.message))
    return true
  })
  assert.equal(settings.configuration('notifications').enabled, true)
  const failed = settings.list().find(item => item.id === 'notifications')
  assert.equal(failed.error.code, 'RELAY_CONNECTION_FAILED')
  assert.ok(!JSON.stringify(failed).includes(cause.message))
  const restored = new FeatureSettings({ root, environment: {} })
  await restored.initialize()
  assert.equal(restored.configuration('notifications').enabled, true)
  failure = false
  assert.equal((await settings.update('notifications', { enabled: false })).status, 'disabled')
  assert.equal(settings.list().find(item => item.id === 'notifications').error, undefined)
})

test('破損した保存設定と不正な移行入力を隠さずエラーにする', async t => {
  const { root, settings } = await fixture(t)
  await writeFile(settings.path, '{invalid-json')
  await assert.rejects(new FeatureSettings({ root, environment: { TYPESAFE_API_KEY: 'ignored' } }).initialize(), errorCode('FEATURE_SETTINGS_INVALID'))
  const separate = await mkdtemp(join(tmpdir(), 'bellteam-settings-invalid-'))
  t.after(() => rm(separate, { recursive: true, force: true }))
  await assert.rejects(new FeatureSettings({ root: separate, environment: { BELLTEAM_CALL_BRIDGE_MCP_URL: 'invalid-url' } }).initialize(), errorCode('FEATURE_VALUE_INVALID'))
})

test('各項目は有効化に必須かを返し、親の検証は新旧どちらの形も受ける', async t => {
  const { settings } = await fixture(t)
  const required = Object.fromEntries(settings.list().map(item => [item.id, item.fields.filter(field => field.required).map(field => field.key)]))
  assert.deepEqual(required.cloudflare, ['teamDomain', 'audience'])
  assert.deepEqual(required.notifications, ['relayUrl'])
  for (const item of settings.list()) {
    assert.ok(usageSettingValid(item))
    assert.ok(usageSettingValid({ ...item, fields: item.fields.map(({ required, ...field }) => field) }))
  }
  const item = settings.list()[0]
  assert.equal(usageSettingValid({ ...item, fields: item.fields.map(field => ({ ...field, required: 'yes' })) }), false)
})

test('旧APNs設定（直送）はもう見ない: 通知ONで中継URLが空の旧い保存は起動時にOFFへ直り、新規も未設定から始まる', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-settings-apns-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'shared/tools/bellteam-settings/settings.json')
  await mkdir(join(root, 'shared/tools/apns'), { recursive: true })
  await mkdir(join(root, 'shared/tools/bellteam-settings'), { recursive: true })
  await writeFile(join(root, 'shared/tools/apns/config.json'), '{legacy-config}')
  // A server that sent directly: notifications on, no relay URL.
  const old = { routing: { enabled: false, apiKey: '' }, callBridge: { enabled: false, url: '', token: '' },
    cloudflare: { enabled: false, teamDomain: '', audience: '', publicUrl: '' }, diagnostics: { enabled: false, key: '' },
    notifications: { enabled: true, relayUrl: '' }, thinkingDisplay: { enabled: false } }
  await writeFile(path, JSON.stringify(old), { mode: 0o600 })
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  assert.deepEqual(settings.configuration('notifications'), { enabled: false, relayUrl: '' })
  assert.equal(JSON.parse(await readFile(path, 'utf8')).notifications.enabled, false)
  const item = () => settings.list().find(row => row.id === 'notifications')
  assert.equal(item().status, 'unconfigured'); assert.equal(item().fields[0].required, true)
  await assert.rejects(settings.update('notifications', { enabled: true }), errorCode('FEATURE_UNCONFIGURED'))
  assert.equal((await settings.update('notifications', { enabled: true, values: { relayUrl: 'https://relay.example' } })).status, 'enabled')
  const fresh = new FeatureSettings({ root: await mkdtemp(join(tmpdir(), 'bellteam-settings-apns-fresh-')), environment: {} })
  t.after(() => rm(fresh.root, { recursive: true, force: true }))
  await mkdir(join(fresh.root, 'shared/tools/apns'), { recursive: true })
  await writeFile(join(fresh.root, 'shared/tools/apns/config.json'), '{legacy-config}')
  await fresh.initialize()
  assert.equal(fresh.list().find(row => row.id === 'notifications').status, 'unconfigured')
})

test('通知relayURLは登録する接続先と同じHTTPS・LAN HTTP契約を使う', async t => {
  const { settings } = await fixture(t)
  for (const relayUrl of ['https://relay.example', 'http://192.168.1.2:18920', 'http://[::1]:18920']) {
    await settings.update('notifications', { enabled: true, values: { relayUrl } })
    assert.equal(settings.configuration('notifications').relayUrl, relayUrl)
  }
  for (const relayUrl of ['http://relay.example', 'https://relay.example/path', 'https://user:secret@relay.example']) {
    await assert.rejects(settings.update('notifications', { values: { relayUrl } }), errorCode('FEATURE_VALUE_INVALID'))
  }
  await assert.rejects(settings.update('notifications', { values: { relayUrl: '' } }), errorCode('FEATURE_UNCONFIGURED'))
})

test('1Password連携は無い: 旧い保存のonePasswordは読み込みで捨て、ファイルからも消し、トークンは残さない', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-settings-onepassword-gone-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'shared/tools/bellteam-settings/settings.json')
  const old = { routing: { enabled: false, apiKey: '' }, callBridge: { enabled: false, url: '', token: '' },
    cloudflare: { enabled: false, teamDomain: '', audience: '', publicUrl: '' }, diagnostics: { enabled: false, key: '' },
    notifications: { enabled: false, relayUrl: '' }, onePassword: { enabled: true, token: 'ops_synthetic' } }
  await mkdir(join(root, 'shared/tools/bellteam-settings'), { recursive: true })
  await writeFile(path, JSON.stringify(old), { mode: 0o600 })
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  assert.ok(!settings.list().some(row => row.id === 'onePassword'))
  const stored = await readFile(path, 'utf8')
  assert.equal(Object.hasOwn(JSON.parse(stored), 'onePassword'), false)
  assert.ok(!stored.includes('ops_synthetic'))
  await assert.rejects(settings.update('onePassword', { enabled: true, values: { token: 'ops_synthetic' } }, { allowSecretValues: true }), errorCode('FEATURE_NOT_FOUND'))
})

test('a479: thinkingDisplay is a field-less switch, off by default, added to an older stored file, {enabled} only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-settings-thinking-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'shared/tools/bellteam-settings/settings.json')
  const old = { routing: { enabled: false, apiKey: '' }, callBridge: { enabled: false, url: '', token: '' },
    cloudflare: { enabled: false, teamDomain: '', audience: '', publicUrl: '' }, diagnostics: { enabled: false, key: '' },
    notifications: { enabled: false, relayUrl: '' }, webPush: { enabled: false, subject: '' }, onePassword: { enabled: false, token: '' } }
  await mkdir(join(root, 'shared/tools/bellteam-settings'), { recursive: true })
  await writeFile(path, JSON.stringify(old), { mode: 0o600 })
  const changes = []
  const settings = new FeatureSettings({ root, environment: {}, onChange: async (id, configuration) => { changes.push([id, configuration]) } })
  await settings.initialize()
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).thinkingDisplay, { enabled: false })
  const item = () => settings.list().find(row => row.id === 'thinkingDisplay')
  assert.deepEqual(item(), { id: 'thinkingDisplay', title: 'AIの考えの表示', enabled: false, status: 'disabled', fields: [] })
  assert.deepEqual(settings.configuration('thinkingDisplay'), { enabled: false })
  for (const input of [{ values: { x: '' } }, { secretRequestId: 'r1' }, { enabled: 'yes' }, { other: 1 }]) {
    await assert.rejects(settings.update('thinkingDisplay', input, { botId: 'b', secretRequests: { get() {} } }), errorCode(input.secretRequestId ? 'FEATURE_SECRET_REQUEST_INVALID' : 'FEATURE_INPUT_INVALID'))
  }
  assert.equal((await settings.update('thinkingDisplay', { enabled: true })).status, 'enabled')
  assert.deepEqual(changes, [['thinkingDisplay', { enabled: true }]])
  const reread = new FeatureSettings({ root, environment: {} })
  await reread.initialize()
  assert.equal(reread.configuration('thinkingDisplay').enabled, true)
  // a fresh install (no stored file) also starts hidden
  const fresh = new FeatureSettings({ root: await mkdtemp(join(tmpdir(), 'bellteam-settings-thinking-fresh-')), environment: {} })
  t.after(() => rm(fresh.root, { recursive: true, force: true }))
  await fresh.initialize()
  assert.equal(fresh.configuration('thinkingDisplay').enabled, false)
})

test('a487n: a stored webPush entry of an older version is dropped and the file is rewritten without it; the feature no longer exists', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-settings-webpush-gone-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'shared/tools/bellteam-settings/settings.json')
  const old = { routing: { enabled: false, apiKey: '' }, callBridge: { enabled: false, url: '', token: '' },
    cloudflare: { enabled: false, teamDomain: '', audience: '', publicUrl: '' }, diagnostics: { enabled: false, key: '' },
    notifications: { enabled: false, relayUrl: '' }, webPush: { enabled: true, subject: 'mailto:ops@example.com' }, onePassword: { enabled: false, token: '' } }
  await mkdir(join(root, 'shared/tools/bellteam-settings'), { recursive: true })
  await writeFile(path, JSON.stringify(old), { mode: 0o600 })
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  assert.ok(!settings.list().some(item => item.id === 'webPush'))
  assert.equal(Object.hasOwn(JSON.parse(await readFile(path, 'utf8')), 'webPush'), false)
  await assert.rejects(settings.update('webPush', { enabled: false }), errorCode('FEATURE_NOT_FOUND'))
  // an older module that still lists webPush can read the rewritten file: it gains the disabled default (a late feature of its own era)
})

test('2026-11-28: a bridge token an older version stored is dropped when the file loads; the token is no field any more', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-settings-bridge-token-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'shared/tools/bellteam-settings/settings.json')
  const old = { routing: { enabled: false, apiKey: '' }, callBridge: { enabled: true, url: 'http://localhost:18910/mcp', token: 'OLD-BRIDGE-TOKEN' },
    cloudflare: { enabled: false, teamDomain: '', audience: '', publicUrl: '' }, diagnostics: { enabled: false, key: '' },
    notifications: { enabled: false, relayUrl: '' }, thinkingDisplay: { enabled: false } }
  await mkdir(join(root, 'shared/tools/bellteam-settings'), { recursive: true })
  await writeFile(path, JSON.stringify(old), { mode: 0o600 })
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  assert.deepEqual(settings.configuration('callBridge'), { enabled: true, url: 'http://localhost:18910/mcp' })
  assert.ok(!(await readFile(path, 'utf8')).includes('OLD-BRIDGE-TOKEN'))
  assert.deepEqual(settings.list().find(item => item.id === 'callBridge').fields.map(field => field.key), ['url'])
  await assert.rejects(settings.update('callBridge', { values: { token: 'x' } }, { allowSecretValues: true }), errorCode('FEATURE_INPUT_INVALID'))
})

test('a retry refused because the notifications module is busy is tried again', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-feature-busy-'))
  const settings = new FeatureSettings({ root, environment: {} })
  await settings.initialize()
  const refusals = ['PUSH_RELAY_RESPONSE_INVALID', 'PUSH_CONFIGURATION_BUSY', 'PUSH_NOT_ACCEPTING']
  let n = 0
  const features = createApplicationFeatures({ recoveryDelayMs: 5, home: join(root, 'home'), callBridgeHeaders: join(root, 'auth/headers'), environment: {},
    aiterm: { command: 'synthetic-aiterm', args: [] },
    services: { bots: new Map(), messenger: {}, settings, diagnostics: { async record() {} }, transport: {},
      notifications: { async configure() { const code = refusals[n++]; if (code) throw Object.assign(new Error('x'), { code }) } } }, notify() {} })
  t.after(async () => { await features.close(); await rm(root, { recursive: true, force: true }) })
  await features.initialize()
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(n, 4)
  assert.equal(settings.errors.get('notifications')?.code ?? null, null)
})
