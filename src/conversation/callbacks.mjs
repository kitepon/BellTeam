import { isDeepStrictEqual } from 'node:util'
import { deliveryFailureFields, deliveryError, DELIVERY_ERROR_CODES } from '../conversation-writer.mjs'
import { returnedMcpError } from '../returned-mcp-error.mjs'
import { deliveryTracking } from '../delivery-tracking.mjs'

export const CONVERSATION_CALLBACK_METHODS = Object.freeze([
  'delivery.status', 'delivery.words', 'delivery.answer', 'delivery.summary', 'user.complete', 'turn.end',
])
const statuses = new Set(['running', 'delivered', 'failed', 'stopped'])
const errorCodes = new Set(['BOT_STOPPED', 'AI_GLOBAL_PAUSED', 'CONVERSATION_CALLBACK_FAILED', ...DELIVERY_ERROR_CODES])
// A fork failure's reason crosses only as a code-like token (fork-inquiry B7); free text stays in the parent.
const forkCodes = new Set(['FORK_FAILED', 'FORK_UNAVAILABLE'])
const reasonToken = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/u.test(value)
const fail = () => { throw Object.assign(new Error('CONVERSATION_CALLBACK_INVALID'), { code: 'CONVERSATION_CALLBACK_INVALID' }) }
const string = value => { if (typeof value !== 'string') fail() }
function object(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => ![...required, ...optional].includes(key))
    || required.some(key => !Object.hasOwn(value, key))) fail()
}
export function normalizeConversationCallbackError(error) {
  if (error == null) return null
  return { code: errorCodes.has(error.code) ? error.code : 'CONVERSATION_CALLBACK_FAILED',
    ...(Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? { status: error.status } : {}),
    ...(['not_accepted', 'unknown'].includes(error.outcome) ? { outcome: error.outcome } : {}),
    ...(forkCodes.has(error.code) && reasonToken(error.reason) ? { reason: error.reason } : {}),
    ...deliveryFailureFields(error) }
}

export function conversationCallbackFailureFields(error) {
  if (error == null) return {}
  object(error, ['code'], ['status', 'outcome', 'mcp_error', 'native_launch', 'delivery_error', 'reason'])
  if (!errorCodes.has(error.code)) fail()
  if (Object.hasOwn(error, 'reason') && (!forkCodes.has(error.code) || !reasonToken(error.reason))) fail()
  if (Object.hasOwn(error, 'status') && (!Number.isInteger(error.status) || error.status < 400 || error.status > 599)) fail()
  if (Object.hasOwn(error, 'outcome') && !['not_accepted', 'unknown'].includes(error.outcome)) fail()
  const mcp = returnedMcpError(error)
  const failure = deliveryError('failed', error.delivery_error)
  if (Object.hasOwn(error, 'delivery_error') && (!failure || !isDeepStrictEqual(failure, error.delivery_error))) fail()
  if (Object.hasOwn(error, 'mcp_error') && (!mcp || !isDeepStrictEqual(mcp, error.mcp_error))) fail()
  // a366: no writer produces native_launch any more; an older execution part or a stored delivery record may still carry one (a plain object), which is accepted and dropped.
  if (Object.hasOwn(error, 'native_launch') && (!error.native_launch || typeof error.native_launch !== 'object' || Array.isArray(error.native_launch))) fail()
  return { ...deliveryFailureFields(error) }
}

export function validateConversationCallback(method, params) {
  if (method === 'delivery.status') {
    object(params, ['delivery'], ['error', 'tracking', 'steered'])
    if (!statuses.has(params.delivery)) fail()
    if (Object.hasOwn(params, 'steered') && (params.steered !== true || params.delivery !== 'delivered')) fail()
    conversationCallbackFailureFields(params.error)
    if (params.tracking != null && !isDeepStrictEqual(deliveryTracking(params.delivery, params.tracking), params.tracking)) fail()
  } else if (method === 'delivery.words') {
    object(params, ['words'])
    if (!Array.isArray(params.words)) fail()
    for (const word of params.words) {
      object(word, ['text'], ['kind', 'at', 'code']); string(word.text)
      if (Object.hasOwn(word, 'kind')) string(word.kind)
      if (Object.hasOwn(word, 'at')) string(word.at)
      if (Object.hasOwn(word, 'code')) string(word.code)
    }
  } else if (method === 'delivery.answer') {
    object(params, ['text']); string(params.text)
  } else if (method === 'delivery.summary') {
    // The request summary (execution current-work.md "Request summary"): one line of 1..200 characters.
    object(params, ['text']); string(params.text)
    if (!params.text || [...params.text].length > 200 || /[\r\n]/u.test(params.text)) fail()
  } else if (method === 'user.complete') {
    object(params, ['reply'], ['stream'])
    if (Object.hasOwn(params, 'stream') && params.stream !== true) fail()
    if (typeof params.reply !== 'string') {
      object(params.reply, ['delivery'])
      if (params.reply.delivery !== 'steered') fail()
    }
  } else if (method === 'turn.end') {
    object(params, ['startedAt', 'endedAt'])
    for (const at of [params.startedAt, params.endedAt]) {
      string(at)
      if (!Number.isFinite(Date.parse(at))) fail()
    }
  } else fail()
}

export function normalizeConversationCallback(method, params) {
  const normalized = method === 'delivery.status'
    ? { delivery: params.delivery, error: normalizeConversationCallbackError(params.error),
      tracking: deliveryTracking(params.delivery, params.tracking), ...(params.steered === true ? { steered: true } : {}) }
    : method === 'delivery.words'
      ? { words: params.words.map(word => ({ text: word.text,
        ...(typeof word.kind === 'string' ? { kind: word.kind } : {}),
        ...(typeof word.at === 'string' ? { at: word.at } : {}),
        ...(typeof word.code === 'string' ? { code: word.code } : {}) })) }
      : method === 'delivery.answer' || method === 'delivery.summary' ? { text: params.text }
        : method === 'user.complete' ? { reply: typeof params.reply === 'string' ? params.reply : { delivery: params.reply?.delivery }, ...(params.stream === true ? { stream: true } : {}) }
          : method === 'turn.end' ? { startedAt: params.startedAt, endedAt: params.endedAt } : fail()
  validateConversationCallback(method, normalized)
  return normalized
}

export function validateConversationCallbackResult(method, result) {
  if (method !== 'display.words' && !CONVERSATION_CALLBACK_METHODS.includes(method)) fail()
  object(result, ['applied'])
  if (result.applied !== true) fail()
}
