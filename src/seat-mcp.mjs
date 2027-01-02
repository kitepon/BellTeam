// 席のCLIがHTTPでつなぐMCPの入口。supervisorの内部入口（loopback）だけで開く。
// 席ごとにnodeを起こさないよう、bellteamの道具と通話ブリッジへの中継をここで受ける。
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import { text } from 'node:stream/consumers'

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'

import { bellTeamTools, callBellTeamTool, callOwnerSeatTool, cloneRefusal, forkWritesProject, ownerSeatTools } from './mcp-tools.mjs'
import { MCP_IMAGE } from './members/profiles-mcp.mjs'
import sessionMachine from './seat-mcp-session.machine.json' with { type: 'json' }
import { isCloneSessionName, seatCandidates } from './seat-name.mjs'
import { readJson } from './http-response.mjs'
import { MESSAGE_MAX_BYTES } from './message-assets.mjs'
import { hostRefusal } from './server-address.mjs'
import { MAX_BODY as RATCHET_MAX_BODY, HARNESSES as RATCHET_HARNESSES, evaluateRemote } from '../integrations/ratchet/bin/bellteam-ratchet-remote.mjs'
import { readMemberSummary } from './members-facade.mjs'

// 席の名札。各CLIの設定が、席のCLIの環境変数 AITERM_SESSION_ID をこのヘッダへ写す（harness-config.mjs）。
// Aitermは席のCLIを Bot ID（アカウント席は `<botId>-<1st|2nd>-<base36>`）の名前のセッションで起こし、この変数をセッションごとに必ず付ける。
// 席が起こした子は自分のセッション名を持つので、台帳に無い名札になる。
export { seatCandidates }
export const SEAT_HEADER = 'X-Bellteam-Seat'
export const SEAT_VARIABLE = 'AITERM_SESSION_ID'
export const LAUNCH_HEADER = 'X-Bellteam-Launch-Id'
export const LAUNCH_VARIABLE = 'AITERM_AGENT_LAUNCH_ID'
export const BELLTEAM_MCP_PATH = '/mcp'
export const CALL_BRIDGE_MCP_PATH = '/mcp/call-bridge'
export const CALLER_ID_HEADER = 'X-Call-Bridge-Caller-Id'
export const REMOTE_SEAT_MCP_PATH = '/api/seat-mcp'
// The Owner's seat name on the Bearer bridge only (integration README C4b-owner); no other ingress passes the grant, so the name never resolves there.
export const OWNER_SEAT = 'owner'
// The one in-memory ceiling of every seat-mcp ingress (Bearer bridge, loopback, remote seat): protects the body parent from out-of-memory (INC-OOM 2026-11-10),
// because it holds the whole request for every seat. It is the Owner-ruled message ceiling of message-assets (100 MiB image as base64 + JSON), not a number of this module.
// A request over it alone gets 413 REQUEST_TOO_LARGE; the process keeps serving (Trony ruling 2026-12-19, image path guards).
export const SEAT_MCP_BODY_BYTES = MESSAGE_MAX_BYTES

// SM06: the tool list is frozen per process, so its digest changes only with a body restart (integration README C5).
export const SEAT_TOOLS_DIGEST = createHash('sha256').update(JSON.stringify(bellTeamTools)).digest('hex')
// SM07: idle sessions are closed on the next initialize.
export const SEAT_SESSION_IDLE_MS = 6 * 60 * 60 * 1000
export const READ_DIAGRAMS_TOOL = 'read_diagrams'
export const READ_DIAGRAMS_KEEPALIVE_MS = 15_000
export const READ_DIAGRAMS_TIMEOUT_MS = 180_000
// GF-02: how many fork session names keep a tool-call count (memory only).
const FORK_CALL_KEYS = 256

const INSTRUCTIONS = 'BellTeamのBot、プロフィール、アバター、予定、直接会話、ルーム、長期記憶、RAGはこのMCPで扱う。セキュリティの問題（SEC番号の所見）の一覧・詳細・登録・編集・完了・再開は、bughub_で始まる道具でBugHubへ記録する。'

export async function seatCredentialMatches({ botId, sessionName, kind }, forkSeat, cloneSeat = null) {
  if (typeof botId !== 'string' || typeof sessionName !== 'string') return false
  // A clone matches only through the live registry, never by a name prefix (a long botId is hashed in the name).
  if (kind === 'clone') return (await cloneRow(sessionName, cloneSeat))?.botId === botId
  if (kind !== 'fork') return seatCandidates(sessionName).includes(botId)
  const prefix = /^(.+)-fork-[0-9a-f]{12}$/u.exec(sessionName)?.[1]
  const candidates = seatCandidates(prefix)
  const matches = candidates.includes(botId)
  if (!candidates.length || sessionName.length !== 64) return matches
  // A full-length fork can have a truncated member prefix that is also another Bot's full ID.
  const binding = await forkSeat(sessionName)
  return binding ? binding.botId === botId && (matches || botId.startsWith(prefix)) : matches
}

export function seatBotId(request, bots) {
  return seatCandidates(request.headers[SEAT_HEADER.toLowerCase()]).find(id => bots.has(id)) ?? null
}

// Availability failures remain 503; only a confirmed missing member is unresolved.
export async function resolveSeatBotId(request, bots) {
  if (typeof bots.readMember !== 'function') return seatBotId(request, bots)
  for (const id of seatCandidates(request.headers[SEAT_HEADER.toLowerCase()])) {
    try { if ((await readMemberSummary(bots, id)).id === id) return id }
    catch (error) { if (error.code !== 'BOT_NOT_FOUND' || error.status !== 404) throw error }
  }
  return null
}

// SC3 (seat-clones README): a clone session resolves only through the live registry; cloneSeat = seat-clones resolveSession,
// null when the module is absent. null answer = unresolved, a throw = 503, never a name match.
async function cloneRow(name, cloneSeat) {
  try { return await cloneSeat?.(name) ?? null }
  catch { throw Object.assign(new Error('SEAT_CLONES_UNAVAILABLE'), { code: 'SEAT_CLONES_UNAVAILABLE', status: 503 }) }
}

export async function resolveCloneSeat(name, bots, cloneSeat) {
  const found = await cloneRow(name, cloneSeat)
  const botId = found ? await memberId(found.botId, bots) : null
  return botId ? { botId, clone: { cloneId: found.cloneId, cloneNumber: found.cloneNumber, sessionName: name, taskKeys: found.taskKeys, cloneDir: found.cloneDir, ...(found.terminalId && { terminalId: found.terminalId }) } } : null
}

// SK07: the internal HTTP API's seat. A running fork (execution's forkSeat registry) speaks for its Bot on every
// method; its project-folder writes are refused per tool at the seat MCP (SK04), not here.
export async function resolveInternalSeat(request, bots, forkSeat, cloneSeat = null) {
  const name = request.headers[SEAT_HEADER.toLowerCase()]
  if (isCloneSessionName(name)) {
    const found = await resolveCloneSeat(name, bots, cloneSeat)
    return found ? { ...found, fork: null } : { botId: null, fork: null }
  }
  const botId = await resolveSeatBotId(request, bots)
  if (botId || typeof forkSeat !== 'function' || typeof name !== 'string' || !name.includes('-fork-')) return { botId, fork: null }
  let fork
  try { fork = await forkSeat(name) ?? null }
  catch { throw Object.assign(new Error('EXECUTION_UNAVAILABLE'), { code: 'EXECUTION_UNAVAILABLE', status: 503 }) }
  if (!fork) return { botId: null, fork: null }
  const id = await memberId(fork.botId, bots)
  return id ? { botId: id, fork } : { botId: null, fork: null }
}

// A runtime claim captured at HTTP ingress, never a verified execution or a model argument.
// sourceSession is the real Aiterm session name (an account seat keeps its suffix), not the Bot id.
export function seatExecutionSource(request, bots, resolvedBotId = null) {
  const raw = request.headers[SEAT_HEADER.toLowerCase()]
  const sourceSession = (resolvedBotId || seatBotId(request, bots)) && typeof raw === 'string' && raw ? raw : null
  const value = request.headers[LAUNCH_HEADER.toLowerCase()]
  const launch = sourceSession && typeof value === 'string' && /^[0-9a-f]{32}$/u.test(value)
    ? { session_id: sourceSession, launch_id: value } : null
  return { sourceSession, source: { launch, boundary: null } }
}

const REMOTE_SEAT_RATCHET_PATH = `${REMOTE_SEAT_MCP_PATH}/ratchet`
const USER_TOOL_PATH = new RegExp(`^${REMOTE_SEAT_MCP_PATH}/user/([A-Za-z0-9_-]{1,64})$`, 'u')

// RS16: a remote seat's hook asks the server to judge one tool call (ratchet README bellteam.ratchet-remote.v1). The ratchet module owns the
// verdict; status and body pass through. The body is read to the end but kept only up to one byte past the limit.
// The binding names who is writing and the header what the terminal saw of its repository (diagram gate); both go through unjudged.
async function judgeRatchet(request, response, url, evaluate, { botId, sessionName }) {
  if (request.method !== 'POST') return reply(response, 405, { error: 'METHOD_NOT_ALLOWED' })
  const harness = url.searchParams.get('harness')
  if (!RATCHET_HARNESSES.includes(harness)) return reply(response, 400, { error: 'HARNESS_INVALID' })
  const chunks = []
  let size = 0
  for await (const chunk of request) if (size <= RATCHET_MAX_BODY) { chunks.push(chunk); size += chunk.length }
  const { status, output } = await evaluate({ harness, body: Buffer.concat(chunks), botId, sessionName, git: request.headers['x-bellteam-ratchet-git'] })
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(output)
}

// LAN seat MCP on the public listener (remote-seat-ingress.md RS05-RS07). The seat name comes from the
// credential binding, never from the caller's headers; the launch header stays today's runtime claim.
export function createRemoteSeatIngress({ credentials, bots, seatMcp, userTools = null, evaluate = evaluateRemote, cloneSeat = null }) {
  const seatKey = SEAT_HEADER.toLowerCase()
  return async (request, response, url) => {
    const binding = await credentials.verify(request.headers.authorization)
    delete request.headers.authorization
    delete request.headers[seatKey]
    if (!binding) return reply(response, 400, { error: 'BELLTEAM_SEAT_UNRESOLVED' })
    request.headers[seatKey] = binding.sessionName
    // remote-user-tools.md U3: the seat's user tools, under the same binding.
    const userTool = USER_TOOL_PATH.exec(url.pathname)?.[1]
    const path = url.pathname === REMOTE_SEAT_MCP_PATH ? BELLTEAM_MCP_PATH : CALL_BRIDGE_MCP_PATH
    // SK03: a fork credential names its Bot; the fork name itself never resolves (SK02).
    const ratchet = url.pathname === REMOTE_SEAT_RATCHET_PATH
    if (binding.kind === 'fork') {
      if (ratchet) return judgeRatchet(request, response, url, evaluate, binding)
      if (userTool) return userTools ? userTools.handle(request, response, binding, userTool) : reply(response, 404, { error: 'NOT_FOUND' })
      return seatMcp()(request, response, new URL(`${path}${url.search}`, url), { botId: binding.botId })
    }
    let from
    try {
      if (binding.kind === 'clone') {
        // DF2: a clone left on a terminal its member has moved away from is refused.
        const found = await resolveCloneSeat(binding.sessionName, bots, cloneSeat)
        if (found?.clone.terminalId === binding.terminalId && bots.get(found.botId)?.terminalId === binding.terminalId) from = found.botId
      } else from = await resolveSeatBotId(request, bots)
    }
    catch (error) { return reply(response, error.status ?? 503, { error: error.code ?? 'MEMBERS_UNAVAILABLE' }) }
    if (from !== binding.botId) return reply(response, 400, { error: 'BELLTEAM_SEAT_UNRESOLVED' })
    if (ratchet) return judgeRatchet(request, response, url, evaluate, binding)
    if (userTool) return userTools ? userTools.handle(request, response, binding, userTool) : reply(response, 404, { error: 'NOT_FOUND' })
    return seatMcp()(request, response, new URL(`${path}${url.search}`, url))
  }
}

// RS05: the container-loopback listener that Aiterm's SSH reverse forward targets. Only the seat MCP paths (bellteam, call-bridge, user/<name>) and the ratchet hook path; no other API.
export function createRemoteSeatServer(ingress) {
  return createServer(async (request, response) => {
    try {
      // SEC-177: loopback Host only (any port: it is the terminal-side forward port, RS05/RS14) and never an Origin; 421, not 403.
      const refusal = hostRefusal(request, { kind: 'loopback' })
      if (refusal) return reply(response, 421, { error: refusal })
      const url = new URL(request.url, 'http://bellteam.local')
      if (url.pathname !== REMOTE_SEAT_MCP_PATH && url.pathname !== `${REMOTE_SEAT_MCP_PATH}/call-bridge` && url.pathname !== REMOTE_SEAT_RATCHET_PATH && !USER_TOOL_PATH.test(url.pathname)) return reply(response, 404, { error: 'NOT_FOUND' })
      return await ingress(request, response, url)
    } catch (error) {
      if (!response.headersSent) reply(response, error?.status ?? 500, { error: error?.code ?? 'INTERNAL_ERROR' })
      else response.destroy()
    }
  })
}

// BellTeamMCP bridge (integration/README.md): the standalone BellTeamMCP container reaches the seat MCP over the Docker network.
// Opt-in (BELLTEAM_MCP_BRIDGE_PORT + BELLTEAM_MCP_BRIDGE_TOKEN_SHA256), POST/DELETE /mcp only, closed unless the Bearer's SHA-256 matches.
// The seat name in X-Bellteam-Seat is trusted only after that check and still has to resolve to a member; :4181 stays loopback.
export function mcpBridgeConfig(environment) {
  const port = Number(environment.BELLTEAM_MCP_BRIDGE_PORT), tokenSha256 = environment.BELLTEAM_MCP_BRIDGE_TOKEN_SHA256
  if (!environment.BELLTEAM_MCP_BRIDGE_PORT && !tokenSha256) return null
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[0-9a-f]{64}$/u.test(tokenSha256 ?? '')) return { invalid: true }
  return { port, tokenSha256 }
}

const BRIDGE_USER_TOOL_PATH = /^\/mcp\/user\/([A-Za-z0-9_-]{1,64})$/u

export function createMcpBridgeServer({ tokenSha256, seatMcp, userTools = null, bots = null, forkSeat = null, cloneSeat = null }) {
  const want = Buffer.from(tokenSha256, 'hex')
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://bellteam.local')
      const userTool = BRIDGE_USER_TOOL_PATH.exec(url.pathname)?.[1]
      if (url.pathname !== BELLTEAM_MCP_PATH && !userTool) return reply(response, 404, { error: 'NOT_FOUND' })
      const token = /^Bearer (\S+)$/u.exec(request.headers.authorization ?? '')?.[1]
      // 401, never 403 (see handle: Claude Code caches 403 as needs-auth).
      if (!token || !timingSafeEqual(createHash('sha256').update(token).digest(), want)) return reply(response, 401, { error: 'BRIDGE_UNAUTHORIZED' })
      delete request.headers.authorization
      if (userTool) {
        if (!userTools) return reply(response, 404, { error: 'NOT_FOUND' })
        if (request.method !== 'POST' && request.method !== 'DELETE') return reply(response, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST, DELETE' })
        const rawSeat = request.headers[SEAT_HEADER.toLowerCase()]
        if (rawSeat === OWNER_SEAT) return reply(response, 400, { error: 'BELLTEAM_SEAT_UNRESOLVED' })
        // Deterministic refusal for forks (active or inactive) without querying forkSeat.
        if (typeof rawSeat === 'string' && rawSeat.includes('-fork-')) return reply(response, 403, { error: 'FORK_USER_TOOL_NOT_ALLOWED' })
        if (!bots) return reply(response, 400, { error: 'BELLTEAM_SEAT_UNRESOLVED' })
        let resolved
        try { resolved = await resolveInternalSeat(request, bots, forkSeat, cloneSeat) }
        catch (error) { return reply(response, error.status ?? 503, { error: error.code ?? 'MEMBERS_UNAVAILABLE' }) }
        if (resolved.fork) return reply(response, 403, { error: 'FORK_USER_TOOL_NOT_ALLOWED' })
        if (!resolved.botId) return reply(response, 400, { error: 'BELLTEAM_SEAT_UNRESOLVED' })
        const binding = { botId: resolved.botId, sessionName: `bridge:${resolved.botId}` }
        const sessionHeader = request.headers['mcp-session-id']
        if (!sessionHeader || String(sessionHeader).startsWith('bridge:')) request.headers['mcp-session-id'] = `bridge:${resolved.botId}:${userTool}`
        return await userTools.handle(request, response, binding, userTool)
      }
      // bridge: the aggregator's authenticated calls may carry show_image payloads (Wave 2), so only this entrance takes the larger body.
      const grant = request.headers[SEAT_HEADER.toLowerCase()] === OWNER_SEAT ? { owner: true } : { bridge: true }
      return await seatMcp()(request, response, url, null, grant)
    } catch (error) {
      if (!response.headersSent) reply(response, error?.status ?? 500, { error: error?.code ?? 'INTERNAL_ERROR' })
      else response.destroy()
    }
  })
}

// fetch gives up after 300 s without response headers; a fork waiting on a peer fork can take longer (fork-inquiry.md "Fork wait continuation").
// node:http with agent: false has no client deadline. Returns the part of a fetch Response that internalApi reads.
const untimedRequest = (url, { method, headers, body }) => new Promise((resolve, reject) => {
  httpRequest(url, { method, headers, agent: false }, response => text(response).then(raw => resolve({
    ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, json: async () => JSON.parse(raw) }), reject))
    .on('error', reject).end(body)
})

// 道具のうち、配送・設定・再起動は本体のAPIと同じ経路を通す。
export function internalApi(port, request = fetch, { executionSource, signal } = {}) {
  const call = async (path, body, method = 'POST', send = request) => {
    const response = await send(`http://127.0.0.1:${port}${path}`, {
      method,
      // A cancelled tool call aborts its reads; a write is never cut.
      ...(method === 'GET' && signal ? { signal } : {}),
      headers: { ...(executionSource?.sourceSession ? { [SEAT_HEADER]: executionSource.sourceSession } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const result = await response.json()
    // 符号だけでは、文が打たれたかどうかがBotに伝わらない。APIが付けた案内文も一緒に返す。
    if (!response.ok) {
      const code = result.error ?? `HTTP_${response.status}`
      throw new Error(typeof result.message === 'string' && result.message ? `${code}: ${result.message}` : code)
    }
    return result
  }
  return {
    deliverMessage: value => call('/api/deliveries/direct', executionSource ? { ...value, executionSource } : value),
    // An injected request (tests, callers) is kept; only the default fetch is replaced.
    deliverForkInquiry: value => call('/api/deliveries/fork', executionSource ? { ...value, executionSource } : value, 'POST', request === fetch ? untimedRequest : request),
    listQueued: async botId => {
      const result = await call('/api/queue', undefined, 'GET')
      return { items: botId ? result.items.filter(item => item.botId === botId) : result.items }
    },
    requestSecret: value => call('/api/secret-requests', value),
    getSecretRequest: id => call(`/api/secret-requests/${encodeURIComponent(id)}`, undefined, 'GET'),
    cancelSecretRequest: (id, botId) => call(`/api/secret-requests/${encodeURIComponent(id)}/cancel`, { botId }),
    useSecret: (id, value) => call(`/api/secret-requests/${encodeURIComponent(id)}/use`, value),
    askOwner: value => call('/api/owner-questions', value),
    getSettings: () => call('/api/settings', undefined, 'GET'),
    updateSettings: (id, value) => call(`/api/settings/${encodeURIComponent(id)}`, value, 'PATCH'),
    completeSetup: value => call('/api/setup/complete', value),
    getModels: harness => call(`/api/models${harness ? `?harness=${encodeURIComponent(harness)}` : ''}`, undefined, 'GET'),
    restart: botId => call(`/api/bots/${botId}/restart`),
    configure: (botId, changes) => call(`/api/bots/${botId}`, changes, 'PATCH'),
    remove: botId => call(`/api/bots/${botId}`, undefined, 'DELETE'),
  }
}

// tools: callBellTeamTool へ渡す依存（台帳・配送・記憶など）。callBridge: () => ({ url, headersFile }) または null。
// forkSeat(sessionName) -> {botId, forkId} | null: execution's live registry of local fork seats (SK01).
export function createSeatMcp({ bots, tools, toolsForSource = () => ({}), runTool = (_from, operation) => operation(), runOwner = operation => operation(), callBridge = () => null, assertWorkAllowed = () => {}, admitWork = () => assertWorkAllowed, forkSeat = () => null, cloneSeat = null, now = Date.now, readDiagramsKeepaliveMs = READ_DIAGRAMS_KEEPALIVE_MS, readDiagramsTimeoutMs = READ_DIAGRAMS_TIMEOUT_MS }) {
  const relays = new Set()
  // SM01: session id -> { transport, seat, lastSeen }; memory only, so a body restart empties it (SM03).
  const sessions = new Map()
  // SM10: seat name -> last request that passed seat resolution (ms); memory only, so a body restart empties it.
  const seen = new Map()
  // t1m: Bot id -> tools/call handled for that seat since this process started (Gemini Web caps a turn's tool calls, 11 on 4-neon / 22 on 4-carbon, invisibly); memory only, so a body restart resets it.
  // shortcut: a lower bound: aggregator calls that bypass seat-mcp (RepoPeek) and Google search are not counted; upgrade if the driver needs exact counts.
  const calls = new Map()
  // GF-02: fork session name -> tools/call count, so a gemini-web fork's driver reads its own count, never the main seat's concurrent turn.
  // Bounded: the oldest fork key goes first (a finished fork is never read again).
  const forkCalls = new Map()
  // seat-clones: a clone counts under its own session name, kept while the registry resolves it.
  const cloneCalls = new Map()
  const createServer = ({ from, fork, seatRef = {}, seatName, executionSource, owner = false }) => {
    // SM08: the session keeps only the capability advertisement; each call re-selects the current execution generation.
    // signal: this call's cancellation, for reads only.
    const scoped = signal => ({ ...tools, ...toolsForSource(executionSource, { signal }), fork: Boolean(fork) })
    const server = new Server({ name: 'bellteam', version: '0.1.0' }, { capabilities: { tools: { listChanged: true },
      experimental: { 'ai.bellteam/tools.v1': { digest: SEAT_TOOLS_DIGEST },
        ...(scoped().configureFromMcp ? { 'ai.aiterm/handoff.v1': { version: 1, tools: ['update_self'] } } : {}) },
    }, instructions: INSTRUCTIONS })
    // SK04: a fork lists every tool; only a call that writes inside a Bot project folder is refused.
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: owner ? ownerSeatTools : bellTeamTools }))
    server.setRequestHandler(CallToolRequestSchema, async (call, fullExtra) => {
      if (owner) {
        const value = await runOwner(() => callOwnerSeatTool({ ...tools, signal: fullExtra.signal, name: call.params.name, arguments: call.params.arguments }))
        return { content: [{ type: 'text', text: JSON.stringify(value) }] }
      }
      // Counted on arrival, failures included; a fork counts under its own session name, the Owner seat (no Bot) not at all.
      // seatRef follows the registry: a clone's taskKeys change during its session.
      const clone = seatRef.clone ?? null
      if (clone) cloneCalls.set(clone.sessionName, (cloneCalls.get(clone.sessionName) ?? 0) + 1)
      else if (!fork) calls.set(from, (calls.get(from) ?? 0) + 1)
      else if (typeof seatName === 'string') {
        forkCalls.set(seatName, (forkCalls.get(seatName) ?? 0) + 1)
        if (forkCalls.size > FORK_CALL_KEYS) forkCalls.delete(forkCalls.keys().next().value)
      }
      if (fork && forkWritesProject(call.params.name, call.params.arguments)) throw new Error(`FORK_PROJECT_WRITE_REFUSED: ${call.params.name}`)
      if (clone && cloneRefusal(call.params.name)) throw new Error(`CLONE_MAIN_MUTATION_REFUSED: ${call.params.name}`)
      // C7 dual recursion guard: refuse both forks and clones before entering spawn_clone.
      if (call.params.name === 'spawn_clone' && (fork || clone || isCloneSessionName(seatName) || (typeof seatName === 'string' && seatName.includes('-fork-')))) {
        throw Object.assign(new Error('CLONE_RECURSION_REFUSED'), { code: 'CLONE_RECURSION_REFUSED', status: 403, effect: 'not_started' })
      }
      let handoffMetadata = null
      const scopedTools = scoped(fullExtra.signal)
      // The handoff captures the calling turn, and a clone's turn is not the main seat's: a clone takes the plain configure path.
      const configure = scopedTools.configureFromMcp && !clone ? async (botId, changes) => {
        const result = await scopedTools.configureFromMcp(botId, changes, {
          schema: 'bellteam.mcp-configuration-ingress.v1', actor: { kind: 'bot', botId: from },
          toolName: call.params.name, originalMcpRequestId: fullExtra.requestId,
          expectedLaunch: executionSource.source.launch,
          nativeCall: call.params._meta?.['ai.aiterm/handoff.v1'] ?? null,
          signal: fullExtra.signal, budget: null,
        })
        handoffMetadata = result.handoffMetadata
        return result.value
      } : scopedTools.configure
      const value = await runTool(from, () => callBellTeamTool({ ...scopedTools, configure, signal: fullExtra.signal, name: call.params.name, arguments: call.params.arguments, from, callerSession: executionSource?.sourceSession ?? seatName, ...(clone && { clone }) }))
      const image = value?.[MCP_IMAGE]
      return { content: [{ type: 'text', text: JSON.stringify(value) }, ...(image ? [{ type: 'image', ...image }] : [])],
        ...(handoffMetadata && !fullExtra.signal.aborted ? { _meta: { 'ai.aiterm/handoff.v1': handoffMetadata } } : {}),
      }
    })
    return server
  }
  const wantsEarlySse = (request, body) =>
    request.method === 'POST'
    && String(request.headers.accept ?? '').toLowerCase().includes('text/event-stream')
    && body !== null && typeof body === 'object' && !Array.isArray(body)
    && body.id !== undefined && body.id !== null
    && body.method === 'tools/call'
    && body.params?.name === READ_DIAGRAMS_TOOL

  const recordToolCall = ({ from, fork, clone, seatName }) => {
    if (clone) cloneCalls.set(clone.sessionName, (cloneCalls.get(clone.sessionName) ?? 0) + 1)
    else if (!fork) calls.set(from, (calls.get(from) ?? 0) + 1)
    else if (typeof seatName === 'string') {
      forkCalls.set(seatName, (forkCalls.get(seatName) ?? 0) + 1)
      if (forkCalls.size > FORK_CALL_KEYS) forkCalls.delete(forkCalls.keys().next().value)
    }
  }

  const handleEarlySse = async (request, response, body, { from, fork, clone, seatName, executionSource, owner, sessionId = null }) => {
    const headers = {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    }
    response.writeHead(200, headers)
    response.flushHeaders?.()

    let settled = false
    const controller = new AbortController()
    const keepalive = readDiagramsKeepaliveMs > 0 ? setInterval(() => {
      if (!settled && !response.writableEnded && !response.destroyed) response.write(': keepalive\n\n')
    }, readDiagramsKeepaliveMs) : null
    keepalive?.unref?.()

    const finish = frame => {
      if (settled) return
      settled = true
      if (keepalive) clearInterval(keepalive)
      clearTimeout(timeout)
      response.off('close', onClose)
      if (!response.writableEnded && !response.destroyed) {
        response.write(`event: message\ndata: ${JSON.stringify(frame)}\n\n`)
        response.end()
      }
    }
    const onClose = () => {
      if (settled) return
      settled = true
      if (keepalive) clearInterval(keepalive)
      clearTimeout(timeout)
      controller.abort()
    }
    response.once('close', onClose)
    const timeout = setTimeout(() => {
      controller.abort()
      finish({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'DIAGRAM_TIMEOUT' } })
    }, readDiagramsTimeoutMs)
    timeout.unref?.()

    try {
      if (owner) {
        const value = await runOwner(() => callOwnerSeatTool({ ...tools, signal: controller.signal, name: body.params.name, arguments: body.params.arguments ?? {} }))
        finish({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })
        return
      }
      recordToolCall({ from, fork, clone, seatName })
      const scopedTools = { ...tools, ...toolsForSource(executionSource, { signal: controller.signal }), fork: Boolean(fork) }
      const value = await runTool(from, () => callBellTeamTool({ ...scopedTools, signal: controller.signal, name: body.params.name, arguments: body.params.arguments ?? {}, from, ...(clone && { clone }) }))
      finish({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } })
    } catch (error) {
      finish({ jsonrpc: '2.0', id: body.id, result: { isError: true, content: [{ type: 'text', text: error?.message ?? String(error) }] } })
    }
  }

  // Only open sessions are kept; an event that ends one takes it out (seat-mcp-session.machine.json).
  const endSession = (id, event) => {
    const session = sessions.get(id)
    if (!session || !sessionMachine.states.open.on[event]) return null
    sessions.delete(id)
    return session
  }
  const closeIdle = () => {
    for (const [id, session] of sessions) if (now() - session.lastSeen > SEAT_SESSION_IDLE_MS) endSession(id, 'IDLE')?.transport.close().catch(() => {})
  }
  // fork: {botId} from a remote fork credential (SK03); otherwise the local registry is asked first (SK01).
  const handle = async (request, response, url, fork = null, grant = null) => {
    const owner = grant?.owner === true
    const bodyLimit = SEAT_MCP_BODY_BYTES
    if (url.pathname !== BELLTEAM_MCP_PATH && url.pathname !== CALL_BRIDGE_MCP_PATH) return reply(response, 404, { error: 'NOT_FOUND' })
    // The Owner seat exists only on the Bearer bridge's /mcp; any other path, or the bare header elsewhere, is never the Owner.
    if (owner && url.pathname !== BELLTEAM_MCP_PATH) return reply(response, 404, { error: 'NOT_FOUND' })
    if (!owner && request.headers[SEAT_HEADER.toLowerCase()] === OWNER_SEAT) return reply(response, 400, { error: 'BELLTEAM_SEAT_UNRESOLVED' })
    // SM09: no standalone stream on either path. A stream held across a body restart makes the seat's CLI drop the server
    // for the rest of its conversation (its reconnect budget is shorter than the restart); POST alone recovers by SM03.
    if (request.method === 'GET') return reply(response, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST, DELETE' })
    // 名札が無い・展開前の文字列のまま・台帳に無い要求は、どちらの入口でも席を決めずに拒む。
    // 403 は返さない。Claude Code は 403 を「認証が要る」と判定して、全席共有の ~/.claude/mcp-needs-auth-cache.json へ
    // サーバー名で記録し、その後しばらく本物の席の接続まで飛ばす（2026-10-04、試験用の席1つで2席が道具なしで起きた）。
    let from, clone = null
    try {
      const cloneName = request.headers[SEAT_HEADER.toLowerCase()]
      if (owner) from = OWNER_SEAT
      else if (!fork && isCloneSessionName(cloneName)) {
        const found = await resolveCloneSeat(cloneName, bots, cloneSeat)
        if (!found) cloneCalls.delete(cloneName)
        from = found?.botId ?? null
        clone = found?.clone ?? null
      }
      else if (!fork) {
        const name = request.headers[SEAT_HEADER.toLowerCase()]
        try { fork = typeof name === 'string' ? await forkSeat(name) ?? null : null }
        catch { return reply(response, 503, { error: 'EXECUTION_UNAVAILABLE' }) }
      }
      if (!owner && !clone && !isCloneSessionName(cloneName)) from = fork ? await memberId(fork.botId, bots) : await resolveSeatBotId(request, bots)
    }
    catch (error) { return reply(response, error.status ?? 503, { error: error.code ?? 'MEMBERS_UNAVAILABLE' }) }
    if (!from) return reply(response, 400, { error: 'BELLTEAM_SEAT_UNRESOLVED' })
    // SM10: any resolved request (an SM03 404 included: that CLI re-initializes by itself) proves the seat's route works.
    const seatName = request.headers[SEAT_HEADER.toLowerCase()]
    if (typeof seatName === 'string') seen.set(seatName, now())
    if (url.pathname === CALL_BRIDGE_MCP_PATH) {
      let check
      try { check = admitWork(); check() }
      catch (error) { return reply(response, error.status ?? 502, { error: error.code ?? 'CALL_BRIDGE_UNAVAILABLE' }) }
      return relayCallBridge(request, response, { from, callBridge, relays, assertWorkAllowed: check })
    }
    const executionSource = owner ? { sourceSession: null, source: { launch: null, boundary: null } } : fork || clone ? forkExecutionSource(request) : seatExecutionSource(request, bots, from)
    // The session belongs to the seat that opened it: same seat name, Bot and fork.
    const seat = JSON.stringify([request.headers[SEAT_HEADER.toLowerCase()] ?? null, from, clone?.cloneId ?? fork?.forkId ?? fork?.botId ?? null])
    const sessionId = request.headers['mcp-session-id']
    if (typeof sessionId === 'string') {
      const session = sessions.get(sessionId)
      // SM03: unknown (body restarted, closed) or another seat's id -> 404; the client initializes again and re-lists.
      if (!session || session.seat !== seat) return reply(response, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null })
      session.lastSeen = now()
      session.seatRef.clone = clone
      const body = request.method === 'POST' ? await readBody(request, bodyLimit) : undefined
      if (wantsEarlySse(request, body)) {
        return handleEarlySse(request, response, body, { from, fork, clone, seatName, executionSource, owner, sessionId })
      }
      return session.transport.handleRequest(request, response, body)
    }
    if (request.method !== 'POST') return reply(response, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' })
    const body = await readBody(request, bodyLimit)
    if (wantsEarlySse(request, body)) {
      return handleEarlySse(request, response, body, { from, fork, clone, seatName, executionSource, owner })
    }
    const seatRef = { clone }
    const server = createServer({ from, fork, seatRef, seatName, executionSource, owner })
    if (isInitializeRequest(body)) {
      // SM01: a session per initialize.
      closeIdle()
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true,
        onsessioninitialized: id => { sessions.set(id, { transport, seat, seatRef, lastSeen: now() }) } })
      transport.onclose = () => { if (transport.sessionId) endSession(transport.sessionId, 'CLOSED'); server.close().catch(() => {}) }
      await server.connect(transport)
      return transport.handleRequest(request, response, body)
    }
    // SM04: a seat connected before sessions existed keeps the stateless path: one server per request.
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    response.once('close', () => { server.close().catch(() => {}) })
    await server.connect(transport)
    await transport.handleRequest(request, response, body)
  }
  // 応答が流れている途中の中継は自分からは終わらない。本体を止める時にここで終え、セッションも閉じる（SM07）。
  handle.seen = name => seen.get(name) ?? null
  // Port for the gemini-web driver: monotonic per Bot id or fork session name, 0 for an unknown seat.
  handle.callCount = name => calls.get(name) ?? forkCalls.get(name) ?? cloneCalls.get(name) ?? 0
  handle.close = () => {
    for (const end of relays) end()
    for (const id of [...sessions.keys()]) endSession(id, 'STOPPED')?.transport.close().catch(() => {})
  }
  return handle
}

async function memberId(id, bots) {
  if (typeof id !== 'string') return null
  if (typeof bots.readMember !== 'function') return bots.has(id) ? id : null
  try { return (await readMemberSummary(bots, id)).id === id ? id : null }
  catch (error) { if (error.code === 'BOT_NOT_FOUND' && error.status === 404) return null; throw error }
}

// SK08 (N102 fork-inquiry): askerSeat on a delivery POST comes only from the resolved seat; a body copy is dropped.
export async function bindAskerSeat(request, fork, clone = null) {
  const body = await readJson(request)
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    delete body.askerSeat
    if (fork) body.askerSeat = { kind: 'fork', forkId: fork.forkId }
    if (clone) body.askerSeat = { kind: 'clone', cloneId: clone.cloneId, cloneNumber: clone.cloneNumber }
  }
  const bytes = Buffer.from(JSON.stringify(body))
  // The delivery API reads the request with for-await; hand it the rewritten body instead of the consumed stream.
  request[Symbol.asyncIterator] = async function* () { yield bytes }
}

// SK06: the fork's own session name; the launch header stays today's runtime claim.
export function forkExecutionSource(request) {
  const sourceSession = request.headers[SEAT_HEADER.toLowerCase()]
  const value = request.headers[LAUNCH_HEADER.toLowerCase()]
  const launch = typeof value === 'string' && /^[0-9a-f]{32}$/u.test(value) ? { session_id: sourceSession, launch_id: value } : null
  return { sourceSession, source: { launch, boundary: null } }
}

const RELAYED_REQUEST_HEADERS = ['accept', 'content-type', 'content-length', 'last-event-id', 'mcp-protocol-version', 'mcp-session-id', 'mcp-method', 'mcp-name']
const RELAYED_RESPONSE_HEADERS = ['content-type', 'cache-control', 'mcp-session-id']

// 通話ブリッジのMCPへ、要求と応答をためずにそのまま流す。合言葉と発信者の名札はここで付け、
// 席のCLIが付けてきた Authorization と名札は流さない。応答の待ち時間に上限を置かない（黙った流れを切らない）。
async function relayCallBridge(request, response, { from, callBridge, relays, assertWorkAllowed }) {
  const target = callBridge()
  if (!target) return reply(response, 404, { error: 'CALL_BRIDGE_DISABLED' })
  // The bearer is the auth module's (2026-11-28): the seat's own Authorization and caller id are never forwarded; the module adds the credential.
  const headers = Object.fromEntries(RELAYED_REQUEST_HEADERS.filter(name => name !== 'content-length').flatMap(name => request.headers[name] === undefined ? [] : [[name, request.headers[name]]]))
  headers[CALLER_ID_HEADER] = from
  // Do not begin a new upstream call when AI work is off.
  try { assertWorkAllowed() }
  catch (error) { return reply(response, error.status ?? 502, { error: error.code ?? 'CALL_BRIDGE_UNAVAILABLE' }) }
  let body
  try { body = await readBytes(request, 9 * 1024 * 1024) }
  catch (error) { return reply(response, error.status ?? 400, { error: error.code ?? 'INVALID_REQUEST' }) }
  const url = new URL(target.url)
  let upstream
  try { upstream = await target.open({ method: request.method, path: url.pathname + url.search, headers, body }) }
  catch (error) { return reply(response, 502, { error: error.code === 'CALL_BRIDGE_AUTH_FAILED' ? 'CALL_BRIDGE_AUTH_FAILED' : 'CALL_BRIDGE_UNREACHABLE' }) }
  // The bridge's own 401 is not the seat's to fix: answering 401 would make the CLI start an authentication with this entrance.
  if (upstream.status === 401) {
    upstream.abort()
    return reply(response, 502, { error: 'CALL_BRIDGE_AUTH_FAILED' })
  }
  response.writeHead(upstream.status, Object.fromEntries(RELAYED_RESPONSE_HEADERS.flatMap(name => upstream.headers[name] === undefined ? [] : [[name, upstream.headers[name]]])))
  const end = () => { upstream.abort(); response.end() }
  relays.add(end)
  response.once('close', () => { relays.delete(end); upstream.abort() })
  // The upstream stream was cut midway (the module's limit, the bridge restarting): cut the seat's side too so the CLI reconnects.
  upstream.body.once('error', () => response.destroy())
  upstream.body.pipe(response)
}

async function readBytes(request, maxBytes = 4 * 1024 * 1024) {
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > maxBytes) throw Object.assign(new Error('REQUEST_TOO_LARGE'), { code: 'REQUEST_TOO_LARGE', status: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readBody(request, maxBytes) {
  // This low-level Server does not apply McpServer's maxToolInputElements.
  let elements = 0
  try {
    return JSON.parse((await readBytes(request, maxBytes)).toString('utf8'), (key, value) => {
      if (++elements > 10_000) throw Object.assign(new Error('REQUEST_TOO_LARGE'), { code: 'REQUEST_TOO_LARGE', status: 413 })
      return value
    })
  }
  catch (error) { throw error.message === 'REQUEST_TOO_LARGE' ? error : new Error('INVALID_JSON') }
}

function reply(response, status, value, headers = {}) {
  const body = JSON.stringify(value)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), ...headers })
  response.end(body)
}
