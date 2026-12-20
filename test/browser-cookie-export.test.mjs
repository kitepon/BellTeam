import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile, symlink, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCookieExport } from '../src/browser/cookie-export.mjs'
import { localRunFor } from '../src/browser/file-transfer.mjs'

const NOW = 1_800_000_000_000
const jar = (extra = []) => [
  ...['SID', 'HSID', 'SSID', 'APISID', 'SAPISID'].map((name, i) => ({ name, value: 'v-' + name, domain: '.google.com', path: '/', expires: NOW / 1000 + 1000 * (i + 1), session: false })),
  { name: 'NID', value: 'other', domain: 'accounts.google.com', path: '/', expires: NOW / 1000 + 5, session: false },
  { name: 'X', value: 'foreign', domain: '.example.com', path: '/', expires: -1, session: true },
  ...extra,
]
async function setup(t, { cookies = jar(), acquireError = null, sendError = null, developerAccessAllowed = true, run = localRunFor() } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cookie-export-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const calls = { acquire: [], send: [], close: 0 }
  const geminiTab = { acquireFork: async input => {
    calls.acquire.push(input)
    if (acquireError) throw acquireError
    return { tabId: 't', cdp: { send: async (method, params) => { calls.send.push([method, params]); if (sendError) throw sendError; return { cookies } } }, close: async () => { calls.close += 1 } }
  } }
  const logs = []
  const ex = createCookieExport({ geminiTab, sourceBotId: 'gemini-web-models', developerAccessAllowed, seatRun: run, inboxDir: dir, now: () => NOW, log: line => logs.push(line) })
  return { dir, ex, calls, logs }
}
const result = dir => readFile(join(dir, 'last-export.json'), 'utf8').then(JSON.parse)

test('ce-disabled: a commercial build never touches the fork, the runner or the inbox', async t => {
  let ran = 0
  const { dir, ex, calls } = await setup(t, { developerAccessAllowed: false, run: async () => { ran += 1; return { code: 0, stdout: '' } } })
  ex.start()
  assert.deepEqual(await ex.exportGoogleSession(), { ok: false, reason: 'disabled' })
  assert.equal(await ex.poll(), null)
  assert.equal(calls.acquire.length + ran, 0)
  assert.deepEqual(await readdir(dir), [])
  await ex.stop()
})

test('ce-request: the marker is consumed, the requestId is echoed, no marker means no export', async t => {
  const { dir, ex, calls } = await setup(t)
  assert.equal(await ex.poll(), null)
  assert.equal(calls.acquire.length, 0)
  await writeFile(join(dir, 'export-request'), 'req-42;rm -rf /\nsecond line\n')
  assert.deepEqual(await ex.poll(), { ok: true, count: 5, expiresAt: NOW / 1000 + 1000 })
  assert.deepEqual(calls.acquire, [{ botId: 'gemini-web-models', forkId: 'cookie-export' }])
  assert.equal((await result(dir)).requestId, 'req-42rm-rf')
  assert.equal((await readdir(dir)).includes('export-request'), false)
  assert.equal(await ex.poll(), null) // no autonomous export
})

test('ce-ok: allowlisted cookies only, urls include accounts and no leftover temp, files are 0600', async t => {
  const { dir, ex, calls, logs } = await setup(t)
  const res = await ex.exportGoogleSession({ requestId: 'r1' })
  assert.equal(res.ok, true)
  const [method, params] = calls.send[0]
  assert.equal(method, 'Network.getCookies')
  assert.deepEqual(params.urls, ['https://www.google.com/', 'https://accounts.google.com/', 'https://notebooklm.google.com/', 'https://notebook.google.com/'])
  const saved = JSON.parse(await readFile(join(dir, 'google-session.json'), 'utf8'))
  assert.deepEqual(saved.map(c => c.name), ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID'])
  assert.equal(calls.close, 1)
  assert.deepEqual((await readdir(dir)).sort(), ['google-session.json', 'last-export.json'])
  for (const f of ['google-session.json', 'last-export.json']) assert.equal((await stat(join(dir, f))).mode & 0o777, 0o600)
  assert.equal(JSON.stringify(await result(dir)).includes('v-SID'), false)
  assert.equal(JSON.stringify([logs, ex.status()]).includes('v-'), false)
})

test('ce-ok: session cookies and expires <= 0 count as unexpired, expiresAt is null when all are session', async t => {
  const cookies = ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID'].map((name, i) => ({ name, value: 'x', domain: '.google.com', path: '/', session: i % 2 === 0, expires: i % 2 === 0 ? 5 : -1 }))
  const { ex } = await setup(t, { cookies })
  assert.deepEqual(await ex.exportGoogleSession(), { ok: true, count: 5, expiresAt: null })
})

test('ce-login-required: a missing or expired required cookie writes no cookie file', async t => {
  for (const cookies of [jar().filter(c => c.name !== 'SAPISID'), jar().map(c => c.name === 'SID' ? { ...c, expires: NOW / 1000 - 1 } : c), jar().map(c => c.name === 'HSID' ? { ...c, value: '' } : c)]) {
    const { dir, ex, calls } = await setup(t, { cookies })
    assert.deepEqual(await ex.exportGoogleSession({ requestId: 'r' }), { ok: false, reason: 'login_required' })
    assert.deepEqual((await readdir(dir)).sort(), ['last-export.json'])
    assert.deepEqual(await result(dir), { schema: 1, requestId: 'r', at: new Date(NOW).toISOString(), ok: false, reason: 'login_required' })
    assert.equal(calls.close, 1)
  }
})

test('ce-slot-unavailable: acquireFork and CDP failures are reasons, never thrown', async t => {
  const a = await setup(t, { acquireError: Object.assign(new Error('x'), { code: 'BROWSER_CDP_TIMEOUT' }) })
  assert.deepEqual(await a.ex.exportGoogleSession(), { ok: false, reason: 'slot_unavailable' })
  assert.equal(a.calls.close, 0)
  const b = await setup(t, { sendError: new Error('closed') })
  assert.deepEqual(await b.ex.exportGoogleSession(), { ok: false, reason: 'cdp_failed' })
  assert.equal(b.calls.close, 1)
})

test('ce-write-failed: a missing or symlinked inbox writes nothing and leaves no temp', async t => {
  const { dir, ex, calls } = await setup(t)
  await rm(dir, { recursive: true })
  assert.deepEqual(await ex.exportGoogleSession(), { ok: false, reason: 'write_failed' })
  assert.equal(calls.close, 1)
  const real = await mkdtemp(join(tmpdir(), 'cookie-export-real-'))
  t.after(() => rm(real, { recursive: true, force: true }))
  await symlink(real, dir)
  assert.deepEqual(await ex.exportGoogleSession(), { ok: false, reason: 'write_failed' })
  assert.deepEqual(await readdir(real), [])
  await rm(dir)
})

test('ce-write-failed: a symlink at the target name is replaced, never written through', async t => {
  const { dir, ex } = await setup(t)
  const victim = join(dir, 'victim')
  await writeFile(victim, 'keep')
  await symlink(victim, join(dir, 'google-session.json'))
  assert.equal((await ex.exportGoogleSession()).ok, true)
  assert.equal(await readFile(victim, 'utf8'), 'keep')
})

test('ce-busy: a second trigger during a flight joins it, one fork', async t => {
  const { ex, calls } = await setup(t)
  const [a, b] = await Promise.all([ex.exportGoogleSession({ requestId: 'a' }), ex.exportGoogleSession({ requestId: 'b' })])
  assert.deepEqual(a, b)
  assert.equal(calls.acquire.length, 1)
})

test('ce-stop: stop() clears the timer, finishes the flight and closes its fork', async t => {
  const { dir, ex, calls } = await setup(t)
  ex.start()
  const flight = ex.exportGoogleSession({ requestId: 'z' })
  await ex.stop()
  assert.equal((await flight).ok, true)
  assert.equal(calls.close, 1)
  assert.equal(ex.status().state, 'Stopped')
  assert.deepEqual(await ex.exportGoogleSession(), { ok: false, reason: 'disabled' })
  assert.equal((await result(dir)).requestId, 'z')
})
