import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, link, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { operateMembersProject, validateMembersProjectRequest } from '../src/members-project-files.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(process.cwd(), '.members-files-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'); await mkdir(home)
  for (const cli of ['.claude', '.codex', '.grok', '.cursor']) await mkdir(join(home, cli))
  const call = (operation, params = {}) => operateMembersProject({ root, home }, operation, params)
  await call('project.ensureRoot')
  return { root, home, call, project: join(root, 'bots/bot-fixture') }
}

test('fixed writer consumes generated text and preserves previous-session and append semantics', async t => {
  const { call, project, home } = await fixture(t)
  await call('project.claim', { botId: 'bot-fixture' })
  await assert.rejects(call('project.claim', { botId: 'bot-fixture' }), { code: 'BOT_PROJECT_EXISTS' })
  await call('project.initialize', { botId: 'bot-fixture' })
  assert.equal((await stat(join(project, 'docs'))).isDirectory(), true)
  assert.equal(await call('project.readPreviousSession', { botId: 'bot-fixture' }), '')
  await call('project.prepareStartupContext', { botId: 'bot-fixture', body: 'generated A', previousSession: ' memory ' })
  await call('project.writeInstructions', { botId: 'bot-fixture', body: 'generated B' })
  await call('project.appendInstructions', { botId: 'bot-fixture', text: '\nappend' })
  assert.equal(await readFile(join(project, 'AGENTS.md'), 'utf8'), 'generated B\nappend')
  assert.equal(await readFile(join(project, 'CLAUDE.md'), 'utf8'), '@AGENTS.md')
  assert.equal(await call('project.readPreviousSession', { botId: 'bot-fixture' }), 'memory\n')
  assert.equal((await stat(join(project, 'memory/previous-session.md'))).mode & 0o777, 0o600)
  assert.equal((await stat(join(project, 'AGENTS.md'))).mode & 0o777, 0o644)
  await call('global.writeInstructions', { body: 'global generated' })
  assert.equal(await readFile(join(home, '.codex/AGENTS.md'), 'utf8'), 'global generated')
  assert.equal(await readFile(join(home, '.claude/CLAUDE.md'), 'utf8'), '@AGENTS.md')
  await assert.rejects(stat(join(home, '.codex/CLAUDE.md')))
  assert.equal((await stat(join(home, '.codex/AGENTS.md'))).mode & 0o777, 0o600)
  assert.equal(await readFile(join(home, '.config/opencode/AGENTS.md'), 'utf8'), 'global generated')
})

test('arbitrary paths and linked destinations cannot replace another file', async t => {
  const { call, project, root } = await fixture(t)
  for (const params of [{ botId: '../elsewhere' }, { botId: 'bot-fixture', path: '/elsewhere' }])
    assert.throws(() => validateMembersProjectRequest('project.remove', params), { code: 'MEMBERS_PROJECT_INVALID' })
  assert.throws(() => validateMembersProjectRequest('project.shell', {}), { code: 'MEMBERS_PROJECT_INVALID' })
  await call('project.claim', { botId: 'bot-fixture' })
  const target = join(root, 'preserved'); await writeFile(target, 'preserved')
  await symlink(target, join(project, 'AGENTS.md'))
  await assert.rejects(call('project.writeInstructions', { botId: 'bot-fixture', body: 'changed' }))
  assert.equal(await readFile(target, 'utf8'), 'preserved')
  await rm(join(project, 'AGENTS.md'))
  await link(target, join(project, 'AGENTS.md'))
  await assert.rejects(call('project.writeInstructions', { botId: 'bot-fixture', body: 'changed' }), { code: 'MEMBERS_PROJECT_INVALID' })
  assert.equal(await readFile(target, 'utf8'), 'preserved')
  await rm(project, { recursive: true })
  await symlink(root, project)
  await assert.rejects(call('project.remove', { botId: 'bot-fixture' }), { code: 'MEMBERS_PROJECT_INVALID' })
  assert.equal(await readFile(target, 'utf8'), 'preserved')
})

test('Antigravity project body splits into AGENTS.md plus always_on rules; surplus parts go on shrink and harness change', async t => {
  const { call, project } = await fixture(t)
  await call('project.claim', { botId: 'bot-fixture' }); await call('project.initialize', { botId: 'bot-fixture' })
  const rules = join(project, '.agents/rules')
  const big = n => Array.from({ length: n }, (_, i) => `SECTION line ${i} ${'x'.repeat(80)}\n`).join('')
  await call('project.writeInstructions', { botId: 'bot-fixture', body: big(700), split: 'antigravity' })
  const names = (await readdir(rules)).sort()
  assert.ok(names.length >= 2 && names.every(name => /^bellteam-project-[2-9]\.md$/u.test(name)))
  const parts = [await readFile(join(project, 'AGENTS.md'), 'utf8')]
  for (const name of names) {
    const text = await readFile(join(rules, name), 'utf8')
    assert.match(text, /^---\ntrigger: always_on\n/u); assert.equal((await stat(join(rules, name))).mode & 0o777, 0o600)
    assert.ok(Buffer.byteLength(text) <= 24000); parts.push(text.replace(/^---\n[^]*?\n---\n/u, ''))
  }
  assert.ok(Buffer.byteLength(parts[0]) <= 24000)
  assert.equal(parts.join(''), big(700))
  await call('project.writeInstructions', { botId: 'bot-fixture', body: big(300), split: 'antigravity' })
  assert.ok((await readdir(rules)).length < names.length)
  await writeFile(join(rules, 'own-rule.md'), 'kept')
  await call('project.writeInstructions', { botId: 'bot-fixture', body: 'plain' })
  assert.deepEqual(await readdir(rules), ['own-rule.md'])
  assert.equal(await readFile(join(project, 'AGENTS.md'), 'utf8'), 'plain')
  assert.throws(() => validateMembersProjectRequest('project.writeInstructions', { botId: 'bot-fixture', body: 'x', split: 'other' }), { code: 'MEMBERS_PROJECT_INVALID' })
  assert.throws(() => validateMembersProjectRequest('global.writeInstructions', { body: 'x', split: 'antigravity' }), { code: 'MEMBERS_PROJECT_INVALID' })
})

test('an odd .agents/rules never blocks a non-split project write, a split write still refuses it', async t => {
  const { call, project, root } = await fixture(t)
  await call('project.claim', { botId: 'bot-fixture' }); await call('project.initialize', { botId: 'bot-fixture' })
  await mkdir(join(project, '.agents'))
  await symlink(join(root, 'elsewhere'), join(project, '.agents/rules'))
  await mkdir(join(root, 'elsewhere'))
  await call('project.writeInstructions', { botId: 'bot-fixture', body: 'plain' })
  assert.equal(await readFile(join(project, 'AGENTS.md'), 'utf8'), 'plain')
  await assert.rejects(call('project.writeInstructions', { botId: 'bot-fixture', body: 'split', split: 'antigravity' }), { code: 'MEMBERS_PROJECT_INVALID' })
})
