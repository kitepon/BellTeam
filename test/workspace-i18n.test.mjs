import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { CATALOGS, DEFAULT_LOCALE, LOCALE_ALIASES, catalogFor, format, resolveLocale } from '../src/workspace/i18n.mjs'
import { JA } from '../src/workspace/i18n-ja.mjs'
import { renderWorkspacePanelHtml } from '../src/workspace/panel-html.mjs'
import { WORKSPACE_PANEL_JS } from '../src/workspace/panel-client.mjs'

const FILES = ['panel-html.mjs', 'panel-client.mjs']
const source = name => readFile(new URL('../src/workspace/' + name, import.meta.url), 'utf8')
const JAPANESE = /[\u3040-\u30ff\u3400-\u9fff\uff00-\uffef\u3000-\u303f]/

test('resolveLocale: real catalogs, aliases, and fallback to ja', () => {
  assert.equal(DEFAULT_LOCALE, 'ja')
  for (const header of ['ja', 'ja-JP', 'JA-jp', '', undefined, null, ';;;,', 'xx;q=abc', '*', 'ja;q=0, xx;q=1', 'ar-SA', 'he', 'fa-IR', 'ur-PK']) assert.equal(resolveLocale(header), 'ja', String(header))
  const cases = { 'en-US': 'en', 'en-US,en;q=0.9': 'en', 'zh-CN': 'zh-Hans', 'zh-SG': 'zh-Hans', 'zh': 'zh-Hans', 'zh-Hant-TW': 'zh-Hant', 'zh-TW': 'zh-Hant', 'zh-HK': 'zh-Hant', 'pt-PT': 'pt-PT', 'pt-BR': 'pt-BR', pt: 'pt-BR', no: 'nb', 'nb-NO': 'nb', 'es-MX': 'es-419', 'es-ES': 'es', 'fr-CA': 'fr-CA', 'fr-FR': 'fr', 'de-AT': 'de', 'bn-BD': 'bn', 'ar;q=0.9, ko;q=0.8': 'ko' }
  for (const [header, want] of Object.entries(cases)) assert.equal(resolveLocale(header), want, header)
})

test('every store/OS code of config/i18n-locales.json resolves to its web id', async () => {
  const cfg = JSON.parse(await readFile(new URL('../config/i18n-locales.json', import.meta.url), 'utf8'))
  for (const l of cfg.locales) for (const code of [l.web, ...l.asc, ...l.play]) assert.equal(resolveLocale(code), l.web, code)
  for (const target of Object.values(LOCALE_ALIASES)) assert.ok(target in CATALOGS, target)
})

test('100% key and placeholder parity: one catalog per locale of config/i18n-locales.json, no RTL', async () => {
  const cfg = JSON.parse(await readFile(new URL('../config/i18n-locales.json', import.meta.url), 'utf8'))
  assert.deepEqual(Object.keys(CATALOGS).sort(), cfg.locales.map(l => l.web).sort())
  assert.equal(Object.keys(CATALOGS).length, 43)
  const holders = str => (str.match(/\{\w+\}/g) ?? []).sort().join()
  for (const [locale, catalog] of Object.entries(CATALOGS)) {
    assert.deepEqual(Object.keys(catalog), Object.keys(JA), locale + ' keys')
    for (const [key, value] of Object.entries(catalog)) {
      assert.equal(typeof value, 'string', locale + ' ' + key)
      assert.ok(value.trim(), locale + ' ' + key + ' is empty')
      assert.equal(holders(value), holders(JA[key]), locale + ' ' + key + ' placeholders')
    }
    if (locale !== 'ja') assert.ok(!JAPANESE.test(Object.values(catalog).join('')) || locale.startsWith('zh'), locale + ' still has Japanese')
  }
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
})

test('render: ja HTML is the default; Accept-Language picks a catalog, lang attr and data-i18n follow', () => {
  const ja = renderWorkspacePanelHtml({ initialBotId: 'b', acceptLanguage: 'ja' })
  assert.equal(renderWorkspacePanelHtml({ initialBotId: 'b', acceptLanguage: 'xx-YY' }), ja)
  assert.equal(renderWorkspacePanelHtml({ initialBotId: 'b' }), ja)
  assert.match(ja, /<html lang="ja">/)
  const attr = /<body data-boot='[^']*' data-i18n='([^']*)'>/.exec(ja)
  assert.ok(attr, 'data-i18n sits in a single-quoted attribute with no stray quote')
  assert.deepEqual(JSON.parse(attr[1]), JA)
  assert.match(ja, /<button id="saveFileBtn" class="primary">保存<\/button>/)
  assert.match(ja, /<span id="dockTitle">変更ファイル \(0\)<\/span>/)
  for (const locale of Object.keys(CATALOGS).filter(l => l !== 'ja')) {
    const html = renderWorkspacePanelHtml({ initialBotId: 'b', acceptLanguage: locale })
    assert.match(html, new RegExp('<html lang="' + locale + '">'), locale)
    const m = /data-i18n='([^']*)'/.exec(html)
    assert.ok(m, locale); assert.deepEqual(JSON.parse(m[1]), catalogFor(locale), locale)
    assert.equal(html.replace(/ lang="[^"]*"/, '').replace(/data-i18n='[^']*'/, '').replace(/>[^<]+</g, '><').replace(/ (title|placeholder|aria-label)="[^"]*"/g, ''), ja.replace(/ lang="[^"]*"/, '').replace(/data-i18n='[^']*'/, '').replace(/>[^<]+</g, '><').replace(/ (title|placeholder|aria-label)="[^"]*"/g, ''), locale + ' markup differs from ja beyond text (layout must not change)')
  }
})

test('panel i18n: the client t() fills placeholders from the embedded catalog', () => {
  const body = { dataset: { boot: '{}', i18n: JSON.stringify(JA) } }
  const t = new Function('document', WORKSPACE_PANEL_JS.split('const state = {')[0].replace(/^import .*$/gmu, '') + '; return t')({ body })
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
  assert.doesNotThrow(() => new Function(WORKSPACE_PANEL_JS.replace(/^import .*$/gmu, ''))) // a module script
})
