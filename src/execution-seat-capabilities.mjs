// Pure read-only seat capabilities normalizer for execution observation (cm-t3-capabilities-kiro).
// Contract and field definitions: docs/architecture/modules/execution/seat-capabilities.md.
// No I/O, no MCP calls, no HTTP assembly, no timeline projection, no action dispatch.

export const SEAT_CAPABILITIES_SCHEMA = 'bellteam.seat-capabilities.v1'
export const OBSERVE_RESULT_SCHEMA = 'aiterm.pty-observe-result.v1'

export const CAPABILITY_STATUS = Object.freeze({
  SUPPORTED: 'supported',
  UNSUPPORTED: 'unsupported',
  UNAVAILABLE: 'unavailable',
})

export const RELEASED_HARNESSES = Object.freeze([
  'claude-code',
  'claude-machine',
  'codex-cli',
  'codex-machine',
  'grok-cli',
  'cursor-cli',
  'antigravity-cli',
])

const RELEASED_HARNESS_SET = new Set(RELEASED_HARNESSES)

const OBSERVED_STATES = new Set([
  'busy',
  'idle',
  'blocked',
  'dead',
  'missing',
  'unknown',
  'hibernated',
])

export const PUBLISHED_OPERATIONS = Object.freeze([
  'stream_read',
  'stream_answer',
  'approval_inspect_respond',
])

export const UNPUBLISHED_OPERATIONS = Object.freeze([
  'mode_selection',
  'inspection',
  'compact',
  'review',
  'mcp_controls',
  'revert',
])

export const ALL_OPERATIONS = Object.freeze([
  ...PUBLISHED_OPERATIONS,
  ...UNPUBLISHED_OPERATIONS,
])

const MACHINE_STREAM_HARNESSES = new Set(['claude-machine', 'codex-machine'])

const APPROVAL_TOOL_BY_HARNESS = Object.freeze({
  'claude-code': 'claude_approval',
  'claude-machine': 'claude_approval',
  'codex-cli': 'agent_approval',
  'codex-machine': 'agent_approval',
})

const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = value => typeof value === 'string' && value.length > 0

function schemaHasType(prop, expected) {
  if (!isRecord(prop)) return false
  const allowed = Array.isArray(expected) ? expected : [expected]
  if (typeof prop.type === 'string') return allowed.includes(prop.type)
  if (Array.isArray(prop.type)) return prop.type.some(t => allowed.includes(t))
  if (Array.isArray(prop.anyOf)) return prop.anyOf.some(branch => schemaHasType(branch, allowed))
  return false
}

function schemaHasEnumValues(prop, requiredValues) {
  if (!isRecord(prop)) return false
  if (Array.isArray(prop.enum)) return requiredValues.every(v => prop.enum.includes(v))
  if (Array.isArray(prop.anyOf)) return prop.anyOf.some(branch => schemaHasEnumValues(branch, requiredValues))
  return false
}

function validateSeatEvidence(binding, observe) {
  const sessionId = isNonEmptyString(binding?.session_id) ? binding.session_id : null
  const launchId = isNonEmptyString(binding?.launch_id) ? binding.launch_id : null

  const baseSeat = {
    exists: null,
    state: null,
    pane_alive: null,
    harness_alive: null,
    temporary_availability: 'unknown',
    availability_reason: null,
  }

  if (!sessionId) {
    return {
      ok: false,
      reason: 'binding_session_id_missing',
      session_id: null,
      launch_id: launchId,
      harness: null,
      seat: { ...baseSeat, availability_reason: 'binding_session_id_missing' },
    }
  }
  if (!launchId) {
    return {
      ok: false,
      reason: 'binding_launch_id_missing',
      session_id: sessionId,
      launch_id: null,
      harness: null,
      seat: { ...baseSeat, availability_reason: 'binding_launch_id_missing' },
    }
  }
  if (!isRecord(observe)) {
    return {
      ok: false,
      reason: 'seat_observe_missing',
      session_id: sessionId,
      launch_id: launchId,
      harness: null,
      seat: { ...baseSeat, availability_reason: 'seat_observe_missing' },
    }
  }
  if (observe.schema !== OBSERVE_RESULT_SCHEMA) {
    return {
      ok: false,
      reason: 'seat_observe_schema_invalid',
      session_id: sessionId,
      launch_id: launchId,
      harness: null,
      seat: { ...baseSeat, availability_reason: 'seat_observe_schema_invalid' },
    }
  }
  if (observe.session_id !== sessionId) {
    return {
      ok: false,
      reason: 'seat_observe_session_mismatch',
      session_id: sessionId,
      launch_id: launchId,
      harness: null,
      seat: { ...baseSeat, availability_reason: 'seat_observe_session_mismatch' },
    }
  }
  if (!isNonEmptyString(observe.launch_id) || observe.launch_id !== launchId) {
    return {
      ok: false,
      reason: 'seat_observe_launch_mismatch',
      session_id: sessionId,
      launch_id: launchId,
      harness: null,
      seat: { ...baseSeat, availability_reason: 'seat_observe_launch_mismatch' },
    }
  }
  if (!isNonEmptyString(observe.harness)) {
    return {
      ok: false,
      reason: 'seat_observe_harness_missing',
      session_id: sessionId,
      launch_id: launchId,
      harness: null,
      seat: { ...baseSeat, availability_reason: 'seat_observe_harness_missing' },
    }
  }

  // exists, state, pane_alive, harness_alive describe current seat state and temporary availability only.
  const exists = typeof observe.exists === 'boolean' ? observe.exists : null
  const state = typeof observe.state === 'string' && OBSERVED_STATES.has(observe.state) ? observe.state : null
  const paneAlive = typeof observe.pane_alive === 'boolean' ? observe.pane_alive : null
  const harnessAlive = typeof observe.harness_alive === 'boolean' ? observe.harness_alive : null

  let temporaryAvailability = 'unknown'
  let availabilityReason = null
  if (exists === false || state === 'missing' || state === 'dead') {
    temporaryAvailability = 'temporarily_unavailable'
    availabilityReason = 'seat_not_running'
  } else if (state === 'hibernated') {
    temporaryAvailability = 'temporarily_unavailable'
    availabilityReason = 'seat_hibernated'
  } else if (harnessAlive === false || paneAlive === false) {
    temporaryAvailability = 'temporarily_unavailable'
    availabilityReason = 'seat_process_not_alive'
  } else if (exists === true && (state === 'idle' || state === 'busy' || state === 'blocked')) {
    temporaryAvailability = 'available'
    availabilityReason = null
  } else {
    temporaryAvailability = 'unknown'
    availabilityReason = 'seat_state_unknown'
  }

  return {
    ok: true,
    reason: null,
    session_id: sessionId,
    launch_id: launchId,
    harness: observe.harness,
    seat: {
      exists,
      state,
      pane_alive: paneAlive,
      harness_alive: harnessAlive,
      temporary_availability: temporaryAvailability,
      availability_reason: availabilityReason,
    },
  }
}

function validateRuntimeEvidence(binding, runtime) {
  const route = runtime?.route === 'remote' || runtime?.routed === true ? 'remote' : 'local'
  const expectedGeneration = isNonEmptyString(binding?.generation) ? binding.generation : null
  const runtimeGeneration = isNonEmptyString(runtime?.generation) ? runtime.generation : null
  const toolsList = runtime?.toolsList

  if (!isRecord(toolsList) || toolsList.ok !== true || !Array.isArray(toolsList.tools)) {
    return {
      ok: false,
      reason: 'runtime_tools_list_unavailable',
      route,
      generation: runtimeGeneration,
      scope: isNonEmptyString(toolsList?.scope) ? toolsList.scope : null,
      toolsByName: null,
    }
  }

  const probeGeneration = isNonEmptyString(toolsList.generation) ? toolsList.generation : runtimeGeneration
  if (expectedGeneration !== null) {
    if (!probeGeneration || probeGeneration !== expectedGeneration) {
      return {
        ok: false,
        reason: 'runtime_generation_mismatch',
        route,
        generation: probeGeneration ?? null,
        scope: isNonEmptyString(toolsList.scope) ? toolsList.scope : null,
        toolsByName: null,
      }
    }
    if (runtimeGeneration !== null && runtimeGeneration !== expectedGeneration) {
      return {
        ok: false,
        reason: 'runtime_generation_mismatch',
        route,
        generation: runtimeGeneration,
        scope: isNonEmptyString(toolsList.scope) ? toolsList.scope : null,
        toolsByName: null,
      }
    }
  } else if (runtimeGeneration !== null && isNonEmptyString(toolsList.generation) && toolsList.generation !== runtimeGeneration) {
    return {
      ok: false,
      reason: 'runtime_generation_mismatch',
      route,
      generation: toolsList.generation,
      scope: isNonEmptyString(toolsList.scope) ? toolsList.scope : null,
      toolsByName: null,
    }
  } else if (!probeGeneration) {
    return {
      ok: false,
      reason: 'runtime_generation_missing',
      route,
      generation: null,
      scope: isNonEmptyString(toolsList.scope) ? toolsList.scope : null,
      toolsByName: null,
    }
  }

  const scope = isNonEmptyString(toolsList.scope) ? toolsList.scope : null
  if (scope === 'gateway') {
    return {
      ok: false,
      reason: route === 'remote' ? 'routed_seat_gateway_evidence_only' : 'gateway_evidence_only',
      route,
      generation: probeGeneration,
      scope,
      toolsByName: null,
    }
  }
  if (route === 'remote' && scope !== 'resident') {
    return {
      ok: false,
      reason: 'routed_seat_resident_evidence_required',
      route,
      generation: probeGeneration,
      scope,
      toolsByName: null,
    }
  }
  if (scope !== null && scope !== 'resident') {
    return {
      ok: false,
      reason: 'runtime_probe_scope_invalid',
      route,
      generation: probeGeneration,
      scope,
      toolsByName: null,
    }
  }

  const toolsByName = new Map()
  for (const entry of toolsList.tools) {
    if (isRecord(entry) && isNonEmptyString(entry.name)) {
      toolsByName.set(entry.name, entry)
    }
  }

  return {
    ok: true,
    reason: null,
    route,
    generation: probeGeneration,
    scope: scope ?? 'resident',
    toolsByName,
  }
}

function inspectToolSchema(toolsByName, toolName, checkProperties) {
  const tool = toolsByName.get(toolName)
  if (!tool) {
    return { status: CAPABILITY_STATUS.UNSUPPORTED, reason: 'tool_absent', tool: toolName }
  }
  const schema = tool.inputSchema
  if (!isRecord(schema) || schema.type !== 'object' || !isRecord(schema.properties)) {
    return { status: CAPABILITY_STATUS.UNAVAILABLE, reason: 'tool_schema_missing', tool: toolName }
  }
  const failureReason = checkProperties(schema.properties)
  if (failureReason) {
    return { status: CAPABILITY_STATUS.UNSUPPORTED, reason: failureReason, tool: toolName }
  }
  return { status: CAPABILITY_STATUS.SUPPORTED, reason: null, tool: toolName }
}

function evaluatePublishedOperation(operation, harness, seat, runtimeCheck) {
  if (operation === 'stream_read') {
    if (!MACHINE_STREAM_HARNESSES.has(harness)) {
      return makeCapability(CAPABILITY_STATUS.UNSUPPORTED, false, 'harness_unsupported', null, harness)
    }
    const probe = inspectToolSchema(runtimeCheck.toolsByName, 'stream_read', props => {
      if (!schemaHasType(props.session_id, 'string')) return 'contract_schema_unsupported'
      if (!schemaHasType(props.cursor, 'string')) return 'contract_schema_unsupported'
      if (!schemaHasType(props.max_lines, ['integer', 'number'])) return 'contract_schema_unsupported'
      if (!schemaHasType(props.wait_ms, ['integer', 'number'])) return 'contract_schema_unsupported'
      return null
    })
    return finishCapability(probe, seat, harness)
  }

  if (operation === 'stream_answer') {
    if (!MACHINE_STREAM_HARNESSES.has(harness)) {
      return makeCapability(CAPABILITY_STATUS.UNSUPPORTED, false, 'harness_unsupported', null, harness)
    }
    const probe = inspectToolSchema(runtimeCheck.toolsByName, 'stream_send', props => {
      if (!schemaHasType(props.session_id, 'string')) return 'contract_schema_unsupported'
      if (!schemaHasType(props.lines, 'array')) return 'contract_schema_unsupported'
      if (!schemaHasType(props.expected_launch_id, 'string')) return 'contract_missing_expected_launch_id'
      return null
    })
    return finishCapability(probe, seat, harness)
  }

  if (operation === 'approval_inspect_respond') {
    const toolName = APPROVAL_TOOL_BY_HARNESS[harness] ?? null
    if (!toolName) {
      return makeCapability(CAPABILITY_STATUS.UNSUPPORTED, false, 'harness_unsupported', null, harness)
    }
    const probe = inspectToolSchema(runtimeCheck.toolsByName, toolName, props => {
      if (!schemaHasEnumValues(props.action, ['inspect', 'respond'])) return 'contract_schema_unsupported'
      if (!schemaHasType(props.session_id, 'string')) return 'contract_schema_unsupported'
      if (!schemaHasEnumValues(props.approval_choice, ['approve_once', 'deny'])) return 'contract_schema_unsupported'
      if (!schemaHasType(props.observed_prompt_digest, 'string')) return 'contract_missing_prompt_digest'
      return null
    })
    return finishCapability(probe, seat, harness)
  }

  return makeCapability(CAPABILITY_STATUS.UNAVAILABLE, false, 'operation_unpublished', null, harness)
}

function finishCapability(probe, seat, harness) {
  if (probe.status !== CAPABILITY_STATUS.SUPPORTED) {
    return makeCapability(probe.status, false, probe.reason, probe.tool, harness)
  }
  const availableNow = seat.temporary_availability === 'available'
  return makeCapability(
    CAPABILITY_STATUS.SUPPORTED,
    availableNow,
    availableNow ? null : seat.availability_reason,
    probe.tool,
    harness,
  )
}

function makeCapability(status, availableNow, reason, tool, harness) {
  return {
    status,
    available_now: availableNow,
    reason,
    proof: {
      tool: status === CAPABILITY_STATUS.SUPPORTED ? tool : null,
      harness: status === CAPABILITY_STATUS.SUPPORTED ? harness : null,
    },
  }
}

/**
 * Pure read-only normalizer for execution seat capabilities.
 *
 * Only `binding` (`session_id`, `launch_id`, optional `generation`),
 * released `observe` (`pty_observe.structuredContent`), and resident
 * `runtime` (`route`, `generation`, `toolsList`) are used as proof.
 * Non-proof hints such as member settings, package versions, generic tool
 * names without input schemas, or wait receipts are intentionally ignored.
 */
export function normalizeSeatCapabilities({ binding, observe, runtime } = {}) {
  const seatCheck = validateSeatEvidence(binding, observe)
  const runtimeCheck = validateRuntimeEvidence(binding, runtime)

  const capabilities = {}

  for (const op of PUBLISHED_OPERATIONS) {
    if (!seatCheck.ok) {
      capabilities[op] = makeCapability(CAPABILITY_STATUS.UNAVAILABLE, false, seatCheck.reason, null, null)
    } else if (!RELEASED_HARNESS_SET.has(seatCheck.harness)) {
      capabilities[op] = makeCapability(CAPABILITY_STATUS.UNAVAILABLE, false, 'harness_unreleased', null, null)
    } else if (!runtimeCheck.ok) {
      capabilities[op] = makeCapability(CAPABILITY_STATUS.UNAVAILABLE, false, runtimeCheck.reason, null, null)
    } else {
      capabilities[op] = evaluatePublishedOperation(op, seatCheck.harness, seatCheck.seat, runtimeCheck)
    }
  }

  for (const op of UNPUBLISHED_OPERATIONS) {
    capabilities[op] = makeCapability(CAPABILITY_STATUS.UNAVAILABLE, false, 'operation_unpublished', null, null)
  }

  return {
    schema: SEAT_CAPABILITIES_SCHEMA,
    session_id: seatCheck.session_id,
    launch_id: seatCheck.launch_id,
    harness: seatCheck.harness,
    seat: seatCheck.seat,
    evidence: {
      seat: { ok: seatCheck.ok, reason: seatCheck.reason },
      runtime: {
        ok: runtimeCheck.ok,
        reason: runtimeCheck.reason,
        route: runtimeCheck.route,
        generation: runtimeCheck.generation,
        scope: runtimeCheck.scope,
      },
    },
    capabilities,
  }
}
