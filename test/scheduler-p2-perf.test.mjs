import test from 'node:test'
import assert from 'node:assert/strict'
import { BotScheduler } from '../src/scheduler.mjs'

const bots = n => Array.from({ length: n }, (_, i) => ({ id: `bot-${i}`, project: `/tmp/p${i}` }))

test('a command schedule whose previous run is alive is skipped, not started again', async () => {
  const bot = bots(1)[0]
  const schedule = { id: 's1', enabled: true, kind: 'cron', command: 'sleep', nextRunAt: '2000-01-01T00:00:00Z' }
  let started = 0
  const registry = { refresh: async () => {}, values: () => [bot], get: () => bot, listSchedules: async () => [schedule], claimDue: async () => schedule }
  const scheduler = new BotScheduler({ registry, messenger: {}, runCommand: () => { started++; return new Promise(() => {}) } })
  for (let i = 0; i < 5; i++) await scheduler.runDue(new Date())
  assert.equal(started, 1)
  assert.equal(scheduler.commandJobs.size, 1)
})

test('the nightly restart check runs after due schedules with bounded concurrency, and prefers the cached roster', async () => {
  const list = bots(40)
  let live = 0, max = 0, cached = 0, refreshed = 0
  const registry = { refresh: async () => { refreshed++ }, readCached: async () => { cached++ }, values: () => list, get: () => null, listSchedules: async () => [] }
  const transport = { isIdle: () => true, isRunning: async () => true, restartIfIdle: async () => { live++; max = Math.max(max, live); await new Promise(r => setTimeout(r, 5)); live-- } }
  const scheduler = new BotScheduler({ registry, messenger: {}, transport, completedTurns: async () => 1e6 })
  await scheduler.runDue(new Date('2026-12-06T18:00:00Z'))
  assert.ok(max > 1 && max <= 8, `max concurrent ${max}`)
  assert.equal(cached, 1)
  assert.equal(refreshed, 0)
})

test('a due check reads every owner in one call; an owner the answer leaves out is read alone', async () => {
  const list = bots(200), calls = { all: 0, one: [] }
  const registry = { refresh: async () => {}, values: () => list, get: () => null,
    listAllSchedules: async () => { calls.all++; return list.slice(0, 199).map(bot => ({ id: bot.id, schedules: [] })) },
    listSchedules: async id => { calls.one.push(id); return [] } }
  const scheduler = new BotScheduler({ registry, messenger: {} })
  await scheduler.runDue(new Date('2026-12-06T03:00:00Z'))
  assert.deepEqual(calls, { all: 1, one: ['bot-199'] })
})

test('an after-turn run for every Bot reads them in one call; a run for named Bots reads only those', async () => {
  const list = bots(200), calls = { all: 0, one: [] }
  const registry = { refresh: async () => {}, values: () => list, get: id => list.find(bot => bot.id === id),
    listAllSchedules: async () => { calls.all++; return list.slice(0, 199).map(bot => ({ id: bot.id, schedules: [] })) },
    listSchedules: async id => { calls.one.push(id); return [] } }
  const scheduler = new BotScheduler({ registry, messenger: {}, transport: { currentTurn: () => ({ state: 'unknown' }) } })
  await scheduler.runAfterTurn()
  assert.deepEqual(calls, { all: 1, one: ['bot-199'] })
  await scheduler.runAfterTurn(['bot-3', 'bot-7'])
  assert.deepEqual(calls, { all: 1, one: ['bot-199', 'bot-3', 'bot-7'] })
})
