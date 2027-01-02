import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installBundledSkills } from '../src/bundled-skills.mjs'

test('assign-owner is placed once, refreshed while ours, and never overwrites an install\'s own copy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bundled-skills-'))
  const skill = join(root, 'shared/tools/assign-owner/SKILL.md')
  await installBundledSkills(root)
  assert.match(await readFile(skill, 'utf8'), /name: assign-owner/u)
  await writeFile(skill, 'stale')
  await installBundledSkills(root)
  assert.match(await readFile(skill, 'utf8'), /name: assign-owner/u)

  const own = await mkdtemp(join(tmpdir(), 'bundled-skills-'))
  await mkdir(join(own, 'shared/tools/assign-owner'), { recursive: true })
  await writeFile(join(own, 'shared/tools/assign-owner/SKILL.md'), 'mine')
  await installBundledSkills(own)
  assert.equal(await readFile(join(own, 'shared/tools/assign-owner/SKILL.md'), 'utf8'), 'mine')
  // one folder being the install's own does not stop the other
  assert.match(await readFile(join(own, 'shared/tools/diagrams-skill/SKILL.md'), 'utf8'), /name: diagrams/u)
  assert.ok((await readFile(join(own, 'shared/tools/diagrams-skill/writing.md'), 'utf8')).length > 0)
})

test('a failure on one skill folder does not stop the other; an own diagrams skill stays', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bundled-skills-'))
  await mkdir(join(root, 'shared/tools'), { recursive: true })
  await writeFile(join(root, 'shared/tools/assign-owner'), 'not a folder')
  const reports = []
  await installBundledSkills(root, { report: message => reports.push(message) })
  assert.equal(reports.length, 1)
  const skill = join(root, 'shared/tools/diagrams-skill/SKILL.md')
  assert.match(await readFile(skill, 'utf8'), /name: diagrams/u)
  await unlink(join(root, 'shared/tools/diagrams-skill/.bellteam-bundled'))
  await writeFile(skill, 'mine')
  await installBundledSkills(root, { report: () => {} })
  assert.equal(await readFile(skill, 'utf8'), 'mine')
})
