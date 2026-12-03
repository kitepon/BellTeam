import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callBellTeamTool, forkWritesProject } from '../src/mcp-tools.mjs'
import { MCP_IMAGE } from '../src/members/profiles-mcp.mjs'

// Synthetic fixtures only: never a real Bot's avatar.
const png = 'data:image/png;base64,iVBORw0KGgo=', webp = 'data:image/webp;base64,UklGRg=='
const plain = value => JSON.parse(JSON.stringify(value))
const fixture = bots => {
  const registry = new Map(bots.map(bot => [bot.id, { project: '/nonexistent', harness: 'codex', ...bot }]))
  registry.refresh = async () => registry
  registry.readMember = async id => registry.get(id)
  registry.update = async (id, changes) => { const next = { ...registry.get(id), ...changes }; registry.set(id, next); return next }
  return registry
}

test('set_avatar kind sets small and large separately and leaves the other slot alone', async () => {
  const registry = fixture([{ id: 'bot-a', name: 'a', avatar: png }])
  const dir = await mkdtemp(join(tmpdir(), 'avatar-kinds-')), path = join(dir, 'large.webp')
  await writeFile(path, Buffer.from('UklGRg==', 'base64'))
  const run = args => callBellTeamTool({ name: 'set_avatar', arguments: args, from: 'bot-a', registry })
  const large = await run({ path, kind: 'large' })
  assert.equal(registry.get('bot-a').avatar, png); assert.equal(registry.get('bot-a').avatarLarge, webp)
  assert.deepEqual([large.bot.hasAvatar, large.bot.hasAvatarLarge], [true, true])
  await run({ path })
  assert.equal(registry.get('bot-a').avatar, webp); assert.equal(registry.get('bot-a').avatarLarge, webp)
  await assert.rejects(run({ path, kind: 'huge' }), { code: 'BOT_AVATAR_KIND_INVALID' })
})

test('get_avatar returns metadata plus one image, with the small fallback marked', async () => {
  const registry = fixture([{ id: 'bot-a', name: 'a', avatar: png }, { id: 'bot-b', name: 'b', avatar: png, avatarLarge: webp }, { id: 'bot-c', name: 'c' }])
  const get = (botId, kind) => callBellTeamTool({ name: 'get_avatar', arguments: { botId, kind }, from: 'bot-a', registry })
  const fallback = await get('bot-a', 'large')
  assert.deepEqual(plain(fallback), { botId: 'bot-a', kind: 'large', hasAvatar: true, hasLargeAvatar: false, fallbackFromSmall: true, mimeType: 'image/png', bytes: 8 })
  assert.deepEqual(fallback[MCP_IMAGE], { data: 'iVBORw0KGgo=', mimeType: 'image/png' })
  const dedicated = await get('bot-b', 'large')
  assert.equal(dedicated.fallbackFromSmall, false); assert.equal(dedicated[MCP_IMAGE].mimeType, 'image/webp')
  assert.equal((await get('bot-b', 'small'))[MCP_IMAGE].mimeType, 'image/png')
  const none = await get('bot-c', 'small')
  assert.deepEqual(plain(none), { botId: 'bot-c', kind: 'small', hasAvatar: false, hasLargeAvatar: false, fallbackFromSmall: false, mimeType: null, bytes: 0 })
  assert.equal(none[MCP_IMAGE], undefined)
  assert.ok(!JSON.stringify(fallback).includes('iVBOR'), 'the image is never in the text block')
  await assert.rejects(get('bot-a', 'huge'), { code: 'BOT_AVATAR_KIND_INVALID' })
  assert.equal(forkWritesProject('get_avatar', {}), false); assert.equal(forkWritesProject('set_avatar', {}), true)
})
