import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BotRegistry } from '../src/bot-registry.mjs'
import { avatarVersion } from '../src/avatar-value.mjs'
import { validateMembersRequest } from '../src/members/protocol.mjs'

const image = value => `data:image/png;base64,${Buffer.from(value).toString('base64')}`
const small = image('small'), large = image('large'), source = image('original'), crop = { x: 0.1, y: 0.2, width: 0.5, height: 0.6 }
const smallSet = { avatar: small, avatarSource: source, avatarCrop: crop }
const largeSet = { avatarLarge: large, avatarLargeSource: source, avatarLargeCrop: crop }
const smallCleared = { avatar: '', avatarSource: '', avatarCrop: null }
const largeCleared = { avatarLarge: '', avatarLargeSource: '', avatarLargeCrop: null }
const context = Object.freeze({ generation: 'test', leaseId: 'lease', rootId: 'root', ownerWrite: false, continuation: false })
const pick = (bot, keys) => Object.fromEntries(keys.map(key => [key, bot[key]]))

const fixture = async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-avatar-clear-')); t.after(() => rm(root, { recursive: true, force: true }))
  const seedPath = join(root, 'seed.json'), botsRoot = join(root, 'bots')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [{ id: 'bot-a', displayName: 'A', harness: 'grok', color: 'rose', session: 'bot-a', project: '/old/path' }] }))
  const registry = new BotRegistry({ seedPath, botsRoot }); await registry.initialize()
  await registry.update('bot-a', { ...smallSet, ...largeSet })
  return registry
}

test('PATCH payloads clear the small and the large avatar independently (image, source and crop together)', async t => {
  const registry = await fixture(t)
  for (const payload of [smallCleared, { avatar: '' }]) {
    validateMembersRequest('profile.update', { botId: 'bot-a', changes: payload }, context)
    await registry.update('bot-a', { ...smallSet, ...largeSet })
    await registry.update('bot-a', payload)
    assert.deepEqual(pick(registry.get('bot-a'), Object.keys(smallCleared)), smallCleared)
    assert.deepEqual(pick(registry.get('bot-a'), Object.keys(largeSet)), largeSet)
  }
  for (const payload of [largeCleared, { avatarLarge: '' }]) {
    validateMembersRequest('profile.update', { botId: 'bot-a', changes: payload }, context)
    await registry.update('bot-a', { ...smallSet, ...largeSet })
    await registry.update('bot-a', payload)
    assert.deepEqual(pick(registry.get('bot-a'), Object.keys(largeCleared)), largeCleared)
    assert.deepEqual(pick(registry.get('bot-a'), Object.keys(smallSet)), smallSet)
  }
})

test('clearing both leaves no image, no crop and empty versions; the large version falls back to the small one', async t => {
  const registry = await fixture(t)
  await registry.update('bot-a', largeCleared)
  const bot = registry.get('bot-a')
  assert.equal(avatarVersion(bot.avatarLarge || bot.avatar), avatarVersion(small))
  await registry.update('bot-a', smallCleared)
  const cleared = registry.get('bot-a')
  assert.deepEqual(pick(cleared, [...Object.keys(smallCleared), ...Object.keys(largeCleared)]), { ...smallCleared, ...largeCleared })
  assert.equal(avatarVersion(cleared.avatarLarge || cleared.avatar), '')
  assert.equal(avatarVersion(cleared.avatarSource), '')
})

test('a source or crop change without its image is still refused', async t => {
  const registry = await fixture(t)
  await assert.rejects(registry.update('bot-a', { avatarSource: '', avatarCrop: null }), /BOT_AVATAR_CROP_INVALID/)
})
