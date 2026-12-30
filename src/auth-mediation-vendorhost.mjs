import { createServer } from 'node:net'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomUUID } from 'node:crypto'
import { chmod, rm } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { crc32 } from 'node:zlib'
import { VENDOR_PROTOCOL, VENDOR_SOCKET, BATCH_MS, COMMAND_MS, PARALLEL, REGIONS, COMMANDS, MAX_REPLY, KIND_OF, project, isObject } from './auth-mediation/vendor-contract.mjs'

// The vendor host (yui-vendor-keys.md): its own container, no module mounts. It makes the fixed vendor calls and parses every vendor answer and LAN frame.
// It holds only the secrets of the calls in flight and the Tuya access tokens (memory). The child authorizes and opens; this process never reads a key store.
const MAX_ANSWER = 1 << 20, MAX_LINE = 2 << 20, LINE_MS = 10000
const SWITCHBOT = 'https://api.switch-bot.com/v1.1', REMO = 'https://api.nature.global/1'
const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'])
const fail = code => Object.assign(new Error(code), { vendorCode: code })
const sha = text => createHash('sha256').update(text).digest('hex')

export function createVendorCalls({ fetchImpl = fetch, now = Date.now } = {}) {
  const tokens = new Map() // tuya (host, accessId, secret) -> {token, until}

  // One HTTPS call: fixed origin, no redirect followed, bounded answer. A command that may have left is "unknown", never "not sent".
  async function ask(url, init, { command, signal }) {
    if (signal.aborted) throw fail(command ? 'not_sent' : 'timeout')
    try {
      const res = await fetchImpl(url, { ...init, redirect: 'manual', signal })
      const chunks = []; let size = 0
      for await (const chunk of res.body ?? []) { size += chunk.length; if (size > MAX_ANSWER) throw fail(command ? 'unknown' : 'unavailable'); chunks.push(chunk) }
      let json; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { json = undefined }
      return { status: res.status, ok: res.status >= 200 && res.status < 300, json }
    } catch (error) {
      if (error?.vendorCode) throw error
      if (NEVER_SENT.has(error?.cause?.code)) throw fail(command ? 'not_sent' : 'unavailable')
      throw fail(command ? 'unknown' : signal.aborted ? 'timeout' : 'unavailable')
    }
  }
  // A 2xx answer that is not the vendor's shape says nothing about a command.
  const unclear = (out, ctx) => fail(out.ok ? (ctx.command ? 'unknown' : 'unavailable') : 'http_' + out.status)

  async function switchbot(path, { token, secret }, body, ctx) {
    const t = String(now()), nonce = randomUUID()
    const headers = { Authorization: token, sign: createHmac('sha256', secret).update(token + t + nonce).digest('base64'), t, nonce, 'Content-Type': 'application/json; charset=utf8' }
    const out = await ask(SWITCHBOT + path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers }, ctx)
    const code = out.json?.statusCode
    if (Number.isInteger(code) && code !== 100) throw fail('vendor_' + code)
    if (!out.ok || code !== 100) throw unclear(out, ctx)
    return out.json.body
  }

  async function remo(path, { token }, form, ctx) {
    const headers = { Authorization: `Bearer ${token}`, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) }
    const out = await ask(REMO + path, form ? { method: 'POST', headers, body: String(new URLSearchParams(form)) } : { headers }, ctx)
    if (!out.ok) throw fail('http_' + out.status)
    if (!ctx.command && out.json === undefined) throw fail('unavailable')
    return out.json
  }

  async function tuyaCall(region, { accessId, secret }, method, path, accessToken, payload, ctx) {
    const t = String(now()), nonce = randomUUID(), body = payload === undefined ? '' : JSON.stringify(payload)
    // Tuya verifies over raw values with the query sorted by key, whatever the sent URL encodes.
    const [route, query] = path.split('?'), signed = query ? route + '?' + query.split('&').sort().map(decodeURIComponent).join('&') : route
    const toSign = accessId + accessToken + t + nonce + [method, sha(body), '', signed].join('\n')
    const headers = { client_id: accessId, sign: createHmac('sha256', secret).update(toSign).digest('hex').toUpperCase(), t, nonce, sign_method: 'HMAC-SHA256',
      ...(accessToken ? { access_token: accessToken } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }
    const out = await ask(REGIONS[region] + path, { method, headers, ...(body ? { body } : {}) }, ctx)
    if (out.json?.success === false && Number.isInteger(out.json.code)) throw fail('vendor_' + out.json.code)
    if (out.json?.success !== true) throw unclear(out, ctx)
    return out.json.result
  }

  // Only Tuya's "token invalid" (1010, not executed) is retried once with a new token.
  async function tuya(region, secrets, method, path, payload, ctx) {
    const key = sha([region, secrets.accessId, secrets.secret].join('\0'))
    const token = async () => {
      const cached = tokens.get(key)
      if (cached && now() < cached.until) return cached.token
      let got
      try { got = await tuyaCall(region, secrets, 'GET', '/v1.0/token?grant_type=1', '', undefined, { ...ctx, command: false }) }
      catch (error) { if (ctx.command && !/^(?:vendor|http)_/u.test(error.vendorCode ?? '')) throw fail('not_sent'); throw error } // the command has not left yet
      if (typeof got?.access_token !== 'string') throw fail(ctx.command ? 'not_sent' : 'unavailable')
      tokens.set(key, { token: got.access_token, until: now() + Math.max(60, (Number(got.expire_time) || 7200) - 60) * 1000 })
      return got.access_token
    }
    try { return await tuyaCall(region, secrets, method, path, await token(), payload, ctx) } catch (error) {
      if (error.vendorCode !== 'vendor_1010') throw error
      tokens.delete(key)
      return tuyaCall(region, secrets, method, path, await token(), payload, ctx)
    }
  }

  function tuyaPath({ kind, id, ids, room, cursor }, uid) {
    const u = () => encodeURIComponent(uid), q = name => cursor ? `&${name}=${encodeURIComponent(cursor)}` : ''
    return {
      status_batch: () => `/v1.0/iot-03/devices/status?device_ids=${encodeURIComponent(ids.join(','))}`,
      status: () => `/v1.0/iot-03/devices/${id}/status`, device: () => `/v1.0/iot-03/devices/${id}`,
      user_devices: () => `/v1.0/users/${u()}/devices`, associated_devices: () => `/v1.0/iot-01/associated-users/actions/devices?uid=${u()}`,
      iot03_devices: () => '/v1.0/iot-03/devices?page_no=1&page_size=100', v13_devices: () => '/v1.3/iot-03/devices?page_size=100' + q('last_row_key'),
      v2_devices: () => '/v2.0/cloud/thing/device?page_size=20' + q('last_id'), homes: () => `/v1.0/users/${u()}/homes`,
      home_devices: () => `/v1.0/homes/${id}/devices`, rooms: () => `/v1.0/homes/${id}/rooms`, room_devices: () => `/v1.0/homes/${id}/rooms/${room}/devices`,
      specifications: () => `/v1.1/devices/${id}/specifications`,
    }[kind]()
  }

  // Lists come back as {list}; local keys are taken out of every entry and returned apart, for the child to seal.
  function tuyaShape(kind, result, localKeys) {
    const listOf = (value, ...names) => Array.isArray(value) ? value : names.map(n => value?.[n]).find(Array.isArray) ?? []
    const takeKey = d => {
      const id = String(d?.id || d?.devId || d?.device_id || d?.deviceId || ''), key = d?.local_key ?? d?.localKey
      if (id && typeof key === 'string' && Buffer.byteLength(key) === 16) localKeys[id] = key
      return d
    }
    if (kind === 'status_batch') return listOf(result)
    if (kind === 'status') return listOf(result, 'status', 'result')
    if (kind === 'device') return takeKey(result)
    if (kind === 'homes') return { list: listOf(result, 'homes', 'list') }
    if (kind === 'rooms') return { list: listOf(result, 'rooms', 'list') }
    if (kind === 'specifications') return result
    return { list: listOf(result, 'devices', 'list', 'device_list', 'data').map(takeKey), last_row_key: result?.last_row_key, has_more: result?.has_more }
  }

  // One typed call -> {ok: true, result, localKeys?} | {ok: false, code}. An error ends this call only.
  async function one(action, args, secrets, signal) {
    const ctx = { command: COMMANDS.has(action), signal }, localKeys = {}
    try {
      let result
      if (action === 'switchbot.devices') result = await switchbot('/devices', secrets, null, ctx)
      else if (action === 'switchbot.status') result = await switchbot(`/devices/${args.id}/status`, secrets, null, ctx)
      else if (action === 'switchbot.command') result = await switchbot(`/devices/${args.id}/commands`, secrets, { command: args.command, parameter: args.parameter ?? 'default', commandType: 'command' }, ctx)
      else if (action === 'remo.devices') result = await remo('/devices', secrets, null, ctx)
      else if (action === 'remo.appliances') result = await remo('/appliances', secrets, null, ctx)
      else if (action === 'remo.aircon') { const { id, ...form } = args; result = await remo(`/appliances/${id}/aircon_settings`, secrets, form, ctx) }
      else if (action === 'remo.light') result = await remo(`/appliances/${args.id}/light`, secrets, { button: args.button }, ctx)
      else if (action === 'remo.signal') result = await remo(`/signals/${args.id}/send`, secrets, {}, ctx)
      else if (action === 'tuya.read') result = tuyaShape(args.kind, await tuya(args.region, secrets, 'GET', tuyaPath(args, secrets.uid), undefined, ctx), localKeys)
      else if (action === 'tuya.command') result = await tuya(args.region, secrets, 'POST', `/v1.0/iot-03/devices/${args.id}/commands`, { commands: args.commands }, ctx)
      else return { ok: false, code: 'refused' }
      return { ok: true, result: project(action, args, result), ...(Object.keys(localKeys).length ? { localKeys } : {}) }
    } catch (error) { return { ok: false, code: error?.vendorCode ?? (ctx.command ? 'unknown' : 'unavailable') } }
  }

  // A batch answers within the time limit: PARALLEL reads at a time, late ones are "timeout".
  async function batch(reads) {
    const signal = AbortSignal.timeout(BATCH_MS), out = new Array(reads.length); let next = 0, size = 0
    await Promise.all(Array.from({ length: Math.min(PARALLEL, reads.length) }, async () => {
      while (next < reads.length) {
        const i = next++, read = reads[i]
        const got = await one(read.action, read.args, read.secrets, signal)
        size += Buffer.byteLength(JSON.stringify(got))
        out[i] = size > MAX_REPLY - (64 << 10) ? { ok: false, code: 'timeout' } : got // over the reply bound: asked again, as a late read is
      }
    }))
    return out
  }

  return async function call(request) {
    if (request.action === 'batch') return { ok: true, result: await batch(request.reads) }
    if (request.action === 'tuya.lan.frame') return { ok: true, result: request.items.map(item => guard(() => ({ ok: true, frame: buildFrame(item, now()).toString('base64') }))) }
    if (request.action === 'tuya.lan.decode') return { ok: true, result: request.items.map(item => guard(() => decodeFrame(item))) }
    if (!KIND_OF(String(request.action)) || !isObject(request.args)) return { ok: false, code: 'refused' }
    return one(request.action, request.args, request.secrets, AbortSignal.timeout(COMMANDS.has(request.action) ? COMMAND_MS : BATCH_MS))
  }
}
const guard = work => { try { return work() } catch (error) { return { ok: false, code: error?.vendorCode ?? 'bad_frame' } } }

// Tuya LAN frames, 3.1 and 3.3 (the same bytes as Yui's self-hosted tuya-lan.ts).
const PREFIX = 0x000055aa, SUFFIX = 0x0000aa55
const ecb = (make, key, data) => { const c = make('aes-128-ecb', Buffer.from(key, 'utf8'), null); return Buffer.concat([c.update(data), c.final()]) }
export function frameOf(seq, cmd, payload) {
  const head = Buffer.alloc(16); [PREFIX, seq, cmd, payload.length + 8].forEach((v, i) => head.writeUInt32BE(v, i * 4))
  const tail = Buffer.alloc(8); tail.writeUInt32BE(crc32(Buffer.concat([head, payload])), 0); tail.writeUInt32BE(SUFFIX, 4)
  return Buffer.concat([head, payload, tail])
}
export function buildFrame({ id, version, cmd, seq, dps, localKey }, at) {
  const t = String(Math.floor(at / 1000))
  const body = Buffer.from(JSON.stringify(cmd === 'query' ? { gwId: id, devId: id, uid: id, t } : { devId: id, uid: id, t, dps }))
  if (cmd === 'query') return frameOf(seq, 0x0a, version === '3.1' ? body : ecb(createCipheriv, localKey, body))
  const encrypted = ecb(createCipheriv, localKey, body)
  if (version === '3.3') return frameOf(seq, 0x07, Buffer.concat([Buffer.from('3.3'), Buffer.alloc(12), encrypted]))
  const data = encrypted.toString('base64')
  const md5 = createHash('md5').update(`data=${data}||lpv=3.1||${localKey}`).digest('hex')
  return frameOf(seq, 0x07, Buffer.from(`3.1${md5.slice(8, 24)}${data}`))
}
export function decodeFrame({ version, frame, localKey }) {
  const buf = Buffer.from(frame, 'base64')
  if (buf.length < 24 || buf.readUInt32BE(0) !== PREFIX) throw fail('bad_frame')
  const total = 16 + buf.readUInt32BE(12)
  if (total < 24 || buf.length < total || buf.readUInt32BE(total - 4) !== SUFFIX || crc32(buf.subarray(0, total - 8)) !== buf.readUInt32BE(total - 8)) throw fail('bad_frame')
  const data = buf.subarray(20, total - 8)
  if (!data.length) throw fail('bad_frame')
  let text
  if (data[0] === 0x7b) { if (version === '3.3') throw fail('bad_frame'); text = data.toString('utf8') } // 3.3 takes ciphertext only (SEC-137)
  else {
    const head = data.subarray(0, 3).toString('latin1')
    const encrypted = head === '3.1' ? Buffer.from(data.subarray(19).toString('ascii'), 'base64') : head === '3.3' ? data.subarray(15) : data
    try { text = ecb(createDecipheriv, localKey, encrypted).toString('utf8') } catch { throw fail('bad_key') }
  }
  let json; try { json = JSON.parse(text) } catch { throw fail('bad_frame') }
  if (!isObject(json?.dps)) throw fail('bad_frame')
  return { ok: true, dps: json.dps }
}

// The socket: one connection, two request lines (hello, call), two answer lines.
export function createVendorHost({ socketPath = VENDOR_SOCKET, call = createVendorCalls() } = {}) {
  let server = null
  function serve(socket) {
    let buffer = '', hello = false, taken = false
    const timer = setTimeout(() => socket.destroy(), LINE_MS)
    socket.setEncoding('utf8'); socket.on('error', () => socket.destroy()); socket.on('close', () => clearTimeout(timer))
    socket.on('data', chunk => {
      buffer += chunk
      if (buffer.length > MAX_LINE) return socket.destroy()
      let at; while (!taken && (at = buffer.indexOf('\n')) >= 0) {
        let request; try { request = JSON.parse(buffer.slice(0, at)) } catch { return socket.destroy() }
        buffer = buffer.slice(at + 1)
        if (!hello) {
          if (request?.op !== 'hello' || request.version !== VENDOR_PROTOCOL) return void socket.end(JSON.stringify({ outcome: 'error', error: 'VENDOR_HOST_VERSION' }) + '\n')
          hello = true; socket.write(JSON.stringify({ outcome: 'ok', version: VENDOR_PROTOCOL }) + '\n'); continue
        }
        taken = true; clearTimeout(timer)
        void Promise.resolve().then(() => call(request)).then(reply => socket.end(JSON.stringify(reply) + '\n')).catch(() => socket.destroy())
      }
    })
  }
  return {
    async start() {
      await rm(socketPath, { force: true })
      server = createServer(serve)
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) })
      await chmod(socketPath, 0o660) // the folder's group (set by the deploy) is the one other party: the Body
    },
    async close() { if (server) await new Promise(resolve => server.close(resolve)) },
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const host = createVendorHost()
  await host.start()
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void host.close().then(() => process.exit(0)))
}
