import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { createConversationStreams } from '../src/module-streams.mjs'

// bug-332bfe76b23b: a reserved-lane write waiting for a free slot must not let a later write open its stream first;
// the receiver requires strictly ascending stream ids on open frames (a violation closes the whole channel).
const hop = (count, run) => count === 0 ? run() : queueMicrotask(() => hop(count - 1, run))

async function openIds(hops) {
  const sent = []
  const endpoint = Object.assign(new EventEmitter(), { connected: true, send: (frame, done) => { sent.push(frame); done?.() } })
  const streams = createConversationStreams(endpoint, { onStream: async () => {}, onControl: () => {}, onFailure: () => {} })
  const empty = async function* () {}
  const settled = []
  const write = operation => settled.push(streams.write(empty(), { lane: 'callback', operation, length: null }).catch(() => {}))
  for (let operation = 1; operation <= 8; operation++) write(operation)
  await new Promise(resolve => setImmediate(resolve))
  write(9)
  await new Promise(resolve => setImmediate(resolve))
  endpoint.emit('message', { type: 'closed', stream: 1 })
  hop(hops, () => write(10))
  await new Promise(resolve => setImmediate(resolve))
  endpoint.emit('message', { type: 'closed', stream: 2 }) // the next free slot goes to the remaining waiter
  await new Promise(resolve => setImmediate(resolve))
  const ids = sent.filter(frame => frame.type === 'open').map(frame => frame.stream)
  streams.close()
  await Promise.allSettled(settled)
  return ids
}

test('open frames leave in ascending stream id order whatever the slot wake timing', async () => {
  for (let hops = 0; hops < 8; hops++) {
    const ids = await openIds(hops)
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'hops=' + hops + ' ids=' + ids)
  }
})
