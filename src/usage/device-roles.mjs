import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from '../http-response.mjs'
import { isLocalHostname } from '../server-address.mjs'
import { createKeyholes } from './vendor/login-billing-0.31.13/dist/server/index.js'

export const DEVICE_ROLE_BASE = '/api/device-roles'
const APP_ID = 'dev.kitepon.bellbot'
const ROUTES = new Set(['me', 'start', 'accept', 'recovery', 'recover', 'leave', 'others'].map(name => `${DEVICE_ROLE_BASE}/keys/${name}`))
const BODY_LIMIT = 4 * 1024
const REQUESTS_PER_MINUTE = 120
// SEC-174: new keyhole rows are capped per day (the window resets by time, so a full day never locks new devices out for good).
const NEW_ROWS_PER_DAY = 1000
const DAY_MS = 86_400_000

function requestOrigin(host, peer, configuredUrl) {
  if (typeof host !== 'string' || /[\s/\\@?#]/u.test(host)) return null
  const local = URL.parse(`http://${host}`)
  const secure = URL.parse(`https://${host}`)
  const configured = typeof configuredUrl === 'string' ? URL.parse(configuredUrl) : null
  if (secure && secure.origin === configured?.origin) return secure.origin
  // F8: a dual-stack listener reports a LAN client as ::ffff:192.168.x.y, which isLocalHostname alone rejects (key_invalid on home-LAN http://).
  if (local && isLocalHostname(local.hostname) && isLocalHostname(peer.replace(/^::ffff:/iu, ''))) return local.origin
  return null
}

function keyholeStore(db) {
  const keyhole = db.prepare('SELECT entry, role FROM keyholes WHERE key = ?')
  const keys = db.prepare('SELECT key, role FROM keyholes WHERE entry = ?')
  const removeKey = db.prepare('DELETE FROM keyholes WHERE key = ?')
  const setKey = db.prepare('INSERT OR REPLACE INTO keyholes (key, entry, role) VALUES (?, ?, ?)')
  const expire = db.prepare('DELETE FROM replay WHERE until_ms < ?')
  const remember = db.prepare('INSERT OR IGNORE INTO replay (id, until_ms) VALUES (?, ?)')
  return {
    keyhole: key => keyhole.get(key),
    keys: entry => keys.all(entry),
    write({ set, delete: removed }) {
      for (const key of removed) removeKey.run(key)
      for (const [key, { entry, role }] of set) setKey.run(key, entry, role)
    },
    useOnce(id, untilMs) {
      expire.run(Date.now())
      return remember.run(id, untilMs).changes === 1
    },
  }
}

// A complete library decision, including its reads and replay checks, must serialize across overlapping bodies.
// `decide(result)` runs after the library has verified the signature and before the commit; it returns a refusal Response or null.
async function handleSignedRequest(directory, origin, request, decide) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(directory, 'registry.sqlite'), { timeout: 5000 })
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS keyholes (key TEXT PRIMARY KEY, entry TEXT NOT NULL, role TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS keyholes_entry ON keyholes (entry);
      CREATE TABLE IF NOT EXISTS replay (id TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS replay_expiry ON replay (until_ms);
      CREATE TABLE IF NOT EXISTS growth (at_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS growth_at ON growth (at_ms);
      BEGIN IMMEDIATE;
    `)
    const rows = () => db.prepare('SELECT COUNT(*) AS n FROM keyholes').get().n
    const before = rows()
    const result = await createKeyholes({ appId: APP_ID, origin, store: keyholeStore(db) }).handle(request)
    let refusal = result.status < 500 ? await decide(result) : null
    const added = rows() - before
    if (!refusal && added > 0) {
      const now = Date.now()
      db.prepare('DELETE FROM growth WHERE at_ms < ?').run(now - DAY_MS)
      if (db.prepare('SELECT COUNT(*) AS n FROM growth').get().n + added > NEW_ROWS_PER_DAY) refusal = Response.json({ error: 'keyholes_full' }, { status: 429, headers: { 'retry-after': '3600' } })
      else for (let i = 0; i < added; i++) db.prepare('INSERT INTO growth (at_ms) VALUES (?)').run(now)
    }
    db.exec(!refusal && result.status < 500 ? 'COMMIT' : 'ROLLBACK')
    return refusal ?? result
  } finally {
    db.close()
  }
}

async function readBody(request) {
  if (Number(request.headers['content-length']) > BODY_LIMIT) return null
  const chunks = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > BODY_LIMIT) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export function createDeviceRoleApi({ root, publicUrl }) {
  const directory = join(root, 'state', 'device-roles')
  const peers = new Map()
  let windowEnds = 0, pending = Promise.resolve()
  return async (request, response, url) => {
    if (request.method !== 'POST' || !ROUTES.has(url.pathname) || request.url.split('?')[0] !== url.pathname) {
      return json(response, 404, { error: 'not_found' })
    }
    const peer = request.headers['x-bellteam-peer'] ?? request.socket.remoteAddress ?? ''
    const origin = requestOrigin(request.headers.host, peer, publicUrl())
    if (!origin || !request.headers['login-billing-key']) return json(response, 401, { error: 'key_invalid' })
    const now = Date.now()
    if (now >= windowEnds) {
      peers.clear()
      windowEnds = now + 60_000
    }
    try {
      const body = await readBody(request)
      if (body === null) {
        response.setHeader('connection', 'close')
        return json(response, 413, { error: 'payload_too_large' })
      }
      const signed = { method: request.method, path: request.url, headers: { 'login-billing-key': request.headers['login-billing-key'] }, body }
      // SEC-174: only a request whose signature the library accepted spends the peer budget; the refusal rolls its writes back.
      const decide = async result => {
        if (result.status === 401 && (await result.clone().json()).error === 'key_invalid') return null
        const count = peers.get(peer) ?? 0
        if (count >= REQUESTS_PER_MINUTE) return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': String(Math.ceil((windowEnds - Date.now()) / 1000)) } })
        peers.set(peer, count + 1)
        return null
      }
      const handling = pending.then(() => handleSignedRequest(directory, origin, signed, decide))
      pending = handling.catch(() => {})
      const result = await handling
      response.writeHead(result.status, Object.fromEntries(result.headers))
      response.end(Buffer.from(await result.arrayBuffer()))
    } catch {
      if (!response.headersSent && !response.destroyed) json(response, 500, { error: 'internal' })
      else response.destroy()
    }
  }
}
