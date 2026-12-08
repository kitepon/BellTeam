import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from '../http-response.mjs'
import { isLocalHostname } from '../server-address.mjs'
import { createKeyholes } from './vendor/login-billing-0.31.1/dist/server/index.js'

export const DEVICE_ROLE_BASE = '/api/device-roles'
const APP_ID = 'dev.kitepon.bellbot'
const ROUTES = new Set(['me', 'start', 'accept', 'recovery', 'recover', 'leave'].map(name => `${DEVICE_ROLE_BASE}/keys/${name}`))
const BODY_LIMIT = 4 * 1024
const REQUESTS_PER_MINUTE = 120

function requestOrigin(host, peer, configuredUrl) {
  if (typeof host !== 'string' || /[\s/\\@?#]/u.test(host)) return null
  const local = URL.parse(`http://${host}`)
  const secure = URL.parse(`https://${host}`)
  const configured = typeof configuredUrl === 'string' ? URL.parse(configuredUrl) : null
  if (secure && secure.origin === configured?.origin) return secure.origin
  if (local && isLocalHostname(local.hostname) && isLocalHostname(peer)) return local.origin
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
async function handleSignedRequest(directory, origin, request) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(directory, 'registry.sqlite'), { timeout: 5000 })
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS keyholes (key TEXT PRIMARY KEY, entry TEXT NOT NULL, role TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS keyholes_entry ON keyholes (entry);
      CREATE TABLE IF NOT EXISTS replay (id TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS replay_expiry ON replay (until_ms);
      BEGIN IMMEDIATE;
    `)
    const result = await createKeyholes({ appId: APP_ID, origin, store: keyholeStore(db) }).handle(request)
    db.exec(result.status < 500 ? 'COMMIT' : 'ROLLBACK')
    return result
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
    const count = peers.get(peer) ?? 0
    if (count >= REQUESTS_PER_MINUTE) {
      response.setHeader('retry-after', String(Math.ceil((windowEnds - now) / 1000)))
      return json(response, 429, { error: 'rate_limited' })
    }
    peers.set(peer, count + 1)
    try {
      const body = await readBody(request)
      if (body === null) {
        response.setHeader('connection', 'close')
        return json(response, 413, { error: 'payload_too_large' })
      }
      const signed = { method: request.method, path: request.url, headers: { 'login-billing-key': request.headers['login-billing-key'] }, body }
      const handling = pending.then(() => handleSignedRequest(directory, origin, signed))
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
