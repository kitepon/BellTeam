import test from 'node:test'
import assert from 'node:assert/strict'
import { createGoogleLogin } from '../src/browser/google-login.mjs'
import { createBrowserService } from '../src/browser/engine.mjs'
import { BrowserSettingsStore } from '../src/browser/settings.mjs'
import { createGeminiTab } from '../src/browser/gemini-tab.mjs'

const SECRET = { username: 'owner@example.test', password: 'pw-SECRET-1', totpCode: '246810' }
const page = (over = {}) => ({ href: 'https://accounts.google.com/v3/signin/identifier', top: true, email: false, password: false, totp: false, captcha: false, totpOption: false, ...over })
const EMAIL = page({ email: true })
const PASSWORD = page({ href: 'https://accounts.google.com/v3/signin/challenge/pwd', password: true })
const TOTP = page({ href: 'https://accounts.google.com/v3/signin/challenge/totp', totp: true })
const DONE = page({ href: 'https://myaccount.google.com/' })

// Fake tab: each Enter key advances to the next page; records everything typed and every expression sent.
function fakeCdp(pages, { focusOk = () => true } = {}) {
  let i = 0
  const log = { typed: [], expressions: [], methods: [] }
  return {
    log,
    async send(method, params = {}) {
      log.methods.push(method)
      if (method === 'Input.insertText') { log.typed.push(params.text); return {} }
      if (method === 'Input.dispatchKeyEvent') { if (params.type === 'keyUp') i = Math.min(i + 1, pages.length - 1); return {} }
      if (method === 'Runtime.evaluate') {
        log.expressions.push(params.expression)
        if (params.expression.includes('e.focus()')) return { result: { value: focusOk(pages[i]) } }
        if (params.expression.includes('.click()')) { i = Math.min(i + 1, pages.length - 1); return { result: { value: true } } }
        return { result: { value: pages[i] } }
      }
      throw new Error('unexpected ' + method)
    },
  }
}
const run = (pages, creds = { ok: true, ...SECRET }, opts) => {
  const cdp = fakeCdp(pages, opts)
  const login = createGoogleLogin({ googleAutoLogin: async () => creds, sleep: async () => {}, settleMs: 0 })
  return login({ cdp }).then(result => ({ result, cdp }))
}
const noLeak = ({ result, cdp }) => {
  const dump = JSON.stringify(result) + cdp.log.expressions.join('\n')
  for (const s of [SECRET.password, SECRET.totpCode, SECRET.username]) assert.ok(!dump.includes(s), 'secret leaked')
}

test('email then password signs in; secrets only via insertText', async () => {
  const r = await run([EMAIL, PASSWORD, DONE])
  assert.deepEqual(r.result, { ok: true, reason: 'logged_in' })
  assert.deepEqual(r.cdp.log.typed, [SECRET.username, SECRET.password])
  noLeak(r)
})

test('origin lock: a non-accounts.google.com page is never typed into', async () => {
  const evil = await run([page({ href: 'https://accounts.google.com.evil.test/signin', email: true })])
  assert.deepEqual(evil.result, { ok: false, reason: 'failed' })
  const http = await run([page({ href: 'http://accounts.google.com/signin', email: true })])
  assert.equal(http.result.reason, 'failed')
  const frame = await run([{ ...EMAIL, top: false }])
  assert.equal(frame.result.reason, 'failed')
  const moved = await run([EMAIL], undefined, { focusOk: () => false }) // origin changed between read and focus
  assert.equal(moved.result.reason, 'failed')
  for (const r of [evil, http, frame, moved]) assert.deepEqual(r.cdp.log.typed, [])
})

test('already signed in: nothing typed, credentials not even requested', async () => {
  let asked = 0
  const cdp = fakeCdp([DONE])
  const out = await createGoogleLogin({ googleAutoLogin: async () => { asked++; return { ok: true, ...SECRET } }, sleep: async () => {}, settleMs: 0 })({ cdp })
  assert.deepEqual(out, { ok: true, reason: 'already_signed_in' })
  assert.equal(asked, 0)
})

test('TOTP step: typed when a code exists, totp_required when not', async () => {
  const withCode = await run([EMAIL, PASSWORD, TOTP, DONE])
  assert.equal(withCode.result.reason, 'logged_in')
  assert.deepEqual(withCode.cdp.log.typed, [SECRET.username, SECRET.password, SECRET.totpCode])
  const without = await run([EMAIL, PASSWORD, TOTP, DONE], { ok: true, ...SECRET, totpCode: null })
  assert.deepEqual(without.result, { ok: false, reason: 'totp_required' })
  assert.deepEqual(without.cdp.log.typed, [SECRET.username, SECRET.password])
  const pick = page({ href: 'https://accounts.google.com/v3/signin/challenge/selection', totpOption: true })
  const viaList = await run([EMAIL, PASSWORD, pick, TOTP, DONE])
  assert.equal(viaList.result.reason, 'logged_in')
  const listNoCode = await run([EMAIL, PASSWORD, pick], { ok: true, ...SECRET, totpCode: null })
  assert.equal(listNoCode.result.reason, 'totp_required')
})

test('CAPTCHA or an unknown challenge aborts at once, without typing again', async () => {
  const captcha = await run([EMAIL, page({ href: 'https://accounts.google.com/v3/signin/challenge/pwd', password: true, captcha: true })])
  assert.deepEqual(captcha.result, { ok: false, reason: 'captcha_or_human_required' })
  assert.deepEqual(captcha.cdp.log.typed, [SECRET.username])
  const phone = await run([EMAIL, page({ href: 'https://accounts.google.com/v3/signin/challenge/dp' })])
  assert.equal(phone.result.reason, 'captcha_or_human_required')
  const unknown = await run([EMAIL, page({ href: 'https://accounts.google.com/v3/signin/challenge/other' })])
  assert.equal(unknown.result.reason, 'captcha_or_human_required')
})

test('wrong password: the field comes back and is not retried', async () => {
  const r = await run([EMAIL, PASSWORD, PASSWORD])
  assert.deepEqual(r.result, { ok: false, reason: 'failed' })
  assert.equal(r.cdp.log.typed.filter(t => t === SECRET.password).length, 1)
})

test('credentials unavailable (missing or refused) never touches the page', async () => {
  const refused = await run([EMAIL], { ok: false, outcome: 'denied' })
  assert.deepEqual(refused.result, { ok: false, reason: 'credentials_unavailable' })
  const rejected = await createGoogleLogin({ googleAutoLogin: () => Promise.reject(Object.assign(new Error('x'), { code: 'AUTH_MEDIATION_UNAVAILABLE' })), sleep: async () => {} })({ cdp: fakeCdp([EMAIL]) })
  assert.equal(rejected.reason, 'credentials_unavailable')
  const none = await createGoogleLogin({ sleep: async () => {} })({ cdp: fakeCdp([EMAIL]) })
  assert.equal(none.reason, 'credentials_unavailable')
  assert.deepEqual(refused.cdp.log.typed, [])
})

test('a CDP error carrying a secret is reduced to a reason code', async () => {
  const cdp = { async send(method, params) { if (method === 'Input.insertText') throw new Error('boom ' + params.text); return { result: { value: method === 'Runtime.evaluate' && !String(params.expression).includes('focus') ? EMAIL : true } } } }
  const out = await createGoogleLogin({ googleAutoLogin: async () => ({ ok: true, ...SECRET }), sleep: async () => {} })({ cdp })
  assert.deepEqual(out, { ok: false, reason: 'failed' })
})

test('gemini-tab passes its own tab to the engine, and reports unavailable without one', async () => {
  const cdp = {}
  const seen = []
  const driver = { createTab: async () => ({ targetId: 't1' }), cdpForTarget: async () => cdp, onTargetEvent: () => () => {}, closeTab: async () => {} }
  const mk = ensure => createGeminiTab({ developerAccessAllowed: true, reconcileMs: 1e9, browser: { ownerProfileDriver: async () => driver, ensureGoogleLogin: ensure } })
  const tab = mk(async input => { seen.push(input); return { ok: true, reason: 'logged_in' } })
  await assert.rejects(tab.ensureGoogleLogin({ botId: 'bot-a' }), { code: 'GEMINI_TAB_GONE' })
  await tab.acquire({ botId: 'bot-a' })
  assert.deepEqual(await tab.ensureGoogleLogin({ botId: 'bot-a' }), { ok: true, reason: 'logged_in' })
  assert.equal(seen[0].targetId, 't1'); assert.equal(seen[0].cdp, cdp)
  const bare = mk(undefined)
  await bare.acquire({ botId: 'bot-a' })
  assert.equal((await bare.ensureGoogleLogin({ botId: 'bot-a' })).reason, 'credentials_unavailable')
})

test('engine: while credentials are typed the tab refuses snapshot and screenshot, and is released after', async () => {
  const shots = []
  let inside
  const driver = {
    onTargetEvent: () => () => {},
    createTab: async url => ({ targetId: 'tx', url }),
    screenshot: async () => { shots.push(1); return { mime: 'image/jpeg', base64: 'x' } },
    snapshot: async () => ({}),
    close: async () => {},
  }
  const browser = createBrowserService({
    root: '/nonexistent', bots: new Map(), settingsStore: new BrowserSettingsStore({ root: '/nonexistent', writeAtomic: async () => {} }),
    driverFactory: async () => driver,
    googleAutoLogin: async () => ({ ok: false, outcome: 'none' }),
  })
  const { sessionId } = await browser.openSession({ actorKind: 'owner', url: 'https://accounts.google.com/' })
  const cdp = { async send() { // runs while the tab is marked
    inside = await browser.screenshot({ actorKind: 'owner', sessionId }).then(() => 'allowed', e => e.code)
    return { result: { value: page({ href: 'https://accounts.google.com/', email: true }) } }
  } }
  assert.equal((await browser.ensureGoogleLogin({ targetId: 'tx', cdp })).reason, 'credentials_unavailable')
  assert.equal(inside, 'BROWSER_TARGET_SECRET_ENTRY')
  await browser.screenshot({ actorKind: 'owner', sessionId }) // released again
  assert.equal(shots.length, 1)
})
