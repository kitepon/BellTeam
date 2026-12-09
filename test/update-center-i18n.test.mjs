import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createControlApi } from '../src/http-application-api.mjs'
import { respondHttpError } from '../src/http-errors.mjs'
import { componentStatus, createUpdateCenter } from '../src/update-center.mjs'
import { updateExamples, updateModuleExamples, updateComponents } from '../src/update-center-contract.mjs'
import { localizeUpdateJson, localizeUpdateText, updateCatalogs } from '../src/update-center-messages.mjs'
import { createMessageEvents } from '../src/http-events.mjs'
import { EventEmitter } from 'node:events'
import locales from '../config/i18n-locales.json' with { type: 'json' }

const ids = locales.locales.map(locale => locale.id)
const ja = updateCatalogs.get('ja')
const KANA = /[\u3040-\u30ff]/u, JAPANESE = /[\u3040-\u30ff\u3400-\u9fff]/u
// Chinese is written with Han characters, so for zh only kana proves "no Japanese".
const japaneseIn = (id, text) => (id.startsWith('zh') ? KANA : JAPANESE).test(text)
const holes = text => (text.match(/\{\w+\}/gu) ?? []).sort().join()

test('every locale of config/i18n-locales.json has exactly the ja key set, the same placeholders and no Japanese', () => {
  assert.deepEqual([...updateCatalogs.keys()].sort(), [...ids].sort())
  for (const id of ids) {
    const catalog = updateCatalogs.get(id)
    assert.deepEqual(Object.keys(catalog), Object.keys(ja), id)
    for (const [key, text] of Object.entries(catalog)) {
      assert.equal(typeof text, 'string', `${id} ${key}`)
      assert.equal(holes(text), holes(ja[key]), `${id} ${key}`)
      if (id !== 'ja') assert.ok(!japaneseIn(id, text), `${id} ${key} keeps Japanese`)
      if (key.startsWith('cause.')) assert.ok(!/[.。]$/u.test(text), `${id} ${key} must not end with a period`)
    }
  }
  const english = ['en'], translated = ids.filter(id => id !== 'ja' && !id.startsWith('en'))
  for (const id of translated.filter(id => !english.includes(id) && !/^(es-419|fr-CA|pt-PT)$/u.test(id)))
    assert.ok(Object.keys(ja).filter(key => !/^component\.(lattice)/u.test(key)).some(key => updateCatalogs.get(id)[key] !== updateCatalogs.get('en')[key]), `${id} is English`)
})

test('every catalog text comes back as its locale text, templates carry their values, and a ja or absent header changes nothing', () => {
  for (const id of ids) for (const [key, text] of Object.entries(ja)) {
    const values = { version: 'abc1234', when: '12/9 08:40', state: ja['job.queued'], cause: ja['cause.busy'] }
    const filled = text.replace(/\{(\w+)\}/gu, (whole, name) => values[name])
    const expected = updateCatalogs.get(id)[key].replace(/\{(\w+)\}/gu, (whole, name) => name === 'state' ? updateCatalogs.get(id)['job.queued'] : name === 'cause' ? updateCatalogs.get(id)['cause.busy']
      : name === 'when' && id !== 'ja' ? localizeUpdateText('12/9 08:40 の更新は完了しました。', id).split(/ ?\p{L}.*$/u)[0] : values[name])
    if (key === 'status.failed' || key === 'status.succeeded' || key === 'status.running') continue // dates are checked below
    assert.equal(localizeUpdateText(filled, id), id === 'ja' ? filled : expected, `${id} ${key}`)
  }
  const body = JSON.stringify({ a: ja['impact.pause'], b: ['x', ja['status.stopped']] })
  assert.equal(localizeUpdateJson(body, undefined), body)
  assert.equal(localizeUpdateJson(body, 'ja'), body)
  assert.equal(localizeUpdateJson(body, 'xx-unknown'), body)
  assert.deepEqual(localizeUpdateJson({ a: ja['impact.pause'], n: 1, s: 'keep' }, 'en'), { a: updateCatalogs.get('en')['impact.pause'], n: 1, s: 'keep' })
})

test('the JST date in a status line is formatted for the caller locale and a failure cause is localized inside its sentence', () => {
  const sentence = ja['status.failed'].replace('{when}', '12/9 08:40').replace('{cause}', ja['cause.parentInterrupted'])
  const en = localizeUpdateText(sentence, 'en'), de = localizeUpdateText(sentence, 'de')
  assert.ok(!JAPANESE.test(en), en)
  assert.ok(en.includes(updateCatalogs.get('en')['cause.parentInterrupted']), en)
  assert.ok(/12\/9/u.test(en) && /08:40/u.test(en), en)
  assert.ok(/9\.12\./u.test(de) && /08:40/u.test(de), de)
  const line = [ja['status.release.version'].replace('{version}', 'abc1234'), ja['status.upToDate'], sentence, ja['status.stopped']].join('')
  assert.equal(localizeUpdateText(line, 'en').split('. ').length, 4)
  assert.ok(!/[。.] /u.test(localizeUpdateText(line, 'zh-Hans')))
})

function component(patch = {}) {
  return { id: 'memory', name: 'x', description: 'x', current: { version: 'a'.repeat(40), sourceCommit: 'a'.repeat(40), digest: null, origin: 'builtin' }, published: null, publication: null,
    changes: [], comparison: { state: 'unavailable', reason: 'PUBLISHED_RELEASE_UNAVAILABLE' }, capability: { supported: false, reason: 'MODULE_NOT_INDEPENDENT' }, availability: { available: true, reason: null }, ...patch }
}
const job = (state, code, id = 'memory') => ({ jobId: 'j', kind: 'module', state, target: { moduleId: id }, updatedAtNs: String(1_796_800_000_000_000_000n), reason: code ? { code } : null })

test('every status line branch of componentStatus has no Japanese in en and differs in fr, de and zh-Hans', () => {
  const published = { version: 'b'.repeat(40), sourceCommit: 'b'.repeat(40), digest: null, origin: 'published' }
  const rows = []
  for (const current of [null, component().current, { ...component().current, origin: 'release', sourceCommit: null, version: 'c'.repeat(64) }, { ...component().current, sourceCommit: null, version: 'builtin' }])
    for (const comparison of [{ state: 'unavailable', reason: null }, { state: 'update_available', reason: null }, { state: 'up_to_date', reason: null }, { state: 'incompatible', reason: null }, { state: 'unavailable', reason: 'UPDATE_CONVERGE' }])
      for (const id of ['memory', 'container'])
        for (const available of [true, false, null])
          for (const jobs of [[], ...['queued', 'downloading', 'verifying', 'swapping', 'ready'].map(state => [job(state, null, id)]),
            ...['UPDATE_PARENT_INTERRUPTED', 'EXECUTION_BUSY', 'MODULE_EXCHANGE_BUSY', 'BOT_UPDATE_HOLD', 'HOST_UPDATE_INSTALL_FAILED', 'DIAGNOSTIC_INVALID', 'HOST_UPDATE_AITERM_STATE_FAILED', 'SOMETHING_ELSE'].map(code => [job('failed', code, id)])])
            rows.push(componentStatus(component({ id, current, published: comparison.state === 'unavailable' ? null : published, comparison, availability: { available, reason: null } }), jobs))
  const lines = new Set(rows.map(row => row.line))
  assert.ok(lines.size > 150, String(lines.size))
  for (const row of rows) {
    const en = localizeUpdateJson(row, 'en')
    assert.ok(!JAPANESE.test(JSON.stringify(en)), en.line)
    for (const id of ['fr', 'de', 'zh-Hans']) {
      const other = localizeUpdateJson(row, id)
      assert.notEqual(other.line, row.line); assert.ok(!KANA.test(JSON.stringify(other)), other.line)
      if (id !== 'zh-Hans') assert.ok(!JAPANESE.test(JSON.stringify(other)), other.line)
    }
    assert.equal(localizeUpdateJson(row, 'ja'), row)
  }
  assert.ok(rows.some(row => row.action))
})

const fakeRequest = (method, path, language, body) => Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url: path, headers: { ...(language ? { 'accept-language': language } : {}) } })
function fakeResponse() {
  const response = { head: null, body: '', destroyed: false, writeHead(status, headers) { response.head = [status, headers] }, end(text) { response.body = text } }
  return response
}
async function call(api, method, path, language, body) {
  const response = fakeResponse()
  await api(fakeRequest(method, path, language, body), response, new URL(path, 'http://x'))
  assert.equal(response.head[1]['content-length'], Buffer.byteLength(response.body))
  return { status: response.head[0], text: response.body }
}

test('every /api/updates* JSON answer follows Accept-Language: ja and absent are unchanged, en has no Japanese, fr/de/zh-Hans differ', async () => {
  const center = createUpdateCenter({
    gateway: () => ({ versionId: 'a'.repeat(64), pid: 1 }), builtinSourceCommit: '1'.repeat(40),
    jobReader: { jobs: async () => ({ jobs: [job('failed', 'EXECUTION_BUSY', 'memory'), job('downloading', null, 'lattice'), job('ready', null, 'usage'), job('failed', 'HOST_UPDATE_INSTALL_FAILED', 'container')] }), job: async () => ({ job: job('ready') }) },
    captureRuntime: async () => ({ generation: 1, components: { 'runtime-codex': { origin: 'builtin' } } }),
  })
  const snapshot = await center.snapshot({ runtime: true })
  assert.equal(snapshot.components.length, updateComponents.length + 4)
  const { jobs } = await center.jobs({ runtime: true })
  const fake = { snapshot: async () => snapshot, jobs: async () => ({ jobs }), job: async () => ({ job: jobs[0] }), checkCatalog: async () => ({ status: 'failed', checkedAt: '2026-12-09T00:00:00Z', error: 'X' }),
    plan: async () => updateModuleExamples.interrupted.plans[0], start: async () => updateExamples.execution_failed.operation, operation: async () => updateModuleExamples.interrupted.operation,
    installReconciliation: async () => ({ state: 'x' }) }
  const api = createControlApi({ updateCenter: fake, internal: false })
  const routes = [['GET', '/api/updates?runtime=1'], ['GET', '/api/updates'], ['GET', '/api/updates/jobs'], ['GET', '/api/updates/jobs/module/j'], ['POST', '/api/updates/catalog-check'],
    ['POST', '/api/updates/plans', { scope: 'all' }], ['POST', '/api/updates/operations', {}], ['GET', '/api/updates/operations/22222222-2222-4222-8222-222222222222'], ['PUT', '/api/updates'], ['GET', '/api/updates/foreign']]
  const expected = new Map([['GET /api/updates?runtime=1', snapshot], ['GET /api/updates', snapshot]])
  let japaneseSeen = 0
  for (const [method, path, body] of routes) {
    const base = await call(api, method, path, undefined, body)
    assert.deepEqual(await call(api, method, path, 'ja-JP,ja;q=0.9', body), base)
    if (expected.has(`${method} ${path}`)) assert.equal(base.text, JSON.stringify(expected.get(`${method} ${path}`)))
    if (JAPANESE.test(base.text)) japaneseSeen++
    const en = await call(api, method, path, 'en-GB,en;q=0.8', body)
    assert.equal(en.status, base.status); assert.ok(!JAPANESE.test(en.text), `${path} en: ${en.text.match(/.{0,20}[\u3040-\u9fff]+.{0,20}/u)}`)
    if (JAPANESE.test(base.text)) for (const id of ['fr', 'de', 'zh-Hans']) {
      const other = await call(api, method, path, id, body)
      assert.notEqual(other.text, base.text); assert.ok(!KANA.test(other.text), id); if (id !== 'zh-Hans') assert.ok(!JAPANESE.test(other.text), `${path} ${id}`)
    }
  }
  assert.ok(japaneseSeen >= 5, String(japaneseSeen))
  const body = JSON.parse((await call(api, 'GET', '/api/updates?runtime=1', 'en')).text)
  assert.equal(body.components.length, 17); assert.ok(body.components.every(row => row.name && row.description && row.status.line))
  assert.ok(body.components.some(row => row.id === 'runtime-codex') && !JAPANESE.test(JSON.stringify(body)))
  assert.ok(body.components.find(row => row.id === 'memory').status.line.includes(updateCatalogs.get('en')['cause.busy']))
  assert.equal(body.components.find(row => row.id === 'memory').name, updateCatalogs.get('en')['component.memory.name'])
})

test('plans, operations and notices of the contract examples have no Japanese in en or a typed error answers in the caller locale', async () => {
  for (const value of [...Object.values(updateExamples), ...Object.values(updateModuleExamples)]) {
    assert.ok(!JAPANESE.test(JSON.stringify(localizeUpdateJson(value, 'en'))))
    assert.ok(!JAPANESE.test(JSON.stringify(localizeUpdateJson(value, 'fr'))))
  }
  const center = createUpdateCenter()
  const error = (() => { try { center.plan({ scope: 'all' }) } catch (thrown) { return thrown } })()
  for (const [language, expected] of [[undefined, ja['error.executorUnavailable']], ['en', updateCatalogs.get('en')['error.executorUnavailable']], ['de', updateCatalogs.get('de')['error.executorUnavailable']]]) {
    const response = fakeResponse()
    await respondHttpError({ method: 'POST', url: '/api/updates/plans', headers: language ? { 'accept-language': language } : {}, socket: {} }, response, error, null)
    assert.equal(response.head[0], 503); assert.equal(JSON.parse(response.body).message, expected)
  }
  const hold = Object.assign(new Error('BOT_UPDATE_HOLD'), { code: 'BOT_UPDATE_HOLD', status: 503, publicMessage: ja['error.messageHeld'] })
  const response = fakeResponse()
  await respondHttpError({ method: 'POST', url: '/api/bots/a/messages', headers: { 'accept-language': 'en' }, socket: {} }, response, hold, null)
  assert.equal(JSON.parse(response.body).message, updateCatalogs.get('en')['error.messageHeld'])
})

// A small lexer: the static text of every string/template literal of a source file (an ${expression} of a template becomes {}), comments and regexes skipped.
function literals(source) {
  const found = []
  let index = 0
  const readString = quote => {
    let text = ''
    for (index++; source[index] !== quote; index++) { if (source[index] === '\\') index++; text += source[index] }
    index++
    return text
  }
  const readTemplate = () => {
    let text = ''
    for (index++; source[index] !== '`';) {
      assert.ok(index < source.length, 'unterminated template')
      if (source[index] === '\\') { index += 2; continue }
      if (source[index] === '$' && source[index + 1] === '{') { index += 2; text += '{}'; scan('}'); continue }
      text += source[index++]
    }
    index++
    found.push(text)
    return text
  }
  function scan(close) {
    let previous = ''
    while (index < source.length) {
      const char = source[index]
      if (char === close) { index++; return }
      if (close === '}' && char === '{') { index++; scan('}'); continue }
      if (char === '/' && source[index + 1] === '/') { while (source[index] !== '\n') index++; continue }
      if (char === '/' && source[index + 1] === '*') { index = source.indexOf('*/', index) + 2; continue }
      if (char === "'" || char === '"') { found.push(readString(char)); previous = 'x'; continue }
      if (char === '`') { readTemplate(); previous = 'x'; continue }
      if (char === '/' && /[(,=:[!&|?{};]|^$/u.test(previous)) {
        for (index++; source[index] !== '/'; index++) { if (source[index] === '\\') index++; else if (source[index] === '[') while (source[index] !== ']') { if (source[index] === '\\') index++; index++ } }
        index++; previous = 'x'; continue
      }
      if (!/\s/u.test(char)) previous = char
      index++
    }
  }
  scan(null)
  return found
}

test('guard: every Japanese literal in src/update-*.mjs is a ja catalog text, so new Japanese text cannot skip the catalog', () => {
  const normalized = new Set(Object.values(ja).map(text => text.replace(/\{\w+\}/gu, '{}')))
  const files = readdirSync(new URL('../src/', import.meta.url)).filter(name => /^update-.*\.mjs$/u.test(name) && name !== 'update-center-messages.mjs' || name === 'web-gateway-update-adapter.mjs')
  let checked = 0
  for (const name of files) for (const text of (() => { try { return literals(readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')) } catch (error) { throw new Error(`${name}: ${error.message}`) } })())
    if (JAPANESE.test(text)) { checked++; assert.ok(normalized.has(text), `${name}: Japanese literal without a catalog key: ${text}`) }
  assert.ok(checked > 60, String(checked))
  // The catalog has no key that nothing uses.
  const code = files.map(name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8')).join('\n')
  for (const [key, text] of Object.entries(ja)) assert.ok(key === 'change.generic' || code.includes(text.split(/\{\w+\}/u)[0]) || /\{/u.test(text), `unused: ${text}`)
})

test('release notes (changes) with Japanese catalog text become one generic line for non-ja callers; ja, catalog texts and non-Japanese lines are kept', () => {
  const row = { id: 'memory', changes: ['検索の速度を改善します。', '表示の不具合を直しました。'] }
  assert.deepEqual(localizeUpdateJson(row, 'ja'), row)
  assert.equal(localizeUpdateJson(row, undefined), row)
  for (const id of ids.filter(id => id !== 'ja')) {
    const out = localizeUpdateJson(row, id)
    assert.deepEqual(out.changes, [updateCatalogs.get(id)['change.generic']], id)
    assert.notEqual(updateCatalogs.get(id)['change.generic'], ja['change.generic'], id)
    assert.ok(!japaneseIn(id, out.changes[0]), id)
  }
  assert.deepEqual(localizeUpdateJson({ changes: [ja['change.example']] }, 'en').changes, [updateCatalogs.get('en')['change.example']])
  assert.deepEqual(localizeUpdateJson({ changes: ['Faster search.'] }, 'de').changes, ['Faster search.'])
  assert.deepEqual(localizeUpdateJson({ changes: ['Faster search.', '速くしました。'] }, 'de').changes, [updateCatalogs.get('de')['change.generic']])
  // the same through the HTTP edge, nested in a plan or inventory
  const body = JSON.parse(localizeUpdateJson(JSON.stringify({ components: [row] }), 'en'))
  assert.ok(!JAPANESE.test(JSON.stringify(body)))
})

test('the updates SSE event is localized per subscriber from the Accept-Language of that SSE request; ja and absent are unchanged', async () => {
  const center = Object.assign(new EventEmitter(), { jobs: async () => ({ jobs: [{ ...job('failed', 'EXECUTION_BUSY'), reason: { code: 'UPDATE_PARENT_INTERRUPTED', message: ja['error.parentStopped'] } }] }),
    watch(listener) { this.on('change', listener); return () => this.off('change', listener) } })
  const events = createMessageEvents({ store: { watch: async () => () => {} }, updateCenter: center, eventKeepalive: 60000, messageEventWindow: 0 })
  const closers = []
  const subscribe = language => {
    const request = Object.assign(new EventEmitter(), { headers: language ? { 'accept-language': language } : {}, destroyed: false })
    const writes = []
    events.connect(request, { destroyed: false, writableEnded: false, writeHead() {}, write: text => writes.push(text), end() {} })
    closers.push(() => request.emit('close'))
    return writes
  }
  const [none, ja2, en, de] = [undefined, 'ja', 'en-US', 'de'].map(subscribe)
  await events.startMessageWatch()
  center.emit('change')
  await new Promise(resolve => setTimeout(resolve, 20))
  const dataOf = writes => JSON.parse(writes.find(text => text.startsWith('event: messages')).match(/data: (.+)/u)[1])
  assert.equal(dataOf(none).jobs[0].reason.message, ja['error.parentStopped'])
  assert.deepEqual(dataOf(ja2), dataOf(none))
  assert.equal(dataOf(en).jobs[0].reason.message, updateCatalogs.get('en')['error.parentStopped'])
  assert.equal(dataOf(de).jobs[0].reason.message, updateCatalogs.get('de')['error.parentStopped'])
  assert.ok(!JAPANESE.test(en.join('')))
  // an updates read error and a non-update event are written as they are
  center.jobs = async () => { throw Object.assign(new Error('x'), { code: 'UNREADABLE', reason: 'ENOENT' }) }
  events.notify({ type: 'ai-control' })
  assert.ok(en.some(text => text.includes('"type":"ai-control"')))
  events.stopWatching(); closers.forEach(close => close())
})
