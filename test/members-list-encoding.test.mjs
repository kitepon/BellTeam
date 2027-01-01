import test from 'node:test'
import assert from 'node:assert/strict'
import { gunzipSync } from 'node:zlib'
import { sendList } from '../src/members/profiles-http.mjs'

const reply = async (headers, text = 'x') => {
  const out = { chunks: [] }
  const response = { writeHead: (status, h) => Object.assign(out, { status, headers: h }), end: chunk => { if (chunk) out.chunks.push(chunk) } }
  await sendList({ headers }, response, { bots: [{ id: 'a', profileText: text.repeat(1000) }] })
  return out
}

test('the Bot list is gzip-encoded on request and answers 304 for an unchanged body', async () => {
  const plain = await reply({})
  assert.equal(plain.status, 200)
  assert.equal(plain.headers['content-encoding'], undefined)
  const zipped = await reply({ 'accept-encoding': 'gzip, br' })
  assert.equal(zipped.headers['content-encoding'], 'gzip')
  assert.deepEqual(JSON.parse(gunzipSync(zipped.chunks[0])), JSON.parse(plain.chunks[0]))
  assert.ok(zipped.chunks[0].length < plain.chunks[0].length / 5)
  assert.equal((await reply({ 'if-none-match': plain.headers.etag })).status, 304)
})

test('reads of an unchanged list share one gzip, also when they arrive together; a changed list is encoded anew', async () => {
  const accept = { 'accept-encoding': 'gzip' }
  const [first, second] = await Promise.all([reply(accept), reply(accept)]), later = await reply(accept), changed = await reply(accept, 'y')
  assert.equal(first.chunks[0], second.chunks[0])
  assert.equal(first.chunks[0], later.chunks[0])
  assert.notEqual(changed.headers.etag, first.headers.etag)
  assert.match(gunzipSync(changed.chunks[0]).toString(), /yyyy/u)
  // Only the last few bodies are kept.
  for (const text of ['a', 'b', 'c', 'd']) await reply(accept, text)
  assert.notEqual((await reply(accept)).chunks[0], first.chunks[0])
})
