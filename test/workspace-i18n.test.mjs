import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { CATALOGS, DEFAULT_LOCALE, catalogFor, format, resolveLocale } from '../src/workspace/i18n.mjs'
import { JA } from '../src/workspace/i18n-ja.mjs'
import { renderWorkspacePanelHtml } from '../src/workspace/panel-html.mjs'
import { WORKSPACE_PANEL_JS } from '../src/workspace/panel-client.mjs'

const FILES = ['panel-html.mjs', 'panel-client.mjs']
const source = name => readFile(new URL('../src/workspace/' + name, import.meta.url), 'utf8')
const JAPANESE = /[\u3040-\u30ff\u3400-\u9fff\uff00-\uffef\u3000-\u303f]/

test('resolveLocale: ja is the only catalog now, so everything falls back to ja', () => {
  assert.equal(DEFAULT_LOCALE, 'ja')
  for (const header of ['ja', 'ja-JP', 'JA-jp', 'en-US', 'en-US,en;q=0.9', '', undefined, null, ';;;,', 'xx;q=abc', '*', 'ja;q=0, en;q=1']) assert.equal(resolveLocale(header), 'ja', String(header))
})

test('resolveLocale with a fake catalog: exact tag, primary subtag, q-values, q=0', () => {
  const cats = { ja: {}, en: {}, 'pt-BR': {} }
  assert.equal(resolveLocale('en-US', cats), 'en')
  assert.equal(resolveLocale('pt-br', cats), 'pt-BR')
  assert.equal(resolveLocale('pt-PT', cats), 'ja') // pt-PT has no primary-subtag match (only pt-BR is registered)
  assert.equal(resolveLocale('fr;q=0.9, en;q=0.8, ja;q=0.7', cats), 'en')
  assert.equal(resolveLocale('ja;q=0.5, en;q=0.9', cats), 'en')
  assert.equal(resolveLocale('en;q=0, ja', cats), 'ja')
})

test('catalogFor falls back to ja per key and format fills {name}', () => {
  assert.deepEqual(catalogFor('ja'), JA)
  assert.deepEqual(catalogFor('xx'), JA)
  const cats = { ja: JA, en: { 'toast.saved': 'Saved' } }
  const en = catalogFor('en', cats)
  assert.equal(en['toast.saved'], 'Saved'); assert.equal(en['toast.conflict'], JA['toast.conflict'])
  assert.equal(format('a {n} b {n} {x}', { n: 2 }), 'a 2 b 2 {x}')
  assert.equal(format('{n}'), '{n}')
  assert.deepEqual(Object.keys(CATALOGS), ['ja'])
})

test('render: Accept-Language does not change the (ja-only) HTML; lang attr and catalog are embedded', () => {
  const ja = renderWorkspacePanelHtml({ initialBotId: 'b', acceptLanguage: 'ja' })
  assert.equal(renderWorkspacePanelHtml({ initialBotId: 'b', acceptLanguage: 'en-US' }), ja)
  assert.equal(renderWorkspacePanelHtml({ initialBotId: 'b' }), ja)
  assert.match(ja, /<html lang="ja">/)
  const attr = /<body data-boot='[^']*' data-i18n='([^']*)'>/.exec(ja)
  assert.ok(attr, 'data-i18n sits in a single-quoted attribute with no stray quote')
  assert.deepEqual(JSON.parse(attr[1]), JA)
  assert.match(ja, /<button id="saveFileBtn" class="primary">保存<\/button>/)
  assert.match(ja, /<span id="dockTitle">変更ファイル \(0\)<\/span>/)
})

test('panel i18n: the client t() fills placeholders from the embedded catalog', () => {
  const body = { dataset: { boot: '{}', i18n: JSON.stringify(JA) } }
  const t = new Function('document', WORKSPACE_PANEL_JS.split('const state = {')[0] + '; return t')({ body })
  assert.equal(t('dock.title', { n: 3 }), '変更ファイル (3)')
  assert.equal(t('no.such.key'), 'no.such.key')
  assert.equal(t('toast.saveFailed', { message: 'x' }), '保存失敗: x')
})

test('GUARD: no Japanese outside comments in panel-html.mjs / panel-client.mjs', async () => {
  for (const name of FILES) {
    const code = (await source(name)).replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(line => line.replace(/(^|\s)\/\/.*$/, '$1')).join('\n')
    const hit = code.split('\n').find(line => JAPANESE.test(line))
    assert.equal(hit, undefined, name + ' has Japanese: ' + hit)
  }
})

test('every t(key) used by the panel exists in JA, and every JA key is used', async () => {
  const used = new Set()
  for (const name of FILES) for (const m of (await source(name)).matchAll(/\bt\('([^']+)'/g)) used.add(m[1])
  assert.deepEqual([...used].filter(k => !(k in JA)), [], 'missing keys')
  assert.deepEqual(Object.keys(JA).filter(k => !used.has(k)), [], 'dead keys')
})

test('WORKSPACE_PANEL_JS still compiles', () => {
  assert.doesNotThrow(() => new Function(WORKSPACE_PANEL_JS))
})
