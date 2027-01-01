// Pure read-only seat capabilities normalizer for execution observation (cm-t3-capabilities-kiro).
// Contract and field definitions: docs/architecture/modules/execution/seat-capabilities.md.
// No I/O, no MCP calls, no HTTP assembly, no timeline projection, no action dispatch.
import { isMachineHarness } from './agent-launch-error.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'

export const SEAT_CAPABILITIES_SCHEMA = 'bellteam.seat-capabilities.v1'
export const OBSERVE_RESULT_SCHEMA = 'aiterm.pty-observe-result.v1'

export const CAPABILITY_STATUS = Object.freeze({
  SUPPORTED: 'supported',
  UNSUPPORTED: 'unsupported',
  UNAVAILABLE: 'unavailable',
})

// harness-table.md: the TUI names of the released harnesses (a harness that has only a machine name has none).
const RELEASED_TUI_HARNESSES = new Set(Object.values(HARNESS_TABLE)
  .filter(({ runsCli, aiterm }) => runsCli && aiterm.cli !== aiterm.machine).map(({ aiterm }) => aiterm.cli))

const OBSERVED_STATES = new Set([
  'busy',
  'idle',
  'blocked',
  'dead',
  'missing',
  'unknown',
  'hibernated',
])

const PUBLISHED_OPERATIONS = Object.freeze([
  'stream_read',
  'approval_inspect_respond',
  'mode_selection',
  'inspection',
  'mcp_controls',
])

export const UNPUBLISHED_OPERATIONS = Object.freeze([
  'stream_answer',
  'compact',
  'review',
  'revert',
])

// Released 0.70.124:
// - claude_approval explicitly handles both claude-code (screen) and claude-machine (claudeMachineApproval).
// - agent_approval captures a tmux TUI pane and presses keys (codex-cli only); codex-machine approvals arrive on the stream.
// What a released Aiterm offers per launch name: facts of the wire, not of the member's harness.
const OFFERED = Object.freeze({
  'claude-code': { approvalTool: 'claude_approval' },
  'claude-machine': { approvalTool: 'claude_approval', mcpControls: true },
  'codex-cli': { approvalTool: 'agent_approval' },
  'codex-machine': { mcpControls: true },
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

const capability = (status, reason, tool = null, harness = null) => ({
  status,
  reason,
  proof: status === CAPABILITY_STATUS.SUPPORTED ? { tool, harness } : { tool: null, harness: null },
})

const seatFail = (reason, sessionId, launchId) => ({
  ok: false,
  reason,
  session_id: sessionId,
  launch_id: launchId,
  harness: null,
  seat: {
    exists: null,
    state: null,
    pane_alive: null,
    harness_alive: null,
    temporary_availability: 'unknown',
    availability_reason: reason,
  },
})

const runtimeFail = (reason, route, generation, scope) => ({
  ok: false,
  reason,
  route,
  generation,
  scope,
  toolsByName: null,
})

function validateSeatEvidence(binding, observe) {
  const sessionId = isNonEmptyString(binding?.session_id) ? binding.session_id : null
  const launchId = isNonEmptyString(binding?.launch_id) ? binding.launch_id : null

  if (!sessionId) return seatFail('binding_session_id_missing', null, launchId)
  if (!launchId) return seatFail('binding_launch_id_missing', sessionId, null)
  if (!isRecord(observe)) return seatFail('seat_observe_missing', sessionId, launchId)
  if (observe.schema !== OBSERVE_RESULT_SCHEMA) return seatFail('seat_observe_schema_invalid', sessionId, launchId)
  if (observe.session_id !== sessionId) return seatFail('seat_observe_session_mismatch', sessionId, launchId)
  if (!isNonEmptyString(observe.launch_id) || observe.launch_id !== launchId) return seatFail('seat_observe_launch_mismatch', sessionId, launchId)
  if (!isNonEmptyString(observe.harness)) return seatFail('seat_observe_harness_missing', sessionId, launchId)

  // exists, state, pane_alive, harness_alive describe current seat state and temporary availability only.
  const exists = typeof observe.exists === 'boolean' ? observe.exists : null
  const state = typeof observe.state === 'string' && OBSERVED_STATES.has(observe.state) ? observe.state : null
  const paneAlive = typeof observe.pane_alive === 'boolean' ? observe.pane_alive : null
  const harnessAlive = typeof observe.harness_alive === 'boolean' ? observe.harness_alive : null

  let temporaryAvailability = 'unknown'
  let availabilityReason = 'seat_state_unknown'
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
  // The native lease uses null for the initial built-in connection. An absent field is no binding.
  const generation = value => value === null || isNonEmptyString(value) ? value : undefined
  const expectedGeneration = generation(binding?.generation)
  const runtimeGeneration = generation(runtime?.generation)
  const toolsList = runtime?.toolsList
  const probeGeneration = generation(toolsList?.generation)
  const scope = isNonEmptyString(toolsList?.scope) ? toolsList.scope : null

  if (expectedGeneration === undefined) return runtimeFail('binding_generation_missing', route, probeGeneration ?? runtimeGeneration ?? null, scope)
  if (!isRecord(toolsList) || toolsList.ok !== true || !Array.isArray(toolsList.tools)) {
    return runtimeFail('runtime_tools_list_unavailable', route, probeGeneration ?? runtimeGeneration ?? null, scope)
  }
  if (probeGeneration === undefined) return runtimeFail('runtime_probe_generation_missing', route, null, scope)
  if (probeGeneration !== expectedGeneration || (runtimeGeneration !== undefined && runtimeGeneration !== expectedGeneration)) {
    return runtimeFail('runtime_generation_mismatch', route, probeGeneration, scope)
  }
  if (scope === 'gateway') {
    return runtimeFail(route === 'remote' ? 'routed_seat_gateway_evidence_only' : 'gateway_evidence_only', route, probeGeneration, scope)
  }
  if (scope !== 'resident') {
    return runtimeFail(route === 'remote' ? 'routed_seat_resident_evidence_required' : 'runtime_probe_scope_missing', route, probeGeneration, scope)
  }

  const toolsByName = new Map()
  for (const entry of toolsList.tools) {
    if (isRecord(entry) && isNonEmptyString(entry.name)) toolsByName.set(entry.name, entry)
  }

  return { ok: true, reason: null, route, generation: probeGeneration, scope, toolsByName }
}

function inspectToolSchema(toolsByName, toolName, harness, checkProperties) {
  const tool = toolsByName.get(toolName)
  if (!tool) return capability(CAPABILITY_STATUS.UNSUPPORTED, 'tool_absent')
  const schema = tool.inputSchema
  if (!isRecord(schema) || schema.type !== 'object' || !isRecord(schema.properties)) {
    return capability(CAPABILITY_STATUS.UNAVAILABLE, 'tool_schema_missing')
  }
  const failureReason = checkProperties(schema.properties)
  if (failureReason) return capability(CAPABILITY_STATUS.UNSUPPORTED, failureReason)
  return capability(CAPABILITY_STATUS.SUPPORTED, null, toolName, harness)
}

function evaluatePublishedOperation(operation, harness, toolsByName) {
  if (operation === 'stream_read') {
    if (!isMachineHarness(harness)) return capability(CAPABILITY_STATUS.UNSUPPORTED, 'harness_unsupported')
    return inspectToolSchema(toolsByName, 'stream_read', harness, props => (
      schemaHasType(props.session_id, 'string')
      && schemaHasType(props.cursor, 'string')
      && schemaHasType(props.max_lines, ['integer', 'number'])
      && schemaHasType(props.wait_ms, ['integer', 'number'])
        ? null
        : 'contract_schema_unsupported'
    ))
  }

  if (operation === 'approval_inspect_respond') {
    const toolName = OFFERED[harness]?.approvalTool ?? null
    if (!toolName) return capability(CAPABILITY_STATUS.UNSUPPORTED, 'harness_unsupported')
    return inspectToolSchema(toolsByName, toolName, harness, props => {
      if (!schemaHasEnumValues(props.action, ['inspect', 'respond'])) return 'contract_schema_unsupported'
      if (!schemaHasType(props.session_id, 'string')) return 'contract_schema_unsupported'
      if (!schemaHasEnumValues(props.approval_choice, ['approve_once', 'deny'])) return 'contract_schema_unsupported'
      if (!schemaHasType(props.observed_prompt_digest, 'string')) return 'contract_missing_prompt_digest'
      return null
    })
  }

  if (operation === 'mode_selection') {
    if (!isMachineHarness(harness)) return capability(CAPABILITY_STATUS.UNSUPPORTED, 'harness_unsupported')
    return inspectToolSchema(toolsByName, 'stream_send', harness, props => (
      schemaHasType(props.session_id, 'string')
      && schemaHasType(props.lines, 'array')
        ? null
        : 'contract_schema_unsupported'
    ))
  }

  if (operation === 'inspection') {
    if (!isMachineHarness(harness)) return capability(CAPABILITY_STATUS.UNSUPPORTED, 'harness_unsupported')
    return inspectToolSchema(toolsByName, 'stream_read', harness, props => (
      schemaHasType(props.session_id, 'string')
      && schemaHasType(props.cursor, 'string')
      && schemaHasType(props.max_lines, ['integer', 'number'])
      && schemaHasType(props.wait_ms, ['integer', 'number'])
        ? null
        : 'contract_schema_unsupported'
    ))
  }

  if (operation === 'mcp_controls') {
    if (!OFFERED[harness]?.mcpControls) return capability(CAPABILITY_STATUS.UNSUPPORTED, 'harness_unsupported')
    return inspectToolSchema(toolsByName, 'stream_send', harness, props => (
      schemaHasType(props.session_id, 'string')
      && schemaHasType(props.lines, 'array')
        ? null
        : 'contract_schema_unsupported'
    ))
  }

  return capability(CAPABILITY_STATUS.UNAVAILABLE, 'operation_unpublished')
}

/**
 * Pure read-only normalizer for execution seat capabilities.
 *
 * Seat snapshot liveness (`seat`) is reported separately from contract capability
 * support (`capabilities`); per-operation readiness is not inferred from generic
 * seat liveness. Non-proof hints (generic tool names without schemas, member
 * settings, package numbers, wait receipts) are ignored.
 */
export function normalizeSeatCapabilities({ binding, observe, runtime } = {}) {
  const seatCheck = validateSeatEvidence(binding, observe)
  const runtimeCheck = validateRuntimeEvidence(binding, runtime)

  const capabilities = {}
  const blocker = !seatCheck.ok
    ? seatCheck.reason
    : !isMachineHarness(seatCheck.harness) && !RELEASED_TUI_HARNESSES.has(seatCheck.harness)
      ? 'harness_unreleased'
      : !runtimeCheck.ok
        ? runtimeCheck.reason
        : null

  for (const op of PUBLISHED_OPERATIONS) {
    capabilities[op] = blocker
      ? capability(CAPABILITY_STATUS.UNAVAILABLE, blocker)
      : evaluatePublishedOperation(op, seatCheck.harness, runtimeCheck.toolsByName)
  }

  for (const op of UNPUBLISHED_OPERATIONS) {
    capabilities[op] = capability(CAPABILITY_STATUS.UNAVAILABLE, 'operation_unpublished')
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
