import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'

test('live WS: a client ping is answered with pong and counts as session activity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-heartbeat-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const driver = {
    onTargetEvent: () => () => {}, createTab: async url => ({ targetId: 't1', url, title: url }),
    closeTab: async () => {}, close: async () => {}, startScreencast: async () => {}, stopScreencast: async () => {},
  }
  const bots = new Map(); bots.refresh = async () => {}
  const browser = createBrowserService({ root, bots, driverFactory: async () => driver })
  await browser.initialize()
  t.after(() => browser.close())
  const { sessionId } = await browser.openSession({ actorKind: 'owner', url: 'https://example.org/' })
  const handlers = {}
  const sub = { got: [], send(m) { this.got.push(m) }, close() {}, on(ev, fn) { handlers[ev] = fn } }
  browser.attachLiveSubscriber(sessionId, sub)
  const before = Date.parse(browser.listSessions()[0].lastActiveAt)
  await new Promise(r => setTimeout(r, 15))
  handlers.message(JSON.stringify({ type: 'ping' }))
  await new Promise(r => setTimeout(r, 15))
  assert.equal(sub.got.filter(m => m.type === 'pong').length, 1)
  assert.equal(sub.got.some(m => m.type === 'error'), false)
  assert.ok(Date.parse(browser.listSessions()[0].lastActiveAt) > before)
})
