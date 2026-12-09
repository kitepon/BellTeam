import { randomUUID } from 'node:crypto'
import { httpRouteType } from './http-errors.mjs'

// t20 (BugHub 44906d23, 4783ee40, c882af7b): the apps give up after 60 s. A public API request that took 60 s or more (finished
// slow, or closed by the client before the response finished) is kept as a diagnostic (route type only), so app timeouts can be
// matched with what the server did. a419 (8c6fded6): nobody reads a client cut under 60 s (the BellTeam read/write log lines keep
// it, with the path), so it is not filed. Event streams end by closing and are not recorded.
export const SLOW_REQUEST_MS = 60_000

function createRosterTrace(started, now) {
  const stages = new Map()
  const begin = name => {
    const timing = { started: now(), ended: null }
    stages.set(name, timing)
    return () => { timing.ended = now() }
  }
  return {
    requestId: randomUUID(),
    begin,
    measure: async (name, run) => {
      const finish = begin(name)
      try { return await run() } finally { finish() }
    },
    snapshot: closedAt => Object.fromEntries([...stages].map(([name, { started: stageStart, ended }]) => [name, {
      started_after_ms: stageStart - started,
      elapsed_ms: (ended ?? closedAt) - stageStart,
      completed: ended !== null,
    }])),
  }
}

export function recordSlowOrAborted(request, response, diagnostics, now = Date.now) {
  const path = String(request.url).split('?')[0]
  if (!diagnostics || !path.startsWith('/api/') || path === '/api/events') return
  const started = now()
  const roster = request.method === 'GET' && path === '/api/bots' ? createRosterTrace(started, now) : null
  let finished = false, eventStream = false, declaredType = ''
  response.once('finish', () => { finished = true })
  // 8c6f: writeHead(status, {headers}) never reaches getHeader(), so read the type there too (the SSE routes all use it).
  // shortcut: object form of the headers only (every writeHead here passes an object), upgrade if an array form appears.
  const writeHead = response.writeHead
  if (typeof writeHead === 'function') response.writeHead = function (...args) {
    const headers = args.find(arg => arg && typeof arg === 'object' && !Array.isArray(arg))
    const type = headers && Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1]
    declaredType = String(type ?? '')
    if (declaredType.startsWith('text/event-stream')) eventStream = true
    const finishHeaders = roster?.begin('header_send')
    try { return writeHead.apply(this, args) } finally { finishHeaders?.() }
  }
  response.once('close', () => {
    const closedAt = now()
    const duration = closedAt - started
    const contentType = String(response.getHeader?.('content-type') ?? declaredType).split(';')[0].trim().toLowerCase()
    if (duration < SLOW_REQUEST_MS) return
    if (eventStream || String(response.getHeader?.('content-type') ?? '').startsWith('text/event-stream')) return
    const rosterFields = roster ? { request_id: roster.requestId, roster_stages: roster.snapshot(closedAt) } : {}
    const diagnosticLog = JSON.stringify({
      schema: 'bellteam.http-slow.v1',
      http_method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) ? request.method : 'unknown',
      request_route: httpRouteType(request.url), request_started_at_ms: started, duration_ms: duration,
      // 8c6fded6: with the route family, tells a cut file/image download from a held JSON answer (media type token only).
      response_content_type: /^[a-z]+\/[a-z0-9.+-]{1,40}$/u.test(contentType) ? contentType : null,
      response_headers_sent: response.headersSent === true, response_finished: finished, http_status: finished ? response.statusCode : null,
      ending: finished ? 'slow' : 'client_closed_first',
      ...rosterFields,
    })
    Promise.resolve().then(() => diagnostics.record({ code: 'SERVER_HTTP_SLOW_OR_ABORTED', module: 'server', diagnostic_log: diagnosticLog }))
      .catch(() => process.stderr.write('BellTeam: 遅い要求の診断を保存できませんでした\n'))
  })
  return roster
}

// 書き込み系の要求は、受付の時刻と結果を1行残す。
// 保存が届いたか・応答を返し終えたかを、端末側の時刻と後から照合するため（本文と問い合わせ文字列は残さない）。
// 応答を返し終える前に接続が切れた時は、状態コードの代わりに aborted と書く。
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
export function logWriteRequest(request, response, write) {
  const path = String(request.url).split('?')[0]
  if (!WRITE_METHODS.has(request.method) || !path.startsWith('/api/')) return
  const started = Date.now()
  let finished = false
  response.once('finish', () => { finished = true })
  response.once('close', () => {
    write(`BellTeam write: ${new Date(started).toISOString()} ${request.method} ${path} ${finished ? response.statusCode : 'aborted'} ${Date.now() - started}ms\n`)
  })
}

// 読み取りは受付時にも残す。応答待ちのGETと、記録されなかったGETを区別するため。
// finishは端末の受領ではなく、Nodeが応答をOSへ渡し終えた事を表す。
export function logReadRequest(request, response, write) {
  const path = String(request.url).split('?')[0]
  if (!['GET', 'HEAD'].includes(request.method) || !path.startsWith('/api/')) return
  const started = Date.now()
  const prefix = `BellTeam read: ${new Date(started).toISOString()} ${request.method} ${path}`
  write(`${prefix} started\n`)
  let finished = false
  response.once('finish', () => { finished = true })
  response.once('close', () => {
    write(`${prefix} ${finished ? response.statusCode : 'aborted'} ${Date.now() - started}ms\n`)
  })
}
