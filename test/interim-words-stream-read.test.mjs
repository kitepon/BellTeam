// followInterim reads words with stream_read (no seat observation) and falls back to pty_observe for that follower only.
import assert from 'node:assert/strict'
import test from 'node:test'
import { AitermTransport } from '../src/aiterm-transport.mjs'

const words = { _meta: { 'aiterm/interim_words': { schema: 'aiterm.interim-words.v1', event_cursor: 1, words: [{ seq: 1, text: 'looking', kind: 'interim' }] } } }

async function follow(streamRead) {
  const calls = []
  const transport = new AitermTransport({ client: { async call(name, args, { meta }) {
    calls.push(name)
    assert.equal(meta['aiterm/caller'], 'BellTeam')
    if (name === 'pty_observe') return words
    assert.deepEqual(args, { session_id: 's1', max_lines: 1 })
    return streamRead()
  } } })
  const route = { stream: true }, results = []
  for (let i = 0; i < 2; i++) results.push(await transport.readInterim('s1', 0, null, transport.client, route))
  return { calls, results }
}

test('words come from stream_read without an observation', async () => {
  const { calls, results } = await follow(() => words)
  assert.deepEqual(calls, ['stream_read', 'stream_read'])
  assert.equal(results[1].words[0].text, 'looking')
})

for (const [name, streamRead] of [
  ['an answer without the words key', () => ({ structuredContent: {} })],
  ['STREAM_UNSUPPORTED', () => { throw Error('aiterm: STREAM_UNSUPPORTED: not a stream seat') }],
  ['REMOTE_AITERM_TOO_OLD', () => { throw Object.assign(Error('old'), { aitermErrorCode: 'REMOTE_AITERM_TOO_OLD' }) }],
]) test(`${name} moves the follower to pty_observe in the same read and keeps it there`, async () => {
  const { calls, results } = await follow(streamRead)
  assert.deepEqual(calls, ['stream_read', 'pty_observe', 'pty_observe'])
  assert.equal(results[0].words[0].text, 'looking')
})

test('another stream_read error is not turned into an observation', async () => {
  await assert.rejects(follow(() => { throw Error('aiterm: STREAM_READ_FAILED: x') }), /STREAM_READ_FAILED/u)
})
