import { createServer, request as httpRequest } from 'node:http'
import { readFile } from 'node:fs/promises'
import { json } from './http-response.mjs'
import { KEEP_ALIVE_TIMEOUT_MS } from './http-server.mjs'
import { respondHttpError } from './http-errors.mjs'

function endToEndHeaders(headers) {
  const omitted = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
    ...String(headers.connection ?? '').toLowerCase().split(',').map(value => value.trim())])
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !omitted.has(name)))
}

// SEC-049: name the TCP peer to the business process, which decides the Owner. A socket of this container (listed in this
// network namespace's /proc/net/tcp; the listener is IPv4 only) also names its user. Client-sent copies of both headers are dropped.
const PEER_HEADERS = ['x-bellteam-peer', 'x-bellteam-peer-uid']
const procEntry = (address, port) => `${address.split('.').reverse().map(part => Number(part).toString(16).padStart(2, '0')).join('')}:${port.toString(16).padStart(4, '0')}`.toUpperCase()
export async function socketPeer(socket, readTable = () => readFile('/proc/net/tcp', 'utf8')) {
  const peer = { 'x-bellteam-peer': socket.remoteAddress ?? '' }
  let table
  try { table = await readTable() } catch { return { ...peer, 'x-bellteam-peer-uid': 'unknown' } }
  const local = procEntry(socket.remoteAddress ?? '', socket.remotePort ?? 0), remote = procEntry(socket.localAddress ?? '', socket.localPort ?? 0)
  const uids = new Set(table.split('\n').map(line => line.trim().split(/\s+/u)).filter(field => field[1] === local && field[2] === remote).map(field => field[7]))
  return uids.size === 0 ? peer : { ...peer, 'x-bellteam-peer-uid': uids.size === 1 ? [...uids][0] : 'unknown' }
}

// a487: the browser UI has ended. Every page that is not /api/* or /healthz answers this one plain notice (no session read, no file);
// everything the native apps call (/api/*, /healthz) is forwarded as before. The version header lets the exchange tests and the train check see which gateway answers.
const endedPage = (lang, title, heading, body, site) => Buffer.from(`<!doctype html>
<html lang="${lang}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body>
<h1>${heading}</h1>
<p>${body}</p>
<p><a href="https://bellteam.kitepon.dev/">${site}</a></p>
</body>
</html>
`)
const SOURCE_LINK = '<a href="https://github.com/kitepon/BellTeam">https://github.com/kitepon/BellTeam</a>'
const ENDED_NOTICE_JA = endedPage('ja', 'BellTeamのブラウザ版は終了しました', 'BellTeamのブラウザ版は終了しました。',
  `BellTeamはアプリ（iPhone・iPad・Mac・Windows・Linux・Android）でお使いください。非商用で無料で使うには、公開されているソースコード（${SOURCE_LINK}）から自分でビルドしてください。BellTeam本体のソースコードはMITライセンスです。サーバーに同梱するLatticeはPolyForm Noncommercial 1.0.0で、非商用の利用は無料です。BellTeamの購読中は、BellTeamの一部として業務にも使えます。それ以外の商用利用には、別途ライセンスが必要です。`,
  'BellTeamの案内ページ（https://bellteam.kitepon.dev/）')
const ENDED_NOTICE_EN = endedPage('en', 'The BellTeam browser version has ended', 'The BellTeam browser version has ended.',
  `Please use the BellTeam apps (iPhone, iPad, Mac, Windows, Linux and Android). For noncommercial use, you can use BellTeam for free by building it yourself from the public source code (${SOURCE_LINK}). BellTeam's source code is MIT-licensed. The server also bundles Lattice, licensed under PolyForm Noncommercial 1.0.0, which is free for noncommercial use. While your BellTeam subscription is active, you may also use it for business as part of BellTeam. Any other commercial use requires a separate license.`,
  'BellTeam website (https://bellteam.kitepon.dev/)')
// Japanese only when the most preferred language is ja; entries with q=0 or a non-numeric q are ignored, ties keep header order.
function prefersJapanese(header = '') {
  let best = '', weight = 0
  for (const entry of header.split(',')) {
    const [tag, ...params] = entry.split(';').map(part => part.trim().toLowerCase())
    const q = params.find(part => part.startsWith('q='))
    const value = q ? Number(q.slice(2)) : 1
    if (tag && value > weight) { best = tag; weight = value }
  }
  return best === 'ja' || best.startsWith('ja-')
}
function endedNotice(request, response, assetVersion) {
  const notice = prefersJapanese(request.headers['accept-language']) ? ENDED_NOTICE_JA : ENDED_NOTICE_EN
  response.writeHead(410, { 'content-type': 'text/html; charset=utf-8', 'content-length': notice.length, 'cache-control': 'no-store', 'x-bellteam-gateway-version': assetVersion })
  response.end(request.method === 'HEAD' ? undefined : notice)
}

// The second path is the private provider ingress (runtime/auth-mediation-child.md): fixed, no query, no credentials. Same literal as PROVIDER_PATH in the Body.
const WS_UPGRADE_PATH = /^\/api\/browser\/sessions\/[^/]+\/ws$|^\/api\/auth-mediation\/provider$/u

// Only the business process authenticates requests and owns accepted work.
export function createHttpGateway({ socketPath, assetVersion = Date.now().toString(36) }) {
  const streams = new Set(), peers = new WeakMap()
  let closing = null, stopping = false
  const server = createServer(async (request, response) => {
    let connected = false
    const unavailable = () => {
      if (response.destroyed) return
      if (response.headersSent) return response.destroy()
      json(response, connected ? 502 : 503, { error: connected ? 'GATEWAY_RESPONSE_UNKNOWN' : 'GATEWAY_UPSTREAM_UNAVAILABLE' })
    }
    let url
    try { url = new URL(request.url, 'http://bellteam.local') }
    catch (error) { return respondHttpError(request, response, error) }
    const { pathname } = url
    if (pathname !== '/healthz' && !pathname.startsWith('/api/')) return endedNotice(request, response, assetVersion)
    let peer = peers.get(request.socket)
    if (!peer) peers.set(request.socket, peer = socketPeer(request.socket))
    const peerHeaders = await peer
    if (response.destroyed) return
    const upstream = httpRequest({ socketPath, method: request.method, path: request.url,
      headers: { ...endToEndHeaders(Object.fromEntries(Object.entries(request.headers).filter(([name]) => !PEER_HEADERS.includes(name)))), ...peerHeaders },
    }, incoming => {
      incoming.on('error', unavailable)
      response.writeHead(incoming.statusCode, endToEndHeaders(incoming.headers))
      if (incoming.headers['content-type']?.startsWith('text/event-stream')) {
        if (stopping) return response.destroy()
        streams.add(response)
        response.once('close', () => streams.delete(response))
      }
      incoming.pipe(response)
    })
    upstream.once('socket', socket => {
      if (socket.connecting) socket.once('connect', () => { connected = true })
      else connected = true
    })
    upstream.once('error', unavailable)
    response.once('close', () => upstream.destroy())
    request.once('aborted', () => upstream.destroy())
    request.pipe(upstream)
  })
  server.on('upgrade', async (request, socket, head) => {
    let url
    try { url = new URL(request.url, 'http://bellteam.local') }
    catch { socket.destroy(); return }
    if (stopping || !WS_UPGRADE_PATH.test(url.pathname) || url.pathname.endsWith('/provider') && request.url !== url.pathname) {
      socket.write('HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    socket.once('error', () => socket.destroy()) // a reset while the peer lookup awaits would otherwise be an unhandled 'error'
    const peerHeaders = await socketPeer(socket)
    if (socket.destroyed || stopping) return socket.destroy()
    const cleanHeaders = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !PEER_HEADERS.includes(name.toLowerCase())))
    const upstream = httpRequest({
      socketPath,
      method: 'GET',
      path: request.url,
      headers: { ...cleanHeaders, ...peerHeaders, connection: 'Upgrade', upgrade: 'websocket' },
    })
    upstream.once('error', () => {
      if (!socket.destroyed) socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      socket.destroy()
    })
    upstream.once('response', res => {
      if (!socket.destroyed) {
        socket.write(`HTTP/1.1 ${res.statusCode || 401} ${res.statusMessage || 'Rejected'}\r\nConnection: close\r\n\r\n`)
      }
      res.resume()
      socket.destroy()
    })
    upstream.once('upgrade', (res, upstreamSocket, upstreamHead) => {
      if (stopping || socket.destroyed) {
        upstreamSocket.destroy()
        socket.destroy()
        return
      }
      const rawLines = ['HTTP/1.1 101 Switching Protocols']
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) for (const item of v) rawLines.push(`${k}: ${item}`)
        else if (v !== undefined) rawLines.push(`${k}: ${v}`)
      }
      rawLines.push('\r\n')
      socket.write(rawLines.join('\r\n'))
      if (head?.length) upstreamSocket.write(head)
      if (upstreamHead?.length) socket.write(upstreamHead)
      streams.add(socket)
      streams.add(upstreamSocket)
      const cleanup = () => {
        streams.delete(socket)
        streams.delete(upstreamSocket)
        socket.destroy()
        upstreamSocket.destroy()
      }
      socket.once('close', cleanup)
      socket.once('error', cleanup)
      upstreamSocket.once('close', cleanup)
      upstreamSocket.once('error', cleanup)
      upstreamSocket.pipe(socket)
      socket.pipe(upstreamSocket)
    })
    upstream.end()
  })
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS
  const close = () => {
    closing ??= new Promise((resolve, reject) => {
      stopping = true
      // A broken SSE stream invokes the existing client reconnect path; EOF does not.
      for (const response of streams) response.destroy()
      const reap = setInterval(() => server.closeIdleConnections(), 50)
      server.once('close', () => clearInterval(reap))
      server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve())
      server.closeIdleConnections()
    })
    return closing
  }
  return { server, close }
}
