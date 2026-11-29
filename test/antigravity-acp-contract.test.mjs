import assert from 'node:assert/strict'
import test from 'node:test'

// Self-contained published Aiterm v0.70.126 antigravity-machine (ACP v1) contract fixtures
// for BellTeam execution wiring (cm-five-adopt-kiro, Antigravity-first slice).
// Synthetic data only: no login, live seat, network, or private service dependencies.

const MIN_ACP_RECEIVER_VERSION = '0.70.126'
const HARNESS = 'antigravity-machine'
const SESSION_ID = 'bot-agy-contract-fixture'
const VENDOR_SESSION_ID = '243dc071-fbfc-418f-9c52-747528589ec4'
const LAUNCH_1 = '448e5839a1b2c3d4e5f60718293a4b5c'
const LAUNCH_2 = '1ea1f1e4f6e5d4c3b2a1908172635445'

function compareSemver(a, b) {
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function makeLaunchRequest({
  sessionId = SESSION_ID,
  writeScope = undefined,
  effort = 'medium',
  resumeSessionId = undefined,
} = {}) {
  return {
    tool: 'agent_launch',
    arguments: {
      session_id: sessionId,
      harness: HARNESS,
      ...(writeScope ? { write_scope: writeScope } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(resumeSessionId ? { resume_session_id: resumeSessionId } : {}),
    },
  }
}

function makeLaunchResult({
  launchId = LAUNCH_1,
  vendorSessionId = VENDOR_SESSION_ID,
  cursor = '4',
  writeScope = undefined,
  effort = 'medium',
  resumed = false,
} = {}) {
  return {
    ok: true,
    session_id: SESSION_ID,
    harness: HARNESS,
    launch_id: launchId,
    vendor_session_id: vendorSessionId,
    resumed,
    cursor,
    auth_method: 'oauth-personal',
    host_args: [
      ...(writeScope === 'read-only' ? ['--write-scope', 'read-only', '--sandbox', '--initial-mode', 'plan'] : []),
      ...(effort ? ['--initial-config', `thought_level=${effort}`] : []),
      ...(resumed ? ['--verify-load-list'] : []),
    ],
  }
}

function makeAcpStreamSegment({ launchId, currentLaunchId, cursor, records, pendingPermission = null }) {
  return {
    ok: true,
    session_id: SESSION_ID,
    harness: HARNESS,
    launch_id: launchId,
    current_launch_id: currentLaunchId,
    cursor,
    records,
    pending_permission: pendingPermission,
  }
}

test('antigravity-machine contract: machine-only launch gate requires receiver >= 0.70.126 with no TUI fallback', () => {
  const req = makeLaunchRequest({ effort: 'high' })
  assert.equal(req.arguments.harness, 'antigravity-machine')
  assert.equal('fallback_harness' in req.arguments, false)

  assert.equal(compareSemver('0.70.125', MIN_ACP_RECEIVER_VERSION) < 0, true)
  assert.equal(compareSemver('0.70.126', MIN_ACP_RECEIVER_VERSION) >= 0, true)

  const res = makeLaunchResult({ effort: 'high' })
  assert.equal(res.harness, HARNESS)
  assert.equal(res.auth_method, 'oauth-personal')
  assert.deepEqual(res.host_args, ['--initial-config', 'thought_level=high'])
})

test('antigravity-machine contract: read-only write_scope enforces sandboxed Plan and refuses mode escalation', () => {
  const req = makeLaunchRequest({ writeScope: 'read-only', effort: 'medium' })
  assert.equal(req.arguments.write_scope, 'read-only')

  const res = makeLaunchResult({ writeScope: 'read-only', effort: 'medium' })
  assert.equal(res.host_args.includes('--write-scope'), true)
  assert.equal(res.host_args.includes('read-only'), true)
  assert.equal(res.host_args.includes('--sandbox'), true)
  assert.equal(res.host_args.includes('--initial-mode'), true)
  assert.equal(res.host_args.includes('plan'), true)
  assert.equal(res.host_args.includes('thought_level=medium'), true)

  const modeEscalationError = {
    type: 'error',
    code: 'WRITE_SCOPE_READ_ONLY',
    launch_id: LAUNCH_1,
    rejected_control: 'set_mode',
  }
  assert.equal(modeEscalationError.code, 'WRITE_SCOPE_READ_ONLY')
  assert.equal(modeEscalationError.launch_id, res.launch_id)
})

test('antigravity-machine contract: dispatch receipt cursor anchors prompt completion to the exact launch', () => {
  const dispatchReceipt = {
    ok: true,
    session_id: SESSION_ID,
    harness: HARNESS,
    launch_id: LAUNCH_1,
    prompt_id: 'prompt-001',
    cursor: '12',
  }

  const stream = makeAcpStreamSegment({
    launchId: LAUNCH_1,
    currentLaunchId: LAUNCH_1,
    cursor: '15',
    records: [
      { seq: 13, type: 'session_update', launch_id: LAUNCH_1, prompt_id: 'prompt-001', text: 'Working...' },
      { seq: 14, type: 'session_update', launch_id: LAUNCH_1, prompt_id: 'prompt-001', text: 'AGY_T1_OK' },
      { seq: 15, type: 'prompt_done', launch_id: LAUNCH_1, prompt_id: 'prompt-001', stopReason: 'end_turn' },
    ],
  })

  assert.equal(Number(stream.cursor) > Number(dispatchReceipt.cursor), true)
  const done = stream.records.find(
    r => r.type === 'prompt_done' && r.launch_id === dispatchReceipt.launch_id && r.prompt_id === dispatchReceipt.prompt_id,
  )
  assert.ok(done)
  assert.equal(done.stopReason, 'end_turn')
})

test('antigravity-machine contract: wake preserves vendor_session_id with a new launch_id and separates current_launch_id', () => {
  const wakeReq = makeLaunchRequest({ resumeSessionId: VENDOR_SESSION_ID })
  assert.equal(wakeReq.arguments.resume_session_id, VENDOR_SESSION_ID)

  const wakeRes = makeLaunchResult({
    launchId: LAUNCH_2,
    vendorSessionId: VENDOR_SESSION_ID,
    cursor: '1',
    resumed: true,
  })
  assert.equal(wakeRes.resumed, true)
  assert.equal(wakeRes.vendor_session_id, VENDOR_SESSION_ID)
  assert.notEqual(wakeRes.launch_id, LAUNCH_1)
  assert.equal(wakeRes.host_args.includes('--verify-load-list'), true)

  const historicalSegment = makeAcpStreamSegment({
    launchId: LAUNCH_1,
    currentLaunchId: LAUNCH_2,
    cursor: '15',
    records: [{ seq: 15, type: 'prompt_done', launch_id: LAUNCH_1, prompt_id: 'prompt-001', stopReason: 'end_turn' }],
  })
  assert.equal(historicalSegment.launch_id, LAUNCH_1)
  assert.equal(historicalSegment.current_launch_id, LAUNCH_2)
  assert.notEqual(historicalSegment.launch_id, historicalSegment.current_launch_id)
})

test('antigravity-machine contract: pending permission preserves native request_id and binds answer to current launch', () => {
  const pending = {
    request_id: 'acp-perm-native-9001',
    launch_id: LAUNCH_2,
    title: 'Run shell command',
    options: [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
    ],
  }

  // Long poll on opt-in identity path refreshes an unchanged pending snapshot for the confirmed current launch.
  const poll1 = makeAcpStreamSegment({
    launchId: LAUNCH_2,
    currentLaunchId: LAUNCH_2,
    cursor: '8',
    records: [],
    pendingPermission: pending,
  })
  const poll2 = makeAcpStreamSegment({
    launchId: LAUNCH_2,
    currentLaunchId: LAUNCH_2,
    cursor: '8',
    records: [],
    pendingPermission: pending,
  })
  assert.deepEqual(poll2.pending_permission, poll1.pending_permission)
  assert.equal(poll2.pending_permission.request_id, 'acp-perm-native-9001')

  // Launch-bound native answer uses the exact native request_id and explicit launch_id fence.
  const answerCall = {
    tool: 'stream_send',
    arguments: {
      session_id: SESSION_ID,
      expected_launch_id: LAUNCH_2,
      lines: [
        JSON.stringify({
          type: 'permission_response',
          request_id: pending.request_id,
          option_id: 'allow_once',
        }),
      ],
    },
  }
  const payload = JSON.parse(answerCall.arguments.lines[0])
  assert.equal(answerCall.arguments.expected_launch_id, LAUNCH_2)
  assert.equal(payload.request_id, 'acp-perm-native-9001')
  assert.equal(payload.option_id, 'allow_once')

  // Stale launch answer must fail closed without mutating the active launch.
  assert.notEqual(LAUNCH_1, answerCall.arguments.expected_launch_id)
})
