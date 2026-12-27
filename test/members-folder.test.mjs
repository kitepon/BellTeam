// S5 folder check on save (docs/architecture/modules/members/remote-seat.md "Folder check on save").
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRegistry } from '../src/bot-registry.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'
import { createMembersDispatcher } from '../src/members/dispatcher.mjs'
import { validateMembersEffect, validateMembersEffectResult } from '../src/members/protocol.mjs'

const context = Object.freeze({ generation: 'test', leaseId: 'lease', rootId: 'root', ownerWrite: false, continuation: false })

async function fixture(t, reason = () => null, existing = {}) {
  const root = await mkdtemp(join(tmpdir(), 'members-folder-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [{ id: 'bot-a', displayName: 'Synthetic', harness: 'claude', session: 'bot-a', project: '/unused' }] }))
  await mkdir(join(root, 'state'))
  await new BotRegistry({ seedPath, botsRoot: join(root, 'bots'), stateRoot: join(root, 'state/bots') }).initialize()
  const profilePath = join(root, 'state/bots/bot-a/bot.json')
  const saved = JSON.parse(await readFile(profilePath, 'utf8'))
  await writeFile(profilePath, JSON.stringify({ ...saved, ...existing }))
  await new OwnerProfile({ root }).initialize(); await new UserRules({ root }).initialize()
  const roots = new Map([['mac', '/Users/fixture/BellTeam'], ['rabbit', '/home/fixture/Seats'], ['fox', 'C:\\Users\\fixture\\BellTeam']])
  const workspaces = [], projections = [], lookups = [], syncs = []
  let syncReceipt = () => ({ reason: null })
  const effect = async (method, params) => {
    if (['project.readPreviousSession', 'project.composeInstructions'].includes(method)) return ''
    if (method === 'terminals.docs.sync') {
      syncs.push(params)
      return { ...params, observedAt: '2026-12-09T00:00:00.000Z', ...await syncReceipt(params) }
    }
    if (method === 'terminals.workspaceRoot') {
      lookups.push(params.terminalId)
      return roots.get(params.terminalId) ?? null
    }
    if (method === 'terminals.workspace') {
      workspaces.push(params)
      const workspaceRoot = roots.get(params.terminalId) ?? null
      const failure = workspaceRoot ? reason(params) : 'TERMINAL_NOT_FOUND'
      const observation = { terminalId: params.terminalId, workspaceRoot, observedAt: '2026-12-09T00:00:00.000Z', reason: failure }
      if (failure) return observation
      const separator = workspaceRoot.includes('\\') ? '\\' : '/'
      const path = [workspaceRoot, 'bots', params.botId].join(separator)
      return { ...observation, botDir: { path, docs: path + separator + 'docs', work: path + separator + 'work',
        environment: path + separator + 'environment', assets: path + separator + 'assets',
        characterSheet: path + separator + 'assets' + separator + 'character-sheet',
        shared: workspaceRoot + separator + 'shared', ready: true } }
    }
  }
  const restart = async () => {
    const dispatcher = createMembersDispatcher({ root, effect, projection: async record => { projections.push(record) } })
    await dispatcher.control('initialize', { generation: 'test' }, { ...context, leaseId: null })
    await dispatcher.control('resume', {})
    return (method, params) => dispatcher.dispatch(method, params, context)
  }
  return { request: await restart(), restart, workspaces, projections, roots, root, lookups, syncs,
    syncWith: result => { syncReceipt = result } }
}

test('new remote seats provision the selected terminal workspace and save a v8-compatible path pair', async t => {
  const f = await fixture(t)
  for (const terminalId of ['mac', 'rabbit', 'fox']) {
    const legacyInput = { name: 'New seat', harness: 'claude', terminalId, projectRoot: '/ignored/legacy', createFolder: true }
    const { bot, folderCheck } = await f.request('profile.create', { input: legacyInput })
    const { id } = bot
    const separator = terminalId === 'fox' ? '\\' : '/'
    assert.equal(bot.projectRoot, [f.roots.get(terminalId), 'bots', id].join(separator))
    assert.equal(folderCheck.checked, true)
    assert.deepEqual(f.workspaces.at(-1), { terminalId, botId: id })
    const saved = JSON.parse(await readFile(join(f.root, 'state/bots', id, 'bot.json'), 'utf8'))
    assert.equal(saved.terminalId, terminalId)
    assert.equal(saved.schema, 'bellteam.bot.v9')
    assert.equal(saved.projectRoot, bot.projectRoot)
  }
})

test('a workspaceRoot edit changes fresh profile and roster paths without writing the Bot', async t => {
  const f = await fixture(t)
  const { bot } = await f.request('profile.update', { botId: 'bot-a', changes: { terminalId: 'mac' } })
  assert.equal(bot.projectRoot, '/Users/fixture/BellTeam/bots/bot-a')
  f.roots.set('mac', '/Users/fixture/other')
  const { bot: fresh } = await f.request('profile.read', { botId: 'bot-a' })
  assert.equal(fresh.projectRoot, '/Users/fixture/other/bots/bot-a')
  await f.request('profiles.read', {})
  assert.equal(f.projections.at(-2).bot.projectRoot, fresh.projectRoot)
  await f.request('profile.update', { botId: 'bot-a', changes: { role: 'Updated', projectRoot: '/ignored/echo', createFolder: true } })
  assert.equal(f.workspaces.length, 1, 'legacy fields do not re-provision an unchanged binding')
  const path = join(f.root, 'state/bots/bot-a/bot.json')
  assert.equal(JSON.parse(await readFile(path, 'utf8')).projectRoot, fresh.projectRoot)
  f.roots.delete('mac')
  const { bot: disconnected } = await f.request('profile.update', { botId: 'bot-a', changes: { role: 'Still remote' } })
  assert.equal(disconnected.projectRoot, '', 'reads do not expose the rollback path')
  assert.equal(JSON.parse(await readFile(path, 'utf8')).projectRoot, fresh.projectRoot)
  const { bot: local } = await f.request('profile.update', { botId: 'bot-a', changes: { terminalId: '' } })
  assert.deepEqual([local.terminalId, local.projectRoot], ['', ''])
  const saved = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual([saved.terminalId, saved.projectRoot], ['', ''])
})

test('the initial snapshot has no terminal effect and a fresh snapshot resolves stored legacy bindings', async t => {
  const f = await fixture(t, undefined, { terminalId: 'rabbit', projectRoot: '/old/repo' })
  const path = join(f.root, 'state/bots/bot-a/bot.json')
  assert.deepEqual(f.lookups, [])
  assert.equal(f.projections.at(-2).bot.projectRoot, '')
  await f.request('profiles.read', {})
  assert.deepEqual(f.lookups, ['rabbit'])
  assert.equal(f.projections.at(-2).bot.projectRoot, '/home/fixture/Seats/bots/bot-a')
  assert.equal(JSON.parse(await readFile(path, 'utf8')).projectRoot, '/old/repo')
})

test('unreachable terminals save unchecked and invalid workspace bindings fail before saving', async t => {
  const f = await fixture(t, ({ terminalId }) => terminalId === 'mac' ? 'UNREACHABLE' : 'FOLDER_INSIDE_GIT_REPO')
  const { bot, folderCheck } = await f.request('profile.update', { botId: 'bot-a', changes: { terminalId: 'mac' } })
  assert.equal(bot.projectRoot, '/Users/fixture/BellTeam/bots/bot-a')
  assert.equal(folderCheck.checked, false)
  assert.equal(folderCheck.reason, 'UNREACHABLE')
  await assert.rejects(f.request('profile.update', { botId: 'bot-a', changes: { terminalId: 'fox' } }), { code: 'FOLDER_INSIDE_GIT_REPO', status: 400 })
  await assert.rejects(f.request('profile.update', { botId: 'bot-a', changes: { terminalId: 'missing' } }), { code: 'TERMINAL_NOT_FOUND', status: 404 })
  const calls = f.workspaces.length
  await assert.rejects(f.request('profile.update', { botId: 'bot-a', changes: { terminalId: 'fox', avatarSource: '' } }), { code: 'BOT_AVATAR_CROP_INVALID' })
  assert.equal(f.workspaces.length, calls)
  assert.equal((await f.request('profile.read', { botId: 'bot-a' })).bot.terminalId, 'mac')
})

test('only an existing seat rebind copies missing docs in each host direction; conflict receipts settle the intent', async t => {
  const f = await fixture(t)
  await f.request('profile.create', { input: { name: 'New seat', terminalId: 'mac' } })
  assert.deepEqual(f.syncs, [])
  f.syncWith(() => ({ reason: null, sourceExists: true, sourceFiles: 2, skipped: 0,
    written: ['notes.md'], same: [], conflicts: [{ path: 'keep.md', reason: 'DIFFERS', sourceSha256: 'a'.repeat(64) }] }))
  for (const terminalId of ['mac', 'fox', '']) {
    const { bot } = await f.request('profile.update', { botId: 'bot-a', changes: { terminalId } })
    assert.equal(bot.terminalId, terminalId)
    assert.equal(JSON.stringify(bot).includes('pendingDocsSources'), false)
    await f.request('profile.syncPendingDocs', { botId: 'bot-a' })
  }
  await f.request('profile.startup', { botId: 'bot-a', shortTermMemory: '' })
  await f.request('profile.syncPendingDocs', { botId: 'bot-a' })
  assert.deepEqual(f.syncs, [
    { botId: 'bot-a', from: 'container', to: 'mac' },
    { botId: 'bot-a', from: 'mac', to: 'fox' },
    { botId: 'bot-a', from: 'fox', to: 'container' },
  ])
})

test('offline rebind survives restart and retries once a current workspace launches', async t => {
  let offline = true
  const f = await fixture(t, () => offline ? 'UNREACHABLE' : null)
  const { folderCheck } = await f.request('profile.update', { botId: 'bot-a', changes: { terminalId: 'mac' } })
  assert.equal(folderCheck.checked, false)
  const profilePath = join(f.root, 'state/bots/bot-a/bot.json')
  const stored = async () => JSON.parse(await readFile(profilePath, 'utf8'))
  assert.deepEqual((await stored()).pendingDocsSources, [''])

  const request = await f.restart()
  await request('profile.read', { botId: 'bot-a' })
  await request('profile.update', { botId: 'bot-a', changes: { role: 'Offline rename' } })
  const launch = { botId: 'bot-a', sessionName: 'bot-a', shortTermMemory: '' }
  await request('profile.launchContext', { ...launch, forkCwd: '/old/checkout' })
  assert.deepEqual(f.syncs, [])
  f.syncWith(() => ({ reason: 'TERMINAL_UNAVAILABLE' }))
  await request('profile.launchContext', launch)
  assert.deepEqual(f.syncs, [], 'the launch itself makes no transfer')
  const drain = () => request('profile.syncPendingDocs', { botId: 'bot-a' })
  await drain()
  assert.deepEqual((await stored()).pendingDocsSources, [''])
  offline = false
  f.syncWith(() => ({ reason: null }))
  await drain()
  assert.equal((await stored()).pendingDocsSources, undefined)
  await drain()
  assert.deepEqual(f.syncs, Array(2).fill({ botId: 'bot-a', from: 'container', to: 'mac' }))
})

test('a second move retains unresolved sources and container startup retries an unavailable terminal', async t => {
  const f = await fixture(t)
  f.syncWith(({ from }) => ({ reason: from === 'container' ? 'TERMINAL_UNAVAILABLE' : null }))
  const drain = () => f.request('profile.syncPendingDocs', { botId: 'bot-a' })
  const update = async terminalId => { await f.request('profile.update', { botId: 'bot-a', changes: { terminalId } }); await drain() }
  await update('mac')
  await update('fox')
  f.syncWith(() => ({ reason: 'TERMINAL_UNAVAILABLE' }))
  await update('')
  f.syncWith(() => ({ reason: null }))
  await f.request('profile.startup', { botId: 'bot-a', shortTermMemory: '' })
  await drain()
  assert.deepEqual(f.syncs.map(({ from, to }) => [from, to]), [
    ['container', 'mac'], ['mac', 'fox'], ['container', 'fox'], ['fox', 'container'], ['fox', 'container'],
  ])
})

test('docs sync accepts only the closed request and receipt formats', () => {
  const method = 'terminals.docs.sync'
  const request = { botId: 'bot-a', from: 'container', to: 'mac' }
  const receipt = { ...request, observedAt: '2026-12-09T00:00:00.000Z', reason: 'TERMINAL_UNAVAILABLE' }
  validateMembersEffect(method, request, context)
  validateMembersEffectResult(method, receipt)
  for (const bad of [{ ...request, path: '/unexpected' }, { ...request, to: '../mac' }, { ...request, to: request.from }])
    assert.throws(() => validateMembersEffect(method, bad, context), { code: 'MEMBERS_INPUT_INVALID' })
  for (const bad of [{ ...receipt, extra: true }, { ...receipt, reason: undefined }, { ...receipt, skipped: -1 },
    { ...receipt, same: [42] }, { ...receipt, conflicts: [{ path: 'keep.md', reason: 'DIFFERS', content: 'extra' }] }])
    assert.throws(() => validateMembersEffectResult(method, bad), { code: 'MEMBERS_RESULT_INVALID' })
})

test('an existing terminal named container is never mistaken for the server endpoint', async t => {
  const f = await fixture(t)
  f.roots.set('container', '/home/fixture/BellTeam')
  const update = async terminalId => { await f.request('profile.update', { botId: 'bot-a', changes: { terminalId } }); await f.request('profile.syncPendingDocs', { botId: 'bot-a' }) }
  await update('container')
  await update('fox')
  assert.deepEqual(f.syncs, [{ botId: 'bot-a', from: 'container', to: 'fox' }])
  const saved = JSON.parse(await readFile(join(f.root, 'state/bots/bot-a/bot.json'), 'utf8'))
  assert.deepEqual(saved.pendingDocsSources, ['container'])
})

test('project instructions write accepts only the closed request and receipt formats', () => {
  const method = 'terminals.project.writeInstructions'
  const request = { terminalId: 'mac', botId: 'bot-a', body: '# rules' }
  const receipt = { terminalId: 'mac', botId: 'bot-a', observedAt: '2026-12-10T00:00:00.000Z', reason: null, bytes: 7 }
  validateMembersEffect(method, request, context)
  validateMembersEffectResult(method, receipt)
  for (const bad of [{ ...request, path: '/x' }, { ...request, botId: '../a' }, { terminalId: 'mac', botId: 'bot-a' }, { ...request, body: 1 }])
    assert.throws(() => validateMembersEffect(method, bad, context), { code: 'MEMBERS_INPUT_INVALID' })
  for (const bad of [{ ...receipt, extra: true }, { ...receipt, reason: undefined }, { ...receipt, bytes: -1 }])
    assert.throws(() => validateMembersEffectResult(method, bad), { code: 'MEMBERS_RESULT_INVALID' })
})

test('launch and save answer while a copy hangs; one job per Bot; a rebind during the copy removes no source', async t => {
  const f = await fixture(t)
  let release, started
  const hung = new Promise(resolve => { release = resolve }), copying = new Promise(resolve => { started = resolve })
  f.syncWith(() => { started(); return hung })
  await f.request('profile.update', { botId: 'bot-a', changes: { terminalId: 'mac' } })
  const drain = () => f.request('profile.syncPendingDocs', { botId: 'bot-a' })
  const first = drain(), joined = drain()
  await copying
  // Saving and launching answer while the copy is still unresolved (the lock is not held).
  await f.request('profile.launchContext', { botId: 'bot-a', sessionName: 'bot-a', shortTermMemory: '' })
  await f.request('profile.update', { botId: 'bot-a', changes: { terminalId: 'fox' } })
  assert.equal(f.syncs.length, 1)
  f.syncWith(() => ({ reason: null }))
  release({ reason: null })
  await Promise.all([first, joined])
  assert.deepEqual(f.syncs.map(({ from, to }) => [from, to]), [['container', 'mac'], ['mac', 'fox'], ['container', 'fox']])
  assert.equal(JSON.parse(await readFile(join(f.root, 'state/bots/bot-a/bot.json'), 'utf8')).pendingDocsSources, undefined)
})

test('a local gemini-web seat launches without a copy and the drain settles its stale source', async t => {
  const f = await fixture(t, undefined, { harness: 'gemini-web', runtimeMode: 'turbo', terminalId: '', pendingDocsSources: ['fox'] })
  await f.request('profile.launchContext', { botId: 'bot-a', sessionName: 'bot-a', shortTermMemory: '' })
  await f.request('profile.startup', { botId: 'bot-a', shortTermMemory: '' })
  assert.deepEqual(f.syncs, [])
  await f.request('profile.syncPendingDocs', { botId: 'bot-a' })
  assert.deepEqual(f.syncs, [{ botId: 'bot-a', from: 'fox', to: 'container' }])
})
