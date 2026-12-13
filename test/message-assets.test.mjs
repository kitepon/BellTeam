import assert from 'node:assert/strict'
import { mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Readable } from 'node:stream'
import { MAX_IMAGE_BYTES, MESSAGE_MAX_BYTES, MessageAssets } from '../src/message-assets.mjs'
import { readJson } from '../src/http-response.mjs'

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])

test('Botが提示する画像をBot永続領域へ保存して読み出す', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-assets-'))
  const source = join(root, 'generated-image')
  await writeFile(source, png)
  const assets = new MessageAssets({ root })

  const saved = await assets.save({ owner: 'bot-a', id: 'delivery-1', image: { path: source } })

  assert.deepEqual(saved, { owner: 'bot-a', file: 'delivery-1.png', mime: 'image/png' })
  assert.deepEqual(await readFile(join(root, 'bots/bot-a/messages/assets/delivery-1.png')), png)
  const opened = await assets.open(saved.owner, saved.file)
  const chunks = []
  for await (const chunk of opened.stream) chunks.push(chunk)
  assert.deepEqual(Buffer.concat(chunks), png)
})

test('画像でないファイルと永続領域内のsymlinkを拒否する', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-assets-invalid-'))
  const source = join(root, 'text.txt')
  await writeFile(source, 'not an image')
  const assets = new MessageAssets({ root })
  await assert.rejects(assets.save({ owner: 'bot-a', id: 'delivery-1', image: { path: source } }), /IMAGE_FILE_INVALID/u)

  const directory = join(root, 'bots/bot-a/messages/assets')
  await assets.save({ owner: 'bot-a', id: 'delivery-2', image: { data: png.toString('base64') } })
  await symlink(source, join(directory, 'delivery-3.png'))
  await assert.rejects(assets.open('bot-a', 'delivery-3.png'), /IMAGE_ASSET_INVALID/u)
})

test('オーナーの画像はBotのプロジェクトではなくオーナーの場所へ順番の番号を付けて置く', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-assets-owner-'))
  const assets = new MessageAssets({ root })
  const saved = await assets.saveAll({ owner: 'user', id: 'delivery-1', images: [{ mime: 'image/png', data: 'iVBORw0KGgo=' }, { mime: 'image/jpeg', data: '/9j/4A==' }] })
  assert.deepEqual(saved.map(asset => asset.file), ['delivery-1-1.png', 'delivery-1-2.jpg'])
  const opened = await assets.open('user', 'delivery-1-1.png')
  opened.stream.destroy()
  assert.equal(opened.mime, 'image/png')
  assert.equal(assets.directory('user'), join(root, 'owner', 'messages', 'assets'))
})

test('画像は100 MiBちょうどまで受け付け、1 byte超えは保存せず拒否する（Ownerの裁定）', async () => {
  assert.equal(MAX_IMAGE_BYTES, 104857600)
  const root = await mkdtemp(join(tmpdir(), 'bellteam-assets-limit-'))
  const assets = new MessageAssets({ root })
  const image = size => Buffer.concat([png, Buffer.alloc(size - png.length)])
  const atLimit = join(root, 'at'), over = join(root, 'over')
  await writeFile(atLimit, image(MAX_IMAGE_BYTES))
  await writeFile(over, image(MAX_IMAGE_BYTES + 1))
  await assets.save({ owner: 'bot-a', id: 'ok-path', image: { path: atLimit } })
  await assets.save({ owner: 'bot-a', id: 'ok-data', image: { data: image(MAX_IMAGE_BYTES).toString('base64') } })
  await assert.rejects(assets.save({ owner: 'bot-a', id: 'big-path', image: { path: over } }), /IMAGE_FILE_TOO_LARGE/u)
  await assert.rejects(assets.save({ owner: 'bot-a', id: 'big-data', image: { data: image(MAX_IMAGE_BYTES + 1).toString('base64') } }), /IMAGE_FILE_TOO_LARGE/u)
  await assert.rejects(assets.open('bot-a', 'big-path.png'), /IMAGE_ASSET_NOT_FOUND/u)
  const opened = await assets.open('bot-a', 'ok-path.png')
  opened.stream.destroy()
  assert.equal(opened.size, MAX_IMAGE_BYTES)
  // 受け付け済みの大きい保存画像は読める（読取りも同じ100 MiB）
  const forwarded = new MessageAssets({ root, readAsset: async () => image(MAX_IMAGE_BYTES + 1) })
  await assert.rejects(forwarded.copyAll({ owner: 'bot-a', id: 'fwd', sources: [{ owner: 'bot-a', file: 'x.png' }] }), /IMAGE_FILE_TOO_LARGE/u)
})

test('100 MiBの画像をbase64で付けた本文はHTTP本文の予算に収まり、1 byte超えも本文の大きさでは断られない', async () => {
  const body = size => Buffer.from(JSON.stringify({ message: 'x', images: [{ mime: 'image/png', data: Buffer.alloc(size).toString('base64') }] }))
  const atLimit = body(MAX_IMAGE_BYTES), over = body(MAX_IMAGE_BYTES + 1)
  assert.ok(atLimit.length < MESSAGE_MAX_BYTES && over.length < MESSAGE_MAX_BYTES)
  const parsed = await readJson(Readable.from([atLimit]), MESSAGE_MAX_BYTES)
  assert.equal(Buffer.from(parsed.images[0].data, 'base64').length, MAX_IMAGE_BYTES)
  await assert.rejects(readJson(Readable.from([Buffer.alloc(MESSAGE_MAX_BYTES + 1)]), MESSAGE_MAX_BYTES), /REQUEST_TOO_LARGE/u)
})
