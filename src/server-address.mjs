// 直接接続では、同じマシンとLANのHTTPを使える。
export function isLocalHostname(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (host === '::1' || /^(?:fc|fd)[\da-f]{2}:/u.test(host) || /^fe[89ab][\da-f]:/u.test(host)) return true
  const parts = host.split('.').map(Number)
  if (/^\d+\.\d+\.\d+\.\d+$/u.test(host) && parts.every(n => n >= 0 && n <= 255)) {
    const [a, b] = parts
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254)
  }
  return /^[a-z][a-z\d-]*$/u.test(host)
}

export function isSupportedServerURL(value) {
  let url
  try { url = value instanceof URL ? value : new URL(value) } catch { return false }
  return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/'
    && (url.protocol === 'https:' || (url.protocol === 'http:' && isLocalHostname(url.hostname)))
}

// SEC-177: a DNS-rebinding page makes the browser send the attacker's own Host name to a listener that only trusts "who can reach me".
// Returns null when the request may continue, else the refusal code (answered 421, never 403: Claude Code records a 403 as "needs auth", seat-mcp.mjs).
// owner: the Owner listener (peer = web gateway) in local mode answers only a local Host or the configured public host; /healthz is left alone
//   (it reads nothing and monitors call it by any name); a request without Host is a direct caller of the private socket and judged as before.
// loopback: the internal and remote-seat listeners answer only a loopback Host and never a request carrying Origin (browsers send it, seats do not).
//   port: the listener's own port, required for the internal listener. The remote-seat listener's Host carries the terminal-side port of the
//   reverse forward (remote-seat-ingress.md RS05/RS14), so it checks the loopback name only.
export function hostRefusal(request, { kind, local = false, publicHost = null, port = null }) {
  const raw = request.headers.host
  if (kind === 'owner' && raw === undefined) return null
  let url
  try { url = new URL(`http://${raw}`) } catch { return 'HOST_NOT_ALLOWED' }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  if (kind === 'owner') {
    if (!local || request.url === '/healthz') return null
    return isLocalHostname(hostname) || hostname === publicHost ? null : 'HOST_NOT_ALLOWED'
  }
  if (request.headers.origin !== undefined) return 'ORIGIN_NOT_ALLOWED'
  if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) return 'HOST_NOT_ALLOWED'
  if (port !== null && Number(url.port || 80) !== port) return 'HOST_NOT_ALLOWED'
  return null
}
