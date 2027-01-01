import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, verify } from 'node:crypto'
import definition from './direct-entry-reservation.machine.json' with { type: 'json' }
import sessionDefinition from './direct-entry-session.machine.json' with { type: 'json' }
import { createRunner } from '../diagrams/runner.mjs'

// Direct entry (F26, docs/architecture/modules/auth-mediation/README.md "Direct entry"): one seat request {device, account, field} waits for the Apple credential provider
// extension of that device to claim it over a private session. The module answers the seat with one status and nothing else. Nothing here reads custody before the one-use approval is spent.
export const ENTRY_STATUSES = Object.freeze(['denied', 'unavailable', 'target_mismatch', 'indeterminate', 'human_required', 'entered', 'verified'])
export const entryKey = ({ device, account, field }) => device + ' ' + account + ' ' + field
export const ENTRY_ITEM = key => 'direct-entry ' + key // the grant command and the custody item; the item's lower-case field entry_secret never leaves except inside the session
const LABEL = 'bt-f26-v1'
const MAX_OPEN = 6 // provider sessions before the oldest one without a device proof is closed; the ingress holds 8 (README "Provider session admission")
const b64 = value => Buffer.from(value, 'base64')
const bad = () => Object.assign(new Error('ENTRY_SESSION'), { code: 'ENTRY_SESSION' })

const id = /^[a-z0-9][a-z0-9._-]{0,63}$/u, plain = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\x00-\x1f\x7f]/u.test(v)
// A registration from the operator: the three IDs, the exact https origin, the sign-in name, a nonsecret label and the enrolled device's Ed25519 public key (PEM). null = refuse.
export function validEntry(a) {
  if (![a?.device, a?.account, a?.field].every(v => typeof v === 'string' && id.test(v)) || !plain(a.user, 254) || !plain(a.label, 100) || !plain(a.origin, 2048)) return null
  try {
    const origin = new URL(a.origin)
    const key = createPublicKey(a.device_key)
    if (origin.protocol !== 'https:' || origin.origin !== a.origin || key.asymmetricKeyType !== 'ed25519') return null
    return { key: entryKey(a), value: { origin: a.origin, user: a.user, label: a.label, device_key: key.export({ type: 'spki', format: 'pem' }) } }
  } catch { return null }
}

// Exact HTTPS origin from Apple URL service identifiers: one unambiguous origin or nothing. Domain-only identifiers carry no scheme and prove nothing here.
export function serviceOrigin(services) {
  if (!Array.isArray(services) || services.length === 0 || services.length > 16) return null
  const origins = new Set()
  for (const service of services) {
    if (service?.type !== 'url' || typeof service.identifier !== 'string' || service.identifier.length > 2048) continue
    let url
    try { url = new URL(service.identifier) } catch { continue }
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) continue
    origins.add(url.origin) // canonical scheme, host and effective port (the default 443 drops out)
  }
  return origins.size === 1 ? [...origins][0] : null
}

const transcript = (serverEph, clientEph, nonce, device, origin) => Buffer.from(JSON.stringify([LABEL, serverEph, clientEph, nonce, device, origin]))
const keysOf = (shared, nonce) => { const k = Buffer.from(hkdfSync('sha256', shared, b64(nonce), LABEL, 64)); return { c2s: k.subarray(0, 32), s2c: k.subarray(32) } }
const seal = (key, counter, label, value) => {
  const iv = Buffer.alloc(12); iv.writeBigUInt64BE(BigInt(counter), 4)
  const cipher = createCipheriv('aes-256-gcm', key, iv); cipher.setAAD(Buffer.from(label))
  return Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()])
}
const open = (key, counter, label, frame) => {
  if (!Buffer.isBuffer(frame) || frame.length < 17 || frame.length > 16384) throw bad()
  const iv = Buffer.alloc(12); iv.writeBigUInt64BE(BigInt(counter), 4)
  const decipher = createDecipheriv('aes-256-gcm', key, iv); decipher.setAAD(Buffer.from(label)); decipher.setAuthTag(frame.subarray(-16))
  try { return JSON.parse(Buffer.concat([decipher.update(frame.subarray(0, -16)), decipher.final()]).toString()) } catch { throw bad() }
}

// deps: store {read, write} (policy; registrations under policy.direct_entries, approvals as grants of ENTRY_ITEM), items (custody), serverKey (Ed25519 private key the extension pins),
// observe (independent evidence of entry: async ({tuple}) => 'entered'|'verified'|'human_required'|null; none means the answer stays indeterminate), expirySeconds.
export function createDirectEntry({ store, items, serverKey, authorize, audit, now = () => new Date(), observe = async () => null, expirySeconds = 120, helloSeconds = 15, record = () => {}, serial = null, within = (_effect, work) => work() }) {
  const pending = new Map() // tuple key -> reservation; one per tuple
  const sessions = new Set(), unproven = new Set() // open provider sessions; those still without the device proof, oldest first
  let gate = Promise.resolve() // the approval spend is one change at a time
  const exclusive = serial ?? (task => { const run = gate.then(task, task); gate = run.catch(() => {}); return run }) // the service passes its policy lock so a spend never races an admin write

  // Seat side: opens the reservation and waits for its terminal status.
  async function request(tuple, caller, cwd, effect, { signal } = {}) {
    const key = entryKey(tuple), at = now()
    const finish = (status, extra) => { record(caller, ENTRY_ITEM(key), status, extra); return { status } }
    const policy = await store.read(), registration = policy.direct_entries?.[key]
    if (authorize(policy, caller, ENTRY_ITEM(key), cwd, at.getTime()) !== 'granted' || !registration || pending.has(key)) return finish('denied')
    if (typeof registration.origin !== 'string' || !registration.device_key || !registration.label || !registration.user) return finish('unavailable')
    const reservation = { key, tuple, caller, cwd, effect, registration, session: null, challenge: null, expires: at.getTime() + expirySeconds * 1000 }
    pending.set(key, reservation)
    const terminal = await new Promise(resolve => {
      const answer = (_event, { status }) => { clearTimeout(timer); resolve(status) }
      reservation.run = createRunner(definition, { actions: { answer } })
      const timer = setTimeout(() => reservation.run.send({ type: 'TIMEOUT' }), expirySeconds * 1000)
      signal?.addEventListener('abort', () => reservation.run.send({ type: 'ABORT' }), { once: true })
      if (signal?.aborted) reservation.run.send({ type: 'ABORT' })
    })
    pending.delete(key); reservation.session?.end('RESERVATION_ENDED')
    // After a possible transfer only independent evidence can improve on indeterminate; it never replaces a failure that happened before transfer.
    const seen = terminal === 'indeterminate' ? // only a spent reservation answers indeterminate
      await Promise.resolve(observe({ tuple })).catch(() => null) : null
    return finish(['entered', 'verified', 'human_required'].includes(seen) ? seen : terminal)
  }

  // Provider side: one extension invocation = one session. send(buffer) writes a frame to the connection; receive(buffer) takes one. Only this session may claim, and only once.
  function openSession(send, onClose = () => {}) {
    const eph = generateKeyPairSync('x25519'), ephPub = eph.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')
    const nonce = randomBytes(32).toString('base64')
    let reservation = null, keys = null, inCount = 0, outCount = 0
    const out = value => send(seal(keys.s2c, outCount++, 's2c', value))
    const run = createRunner(sessionDefinition, { actions: {
      tell: (_event, { event }) => reservation.run.send({ type: event }),
      teardown: () => { clearTimeout(idle); sessions.delete(session); unproven.delete(session); onClose(); if (reservation && reservation.session === session) { reservation.session = null; reservation.run.send({ type: 'SESSION_CLOSED' }) } },
    } })
    let idle = setTimeout(() => session.end('IDLE_TIMEOUT'), helloSeconds * 1000) // the proof is one automatic round trip: nobody waits on a person before it
    const session = {
      end(type) { run.send({ type }) }, // closed is final: only the first end does anything
      close() { session.end('CLOSE') },
      async receive(frame) {
        if (run.value === 'closed') return
        try {
          if (run.value === 'hello') {
            if (!Buffer.isBuffer(frame) || frame.length > 8192) throw bad()
            const m = JSON.parse(frame.toString())
            if (m?.t !== 'proof' || typeof m.eph !== 'string' || typeof m.device !== 'string' || typeof m.sig !== 'string') throw bad()
            const origin = serviceOrigin(m.services)
            const found = [...pending.values()].filter(r => r.tuple.device === m.device && !r.session)
            const reserved = found.length === 1 ? found[0] : null
            // The device key must sign the whole transcript (fresh nonce, both ephemerals, the origin evidence): a wrong device or a replayed proof fails here before any label is shown.
            if (!reserved || !verify(null, transcript(ephPub, m.eph, nonce, m.device, origin), createPublicKey(reserved.registration.device_key), b64(m.sig))) { session.end('PROOF_REFUSED'); return }
            if (origin === null) { reserved.run.send({ type: 'ORIGIN_MISSING' }); session.end('PROOF_REFUSED'); return }
            if (origin !== reserved.registration.origin) { reserved.run.send({ type: 'ORIGIN_MISMATCH' }); session.end('PROOF_REFUSED'); return }
            const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), b64(m.eph)]), format: 'der', type: 'spki' }) })
            keys = keysOf(shared, nonce); reservation = reserved; reserved.session = session; reserved.run.send({ type: 'BIND' })
            reserved.challenge = randomBytes(24).toString('base64'); run.send({ type: 'PROOF_OK' })
            unproven.delete(session); clearTimeout(idle); idle = setTimeout(() => session.end('IDLE_TIMEOUT'), (expirySeconds + 30) * 1000)
            out({ t: 'list', label: reserved.registration.label, challenge: reserved.challenge })
          } else {
            const m = open(keys.c2s, inCount++, 'c2s', frame)
            if (reservation.session !== session || reservation.run.value === 'ended') throw bad()
            const type = m.t === 'human' ? 'HUMAN' : m.t === 'select' && m.challenge === reservation.challenge ? 'SELECT' : 'OTHER_MESSAGE'
            const claim = type === 'SELECT' && run.value === 'listed'
            run.send({ type })
            if (!claim) return
            reservation.challenge = null // one claim per challenge
            await release()
          }
        } catch { reservation?.run.send({ type: 'SESSION_CLOSED' }); session.end('BAD_FRAME') }
      },
    }
    // Recheck, spend the approval atomically, then (and only then) read custody and send the credential inside the session.
    async function release() {
      const r = reservation, spent = await exclusive(async () => {
        const policy = await store.read(), current = policy.direct_entries?.[r.key]
        const grants = (r.caller.kind === 'bot' ? policy.bots[r.caller.id] : policy.units[r.caller.folder])?.grants ?? []
        const index = grants.findIndex(g => g.command === ENTRY_ITEM(r.key) && (!g.cwd || g.cwd === r.cwd) && (!g.expires || now().getTime() < Date.parse(g.expires)))
        if (policy.stopped.includes(ENTRY_ITEM(r.key)) || index < 0 || JSON.stringify(current) !== JSON.stringify(r.registration) || r.run.value === 'ended' || r.session !== session) return false
        grants.splice(index, 1); await store.write(policy); return true
      }).catch(() => false)
      if (!spent) { r.run.send({ type: 'SPEND_DENIED' }); return }
      r.run.send({ type: 'SPENT' }) // from here on a spent decision stays spent
      let secret
      try { const got = await within(r.effect, async () => items.get(ENTRY_ITEM(r.key), (await store.read()).vault, 0)); if (!got?.stale) secret = got?.fields?.entry_secret } catch {} // a one-use release never takes a held copy
      if (!secret || r.run.value === 'ended') { r.run.send({ type: 'CUSTODY_FAILED' }); return }
      try { out({ t: 'credential', user: r.registration.user, password: secret }) } catch { r.run.send({ type: 'SEND_FAILED' }); return }
      secret = null
      // Completion of the extension alone proves nothing: wait for its close or the reservation's expiry, then only independent evidence can say more.
      r.run.send({ type: 'SENT' })
    }
    if (sessions.size >= MAX_OPEN) unproven.values().next().value?.end('EVICTED') // the newcomer gets in; a proven session is never evicted
    sessions.add(session); unproven.add(session)
    send(Buffer.from(JSON.stringify({ t: 'hello', eph: ephPub, nonce, sig: sign(null, Buffer.from(JSON.stringify([LABEL, 'server', ephPub, nonce])), serverKey).toString('base64') })))
    return session
  }
  return { request, openSession }
}

// The client half, used by tests and as the reference for Rapi's extension: the same frames, keys and checks.
export function createProviderClient({ device, deviceKey, serverPublicKey, services }) {
  const eph = generateKeyPairSync('x25519'), ephPub = eph.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')
  let keys = null, inCount = 0, outCount = 0, nonce = null
  return {
    hello(frame) {
      const m = JSON.parse(frame.toString())
      if (!verify(null, Buffer.from(JSON.stringify([LABEL, 'server', m.eph, m.nonce])), serverPublicKey, b64(m.sig))) throw bad() // pin F26
      nonce = m.nonce
      const origin = serviceOrigin(services)
      keys = keysOf(diffieHellman({ privateKey: eph.privateKey, publicKey: createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), b64(m.eph)]), format: 'der', type: 'spki' }) }), nonce)
      return Buffer.from(JSON.stringify({ t: 'proof', eph: ephPub, device, services, sig: sign(null, transcript(m.eph, ephPub, nonce, device, origin), deviceKey).toString('base64') }))
    },
    open: frame => open(keys.s2c, inCount++, 's2c', frame),
    seal: value => seal(keys.c2s, outCount++, 'c2s', value),
  }
}
