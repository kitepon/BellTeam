import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  baseBotEnvironment,
  claudeProjectSlug,
  loadBotEnvironment,
  purgeBotsClaudeAutoMemory,
  purgeSeatClaudeAutoMemory,
  SEAT_HARNESS_MEMORY_ENV,
} from '../src/bot-environment.mjs'
import { operateMembersProject } from '../src/members-project-files.mjs'
import { ProjectFiles } from '../src/project-files.mjs'
import { RemoteSeats } from '../src/remote-seats.mjs'

const present = path => access(path).then(() => true, () => false)

test('claudeProjectSlug matches Claude Code project folder encoding', () => {
  assert.equal(claudeProjectSlug('/srv/bellteam/bots/bot-7b140b27'), '-srv-bellteam-bots-bot-7b140b27')
  assert.equal(claudeProjectSlug('/Users/kite/.throughline_x/a b'), '-Users-kite--throughline-x-a-b')
})

test('seat environment disables Claude Auto-Memory and refuses env.sh re-enable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-auto-mem-env-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'bot-a')
  await mkdir(join(project, 'environment'), { recursive: true })
  assert.deepEqual(SEAT_HARNESS_MEMORY_ENV, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' })
  assert.equal(baseBotEnvironment(project).CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
  await writeFile(join(project, 'environment/env.sh'), 'export CLAUDE_CODE_DISABLE_AUTO_MEMORY=0\nexport KEEP_ME=ok\n')
  const loaded = await loadBotEnvironment(project)
  assert.equal(loaded.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
  assert.equal(loaded.KEEP_ME, 'ok')
})

test('remote terminal seat launch passes CLAUDE_CODE_DISABLE_AUTO_MEMORY in privateEnv without global files', async () => {
  const terminal = { ref: 'owner-macbook', target: { host: 'mac', user: 'quo', port: 22 }, trustRevision: 't1', credentialRevision: 'c1' }
  const seats = new RemoteSeats({
    terminals: { connection: { async target(req) { return { terminal, cwd: req.projectRoot, accountOwner: 'owner' } } }, watch: () => () => {} },
    ingress: { seatCredential: { async issue() { return { url: 'http://127.0.0.1:4183/api/seat-mcp', credentialRef: {} } }, async revoke() {}, async reveal() { return 'tok' } } },
    launchContext: async () => ({ text: 'RULES', revision: 'r1' }),
  })
  const prepared = await seats.prepare(
    { id: 'bot-rapi', terminalId: 'mac-1', projectRoot: '/Users/quo/work/app' },
    { harness: 'claude-code', cwd: '/srv/bellteam/bots/bot-rapi', session_name: 'bot-rapi' },
    { slot: '2nd', harness: 'claude-code' },
  )
  assert.ok(prepared.privateEnv.names.includes('CLAUDE_CODE_DISABLE_AUTO_MEMORY'))
  const resolved = await prepared.privateEnv.resolve()
  assert.equal(resolved.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
})

test('startup, instruction rewrite, global refresh and deletion purge seat Auto-Memory while preserving transcripts and personal projects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-auto-mem-purge-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  for (const cli of ['.claude', '.codex', '.grok', '.cursor']) await mkdir(join(home, cli), { recursive: true })
  const call = (operation, params = {}) => operateMembersProject({ root, home }, operation, params)
  await call('project.ensureRoot')
  await call('project.claim', { botId: 'bot-tronie' })
  await call('project.initialize', { botId: 'bot-tronie' })
  await call('project.claim', { botId: 'bot-other' })
  await call('project.initialize', { botId: 'bot-other' })

  const tronieProject = join(root, 'bots/bot-tronie')
  const otherProject = join(root, 'bots/bot-other')
  const personalSlug = claudeProjectSlug('/Users/owner/personal-repo')
  const tronieSlugDir = join(home, '.claude/projects', claudeProjectSlug(tronieProject))
  const otherSlugDir = join(home, '.claude/projects', claudeProjectSlug(otherProject))
  const personalSlugDir = join(home, '.claude/projects', personalSlug)

  const seed = async slugDir => {
    await mkdir(join(slugDir, 'memory'), { recursive: true })
    await writeFile(join(slugDir, 'memory/MEMORY.md'), '# stale old-norm rule\n')
    await writeFile(join(slugDir, 'memory/topic.md'), 'stale note\n')
    await writeFile(join(slugDir, 'session-123.jsonl'), '{"type":"user"}\n')
  }
  await seed(tronieSlugDir)
  await seed(otherSlugDir)
  await seed(personalSlugDir)

  // 1) Seat startup / seat reset (prepareStartupContext) purges only that seat's memory/ and keeps session-123.jsonl
  await call('project.prepareStartupContext', { botId: 'bot-tronie', body: 'new 4-layer norm', previousSession: 'short term' })
  assert.equal(await present(join(tronieSlugDir, 'memory')), false)
  assert.equal(await readFile(join(tronieSlugDir, 'session-123.jsonl'), 'utf8'), '{"type":"user"}\n')
  assert.equal(await present(join(otherSlugDir, 'memory/MEMORY.md')), true)
  assert.equal(await present(join(personalSlugDir, 'memory/MEMORY.md')), true)

  // 2) Instruction regeneration (writeInstructions) purges if re-created
  await seed(tronieSlugDir)
  await call('project.writeInstructions', { botId: 'bot-tronie', body: 'updated norm' })
  assert.equal(await present(join(tronieSlugDir, 'memory')), false)
  assert.equal(await present(join(tronieSlugDir, 'session-123.jsonl')), true)

  // 3) Global instructions refresh (members generation probe / 4-layer norm save) purges all container bots' memory/
  await seed(tronieSlugDir)
  await call('global.writeInstructions', { body: 'global rules' })
  assert.equal(await present(join(tronieSlugDir, 'memory')), false)
  assert.equal(await present(join(otherSlugDir, 'memory')), false)
  assert.equal(await present(join(otherSlugDir, 'session-123.jsonl')), true)
  assert.equal(await present(join(personalSlugDir, 'memory/MEMORY.md')), true)

  // 4) Member deletion (project.remove) purges memory/ and removes project
  await seed(tronieSlugDir)
  await call('project.remove', { botId: 'bot-tronie' })
  assert.equal(await present(tronieProject), false)
  assert.equal(await present(join(tronieSlugDir, 'memory')), false)
  assert.equal(await present(join(tronieSlugDir, 'session-123.jsonl')), true)
  assert.equal(await present(join(personalSlugDir, 'memory/MEMORY.md')), true)
})

test('ProjectFiles and purgeBotsClaudeAutoMemory refuse home/symlink targets and preserve escaping link targets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-auto-mem-safety-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const before = process.env.BELLTEAM_HOME
  process.env.BELLTEAM_HOME = home
  t.after(() => { if (before === undefined) delete process.env.BELLTEAM_HOME; else process.env.BELLTEAM_HOME = before })

  const protectedDir = join(root, 'protected-memory')
  await mkdir(protectedDir, { recursive: true })
  await writeFile(join(protectedDir, 'MEMORY.md'), 'keep')

  const homeSlugMemory = join(home, '.claude/projects', claudeProjectSlug(home), 'memory')
  await mkdir(homeSlugMemory, { recursive: true })
  await writeFile(join(homeSlugMemory, 'MEMORY.md'), 'user-home-memory')
  const alias = join(root, 'bot-alias')
  await symlink(home, alias)
  assert.equal(await purgeSeatClaudeAutoMemory(home, { home }), false)
  assert.equal(await purgeSeatClaudeAutoMemory(alias, { home }), false)
  assert.equal(await readFile(join(homeSlugMemory, 'MEMORY.md'), 'utf8'), 'user-home-memory')

  const botProject = join(root, 'bot-safe')
  await mkdir(botProject, { recursive: true })
  await symlink(root, join(home, '.claude/projects', claudeProjectSlug(botProject)))
  assert.equal(await purgeSeatClaudeAutoMemory(botProject, { home }), false)
  assert.equal(await readFile(join(protectedDir, 'MEMORY.md'), 'utf8'), 'keep')

  await rm(join(home, '.claude/projects', claudeProjectSlug(botProject)))
  const realSlugDir = join(home, '.claude/projects', claudeProjectSlug(botProject))
  await mkdir(join(realSlugDir, 'memory'), { recursive: true })
  await writeFile(join(realSlugDir, 'memory/MEMORY.md'), 'bot-stale')
  const pf = new ProjectFiles()
  await pf.prepareStartupContext({ id: 'bot-safe', project: botProject }, 'stm', 'body')
  assert.equal(await present(join(realSlugDir, 'memory')), false)

  await mkdir(join(realSlugDir, 'memory'), { recursive: true })
  await writeFile(join(realSlugDir, 'memory/MEMORY.md'), 'bot-stale-2')
  assert.deepEqual(await purgeBotsClaudeAutoMemory([home, alias, botProject], { home }), [botProject])
  assert.equal(await present(join(realSlugDir, 'memory')), false)
  assert.equal(await readFile(join(homeSlugMemory, 'MEMORY.md'), 'utf8'), 'user-home-memory')
})

test('common rules explicitly forbid harness-local memory/rule files and direct Bots to BellTeam memory/RAG and docs/', async () => {
  const common = await readFile(new URL('../config/common-agents.md', import.meta.url), 'utf8')
  assert.match(common, /SECTION memory[\s\S]*RULE memory\.sources[\s\S]*NEVER: write persistent notes or self-rules into harness-local memory/u)
})
