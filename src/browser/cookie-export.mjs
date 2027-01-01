// browser-cookie-export (docs/architecture/modules/browser/cookie-export.md): on a consumer's request marker, copy the signed-in Google cookies of the reserved
// Gemini profile into an inbox directory. In-process only: no route, no MCP tool, no seat surface. Developer builds only (developerAccessAllowed).
// The Body (uid 1001) never touches the inbox itself: every read, delete and write runs as the user place (uid 1000) through seatRun, the cookie bytes on stdin only.

import { join } from 'node:path'
import { createRunner } from '../diagrams/runner.mjs'
import machine from './cookie-export.machine.json' with { type: 'json' }

// Derived from the Body's own install root, so a test or scratch Body never takes another install's marker.
export const cookieInboxDir = root => join(root, 'shared/tools/internal-extras/cookie-inbox')
const URLS = ['https://www.google.com/', 'https://accounts.google.com/']
// The five required cookies are domain cookies of .google.com. accounts.google.com host cookies (incl. __Host-*) are kept too, and so are the cookies of one
// consumer-named google.com host (marker line "host=") and of the host it settles on after redirects.
const DOMAINS = ['.google.com', 'google.com', 'accounts.google.com']
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.google\.com$/u
const ACCOUNTS = 'accounts.google.com'
const SSO_PATH = /^\/(CheckCookie|SetSID|RotateCookies)/iu
const STATE_EXPR = 'JSON.stringify({ href: location.href, host: location.hostname.toLowerCase(), path: location.pathname, ready: document.readyState === "complete", signIn: Boolean(document.querySelector(\'a[href*="accounts.google.com/ServiceLogin"]\')) })'
const validHost = value => typeof value === 'string' && value.length <= 128 && HOST_RE.test(value) && value !== ACCOUNTS
const REQUIRED = ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID']
const COOKIE_FILE = 'google-session.json'
const RESULT_FILE = 'last-export.json'
const REQUEST_FILE = 'export-request'

// Consume the marker: its first line (id characters only) is the requestId, an optional second line "host=<name>" names the warm-up host. A symlinked inbox or marker is never followed.
const TAKE_SCRIPT = `set -eu; d=$1; f=$d/$2
{ [ -d "$d" ] && [ ! -L "$d" ]; } || { echo "ERR NODIR"; exit 0; }
{ [ -f "$f" ] && [ ! -L "$f" ]; } || { echo "NONE"; exit 0; }
id=$(head -n1 -- "$f" | head -c 128 | tr -cd 'A-Za-z0-9._:-')
h=$(sed -n '2p' -- "$f" | head -c 200 | tr -cd 'A-Za-z0-9.=-')
rm -f -- "$f"; printf 'REQ %s\\nHOST %s\\n' "$id" "$h"`
// mktemp is O_EXCL mode 0600; mv -T replaces the name itself (a symlink there is replaced, never followed). Nothing is left behind on failure.
const PUT_SCRIPT = `set -eu; umask 077; d=$1
{ [ -d "$d" ] && [ ! -L "$d" ]; } || exit 3
tmp=$(mktemp -- "$d/.cookie-export.XXXXXX"); trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp"; mv -fT -- "$tmp" "$d/$2"; trap - EXIT`

export function createCookieExport({ geminiTab, sourceBotId, developerAccessAllowed, seatRun, inboxDir, pollMs = 30_000, warmPollMs = 250, warmLimitMs = 15_000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = () => Date.now(), log = line => console.warn(line) }) {
  const enabled = developerAccessAllowed === true && Boolean(geminiTab && sourceBotId && seatRun && inboxDir)
  const status = { lastOkAt: null, lastReason: null, count: 0 }
  let timer = null, flight = null
  // The state is cookie-export.machine.json; status() keeps its public names.
  const STATE_NAMES = { disabled: 'Disabled', idle: 'Idle', exporting: 'Exporting', stopping: 'Exporting', stopped: 'Stopped' }
  const runner = createRunner(machine, {
    guards: { unavailable: () => !enabled },
    actions: { startExport: ({ requestId, host }) => { flight = run(requestId, host).finally(() => { flight = null; runner.send({ type: 'FINISHED' }) }) } },
  })

  const sh = (script, args, input) => seatRun('bash', ['-c', script, '_', ...args], { acceptNonzero: true, maxBuffer: 64 * 1024, ...(input === undefined ? {} : { input }) })
  async function put(name, text) {
    const res = await sh(PUT_SCRIPT, [inboxDir, name], text)
    if (res.code !== 0) throw new Error('write_failed')
  }
  // diag: names and hostnames only (never a value, never a URL path).
  async function record(requestId, result, diag = {}) {
    status.lastReason = result.ok ? null : result.reason
    const body = { schema: 1, requestId, at: new Date(now()).toISOString(), ok: result.ok, ...(result.ok ? { count: result.count, expiresAt: result.expiresAt } : { reason: result.reason }), ...(diag.finalHost ? { finalHost: diag.finalHost } : {}), ...(diag.cookies ? { cookies: diag.cookies } : {}) }
    await put(RESULT_FILE, JSON.stringify(body)).catch(() => log('cookie-export result not written'))
    return result
  }

  // Navigate the fork to the named host and wait until it settles. Returns { finalHost } or { reason, finalHost? }. The first documents seen (about:blank, the Gemini page) and
  // the passive sign-in hops on accounts.google.com (CheckCookie, SetSID) are not a verdict.
  async function warm(cdp, host) {
    const nav = await cdp.send('Page.navigate', { url: `https://${host}/` })
    if (nav?.errorText) return { reason: 'cdp_failed' }
    let lastValid = null, stable = 0, lastHref = null
    for (let i = 0, max = Math.ceil(warmLimitMs / Math.max(warmPollMs, 1)); i < max; i += 1, await sleep(warmPollMs)) {
      let st
      try { st = JSON.parse((await cdp.send('Runtime.evaluate', { expression: STATE_EXPR, returnByValue: true }))?.result?.value) } catch { continue }
      if (!st || st.href === 'about:blank' || (st.host === 'gemini.google.com' && host !== st.host)) continue
      if (st.host === ACCOUNTS) {
        stable = st.href === lastHref ? stable + 1 : 1
        lastHref = st.href
        if (st.ready && !SSO_PATH.test(st.path) && stable >= 3) return { reason: 'login_required', finalHost: ACCOUNTS }
        continue
      }
      if (!HOST_RE.test(st.host)) continue
      lastValid = st.host
      if (!st.ready) continue
      return st.signIn ? { reason: 'login_required', finalHost: st.host } : { finalHost: st.host }
    }
    return { reason: 'cdp_failed', ...(lastValid ? { finalHost: lastValid } : {}) }
  }

  async function readCookies(cdp, urls) {
    try { return (await cdp.send('Storage.getCookies', {}))?.cookies } catch { return (await cdp.send('Network.getCookies', { urls }))?.cookies }
  }

  async function run(requestId, host) {
    let fork
    try {
      try { fork = await geminiTab.acquireFork({ botId: sourceBotId, forkId: 'cookie-export' }) } catch (error) {
        log(`cookie-export slot unavailable (${error?.code ?? 'UNKNOWN'}): ${String(error?.message).replace(/https?:\/\/\S+/g, '[url]').replace(/\s+/g, ' ').slice(0, 200)}`)
        return await record(requestId, { ok: false, reason: 'slot_unavailable' })
      }
      let finalHost = null
      if (validHost(host)) {
        let w
        try { w = await warm(fork.cdp, host) } catch { return await record(requestId, { ok: false, reason: 'cdp_failed' }) }
        if (w.reason) return await record(requestId, { ok: false, reason: w.reason }, w)
        finalHost = w.finalHost
      }
      const hosts = [...new Set([validHost(host) ? host : null, finalHost].filter(Boolean))]
      const allowed = new Set([...DOMAINS, ...hosts, ...hosts.map(h => '.' + h)])
      let cookies
      try { cookies = await readCookies(fork.cdp, [...URLS, ...hosts.map(h => `https://${h}/`)]) } catch { return await record(requestId, { ok: false, reason: 'cdp_failed' }, { finalHost }) }
      const live = c => c.session === true || !(c.expires > 0) || c.expires * 1000 > now()
      const kept = (Array.isArray(cookies) ? cookies : []).filter(c => c && typeof c.name === 'string' && allowed.has(String(c.domain).toLowerCase()) && live(c))
      const names = kept.map(c => ({ name: String(c.name).slice(0, 128), domain: String(c.domain).toLowerCase().slice(0, 253) })).sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name))
      const diag = { cookies: names, ...(finalHost ? { finalHost } : {}) }
      const required = REQUIRED.map(name => kept.find(c => c.name === name && typeof c.value === 'string' && c.value !== ''))
      if (required.some(c => !c)) return await record(requestId, { ok: false, reason: 'login_required' }, diag)
      const dated = required.filter(c => c.session !== true && c.expires > 0).map(c => c.expires)
      const expiresAt = dated.length ? Math.min(...dated) : null
      try { await put(COOKIE_FILE, JSON.stringify(kept)) } catch { return await record(requestId, { ok: false, reason: 'write_failed' }, diag) }
      status.lastOkAt = now(); status.count = kept.length
      return await record(requestId, { ok: true, count: kept.length, expiresAt }, diag)
    } finally {
      await fork?.close?.().catch(() => {})
    }
  }

  // One export at a time: a second caller joins the flight (one fork).
  function exportGoogleSession({ requestId = '', host = '' } = {}) {
    if (runner.value === 'idle') runner.send({ type: 'REQUEST', requestId, host })
    return runner.value === 'exporting' ? flight : Promise.resolve({ ok: false, reason: 'disabled' })
  }

  async function poll() {
    if (runner.value !== 'idle') return null
    let res
    try { res = await sh(TAKE_SCRIPT, [inboxDir, REQUEST_FILE]) } catch { return null }
    const out = res.stdout ?? ''
    const m = /^REQ ?(.*)$/mu.exec(out)
    const h = /^HOST host=(.*)$/mu.exec(out)
    return m ? exportGoogleSession({ requestId: m[1], host: h?.[1] ?? '' }) : null
  }

  return {
    start() { if (['idle', 'exporting'].includes(runner.value) && !timer) { timer = setInterval(() => { void poll().catch(() => {}) }, pollMs); timer.unref?.() } },
    async stop() { runner.send({ type: 'STOP' }); clearInterval(timer); timer = null; await flight?.catch(() => {}) },
    exportGoogleSession, poll,
    status: () => ({ state: STATE_NAMES[runner.value], ...status }),
  }
}
