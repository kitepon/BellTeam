import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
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
})
