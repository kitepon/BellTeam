import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AitermClient } from '../src/aiterm-client.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'

// aiterm-mcp >= 0.70.134: a member's own main launch (normal and fallback) is resident; terminal-bound launches omit it.
test('main launches pass seat_role resident; terminal-bound launches omit it', async t => {
  const project = await mkdtemp(join(tmpdir(), 'resident-role-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const calls = []
  const client = { async call(tool, args) {
    if (tool !== 'agent_launch') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: args.session_id, exists: false, state: 'missing', launch_id: null } }
    calls.push(args)
    return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, harness: args.harness, launch_id: 'a'.repeat(32),
      startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
  } }
  const mk = (id, harness) => {
    const transport = new AitermTransport({ runtimeLaunchesPath: join(project, `${id}.json`), handoffContext: async () => '', captureRuntime: async () => ({ generation: 'g' }), client })
    t.after(() => transport.close())
    return [transport, { id, session: id, harness, project, model: 'm' }]
  }
  const [normal, bot] = mk('bot-n', 'antigravity')
  await normal.wakeNow(bot)
  assert.equal(calls.at(-1).seat_role, 'resident')
  // fallback seat: the recorded fallback launches Antigravity through the same wakeNow
  const [fb, home] = mk('bot-f', 'claude')
  home.session = `bot-f-1st-fallback${'f'.repeat(32)}`
  fb.runtimeLaunches = { [home.session]: { fallback: { home: { harness: 'claude', model: 'm', reasoningEffort: null }, index: 1,
    steps: [{ harness: 'claude', model: 'm' }, { harness: 'antigravity', model: 't' }] } } }
  await fb.wakeNow(home)
  assert.equal(calls.at(-1).seat_role, 'resident')
  assert.equal(calls.at(-1).harness, 'antigravity-machine')
  // a terminal-bound member's receiver version is unknown: no seat_role (an older receiver refuses it)
  const [remote, far] = mk('bot-r', 'antigravity')
  assert.equal(Object.hasOwn(calls.at(-1), 'seat_role'), true)
  calls.length = 0
  await remote.wakeNow({ ...far, terminalId: 'macbook', projectRoot: '/Users/x/p' }).catch(() => {})
  assert.deepEqual(calls.filter(args => Object.hasOwn(args, 'seat_role')), [])
})

// Rabbit 2026-11-30: trace the ordinary local Antigravity wake down to the SDK callTool that Aiterm receives.
test('an ordinary local Antigravity wake delivers seat_role resident unchanged to Aiterm callTool', async t => {
  const project = await mkdtemp(join(tmpdir(), 'resident-trace-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  const client = new AitermClient()
  const sent = []
  client.launchOptions = async () => ({})
  client.client = {
    request: async () => ({ tools: [{ name: 'agent_launch', inputSchema: { properties: {
      harness: { enum: ['antigravity-machine'] }, auto_approve: { type: 'boolean' }, seat_role: { enum: ['delegated', 'resident'] } } } }] }),
    callTool: async ({ arguments: args }) => { sent.push(args); return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name,
      harness: 'antigravity-machine', startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } } },
  }
  const transport = new AitermTransport({ client, runtimeLaunchesPath: join(project, 'l.json'), handoffContext: async () => '', captureRuntime: async () => ({ generation: 'g' }) })
  t.after(() => transport.close())
  await transport.wakeNow({ id: 'bot-agy', session: 'bot-agy', harness: 'antigravity', project, reasoningEffort: 'medium' })
  const launch = sent.find(args => args.harness === 'antigravity-machine')
  assert.equal(launch?.seat_role, 'resident')
})
