import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { createPeerCheck } from '../distribution/browser-sidecar/runtime.mjs'
import { createCdpSidecarDriver } from '../src/browser/drivers.mjs'
import { EXIT_WITH_LAUNCHER, FAKE_XVFB } from './fixtures/browser/cdp-harness.mjs'
import { connectWebSocketClient } from '../src/browser/ws-protocol.mjs'

// The real launcher with a fake Chromium and Xvfb: ensure over TCP, then CDP relayed through the launcher to the "browser" on its own loopback.
const root = new URL('..', import.meta.url).pathname
const freePort = () => new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })

// stale = a profile left by a recreated container: Chromium's Singleton* symlinks point at the dead container's hostname.
for (const stale of [false, true]) test(`sc-ensure-launch sc-relay-refused sc-release-stop eg-cdp-source the sidecar answers ensure and release over TCP and relays a CDP WebSocket to its Chromium (Host rewritten, Origin dropped)${stale ? ' after stale Singleton locks from a previous container' : ''}`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-'))
  if (stale) {
    const p = join(dir, 'profiles', 'shared'); mkdirSync(p, { recursive: true })
    for (const n of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) symlinkSync('old-container-1234', join(p, n))
  }
  const bin = join(dir, 'bin'); mkdirSync(bin)
  writeFileSync(join(bin, 'Xvfb'), FAKE_XVFB); chmodSync(join(bin, 'Xvfb'), 0o755)
  // Fake Chromium: --user-data-dir=<dir>; writes DevToolsActivePort, serves /json/version and a CDP echo that reports the Host/Origin it saw.
  writeFileSync(join(bin, 'chromium'), `#!/usr/bin/env node
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { lstatSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const { acceptWebSocketUpgrade } = await import(pathToFileURL(process.env.WS_PROTOCOL).href)
const dataDir = process.argv.find(a => a.startsWith('--user-data-dir=')).slice(16)
const server = createServer((req, res) => {
  if (req.url === '/json/version') { res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + server.address().port + '/devtools/browser/fake' })); return }
  res.writeHead(404); res.end()
})
server.on('upgrade', (req, socket, head) => {
  const ws = acceptWebSocketUpgrade(req, socket, head)
  ws?.on('message', text => ws.send(JSON.stringify({ id: JSON.parse(text).id, result: { host: req.headers.host, origin: req.headers.origin ?? null, path: req.url, peer: req.socket.remoteAddress } })))
})
// Real Chromium exits at once when a Singleton* entry from another host is still there.
for (const n of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) { try { lstatSync(join(dataDir, n)); process.exit(1) } catch {} }
server.listen(0, '127.0.0.1', () => writeFileSync(join(dataDir, 'DevToolsActivePort'), server.address().port + '\\n/devtools/browser/fake\\n'))
${EXIT_WITH_LAUNCHER}
`); chmodSync(join(bin, 'chromium'), 0o755)
  const port = await freePort()
  const launcher = spawn(process.execPath, [join(root, 'distribution/browser-sidecar/launcher.mjs')], { stdio: 'ignore', env: {
    PATH: bin + ':' + process.env.PATH, CHROMIUM_BIN: join(bin, 'chromium'), WS_PROTOCOL: join(root, 'src/browser/ws-protocol.mjs'),
    BELLTEAM_BROWSER_PROFILES: join(dir, 'profiles'), BELLTEAM_BROWSER_SOCKET: join(dir, 'run/sidecar.sock'), BELLTEAM_BROWSER_LISTEN: '127.0.0.1:' + port, ...(process.platform === 'linux' ? {} : { BELLTEAM_BROWSER_CDP_SOURCE: '127.0.0.1' }) } })
  t.after(() => { launcher.kill('SIGKILL') })
  const endpoint = 'http://127.0.0.1:' + port
  for (let i = 0; i < 50; i++) {
    const ok = await new Promise(resolve => { const r = request(endpoint + '/healthz', res => { res.resume(); resolve(res.statusCode === 200) }); r.on('error', () => resolve(false)); r.end() })
    if (ok) break
    await new Promise(r => setTimeout(r, 100))
  }
  const driver = await createCdpSidecarDriver({ sidecarEndpoint: endpoint, profileSlot: 'shared' })
  t.after(() => driver.close?.())
  assert.ok(driver, 'driver connected through the launcher to the fake Chromium')
  // Raw relay: a browser-style Origin never reaches Chromium and Host is the loopback one.
  const raw = await connectWebSocketClient('ws://127.0.0.1:' + port + '/v1/cdp/shared', { headers: { Origin: 'https://evil.example' } })
  const seen = await new Promise(resolve => { raw.once('message', text => resolve(JSON.parse(text).result)); raw.send({ id: 7 }) })
  raw.close()
  assert.equal(seen.origin, null)
  assert.match(seen.host, /^127\.0\.0\.1:\d+$/u)
  assert.equal(seen.path, '/devtools/browser/fake')
  if (process.platform === 'linux') assert.equal(seen.peer.replace('::ffff:', ''), '127.0.0.2') // the CDP link leaves from the one source address the sidecar's egress rules let through lo
  await assert.rejects(connectWebSocketClient('ws://127.0.0.1:' + port + '/v1/cdp/unknown-slot')) // no instance: refused
  await driver.release()
  await assert.rejects(connectWebSocketClient('ws://127.0.0.1:' + port + '/v1/cdp/shared')) // released slot: CDP relay closed and instance dropped
  const again = await (await fetch(endpoint + '/v1/profiles/release', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profileSlot: 'shared' }) })).json()
  assert.deepEqual(again, { profileSlot: 'shared', released: false })
  const re = await (await fetch(endpoint + '/v1/profiles/ensure', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profileSlot: 'shared' }) })).json()
  assert.equal(re.profileSlot, 'shared') // a slot can be ensured again right after its release (the old Chromium has exited by then)
  const back = await connectWebSocketClient('ws://127.0.0.1:' + port + '/v1/cdp/shared'); back.close()
})

test('sc-ready-timeout a Chromium that never answers /json/version is stopped together with its Xvfb', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-notready-')), bin = join(dir, 'bin'); mkdirSync(bin)
  const exe = (name, text) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755) }
  exe('Xvfb', `#!/bin/sh\necho $$ > ${dir}/xvfb.pid\nwhile kill -0 $PPID 2>/dev/null; do sleep 0.2; done\n`)
  exe('chromium', `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
fs.writeFileSync('${dir}/chromium.pid', String(process.pid))
const data = process.argv.find(a => a.startsWith('--user-data-dir=')).slice(16)
const s = require('node:http').createServer((q, r) => { r.writeHead(404); r.end() })
s.listen(0, '127.0.0.1', () => fs.writeFileSync(path.join(data, 'DevToolsActivePort'), s.address().port + '\\n'))
${EXIT_WITH_LAUNCHER}
`)
  const port = await freePort()
  const launcher = spawn(process.execPath, [join(root, 'distribution/browser-sidecar/launcher.mjs')], { stdio: 'ignore', env: {
    PATH: bin + ':' + process.env.PATH, CHROMIUM_BIN: join(bin, 'chromium'), BELLTEAM_BROWSER_PROFILES: join(dir, 'profiles'), BELLTEAM_BROWSER_SOCKET: join(dir, 'run/sidecar.sock'),
    BELLTEAM_BROWSER_LISTEN: '127.0.0.1:' + port, ...(process.platform === 'linux' ? {} : { BELLTEAM_BROWSER_CDP_SOURCE: '127.0.0.1' }) } })
  t.after(() => { launcher.kill('SIGKILL') })
  const endpoint = 'http://127.0.0.1:' + port
  for (let i = 0; i < 50; i++) { try { if ((await fetch(endpoint + '/healthz')).ok) break } catch {} await new Promise(r => setTimeout(r, 100)) }
  const res = await fetch(endpoint + '/v1/profiles/ensure', { method: 'POST', body: JSON.stringify({ profileSlot: 'shared' }) })
  assert.equal(res.status, 500)
  const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
  const pids = ['chromium.pid', 'xvfb.pid'].map(name => Number(readFileSync(join(dir, name), 'utf8')))
  for (let i = 0; i < 20 && pids.some(alive); i++) await new Promise(r => setTimeout(r, 100))
  assert.deepEqual(pids.map(alive), [false, false])
})

test('sc-stale-sweep files nobody took are removed from the sidecar tmp after the stale age, fresh ones stay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-sweep-'))
  const uploads = join(dir, 'uploads'), downloads = join(dir, 'downloads')
  mkdirSync(join(uploads, 'shared'), { recursive: true }); mkdirSync(join(downloads, 'owner'), { recursive: true })
  const stale = join(downloads, 'owner', 'guid-old'), fresh = join(uploads, 'shared', 'fresh')
  writeFileSync(stale, 'x'); writeFileSync(join(uploads, 'shared', 'old-up'), 'x')
  const old = new Date(Date.now() - 60_000)
  utimesSync(stale, old, old); utimesSync(join(uploads, 'shared', 'old-up'), old, old)
  const launcher = spawn(process.execPath, [join(root, 'distribution/browser-sidecar/launcher.mjs')], { stdio: 'ignore', env: {
    PATH: process.env.PATH, BELLTEAM_BROWSER_PROFILES: join(dir, 'profiles'), BELLTEAM_BROWSER_SOCKET: join(dir, 'run/sidecar.sock'),
    BELLTEAM_BROWSER_UPLOADS: uploads, BELLTEAM_BROWSER_DOWNLOADS: downloads, BELLTEAM_BROWSER_STALE_FILE_MS: '2000' } })
  t.after(() => launcher.kill('SIGKILL'))
  await new Promise(r => setTimeout(r, 400))
  writeFileSync(fresh, 'x') // after the first sweep tick: young, must stay
  for (let i = 0; i < 40 && (existsSync(stale) || existsSync(join(uploads, 'shared', 'old-up'))); i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(existsSync(stale), false)
  assert.equal(existsSync(join(uploads, 'shared', 'old-up')), false)
  assert.equal(existsSync(fresh), true)
})

test('sc-idle-reclaim non-owner slots with zero CDP clients stop after BELLTEAM_BROWSER_IDLE_PROFILE_MS while owner and connected slots stay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-idle-'))
  const bin = join(dir, 'bin'); mkdirSync(bin)
  writeFileSync(join(bin, 'Xvfb'), FAKE_XVFB); chmodSync(join(bin, 'Xvfb'), 0o755)
  writeFileSync(join(bin, 'chromium'), `#!/usr/bin/env node
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const { acceptWebSocketUpgrade } = await import(pathToFileURL(process.env.WS_PROTOCOL).href)
const dataDir = process.argv.find(a => a.startsWith('--user-data-dir=')).slice(16)
const server = createServer((req, res) => {
  if (req.url === '/json/version') { res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + server.address().port + '/devtools/browser/fake' })); return }
  res.writeHead(404); res.end()
})
server.on('upgrade', (req, socket, head) => {
  const ws = acceptWebSocketUpgrade(req, socket, head)
  ws?.on('message', text => ws.send(JSON.stringify({ id: JSON.parse(text).id, result: { ok: true } })))
})
server.listen(0, '127.0.0.1', () => writeFileSync(join(dataDir, 'DevToolsActivePort'), server.address().port + '\\n/devtools/browser/fake\\n'))
${EXIT_WITH_LAUNCHER}
`); chmodSync(join(bin, 'chromium'), 0o755)
  const port = await freePort()
  const launcher = spawn(process.execPath, [join(root, 'distribution/browser-sidecar/launcher.mjs')], { stdio: 'ignore', env: {
    PATH: bin + ':' + process.env.PATH, CHROMIUM_BIN: join(bin, 'chromium'), WS_PROTOCOL: join(root, 'src/browser/ws-protocol.mjs'),
    BELLTEAM_BROWSER_PROFILES: join(dir, 'profiles'), BELLTEAM_BROWSER_SOCKET: join(dir, 'run/sidecar.sock'),
    BELLTEAM_BROWSER_LISTEN: '127.0.0.1:' + port, BELLTEAM_BROWSER_IDLE_PROFILE_MS: '1000',
    ...(process.platform === 'linux' ? {} : { BELLTEAM_BROWSER_CDP_SOURCE: '127.0.0.1' }) } })
  t.after(() => launcher.kill('SIGKILL'))
  const endpoint = 'http://127.0.0.1:' + port
  for (let i = 0; i < 50; i++) {
    const ok = await new Promise(resolve => { const r = request(endpoint + '/healthz', res => { res.resume(); resolve(res.statusCode === 200) }); r.on('error', () => resolve(false)); r.end() })
    if (ok) break
    await new Promise(r => setTimeout(r, 100))
  }
  for (const profileSlot of ['owner', 'gemini-orphan', 'gemini-connected']) {
    const r = await fetch(endpoint + '/v1/profiles/ensure', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profileSlot }) })
    assert.equal(r.status, 200)
  }
  const conn = await connectWebSocketClient('ws://127.0.0.1:' + port + '/v1/cdp/gemini-connected')
  t.after(() => conn.close())
  let active = 3
  for (let i = 0; i < 50 && active !== 2; i++) {
    await new Promise(r => setTimeout(r, 100))
    active = (await (await fetch(endpoint + '/healthz')).json()).activeProfiles
  }
  assert.equal(active, 2)
  await assert.rejects(connectWebSocketClient('ws://127.0.0.1:' + port + '/v1/cdp/gemini-orphan'))
  const ownerConn = await connectWebSocketClient('ws://127.0.0.1:' + port + '/v1/cdp/owner')
  ownerConn.close()
})

test('sc-peer-allowed sc-peer-refused sc-peer-unresolved the peer check admits loopback without DNS and only the addresses the Body name resolves to now', async () => {
  let answers = [{ address: '172.18.0.2' }, { address: '::ffff:172.18.0.9' }], lookups = 0
  const check = createPeerCheck('bellteam', async () => { lookups += 1; if (!answers) throw new Error('ENOTFOUND'); return answers })
  for (const address of ['127.0.0.1', '::ffff:127.0.0.2', '::1']) assert.equal(await check(address), true)
  assert.equal(lookups, 0)
  assert.deepEqual(await Promise.all(['::ffff:172.18.0.2', '172.18.0.9', '172.18.0.3'].map(check)), [true, true, false])
  assert.equal(lookups, 1) // simultaneous connections share one lookup
  answers = [{ address: '172.18.0.7' }] // the Body was recreated: the next connection sees it
  assert.equal(await check('172.18.0.2'), false)
  assert.equal(await check('172.18.0.7'), true)
  answers = null
  assert.equal(await check('172.18.0.7'), false)
  assert.equal(await check(undefined), false)
})

// A real non-loopback address of this host, so the launcher sees a peer that is not loopback.
const outward = Object.values(networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal)?.address
for (const allowed of [false, true]) test(`sc-peer-${allowed ? 'allowed' : 'refused'} the TCP control port ${allowed ? 'serves the Body address' : 'answers another container 403 on every route and on the CDP upgrade, with no slot'}; the unix socket is unaffected`, { skip: !outward && 'no non-loopback address' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-peer-'))
  const port = await freePort(), socketPath = join(dir, 'run/sidecar.sock')
  const launcher = spawn(process.execPath, [join(root, 'distribution/browser-sidecar/launcher.mjs')], { stdio: 'ignore', env: {
    PATH: process.env.PATH, BELLTEAM_BROWSER_PROFILES: join(dir, 'profiles'), BELLTEAM_BROWSER_SOCKET: socketPath,
    BELLTEAM_BROWSER_LISTEN: '0.0.0.0:' + port, BELLTEAM_BROWSER_PEER_HOST: allowed ? outward : '192.0.2.1' } })
  t.after(() => { launcher.kill('SIGKILL') })
  const call = (options, body) => new Promise((resolve, reject) => {
    const r = request(options, res => { let text = ''; res.on('data', c => { text += c }); res.on('end', () => resolve({ status: res.statusCode, text })) })
    r.on('error', reject); r.end(body)
  })
  const remote = (path, method = 'GET') => ({ host: outward, port, path, method })
  for (let i = 0; i < 50; i++) {
    if (await call({ host: '127.0.0.1', port, path: '/healthz' }).then(r => r.status === 200, () => false) && existsSync(socketPath)) break
    await new Promise(r => setTimeout(r, 100))
  }
  if (allowed) {
    assert.equal((await call(remote('/v1/status'))).status, 200)
  } else {
    for (const [path, method] of [['/healthz', 'GET'], ['/v1/status', 'GET'], ['/v1/profiles/ensure', 'POST'], ['/v1/profiles/release', 'POST'], ['/v1/files/stage?slot=owner&name=a', 'POST'], ['/v1/downloads/take?slot=owner&guid=a', 'GET']]) {
      const res = await call(remote(path, method), method === 'POST' ? JSON.stringify({ profileSlot: 'owner' }) : undefined)
      assert.equal(res.status, 403, path)
      assert.deepEqual(JSON.parse(res.text), { error: 'PEER_FORBIDDEN' })
    }
    await assert.rejects(connectWebSocketClient(`ws://${outward}:${port}/v1/cdp/owner`), /403/u)
  }
  const status = JSON.parse((await call({ socketPath, path: '/v1/status' })).text)
  assert.deepEqual(status.slots, [])
  // SEC-359: the socket directory keeps seats out even when the group change is refused (this test is not in group 1001); the entrypoint grants that group.
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'run')).mode & 0o777, 0o750)
  assert.match(readFileSync(join(root, 'distribution/browser-sidecar/entrypoint.sh'), 'utf8'), /setpriv --reuid=1002 --regid=1002 --groups=1001 /u)
})

test('sc-prune sc-disk-cache-flag over budget the stopped slots used longest ago lose only their rebuildable directories; a running slot and symlink targets stay', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sidecar-prune-'))
  const bin = join(dir, 'bin'); mkdirSync(bin)
  const profiles = join(dir, 'profiles'), outside = join(dir, 'outside')
  writeFileSync(join(bin, 'Xvfb'), FAKE_XVFB); chmodSync(join(bin, 'Xvfb'), 0o755)
  writeFileSync(join(bin, 'chromium'), `#!/usr/bin/env node
import { createServer } from 'node:http'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const dataDir = process.argv.find(a => a.startsWith('--user-data-dir=')).slice(16)
writeFileSync(join(dataDir, 'argv.json'), JSON.stringify(process.argv))
writeFileSync(join(dataDir, 'cache-at-start'), String(existsSync(join(dataDir, 'Default/Cache'))))
const server = createServer((req, res) => res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:' + server.address().port + '/devtools/browser/fake' })))
server.listen(0, '127.0.0.1', () => writeFileSync(join(dataDir, 'DevToolsActivePort'), server.address().port + '\\n'))
${EXIT_WITH_LAUNCHER}
`); chmodSync(join(bin, 'chromium'), 0o755)
  const put = path => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, Buffer.alloc(40_000, 1)) }
  const rebuildable = ['Default/Cache/data', 'Default/Code Cache/js/data', 'component_crx_cache/data', 'WasmTtsEngine/data', 'OnDeviceHeadSuggestModel/data']
  const kept = ['Default/Cookies', 'Default/Local Storage/data', 'Default/Service Worker/data', 'CertificateRevocation/data']
  const used = { oldest: 3000, middle: 2000, newest: 1000 } // seconds ago
  for (const [slot, ago] of Object.entries(used)) {
    for (const name of [...rebuildable, ...kept]) put(join(profiles, slot, name))
    const at = new Date(Date.now() - ago * 1000); utimesSync(join(profiles, slot), at, at)
  }
  put(join(outside, 'Cache/data'))
  mkdirSync(join(profiles, 'linked')); symlinkSync(outside, join(profiles, 'linked', 'Default'))
  // Enough files that the first removal is still under way when the ensure below arrives.
  const slow = join(profiles, 'slow/Default/Cache'); mkdirSync(slow, { recursive: true })
  for (let i = 0; i < 20_000; i++) writeFileSync(join(slow, 'f' + i), 'x')
  utimesSync(join(profiles, 'slow'), new Date(Date.now() - 4_000_000), new Date(Date.now() - 4_000_000))
  const oldestMtime = statSync(join(profiles, 'oldest')).mtimeMs
  const port = await freePort()
  const launcher = spawn(process.execPath, [join(root, 'distribution/browser-sidecar/launcher.mjs')], { stdio: 'ignore', env: {
    PATH: bin + ':' + process.env.PATH, CHROMIUM_BIN: join(bin, 'chromium'), BELLTEAM_BROWSER_PROFILES: profiles, BELLTEAM_BROWSER_SOCKET: join(dir, 'run/sidecar.sock'), BELLTEAM_BROWSER_LISTEN: '127.0.0.1:' + port,
    BELLTEAM_BROWSER_CACHE_BUDGET_BYTES: '300000', BELLTEAM_BROWSER_PRUNE_INTERVAL_MS: '200', ...(process.platform === 'linux' ? {} : { BELLTEAM_BROWSER_CDP_SOURCE: '127.0.0.1' }) } })
  t.after(() => launcher.kill('SIGKILL'))
  const has = (slot, names) => names.map(name => existsSync(join(profiles, slot, name)))
  const all = (names, value) => names.map(() => value)
  const ensure = profileSlot => fetch('http://127.0.0.1:' + port + '/v1/profiles/ensure', { method: 'POST', body: JSON.stringify({ profileSlot }) })
  for (let i = 0; i < 200; i++) { try { if ((await fetch('http://127.0.0.1:' + port + '/healthz')).ok) break } catch {} await new Promise(r => setTimeout(r, 20)) }
  for (let i = 0; i < 2000 && existsSync(slow) && readdirSync(slow).length === 20_000; i++) await new Promise(r => setTimeout(r, 5))
  assert.equal((await ensure('slow')).status, 200)
  assert.equal(readFileSync(join(profiles, 'slow/cache-at-start'), 'utf8'), 'false') // Chromium started only after the removal ended
  // One slot holds five 40 kB files, so a budget of 300 kB keeps exactly the newest one.
  for (let i = 0; i < 50 && existsSync(join(profiles, 'middle/Default/Cache')); i++) await new Promise(r => setTimeout(r, 100))
  assert.deepEqual(has('oldest', rebuildable), all(rebuildable, false))
  assert.deepEqual(has('middle', rebuildable), all(rebuildable, false))
  assert.deepEqual(has('newest', rebuildable), all(rebuildable, true))
  for (const slot of Object.keys(used)) assert.deepEqual(has(slot, kept), all(kept, true))
  assert.equal(statSync(join(profiles, 'oldest')).mtimeMs, oldestMtime) // last use survives the removal
  assert.equal(existsSync(join(outside, 'Cache/data')), true)
  const res = await ensure('oldest')
  assert.equal(res.status, 200) // a pruned slot starts again
  assert.ok(JSON.parse(readFileSync(join(profiles, 'oldest/argv.json'), 'utf8')).includes('--disk-cache-size=209715200'))
  for (let i = 0; i < 20; i++) put(join(profiles, 'oldest', 'Default/Cache', 'f' + i))
  await new Promise(r => setTimeout(r, 600))
  assert.equal(existsSync(join(profiles, 'oldest/Default/Cache/f0')), true) // running: never touched
})
