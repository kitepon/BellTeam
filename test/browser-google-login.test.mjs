import test from 'node:test'
import assert from 'node:assert/strict'
import { createGoogleLogin } from '../src/browser/google-login.mjs'
import { createBrowserService } from '../src/browser/engine.mjs'
import { BrowserSettingsStore } from '../src/browser/settings.mjs'
import { createGeminiTab } from '../src/browser/gemini-tab.mjs'

const SECRET = { username: 'owner@example.test', password: 'pw-SECRET-1', totpCode: '246810' }
const page = (over = {}) => ({ href: 'https://accounts.google.com/v3/signin/identifier', top: true, email: false, password: false, totp: false, captcha: false, options: [], chooser: [], anotherWay: false, anotherAccount: false, signInHref: '', ready: true, invalid: false, ...over })
const EMAIL = page({ email: true })
const PASSWORD = page({ href: 'https://accounts.google.com/v3/signin/challenge/pwd', password: true })
const TOTP = page({ href: 'https://accounts.google.com/v3/signin/challenge/totp', totp: true })
const DONE = page({ href: 'https://myaccount.google.com/' })

// Fake tab: each Enter key advances to the next page; records everything typed and every expression sent.
function fakeCdp(pages, { focusOk = () => true } = {}) {
  let i = 0
  const log = { typed: [], expressions: [], methods: [], navigated: [], keys: [] }
  const current = () => { const p = pages[i]; return Array.isArray(p) ? (p.length > 1 ? p.shift() : p[0]) : p } // an array = successive reads of one page (loading, then settled)
  return {
    log,
    async send(method, params = {}) {
      log.methods.push(method)
      if (method === 'Input.insertText') { log.typed.push(params.text); return {} }
      if (method === 'Input.dispatchKeyEvent') { log.keys.push(params); if (params.type === 'keyUp') i = Math.min(i + 1, pages.length - 1); return {} }
      if (method === 'Runtime.evaluate') {
        log.expressions.push(params.expression)
        if (params.expression.includes('e.focus()')) return { result: { value: focusOk(current()) } }
        if (params.expression.includes('.click()')) { i = Math.min(i + 1, pages.length - 1); return { result: { value: true } } }
        const v = current()
        if (v instanceof Error) throw v // a destroyed execution context mid-navigation
        return { result: { value: v } }
      }
      if (method === 'Page.navigate') { log.navigated.push(params.url); i = Math.min(i + 1, pages.length - 1); return {} }
      throw new Error('unexpected ' + method)
    },
  }
}
const run = (pages, creds = { ok: true, ...SECRET }, opts) => {
  const cdp = fakeCdp(pages, opts)
  const login = createGoogleLogin({ googleAutoLogin: async () => creds, sleep: async () => {}, settleMs: 1000, pollMs: 250 })
  return login({ cdp }).then(result => ({ result, cdp }))
}
const noLeak = ({ result, cdp }) => {
  const dump = JSON.stringify(result) + cdp.log.expressions.join('\n')
  for (const s of [SECRET.password, SECRET.totpCode, SECRET.username]) assert.ok(!dump.includes(s), 'secret leaked')
}

test('gl-field-submit email then password signs in; secrets only via insertText', async () => {
  const r = await run([EMAIL, PASSWORD, DONE])
  assert.deepEqual(r.result, { ok: true, reason: 'logged_in' })
  assert.deepEqual(r.cdp.log.typed, [SECRET.username, SECRET.password])
  noLeak(r)
})

test('gl-start-foreign-origin origin lock: a non-accounts.google.com page is never typed into', async () => {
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

test('gl-start-signed-in already signed in: nothing typed, credentials not even requested', async () => {
  let asked = 0
  const cdp = fakeCdp([DONE])
  const out = await createGoogleLogin({ googleAutoLogin: async () => { asked++; return { ok: true, ...SECRET } }, sleep: async () => {}, settleMs: 0 })({ cdp })
  assert.deepEqual(out, { ok: true, reason: 'already_signed_in' })
  assert.equal(asked, 0)
})

test('gl-field-totp TOTP step: typed when a code exists, totp_required when not', async () => {
  const withCode = await run([EMAIL, PASSWORD, TOTP, DONE])
  assert.equal(withCode.result.reason, 'logged_in')
  assert.deepEqual(withCode.cdp.log.typed, [SECRET.username, SECRET.password, SECRET.totpCode])
  const without = await run([EMAIL, PASSWORD, TOTP, DONE], { ok: true, ...SECRET, totpCode: null })
  assert.deepEqual(without.result, { ok: false, reason: 'totp_required' })
  assert.deepEqual(without.cdp.log.typed, [SECRET.username, SECRET.password])
  const pick = page({ href: 'https://accounts.google.com/v3/signin/challenge/selection', options: ['6'] })
  const viaList = await run([EMAIL, PASSWORD, pick, TOTP, DONE])
  assert.equal(viaList.result.reason, 'logged_in')
  const listNoCode = await run([EMAIL, PASSWORD, pick], { ok: true, ...SECRET, totpCode: null })
  assert.equal(listNoCode.result.reason, 'totp_required')
})

test('gl-captcha-abort CAPTCHA or an unknown challenge aborts at once, without typing again', async () => {
  const captcha = await run([EMAIL, page({ href: 'https://accounts.google.com/v3/signin/challenge/pwd', password: true, captcha: true })])
  assert.deepEqual(captcha.result, { ok: false, reason: 'captcha_or_human_required' })
  assert.deepEqual(captcha.cdp.log.typed, [SECRET.username])
  const phone = await run([EMAIL, page({ href: 'https://accounts.google.com/v3/signin/challenge/dp' })])
  assert.equal(phone.result.reason, 'captcha_or_human_required')
  const unknown = await run([EMAIL, page({ href: 'https://accounts.google.com/v3/signin/challenge/other' })])
  assert.equal(unknown.result.reason, 'captcha_or_human_required')
})

test('gl-field-repeat wrong password: the field comes back and is not retried', async () => {
  const r = await run([EMAIL, PASSWORD, PASSWORD])
  assert.deepEqual(r.result, { ok: false, reason: 'failed' })
  assert.equal(r.cdp.log.typed.filter(t => t === SECRET.password).length, 1)
})

test('gl-field-no-creds credentials unavailable (missing or refused) never touches the page', async () => {
  const refused = await run([EMAIL], { ok: false, outcome: 'denied' })
  assert.deepEqual(refused.result, { ok: false, reason: 'credentials_unavailable' })
  const rejected = await createGoogleLogin({ googleAutoLogin: () => Promise.reject(Object.assign(new Error('x'), { code: 'AUTH_MEDIATION_UNAVAILABLE' })), sleep: async () => {} })({ cdp: fakeCdp([EMAIL]) })
  assert.equal(rejected.reason, 'credentials_unavailable')
  const none = await createGoogleLogin({ sleep: async () => {} })({ cdp: fakeCdp([EMAIL]) })
  assert.equal(none.reason, 'credentials_unavailable')
  assert.deepEqual(refused.cdp.log.typed, [])
})

test('gl-submit-cdp-error a CDP error carrying a secret is reduced to a reason code', async () => {
  const cdp = { async send(method, params) { if (method === 'Input.insertText') throw new Error('boom ' + params.text); return { result: { value: method === 'Runtime.evaluate' && !String(params.expression).includes('focus') ? EMAIL : true } } } }
  const out = await createGoogleLogin({ googleAutoLogin: async () => ({ ok: true, ...SECRET }), sleep: async () => {} })({ cdp })
  assert.deepEqual(out, { ok: false, reason: 'failed' })
})

test('gemini-tab passes its own tab to the engine, and reports unavailable without one', async () => {
  const cdp = {}
  const seen = []
  const driver = { createTab: async () => ({ targetId: 't1' }), cdpForTarget: async () => cdp, onTargetEvent: () => () => {}, closeTab: async () => {} }
  const mk = ensure => createGeminiTab({ developerAccessAllowed: true, reconcileMs: 1e9, browser: { geminiProfileDriver: async () => driver, ensureGoogleLogin: ensure } })
  const tab = mk(async input => { seen.push(input); return { ok: true, reason: 'logged_in' } })
  await assert.rejects(tab.ensureGoogleLogin({ botId: 'bot-a' }), { code: 'GEMINI_TAB_GONE' })
  await tab.acquire({ botId: 'bot-a' })
  assert.deepEqual(await tab.ensureGoogleLogin({ botId: 'bot-a' }), { ok: true, reason: 'logged_in' })
  assert.equal(seen[0].targetId, 't1'); assert.equal(typeof seen[0].cdp.send, 'function') // the tab handle wraps the driver's cdp: login calls count as activity for the idle stop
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

const LOADING = page({ href: 'https://accounts.google.com/CheckCookie?continue=x' })
const PK = page({ href: 'https://accounts.google.com/v3/signin/challenge/pk', anotherWay: true })
const SELECTION = page({ href: 'https://accounts.google.com/v3/signin/challenge/selection', options: ['1', '6'] })
const CHOOSER = page({ href: 'https://accounts.google.com/v3/signin/accountchooser', chooser: ['other@example.test', 'OWNER@example.test'] })
const GEMINI_OUT = page({ href: 'https://gemini.google.com/app', signInHref: 'https://accounts.google.com/ServiceLogin?service=x' })

test('gl-start-navigate defect 1: a signed-out Gemini page is navigated to sign-in, never reported already_signed_in', async () => {
  const r = await run([GEMINI_OUT, EMAIL, PASSWORD, DONE])
  assert.deepEqual(r.result, { ok: true, reason: 'logged_in' })
  assert.deepEqual(r.cdp.log.navigated, ['https://accounts.google.com/ServiceLogin?service=x'])
  const visible = await run([{ ...GEMINI_OUT, signInHref: 'visible' }, EMAIL, PASSWORD, DONE])
  assert.deepEqual(visible.cdp.log.navigated, ['https://accounts.google.com/ServiceLogin?continue=' + encodeURIComponent('https://gemini.google.com/app')])
  const foreign = await run([{ ...GEMINI_OUT, signInHref: 'https://evil.test/ServiceLogin' }, EMAIL, PASSWORD, DONE])
  assert.ok(foreign.cdp.log.navigated[0].startsWith('https://accounts.google.com/ServiceLogin?continue='))
  const bounce = await run([GEMINI_OUT, DONE]) // sign-in link led straight back: the session was fine
  assert.deepEqual(bounce.result, { ok: true, reason: 'already_signed_in' })
})

test('gl-transient-loading defect 2: loading and CheckCookie pages are waited out, and accounts.google.com is never "signed in"', async () => {
  const r = await run([EMAIL, [LOADING, LOADING, PASSWORD], DONE])
  assert.deepEqual(r.result, { ok: true, reason: 'logged_in' })
  assert.deepEqual(r.cdp.log.typed, [SECRET.username, SECRET.password])
  const late = await run([[LOADING, LOADING, EMAIL], PASSWORD, DONE]) // hydration delay at the first look
  assert.equal(late.result.reason, 'logged_in')
  const stuck = await run([[LOADING]])
  assert.deepEqual(stuck.result, { ok: false, reason: 'failed' })
  assert.deepEqual(stuck.cdp.log.typed, [])
  const stuckAfter = await run([EMAIL, [LOADING]])
  assert.equal(stuckAfter.result.reason, 'failed')
})

test('gl-transient-render a /challenge/pwd or /totp that is still loading or rendering is waited out, not reported as a human challenge', async () => {
  const PWD_URL = 'https://accounts.google.com/v3/signin/challenge/pwd'
  const RENDERING = page({ href: PWD_URL }) // URL changed, field not rendered yet
  const NOT_READY = { ...PASSWORD, ready: false }
  const r = await run([EMAIL, [RENDERING, NOT_READY, RENDERING, PASSWORD], DONE])
  assert.deepEqual(r.result, { ok: true, reason: 'logged_in' })
  assert.deepEqual(r.cdp.log.typed, [SECRET.username, SECRET.password])
  const t = await run([EMAIL, PASSWORD, [page({ href: TOTP.href }), TOTP], DONE])
  assert.equal(t.result.reason, 'logged_in')
  const never = await run([EMAIL, [RENDERING]]) // never renders: failed, not a CAPTCHA claim
  assert.deepEqual(never.result, { ok: false, reason: 'failed' })
  const captcha = await run([EMAIL, [page({ href: PWD_URL, captcha: true, ready: false })]]) // a visible CAPTCHA still stops at once
  assert.equal(captcha.result.reason, 'captcha_or_human_required')
})

test('gl-transient-read-null reads that throw or return nothing during the navigation to /challenge/pwd are polled past; the tab is brought to front before typing', async () => {
  const gone = new Error('Execution context was destroyed')
  const r = await run([EMAIL, [gone, undefined, gone, PASSWORD], DONE])
  assert.deepEqual(r.result, { ok: true, reason: 'logged_in' })
  assert.deepEqual(r.cdp.log.typed, [SECRET.username, SECRET.password])
  assert.ok(r.cdp.log.methods.includes('Page.bringToFront'))
  const first = await run([[gone, EMAIL], PASSWORD, DONE]) // the very first read fails too
  assert.equal(first.result.reason, 'logged_in')
  noLeak(r)
})

test('a failure reports a fixed stage name (no URL, text or value) through onFail', async () => {
  const stages = []
  const cdp = fakeCdp([EMAIL, [new Error('boom ' + SECRET.password)]])
  const login = createGoogleLogin({ googleAutoLogin: async () => ({ ok: true, ...SECRET }), sleep: async () => {}, settleMs: 1000, pollMs: 250, onFail: s => stages.push(s) })
  assert.deepEqual(await login({ cdp }), { ok: false, reason: 'failed' })
  assert.deepEqual(stages, ['settle'])
})

test('gl-submit-inflight after Enter on the password page, in-flight page changes with the field still visible are waited out until the redirect', async () => {
  const PWD = 'https://accounts.google.com/v3/signin/challenge/pwd'
  const MUTATING = [{ ...PASSWORD, href: PWD + '?x=1' }, { ...PASSWORD, anotherWay: true }, { ...PASSWORD, href: PWD + '?x=2', anotherWay: true }]
  const GEMINI = page({ href: 'https://gemini.google.com/app?pli=1' })
  const r = await run([EMAIL, PASSWORD, [...MUTATING, GEMINI]])
  assert.deepEqual(r.result, { ok: true, reason: 'logged_in' })
  assert.deepEqual(r.cdp.log.typed, [SECRET.username, SECRET.password])
  noLeak(r)
})

test('gl-submit-invalid a wrong password (aria-invalid) fails at once at step_field and is never retyped', async () => {
  const stages = []
  const cdp = fakeCdp([EMAIL, PASSWORD, [{ ...PASSWORD, invalid: true }]])
  const login = createGoogleLogin({ googleAutoLogin: async () => ({ ok: true, ...SECRET }), sleep: async () => {}, settleMs: 1000, pollMs: 250, onFail: s => stages.push(s) })
  assert.deepEqual(await login({ cdp }), { ok: false, reason: 'failed' })
  assert.deepEqual(cdp.log.typed, [SECRET.username, SECRET.password])
  assert.deepEqual(stages, ['step_field'])
})

test('gl-submit-timeout a submitted field that never goes away fails after settleMs (stage settle), without a second entry', async () => {
  const stages = []
  const cdp = fakeCdp([EMAIL, PASSWORD, [PASSWORD]])
  const login = createGoogleLogin({ googleAutoLogin: async () => ({ ok: true, ...SECRET }), sleep: async () => {}, settleMs: 1000, pollMs: 250, onFail: s => stages.push(s) })
  assert.equal((await login({ cdp })).reason, 'failed')
  assert.deepEqual(cdp.log.typed, [SECRET.username, SECRET.password])
  assert.deepEqual(stages, ['settle'])
})

test('gl-chooser-pick defect 3: account chooser picks the Owner row (matched in Node), another account only once', async () => {
  const r = await run([CHOOSER, PASSWORD, DONE])
  assert.equal(r.result.reason, 'logged_in')
  assert.deepEqual(r.cdp.log.typed, [SECRET.password])
  assert.ok(r.cdp.log.expressions.some(e => e.includes('[1]') && e.includes('.click()')))
  noLeak(r)
  const missing = await run([{ ...CHOOSER, chooser: ['other@example.test'], anotherAccount: true }, EMAIL, PASSWORD, DONE])
  assert.equal(missing.result.reason, 'logged_in')
  const none = await run([{ ...CHOOSER, chooser: ['other@example.test'] }])
  assert.equal(none.result.reason, 'failed')
})

test('gl-another-selection defect 3: "Try another way" opens the list; password first, then the authenticator app', async () => {
  const viaPassword = await run([EMAIL, PK, SELECTION, PASSWORD, DONE])
  assert.equal(viaPassword.result.reason, 'logged_in')
  assert.deepEqual(viaPassword.cdp.log.typed, [SECRET.username, SECRET.password])
  assert.ok(viaPassword.cdp.log.expressions.some(e => e.includes('"1"') && e.includes('.click()')))
  const viaTotp = await run([EMAIL, PASSWORD, PK, SELECTION, TOTP, DONE])
  assert.equal(viaTotp.result.reason, 'logged_in')
  assert.deepEqual(viaTotp.cdp.log.typed, [SECRET.username, SECRET.password, SECRET.totpCode])
  const noCode = await run([EMAIL, PASSWORD, PK, SELECTION], { ok: true, ...SECRET, totpCode: null })
  assert.deepEqual(noCode.result, { ok: false, reason: 'totp_required' })
  const noOption = await run([EMAIL, PK, { ...SELECTION, options: ['9'] }])
  assert.equal(noOption.result.reason, 'captcha_or_human_required')
  const twice = await run([EMAIL, PK, PK]) // the link did not lead anywhere: no second click
  assert.equal(twice.result.reason, 'failed')
})

function fakeDriver({ onEvent, cdpFor }) {
  return {
    onTargetEvent: handler => { onEvent(handler); return () => {} },
    createTab: async url => ({ targetId: 'tx', url }),
    cdpForTarget: async () => cdpFor(),
    screenshot: async () => ({ mime: 'image/jpeg', base64: 'x' }),
    startScreencast: async () => {}, stopScreencast: async () => {},
    close: async () => {},
  }
}
const engineWith = (driver, googleAutoLogin) => createBrowserService({
  root: '/nonexistent', bots: new Map(), settingsStore: new BrowserSettingsStore({ root: '/nonexistent', writeAtomic: async () => {} }),
  driverFactory: async () => driver, googleAutoLogin,
})

test('defect 4: screencast frames are dropped while credentials are typed', async () => {
  let emit, release
  const gate = new Promise(r => { release = r })
  const driver = fakeDriver({ onEvent: h => { emit = h }, cdpFor: () => ({ send: async () => { await gate; return { result: { value: EMAIL } } }, dispose() {} }) })
  const browser = engineWith(driver, async () => ({ ok: false, outcome: 'none' }))
  const { sessionId } = await browser.openSession({ actorKind: 'owner', url: 'https://example.com/' })
  const sent = []
  browser.attachLiveSubscriber(sessionId, { send: m => sent.push(m), on() {}, once() {}, close() {} })
  const running = browser.ensureGoogleLogin({ targetId: 'tx', cdp: { send: async () => { await gate; return { result: { value: EMAIL } } } } })
  emit({ type: 'frame', targetId: 'tx', data: 'SECRETFRAME', metadata: {} })
  assert.ok(!sent.some(m => m.type === 'frame' && m.data === 'SECRETFRAME'))
  release(); await running
  emit({ type: 'frame', targetId: 'tx', data: 'OKFRAME', metadata: {} })
  assert.ok(sent.some(m => m.type === 'frame' && m.data === 'OKFRAME'))
})

test('defect 4: a builtin owner session on accounts.google.com auto-logs in once per visit', async () => {
  let emit, calls = 0
  const driver = fakeDriver({ onEvent: h => { emit = h }, cdpFor: () => ({ send: async () => ({ result: { value: EMAIL } }), dispose() {} }) })
  const browser = engineWith(driver, async () => { calls++; return { ok: false, outcome: 'none' } })
  const settle = () => new Promise(r => setTimeout(r, 20))
  await browser.openSession({ actorKind: 'owner', url: 'https://accounts.google.com/', profileMode: 'owner' })
  await settle()
  assert.equal(calls, 1)
  const changed = url => emit({ type: 'changed', targetInfo: { targetId: 'tx', url, title: 't' } })
  changed('https://accounts.google.com/v3/signin/identifier'); await settle()
  assert.equal(calls, 1) // same visit
  changed('https://myaccount.google.com/'); await settle()
  changed('https://accounts.google.com/'); await settle()
  assert.equal(calls, 2) // left and came back
  const other = engineWith(driver, async () => { calls++; return { ok: false } })
  await other.openSession({ actorKind: 'owner', url: 'https://example.com/' }); await settle()
  assert.equal(calls, 2) // not on accounts.google.com
})

test('the page expression ignores a hidden captcha placeholder and a hidden email (evaluated on a minimal DOM)', async () => {
  const hidden = { getClientRects: () => [], getAttribute: () => null, innerText: '' }
  const shown = { getClientRects: () => [1], getAttribute: () => null, innerText: '' }
  const dom = { 'input[type="email"]': [hidden], 'input[type="password"]': [shown], 'input[name="ca"]': [hidden] }
  const document = { querySelectorAll: sel => sel.split(', ').flatMap(s => dom[s] ?? []), querySelector: () => null }
  let expression
  await createGoogleLogin({ googleAutoLogin: async () => ({ ok: false }), sleep: async () => {} })({
    cdp: { send: async (m, p) => { expression ??= p.expression; return { result: { value: page({ password: true }) } } } },
  })
  const state = new Function('document', 'location', 'window', 'return ' + expression)(document, { href: 'https://accounts.google.com/v3/signin/challenge/pwd' }, {})
  assert.equal(state.captcha, false)
  assert.equal(state.password, true)
  assert.equal(state.email, false)
})

test('Enter carries code and text so the real form submits', async () => {
  const r = await run([EMAIL, PASSWORD, DONE])
  assert.ok(r.cdp.log.keys.some(k => k.type === 'keyDown' && k.code === 'Enter' && k.text === '\r'))
  assert.ok(r.cdp.log.keys.some(k => k.type === 'keyUp' && k.code === 'Enter' && !('text' in k)))
})

test('gl-start-read-timeout: reads that never return fail at stage settle without typing', async () => {
  const stages = []
  const cdp = fakeCdp([[new Error('context destroyed')]])
  const login = createGoogleLogin({ googleAutoLogin: async () => ({ ok: true, ...SECRET }), sleep: async () => {}, settleMs: 1000, pollMs: 250, onFail: s => stages.push(s) })
  assert.deepEqual(await login({ cdp }), { ok: false, reason: 'failed' })
  assert.deepEqual(cdp.log.typed, [])
  assert.deepEqual(stages, ['settle'])
})

test('gl-transient-timeout: a page that stays loading on accounts.google.com fails at stage settle, never signed in', async () => {
  const stages = []
  const cdp = fakeCdp([[page({ ready: false })]])
  const login = createGoogleLogin({ googleAutoLogin: async () => ({ ok: true, ...SECRET }), sleep: async () => {}, settleMs: 1000, pollMs: 250, onFail: s => stages.push(s) })
  assert.deepEqual(await login({ cdp }), { ok: false, reason: 'failed' })
  assert.deepEqual(stages, ['settle'])
})
