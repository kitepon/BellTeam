import { bindAskerSeat, forkExecutionSource, resolveInternalSeat, seatExecutionSource } from './seat-mcp.mjs'
import { createControlApi, createApplicationApi } from './http-application-api.mjs'
import { createBotApi } from './http-bot-api.mjs'
import { createScreenInputApi } from './http-screen-input-api.mjs'
import { createSeatRequestApi } from './http-seat-request-api.mjs'
import { createSeatApprovalsApi } from './http-seat-approvals-api.mjs'
import { BotAdministration } from './bot-administration.mjs'
import { createMemberDeletionApi } from './members/deletion.mjs'
import { createRoomApi } from './http-room-api.mjs'
import { createDeliveryApi } from './http-delivery-api.mjs'
import { createScheduleApi } from './http-schedule-api.mjs'
import { createConversationApi } from './http-conversation-api.mjs'
import { createGoalApi } from './http-goal-api.mjs'
import { createWorkGraphApi } from './work-graph/http-api.mjs'
import { createDiagramViewApi } from './diagram-view/http-api.mjs'
import { createLatticeApi } from './lattice/http-api.mjs'
import { createApprovalsApi } from './approval-box-extension/http-api.mjs'
import { createAccountsApi } from './http-accounts-api.mjs'
import { createTerminalsApi } from './http-terminals-api.mjs'
import { createRunningExclusionsApi } from './http-running-exclusions-api.mjs'
import { createRatchetRulesApi } from './http-ratchet-rules-api.mjs'
import { createMcpServersApi } from './http-mcp-servers-api.mjs'
import { createRatchetRulesPort } from './ratchet-rules-port.mjs'
import { createWorkspaceApi, createWorkspacePublicRoutes } from './workspace/http-api.mjs'
import { createBrowserApi, handleBrowserWebSocketUpgrade } from './browser/http-api.mjs'
import { acceptWebSocketUpgrade } from './browser/ws-protocol.mjs'
import { createRetentionApi } from './http-retention-api.mjs'
import { PROVIDER_PATH, PROVIDER_MAX_RECORD } from './auth-mediation-provider-ingress.mjs'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { DEVICE_ROLE_BASE } from './usage/device-roles.mjs'
import { hostRefusal } from './server-address.mjs'
import { LiveModelCatalog } from './model-catalog.mjs'
import { crossSiteWrite, json } from './http-response.mjs'
import { logWriteRequest, logReadRequest, recordSlowOrAborted } from './http-request-log.mjs'
import { httpRouteType, respondHttpError } from './http-errors.mjs'
import { noteOperation } from './loop-stall-log.mjs'
import { createMessageViews } from './http-messages.mjs'
import { createMessageEvents, EVENT_KEEPALIVE_MS, MESSAGE_EVENT_WINDOW_MS } from './http-events.mjs'
import { validateConversationAdmissionDiagnostic } from './conversation-lifetimes.mjs'
import { captureInstallInspectionOwner } from './update-install-inspection.mjs'

export { avatarVersion } from './http-assets.mjs'
export { pageItems } from './http-messages.mjs'
export { EVENT_KEEPALIVE_MS, MESSAGE_EVENT_WINDOW_MS }

// 待機中の接続を閉じるまでの時間。Nodeの既定5秒は、再利用の瞬間に閉じて通信断（-1005）を起こす。
// 手前の中継（cloudflaredの既定90秒）より長く保つ。
export const KEEP_ALIVE_TIMEOUT_MS = 125000

export function createBellTeamServer({ bots, rooms, roomMessenger, authorize, messenger, store, transport, memory, ownerProfile, assets, models = new LiveModelCatalog(), scheduler = null, userRules = null, characterSheets = null, diagnostics = null, rosterRuntime = () => null, secretRequests = null, ownerQuestions = null, machineStream = null, ownerSecretGuide = null, notifications = null, subscriptions = null, settings = null, onboarding = null, harnessAuth = null, aiControl = null, administration = null, beforeRestart = null, goals = null, webGatewayControl = null, notificationsReleaseControl = null, updateCenter = null, containerMemoryControl = null, workGraph = null, diagramView = null, lattice = null, approvals = null, accounts = null, membersAuthorization = null, usageAssembly = null, readRoutingRuntime = null, conversationAssembly = null, backgroundSummary = null, homeFront, deviceRoles, authMode = () => 'cloudflare', internal = false, seatMcp = null, seatClones = null, cloneSeat = null, terminals = () => null, runningExclusions = () => null, ratchetRules = createRatchetRulesPort(), mcpInventory = null, seatApprovals = null, workspace = null, browser = null, retention = null, providerIngress = null, eventKeepalive = EVENT_KEEPALIVE_MS, messageEventWindow = MESSAGE_EVENT_WINDOW_MS, writeLog = line => process.stderr.write(line) }) {

  if (typeof authorize !== 'function') throw new Error('BELLTEAM_AUTHORIZER_REQUIRED')
  // SK07: execution's live fork registry; engines without it have no forks.
  const forkSeat = typeof transport?.forkSeat === 'function' ? name => transport.forkSeat(name) : null
  const events = createMessageEvents({ store, secretRequests, ownerQuestions, machineStream, seatApprovals, browserRuntime: internal ? null : browser?.runtime ?? null, rooms, bots, transport, aiControl, updateCenter: internal ? null : updateCenter, eventKeepalive, messageEventWindow })
  const { sources, timeline, messagePage } = createMessageViews({ rooms, store, secretRequests, ownerQuestions, machineStream,
    ownerSecretGuide: internal ? null : ownerSecretGuide })

  const captureUsageContext = usageAssembly ? async (request, method) => {
    const botId = internal ? (await resolveInternalSeat(request, bots, forkSeat, cloneSeat)).botId : null
    if (internal && !botId) throw Object.assign(new Error('BELLTEAM_SEAT_UNRESOLVED'), { code: 'BELLTEAM_SEAT_UNRESOLVED', status: 403 })
    return usageAssembly.capture(method, { kind: internal ? 'bot' : 'owner', botId })
  } : undefined
  const controlApi = createControlApi({ homeFront, captureUsageContext, backgroundSummary, readRoutingRuntime, resolveSeat: internal ? request => resolveInternalSeat(request, bots, forkSeat, cloneSeat) : undefined, aiControl, onboarding, internal, notify: event => server.notify(event), harnessAuth, settings, secretRequests, subscriptions, bots, transport, notifications, ownerQuestions, authMode, diagnostics, models, webGatewayControl, notificationsReleaseControl, updateCenter, containerMemoryControl,
    captureInstallInspectionOwner: request => captureInstallInspectionOwner(async () => !internal && await authorize(request) === true) })
  administration ??= new BotAdministration({ bots, rooms, transport, writeLog,
    reportError: report => diagnostics?.record(report) })
  // a312: the internal entrance is only reached by seat Bots, so every settings change through it is a Bot's (BotAdministration refuses it on a locked Bot).
  // Not a Proxy: production passes the frozen execution facade, and a get trap that returns another value for its
  // read-only methods throws TypeError, so every seat restart/stop answered BOT_RESTART_FAILED (a442d, 2026-11-19).
  const seatAdministration = internal ? Object.create(administration, { update: {
    value: (id, changes, options = {}) => administration.update(id, changes, { ...options, actorKind: 'bot' }) } }) : administration
  const browserApi = createBrowserApi({ browser, bots, messenger, internal })
  const featureApis = [
    createApplicationApi({ ownerProfile, userRules, events, assets, deliverMessage: value => messenger.sendmessage(value) }),
    createMemberDeletionApi({ administration, resolveSeat: internal ? request => resolveInternalSeat(request, bots, forkSeat, cloneSeat) : null }),
    createBotApi({ bots, transport, memory, characterSheets, aiControl, notify: event => server.notify(event), sources, store, messagePage, messenger,
      administration: seatAdministration, beforeRestart, internal, seatClones, models }),
    createRoomApi({ bots, rooms, transport, sources, messagePage, roomMessenger, internal }),
    createDeliveryApi({ messenger, roomMessenger, transport, internal }),
    createScheduleApi({ bots, rooms, scheduler }),
    createGoalApi({ bots, goals, aiControl, ownerActions: !internal, notify: event => server.notify(event) }),
    createConversationApi({ bots, rooms, timeline }),
    createScreenInputApi({ bots, transport, internal }),
    createSeatRequestApi({ machineStream, internal }),
    createSeatApprovalsApi({ seatApprovals, internal }),
    createWorkGraphApi({ facade: workGraph, internal }),
    // Before the lattice API: its chart pattern does not match /diagram/events.
    createDiagramViewApi({ facade: diagramView, internal }),
    createLatticeApi({ facade: lattice, internal }),
    ...(approvals ? [createApprovalsApi({ facade: approvals, internal })] : []),
    createAccountsApi({ accounts, internal }),
    createTerminalsApi({ terminals, internal }),
    createRunningExclusionsApi({ runningExclusions, internal }),
    createRatchetRulesApi({ ratchetRules, internal }),
    createMcpServersApi({ inventory: mcpInventory, internal }),
    createWorkspaceApi({ workspace: workspace ? { ...workspace, bots } : null, internal }),
    createRetentionApi({ ...retention, internal }),
    browserApi,
  ]
  const workspacePublicRoutes = createWorkspacePublicRoutes({ workspace: workspace ? { ...workspace, bots } : null, internal })

  const publicHost = () => { try { return new URL(settings?.configuration('cloudflare')?.publicUrl).hostname.toLowerCase() } catch { return null } }
  const server = createServer(async (request, response) => {
    // SEC-177: refused before any route (and before any log of the request body).
    const refusal = hostRefusal(request, internal ? { kind: 'loopback', port: request.socket.localPort }
      : { kind: 'owner', local: (() => { try { return authMode(request) === 'local' } catch { return false } })(), publicHost: publicHost() })
    if (refusal) return json(response, 421, { error: refusal })
    const startedAt = Date.now()
    let stage = 'url'
    logWriteRequest(request, response, writeLog)
    logReadRequest(request, response, writeLog)
    const rosterTrace = !internal ? recordSlowOrAborted(request, response, diagnostics) : null
    let membersContext, roster
    try {
      const url = new URL(request.url, 'http://bellteam.local')
      const mcp = url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')
      // ops= of the loop-stall line: fixed method and route type, no id or query.
      if (mcp || url.pathname.startsWith('/api/')) noteOperation(`${request.method}:${mcp ? '/mcp' : httpRouteType(url.pathname)}`)
      if (!internal && request.method === 'GET' && url.pathname === '/api/bots') {
        roster = { requestId: rosterTrace?.requestId ?? randomUUID(), runtime: null }
        try { roster.runtime = rosterRuntime() } catch { /* Diagnostic metadata must not change the request. */ }
      }
      if (request.method === 'GET' && url.pathname === '/healthz') return json(response, 200, { status: 'ok' })
      if (!internal && deviceRoles && (url.pathname === DEVICE_ROLE_BASE || url.pathname.startsWith(DEVICE_ROLE_BASE + '/')))
        return await deviceRoles(request, response, url)
      // a485: the login-billing home part. /api/home/* judges itself; once the server is Enforced a session is the only owner proof
      // (a stateless guard on the published set), and "cannot judge" is 503, never 401. Seats on the internal listener are unchanged.
      if (homeFront && !internal && await homeFront.route(request, response, url)) return
      if (await workspacePublicRoutes(request, response, url) !== false) return
      stage = 'authorize'
      let authenticated
      const finishAuthorization = rosterTrace?.begin('authorize')
      try {
        if (homeFront && !internal) {
          const judged = await homeFront.judge(request.headers)
          if (judged === 'unavailable') return json(response, 503, { error: 'SESSION_STORE_UNAVAILABLE' })
          if (judged !== 'legacy') { authenticated = Boolean(judged.sessionId); request.bellteamSession = judged.sessionId }
        }
        authenticated ??= await authorize(request)
        if (!authenticated && !internal && workspace?.isPanelCookieAllowedPath?.(url.pathname)) {
          authenticated = workspace.verifyPanelRequest(request)
        }
      } finally {
        finishAuthorization?.()
      }
      if (request.method === 'GET' && url.pathname === '/api/session') return json(response, 200, { authenticated, authMode: authMode(request) })
      if (!authenticated) return json(response, url.pathname === '/api/updates' || url.pathname.startsWith('/api/updates/') ? 403 : 401, { error: 'UNAUTHORIZED' })
      if (request.bellteamSession && request.method === 'GET' && url.pathname === '/api/events') homeFront.trackStream(request.bellteamSession, response)
      if (!internal && crossSiteWrite(request, (() => { try { return new URL(settings?.configuration('cloudflare')?.publicUrl).origin } catch { return null } })()))
        return json(response, 403, { error: 'CROSS_SITE_REQUEST_FORBIDDEN' })
      if (url.pathname === '/api/diagnostics/conversation-admission') {
        if (internal) return json(response, 403, { error: 'DIAGNOSTIC_OWNER_REQUIRED' })
        if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        if (url.search || request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0)
          return json(response, 400, { error: 'DIAGNOSTIC_INPUT_INVALID' })
        let admission
        try { admission = validateConversationAdmissionDiagnostic(conversationAssembly?.admission?.inspectAdmission?.()) }
        catch { return json(response, 503, { error: 'CONVERSATION_ADMISSION_DIAGNOSTIC_UNAVAILABLE' }) }
        return json(response, 200, { admission })
      }
      if (url.pathname === '/internal/members-owner') {
        // No approved dedicated registrations have been supplied for initial migration.
        return json(response, 403, { error: 'MEMBERS_OWNER_GRANT_UNKNOWN' })
      }
      stage = 'members_authorization'
      if (!internal) membersContext = membersAuthorization?.captureHttp(request, url.pathname)
      // 席のCLIがつなぐMCP。内部入口（loopback）だけで開く。
      if (internal && seatMcp && (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/'))) {
        stage = 'seat_mcp'
        return await seatMcp(request, response, url)
      }

      const dispatchApi = async () => {
      if (url.pathname.startsWith('/api/')) {
        stage = 'control'
        if (url.pathname === '/api/settings/browser' && await browserApi(request, response, url) !== false) return
        if (await controlApi(request, response, url) !== false) return
        stage = 'members_refresh'
        const botRead = /^\/api\/bots\/[a-z0-9-]+(?:\/(.*))?$/u.exec(url.pathname)
        const directRead = request.method === 'GET' && (
          !internal && url.pathname === '/api/queue'
          || url.pathname === '/api/bots' && typeof bots.listForClient === 'function'
          || ['/api/owner', '/api/owner/avatar', '/api/user-rules', '/api/harnesses'].includes(url.pathname)
          || botRead && typeof bots.readMember === 'function' && (['', 'messages', 'queue', 'avatar', 'avatar-large', 'avatar-source', 'avatar-large-source', 'seat-capabilities', 'seat-inspection'].includes(botRead[1] ?? '')
            || /^character-sheet(?:\/[^/]+)?$/u.test(botRead[1] ?? '') || /^configuration-operations\/[^/]+$/u.test(botRead[1] ?? '')))
        // F7: Owner screens poll; the ACK-completed projection is enough for their reads. Internal seats and rooms (PR287 pin) keep the fresh read.
        const cached = !internal && request.method === 'GET' && typeof bots.readCached === 'function'
        if (!directRead) await (cached ? bots.readCached() : bots.refresh?.())
        stage = 'feature'
        for (const handle of featureApis) {
          if (await handle(request, response, url, membersContext, rosterTrace?.measure) !== false) return
        }
        return json(response, 404, { error: 'NOT_FOUND' })
      }

      }
      if (conversationAssembly && url.pathname.startsWith('/api/')) {
        const { botId, fork, clone = null } = internal ? await resolveInternalSeat(request, bots, forkSeat, cloneSeat) : { botId: null, fork: null }
        if (internal && request.method === 'POST' && ['/api/deliveries/direct', '/api/deliveries/fork'].includes(url.pathname)) await bindAskerSeat(request, fork, clone)
        const actor = internal ? (botId ? { kind: 'bot', botId } : null) : { kind: 'owner' }
        return await conversationAssembly.run(actor, dispatchApi, internal && botId ? { executionSource: fork || clone ? forkExecutionSource(request) : seatExecutionSource(request, bots, botId) } : undefined)
      }
      if (url.pathname.startsWith('/api/')) return await dispatchApi()

      if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      // a487: no browser UI behind this server; the public gateway answers non-API pages itself.
      return json(response, 404, { error: 'NOT_FOUND' })
    } catch (error) {
      return respondHttpError(request, response, error, diagnostics, { stage, startedAt, roster })
    } finally {
      membersAuthorization?.releaseHttp(request)
    }
  })

  server.notify = events.notify
  server.hasSubscribers = events.hasSubscribers
  server.on('upgrade', async (request, socket, head) => {
    // The one route that takes no cookie or seat credential (diagram: Private provider ingress). The exact URL only: no query, no other path.
    if (!internal && request.url === PROVIDER_PATH) {
      if (!providerIngress) { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); socket.destroy(); return }
      try {
        const ws = acceptWebSocketUpgrade(request, socket, head, { binary: true, maxPayload: PROVIDER_MAX_RECORD })
        if (ws) providerIngress.accept(ws)
      } catch { socket.destroy() }
      return
    }
    // integration README "P-CDP upgrade route": the browser answers every refusal, including an unresolved seat.
    if (internal && browser?.upgradeCdp && request.url === '/api/browser/cdp') {
      try {
        const { botId, clone } = await resolveInternalSeat(request, bots, forkSeat, cloneSeat)
        // Browser state is per Bot: a clone would close the main seat's.
        if (clone) return socket.destroy()
        browser.upgradeCdp(request, socket, head, { botId })
      } catch { socket.destroy() }
      return
    }
    if (internal || !browser) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    try {
      const url = new URL(request.url, 'http://bellteam.local')
      if (request.headers.origin) {
        const publicOrigin = (() => { try { return new URL(settings?.configuration('cloudflare')?.publicUrl).origin } catch { return null } })()
        let origin
        try { origin = new URL(request.headers.origin) } catch { origin = null }
        if (!origin || (origin.host !== request.headers.host && origin.origin !== publicOrigin)) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
      }
      let authenticated
      if (homeFront) {
        const judged = await homeFront.judge(request.headers)
        if (judged === 'unavailable') {
          socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
          socket.destroy()
          return
        }
        if (judged !== 'legacy') authenticated = Boolean(judged.sessionId)
      }
      authenticated ??= await authorize(request)
      if (!authenticated && workspace?.isPanelCookieAllowedPath?.(url.pathname)) {
        authenticated = workspace.verifyPanelRequest(request)
      }
      if (!authenticated) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      handleBrowserWebSocketUpgrade({ browser, request, socket, head, url })
    } catch {
      socket.destroy()
    }
  })
  server.startMessageWatch = events.startMessageWatch
  let messageWatchCloseError = null
  server.on('close', () => {
    // EventEmitter exceptions bypass the close callback and its caller's cleanup.
    // Keep the failure for the HTTP close result instead of throwing here.
    try { events.stopWatching() }
    catch (error) { messageWatchCloseError = error }
  })
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS
  // 止める時に処理中だった接続は、応答を返し終えたら閉じる。待機時間の満了まで停止を待たせない。
  // 知らせの流れは自分からは終わらないので、ここで終える。アプリは再接続する。
  const closeServer = server.close.bind(server)
  server.close = callback => {
    events.endConnections()
    if (internal) seatMcp?.close()
    const reap = setInterval(() => server.closeIdleConnections(), 50)
    server.once('close', () => clearInterval(reap))
    return closeServer(error => {
      const errors = [error, messageWatchCloseError].filter(Boolean)
      const failure = errors.length > 1 ? new AggregateError(errors, 'HTTP_CLOSE_FAILED') : errors[0]
      if (callback) callback(failure)
      else if (messageWatchCloseError) server.emit('error', failure)
    })
  }
  return server
}
