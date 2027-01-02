#!/usr/bin/env node
// On-demand isolated GUI Chromium launcher over Xvfb (never --headless, avoiding Google login blocks).
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { chmod, chown, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { createPeerCheck, createStuckSlots, measureRebuildable, previousBoot, probeBrowserWs, readBootRecord, removeRebuildable, selfExitAllowed, stopProcess, writeBootRecord } from './runtime.mjs'
import { createRunner } from '../../src/diagrams/runner.mjs'
import slotMachine from './slot.machine.json' with { type: 'json' }

const PROFILES_ROOT = process.env.BELLTEAM_BROWSER_PROFILES ?? '/srv/bellteam/state/browser-profiles'
const SOCKET_PATH = process.env.BELLTEAM_BROWSER_SOCKET ?? '/run/bellteam-browser/sidecar.sock'
const CHROMIUM_BIN = process.env.CHROMIUM_BIN ?? '/usr/bin/chromium'
const LISTEN = process.env.BELLTEAM_BROWSER_LISTEN ?? null // host:port; set by compose.browser-sidecar.yaml so the parent reaches us over the project network
// The only TCP caller answered besides loopback: the Body's compose service name.
const peerAllowed = createPeerCheck(process.env.BELLTEAM_BROWSER_PEER_HOST || 'bellteam')
const FORBIDDEN = JSON.stringify({ error: 'PEER_FORBIDDEN' })
// The launcher's own CDP link leaves from this loopback address: entrypoint.sh lets only 127.0.0.2 -> 127.0.0.1 through lo, so page traffic to 127.0.0.1 is refused.
const CDP_SOURCE = process.env.BELLTEAM_BROWSER_CDP_SOURCE ?? '127.0.0.2'
const MAX_INSTANCES = Number(process.env.BELLTEAM_BROWSER_MAX_PROFILES ?? 16) // one slot per Gemini seat (~7) + owner + up to 8 Bot sessions; eviction kills a live slot, so size it above that
const UPLOADS_ROOT = resolve(process.env.BELLTEAM_BROWSER_UPLOADS ?? '/tmp/bellteam-uploads')
const DOWNLOADS_ROOT = resolve(process.env.BELLTEAM_BROWSER_DOWNLOADS ?? '/tmp/bellteam-downloads')
const MAX_STAGE_BYTES = 64 * 1024 * 1024
// Disk bound of the profile volume: Chromium's own cap per cache, and a budget over the rebuildable directories of stopped slots. Env knobs are for tests only.
const DISK_CACHE_BYTES = 200 * 1024 * 1024
const CACHE_BUDGET_BYTES = Number(process.env.BELLTEAM_BROWSER_CACHE_BUDGET_BYTES ?? 4 * 1024 ** 3)
const PRUNE_INTERVAL_MS = Number(process.env.BELLTEAM_BROWSER_PRUNE_INTERVAL_MS ?? 60 * 60_000)

const instances = new Map() // slot -> { proc, xvfb, port, wsEndpoint, clients, lastActiveAt, startedAt, lastCdpOkAt, misses, probing, wedged }
let nextDisplay = 20

// Slot watchdog and self-recovery (browser README "Managed browser runtime": L1 slot probe, L3 bounded self-exit). Knobs are env-overridable for tests only.
const PROBE_INTERVAL_MS = Number(process.env.BELLTEAM_BROWSER_PROBE_INTERVAL_MS ?? 15_000)
const PROBE_TIMEOUT_MS = Number(process.env.BELLTEAM_BROWSER_PROBE_TIMEOUT_MS ?? 5_000)
const PROBE_MISS_LIMIT = 3
const STUCK_AFTER_KILL_MS = Number(process.env.BELLTEAM_BROWSER_STUCK_AFTER_KILL_MS ?? 30_000)
const SELF_EXIT_MIN_UPTIME_MS = Number(process.env.BELLTEAM_BROWSER_SELF_EXIT_MIN_UPTIME_MS ?? 60_000)
const SELF_EXIT_COOLDOWN_MS = Number(process.env.BELLTEAM_BROWSER_SELF_EXIT_COOLDOWN_MS ?? 600_000)
const BOOT_FILE = join(PROFILES_ROOT, '.boot.json') // leading dot: sanitizeSlot never yields it
const bootId = randomUUID(), startedAt = new Date()
let previous = { endedAt: null, reason: 'unknown' }
let l3Suppressed = false
let chromiumVersion = null // the Browser field of the first slot's /json/version; no extra process is started to ask
let lastWedge = null // { slot, at, reason }
const wedgeBySlot = new Map()
const starting = new Set() // slots with Xvfb + Chromium coming up
const stuck = createStuckSlots() // a Chromium still alive 30 s after SIGKILL (kernel D-state): isolated, other slots keep running
let ensureFailures = [] // launcher-side ensure failures in a row, by slot (L3 input); any success clears it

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
        req.once('timeout', () => req.destroy(new Error('timeout'))) // the option alone never aborts a silent port
        req.end()
      })
      if (data?.webSocketDebuggerUrl) { chromiumVersion ??= String(data.Browser ?? '').replace(/^\w*\//u, '') || null; return data.webSocketDebuggerUrl }
    } catch {}
    await new Promise(r => setTimeout(r, 150))
  }
  throw new Error('CHROMIUM_CDP_READY_TIMEOUT')
}

const releasing = new Map() // slot -> Promise: a Chromium still shutting down owns the profile dir, so ensure waits for it
const pruning = new Map() // slot -> Promise: its caches are being removed, so ensure waits for it too

// Where a slot stands, and what moves it, is slot.machine.json (one runner per slot). instances, releasing, pruning and stuck hold what the states carry.
const slots = new Map() // slot -> runner
function slotState(slot) {
  if (!slots.has(slot)) slots.set(slot, createRunner(slotMachine, {
    guards: { currentEntry: event => instances.get(slot) === event.entry },
    actions: {
      hold: event => { instances.set(slot, event.entry) },
      drop: () => { instances.delete(slot) },
      recordWedge: () => {
        instances.get(slot).wedged = true
        lastWedge = { slot, at: new Date().toISOString(), reason: 'cdp_unanswered' }
        wedgeBySlot.set(slot, { at: lastWedge.at, reason: lastWedge.reason })
      },
      stop: event => {
        const entry = instances.get(slot)
        instances.delete(slot)
        // rts-kill-fail: SIGKILL did not take within STUCK_AFTER_KILL_MS: isolate the slot (its ensure answers BROWSER_SLOT_STUCK); a late exit frees it again.
        const done = stopProcess(entry.proc, { giveUpMs: STUCK_AFTER_KILL_MS,
          onStuck: () => { stuck.mark(slot); releasing.delete(slot); slotState(slot).send({ type: 'KILL_TIMEOUT' }); if (stuck.size() >= 3) selfExit('stuck_slots') },
          onExit: () => { stuck.clear(slot); try { entry.xvfb.kill('SIGTERM') } catch {}; releasing.delete(slot); slotState(slot).send({ type: 'EXITED' }) } })
          .then(r => ({ profileSlot: slot, released: !r.stuck, ...(r.stuck ? { stuck: true } : {}) }))
        releasing.set(slot, done)
        void done.then(() => { if (releasing.get(slot) === done) releasing.delete(slot) }) // an already-exited process resolves before the set above
        event.stopping?.(done)
      },
    },
  }))
  return slots.get(slot)
}

// Resolves once Chromium has exited (SIGKILL after 5 s): a new Chromium on the same profile dir while the old one is still closing would corrupt it.
function releaseProfileInstance(rawSlot) {
  const slot = sanitizeSlot(rawSlot)
  void rm(join(UPLOADS_ROOT, slot), { recursive: true, force: true }).catch(() => {})
  void rm(join(DOWNLOADS_ROOT, slot), { recursive: true, force: true }).catch(() => {})
  let done = null
  slotState(slot).send({ type: 'RELEASE', stopping: promise => { done = promise } })
  return done ?? Promise.resolve({ profileSlot: slot, released: false })
}

async function ensureProfileInstance(rawSlot) {
  const slot = sanitizeSlot(rawSlot)
  starting.add(slot)
  try {
    const result = await startProfileInstance(slot)
    ensureFailures = []
    return result
  } catch (err) {
    slotState(slot).send({ type: 'START_FAILED' })
    // Only launcher-side failures count towards L3 (caller errors and one corrupt profile do not): 3 in a row on different slots.
    if (['CHROMIUM_PORT_DISCOVERY_FAILED', 'CHROMIUM_CDP_READY_TIMEOUT'].includes(err?.message)) {
      ensureFailures = [...ensureFailures.filter(s => s !== slot), slot]
      if (ensureFailures.length >= 3) selfExit('ensure_failures')
    }
    throw err
  } finally { starting.delete(slot) }
}

// Only a slot nobody holds or is about to hold: removing files under a running Chromium corrupts its profile.
const isStopped = slot => !instances.has(slot) && !starting.has(slot) && !releasing.has(slot) && !pruning.has(slot) && !stuck.has(slot)

function pruneSlot(slot) {
  slotState(slot).send({ type: 'PRUNE' })
  const done = removeRebuildable(join(PROFILES_ROOT, slot))
    .catch(err => console.error(`bellteam-browser: prune of ${slot} failed, retried at the next pass: ${err.code ?? err.message}`))
    .finally(() => { pruning.delete(slot); slotState(slot).send({ type: 'PRUNED' }) })
  pruning.set(slot, done)
  return done
}

// Over budget, stopped slots lose their rebuildable directories, the one used longest ago first.
let passing = false
async function prunePass() {
  if (passing) return
  passing = true
  try {
    const found = []
    for (const entry of await readdir(PROFILES_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isStopped(entry.name)) continue
      found.push({ slot: entry.name, ...await measureRebuildable(join(PROFILES_ROOT, entry.name)) })
    }
    let total = found.reduce((sum, f) => sum + f.bytes, 0)
    for (const f of found.sort((a, b) => a.lastUsedMs - b.lastUsedMs)) {
      if (total <= CACHE_BUDGET_BYTES) break
      if (isStopped(f.slot)) await pruneSlot(f.slot)
      total -= f.bytes // pruned, or running again and no longer counted
    }
  } catch (err) {
    console.error(`bellteam-browser: prune pass failed: ${err.code ?? err.message}`)
  } finally { passing = false }
}

async function startProfileInstance(slot) {
  while (releasing.has(slot) || pruning.has(slot)) await (releasing.get(slot) ?? pruning.get(slot))
  stuck.assertFree(slot)
  const state = slotState(slot)
  const existing = instances.get(slot)
  if (existing && existing.proc.exitCode !== null) state.send({ type: 'EXITED', entry: existing }) // gone before its exit event arrived
  state.send({ type: 'ENSURE' })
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
    `--disk-cache-size=${DISK_CACHE_BYTES}`, // caps the HTTP cache and the code cache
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

  const wsEndpoint = await fetchDebuggerUrl(port).catch(err => {
    proc.kill('SIGKILL') // not in the table yet, so nothing else would ever stop them
    xvfb.kill('SIGKILL')
    throw err
  })
  const entry = { proc, xvfb, port, wsEndpoint, clients: 0, lastActiveAt: Date.now(), startedAt: new Date().toISOString(), lastCdpOkAt: new Date().toISOString(), misses: 0, probing: false, wedged: false }
  slotState(slot).send({ type: 'STARTED', entry })
  proc.once('exit', () => { xvfb.kill('SIGTERM'); slotState(slot).send({ type: 'EXITED', entry }) })
  return { profileSlot: slot, wsEndpoint: cdpPath(slot), downloadDir: join(DOWNLOADS_ROOT, slot) }
}

// rts-wedge: a slot whose Chromium UI thread does not answer 3 probes in a row is released; the next ensure starts it fresh (profile dir and Google login stay).
function probeSlots() {
  for (const [slot, entry] of [...instances]) {
    if (entry.probing || entry.proc.exitCode !== null) continue
    entry.probing = true
    void probeBrowserWs({ port: entry.port, path: new URL(entry.wsEndpoint).pathname, source: CDP_SOURCE, timeoutMs: PROBE_TIMEOUT_MS }).then(ok => {
      entry.probing = false
      if (ok) { entry.misses = 0; entry.lastCdpOkAt = new Date().toISOString(); return }
      entry.misses++
      if (entry.misses < PROBE_MISS_LIMIT || instances.get(slot) !== entry) return
      slotState(slot).send({ type: 'MISSED_LIMIT' })
      void rm(join(UPLOADS_ROOT, slot), { recursive: true, force: true }).catch(() => {})
      void rm(join(DOWNLOADS_ROOT, slot), { recursive: true, force: true }).catch(() => {})
    })
  }
}
setInterval(probeSlots, PROBE_INTERVAL_MS).unref()

// L3: the launcher cannot serve (ensure fails on 3 different slots, or 3 slots stuck): record why and exit; the compose policy recreates the process. Bounded by selfExitAllowed.
let exiting = false
const cooldownOnly = () => !selfExitAllowed({ now: Date.now(), startedAtMs: 0, previous, minUptimeMs: 0, cooldownMs: SELF_EXIT_COOLDOWN_MS })
function selfExit(code) {
  if (exiting) return
  if (!selfExitAllowed({ now: Date.now(), startedAtMs: startedAt.getTime(), previous, minUptimeMs: SELF_EXIT_MIN_UPTIME_MS, cooldownMs: SELF_EXIT_COOLDOWN_MS })) { l3Suppressed = true; return }
  exiting = true
  void writeBootRecord(BOOT_FILE, { id: bootId, startedAt: startedAt.toISOString(), previous, endedAt: new Date().toISOString(), reason: 'self_exit:' + code }).catch(() => {}).finally(() => process.exit(70))
}
// A requested stop (operator restart) is recorded as such instead of 'unknown'.
process.once('SIGTERM', () => {
  exiting = true
  void writeBootRecord(BOOT_FILE, { id: bootId, startedAt: startedAt.toISOString(), previous, endedAt: new Date().toISOString(), reason: 'sigterm' }).catch(() => {}).finally(() => process.exit(0))
})

// GET /v1/status (schema bellteam.browser-runtime.status.v1): closed enums and slot names only, no URLs, titles or file names.
function statusBody() {
  const slots = [
    ...[...starting].filter(s => !instances.has(s)).map(slot => ({ slot, state: 'starting', pid: null, startedAt: null, clients: 0, lastCdpOkAt: null })),
    ...[...instances].map(([slot, e]) => ({ slot, state: e.wedged ? 'wedged' : 'ready', pid: e.proc.pid ?? null, startedAt: e.startedAt, clients: e.clients, lastCdpOkAt: e.lastCdpOkAt })),
    ...[...releasing.keys()].filter(s => !stuck.has(s)).map(slot => ({ slot, state: 'releasing', pid: null, startedAt: null, clients: 0, lastCdpOkAt: null })),
    ...stuck.keys().map(slot => ({ slot, state: 'stuck', pid: null, startedAt: null, clients: 0, lastCdpOkAt: null })),
  ].map(s => ({ ...s, lastWedge: wedgeBySlot.get(s.slot) ?? null }))
  return {
    schema: 'bellteam.browser-runtime.status.v1',
    build: { version: process.env.BELLTEAM_BROWSER_BUILD_VERSION ?? 'unknown', imageDigest: process.env.BELLTEAM_BROWSER_IMAGE_DIGEST ?? null, chromium: chromiumVersion },
    boot: { id: bootId, startedAt: startedAt.toISOString(), previous, l3Suppressed: l3Suppressed || cooldownOnly() },
    limits: { maxProfiles: MAX_INSTANCES, idleProfileMs: IDLE_PROFILE_MS },
    slots,
    lastWedge,
  }
}

await mkdir(dirname(SOCKET_PATH), { recursive: true })
// SEC-359: this directory is the boundary between the Body server (gid 1001) and seats. Refused changes are ignored: both fail closed (browser README).
await chown(dirname(SOCKET_PATH), -1, 1001).catch(() => {})
await chmod(dirname(SOCKET_PATH), 0o750).catch(() => {})
await rm(SOCKET_PATH, { force: true }).catch(() => {})
await mkdir(PROFILES_ROOT, { recursive: true, mode: 0o700 })
previous = previousBoot(await readBootRecord(BOOT_FILE))
await writeBootRecord(BOOT_FILE, { id: bootId, startedAt: startedAt.toISOString(), previous }).catch(() => {})
await mkdir(UPLOADS_ROOT, { recursive: true, mode: 0o700 })
await mkdir(DOWNLOADS_ROOT, { recursive: true, mode: 0o700 })

const onRequest = async (req, res) => {
  try {
    const parsedUrl = new URL(req.url ?? '/', 'http://sidecar')
    if (req.method === 'GET' && parsedUrl.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ ok: true, activeProfiles: instances.size }))
    }
    if (req.method === 'GET' && parsedUrl.pathname === '/v1/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(statusBody()))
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
const onUpgrade = async (req, socket, head, checkPeer) => {
  socket.on('error', () => socket.destroy()) // before any await: a reset during the lookup must not crash the launcher
  if (checkPeer && !await peerAllowed(req.socket.remoteAddress)) {
    return socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${FORBIDDEN.length}\r\n\r\n${FORBIDDEN}`, () => socket.destroy())
  }
  if (socket.destroyed || !socket.writable) return // closed during the lookup: never count it as a client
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
const guard = async (req, res) => {
  if (await peerAllowed(req.socket.remoteAddress)) return onRequest(req, res)
  res.writeHead(403, { 'content-type': 'application/json', connection: 'close' })
  res.end(FORBIDDEN, () => { if (!req.complete) req.destroy() })
}
// checkPeer: the TCP listener only; on the unix socket, file access is the boundary (and there is no peer address).
const serve = ({ checkPeer = false } = {}) => createServer(checkPeer ? guard : onRequest).on('upgrade', (req, socket, head) => { void onUpgrade(req, socket, head, checkPeer) })

// The parent runs as another user in another container and has no shared group, so the socket must be connectable by it.
serve().listen(SOCKET_PATH, async () => {
  await chmod(SOCKET_PATH, 0o666).catch(() => {})
})
if (LISTEN) {
  const [host, port] = [LISTEN.slice(0, LISTEN.lastIndexOf(':')), Number(LISTEN.slice(LISTEN.lastIndexOf(':') + 1))]
  if (!host || !Number.isInteger(port)) throw new Error('BELLTEAM_BROWSER_LISTEN_INVALID')
  serve({ checkPeer: true }).listen(port, host)
}
void prunePass()
setInterval(() => { void prunePass() }, PRUNE_INTERVAL_MS).unref()
