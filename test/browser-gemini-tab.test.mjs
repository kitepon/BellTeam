import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBrowserService } from '../src/browser/engine.mjs'
import { createGeminiTab, GEMINI_URL } from '../src/browser/gemini-tab.mjs'

function fakeDriver() {
  const listeners = new Set(), closed = [], dead = new Set()
  let n = 0
  return {
    closed, dead,
    emit: e => { for (const l of listeners) l(e) },
    onTargetEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    createTab: async url => ({ targetId: 'tab' + ++n, url, title: url }),
    cdpForTarget: async targetId => ({
      send: async method => { if (dead.has(targetId)) throw new Error('gone'); return { method } },
      onEvent: () => () => {}, dispose() {},
    }),
    startScreencast: async () => {}, closeTab: async id => { closed.push(id) }, close: async () => {}, stopScreencast: async () => {},
  }
}

async function setup(t, developerAccessAllowed = true) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-gemini-tab-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a' }]])
  bots.refresh = async () => {}
  const driver = fakeDriver(), opened = [], handoffs = []
  const browser = createBrowserService({ root, bots, driverFactory: async () => driver, onSessionOpened: p => opened.push(p), onHandoff: p => { handoffs.push(p) } })
  await browser.initialize()
  t.after(() => browser.close())
  return { driver, browser, opened, handoffs, tab: createGeminiTab({ browser, developerAccessAllowed }) }
}

test('gt-acquire acquire is idempotent per bot, recreates a dead tab, and never enters the Bot-facing session table', async t => {
  const { tab, browser, driver } = await setup(t)
  const a = await tab.acquire({ botId: 'bot-a' })
  assert.equal((await tab.acquire({ botId: 'bot-a' })).tabId, a.tabId)
  assert.equal(browser.listSessions().length, 0)
  await assert.rejects(browser.snapshot({ actorKind: 'bot', botId: 'bot-a', sessionId: a.tabId }))
  driver.dead.add(a.tabId)
  assert.notEqual((await tab.acquire({ botId: 'bot-a' })).tabId, a.tabId)
})

test('gt-target-destroyed a destroyed target drops the table entry; release closes the tab', async t => {
  const { tab, driver } = await setup(t)
  const a = await tab.acquire({ botId: 'bot-a' })
  driver.emit({ type: 'destroyed', targetId: a.tabId })
  const b = await tab.acquire({ botId: 'bot-a' })
  assert.notEqual(b.tabId, a.tabId)
  await tab.release({ botId: 'bot-a' })
  assert.deepEqual(driver.closed, [b.tabId])
})

test('gt-owner-login requestOwnerLogin publishes an owner session (ownerBotId null) once; Bots cannot use it', async t => {
  const { tab, browser, opened } = await setup(t)
  await assert.rejects(tab.requestOwnerLogin({ botId: 'bot-a' }), { code: 'GEMINI_TAB_GONE' })
  await tab.acquire({ botId: 'bot-a' })
  await tab.requestOwnerLogin({ botId: 'bot-a' })
  await tab.requestOwnerLogin({ botId: 'bot-a' })
  assert.equal(opened.length, 1)
  assert.equal(opened[0].ownerBotId, null)
  assert.equal(opened[0].currentUrl, GEMINI_URL)
  assert.equal(browser.listSessions().length, 1)
  await assert.rejects(browser.snapshot({ actorKind: 'bot', botId: 'bot-a', sessionId: opened[0].sessionId }))
})

test('every login expiry re-raises the handoff: first and repeat for the same tab update the reason, broadcast state and notify the Owner', async t => {
  const { tab, browser, opened, handoffs } = await setup(t)
  await tab.acquire({ botId: 'bot-a' })
  await tab.requestOwnerLogin({ botId: 'bot-a', reason: 'first expiry' })
  const sessionId = opened[0].sessionId
  assert.deepEqual(handoffs.map(h => [h.sessionId, h.botId, h.reason]), [[sessionId, 'bot-a', 'first expiry']])
  const states = []
  browser.attachLiveSubscriber(sessionId, { send: m => { if (m.type === 'state') states.push(m) }, on: () => {}, close: () => {} })
  states.length = 0
  await browser.completeHandoff(sessionId) // the Owner logged in; the reason is cleared
  assert.equal(states.at(-1).handoffReason, null)
  await tab.requestOwnerLogin({ botId: 'bot-a', reason: 'second expiry' })
  assert.equal(opened.length, 1)
  assert.equal(browser.listSessions().length, 1)
  assert.equal(states.at(-1).handoffReason, 'second expiry')
  assert.deepEqual(handoffs.map(h => [h.sessionId, h.reason]), [[sessionId, 'first expiry'], [sessionId, 'second expiry']])
})

test('gt-unavailable outside developer environments every call is GEMINI_TAB_UNAVAILABLE', async t => {
  const { tab } = await setup(t, false)
  for (const call of [tab.acquire, tab.release, tab.requestOwnerLogin]) await assert.rejects(call({ botId: 'bot-a' }), { code: 'GEMINI_TAB_UNAVAILABLE' })
})
