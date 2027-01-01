// Google auto-relogin on the unified owner profile. Contract: docs/architecture/modules/browser/README.md ("Google 自動再ログイン").
// Internal only (never an MCP tool or HTTP route). Secrets travel through CDP Input.insertText alone: never in an expression, an error, a log or a result.
import { createRunner } from '../diagrams/runner.mjs'
import machine from './google-login.machine.json' with { type: 'json' }
import { readPage, settlePage } from './login-steps.mjs'

const ORIGIN = 'https://accounts.google.com'
const FIELDS = {
  email: 'input[type="email"], input[name="identifier"]', // Google now renders the identifier field as type="text" name="identifier"
  password: 'input[type="password"]',
  totp: 'input[name="totpPin"], input#totpPin',
}
const ANOTHER_WAY = '/try another way|別の方法を試す/i'
const ANOTHER_ACCOUNT = '/use another account|別のアカウントを使用/i'
const SIGN_IN = '/^\\s*(sign in|log in|ログイン)\\s*$/i'
export const STATE_EXPR = `(() => {
  const vis = e => !!e && e.getClientRects().length > 0
  const has = s => [...document.querySelectorAll(s)].some(vis)
  const byText = re => [...document.querySelectorAll('button, a, [role="button"], li')].some(e => vis(e) && re.test(e.innerText || ''))
  const signIn = [...document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"]')].find(vis)
  return {
    href: location.href, top: window.top === window, ready: document.readyState === 'complete',
    email: has(${JSON.stringify(FIELDS.email)}), password: has(${JSON.stringify(FIELDS.password)}), totp: has(${JSON.stringify(FIELDS.totp)}),
    invalid: has('input[aria-invalid="true"]'),
    captcha: has('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"], #captchaimg, input[name="ca"]'), // visible only: Google keeps a hidden input[name=ca] on every password page
    options: [...document.querySelectorAll('[data-challengetype]')].filter(vis).map(e => e.getAttribute('data-challengetype')),
    chooser: [...document.querySelectorAll('[data-identifier]')].filter(vis).map(e => e.getAttribute('data-identifier') || ''),
    anotherWay: byText(${ANOTHER_WAY}), anotherAccount: byText(${ANOTHER_ACCOUNT}),
    signInHref: signIn ? signIn.href : (byText(${SIGN_IN}) ? 'visible' : ''),
  }
})()`
// The origin check and the focus are one evaluation, so the page cannot change between them.
const focusExpr = field => `(() => {
  if (location.origin !== ${JSON.stringify(ORIGIN)} || window.top !== window) return false
  const e = [...document.querySelectorAll(${JSON.stringify(FIELDS[field])})].find(x => x.getClientRects().length > 0)
  if (!e) return false
  e.focus(); e.select?.(); return true
})()`
// Clicks carry no secret: an index, a challenge type, or a fixed text pattern.
const clickExpr = body => `(() => { if (location.origin !== ${JSON.stringify(ORIGIN)}) return false; const vis = e => e.getClientRects().length > 0; ${body} })()`
const clickChooser = i => clickExpr(`const e = [...document.querySelectorAll('[data-identifier]')].filter(vis)[${Number(i)}]; if (!e) return false; e.click(); return true`)
const clickOption = t => clickExpr(`const e = [...document.querySelectorAll('[data-challengetype]')].filter(vis).find(x => x.getAttribute('data-challengetype') === ${JSON.stringify(String(t))}); if (!e) return false; e.click(); return true`)
// The innermost match is the control Google listens on (today's chooser: DIV[role=link] inside the LI); clicking the wrapper LI does nothing.
const clickText = re => clickExpr(`const all = [...document.querySelectorAll('button, a, [role="button"], [role="link"], li')].filter(x => vis(x) && ${re}.test(x.innerText || '')); const e = all.find(x => !all.some(y => y !== x && x.contains(y))); if (!e) return false; e.click(); return true`)

const fail = reason => ({ ok: false, reason })
const signInTarget = state => { // only a Google sign-in URL, else the generic one that returns to this page
  try { const u = new URL(state.signInHref); if (u.origin === ORIGIN && /^\/(ServiceLogin|v3\/signin)/u.test(u.pathname)) return u.href } catch {}
  return `${ORIGIN}/ServiceLogin?continue=${encodeURIComponent(state.href)}`
}

export function createGoogleLogin({ googleAutoLogin = null, onFail = null, sleep = ms => new Promise(r => setTimeout(r, ms)), settleMs = 15_000, pollMs = 250 } = {}) {
  return async function ensureGoogleLogin({ cdp }) {
    let stage = 'start' // fixed names only: the one place that says where a failure happened
    const res = await attempt()
    if (!res.ok) onFail?.(stage)
    return res
    async function attempt() {
    // Which kind of page the call is on, and how it ends, is google-login.machine.json.
    const runner = createRunner(machine)
    const send = type => runner.send({ type })
    const give = (type, reason = 'failed') => { send(type); return fail(reason) }
    const arrive = s => send(`PAGE_${classify(s).toUpperCase()}`)
    const evaluate = async expression => (await cdp.send('Runtime.evaluate', { expression, returnByValue: true }))?.result?.value
    const read = () => readPage(cdp, STATE_EXPR)
    const signature = s => JSON.stringify([s.href, s.email, s.password, s.totp, s.captcha, s.options, s.chooser, s.anotherWay, s.invalid])
    const onOrigin = s => new URL(s.href).origin === ORIGIN
    const classify = s => {
      if (!onOrigin(s)) return 'done'
      if (s.captcha) return 'terminal'
      if (!s.ready) return 'transient'
      if (s.password || s.totp || s.email) return 'field'
      const path = new URL(s.href).pathname
      const challenge = /\/challenge\//u.test(path)
      if (challenge && s.options.length && /\/challenge\/selection/u.test(path)) return 'selection'
      // Before the chooser rule: right after a chooser click the pwd page still carries the old rows ([data-identifier], visible) while its field renders; reading them as a chooser again spends the one click and fails at step_chooser.
      if (/\/challenge\/(pwd|totp|selection)(?:\/|$)/u.test(path)) return 'transient' // the field or options have not rendered yet
      if (s.chooser.length) return 'chooser'
      if (challenge) return s.anotherWay ? 'another' : 'terminal'
      return 'transient'
    }
    // Polls until the page differs from `before` and is no longer a loading/CheckCookie intermediate; null when settleMs runs out.
    // submittedField: a field just submitted. While that same field stays visible (Google mutates the page in flight) and is neither invalid nor a CAPTCHA, keep waiting.
    const settle = (before, submittedField = null) => settlePage({ read, sleep, settleMs, pollMs, accept: s =>
      !(submittedField && s[submittedField] && !s.invalid && classify(s) === 'field') && (before === null || signature(s) !== before) && classify(s) !== 'transient' })
    const type = async (field, text) => {
      stage = 'type'
      await cdp.send('Page.bringToFront').catch(() => {})
      if (!await evaluate(focusExpr(field))) return false
      await cdp.send('Input.insertText', { text })
      for (const t of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type: t, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(t === 'keyDown' ? { text: '\r' } : {}) })
      return true
    }
    try {
      stage = 'read'
      let state = await read()
      if (!state) { stage = 'settle'; state = await settle(null); if (!state) return give('SETTLE_TIMEOUT') }
      let url = new URL(state.href)
      let typed = false
      let submitted = null
      if (url.origin !== ORIGIN) {
        if (url.protocol !== 'https:' || !/(^|\.)google\.com$/u.test(url.hostname)) return give('ERROR')
        if (!state.signInHref) { send('PAGE_DONE'); return { ok: true, reason: 'already_signed_in' } } // a Google page that offers no sign-in is signed in
        const before = signature(state)
        await cdp.send('Page.navigate', { url: signInTarget(state) })
        send('PAGE_TRANSIENT')
        stage = 'settle'
        state = await settle(before)
        if (!state) return give('SETTLE_TIMEOUT')
      } else if (classify(state) === 'transient') {
        send('PAGE_TRANSIENT')
        stage = 'settle'
        state = await settle(null)
        if (!state) return give('SETTLE_TIMEOUT') // still on accounts.google.com with nothing to act on: never "signed in"
      }
      if (!state.top) return give('ERROR')
      arrive(state)

      let creds = null
      const done = new Set() // each action once: a second time means the first did not work
      for (let step = 0; step < 12; step++) {
        const kind = runner.value
        if (kind === 'done') return { ok: true, reason: typed ? 'logged_in' : 'already_signed_in' }
        if (kind === 'stopped') return fail('captcha_or_human_required')
        // A rejected acquire (child error code, AUTH_MEDIATION_UNAVAILABLE) is unavailable credentials: the caller falls back to the Owner handoff.
        creds ??= await googleAutoLogin?.().catch(() => null)
        if (!creds?.ok) return give('NO_CREDENTIALS', 'credentials_unavailable')
        const once = key => !done.has(key) && done.add(key)
        const before = signature(state)
        stage = 'step_' + kind
        submitted = null

        if (kind === 'field') {
          const field = state.password ? 'password' : state.totp ? 'totp' : 'email'
          const value = field === 'email' ? creds.username : field === 'password' ? creds.password : creds.totpCode
          if (typeof value !== 'string' || !value) return give('NO_CREDENTIALS', field === 'totp' ? 'totp_required' : 'credentials_unavailable')
          if (!once(field)) return give('REFUSED') // the same field came back: wrong value, never retried
          if (!await type(field, value)) return give('REFUSED')
          typed = true
          submitted = field
        } else if (kind === 'chooser') {
          const i = state.chooser.findIndex(id => id.toLowerCase() === String(creds.username).toLowerCase())
          if (i >= 0) { if (!once('chooser') || !await evaluate(clickChooser(i))) return give('REFUSED') }
          else if (!state.anotherAccount || !once('anotherAccount') || !await evaluate(clickText(ANOTHER_ACCOUNT))) return give('REFUSED')
        } else if (kind === 'another') {
          if (!once('tryAnotherWay') || !await evaluate(clickText(ANOTHER_WAY))) return give('HUMAN_REQUIRED', 'captcha_or_human_required')
        } else { // selection: password first, then the authenticator app
          const want = done.has('password') ? '6' : '1'
          if (want === '6' && !creds.totpCode) return give('HUMAN_REQUIRED', 'totp_required')
          if (!state.options.includes(want)) return give('HUMAN_REQUIRED', 'captcha_or_human_required')
          if (!once('select' + want) || !await evaluate(clickOption(want))) return give('REFUSED')
        }
        send('ACTED')
        stage = 'settle'
        state = await settle(before, submitted)
        if (!state) return give('SETTLE_TIMEOUT')
        arrive(state)
      }
      return give('ERROR')
    } catch { return give('ERROR') } // an error message could echo a value: report the reason only
    }
  }
}
