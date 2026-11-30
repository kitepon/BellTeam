// Nativeが起動前に返した認証拒否だけを保持する。状態本文や資格は扱わない。
export const authenticationPreflightCodes = [
  'CLAUDE_AUTH_NOT_AUTHENTICATED',
  'CLAUDE_AUTH_STATUS_UNCONFIRMED',
  'CLAUDE_AUTH_STATUS_TIMEOUT',
]

// Machine and terminal variants share vendor contracts. Keep the original value when routing a launch or stream.
const MACHINE_HARNESSES = new Map([
  ['claude-machine', 'claude-code'],
  ['codex-machine', 'codex-cli'],
  ['antigravity-machine', 'antigravity-machine'],
  ['cursor-machine', 'cursor-cli'],
  ['grok-machine', 'grok-cli'],
])
export const isMachineHarness = harness => MACHINE_HARNESSES.has(harness)
export const baseHarness = harness => MACHINE_HARNESSES.get(harness) ?? harness

export function authenticationPreflightFailure(value) {
  if (value?.schema !== 'aiterm.agent-launch-error.v1' || baseHarness(value.harness) !== 'claude-code'
    || !authenticationPreflightCodes.includes(value.code) || value.phase !== 'authentication_preflight'
    || value.effect !== 'not_issued' || value.session_created !== false) return null
  return { schema: value.schema, harness: value.harness, code: value.code,
    phase: value.phase, effect: value.effect, session_created: false }
}

// Aiterm >= 0.70.5 R19: a refused call's leading symbolic code (reason only, never the effect), so callers need not parse text.
export const ERROR_CODE_META = 'aiterm/error_code'
export function errorCode(value) {
  return value?.schema === 'aiterm.error-code.v1' && typeof value.code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/u.test(value.code) ? value.code : null
}

// Aiterm >= 0.70.0 (c493df6, Elegg): a launch refused before any seat exists carries this in result._meta (in _meta because
// the SDK validates structuredContent even on isError). Codes that may have started get none, so its shape is the proof.
export const LAUNCH_ERROR_META = 'aiterm/launch_error'
export function launchRefusal(value) {
  if (value?.schema !== 'aiterm.agent-launch-error.v1' || typeof value.harness !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/u.test(value.harness)
    || typeof value.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/u.test(value.code)
    || !['terminal', 'native_create', 'authentication_preflight', 'input'].includes(value.phase) || !['not_started', 'not_issued'].includes(value.effect)
    || value.session_created !== false || typeof value.action !== 'string' || !value.action.trim() || value.action.length > 500
    || /[\u0000-\u001f\u007f]/u.test(value.action)) return null
  return { schema: value.schema, harness: value.harness, code: value.code, phase: value.phase, effect: value.effect,
    session_created: false, action: value.action.trim() }
}

// Aiterm >= 0.70.116: the masked last screen lines of a seat that stopped at startup (AGENT_STARTUP_BLOCKED). Log text only, never stored or acted on.
export function startupScreenExcerpt(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/gu, '').slice(0, 3000).trim() || null : null
}

export function resumeUnavailable(value, sessionId) {
  return typeof sessionId === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(sessionId) && value
    && Object.keys(value).sort().join(',') === 'code,effect,input,outcome,schema,session_id'
    && value.schema === 'aiterm.agent-resume-unavailable.v1' && value.code === 'AGENT_RESUME_UNAVAILABLE'
    && value.session_id === sessionId && value.outcome === 'unavailable' && value.effect === 'not_started' && value.input === 'not_sent'
    ? { ...value } : null
}

// Aiterm's native_reason symbols (tmux-runtime nativeTargetUnavailable 0.70.58, refusal classes 0.70.59).
// shortcut: a symbol Aiterm adds later reads as null, add it here when one appears.
const NATIVE_REASONS = new Set(['enclosing_target_differs', 'native_condition_refused', 'nested_creation', 'new_session_not_admitted',
  'receipt_name_differs', 'receipt_not_expected', 'send_target_differs', 'native_pane_gone', 'native_identity_changed',
  'native_pane_exited', 'native_creation_marker_changed', 'native_condition_unevaluated'])

// delivery-details.md (kiro-launch-fail-rapi): only Aiterm's closed tokens leave a refusal Aiterm answered; its text may hold private values.
export function aitermFailureCause(error) {
  const returned = error?.aitermResponseReturned === true
  const text = returned ? String(error?.message ?? '') : ''
  const cause = error?.aitermErrorCode ?? /^(?:aiterm: )?([A-Z][A-Z0-9_]{2,63}):/u.exec(text)?.[1] ?? null
  const reason = /\bnative_reason=([a-z_]{1,64})\b/u.exec(text)?.[1]
  return { cause, native_reason: NATIVE_REASONS.has(reason) ? reason : null }
}

export function anisLaunchScope(value) {
  const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
  return value?.botId === 'bot-0d7da1c1' && value.terminalId === 'fox-windows'
    && typeof value.deliveryId === 'string' && id.test(value.deliveryId)
    && typeof value.attemptId === 'string' && id.test(value.attemptId)
}

export function projectAnisLaunch(scope, args, result, executionError) {
  const select = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : null
  const session = select(args.session_name, /^bot-0d7da1c1(?:-[a-z0-9-]{1,49})?$/u)
  const route = args.remote ? 'remote' : args.terminal ? 'terminal' : null
  if (!anisLaunchScope(scope) || !session || !route) return null
  const harness = select(args.harness, /^(?:claude-(?:code|machine)|(?:codex|cursor|grok|antigravity)-(?:cli|machine))$/u)
  const value = result?.structuredContent?.schema === 'aiterm.agent-launch-result.v1' ? result.structuredContent : null
  const refusal = launchRefusal(result?._meta?.[LAUNCH_ERROR_META]) ?? authenticationPreflightFailure(result?.structuredContent)
  const resume = args.require_existing_resume === true ? resumeUnavailable(result?._meta?.['aiterm/resume_unavailable'], session) : null
  const code = refusal?.code ?? resume?.code ?? executionError?.code ?? errorCode(result?._meta?.[ERROR_CODE_META])
  const note = result?.content?.at(-1)
  // The relay appends this note. Keep only its version token, never its address or arbitrary error text.
  const receiverVersion = note?.type === 'text' && typeof note.text === 'string'
    ? /^remote=[^\r\n]{1,512} remote_aiterm=(\d{1,5}\.\d{1,5}\.\d{1,5}(?:[-+][a-zA-Z0-9.]{1,32})?)$/u.exec(note.text)?.[1] ?? null : null
  const revision = /^(?:\d{1,18}|[a-f0-9]{32,128})(?::(?:\d{1,18}|[a-f0-9]{32,128}))?$/u
  const numericOrText = value => select(Number.isSafeInteger(value) ? String(value) : value, revision)
  const excerpt = startupScreenExcerpt(result?._meta?.[LAUNCH_ERROR_META]?.schema === 'aiterm.agent-launch-error.v1'
    ? result._meta[LAUNCH_ERROR_META].startup_screen_excerpt : null)
  return {
    schema: 'bellteam.anis-launch-observation.v1', at: new Date().toISOString(),
    botId: scope.botId, deliveryId: scope.deliveryId, attemptId: scope.attemptId, terminalId: scope.terminalId,
    session, route, harness, mode: harness ? isMachineHarness(harness) ? 'machine' : 'cli' : null,
    routeRevision: route === 'remote' ? numericOrText(scope.routeRevision) : null,
    trustRevision: numericOrText(args.terminal?.trustRevision),
    credentialRevision: numericOrText(args.terminal?.credential?.revision ?? args.terminal?.credentialRevision),
    requireExistingResume: args.require_existing_resume === true, initialPromptPresent: typeof args.prompt === 'string' && args.prompt.length > 0,
    returned: Boolean(result), isError: result ? result.isError === true : null, receiverVersion,
    returnedSession: select(value?.session_id ?? resume?.session_id, /^[A-Za-z0-9_-]{1,64}$/u),
    launchId: select(value?.launch_id, /^[a-f0-9]{32}$/u),
    startup: select(value?.startup?.status, /^(?:ready|not_checked|blocked)$/u),
    startupReason: select(value?.startup?.reason, /^[a-z][a-z0-9_]{0,63}$/u),
    initialPrompt: select(value?.initial_prompt?.status, /^(?:not_requested|not_sent|submitted_unconfirmed|started)$/u),
    code, phase: refusal?.phase ?? null, effect: refusal?.effect ?? resume?.effect ?? executionError?.effect ?? null,
    ...(excerpt ? { startupScreenExcerpt: excerpt } : {}),
  }
}
