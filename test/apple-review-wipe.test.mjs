import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import test from 'node:test'
import {check, wipe} from '../scripts/apple-review-wipe.mjs'

async function tree(files) {
  const root = await mkdtemp(join(tmpdir(), 'review-wipe-'))
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), {recursive: true})
    await writeFile(join(root, path), body)
  }
  return root
}
const exists = (root, path) => stat(join(root, path)).then(() => true, () => false)

const files = {
  'data/state/push-devices.json': 'TOKEN-SECRET',
  'data/shared/subscription.json': JSON.stringify({schema: 'v1', setupComplete: true, signedTransaction: 'JWS-SECRET', verification: {entitled: true}, error: null, setup: {botId: 'bot-guide'}}),
  'data/logs/direct-messages.jsonl': 'VALUE',
  'data/bots/bot-guide/memory/memory.db': 'VALUE',
  'data/bots/bot-guide/bot.json': '{}',
  'data/bots/bot-guide/AGENTS.md': 'setup',
  'data/owner/profile.json': '{}',
  'data/shared/onboarding.json': '{}',
  'data/shared/unknown-store/x': 'new store',
  'home/.codex/auth.json': 'LOGIN',
  'home/.codex/history.jsonl': 'VALUE',
  'home/.codex/sessions/2026/a.jsonl': 'VALUE',
  'home/.throughline/throughline.db': 'VALUE',
  'home/.claude.json': 'LOGIN',
  'home/.local/bin/tool': 'tool',
}

test('check counts reviewer content without printing values', async t => {
  const root = await tree(files)
  t.after(() => rm(root, {recursive: true, force: true}))
  const result = await check(root)
  assert.equal(result.categories['push-devices'].files, 1)
  assert.equal(result.categories['purchase-records'].entries, 1)
  assert.match(result.categories['push-devices'].oldest, /^20\d\d-/)
  assert.equal(result.categories['cli-transcripts'].files, 3)
  assert.deepEqual(result.unclassified, ['data/shared/unknown-store'])
  assert.doesNotMatch(JSON.stringify(result), /SECRET|VALUE|LOGIN/)
})

test('wipe removes reviewer content, keeps the demo setup and login, and is idempotent', async t => {
  const root = await tree(files)
  t.after(() => rm(root, {recursive: true, force: true}))
  const {after} = await wipe(root)
  assert.deepEqual(after.categories, {})
  for (const gone of ['data/state/push-devices.json', 'data/logs', 'data/bots/bot-guide/memory', 'home/.codex/history.jsonl',
    'home/.codex/sessions', 'home/.throughline']) assert.equal(await exists(root, gone), false, gone)
  for (const kept of ['data/bots/bot-guide/bot.json', 'data/bots/bot-guide/AGENTS.md', 'data/owner/profile.json',
    'data/shared/onboarding.json', 'home/.codex/auth.json', 'home/.claude.json', 'home/.local/bin/tool',
    'data/shared/unknown-store/x']) assert.equal(await exists(root, kept), true, kept)
  assert.deepEqual(JSON.parse(await readFile(join(root, 'data/shared/subscription.json'), 'utf8')),
    {schema: 'v1', setupComplete: true, signedTransaction: null, verification: null, error: null, setup: {botId: 'bot-guide'}})
  assert.deepEqual((await wipe(root)).after.categories, {})
})

// SEC-176: a link planted in the container-writable tree must never make the wipe change anything outside the runtime root.
test('wipe skips and reports symlinked paths, changes nothing outside the root, and still wipes the rest', async t => {
  const root = await tree(files), outside = await tree({
    'memory/keep.db': 'OUTSIDE-MEMORY', 'docs/keep.md': 'OUTSIDE-DOCS', 'history.jsonl': 'OUTSIDE-CLAUDE', 'subscription.json': JSON.stringify({signedTransaction: 'OUTSIDE-JWS'}),
  })
  t.after(() => Promise.all([rm(root, {recursive: true, force: true}), rm(outside, {recursive: true, force: true})]))
  await rm(join(root, 'data/bots/bot-guide/memory'), {recursive: true}) // keep bot-guide plain, plant the links on other names
  await mkdir(join(root, 'data/bots'), {recursive: true})
  await symlink(outside, join(root, 'data/bots/bot-linked'), 'dir') // data/bots/<x> -> outside (holds memory/ and docs/)
  await symlink(outside, join(root, 'home/.claude'), 'dir') // home/.claude -> outside
  await rm(join(root, 'data/shared/subscription.json'))
  await symlink(join(outside, 'subscription.json'), join(root, 'data/shared/subscription.json')) // reset target is a link
  const result = await wipe(root)
  assert.deepEqual(result.after.skipped, ['data/bots/bot-linked', 'home/.claude', 'data/shared/subscription.json'].sort())
  for (const kept of ['memory/keep.db', 'docs/keep.md', 'history.jsonl']) assert.equal(await exists(outside, kept), true, kept)
  assert.equal(await readFile(join(outside, 'subscription.json'), 'utf8'), JSON.stringify({signedTransaction: 'OUTSIDE-JWS'}))
  assert.equal(await exists(root, 'data/logs'), false) // the rest of the wipe ran
  assert.equal(await exists(root, 'home/.throughline'), false)
})

test('check also reports symlinked paths and counts nothing through them', async t => {
  const root = await tree(files), outside = await tree({'docs/a.md': 'OUTSIDE'})
  t.after(() => Promise.all([rm(root, {recursive: true, force: true}), rm(outside, {recursive: true, force: true})]))
  await symlink(outside, join(root, 'data/bots/bot-linked'), 'dir')
  const result = await check(root)
  assert.deepEqual(result.skipped, ['data/bots/bot-linked'])
  assert.equal(result.categories['typed-content'].files, (await check(await tree(files))).categories['typed-content'].files) // the link adds nothing to the counts
})
