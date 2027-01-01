import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConversationStore } from '../src/conversation-store.mjs'

const at = '2026-11-01T01:00:00.000Z'
const line = row => JSON.stringify(row) + '\n'
const direct = (id, delivery = 'queued', durable = true) => line({ schema: 'bellteam.direct-message.v1', delivery_id: id, at, from: 'user', target: 'a', message: id, delivery, durable_receipt: durable })
const status = (id, delivery) => line({ schema: 'bellteam.delivery-status.v1', delivery_id: id, at, delivery })
const queued = async store => (await store.durableQueued()).map(row => row.delivery_id)

test('durableQueued follows status rows and keeps the saved order, also with a tail without LF and from a checkpoint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'queued-'))
  try {
    const logPath = join(dir, 'direct-messages.jsonl')
    const options = { logPath, checkpointMinBytes: 1, checkpointStepBytes: 1 }
    await writeFile(logPath, direct('1') + direct('2') + direct('3', 'delivered') + direct('4', 'queued', false) + status('1', 'dispatching'))
    const store = new ConversationStore(options)
    assert.deepEqual(await queued(store), ['2'])
    await appendFile(logPath, status('1', 'queued'))
    assert.deepEqual(await queued(store), ['1', '2'])
    await appendFile(logPath, status('2', 'delivered').trimEnd())
    // A row without LF is display-only: it does not change what is dispatched.
    assert.deepEqual(await queued(store), ['1', '2'])
    await appendFile(logPath, '\n' + direct('5'))
    assert.deepEqual(await queued(store), ['1', '5'])
    const index = join(dir, 'direct-messages.index.json')
    while (!(await readFile(index, 'utf8').catch(() => '')).includes('"5"')) { await store.snapshot(); await new Promise(resolve => setTimeout(resolve, 10)) }
    assert.deepEqual(await queued(new ConversationStore(options)), ['1', '5'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})
