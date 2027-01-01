// Job titles and the 4-layer instructions (docs/architecture/modules/members/job-titles.md), members i02.
import assert from 'node:assert/strict'
import test from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { Readable } from 'node:stream'
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMembersDispatcher } from '../src/members/dispatcher.mjs'
import { validateMembersEffect } from '../src/members/protocol.mjs'
import { JobTitles } from '../src/members/job-titles.mjs'
import { createJobTitlesPort, jobTitleOwnerMethod } from '../src/members/job-titles-port.mjs'
import { JOB_TITLE_PRESETS } from '../src/members/job-title-presets.mjs'
import { createOwnerApi } from '../src/members/owner-http.mjs'
import { createMemberProfileApi } from '../src/members/profiles-http.mjs'
import { callMemberTool, memberReadTools, memberWriteTools } from '../src/members/profiles-mcp.mjs'
import { callBellTeamTool } from '../src/mcp-tools.mjs'
import { ownerTools, callOwnerTool } from '../src/mcp-owner-tools.mjs'
import { memberIdentity } from '../src/member-identity.mjs'
import { PRECEDENCE_LINE } from '../src/members/instructions.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'

const leased = Object.freeze({ generation: 'test', leaseId: 'lease', rootId: 'root', ownerWrite: false, continuation: false })
const owner = Object.freeze({ ...leased, ownerWrite: true })

// v8 profiles as the 2026-12-10 server has them: 統括 in the free text, plain seats, and seats with neither 役職 nor role.
async function fixture(t, bots, { applyBudgetMs, gate } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'members-job-titles-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const state = join(root, 'state/bots')
  await new OwnerProfile({ root }).initialize(); await new UserRules({ root }).initialize()
  for (const bot of bots) {
    await mkdir(join(state, bot.id), { recursive: true })
    await writeFile(join(state, bot.id, 'bot.json'), JSON.stringify({ schema: 'bellteam.bot.v8', session: bot.id, harness: 'claude', ...bot }))
    await writeFile(join(state, bot.id, 'schedule.json'), JSON.stringify({ schema: 'bellteam.schedule.v1', schedules: [] }))
  }
  await writeFile(join(state, '.initialized'), '')
  const bodies = new Map(), splits = new Map(), effects = []
  const effect = async (method, params) => {
    effects.push(method)
    if (method === 'project.readPreviousSession') return ''
    if (method === 'project.writeInstructions') { await gate; bodies.set(params.botId, params.body); splits.set(params.botId, params.split) }
    if (method === 'models.read') return { efforts: [] }
    return null
  }
  const dispatcher = createMembersDispatcher({ root, effect, projection: async () => {}, diagnostic: async report => effects.push(report.code), ...(applyBudgetMs === undefined ? {} : { applyBudgetMs }) })
  await dispatcher.control('initialize', { generation: 'test' }, { ...leased, leaseId: null })
  await dispatcher.control('resume', {})
  const request = async (method, params, context = leased) => { dispatcher.validateRequest(method, params, context); return dispatcher.dispatch(method, params, context) }
  const saved = async id => JSON.parse(await readFile(join(state, id, 'bot.json'), 'utf8'))
  return { root, state, request, bodies, splits, effects, saved }
}

const seats = (count, make) => Array.from({ length: count }, (_, i) => make(i))
const migrationBots = [
  ...seats(45, i => ({ id: `bot-c${i}`, name: `C${i}`, position: i === 0 ? '統括向け指導教官' : `製品${i}統括`, role: '統括の役割' })),
  ...seats(111, i => ({ id: `bot-g${i}`, name: `G${i}`, position: i % 2 ? `監査${i}` : '', role: '担当の役割' })),
  ...seats(4, i => ({ id: `bot-n${i}`, name: `N${i}`, position: '', role: '' })),
]

test('one-time migration: presets verbatim, 45/111/4 mapping, lossless assignment, one v8 backup, idempotent', async t => {
  const f = await fixture(t, migrationBots)
  await f.request('owner.read', {})
  const master = JSON.parse(await readFile(join(f.root, 'owner/job-titles.json'), 'utf8'))
  assert.deepEqual(master.titles.map(({ id, name, rules }) => ({ id, name, rules })), JOB_TITLE_PRESETS.map(title => ({ ...title })))
  assert.equal(master.version, 1)
  const counts = { coordinator: 0, general: 0, '': 0 }
  for (const bot of migrationBots) {
    const saved = await f.saved(bot.id)
    assert.equal(saved.schema, 'bellteam.bot.v9')
    assert.equal(saved.assignment, bot.position, 'position becomes assignment unchanged')
    assert.equal(Object.hasOwn(saved, 'position'), false)
    counts[saved.jobTitleId]++
    const backup = JSON.parse(await readFile(join(f.state, bot.id, 'bot.json.v8'), 'utf8'))
    assert.equal(backup.schema, 'bellteam.bot.v8')
  }
  assert.deepEqual(counts, { coordinator: 45, general: 111, '': 4 })
  assert.ok(f.bodies.get('bot-c0').startsWith(`# 役職（統括）\n\n${PRECEDENCE_LINE}\n\n${JOB_TITLE_PRESETS[0].rules}\n\n# 自分のBot情報`))
  assert.ok(f.bodies.get('bot-c0').includes('## 担当\n\n「統括向け指導教官」'))
  assert.ok(f.bodies.get('bot-n0').startsWith('# 自分のBot情報'))
  // Idempotent: a second generation read neither rewrites the master nor a profile, and an Owner-edited master is kept.
  const before = await readFile(join(f.state, 'bot-g1', 'bot.json'), 'utf8')
  f.bodies.clear()
  await f.request('owner.read', {})
  assert.equal(await readFile(join(f.state, 'bot-g1', 'bot.json'), 'utf8'), before)
  assert.equal(f.bodies.size, 0)
  assert.equal(JSON.parse(await readFile(join(f.root, 'owner/job-titles.json'), 'utf8')).version, 1)
  // Every profile that leaves members carries the title, rules text excluded; position stays as the alias.
  const { bot } = await f.request('profile.read', { botId: 'bot-c1' })
  assert.deepEqual([bot.jobTitleId, bot.jobTitle, bot.assignment, bot.position], ['coordinator', { id: 'coordinator', name: '統括' }, '製品1統括', '製品1統括'])
})

test('bot paths cannot write a job title: MCP update_self/update_bot/create_bot, HTTP POST/PATCH, protocol', async t => {
  const f = await fixture(t, [{ id: 'bot-a', name: 'A', position: '設計', role: 'r' }])
  await f.request('owner.read', {})
  const registry = new Map([['bot-a', { id: 'bot-a', name: 'A' }]])
  registry.update = async () => assert.fail('no write')
  registry.create = async () => assert.fail('no write')
  for (const [name, args] of [['update_self', { jobTitleId: 'coordinator' }], ['update_bot', { botId: 'bot-a', jobTitle: { id: 'coordinator' } }],
    ['create_bot', { name: 'X', harness: 'claude', jobTitleId: 'coordinator' }]])
    await assert.rejects(callMemberTool({ name, args, from: 'bot-a', registry }), { code: 'BOT_JOB_TITLE_REQUEST_ONLY' })
  for (const [name, args] of [['update_self', { position: 'x' }], ['update_bot', { botId: 'bot-a', position: 'x' }], ['create_bot', { name: 'X', harness: 'claude', position: 'x' }]])
    await assert.rejects(callMemberTool({ name, args, from: 'bot-a', registry }), error => error.code === 'BOT_UPDATE_FIELD_INVALID' && /assignment/u.test(error.message))
  // The shared schema check refuses the keys before any handler (no tool advertises them).
  for (const tool of [...memberReadTools, ...memberWriteTools]) {
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'jobTitleId'), false, tool.name)
    assert.equal(Object.hasOwn(tool.inputSchema.properties, 'jobTitle'), false, tool.name)
  }
  registry.readCached = async () => registry
  await assert.rejects(callBellTeamTool({ name: 'update_self', arguments: { jobTitleId: 'coordinator' }, from: 'bot-a', registry }), /TOOL_ARGUMENT_INVALID: jobTitleId/u)
  // The members protocol and registry refuse it too, whatever the parent sends.
  await assert.rejects(f.request('profile.update', { botId: 'bot-a', changes: { jobTitleId: 'coordinator' } }), { code: 'MEMBERS_INPUT_INVALID' })
  await assert.rejects(f.request('profile.create', { input: { name: 'X', jobTitleId: 'coordinator' } }), { code: 'MEMBERS_INPUT_INVALID' })
  assert.equal((await f.saved('bot-a')).jobTitleId, 'general')
  // Assignment stays a free-text field written directly.
  const { bot } = await f.request('profile.update', { botId: 'bot-a', changes: { assignment: '実装' } })
  assert.deepEqual([bot.assignment, bot.jobTitleId], ['実装', 'general'])
  // A created Bot takes the 一般 preset.
  const created = await f.request('profile.create', { input: { name: 'New', harness: 'claude', assignment: '新規' } })
  assert.deepEqual([created.bot.jobTitleId, created.bot.jobTitle?.name, created.bot.assignment], ['general', '一般', '新規'])
})

test('no job-title write path on the owner MCP, the internal port or a non-Owner members context', async t => {
  const f = await fixture(t, [{ id: 'bot-a', name: 'A', position: '', role: 'r' }])
  await f.request('owner.read', {})
  assert.deepEqual(ownerTools.map(tool => tool.name), ['update_user_rules'])
  await assert.rejects(callOwnerTool({ name: 'request_job_title_change', arguments: {} }), /TOOL_NOT_FOUND/u)
  for (const [method, params] of [['jobTitles.edit', { changes: [{ op: 'delete', id: 'general' }], baseVersion: 1 }],
    ['jobTitles.decide', { ids: ['x'], decision: 'approve' }], ['jobTitles.requests', {}]])
    await assert.rejects(f.request(method, params, leased), { code: 'MEMBERS_INPUT_INVALID' }, method)
  // Without the Owner listener's captured authorization (internal port, or a route it did not map) every route is 403.
  const api = createOwnerApi({ ownerProfile: {}, userRules: {}, jobTitles: { read: () => assert.fail(), requests: () => assert.fail(), decide: () => assert.fail(), edit: () => assert.fail() } })
  for (const [method, path] of [['GET', '/api/job-titles'], ['POST', '/api/job-titles'], ['PUT', '/api/job-titles/general'], ['DELETE', '/api/job-titles/general'],
    ['GET', '/api/job-title-requests'], ['POST', '/api/job-title-requests/decision'], ['POST', '/api/job-title-requests/00000000-0000-4000-8000-000000000000/approve'],
    ['POST', '/api/job-title-requests/00000000-0000-4000-8000-000000000000/reject'], ['PUT', '/api/bots/bot-a/job-title']]) {
    assert.ok(jobTitleOwnerMethod(method, path), path)
    const response = await call(api, method, path, {}, undefined)
    assert.deepEqual([response.status, response.body], [403, { error: 'JOB_TITLES_OWNER_REQUIRED' }], `${method} ${path}`)
  }
  assert.equal(jobTitleOwnerMethod('PATCH', '/api/bots/bot-a'), null)
  assert.equal((await f.saved('bot-a')).jobTitleId, 'general')
})

async function call(api, method, path, body, context) {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  request.method = method
  request.headers = {}
  const response = { writeHead(status) { this.status = status }, end(text) { this.body = text ? JSON.parse(text) : undefined } }
  const handled = await api(request, response, new URL(path, 'http://owner'), context)
  return handled === false ? { status: null } : response
}

const ownerApi = (f, delivered = []) => createOwnerApi({ ownerProfile: {}, userRules: {}, deliverMessage: async message => { delivered.push(message) },
  jobTitles: createJobTitlesPort((method, params) => f.request(method, params, owner)) })
const session = { capturedAuthorization: {} }

test('requests: filing changes nothing, then pending -> approved / rejected / stale with one result message each', async t => {
  const f = await fixture(t, [{ id: 'bot-a', name: 'A', position: '', role: 'r' }, { id: 'bot-b', name: 'B', position: '統括', role: 'r' }])
  await f.request('owner.read', {})
  const registry = new Map([['bot-a', { id: 'bot-a', name: 'A' }]])
  const notices = [], delivered = []
  const changes = []
  const port = createJobTitlesPort((method, params) => f.request(method, params), change => changes.push(change))
  const fileRequest = args => callMemberTool({ name: 'request_job_title_change', args, from: 'bot-a', registry, jobTitles: port, deliverMessage: async message => { notices.push(message) } })
  const masterBefore = await readFile(join(f.root, 'owner/job-titles.json'), 'utf8'), profileBefore = await readFile(join(f.state, 'bot-a/bot.json'), 'utf8')
  const filed = await fileRequest({ reason: '監査役を作る', baseVersion: 1, changes: [{ op: 'create', name: '監査', rules: '監査ルール' }, { op: 'update', id: 'general', rules: '新しい一般' }, { op: 'assign', botIds: ['bot-a'], jobTitleId: 'coordinator' }] })
  assert.deepEqual([filed.state, filed.version, filed.ownerNotice], ['pending', 1, { delivered: true }])
  assert.deepEqual(changes, [{ all: false, topics: ['job-titles'], botIds: [], roomIds: [] }], 'filing emits the job-titles change notice')
  assert.equal(await readFile(join(f.root, 'owner/job-titles.json'), 'utf8'), masterBefore, 'filing never changes the master')
  assert.equal(await readFile(join(f.state, 'bot-a/bot.json'), 'utf8'), profileBefore, 'filing never changes a profile')
  assert.equal(notices[0].from, 'bot-a')
  assert.equal(notices[0].target, 'user')
  assert.match(notices[0].message, /役職の変更を申請しました/u)
  assert.match(notices[0].message, /\+ 監査ルール/u)
  assert.match(notices[0].message, /- RULES bellteam\.role\.general v1/u)
  assert.match(notices[0].message, /A（bot-a） 一般 → 統括/u)
  const listed = await callMemberTool({ name: 'list_job_titles', args: {}, from: 'bot-a', registry, jobTitles: port })
  assert.deepEqual(listed.pending, [{ id: filed.requestId, requester: 'bot-a', state: 'pending', reason: '監査役を作る' }])
  assert.ok(listed.titles.every(title => typeof title.rules === 'string'))

  const api = ownerApi(f, delivered)
  const pending = await call(api, 'GET', '/api/job-title-requests?state=pending', undefined, session)
  const [card] = pending.body.requests
  assert.deepEqual(card.requester, { id: 'bot-a', name: 'A' })
  assert.deepEqual(card.affectedBots, [{ id: 'bot-a', name: 'A', from: { id: 'general', name: '一般' }, to: { id: 'coordinator', name: '統括' } }])
  assert.deepEqual(card.diff.map(item => [item.op, item.name]), [['update', '一般'], ['create', '監査']])

  // A second request filed against the same version goes stale once the first is approved.
  const second = await fileRequest({ reason: '名前変更', baseVersion: 1, changes: [{ op: 'update', id: 'coordinator', name: '総括' }] })
  const third = await fileRequest({ reason: '却下される', baseVersion: 1, changes: [{ op: 'delete', id: 'general' }] })
  const approved = await call(api, 'POST', `/api/job-title-requests/${filed.requestId}/approve`, undefined, session)
  assert.equal(approved.status, 200)
  assert.deepEqual([approved.body.result.state, approved.body.result.failures], ['approved', []])
  const master = JSON.parse(await readFile(join(f.root, 'owner/job-titles.json'), 'utf8'))
  assert.equal(master.version, 2)
  assert.deepEqual(master.titles.map(title => title.name), ['統括', '一般', '監査'])
  assert.equal((await f.saved('bot-a')).jobTitleId, 'coordinator')
  assert.ok(f.bodies.get('bot-a').startsWith('# 役職（統括）'), 'the reassigned Bot is regenerated')
  const history = (await readFile(join(f.root, 'owner/job-titles-history.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(history.map(entry => [entry.actor.kind, entry.requestId ?? null]), [['migration', null], ['owner', filed.requestId]])
  assert.equal((await call(api, 'POST', `/api/job-title-requests/${filed.requestId}/reject`, undefined, session)).status, 409)
  const stale = await call(api, 'POST', `/api/job-title-requests/${second.requestId}/approve`, undefined, session)
  assert.deepEqual([stale.status, stale.body.error, stale.body.state], [409, 'JOB_TITLES_STALE', 'stale'])
  const rejected = await call(api, 'POST', '/api/job-title-requests/decision', { ids: [third.requestId, second.requestId], decision: 'reject' }, session)
  assert.deepEqual(rejected.body.results.map(result => [result.state, result.error?.code ?? null]), [['rejected', null], ['stale', 'JOB_TITLE_REQUEST_DECIDED']])
  assert.equal(JSON.parse(await readFile(join(f.root, 'owner/job-titles.json'), 'utf8')).version, 2, 'stale and rejected requests apply nothing')
  assert.deepEqual(delivered.map(message => [message.target, /承認|却下|適用されません/u.exec(message.message)?.[0]]),
    [['bot-a', '承認'], ['bot-a', '適用されません'], ['bot-a', '却下']])
  assert.equal((await readdir(join(f.root, 'owner/job-title-requests'))).length, 3)
})

test('filing refuses an 11th title, duplicate names, unknown titles and bots, and a delete-then-assign', async t => {
  const f = await fixture(t, [{ id: 'bot-a', name: 'A', position: '', role: 'r' }])
  await f.request('owner.read', {})
  const file = changes => f.request('jobTitles.request', { requester: 'bot-a', reason: 'r', baseVersion: 1, changes })
  const nine = Array.from({ length: 9 }, (_, i) => ({ op: 'create', name: `T${i}`, rules: '' }))
  await assert.rejects(file(nine), { code: 'JOB_TITLES_LIMIT', status: 400 })
  await file(nine.slice(1)) // exactly 10 is allowed
  await assert.rejects(file([{ op: 'create', name: '一般', rules: '' }]), { code: 'JOB_TITLE_NAME_DUPLICATE' })
  await assert.rejects(file([{ op: 'update', id: 'coordinator', name: '一般' }]), { code: 'JOB_TITLE_NAME_DUPLICATE' })
  await assert.rejects(file([{ op: 'update', id: 'absent', rules: '' }]), { code: 'JOB_TITLE_NOT_FOUND', status: 404 })
  await assert.rejects(file([{ op: 'assign', botIds: ['bot-absent'], jobTitleId: 'general' }]), { code: 'BOT_NOT_FOUND', status: 404 })
  await assert.rejects(file([{ op: 'delete', id: 'general' }, { op: 'assign', botIds: ['bot-a'], jobTitleId: 'general' }]), { code: 'JOB_TITLE_NOT_FOUND' })
  await assert.rejects(file([{ op: 'create', name: 'x', rules: '', jobTitleId: 'general' }]), { code: 'JOB_TITLE_CHANGES_INVALID' })
  await assert.rejects(f.request('jobTitles.request', { requester: 'bot-absent', reason: 'r', baseVersion: 1, changes: [{ op: 'delete', id: 'general' }] }), { code: 'BOT_NOT_FOUND' })
})

test('Owner direct edit: stale baseVersion 409, delete of an assigned title clears its holders, per-bot assignment', async t => {
  const f = await fixture(t, [{ id: 'bot-a', name: 'A', position: '', role: 'r' }, { id: 'bot-b', name: 'B', position: '', role: 'r' }])
  await f.request('owner.read', {})
  const api = ownerApi(f)
  const created = await call(api, 'POST', '/api/job-titles', { name: '監査', rules: '監査ルール', baseVersion: 1 }, session)
  assert.equal(created.status, 201)
  const id = created.body.titles.find(title => title.name === '監査').id
  await assert.rejects(call(api, 'PUT', '/api/job-titles/general', { rules: 'x', baseVersion: 1 }, session), { code: 'JOB_TITLES_CHANGED', status: 409 })
  await assert.rejects(call(api, 'POST', '/api/job-titles', { name: '監査', rules: '', baseVersion: 2 }, session), { code: 'JOB_TITLE_NAME_DUPLICATE' })
  const assigned = await call(api, 'PUT', '/api/bots/bot-a/job-title', { jobTitleId: id }, session)
  assert.deepEqual(assigned.body.failures, [])
  assert.equal((await f.saved('bot-a')).jobTitleId, id)
  assert.ok(f.bodies.get('bot-a').startsWith('# 役職（監査）'))
  const removed = await call(api, 'DELETE', `/api/job-titles/${id}?baseVersion=3`, undefined, session)
  assert.equal(removed.status, 200)
  assert.deepEqual([(await f.saved('bot-a')).jobTitleId, (await f.saved('bot-b')).jobTitleId], ['', 'general'])
  assert.ok(f.bodies.get('bot-a').startsWith('# 自分のBot情報'))
  await call(api, 'PUT', '/api/bots/bot-b/job-title', { jobTitleId: '' }, session)
  assert.equal((await f.saved('bot-b')).jobTitleId, '')
  await assert.rejects(call(api, 'PUT', '/api/bots/bot-absent/job-title', { jobTitleId: '' }, session), { code: 'BOT_NOT_FOUND' })
})

test('HTTP DTO position alias both ways; MCP results carry assignment and jobTitle only', async () => {
  const bot = { id: 'bot-a', name: 'A', harness: 'claude', assignment: '設計', position: '設計', jobTitleId: 'general', jobTitle: { id: 'general', name: '一般' } }
  const inputs = []
  const bots = { listForClient: async () => [bot], clientListingState: () => 'active', get: () => bot, readMember: async () => bot,
    create: async input => { inputs.push(input); return bot } }
  const administration = { view: () => null, update: async (_id, input) => { inputs.push(input); return { bot } } }
  const api = createMemberProfileApi({ bots, administration, transport: { runningBots: async () => new Set() }, store: {}, sources: async () => [] })
  const list = await call(api, 'GET', '/api/bots', undefined)
  assert.equal(list.status, 200)
  await call(api, 'POST', '/api/bots', { name: 'A', position: '旧' })
  await call(api, 'PATCH', '/api/bots/bot-a', { position: '旧', assignment: '新' })
  await call(api, 'PATCH', '/api/bots/bot-a', { assignment: '新だけ' })
  assert.deepEqual(inputs, [{ name: 'A', assignment: '旧' }, { assignment: '新' }, { assignment: '新だけ' }])
  for (const [method, path, body] of [['POST', '/api/bots', { name: 'X', jobTitleId: 'coordinator' }], ['PATCH', '/api/bots/bot-a', { jobTitleId: 'coordinator' }], ['PATCH', '/api/bots/bot-a', { jobTitle: { id: 'coordinator' } }]]) {
    const refused = await call(api, method, path, body)
    assert.deepEqual([refused.status, refused.body], [400, { error: 'BOT_UPDATE_FIELD_INVALID' }])
  }
  assert.equal(inputs.length, 3, 'a refused body never reaches the save')
  const registry = new Map([[bot.id, bot]])
  registry.refresh = async () => registry
  const listed = (await callMemberTool({ name: 'list_bots', args: {}, from: 'bot-a', registry })).bots[0]
  assert.deepEqual([listed.assignment, listed.jobTitle, Object.hasOwn(listed, 'position')], ['設計', { id: 'general', name: '一般' }, false])
  const self = (await callMemberTool({ name: 'get_self', args: {}, from: 'bot-a', registry })).bot
  assert.deepEqual([self.assignment, self.jobTitle, Object.hasOwn(self, 'position')], ['設計', { id: 'general', name: '一般' }, false])
  assert.deepEqual(memberIdentity(new Map([[bot.id, { ...bot, position: undefined }]]), 'bot-a'), { id: 'bot-a', name: 'A', position: '設計', role: '' })
  assert.deepEqual(memberIdentity(registry, 'user').position, '')
})

test('Antigravity seats send the split marker with the raw body; other harnesses send nothing; parts are refused', async t => {
  const f = await fixture(t, [{ id: 'bot-ag', name: 'AG', harness: 'antigravity', position: '', role: 'r' }, { id: 'bot-cl', name: 'CL', position: '', role: 'r' }])
  await f.request('owner.read', {})
  assert.equal(f.splits.get('bot-ag'), 'antigravity')
  assert.equal(f.splits.get('bot-cl'), undefined)
  const ok = { botId: 'bot-ag', body: 'x' }
  validateMembersEffect('project.writeInstructions', { ...ok, split: 'antigravity' }, leased)
  assert.throws(() => validateMembersEffect('project.writeInstructions', { ...ok, parts: ['x'] }, leased))
  assert.throws(() => validateMembersEffect('project.writeInstructions', { ...ok, split: 'claude' }, leased))
})

// Real server output pinned as JSON fixtures for the clients (Windows Core, Apple, Linux/Android decode exactly these files).
// Ids, timestamps and generated title ids are normalised; JOB_TITLE_FIXTURES=write regenerates, otherwise the test compares.
const fixtureDirectory = new URL('./fixtures/job-titles/', import.meta.url)
function normalise(value) {
  let text = JSON.stringify(value, null, 2)
  const numbered = (pattern, label) => { const seen = new Map(); text = text.replace(pattern, id => { if (!seen.has(id)) seen.set(id, `${label}-${seen.size + 1}`); return seen.get(id) }) }
  numbered(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, 'request')
  numbered(/\bt-[0-9a-f]{8}\b/gu, 't-new')
  return text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/gu, '2026-12-10T00:00:00.000Z') + '\n'
}
async function pin(name, value) {
  const path = new URL(name, fixtureDirectory), text = typeof value === 'string' ? value : normalise(value)
  if (process.env.JOB_TITLE_FIXTURES === 'write') { await mkdir(fixtureDirectory, { recursive: true }); await writeFile(path, text) }
  assert.equal(await readFile(path, 'utf8'), text, `fixture ${name} drifted; run with JOB_TITLE_FIXTURES=write and review the diff`)
}

test('client fixtures: master, request cards, decision results and the change notice', async t => {
  const f = await fixture(t, [{ id: 'bot-a', name: 'A', position: '', role: 'r' }, { id: 'bot-b', name: 'B', position: '統括', role: 'r' }, { id: 'bot-n', name: 'N', position: '', role: '' }])
  await f.request('owner.read', {})
  const registry = new Map([['bot-a', { id: 'bot-a', name: 'A' }]])
  const changes = []
  const port = createJobTitlesPort((method, params) => f.request(method, params, owner), change => changes.push(change))
  const api = createOwnerApi({ ownerProfile: {}, userRules: {}, deliverMessage: async () => {}, jobTitles: port })
  const fileRequest = args => callMemberTool({ name: 'request_job_title_change', args, from: 'bot-a', registry, jobTitles: port })
  await fileRequest({ reason: '監査役を作り、統括を廃止し、無役職を一般にする', baseVersion: 1, changes: [
    { op: 'create', name: '監査', rules: '監査ルール' }, { op: 'update', id: 'general', rules: '新しい一般ルール' },
    { op: 'delete', id: 'coordinator' }, { op: 'assign', botIds: ['bot-n'], jobTitleId: 'general' }] })
  await fileRequest({ reason: '名前変更（先の申請の後で古くなる）', baseVersion: 1, changes: [{ op: 'update', id: 'general', name: '標準' }] })
  await pin('get-job-titles.json', (await call(api, 'GET', '/api/job-titles', undefined, session)).body)
  const pending = (await call(api, 'GET', '/api/job-title-requests?state=pending', undefined, session)).body
  // Both requests are filed in the same millisecond and listed by id (random); pin the larger request first.
  pending.requests.sort((a, b) => b.changes.length - a.changes.length)
  await pin('get-job-title-requests.json', pending)
  const ids = pending.requests.map(request => request.id)
  const decided = (await call(api, 'POST', '/api/job-title-requests/decision', { ids, decision: 'approve' }, session)).body
  assert.deepEqual(decided.results.map(result => [result.state, result.error?.code ?? null]), [['approved', null], ['stale', 'JOB_TITLES_STALE']])
  await pin('post-decision-results.json', decided)
  await pin('get-job-titles-after-approval.json', (await call(api, 'GET', '/api/job-titles', undefined, session)).body)
  // /api/events writes this change as one `messages` event (http-events.mjs); the topic is accepted there by N102's i06.
  assert.ok(changes.length >= 3 && changes.every(change => isDeepStrictEqual(change, { all: false, topics: ['job-titles'], botIds: [], roomIds: [] })))
  await pin('events-job-titles.txt', `event: messages\ndata: ${JSON.stringify({ at: '2026-12-10T00:00:00.000Z', ...changes[0] })}\n\n`)
})

test('apply budget: a slow per-bot stage answers at the budget with the unfinished Bots, then finishes in the background', async t => {
  const releases = []
  let open = false
  const gate = { then: (resolve, reject) => (open ? Promise.resolve() : new Promise(r => releases.push(r))).then(resolve, reject) }
  const f = await fixture(t, seats(20, i => ({ id: `bot-s${i}`, name: `S${i}`, position: '', role: 'r' })), { applyBudgetMs: 50, gate })
  open = true
  await f.request('owner.read', {})
  open = false
  const started = Date.now()
  const edited = await f.request('jobTitles.edit', { changes: [{ op: 'update', id: 'general', rules: 'new general rules' }], baseVersion: 1 }, owner)
  assert.ok(Date.now() - started < 5000)
  assert.equal(edited.version, 2, 'the master is applied')
  assert.ok(edited.failures.length > 0 && edited.failures.every(failure => failure.code === 'JOB_TITLE_APPLY_CONTINUING'))
  open = true; releases.forEach(release => release())
  for (let n = 0; n < 50 && !f.bodies.get('bot-s19')?.includes('new general rules'); n++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(f.bodies.get('bot-s19').includes('new general rules'), 'the background writes finish')
})

test('a history line whose master write failed does not approve the request, also after another change took its version', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'job-titles-lost-'))
  t.after(async () => { await chmod(directory, 0o700); await rm(directory, { recursive: true, force: true }) })
  const titles = new JobTitles({ directory }), holders = new Map()
  await titles.ensurePresets()
  const filed = await titles.file({ requester: 'bot-a', reason: 'r', baseVersion: 1, changes: [{ op: 'create', name: 'Lost', rules: '' }], holders })
  // The history file stays appendable, but the directory refuses the temporary file of the master.
  await chmod(directory, 0o500)
  await assert.rejects(titles.decide(filed.id, 'approve', { holders }), { code: 'EACCES' })
  await chmod(directory, 0o700)
  assert.equal((await titles.requests())[0].state, 'pending')
  await titles.apply([{ op: 'create', name: 'Other', rules: '' }], { baseVersion: 1, holders })
  assert.equal((await titles.request(filed.id)).state, 'pending')
  await assert.rejects(titles.decide(filed.id, 'approve', { holders }), { code: 'JOB_TITLES_STALE' })
})
