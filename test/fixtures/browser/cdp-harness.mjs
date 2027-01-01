// browser-cdp tests: a stand-in sidecar (profiles/ensure, cdp relay, files/stage) and a WebSocket client of the port.
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBrowserService } from '../../../src/browser/engine.mjs'
import { acceptWebSocketUpgrade, connectWebSocketClient } from '../../../src/browser/ws-protocol.mjs'

export function findChromium() {
  const cache = join(homedir(), '.cache/ms-playwright')
  const cached = existsSync(cache) ? readdirSync(cache).filter(n => /^chromium-\d+$/u.test(n)).sort().reverse().flatMap(n => ['chrome-linux64', 'chrome-linux'].map(d => join(cache, n, d, 'chrome'))) : []
  return [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', ...cached].find(p => p && existsSync(p)) ?? null
}

export async function startChromium(t, binary) {
  const profile = await mkdtemp(join(tmpdir(), 'bellteam-cdp-chrome-'))
  const proc = spawn(binary, ['--headless=new', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu',
    // A desktop with a mouse, whatever the host has: a CI VM without one reports no fine pointer and the panel then never takes the keys.
    '--blink-settings=primaryPointerType=4,availablePointerTypes=4', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  // Registered at spawn: a browser that already exited will not emit 'exit' again.
  const gone = new Promise(r => proc.once('exit', r))
  t.after(async () => { proc.kill('SIGKILL'); await gone; await rm(profile, { recursive: true, force: true, maxRetries: 5 }) })
  return new Promise((resolve, reject) => {
    let log = ''
    proc.stderr.on('data', chunk => { log += chunk; const found = /DevTools listening on (ws:\/\/\S+)/u.exec(log); if (found) resolve(found[1]) })
    proc.once('exit', () => reject(new Error(`chromium exited: ${log.slice(-500)}`)))
  })
}

// cdp: (slot, request, socket, head) => serves one CDP upgrade.
export async function startStack(t, { cdp, bots = new Map(), settings = {}, serviceOptions = {} }) {
  const calls = { ensure: [], release: [], stage: [] }
  const sockets = new Set()
  const listen = server => new Promise(resolve => {
    server.on('connection', s => { sockets.add(s); s.once('close', () => sockets.delete(s)) })
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
  const sidecar = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url, 'http://x')
      const json = value => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
      if (url.pathname === '/v1/profiles/ensure') {
        const { profileSlot } = JSON.parse(Buffer.concat(chunks))
        calls.ensure.push(profileSlot)
        return json({ wsEndpoint: `ws://127.0.0.1/v1/cdp/${profileSlot}` })
      }
      if (url.pathname === '/v1/profiles/release') { calls.release.push(JSON.parse(Buffer.concat(chunks)).profileSlot); return json({ ok: true }) }
      if (url.pathname === '/v1/files/stage') {
        calls.stage.push({ slot: url.searchParams.get('slot'), name: url.searchParams.get('name'), body: Buffer.concat(chunks).toString() })
        return json({ stagedPath: `/staged/${url.searchParams.get('name')}` })
      }
      res.writeHead(404).end()
    })
  })
  sidecar.on('upgrade', (req, socket, head) => cdp(req.url.split('/').pop(), req, socket, head))
  const endpoint = `http://127.0.0.1:${await listen(sidecar)}`

  const root = await mkdtemp(join(tmpdir(), 'bellteam-cdp-'))
  bots.refresh ??= async () => {}
  const browser = createBrowserService({ root, bots, sidecarEndpoint: endpoint, ...serviceOptions })
  await browser.initialize()
  if (Object.keys(settings).length) await browser.settingsStore.update({ expectedRevision: browser.settingsStore.record.revision, ...settings })
  const port = createServer()
  port.on('upgrade', (req, socket, head) => browser.upgradeCdp(req, socket, head, { botId: req.headers['x-bot'] ?? null }))
  const portNumber = await listen(port)
  t.after(async () => { await browser.close(); for (const s of sockets) s.destroy(); sidecar.close(); port.close(); await rm(root, { recursive: true, force: true }) })
  return { browser, calls, root, endpoint, url: `ws://127.0.0.1:${portNumber}/api/browser/cdp`, connect: botId => connectClient(`ws://127.0.0.1:${portNumber}/api/browser/cdp`, botId) }
}

// Relays a sidecar CDP upgrade to a real Chromium.
export const chromiumRelay = wsEndpoint => (_slot, req, socket, head) => {
  const target = new URL(wsEndpoint)
  const upstream = request({ host: target.hostname, port: target.port, path: target.pathname, headers: { ...req.headers, host: target.host } })
  upstream.on('upgrade', (res, up, upHead) => {
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${res.headers['sec-websocket-accept']}`, '\r\n'].join('\r\n'))
    if (upHead.length) socket.write(upHead)
    if (head?.length) up.write(head)
    up.pipe(socket).pipe(up)
    up.on('error', () => socket.destroy())
    socket.on('error', () => up.destroy())
    socket.on('close', () => up.destroy())
  })
  upstream.on('error', () => socket.destroy())
  upstream.end()
}

export async function connectClient(url, botId) {
  const ws = await connectWebSocketClient(url, { headers: botId ? { 'x-bot': botId } : {}, maxPayload: 64 * 1024 * 1024 })
  const pending = new Map(), events = [], waiters = new Set()
  let id = 0
  ws.on('message', text => {
    const message = JSON.parse(text)
    if (message.id) { pending.get(message.id)?.(message); pending.delete(message.id) }
    else { events.push(message); for (const wake of waiters) wake() }
  })
  const closed = new Promise(resolve => ws.on('close', resolve))
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const mine = ++id
    pending.set(mine, message => message.error ? reject(new Error(message.error.message)) : resolve(message.result))
    ws.send({ id: mine, method, params, ...(sessionId ? { sessionId } : {}) })
  })
  const until = async (check, label = 'condition') => {
    for (let i = 0; i < 200; i++) { const found = await check(); if (found) return found; await new Promise(r => setTimeout(r, 25)) }
    throw new Error(`timed out waiting for ${label}`)
  }
  return { ws, send, events, closed, until, close: () => ws.close() }
}

// A minimal CDP browser: targets per slot, attach, discovery. Enough for the slot and connection lifecycle.
export function fakeChromium() {
  const slots = new Map() // slot -> { targets: Map, links: Set, commands: [] }
  let seq = 0
  const slotOf = name => slots.get(name) ?? slots.set(name, { targets: new Map(), links: new Set(), commands: [] }).get(name)
  const serve = (name, req, socket, head) => {
    const slot = slotOf(name)
    const link = acceptWebSocketUpgrade(req, socket, head)
    slot.links.add(link)
    link.on('close', () => slot.links.delete(link))
    link.on('message', text => {
      const { id, method, params, sessionId } = JSON.parse(text)
      slot.commands.push({ method, params, sessionId })
      const reply = (result = {}) => link.send({ id, ...(sessionId ? { sessionId } : {}), result })
      if (method === 'Target.createTarget') {
        const targetId = `T${++seq}`
        slot.targets.set(targetId, { targetId, type: 'page', url: params.url })
        return reply({ targetId })
      }
      if (method === 'Target.createBrowserContext') return reply({ browserContextId: `C${++seq}` })
      if (method === 'Target.getTargets') return reply({ targetInfos: [...slot.targets.values()] })
      if (method === 'Target.closeTarget') { slot.targets.delete(params.targetId); return reply({ success: true }) }
      if (method === 'Target.attachToTarget' || method === 'Target.attachToBrowserTarget') return reply({ sessionId: `S${++seq}` })
      reply()
    })
  }
  return { serve, slot: slotOf, pages: name => [...slotOf(name).targets.values()] }
}

// Fake Chromium and Xvfb for the sidecar launcher tests. The tests SIGKILL the launcher, so the fakes end themselves once it is gone.
export const FAKE_XVFB = '#!/bin/sh\nwhile kill -0 $PPID 2>/dev/null; do sleep 0.2; done\n'
export const EXIT_WITH_LAUNCHER = 'const launcher = process.ppid; setInterval(() => { if (process.ppid !== launcher) process.exit() }, 100)'
