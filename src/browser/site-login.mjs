// The page half of browser_sign_in. Contract: docs/architecture/modules/browser/sign-in.md.
// The tab given here belongs to no session. Values travel only as CDP call arguments: never in an expression, an error, a log or a result.
import { readPage, settlePage } from './login-steps.mjs'

const SELECTORS = {
  otp: 'input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i]',
  password: 'input[type="password"]',
  user: 'input[type="email"], input[autocomplete~="username"], input[name*="mail" i], input[name*="user" i]',
}
const CAPTCHA = 'iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], img[src*="captcha" i], img[id*="captcha" i]'
// Visible fields of the top document, by kind. A one-time code field may be type=password, so it is taken out of the other kinds.
const FIND = `
  const vis = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden'
  const all = s => [...document.querySelectorAll(s)].filter(vis)
  const text = e => !['hidden', 'checkbox', 'radio', 'submit', 'button'].includes(e.type)
  const otp = all(${JSON.stringify(SELECTORS.otp)}).filter(text)
  const password = all(${JSON.stringify(SELECTORS.password)}).filter(e => !otp.includes(e))
  const user = all(${JSON.stringify(SELECTORS.user)}).filter(e => text(e) && e.type !== 'password' && !otp.includes(e))
`
export const STATE_EXPR = `(() => {${FIND}
  return {
    href: location.href, origin: location.origin, top: window.top === window, ready: document.readyState === 'complete', doc: performance.timeOrigin,
    user: user.length > 0, password: password.length > 0, otp: otp.length > 0,
    otherForm: password.length > 1 || password.some(e => (e.autocomplete || '').includes('new-password')) || (user.length > 0 && password.length > 0 && !user.some(e => e.form === password[0].form)),
    captcha: all(${JSON.stringify(CAPTCHA)}).length > 0,
    invalid: all('input[aria-invalid="true"]').length > 0,
  }
})()`
// The user name next to the password one when both are there.
const fieldExpr = kind => `(() => {${FIND}
  return ${kind === 'user' ? '(password[0] && user.find(e => e.form === password[0].form)) || user[0]' : `${kind}[0]`} || null
})()`
// The origin check and the write are one execution in the field's own document: a navigation in between makes the call fail.
const WRITE = `function (origin, value) {
  if (window.top !== window || location.origin !== origin || !this.isConnected) return false
  this.focus()
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, value)
  this.dispatchEvent(new Event('input', { bubbles: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return true
}`
const ORDER = ['user', 'password', 'otp']
const STATUS = { denied: 'denied', stopped: 'stopped', 'not-registered': 'not_registered', 'origin-mismatch': 'origin_mismatch' }

const holdsSecret = (href, secrets) => {
  let decoded = href
  try { decoded = decodeURIComponent(href.replaceAll('+', ' ')) } catch {}
  return secrets.some(s => href.includes(s) || decoded.includes(s) || href.includes(encodeURIComponent(s)))
}

// acquire(origin) -> the module's answer, or null when there is no module. alive() is false once the session closed, was handed to the Owner or the time ran out.
// Returns { end: 'passed' | 'no_login_form' | 'aborted' | 'unavailable' | 'module' | 'handoff', reason?, status?, url?, submitted }.
export async function runSiteLogin({ cdp, url, acquire, alive, sleep = ms => new Promise(r => setTimeout(r, ms)), settleMs = 15_000, pollMs = 250, stableMs = 2_000, send = () => {} }) {
  // Where the call is: sign-in.machine.json (the caller owns the runner and ends it).
  const step = type => send({ type })
  let submitted = false // a password was sent to the site
  const result = (end, extra = {}) => ({ end, submitted, ...extra })
  const handoff = reason => result('handoff', { reason })
  // An evaluation hangs while a navigation waits for the server, so every limit is on the clock, not on a number of polls.
  const within = async (promise, ms) => {
    let timer
    try { return await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms, null) })]) } finally { clearTimeout(timer) }
  }
  const read = () => within(readPage(cdp, STATE_EXPR), 1000)
  const pending = new Set() // requests with no answer yet
  cdp.onEvent(({ method, params }) => {
    if (method === 'Network.requestWillBeSent' && ['Document', 'XHR', 'Fetch'].includes(params.type)) pending.add(params.requestId)
    else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') pending.delete(params.requestId)
  })
  const fields = s => ORDER.filter(k => s[k])
  const loaderId = async () => (await cdp.send('Page.getFrameTree'))?.frameTree?.frame?.loaderId
  const open = async target => {
    await cdp.send('Page.navigate', { url: 'about:blank' }) // a new document even when only the fragment differs
    await cdp.send('Page.navigate', { url: target })
  }
  // Loading and after a submit: a CAPTCHA or a field not typed yet, the typed field coming back, or a page that stays without any field.
  const next = async (typed, lastDoc) => {
    let quiet = 0
    let seen = null
    let over = false
    const poll = () => { if (over) throw new Error('BROWSER_SIGN_IN_SETTLED'); return read() }
    const found = await within(settlePage({ read: poll, sleep, settleMs, pollMs, accept: s => {
      seen = s
      if (!s.ready || s.href === 'about:blank') { quiet = 0; return false }
      const present = fields(s)
      if (s.captcha || present.some(k => !typed.has(k))) return true
      if (present.length) { quiet = 0; return s.invalid || (lastDoc !== null && s.doc !== lastDoc) }
      // No field: before the first submit the page may still be rendering, so wait the whole settle time.
      quiet += pollMs
      return typed.size > 0 && quiet >= stableMs
    } }).catch(() => null), settleMs)
    over = true
    if (!found && typed.size && pending.size) return null // a submit still unanswered has not settled, however unchanged the page looks
    return found ?? (seen?.ready && seen.href !== 'about:blank' ? seen : null)
  }

  const typed = new Set()
  const secrets = []
  const receivers = new Set() // documents that received a value
  try {
    step('OPEN')
    await open(url)
    let state = await next(typed, null)
    if (!state) return handoff('timeout')
    if (!state.captcha && !fields(state).length) return result('no_login_form')
    step('SETTLED')
    for (let submits = 0; ; submits++) {
      if (!alive()) return result('aborted')
      if (state.captcha) return handoff('captcha_or_human_required')
      if (!fields(state).length) break
      if (!state.top || !state.origin.startsWith('https://') || state.otherForm) return handoff('unknown_page')
      const wanted = fields(state).filter(k => !typed.has(k))
      if (!wanted.length) return handoff('rejected') // never typed a second time
      if (submits >= 4) return handoff('unknown_page')
      // A code goes alone; a user name and password may share a page.
      for (const kind of wanted.includes('otp') ? ['otp'] : wanted) {
        step(kind === wanted[0] || wanted.includes('otp') ? 'FILL' : 'NEXT_FIELD')
        const creds = await acquire(state.origin)
        if (!alive()) return result('aborted') // a late answer is dropped, never typed
        if (!creds) return result('unavailable')
        if (!creds.ok) return result('module', { status: STATUS[creds.outcome] ?? 'credential_error' })
        const value = kind === 'user' ? creds.username : kind === 'password' ? creds.password : creds.totpCode
        if (typeof value !== 'string' || !value) return handoff(kind === 'otp' ? 'totp_required' : 'failed')
        const objectId = (await cdp.send('Runtime.evaluate', { expression: fieldExpr(kind) }))?.result?.objectId
        if (!objectId) return handoff('unknown_page')
        step('VALUE')
        receivers.add(await loaderId())
        if (kind !== 'user') secrets.push(value)
        const written = await cdp.send('Runtime.callFunctionOn', { objectId, functionDeclaration: WRITE, arguments: [{ value: state.origin }, { value }], returnByValue: true }).catch(() => null)
        if (written?.result?.value !== true) return handoff('unknown_page')
        typed.add(kind)
      }
      await cdp.send('Page.bringToFront').catch(() => {})
      pending.clear()
      if (typed.has('password')) submitted = true
      for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) })
      step('ENTER')
      const after = await next(typed, state.doc)
      if (!after) return handoff('timeout')
      if (after.invalid && fields(after).length) return handoff('rejected')
      step('SETTLED')
      state = after
    }
    if (!submitted) return handoff('unknown_page')
    step('FORM_GONE')
    if (holdsSecret(state.href, secrets)) return handoff('failed')
    // A single-page site hides the form instead of leaving it: the value is still in that document, so load the page again.
    if (receivers.has(await loaderId())) {
      step('RELOAD')
      await open(state.href)
      state = await next(typed, null)
      if (!state) return handoff('timeout')
      if (state.captcha || fields(state).length || holdsSecret(state.href, secrets)) return handoff('failed')
      step('RELOADED')
    }
    if (!alive()) return result('aborted')
    await cdp.send('Page.resetNavigationHistory')
    return result('passed', { url: state.href })
  } catch { return handoff('failed') } // an error message could echo a value: report the reason only
}
