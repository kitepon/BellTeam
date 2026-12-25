import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, rm } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { relayAnswer } from './auth-mediation-relay.mjs'
import { HTTP_LINE_CEILING, HTTP_ANSWER_SECONDS } from './auth-mediation-protocol.mjs'

// Caller sockets served BY THE BODY (docs/architecture/modules/auth-mediation/README.md, "Body-hosted caller sockets").
// The relay is uid 1000, the same uid as every seat and every worker container, so nothing it owns can be kept from a seat. Here the body (its own uid) owns the folder and the
// socket: a process of uid 1000 is "other" unless the host put it in the folder's group (group_add), so a seat is refused by the kernel and cannot chmod or replace the endpoint.
// The caller's identity stays the LOGICAL unit (the legacy path, a fixed alias per name: grants and audit are unchanged); the socket itself lives in a PHYSICAL root only the body and the
// callers' groups can reach (a separate persistent bind: the shared callers parent is owned by the seat uid, so it cannot be the protected place). The frame goes to the same relayAnswer and facade.
// There is no caller list here: the folders the host put under the protected root are the callers, read once at start.
export const CALLER_ROOT = '/srv/bellteam/shared/tools/auth-mediation/callers' // logical units
export const PROTECTED_ROOT = '/srv/bellteam-auth-callers' // physical sockets
const CALLER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u
const MAX_LINE = HTTP_LINE_CEILING, LINE_MS = 10000, ANSWER_MS = 75000, ACCEPT_MS = 10000, MAX_STREAMS = 8 // MAX_LINE: the one in-memory ceiling of a request line (protocol file); LINE_MS: no bytes for this long ends the read
const bad = () => ({ outcome: 'error', error: 'Bad request.' })

export function createAuthMediationCallerSockets({ facade, onFailure = (name, reason) => process.stderr.write(JSON.stringify({ component: 'auth-mediation-caller-sockets', event: 'listener-failed', caller: name, reason }) + '\n'), root = CALLER_ROOT, physicalRoot = PROTECTED_ROOT, streamDir, uid = process.getuid(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  const servers = new Map(), open = new Set()
  let streams = 0, closed = false
  const unitOf = name => join(root, name, name + '.sock') // logical identity
  const pathOf = name => join(physicalRoot, name, name + '.sock') // where the socket is
  // Activated = the host gave this caller a protected folder owned by this uid. Decided once, before any listener is up, and kept for the life of the process: from that moment the logical
  // unit is reserved at every legacy ingress (also while the listener is pending, restarting or stopped), so a restart never reopens the legacy route. Only absence means "not activated".
  const activated = new Set(), failed = new Map()
  const report = (name, reason) => { failed.set(name, reason); try { onFailure(name, reason) } catch {} }
  // A root that exists but cannot be listed hides which callers are protected, so every caller unit is reserved until it is repaired and the body restarts.
  let rootFailed = false
  const failRoot = reason => { rootFailed = true; report('.', reason) }
  const callerRoot = posix.normalize(root)
  class ReservedUnits extends Set {
    has(unit) {
      if (super.has(unit)) return true
      if (!rootFailed || typeof unit !== 'string') return false
      const path = posix.normalize(unit)
      return path === callerRoot || path.startsWith(callerRoot + '/')
    }
  }
  const scanned = (async () => {
    let info, entries
    // lstat first: readdir follows a symlink and answers ENOENT for a dangling one, which would read as "absent".
    try { info = await lstat(physicalRoot) } catch (error) { if (error.code !== 'ENOENT') failRoot(error.code ?? error.message); return }
    if (!info.isDirectory()) return failRoot('not-a-directory')
    try { entries = await readdir(physicalRoot) } catch (error) { return failRoot(error.code ?? error.message) }
    // Anything there under a caller name (a directory of another owner, a file, a symlink) reserves the identity: only absence leaves the legacy route open.
    for (const name of entries) if (CALLER_NAME.test(name)) activated.add(name); else report(name, 'invalid-name')
  })()

  // One connection: one request line in, one answer line out; a run / http-stream then pumps raw bytes between the caller and the module child, as the relay does.
  async function handle(connection, name) {
    open.add(connection); connection.on('error', () => connection.destroy()); connection.on('close', () => open.delete(connection))
    let listener = null, streamPath = null, taken = false, joined = null
    try {
      const line = await new Promise((resolve, reject) => {
        const parts = []; let total = 0, timer
        const arm = () => { clearTimer(timer); timer = setTimer(() => reject(new Error('slow')), LINE_MS) } // idle timer: re-armed by every chunk, so a big line on a slow link is not cut
        const give = () => { connection.off('data', onData); clearTimer(timer) }
        const onData = chunk => {
          const end = chunk.indexOf(10) // only the new chunk is scanned and joined once at the newline: re-joining per chunk is quadratic
          total += end >= 0 ? end : chunk.length
          if (total > MAX_LINE) { give(); return reject(new Error('long')) }
          parts.push(end >= 0 ? chunk.subarray(0, end) : chunk)
          if (end >= 0) { give(); resolve(Buffer.concat(parts)) } else arm()
        }
        arm(); connection.on('data', onData); connection.once('close', () => reject(new Error('closed')))
      })
      let request; try { request = JSON.parse(line.toString('utf8')) } catch { request = null }
      if (!request || typeof request !== 'object' || Array.isArray(request)) return void connection.end(JSON.stringify(bad()) + '\n')
      const frame = { via: 'caller-socket', peer: null, unit: unitOf(name), request }
      if (request.op === 'run' || request.op === 'http-stream') {
        if (streams >= MAX_STREAMS) return void connection.end(JSON.stringify({ outcome: 'error', error: 'The module is busy; try again.' }) + '\n')
        streams++; taken = true
        // The IPC contract takes a stream only as <folder>/runs/<uuid>.sock: both folders are private to this uid (the module child is the same uid), the socket 0600.
        const runs = join(streamDir, 'runs')
        for (const folder of [streamDir, runs]) { await mkdir(folder, { recursive: true, mode: 0o700 }); await chmod(folder, 0o700) }
        streamPath = join(runs, randomUUID() + '.sock'); frame.stream = streamPath
        listener = createServer({ allowHalfOpen: true }); await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(streamPath, resolve) })
        await chmod(streamPath, 0o600)
        // Armed BEFORE the facade call: the real child connects to the stream before it can answer granted, so a handler added after the reply would miss it.
        joined = new Promise((resolve, reject) => { listener.once('connection', socket => { clearTimer(waiting); resolve(socket) }); const waiting = setTimer(() => reject(new Error('no stream')), ACCEPT_MS) })
        joined.catch(() => {})
      }
      let guard; const slow = new Promise(resolve => { guard = setTimer(() => resolve({ outcome: 'error', error: 'Timed out.' }), request.op === 'http' ? HTTP_ANSWER_SECONDS * 1000 : ANSWER_MS); guard?.unref?.() })
      const reply = await Promise.race([relayAnswer(frame, facade), slow]).catch(bad).finally(() => clearTimer(guard))
      if (listener && reply?.outcome === 'granted') {
        connection.write(JSON.stringify(reply) + '\n')
        const other = await joined
        other.on('error', () => other.destroy())
        connection.pipe(other); other.pipe(connection)
        await new Promise(resolve => other.once('close', resolve))
        connection.destroy()
      } else if (!connection.destroyed) connection.end(JSON.stringify(reply) + '\n')
    } catch (error) {
      if (!connection.destroyed) { connection.end(JSON.stringify(error?.message === 'long' ? { outcome: 'error', error: 'The request is too large.' } : bad()) + '\n'); connection.resume() } // resume: drop what the client still sends so the answer is not reset away
    } finally {
      if (taken) streams--
      if (listener) { listener.close(); if (streamPath) rm(streamPath, { force: true }).catch(() => {}) }
    }
  }

  async function prepared(name) {
    const info = await lstat(join(physicalRoot, name)).catch(() => null)
    return Boolean(info?.isDirectory() && info.uid === uid)
  }

  return {
    // The logical units reserved (the relay endpoint refuses frames that name them: they could only be forged). Resolves after the activation scan, never before.
    units: async () => { await scanned; const units = new ReservedUnits(); for (const name of activated) units.add(unitOf(name)); return units },
    status: () => ({ serving: [...servers.keys()], activated: [...activated], failed: Object.fromEntries(failed) }),
    // Only a caller whose protected folder the host gave to this uid is served here; the others stay on the relay (legacy), so nothing is cut before the host moves it.
    async start() {
      await scanned
      for (const name of activated) {
        // One caller's failure (a squatting entry, a failed bind) never stops the others; it stays reserved and shows in status().
        if (closed || servers.has(name) || !(await prepared(name))) continue
        let server = null
        try {
          const path = pathOf(name), old = await lstat(path).catch(() => null)
          if (old) { if (!old.isSocket() || old.uid !== uid) throw new Error('occupied'); await rm(path) }
          server = createServer({ allowHalfOpen: true }, connection => void handle(connection, name))
          await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve) })
          await chmod(path, 0o660)
          servers.set(name, server); failed.delete(name)
        } catch (error) { if (server) server.close(); report(name, error.code ?? error.message) }
      }
      for (const name of activated) if (!servers.has(name) && !failed.has(name)) report(name, 'malformed') // reserved but its folder is not a directory of this uid: visible, not served
    },
    async close() {
      closed = true
      for (const connection of open) connection.destroy()
      await Promise.all([...servers.values()].map(server => new Promise(resolve => server.close(resolve))))
      for (const name of servers.keys()) await rm(pathOf(name), { force: true }).catch(() => {})
      servers.clear()
    },
  }
}
