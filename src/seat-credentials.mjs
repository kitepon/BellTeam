// Per-launch credential for a remote seat's LAN MCP (remote-seat-ingress.md).
// Only sha256 of the token is saved; the token lives in an opaque ref until the private launch channel reveals it.
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import { writeAtomic } from './json-file.mjs'
import machine from './seat-credential.machine.json' with { type: 'json' }

const SESSION = /^[a-z0-9][a-z0-9-]{0,63}$/u
const hash = token => createHash('sha256').update(token).digest('hex')
const invalid = () => Object.assign(new Error('SEAT_CREDENTIAL_INVALID'), { code: 'SEAT_CREDENTIAL_INVALID', status: 400 })

// The saved row says where a seat name stands; the machine file says where an event leads.
const stateOf = entry => !entry ? 'none' : entry.prev ? 'rotating' : entry.used ? 'used' : 'fresh'
const after = (entry, event) => machine.states[stateOf(entry)].on?.[event]?.target

export function createSeatCredentials({ path }) {
  const tokens = new WeakMap()
  let state = null
  let queue = Promise.resolve()
  const load = async () => {
    if (state) return state
    try { state = JSON.parse(await readFile(path, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error; state = { version: 1, seats: {} } }
    return state
  }
  // One writer: a failed save keeps the previous file and in-memory state.
  const change = mutate => {
    const run = queue.then(async () => {
      const current = await load()
      const next = { version: 1, seats: { ...current.seats } }
      mutate(next.seats)
      await writeAtomic(path, next)
      state = next
    })
    queue = run.catch(() => {})
    return run
  }
  return Object.freeze({
    // kind 'fork' marks a read-only fork seat (remote-seat-ingress.md SK03), 'clone' a clone seat; older rows without kind are main.
    async issue({ botId, sessionName, terminalId, kind = 'main' }) {
      if (![botId, sessionName, terminalId].every(value => typeof value === 'string' && SESSION.test(value))) throw invalid()
      if (kind !== 'main' && kind !== 'fork' && kind !== 'clone') throw invalid()
      const token = randomBytes(32).toString('base64url')
      // The seat that already runs keeps its token (prev) until the new one is first used: a launch that never starts must not lock it out.
      await change(seats => {
        const old = seats[sessionName]
        const prev = after(old, 'ISSUE') === 'rotating' ? (old.used ? old.hash : old.prev) : undefined
        seats[sessionName] = { hash: hash(token), ...(prev ? { prev } : {}), botId, terminalId, ...(kind !== 'main' ? { kind } : {}), issuedAt: new Date().toISOString() }
      })
      const ref = Object.freeze({ toJSON: () => '[seat credential]', toString: () => '[seat credential]' })
      tokens.set(ref, token)
      return ref
    },
    // Launch succeeded: mark this issue's token active (used: true) and retire any older prev token,
    // even before the new seat makes its first MCP call.
    activate({ sessionName, ref } = {}) {
      if (typeof sessionName !== 'string') throw invalid()
      const token = tokens.get(ref)
      if (!token) throw invalid()
      const digest = hash(token)
      return change(seats => {
        const entry = seats[sessionName]
        if (entry?.hash === digest && after(entry, 'TAKEN') === 'used') seats[sessionName] = { ...entry, used: true, prev: undefined }
      })
    },
    // Without ref: the seat is closed, every token of the name goes. With ref: that issue's launch never started, so only it
    // goes and the previous (running) token is current again.
    revoke({ sessionName, ref }) {
      if (typeof sessionName !== 'string') throw invalid()
      const token = ref === undefined ? null : tokens.get(ref)
      if (ref !== undefined && !token) throw invalid()
      return change(seats => {
        const entry = seats[sessionName]
        if (!token) { if (after(entry, 'CLOSED') === 'none') delete seats[sessionName] }
        else if (entry?.hash === hash(token)) {
          const target = after(entry, 'WITHDRAWN')
          if (target === 'used') seats[sessionName] = { ...entry, hash: entry.prev, used: true, prev: undefined }
          else if (target === 'none') delete seats[sessionName]
        }
      })
    },
    reveal(ref) {
      const token = tokens.get(ref)
      if (!token) throw invalid()
      return token
    },
    // Authorization header -> {botId, sessionName, terminalId, kind} or null.
    async verify(header) {
      const token = typeof header === 'string' ? /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(header)?.[1] : null
      if (!token) return null
      const digest = hash(token)
      const entry = Object.entries((await load()).seats).find(([, seat]) => seat.hash === digest || seat.prev === digest)
      if (!entry) return null
      const [sessionName, seat] = entry
      // First use of the new token: the launch took, so the older one ends.
      if (seat.hash === digest && stateOf(seat) !== 'used') await change(seats => { if (seats[sessionName]?.hash === digest && after(seats[sessionName], 'TAKEN') === 'used') seats[sessionName] = { ...seats[sessionName], used: true, prev: undefined } }).catch(() => {})
      return { sessionName, botId: seat.botId, terminalId: seat.terminalId, kind: seat.kind ?? 'main' }
    },
  })
}
