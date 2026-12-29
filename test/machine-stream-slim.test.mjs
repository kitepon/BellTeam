import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { compactFile, compactLine } from '../scripts/compact-machine-stream.mjs'
import { MachineStream } from '../src/machine-stream.mjs'
import { slimLine } from '../src/machine-stream-file.mjs'

const bots = new Map([['bot-d', { id: 'bot-d', name: 'D' }]])
const J = value => JSON.stringify(value)
const image = { type: 'image', source: { type: 'base64', data: 'A'.repeat(5000) } }
const long = 'x'.repeat(40000)
const result = J({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: long }, image] }] }, tool_use_result: { stdout: long } })
const call = J({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.png' } }] } })
const hook = J({ type: 'system', subtype: 'hook_started', hook_name: 'Stop' })
const thought = J({ type: 'system', subtype: 'thinking_tokens', tokens: 3 })

async function open(t, root) {
  root ??= await mkdtemp(join(tmpdir(), 'bellteam-machine-slim-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ms = new MachineStream({ root, bots })
  await ms.initialize()
  return { ms, root, path: ms.path('bot-d') }
}
const send = (ms, from, after, lines, extra = {}) => ms.ingest({ botId: 'bot-d', session: 's', launch_id: 'L', cursor_from: from, cursor_after: after, lines, ...extra })

test('slimLine drops unread data, keeps long output and is idempotent', () => {
  const once = slimLine(result, 'claude-machine'), value = JSON.parse(once)
  assert.equal(value.tool_use_result, undefined)
  assert.equal(value.message.content[0].content[0].text, long)
  assert.match(value.message.content[0].content[1].text, /^\[image omitted: \d+ KB\]$/u)
  assert.equal(slimLine(once), once)
  assert.equal(slimLine(hook), null)
  assert.equal(slimLine(thought), null)
  assert.equal(slimLine(result, 'codex-machine'), result)
  assert.equal(slimLine(call), call)
  assert.equal(slimLine('not json tool_use_result'), 'not json tool_use_result')
})

test('ingest stores slimmed lines; an emptied batch still moves the cursor', async t => {
  const { ms, path } = await open(t)
  assert.equal((await send(ms, null, 'c1', [call, result, hook])).status, 'stored')
  assert.equal((await send(ms, 'c1', 'c2', [hook, thought], { harness: 'claude-machine' })).status, 'stored')
  const stored = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(stored.map(r => [r.seq, r.type, r.cursor_after]), [[1, 'line', null], [2, 'line', 'c1'], [3, 'cursor', 'c2']])
  assert.deepEqual([stored[2].session, stored[2].launch_id, stored[2].harness], ['s', 'L', 'claude-machine'])
  assert.equal(ms.cursor('bot-d').cursor, 'c2')
})

// A file as the body before slimming wrote it: every line unchanged, a torn batch at the end and a line cut by a crash.
async function old(t) {
  const { root, path } = await open(t)
  const rec = (seq, line, cursor_after) => J({ seq, type: 'line', at: '2026-11-21T00:00:00.000Z', session: 's', launch_id: 'L', cursor_after, line, harness: 'claude-machine' })
  await writeFile(path, [rec(1, call, null), rec(2, result, null), rec(3, hook, 'c1'), rec(4, thought, null)].join('\n') + '\n{"seq":5,"ty', { mode: 0o600 })
  return { root, path }
}

test('compact keeps every seq and the cursor, and a torn batch still loads as torn', async t => {
  const { root, path } = await old(t)
  const original = await readFile(path, 'utf8')
  const report = await compactFile(path)
  assert.equal(await readFile(path, 'utf8'), original)
  const size = await compactFile(path, { apply: true })
  assert.equal(size.before, report.before)
  assert.ok(size.after < size.before / 1.5, J(size))
  assert.equal(size.after, (await stat(path)).size)
  const text = await readFile(path, 'utf8')
  assert.ok(text.endsWith('\n{"seq":5,"ty'))
  const stored = text.split('\n').slice(0, -1).map(JSON.parse)
  assert.deepEqual(stored.map(r => [r.seq, r.type, r.cursor_after]), [[1, 'line', null], [2, 'line', null], [3, 'cursor', 'c1'], [4, 'cursor', null]])
  assert.deepEqual([stored[2].session, stored[2].launch_id, stored[2].harness], ['s', 'L', 'claude-machine'])
  await compactFile(path, { apply: true })
  assert.equal(await readFile(path, 'utf8'), text)
  const { ms } = await open(t, root)
  assert.deepEqual(ms.cursor('bot-d'), { session: 's', launch_id: 'L', cursor: 'c1' })
  assert.equal(ms.state.get('bot-d').seq, 3)
})

test('compact keeps the original when the rewrite does not match it', async t => {
  const { root, path } = await old(t)
  const original = await readFile(path, 'utf8')
  const renumber = bytes => Buffer.from(compactLine(bytes).toString().replace('"seq":2', '"seq":9'))
  await assert.rejects(compactFile(path, { apply: true, rewrite: renumber }), /does not match/u)
  assert.equal(await readFile(path, 'utf8'), original)
  assert.ok((await readdir(join(root, 'state/machine-stream'))).every(name => !name.endsWith('.compact-tmp')))
})
