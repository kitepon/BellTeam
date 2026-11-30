import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CAPABILITY_STATUS,
  OBSERVE_RESULT_SCHEMA,
  SEAT_CAPABILITIES_SCHEMA,
  UNPUBLISHED_OPERATIONS,
  normalizeSeatCapabilities,
} from '../src/execution-seat-capabilities.mjs'

const SESSION_ID = 'bot-fixture-seat'
const LAUNCH_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
const GENERATION = 'gen-20261129-01'

function makeObserve(overrides = {}) {
  return {
    schema: OBSERVE_RESULT_SCHEMA,
    session_id: SESSION_ID,
    observed_at: '2026-11-29T04:20:00.000Z',
    exists: true,
    harness: 'claude-machine',
    launch_id: LAUNCH_ID,
    state: 'idle',
    reason: 'idle',
    pane_alive: null,
    harness_alive: true,
    ...overrides,
  }
}

// Exact released Aiterm 0.70.124 tools/list shapes (stream_send has only session_id and lines).
function released070124ResidentTools({ omit = [], extraStreamSendProps = {}, omitPromptDigest = false } = {}) {
  const all = [
    {
      name: 'stream_read',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          cursor: { type: 'string' },
          max_lines: { type: 'integer' },
          wait_ms: { type: 'integer' },
        },
        required: ['session_id'],
      },
    },
    {
      name: 'stream_send',
      inputSchema: {
        type: 'object',
        properties: {
          session_id: { type: 'string' },
          lines: { type: 'array' },
          ...extraStreamSendProps,
        },
        required: ['session_id', 'lines'],
      },
    },
    {
      name: 'claude_approval',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['inspect', 'respond'] },
          session_id: { type: 'string' },
          approval_choice: { type: 'string', enum: ['approve_once', 'deny'] },
          ...(omitPromptDigest ? {} : { observed_prompt_digest: { type: 'string' } }),
        },
        required: ['action', 'session_id'],
      },
    },
    {
      name: 'agent_approval',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['inspect', 'respond'] },
          session_id: { type: 'string' },
          approval_choice: { type: 'string', enum: ['approve_once', 'deny'] },
          ...(omitPromptDigest ? {} : { observed_prompt_digest: { type: 'string' } }),
        },
        required: ['action', 'session_id'],
      },
    },
  ]
  return all.filter(t => !omit.includes(t.name))
}

function makeRuntime(overrides = {}) {
  return {
    route: 'local',
    generation: GENERATION,
    toolsList: {
      ok: true,
      scope: 'resident',
      generation: GENERATION,
      tools: released070124ResidentTools(),
    },
    ...overrides,
  }
}

test('released 0.70.124 evidence: claude-machine supports stream_read + claude_approval; codex-machine supports stream_read only and excludes screen-only agent_approval', () => {
  const claude = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'claude-machine' }),
    runtime: makeRuntime(),
  })

  assert.equal(claude.schema, SEAT_CAPABILITIES_SCHEMA)
  assert.equal(claude.session_id, SESSION_ID)
  assert.equal(claude.launch_id, LAUNCH_ID)
  assert.equal(claude.harness, 'claude-machine')
  assert.equal(claude.evidence.seat.ok, true)
  assert.equal(claude.evidence.runtime.ok, true)
  assert.equal(claude.seat.temporary_availability, 'available')

  assert.deepEqual(claude.capabilities.stream_read, {
    status: CAPABILITY_STATUS.SUPPORTED,
    reason: null,
    proof: { tool: 'stream_read', harness: 'claude-machine' },
  })
  assert.deepEqual(claude.capabilities.approval_inspect_respond, {
    status: CAPABILITY_STATUS.SUPPORTED,
    reason: null,
    proof: { tool: 'claude_approval', harness: 'claude-machine' },
  })

  const codexMachine = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'codex-machine' }),
    runtime: makeRuntime(),
  })
  assert.deepEqual(codexMachine.capabilities.stream_read, {
    status: CAPABILITY_STATUS.SUPPORTED,
    reason: null,
    proof: { tool: 'stream_read', harness: 'codex-machine' },
  })
  assert.deepEqual(codexMachine.capabilities.approval_inspect_respond, {
    status: CAPABILITY_STATUS.UNSUPPORTED,
    reason: 'harness_unsupported',
    proof: { tool: null, harness: null },
  })

  for (const out of [claude, codexMachine]) {
    for (const op of UNPUBLISHED_OPERATIONS) {
      assert.deepEqual(out.capabilities[op], {
        status: CAPABILITY_STATUS.UNAVAILABLE,
        reason: 'operation_unpublished',
        proof: { tool: null, harness: null },
      })
      assert.equal('available_now' in out.capabilities[op], false)
    }
  }
})

test('stream_answer stays unavailable on released 0.70.124 and even when a synthetic expected_launch_id property is injected', () => {
  const released124 = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'codex-machine' }),
    runtime: makeRuntime(),
  })
  assert.deepEqual(released124.capabilities.stream_answer, {
    status: CAPABILITY_STATUS.UNAVAILABLE,
    reason: 'operation_unpublished',
    proof: { tool: null, harness: null },
  })

  const syntheticProp = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'codex-machine' }),
    runtime: makeRuntime({
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: released070124ResidentTools({ extraStreamSendProps: { expected_launch_id: { type: 'string' } } }),
      },
    }),
  })
  assert.deepEqual(syntheticProp.capabilities.stream_answer, {
    status: CAPABILITY_STATUS.UNAVAILABLE,
    reason: 'operation_unpublished',
    proof: { tool: null, harness: null },
  })
})

test('released ACP machine seats support stream_read only with exact resident schema evidence', () => {
  const binding = { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION }
  const runtime = makeRuntime()
  for (const harness of ['antigravity-machine', 'grok-machine', 'cursor-machine']) {
    const observe = makeObserve({ harness })
    const result = normalizeSeatCapabilities({ binding, observe, runtime })
    assert.deepEqual(result.capabilities.stream_read, {
      status: 'supported', reason: null, proof: { tool: 'stream_read', harness },
    })
    assert.equal(result.capabilities.approval_inspect_respond.reason, 'harness_unsupported')
    assert.equal(result.capabilities.stream_answer.reason, 'operation_unpublished')

    const gateway = { ...runtime, route: 'remote', toolsList: { ...runtime.toolsList, scope: 'gateway' } }
    const unproven = normalizeSeatCapabilities({ binding, observe, runtime: gateway })
    assert.deepEqual(unproven.capabilities.stream_read, {
      status: 'unavailable', reason: 'routed_seat_gateway_evidence_only', proof: { tool: null, harness: null },
    })
  }
})

test('seat liveness snapshot stays separate from contract capabilities and does not synthesize per-operation readiness', () => {
  const cases = [
    { overrides: { state: 'idle', pane_alive: null, harness_alive: true }, avail: 'available', reason: null },
    { overrides: { state: 'hibernated', pane_alive: null, harness_alive: null }, avail: 'temporarily_unavailable', reason: 'seat_hibernated' },
    { overrides: { exists: false, state: 'missing', pane_alive: false, harness_alive: false }, avail: 'temporarily_unavailable', reason: 'seat_not_running' },
    { overrides: { exists: true, state: 'busy', pane_alive: true, harness_alive: false }, avail: 'temporarily_unavailable', reason: 'seat_process_not_alive' },
    { overrides: { exists: true, state: 'unknown', pane_alive: null, harness_alive: null }, avail: 'unknown', reason: 'seat_state_unknown' },
  ]

  for (const c of cases) {
    const out = normalizeSeatCapabilities({
      binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
      observe: makeObserve(c.overrides),
      runtime: makeRuntime(),
    })

    assert.equal(out.seat.temporary_availability, c.avail)
    assert.equal(out.seat.availability_reason, c.reason)
    assert.deepEqual(out.capabilities.stream_read, {
      status: CAPABILITY_STATUS.SUPPORTED,
      reason: null,
      proof: { tool: 'stream_read', harness: 'claude-machine' },
    })
    assert.equal('available_now' in out.capabilities.stream_read, false)
    assert.equal('available_now' in out.capabilities.approval_inspect_respond, false)
  }
})

test('positively identified older or unsupported contracts return unsupported rather than unavailable', () => {
  // Older resident approval tool missing digest binding
  const olderApproval = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'codex-cli', pane_alive: true }),
    runtime: makeRuntime({
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: released070124ResidentTools({ omitPromptDigest: true }),
      },
    }),
  })
  assert.equal(olderApproval.capabilities.stream_read.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.equal(olderApproval.capabilities.stream_read.reason, 'harness_unsupported')
  assert.equal(olderApproval.capabilities.approval_inspect_respond.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.equal(olderApproval.capabilities.approval_inspect_respond.reason, 'contract_missing_prompt_digest')

  // Resident tools/list omits stream_read
  const missingTool = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'claude-machine' }),
    runtime: makeRuntime({
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: released070124ResidentTools({ omit: ['stream_read'] }),
      },
    }),
  })
  assert.equal(missingTool.capabilities.stream_read.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.equal(missingTool.capabilities.stream_read.reason, 'tool_absent')
  assert.equal(missingTool.capabilities.approval_inspect_respond.status, CAPABILITY_STATUS.SUPPORTED)

  // Released TUI harnesses: codex-cli and claude-code support their screen approval tools; grok/cursor/antigravity do not.
  const codexTui = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'codex-cli', pane_alive: true }),
    runtime: makeRuntime(),
  })
  assert.equal(codexTui.capabilities.stream_read.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.deepEqual(codexTui.capabilities.approval_inspect_respond, {
    status: CAPABILITY_STATUS.SUPPORTED,
    reason: null,
    proof: { tool: 'agent_approval', harness: 'codex-cli' },
  })

  for (const harness of ['grok-cli', 'cursor-cli', 'antigravity-cli']) {
    const out = normalizeSeatCapabilities({
      binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
      observe: makeObserve({ harness, pane_alive: true }),
      runtime: makeRuntime(),
    })
    assert.equal(out.capabilities.stream_read.status, CAPABILITY_STATUS.UNSUPPORTED)
    assert.equal(out.capabilities.approval_inspect_respond.status, CAPABILITY_STATUS.UNSUPPORTED)
    assert.equal(out.capabilities.approval_inspect_respond.reason, 'harness_unsupported')
  }
})

test('explicit generation binding and explicit resident scope are required on both local and remote routes', () => {
  // Omitted binding.generation is unproved
  const noBindingGen = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID },
    observe: makeObserve(),
    runtime: makeRuntime(),
  })
  assert.equal(noBindingGen.evidence.runtime.ok, false)
  assert.equal(noBindingGen.evidence.runtime.reason, 'binding_generation_missing')
  assert.equal(noBindingGen.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)

  // Omitted toolsList.generation cannot inherit outer runtime.generation
  const noProbeGen = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve(),
    runtime: {
      route: 'local',
      generation: GENERATION,
      toolsList: {
        ok: true,
        scope: 'resident',
        tools: released070124ResidentTools(),
      },
    },
  })
  assert.equal(noProbeGen.evidence.runtime.ok, false)
  assert.equal(noProbeGen.evidence.runtime.reason, 'runtime_probe_generation_missing')
  assert.equal(noProbeGen.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)

  // Mismatched generation
  const wrongGen = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve(),
    runtime: makeRuntime({
      generation: 'gen-older-00',
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: 'gen-older-00',
        tools: released070124ResidentTools(),
      },
    }),
  })
  assert.equal(wrongGen.evidence.runtime.ok, false)
  assert.equal(wrongGen.evidence.runtime.reason, 'runtime_generation_mismatch')
  assert.equal(wrongGen.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)

  // Omitted local scope is NOT assumed to be resident
  const noLocalScope = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve(),
    runtime: {
      route: 'local',
      generation: GENERATION,
      toolsList: {
        ok: true,
        generation: GENERATION,
        tools: released070124ResidentTools(),
      },
    },
  })
  assert.equal(noLocalScope.evidence.runtime.ok, false)
  assert.equal(noLocalScope.evidence.runtime.reason, 'runtime_probe_scope_missing')
  assert.equal(noLocalScope.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)

  // Routed remote seat with only gateway tool evidence
  const gatewayOnly = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve(),
    runtime: {
      route: 'remote',
      generation: GENERATION,
      toolsList: {
        ok: true,
        scope: 'gateway',
        generation: GENERATION,
        tools: released070124ResidentTools(),
      },
    },
  })
  assert.equal(gatewayOnly.evidence.runtime.ok, false)
  assert.equal(gatewayOnly.evidence.runtime.reason, 'routed_seat_gateway_evidence_only')
  assert.equal(gatewayOnly.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)

  // Routed remote seat WITH explicit resident tool evidence and matching generation succeeds
  const remoteResident = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve(),
    runtime: {
      route: 'remote',
      generation: GENERATION,
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: released070124ResidentTools(),
      },
    },
  })
  assert.equal(remoteResident.evidence.runtime.ok, true)
  assert.equal(remoteResident.capabilities.stream_read.status, CAPABILITY_STATUS.SUPPORTED)
})

test('failed probe, missing inputSchema, seat binding mismatches, and unreleased harnesses stay unavailable', () => {
  const failedProbe = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve(),
    runtime: { route: 'local', generation: GENERATION, toolsList: { ok: false, error: 'timeout' } },
  })
  assert.equal(failedProbe.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(failedProbe.capabilities.stream_read.reason, 'runtime_tools_list_unavailable')

  const missingSchema = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve(),
    runtime: makeRuntime({
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: [{ name: 'stream_read' }, { name: 'claude_approval' }],
      },
    }),
  })
  assert.equal(missingSchema.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(missingSchema.capabilities.stream_read.reason, 'tool_schema_missing')
  assert.equal(missingSchema.capabilities.approval_inspect_respond.status, CAPABILITY_STATUS.UNAVAILABLE)

  for (const [overrides, expectedReason] of [
    [{ schema: 'aiterm.pty-observe-result.v0' }, 'seat_observe_schema_invalid'],
    [{ session_id: 'other-seat' }, 'seat_observe_session_mismatch'],
    [{ launch_id: null }, 'seat_observe_launch_mismatch'],
    [{ launch_id: 'ffffffffffffffffffffffffffffffff' }, 'seat_observe_launch_mismatch'],
    [{ harness: 'unknown-machine' }, 'harness_unreleased'],
  ]) {
    const out = normalizeSeatCapabilities({
      binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
      observe: makeObserve(overrides),
      runtime: makeRuntime(),
    })
    assert.equal(out.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
    assert.equal(out.capabilities.stream_read.reason, expectedReason)
  }
})

test('generic tool name, member setting, package number, and wait receipt cannot prove any action', () => {
  const out = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: null,
    runtime: {
      route: 'local',
      generation: GENERATION,
      packageVersion: '0.70.124',
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: [{ name: 'stream_read' }, { name: 'stream_send' }, { name: 'claude_approval' }],
      },
    },
    memberSetting: { harness: 'claude-machine', machineMode: true },
    packageVersion: '0.70.124',
    waitReceipt: { schema: 'aiterm.wait-result.v1', session_id: SESSION_ID, launch_id: LAUNCH_ID, harness: 'claude-machine' },
  })

  for (const [op, entry] of Object.entries(out.capabilities)) {
    assert.equal(entry.status, CAPABILITY_STATUS.UNAVAILABLE, `${op} must remain unavailable without valid proof`)
    assert.deepEqual(entry.proof, { tool: null, harness: null })
  }

  const withValidSeat = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'claude-machine' }),
    runtime: makeRuntime({ packageVersion: '0.70.124' }),
    memberSetting: { harness: 'claude-machine', machineMode: true, allowRevert: true },
    packageVersion: '0.70.124',
    waitReceipt: { schema: 'aiterm.wait-result.v1', session_id: SESSION_ID, launch_id: LAUNCH_ID, harness: 'claude-machine' },
  })
  for (const op of UNPUBLISHED_OPERATIONS) {
    assert.equal(withValidSeat.capabilities[op].status, CAPABILITY_STATUS.UNAVAILABLE)
    assert.equal(withValidSeat.capabilities[op].reason, 'operation_unpublished')
  }
})

test('mode_selection, inspection, and mcp_controls follow 5-harness machine contract', () => {
  const binding = { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION }
  const runtime = makeRuntime()
  for (const harness of ['claude-machine', 'codex-machine', 'cursor-machine', 'grok-machine', 'antigravity-machine']) {
    const out = normalizeSeatCapabilities({ binding, observe: makeObserve({ harness }), runtime })
    assert.equal(out.capabilities.mode_selection.status, CAPABILITY_STATUS.SUPPORTED)
    assert.equal(out.capabilities.inspection.status, CAPABILITY_STATUS.SUPPORTED)
    if (harness === 'claude-machine' || harness === 'codex-machine') {
      assert.equal(out.capabilities.mcp_controls.status, CAPABILITY_STATUS.SUPPORTED)
    } else {
      assert.equal(out.capabilities.mcp_controls.status, CAPABILITY_STATUS.UNSUPPORTED)
      assert.equal(out.capabilities.mcp_controls.reason, 'harness_unsupported')
    }
  }
  const tui = normalizeSeatCapabilities({ binding, observe: makeObserve({ harness: 'claude-code' }), runtime })
  assert.equal(tui.capabilities.mode_selection.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.equal(tui.capabilities.inspection.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.equal(tui.capabilities.mcp_controls.status, CAPABILITY_STATUS.UNSUPPORTED)
})
