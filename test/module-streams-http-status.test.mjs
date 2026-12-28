import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { createConversationPeer } from '../src/conversation-channel.mjs'
import { createConversationStreams, conversationStreamError } from '../src/module-streams.mjs'
import { respondHttpError } from '../src/http-errors.mjs'

// bug-2164f3a330d9: a pending GET that loses the conversation child must be a typed 503, not SERVER_HTTP_500.
async function pendingGetLosesChild(cut) {
  const endpoint = Object.assign(new EventEmitter(), { connected: true, send: (_, done) => done?.(), disconnect() { this.connected = false; this.emit('disconnect') } })
  const peer = createConversationPeer(endpoint, { side: 'parent', validateResult: () => {}, onControl: async () => {} })
  const pending = peer.call('root', 'history.page', {})
  endpoint.disconnect()
  const error = await pending.then(() => assert.fail('resolved'), error => error)
  const filed = [], response = { destroyed: cut, status: null, body: '', setHeader() {}, writeHead(status) { this.status = status }, end(body) { this.body = String(body ?? '') } }
  await respondHttpError({ method: 'GET', url: '/api/rooms', headers: {}, socket: { destroyed: cut } }, response, error, { record: async row => { filed.push(row.code) } })
  return { error, filed, response }
}

test('child disconnect: a live client gets 503 and one SERVER_HTTP_503', async () => {
  const { error, filed, response } = await pendingGetLosesChild(false)
  assert.equal(error.code, 'CONVERSATION_IPC_DISCONNECTED')
  assert.equal(response.status, 503)
  assert.match(response.body, /CONVERSATION_IPC_DISCONNECTED/u)
  assert.deepEqual(filed, ['SERVER_HTTP_503'])
})

test('child disconnect: a client already cut by the Body stop files nothing', async () => {
  assert.deepEqual((await pendingGetLosesChild(true)).filed, [])
})

test('a rejected stream stays not_accepted', async () => {
  const endpoint = Object.assign(new EventEmitter(), { connected: true, send: (_, done) => done?.() })
  const streams = createConversationStreams(endpoint, { onStream: () => {}, onFailure: () => {} })
  const written = streams.write([Buffer.from('x')], { lane: 'history', operation: 1 })
  await new Promise(setImmediate)
  endpoint.emit('message', { type: 'rejected', stream: 1 })
  const error = await written.then(() => assert.fail('resolved'), error => error)
  streams.close()
  assert.deepEqual([error.code, error.outcome, error.status], ['CONVERSATION_STREAM_BUSY', 'not_accepted', 503])
})

test('a JSON fault closes the channel with a named parent line', () => {
  const endpoint = Object.assign(new EventEmitter(), { connected: true, send: (_, done) => done?.(), disconnect() {} })
  const peer = createConversationPeer(endpoint, { side: 'parent', validateResult: () => {}, onControl: async () => {} })
  const lines = [], original = console.error
  console.error = line => lines.push(JSON.parse(line))
  try { peer.fail(conversationStreamError('CONVERSATION_JSON_INVALID')) } finally { console.error = original }
  assert.deepEqual(lines, [{ code: 'CONVERSATION_PARENT_PEER_FAILED', failureCode: 'CONVERSATION_JSON_INVALID', reason: 'known' }])
})
