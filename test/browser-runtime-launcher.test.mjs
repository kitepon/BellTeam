import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EXIT_WITH_LAUNCHER, FAKE_XVFB } from './fixtures/browser/cdp-harness.mjs'
import { createStuckSlots, selfExitAllowed, stopProcess } from '../distribution/browser-sidecar/runtime.mjs'

// The real launcher with a fake Chromium: /v1/status, the slot watchdog, the boot record and L3 (browser README, Managed browser runtime).
const root = new URL('..', import.meta.url).pathname
const freePort = () => new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const FAKE_CHROMIUM = String.raw`#!/usr/bin/env node
import { createServer } from 'node:http'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const { acceptWebSocketUpgrade } = await import(pathToFileURL(process.env.WS_PROTOCOL).href)
const dataDir = process.argv.find(a => a.startsWith('--user-data-dir=')).slice(16)
if (process.env.FAKE_CHROMIUM_EXIT === '1') process.exit(1)
const server = createServer((req, res) => {
  if (req.url === '/json/version') { res.end(JSON.stringify({ Browser: 'Chrome/156.0.1', webSocketDebuggerUrl: 'ws://127.0.0.1:' + server.address().port + '/devtools/browser/fake' })); return }
  res.writeHead(404); res.end()
})
server.on('upgrade', (req, socket, head) => {
  const ws = acceptWebSocketUpgrade(req, socket, head)
  // A wedged UI thread: the file <profile>/wedge makes the browser stop answering CDP commands (the HTTP side still answers).
  ws?.on('message', text => { if (!existsSync(join(dataDir, 'wedge'))) ws.send(JSON.stringify({ id: JSON.parse(text).id, result: { targetInfos: [] } })) })
})
server.listen(0, '127.0.0.1', () => writeFileSync(join(dataDir, 'DevToolsActivePort'), server.address().port + '\n/devtools/browser/fake\n'))
`.concat(EXIT_WITH_LAUNCHER)

async function startLauncher(t, { env = {}, dir = mkdtempSync(join(tmpdir(), 'runtime-')) } = {}) {
  const bin = join(dir, 'bin'); mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'Xvfb'), FAKE_XVFB); chmodSync(join(bin, 'Xvfb'), 0o755)
  writeFileSync(join(bin, 'chromium'), FAKE_CHROMIUM); chmodSync(join(bin, 'chromium'), 0o755)
  const port = await freePort()
  const launcher = spawn(process.execPath, [join(root, 'distribution/browser-sidecar/launcher.mjs')], { stdio: 'ignore', env: {
    PATH: bin + ':' + process.env.PATH, CHROMIUM_BIN: join(bin, 'chromium'), WS_PROTOCOL: join(root, 'src/browser/ws-protocol.mjs'),
    BELLTEAM_BROWSER_PROFILES: join(dir, 'profiles'), BELLTEAM_BROWSER_SOCKET: join(dir, 'run/sidecar.sock'), BELLTEAM_BROWSER_LISTEN: '127.0.0.1:' + port,
    ...(process.platform === 'linux' ? {} : { BELLTEAM_BROWSER_CDP_SOURCE: '127.0.0.1' }), ...env } })
  t.after(() => launcher.kill('SIGKILL'))
  const exited = new Promise(resolve => launcher.once('exit', code => resolve(code)))
  const endpoint = 'http://127.0.0.1:' + port
  for (let i = 0; i < 50; i++) {
    const ok = await new Promise(resolve => { const r = request(endpoint + '/healthz', res => { res.resume(); resolve(res.statusCode === 200) }); r.on('error', () => resolve(false)); r.end() })
    if (ok) break
    await sleep(100)
  }
  const ensure = slot => fetch(endpoint + '/v1/profiles/ensure', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profileSlot: slot }) })
  const status = async () => (await fetch(endpoint + '/v1/status')).json()
  return { dir, endpoint, ensure, status, exited, launcher }
}

test('rts-ready rts-probe-miss /v1/status reports build, boot, limits and a ready slot (closed fields only), and writes .boot.json', async t => {
  const r = await startLauncher(t, { env: { BELLTEAM_BROWSER_BUILD_VERSION: 'abc1234', BELLTEAM_BROWSER_PROBE_INTERVAL_MS: '150', BELLTEAM_BROWSER_PROBE_TIMEOUT_MS: '500' } })
  assert.equal((await r.ensure('gemini-bot-x')).status, 200)
  await sleep(500) // at least two answered probes
  const s = await r.status()
  assert.equal(s.schema, 'bellteam.browser-runtime.status.v1')
  assert.deepEqual(s.build, { version: 'abc1234', imageDigest: null, chromium: '156.0.1' })
  assert.equal(s.boot.previous.reason, 'unknown')
  assert.equal(s.boot.l3Suppressed, false)
  assert.equal(s.limits.maxProfiles, 16)
  assert.equal(s.slots.length, 1)
  assert.equal(s.slots[0].slot, 'gemini-bot-x'); assert.equal(s.slots[0].state, 'ready'); assert.ok(s.slots[0].pid > 0); assert.equal(s.slots[0].lastWedge, null)
  assert.ok(Date.parse(s.slots[0].lastCdpOkAt) > 0)
  assert.equal(s.lastWedge, null)
  assert.equal(JSON.parse(readFileSync(join(r.dir, 'profiles', '.boot.json'), 'utf8')).id, s.boot.id)
})

test('rts-wedge rts-wedge-release rts-released a slot whose Chromium stops answering CDP is released after 3 missed probes, recorded, and starts fresh on the next ensure', async t => {
  const r = await startLauncher(t, { env: { BELLTEAM_BROWSER_PROBE_INTERVAL_MS: '150', BELLTEAM_BROWSER_PROBE_TIMEOUT_MS: '200' } })
  await r.ensure('gemini-wedge'); await r.ensure('owner')
  writeFileSync(join(r.dir, 'profiles', 'gemini-wedge', 'wedge'), '1')
  let s
  for (let i = 0; i < 60; i++) { await sleep(150); s = await r.status(); if (s.lastWedge) break }
  assert.equal(s.lastWedge.slot, 'gemini-wedge'); assert.equal(s.lastWedge.reason, 'cdp_unanswered')
  for (let i = 0; i < 40 && s.slots.some(x => x.slot === 'gemini-wedge'); i++) { await sleep(150); s = await r.status() }
  assert.equal(s.slots.some(x => x.slot === 'gemini-wedge'), false, 'the wedged slot is gone (profile dir stays)')
  assert.equal(s.slots.find(x => x.slot === 'owner').state, 'ready', 'other slots keep running')
  assert.ok(existsSync(join(r.dir, 'profiles', 'gemini-wedge')))
  unlinkSync(join(r.dir, 'profiles', 'gemini-wedge', 'wedge'))
  assert.equal((await r.ensure('gemini-wedge')).status, 200)
  s = await r.status()
  assert.equal(s.slots.find(x => x.slot === 'gemini-wedge').state, 'ready')
  assert.equal(s.slots.find(x => x.slot === 'gemini-wedge').lastWedge.reason, 'cdp_unanswered')
})

test('rts-kill-fail rts-stuck-ensure rts-stuck-exit a process that survives SIGKILL marks the slot stuck: its ensure answers BROWSER_SLOT_STUCK, a late exit frees it', async () => {
  const proc = Object.assign(new EventEmitter(), { exitCode: null, signals: [], kill(sig) { this.signals.push(sig); return true } })
  const stuck = createStuckSlots()
  const done = stopProcess(proc, { killAfterMs: 20, giveUpMs: 40, onStuck: () => stuck.mark('gemini-a'), onExit: () => stuck.clear('gemini-a') })
  assert.deepEqual(await done, { stuck: true })
  assert.deepEqual(proc.signals, ['SIGTERM', 'SIGKILL'])
  assert.throws(() => stuck.assertFree('gemini-a'), e => e.message === 'BROWSER_SLOT_STUCK' && e.statusCode === 503)
  assert.doesNotThrow(() => stuck.assertFree('gemini-b'), 'other slots are untouched')
  assert.equal(stuck.size(), 1)
  proc.exitCode = 0; proc.emit('exit') // the kernel finally lets go
  assert.equal(stuck.has('gemini-a'), false)
  const quick = Object.assign(new EventEmitter(), { exitCode: null, kill(sig) { if (sig === 'SIGTERM') setImmediate(() => this.emit('exit')); return true } })
  assert.deepEqual(await stopProcess(quick, { killAfterMs: 1000 }), { stuck: false })
})

test('rts-self-exit l3-sigterm a slot whose Chromium exits by itself leaves the status; SIGTERM records the reason sigterm and exits 0', async t => {
  const r = await startLauncher(t)
  await r.ensure('gemini-gone')
  process.kill((await r.status()).slots[0].pid, 'SIGKILL')
  let s
  for (let i = 0; i < 30; i++) { await sleep(100); s = await r.status(); if (!s.slots.length) break }
  assert.deepEqual(s.slots, [])
  r.launcher.kill('SIGTERM')
  assert.equal(await r.exited, 0)
  assert.equal(JSON.parse(readFileSync(join(r.dir, 'profiles', '.boot.json'), 'utf8')).reason, 'sigterm')
})

test('rts-self-exit-bound L3 is not allowed before the minimum uptime, nor within the cooldown of a previous self-exit', () => {
  const base = { now: 1_000_000, startedAtMs: 0, previous: { endedAt: null, reason: 'unknown' } }
  assert.equal(selfExitAllowed({ ...base, startedAtMs: 1_000_000 - 59_000 }), false)
  assert.equal(selfExitAllowed(base), true)
  const recent = { endedAt: new Date(1_000_000 - 60_000).toISOString(), reason: 'self_exit:ensure_failures' }
  assert.equal(selfExitAllowed({ ...base, previous: recent }), false)
  assert.equal(selfExitAllowed({ ...base, previous: { ...recent, endedAt: new Date(1_000_000 - 700_000).toISOString() } }), true)
  assert.equal(selfExitAllowed({ ...base, previous: { endedAt: new Date(1_000_000 - 1000).toISOString(), reason: 'sigterm' } }), true, 'only a self-exit starts the cooldown')
})

test('l3-ensure-fail l3-suppressed rts-start-fail ensure failing on 3 different slots ends the launcher with a recorded self_exit; the next boot reports it and L3 is suppressed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-l3-'))
  const r = await startLauncher(t, { dir, env: { FAKE_CHROMIUM_EXIT: '1', BELLTEAM_BROWSER_SELF_EXIT_MIN_UPTIME_MS: '0' } })
  void Promise.allSettled(['gemini-a', 'gemini-b', 'gemini-c'].map(s => r.ensure(s)))
  assert.equal(await r.exited, 70)
  const rec = JSON.parse(readFileSync(join(dir, 'profiles', '.boot.json'), 'utf8'))
  assert.equal(rec.reason, 'self_exit:ensure_failures'); assert.ok(Date.parse(rec.endedAt) > 0)
  const next = await startLauncher(t, { dir })
  const s = await next.status()
  assert.equal(s.boot.previous.reason, 'self_exit:ensure_failures')
  assert.equal(s.boot.l3Suppressed, true)
  assert.notEqual(s.boot.id, rec.id)
})
