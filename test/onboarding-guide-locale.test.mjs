import assert from 'node:assert/strict'
import test from 'node:test'
import guide from '../config/setup-guide.json' with { type: 'json' }
import { createUsageApi } from '../src/usage/http-api.mjs'
import { catalogs, message } from '../src/usage/messages.mjs'

const select = async (bot, language) => {
  const updates = []
  const api = createUsageApi({ notify: () => {}, onboarding: { select: async () => ({ phase: 'authenticate' }) },
    bots: { get: () => bot, update: async (id, changes) => updates.push([id, changes]) } })
  const request = { method: 'POST', headers: language ? { 'accept-language': language } : {},
    async *[Symbol.asyncIterator]() { yield Buffer.from('{"harness":"codex"}') } }
  await api(request, { writeHead() {}, setHeader() {}, getHeader() {}, end() {} }, new URL('http://x/api/setup/harness'))
  return updates
}

test('the ja catalog equals the guide seed', () => {
  for (const [field, seed] of Object.entries(guide)) if (field !== 'color') assert.equal(catalogs.get('ja')[`onboarding.guide.${field}`], seed, field)
})

test('a non-Japanese caller gets the seeded guide in its language; ja, no header and renamed fields stay', async () => {
  const bot = { id: 'bot-guide', ...guide }
  const [[id, changes]] = await select(bot, 'en-US,en;q=0.9')
  assert.equal(id, 'bot-guide')
  assert.deepEqual([changes.name, changes.assignment], ['Guide', 'Initial setup guide'])
  assert.equal(Object.keys(changes).length, 6)
  assert.doesNotMatch(JSON.stringify(changes), /[\u3040-\u30ff]/u)
  const [[, renamed]] = await select({ ...bot, name: 'Mine' }, 'fr')
  assert.equal(renamed.name, undefined)
  assert.equal(renamed.role, message('onboarding.guide.role', {}, 'fr'))
  for (const language of [undefined, 'ja', 'xx']) assert.deepEqual(await select(bot, language), [], String(language))
})
