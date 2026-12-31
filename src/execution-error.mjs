import { constants } from 'node:os'

export const ERROR_META = 'aiterm/execution_error'
const codes = new Set(['INVALID', 'NOT_FOUND', 'CONFLICT', 'STOPPING', 'STALE_GENERATION', 'UNCONFIRMED', 'BUSY', 'STATE_UNAVAILABLE', 'UNSUPPORTED'].map(value => `EXECUTION_${value}`))
export const isExecutionErrorCode = code => codes.has(code)

export function returnedExecutionError(value) {
  return value?.schema === 'aiterm.execution-error.v1' && isExecutionErrorCode(value.code)
    && ['not_started', 'possible'].includes(value.effect) && ['none', 'status_only'].includes(value.follow_up)
    ? { schema: value.schema, code: value.code, effect: value.effect, follow_up: value.follow_up } : null
}

const processCodes = new Set(['ABORT_ERR', 'SEAT_PROCESS_FAILED', 'SEAT_PROCESS_START_FAILED',
  'SEAT_BUFFER_EXCEEDED', 'SEAT_INPUT_FAILED', 'AITERM_WAIT_INVALID', 'AITERM_FAST_UNAVAILABLE'])
const waitOutcomes = new Set(['done', 'running', 'timeout', 'closed', 'error', 'rate_limited', 'not_taken', 'unsettled'])

export const isProcessCode = code => typeof code === 'string' && (processCodes.has(code) || Object.hasOwn(constants.errno, code))
export const isWaitOutcome = outcome => waitOutcomes.has(outcome)

const turnCodes = new Set([...waitOutcomes, 'undefined', 'cli_exited'].map(value => 'AITERM_TURN_' + value.toUpperCase()))

const waitFailureKinds = new Set(['process_probe', 'tmux', 'metadata', 'stale_generation', 'input_invalid', 'input_changed', 'other'])

// Kind and code are judged apart, so a code we do not know yet never costs the record its kind.
export function returnedWaitFailure(value) {
  if (!waitFailureKinds.has(value?.kind)) return null
  const { kind, code } = value
  return { kind, code: code === null || (typeof code === 'string' && /^(?:E[A-Z0-9_]{2,63}|UNKNOWN|timeout|output_limit)$/u.test(code)) ? code : 'UNKNOWN' }
}

export function returnedExecutionFailure(value) {
  if (!['wait', 'running', 'answer', 'delivered', 'turn_end', 'completion'].includes(value?.step)) return null
  const detail = { step: value.step }
  if (isProcessCode(value.errorCode) || isExecutionErrorCode(value.errorCode)) detail.errorCode = value.errorCode
  if (value.step === 'wait') {
    if (isWaitOutcome(value.waitOutcome)) detail.waitOutcome = value.waitOutcome
    if (turnCodes.has(value.turnCode)) detail.turnCode = value.turnCode
    if (value.waitFailureCode === 'AITERM_WAIT_FAILED') detail.waitFailureCode = value.waitFailureCode
  }
  return detail
}
