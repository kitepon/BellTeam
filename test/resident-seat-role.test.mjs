import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AitermClient } from '../src/aiterm-client.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'

// Owner 2026-11-30: BellTeam launches keep Aiterm's existing reporting wording, so no launch asks for seat_role.
test('local normal, fallback and resume launches carry no seat_role', async t => {
  const project = await mkdtemp(join(tmpdir(), 'no-seat-role-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const launches = []
  const client = { launchOptions: async () => ({}), async call(tool, args) {
    if (tool !== 'agent_launch') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: args.session_id, exists: false, state: 'missing', launch_id: null } }
    launches.push(args)
    return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, harness: args.harness, launch_id: 'a'.repeat(32),
      startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
  } }
  const mk = id => {
    const transport = new AitermTransport({ runtimeLaunchesPath: join(project, `${id}.json`), handoffContext: async () => '', captureRuntime: async () => ({ generation: 'g' }), client })
    t.after(() => transport.close())
    return transport
  }
  await mk('bot-n').wakeNow({ id: 'bot-n', session: 'bot-n', harness: 'antigravity', project, model: 'm' })
  const fb = mk('bot-f'), home = { id: 'bot-f', session: `bot-f-1st-fallback${'f'.repeat(32)}`, harness: 'claude', project, model: 'm' }
  fb.runtimeLaunches = { [home.session]: { fallback: { home: { harness: 'claude', model: 'm', reasoningEffort: null }, index: 1,
    steps: [{ harness: 'claude', model: 'm' }, { harness: 'antigravity', model: 't' }] } } }
  await fb.wakeNow(home)
  assert.equal(launches.length, 2)
  assert.deepEqual(launches.filter(args => Object.hasOwn(args, 'seat_role')), [])
})

// The provider's optional capability stays usable by a caller: passed when listed, dropped when not.
test('AitermClient passes seat_role only to an Aiterm whose agent_launch lists it', async () => {
  const sent = []
  const sdk = listed => ({
    request: async () => ({ tools: [{ name: 'agent_launch', inputSchema: { properties: listed ? { seat_role: { enum: ['delegated', 'resident'] } } : {} } }] }),
    callTool: async ({ arguments: args }) => { sent.push(args); return { content: [] } },
  })
  for (const listed of [false, true]) {
    const client = new AitermClient()
    client.client = sdk(listed)
    await client.call('agent_launch', { harness: 'claude-code', seat_role: 'resident' })
  }
  assert.deepEqual(sent.map(args => args.seat_role), [undefined, 'resident'])
})
