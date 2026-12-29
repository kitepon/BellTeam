import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCdpSidecarDriver } from '../src/browser/drivers.mjs'
import { createBrowserService } from '../src/browser/engine.mjs'
import { acceptWebSocketUpgrade } from '../src/browser/ws-protocol.mjs'

const until = async fn => { for (let i = 0; i < 100 && !fn(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(fn(), 'condition not reached') }
const subscriber = () => { const handlers = {}; return { got: [], handlers, send(m) { this.got.push(m) }, close() {}, on(ev, fn) { handlers[ev] = fn } } }

async function open(t) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-input-order-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls = []
  let holding = false, emit
  const held = []
  const driver = {
    onTargetEvent: fn => { emit = fn; return () => {} },
    createTab: async url => ({ targetId: 't1', url, title: url }),
    closeTab: async () => {}, close: async () => {},
    startScreencast: async () => {}, stopScreencast: async () => {},
    bringToFront: id => holding && id === 't1' ? new Promise(resolve => held.push(resolve)) : Promise.resolve(),
    dispatchLiveInput: (id, msg) => { calls.push(`${id} ${msg.action ?? msg.type}`); return new Promise(() => {}) }, // the page never answers: the next input must not wait for it
  }
  const bots = new Map(); bots.refresh = async () => {}
  const browser = createBrowserService({ root, bots, driverFactory: async () => driver })
  await browser.initialize()
  t.after(() => browser.close())
  const { sessionId } = await browser.openSession({ actorKind: 'owner', url: 'https://example.org/' })
  const attach = () => { const s = subscriber(); browser.attachLiveSubscriber(sessionId, s); return s }
  return { calls, attach, hold: () => { holding = true }, raise: () => { for (const resolve of held.splice(0)) resolve() },
    popup: () => emit({ type: 'created', targetInfo: { targetId: 't2', openerId: 't1', url: 'https://example.org/login', type: 'page' } }) }
}

test('a press and a release sent in the same tick reach the page in that order, as do later inputs', async t => {
  const e = await open(t)
  const s = e.attach()
  e.hold()
  for (const msg of [{ type: 'mouse', action: 'mousePressed' }, { type: 'mouse', action: 'mouseReleased' }, { type: 'wheel' }, { type: 'key', key: 'Enter' }]) s.handlers.message(JSON.stringify(msg))
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(e.calls, []) // the press is still bringing the tab to front
  e.raise()
  await until(() => e.calls.length === 4)
  assert.deepEqual(e.calls, ['t1 mousePressed', 't1 mouseReleased', 't1 wheel', 't1 key'])
})

test('input stays with the tab it was made on, and another tab does not wait for it', async t => {
  const e = await open(t)
  const s = e.attach()
  const send = msg => s.handlers.message(JSON.stringify(msg))
  e.hold()
  send({ type: 'mouse', action: 'mousePressed' })
  send({ type: 'mouse', action: 'mouseReleased' })
  e.popup() // the new tab becomes active while the first one is still being brought to front
  send({ type: 'wheel' })
  await until(() => e.calls.length === 1)
  assert.deepEqual(e.calls, ['t2 wheel'])
  e.raise()
  await until(() => e.calls.length === 3)
  assert.deepEqual(e.calls, ['t2 wheel', 't1 mousePressed', 't1 mouseReleased'])
})

test('a second viewer joining sends the first one nothing: a state message would clear its static picture', async t => {
  const e = await open(t)
  const first = e.attach()
  const before = first.got.length
  const second = e.attach()
  assert.equal(first.got.length, before)
  assert.equal(second.got.filter(m => m.type === 'state').length, 1)
})

test('driver: concurrent inputs on an unattached tab attach once, keep their order, and key down/up stay together', async t => {
  const log = []
  const held = []
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => res.end(JSON.stringify({ wsEndpoint: 'ws://sidecar/v1/cdp/x' })))
  })
  server.on('upgrade', (req, socket, head) => {
    const conn = acceptWebSocketUpgrade(req, socket, head)
    conn.on('message', raw => {
      const msg = JSON.parse(raw)
      log.push(msg)
      const reply = () => conn.send({ id: msg.id, result: msg.method === 'Target.attachToTarget' ? { sessionId: 'S1' } : {} })
      if (msg.method === 'Input.dispatchKeyEvent') held.push(reply) // unanswered until the test says so
      else reply()
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections(); server.close() })
  const driver = await createCdpSidecarDriver({ sidecarEndpoint: `http://127.0.0.1:${server.address().port}`, profileSlot: 'shared' })
  t.after(() => driver.close())
  const sent = Promise.all([driver.dispatchLiveInput('T1', { type: 'key', key: 'Enter' }), driver.dispatchLiveInput('T1', { type: 'wheel' })])
  await until(() => log.some(m => m.params?.type === 'mouseWheel'))
  assert.equal(log.filter(m => m.method === 'Target.attachToTarget').length, 1)
  assert.deepEqual(log.filter(m => m.method.startsWith('Input.')).map(m => m.params.type), ['keyDown', 'keyUp', 'mouseWheel'])
  for (const reply of held) reply()
  await sent
})
