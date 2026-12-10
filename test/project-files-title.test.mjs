import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProjectFiles } from '../src/project-files.mjs'
import { JobTitles } from '../src/members/job-titles.mjs'

test('a profile without a resolved title is rendered from the Owner master (BotRegistry and seat runtime callers)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-title-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const project = join(dir, 'project'); await mkdir(project)
  await writeFile(join(dir, 'job-titles.json'), JSON.stringify({ schema: 'bellteam.job-titles.v1', version: 1, titles: [{ id: 'coordinator', name: '統括', rules: 'COORDINATOR RULES', updatedAt: 'x' }] }))
  const files = new ProjectFiles({ jobTitles: new JobTitles({ directory: dir }) })
  const base = { project, id: 'bot-x', name: 'n', assignment: '', role: 'r', profileText: '', personality: '', speechStyle: '' }
  await files.writeInstructions({ ...base, jobTitleId: 'coordinator' })
  assert.match(await readFile(join(project, 'AGENTS.md'), 'utf8'), /# 役職（統括）[^]*COORDINATOR RULES/u)
  await files.writeInstructions({ ...base, jobTitleId: null, assignment: '統括の担当' })
  assert.match(await readFile(join(project, 'AGENTS.md'), 'utf8'), /# 役職（統括）/u)
  await files.writeInstructions({ ...base, jobTitleId: '' })
  assert.doesNotMatch(await readFile(join(project, 'AGENTS.md'), 'utf8'), /# 役職（/u)
})
