import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { FeatureSettings, rateLimitFallbackError } from '../src/feature-settings.mjs'
import { respondHttpError } from '../src/http-errors.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import { backgroundAgentError } from '../src/usage/background-agent-settings.mjs'
import { memoryBudgetError } from '../src/usage/memory-budget-settings.mjs'
import { errorText, localizeJsonText, message } from '../src/usage/messages.mjs'
import locales from '../config/i18n-locales.json' with { type: 'json' }

const KANA = /[\u3040-\u30ff]/u
const JAPANESE = /[\u3040-\u30ff\u4e00-\u9fff]/u

async function call(api, method, path, language, body = {}) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method, headers: { 'content-type': 'application/json', ...(language ? { 'accept-language': language } : {}) } })
  const res = { writeHead(status, headers) { this.status = status; this.headers = headers }, end(text) { this.raw = text; this.body = JSON.parse(text) } }
  try { await api(req, res, new URL(path, 'http://fixture.local')) } catch (error) { await respondHttpError(req, res, error) }
  return res
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-settings-i18n-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const settings = new FeatureSettings({ root, environment: {}, onChange: async id => { if (id === 'callBridge') throw new Error('apply') } })
  await settings.initialize()
  return createUsageApi({ settings, captureUsageContext: () => ({ kind: 'owner', botId: null }) })
}

const probes = [
  ['GET', '/api/settings', {}],
  ['PATCH', '/api/settings/nothing', {}],
  ['PATCH', '/api/settings/routing', { enabled: true }],
  ['PATCH', '/api/settings/cloudflare', { values: { publicUrl: 'nope' } }],
  ['PATCH', '/api/settings/routing', { values: { apiKey: 'x' } }],
  ['PATCH', '/api/settings/routing', { bogus: 1 }],
  ['PATCH', '/api/settings/callBridge', { values: { url: 'https://example.com/mcp' }, enabled: true }],
]

test('Accept-Language: en returns no Japanese anywhere in the settings payloads, and ja stays Japanese', async t => {
  const api = await fixture(t)
  for (const [method, path, body] of probes) {
    const en = await call(api, method, path, 'en', body)
    assert.doesNotMatch(en.raw, JAPANESE, `${method} ${path}`)
    assert.equal(en.headers['content-length'] ?? Buffer.byteLength(en.raw), Buffer.byteLength(en.raw))
  }
  assert.match((await call(api, 'GET', '/api/settings', 'ja')).raw, /プッシュ通知/u)
  assert.match((await call(api, 'GET', '/api/settings')).raw, /プッシュ通知/u)
})

test('every non-Japanese locale answers the settings routes without kana, and the placeholder value is carried', async t => {
  const api = await fixture(t)
  for (const { id } of locales.locales.filter(({ id }) => id !== 'ja')) {
    for (const [method, path, body] of probes) {
      const res = await call(api, method, path, id, body)
      assert.doesNotMatch(res.raw, id.startsWith('zh') ? KANA : JAPANESE, `${id} ${method} ${path}`)
    }
    const bad = await call(api, 'PATCH', '/api/settings/cloudflare', id, { values: { publicUrl: 'nope' } })
    assert.equal(bad.body.error, 'FEATURE_VALUE_INVALID')
    assert.ok(!bad.body.message.includes('{label}') && bad.body.message.length > 8, id)
  }
})

test('the other settings and Android-status error texts follow the locale too', () => {
  const errors = [
    ...['INPUT_INVALID', 'HARNESS_INVALID', 'MODEL_INVALID', 'EFFORT_INVALID', 'REVISION_CONFLICT', 'MODELS_UNAVAILABLE', 'UNAVAILABLE', 'STATE_INVALID', 'STATE_FAILED', 'APPLY_FAILED'].map(code => backgroundAgentError(`BACKGROUND_AGENT_${code}`)),
    ...['INPUT_INVALID', 'THRESHOLD_ORDER_INVALID', 'REVISION_CONFLICT', 'OWNER_REQUIRED', 'UNAVAILABLE', 'STATE_INVALID', 'STATE_FAILED', 'APPLY_FAILED'].map(code => memoryBudgetError(`MEMORY_BUDGET_${code}`)),
    ...['INPUT_INVALID', 'DUPLICATE_HOME', 'REVISION_CONFLICT', 'UNAVAILABLE', 'OWNER_REQUIRED', 'STATE_INVALID', 'STATE_FAILED'].map(code => rateLimitFallbackError(`RATE_LIMIT_FALLBACK_${code}`)),
  ]
  for (const error of errors) {
    assert.match(error.message, JAPANESE)
    assert.doesNotMatch(errorText(error, 'en') ?? error.message, JAPANESE, error.code)
  }
  const status = JSON.stringify({ configured: false, error: { code: 'FCM_KEY_INVALID', message: message('fcm.keyInvalid') } })
  assert.doesNotMatch(localizeJsonText(status, 'en'), JAPANESE)
})
