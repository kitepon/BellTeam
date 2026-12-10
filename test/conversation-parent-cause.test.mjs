import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { createConversationPeer, conversationChannelError } from '../src/conversation-channel.mjs'

function parentFailure(error) {
  const endpoint = Object.assign(new EventEmitter(), { connected: true, send: (_, done) => done?.(), disconnect() { this.connected = false; this.emit('disconnect') } })
  const peer = createConversationPeer(endpoint, { side: 'parent', validateResult: () => {}, onControl: async () => {} })
  const lines = [], original = console.error
  console.error = line => lines.push(JSON.parse(line))
  try { peer.fail(error) } finally { console.error = original }
  return lines
}

test('the parent records its own closed cause once; a normal disconnect and free text stay silent or closed', () => {
  assert.deepEqual(parentFailure(conversationChannelError('CONVERSATION_STREAM_IDLE')),
    [{ code: 'CONVERSATION_PARENT_PEER_FAILED', failureCode: 'CONVERSATION_STREAM_IDLE', reason: 'known' }])
  assert.deepEqual(parentFailure(conversationChannelError('PRIVATE free text')),
    [{ code: 'CONVERSATION_PARENT_PEER_FAILED', failureCode: 'OTHER', reason: 'unlisted' }])
  assert.deepEqual(parentFailure(conversationChannelError('CONVERSATION_IPC_DISCONNECTED')), [])
  assert.deepEqual(parentFailure(undefined), [])
})
