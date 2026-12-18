import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createGoogleLogin } from '../src/browser/google-login.mjs'
import { domGlobals } from './fixtures/browser/replay-dom.mjs'
import { DOM_STRUCTURE_EXPR, sanitize } from './fixtures/browser/extract-dom-structure.mjs'

const load = name => JSON.parse(readFileSync(new URL('./fixtures/browser/' + name, import.meta.url), 'utf8'))
const SECRET = { username: 'owner@example.test', password: 'pw-SECRET-1', totpCode: null }

// The production STATE_EXPR, captured through the first Runtime.evaluate of a real login run.
async function stateExpr() {
  let expression
  await createGoogleLogin({ googleAutoLogin: async () => ({ ok: false }), sleep: async () => {} })({
    cdp: { send: async (m, p) => { expression ??= p.expression; return { result: { value: null } } } },
  })
  return expression
}
const readState = async fixture => new Function('document', 'location', 'window', 'return ' + await stateExpr())(...domGlobals(fixture))

test('gl-fixture-pwd-passkey: the real /challenge/pwd structure reads as a visible password field, hidden email and captcha ignored', async () => {
  const s = await readState(load('google-pwd-passkey.json'))
  assert.deepEqual([s.password, s.email, s.captcha, s.invalid, s.anotherWay, s.ready], [true, false, false, false, true, true])
})

test('gl-fixture-pwd-invalid: aria-invalid on the password input fails at step_field through the real expression, typed once', async () => {
  const pages = [load('google-pwd-passkey.json'), load('google-pwd-invalid.json')] // the error appears after Enter
  let at = 0
  const expr = await stateExpr()
  const typed = [], stages = []
  const cdp = { send: async (method, params = {}) => {
    if (method === 'Input.insertText') typed.push(params.text)
    if (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp') at = 1
    if (method !== 'Runtime.evaluate') return {}
    if (params.expression === expr) return { result: { value: new Function('document', 'location', 'window', 'return ' + expr)(...domGlobals(pages[at])) } }
    return { result: { value: true } } // focus
  } }
  const login = createGoogleLogin({ googleAutoLogin: async () => ({ ok: true, ...SECRET }), sleep: async () => {}, settleMs: 1000, pollMs: 250, onFail: s => stages.push(s) })
  assert.deepEqual(await login({ cdp }), { ok: false, reason: 'failed' })
  assert.deepEqual(typed, [SECRET.password])
  assert.deepEqual(stages, ['step_field'])
})

test('gl-fixture-sanitize: the extractor keeps structure and control labels but no e-mail, identifier value or query', () => {
  assert.ok(DOM_STRUCTURE_EXPR.includes('getBoundingClientRect'))
  const raw = { path: '/v3/signin/challenge/pwd', readyState: 'complete', top: true, root: { tag: 'body', attrs: {}, rects: 1, rect: [1, 1], children: [
    { tag: 'button', attrs: { 'aria-label': 'Account owner@example.test' }, rects: 1, rect: [1, 1], text: 'Next', children: [] },
    { tag: 'li', attrs: { 'data-identifier': 'redacted' }, rects: 1, rect: [1, 1], children: [] }] } }
  const out = JSON.stringify(sanitize({ ...raw, path: '/x?token=abc' }))
  assert.ok(!out.includes('owner@example.test') && !out.includes('token') && out.includes('Next'))
  assert.equal(sanitize({ ...raw, root: { ...raw.root, attrs: { class: 'a@b' }, children: [] } }).root.attrs.class, '[email]')
})
