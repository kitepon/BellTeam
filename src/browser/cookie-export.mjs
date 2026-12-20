// browser-cookie-export (docs/architecture/modules/browser/cookie-export.md): on a consumer's request marker, copy the signed-in Google cookies of the reserved
// Gemini profile into an inbox directory. In-process only: no route, no MCP tool, no seat surface. Developer builds only (developerAccessAllowed).
// The Body (uid 1001) never touches the inbox itself: every read, delete and write runs as the user place (uid 1000) through seatRun, the cookie bytes on stdin only.

export const DEFAULT_COOKIE_INBOX = '/srv/bellteam/shared/tools/internal-extras/cookie-inbox'
const URLS = ['https://www.google.com/', 'https://accounts.google.com/']
// The five required cookies are all domain cookies of .google.com, which every google.com subdomain already receives; host-only subdomain cookies are not exported.
const DOMAINS = new Set(['.google.com', 'google.com'])
const REQUIRED = ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID']
const COOKIE_FILE = 'google-session.json'
const RESULT_FILE = 'last-export.json'
const REQUEST_FILE = 'export-request'

// Consume the marker: its first line (id characters only) is the requestId. A symlinked inbox or marker is never followed.
const TAKE_SCRIPT = `set -eu; d=$1; f=$d/$2
{ [ -d "$d" ] && [ ! -L "$d" ]; } || { echo "ERR NODIR"; exit 0; }
{ [ -f "$f" ] && [ ! -L "$f" ]; } || { echo "NONE"; exit 0; }
id=$(head -n1 -- "$f" | head -c 128 | tr -cd 'A-Za-z0-9._:-')
rm -f -- "$f"; printf 'REQ %s\\n' "$id"`
// mktemp is O_EXCL mode 0600; mv -T replaces the name itself (a symlink there is replaced, never followed). Nothing is left behind on failure.
const PUT_SCRIPT = `set -eu; umask 077; d=$1
{ [ -d "$d" ] && [ ! -L "$d" ]; } || exit 3
tmp=$(mktemp -- "$d/.cookie-export.XXXXXX"); trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp"; mv -fT -- "$tmp" "$d/$2"; trap - EXIT`

export function createCookieExport({ geminiTab, sourceBotId, developerAccessAllowed, seatRun, inboxDir = DEFAULT_COOKIE_INBOX, pollMs = 30_000, now = () => Date.now(), log = () => {} }) {
  const enabled = developerAccessAllowed === true && Boolean(geminiTab && sourceBotId && seatRun)
  const status = { state: enabled ? 'Idle' : 'Disabled', lastOkAt: null, lastReason: null, count: 0 }
  let timer = null, flight = null, stopped = false

  const sh = (script, args, input) => seatRun('bash', ['-c', script, '_', ...args], { acceptNonzero: true, maxBuffer: 64 * 1024, ...(input === undefined ? {} : { input }) })
  async function put(name, text) {
    const res = await sh(PUT_SCRIPT, [inboxDir, name], text)
    if (res.code !== 0) throw new Error('write_failed')
  }
  async function record(requestId, result) {
    status.lastReason = result.ok ? null : result.reason
    const body = { schema: 1, requestId, at: new Date(now()).toISOString(), ok: result.ok, ...(result.ok ? { count: result.count, expiresAt: result.expiresAt } : { reason: result.reason }) }
    await put(RESULT_FILE, JSON.stringify(body)).catch(() => log('cookie-export result not written'))
    return result
  }

  async function run(requestId) {
    let fork
    try {
      try { fork = await geminiTab.acquireFork({ botId: sourceBotId, forkId: 'cookie-export' }) } catch { return await record(requestId, { ok: false, reason: 'slot_unavailable' }) }
      let cookies
      try { cookies = (await fork.cdp.send('Network.getCookies', { urls: URLS }))?.cookies } catch { return await record(requestId, { ok: false, reason: 'cdp_failed' }) }
      const kept = (Array.isArray(cookies) ? cookies : []).filter(c => c && typeof c.name === 'string' && DOMAINS.has(String(c.domain).toLowerCase()))
      const live = c => c.session === true || !(c.expires > 0) || c.expires * 1000 > now()
      const required = REQUIRED.map(name => kept.find(c => c.name === name && typeof c.value === 'string' && c.value !== '' && live(c)))
      if (required.some(c => !c)) return await record(requestId, { ok: false, reason: 'login_required' })
      const dated = required.filter(c => c.session !== true && c.expires > 0).map(c => c.expires)
      const expiresAt = dated.length ? Math.min(...dated) : null
      try { await put(COOKIE_FILE, JSON.stringify(kept)) } catch { return await record(requestId, { ok: false, reason: 'write_failed' }) }
      status.lastOkAt = now(); status.count = kept.length
      return await record(requestId, { ok: true, count: kept.length, expiresAt })
    } finally {
      await fork?.close?.().catch(() => {})
    }
  }

  // One export at a time: a second caller joins the flight (one fork).
  function exportGoogleSession({ requestId = '' } = {}) {
    if (!enabled || stopped) return Promise.resolve({ ok: false, reason: 'disabled' })
    if (flight) return flight
    status.state = 'Exporting'
    flight = run(requestId).finally(() => { flight = null; status.state = stopped ? 'Stopped' : 'Idle' })
    return flight
  }

  async function poll() {
    if (!enabled || stopped || flight) return null
    let res
    try { res = await sh(TAKE_SCRIPT, [inboxDir, REQUEST_FILE]) } catch { return null }
    const m = /^REQ ?(.*)$/mu.exec(res.stdout ?? '')
    return m ? exportGoogleSession({ requestId: m[1] }) : null
  }

  return {
    start() { if (enabled && !timer && !stopped) { timer = setInterval(() => { void poll().catch(() => {}) }, pollMs); timer.unref?.() } },
    async stop() { stopped = true; clearInterval(timer); timer = null; await flight?.catch(() => {}); status.state = enabled ? 'Stopped' : 'Disabled' },
    exportGoogleSession, poll,
    status: () => ({ ...status }),
  }
}
