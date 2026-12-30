import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createAuthMediationFacade } from '../src/auth-mediation-facade.mjs'
import { relayAnswer } from '../src/auth-mediation-relay.mjs'
import { createVendorHost, createVendorCalls, decodeFrame, frameOf } from '../src/auth-mediation-vendorhost.mjs'
import { createVendorHostClient } from '../src/auth-mediation/vendor-client.mjs'
import { validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'

const UNIT = '/srv/bellteam/shared/tools/auth-mediation/callers/yuihome/yuihome.sock', HOME = 'home-1234', LOCAL = 'abcdef0123456789'
const SECRET = 'switchbot-secret-value', TOKEN = 'switchbot-token-value'
const key = () => randomBytes(32).toString('base64')

const answer = (body, status = 200) => new Response(JSON.stringify(body), { status })
async function fakeVendor(url, init) {
  const u = new URL(url)
  assert.equal(init.redirect, 'manual')
  if (u.hostname === 'api.switch-bot.com') return answer(init.method === 'POST' ? { statusCode: 161 } : { statusCode: 100, body: { deviceList: [{ deviceId: 'D1', deviceName: 'lamp', deviceType: 'Bot', extra: 'dropped' }], echo: 'dropped' } })
  if (u.pathname === '/v1.0/token') return answer({ success: true, result: { access_token: 'tuya-access-token', expire_time: 7200 } })
  if (u.pathname.startsWith('/v1.0/users/')) return answer({ success: true, result: [{ id: 'dev1', name: 'plug', local_key: LOCAL, ip: '192.168.1.9' }] })
  return answer({ success: true, result: true })
}

async function setup(t, { grants = ['vendor yui'], call, unit = UNIT } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vendor-')), socketPath = join(dir, 'v.sock')
  const host = createVendorHost({ socketPath, call: call ?? createVendorCalls({ fetchImpl: fakeVendor }) })
  await host.start()
  t.after(async () => { await host.close(); await rm(dir, { recursive: true, force: true }) })
  const fields = { vendor_key: key(), vendor_key_id: 'k1' }, lines = [], clock = { at: Date.parse('2026-12-30T00:10:00Z') }
  let reads = 0
  const core = createAuthCore({
    store: { read: async () => ({ vault: 'v', cache_seconds: 0, stopped: [], bots: {}, units: { [unit]: { grants: grants.map(command => ({ command })) } } }) },
    items: { get: async () => { reads++; return { fields, hit: false } }, flush() {} }, roots: async () => ({}), audit: line => lines.push(line),
    now: () => new Date(clock.at), vendorHost: createVendorHostClient({ path: socketPath, report: () => {} }),
  })
  const vendor = async (action, args, extra = {}) => {
    const params = { name: 'yui', action, home: HOME, args, via: 'caller-socket', unit, ...extra }
    validateAuthMediationRequest('vendor', params, { generation: 'g' })
    const result = await core.vendor(params)
    validateAuthMediationResult('vendor', result)
    return result
  }
  const seal = async (kind, typed) => (await vendor('seal', { kind, ...typed })).result.sealed
  return { vendor, seal, core, fields, lines, clock, dir, reads: () => reads }
}

test('vendor: a sealed key is used and never comes back; another home or a changed blob cannot open it', async t => {
  const { vendor, seal } = await setup(t)
  const sealed = await seal('switchbot', { token: TOKEN, secret: SECRET })
  const got = await vendor('switchbot.devices', {}, { sealed })
  assert.deepEqual(got, { outcome: 'granted', result: { deviceList: [{ deviceId: 'D1', deviceName: 'lamp', deviceType: 'Bot' }] } })
  assert.deepEqual(await vendor('switchbot.devices', {}, { sealed, home: 'home-other' }), { outcome: 'error', code: 'bad_blob' })
  assert.deepEqual(await vendor('switchbot.command', { id: 'D1', command: 'press' }, { sealed }), { outcome: 'error', code: 'vendor_161' })
  assert.doesNotMatch(JSON.stringify([sealed, got]), new RegExp(TOKEN + '|' + SECRET, 'u'))
})

test('vendor: rotation reseals; a key we do not hold is our fault, not the user\'s blob', async t => {
  const { vendor, seal, fields } = await setup(t)
  const sealed = await seal('switchbot', { token: TOKEN, secret: SECRET })
  Object.assign(fields, { vendor_key_k1: fields.vendor_key, vendor_key: key(), vendor_key_id: 'k2' })
  assert.match((await vendor('switchbot.devices', {}, { sealed })).resealed, /^v1\.k2\./u)
  delete fields.vendor_key_k1
  assert.deepEqual(await vendor('switchbot.devices', {}, { sealed }), { outcome: 'error', code: 'unavailable' })
})

test('vendor: without the grant nothing is read', async t => {
  const { vendor, reads } = await setup(t, { grants: [] })
  assert.deepEqual(await vendor('seal', { kind: 'remo', token: TOKEN }), { outcome: 'denied', code: 'refused' })
  assert.equal(reads(), 0)
})

test('vendor: Tuya is signed over raw values with the query sorted by key', async () => {
  const sent = [], calls = createVendorCalls({ fetchImpl: async (url, init) => { sent.push({ url: new URL(url), init }); return fakeVendor(url, init) } })
  const signedAs = async (args, path) => {
    await calls({ action: 'tuya.read', args: { region: 'us', ...args }, secrets: { accessId: 'id', secret: 'key', uid: 'u' } })
    const { headers } = sent.at(-1).init
    const text = 'id' + headers.access_token + headers.t + headers.nonce + ['GET', createHash('sha256').update('').digest('hex'), '', path].join('\n')
    assert.equal(headers.sign, createHmac('sha256', 'key').update(text).digest('hex').toUpperCase())
  }
  await signedAs({ kind: 'status_batch', ids: ['a', 'b'] }, '/v1.0/iot-03/devices/status?device_ids=a,b')
  await signedAs({ kind: 'v13_devices', cursor: 'x=&y' }, '/v1.3/iot-03/devices?last_row_key=x=&y&page_size=100')
  assert.equal(sent.at(-1).url.searchParams.get('last_row_key'), 'x=&y')
})

test('vendor: before the request leaves a command is not_sent, after it unknown', async t => {
  const { vendor, seal, dir } = await setup(t, { call: async () => { throw new Error('cut') } })
  const sealed = await seal('switchbot', { token: TOKEN, secret: SECRET })
  assert.deepEqual(await vendor('switchbot.command', { id: 'D1', command: 'press' }, { sealed }), { outcome: 'error', code: 'unknown' })
  assert.deepEqual(await vendor('switchbot.devices', {}, { sealed }), { outcome: 'error', code: 'unavailable' })
  await assert.rejects(createVendorHostClient({ path: join(dir, 'none.sock'), report: () => {} })({}, 1000), error => error.sent === false)
  const calls = createVendorCalls({ fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }) } })
  assert.deepEqual(await calls({ action: 'switchbot.command', args: { id: 'D1', command: 'press' }, secrets: { token: TOKEN, secret: SECRET } }), { ok: false, code: 'unknown' })
})

test('vendor: a LAN local key comes back only sealed, and the module makes and reads the frames', async t => {
  const { vendor, seal } = await setup(t)
  const sealed = await seal('tuya', { accessId: 'access-id-value', secret: 'tuya-secret-value', uid: 'uid-value' })
  assert.deepEqual(await vendor('tuya.read', { kind: 'user_devices', region: 'jp' }, { sealed }), { outcome: 'error', code: 'refused' })
  const listed = await vendor('tuya.read', { kind: 'user_devices', region: 'us', localKeys: true }, { sealed })
  const [device] = listed.result.list
  assert.deepEqual(Object.keys(device).sort(), ['id', 'name', 'sealedLocal'])
  assert.doesNotMatch(JSON.stringify(listed), new RegExp(LOCAL, 'u'))
  const frames = await vendor('tuya.lan.frame', { items: [{ id: 'dev1', version: '3.3', cmd: 'control', seq: 1, dps: { 1: true }, sealed: device.sealedLocal }] })
  assert.equal(frames.result[0].ok, true)
  // a device answer is a frame with a return code in front of the ciphertext
  const frame = Buffer.from(frames.result[0].frame, 'base64')
  assert.equal(frame.readUInt32BE(8), 7)
  assert.throws(() => decodeFrame({ version: '3.3', frame: Buffer.alloc(40).toString('base64'), localKey: LOCAL }), /bad_frame/u)
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(LOCAL), null)
  const reply = frameOf(1, 0x0a, Buffer.concat([Buffer.alloc(4), cipher.update('{"dps":{"1":true}}'), cipher.final()])).toString('base64')
  assert.deepEqual((await vendor('tuya.lan.decode', { items: [{ id: 'dev1', version: '3.3', frame: reply, sealed: device.sealedLocal }] })).result, [{ ok: true, dps: { 1: true } }])
  const wrong = await vendor('tuya.lan.decode', { items: [{ id: 'dev2', version: '3.3', frame: frames.result[0].frame, sealed: device.sealedLocal }] })
  assert.deepEqual(wrong.result, [{ ok: false, code: 'bad_blob' }])
})

test('vendor: the audit sums calls per hour and holds no home, device or value', async t => {
  const { vendor, seal, core, lines, clock } = await setup(t)
  const sealed = await seal('switchbot', { token: TOKEN, secret: SECRET })
  const reads = [{ action: 'switchbot.devices', args: {}, sealed }, { action: 'switchbot.devices', args: {}, sealed: 'v1.k1.AAAA' }]
  for (let i = 0; i < 3; i++) assert.deepEqual((await vendor('batch', { purpose: 'poll', reads })).result.map(r => r.code ?? 'ok'), ['ok', 'bad_blob'])
  assert.equal(lines.filter(l => l.action === 'poll').length, 1) // the first failure only
  clock.at += 3600000
  core.flushVendor()
  assert.deepEqual(lines.filter(l => l.count).map(l => [l.action, l.outcome, l.count]), [['poll', 'granted', 3], ['poll', 'bad_blob', 3]])
  assert.doesNotMatch(JSON.stringify(lines), new RegExp([HOME, 'D1', TOKEN, SECRET].join('|'), 'u'))
})

test('vendor: a request on the yuihome caller socket reaches the vendor host (relay.py, Body, child, host)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vendor-relay-')), unit = join(dir, 'callers', 'yuihome', 'yuihome.sock'), body = join(dir, 'body.sock')
  const { core } = await setup(t, { unit })
  const facade = createAuthMediationFacade({ bots: {}, controller: { request: async (method, params) => {
    validateAuthMediationRequest(method, params, { generation: 'g' })
    return core[method](params)
  } } })
  const server = createServer(c => { let text = ''; c.on('data', async d => { text += d; if (text.includes('\n')) c.end(JSON.stringify(await relayAnswer(JSON.parse(text), facade)) + '\n') }) })
  await new Promise(resolve => server.listen(body, resolve))
  const relay = spawn('python3', ['scripts/auth-mediation/relay.py'], { env: { ...process.env, AUTH_RELAY_DIR: dir, AUTH_RELAY_BODY: body }, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(async () => { relay.kill('SIGTERM'); server.close(); await rm(dir, { recursive: true, force: true }) })
  await new Promise((resolve, reject) => { relay.once('exit', reject); relay.stdout.on('data', d => String(d).includes('ready') && resolve()) })
  const ask = request => new Promise((resolve, reject) => { const c = connect(unit); let out = ''; c.on('connect', () => c.write(JSON.stringify(request) + '\n')); c.on('data', d => { out += d }); c.on('end', () => resolve(JSON.parse(out))); c.on('error', reject) })
  const base = { op: 'vendor', name: 'yui', home: HOME }
  const { sealed } = (await ask({ ...base, action: 'seal', args: { kind: 'switchbot', token: TOKEN, secret: SECRET } })).result
  assert.deepEqual(await ask({ ...base, action: 'switchbot.devices', args: {}, sealed }), { outcome: 'granted', result: { deviceList: [{ deviceId: 'D1', deviceName: 'lamp', deviceType: 'Bot' }] } })
  assert.deepEqual(await ask({ ...base, action: 'switchbot.devices' }), { outcome: 'error', code: 'refused' })
})

test('vendor facade: a rejected call is a code, and a command that may have left is never not_sent', async () => {
  const via = error => createAuthMediationFacade({ bots: {}, controller: { request: async () => { throw error } } }).vendor
  const original = console.error; console.error = () => {}
  try {
    assert.deepEqual(await via({ outcome: 'not_accepted' })({ action: 'remo.light' }), { outcome: 'error', code: 'not_sent' })
    assert.deepEqual(await via({})({ action: 'remo.light' }), { outcome: 'error', code: 'unknown' })
    assert.deepEqual(await via({ outcome: 'not_accepted' })({ action: 'batch' }), { outcome: 'error', code: 'unavailable' })
    assert.deepEqual(await via({ code: 'AUTH_MEDIATION_INVALID' })({ action: 'batch' }), { outcome: 'error', code: 'refused' })
  } finally { console.error = original }
})
