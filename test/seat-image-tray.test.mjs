import assert from 'node:assert/strict'
import { mkdtemp, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExecutionFactoryLoader } from '../src/execution-loader.mjs'
import { geminiWebImageTrayPort } from '../src/gemini-web-mount.mjs'
import { callShowImage } from '../src/mcp-show-image.mjs'
import { attachmentLabels, createSeatImageTray } from '../src/seat-image-tray.mjs'

const png = Buffer.from('png-bytes').toString('base64')
const image = label => ({ mime: 'image/png', data: png, label })
async function fixture(options = {}) {
  const sent = []
  const spoolDir = join(await mkdtemp(join(tmpdir(), 'tray-')), 'image-tray')
  const tray = createSeatImageTray({ spoolDir, deliver: async input => { sent.push(input); return { delivery_id: 'd-' + sent.length } }, ...options })
  return { tray, sent, spoolDir }
}

test('IT-01: no open turn flushes at once as one message; a mid-turn call is staged and leaves with the turn as one message', async () => {
  const { tray, sent, spoolDir } = await fixture()
  assert.deepEqual(await tray.stage('bot-a', [image('x')]), { queued: 1, deliveryId: 'd-1' })
  const token = tray.beginTurn('bot-a')
  assert.deepEqual(await tray.stage('bot-a', [image('a'), image('b')]), { queued: 2, staged: 2, pendingTotal: 2, deliveryId: null })
  assert.deepEqual(await tray.stage('bot-a', [image('c')]), { queued: 1, staged: 1, pendingTotal: 3, deliveryId: null })
  assert.equal(sent.length, 1, 'nothing left while the turn is open')
  const [name] = await readdir(spoolDir)
  assert.equal((await stat(join(spoolDir, name))).mode & 0o777, 0o600)
  assert.deepEqual(await tray.flushTurn('bot-a', token), { delivered: 3, deliveryIds: ['d-2'] })
  assert.equal(sent.length, 2)
  assert.match(sent[1].message, /^3 images .*\n1\. a\n2\. b\n3\. c$/u)
  assert.deepEqual(sent[1].images.map(item => Object.keys(item)), [['path'], ['path'], ['path']])
  assert.deepEqual(await readdir(spoolDir), [], 'IT-03: spooled files are unlinked after delivery')
  assert.deepEqual(await tray.flushTurn('bot-a', token), { delivered: 0, stale: true })
})

test('IT-01: evidence attachments and show_image mix and renumber 1..N without the old prefixes', async () => {
  const { tray, sent, spoolDir } = await fixture()
  const file = join(spoolDir, '..', 'e.png'); await writeFile(file, 'x')
  const token = tray.beginTurn('bot-a')
  await tray.stageDelivery({ target: 'bot-a', message: 'Evidence image docs/e.png (1x1, 1 bytes), attached.', images: [{ path: file }] })
  await tray.stageDelivery({ target: 'bot-a', message: '1. one (1x1, 1 bytes)\n2. two (1x1, 1 bytes)', images: [{ path: file }, { path: file }] })
  await callShowImage({ args: { images: [image('shot')] }, from: 'bot-a', tray })
  await tray.flushTurn('bot-a', token)
  assert.match(sent[0].message, /\n1\. docs\/e\.png \(1x1, 1 bytes\)\n2\. one .*\n3\. two .*\n4\. shot$/u)
  assert.equal(sent[0].images.length, 4)
  assert.deepEqual(attachmentLabels('1. a\n2. b', 3), ['(no label)', '(no label)', '(no label)'])
})

test('IT-02: more than 10 images, or more than the byte ceiling, leave as batches; 10 or fewer is one message', async () => {
  const { tray, sent } = await fixture()
  const token = tray.beginTurn('bot-a')
  await tray.stage('bot-a', Array.from({ length: 10 }, (_, i) => image('i' + i)))
  assert.equal((await tray.flushTurn('bot-a', token)).deliveryIds.length, 1)
  const again = tray.beginTurn('bot-a')
  await tray.stage('bot-a', Array.from({ length: 23 }, (_, i) => image('j' + i)))
  assert.equal((await tray.flushTurn('bot-a', again)).deliveryIds.length, 3)
  assert.deepEqual(sent.slice(1).map(input => [input.message.split('\n')[0], input.images.length]),
    [['Batch 1 of 3: images 1–10', 10], ['Batch 2 of 3: images 11–20', 10], ['Batch 3 of 3: images 21–23', 3]])
  const small = await fixture({ maxBytes: 15 })
  const t = small.tray.beginTurn('bot-a')
  await small.tray.stage('bot-a', [image('a'), image('b'), image('c')])
  await small.tray.flushTurn('bot-a', t)
  assert.deepEqual(small.sent.map(input => input.images.length), [1, 1, 1], '9 bytes each: a second one would pass 15')
})

test('IT-01: discard removes the staged files and drops orphaned calls for 60 s; the next turn clears it', async () => {
  let clock = 1000
  const { tray, sent, spoolDir } = await fixture({ now: () => clock })
  const token = tray.beginTurn('bot-a')
  await tray.stage('bot-a', [image('a')])
  assert.deepEqual(await tray.discardTurn('bot-a', token), { discarded: 1 })
  assert.deepEqual(await readdir(spoolDir), [])
  assert.deepEqual(await tray.stage('bot-a', [image('late')]), { queued: 0, staged: 0, dropped: true, deliveryId: null })
  clock += 59_000
  assert.equal((await tray.stage('bot-a', [image('late')])).dropped, true)
  tray.beginTurn('bot-a')
  assert.equal((await tray.stage('bot-a', [image('new')])).staged, 1)
  clock += 61_000
  await tray.forget('bot-a')
  assert.equal((await tray.stage('bot-a', [image('after')])).deliveryId, 'd-1')
  assert.equal(sent.length, 1)
})

test('IT-03: files left by an earlier process are swept before the first stage', async () => {
  const dir = join(await mkdtemp(join(tmpdir(), 'tray-')), 'image-tray')
  const first = createSeatImageTray({ spoolDir: dir, deliver: async () => ({}) })
  first.beginTurn('bot-a'); await first.stage('bot-a', [image('a')])
  assert.equal((await readdir(dir)).length, 1)
  await createSeatImageTray({ spoolDir: dir, deliver: async () => ({}) }).ready()
  assert.deepEqual(await readdir(dir), [])
})

test('IT-04: the tray port is mounted only for an engine that declares it and a build that lists gemini-web', () => {
  const tray = { beginTurn() {}, flushTurn() {}, discardTurn() {}, forget() {} }
  const on = ['claude', 'gemini-web']
  const mounted = geminiWebImageTrayPort({ factory: { supportsGeminiWebImageTray: true }, harnesses: on, tray })
  assert.deepEqual(Object.keys(mounted.geminiWebImageTray), ['beginTurn', 'flushTurn', 'discardTurn', 'forget'])
  assert.deepEqual(geminiWebImageTrayPort({ factory: {}, harnesses: on, tray }), {})
  assert.deepEqual(geminiWebImageTrayPort({ factory: { supportsGeminiWebImageTray: true }, harnesses: ['claude'], tray }), {})
})

test('IT-04: the loader reports the capability only for EXECUTION_GEMINI_WEB_IMAGE_TRAY === true', async () => {
  const load = flags => createExecutionFactoryLoader({ builtinIdentity: async () => 'a'.repeat(40),
    importFactory: async () => ({ createExecutionDispatcher() {}, EXECUTION_STATE_COMPATIBILITY: 'x', ...flags }) })(null)
  assert.equal((await load({ EXECUTION_GEMINI_WEB_IMAGE_TRAY: true })).supportsGeminiWebImageTray, true)
  assert.equal((await load({})).supportsGeminiWebImageTray, false)
})
