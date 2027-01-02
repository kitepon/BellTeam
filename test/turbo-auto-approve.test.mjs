import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AitermTransport } from '../src/aiterm-transport.mjs'

// seat-capabilities.md "Turbo baseline" (Owner 2026-12-27: Cursor asked for every tool call although Turbo was on).
async function fake(t, { provider = 'cursor', runtimeMode = 'turbo', hibernated = false, resumeError = null, ignoreControl = false, onLaunch = () => {} } = {}) {
  const project = await mkdtemp(join(tmpdir(), 'turbo-'))
  const bot = { id: 'bot-t', session: 'bot-t', harness: provider, project, runtimeMode }
  const calls = [], seat = { approve: false, state: hibernated ? 'hibernated' : 'idle' }
  const transport = new AitermTransport({ runtimeLaunchesPath: join(project, 'launches.json'), handoffContext: async () => '',
    resolveBot: () => bot, captureRuntime: async () => ({ generation: 'g' }), client: { async call(name, args) {
      if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: 'bot-t', exists: true, state: seat.state, harness: `${provider}-machine`, launch_id: 'a'.repeat(32) } }
      if (name === 'stream_read') return { structuredContent: { state: { effective: { mode: 'agent', auto_approve: seat.approve } } } }
      if (name === 'stream_send') {
        for (const { request } of args.lines) if (request.subtype === 'set_auto_approve') { calls.push(`approve:${request.enabled}`); if (!ignoreControl) seat.approve = request.enabled }
        return {}
      }
      calls.push(name)
      if (name === 'agent_launch') {
        onLaunch(bot)
        if (resumeError) throw resumeError
        Object.assign(seat, { approve: false, state: 'idle' })
        return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, harness: args.harness,
          launch_id: 'a'.repeat(32), startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
      }
      return {}
    } } })
  transport.sendToSession = async () => { calls.push('send'); return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: {} } } }
  transport.imageFiles = async () => []
  transport.removeRetainedImages = async () => {}
  transport.seatTargetChanged = async () => false
  transport.seatRulesChanged = async () => false
  transport.runtimeLaunches = { 'bot-t': { machine: true, harness: `${provider}-cli`, botId: 'bot-t' } }
  t.after(async () => { await transport.close(); await rm(project, { recursive: true, force: true }) })
  return { transport, bot, calls, seat }
}

test('a wake and a restart-resume of a Turbo cursor/grok seat turn auto approval on', async t => {
  for (const provider of ['cursor', 'grok']) {
    const { transport, bot, calls, seat } = await fake(t, { provider })
    await transport.wakeNow(bot)
    assert.deepEqual(calls.slice(-2), ['agent_launch', 'approve:true'])
    seat.approve = false
    await transport.resumePreviouslyActive(bot, { harness: `${provider}-machine`, sessionId: 'bot-t', launchId: 'a'.repeat(32) })
    assert.equal(seat.approve, true)
  }
})

test('a hibernated seat is resumed and told before the words are sent', async t => {
  const { transport, bot, calls } = await fake(t, { hibernated: true })
  await transport.dispatch(bot, 'hi', [])
  assert.deepEqual(calls, ['agent_launch', 'approve:true', 'send'])
})

test('a refused resume or an ineffective control keeps the seat and still sends', async t => {
  const refused = await fake(t, { hibernated: true, resumeError: Object.assign(new Error('x'), { code: 'AGENT_RESUME_CONFLICT' }) })
  await refused.transport.dispatch(refused.bot, 'hi', [])
  assert.deepEqual(refused.calls, ['agent_launch', 'send', 'approve:true'])
  const deaf = await fake(t, { ignoreControl: true })
  await deaf.transport.wakeNow(deaf.bot)
  await deaf.transport.dispatch(deaf.bot, 'hi', [])
  assert.equal(deaf.calls.includes('send'), true)
  assert.equal(deaf.calls.includes('pty_close'), false)
})

test('a live seat that still asks is healed, a Supervised one is left asking', async t => {
  const live = await fake(t)
  await live.transport.dispatch(live.bot, 'hi', [])
  assert.deepEqual(live.calls, ['approve:true', 'send'])
  const supervised = await fake(t, { runtimeMode: 'supervised' })
  await supervised.transport.dispatch(supervised.bot, 'hi', [])
  assert.deepEqual(supervised.calls, ['send'])
})

test('Supervised chosen during the launch wins over the older Turbo', async t => {
  const { transport, bot, calls, seat } = await fake(t, { onLaunch: saved => { saved.runtimeMode = 'supervised' } })
  await transport.wakeNow({ ...bot })
  assert.equal(seat.approve, false)
  assert.equal(calls.includes('approve:true'), false)
})

test('a Turbo OpenCode seat that asks again is told to stop asking before the words are sent', async t => {
  const { transport, bot, calls } = await fake(t, { provider: 'opencode' })
  transport.runtimeLaunches['bot-t'].harness = 'opencode-machine'
  await transport.keepTurbo(bot, 'bot-t')
  assert.deepEqual(calls, ['approve:true'])
})
