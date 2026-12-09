import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { catalogs, message, localizeValue } from '../src/terminals/messages.mjs'
import { createTerminalsApi } from '../src/http-terminals-api.mjs'

const JAPANESE = /[\u3040-\u30ff\u4e00-\u9fff]/u
// Chinese is written in Han characters, so for zh-* only kana proves the text is not Japanese.
const notJapanese = (id, text) => !(id.startsWith('zh') ? /[\u3040-\u30ff]/u : JAPANESE).test(text)
const locales = JSON.parse(readFileSync(new URL('../config/i18n-locales.json', import.meta.url), 'utf8')).locales.map(locale => locale.id)
const placeholders = text => [...text.matchAll(/\{(\w+)\}/gu)].map(match => match[1]).sort().join()
const sample = { os: 'Mac', host: 'h.local', id: 'owner-mac', code: 'X_1', cli: 'Codex CLI', step: 'step, ', kind: 'SSH' }

test('every locale of config/i18n-locales.json has a terminals catalog with the same keys and values; only ja holds Japanese', () => {
  const ja = catalogs.get('ja')
  for (const id of locales) {
    const catalog = catalogs.get(id)
    assert.ok(catalog, `terminals catalog for ${id}`)
    assert.deepEqual(Object.keys(catalog), Object.keys(ja), id)
    for (const [key, text] of Object.entries(catalog)) {
      assert.equal(placeholders(text), placeholders(ja[key]), `${id} ${key} placeholders`)
      if (id !== 'ja') assert.ok(notJapanese(id, text), `${id} ${key} has Japanese`)
    }
  }
})

test('no user-facing Japanese is hardcoded in the terminals code (comments aside)', () => {
  for (const path of ['../src/terminals/connection.mjs', '../src/terminals/core.mjs', '../src/http-terminals-api.mjs'])
    for (const line of readFileSync(new URL(path, import.meta.url), 'utf8').split('\n'))
      assert.equal(JAPANESE.test(line.replace(/\/\/.*$/u, '')), false, `${path}: ${line.trim()}`)
})

test('every Japanese text localizes in every locale with zero Japanese left (en and the other 41)', () => {
  const ja = catalogs.get('ja')
  for (const id of locales.filter(id => id !== 'ja')) for (const key of Object.keys(ja)) {
    assert.ok(notJapanese(id, message(key, sample, id)), `${id} ${key} direct`) // secret labels are made in the locale at request time, not matched afterwards
    if (key.startsWith('secret.')) continue
    const source = message(key, sample)
    const out = localizeValue({ action: source }, id).action
    assert.ok(notJapanese(id, out), `${id} ${key}: ${out}`)
  }
  assert.equal(localizeValue({ action: message('conn.refused', { step: message('remoteLogin.macos') }) }, 'en-US,en;q=0.9').action, catalogs.get('en')['conn.refused'].replace('{step}', catalogs.get('en')['remoteLogin.macos']))
  assert.deepEqual(localizeValue({ action: message('folder.notDirectory') }, undefined), { action: message('folder.notDirectory') }, 'no Accept-Language stays Japanese (the source, what AIs read)')
})

test('terminals HTTP answers and thrown actions follow Accept-Language: en returns zero Japanese', async () => {
  const result = { terminalId: 'a', reachable: false, action: message('conn.unreachable', { os: 'Mac' }) }
  const core = { reachability: { check: async () => result }, keys: { authorize: async (id, locale) => { throw Object.assign(new Error('HOST_TRUST_MISSING'), { action: message('core.confirmFirst', { os: 'Mac' }) }) } } }
  const handler = createTerminalsApi({ terminals: () => core, internal: false })
  const call = async (path, headers) => {
    const out = {}
    const response = { writeHead: (status) => { out.status = status }, end: body => { out.body = body } }
    try { await handler({ method: 'POST', headers, async *[Symbol.asyncIterator]() {} }, response, new URL(path, 'http://x')) } catch (error) { out.error = error }
    return out
  }
  const ok = await call('/api/terminals/a/check', { 'accept-language': 'en' })
  assert.equal(JAPANESE.test(ok.body), false); assert.match(ok.body, /Mac is awake/u)
  assert.equal(JAPANESE.test((await call('/api/terminals/a/check', { 'accept-language': 'ko-KR' })).body), false)
  assert.equal(JAPANESE.test((await call('/api/terminals/a/check', {})).body), true, 'no header = Japanese source')
  const refused = await call('/api/terminals/a/keys/ssh/authorize', { 'accept-language': 'en' })
  assert.equal(JAPANESE.test(refused.error.action), false); assert.match(refused.error.action, /Confirm this Mac first/u)
})
