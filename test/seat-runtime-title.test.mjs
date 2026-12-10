import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SeatRuntime } from '../src/seat-runtime.mjs'

test('the body resolves the job title from the Owner master, so the UID-1000 seat child never reads it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'seat-title-')); t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'owner'))
  await writeFile(join(root, 'owner/job-titles.json'), JSON.stringify({ schema: 'bellteam.job-titles.v1', version: 1,
    titles: [{ id: 'coordinator', name: '統括', rules: 'COORDINATOR RULES', updatedAt: 'x' }] }), { mode: 0o600 })
  const sent = []
  const runtime = new SeatRuntime({ root, home: root, run: async (_command, _args, { input }) => { sent.push(JSON.parse(input)); return { stdout: '{"result":null}', stderr: '' } } })
  const profile = { id: 'bot-x', project: join(root, 'bots/bot-x'), assignment: '', role: 'r', jobTitleId: 'coordinator' }

  await runtime.projectFiles.writeInstructions(profile)
  await runtime.projectFiles.prepareStartupContext({ ...profile, jobTitleId: null, assignment: '統括の担当' }, 'memory')
  await runtime.projectFiles.writeInstructions({ ...profile, jobTitleId: '' })
  await runtime.projectFiles.initialize(profile.project)

  assert.equal(sent[0].args[0].jobTitle.rules, 'COORDINATOR RULES')
  assert.equal(sent[1].args[0].jobTitle.name, '統括', 'a legacy 統括 assignment resolves too')
  assert.equal(sent[2].args[0].jobTitle, undefined, 'no title: nothing added')
  assert.deepEqual(sent[3].args, [profile.project], 'other methods pass through')
})
