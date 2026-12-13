import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MEMBER_HARNESSES } from '../src/members/harnesses.mjs'
import { loadBots } from '../src/bots.mjs'

test('developer profile lists gemini-web and bots.mjs follows the same list', async () => {
  assert.deepEqual(MEMBER_HARNESSES, ['claude', 'codex', 'grok', 'cursor', 'antigravity', 'gemini-web'])
  const path = join(await mkdtemp(join(tmpdir(), 'bots-')), 'bots.json')
  const bot = harness => ({ id: 'bot-x', harness, session: 's', project: 'p' })
  await writeFile(path, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [bot('gemini-web')] }))
  assert.equal((await loadBots(path)).get('bot-x').harness, 'gemini-web')
  await writeFile(path, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [bot('gemini')] }))
  await assert.rejects(loadBots(path), /BOT_HARNESS_INVALID/u)
})
