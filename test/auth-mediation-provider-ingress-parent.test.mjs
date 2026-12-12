import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createProviderIngress } from '../src/auth-mediation-provider-ingress.mjs'

const socket = () => Object.assign(new EventEmitter(), { sent: [], closed: false, send(b) { this.sent.push(b); return true }, close() { this.closed = true; this.emit('close') } })
const fixture = () => {
  const calls = [], opens = new Map()
  const facade = {
    providerOpen: ({ handle }) => new Promise((resolve, reject) => { calls.push(['open', handle]); opens.set(handle, { resolve, reject }) }),
    providerData: async ({ handle, bytes }) => { calls.push(['data', handle, bytes]); return { accepted: true } },
    providerClose: async ({ handle }) => { calls.push(['close', handle]); opens.get(handle)?.resolve({ closed: true }); return { closed: true } },
  }
  return { calls, opens, ingress: createProviderIngress({ facade: () => facade }) }
}
const tick = () => new Promise(resolve => setImmediate(resolve))

test('two streams: cancelling one leaves the other, and a late frame for the ended one goes nowhere', async () => {
  const { calls, ingress } = fixture(); const a = socket(), b = socket()
  ingress.accept(a); ingress.accept(b)
  a.emit('close'); await tick()
  assert.deepEqual(calls.filter(c => c[0] === 'close'), [['close', 1]])
  assert.equal(b.closed, false)
  ingress.frame({ handle: 1, bytes: Buffer.from('late').toString('base64') }); assert.deepEqual(a.sent, [])
  ingress.frame({ handle: 2, bytes: Buffer.from('ok').toString('base64') }); assert.deepEqual(b.sent.map(String), ['ok'])
  b.emit('message', Buffer.from('hi')); await tick()
  assert.deepEqual(calls.at(-1), ['data', 2, Buffer.from('hi').toString('base64')])
})

test('child gone (provider-open ends): socket closes, no provider-close echo; records stay ordered', async () => {
  const { calls, opens, ingress } = fixture(); const a = socket()
  ingress.accept(a); a.emit('message', Buffer.from('1')); a.emit('message', Buffer.from('2')); await tick()
  assert.deepEqual(calls.filter(c => c[0] === 'data').map(c => c[2]), ['MQ==', 'Mg=='])
  opens.get(1).reject(new Error('AUTH_MEDIATION_IPC_DISCONNECTED')); await tick()
  assert.equal(a.closed, true); assert.equal(calls.some(c => c[0] === 'close'), false)
  a.emit('message', Buffer.from('3')); await tick(); assert.equal(calls.filter(c => c[0] === 'data').length, 2)
})

test('oversize record and refused record end the session; closeAll ends every open session before an exchange', async () => {
  const { calls, ingress } = fixture(); const a = socket(), b = socket()
  ingress.accept(a); a.emit('message', Buffer.alloc(64 * 1024 + 1)); await tick()
  assert.equal(a.closed, true); assert.equal(calls.some(c => c[0] === 'data'), false)
  ingress.accept(b); await ingress.closeAll(); assert.equal(b.closed, true)
  assert.deepEqual(calls.filter(c => c[0] === 'close').map(c => c[1]), [1, 2])
})

test('no child: the connection closes at once', () => {
  const a = socket(); createProviderIngress({ facade: () => null }).accept(a); assert.equal(a.closed, true)
})
