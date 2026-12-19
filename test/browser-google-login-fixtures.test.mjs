import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { createGoogleLogin, STATE_EXPR } from '../src/browser/google-login.mjs'
import { domGlobals } from './fixtures/browser/replay-dom.mjs'
import { DOM_STRUCTURE_EXPR, sanitize } from './fixtures/browser/extract-dom-structure.mjs'

const DIR = new URL('./fixtures/browser/', import.meta.url)
const load = name => JSON.parse(readFileSync(new URL(name, DIR), 'utf8'))
const SECRET = { username: 'owner@example.test', password: 'pw-SECRET-1', totpCode: null }
const readState = fixture => new Function('document', 'location', 'window', 'return ' + STATE_EXPR)(...domGlobals(fixture)) // the production expression, not a copy

test('gl-fixture-pwd-passkey: the real /challenge/pwd structure reads as a visible password field, hidden email and captcha ignored', () => {
  const s = readState(load('google-pwd-passkey.json'))
  assert.deepEqual([s.password, s.email, s.captcha, s.invalid, s.anotherWay, s.ready], [true, false, false, false, true, true])
})

test('gl-fixture-identifier-text: the identifier page whose field is type="text" name="identifier" reads as a visible email field; hidden password and ca inputs are ignored', () => {
  const s = readState(load('google-identifier-text.json'))
  assert.deepEqual([s.email, s.password, s.captcha, s.ready], [true, false, false, true])
})

test('gl-fixture-chooser-signed-out: today\'s chooser (data-identifier on DIV[role=link], "Signed out" rows) reads as a chooser with another-account offered', () => {
  const c = readState(load('google-chooser-signed-out.json'))
  assert.deepEqual([c.chooser, c.anotherAccount, c.email, c.password, c.captcha], [['user@example.test'], true, false, false, false])
})

test('gl-fixture-pwd-invalid: aria-invalid on the password input fails at step_field through the real expression, typed once', async () => {
  const pages = [load('google-pwd-passkey.json'), load('google-pwd-invalid.json')] // the error appears after Enter
  let at = 0
  const typed = [], stages = []
  const cdp = { send: async (method, params = {}) => {
    if (method === 'Input.insertText') typed.push(params.text)
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') at = 1
    if (method !== 'Runtime.evaluate') return {}
    if (params.expression === STATE_EXPR) return { result: { value: readState(pages[at]) } }
    return { result: { value: true } } // focus
  } }
  const login = createGoogleLogin({ googleAutoLogin: async () => ({ ok: true, ...SECRET }), sleep: async () => {}, settleMs: 1000, pollMs: 250, onFail: s => stages.push(s) })
  assert.deepEqual(await login({ cdp }), { ok: false, reason: 'failed' })
  assert.deepEqual(typed, [SECRET.password])
  assert.deepEqual(stages, ['step_field'])
})

test('gl-fixture-pwd-loading-stale-chooser: a pwd page whose field is not rendered yet but still shows the clicked chooser rows waits instead of picking the chooser a second time', async () => {
  const pages = [load('google-chooser-signed-out.json'), load('google-pwd-loading-stale-chooser.json'), load('google-pwd-passkey.json'), load('google-pwd-invalid.json')]
  let at = 0, reads = 0
  const typed = [], stages = [], clicks = []
  const cdp = { send: async (method, params = {}) => {
    if (method === 'Input.insertText') typed.push(params.text)
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') at = 3
    if (method !== 'Runtime.evaluate') return {}
    if (params.expression === STATE_EXPR) { if (at === 1 && ++reads > 2) at = 2; return { result: { value: readState(pages[at]) } } } // the stale rows stay for two polls
    if (params.expression.includes('[data-identifier]')) { clicks.push(params.expression); at = 1 }
    return { result: { value: true } }
  } }
  const login = createGoogleLogin({ googleAutoLogin: async () => ({ ok: true, ...SECRET, username: 'user@example.test' }), sleep: async () => {}, settleMs: 2000, pollMs: 250, onFail: s => stages.push(s) })
  await login({ cdp })
  assert.equal(readState(pages[1]).chooser.length, 1) // the stale rows are really read
  assert.equal(clicks.length, 1) // the chooser is clicked once, not again on the loading pwd page
  assert.deepEqual(typed, [SECRET.password])
  assert.deepEqual(stages, ['step_field']) // the invalid page ends it, never step_chooser
})

test('gl-fixture-chooser-selection: the account chooser and the challenge list read through the real expression', () => {
  const c = readState(load('google-chooser.json'))
  assert.deepEqual([c.chooser, c.anotherAccount], [['user@example.test'], true])
  assert.deepEqual(readState(load('google-selection.json')).options, ['1', '6'])
})

test('gl-fixture-sanitize: the extractor rewrites identifiers, URLs and labels deterministically and refuses a leftover e-mail', () => {
  assert.ok(DOM_STRUCTURE_EXPR.includes('getBoundingClientRect') && DOM_STRUCTURE_EXPR.includes('offsetParent'))
  const leaf = (attrs, text) => ({ tag: 'a', attrs, clientRectsCount: 1, rect: [1, 1], visibility: 'visible', offsetParent: true, ...(text ? { text } : {}), children: [] })
  const raw = { path: '/app/0123456789abcdef?x=1', readyState: 'complete', top: true, root: { ...leaf({}), tag: 'body', children: [
    leaf({ 'data-identifier': 'real.person@gmail.com', 'aria-label': 'Account real.person@gmail.com', href: 'https://accounts.google.com/ServiceLogin?continue=https://a.test/&token=SECRETTOKEN#frag' }, 'Next'),
    leaf({ src: 'https://gemini.google.com/app/0123456789abcdef', title: 'my private title', id: 'chat-0123456789abcdef0123456789' }, 'Real person'),
    leaf({ href: 'https://evil.example/path?sid=1' }, 'Always allow')] } }
  const out = sanitize(raw)
  const [a, b, c] = out.root.children
  assert.equal(out.path, '/app/:id')
  assert.deepEqual([a.attrs['data-identifier'], a.attrs['aria-label'], a.attrs.href, a.text], ['user@example.test', '[label]', 'https://accounts.google.com/ServiceLogin', 'Next'])
  assert.deepEqual([b.attrs.src, b.attrs.title, b.attrs.id, b.text], ['https://gemini.google.com/app/:id', '[label]', ':id', '[label]'])
  assert.deepEqual([c.attrs.href, c.text], ['https://external.example.test/path', 'Always allow'])
  assert.throws(() => sanitize({ ...raw, root: { ...leaf({ name: 'a@b.com' }), tag: 'body' } }), /e-mail/u)
})

test('gl-fixture-pii: every committed browser fixture holds only example.test e-mails, allowlisted labels and token-free URLs', () => {
  const files = readdirSync(DIR).filter(f => f.endsWith('.json'))
  assert.ok(files.length >= 4)
  for (const f of files) {
    const text = readFileSync(new URL(f, DIR), 'utf8')
    for (const e of text.match(/[^\s"@]*@[^\s"]*/gu) ?? []) assert.match(e, /^[^\s@]+@example\.test$/u, f + ': e-mail outside example.test')
    assert.ok(!/\/app\/[a-f0-9]{10,}|[?&#](token|sid|key|continue)=|[A-Za-z0-9_-]{24,}/u.test(text), f + ': token-like value')
    for (const u of text.match(/https?:\/\/[^"]+/gu) ?? []) assert.match(u, /^https:\/\/([a-z0-9.-]+\.)?(google\.com|gstatic\.com|example\.test)(\/[^?#]*)?$/u, f + ': url ' + u)
    assert.deepEqual(sanitize(JSON.parse(text)), JSON.parse(text), f + ' is not a fixed point of sanitize') // already scrubbed
  }
})
