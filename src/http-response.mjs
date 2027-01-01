import { createHash } from 'node:crypto'
import { gzip as gzipCallback } from 'node:zlib'
import { promisify } from 'node:util'

// 塊ごとに文字へ直すと、塊の境目で割れた日本語が化けるので、全部つないでから読む。
export async function readJson(request, maxBytes = 16 * 1024 * 1024) {
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > maxBytes) throw new Error('REQUEST_TOO_LARGE')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new Error('INVALID_JSON') }
}

// a115 (CSRF): another site's page can make the Owner's browser send a write (its cookies attached). Browsers mark it with
// Sec-Fetch-Site; older ones only with Origin, and only a simple content type skips the CORS preflight. Apps and seats send neither header.
// a128: a browser without Sec-Fetch-Site (Safari < 16.4) still sends Origin on every cross-origin write, bodyless ones included:
// an Origin that is neither this request's own Host nor the configured public URL is refused too. Apps and seats send no Origin.
const SIMPLE_TYPES = ['text/plain', 'multipart/form-data', 'application/x-www-form-urlencoded']
export function crossSiteWrite({ method, headers }, publicOrigin = null) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return false
  const site = headers['sec-fetch-site'], type = headers['content-type']?.split(';')[0].trim().toLowerCase()
  if (site !== undefined) return site !== 'same-origin' && site !== 'none' || headers.origin !== undefined && SIMPLE_TYPES.includes(type)
  if (headers.origin === undefined) return false
  let origin
  try { origin = new URL(headers.origin) } catch { return true } // "null" and malformed origins are never this site
  return origin.host !== headers.host && origin.origin !== publicOrigin
}

export function json(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

// A list or page apps read again and again: gzip when accepted, and 304 for an unchanged body (F10, read-light.md D7).
const gzipAsync = promisify(gzipCallback)
// etag -> the gzip of that body: apps read in pairs a few ms apart and most reads repeat an unchanged body, so one gzip serves them.
// It runs off the Body's main loop; gzipSync held every other request for the length of each list.
const zipped = new Map()
const ZIPPED_KEPT = 16, ZIPPED_MAX_BODY = 512 * 1024
// keep: false for a body asked for once (an older page, named rows), so it does not push out the bodies read again.
export const newestPage = url => !['before', 'after', 'before_at', 'after_at', 'ids'].some(name => url.searchParams.has(name))
export async function sendList(request, response, value, { keep = true } = {}) {
  const body = Buffer.from(JSON.stringify(value))
  const etag = `W/"${createHash('sha1').update(body).digest('base64url')}"`
  const headers = { etag, 'cache-control': 'no-store', vary: 'accept-encoding, accept-language' }
  if (request.headers['if-none-match'] === etag) { response.writeHead(304, headers); return response.end() }
  const gzip = /\bgzip\b/u.test(request.headers['accept-encoding'] ?? '')
  let out = body
  if (gzip) {
    let work = zipped.get(etag)
    if (!work) {
      work = gzipAsync(body)
      if (keep && body.length <= ZIPPED_MAX_BODY) {
        zipped.set(etag, work)
        work.catch(() => zipped.delete(etag))
        if (zipped.size > ZIPPED_KEPT) zipped.delete(zipped.keys().next().value)
      }
    }
    out = await work
  }
  response.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': out.length, ...(gzip ? { 'content-encoding': 'gzip' } : {}) })
  response.end(out)
}
