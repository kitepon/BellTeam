// U3 (remote-user-tools.md): MCP Streamable HTTP from a terminal seat <-> one U2 host (stdio JSON-RPC) per (seat, tool).
// A host lives for its seat launch: it ends on DELETE, on credential issue/revoke for that seat (launch replaced or
// closed) and with the body. An unknown session id under a valid seat bearer is adopted: a new host is started and
// initialized here, so a call after a body restart works without the CLI re-initializing (a135 change 3).
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { createRunner } from './diagrams/runner.mjs'
import { MESSAGE_MAX_BYTES } from './message-assets.mjs'
import hostMachine from './remote-user-tool-host.machine.json' with { type: 'json' }
import relayMachine from './user-tool-relay.machine.json' with { type: 'json' }

const LATEST = '2025-06-18'
export const DEFAULT_USER_TOOL_IDLE_MS = 30 * 60 * 1000
const json = (response, status, body, headers = {}) => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers })
  response.end(body === undefined ? '' : JSON.stringify(body))
}
const rpcError = (id, message) => ({ jsonrpc: '2.0', id, error: { code: -32603, message } })
const readBody = async (request, maxBytes) => {
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > maxBytes) throw Object.assign(new Error('REQUEST_TOO_LARGE'), { code: 'REQUEST_TOO_LARGE', status: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function createUserToolRelay({ spawnHost, log = message => process.stderr.write(`${message}\n`), maxBodyBytes = MESSAGE_MAX_BYTES, idleMs = DEFAULT_USER_TOOL_IDLE_MS, now = Date.now }) {
  const hosts = new Map() // `${sessionName}\0${name}` -> host
  const adopting = new Map() // same key -> in-flight adopt, shared by concurrent requests (parallel calls after a restart)
  let seq = 0, relay = relayMachine.initial

  const start = (binding, name) => {
    const child = spawnHost(binding, name)
    const state = createRunner(hostMachine, { actions: { terminate: () => { child.stdin.end(); child.kill('SIGTERM') } } })
    const host = { child, state, session: null, pending: new Map(), sessionName: binding.sessionName, name, lastUsedAt: now() }
    child.stdin.on('error', () => {})
    createInterface({ input: child.stdout }).on('line', line => {
      let message
      try { message = JSON.parse(line) } catch { return }
      const key = message?.id === undefined ? null : JSON.stringify(message.id)
      if (key !== null && !message.method && host.pending.has(key)) {
        host.lastUsedAt = now()
        const resolve = host.pending.get(key)
        host.pending.delete(key)
        return resolve(message)
      }
      // A server-to-client request has no client here to answer it; tell the server instead of leaving it waiting.
      if (key !== null && message.method) child.stdin.write(`${JSON.stringify(rpcError(message.id, 'USER_TOOL_CLIENT_REQUEST_UNSUPPORTED'))}\n`)
    })
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-2000) })
    child.on('exit', () => {
      state.send({ type: 'EXITED' })
      for (const resolve of host.pending.values()) resolve(rpcError(null, `USER_TOOL_EXITED${stderr.trim() ? `: ${stderr.trim().split('\n').at(-1)}` : ''}`))
      host.pending.clear()
      // Every exit: a process the host left behind can hold these pipes, and a self-exited host is no longer in the map.
      for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe?.destroy()
      if (hosts.get(key(binding.sessionName, name)) === host) hosts.delete(key(binding.sessionName, name))
      if (stderr.trim()) log(`BellTeam user tool ${binding.sessionName}/${name} exited: ${stderr.trim().split('\n').at(-1)}`)
    })
    child.on('error', () => {})
    return host
  }
  const key = (sessionName, name) => `${sessionName}\0${name}`
  const stop = host => host.state.send({ type: 'STOP' })
  const sweepIdle = () => {
    if (!(idleMs > 0)) return
    const cutoff = now() - idleMs
    for (const [entry, host] of hosts) {
      if (!adopting.has(entry) && host.pending.size === 0 && host.lastUsedAt <= cutoff) {
        hosts.delete(entry)
        stop(host)
      }
    }
  }
  const idleTimer = idleMs > 0 ? setInterval(sweepIdle, Math.min(idleMs, 5 * 60 * 1000)) : null
  idleTimer?.unref?.()
  const call = (host, message) => {
    host.lastUsedAt = now()
    if (message.id === undefined) { host.child.stdin.write(`${JSON.stringify(message)}\n`); return Promise.resolve(null) }
    // Monotonic wire id prevents concurrent JSON-RPC id collisions when multiple bridge callers share one host.
    const wireId = `relay-${++seq}`
    const wireKey = JSON.stringify(wireId)
    return new Promise(resolve => {
      if (host.state.value === 'exited') return resolve(rpcError(message.id, 'USER_TOOL_EXITED'))
      host.pending.set(wireKey, reply => resolve({ ...reply, id: message.id }))
      host.child.stdin.write(`${JSON.stringify({ ...message, id: wireId })}\n`)
    })
  }
  const fresh = (binding, name) => {
    const previous = hosts.get(key(binding.sessionName, name))
    if (previous) stop(previous)
    const host = start(binding, name)
    hosts.set(key(binding.sessionName, name), host)
    return host
  }
  // Adopt: initialize a new host ourselves for a session the client already holds.
  const adopt = async (binding, name, sessionId, version) => {
    const host = fresh(binding, name)
    const init = await call(host, { jsonrpc: '2.0', id: `bellteam-relay-init-${++seq}`, method: 'initialize',
      params: { protocolVersion: version || LATEST, capabilities: {}, clientInfo: { name: 'bellteam-user-tool-relay', version: '1' } } })
    if (init?.error) return { host, error: init.error.message }
    await call(host, { jsonrpc: '2.0', method: 'notifications/initialized' })
    host.session = sessionId
    return { host }
  }

  return {
    async handle(request, response, binding, name) {
      sweepIdle()
      const sessionId = request.headers['mcp-session-id']
      if (request.method === 'DELETE') {
        const host = hosts.get(key(binding.sessionName, name))
        if (host && (!sessionId || host.session === sessionId)) { hosts.delete(key(binding.sessionName, name)); stop(host) }
        return json(response, 200)
      }
      if (request.method !== 'POST') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST, DELETE' })
      let body
      try { body = JSON.parse(await readBody(request, maxBodyBytes)) }
      catch (error) {
        if (error?.code === 'REQUEST_TOO_LARGE') return json(response, 413, { error: 'REQUEST_TOO_LARGE' })
        return json(response, 400, rpcError(null, 'PARSE_ERROR'))
      }
      const messages = Array.isArray(body) ? body : [body]
      // Body shutdown: a request read after closeAll() must not start a host nothing will stop.
      if (relay === 'closed') return json(response, 503, rpcError(messages.find(message => message?.id !== undefined)?.id ?? null, 'USER_TOOL_EXITED'))
      const initialize = messages.find(message => message?.method === 'initialize')
      let host = hosts.get(key(binding.sessionName, name))
      let session = sessionId
      if (initialize) {
        host = fresh(binding, name)
        session = host.session = randomUUID()
      } else if (!host || !sessionId || host.session !== sessionId) {
        const entry = key(binding.sessionName, name)
        let pending = adopting.get(entry)
        // Join an adopt already starting this host for the same session; only a different session replaces it.
        if (!pending || (sessionId && pending.sessionId !== sessionId)) {
          const id = sessionId || randomUUID()
          pending = { sessionId: id, promise: adopt(binding, name, id, request.headers['mcp-protocol-version']) }
          adopting.set(entry, pending)
          // Clean up without a second, unhandled rejection (a spawn failure rejects the awaited promise only).
          const done = () => { if (adopting.get(entry) === pending) adopting.delete(entry) }
          pending.promise.then(done, done)
        }
        const adopted = await pending.promise
        host = adopted.host; session = host.session
        if (adopted.error) return json(response, 502, rpcError(messages.find(message => message?.id !== undefined)?.id ?? null, adopted.error))
      }
      const replies = (await Promise.all(messages.map(message => call(host, message)))).filter(Boolean)
      if (initialize && replies.some(reply => reply.id === initialize.id && reply.error)) { hosts.delete(key(binding.sessionName, name)); stop(host) }
      const headers = session ? { 'mcp-session-id': session } : {}
      if (!replies.length) return json(response, 202, undefined, headers)
      return json(response, 200, Array.isArray(body) ? replies : replies[0], headers)
    },
    // Launch replaced (credential issue) or seat closed (revoke): its hosts end with it.
    closeSeat(sessionName) {
      for (const [entry, host] of hosts) if (host.sessionName === sessionName) { hosts.delete(entry); stop(host) }
    },
    // Body shutdown: stop every host without waiting and start no other.
    closeAll() {
      relay = relayMachine.states[relay].on?.CLOSE_ALL?.target ?? relay
      if (idleTimer) clearInterval(idleTimer)
      for (const host of hosts.values()) stop(host)
      hosts.clear()
    },
    size: () => hosts.size,
  }
}
