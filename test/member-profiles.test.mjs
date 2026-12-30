import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { memberReadTools, memberWriteTools, callMemberTool } from '../src/members/profiles-mcp.mjs'
import { createMemberProfileApi } from '../src/members/profiles-http.mjs'
import { createOwnerApi } from '../src/members/owner-http.mjs'
import { bellTeamTools, callBellTeamTool } from '../src/mcp-tools.mjs'
import { callOwnerTool } from '../src/mcp-owner-tools.mjs'

test('専用プロフィール受付は通常保存と実行設定の公開configureを分け、元の結果/失敗を保持する', async () => {
  const bot = { id: 'bot-a', name: 'Synthetic', avatar: 'data:image/png;base64,AAAA' }
  const registry = new Map([[bot.id, bot]])
  registry.refresh = async () => registry
  const saved = [], configured = [], pending = { applying: true, bot }
  registry.update = async (id, changes) => { saved.push([id, changes]); return { ...bot, ...changes } }
  const configure = async (id, changes) => { configured.push([id, changes]); return pending }
  const context = { from: bot.id, registry, configure }
  assert.deepEqual(await callMemberTool({ ...context, name: 'update_self', args: { role: 'fixture' } }), { bot: { ...bot, role: 'fixture', assignment: '', jobTitle: null } })
  assert.equal(await callMemberTool({ ...context, name: 'update_bot', args: { botId: bot.id, model: 'candidate', role: 'fixture' } }), pending)
  assert.deepEqual(saved, [[bot.id, { role: 'fixture' }]])
  assert.deepEqual(configured, [[bot.id, { model: 'candidate', role: 'fixture' }]])
  const refusal = new Error('SYNTHETIC_CONFIGURATION_REFUSED')
  await assert.rejects(callMemberTool({ ...context, name: 'update_self', args: { reasoningEffort: 'high' }, configure: async () => { throw refusal } }), error => error === refusal)
  assert.equal(saved.length, 1)
  const state = { state: 'failed', effect: 'possible' }
  const viewed = await callBellTeamTool({ ...context, name: 'get_self', internalUrl: 'http://synthetic', botView: value => ({ ...value, configurationApplication: state }) })
  assert.equal(viewed.bot.hasAvatar, true)
  assert.equal(viewed.bot.avatarUrl, undefined)
  assert.equal(Object.hasOwn(viewed.bot, 'avatar'), false)
  assert.deepEqual(viewed.bot.configurationApplication, state)
  await assert.rejects(callMemberTool({ ...context, name: 'get_bot', args: { botId: 'absent' } }), /BOT_NOT_FOUND/u)
  await assert.rejects(callMemberTool({ ...context, name: 'update_user_rules' }), /USER_RULES_INVALID/u)
  for (const tool of [...memberReadTools, ...memberWriteTools]) {
    assert.equal(bellTeamTools.filter(item => item.name === tool.name).length, 1)
    assert.equal(bellTeamTools.find(item => item.name === tool.name), tool)
  }
  assert.equal(bellTeamTools.some(tool => tool.name === 'update_user_rules'), true)
})

test('Bot作成後の記憶領域失敗を隠さず、既に保存したBotを消さない', async () => {
  const registry = new Map(), bot = { id: 'bot-new', name: 'Synthetic' }
  registry.create = async () => { registry.set(bot.id, bot); return bot }
  const failure = new Error('SYNTHETIC_SCOPE_FAILED')
  await assert.rejects(callMemberTool({ name: 'create_bot', args: { name: bot.name }, registry,
    memory: { async ensureScope(id, scope) { assert.deepEqual([id, scope], [bot.id, 'personal']); throw failure } },
  }), error => error === failure)
  assert.equal(registry.get(bot.id), bot)
})

test('member MCP advertises Antigravity on create and both edit tools', function assertMemberAntigravity() {
  for (const name of ['create_bot', 'update_bot', 'update_self']) {
    const harness = bellTeamTools.find(tool => tool.name === name).inputSchema.properties.harness
    assert.equal(harness.enum.includes('antigravity'), true, name)
    assert.equal(harness.enum.includes('antigravity-cli'), false, name)
  }
})

function response() {
  return { status: null, body: null, writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
}

test('プロフィールHTTPは実行担当の公開view/update結果をそのまま公開する', async () => {
  const bot = { id: 'bot-a', name: 'Synthetic' }, bots = new Map([[bot.id, bot]])
  const application = { state: 'pending' }, saved = { bot, applying: true }
  const api = createMemberProfileApi({ bots, administration: {
    view(value) { return { ...value, configurationApplication: application } },
    async update(id, changes) { assert.equal(id, bot.id); assert.deepEqual(changes, { model: 'candidate' }); return saved },
  } })
  const url = new URL('http://synthetic/api/bots/bot-a'), get = response()
  await api({ method: 'GET' }, get, url)
  assert.equal(get.status, 200)
  assert.deepEqual(get.body.bot.configurationApplication, application)
  const request = Readable.from([Buffer.from('{"model":"candidate"}')]); request.method = 'PATCH'
  const patch = response()
  await api(request, patch, url)
  assert.equal(patch.status, 200)
  assert.deepEqual(patch.body, saved)
})

test('HTTP profile/avatar and MCP self use fresh full profiles rather than image-free projection', async () => {
  const bot = { id: 'bot-a', name: 'Synthetic', avatar: 'data:image/png;base64,AAAA' }
  const bots = new Map()
  bots.readMember = async id => { assert.equal(id, bot.id); return bot }
  const api = createMemberProfileApi({ bots, administration: {} })
  const profile = response()
  await api({ method: 'GET' }, profile, new URL('http://synthetic/api/bots/bot-a'))
  assert.equal(profile.body.bot.avatar, bot.avatar)
  const avatar = { status: null, body: null, writeHead(status) { this.status = status }, end(body) { this.body = body } }
  await api({ method: 'GET', headers: {} }, avatar, new URL('http://synthetic/api/bots/bot-a/avatar'))
  assert.equal(avatar.status, 200); assert.deepEqual(avatar.body, Buffer.from('AAAA', 'base64'))
  bots.set(bot.id, { id: bot.id, name: bot.name })
  bots.refresh = async () => bots
  const result = await callBellTeamTool({ name: 'get_self', from: bot.id, registry: bots, internalUrl: 'http://synthetic' })
  assert.equal(result.bot.hasAvatar, true); assert.equal(result.bot.avatarUrl, undefined)
  const unavailable = Object.assign(new Error('MEMBERS_UNAVAILABLE'), { code: 'MEMBERS_UNAVAILABLE', status: 503 })
  bots.readMember = async () => { throw unavailable }
  await assert.rejects(api({ method: 'GET' }, response(), new URL('http://synthetic/api/bots/bot-a')), error => error === unavailable)
})

test('Owner HTTP/MCPは保存だけを行い、専用MCPの境界を変えない（指示の作り直しはmembers、bd14 E4）', async () => {
  const calls = []
  let profile = { name: 'before' }, text = 'before'
  const userRules = { async update(value) { text = value; calls.push('rules-saved'); return text } }
  const ownerProfile = { async update(value) { profile = value; calls.push('profile-saved'); return profile } }
  const api = createOwnerApi({ ownerProfile, userRules })
  for (const [method, path, body] of [
    ['PATCH', '/api/owner', { name: 'saved' }], ['PUT', '/api/user-rules', { text: 'saved' }],
  ]) {
    const request = Readable.from([Buffer.from(JSON.stringify(body))]); request.method = method
    const output = response()
    await api(request, output, new URL(path, 'http://synthetic'))
    assert.equal(output.status, 200)
  }
  assert.deepEqual(profile, { name: 'saved' }); assert.equal(text, 'saved')
  assert.deepEqual(calls, ['profile-saved', 'rules-saved'])
  assert.deepEqual(await callOwnerTool({ name: 'update_user_rules', arguments: { text: 'mcp-saved' }, userRules }), { text: 'mcp-saved' })
  const count = calls.length
  await assert.rejects(callOwnerTool({ name: 'update_user_rules', arguments: { text: 'ignored', extra: true }, userRules }), /TOOL_ARGUMENT_INVALID/u)
  assert.equal(calls.length, count)
})

test('Members protocol accepts interactionMode/runtimeMode in profile results and rejects other values', async () => {
  const { validateMembersResult } = await import('../src/members/protocol.mjs')
  const bot = { id: 'bot-a', name: 'A', harness: 'grok', session: 'bot-a', interactionMode: 'default', runtimeMode: 'turbo' }
  validateMembersResult('profile.create', { bot })
  validateMembersResult('profile.create', { bot: { ...bot, interactionMode: 'plan', runtimeMode: 'supervised' } })
  assert.throws(() => validateMembersResult('profile.create', { bot: { ...bot, runtimeMode: 'x' } }))
  assert.throws(() => validateMembersResult('profile.create', { bot: { ...bot, interactionMode: 'x' } }))
})

test('プロフィールHTTPはactiveFallbackを単体GETに載せ、未対応のtransportでは項目を出さない', async () => {
  const bot = { id: 'bot-a', name: 'Synthetic' }, bots = new Map([[bot.id, bot]])
  const fallback = { harness: 'codex', model: 'synthetic-model', reasoningEffort: 'high' }
  const read = async transport => {
    const out = response()
    await createMemberProfileApi({ bots, transport, administration: {} })({ method: 'GET' }, out, new URL('http://synthetic/api/bots/bot-a'))
    return out.body.bot
  }
  assert.deepEqual((await read({ seatFallback: () => fallback })).activeFallback, fallback)
  assert.equal((await read({ seatFallback: () => null })).activeFallback, null)
  assert.equal(Object.hasOwn(await read({}), 'activeFallback'), false)
})

test('?profile=omit drops only the four profile texts from the list; other requests are unchanged (F71)', async () => {
  const bot = { id: 'bot-a', name: 'Synthetic', profileText: 'p', personality: 'c', speechStyle: 's', role: 'r', assignment: 'a' }
  const api = createMemberProfileApi({ bots: new Map([[bot.id, bot]]), transport: { runningBots: async () => new Set() }, administration: {}, store: {}, sources: async () => [] })
  const read = async query => {
    let body
    await api({ method: 'GET', headers: {} }, { writeHead() {}, end(value) { body = value } }, new URL('http://synthetic/api/bots' + query))
    return JSON.parse(body).bots[0]
  }
  const full = await read(''), compact = await read('?avatar=omit&profile=omit')
  const { profileText, personality, speechStyle, role, ...rest } = full
  assert.deepEqual([profileText, personality, speechStyle, role], ['p', 'c', 's', 'r'])
  assert.deepEqual(compact, rest)
  assert.deepEqual(await read('?profile=full'), full)
})

test('list carries activeCloneCount only for Bots with active clones and never while deleting (SC6)', async () => {
  const bots = new Map(['bot-a', 'bot-b', 'bot-c'].map(id => [id, { id }]))
  bots.get('bot-c').deleting = true
  let counts = { 'bot-a': 2, 'bot-c': 1 }
  const list = async seatClones => {
    let body
    const api = createMemberProfileApi({ bots, transport: { runningBots: async () => new Set() }, administration: {}, store: {}, sources: async () => [], seatClones })
    await api({ method: 'GET', headers: {} }, { writeHead() {}, end(value) { body = value } }, new URL('http://synthetic/api/bots'))
    return Object.fromEntries(JSON.parse(body).bots.map(bot => [bot.id, bot.activeCloneCount]))
  }
  const facade = { activeCounts: () => counts }
  assert.deepEqual(await list(facade), { 'bot-a': 2, 'bot-b': undefined, 'bot-c': undefined })
  counts = {}
  assert.deepEqual(await list(facade), { 'bot-a': undefined, 'bot-b': undefined, 'bot-c': undefined })
  assert.deepEqual(await list(null), await list(facade))
})

test('list carries the addressable clones with only their public keys (clone chat)', async () => {
  const bots = new Map(['bot-a', 'bot-b', 'bot-c'].map(id => [id, { id }]))
  bots.get('bot-c').deleting = true
  const clone = { cloneId: 'aaaaaaaaaaaa', sessionName: 'private' }
  const seatClones = { addressableClones: () => ({ 'bot-a': [{ ...clone, number: 2 }, clone], 'bot-b': [], 'bot-c': [clone] }) }
  let body
  const api = createMemberProfileApi({ bots, transport: { runningBots: async () => new Set() }, administration: {}, store: {}, sources: async () => [], seatClones })
  await api({ method: 'GET', headers: {} }, { writeHead() {}, end(value) { body = value } }, new URL('http://synthetic/api/bots'))
  assert.deepEqual(Object.fromEntries(JSON.parse(body).bots.map(bot => [bot.id, bot.clones])), {
    'bot-a': [{ cloneId: clone.cloneId, number: 2 }, { cloneId: clone.cloneId }], 'bot-b': undefined, 'bot-c': undefined,
  })
})

test('Bot responses carry modelLabel for the configured and fallback model only when the catalog knows it', async () => {
  const bot = { id: 'bot-a', name: 'Synthetic', harness: 'antigravity', model: 'gemini-pro-orchestrator' }
  const bots = new Map([[bot.id, bot]])
  bots.create = async () => bot
  const names = { 'antigravity gemini-pro-orchestrator': 'Orchestrator (Carbon)', 'claude opus': 'Claude Opus' }
  const models = { labelOf: (harness, model) => names[`${harness} ${model}`] ?? null }
  let fallback = { harness: 'claude', model: 'opus' }
  const transport = { runningBots: async () => new Set(), seatFallback: () => fallback }
  const api = createMemberProfileApi({ bots, transport, administration: { update: async () => ({ bot, applying: true }) }, store: {}, sources: async () => [], models })
  const call = async (method, path, payload) => {
    let body
    const request = payload ? Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), { method, headers: {} }) : { method, headers: {} }
    await api(request, { writeHead() {}, end(value) { body = value } }, new URL('http://synthetic' + path))
    return JSON.parse(body)
  }
  for (const value of [(await call('GET', '/api/bots')).bots[0], (await call('GET', '/api/bots/bot-a')).bot]) {
    assert.equal(value.modelLabel, 'Orchestrator (Carbon)')
    assert.equal(value.activeFallback.modelLabel, 'Claude Opus')
  }
  assert.equal((await call('PATCH', '/api/bots/bot-a', {})).bot.modelLabel, 'Orchestrator (Carbon)')
  assert.equal((await call('POST', '/api/bots', {})).bot.modelLabel, 'Orchestrator (Carbon)')
  fallback = { harness: 'claude', model: 'unknown' }
  assert.equal(Object.hasOwn((await call('GET', '/api/bots')).bots[0].activeFallback, 'modelLabel'), false)
})

test('Bot responses carry limitWait only while the member waits for a limit', async () => {
  const bot = { id: 'bot-a', name: 'Synthetic', harness: 'claude', model: 'opus' }
  const bots = new Map([[bot.id, bot]])
  let wait = { resetAt: '2026-12-30T12:00:00.000Z' }
  const transport = { runningBots: async () => new Set(), limitWait: () => wait }
  const api = createMemberProfileApi({ bots, transport, administration: {}, store: {}, sources: async () => [] })
  const call = async path => {
    let body
    await api({ method: 'GET', headers: {} }, { writeHead() {}, end(value) { body = value } }, new URL('http://synthetic' + path))
    return JSON.parse(body)
  }
  const both = async () => [(await call('/api/bots')).bots[0], (await call('/api/bots/bot-a')).bot]
  for (const value of await both()) assert.deepEqual(value.limitWait, wait)
  wait = null
  for (const value of await both()) assert.equal(Object.hasOwn(value, 'limitWait'), false)
})

test('GET /api/bots/:id?avatar=omit stays under 20 KB with production-sized avatars; the default is unchanged (F99)', async () => {
  const image = 'data:image/png;base64,' + 'A'.repeat(250_000)
  const bot = { id: 'bot-a', name: 'Synthetic', profileText: 'プ'.repeat(600), personality: 'せ'.repeat(600), speechStyle: 'く'.repeat(600), role: 'や'.repeat(600),
    avatar: image, avatarLarge: image, avatarSource: image, avatarLargeSource: image }
  const { avatar, avatarLarge, avatarSource, avatarLargeSource, ...rest } = bot
  const flags = { hasAvatar: true, hasAvatarLarge: true }
  const read = async (bots, query) => {
    const out = response()
    await createMemberProfileApi({ bots, administration: {} })({ method: 'GET' }, out, new URL('http://synthetic/api/bots/bot-a' + query))
    return out.body.bot
  }
  const plain = new Map([[bot.id, bot]])
  const facade = { readMember: async () => bot, readMemberSummary: async () => ({ ...rest, ...flags }) }
  for (const bots of [plain, facade]) {
    const compact = await read(bots, '?avatar=omit')
    assert.deepEqual(compact, { ...rest, ...flags })
    assert.ok(Buffer.byteLength(JSON.stringify({ bot: compact })) <= 20_000)
    assert.deepEqual(await read(bots, ''), bot)
  }
  console.log('F99 bytes', Buffer.byteLength(JSON.stringify({ bot: await read(plain, '?avatar=omit') })), Buffer.byteLength(JSON.stringify({ bot })))
})
