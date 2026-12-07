import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import catalog from '../src/usage/messages/ja.json' with { type: 'json' }
import { catalogs, errorText, localizeJsonText, message, resolveLocale } from '../src/usage/messages.mjs'
import { Readable } from 'node:stream'
import { respondHttpError } from '../src/http-errors.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import locales from '../config/i18n-locales.json' with { type: 'json' }
import { GUIDE_INSTRUCTIONS } from '../src/onboarding.mjs'

test('message returns the Japanese source text, fills named values and refuses an unknown key', () => {
  assert.equal(message('auth.harnessInvalid'), 'AIの種類を選んでください。')
  assert.equal(message('auth.loginUnsupported.2nd'), 'このサーバーのAitermは、2つ目のアカウントのログインに対応していません。BellTeamを更新してください。')
  assert.equal(message('onboarding.guideSection', { instructions: 'X' }), '\n# 初期設定の案内\n\nX\n')
  assert.equal(GUIDE_INSTRUCTIONS, catalog['onboarding.guideInstructions'])
  assert.throws(() => message('no.such.key'), /MESSAGE_KEY_UNKNOWN/u)
})

test('every catalog key is used by the onboarding or harness-auth source, and no user text stays in code', () => {
  const code = ['onboarding.mjs', 'harness-auth.mjs', 'usage/http-api.mjs'].map(name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')).join('\n')
  for (const key of Object.keys(catalog))
    assert.ok(code.includes(`'${key}'`) || key.startsWith('auth.loginUnsupported.') && code.includes('auth.loginUnsupported.'), `unused catalog key ${key}`)
  const literals = ['onboarding.mjs', 'harness-auth.mjs'].map(name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')).join('\n').split('\n').filter(line => !/^\s*\/\//u.test(line)).join('\n').match(/'[^'\n]*[\u3040-\u30ff\u4e00-\u9fff][^'\n]*'/gu)
  assert.equal(literals, null)
})

const holes = text => (text.match(/\{\w+\}/gu) ?? []).sort().join()

test('every locale of config/i18n-locales.json has the same keys, in order, with the same placeholders and no Japanese left', () => {
  const ids = locales.locales.map(({ id }) => id)
  assert.equal(ids.length, 43)
  assert.deepEqual([...catalogs.keys()].sort(), [...ids].sort(), 'one catalog file per locale and no extra file')
  for (const id of ids) {
    const value = catalogs.get(id)
    assert.deepEqual(Object.keys(value), Object.keys(catalog), `${id}: keys`)
    for (const [key, text] of Object.entries(value)) {
      assert.ok(typeof text === 'string' && text.trim(), `${id} ${key}: empty`)
      assert.equal(holes(text), holes(catalog[key]), `${id} ${key}: placeholders`)
      if (id !== 'ja') assert.doesNotMatch(text, id.startsWith('zh') ? /[\u3040-\u30ff]/u : /[\u3040-\u30ff\u4e00-\u9fff]/u, `${id} ${key}: Japanese left`)
    }
    // the multi-line guide keeps its line count so the numbered list survives
    assert.equal(value['onboarding.guideInstructions'].split('\n').length, catalog['onboarding.guideInstructions'].split('\n').length, `${id}: guide lines`)
  }
})

test('resolveLocale picks the best listed language, maps regional tags, and falls back to ja', () => {
  const cases = [['fr-CA', 'fr-CA'], ['fr-BE', 'fr'], ['en-GB', 'en'], ['zh-CN', 'zh-Hans'], ['zh-Hant-TW', 'zh-Hant'], ['zh-HK', 'zh-Hant'], ['es-MX', 'es-419'], ['es-ES', 'es'],
    ['pt', 'pt-BR'], ['pt-PT', 'pt-PT'], ['no', 'nb'], ['nn-NO', 'nb'], ['de_DE', 'de'], ['DE', 'de'], ['ar', 'ja'], ['xx', 'ja'], ['', 'ja'], [undefined, 'ja'], [42, 'ja'],
    ['xx, fr;q=0.8, de;q=0.9', 'de'], ['en;q=0, fr', 'fr'], ['*', 'ja'], ['ja-JP,en;q=0.5', 'ja']]
  for (const [input, expected] of cases) assert.equal(resolveLocale(input), expected, String(input))
})

test('message answers in the caller locale, keeps placeholders, and falls back to ja for an unknown locale', () => {
  assert.equal(message('auth.harnessInvalid', {}, 'xx'), catalog['auth.harnessInvalid'])
  assert.equal(message('auth.harnessInvalid'), catalog['auth.harnessInvalid'])
  assert.notEqual(message('auth.harnessInvalid', {}, 'en'), catalog['auth.harnessInvalid'])
  const filled = message('onboarding.guideSection', { instructions: 'X' }, 'de')
  assert.ok(filled.includes('X') && !filled.includes('{instructions}'))
  assert.notEqual(message('auth.loginUnsupported.1st', {}, 'fr'), message('auth.loginUnsupported.2nd', {}, 'fr'))
})

// The app's Accept-Language reaches the setup/auth HTTP answers: catalog texts (success bodies, typed errors by code) come back in that locale.

async function call(api, path, language, method = 'GET') {
  const req = Object.assign(Readable.from([Buffer.from('{}')]), { method, headers: { 'content-type': 'application/json', ...(language ? { 'accept-language': language } : {}) } })
  const res = { writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.raw = body; this.body = JSON.parse(body) } }
  try { await api(req, res, new URL(path, 'http://fixture.local')) } catch (error) { await respondHttpError(req, res, error) }
  return res
}

test('setup and harness-auth answers follow Accept-Language; ja, no header, other routes and unknown texts stay as they are', async () => {
  const typed = (code, status) => Object.assign(new Error(code), { code, status })
  const onboarding = { status: async () => ({ phase: 'authenticate', auth: { message: catalog['auth.status.blocked'] }, note: 'Aiterm text' }), select: async () => { throw typed('SETUP_HARNESS_INVALID', 400) } }
  const harnessAuth = { list: () => ({ harnesses: [] }), status: async () => { throw typed('HARNESS_AUTH_HARNESS_INVALID', 400) } }
  const api = createUsageApi({ onboarding, harnessAuth, captureUsageContext: () => ({ kind: 'owner', botId: null }) })
  const de = await call(api, '/api/setup', 'de-DE,de;q=0.9,en;q=0.5')
  assert.equal(de.body.auth.message, message('auth.status.blocked', {}, 'de'))
  assert.equal(de.body.note, 'Aiterm text')
  assert.equal(de.headers['content-length'], Buffer.byteLength(de.raw), 'the length follows the translated body')
  for (const language of [undefined, 'ja', 'xx-YY'])
    assert.equal((await call(api, '/api/setup', language)).body.auth.message, catalog['auth.status.blocked'], String(language))
  const refused = await call(api, '/api/setup/harness', 'fr', 'POST')
  assert.deepEqual([refused.status, refused.body.error, refused.body.message], [400, 'SETUP_HARNESS_INVALID', message('onboarding.harnessInvalid', {}, 'fr')])
  const auth = await call(api, '/api/harness-auth/codex', 'ko')
  assert.equal(auth.body.message, message('auth.harnessInvalid', {}, 'ko'))
  assert.equal(errorText(typed('SETUP_AUTH_REQUIRED', 409), 'fr'), message('onboarding.authRequired', {}, 'fr'))
  assert.equal(errorText(Object.assign(new Error('Aiterm says no'), { code: 'SETUP_AUTH_REQUIRED' }), 'fr'), undefined, 'a dynamic Aiterm message is never replaced')
  assert.equal(errorText(typed('UNKNOWN_CODE', 500), 'fr'), undefined)
  assert.equal(localizeJsonText('{"a":"x"}', 'fr'), '{"a":"x"}')
})
