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

function releasedResidentTools({ withExpectedLaunchId = true, omit = [] } = {}) {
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
          ...(withExpectedLaunchId ? { expected_launch_id: { type: 'string' } } : {}),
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
          observed_prompt_digest: { type: 'string' },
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
          observed_prompt_digest: { type: 'string' },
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
      tools: releasedResidentTools(),
    },
    ...overrides,
  }
}

test('supported claude-machine and codex-machine seats prove published ops while leaving unpublished ops unavailable', () => {
  for (const [harness, expectedApprovalTool] of [
    ['claude-machine', 'claude_approval'],
    ['codex-machine', 'agent_approval'],
  ]) {
    const out = normalizeSeatCapabilities({
      binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
      observe: makeObserve({ harness }),
      runtime: makeRuntime(),
    })

    assert.equal(out.schema, SEAT_CAPABILITIES_SCHEMA)
    assert.equal(out.session_id, SESSION_ID)
    assert.equal(out.launch_id, LAUNCH_ID)
    assert.equal(out.harness, harness)
    assert.equal(out.evidence.seat.ok, true)
    assert.equal(out.evidence.runtime.ok, true)
    assert.equal(out.seat.temporary_availability, 'available')

    assert.deepEqual(out.capabilities.stream_read, {
      status: CAPABILITY_STATUS.SUPPORTED,
      available_now: true,
      reason: null,
      proof: { tool: 'stream_read', harness },
    })
    assert.deepEqual(out.capabilities.stream_answer, {
      status: CAPABILITY_STATUS.SUPPORTED,
      available_now: true,
      reason: null,
      proof: { tool: 'stream_send', harness },
    })
    assert.deepEqual(out.capabilities.approval_inspect_respond, {
      status: CAPABILITY_STATUS.SUPPORTED,
      available_now: true,
      reason: null,
      proof: { tool: expectedApprovalTool, harness },
    })

    for (const op of UNPUBLISHED_OPERATIONS) {
      assert.deepEqual(out.capabilities[op], {
        status: CAPABILITY_STATUS.UNAVAILABLE,
        available_now: false,
        reason: 'operation_unpublished',
        proof: { tool: null, harness: null },
      })
    }
  }
})

test('exists, state, pane_alive and harness_alive describe current state and temporary availability only', () => {
  const cases = [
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
    assert.equal(out.capabilities.stream_read.status, CAPABILITY_STATUS.SUPPORTED)
    assert.equal(out.capabilities.stream_read.available_now, false)
    assert.equal(out.capabilities.stream_read.reason, c.reason)
  }
})

test('positively identified older or unsupported contracts return unsupported rather than unavailable', () => {
  // Older resident Aiterm: stream_send exists with valid schema, but lacks expected_launch_id.
  const olderContract = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'codex-machine' }),
    runtime: makeRuntime({
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: releasedResidentTools({ withExpectedLaunchId: false }),
      },
    }),
  })
  assert.equal(olderContract.capabilities.stream_read.status, CAPABILITY_STATUS.SUPPORTED)
  assert.equal(olderContract.capabilities.stream_answer.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.equal(olderContract.capabilities.stream_answer.reason, 'contract_missing_expected_launch_id')
  assert.equal(olderContract.capabilities.stream_answer.available_now, false)

  // Resident tools/list omits stream_read/stream_send entirely.
  const missingTools = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'claude-machine' }),
    runtime: makeRuntime({
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: releasedResidentTools({ omit: ['stream_read', 'stream_send'] }),
      },
    }),
  })
  assert.equal(missingTools.capabilities.stream_read.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.equal(missingTools.capabilities.stream_read.reason, 'tool_absent')
  assert.equal(missingTools.capabilities.stream_answer.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.equal(missingTools.capabilities.stream_answer.reason, 'tool_absent')
  assert.equal(missingTools.capabilities.approval_inspect_respond.status, CAPABILITY_STATUS.SUPPORTED)

  // Known TUI harnesses: stream ops unsupported; Claude/Codex keep approval, Grok/Cursor/Antigravity lack approval.
  const claudeTui = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'claude-code', pane_alive: true }),
    runtime: makeRuntime(),
  })
  assert.equal(claudeTui.capabilities.stream_read.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.equal(claudeTui.capabilities.stream_read.reason, 'harness_unsupported')
  assert.equal(claudeTui.capabilities.stream_answer.status, CAPABILITY_STATUS.UNSUPPORTED)
  assert.equal(claudeTui.capabilities.approval_inspect_respond.status, CAPABILITY_STATUS.SUPPORTED)
  assert.equal(claudeTui.capabilities.approval_inspect_respond.proof.tool, 'claude_approval')

  for (const harness of ['grok-cli', 'cursor-cli', 'antigravity-cli']) {
    const out = normalizeSeatCapabilities({
      binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
      observe: makeObserve({ harness, pane_alive: true }),
      runtime: makeRuntime(),
    })
    assert.equal(out.capabilities.stream_read.status, CAPABILITY_STATUS.UNSUPPORTED)
    assert.equal(out.capabilities.stream_answer.status, CAPABILITY_STATUS.UNSUPPORTED)
    assert.equal(out.capabilities.approval_inspect_respond.status, CAPABILITY_STATUS.UNSUPPORTED)
    assert.equal(out.capabilities.approval_inspect_respond.reason, 'harness_unsupported')
  }
})

test('missing/failed schema, different generation, and routed seat with gateway-only evidence are unavailable', () => {
  // Failed tools/list probe
  const failedProbe = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve(),
    runtime: { route: 'local', generation: GENERATION, toolsList: { ok: false, error: 'timeout' } },
  })
  assert.equal(failedProbe.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(failedProbe.capabilities.stream_read.reason, 'runtime_tools_list_unavailable')

  // Generic tool names present but inputSchema missing
  const missingSchema = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve(),
    runtime: makeRuntime({
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: [{ name: 'stream_read' }, { name: 'stream_send' }, { name: 'claude_approval' }],
      },
    }),
  })
  assert.equal(missingSchema.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(missingSchema.capabilities.stream_read.reason, 'tool_schema_missing')
  assert.equal(missingSchema.capabilities.stream_answer.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(missingSchema.capabilities.stream_answer.reason, 'tool_schema_missing')
  assert.equal(missingSchema.capabilities.approval_inspect_respond.status, CAPABILITY_STATUS.UNAVAILABLE)

  // Different generation between binding and runtime tools/list
  const wrongGen = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve(),
    runtime: makeRuntime({
      generation: 'gen-older-00',
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: 'gen-older-00',
        tools: releasedResidentTools(),
      },
    }),
  })
  assert.equal(wrongGen.evidence.runtime.ok, false)
  assert.equal(wrongGen.evidence.runtime.reason, 'runtime_generation_mismatch')
  assert.equal(wrongGen.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(wrongGen.capabilities.stream_answer.status, CAPABILITY_STATUS.UNAVAILABLE)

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
        tools: releasedResidentTools(),
      },
    },
  })
  assert.equal(gatewayOnly.evidence.runtime.ok, false)
  assert.equal(gatewayOnly.evidence.runtime.reason, 'routed_seat_gateway_evidence_only')
  assert.equal(gatewayOnly.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)

  // Routed remote seat WITH resident tool evidence succeeds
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
        tools: releasedResidentTools(),
      },
    },
  })
  assert.equal(remoteResident.evidence.runtime.ok, true)
  assert.equal(remoteResident.capabilities.stream_read.status, CAPABILITY_STATUS.SUPPORTED)
})

test('seat evidence binding mismatches and unreleased harnesses stay unavailable', () => {
  const wrongSchema = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ schema: 'aiterm.pty-observe-result.v0' }),
    runtime: makeRuntime(),
  })
  assert.equal(wrongSchema.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(wrongSchema.capabilities.stream_read.reason, 'seat_observe_schema_invalid')

  const wrongSession = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ session_id: 'other-seat' }),
    runtime: makeRuntime(),
  })
  assert.equal(wrongSession.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(wrongSession.capabilities.stream_read.reason, 'seat_observe_session_mismatch')

  const nullLaunch = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ launch_id: null }),
    runtime: makeRuntime(),
  })
  assert.equal(nullLaunch.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(nullLaunch.capabilities.stream_read.reason, 'seat_observe_launch_mismatch')

  const mismatchedLaunch = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ launch_id: 'ffffffffffffffffffffffffffffffff' }),
    runtime: makeRuntime(),
  })
  assert.equal(mismatchedLaunch.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(mismatchedLaunch.capabilities.stream_read.reason, 'seat_observe_launch_mismatch')

  // Unreleased harness (not in RELEASED_HARNESSES) must not be guessed as supported or unsupported
  const unreleased = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'cursor-machine' }),
    runtime: makeRuntime(),
  })
  assert.equal(unreleased.capabilities.stream_read.status, CAPABILITY_STATUS.UNAVAILABLE)
  assert.equal(unreleased.capabilities.stream_read.reason, 'harness_unreleased')
})

test('generic tool name, member setting, package number, and wait receipt cannot prove any action', () => {
  const out = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    // Missing valid observe, only non-proof hints supplied
    observe: null,
    runtime: {
      route: 'local',
      generation: GENERATION,
      packageVersion: '0.70.999',
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: [
          { name: 'stream_read' },
          { name: 'stream_send' },
          { name: 'claude_approval' },
          { name: 'agent_configure' },
        ],
      },
    },
    memberSetting: { harness: 'claude-machine', machineMode: true },
    packageVersion: '0.70.999',
    waitReceipt: { schema: 'aiterm.wait-result.v1', session_id: SESSION_ID, launch_id: LAUNCH_ID, harness: 'claude-machine' },
  })

  for (const [op, entry] of Object.entries(out.capabilities)) {
    assert.equal(entry.status, CAPABILITY_STATUS.UNAVAILABLE, `${op} must remain unavailable without valid proof`)
    assert.equal(entry.available_now, false)
    assert.deepEqual(entry.proof, { tool: null, harness: null })
  }

  // Even WITH valid seat + full resident toolsList, non-proof hints cannot promote unpublished T3 operations.
  const withValidSeat = normalizeSeatCapabilities({
    binding: { session_id: SESSION_ID, launch_id: LAUNCH_ID, generation: GENERATION },
    observe: makeObserve({ harness: 'claude-machine' }),
    runtime: makeRuntime({ packageVersion: '0.70.999' }),
    memberSetting: { harness: 'claude-machine', machineMode: true, allowRevert: true },
    packageVersion: '0.70.999',
    waitReceipt: { schema: 'aiterm.wait-result.v1', session_id: SESSION_ID, launch_id: LAUNCH_ID, harness: 'claude-machine' },
  })
  for (const op of UNPUBLISHED_OPERATIONS) {
    assert.equal(withValidSeat.capabilities[op].status, CAPABILITY_STATUS.UNAVAILABLE)
    assert.equal(withValidSeat.capabilities[op].reason, 'operation_unpublished')
  }
})
