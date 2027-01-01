import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConversationStore } from '../src/conversation-store.mjs'

const DIRECT = 'bellteam.direct-message.v1', STATUS = 'bellteam.delivery-status.v1', SUMMARY = 'bellteam.delivery-summary.v1', INTERIM = 'bellteam.interim-word.v1'
const at = n => new Date(Date.UTC(2026, 11, 6, 0, 0, n)).toISOString()
const line = value => JSON.stringify(value) + '\n'
function records(from, to) {
  const out = []
  for (let i = from; i < to; i++) {
    const bot = 'bot-' + (i % 3), id = 'd-' + i
    out.push(line({ schema: DIRECT, delivery_id: id, at: at(i), from: i % 2 ? bot : 'user', target: i % 2 ? 'user' : bot, message: 'm' + i, delivery: 'queued', durable_receipt: i % 4 === 0,
      ...(i % 7 === 0 ? { seat: { kind: 'fork' } } : {}) }))
    if (i % 5 !== 0) out.push(line({ schema: STATUS, delivery_id: id, at: at(i), delivery: i % 4 === 0 ? 'queued' : 'delivered' }))
    if (i % 6 === 0) out.push(line({ schema: SUMMARY, delivery_id: id, at: at(i), request_summary: 's' + i }))
    if (i % 2) out.push(line({ schema: INTERIM, id: 'w-' + i, at: at(i), bot, group_id: id, text: 'words ' + i }))
  }
  return out
}
// What a reader can observe: every Bot's rows, the queued durable rows, the fork rows, each delivery's rows.
async function observe(store) {
  const rows = {}
  for (const bot of ['bot-0', 'bot-1', 'bot-2']) { const view = await store.timelineView(bot); rows[bot] = Array.from({ length: view.length }, (_, i) => view.at(i)) }
  return { rows, queued: await store.durableQueued().then(rows => rows.map(row => row.delivery_id), error => error.code), fork: (await store.forkEntries()).map(row => row.delivery_id ?? row.id),
    byId: await store.byId('d-8'), summaries: (await store.byId('d-12')) }
}
// The checkpoint is written in the background and renamed into place whole.
const checkpointed = async dir => {
  while (!(await readFile(join(dir, 'direct-messages.index.json'), 'utf8').catch(() => '')).includes('bellteam.direct-index.v2')) await new Promise(resolve => setTimeout(resolve, 10))
}
const options = path => ({ logPath: path, onCorruption: () => {}, checkpointMinBytes: 1, checkpointStepBytes: 1 })

test('a checkpoint gives the same index as reading the log in full, including rows appended after it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'index-checkpoint-')), log = join(dir, 'direct-messages.jsonl')
  try {
    await writeFile(log, records(0, 60).join('') + '{broken\n')
    const first = new ConversationStore(options(log))
    await first.snapshot(); await checkpointed(dir)
    await appendFile(log, records(60, 80).join(''))
    const found = []
    const restored = new ConversationStore({ ...options(log), onCorruption: value => found.push(value.reason) })
    const full = new ConversationStore({ ...options(log), indexPath: null })
    assert.deepEqual(await observe(restored), await observe(full))
    assert.deepEqual(found, ['syntax'], 'the bad line found before the checkpoint is reported again')
    assert.ok((await observe(restored)).queued.length > 0, 'a bad line does not stop durable dispatch')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a checkpoint without a bad line gives the same queued rows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'index-checkpoint-')), log = join(dir, 'direct-messages.jsonl')
  try {
    await writeFile(log, records(0, 60).join(''))
    await new ConversationStore(options(log)).snapshot(); await checkpointed(dir)
    await appendFile(log, records(60, 80).join(''))
    const restored = new ConversationStore(options(log)), full = new ConversationStore({ ...options(log), indexPath: null })
    const a = await observe(restored)
    assert.deepEqual(a, await observe(full))
    assert.ok(Array.isArray(a.queued) && a.queued.length > 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a checkpoint that does not match the log is ignored and the log is read in full', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'index-checkpoint-')), log = join(dir, 'direct-messages.jsonl')
  try {
    await writeFile(log, records(0, 40).join(''))
    await new ConversationStore(options(log)).snapshot(); await checkpointed(dir)
    // other bytes before the checkpoint's offset (a replaced log of the same size or longer)
    const other = records(0, 40).join('').replaceAll('words', 'WORDS') + records(40, 50).join('')
    await writeFile(log, other)
    const restored = new ConversationStore(options(log)), full = new ConversationStore({ ...options(log), indexPath: null })
    assert.deepEqual(await observe(restored), await observe(full))
    // an unreadable checkpoint
    await writeFile(join(dir, 'direct-messages.index.json'), '{not json')
    assert.deepEqual(await observe(new ConversationStore(options(log))), await observe(full))
  } finally { await rm(dir, { recursive: true, force: true }) }
})
