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
  const workspaces = [], projections = [], lookups = []
  const effect = async (method, params) => {
    if (method === 'project.readPreviousSession') return ''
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
  const dispatcher = createMembersDispatcher({ root, effect, projection: async record => { projections.push(record) } })
  await dispatcher.control('initialize', { generation: 'test' }, { ...context, leaseId: null })
  await dispatcher.control('resume', {})
  const request = (method, params) => { dispatcher.validateRequest(method, params, context); return dispatcher.dispatch(method, params, context) }
  return { request, workspaces, projections, roots, root, lookups }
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
    assert.equal(saved.schema, 'bellteam.bot.v8')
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
