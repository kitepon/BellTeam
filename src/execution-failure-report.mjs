import { constants } from 'node:os'
import { isProcessCode, isWaitOutcome, returnedExecutionFailure, returnedExecutionError, returnedWaitFailure } from './execution-error.mjs'
import { diagnosticFailureDetails } from './diagnostic-report-context.mjs'
import { mcpRequestContext } from './mcp-request-context.mjs'
import { returnedMcpError } from './returned-mcp-error.mjs'
import { configurationBinding, configurationRequestFailure } from './configuration-request.mjs'

const configurationCodes = new Set(['CONFIGURATION_INTENT_SAVE_UNCONFIRMED', 'CONFIGURATION_STORAGE_INVALID'])

export function statusExecutionFailure(step, error) {
  return returnedExecutionFailure({
    step, waitOutcome: error?.waitOutcome, waitFailureCode: error?.waitFailureCode,
    errorCode: returnedExecutionError(error?.executionError)?.code ?? error?.code,
    turnCode: typeof error?.message === 'string' ? /^(AITERM_TURN_[A-Z_]{1,40})\b/u.exec(error.message)?.[1] : undefined,
  })
}

export function executionFailureReport(botId, phase, error, context = {}) {
  if (!['configuration', 'delivery_wait', 'seat_watch', 'delivery_completion'].includes(phase)) return null
  if (phase === 'delivery_completion') return completionFailureReport(botId, error, context)
  // BugHub b5159a79: a confirmed stop (Owner stop, restart, delete) that ends a model change is the stop's record, not a configuration failure.
  if (phase === 'configuration' && error?.code === 'BOT_STOPPED') return null
  if (phase !== 'configuration' && (error?.turnCompleted === true || ['timeout', 'running'].includes(error?.waitOutcome))) return null
  // A confirmed stop (Owner stop, explicit restart, member delete) aborted this wait on purpose: not a tracking failure.
  if (phase === 'delivery_wait' && context?.stopped === true) return null
  // a446: our own restart/delete close ended it before its close returned (wait-contract.md).
  // The wait that dies with the seat names no outcome (waitOutcome undefined): the same close.
  if (phase === 'delivery_wait' && context?.seatClosing === true && [undefined, 'closed'].includes(error?.waitOutcome)) return null
  const detail = { schema: 'bellteam.execution-failure.v1',
    botId: typeof botId === 'string' && /^bot-[a-z0-9-]{1,100}$/u.test(botId) ? botId : null, phase }
  const code = returnedExecutionError(error?.executionError)?.code ?? error?.code
  if (isProcessCode(code) || returnedExecutionError(error?.executionError)) detail.errorCode = code
  else if (String(error?.message).startsWith('AITERM_WAIT_INVALID')) detail.errorCode = 'AITERM_WAIT_INVALID'
  if (detail.errorCode === 'AITERM_WAIT_INVALID' && ['seat_command', 'ssh', 'waiter', 'empty'].includes(error?.waitLayer)) detail.waitLayer = error.waitLayer
  if (Object.hasOwn(error ?? {}, 'exitCode') && (error.exitCode === null || Number.isSafeInteger(error.exitCode))) detail.exitCode = error.exitCode
  if (Object.hasOwn(error ?? {}, 'signal') && (error.signal === null || Object.hasOwn(constants.signals, error.signal))) detail.signal = error.signal
  if (Object.hasOwn(error ?? {}, 'waitOutcome')) detail.waitOutcome = isWaitOutcome(error.waitOutcome) ? error.waitOutcome : 'unknown'
  // BugHub 7681ba25: 'unknown' hid which wait failure it was. Our own AITERM_TURN_* message head and the wait envelope's code token say it.
  if (phase === 'delivery_wait') {
    const turn = /^(AITERM_TURN_[A-Z_]{1,40})\b/u.exec(String(error?.message ?? ''))?.[1]
    if (turn) detail.turnCode = turn
    const waitFailure = returnedWaitFailure(error?.waitFailure)
    if (waitFailure) detail.waitFailure = waitFailure
    if (typeof error?.waitFailureCode === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.waitFailureCode)) detail.waitFailureCode = error.waitFailureCode
  }
  if (phase === 'delivery_wait') {
    for (const key of ['jobId', 'groupId']) {
      if (typeof context?.[key] === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(context[key])) detail[key] = context[key]
    }
    for (const key of ['stopRequested', 'stopped', 'waitAborted']) {
      if (typeof context?.[key] === 'boolean') detail[key] = context[key]
    }
  }
  if (phase === 'configuration') {
    detail.failure = diagnosticFailureDetails(error)
    // Any internal code token names the cause (wait-contract.md); free messages stay out.
    const token = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/u.test(value)
    // b5159a79: a code bug (not an input or a peer answer) names only the top src/<file>.mjs:line:col; no message or stack text.
    if (['TypeError', 'ReferenceError', 'RangeError'].includes(detail.failure.error_type)) {
      const site = /\((?:file:\/\/)?[^()\n]*?\/(src\/[A-Za-z0-9_.-]+\.mjs:\d{1,6}:\d{1,6})\)|at (?:file:\/\/)?[^()\s]*?\/(src\/[A-Za-z0-9_.-]+\.mjs:\d{1,6}:\d{1,6})$/mu
        .exec(String(error?.stack ?? '').split('\n').slice(1).join('\n'))
      if (site) detail.failure.site = site[1] ?? site[2]
    }
    if (configurationCodes.has(error?.code) || token(error?.code)) detail.failure.error_code = error.code
    if (configurationCodes.has(error?.cause?.code) || token(error?.cause?.code)) detail.failure.cause_code = error.cause.code
    // a78 picker refusal: Aiterm's code token names why it refused (configuration-requests.md); absent = running-turn refusal.
    if (token(error?.refusal?.code)) detail.failure.refusal = { code: error.refusal.code, relaunch: error.refusal.relaunch === true }
    const configuration = configurationRequestFailure(error)
    if (configuration) {
      try { detail.configuration_request = configurationBinding(configuration.binding) } catch { /* Invalid supplemental data is not diagnostic evidence. */ }
      const preparation = configuration.preparation
      if (preparation?.state === 'not_returned' && ['not_started', 'unknown', 'confirmed'].includes(preparation.publication)
        && Object.keys(preparation).sort().join(',') === 'publication,state') detail.preparation = { ...preparation }
    }
    const request = mcpRequestContext(error)
    if (request) detail.mcp_request = request
    if (error?.aitermResponseReturned === true) {
      detail.responseReturned = true
      // a401 (b5159a79): Aiterm's own symbolic code is the only cause an untyped Aiterm error carries; the text stays out.
      const aiterm = token(error.aitermErrorCode) ? error.aitermErrorCode
        : String(error.message ?? '').match(/^(?:aiterm: )?([A-Z][A-Z0-9_]{2,96}):/u)?.[1]
      if (aiterm) detail.failure.aiterm_error_code = aiterm
    }
    const receipt = error?.agentConfigureResult
    if (receipt?.schema === 'aiterm.agent-configure-error.v1'
      && Object.keys(receipt).sort().join(',') === 'effect,outcome,schema,session_id'
      && typeof receipt.session_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(receipt.session_id)
      && (receipt.outcome === 'not_applied' && receipt.effect === 'not_started'
        || receipt.outcome === 'outcome_unknown' && receipt.effect === 'possible'))
      detail.configureFailure = { outcome: receipt.outcome, effect: receipt.effect }
    const notStarted = ['not_started', 'not_issued'].includes(error?.effect)
      || error?.agentConfigureResult?.outcome === 'not_applied' && error.agentConfigureResult.effect === 'not_started'
    detail.outcome = notStarted ? 'not_applied' : 'outcome_unknown'
    detail.effect = notStarted ? 'not_started' : 'possible'
  }
  return { code: phase === 'configuration' ? 'SERVER_MODEL_CONFIGURATION_FAILED' : 'SERVER_TURN_TRACKING_FAILED',
    module: phase === 'configuration' ? 'bots' : 'queue', diagnostic_log: JSON.stringify(detail) }
}

const SEND_STEPS = new Set(['no_input', 'no_send_button', 'pictures_not_uploaded', 'send_not_submitted'])
// The failed send step a driver put on its error (wait-contract.md), for every report of that failure.
export const failedSendStep = source => SEND_STEPS.has(source?.failedStep) ? { failedStep: source.failedStep } : {}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
// An accepted delivery that failed before its end: which step, and a code token only (wait-contract.md).
function completionFailureReport(botId, error, context) {
  // A deliberate stop (update shutdown, browser hold, Owner stop/pause, restart, delete) ends the turn as stopped: the status records it, not a tracking failure.
  if (error?.code === 'BOT_STOPPED' || error?.code === 'AI_GLOBAL_PAUSED') return null
  // A turn followed to its end (wait-contract.md "Turn-end failure") is not a tracking failure.
  if (error?.turnCompleted === true) return null
  const detail = { schema: 'bellteam.execution-failure.v1',
    botId: typeof botId === 'string' && /^bot-[a-z0-9-]{1,100}$/u.test(botId) ? botId : null, phase: 'delivery_completion',
    step: ['answer', 'delivered', 'turn_end'].includes(context?.step) ? context.step : 'other', ...failedSendStep(error) }
  for (const key of ['jobId', 'groupId']) if (uuid.test(context?.[key] ?? '')) detail[key] = context[key]
  const code = returnedExecutionError(error?.executionError)?.code ?? error?.code
  // Aiterm tool errors arrive as "aiterm: <CODE>: <text>"; only the code token is kept.
  const token = String(error?.message ?? '').match(/^(?:aiterm: )?((?:AITERM_)?[A-Z][A-Z0-9_]{2,96}):/u)?.[1]
    ?? String(error?.message ?? '').match(/^(AITERM_[A-Z0-9_]{1,96})\b/u)?.[1]
  detail.errorCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/u.test(code) ? code : token ?? 'UNKNOWN'
  const request = mcpRequestContext(error)
  if (request) detail.mcp_request = request
  return { code: 'SERVER_TURN_TRACKING_FAILED', module: 'queue', diagnostic_log: JSON.stringify(detail) }
}

export async function reportExecutionFailure(reportError, botId, phase, error, context) {
  try {
    const report = executionFailureReport(botId, phase, error, context)
    if (report) await reportError(report)
  } catch { /* Diagnostic failures must not change the operation or trigger retries. */ }
}

// Goal failures (BugHub 56db0203): code tokens and the sanitized Aiterm tool error (captureMcpError drops inputs), never the raw message.
export function goalFailureCause(error) {
  const token = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/u.test(value) ? value : null
  return { code: token(error?.code), aiterm_error_code: token(error?.aitermErrorCode),
    mcp_error: returnedMcpError(error), mcp_request: mcpRequestContext(error) }
}
