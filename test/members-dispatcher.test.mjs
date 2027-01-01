import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, writeFile, rm, mkdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRegistry } from '../src/bot-registry.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'
import { createMembersDispatcher } from '../src/members/dispatcher.mjs'
import { GUIDE_BOT_ID } from '../src/onboarding.mjs'
import { normalizeMembersError } from '../src/members/errors.mjs'
import { avatarVersion } from '../src/avatar-value.mjs'
import { validateMembersRequest, validateMembersEffect, validateMembersEffectResult, validateMembersProjection, validateMembersResult } from '../src/members/protocol.mjs'
const context = Object.freeze({ generation: 'test', leaseId: 'lease', rootId: 'root', ownerWrite: false, continuation: false })
const initial = Object.freeze({ ...context, leaseId: null })
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
async function fixture(t, effect = async method => method === 'project.readPreviousSession' ? '' : undefined, onProjection = async () => {}) {
  const root = await mkdtemp(join(tmpdir(), 'members-dispatcher-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [{ id: 'bot-a', displayName: 'Synthetic', harness: 'grok', session: 'bot-a', project: '/unused' }] }))
  await mkdir(join(root, 'state'))
  await new BotRegistry({ seedPath, botsRoot: join(root, 'bots'), stateRoot: join(root, 'state/bots') }).initialize()
  await new OwnerProfile({ root }).initialize(); await new UserRules({ root }).initialize()
  const records = []
  const dispatcher = createMembersDispatcher({ root, effect, projection: async (record, context) => { records.push({ record, context }); await onProjection(record) } })
  await dispatcher.control('initialize', { generation: 'test' }, initial)
  await dispatcher.control('resume', {})
  const request = (method, params, ctx = context) => { dispatcher.validateRequest(method, params, ctx); return dispatcher.dispatch(method, params, ctx) }
  return { dispatcher, request, records, root }
}

test('restore snapshots complete before ready and root mutations update projection before result', async t => {
  const f = await fixture(t)
  assert.deepEqual(f.records.map(item => item.record.type), ['snapshot-start', 'profile', 'snapshot-end'])
  const { bot } = await f.request('profile.update', { botId: 'bot-a', changes: { name: 'Updated' } })
  assert.equal(bot.name, 'Updated')
  assert.equal(f.records.at(-1).record.type, 'snapshot-end')
  assert.equal(f.records.at(-2).record.bot.name, 'Updated')
  assert.equal(Object.hasOwn(f.records.at(-2).record.bot, 'avatar'), false)
})

test('Owner write needs trusted context, and ordinary params cannot inject it', async t => {
  const f = await fixture(t)
  assert.throws(() => f.dispatcher.validateRequest('rules.update', { text: 'rule' }, context), /MEMBERS_INPUT_INVALID/)
  assert.throws(() => f.dispatcher.validateRequest('rules.update', { text: 'rule', ownerWrite: true }, { ...context, ownerWrite: true }), /MEMBERS_INPUT_INVALID/)
  assert.deepEqual(await f.request('rules.update', { text: 'rule' }, { ...context, ownerWrite: true }), { text: 'rule\n' })
  const instruction = { messageId: 'm-1', at: '2026-11-10T00:00:00.000Z', quote: '変えて' }
  assert.throws(() => f.dispatcher.validateRequest('rules.botUpdate', { text: 'rule2', before: 'rule\n', botId: 'bot-a', instruction: { ...instruction, quote: ' ' } }, context), /MEMBERS_INPUT_INVALID/)
  await assert.rejects(f.request('rules.botUpdate', { text: 'rule2', before: 'other\n', botId: 'bot-a', instruction }, context), /USER_RULES_CHANGED/)
  assert.deepEqual(await f.request('rules.botUpdate', { text: 'rule2', before: 'rule\n', botId: 'bot-a', instruction }, context), { text: 'rule2\n', before: 'rule\n' })
  // a150: a Bot save may carry no cited Owner message.
  assert.deepEqual(await f.request('rules.botUpdate', { text: 'rule3', before: 'rule2\n', botId: 'bot-a' }, context), { text: 'rule3\n', before: 'rule2\n' })
  assert.deepEqual((await f.request('rules.history', {}, context)).changes.map(change => change.actor), [{ kind: 'bot', botId: 'bot-a' }, { kind: 'bot', botId: 'bot-a' }, { kind: 'owner' }])
})

test('same-lease session callback completes while root update waits for parent effect', async t => {
  let dispatcher
  const f = await fixture(t, async (method, params, ctx) => {
    if (method === 'project.readPreviousSession') return ''
    if (method === 'project.writeInstructions') {
      dispatcher.validateCallback('profile.session', { botId: 'bot-a', session: 'native-new' }, ctx)
      await dispatcher.dispatchCallback('profile.session', { botId: 'bot-a', session: 'native-new' }, ctx)
    }
  })
  dispatcher = f.dispatcher
  const result = await f.request('profile.update', { botId: 'bot-a', changes: { name: 'Updated' } })
  assert.equal(result.bot.session, 'native-new')
})

test('quiesce rejects new roots but preserves callback, and late drain cannot undo resume', async t => {
  const entered = deferred(), release = deferred()
  const f = await fixture(t, async method => {
    if (method === 'project.readPreviousSession') { entered.resolve(); await release.promise; return '' }
  })
  const updating = f.request('profile.update', { botId: 'bot-a', changes: { name: 'Updated' } })
  await entered.promise
  const quiescing = f.dispatcher.control('quiesce', {})
  assert.throws(() => f.dispatcher.validateRequest('profile.read', { botId: 'bot-a' }, context), /MEMBERS_UNAVAILABLE/)
  f.dispatcher.validateCallback('profile.fastMode', { botId: 'bot-a', fastMode: true }, context)
  await f.dispatcher.dispatchCallback('profile.fastMode', { botId: 'bot-a', fastMode: true }, context)
  await f.dispatcher.control('resume', {})
  release.resolve(); await updating
  assert.deepEqual(await quiescing, { quiesced: false })
  assert.equal((await f.request('profile.read', { botId: 'bot-a' })).bot.fastMode, true)
  await assert.rejects(f.dispatcher.control('exit', {}), /MEMBERS_NOT_QUIESCED/)
})

test('finite DTOs reject unknown operations, callback/root confusion, path and fake authority', () => {
  for (const [method, params] of [['toString', {}], ['profile.session', { botId: 'bot-a', session: 'fake' }], ['profile.read', { botId: '../escape' }], ['profile.update', { botId: 'bot-a', changes: { project: '/tmp' } }]])
    assert.throws(() => validateMembersRequest(method, params, context))
  assert.throws(() => validateMembersEffect('project.writeInstructions', { botId: 'bot-a', body: '', home: '/tmp' }, context))
  assert.throws(() => validateMembersRequest('profile.read', { botId: 'bot-a' }, { ...context, actor: 'owner' }))
})

test('parent effect failure after persistence preserves saved data and is never retried', async t => {
  let writes = 0
  const f = await fixture(t, async method => {
    if (method === 'project.readPreviousSession') return ''
    if (method === 'project.writeInstructions') { writes++; throw Object.assign(new Error('synthetic disconnect'), { outcome: 'unknown' }) }
  })
  await assert.rejects(f.request('profile.update', { botId: 'bot-a', changes: { name: 'Saved' } }), { outcome: 'unknown' })
  assert.equal(writes, 1)
  assert.equal((await f.request('profile.read', { botId: 'bot-a' })).bot.name, 'Saved')
})

test('internal DTO admits four maximum image fields and enforces UTF-8 byte budget', () => {
  const prefix = 'data:image/png;base64,'
  const image = prefix + 'A'.repeat(3_000_000 - prefix.length)
  validateMembersRequest('profile.update', { botId: 'bot-a', changes: { avatar: image, avatarLarge: image, avatarSource: image, avatarLargeSource: image } }, context)
  assert.throws(() => validateMembersRequest('profile.update', { botId: 'bot-a', changes: { reasoningEffort: 'あ'.repeat(6_000_000) } }, context))
  assert.throws(() => validateMembersEffectResult('project.readPreviousSession', { unexpected: true }), { outcome: 'unknown', code: 'MEMBERS_RESULT_INVALID' })
})


test('quiesce detects incompatible current state before allowing old writer exit', async t => {
  const f = await fixture(t)
  await writeFile(join(f.root, 'owner/profile.json'), JSON.stringify({ schema: 'unknown' }))
  await assert.rejects(f.dispatcher.control('quiesce', {}), /OWNER_PROFILE_FILE_INVALID/)
  await assert.rejects(f.dispatcher.control('exit', {}), /MEMBERS_NOT_QUIESCED/)
  assert.deepEqual(await f.dispatcher.control('resume', {}), { resumed: true })
})

test('profile.remove waits the asset gate before retirement and drains its background effects', async t => {
  const entered = deferred(), release = deferred(), calls = []
  let f
  f = await fixture(t, async (method, params, ctx) => {
    calls.push(method)
    if (method === 'assets.prepareBotAssetRemoval') {
      entered.resolve(); await release.promise
      return 'opaque-asset-gate'
    }
    if (method === 'project.remove') {
      await assert.rejects(stat(join(f.root, 'state/bots/bot-a')), { code: 'ENOENT' })
      assert.ok(await stat(join(f.root, 'state/bots/.deleting/bot-a')))
    }
  })
  const removing = f.request('profile.remove', { botId: 'bot-a' })
  await entered.promise
  const quiescing = f.dispatcher.control('quiesce', {})
  assert.ok(await stat(join(f.root, 'state/bots/bot-a/bot.json')))
  await f.dispatcher.dispatchCallback('profile.session', { botId: 'bot-a', session: 'last-save' }, context)
  release.resolve()
  assert.deepEqual(await removing, { id: 'bot-a' })
  assert.deepEqual(await quiescing, { quiesced: true })
  assert.deepEqual(calls, ['assets.prepareBotAssetRemoval', 'project.remove', 'cli.configure'])
})

test('CLI queue callback reads current IDs during drain without effects or another root', async t => {
  let dispatcher, ids
  const entered = deferred(), release = deferred()
  const f = await fixture(t, async (method, params, ctx) => {
    if (method === 'assets.prepareBotAssetRemoval') return 'asset-gate'
    if (method === 'cli.configure') {
      entered.resolve(); await release.promise
      dispatcher.validateCallback('profiles.cli', {}, ctx)
      ids = await dispatcher.dispatchCallback('profiles.cli', {}, ctx)
    }
  })
  dispatcher = f.dispatcher
  assert.throws(() => dispatcher.validateRequest('profiles.cli', {}, context))
  const removing = f.request('profile.remove', { botId: 'bot-a' })
  await entered.promise
  const quiescing = dispatcher.control('quiesce', {})
  release.resolve(); await removing
  assert.deepEqual(await quiescing, { quiesced: true })
  assert.deepEqual(ids, { botIds: [] })
})

test('trusted old-lease root continuation can fresh-read and prepare startup during quiesce', async t => {
  const entered = deferred(), release = deferred(), effects = []
  const f = await fixture(t, async (method, params, ctx) => {
    effects.push({ method, context: ctx })
    if (method === 'project.readPreviousSession') { entered.resolve(); await release.promise; return '' }
  })
  const updating = f.request('profile.update', { botId: 'bot-a', changes: { name: 'Updated' } })
  await entered.promise
  const quiescing = f.dispatcher.control('quiesce', {})
  const continued = Object.freeze({ ...context, rootId: 'continued', continuation: true })
  assert.equal((await f.request('profile.read', { botId: 'bot-a' }, continued)).bot.name, 'Updated')
  assert.deepEqual(await f.request('profile.startup', { botId: 'bot-a', shortTermMemory: 'previous' }, continued), { prepared: true })
  assert.equal(effects.find(item => item.method === 'project.prepareStartupContext').context, continued)
  assert.throws(() => f.dispatcher.validateRequest('profile.startup', { botId: 'bot-a', shortTermMemory: '' }, context), /MEMBERS_UNAVAILABLE/)
  assert.throws(() => f.dispatcher.validateRequest('profile.read', { botId: 'bot-a', continuation: true }, context))
  assert.throws(() => f.dispatcher.validateCallback('profile.startup', { botId: 'bot-a', shortTermMemory: '' }, continued))
  release.resolve(); await updating
  assert.deepEqual(await quiescing, { quiesced: true })
})

test('internal onboarding create preserves only the existing literal guide ID', async t => {
  const effects = []
  const f = await fixture(t, async method => { effects.push(method); if (method === 'project.readPreviousSession') return '' })
  const input = { name: 'Synthetic guide', harness: 'grok' }
  assert.throws(() => f.dispatcher.validateRequest('profile.create', { input, id: 'bot-other' }, context))
  assert.equal(GUIDE_BOT_ID, 'bot-guide')
  const guide = await f.request('profile.create', { input, id: GUIDE_BOT_ID })
  assert.equal(guide.bot.id, GUIDE_BOT_ID)
  const ordinary = await f.request('profile.create', { input })
  assert.notEqual(ordinary.bot.id, GUIDE_BOT_ID)
  assert.match(ordinary.bot.id, /^bot-/u)
  assert.equal(effects.includes('memory.ensureScope'), false, 'existing HTTP/MCP callers initialize memory after the published create result')
})

test('display read can retain pending avatar bytes while active authorization stays 404', async t => {
  const avatar = 'data:image/png;base64,AAAA'
  const f = await fixture(t, async method => {
    if (method === 'project.readPreviousSession') return ''
    if (method === 'assets.prepareBotAssetRemoval') return 'gate'
    if (method === 'project.remove') throw new Error('synthetic cleanup failure')
  })
  await f.request('profile.update', { botId: 'bot-a', changes: { avatar } })
  await assert.rejects(f.request('profile.remove', { botId: 'bot-a' }), { code: 'BOT_DELETE_PENDING' })
  await assert.rejects(f.request('profile.read', { botId: 'bot-a' }), { code: 'BOT_NOT_FOUND', status: 404 })
  const display = await f.request('profile.read', { botId: 'bot-a', includeDeleting: true })
  assert.equal(display.bot.deleting, true); assert.equal(display.bot.avatar, avatar)
  const metadata = await f.request('profiles.read', {})
  const projected = f.records.find(item => item.record.type === 'profile' && item.record.revision === metadata.revision).record.bot
  assert.equal(Object.hasOwn(projected, 'avatar'), false)
  assert.equal(projected.hasAvatar, true)
  assert.equal(projected.avatarVersion, avatarVersion(avatar))
  assert.equal(projected.avatarLargeVersion, avatarVersion(avatar))
  assert.equal(projected.avatarSourceVersion, '')
  assert.equal(projected.avatarLargeSourceVersion, '')
  assert.equal(projected.deleting, true)
  assert.equal(Object.hasOwn(display.bot, 'avatarVersion'), false)
})

test('fixed semantic errors preserve HTTP status while the wire can omit private messages', async t => {
  const f = await fixture(t)
  await assert.rejects(f.request('profile.preview', { botId: 'bot-absent', changes: {} }), { code: 'BOT_NOT_FOUND', status: 404 })
  await assert.rejects(f.request('profile.preview', { botId: 'bot-a', changes: { avatar: 'data:image/png;base64,AAAA', avatarSource: '', avatarCrop: { x: 0, y: 0, width: 1, height: 1 } } }), { code: 'BOT_AVATAR_CROP_INVALID', status: 400 })
  const error = Object.assign(new Error('BOT_NOT_FOUND: private-id'), { outcome: 'unknown' })
  const normalized = normalizeMembersError(error)
  assert.deepEqual({ code: normalized.code, status: normalized.status, outcome: normalized.outcome }, { code: 'BOT_NOT_FOUND', status: 404, outcome: 'unknown' })
  const unknown = new Error('private free text')
  assert.equal(normalizeMembersError(unknown), unknown)
  assert.equal(Object.hasOwn(unknown, 'code'), false)
})

test('fresh metadata larger than one payload is streamed without a member-count limit', async t => {
  const f = await fixture(t), template = JSON.parse(await readFile(join(f.root, 'state/bots/bot-a/bot.json'), 'utf8'))
  const text = 'x'.repeat(8000)
  await Promise.all(Array.from({ length: 600 }, async (_, index) => {
    const id = `bot-many-${index}`, directory = join(f.root, 'state/bots', id)
    await mkdir(directory)
    await writeFile(join(directory, 'bot.json'), JSON.stringify({ ...template, id, session: id, profileText: text, personality: text, speechStyle: text, role: text }))
    await writeFile(join(directory, 'schedule.json'), JSON.stringify({ schema: 'bellteam.schedule.v1', schedules: [] }))
  }))
  const result = await f.request('profiles.read', {})
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 100)
  const records = f.records.filter(item => item.record.revision === result.revision)
  assert.equal(records.filter(item => item.record.type === 'profile').length, 601)
  assert.equal(records.at(-1).record.type, 'snapshot-end')
  const sizes = records.map(item => Buffer.byteLength(JSON.stringify(item.record)))
  assert.ok(sizes.reduce((total, size) => total + size, 0) > 16 * 1024 * 1024)
  assert.ok(sizes.every(size => size < 64 * 1024))
})


test('streamed snapshot versions match HTTP hashing without reading each member', async t => {
  const f = await fixture(t)
  const changes = { avatar: 'data:image/png;base64,AAAA', avatarLarge: 'data:image/png;base64,BBBB',
    avatarSource: 'data:image/png;base64,CCCC', avatarLargeSource: 'data:image/png;base64,DDDD' }
  await f.request('profile.update', { botId: 'bot-a', changes: { ...changes,
    avatarCrop: { x: 0, y: 0, width: 1, height: 1 }, avatarLargeCrop: { x: 0, y: 0, width: 1, height: 1 } } })
  let refreshes = 0, listings = 0
  const refresh = BotRegistry.prototype.refresh, list = BotRegistry.prototype.listForClient
  t.after(() => { BotRegistry.prototype.refresh = refresh; BotRegistry.prototype.listForClient = list })
  BotRegistry.prototype.refresh = function (...args) { refreshes++; return refresh.apply(this, args) }
  BotRegistry.prototype.listForClient = function (...args) { listings++; return list.apply(this, args) }
  const { revision } = await f.request('profiles.read', {})
  assert.deepEqual([refreshes, listings], [1, 1])
  const projected = f.records.find(item => item.record.type === 'profile' && item.record.revision === revision).record.bot
  for (const [field, image] of Object.entries(changes)) {
    assert.equal(Object.hasOwn(projected, field), false)
    assert.equal(projected[`${field}Version`], avatarVersion(image))
  }
  const exact = (await f.request('profile.read', { botId: 'bot-a' })).bot
  assert.equal(exact.avatar, changes.avatar)
  assert.equal(Object.hasOwn(exact, 'avatarVersion'), false)
  const summary = (await f.request('profile.read', { botId: 'bot-a', summary: true })).bot
  assert.equal(summary.id, 'bot-a')
  assert.deepEqual([summary.hasAvatar, summary.hasAvatarLarge], [true, true])
  for (const field of Object.keys(changes)) assert.equal(Object.hasOwn(summary, field), false)
  validateMembersResult('profile.read', { bot: summary })
  assert.throws(() => validateMembersRequest('profile.read', { botId: 'bot-a', summary: false }, context))
})

test('avatar versions are projection-only closed metadata with exact digest format', () => {
  const bot = { id: 'bot-a', name: 'A', harness: 'grok', session: 'bot-a' }
  for (const field of ['avatarVersion', 'avatarLargeVersion', 'avatarSourceVersion', 'avatarLargeSourceVersion']) {
    for (const value of ['', '0123456789abcdef'])
      validateMembersProjection({ type: 'profile', revision: 1, bot: { ...bot, [field]: value } }, context)
    for (const value of ['xyz', 'A'.repeat(16), 3, null, 'a'.repeat(17)])
      assert.throws(() => validateMembersProjection({ type: 'profile', revision: 1, bot: { ...bot, [field]: value } }, context))
    assert.throws(() => validateMembersResult('profile.read', { bot: { ...bot, [field]: '' } }), { code: 'MEMBERS_RESULT_INVALID', outcome: 'unknown' })
  }
  assert.throws(() => validateMembersRequest('profile.update', { botId: 'bot-a', changes: { avatarVersion: '' } }, context))
})

test('each generation renders the global instructions from its own template once, on the first owner.read', async t => {
  const template = await readFile(new URL('../config/common-agents.md', import.meta.url), 'utf8')
  const writes = []
  const f = await fixture(t, async (method, params) => {
    if (method === 'global.writeInstructions') writes.push(params.body)
    return method === 'project.readPreviousSession' ? '' : undefined
  })
  assert.equal(writes.length, 0)
  await f.request('owner.read', {}); await f.request('owner.read', {})
  assert.equal(writes.length, 1)
  assert.ok(writes[0].includes(template.trim()))

  const reports = []
  let attempts = 0
  const root = f.root
  const failing = createMembersDispatcher({ root, projection: async () => {}, diagnostic: async report => { reports.push(report) },
    effect: async method => { if (method === 'global.writeInstructions') { attempts++; throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) } } })
  await failing.control('initialize', { generation: 'test' }, initial); await failing.control('resume', {})
  failing.validateRequest('owner.read', {}, context)
  assert.equal((await failing.dispatch('owner.read', {}, context)).owner.schema, 'bellteam.owner-profile.v1')
  assert.equal((await failing.dispatch('owner.read', {}, context)).owner.schema, 'bellteam.owner-profile.v1')
  assert.deepEqual(reports.map(report => report.code), ['MEMBERS_GLOBAL_INSTRUCTIONS_FAILED'])
  assert.equal(attempts, 2)
})

test('a refused read-pinned owner.read in flight does not satisfy the leased probe; the probe renders once under its lease', async t => {
  const pinned = Object.freeze({ ...context, leaseId: 'pin', rootId: 'pin-root' })
  const gate = deferred(), writes = []
  const f = await fixture(t, async (method, params, ctx) => {
    if (method !== 'global.writeInstructions') return method === 'project.readPreviousSession' ? '' : undefined
    if (ctx.leaseId === 'pin') { await gate.promise; throw Object.assign(new Error('MEMBERS_EFFECT_UNSUPPORTED'), { code: 'MEMBERS_EFFECT_UNSUPPORTED' }) }
    writes.push(ctx.leaseId)
  })
  const pinRead = f.request('owner.read', {}, pinned)
  const probe = f.request('owner.read', {})
  gate.resolve()
  await Promise.all([pinRead, probe])
  assert.deepEqual(writes, ['lease'])
  await f.request('owner.read', {}, pinned); await f.request('owner.read', {})
  assert.deepEqual(writes, ['lease'])
})

test('schedules.listAll answers every Bot in one call, sends no snapshot, and leaves an unreadable Bot to the per-Bot read', async t => {
  const f = await fixture(t)
  await f.request('schedules.set', { ownerKind: 'bot', ownerId: 'bot-a', input: { kind: 'once', at: '2099-01-01', prompt: 'go' } })
  const before = f.records.length
  const { schedules } = await f.request('schedules.list', { ownerKind: 'bot', ownerId: 'bot-a' })
  const result = await f.request('schedules.listAll', {})
  validateMembersResult('schedules.listAll', result)
  assert.deepEqual(result, { owners: [{ id: 'bot-a', schedules }] })
  assert.equal(schedules.length, 1)
  assert.equal(f.records.length, before)
  assert.throws(() => validateMembersRequest('schedules.listAll', { ownerId: 'bot-a' }, context), /MEMBERS_INPUT_INVALID/)
  await writeFile(join(f.root, 'state/bots/bot-a/schedule.json'), '{')
  assert.deepEqual(await f.request('schedules.listAll', {}), { owners: [] })
  await assert.rejects(f.request('schedules.list', { ownerKind: 'bot', ownerId: 'bot-a' }))
})

test('concurrent reads share the queued snapshot instead of queueing one full snapshot each', async t => {
  let hold = null
  const f = await fixture(t, undefined, async record => { if (hold && record.type === 'snapshot-start') await hold.promise })
  const starts = () => f.records.filter(item => item.record.type === 'snapshot-start').length
  const before = starts()
  hold = deferred()
  const running = f.request('profiles.read', {})
  while (starts() === before) await new Promise(resolve => setImmediate(resolve))
  // Readers arriving during the running snapshot wait for one later snapshot, shared by all of them.
  const readers = Array.from({ length: 20 }, () => f.request('profiles.read', {}))
  const gate = hold; hold = null; gate.resolve()
  const first = await running, rest = await Promise.all(readers)
  assert.equal(starts() - before, 2)
  assert.ok(rest.every(value => value.revision === first.revision + 1))
  // A write finished before the next snapshot starts is in that snapshot.
  const { bot } = await f.request('profile.update', { botId: 'bot-a', changes: { name: 'Joined' } })
  const after = await f.request('profiles.read', {})
  assert.equal(bot.name, 'Joined')
  assert.equal(f.records.filter(item => item.record.type === 'profile' && item.record.revision === after.revision).at(-1).record.bot.name, 'Joined')
})

test('a local gemini-web seat launches without a terminal; any other local seat keeps the binding refusal', async t => {
  const effect = async (method, params) => method === 'project.composeInstructions' ? params.body : method === 'models.read' ? { efforts: [] } : method === 'project.readPreviousSession' ? '' : undefined
  const f = await fixture(t, effect)
  const launch = { botId: 'bot-a', sessionName: 'bot-a', shortTermMemory: 'MEM', writeStatic: true }
  await assert.rejects(f.request('profile.launchContext', launch), { code: 'BOT_REMOTE_BINDING_MISSING' })
  await f.request('profile.update', { botId: 'bot-a', changes: { harness: 'gemini-web' } })
  const { launchContext: result } = await f.request('profile.launchContext', launch)
  assert.equal(result.text, result.staticText + '\n\n' + result.dynamicText)
  assert.ok(result.dynamicText.startsWith('\n# 前セッションの短期記憶\n') && result.dynamicText.includes('MEM'))
  assert.ok(!result.dynamicText.includes('リモート') && result.staticWritten === undefined)
  assert.equal(result.revision, result.rulesRevision)
  assert.match(result.rulesRevision, /^[a-f0-9]{16}$/u)
})

test('a refused static write carries the terminal reason into the launch error', async t => {
  const effect = async (method, params) => {
    if (method === 'terminals.workspaceRoot') return '/home/fixture/BellTeam'
    if (method === 'terminals.workspace') {
      const path = '/home/fixture/BellTeam/bots/' + params.botId
      return { terminalId: params.terminalId, workspaceRoot: '/home/fixture/BellTeam', observedAt: '2026-12-10T00:00:00.000Z', reason: null,
        botDir: { path, docs: path + '/docs', work: path + '/work', environment: path + '/environment', assets: path + '/assets', characterSheet: path + '/assets/character-sheet', shared: '/home/fixture/BellTeam/shared', ready: true } }
    }
    if (method === 'terminals.docs.sync') return { ...params, observedAt: '2026-12-10T00:00:00.000Z', reason: null }
    if (method === 'terminals.project.writeInstructions') return { terminalId: params.terminalId, botId: params.botId, observedAt: '2026-12-10T00:00:00.000Z', reason: 'TERMINAL_OFFLINE', bytes: 0 }
    if (method === 'project.composeInstructions') return params.body + '\n# 前セッションの短期記憶\n'
    return method === 'project.readPreviousSession' ? '' : undefined
  }
  const f = await fixture(t, effect)
  await f.request('profile.update', { botId: 'bot-a', changes: { terminalId: 'mac' } })
  await assert.rejects(f.request('profile.launchContext', { botId: 'bot-a', sessionName: 'bot-a', shortTermMemory: '', writeStatic: true }),
    { code: 'TERMINALS_UNAVAILABLE', status: 503, reason: 'TERMINAL_OFFLINE', message: 'TERMINALS_UNAVAILABLE: TERMINAL_OFFLINE' })
})

test('a gemini-web launch composes the gemini-web common template, never the CLI one; rulesRevision follows it', async t => {
  const effect = async (method, params) => method === 'project.composeInstructions' ? params.body : method === 'models.read' ? { efforts: [] } : method === 'project.readPreviousSession' ? '' : undefined
  const f = await fixture(t, effect)
  await f.request('profile.update', { botId: 'bot-a', changes: { harness: 'gemini-web' } })
  const { launchContext: gw } = await f.request('profile.launchContext', { botId: 'bot-a', sessionName: 'bot-a', shortTermMemory: '' })
  const cliCommon = await readFile(new URL('../config/common-agents.md', import.meta.url), 'utf8')
  assert.ok(!gw.text.includes(cliCommon.slice(0, 200)))
  assert.doesNotMatch(gw.text, /throughline|lattice-sensor-init|`lattice \.\.\.`/u)
  const { rulesRevision } = await f.request('profile.rulesRevision', { botId: 'bot-a' })
  assert.equal(rulesRevision, gw.rulesRevision)
})


test('rulesRevision composes only when a material changed (F60)', async t => {
  let composed = 0, f
  const local = () => join(f.root, 'bots/bot-a/AGENTS.local.md')
  f = await fixture(t, async (method, params) => {
    if (method !== 'project.composeInstructions') return method === 'project.readPreviousSession' ? '' : undefined
    composed++
    return params.body + await readFile(local(), 'utf8').catch(() => '')
  })
  const revision = async () => (await f.request('profile.rulesRevision', { botId: 'bot-a' })).rulesRevision
  const first = await revision()
  assert.equal(await revision(), first)
  assert.equal(composed, 1)
  await writeFile(local(), 'one')
  await revision(); await revision()
  assert.equal(composed, 2)
  await writeFile(local(), 'two')
  await revision()
  assert.equal(composed, 3)
  await f.request('rules.update', { text: 'new rule' }, { ...context, ownerWrite: true })
  assert.notEqual(await revision(), first)
  assert.equal(composed, 4)
})

test('owner language passes the request and result checks, with and without the field, and reaches the instructions', async t => {
  const writes = []
  const f = await fixture(t, async (method, params) => {
    if (method === 'global.writeInstructions') writes.push(params.body)
    return method === 'project.readPreviousSession' ? '' : undefined
  })
  const { owner } = await f.request('owner.update', { changes: { language: 'ja' } }, { ...context, ownerWrite: true })
  assert.equal(owner.language, 'ja')
  assert.ok(writes.at(-1).includes('ユーザーの言語: Japanese (ja)'))
  validateMembersResult('owner.update', { owner })
  const { language, ...older } = owner
  validateMembersResult('owner.read', { owner: older })
  for (const value of ['xx', 1, null]) await assert.rejects(f.request('owner.update', { changes: { language: value } }, { ...context, ownerWrite: true }), /OWNER_LANGUAGE_INVALID/)
  assert.equal(normalizeMembersError(new Error('OWNER_LANGUAGE_INVALID')).status, 400)
})

test('an unchanged roster sends nothing to a parent that still holds the last snapshot; any other read gets a full one', async t => {
  const f = await fixture(t)
  const sent = () => f.records.length
  const first = await f.request('profiles.read', {})
  let before = sent()
  assert.deepEqual(await f.request('profiles.read', { held: first.revision }), first)
  assert.equal(sent(), before)
  // A parent that is new or lost its projection sends no held revision.
  const again = await f.request('profiles.read', {})
  assert.equal(again.revision, first.revision + 1)
  assert.deepEqual(f.records.slice(before).map(item => item.record.type), ['snapshot-start', 'profile', 'snapshot-end'])
  // A read that named the revision before the confirmed one was queued while that one was being sent: its parent holds it by now.
  before = sent()
  assert.deepEqual(await f.request('profiles.read', { held: first.revision }), again)
  assert.equal(sent(), before)
  // A root that changes a view sends it before it returns; the parent then holds that revision.
  await f.request('profile.update', { botId: 'bot-a', changes: { name: 'Changed' } })
  assert.equal(sent(), before + 3)
  assert.equal(f.records.at(-2).record.bot.name, 'Changed')
  const fresh = { revision: f.records.at(-1).record.revision }
  assert.deepEqual(await f.request('profiles.read', { held: fresh.revision }), fresh)
  assert.equal(sent(), before + 3)
  // One reader without the snapshot among those sharing a queued one makes it a full one.
  before = sent()
  const shared = await Promise.all([f.request('profiles.read', { held: fresh.revision }), f.request('profiles.read', {})])
  assert.ok(shared.every(value => value.revision === fresh.revision + 1))
  assert.equal(sent(), before + 3)
})

test('a failed snapshot send is never taken as held by the parent', async t => {
  let fail = false
  const f = await fixture(t, undefined, async record => { if (fail && record.type === 'profile') throw new Error('MEMBERS_UNAVAILABLE') })
  const first = await f.request('profiles.read', {})
  fail = true
  await assert.rejects(f.request('profiles.read', {}))
  fail = false
  const before = f.records.length
  assert.ok((await f.request('profiles.read', { held: first.revision })).revision > first.revision)
  assert.equal(f.records.length, before + 3)
})

test('steady reads around one change send the roster once, not once per read queued behind it', async t => {
  let hold = null
  const f = await fixture(t, undefined, async record => { if (hold && record.type === 'snapshot-start') await hold.promise })
  const starts = () => f.records.filter(item => item.record.type === 'snapshot-start').length
  const first = await f.request('profiles.read', {})
  const before = starts()
  hold = deferred()
  const changing = f.request('profile.update', { botId: 'bot-a', changes: { name: 'Once' } })
  while (starts() === before) await new Promise(resolve => setImmediate(resolve))
  // These readers still see the parent projection at the revision before the one being sent.
  const readers = Array.from({ length: 5 }, () => f.request('profiles.read', { held: first.revision }))
  const gate = hold; hold = null; gate.resolve()
  await changing
  const sentRevision = f.records.at(-1).record.revision
  assert.ok((await Promise.all(readers)).every(value => value.revision === sentRevision))
  assert.equal(starts(), before + 1)
})

test('a resumed child sends a full snapshot even when nothing changed', async t => {
  const f = await fixture(t)
  const first = await f.request('profiles.read', {})
  await f.dispatcher.control('resume', {})
  const before = f.records.length
  // The field a parent in recovery could still send, and a root's own snapshot, both get the whole roster.
  assert.equal((await f.request('profiles.read', { held: first.revision })).revision, first.revision + 1)
  assert.equal(f.records.length, before + 3)
})

test('profiles.read accepts only an optional held revision', () => {
  validateMembersRequest('profiles.read', {}, context); validateMembersRequest('profiles.read', { held: 0 }, context)
  for (const params of [{ held: -1 }, { held: null }, { held: '1' }, { other: 1 }])
    assert.throws(() => validateMembersRequest('profiles.read', params, context), /MEMBERS_INPUT_INVALID/)
})
