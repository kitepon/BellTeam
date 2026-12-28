// Approval Box extension: the child's own HTTPS client to approval-box.kitepon.dev (docs/bellteam-client.md). The session is passed per call and never logged.
export const APPROVAL_BOX_BASE = 'https://approval-box.kitepon.dev'
const unavailable = () => Object.assign(new Error('APPROVALS_UNAVAILABLE'), { code: 'APPROVALS_UNAVAILABLE', status: 503 })

// The server sends `: ping` every 25 s; a stream silent for IDLE_MS is a dead connection that never errors (2026-12-16 secret answers waited for the 5-min catch-up).
export const STREAM_IDLE_MS = 60_000

export function createApprovalBoxClient({ fetchImpl = fetch, base = APPROVAL_BOX_BASE, idleMs = STREAM_IDLE_MS } = {}) {
  const send = async (url, init, timeoutMs) => {
    try { return await fetchImpl(`${base}${url}`, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) }) } catch { throw unavailable() }
  }
  const body = async (response, raw) => {
    if (raw && response.ok) return { status: response.status, headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) }
    return { status: response.status, headers: response.headers, json: await response.json().catch(() => null) }
  }
  return {
    // method, path ('/v1/...'), {json?, headers?, raw?} -> {status, headers, json | bytes}
    async call(token, method, path, { json, bytes, headers = {}, raw = false } = {}) {
      return body(await send(path, { method, headers: { authorization: `Bearer ${token}`, ...(json === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        body: bytes ?? (json === undefined ? undefined : JSON.stringify(json)) }, bytes ? 120_000 : 30_000), raw)
    },
    async startPairing() {
      const response = await body(await send('/connector/v1/pairing', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_name: 'BellTeam', client: 'bellteam' }) }, 20_000))
      if (response.status !== 200 && response.status !== 201 || !response.json?.pairing_id) throw unavailable()
      return response.json
    },
    // long poll (~25 s on the server): one answer {status: waiting|claimed|delivered|rejected|expired, session?, expires_at?}
    async pollPairing(id, secret, signal) {
      const response = await body(await send(`/connector/v1/pairing/${encodeURIComponent(id)}`, { method: 'GET', headers: { 'x-poll-secret': secret }, signal: AbortSignal.any([AbortSignal.timeout(40_000), ...(signal ? [signal] : [])]) }))
      if (response.status === 404) return { status: 'expired' }
      if (response.status !== 200 || typeof response.json?.status !== 'string') throw unavailable()
      return response.json
    },
    // /v1/events as an async iterator of {event, data, id}; ends when the stream ends; a 401 throws {status: 401}.
    async *events({ token, lastEventId, signal }) {
      const idle = new AbortController()
      let timer = null
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => idle.abort(), idleMs) }
      arm()
      try {
      const response = await send('/v1/events', { method: 'GET', signal: AbortSignal.any([signal, idle.signal]), headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream', ...(lastEventId ? { 'last-event-id': lastEventId } : {}) } }, 2 ** 31 - 1)
      if (response.status === 401 || response.status === 403) throw Object.assign(new Error('APPROVALS_NOT_CONNECTED'), { status: 401 })
      if (!response.ok || !response.body) throw unavailable()
      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of response.body) {
        arm()
        buffer += decoder.decode(chunk, { stream: true })
        for (let end; (end = buffer.indexOf('\n\n')) >= 0;) {
          const block = buffer.slice(0, end); buffer = buffer.slice(end + 2)
          const fields = { event: 'message', data: '', id: null }
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) continue
            const colon = line.indexOf(':'), key = colon < 0 ? line : line.slice(0, colon), value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /u, '')
            if (key === 'event') fields.event = value; else if (key === 'data') fields.data += (fields.data ? '\n' : '') + value; else if (key === 'id') fields.id = value
          }
          if (fields.data || fields.event !== 'message') yield fields
        }
      }
      } catch (error) {
        if (idle.signal.aborted && !signal?.aborted) throw Object.assign(new Error('APPROVALS_STREAM_IDLE'), { code: 'APPROVALS_STREAM_IDLE' })
        throw error
      } finally { clearTimeout(timer) }
    },
  }
}
