import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConversationWriter } from '../src/conversation-writer.mjs'

test('plain interim words and summaries are appended without fsync; everything else is synced', async t => {
  const root = await mkdtemp(join(tmpdir(), 'writer-sync-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const probe = await open(join(root, 'probe'), 'w')
  const sync = t.mock.method(Object.getPrototypeOf(probe), 'sync', async () => {})
  await probe.close()
  const writer = new ConversationWriter({ logPath: join(root, 'log.jsonl'), now: () => 'now', id: () => 'id', onMessage: async () => {} })
  const synced = async operation => { const before = sync.mock.callCount(); await operation(); return sync.mock.callCount() > before }
  assert.equal(await synced(() => writer.appendInterimWords('bot-a', 'g', [{ text: 'working' }])), false)
  assert.equal(await synced(() => writer.appendDeliverySummary('d', 'summary')), false)
  assert.equal(await synced(() => writer.appendInterimWords('bot-a', 'g', [{ text: 'done', kind: 'answer' }])), true)
  assert.equal(await synced(() => writer.appendInterimWords('bot-a', 'g', [{ text: 'broke', kind: 'error' }])), true)
  assert.equal(await synced(() => writer.appendDeliveryStatus('d', 'dispatching')), true)
  assert.equal(await synced(() => writer.append({ schema: 'bellteam.direct-message.v1', delivery_id: 'd' })), true)
  assert.equal(await synced(() => writer.append({ schema: 'bellteam.interim-word.v1', id: 'w' }, { sync: true })), true)
  assert.equal((await readFile(join(root, 'log.jsonl'), 'utf8')).trim().split('\n').length, 7)
})
