// Only canonical tools used by BellTeam cross the diagnostics boundary.
const tools = new Set(['pty_list', 'pty_read', 'pty_observe', 'pty_send', 'pty_close',
  'agent_launch', 'claude_agent', 'agent_models', 'agent_configure', 'agent_goal',
  'agent_auth', 'agent_stop', 'agent_execution', 'agent_execution_roots'])
const contexts = new WeakMap()

function validate(value) {
  if (!value || typeof value !== 'object') return null
  const { phase, tool } = value
  if (!tools.has(tool)) return null
  if (phase === 'connect' && Reflect.ownKeys(value).sort().join(',') === 'phase,tool')
    return { phase, tool }
  if (phase === 'call' && value.outcome === 'unknown'
    && Reflect.ownKeys(value).sort().join(',') === 'outcome,phase,tool')
    return { phase, tool, outcome: 'unknown' }
  return null
}

const disconnects = new WeakMap()

// Why the aiterm-mcp child closed: exit code, signal and who closed it. No stderr, args or message text.
export function captureMcpDisconnect(error, { exit_code, signal, initiator }) {
  const value = { exit_code: Number.isInteger(exit_code) ? exit_code : null,
    signal: /^SIG[A-Z0-9]{1,12}$/u.test(signal ?? '') ? signal : null, initiator: initiator === 'self' ? 'self' : 'child' }
  if (error && ['object', 'function'].includes(typeof error)) disconnects.set(error, value)
  return error
}

export const mcpDisconnectContext = error => (error && typeof error === 'object' ? disconnects.get(error) : null) ?? null

export function mcpRequestContext(error) {
  try { return validate(contexts.get(error) ?? error?.mcp_request) } catch { return null }
}

// The words may already be in the CLI: Aiterm or the RPC could not tell. Only a lost pty_send answer counts:
// it alone carries the message on the delivery path, so a lost pty_close / pty_observe / prompt-free launch typed nothing.
export const sendOutcomeUnknown = error => error?.effect === 'possible' || error?.executionError?.effect === 'possible'
  || error?.code === 'BOT_SEND_OUTCOME_UNKNOWN' || (context => context?.outcome === 'unknown' && context.tool === 'pty_send')(mcpRequestContext(error))

// Returns the error to throw. SDK 1.32.2 Client._onclose rejects every pending request with ONE McpError, so a second
// capture on the same object would rewrite the first call's provenance (a pty_list read as pty_send). Such a shared
// error is thrown as a per-call view of itself (same message, code, stack, instanceof); the first call keeps the original.
export function captureMcpRequest(error, phase, tool) {
  const value = validate({ phase, tool, ...(phase === 'call' ? { outcome: 'unknown' } : {}) })
  if (!value || !error || !['object', 'function'].includes(typeof error)) return error
  const own = contexts.has(error) ? Object.create(error) : error
  // Frozen SDK errors must retain provenance without replacing the original exception.
  contexts.set(own, value)
  try { own.mcp_request = { ...value } } catch {}
  return own
}
