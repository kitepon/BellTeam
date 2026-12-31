import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createOwnerApi } from '../src/members/owner-http.mjs'
import { createMemberProfileApi } from '../src/members/profiles-http.mjs'
import { JobTitles, describeJobTitleChanges } from '../src/members/job-titles.mjs'
import { JOB_TITLE_SHOWN_NAMES } from '../src/members/job-title-presets.mjs'

async function send(api, method, path, language, body, context) {
  const request = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method, headers: language ? { 'accept-language': language } : {} })
  let text, headers
  await api(request, { writeHead(_status, value) { headers = value }, end(value) { text = value } }, new URL(`http://x${path}`), context)
  return { body: JSON.parse(text), headers }
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'title-names-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const master = new JobTitles({ directory })
  await master.ensurePresets()
  const holders = new Map([['bot-a', 'general']])
  const jobTitles = {
    read: () => master.current(),
    edit: async (changes, baseVersion) => {
      await master.apply(changes, { baseVersion, holders })
      const { version, titles } = await master.current()
      return { version, titles, failures: [] }
    },
    requests: async () => [{ id: 'r', ...describeJobTitleChanges((await master.current()).titles, [{ op: 'delete', id: 'general' }], { holders }) }],
  }
  const owner = createOwnerApi({ ownerProfile: {}, userRules: {}, jobTitles })
  const api = (request, response, url) => owner(request, response, url, { capturedAuthorization: {} })
  return { call: async (...args) => (await send(api, ...args)).body, stored: async () => (await master.current()).titles.map(title => title.name), version: async () => (await master.current()).version }
}

test('every supported locale has both shown preset names', async () => {
  const { locales } = JSON.parse(await readFile(new URL('../config/i18n-locales.json', import.meta.url), 'utf8'))
  assert.deepEqual(Object.keys(JOB_TITLE_SHOWN_NAMES), locales.map(locale => locale.id))
  assert.ok(Object.values(JOB_TITLE_SHOWN_NAMES).every(names => names.length === 2 && names.every(Boolean)))
  assert.deepEqual([JOB_TITLE_SHOWN_NAMES.ja, JOB_TITLE_SHOWN_NAMES.en], [['統括', '一般'], ['Coordinator', 'Member']])
})

test('untouched presets follow the request language; storage and diff lines do not', async t => {
  const f = await fixture(t)
  const names = result => result.titles.map(title => title.name)
  assert.deepEqual(names(await f.call('GET', '/api/job-titles', 'en')), ['Coordinator', 'Member'])
  assert.deepEqual(names(await f.call('GET', '/api/job-titles')), ['統括', '一般'])
  assert.deepEqual(names(await f.call('PUT', '/api/bots/bot-a/job-title', 'en', { jobTitleId: 'general' })), ['Coordinator', 'Member'])
  assert.deepEqual(names(await f.call('POST', '/api/job-titles', 'en', { name: 'QA', rules: '', baseVersion: await f.version() })), ['Coordinator', 'Member', 'QA'])
  const qa = (await f.call('GET', '/api/job-titles', 'en')).titles[2].id
  assert.deepEqual(names(await f.call('DELETE', `/api/job-titles/${qa}?baseVersion=${await f.version()}`, 'en')), ['Coordinator', 'Member'])
  const { requests: [request] } = await f.call('GET', '/api/job-title-requests', 'en')
  assert.equal(request.diff[0].name, 'Member')
  assert.equal(request.affectedBots[0].from.name, 'Member')
  assert.match(JSON.stringify(request.diff[0].lines), /一般/u)
  assert.deepEqual(await f.stored(), ['統括', '一般'])
})

test('a sent-back shown name keeps an untouched preset, and keeps a preset renamed to it', async t => {
  const f = await fixture(t)
  const put = async (language, body) => f.call('PUT', '/api/job-titles/general', language, { ...body, baseVersion: await f.version() })
  await put('en', { name: 'Member', rules: 'x' })
  await put('en', { name: 'Member' })
  assert.equal((await f.stored())[1], '一般')
  await put('ja', { name: 'Member' })
  await put('en', { name: 'Member', rules: 'y' })
  assert.equal((await f.stored())[1], 'Member')
})

test('the four Bot DTO exits show the preset in the request language', async () => {
  const bot = { id: 'bot-a', harness: 'claude', jobTitleId: 'general', jobTitle: { id: 'general', name: '一般' } }
  const bots = { values: () => [bot], get: () => bot, has: () => true, create: async () => bot }
  const api = createMemberProfileApi({ bots, transport: { runningBots: async () => new Set() }, administration: { update: async () => ({ bot }) }, store: {}, sources: async () => [] })
  const list = await send(api, 'GET', '/api/bots', 'en')
  assert.equal(list.body.bots[0].jobTitle.name, 'Member')
  assert.match(list.headers.vary, /accept-language/u)
  for (const [method, path, body] of [['POST', '/api/bots', {}], ['GET', '/api/bots/bot-a'], ['PATCH', '/api/bots/bot-a', {}]])
    assert.equal((await send(api, method, path, 'en', body)).body.bot.jobTitle.name, 'Member', method)
  assert.equal(bot.jobTitle.name, '一般')
})
