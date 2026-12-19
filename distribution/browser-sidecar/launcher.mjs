#!/usr/bin/env node
// On-demand isolated GUI Chromium launcher over Xvfb (never --headless, avoiding Google login blocks).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { chmod, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

const PROFILES_ROOT = process.env.BELLTEAM_BROWSER_PROFILES ?? '/srv/bellteam/state/browser-profiles'
const SOCKET_PATH = process.env.BELLTEAM_BROWSER_SOCKET ?? '/run/bellteam-browser/sidecar.sock'
const CHROMIUM_BIN = process.env.CHROMIUM_BIN ?? '/usr/bin/chromium'
const LISTEN = process.env.BELLTEAM_BROWSER_LISTEN ?? null // host:port; set by compose.browser-sidecar.yaml so the parent reaches us over the project network
// The launcher's own CDP link leaves from this loopback address: entrypoint.sh lets only 127.0.0.2 -> 127.0.0.1 through lo, so page traffic to 127.0.0.1 is refused.
const CDP_SOURCE = process.env.BELLTEAM_BROWSER_CDP_SOURCE ?? '127.0.0.2'
const MAX_INSTANCES = Number(process.env.BELLTEAM_BROWSER_MAX_PROFILES ?? 16) // one slot per Gemini seat (~7) + owner + up to 8 Bot sessions; eviction kills a live slot, so size it above that
const UPLOADS_ROOT = resolve(process.env.BELLTEAM_BROWSER_UPLOADS ?? '/tmp/bellteam-uploads')
const DOWNLOADS_ROOT = resolve(process.env.BELLTEAM_BROWSER_DOWNLOADS ?? '/tmp/bellteam-downloads')
const MAX_STAGE_BYTES = 64 * 1024 * 1024

const instances = new Map() // slot -> { proc, xvfb, port, wsEndpoint, displayNum }
let nextDisplay = 20

// Chromium's CDP port is loopback-only inside this container; callers get this socket-relative URL instead.
const cdpPath = slot => `ws://sidecar/v1/cdp/${slot}`

function sanitizeSlot(slot) {
  const s = String(slot ?? 'shared').trim()
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(s)) throw new Error('INVALID_PROFILE_SLOT')
  return s
}

async function fetchDebuggerUrl(port) {
  for (let i = 0; i < 50; i++) {
    try {
      const data = await new Promise((resolve, reject) => {
        const req = httpRequest({ hostname: '127.0.0.1', localAddress: CDP_SOURCE, port, path: '/json/version', method: 'GET', timeout: 1000 }, res => {
          const chunks = []
          res.on('data', c => chunks.push(c))
          res.once('end', () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (e) { reject(e) }
          })
        })
        req.once('error', reject)
        req.end()
      })
      if (data?.webSocketDebuggerUrl) return data.webSocketDebuggerUrl
    } catch {}
    await new Promise(r => setTimeout(r, 150))
  }
  throw new Error('CHROMIUM_CDP_READY_TIMEOUT')
}

const releasing = new Map() // slot -> Promise: a Chromium still shutting down owns the profile dir, so ensure waits for it

// Resolves once Chromium has exited (SIGKILL after 5 s): a new Chromium on the same profile dir while the old one is still closing would corrupt it.
function releaseProfileInstance(rawSlot) {
  const slot = sanitizeSlot(rawSlot)
  const entry = instances.get(slot)
  void rm(join(UPLOADS_ROOT, slot), { recursive: true, force: true }).catch(() => {})
  void rm(join(DOWNLOADS_ROOT, slot), { recursive: true, force: true }).catch(() => {})
  if (!entry) return Promise.resolve({ profileSlot: slot, released: false })
  instances.delete(slot)
  const done = new Promise(resolve => {
    const kill = setTimeout(() => { try { entry.proc.kill('SIGKILL') } catch {} }, 5000)
    const finish = () => { clearTimeout(kill); try { entry.xvfb.kill('SIGTERM') } catch {}; releasing.delete(slot); resolve({ profileSlot: slot, released: true }) }
    if (entry.proc.exitCode !== null) return finish()
    entry.proc.once('exit', finish)
    try { entry.proc.kill('SIGTERM') } catch { finish() }
  })
  releasing.set(slot, done)
  return done
}

async function ensureProfileInstance(rawSlot) {
  const slot = sanitizeSlot(rawSlot)
  await releasing.get(slot)
  const existing = instances.get(slot)
  if (existing && existing.proc.exitCode === null) {
    existing.lastActiveAt = Date.now()
    return { profileSlot: slot, wsEndpoint: cdpPath(slot), downloadDir: join(DOWNLOADS_ROOT, slot) }
  }

  if (instances.size >= MAX_INSTANCES) {
    const candidateKey = [...instances.keys()].find(k => k !== 'owner' && instances.get(k)?.clients === 0)
      ?? [...instances.keys()].find(k => k !== 'owner')
      ?? instances.keys().next().value
    void releaseProfileInstance(candidateKey) // the evicted slot's own ensure waits on `releasing`; this one uses another profile dir
  }

  const profileDir = join(PROFILES_ROOT, slot)
  await mkdir(profileDir, { recursive: true, mode: 0o700 })
  await chmod(profileDir, 0o700).catch(() => {})
  await mkdir(join(UPLOADS_ROOT, slot), { recursive: true, mode: 0o700 })
  await mkdir(join(DOWNLOADS_ROOT, slot), { recursive: true, mode: 0o700 })
  // No live instance owns this slot: whatever Singleton* a dead process or a recreated container (new hostname) left would make Chromium exit at once.
  for (const n of ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie']) await rm(join(profileDir, n), { force: true }).catch(() => {})

  const display = `:${nextDisplay++}`
  const xvfb = spawn('Xvfb', [display, '-screen', '0', '1280x800x24', '-nolisten', 'tcp'], { stdio: 'ignore' })
  await new Promise(r => setTimeout(r, 250))

  // GUI Chromium with --password-store=basic and AutomationControlled disabled so Google login works & persists cleanly.
  const args = [
    `--user-data-dir=${profileDir}`,
    '--password-store=basic',
    '--disable-save-password-bubble',
    '--disable-blink-features=AutomationControlled',
    ...(process.env.BELLTEAM_BROWSER_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--window-size=1280,800',
    // WebRTC video only when the deployment opted in (BELLTEAM_BROWSER_WEBRTC=1): lets the tab capture itself without a prompt.
    ...(process.env.BELLTEAM_BROWSER_WEBRTC === '1' ? ['--auto-accept-this-tab-capture'] : []),
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
    'about:blank',
  ]
  const proc = spawn(CHROMIUM_BIN, args, {
    env: { ...process.env, DISPLAY: display },
    stdio: 'ignore',
  })

  let port = 0
  for (let i = 0; i < 50; i++) {
    try {
      const content = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8')
      port = Number(content.split('\n')[0]?.trim())
      if (port > 0) break
    } catch {}
    await new Promise(r => setTimeout(r, 150))
  }
  if (!port) {
    proc.kill('SIGKILL')
    xvfb.kill('SIGKILL')
    throw new Error('CHROMIUM_PORT_DISCOVERY_FAILED')
  }

  const wsEndpoint = await fetchDebuggerUrl(port)
  const entry = { proc, xvfb, port, wsEndpoint, clients: 0, lastActiveAt: Date.now() }
  instances.set(slot, entry)
  proc.once('exit', () => { xvfb.kill('SIGTERM'); if (instances.get(slot) === entry) instances.delete(slot) })
  return { profileSlot: slot, wsEndpoint: cdpPath(slot), downloadDir: join(DOWNLOADS_ROOT, slot) }
}

await mkdir(dirname(SOCKET_PATH), { recursive: true })
await rm(SOCKET_PATH, { force: true }).catch(() => {})
await mkdir(PROFILES_ROOT, { recursive: true, mode: 0o700 })
await mkdir(UPLOADS_ROOT, { recursive: true, mode: 0o700 })
await mkdir(DOWNLOADS_ROOT, { recursive: true, mode: 0o700 })

const onRequest = async (req, res) => {
  try {
    const parsedUrl = new URL(req.url ?? '/', 'http://sidecar')
    if (req.method === 'GET' && parsedUrl.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: true, activeProfiles: instances.size }))
    }
    if (req.method === 'POST' && parsedUrl.pathname === '/v1/profiles/ensure') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const result = await ensureProfileInstance(body.profileSlot)
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(result))
    }
    if (req.method === 'POST' && parsedUrl.pathname === '/v1/profiles/release') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const result = await releaseProfileInstance(body.profileSlot)
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(result))
    }
    if (req.method === 'POST' && parsedUrl.pathname === '/v1/files/stage') {
      const slot = sanitizeSlot(parsedUrl.searchParams.get('slot'))
      const rawName = basename(String(parsedUrl.searchParams.get('name') ?? 'upload.bin')).replace(/[^A-Za-z0-9._-]+/gu, '_').slice(0, 120) || 'upload.bin'
      const slotDir = join(UPLOADS_ROOT, slot)
      await mkdir(slotDir, { recursive: true, mode: 0o700 })
      const stagedPath = join(slotDir, `${randomUUID()}-${rawName}`)
      let bytes = 0
      await new Promise((resolveDone, rejectDone) => {
        const out = createWriteStream(stagedPath, { mode: 0o600 })
        let failed = false
        const fail = err => {
          if (failed) return
          failed = true
          out.destroy()
          rejectDone(err)
        }
        req.on('data', chunk => {
          bytes += chunk.length
          if (bytes > MAX_STAGE_BYTES) {
            req.resume()
            fail(Object.assign(new Error('STAGE_FILE_TOO_LARGE'), { statusCode: 413 }))
            return
          }
          if (!out.write(chunk)) req.pause()
        })
        out.on('drain', () => req.resume())
        req.once('end', () => { if (!failed) out.end() })
        req.once('error', fail)
        out.once('finish', resolveDone)
        out.once('error', fail)
      }).catch(async err => {
        await rm(stagedPath, { force: true }).catch(() => {})
        throw err
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ stagedPath, downloadDir: join(DOWNLOADS_ROOT, slot), bytes }))
    }
    if (req.method === 'POST' && parsedUrl.pathname === '/v1/files/unstage') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const candidate = typeof body.stagedPath === 'string' ? resolve(body.stagedPath) : ''
      if (!candidate.startsWith(UPLOADS_ROOT + '/')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'INVALID_STAGED_PATH' }))
      }
      await rm(candidate, { force: true }).catch(() => {})
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: true }))
    }
    if (req.method === 'GET' && parsedUrl.pathname === '/v1/downloads/take') {
      const slot = sanitizeSlot(parsedUrl.searchParams.get('slot'))
      const guid = String(parsedUrl.searchParams.get('guid') ?? '').trim()
      if (!/^[A-Za-z0-9._-]{1,128}$/u.test(guid)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'INVALID_DOWNLOAD_GUID' }))
      }
      const filePath = resolve(DOWNLOADS_ROOT, slot, guid)
      if (!filePath.startsWith(join(DOWNLOADS_ROOT, slot) + '/')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'INVALID_DOWNLOAD_PATH' }))
      }
      const st = await stat(filePath).catch(() => null)
      if (!st?.isFile()) {
        res.writeHead(404, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'DOWNLOAD_NOT_FOUND' }))
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size })
      await new Promise((resolveDone, rejectDone) => {
        const stream = createReadStream(filePath)
        stream.once('error', rejectDone)
        res.once('close', resolveDone)
        res.once('finish', resolveDone)
        stream.pipe(res)
      })
      await rm(filePath, { force: true }).catch(() => {})
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'NOT_FOUND' }))
  } catch (err) {
    res.writeHead(err?.statusCode || 500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: err.message || 'SIDECAR_FAILED' }))
  }
}

// Relay a CDP WebSocket upgrade to the slot's Chromium (Host rewritten to loopback; Origin dropped so Chromium accepts it).
const onUpgrade = (req, socket, head) => {
  const m = /^\/v1\/cdp\/([a-z0-9][a-z0-9_-]{0,63})$/u.exec(req.url ?? '')
  const entry = m && instances.get(m[1])
  if (!entry || entry.proc.exitCode !== null) { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return }
  entry.clients++
  entry.lastActiveAt = Date.now()
  let detached = false
  const detach = () => {
    if (detached) return
    detached = true
    entry.clients = Math.max(0, entry.clients - 1)
    entry.lastActiveAt = Date.now()
  }
  const upstream = netConnect({ port: entry.port, host: '127.0.0.1', localAddress: CDP_SOURCE }, () => {
    const headers = Object.entries(req.headers).filter(([k]) => k !== 'origin' && k !== 'host')
    const lines = [`GET ${new URL(entry.wsEndpoint).pathname} HTTP/1.1`, `Host: 127.0.0.1:${entry.port}`, ...headers.map(([k, v]) => `${k}: ${v}`), '', '']
    upstream.write(lines.join('\r\n'))
    if (head?.length) upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  upstream.once('error', () => { detach(); socket.destroy() })
  upstream.once('close', detach)
  socket.once('error', () => { detach(); upstream.destroy() })
  socket.once('close', () => { detach(); upstream.destroy() })
}
// Named protection: files nobody took (a download the page started on its own, an upload whose Body died) sit on the 1 GiB /tmp tmpfs, which is memory; the owner slot is never released, so sweep by age.
const STALE_FILE_MS = Number(process.env.BELLTEAM_BROWSER_STALE_FILE_MS ?? 15 * 60_000)
// Named protection: a Body restart drops its in-memory driver table while the sidecar stays up; non-owner slots with zero CDP clients for IDLE_PROFILE_MS stop so orphan Chromiums cannot leak RAM and slots across deploys.
const IDLE_PROFILE_MS = Number(process.env.BELLTEAM_BROWSER_IDLE_PROFILE_MS ?? 10 * 60_000)
const sweepStaleFiles = async () => {
  const cutoff = Date.now() - STALE_FILE_MS
  for (const root of [UPLOADS_ROOT, DOWNLOADS_ROOT]) {
    for (const slot of await readdir(root).catch(() => [])) {
      for (const name of await readdir(join(root, slot)).catch(() => [])) {
        const file = join(root, slot, name)
        const st = await stat(file).catch(() => null)
        if (st?.isFile() && st.mtimeMs < cutoff) await rm(file, { force: true }).catch(() => {})
      }
    }
  }
}
const sweepIdleProfiles = async () => {
  const cutoff = Date.now() - IDLE_PROFILE_MS
  for (const [slot, entry] of [...instances]) {
    if (slot !== 'owner' && entry.clients === 0 && entry.lastActiveAt <= cutoff) await releaseProfileInstance(slot).catch(() => {})
  }
}
setInterval(() => { void sweepStaleFiles(); void sweepIdleProfiles() }, Math.min(60_000, Math.max(100, Math.min(STALE_FILE_MS, IDLE_PROFILE_MS) / 2))).unref()
const serve = () => createServer(onRequest).on('upgrade', onUpgrade)

// The parent runs as another user in another container and has no shared group, so the socket must be connectable by it.
serve().listen(SOCKET_PATH, async () => {
  await chmod(SOCKET_PATH, 0o666).catch(() => {})
})
if (LISTEN) {
  const [host, port] = [LISTEN.slice(0, LISTEN.lastIndexOf(':')), Number(LISTEN.slice(LISTEN.lastIndexOf(':') + 1))]
  if (!host || !Number.isInteger(port)) throw new Error('BELLTEAM_BROWSER_LISTEN_INVALID')
  serve().listen(port, host)
}
