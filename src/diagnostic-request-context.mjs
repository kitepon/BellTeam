import { mcpDisconnectContext, mcpRequestContext } from './mcp-request-context.mjs'
import { diagnosticFailureDetails } from './diagnostic-failure-details.mjs'
import { returnedExecutionError } from './execution-error.mjs'
import { authenticationPreflightFailure } from './agent-launch-error.mjs'
import { returnedMcpError } from './returned-mcp-error.mjs'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'

const commit = /^[a-f0-9]{40}$/u
const digest = /^[a-f0-9]{64}$/u
const httpStages = new Set(['url', 'authorize', 'members_authorization', 'seat_mcp', 'control', 'members_refresh', 'feature', 'static'])

function runningIdentity(snapshot) {
  if (snapshot?.available !== true) return 'unknown'
  if (digest.test(snapshot.currentVersionId ?? '')) return `release:${snapshot.currentVersionId}`
  if (snapshot.currentVersionId === null && commit.test(snapshot.builtinSourceCommit ?? ''))
    return `builtin:${snapshot.builtinSourceCommit}`
  return 'unknown'
}

// 要求の意味とHTTP処理で観測した失敗。本人の操作や配送結果は推定しない。
export function diagnosticRequestContext({ method, url }, frames = [], error = null, roster = null) {
  // 既に返された型付きreceiptの観測値だけを残す。本文から受付/未送信を推測しない。
  // 既存の集約キーは変えず、古いunknown報告を書き換えない。
  const execution = returnedExecutionError(error?.executionError) ?? returnedExecutionError(error)
  const preflight = authenticationPreflightFailure(error?.agentLaunchError)
  const mcpError = returnedMcpError(error)
  const mcpRequest = mcpRequestContext(error)
  const mcpDisconnect = mcpDisconnectContext(error)
  const requestMethod = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method) ? method : 'unknown'
  const path = typeof url === 'string' ? url.split(/[?#]/u, 1)[0] : ''
  let operation = 'unknown'
  let route = '/api/other'
  let expected = 'unknown'
  // 入口の型だけを残す。query、本文、対象ID、任意名は含めない。
  const messages = /^\/api\/(bots|rooms)\/[a-z0-9-]+\/messages$/u.exec(path)
  if (messages && ['GET', 'POST'].includes(requestMethod)) {
    route = `/api/${messages[1]}/:id/messages`
    operation = requestMethod === 'POST' ? 'message_send' : 'conversation_read'
    expected = requestMethod === 'POST' ? 'message_acceptance_response' : 'conversation_data_response'
  } else if (requestMethod === 'POST' && path === '/api/deliveries/direct') {
    route = path
    operation = 'message_send'
    expected = 'message_acceptance_response'
  } else if (path === '/api/bots' && requestMethod === 'GET') {
    route = '/api/bots'
    operation = 'member_list_read'
    expected = 'bot_list_response'
  } else if (path === '/api/models' && requestMethod === 'GET') {
    route = '/api/models'
    operation = 'model_catalog_read'
    expected = 'model_catalog_response'
  } else if ((path === '/api/schedules' || /^\/api\/(bots|rooms)\/[a-z0-9-]+\/schedules$/u.test(path)) && requestMethod === 'GET') {
    route = path === '/api/schedules' ? path : `/api/${path.split('/')[2]}/:id/schedules`
    operation = 'schedule_read'
    expected = 'schedule_data_response'
  } else if (/^\/api\/message-images\/[a-z0-9-]+\/[a-z0-9-]+\.(?:png|jpg|webp|gif)$/u.test(path) && requestMethod === 'GET') {
    route = '/api/message-images/:id/:id'
    expected = 'successful_response'
  } else if (/^\/api\/harness-auth\/[a-z]+$/u.test(path) && requestMethod === 'GET') {
    route = '/api/harness-auth/:id'
    expected = 'successful_response'
  } else if (path === '/api/subscription' && requestMethod === 'GET') {
    route = path
    operation = 'subscription_status_read'
    expected = 'subscription_status_response'
  } else if (path === '/api/events' && requestMethod === 'GET') {
    route = path
    operation = 'event_stream_connect'
    expected = 'sse_stream_response'
  } else if (path === '/api/session' && requestMethod === 'GET') {
    route = path
    operation = 'session_check'
    expected = 'session_status_response'
  } else if (/^\/api\/settings(?:\/[a-z0-9-]+)?$/u.test(path) && requestMethod === 'GET') {
    route = path === '/api/settings' ? path : '/api/settings/:id'
    operation = 'settings_read'
    expected = 'settings_response'
  }
  const stage = frames.some(frame => /\bat (?:async )?AitermClient\.connect\b/u.test(frame)) ? 'mcp_connect'
    : frames.some(frame => /\bat (?:async )?AitermClient\.call\b/u.test(frame)) ? 'mcp_call'
      : frames.some(frame => /\bat (?:async )?AitermTransport\.dispatch\b/u.test(frame)) ? 'dispatch' : 'unknown'
  return [
    'context_source=server_request_handler',
    'scope=server_request',
    `operation=${operation}`,
    'trigger=unknown',
    `request_method=${requestMethod}`,
    `request_route=${route}`,
    `expected_result=${expected}`,
    'expectation_basis=code_contract',
    'actual_result=http_500_response_selected',
    'result_basis=server_observation',
    'http_status=500',
    `failure_stage=${stage}`,
    ...Object.entries(diagnosticFailureDetails(error)).map(([key, value]) => `${key}=${value}`),
    ...(roster && operation === 'member_list_read' ? [
      `request_id=${roster.requestId}`,
      `request_started_at_ms=${roster.startedAt}`,
      `http_stage=${httpStages.has(roster.stage) ? roster.stage : 'unknown'}`,
      `body_source_commit=${commit.test(roster.runtime?.bodySourceCommit ?? '') ? roster.runtime.bodySourceCommit : 'unknown'}`,
      `execution_identity=${runningIdentity(roster.runtime?.execution)}`,
      `members_identity=${runningIdentity(roster.runtime?.members)}`,
      ...(error instanceof McpError && error.code === ErrorCode.ConnectionClosed ? ['mcp_connection_error=MCP_CONNECTION_CLOSED'] : []),
    ] : []),
    ...(mcpError ? [`mcp_error=${JSON.stringify(mcpError)}`] : []),
    ...(mcpRequest ? [`mcp_request=${JSON.stringify(mcpRequest)}`] : []),
    ...(mcpDisconnect ? [`mcp_disconnect=${JSON.stringify(mcpDisconnect)}`] : []),
    ...(preflight ? [
      `native_launch_phase=${preflight.phase}`,
      `native_launch_effect=${preflight.effect}`,
      'native_session_created=false',
    ] : []),
    ...(execution ? [
      `execution_code=${execution.code}`,
      `execution_effect=${execution.effect}`,
      `execution_follow_up=${execution.follow_up}`,
    ] : []),
    'cause_status=unconfirmed',
    'app_handling=error_response_selected',
    'handling_basis=code_classification',
    'screen_observation=not_observed',
    'response_delivery=unknown',
    'delivery_outcome=unknown',
  ].join('\n')
}
