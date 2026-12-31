import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import guide from '../config/setup-guide.json' with { type: 'json' }
import { LiveModelCatalog } from '../src/model-catalog.mjs'
import { openCodeFailureRow } from '../src/opencode-fuel.mjs'
import { createControlApi } from '../src/http-application-api.mjs'
import { Onboarding } from '../src/onboarding.mjs'
import { createUsageFacade } from '../src/usage/facade.mjs'
import { usageMethods } from '../src/usage/process-schema.mjs'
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

test('the guide is started and instructed in the app language; ja stays as written', async t => {
  for (const locale of ['en', undefined]) {
    const root = await mkdtemp(join(tmpdir(), 'bellteam-guide-locale-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const sent = [], appended = []
    const options = { root, bots: { get: () => ({ id: 'bot-guide' }) }, auth: { status: async () => ({ auth: { status: 'authenticated' } }), sessions: new Map() },
      startConversation: async (_, text) => sent.push(text), projectFiles: { appendInstructions: async (_, text) => appended.push(text) } }
    const onboarding = new Onboarding(options)
    Object.assign(onboarding.state, { harness: 'codex', guideBotId: 'bot-guide' })
    await onboarding.start(null, locale)
    const instructions = message('onboarding.guideInstructions', {}, locale)
    assert.deepEqual(sent, [instructions])
    const restarted = new Onboarding(options)
    await restarted.initialize()
    await restarted.prepareStartup({ id: 'bot-guide' })
    assert.deepEqual(appended, [message('onboarding.guideSection', { instructions }, locale)])
    assert.equal('locale' in restarted.snapshot(), false)
  }
})

test('POST /api/setup/start carries the app language to the usage child, and an older child is asked without it', async () => {
  const sent = []
  const facade = createUsageFacade({ projection: {}, toolsDirectory: '', request: async (method, params) => {
    assert.equal(usageMethods[method].valid(params), true)
    sent.push(params)
    if (params.locale === 'fr') throw Object.assign(new Error('old'), { code: 'USAGE_INPUT_INVALID', outcome: 'not_accepted' })
    return {}
  } })
  const api = createUsageApi({ notify: () => {}, onboarding: facade.onboarding, bots: { get: () => null } })
  for (const language of ['en-US', 'ja', 'fr']) await api({ method: 'POST', headers: { 'accept-language': language }, async *[Symbol.asyncIterator]() { yield Buffer.from('{}') } },
    { writeHead() {}, setHeader() {}, getHeader() {}, end() {} }, new URL('http://x/api/setup/start'))
  assert.deepEqual(sent, [{ locale: 'en' }, {}, { locale: 'fr' }, {}])
})

test('GET /api/models names the sign-in step in the caller language', async () => {
  const opencode = new LiveModelCatalog({})
  opencode.client = () => ({ call: async () => ({ structuredContent: { schema: 'aiterm.agent-models.v1', harness: 'opencode-machine', efforts: [], models: [] } }), close() {} })
  const gemini = new LiveModelCatalog({})
  gemini.geminiWeb = { listModels: async () => { throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_AUTH_REQUIRED' }) } }
  const thrown = async promise => promise.then(() => assert.fail('listed'), ({ code, message }) => ({ efforts: [], models: [], error: { code, message } }))
  const row = reason => thrown(Promise.reject(Object.assign(new Error(`opencodeのモデル一覧を取得できません（${openCodeFailureRow('google-ai-plan/', reason).text}）`), { code: 'MODEL_CATALOG_UNAVAILABLE' })))
  const lists = { opencode: await thrown(opencode.forOpenCode()), geminiWeb: await thrown(gemini.forGeminiWeb()),
    opencodeNotSignedIn: await row('provider_unavailable'), opencodeExpired: await row('sign_in_required') }
  const read = async language => {
    let body
    await createControlApi({ models: { list: async () => structuredClone(lists) } })({ method: 'GET', headers: { 'accept-language': language } },
      { writeHead() {}, end(b) { body = b } }, new URL('http://x/api/models'))
    return JSON.parse(body).models
  }
  for (const language of ['en', 'fr']) {
    const got = await read(language)
    for (const name of Object.keys(lists)) assert.equal(got[name].error.message, message(`models.signIn.${name}`, {}, language), `${language} ${name}`)
  }
  const ja = await read('ja')
  for (const name of Object.keys(lists)) assert.equal(ja[name].error.message, lists[name].error.message)
})
