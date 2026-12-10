import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRegistry } from '../src/bot-registry.mjs'
import { JobTitles } from '../src/members/job-titles.mjs'

test('BotRegistry is the one renderer: a profile without a resolved title is rendered from the Owner master and runtime gets only the body', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-title-')); t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'job-titles.json'), JSON.stringify({ schema: 'bellteam.job-titles.v1', version: 1, titles: [{ id: 'coordinator', name: '統括', rules: 'COORDINATOR RULES', updatedAt: 'x' }] }))
  const written = []
  const projectFiles = { readPreviousSession: async () => '', writeInstructions: async (_profile, body) => { written.push(body) } }
  const registry = new BotRegistry({ seedPath: join(dir, 'seed.json'), botsRoot: join(dir, 'bots'), projectFiles, jobTitles: new JobTitles({ directory: dir }) })
  const base = { id: 'bot-x', name: 'n', assignment: '', role: 'r', profileText: '', personality: '', speechStyle: '' }
  await registry.writeInstructions({ ...base, jobTitleId: 'coordinator' })
  assert.match(written[0], /# 役職（統括）[^]*COORDINATOR RULES/u)
  await registry.writeInstructions({ ...base, jobTitleId: null, assignment: '統括の担当' })
  assert.match(written[1], /# 役職（統括）/u)
  await registry.writeInstructions({ ...base, jobTitleId: '' })
  assert.doesNotMatch(written[2], /# 役職（/u)
})
