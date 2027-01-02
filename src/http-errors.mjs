import { SubscriptionAccessError } from './subscriptions.mjs'
import { ModelCatalogError } from './model-catalog.mjs'
import { diagnosticRequestContext } from './diagnostic-request-context.mjs'
import { returnedExecutionError } from './execution-error.mjs'
import { readForkUnavailableDiagnostic } from './http-delivery-api.mjs'
import { json } from './http-response.mjs'
import { localizeUpdateText } from './update-center-messages.mjs'

// ファストモードを保存しなかった理由。切り替えたBot（MCPの set_fast_mode）と設定画面が、符号だけでなく訳を読めるようにする。
const FAST_MODE_MESSAGES = {
  BOT_FAST_MODE_UNAVAILABLE: 'ファストモードへ切り替えられません。BellTeamに入っているAitermが、ファストモードの切り替えに対応していません。保存は変えていません。',
  BOT_FAST_MODE_UNSUPPORTED: 'ファストモードへ切り替えられません。このBotのCLIとモデルは、ファストモードに対応していません。保存は変えていません。',
  BOT_FAST_MODE_ACCOUNT_UNAVAILABLE: 'ファストモードへ切り替えられません。このBotのCLIのアカウントでは、今はファストモードを使えません。保存は変えていません。',
}
// 型付きエラーの利用者向け文。module IPCは文を運ばない（Error(code)とstatusだけ）ので、同じcodeへ親がここで日本語を戻す。
const PUBLIC_MESSAGES = {
  HARNESS_AUTH_ACCOUNTS_UNAVAILABLE: 'アカウントの保存場所を用意できませんでした。少し待ってから、もう一度お試しください。',
}
// Typed 503 codes are product constants (no input/ID/message); anything else is recorded as unknown.
const safeCode = /^[A-Z][A-Z0-9_]{2,63}$/u
const httpStages = new Set(['url', 'authorize', 'members_authorization', 'seat_mcp', 'control', 'members_refresh', 'feature', 'static'])
// 8c6fded6: the route families of this server, fixed (a path outside them stays '/api/other', so a request can never invent a type).
const routeFamilies = new Set(['workspace', 'settings', 'bots', 'setup', 'browser', 'updates', 'deliveries', 'owner', 'notifications', 'secret-requests', 'subscription', 'user-rules', 'rooms', 'ratchet-rules', 'mcp-servers', 'models', 'home', 'schedules', 'queue', 'oauth', 'admin', 'work-graph', 'owner-questions', 'diagnostics', 'accounts', 'session', 'security', 'message-images', 'lattice', 'diagram-view', 'goals', 'web-gateway-release', 'seat-mcp', 'seat-approvals', 'notifications-release', 'message-files', 'harness-auth', 'device-roles', 'approvals', 'ai-control'])
const unavailableRoutes = new Set(['/api/bots', '/api/rooms', '/api/owner', '/api/queue', '/api/models', '/api/settings', '/api/schedules'])
// The route TYPE only (never an id, query or body), shared by the 503 and slow/aborted request records.
export function httpRouteType(url) {
  const path = typeof url === 'string' ? url.split(/[?#]/u, 1)[0] : ''
  const scoped = /^\/api\/(bots|rooms)\/[a-z0-9-]+\/(messages|queue|avatar|screen)$/u.exec(path)
  const family = /^\/api\/([a-z-]+)(\/|$)/u.exec(path)
  return unavailableRoutes.has(path) ? path : scoped ? `/api/${scoped[1]}/:id/${scoped[2]}` : family && routeFamilies.has(family[1]) ? `/api/${family[1]}${family[2] ? '/*' : ''}` : '/api/other'
}

export async function respondHttpError(request, response, error, diagnostics, context = {}) {
  const unreadable = error.code === 'UNREADABLE' && error.status === 503
  if (typeof error.code === 'string' && Number.isInteger(error.status)) {
    // A designed update hold ends by itself when the swap is released (update-hold.md H2), so it is not a failure to file (a444m).
    // A request cut by the Body's own stop (closeAllConnections) finishes after its client is gone: no client received this 503 (BugHub ef83d4ee).
    const undelivered = response.destroyed === true || request.socket?.destroyed === true
    // The updater socket is bound again by the module-installer a little after a body swap (update-jobs.md): ENOENT there is that window, not a fault (BugHub ef83d4ee).
    // The container-updater restarts itself during a body swap and drops the open connection: CONNECTION_CLOSED on its socket is the same planned window (BugHub ef83d4ee, 12/13 23:09Z).
    const swapWindow = unreadable && (error.reason === 'ENOENT' && /^\/run\/bellteam(?:-container)?-updater\/update\.sock$/u.test(error.path ?? '') || error.reason === 'CONNECTION_CLOSED' && error.path === '/run/bellteam-container-updater/update.sock')
    if (swapWindow) process.stderr.write(`BellTeam: 更新用ソケットを使えません（本体の入れ替え直後）: ${error.path}\n`)
    // Answer before record (integration README): the client does not wait for the diagnostics child and its file write.
    const selectedAt = new Date().toISOString()
    if (unreadable) json(response, 503, { error: error.code, message: error.reason, path: error.path, reason: error.reason })
    else json(response, error.status, { error: error.code, message: localizeUpdateText(error.publicMessage ?? (Object.hasOwn(PUBLIC_MESSAGES, error.code) ? PUBLIC_MESSAGES[error.code] : error.message), request.headers?.['accept-language']), ...(['AUTH_RESPONSE_NOT_ISSUED', 'AUTH_RESPONSE_UNCONFIRMED', 'HARNESS_AUTH_RESPONSE_UNCONFIRMED', 'SETUP_AUTH_RESPONSE_UNCONFIRMED'].includes(error.code) ? { effect: error.effect ?? 'unknown' } : {}) })
    if (error.status === 503 && error.code !== 'BOT_UPDATE_HOLD' && diagnostics && !undelivered && !swapWindow) {
      try {
        const fork = readForkUnavailableDiagnostic(request)
        await diagnostics.record({ code: 'SERVER_HTTP_503', module: 'server', diagnostic_log: JSON.stringify({
          schema: 'bellteam.http-unavailable.v1',
          error_code: safeCode.test(error.code) ? error.code : 'unknown',
          http_method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(request.method) ? request.method : 'unknown',
          request_route: httpRouteType(request.url),
          request_started_at_ms: Number.isSafeInteger(context.startedAt) && context.startedAt >= 0 ? context.startedAt : null,
          response_selected_at: selectedAt,
          http_stage: httpStages.has(context.stage) ? context.stage : 'unknown',
          members_denial_reason: 'unknown', members_live_roots: null, members_failure_phase: 'unknown',
          ...(fork && {
            request_id: fork.request_id,
            fork_target_kind: fork.fork_target_kind,
            fork_failure_stage: fork.fork_failure_stage,
            fork_cause_code: fork.fork_cause_code,
          }),
          // Which state file (or updater socket) could not be read and why; fixed server paths and error codes only (t20 f6c057c6).
          ...(unreadable ? { unreadable_path: /^\/[A-Za-z0-9/._-]{1,256}$/u.test(error.path ?? '') ? error.path : 'unknown',
            unreadable_reason: /^[A-Za-z0-9_]{1,64}$/u.test(error.reason ?? '') ? error.reason : 'unknown' } : {}),
        }) })
      } catch { process.stderr.write('BellTeam: HTTP503の診断を保存できませんでした\n') }
    }
    return
  }
  // 401cb849: the client closed the connection while its body was still being read; nobody is left to answer and nothing failed here.
  if (error.code === 'ECONNRESET' && error.message === 'aborted') { if (!response.destroyed) response.destroy(); return }
  if (error instanceof SubscriptionAccessError) return json(response, error.status, { error: error.code, message: error.message })
  if (request.url?.startsWith('/api/subscription') && ['INVALID_JSON', 'REQUEST_TOO_LARGE'].includes(error.message))
    return json(response, 400, { error: error.message, message: '購入情報または動作確認のリクエスト形式を確認してください。' })
  if (error.message === 'PUSH_DEVICE_INVALID') return json(response, 400, { error: error.message })
  if (['PUSH_NOT_CONFIGURED', 'PUSH_ENVIRONMENT_UNAVAILABLE'].includes(error.message))
    return json(response, 503, { error: error.message })
  if (request.url?.startsWith('/api/secret-requests')) {
    const statuses = {
      SECRET_REQUEST_NOT_FOUND: 404, SECRET_REQUEST_CLOSED: 409, SECRET_REQUEST_PENDING: 409,
      SECRET_REQUEST_INVALID: 400, SECRET_VALUE_INVALID: 400, SECRET_ROOM_INVALID: 400,
      BOT_NOT_FOUND: 404, INVALID_JSON: 400, REQUEST_TOO_LARGE: 400,
      // use_secret: the Bot needs to know why its own command did not finish.
      SECRET_USE_COMMAND_INVALID: 400, COMMAND_INVALID: 400, SECRET_USE_UNAVAILABLE: 503, TERMINAL_NOT_REGISTERED: 409, TERMINAL_OS_UNSUPPORTED: 409, TERMINAL_UNAVAILABLE: 503, TERMINAL_TIMEOUT: 504, OUTPUT_TOO_LARGE: 413, SECRET_SOURCE_UNAVAILABLE: 503, SEAT_BUFFER_EXCEEDED: 413, ABORT_ERR: 504, SEAT_PROCESS_START_FAILED: 502,
    }
    if (Object.hasOwn(statuses, error.message)) return json(response, statuses[error.message], { error: error.message })
    // この入口のエラーは、入力値を含み得る例外本文・スタックを記録しない。
    process.stderr.write('BellTeam: 秘密情報の登録処理に失敗しました\n')
    try {
      await diagnostics?.record({ code: 'SERVER_SECRET_FAILED', module: 'secrets', diagnostic_log: '秘密情報の登録処理に失敗。入力値・例外本文は記録しません。' })
    } catch {
      process.stderr.write('BellTeam: 秘密情報処理の診断を保存できませんでした\n')
    }
    return json(response, 500, { error: 'SECRET_OPERATION_FAILED' })
  }
  if (error.code === 'BOT_SESSION_UNCONFIRMED') return json(response, 503, { error: error.code, message: error.publicMessage })
  if (error instanceof ModelCatalogError) return json(response, error.code === 'MODEL_HARNESS_INVALID' ? 400 : 503, { error: error.code, message: error.message })
  if (error.message === 'INVALID_JSON') return json(response, 400, { error: 'INVALID_JSON' })
  if (error.message === 'DIAGNOSTIC_INVALID' || error.message === 'REQUEST_TOO_LARGE') return json(response, 400, { error: error.message })
  if (error.message === 'IMAGE_ASSET_NOT_FOUND') return json(response, 404, { error: error.message })
  if (error.message === 'CHARACTER_SHEET_NOT_FOUND') return json(response, 404, { error: error.message })
  if (error.message === 'CHARACTER_SHEET_INVALID') return json(response, 400, { error: error.message })
  if (/^IMAGE_/u.test(error.message)) return json(response, 400, { error: error.message })
  if (/^(?:BOT|ROOM|SCHEDULE|QUEUE|OWNER_QUESTION)_(?:NOT_FOUND)/u.test(error.message)) return json(response, 404, { error: error.message })
  if (error.message === 'OWNER_QUESTION_CLOSED') return json(response, 409, { error: error.message })
  if (/^OWNER_QUESTION_/u.test(error.message)) return json(response, 400, { error: error.message })
  if (/^BOT_DUPLICATE/u.test(error.message)) return json(response, 409, { error: error.message })
  if (Object.hasOwn(FAST_MODE_MESSAGES, error.message))
    return json(response, 400, { error: error.message, message: `${FAST_MODE_MESSAGES[error.message]}${typeof error.detail === 'string' ? ` 理由：${error.detail}` : ''}` })
  if (/^(?:BOT|ROOM|SCHEDULE|MEMORY|KNOWLEDGE|SEARCH|OWNER)_/u.test(error.message)) return json(response, 400, { error: error.message })
  // fetchの失敗はスタックを持たない。どの要求が何で失敗したかを後から引けるよう、要求と原因の符号も残す（問い合わせ文字列は残さない）。
  const cause = error.cause?.code ?? error.cause?.message
  const roster = context.roster
  process.stderr.write(`BellTeam HTTP error: ${request.method} ${String(request.url).split('?')[0]}${roster ? ` request_id=${roster.requestId}` : ''}${cause ? ` cause=${cause}` : ''}: ${error.stack ?? error.message}\n`)
  if (diagnostics && request.url !== '/api/diagnostics') {
    try {
      const frames = String(error.stack ?? '').split('\n').slice(1)
        .filter(line => /^\s*at\s/u.test(line)).slice(0, 20)
        .map(line => line.replaceAll(process.cwd(), '<app>'))
      const report = await diagnostics.record({
        code: 'SERVER_HTTP_500', module: 'server',
        diagnostic_log: `${error.constructor.name}\n${frames.join('\n')}\n${diagnosticRequestContext(request, frames, error, roster && { ...roster, stage: context.stage, startedAt: context.startedAt })}`,
      })
      if (report) {
        if (roster) response.setHeader('X-BellTeam-Request-Id', roster.requestId)
        response.setHeader('X-BellTeam-Diagnostic-Fingerprint', report.fingerprint)
        response.setHeader('X-BellTeam-Diagnostic-Occurrence-Count', String(report.occurrence_count))
        response.setHeader('X-BellTeam-Diagnostic-Received-At', report.diagnostic_log_received_at)
      }
    }
    catch (reportError) { process.stderr.write(`BellTeam diagnostics error: ${reportError.stack ?? reportError.message}\n`) }
  }
  // 利用者へ理由を伝えられる失敗（Botを起動できなかった時など）は、その文も返す。記録と状態は他の500と同じ。
  const execution = returnedExecutionError(error.executionError) ?? returnedExecutionError(error)
  if (execution) return json(response, 500, {
    error: execution.code, effect: execution.effect, follow_up: execution.follow_up,
    message: execution.effect === 'possible'
      ? '入力が届いたか確認できません。同じ内容を再送せず、配送履歴と受信側の状態を確認してください。'
      : '今回の入力は送信されていません。原因を確認し、同じ内容を自動再送しないでください。',
  })
  return json(response, 500, { error: 'INTERNAL_ERROR', ...(typeof error.publicMessage === 'string' ? { message: error.publicMessage } : {}) })
}
