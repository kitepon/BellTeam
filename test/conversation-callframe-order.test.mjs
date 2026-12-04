// Regression for the 2026-11-11 conversation child deaths (process.md "呼び出し封筒idの順序"): a receiver accepts an old sender's inverted call ids and still refuses replays.
import assert from 'node:assert/strict'
import test from 'node:test'
const settle = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms))


test('new child receiver accepts an old sender\'s inverted call ids and still refuses replays', { timeout: 20000 }, async () => {
  const { EventEmitter } = await import('node:events')
  const { createConversationPeer } = await import('../src/conversation-channel.mjs')
  const child = () => {
    const endpoint = new EventEmitter(), state = { failed: null }
    endpoint.connected = true; endpoint.send = (_frame, callback) => setImmediate(() => callback?.(null))
    endpoint.disconnect = () => { endpoint.connected = false; endpoint.emit('disconnect') }
    const write = process.stderr.write
    process.stderr.write = function (chunk, ...rest) { return String(chunk).includes('CONVERSATION_CHILD_EXIT_ORIGIN') ? true : write.call(this, chunk, ...rest) }
    createConversationPeer(endpoint, { side: 'child', validateResult: () => {},
      accept: () => { throw Object.assign(new Error('NOT_HERE'), { code: 'NOT_HERE', outcome: 'not_accepted', status: 409 }) },
      onDisconnect: error => { state.failed = error.code } })
    let seq = 0
    const call = id => endpoint.emit('message', { type: 'control', operation: id, seq: seq++,
      capability: { type: 'call', kind: 'event', method: 'changed', context: null, source: null, stream: null, params: {} } })
    return { call, state, restore: () => { process.stderr.write = write } }
  }
  const run = async ids => { const h = child(); for (const id of ids) h.call(id); await settle(50); h.restore(); return h.state.failed }
  assert.equal(await run([3, 1, 7, 5, 9]), null, 'inverted ids from an old sender keep the channel')
  assert.equal(await run([3, 1, 3]), 'CONVERSATION_IPC_INVALID', 'a replayed id fails')
  assert.equal(await run([1, 4]), 'CONVERSATION_IPC_INVALID', 'the peer\'s own parity fails')
  assert.equal(await run([5001, 1]), 'CONVERSATION_IPC_INVALID', 'an id below the window fails')
})
