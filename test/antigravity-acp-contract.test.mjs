import assert from 'node:assert/strict'
import test from 'node:test'
import { MachineStreamReaders } from '../src/machine-stream-reader.mjs'
import { normalizeSeatCapabilities } from '../src/execution-seat-capabilities.mjs'

// Published Aiterm v0.70.126 antigravity-machine (ACP v1) contract fixtures
// for BellTeam execution wiring (cm-five-adopt-kiro, Antigravity-first slice).
// Scope: test/antigravity-acp-contract.test.mjs only. Synthetic data; no login,
// live seat, network, or private service dependencies.

const SESSION_NAME = 'bot-agy-contract-fixture'
const BOT = { id: 'bot-agy-fixture' }
const GENERATION = 'gen-agy-v070126'
const VENDOR_SESSION_ID = '243dc071-fbfc-418f-9c52-747528589ec4'
const LAUNCH_1 = '448e5839a1b2c3d4e5f60718293a4b5c'
const LAUNCH_2 = '1ea1f1e4f6e5d4c3b2a1908172635445'

// Exact public MCP shapes documented in aiterm-mcp@v0.70.126:
// - docs/architecture/antigravity-machine-adapter.md
// - docs/architecture/acp-machine-stream.md
export const ANTIGRAVITY_V070126_FIXTURES = Object.freeze({
  minReceiverVersion: '0.70.126',
  unsupportedParameters: Object.freeze(['fork_from', 'fast']),
  launchFresh: Object.freeze({
    tool: 'agent_launch',
    arguments: Object.freeze({
      session_name: SESSION_NAME,
      harness: 'antigravity-machine',
      write_scope: 'read-only',
      effort: 'high',
    }),
    result: Object.freeze({
      ok: true,
      session_name: SESSION_NAME,
      harness: 'antigravity-machine',
      launch_id: LAUNCH_1,
      vendor_session_id: VENDOR_SESSION_ID,
      resumed: false,
      mode: 'plan',
    }),
  }),
  dispatchAndComplete: Object.freeze({
    sendTool: 'pty_send',
    sendArguments: Object.freeze({
      session_name: SESSION_NAME,
      text: 'Reply with AGY_T1_OK',
    }),
    sendReceipt: Object.freeze({
      ok: true,
      session_name: SESSION_NAME,
      harness: 'antigravity-machine',
      launch_id: LAUNCH_1,
      prompt_id: 'prompt-001',
      event_cursor: 12,
    }),
    completionLine: JSON.stringify({
      aiterm: 'prompt_completed',
      launch_id: LAUNCH_1,
      prompt_id: 'prompt-001',
      stop_reason: 'end_turn',
    }),
  }),
  wakeSameConversation: Object.freeze({
    tool: 'agent_launch',
    arguments: Object.freeze({
      session_name: SESSION_NAME,
      harness: 'antigravity-machine',
      resume_session_id: VENDOR_SESSION_ID,
    }),
    result: Object.freeze({
      ok: true,
      session_name: SESSION_NAME,
      harness: 'antigravity-machine',
      launch_id: LAUNCH_2,
      vendor_session_id: VENDOR_SESSION_ID,
      resumed: true,
    }),
  }),
  pendingPermission: Object.freeze({
    request_id: 'acp-perm-native-9001',
    title: 'Run shell command',
    options: Object.freeze([
      Object.freeze({ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }),
      Object.freeze({ optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' }),
    ]),
  }),
  permissionReply: Object.freeze({
    tool: 'stream_send',
    arguments: Object.freeze({
      session_name: SESSION_NAME,
      expected_launch_id: LAUNCH_2,
      lines: Object.freeze([
        JSON.stringify({
          type: 'response',
          request_id: 'acp-perm-native-9001',
          result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
        }),
      ]),
    }),
  }),
})

function v070126PublicTools() {
  return [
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
          expected_launch_id: { type: 'string' },
          lines: { type: 'array', items: { type: 'string' } },
        },
        required: ['session_id', 'lines'],
      },
    },
  ]
}

test('public v0.70.126 Antigravity fixture uses exact public MCP shapes without private CLI flags', () => {
  const { launchFresh, dispatchAndComplete, wakeSameConversation, permissionReply, unsupportedParameters } = ANTIGRAVITY_V070126_FIXTURES

  assert.equal(launchFresh.arguments.session_name, SESSION_NAME)
  assert.equal('host_args' in launchFresh.result, false)
  assert.equal('auth_method' in launchFresh.result, false)
  assert.deepEqual(unsupportedParameters, ['fork_from', 'fast'])

  const completed = JSON.parse(dispatchAndComplete.completionLine)
  assert.equal(completed.aiterm, 'prompt_completed')
  assert.equal(typeof dispatchAndComplete.sendReceipt.event_cursor, 'number')

  assert.equal(wakeSameConversation.result.vendor_session_id, launchFresh.result.vendor_session_id)
  assert.notEqual(wakeSameConversation.result.launch_id, launchFresh.result.launch_id)

  const reply = JSON.parse(permissionReply.arguments.lines[0])
  assert.deepEqual(reply, {
    type: 'response',
    request_id: 'acp-perm-native-9001',
    result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
  })
  assert.equal(permissionReply.arguments.expected_launch_id, LAUNCH_2)
})

test('real BellTeam consumer normalizeSeatCapabilities fails closed on unwired antigravity-machine without advertising unsupported operations', () => {
  const result = normalizeSeatCapabilities({
    binding: { session_id: SESSION_NAME, launch_id: LAUNCH_1, generation: GENERATION },
    observe: {
      schema: 'aiterm.observe.v1',
      session_id: SESSION_NAME,
      observed_at: '2026-11-29T10:50:00.000Z',
      exists: true,
      harness: 'antigravity-machine',
      launch_id: LAUNCH_1,
      state: 'idle',
      reason: 'idle',
      pane_alive: null,
      harness_alive: true,
    },
    runtime: {
      route: 'local',
      generation: GENERATION,
      toolsList: {
        ok: true,
        scope: 'resident',
        generation: GENERATION,
        tools: v070126PublicTools(),
      },
    },
  })

  // Before cm-antigravity-machine-source-kiro wires antigravity-machine,
  // normalizeSeatCapabilities must not advertise unsupported controls (including fork/fast).
  assert.equal(result.operations?.fork?.status !== 'supported', true)
  assert.equal(result.operations?.fast?.status !== 'supported', true)
})

test('real BellTeam consumer MachineStreamReaders drains previous launch, switches to current_launch_id, and relays state.pending over mocked MCP boundary', async () => {
  const { pendingPermission, dispatchAndComplete } = ANTIGRAVITY_V070126_FIXTURES
  const calls = []
  const ingested = []
  let pollIndex = 0
  const responses = [
    // Segment 1: previous launch drains to at_end while current_launch_id is already LAUNCH_2.
    {
      structuredContent: {
        session_id: SESSION_NAME,
        harness: 'claude-machine',
        launch_id: LAUNCH_1,
        current_launch_id: LAUNCH_2,
        cursor: '13',
        at_end: true,
        lines: [dispatchAndComplete.completionLine],
        state: { state: 'idle', pending: [] },
      },
    },
    // Segment 2: reader resets cursor to null and reads LAUNCH_2 with a pending permission.
    {
      structuredContent: {
        session_id: SESSION_NAME,
        harness: 'claude-machine',
        launch_id: LAUNCH_2,
        current_launch_id: LAUNCH_2,
        cursor: '1',
        at_end: true,
        lines: [],
        state: { state: 'waiting_permission', pending: [pendingPermission] },
      },
    },
  ]

  let readers
  const client = {
    async call(tool, args) {
      calls.push({ tool, args })
      if (tool !== 'stream_read') throw new Error(`unexpected MCP tool: ${tool}`)
      const reply = responses[pollIndex++]
      if (!reply) {
        readers.stop(SESSION_NAME)
        return { structuredContent: { session_id: SESSION_NAME, cursor: '1', at_end: true, lines: [], state: { state: 'exited', pending: [] } } }
      }
      return reply
    },
  }
  const port = {
    harnessIdentity: true,
    displayFromStream: true,
    cursor: async () => ({ session: SESSION_NAME, cursor: '12' }),
    ingest: async envelope => {
      ingested.push(envelope)
      if (ingested.length >= 2) readers.stop(SESSION_NAME)
      return { status: 'stored' }
    },
  }

  readers = new MachineStreamReaders({ client, port, sleep: async () => {} })
  readers.start(BOT, SESSION_NAME, { harness: 'claude-machine', launchId: LAUNCH_2 })

  for (let i = 0; i < 60 && ingested.length < 2; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  readers.stopAll()

  assert.equal(calls.length >= 2, true)
  assert.equal(calls[0].tool, 'stream_read')
  assert.equal(calls[0].args.session_id, SESSION_NAME)
  assert.equal(calls[0].args.cursor, '12')
  // After draining LAUNCH_1 (at_end && launch_id !== current_launch_id), the reader resets cursor to read LAUNCH_2.
  assert.equal('cursor' in calls[1].args, false)

  assert.equal(ingested.length, 2)
  assert.equal(ingested[0].launch_id, LAUNCH_1)
  assert.equal(ingested[0].current_launch_id, LAUNCH_2)
  assert.equal(ingested[0].lines[0], dispatchAndComplete.completionLine)
  assert.equal(ingested[1].launch_id, LAUNCH_2)
  assert.equal(ingested[1].current_launch_id, LAUNCH_2)
  assert.equal(ingested[1].state.pending[0].request_id, 'acp-perm-native-9001')
})
