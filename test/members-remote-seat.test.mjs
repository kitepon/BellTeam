// Remote seat C1/C6 members contracts (docs/architecture/modules/members/remote-seat.md).
import assert from 'node:assert/strict'
import test from 'node:test'
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRegistry } from '../src/bot-registry.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'
import { createMembersDispatcher } from '../src/members/dispatcher.mjs'
import { validateMembersResult } from '../src/members/protocol.mjs'
import { operateMembersProject } from '../src/members-project-files.mjs'
import { listMemberDocs, readMemberDoc, writeMemberDoc } from '../src/project-docs.mjs'

const context = Object.freeze({ generation: 'test', leaseId: 'lease', rootId: 'root', ownerWrite: false, continuation: false })
const binding = { terminalId: 'mac-owner' }

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'members-remote-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [{ id: 'bot-a', displayName: 'Synthetic', harness: 'claude', session: 'bot-a', project: '/unused' }] }))
  await mkdir(join(root, 'state'))
  await new BotRegistry({ seedPath, botsRoot: join(root, 'bots'), stateRoot: join(root, 'state/bots') }).initialize()
  await new OwnerProfile({ root }).initialize(); await new UserRules({ root }).initialize()
  const effects = [], records = []
  const terminal = { root: '/Users/fixture/BellTeam' }
  const effect = async (method, params) => {
    effects.push(method)
    if (method === 'project.readPreviousSession') return ''
    if (method === 'project.composeInstructions') return params.body.replace('\n# 前セッションの短期記憶\n', '\nLOCAL-RULES\n\n# 前セッションの短期記憶\n')
    if (method === 'terminals.workspaceRoot') return terminal.root
    if (method === 'terminals.docs.sync') return { ...params, observedAt: '2026-12-09T00:00:00.000Z', reason: null }
    if (method === 'terminals.workspace') return { terminalId: params.terminalId, workspaceRoot: terminal.root,
      observedAt: '2026-12-09T00:00:00.000Z', reason: 'UNREACHABLE' }
    if (method === 'project.docs.list') return operateMembersProject({ root, home: root }, method, params)
  }
  const dispatcher = createMembersDispatcher({ root, effect, projection: async record => { records.push(record) } })
  await dispatcher.control('initialize', { generation: 'test' }, { ...context, leaseId: null })
  await dispatcher.control('resume', {})
  const request = (method, params) => { dispatcher.validateRequest(method, params, context); return dispatcher.dispatch(method, params, context) }
  return { request, effects, records, root, terminal }
}

test('launch context follows current terminal workspace without fetching the server docs inventory', async t => {
  const f = await fixture(t)
  const launch = (options = {}) => f.request('profile.launchContext', { botId: 'bot-a', sessionName: 'bot-a', shortTermMemory: 'HANDOFF-TEXT', ...options })
  await assert.rejects(launch(), { code: 'BOT_REMOTE_BINDING_MISSING' })
  await f.request('profile.update', { botId: 'bot-a', changes: binding })
  const project = join(f.root, 'bots/bot-a')
  await mkdir(project, { recursive: true })
  await writeMemberDoc(project, 'docs/legacy-file.md', 'DOC-CONTENT')
  f.effects.length = 0
  const { launchContext: first } = await launch()
  // The mark is a line of the composed static layers; the Body validator takes a result with or without it.
  assert.ok(first.staticMark && first.staticText.includes(first.staticMark))
  const { staticMark, ...unmarked } = first
  for (const value of [first, unmarked]) validateMembersResult('profile.launchContext', { launchContext: value })
  assert.throws(() => validateMembersResult('profile.launchContext', { launchContext: { ...first, staticMark: '' } }))
  // 4-layer order (job-titles.md): static layers, then the remote note, then the short-term memory last.
  assert.ok(first.text.startsWith(first.staticText) && first.text.endsWith(first.dynamicText))
  assert.ok(first.dynamicText.startsWith('# Remote seat\n') && first.text.indexOf('LOCAL-RULES') < first.text.indexOf('# Remote seat\n'))
  assert.ok(first.text.indexOf('# Remote seat\n') < first.text.indexOf('HANDOFF-TEXT') && !first.staticText.includes('HANDOFF-TEXT'))
  for (const marker of ['/Users/fixture/BellTeam/bots/bot-a', './docs/', './work/', 'AGENTS.local.md', 'schedules run on main-server', 'HANDOFF-TEXT', 'LOCAL-RULES'])
    assert.ok(first.text.includes(marker), marker)
  // config/common-claude.md is no longer appended to remote Claude seats (Owner 2026-12-10).
  assert.ok(!first.text.includes('# Role: Orchestrator'))
  assert.ok(!first.text.includes('docs/legacy-file.md'))
  assert.ok(!first.text.includes('DOC-CONTENT'))
  assert.deepEqual(f.effects, ['terminals.workspaceRoot', 'project.composeInstructions'])

  f.terminal.root = '/Users/fixture/NewRoot'
  const { launchContext: moved } = await launch()
  assert.ok(moved.text.includes('/Users/fixture/NewRoot/bots/bot-a'))
  assert.notEqual(moved.revision, first.revision)
  const { launchContext: currentFork } = await launch({ forkCwd: '/Users/fixture/NewRoot/bots/bot-a' })
  assert.deepEqual(currentFork, moved)
  f.effects.length = 0
  const { launchContext: legacyFork } = await launch({ forkCwd: '/Users/fixture/BellTeam/bots/bot-a' })
  assert.ok(legacyFork.text.includes('This fork keeps its remote parent session working folder.'))
  assert.ok(legacyFork.text.includes('`list_member_docs`'))
  assert.ok(!legacyFork.text.includes('`./docs/`'))
  assert.ok(!legacyFork.text.includes('/Users/fixture/NewRoot/bots/bot-a'))
  assert.equal(legacyFork.revision, moved.revision)
  assert.deepEqual(f.effects, ['terminals.workspaceRoot', 'project.composeInstructions'])
  await assert.rejects(async () => launch({ forkCwd: 'relative/checkout' }), { code: 'MEMBERS_INPUT_INVALID' })

  f.terminal.root = null
  await assert.rejects(launch(), { code: 'TERMINAL_NOT_FOUND', status: 404 })
  const { launchContext: orphanedFork } = await launch({ forkCwd: '/Users/fixture/BellTeam/bots/bot-a' })
  assert.ok(orphanedFork.text.includes('This fork keeps its remote parent session working folder.'))
})

test('runtime compose is read-only and merges AGENTS.local like the local AGENTS.md', async t => {
  const root = await mkdtemp(join(tmpdir(), 'members-compose-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'bots/bot-a'), { recursive: true })
  await writeFile(join(root, 'bots/bot-a/AGENTS.local.md'), 'LOCAL\n')
  const text = await operateMembersProject({ root, home: root }, 'project.composeInstructions', { botId: 'bot-a', body: 'BODY\n# 前セッションの短期記憶\n\nnone\n' })
  assert.ok(text.indexOf('LOCAL') < text.indexOf('# 前セッションの短期記憶'))
  await assert.rejects(lstat(join(root, 'bots/bot-a/AGENTS.md')), { code: 'ENOENT' })
})

test('member docs round-trip and reject paths outside docs/ or AGENTS.local.md', async t => {
  const project = await mkdtemp(join(tmpdir(), 'members-docs-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  assert.deepEqual(await listMemberDocs(project), [])
  await writeMemberDoc(project, 'docs/plan/a.md', 'A')
  await writeMemberDoc(project, 'AGENTS.local.md', 'L')
  assert.equal((await readMemberDoc(project, 'docs/plan/a.md')).content, 'A')
  assert.deepEqual((await listMemberDocs(project)).map(file => file.path), ['AGENTS.local.md', 'docs/plan/a.md'])
  for (const path of ['../x', 'docs/../x', '/etc/passwd', 'docs', 'docs//a', 'AGENTS.md', 'memory/previous-session.md'])
    await assert.rejects(writeMemberDoc(project, path, 'x'), { code: 'MEMBERS_DOC_PATH_INVALID' }, path)
  await mkdir(join(project, 'outside'))
  await symlink(join(project, 'outside'), join(project, 'docs/link'))
  await assert.rejects(writeMemberDoc(project, 'docs/link/a.md', 'x'), { code: 'MEMBERS_DOC_PATH_INVALID' })
  await symlink(join(project, 'docs/plan/a.md'), join(project, 'docs/alias.md'))
  await assert.rejects(readMemberDoc(project, 'docs/alias.md'), { code: 'MEMBERS_DOC_PATH_INVALID' })
  await assert.rejects(writeMemberDoc(project, 'docs/big.md', 'x'.repeat(1024 * 1024 + 1)), { code: 'MEMBERS_DOC_TOO_LARGE' })
  assert.ok((await listMemberDocs(project)).every(file => !file.path.startsWith('docs/link/')), 'nested docs symlink is not descended')
})

test('member docs listing never follows a symlinked top-level docs directory', async t => {
  const project = await mkdtemp(join(tmpdir(), 'members-docs-link-'))
  const outside = await mkdtemp(join(tmpdir(), 'members-docs-outside-'))
  t.after(() => Promise.all([rm(project, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]))
  await writeFile(join(outside, 'secret.md'), 'outside')
  await symlink(outside, join(project, 'docs'))
  await assert.rejects(listMemberDocs(project), { code: 'MEMBERS_DOC_PATH_INVALID' })
})

test('rulesRevision: read only, the same value from launchContext, independent of memory and binding, changes with the rules', async t => {
  const f = await fixture(t)
  await f.request('profile.update', { botId: 'bot-a', changes: binding })
  await mkdir(join(f.root, 'bots/bot-a'), { recursive: true })
  const launch = shortTermMemory => f.request('profile.launchContext', { botId: 'bot-a', sessionName: 'bot-a', shortTermMemory })
  const revision = async () => (await f.request('profile.rulesRevision', { botId: 'bot-a' })).rulesRevision
  const before = await revision()
  assert.match(before, /^[a-f0-9]{16}$/u)
  assert.equal((await launch('MEMORY-ONE')).launchContext.rulesRevision, before)
  assert.equal((await launch('MEMORY-TWO')).launchContext.rulesRevision, before, 'short-term memory is not part of the revision')
  f.terminal.root = '/Users/fixture/NewRoot'
  assert.equal(await revision(), before, 'binding fields are not part of the revision')
  await f.request('profile.update', { botId: 'bot-a', changes: { role: 'NEW-ROLE-TEXT' } })
  const changed = await revision()
  assert.notEqual(changed, before, 'a rules change changes the revision')
  assert.equal((await launch('MEMORY-THREE')).launchContext.rulesRevision, changed)
  await assert.rejects(f.request('profile.rulesRevision', { botId: 'bot-none' }), { code: 'BOT_NOT_FOUND' })
  const afterRead = f.records.length
  await revision()
  assert.equal(f.records.length, afterRead, 'the request is not a projection-changing method')
})
