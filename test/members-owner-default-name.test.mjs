import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createOwnerApi, OWNER_DEFAULT_NAMES } from '../src/members/owner-http.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'owner-name-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ownerProfile = new OwnerProfile({ root })
  await ownerProfile.initialize()
  const api = createOwnerApi({ ownerProfile, userRules: {}, jobTitles: {} })
  const call = async (method, language, body) => {
    const request = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), { method, headers: language ? { 'accept-language': language } : {} })
    let text
    await api(request, { writeHead() {}, end(value) { text = value } }, new URL('http://x/api/owner'))
    return JSON.parse(text).owner
  }
  return { call, ownerProfile, stored: async () => JSON.parse(await readFile(ownerProfile.path, 'utf8')).name }
}

test('every supported locale has a default owner name', async () => {
  const { locales } = JSON.parse(await readFile(new URL('../config/i18n-locales.json', import.meta.url), 'utf8'))
  assert.deepEqual(Object.keys(OWNER_DEFAULT_NAMES), locales.map(locale => locale.id))
  assert.ok(Object.values(OWNER_DEFAULT_NAMES).every(Boolean))
})

test('the untouched default follows the request language and is never stored translated', async t => {
  const f = await fixture(t)
  for (const [language, name] of [[undefined, 'オーナー'], ['ja-JP', 'オーナー'], ['en-US,en;q=0.9', 'Owner'], ['zh-TW', '擁有者'], ['sw', 'オーナー']])
    assert.equal((await f.call('GET', language)).name, name, String(language))
  const shown = await f.call('GET', 'en')
  const saved = await f.call('PATCH', 'en', { name: ` ${shown.name} `, profile: 'hello' })
  assert.equal(saved.name, 'Owner')
  assert.equal(saved.profile, 'hello')
  assert.equal(await f.stored(), 'オーナー')
})

test('a chosen name is kept as is, and a matching save does not undo a concurrent rename', async t => {
  const f = await fixture(t)
  await f.call('PATCH', 'ja', { name: 'Owner' })
  assert.equal(await f.stored(), 'Owner')
  assert.equal((await f.call('GET', 'fr')).name, 'Owner')

  const g = await fixture(t)
  const get = g.ownerProfile.get.bind(g.ownerProfile)
  // Another device renames between the edge's read and its write.
  g.ownerProfile.get = async () => {
    g.ownerProfile.get = get
    const before = await get()
    await g.ownerProfile.update({ name: 'Renamed' })
    return before
  }
  assert.equal((await g.call('PATCH', 'en', { name: 'Owner' })).name, 'Renamed')
  assert.equal(await g.stored(), 'Renamed')
})

test('GET carries the language and a PATCH without it keeps it', async t => {
  const f = await fixture(t)
  assert.equal((await f.call('GET', 'en')).language, '')
  await f.call('PATCH', 'en', { language: 'fr' })
  assert.equal((await f.call('PATCH', 'en', { profile: 'x' })).language, 'fr')
  assert.equal((await f.call('GET', 'en')).language, 'fr')
})
