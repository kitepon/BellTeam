import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { renderGlobalInstructions } from '../src/members/instructions.mjs'
import { operateMembersProject } from '../src/members-project-files.mjs'

test('global instructions reach each CLI home and rejoin exactly from Antigravity rules', async t => {
  const common = await readFile(new URL('../config/common-agents.md', import.meta.url), 'utf8')
  const body = renderGlobalInstructions({ name: 'fixture', profile: '', xUrl: '', githubUrl: '', links: [] }, 'fixture owner rule\n' + '日本語'.repeat(3000) + '\n' + 'fixture owner rule\n'.repeat(1500), common)
  assert.ok(body.includes('fixture owner rule') && Buffer.byteLength(body) > 48000)

  const root = await mkdtemp(join(process.cwd(), '.global-instructions-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'); await mkdir(home)
  for (const cli of ['.claude', '.codex', '.grok', '.cursor']) await mkdir(join(home, cli))
  await operateMembersProject({ root, home }, 'global.writeInstructions', { body })
  for (const cli of ['.claude', '.codex', '.grok', '.cursor']) assert.equal(await readFile(join(home, cli, 'AGENTS.md'), 'utf8'), body)
  const gemini = join(home, '.gemini')
  const rules = join(gemini, 'config', 'rules')
  const filenames = (await readdir(rules)).sort()
  assert.ok(filenames.length >= 2)
  const first = await readFile(join(gemini, 'AGENTS.md'), 'utf8')
  assert.ok(Buffer.byteLength(first) <= 24000)
  const rest = await Promise.all(filenames.map(async (name, index) => {
    const n = index + 2
    assert.equal(name, `bellteam-global-${n}.md`)
    const part = await readFile(join(rules, name), 'utf8')
    const header = `---\ntrigger: always_on\ndescription: BellTeam global instructions (part ${n})\n---\n`
    assert.ok(part.startsWith(header))
    assert.ok(Buffer.byteLength(part) <= 24000)
    return part.slice(header.length)
  }))
  assert.equal(first + rest.join(''), body)
  assert.equal(body.split('mcp/bellteam/lattice.json').length, 2)

  await writeFile(join(rules, 'owner.md'), 'owner rule')
  await operateMembersProject({ root, home }, 'global.writeInstructions', { body: 'short rules' })
  assert.equal(await readFile(join(gemini, 'AGENTS.md'), 'utf8'), 'short rules')
  assert.deepEqual(await readdir(rules), ['owner.md'])
  assert.equal(await readFile(join(rules, 'owner.md'), 'utf8'), 'owner rule')
})
