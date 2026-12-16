// Google auto-relogin on the unified owner profile. Contract: docs/architecture/modules/browser/README.md ("Google 自動再ログイン").
// Internal only (never an MCP tool or HTTP route). Secrets travel through CDP Input.insertText alone: never in an expression, an error, a log or a result.

const ORIGIN = 'https://accounts.google.com'
const FIELDS = {
  email: 'input[type="email"]',
  password: 'input[type="password"]',
  totp: 'input[name="totpPin"], input#totpPin',
}
const STATE_EXPR = `(() => {
  const vis = e => !!e && e.getClientRects().length > 0
  const has = s => vis(document.querySelector(s))
  return {
    href: location.href, top: window.top === window,
    email: has(${JSON.stringify(FIELDS.email)}), password: has(${JSON.stringify(FIELDS.password)}), totp: has(${JSON.stringify(FIELDS.totp)}),
    captcha: !!document.querySelector('iframe[src*="recaptcha"], iframe[title*="reCAPTCHA"], #captchaimg, input[name="ca"]'),
    totpOption: !!document.querySelector('[data-challengetype="6"]'),
  }
})()`
// The origin check and the focus are one evaluation, so the page cannot change between them.
const focusExpr = field => `(() => {
  if (location.origin !== ${JSON.stringify(ORIGIN)} || window.top !== window) return false
  const e = [...document.querySelectorAll(${JSON.stringify(FIELDS[field])})].find(x => x.getClientRects().length > 0)
  if (!e) return false
  e.focus(); e.select?.(); return true
})()`
const CLICK_TOTP_OPTION = `(() => { if (location.origin !== ${JSON.stringify(ORIGIN)}) return false; const e = document.querySelector('[data-challengetype="6"]'); if (!e) return false; e.click(); return true })()`

const fail = reason => ({ ok: false, reason })

export function createGoogleLogin({ googleAutoLogin = null, sleep = ms => new Promise(r => setTimeout(r, ms)), settleMs = 10_000, pollMs = 250 } = {}) {
  return async function ensureGoogleLogin({ cdp }) {
    const evaluate = async expression => (await cdp.send('Runtime.evaluate', { expression, returnByValue: true }))?.result?.value
    const read = () => evaluate(STATE_EXPR)
    const signature = s => JSON.stringify([s.href, s.email, s.password, s.totp, s.captcha, s.totpOption])
    const type = async (field, text) => {
      if (!await evaluate(focusExpr(field))) return false
      await cdp.send('Input.insertText', { text })
      for (const t of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type: t, key: 'Enter', windowsVirtualKeyCode: 13 })
      return true
    }
    try {
      let state = await read()
      let url = new URL(state.href)
      if (url.origin !== ORIGIN) return url.protocol === 'https:' && /(^|\.)google\.com$/u.test(url.hostname) ? { ok: true, reason: 'already_signed_in' } : fail('failed')
      if (!state.top) return fail('failed')

      let creds = null
      const filled = new Set()
      for (let step = 0; step < 8; step++) {
        url = new URL(state.href)
        if (url.origin !== ORIGIN) return { ok: true, reason: 'logged_in' }
        if (state.captcha || /\/challenge\/(recaptcha|ipp|dp|bc|iap|ootp)/u.test(url.pathname)) return fail('captcha_or_human_required')

        const field = state.password ? 'password' : state.totp ? 'totp' : state.email ? 'email' : null
        const pickTotp = !field && state.totpOption && /\/challenge\/selection/u.test(url.pathname)
        if (!field && !pickTotp) {
          // Nothing to type and nothing we know: at first look it means signed in (an account page), later it is a challenge we do not handle.
          return step === 0 ? { ok: true, reason: 'already_signed_in' } : fail('captcha_or_human_required')
        }
        if (field && filled.has(field)) return fail('failed') // the same field came back: wrong value, never retried
        // A rejected acquire (child error code, AUTH_MEDIATION_UNAVAILABLE) is unavailable credentials: the caller falls back to the Owner handoff.
        creds ??= await googleAutoLogin?.().catch(() => null)
        if (!creds?.ok) return fail('credentials_unavailable')

        if (pickTotp) { // challenge list: the authenticator app is the only one we can answer
          if (!creds.totpCode) return fail('totp_required')
          if (!await evaluate(CLICK_TOTP_OPTION)) return fail('captcha_or_human_required')
        } else {
          const value = field === 'email' ? creds.username : field === 'password' ? creds.password : creds.totpCode
          if (typeof value !== 'string' || !value) return fail(field === 'totp' ? 'totp_required' : 'credentials_unavailable')
          if (!await type(field, value)) return fail('failed')
          filled.add(field)
        }
        const before = signature(state)
        const until = Date.now() + settleMs
        do { await sleep(pollMs); state = await read() } while (signature(state) === before && Date.now() < until)
        if (signature(state) === before) return fail('failed')
      }
      return fail('failed')
    } catch { return fail('failed') } // an error message could echo a value: report the reason only
  }
}
