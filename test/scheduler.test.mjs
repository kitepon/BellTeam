import assert from 'node:assert/strict'
import { mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BotRegistry } from '../src/bot-registry.mjs'
import { BotScheduler, runShellCommand, tokyoMaintenanceDate } from '../src/scheduler.mjs'

test('日本時間03時だけ日次メンテナンス日を返す', () => {
  assert.equal(tokyoMaintenanceDate(new Date('2026-09-01T18:00:00.000Z')), '2026-09-02')
  assert.equal(tokyoMaintenanceDate(new Date('2026-09-01T17:59:59.000Z')), null)
  assert.equal(tokyoMaintenanceDate(new Date('2026-09-01T18:01:00.000Z')), null)
})

test('日本時間03時に20完了ターン以上の休止中Botだけを一度再起動する', async () => {
  const bots = [
    { id: 'bot-a', project: '/bots/bot-a' },
    { id: 'bot-b', project: '/bots/bot-b' },
    { id: 'bot-c', project: '/bots/bot-c' },
  ]
  const restarted = []
  const registry = {
    async refresh() {}, values() { return bots }, async listSchedules() { return [] },
  }
  const transport = {
    isIdle(id) { return id !== 'bot-c' },
    async isRunning() { return true },
    async restartIfIdle(bot) { restarted.push(bot.id); return { restarted: true } },
  }
  const scheduler = new BotScheduler({
    registry,
    messenger: {},
    transport,
    completedTurns: async project => project === '/bots/bot-b' ? 19 : 20,
  })
  const threeAm = new Date('2026-09-01T18:00:05.000Z')

  await scheduler.runDue(threeAm)
  await scheduler.runDue(new Date('2026-09-01T18:00:20.000Z'))

  assert.deepEqual(restarted, ['bot-a'])
})

test('停止中のBotは深夜再起動せず、次の起動時に通常の記憶復元へ任せる', async () => {
  const bot = { id: 'bot-a', project: '/bots/bot-a' }
  let counted = false
  let restarted = false
  const scheduler = new BotScheduler({
    registry: { async refresh() {}, values() { return [bot] }, async listSchedules() { return [] } },
    messenger: {},
    transport: {
      isIdle() { return true }, async isRunning() { return false },
      async restartIfIdle() { restarted = true },
    },
    completedTurns: async () => { counted = true; return 20 },
  })

  await scheduler.runDue(new Date('2026-09-01T18:00:00.000Z'))

  assert.equal(counted, false)
  assert.equal(restarted, false)
})

test('期限になった一回予定をAiterm配達経路へ渡し、完了済みにする', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-scheduler-'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({
    schema: 'bellteam.bots.v1',
    bots: [{ id: 'bot-a', displayName: 'Bot A', harness: 'grok', session: 'bot-a', project: '/unused' }],
  }))
  const registry = new BotRegistry({ seedPath, botsRoot: join(root, 'bots'), id: () => 'once-1' })
  await registry.initialize()
  await registry.setSchedule('bot-a', {
    kind: 'once', at: '2026-08-31T01:00:00.000Z', prompt: '巡回して', enabled: true,
  })
  const sent = []
  const scheduler = new BotScheduler({
    registry,
    messenger: { async sendmessage(value) { sent.push(value) } },
  })

  await scheduler.runDue(new Date('2026-08-31T01:00:01.000Z'))

  assert.deepEqual(sent, [{
    from: 'scheduler', target: 'bot-a',
    message: '[BellTeam schedule once-1] 巡回して',
  }])
  const [schedule] = await registry.listSchedules('bot-a')
  assert.equal(schedule.enabled, false)
  assert.equal(schedule.lastRunAt, '2026-08-31T01:00:01.000Z')
  assert.equal(schedule.nextRunAt, null)
})

test('同じ予定を同じ時刻に二重実行しない', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-scheduler-once-'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({
    schema: 'bellteam.bots.v1',
    bots: [{ id: 'bot-a', displayName: 'Bot A', harness: 'grok', session: 'bot-a', project: '/unused' }],
  }))
  const registry = new BotRegistry({ seedPath, botsRoot: join(root, 'bots'), id: () => 'once-2' })
  await registry.initialize()
  await registry.setSchedule('bot-a', { kind: 'once', at: '2026-08-31T01:00:00.000Z', prompt: '実行して' })
  let count = 0
  const scheduler = new BotScheduler({ registry, messenger: { async sendmessage() { count += 1 } } })
  const now = new Date('2026-08-31T01:00:01.000Z')

  await scheduler.runDue(now)
  await scheduler.runDue(now)

  assert.equal(count, 1)
})

test('cron予定は実行後に次回時刻へ進む', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-scheduler-cron-'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({
    schema: 'bellteam.bots.v1',
    bots: [{ id: 'bot-a', displayName: 'Bot A', harness: 'grok', session: 'bot-a', project: '/unused' }],
  }))
  const registry = new BotRegistry({
    seedPath, botsRoot: join(root, 'bots'), id: () => 'cron-1',
    now: () => new Date('2026-08-31T00:00:00.000Z'),
  })
  await registry.initialize()
  await registry.setSchedule('bot-a', {
    kind: 'cron', expression: '0 * * * *', timezone: 'Asia/Tokyo', prompt: '毎時確認する',
  })
  let count = 0
  const scheduler = new BotScheduler({ registry, messenger: { async sendmessage() { count += 1 } } })

  await scheduler.runDue(new Date('2026-08-31T01:00:01.000Z'))

  const [schedule] = await registry.listSchedules('bot-a')
  assert.equal(count, 1)
  assert.equal(schedule.enabled, true)
  assert.equal(schedule.nextRunAt, '2026-08-31T02:00:00.000Z')
})

test('今すぐ実行は予定の次回時刻と有効状態を動かさずに配達する', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-scheduler-'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({
    schema: 'bellteam.bots.v1',
    bots: [{ id: 'bot-a', displayName: 'Bot A', harness: 'grok', session: 'bot-a', project: '/unused' }],
  }))
  const registry = new BotRegistry({ seedPath, botsRoot: join(root, 'bots'), id: () => 'cron-1' })
  await registry.initialize()
  await registry.setSchedule('bot-a', { kind: 'cron', expression: '0 6 * * *', timezone: 'Asia/Tokyo', prompt: '巡回して', enabled: true })
  const before = (await registry.listSchedules('bot-a'))[0]
  const sent = []
  const scheduler = new BotScheduler({ registry, messenger: { async sendmessage(value) { sent.push(value) } } })

  assert.deepEqual(await scheduler.runBotSchedule('bot-a', 'cron-1'), { id: 'cron-1' })

  assert.deepEqual(sent, [{ from: 'scheduler', target: 'bot-a', message: '[BellTeam schedule cron-1] 巡回して' }])
  const after = (await registry.listSchedules('bot-a'))[0]
  assert.equal(after.nextRunAt, before.nextRunAt)
  assert.equal(after.enabled, true)
  await assert.rejects(() => scheduler.runBotSchedule('bot-a', 'missing'), /SCHEDULE_NOT_FOUND/u)
})

test('command予定は正常時AIを起こさず、失敗した時だけ所有Botとユーザーへ知らせる', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-scheduler-command-'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({
    schema: 'bellteam.bots.v1',
    bots: [{ id: 'bot-a', displayName: 'Bot A', harness: 'claude', session: 'bot-a', project: '/bots/bot-a' }],
  }))
  const registry = new BotRegistry({
    seedPath, botsRoot: join(root, 'bots'), id: () => 'cmd-1',
    now: () => new Date('2026-09-04T00:00:00.000Z'),
  })
  await registry.initialize()
  await registry.setSchedule('bot-a', {
    kind: 'cron', name: 'サイト更新', expression: '40 * * * *', timezone: 'Asia/Tokyo', command: 'python3 -m news.export',
  })
  const sent = []
  const commands = []
  let code = 0
  const scheduler = new BotScheduler({
    registry,
    messenger: { async sendmessage(value) { sent.push(value) } },
    runCommand: async request => { commands.push(request); return { code, signal: null, stdout: 'ok', stderr: code ? 'boom\nTraceback' : '' } },
  })

  await scheduler.runDue(new Date('2026-09-04T00:40:01.000Z'))
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(commands.map(({ signal, ...command }) => command), [{ command: 'python3 -m news.export', cwd: join(root, 'bots/bot-a') }])
  assert.equal(commands[0].signal instanceof AbortSignal, true)
  assert.equal(commands[0].signal.aborted, false)
  assert.deepEqual(sent, [])
  const [schedule] = await registry.listSchedules('bot-a')
  assert.equal(schedule.lastRunAt, '2026-09-04T00:40:01.000Z')
  assert.equal(schedule.nextRunAt, '2026-09-04T01:40:00.000Z')

  code = 1
  await scheduler.runDue(new Date('2026-09-04T01:40:01.000Z'))
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(sent, [{
    from: 'scheduler', target: 'bot-a',
    message: '[BellTeam schedule cmd-1] 予定「サイト更新」のコマンドが終了コード1で失敗した。\nboom\nTraceback',
  }, {
    from: 'bot-a', target: 'user',
    message: '[BellTeam schedule cmd-1] 予定「サイト更新」のコマンドが終了コード1で失敗した。\nboom\nTraceback',
  }])
  await scheduler.runDue(new Date('2026-09-04T01:40:16.000Z'))
  assert.equal(commands.length, 2)
  assert.equal(sent.length, 2)
})

test('runShellCommandはBotのフォルダでsh -cとして実行し、終了コードと出力を返す', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'bellteam-shell-')))
  const ok = await runShellCommand({ command: 'pwd && echo err >&2', cwd: root })
  assert.equal(ok.code, 0)
  assert.equal(ok.stdout.trim(), root)
  assert.equal(ok.stderr.trim(), 'err')
  const failed = await runShellCommand({ command: 'exit 3', cwd: root })
  assert.equal(failed.code, 3)
})

test('日本時間03時に完了・期限切れから24時間経過した無効予定だけを自動削除し、通常の休止中反復予定や24時間未満の予定は残す', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-scheduler-gc-'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({
    schema: 'bellteam.bots.v1',
    bots: [{ id: 'bot-a', displayName: 'Bot A', harness: 'claude', session: 'bot-a', project: '/unused' }],
  }))
  const ids = ['once-old', 'once-recent', 'after-old', 'until-old', 'conn-old', 'paused-cron']
  const registry = new BotRegistry({
    seedPath, botsRoot: join(root, 'bots'), id: () => ids.shift(),
    now: () => new Date('2026-09-01T00:00:00.000Z'),
  })
  await registry.initialize()

  // 1) Completed once >24h ago -> pruned
  await registry.setSchedule('bot-a', { kind: 'once', at: '2026-08-30T10:00:00.000Z', prompt: '旧単発', enabled: true })
  await registry.claimDue({ botId: 'bot-a', scheduleId: 'once-old', expectedRevision: 1, expectedNextRunAt: '2026-08-30T10:00:00.000Z', ranAt: '2026-08-30T10:00:05.000Z' })

  // 2) Completed once <24h ago -> kept
  await registry.setSchedule('bot-a', { kind: 'once', at: '2026-09-01T10:00:00.000Z', prompt: '直近単発', enabled: true })
  await registry.claimDue({ botId: 'bot-a', scheduleId: 'once-recent', expectedRevision: 1, expectedNextRunAt: '2026-09-01T10:00:00.000Z', ranAt: '2026-09-01T10:00:05.000Z' })

  // 3) Completed after_turn >24h ago -> pruned
  const afterCreated = await registry.setSchedule('bot-a', { kind: 'after_turn', prompt: 'ターン終了継続', enabled: true })
  await registry.claimAfterTurn({ botId: 'bot-a', scheduleId: 'after-old', expectedRevision: 1, expectedAfterTurn: afterCreated.afterTurn, observedTurn: { state: 'idle', turnId: null }, ranAt: '2026-08-30T11:00:00.000Z' })

  // 4) Disabled notify=result schedule whose until expired >24h ago -> pruned
  await registry.setSchedule('bot-a', { kind: 'interval_hours', intervalHours: 1, startHour: 0, endHour: 23, command: 'true', notify: 'result', until: '2026-08-30T12:00:00.000Z', enabled: false })

  // 5) Disabled connected schedule settled >24h ago -> pruned (and releases Lattice connection)
  const template = { kind: 'url', params: { url: 'https://example.com/ready' }, until: '2026-09-10T00:00:00.000Z' }
  const connect = { project: 'bellteam', plan: 'p1', task: 't1' }
  await registry.setSchedule('bot-a', { kind: 'interval_hours', intervalHours: 1, startHour: 0, endHour: 23, command: undefined, template, connect, enabled: true })
  const connCreated = (await registry.listSchedules('bot-a')).find(item => item.id === 'conn-old')
  await registry.writeScheduleDocument('bot-a', (await registry.listSchedules('bot-a')).map(item =>
    item.id === 'conn-old' ? { ...connCreated, enabled: false, nextRunAt: null, lastRunAt: '2026-08-30T15:00:00.000Z' } : item))

  // 6) Normal paused recurring schedule (no until, no connect) -> MUST be preserved
  await registry.setSchedule('bot-a', { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Tokyo', prompt: '毎朝報告', enabled: false })

  const latticeCalls = []
  const scheduler = new BotScheduler({
    registry,
    messenger: { async sendmessage() {} },
    lattice: () => ({ async run(input) { latticeCalls.push(input); return { exitCode: 0, result: {} } } }),
  })
  registry.onScheduleRemoved = (botId, removed) => scheduler.releaseConnection(botId, removed)

  await scheduler.runDue(new Date('2026-09-01T18:00:05.000Z'))

  const remaining = (await registry.listSchedules('bot-a')).map(item => item.id).sort()
  assert.deepEqual(remaining, ['once-recent', 'paused-cron'])
  assert.equal(latticeCalls.some(call => call.args.includes('remove') && call.args.includes('schedule:conn-old')), true)
})
