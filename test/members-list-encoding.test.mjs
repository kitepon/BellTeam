import test from 'node:test'
import assert from 'node:assert/strict'
import { gunzipSync } from 'node:zlib'
import { sendList } from '../src/members/profiles-http.mjs'

const reply = headers => {
  const out = { chunks: [] }
  const response = { writeHead: (status, h) => Object.assign(out, { status, headers: h }), end: chunk => { if (chunk) out.chunks.push(chunk) } }
  sendList({ headers }, response, { bots: [{ id: 'a', profileText: 'x'.repeat(1000) }] })
  return out
}

test('the Bot list is gzip-encoded on request and answers 304 for an unchanged body', () => {
  const plain = reply({})
  assert.equal(plain.status, 200)
  assert.equal(plain.headers['content-encoding'], undefined)
  const zipped = reply({ 'accept-encoding': 'gzip, br' })
  assert.equal(zipped.headers['content-encoding'], 'gzip')
  assert.deepEqual(JSON.parse(gunzipSync(zipped.chunks[0])), JSON.parse(plain.chunks[0]))
  assert.ok(zipped.chunks[0].length < plain.chunks[0].length / 5)
  assert.equal(reply({ 'if-none-match': plain.headers.etag }).status, 304)
})
