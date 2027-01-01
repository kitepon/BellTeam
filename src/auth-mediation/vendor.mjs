import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { BATCH_MS, COMMAND_MS, BATCH_MAX, LAN_MAX, MAX_REQUEST, COMMANDS, READS, ID, KIND_OF, project, validArgs, validSealFields, validLanItem, isObject } from './vendor-contract.mjs'

// The module child's side of op 'vendor' (yui-vendor-keys.md): grant, the master key of the item "vendor <name>", seal / open, the call to the vendor host, the audit.
// No op returns an opened value. No audit line holds a home id, a device id or a value.
const HOUR = 3600000
const coded = code => Object.assign(new Error(code), { vendorCode: code })

function keyring(fields) {
  const current = fields?.vendor_key_id
  const key = text => { const raw = Buffer.from(String(text ?? '').trim(), 'base64'); return raw.length === 32 ? raw : null }
  if (!ID.test(current ?? '') || !key(fields.vendor_key)) return null
  return { current, of: id => id === current ? key(fields.vendor_key) : key(fields[`vendor_key_${id}`]) }
}
const aadOf = (home, kind, deviceId) => Buffer.from(`yui-vendor:v1:${home}:${kind}${kind === 'tuya-local' ? ':' + deviceId : ''}`)
export function sealBlob(ring, home, kind, deviceId, value) {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', ring.of(ring.current), nonce)
  cipher.setAAD(aadOf(home, kind, deviceId))
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
  return `v1.${ring.current}.${Buffer.concat([nonce, body, cipher.getAuthTag()]).toString('base64')}`
}
// {value, resealed?}. bad_blob only when the named key is here and the blob does not authenticate; a key we do not hold is a fault on our side (unavailable).
function openBlob(ring, home, kind, deviceId, blob) {
  const parts = typeof blob === 'string' ? blob.split('.') : []
  if (parts.length !== 3 || parts[0] !== 'v1' || !ID.test(parts[1])) throw coded('bad_blob')
  const key = ring.of(parts[1])
  if (!key) throw coded('unavailable')
  let value
  try {
    const raw = Buffer.from(parts[2], 'base64'), cipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
    cipher.setAAD(aadOf(home, kind, deviceId)); cipher.setAuthTag(raw.subarray(-16))
    value = JSON.parse(Buffer.concat([cipher.update(raw.subarray(12, -16)), cipher.final()]).toString('utf8'))
  } catch { throw coded('bad_blob') }
  return { value, ...(parts[1] === ring.current ? {} : { resealed: sealBlob(ring, home, kind, deviceId, value) }) }
}

// A reply that holds an input secret is refused (values shorter than 6 characters are not looked for, as makeScrubber does).
const leaks = (value, secrets) => {
  const text = JSON.stringify(value ?? null)
  return secrets.some(s => typeof s === 'string' && s.length >= 6 && text.includes(JSON.stringify(s).slice(1, -1)))
}

export function createVendor({ host, open, record, now = () => new Date(), every = setInterval }) {
  // Commands, polls and syncs are summed per hour per (caller, item, action, outcome); the first failure of one also gets its own line.
  const sums = new Map()
  const flush = (all = true) => {
    const hour = Math.floor(now().getTime() / HOUR)
    for (const [key, sum] of sums) if (all || sum.hour !== hour) {
      sums.delete(key)
      record({ time: now().toISOString(), request_id: randomUUID(), caller: sum.caller, item: sum.item, held: sum.held, via: 'caller-socket', action: sum.action, count: sum.count, hour: new Date(sum.hour * HOUR).toISOString() }, sum.outcome)
    }
  }
  every(() => flush(false), 60000)?.unref?.()
  const count = (rec, action, outcome) => {
    flush(false)
    const key = [rec.caller, rec.item, action, outcome, rec.held].join('\0'), sum = sums.get(key)
    if (sum) return void sum.count++
    sums.set(key, { caller: rec.caller, item: rec.item, held: rec.held, action, outcome, count: 1, hour: Math.floor(now().getTime() / HOUR) })
    if (outcome !== 'granted') record({ ...rec, request_id: randomUUID(), action }, outcome)
  }

  // request: {action, name, home, sealed?, args, via, unit}
  async function vendor(request) {
    const item = `vendor ${request.name}`
    const rec = { time: now().toISOString(), request_id: randomUUID(), caller: null, item, via: request.via }
    const gate = await open(request, item) // identify, authorize, then the item read; nothing is read without the grant
    rec.caller = gate.caller
    if (gate.held) rec.held = gate.held
    const line = (outcome, extra = {}) => record(rec, outcome, { action: request.action, ...extra })
    const failed = code => ({ outcome: 'error', code })
    if (gate.outcome !== 'granted') { line(gate.outcome, gate.opClass ? { op_class: gate.opClass } : {}); return gate.outcome === 'error' ? failed('unavailable') : { outcome: gate.outcome, code: 'refused' } }
    const ring = keyring(gate.fields)
    if (!ring) { line('error', { class: 'key-item' }); return failed('unavailable') }
    const refused = () => { line('error', { class: 'refused' }); return failed('refused') }
    const { action, home, args } = request
    if (!ID.test(home ?? '') || !isObject(args) || JSON.stringify([request.sealed, args]).length > MAX_REQUEST) return refused()
    const opened = (kind, deviceId, blob) => openBlob(ring, home, kind, deviceId, blob)

    if (action === 'seal') {
      const { kind, base, ...fields } = args
      if (!validSealFields(kind, fields)) return refused()
      let kept = {}
      try { if (base !== undefined) kept = opened(kind, fields.deviceId, base).value } catch (error) { line('error', { class: error.vendorCode }); return failed(error.vendorCode) }
      const { deviceId, ...typed } = fields, value = { ...kept, ...typed }
      if (!(kind === 'tuya-local' ? value.localKey && deviceId : value.token || value.accessId)) return refused()
      line('granted'); return { outcome: 'granted', result: { sealed: sealBlob(ring, home, kind, deviceId, value) } }
    }
    if (action === 'reseal') {
      if (!Array.isArray(args.blobs) || args.blobs.length < 1 || args.blobs.length > BATCH_MAX || !args.blobs.every(isObject)) return refused()
      const blobs = args.blobs.map(({ kind, deviceId, sealed }) => {
        try { const got = opened(kind, deviceId, sealed); return { sealed: got.resealed ?? sealed } } catch (error) { return { code: error.vendorCode } }
      })
      line('granted'); return { outcome: 'granted', result: { blobs } }
    }

    // One call to the vendor host. {reply} or {code}: before the request left nothing happened; after it, a command is unknown.
    const send = async (payload, command, ms) => {
      try { const reply = await host(payload, ms); return isObject(reply) ? { reply } : { code: command ? 'unknown' : 'unavailable' } }
      catch (error) { return { code: command ? (error.sent ? 'unknown' : 'not_sent') : 'unavailable' } }
    }
    // The host's answer for one typed call -> {ok, data?, code?}, checked against the allow-list and the input secrets.
    const checked = (got, call, secrets) => {
      const command = COMMANDS.has(call.action)
      if (got?.ok !== true) return { ok: false, code: typeof got?.code === 'string' && /^[a-z_]{1,16}(?:_\d{1,6})?$/u.test(got.code) ? got.code : command ? 'unknown' : 'unavailable' }
      if (command) return { ok: true }
      const data = project(call.action, call.args, got.result), keys = isObject(got.localKeys) ? got.localKeys : {}
      if (call.args.localKeys && Array.isArray(data?.list)) for (const d of data.list) {
        const id = String(d.id || d.devId || d.device_id || d.deviceId || '')
        if (ID.test(id) && typeof keys[id] === 'string') d.sealedLocal = sealBlob(ring, home, 'tuya-local', id, { localKey: keys[id] })
      }
      return leaks(data, [...Object.values(secrets), ...Object.values(keys)]) ? { ok: false, code: 'unavailable' } : { ok: true, data }
    }

    if (action === 'batch') {
      const { purpose, reads } = args
      if (!['poll', 'sync'].includes(purpose) || !Array.isArray(reads) || reads.length < 1 || reads.length > BATCH_MAX
        || !reads.every(r => isObject(r) && READS.has(r.action) && validArgs(r.action, r.args))) return refused()
      const cache = new Map()
      const prepared = reads.map(r => {
        const kind = KIND_OF(r.action), at = kind + '\0' + r.sealed
        if (!cache.has(at)) try { cache.set(at, opened(kind, undefined, r.sealed)) } catch (error) { cache.set(at, { code: error.vendorCode }) }
        return { ...r, ...cache.get(at) }
      })
      const sending = prepared.filter(r => r.value)
      const sent = sending.length ? await send({ action: 'batch', reads: sending.map(r => ({ action: r.action, args: r.args, secrets: r.value })) }, false, BATCH_MS + 3000) : {}
      const answers = Array.isArray(sent.reply?.result) ? sent.reply.result : []
      let at = 0
      const result = prepared.map(r => {
        const one = r.value ? (sent.code ? { ok: false, code: sent.code } : checked(answers[at++], r, r.value)) : { ok: false, code: r.code }
        count(rec, purpose, one.ok ? 'granted' : one.code)
        return { ...one, ...(r.resealed ? { resealed: r.resealed } : {}) }
      })
      return { outcome: 'granted', result }
    }

    if (action === 'tuya.lan.frame' || action === 'tuya.lan.decode') {
      const { items } = args
      if (!Array.isArray(items) || items.length < 1 || items.length > LAN_MAX || !items.every(i => validLanItem(action, i))) return refused()
      const prepared = items.map(({ sealed, ...i }) => { try { const got = opened('tuya-local', i.id, sealed); return { item: { ...i, localKey: got.value.localKey }, resealed: got.resealed } } catch (error) { return { code: error.vendorCode } } })
      const sending = prepared.filter(p => p.item)
      const sent = sending.length ? await send({ action, items: sending.map(p => p.item) }, false, COMMAND_MS + 2000) : {}
      const answers = Array.isArray(sent.reply?.result) ? sent.reply.result : []
      let at = 0
      const result = prepared.map((p, i) => {
        let one = { ok: false, code: p.code ?? sent.code }
        if (p.item && !sent.code) {
          const got = answers[at++]
          if (got?.ok === true && !leaks(got, [p.item.localKey])) one = action === 'tuya.lan.frame' ? { ok: true, frame: String(got.frame) } : { ok: true, dps: got.dps }
          else one = { ok: false, code: ['bad_key', 'bad_frame'].includes(got?.code) ? got.code : 'unavailable' }
        }
        // A control frame is a command (Yui sends it on its relay); the rest belongs to the reading.
        count(rec, items[i].cmd === 'control' ? 'tuya.lan.control' : 'tuya.lan.read', one.ok ? 'granted' : one.code)
        return { ...one, ...(p.resealed ? { resealed: p.resealed } : {}) }
      })
      return { outcome: 'granted', result }
    }

    if (!(COMMANDS.has(action) || READS.has(action)) || !validArgs(action, args)) return refused()
    const command = COMMANDS.has(action)
    let got
    try { got = opened(KIND_OF(action), undefined, request.sealed) } catch (error) { count(rec, action, error.vendorCode); return failed(error.vendorCode) }
    const sent = await send({ action, args, secrets: got.value }, command, (command ? COMMAND_MS : BATCH_MS) + 2000)
    const one = sent.code ? { ok: false, code: sent.code } : checked(sent.reply, { action, args }, got.value)
    count(rec, action, one.ok ? 'granted' : one.code)
    const resealed = got.resealed ? { resealed: got.resealed } : {}
    return one.ok ? { outcome: 'granted', ...(command ? {} : { result: one.data }), ...resealed } : { ...failed(one.code), ...resealed }
  }

  return { vendor, flush }
}
