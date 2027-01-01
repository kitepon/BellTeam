import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { createGeminiTab } from '../src/browser/gemini-tab.mjs'

const HOUR = 60 * 60 * 1000

async function setup(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-abandoned-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a' }]]); bots.refresh = async () => {}
  const clock = { ms: 0 }, listeners = new Set()
  let n = 0
  const driver = {
    onTargetEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    createTab: async url => ({ targetId: 't' + ++n, url, title: url }),
    closeTab: async targetId => { for (const fn of listeners) fn({ type: 'destroyed', targetId }) }, close: async () => {},
    cdpForTarget: async () => ({ send: async () => ({}), dispose() {} }),
    startScreencast: async () => {}, stopScreencast: async () => {},
  }
  const browser = createBrowserService({ root, bots, now: () => clock.ms, driverFactory: async () => driver, ...extra })
  await browser.initialize()
  t.after(() => browser.close())
  const open = () => browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: 'https://example.org/' })
  const handover = async () => { const { sessionId } = await open(); await browser.handoffToOwner({ botId: 'bot-a', sessionId, reason: 'login' }); return sessionId }
  const ids = () => browser.listSessions().map(s => s.sessionId)
  const subscribe = sessionId => {
    const handlers = {}
    browser.attachLiveSubscriber(sessionId, { send() {}, close() {}, on: (ev, fn) => { handlers[ev] = fn } })
    return handlers
  }
  return { browser, clock, open, handover, ids, subscribe }
}

test('ho-expire an unwatched handover is closed after 24 h without activity, not before', async t => {
  const e = await setup(t)
  const old = await e.handover()
  e.clock.ms = 23 * HOUR
  await e.open()
  assert.ok(e.ids().includes(old))
  e.clock.ms = 24 * HOUR
  await e.open()
  assert.ok(!e.ids().includes(old))
})

test('ho-watched a subscriber, or one that just left, keeps the handover', async t => {
  const e = await setup(t)
  const id = await e.handover()
  const handlers = e.subscribe(id)
  e.clock.ms = 30 * HOUR
  await e.open()
  assert.ok(e.ids().includes(id))
  handlers.close()
  await e.open()
  assert.ok(e.ids().includes(id))
})

test('ext-closed a closed chrome-ops transport drops its sessions and the next open reconnects', async t => {
  let connects = 0, drop
  const e = await setup(t, {
    driverFactory: null,
    externalClientFactory: async () => {
      connects++
      return { closed: new Promise(resolve => { drop = resolve }), openTab: async url => ({ tabId: connects, url }), close: async () => {} }
    },
  })
  const open = () => e.browser.openSession({ actorKind: 'owner', engine: 'external', url: 'https://example.org/' })
  await open()
  drop()
  await new Promise(r => setImmediate(r))
  assert.deepEqual(e.ids(), [])
  await open()
  assert.equal(connects, 2)
})

test('gt-tabless-slot an expired Gemini login handover still releases the seat slot', async t => {
  const e = await setup(t)
  let released = 0
  e.browser.releaseGeminiSlot = async () => { released++ }
  const tab = createGeminiTab({ browser: e.browser, developerAccessAllowed: true, now: () => e.clock.ms })
  await tab.acquire({ botId: 'bot-a' })
  await tab.requestOwnerLogin({ botId: 'bot-a' })
  e.clock.ms = 24 * HOUR
  await e.open() // the capacity check expires the handover and closes the tab
  await tab.reconcile()
  assert.equal(released, 1)
})

test('a notice for an older handover does not clear a newer one', async t => {
  const e = await setup(t)
  const id = await e.handover()
  const reason = () => e.browser.listSessions().find(s => s.sessionId === id).handoffReason
  await e.browser.completeHandoff(id, () => e.browser.handoffToOwner({ botId: 'bot-a', sessionId: id, reason: 'captcha' }))
  assert.equal(reason(), 'captcha')
  await e.browser.completeHandoff(id)
  assert.equal(reason(), null)
})
