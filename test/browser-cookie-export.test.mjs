import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile, symlink, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { cookieInboxDir, createCookieExport } from '../src/browser/cookie-export.mjs'
import { localRunFor } from '../src/browser/file-transfer.mjs'

const NOW = 1_800_000_000_000
const jar = (extra = []) => [
  ...['SID', 'HSID', 'SSID', 'APISID', 'SAPISID'].map((name, i) => ({ name, value: 'v-' + name, domain: '.google.com', path: '/', expires: NOW / 1000 + 1000 * (i + 1), session: false })),
  { name: 'NID', value: 'other', domain: 'accounts.google.com', path: '/', expires: NOW / 1000 + 5, session: false },
  { name: 'X', value: 'foreign', domain: '.example.com', path: '/', expires: -1, session: true },
  ...extra,
]
async function setup(t, { cookies = jar(), acquireError = null, sendError = null, developerAccessAllowed = true, run = localRunFor(), handler = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cookie-export-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const calls = { acquire: [], send: [], close: 0 }
  const geminiTab = { acquireFork: async input => {
    calls.acquire.push(input)
    if (acquireError) throw acquireError
    return { tabId: 't', cdp: { send: async (method, params) => { calls.send.push([method, params]); if (sendError) throw sendError; if (handler) { const r = handler(method, params); if (r !== undefined) return r } return { cookies } } }, close: async () => { calls.close += 1 } }
  } }
  const logs = []
  const ex = createCookieExport({ geminiTab, sourceBotId: 'gemini-web-models', developerAccessAllowed, seatRun: run, inboxDir: dir, now: () => NOW, warmPollMs: 1, warmLimitMs: 40, sleep: async () => {}, log: line => logs.push(line) })
  return { dir, ex, calls, logs }
}
const result = dir => readFile(join(dir, 'last-export.json'), 'utf8').then(JSON.parse)

test('ce-disabled: the inbox sits under the Body\'s own root, and without one the export is off', () => {
  assert.equal(cookieInboxDir('/srv/bellteam'), '/srv/bellteam/shared/tools/internal-extras/cookie-inbox')
  assert.equal(cookieInboxDir('/tmp/scratch'), '/tmp/scratch/shared/tools/internal-extras/cookie-inbox')
  const ex = createCookieExport({ geminiTab: {}, sourceBotId: 'gemini-web-models', developerAccessAllowed: true, seatRun: async () => ({ code: 0, stdout: '' }) })
  assert.equal(ex.status().state, 'Disabled')
})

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
  assert.deepEqual(await ex.poll(), { ok: true, count: 6, expiresAt: NOW / 1000 + 1000 })
  assert.deepEqual(calls.acquire, [{ botId: 'gemini-web-models', forkId: 'cookie-export' }])
  assert.equal((await result(dir)).requestId, 'req-42rm-rf')
  assert.equal((await readdir(dir)).includes('export-request'), false)
  assert.equal(await ex.poll(), null) // no autonomous export
})

test('ce-ok: allowlisted cookies only, urls include accounts and no leftover temp, files are 0600', async t => {
  const { dir, ex, calls, logs } = await setup(t)
  const res = await ex.exportGoogleSession({ requestId: 'r1' })
  assert.equal(res.ok, true)
  assert.deepEqual(calls.send[0], ['Storage.getCookies', {}])
  const saved = JSON.parse(await readFile(join(dir, 'google-session.json'), 'utf8'))
  assert.deepEqual(saved.map(c => c.name), ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', 'NID']) // accounts host cookies are kept, foreign domains are not
  const diag = await result(dir)
  assert.deepEqual(diag.cookies.map(c => c.name), ['APISID', 'HSID', 'SAPISID', 'SID', 'SSID', 'NID'])
  assert.deepEqual(Object.keys(diag.cookies[0]), ['name', 'domain'])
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
    const got = await result(dir)
    assert.deepEqual({ ...got, cookies: undefined }, { schema: 1, requestId: 'r', at: new Date(NOW).toISOString(), ok: false, reason: 'login_required', cookies: undefined })
    assert.equal(JSON.stringify(got.cookies).includes('v-'), false)
    assert.equal(calls.close, 1)
  }
})

test('ce-slot-unavailable: acquireFork and CDP failures are reasons, never thrown', async t => {
  const a = await setup(t, { acquireError: Object.assign(new Error('timeout at\nhttps://gemini.google.com/app?x=1'), { code: 'BROWSER_CDP_TIMEOUT' }) })
  assert.deepEqual(await a.ex.exportGoogleSession(), { ok: false, reason: 'slot_unavailable' })
  assert.deepEqual(a.logs, ['cookie-export slot unavailable (BROWSER_CDP_TIMEOUT): timeout at [url]'])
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
  const stopping = ex.stop()
  assert.equal(ex.status().state, 'Exporting')
  assert.deepEqual(await ex.exportGoogleSession(), { ok: false, reason: 'disabled' })
  await stopping
  assert.equal((await flight).ok, true)
  assert.equal(calls.close, 1)
  assert.equal(ex.status().state, 'Stopped')
  assert.deepEqual(await ex.exportGoogleSession(), { ok: false, reason: 'disabled' })
  assert.equal((await result(dir)).requestId, 'z')
})

// Warm-up: states the fork page reports, in order; the last one repeats.
const page = (host, extra = {}) => ({ href: 'https://' + host + '/', host, path: '/', ready: true, signIn: false, ...extra })
const warmHandler = states => {
  let i = 0
  return (method, params) => {
    if (method === 'Page.navigate') return {}
    if (method === 'Runtime.evaluate') return { result: { value: JSON.stringify(states[Math.min(i++, states.length - 1)]) } }
    if (method === 'Storage.getCookies') return undefined
  }
}
const serviceCookies = host => [{ name: 'OSID', value: 'o', domain: host, path: '/', expires: NOW / 1000 + 10, session: false }, { name: 'LSID', value: 'l', domain: 'accounts.google.com', path: '/', expires: -1, session: true }]

test('ce-warm: a named host is visited, redirects and sign-in hops are waited out, the final host cookies are kept', async t => {
  const states = [{ href: 'about:blank', host: '', path: '', ready: true, signIn: false }, page('gemini.google.com'), page('accounts.google.com', { path: '/CheckCookie' }), page('sub.google.com', { ready: false }), page('sub.google.com')]
  const { dir, ex, calls } = await setup(t, { cookies: [...jar(), ...serviceCookies('sub.google.com'), ...serviceCookies('docs.google.com')], handler: warmHandler(states) })
  const res = await ex.exportGoogleSession({ requestId: 'w', host: 'docs.google.com' })
  assert.equal(res.ok, true)
  assert.deepEqual(calls.send.find(([m]) => m === 'Page.navigate')[1], { url: 'https://docs.google.com/' })
  const diag = await result(dir)
  assert.equal(diag.finalHost, 'sub.google.com')
  assert.deepEqual(diag.cookies.filter(c => c.name === 'OSID').map(c => c.domain), ['docs.google.com', 'sub.google.com'])
  assert.equal(JSON.stringify(diag).includes('"o"'), false)
  assert.equal(calls.close, 1)
})

test('ce-warm-login-required: staying on the accounts host, or a sign-in link on the final host, writes no cookie file', async t => {
  const a = await setup(t, { handler: warmHandler([page('accounts.google.com', { path: '/v3/signin/identifier' })]) })
  assert.deepEqual(await a.ex.exportGoogleSession({ requestId: 'a', host: 'docs.google.com' }), { ok: false, reason: 'login_required' })
  assert.deepEqual((await readdir(a.dir)).sort(), ['last-export.json'])
  assert.equal((await result(a.dir)).finalHost, 'accounts.google.com')
  const b = await setup(t, { handler: warmHandler([page('docs.google.com', { signIn: true })]) })
  assert.deepEqual(await b.ex.exportGoogleSession({ requestId: 'b', host: 'docs.google.com' }), { ok: false, reason: 'login_required' })
  assert.deepEqual((await readdir(b.dir)).sort(), ['last-export.json'])
  assert.equal((await result(b.dir)).finalHost, 'docs.google.com')
  assert.equal(b.calls.close, 1)
})

test('ce-warm-timeout: a page that never settles is cdp_failed with the last valid host, fork closed', async t => {
  const a = await setup(t, { handler: warmHandler([{ href: 'about:blank', host: '', path: '', ready: true, signIn: false }]) })
  assert.deepEqual(await a.ex.exportGoogleSession({ requestId: 'a', host: 'docs.google.com' }), { ok: false, reason: 'cdp_failed' })
  assert.equal(a.calls.close, 1)
  const b = await setup(t, { handler: warmHandler([page('docs.google.com', { ready: false })]) })
  await b.ex.exportGoogleSession({ requestId: 'b', host: 'docs.google.com' })
  assert.equal((await result(b.dir)).finalHost, 'docs.google.com')
  const c = await setup(t, { handler: method => method === 'Page.navigate' ? { errorText: 'net::ERR_NAME_NOT_RESOLVED' } : undefined })
  assert.equal((await c.ex.exportGoogleSession({ host: 'docs.google.com' })).reason, 'cdp_failed')
})

test('ce-warm: only google.com hosts are navigated; others are a plain export', async t => {
  for (const host of ['evil.example.com', 'accounts.google.com', 'docs.google.com:8080', 'Docs.Google.com', 'google.com', 'a.google.com/x', '']) {
    const { ex, calls } = await setup(t)
    assert.equal((await ex.exportGoogleSession({ requestId: 'h', host })).ok, true)
    assert.equal(calls.send.some(([m]) => m === 'Page.navigate'), false, host)
  }
})

test('ce-request: the marker second line names the host, a missing Storage domain falls back to Network.getCookies', async t => {
  const { dir, ex, calls } = await setup(t, { handler: (method, params) => {
    if (method === 'Storage.getCookies') throw new Error('unsupported')
    if (method === 'Page.navigate') return {}
    if (method === 'Runtime.evaluate') return { result: { value: JSON.stringify(page('docs.google.com')) } }
  } })
  await writeFile(join(dir, 'export-request'), 'req-9\r\nhost=docs.google.com\n')
  assert.equal((await ex.poll()).ok, true)
  assert.equal(calls.send.find(([m]) => m === 'Page.navigate')[1].url, 'https://docs.google.com/')
  const net = calls.send.find(([m]) => m === 'Network.getCookies')
  assert.deepEqual(net[1].urls, ['https://www.google.com/', 'https://accounts.google.com/', 'https://docs.google.com/'])
  assert.equal((await result(dir)).requestId, 'req-9')
})
