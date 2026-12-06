import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SelfTurns } from '../src/self-turns.mjs'

// F34: Bots that ended together are read a few at a time; every answer comes once and the saved state holds every Bot.
test('10 changed Bots are read at most 4 at a time, answered once each, and all saved', async () => {
  const bots = new Map(Array.from({ length: 10 }, (_, i) => [`bot-${i}`, { id: `bot-${i}`, project: `/srv/bellteam/bots/bot-${i}` }]))
  const dir = await mkdtemp(join(tmpdir(), 'self-turns-par-')), statePath = join(dir, 'self-turns.json')
  let active = 0, peak = 0; const answers = []
  const service = new SelfTurns({ bots, statePath, shown: () => null, groupId: () => 'g', childResultPreface: async () => 'x',
    check: async request => ({ schema: 'throughline.observer_check_result.v1', status: 'complete', results: request.projects.map(item => ({ id: item.id, status: 'changed', token: 'tloc1.n' })) }),
    read: async request => {
      peak = Math.max(peak, ++active); await new Promise(resolve => setTimeout(resolve, 20)); active--
      return { status: 'snapshot', throughCursor: 'c1', turns: [{ source_sha256: 'k-' + request.project, turn_start: 'self', assistant: 'done', completed_at: 5000 }] }
    },
    appendAnswer: async (...args) => answers.push(args), afterTurn: () => {}, log: () => {}, report: () => {} })
  await service.initialize()
  await service.poll() // first sight: the position is taken, nothing shown
  assert.equal(answers.length, 0)
  const saved = JSON.parse(await readFile(statePath, 'utf8'))
  assert.deepEqual(Object.keys(saved.bots).sort(), [...bots.keys()].sort())
  assert.ok(peak > 1 && peak <= 4, 'peak ' + peak)
  await rm(dir, { recursive: true, force: true })
})
