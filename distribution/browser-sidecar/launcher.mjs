#!/usr/bin/env node
// On-demand isolated GUI Chromium launcher over Xvfb (never --headless, avoiding Google login blocks).
import { spawn } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { chmod, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const PROFILES_ROOT = process.env.BELLTEAM_BROWSER_PROFILES ?? '/srv/bellteam/state/browser-profiles'
const SOCKET_PATH = process.env.BELLTEAM_BROWSER_SOCKET ?? '/run/bellteam-browser/sidecar.sock'
const CHROMIUM_BIN = process.env.CHROMIUM_BIN ?? '/usr/bin/chromium'
const LISTEN = process.env.BELLTEAM_BROWSER_LISTEN ?? null // host:port; set by compose.browser-sidecar.yaml so the parent reaches us over the project network
// The launcher's own CDP link leaves from this loopback address: entrypoint.sh lets only 127.0.0.2 -> 127.0.0.1 through lo, so page traffic to 127.0.0.1 is refused.
const CDP_SOURCE = process.env.BELLTEAM_BROWSER_CDP_SOURCE ?? '127.0.0.2'
const MAX_INSTANCES = Number(process.env.BELLTEAM_BROWSER_MAX_PROFILES ?? 16) // one slot per Gemini seat (~7) + owner + up to 8 Bot sessions; eviction kills a live slot, so size it above that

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
  if (existing && existing.proc.exitCode === null) return { profileSlot: slot, wsEndpoint: cdpPath(slot) }

  if (instances.size >= MAX_INSTANCES) {
    const candidateKey = [...instances.keys()].find(k => k !== 'owner') ?? instances.keys().next().value
    void releaseProfileInstance(candidateKey) // the evicted slot's own ensure waits on `releasing`; this one uses another profile dir
  }

  const profileDir = join(PROFILES_ROOT, slot)
  await mkdir(profileDir, { recursive: true, mode: 0o700 })
  await chmod(profileDir, 0o700).catch(() => {})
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
  const entry = { proc, xvfb, port, wsEndpoint }
  instances.set(slot, entry)
  proc.once('exit', () => { xvfb.kill('SIGTERM'); if (instances.get(slot) === entry) instances.delete(slot) })
  return { profileSlot: slot, wsEndpoint: cdpPath(slot) }
}

await mkdir(dirname(SOCKET_PATH), { recursive: true })
await rm(SOCKET_PATH, { force: true }).catch(() => {})
await mkdir(PROFILES_ROOT, { recursive: true, mode: 0o700 })

const onRequest = async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: true, activeProfiles: instances.size }))
    }
    if (req.method === 'POST' && req.url === '/v1/profiles/ensure') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const result = await ensureProfileInstance(body.profileSlot)
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(result))
    }
    if (req.method === 'POST' && req.url === '/v1/profiles/release') {
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const result = await releaseProfileInstance(body.profileSlot)
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(result))
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'NOT_FOUND' }))
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: err.message || 'SIDECAR_FAILED' }))
  }
}

// Relay a CDP WebSocket upgrade to the slot's Chromium (Host rewritten to loopback; Origin dropped so Chromium accepts it).
const onUpgrade = (req, socket, head) => {
  const m = /^\/v1\/cdp\/([a-z0-9][a-z0-9_-]{0,63})$/u.exec(req.url ?? '')
  const entry = m && instances.get(m[1])
  if (!entry || entry.proc.exitCode !== null) { socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return }
  const upstream = netConnect({ port: entry.port, host: '127.0.0.1', localAddress: CDP_SOURCE }, () => {
    const headers = Object.entries(req.headers).filter(([k]) => k !== 'origin' && k !== 'host')
    const lines = [`GET ${new URL(entry.wsEndpoint).pathname} HTTP/1.1`, `Host: 127.0.0.1:${entry.port}`, ...headers.map(([k, v]) => `${k}: ${v}`), '', '']
    upstream.write(lines.join('\r\n'))
    if (head?.length) upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  upstream.once('error', () => socket.destroy())
  socket.once('error', () => upstream.destroy())
  socket.once('close', () => upstream.destroy())
}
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
