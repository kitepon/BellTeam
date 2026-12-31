import assert from 'node:assert/strict'
import test from 'node:test'
import guide from '../config/setup-guide.json' with { type: 'json' }
import { createControlApi } from '../src/http-application-api.mjs'
import { cliNotice } from '../src/usage/harness-cli-notice.mjs'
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

// Apps print name and position side by side; a position repeating the name reads as a broken name (F14(2)).
test('no non-Japanese guide position repeats the guide name', () => {
  for (const [id, catalog] of catalogs) if (id !== 'ja') assert.ok(!catalog['onboarding.guide.position'].toLowerCase().includes(catalog['onboarding.guide.name'].toLowerCase()), id)
})

test('a non-Japanese caller gets the seeded guide in its language; ja, no header and renamed fields stay', async () => {
  const bot = { id: 'bot-guide', ...guide }
  const [[id, changes]] = await select(bot, 'en-US,en;q=0.9')
  assert.equal(id, 'bot-guide')
  assert.deepEqual([changes.name, changes.assignment], ['Guide', 'Initial setup'])
  assert.equal(Object.keys(changes).length, 6)
  assert.doesNotMatch(JSON.stringify(changes), /[\u3040-\u30ff]/u)
  const [[, renamed]] = await select({ ...bot, name: 'Mine' }, 'fr')
  assert.equal(renamed.name, undefined)
  assert.equal(renamed.role, message('onboarding.guide.role', {}, 'fr'))
  for (const language of [undefined, 'ja', 'xx']) assert.deepEqual(await select(bot, language), [], String(language))
})

test('GET /api/models answers its errors in the caller language; ja and no header stay as written (F27)', async () => {
  const error = (code, message) => ({ efforts: [], models: [], error: { code, message } })
  const models = { list: async () => ({ codex: error('HARNESS_NOT_INSTALLED', cliNotice('codex', 'not_installed')),
    grok: error('HARNESS_NOT_INSTALLED', '確かめています'), claude: error('MODEL_CATALOG_UNAVAILABLE', 'claudeのモデル一覧を取得できません（x）') }) }
  const get = async language => {
    let body, headers
    await createControlApi({ models })({ method: 'GET', headers: language ? { 'accept-language': language } : {} },
      { writeHead(_, h) { headers = h }, end(b) { body = b } }, new URL('http://x/api/models'))
    assert.equal(Number(headers['content-length']), Buffer.byteLength(body))
    return JSON.parse(body).models
  }
  const en = await get('en-US')
  assert.equal(en.codex.error.message, message('cli.notice.notInstalled', { name: 'Codex' }, 'en'))
  assert.doesNotMatch(JSON.stringify(en), /[\u3040-\u30ff\u4e00-\u9fff]/u)
  for (const language of [undefined, 'ja']) assert.equal((await get(language)).codex.error.message, cliNotice('codex', 'not_installed'), String(language))
})

test('GET /api/models names the OpenCode fuel in the caller language', async () => {
  const models = { list: async () => ({ opencode: { efforts: [], models: [
    { id: 'a', fuel: 'trial', display_name: 'Gemini（お試し）' }, { id: 'b', fuel: 'credit', display_name: 'Gemini（100ドル枠）' }] } }) }
  const names = async language => {
    let body
    await createControlApi({ models })({ method: 'GET', headers: { 'accept-language': language } },
      { writeHead() {}, end(b) { body = b } }, new URL('http://x/api/models'))
    return JSON.parse(body).models.opencode.models.map(model => model.display_name)
  }
  assert.deepEqual(await names('en'), ['Gemini (trial)', 'Gemini ($100 credit)'])
  assert.deepEqual(await names('zh-TW'), ['Gemini（試用）', 'Gemini（100美元額度）'])
  assert.deepEqual(await names('ja'), ['Gemini（お試し）', 'Gemini（100ドル枠）'])
})
