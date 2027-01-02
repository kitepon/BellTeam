import assert from 'node:assert/strict'
import test from 'node:test'

import { bellTeamTools, callBellTeamTool, ownerSeatTools } from '../src/mcp-tools.mjs'

const BOT_ID = 'bot-11111111'
const registry = {
  get: id => id === BOT_ID ? { id, name: 'TestBot', project: '/tmp/test-bot' } : null,
  readCached: async () => {},
  refresh: async () => {},
}

test('spawn_clone is in bellTeamTools and excluded from ownerSeatTools', () => {
  assert.ok(bellTeamTools.some(t => t.name === 'spawn_clone'))
  assert.equal(ownerSeatTools.some(t => t.name === 'spawn_clone'), false)
})

test('spawn_clone refuses clone, fork, and matching session names with CLONE_RECURSION_REFUSED', async () => {
  let called = 0
  const seatClones = () => ({ launch: async () => { called += 1; return { accepted: true } } })
  for (const ctx of [
    { clone: { cloneId: 'c1', sessionName: `${BOT_ID}-clone-0123456789ab` } },
    { fork: true },
    { callerSession: `${BOT_ID}-clone-0123456789ab` },
    { callerSession: `${BOT_ID}-fork-0123456789ab` },
  ]) {
    await assert.rejects(
      () => callBellTeamTool({ name: 'spawn_clone', arguments: { mode: 'adhoc', title: 't', prompt: 'p' }, from: BOT_ID, registry, seatClones, ...ctx }),
      err => err.code === 'CLONE_RECURSION_REFUSED' && err.status === 403 && err.effect === 'not_started',
    )
  }
  assert.equal(called, 0)
})

test('spawn_clone validates mutually exclusive task/adhoc args and forwards to seatClones.launch', async () => {
  const calls = []
  const seatClones = () => ({ launch: async input => { calls.push(input); return { accepted: true, cloneId: 'c1' } } })

  await assert.rejects(
    () => callBellTeamTool({ name: 'spawn_clone', arguments: { mode: 'task', project: 'p', plan: 'pl', task: 't', title: 'mixed' }, from: BOT_ID, registry, seatClones }),
    err => err.code === 'CLONE_LAUNCH_INVALID' && err.status === 400,
  )
  await assert.rejects(
    () => callBellTeamTool({ name: 'spawn_clone', arguments: { mode: 'adhoc', title: 't', prompt: 'p', plan: 'mixed' }, from: BOT_ID, registry, seatClones }),
    err => err.code === 'CLONE_LAUNCH_INVALID' && err.status === 400,
  )

  await callBellTeamTool({
    name: 'spawn_clone',
    arguments: { mode: 'task', project: 'bellteam', plan: 'pl-1', task: 't-1', note: 'hi' },
    from: BOT_ID, callerSession: BOT_ID, registry, seatClones,
  })
  await callBellTeamTool({
    name: 'spawn_clone',
    arguments: { mode: 'adhoc', title: 'Check logs', prompt: 'Inspect errors', requestId: 'req-1' },
    from: BOT_ID, callerSession: BOT_ID, registry, seatClones,
  })

  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], {
    botId: BOT_ID, callerSession: BOT_ID, origin: 'manual', mode: 'task',
    task: { project: 'bellteam', plan: 'pl-1', task: 't-1', note: 'hi' },
  })
  assert.deepEqual(calls[1], {
    botId: BOT_ID, callerSession: BOT_ID, origin: 'manual', mode: 'adhoc',
    adhoc: { title: 'Check logs', prompt: 'Inspect errors', requestId: 'req-1' },
    reportBack: true,
  })
  assert.equal('dmOffload' in calls[0], false)
  assert.equal('dmOffload' in calls[1], false)
})

test('spawn_clone generates a unique requestId when omitted in adhoc mode', async () => {
  const calls = []
  const seatClones = () => ({ launch: async input => { calls.push(input); return { accepted: true, cloneId: 'c1' } } })
  await callBellTeamTool({
    name: 'spawn_clone',
    arguments: { mode: 'adhoc', title: 'Auto 1', prompt: 'Do work 1', reportBack: false },
    from: BOT_ID, callerSession: BOT_ID, registry, seatClones,
  })
  await callBellTeamTool({
    name: 'spawn_clone',
    arguments: { mode: 'adhoc', title: 'Auto 2', prompt: 'Do work 2' },
    from: BOT_ID, callerSession: BOT_ID, registry, seatClones,
  })
  assert.equal(calls.length, 2)
  assert.match(calls[0].adhoc.requestId, /^[0-9a-f-]{36}$/u)
  assert.match(calls[1].adhoc.requestId, /^[0-9a-f-]{36}$/u)
  assert.notEqual(calls[0].adhoc.requestId, calls[1].adhoc.requestId)
  assert.equal(calls[0].reportBack, false)
  assert.equal(calls[1].reportBack, true)
})

test('spawn_clone returns SEAT_CLONES_UNAVAILABLE when facade is absent', async () => {
  await assert.rejects(
    () => callBellTeamTool({ name: 'spawn_clone', arguments: { mode: 'adhoc', title: 't', prompt: 'p' }, from: BOT_ID, registry, seatClones: () => null }),
    err => err.code === 'SEAT_CLONES_UNAVAILABLE' && err.status === 503 && err.effect === 'not_started',
  )
})
