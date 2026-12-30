import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BotRegistry, normalizeSchedule } from '../src/bot-registry.mjs'
const CLAUDE = '@AGENTS.md'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-bots-'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({
    schema: 'bellteam.bots.v1',
    bots: [{
      id: 'bot-a', displayName: '調査担当', harness: 'grok', color: 'rose',
      session: 'bot-a', project: '/old/path',
    }],
  }))
  const registry = new BotRegistry({
    seedPath,
    botsRoot: join(root, 'bots'),
    now: () => new Date('2026-08-31T00:00:00.000Z'),
    id: () => 'schedule-1',
    botId: () => 'bot-b',
    models: { forHarness: async harness => ({ efforts: {
      claude: ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
      codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
      grok: ['low', 'medium', 'high', 'xhigh'], antigravity: ['low', 'medium', 'high'], cursor: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    }[harness] }) },
  })
  await registry.initialize()
  return { root, seedPath, registry }
}

test('未変更profileの再parseを省き、同size・mtimeの外部更新も次のrefreshで読む', async () => {
  const { root, registry } = await fixture()
  const read = registry.readProfile.bind(registry)
  let reads = 0
  registry.readProfile = async id => { reads++; return read(id) }
  await registry.refresh()
  await registry.refresh()
  assert.equal(reads, 0, 'unchanged profile payload must not be reread')
  const path = join(root, 'bots/bot-a/bot.json'), previous = await stat(path)
  const raw = await readFile(path, 'utf8'), value = JSON.parse(raw)
  const name = value.name === '調査担当' ? '更新担当' : '調査担当'
  await writeFile(path, raw.replace(JSON.stringify(value.name), JSON.stringify(name)))
  assert.equal((await stat(path)).size, previous.size)
  await utimes(path, previous.atime, previous.mtime)
  await registry.refresh()
  assert.equal(registry.get('bot-a').name, name)
  assert.equal(reads, 1)
})

test('seedからBot別プロジェクトを作り、プロフィール変更を永続化する', async () => {
  const { root, registry } = await fixture()
  const seeded = registry.get('bot-a')
  assert.equal(seeded.project, join(root, 'bots/bot-a'))
  assert.equal(seeded.personality, '')

  const created = await registry.create({
    name: 'ゆず', harness: 'grok', color: 'indigo',
    profileText: '調査チームの一員', personality: '明るく率直に話す', speechStyle: '一人称は私', position: 'チームリード', role: '開発担当',
    avatar: 'data:image/png;base64,iVBORw0KGgo=',
  })
  assert.equal(created.project, join(root, 'bots/bot-b'))

  await registry.update('bot-b', { name: 'ゆず改', position: '設計者', role: '実装担当' })
  await registry.refresh()
  assert.equal(registry.get('bot-b').displayName, 'ゆず改 設計者')
  assert.equal(registry.get('bot-b').position, '設計者')
  assert.equal(registry.get('bot-b').personality, '明るく率直に話す')

  const profile = JSON.parse(await readFile(join(root, 'bots/bot-b/bot.json'), 'utf8'))
  assert.equal(profile.schema, 'bellteam.bot.v9')
  assert.equal(profile.jobTitleId, 'general', 'a new Bot starts as 一般')
  assert.equal(profile.profileText, '調査チームの一員')
  assert.equal(profile.speechStyle, '一人称は私')
  assert.equal(profile.session, 'bot-b')
  assert.equal(profile.name, 'ゆず改')
  // position input (old parent) is saved losslessly as assignment; the file has no position key.
  assert.equal(profile.assignment, '設計者')
  assert.equal(Object.hasOwn(profile, 'position'), false)
  assert.equal(Object.hasOwn(profile, 'title'), false)
  assert.equal(profile.role, '実装担当')
  const instructions = await readFile(join(root, 'bots/bot-b/AGENTS.md'), 'utf8')
  assert.match(instructions, /明るく率直に話す/u)
  assert.match(instructions, /## プロフィール\n\n「調査チームの一員」/u)
  assert.match(instructions, /## 性格（考え方）\n\n「明るく率直に話す」/u)
  assert.match(instructions, /## 口調\n\n「一人称は私」/u)
  assert.match(instructions, /設計者/u)
  assert.match(instructions, /実装担当/u)
  assert.match(instructions, /あなた自身が責任を持って進める担当の仕事/u)
  assert.match(instructions, /作業手順の詳細はこのプロジェクトの `docs\/`/u)
  assert.equal(await readFile(join(root, 'bots/bot-b/CLAUDE.md'), 'utf8'), CLAUDE)
  assert.ok((await import('node:fs')).existsSync(join(root, 'bots/bot-b/docs')), 'Bot作成時にdocs/を作る')
  assert.ok((await import('node:fs')).existsSync(join(root, 'bots/bot-b/assets/character-sheet')), 'Bot作成時にassets/character-sheet/を作る')
})

test('起動前に前セッションの短期記憶をBot情報の後へ置く', async () => {
  const { root, registry } = await fixture()
  await registry.prepareStartupContext('bot-a', '直前の会話を続ける。')

  const instructions = await readFile(join(root, 'bots/bot-a/AGENTS.md'), 'utf8')
  assert.ok(instructions.indexOf('# 自分のBot情報') < instructions.indexOf('# 前セッションの短期記憶'))
  assert.match(instructions, /直前の会話を続ける。/u)
  assert.equal(await readFile(join(root, 'bots/bot-a/CLAUDE.md'), 'utf8'), CLAUDE)
})

test('作成後のCLI変更はBot固有データを残してプロフィールへ永続化する', async () => {
  const { root, registry } = await fixture()
  const project = registry.get('bot-a').project
  const memoryPath = join(project, 'memory-marker.txt')
  await writeFile(memoryPath, '長期記憶は同じBotプロジェクトに残る')

  const updated = await registry.update('bot-a', { harness: 'codex', model: 'gpt-5.6-sol', reasoningEffort: 'high' })
  await registry.refresh()

  assert.equal(updated.harness, 'codex')
  assert.equal(updated.model, 'gpt-5.6-sol')
  assert.equal(updated.reasoningEffort, 'high')
  assert.equal(registry.get('bot-a').harness, 'codex')
  const profile = JSON.parse(await readFile(join(project, 'bot.json'), 'utf8'))
  assert.equal(profile.harness, 'codex')
  assert.equal(profile.model, 'gpt-5.6-sol')
  assert.equal(profile.reasoningEffort, 'high')
  assert.equal(await readFile(memoryPath, 'utf8'), '長期記憶は同じBotプロジェクトに残る')
})

test('Aitermが返した最新セッションIDを再起動後も引き継ぐ', async () => {
  const { root, seedPath, registry } = await fixture()

  await registry.updateSession('bot-a', 'grok-new-session')

  const restarted = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') })
  await restarted.initialize()
  assert.equal(restarted.get('bot-a').session, 'grok-new-session')
  const profile = JSON.parse(await readFile(join(root, 'bots/bot-a/bot.json'), 'utf8'))
  assert.equal(profile.session, 'grok-new-session')
})

test('旧肩書きは役職へ移さず、プロフィールから除去する', async () => {
  const { root, seedPath } = await fixture()
  const profilePath = join(root, 'bots/bot-a/bot.json')
  await writeFile(profilePath, JSON.stringify({
    schema: 'bellteam.bot.v3', id: 'bot-a', name: 'あかり', title: '旧肩書き', role: '調査',
    personality: '率直', avatar: '', color: 'rose', harness: 'grok',
  }))

  const registry = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') })
  await registry.initialize()

  assert.equal(registry.get('bot-a').position, '')
  assert.equal(registry.get('bot-a').displayName, 'あかり')
  const migrated = JSON.parse(await readFile(profilePath, 'utf8'))
  assert.equal(migrated.schema, 'bellteam.bot.v9')
  assert.equal(migrated.personality, '率直')
  assert.equal(migrated.profileText, '')
  assert.equal(migrated.speechStyle, '')
  assert.equal(migrated.session, 'bot-a')
  assert.equal(Object.hasOwn(migrated, 'title'), false)
  assert.equal(migrated.assignment, '')
  assert.equal(migrated.jobTitleId, 'general', 'a role without 役職 maps to 一般')
  assert.equal(migrated.model, '')
  assert.equal(migrated.reasoningEffort, '')
  assert.doesNotMatch(await readFile(join(root, 'bots/bot-a/AGENTS.md'), 'utf8'), /肩書き/u)
  await assert.rejects(registry.update('bot-a', { title: '残骸' }), /BOT_UPDATE_FIELD_INVALID: title/u)
})

test('migrateV8:false leaves a bot.v8 file untouched (the installed v8 members child must still read it)', async () => {
  const { root, seedPath } = await fixture()
  const profilePath = join(root, 'bots/bot-a/bot.json')
  const v8 = JSON.stringify({ schema: 'bellteam.bot.v8', id: 'bot-a', name: 'あかり', position: '調査', role: '調査', harness: 'grok', color: 'rose' })
  await writeFile(profilePath, v8)
  const registry = new BotRegistry({ seedPath, botsRoot: join(root, 'bots'), migrateV8: false })
  await registry.initialize()
  assert.equal(registry.get('bot-a').assignment, '調査')
  assert.equal(await readFile(profilePath, 'utf8'), v8)
  await assert.rejects(access(profilePath + '.v8'))
})

test('旧人格を失わずに移行し、3欄の編集と再起動で内容を保持する', async () => {
  const { root, seedPath, registry } = await fixture()
  const path = join(root, 'bots/bot-a/bot.json')
  const original = JSON.parse(await readFile(path, 'utf8'))
  delete original.profileText
  delete original.speechStyle
  await writeFile(path, JSON.stringify({ ...original, schema: 'bellteam.bot.v6', personality: '調査チームの一員。好奇心旺盛。一人称は私。' }))
  await registry.initialize()
  assert.equal(registry.get('bot-a').personality, '調査チームの一員。好奇心旺盛。一人称は私。')
  await registry.update('bot-a', { profileText: '調査チームの一員。', personality: '好奇心旺盛。', speechStyle: '一人称は私。' })
  await registry.update('bot-a', { speechStyle: '一人称は僕。' })
  const restarted = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') })
  await restarted.initialize()
  assert.equal(restarted.get('bot-a').profileText, '調査チームの一員。')
  assert.equal(restarted.get('bot-a').personality, '好奇心旺盛。')
  assert.equal(restarted.get('bot-a').speechStyle, '一人称は僕。')
})

test('予定はBotごとのschedule.json一ファイルへ保存する', async () => {
  const { root, registry } = await fixture()
  const once = await registry.setSchedule('bot-a', {
    kind: 'once', name: '朝会', at: '2026-09-01T00:30:00.000Z', prompt: '朝会を始めて', enabled: true,
  })
  assert.equal(once.id, 'schedule-1')
  assert.equal(once.nextRunAt, '2026-09-01T00:30:00.000Z')

  const recurring = await registry.setSchedule('bot-a', {
    id: once.id, kind: 'cron', name: '毎時確認', expression: '15 * * * *',
    timezone: 'Asia/Tokyo', prompt: '進捗を確認して', enabled: true,
  })
  assert.equal(recurring.expression, '15 * * * *')
  assert.equal((await registry.listSchedules('bot-a')).length, 1)

  const persisted = JSON.parse(await readFile(join(root, 'bots/bot-a/schedule.json'), 'utf8'))
  assert.equal(persisted.schema, 'bellteam.schedule.v1')
  assert.equal(persisted.schedules[0].id, once.id)
})

test('予定はpromptかcommandのどちらか一方だけを持つ', async () => {
  const { registry } = await fixture()
  const command = await registry.setSchedule('bot-a', {
    kind: 'cron', name: '収集', expression: '20 * * * *', command: ' python3 -m news.ingest ',
  })
  assert.equal(command.command, 'python3 -m news.ingest')
  assert.equal('prompt' in command, false)
  await assert.rejects(
    registry.setSchedule('bot-a', { kind: 'cron', expression: '20 * * * *', prompt: '集めて', command: 'python3 -m news.ingest' }),
    /SCHEDULE_ACTION_INVALID/u,
  )
  await assert.rejects(
    registry.setSchedule('bot-a', { kind: 'cron', expression: '20 * * * *' }),
    /SCHEDULE_ACTION_INVALID/u,
  )
})

test('不正なavatarとcron式は保存しない', async () => {
  const { registry } = await fixture()
  await assert.rejects(
    registry.update('bot-a', { avatar: 'https://example.com/avatar.webp' }),
    /BOT_AVATAR_INVALID/u,
  )
  await assert.rejects(
    registry.setSchedule('bot-a', { kind: 'cron', expression: 'bad cron', prompt: '実行して' }),
    /SCHEDULE_EXPRESSION_INVALID/u,
  )
  await assert.rejects(registry.update('bot-a', { model: 'invalid model' }), /BOT_MODEL_INVALID/u)
  await assert.rejects(registry.update('bot-a', { reasoningEffort: 'ultra' }), /BOT_REASONING_EFFORT_INVALID/u)
  await assert.rejects(
    registry.update('bot-a', { harness: 'cursor', reasoningEffort: 'high' }),
    /BOT_CURSOR_MODEL_REQUIRED_FOR_EFFORT/u,
  )
})

test('Botプロジェクトを削除し、再起動後もseedから復活させない', async () => {
  const { root, seedPath, registry } = await fixture()
  const project = registry.get('bot-a').project

  assert.deepEqual(await registry.remove('bot-a'), { id: 'bot-a' })
  await assert.rejects(access(project), /ENOENT/u)

  const restarted = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') })
  await restarted.initialize()
  assert.equal(restarted.has('bot-a'), false)
})

test('Bot作成後に共通設定を同期する', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-bots-'))
  const seedPath = join(root, 'bots.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [] }))
  const changes = []
  const registry = new BotRegistry({
    seedPath,
    botsRoot: join(root, 'bots'),
    botId: () => 'bot-new',
    onChange: bots => changes.push([...bots.keys()]),
  })
  await registry.initialize()

  await registry.create({ name: '新規Bot', harness: 'codex' })

  assert.deepEqual(changes, [['bot-new']])
})

test('an old effort-suffixed Antigravity name is read and saved as the family', async () => {
  const { registry } = await fixture()
  await registry.create({ name: 'Old name', harness: 'antigravity', model: 'gemini-4-neon-high' })
  const spelled = () => [registry.get('bot-b').model, registry.get('bot-b').reasoningEffort]
  assert.deepEqual(spelled(), ['gemini-4-neon', 'high'])
  await registry.update('bot-b', { model: 'gemini-4-neon-low' })
  assert.deepEqual(spelled(), ['gemini-4-neon', 'high'], 'the saved effort wins over the suffix')
  await registry.refresh()
  assert.deepEqual(spelled(), ['gemini-4-neon', 'high'])
  await registry.update('bot-b', { harness: 'codex', model: 'gpt-x-high', reasoningEffort: '' })
  assert.deepEqual(spelled(), ['gpt-x-high', ''], 'other harnesses keep the name')
})

test('Claude, Cursor and Antigravity can be selected as member harnesses', async function supportsMemberHarnesses() {
  const { registry } = await fixture()
  await registry.create({ name: 'Claude Bot', harness: 'claude' })
  assert.equal(registry.get('bot-b').harness, 'claude')

  await registry.remove('bot-b')
  await registry.create({ name: 'Cursor Bot', harness: 'cursor' })
  assert.equal(registry.get('bot-b').harness, 'cursor')
  await registry.refresh()
  assert.equal(registry.get('bot-b').harness, 'cursor')
  const switched = await registry.update('bot-b', { harness: 'antigravity' })
  assert.equal(switched.harness, 'antigravity')
  await assert.rejects(registry.update('bot-b', { harness: 'antigravity-cli' }), /BOT_HARNESS_INVALID/u)
  assert.equal(registry.get('bot-b').harness, 'antigravity')
})

test('エフォートはCLIごとの候補で検証する', async () => {
  const { registry } = await fixture()
  const claude = await registry.update('bot-a', { harness: 'claude', model: 'opus', reasoningEffort: 'ultracode' })
  assert.equal(claude.reasoningEffort, 'ultracode')
  await assert.rejects(registry.update('bot-a', { harness: 'grok', model: 'grok-4.6', reasoningEffort: 'max' }), /BOT_REASONING_EFFORT_INVALID/u)
  const codex = await registry.update('bot-a', { harness: 'codex', model: 'gpt-6-astra', reasoningEffort: 'ultra' })
  assert.equal(codex.reasoningEffort, 'ultra')
})

test('新しいエフォートは最新のCLI一覧から受け入れ、取得不能では設定を保存しない', async () => {
  const { registry } = await fixture()
  let efforts = ['new-effort']
  registry.models = { forHarness: async () => ({ efforts }) }
  await registry.update('bot-a', { reasoningEffort: 'new-effort' })
  assert.equal(registry.get('bot-a').reasoningEffort, 'new-effort')
  efforts = ['next-effort']
  await registry.update('bot-a', { reasoningEffort: 'next-effort' })
  registry.models = { forHarness: async () => { throw new Error('MODEL_CATALOG_UNAVAILABLE') } }
  await assert.rejects(registry.update('bot-a', { reasoningEffort: 'high' }), /MODEL_CATALOG_UNAVAILABLE/u)
  await registry.refresh()
  assert.equal(registry.get('bot-a').reasoningEffort, 'next-effort')
  await registry.update('bot-a', { role: 'プロフィールだけを変更' })
  assert.equal(registry.get('bot-a').reasoningEffort, 'next-effort')
})

test('configurationLockedは既定false、booleanだけ保存し、他のfieldの保存と台帳の再読込で保たれる', async () => {
  const { root, registry } = await fixture()
  assert.equal(registry.get('bot-a').configurationLocked, false)
  await assert.rejects(registry.update('bot-a', { configurationLocked: 'on' }), /BOT_CONFIGURATION_LOCKED_INVALID/u)
  assert.equal((await registry.update('bot-a', { configurationLocked: true })).configurationLocked, true)
  assert.equal(JSON.parse(await readFile(join(root, 'bots/bot-a/bot.json'), 'utf8')).configurationLocked, true)
  await registry.update('bot-a', { role: '別の変更' })
  await registry.refresh()
  assert.equal(registry.get('bot-a').configurationLocked, true)
  assert.equal((await registry.update('bot-a', { configurationLocked: false })).configurationLocked, false)
})

test('a480: pinnedは既定で未ピン、pinnedAtにピンした時刻を保存し、再ピンで位置を動かさず、他の保存と再読込で保たれる', async () => {
  const { root, registry } = await fixture()
  assert.equal(registry.get('bot-a').pinnedAt, null)
  await assert.rejects(registry.update('bot-a', { pinned: 'yes' }), /BOT_PINNED_INVALID/u)
  const first = (await registry.update('bot-a', { pinned: true })).pinnedAt
  assert.ok(Number.isFinite(Date.parse(first)))
  assert.equal(JSON.parse(await readFile(join(root, 'bots/bot-a/bot.json'), 'utf8')).pinnedAt, first)
  assert.equal((await registry.update('bot-a', { pinned: true })).pinnedAt, first)
  await registry.update('bot-a', { role: '別の変更' })
  await registry.refresh()
  assert.equal(registry.get('bot-a').pinnedAt, first)
  assert.equal((await registry.update('bot-a', { pinned: false })).pinnedAt, null)
  await assert.rejects(registry.update('bot-a', { pinnedAt: '2026-01-01T00:00:00Z' }), /BOT_UPDATE_FIELD_INVALID/u)
})

test('ファストモードは既定で無効にし、Aitermの一覧が切り替えられると返すモデルだけ有効を保存する', async () => {
  const { root, registry } = await fixture()
  assert.equal(registry.get('bot-a').fastMode, false)
  assert.equal(JSON.parse(await readFile(join(root, 'bots/bot-a/bot.json'), 'utf8')).fastMode, false)

  // ファストモードを知らないAiterm（一覧に fast が無い）では、有効を保存しない。
  await assert.rejects(registry.update('bot-a', { fastMode: true }), /BOT_FAST_MODE_UNAVAILABLE/u)
  await assert.rejects(registry.update('bot-a', { fastMode: 'on' }), /BOT_FAST_MODE_INVALID/u)

  registry.models = { forHarness: async () => ({
    efforts: ['low', 'high'], defaultModel: 'grok-4.6',
    models: [{ id: 'grok-4.7', efforts: ['low', 'high'], fast: true }, { id: 'grok-4.6', efforts: ['low', 'high'], fast: false }],
  }) }
  // モデル未指定の席は、CLIの既定モデルで判定する。
  await assert.rejects(registry.update('bot-a', { fastMode: true }), /BOT_FAST_MODE_UNSUPPORTED/u)
  const enabled = await registry.update('bot-a', { model: 'grok-4.7', fastMode: true })
  assert.equal(enabled.fastMode, true)
  assert.equal(JSON.parse(await readFile(join(root, 'bots/bot-a/bot.json'), 'utf8')).fastMode, true)

  // 切り替えられないモデルを有効と一緒に指定した保存は断る。モデルだけを替えた時は、無効へ戻して保存する。
  await assert.rejects(registry.update('bot-a', { model: 'grok-4.6', fastMode: true }), /BOT_FAST_MODE_UNSUPPORTED/u)
  assert.equal(registry.get('bot-a').model, 'grok-4.7')
  const switched = await registry.update('bot-a', { model: 'grok-4.6' })
  assert.deepEqual([switched.model, switched.fastMode], ['grok-4.6', false])
  const models = registry.models
  await registry.update('bot-a', { model: 'grok-4.7', fastMode: true })
  // プロフィールだけの変更と、無効へ戻す保存は、一覧を引かない。
  registry.models = { forHarness: async () => { throw new Error('MODEL_CATALOG_UNAVAILABLE') } }
  assert.equal((await registry.update('bot-a', { role: 'プロフィールだけを変更' })).fastMode, true)
  assert.equal((await registry.update('bot-a', { fastMode: false })).fastMode, false)
  registry.models = models

  // アカウントの都合で使えない時は、Aitermの理由を添えて断る。CLIやモデルだけを替えた時は、無効へ戻して保存する。
  registry.models = { forHarness: async () => ({
    efforts: [], defaultModel: 'default', models: [{ id: 'opus', efforts: [], fast: true }],
    fastUnavailable: { code: 'FAST_MODE_UNAVAILABLE', message: 'extra_usage_disabled' },
  }) }
  await assert.rejects(registry.update('bot-a', { harness: 'claude', model: 'opus', fastMode: true }),
    error => error.message === 'BOT_FAST_MODE_ACCOUNT_UNAVAILABLE' && error.detail === 'extra_usage_disabled')
  assert.equal(registry.get('bot-a').harness, 'grok')
  registry.models = models
  await registry.update('bot-a', { model: 'grok-4.7', fastMode: true })
  registry.models = { forHarness: async () => ({ efforts: [], defaultModel: 'default', models: [{ id: 'opus', efforts: [], fast: true }], fastUnavailable: { code: 'FAST_MODE_UNAVAILABLE', message: 'extra_usage_disabled' } }) }
  const moved = await registry.update('bot-a', { harness: 'claude', model: 'opus' })
  assert.deepEqual([moved.harness, moved.fastMode], ['claude', false])
  await registry.update('bot-a', { harness: 'grok', model: 'grok-4.7' })

  // 一覧に無いモデル（別名など）は、適用する時のAitermの判定に任せる。
  registry.models = { forHarness: async () => ({ efforts: [], defaultModel: 'default', models: [{ id: 'opus', efforts: [], fast: true }] }) }
  assert.equal((await registry.update('bot-a', { harness: 'claude', model: 'claude-opus-5-5', fastMode: true })).fastMode, true)
})

test('メンバーの追加・設定変更・削除を購読者へ知らせ、購読をやめた後は知らせない', async () => {
  const { registry } = await fixture()
  let count = 0
  const stop = registry.watch(() => { count += 1 })
  await registry.update('bot-a', { position: '調査' })
  assert.equal(count, 1)
  const created = await registry.create({ name: '追加', harness: 'codex' })
  assert.equal(count, 2)
  await registry.remove(created.id)
  assert.equal(count, 3)
  // 断られた保存は一覧を変えないので、知らせない。
  await assert.rejects(registry.update('bot-a', { unknown: true }), /BOT_UPDATE_FIELD_INVALID/u)
  assert.equal(count, 3)
  stop()
  await registry.update('bot-a', { position: '' })
  assert.equal(count, 3)
})


test('onScheduleRemoved runs after the durable removal, only for connected schedules, and its error never fails removeSchedule', async () => {
  const { registry } = await fixture()
  const connect = { project: 'bellteam', plan: 'p', task: 't' }
  const base = { kind: 'once', at: '2026-09-01T00:00:00.000Z', command: 'true' }
  await registry.writeScheduleDocument('bot-a', [
    { ...normalizeSchedule({ ...base, id: 'plain' }, new Date('2026-08-31T00:00:00Z')) },
    { ...normalizeSchedule({ ...base, id: 'linked' }, new Date('2026-08-31T00:00:00Z')), connect },
  ])
  const seen = []
  registry.onScheduleRemoved = async (botId, schedule) => {
    seen.push([botId, schedule.id, (await registry.listSchedules(botId)).map(item => item.id)])
    throw new Error('hook failed')
  }
  assert.equal(await registry.removeSchedule('bot-a', 'plain'), true)
  assert.deepEqual(seen, [])
  assert.equal(await registry.removeSchedule('bot-a', 'linked'), true)
  assert.deepEqual(seen, [['bot-a', 'linked', []]])
})

test('removeSchedule hands removedBy to onScheduleRemoved; absent stays undefined', async () => {
  const { registry } = await fixture()
  const connect = { project: 'bellteam', plan: 'p', task: 't' }
  const base = { kind: 'once', at: '2026-09-01T00:00:00.000Z', command: 'true' }
  await registry.writeScheduleDocument('bot-a', ['a', 'b'].map(id => ({ ...normalizeSchedule({ ...base, id }, new Date('2026-08-31T00:00:00Z')), connect })))
  const seen = []
  registry.onScheduleRemoved = async (botId, schedule, removedBy) => { seen.push([schedule.id, removedBy]) }
  await registry.removeSchedule('bot-a', 'a', { removedBy: 'bot-a' })
  await registry.removeSchedule('bot-a', 'b')
  assert.deepEqual(seen, [['a', 'bot-a'], ['b', undefined]])
})

test('deleting a Bot calls onScheduleRemoved once for each connected schedule', async () => {
  const { registry } = await fixture()
  const base = { kind: 'once', at: '2026-09-01T00:00:00.000Z', command: 'true' }, now = new Date('2026-08-31T00:00:00Z')
  await registry.writeScheduleDocument('bot-a', [normalizeSchedule({ ...base, id: 'plain' }, now),
    { ...normalizeSchedule({ ...base, id: 'linked' }, now), connect: { project: 'bellteam', plan: 'p', task: 't' } }])
  const seen = []
  registry.onScheduleRemoved = async (botId, schedule) => { seen.push([botId, schedule.id]) }
  await registry.remove('bot-a')
  assert.deepEqual(seen, [['bot-a', 'linked']])
})

test('registry-missing-project: a registered Bot whose project folder is gone does not stop the start', async () => {
  const { root, seedPath } = await fixture()
  const options = { seedPath, botsRoot: join(root, 'seats'), stateRoot: join(root, 'state') }
  await new BotRegistry(options).initialize()
  await rm(join(root, 'seats/bot-a'), { recursive: true, force: true })
  await new BotRegistry(options).initialize()
  assert.match(await readFile(join(root, 'seats/bot-a/AGENTS.md'), 'utf8'), /bot-a/)
})

test('gemini-web席はturbo専用：作成・更新の明示supervisedは拒否し、他CLIからの切替はturboへ直す', async () => {
  const { registry } = await fixture()
  const invalid = error => error.code === 'BOT_RUNTIME_MODE_INVALID' && error.status === 400
  await assert.rejects(registry.create({ name: 'g', harness: 'gemini-web', runtimeMode: 'supervised' }), invalid)
  const made = await registry.create({ name: 'g', harness: 'gemini-web' })
  assert.equal(made.runtimeMode, 'turbo')
  await assert.rejects(registry.update(made.id, { runtimeMode: 'supervised' }), invalid)
  await assert.rejects(registry.update('bot-a', { harness: 'gemini-web', runtimeMode: 'supervised' }), invalid)
  await registry.update('bot-a', { runtimeMode: 'supervised' })
  assert.equal(registry.get('bot-a').runtimeMode, 'supervised')
  const switched = await registry.update('bot-a', { harness: 'gemini-web' })
  assert.deepEqual([switched.harness, switched.runtimeMode], ['gemini-web', 'turbo'])
  assert.equal((await registry.update('bot-a', { harness: 'grok', runtimeMode: 'supervised' })).runtimeMode, 'supervised')
})

test('refreshOne re-reads only the asked Bot and keeps removed and deleting Bots out (F53)', async t => {
  const { root, registry } = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(registry.statePath('bot-a'), 'bot.json')
  const read = registry.readProfile.bind(registry)
  const reads = []
  registry.readProfile = async id => { reads.push(id); return read(id) }
  await registry.refreshOne('bot-a')
  assert.deepEqual(reads, [])
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), name: '外から更新' }))
  await registry.refreshOne('bot-a')
  assert.deepEqual(reads, ['bot-a'])
  assert.equal(registry.get('bot-a').name, '外から更新')
  registry.deletionIntents.add('bot-a')
  await registry.refreshOne('bot-a')
  assert.equal(registry.has('bot-a'), false)
  registry.deletionIntents.delete('bot-a')
  await registry.refreshOne('bot-a')
  assert.equal(registry.has('bot-a'), true)
  await rm(path)
  await registry.refreshOne('bot-a')
  assert.equal(registry.has('bot-a'), false)
})
