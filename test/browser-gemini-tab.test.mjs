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

test('gt-owner-login-fail a handover with no Owner session lets the idle stop run again', async t => {
  const { browser } = await setup(t)
  let clock = 0
  const tab = createGeminiTab({ browser, developerAccessAllowed: true, reconcileMs: 1e9, idleMs: 1000, now: () => clock })
  const adopt = browser.adoptOwnerSession
  const a = await tab.acquire({ botId: 'bot-a' })
  browser.adoptOwnerSession = async () => { throw new Error('no session') }
  await assert.rejects(tab.requestOwnerLogin({ botId: 'bot-a' }), /no session/)
  clock = 2000; await tab.reconcile()
  assert.notEqual((await tab.acquire({ botId: 'bot-a' })).tabId, a.tabId)
  // A notice that fails after the session exists keeps the handoff.
  browser.adoptOwnerSession = async args => { await adopt(args); throw new Error('notice failed') }
  const b = await tab.acquire({ botId: 'bot-a' })
  await assert.rejects(tab.requestOwnerLogin({ botId: 'bot-a' }), /notice failed/)
  clock = 5000; await tab.reconcile()
  assert.equal((await tab.acquire({ botId: 'bot-a' })).tabId, b.tabId)
})

test('drv-late-fail a replaced connect attempt that fails leaves the newer driver in the table', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-late-fail-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a' }]])
  bots.refresh = async () => {}
  let made = 0, failFirst
  const browser = createBrowserService({ root, bots, driverFactory: async () => ++made === 1 ? new Promise((_, reject) => { failFirst = reject }) : fakeDriver() })
  await browser.initialize()
  t.after(() => browser.close())
  const old = browser.geminiProfileDriver('bot-a')
  old.catch(() => {})
  await new Promise(r => setImmediate(r))
  const released = browser.releaseGeminiSlot('bot-a')
  const newer = await browser.geminiProfileDriver('bot-a')
  failFirst(new Error('late'))
  await released
  await assert.rejects(old, /late/)
  assert.equal(await browser.geminiProfileDriver('bot-a'), newer)
  assert.equal(made, 2)
})

test('gt-unavailable outside developer environments every call is GEMINI_TAB_UNAVAILABLE', async t => {
  const { tab } = await setup(t, false)
  for (const call of [tab.acquire, tab.release, tab.requestOwnerLogin]) await assert.rejects(call({ botId: 'bot-a' }), { code: 'GEMINI_TAB_UNAVAILABLE' })
})

test('gt-seat-slot each Gemini seat gets its own sidecar slot, the login handoff stays in that slot, and release stops only that slot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-gemini-slot-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a' }], ['bot-b', { id: 'bot-b' }]])
  bots.refresh = async () => {}
  const made = [], released = []
  const browser = createBrowserService({ root, bots, driverFactory: async ({ profileSlot }) => { const d = fakeDriver(); d.release = async () => { released.push(profileSlot) }; made.push([profileSlot, d]); return d } })
  await browser.initialize()
  t.after(() => browser.close())
  const tab = createGeminiTab({ browser, developerAccessAllowed: true, reconcileMs: 1e9 })
  const a = await tab.acquire({ botId: 'bot-a' })
  await tab.acquire({ botId: 'bot-b' })
  assert.deepEqual(made.map(([slot]) => slot), ['gemini-bot-a', 'gemini-bot-b'])
  await tab.requestOwnerLogin({ botId: 'bot-a' })
  const [session] = browser.listSessions()
  assert.equal(session.profileSlot, 'gemini-bot-a')
  await browser.closeSession({ actorKind: 'owner', sessionId: session.sessionId })
  assert.deepEqual(released, [], 'closing the Owner login session must not stop the seat Chromium (a Gemini slot has no sessions of its own)')
  made[0][1].emit({ type: 'destroyed', targetId: a.tabId }) // Chromium reports the tab the Owner session closed
  assert.notEqual((await tab.acquire({ botId: 'bot-a' })).tabId, a.tabId)
  assert.equal(made.length, 2, 'the seat slot driver is reused, not rebuilt')
  await tab.release({ botId: 'bot-b' })
  assert.deepEqual(released, ['gemini-bot-b']) // gt-release-slot
})

test('gt-idle-release gt-idle-acquire a seat with no tab call for idleMs loses its tab and slot; a call or an Owner login keeps it; an acquire during the stop starts the slot again', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-gemini-idle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a' }], ['bot-b', { id: 'bot-b' }]])
  bots.refresh = async () => {}
  const made = [], released = []
  let gate = null
  const browser = createBrowserService({ root, bots, driverFactory: async ({ profileSlot }) => { const d = fakeDriver(); d.release = async () => { await gate; released.push(profileSlot) }; made.push(profileSlot); return d } })
  await browser.initialize()
  t.after(() => browser.close())
  let clock = 0
  const tab = createGeminiTab({ browser, developerAccessAllowed: true, reconcileMs: 1e9, idleMs: 1000, now: () => clock })
  const a = await tab.acquire({ botId: 'bot-a' })
  const b = await tab.acquire({ botId: 'bot-b' })
  await tab.requestOwnerLogin({ botId: 'bot-b' }) // the Owner is in bot-b's tab
  clock = 900; await a.cdp.send('Runtime.evaluate', { expression: '1' }) // a turn at 900 ms
  clock = 1500; await tab.reconcile()
  assert.deepEqual(released, [], 'not idle yet (a call at 900), and bot-b is with the Owner')
  clock = 2000; gate = new Promise(r => setTimeout(r, 30))
  const stopped = tab.reconcile() // bot-a idle for 1100 ms: stop starts and waits on the gate
  const back = await Promise.race([tab.acquire({ botId: 'bot-a' }).then(x => x, e => e), new Promise(r => setTimeout(() => r('waited'), 10))])
  assert.equal(back, 'waited', 'acquire waits for the stop in flight')
  await stopped
  const again = await tab.acquire({ botId: 'bot-a' })
  assert.deepEqual(released, ['gemini-bot-a'])
  assert.deepEqual(made, ['gemini-bot-a', 'gemini-bot-b', 'gemini-bot-a']) // the stopped slot starts again on the next acquire
  assert.notEqual(again.tabId, a.tabId)
  assert.ok(b.tabId)
})

test('gt-wedge-recover acquire never kills its own slot during reconcile, and a wedged slot (BROWSER_CDP_TIMEOUT) is released and retried once', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-gemini-wedge-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const alive = new Set(['bot-a'])
  const bots = new Map([['bot-a', { id: 'bot-a' }]])
  bots.refresh = async () => {}
  const made = [], released = []
  let wedgeNextCreate = false
  let alwaysWedge = false
  const cdpTimeout = () => Object.assign(new Error('Chromium did not answer Target.createTarget within 20s'), { code: 'BROWSER_CDP_TIMEOUT' })
  const browser = createBrowserService({
    root,
    bots,
    driverFactory: async ({ profileSlot }) => {
      const d = fakeDriver()
      let dead = false
      const origCreate = d.createTab
      d.createTab = async url => {
        if (dead) throw Object.assign(new Error('closed'), { code: 'BROWSER_CDP_CLOSED' })
        if (alwaysWedge || wedgeNextCreate) { wedgeNextCreate = false; throw cdpTimeout() }
        return origCreate(url)
      }
      d.release = async () => { dead = true; released.push(profileSlot) }
      made.push(profileSlot)
      return d
    },
  })
  await browser.initialize()
  t.after(() => browser.close())
  const tab = createGeminiTab({ browser, developerAccessAllowed: true, reconcileMs: 1e9, seatExists: id => id === 'gemini-web-models' || alive.has(id) })

  // Reserved gemini-web-models survives acquire + reconcile (regression for 2026-12-19 31s createTarget hang).
  const m1 = await tab.acquire({ botId: 'gemini-web-models' })
  await tab.reconcile()
  const m2 = await tab.acquire({ botId: 'gemini-web-models' })
  assert.equal(m2.tabId, m1.tabId)
  assert.deepEqual(released, [])

  // A wedged slot on createTab is released once and recreated on a fresh driver.
  wedgeNextCreate = true
  const recovered = await tab.acquire({ botId: 'bot-a' })
  assert.ok(recovered.tabId)
  assert.deepEqual(released, ['gemini-bot-a'])
  assert.equal(made.filter(s => s === 'gemini-bot-a').length, 2)

  // Bounded self-exit: if the fresh driver is also wedged, acquire fails without looping.
  await tab.release({ botId: 'bot-a' })
  alwaysWedge = true
  await assert.rejects(tab.acquire({ botId: 'bot-a' }), { code: 'BROWSER_CDP_TIMEOUT' })
})

async function forkSetup(t, { seat = () => true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-gemini-fork-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a' }]])
  bots.refresh = async () => {}
  const made = [], released = []
  const ctl = { wedgeCreate: 0 }
  const browser = createBrowserService({ root, bots, driverFactory: async ({ profileSlot }) => {
    const d = fakeDriver(), create = d.createTab
    d.createTab = async url => {
      if (ctl.wedgeCreate-- > 0) throw Object.assign(new Error('timeout'), { code: 'BROWSER_CDP_TIMEOUT' })
      return create(url)
    }
    d.release = async () => { released.push(profileSlot) }
    made.push(profileSlot)
    return d
  } })
  await browser.initialize()
  t.after(() => browser.close())
  let clock = 0
  const tab = createGeminiTab({ browser, developerAccessAllowed: true, reconcileMs: 1e9, idleMs: 1000, now: () => clock, seatExists: id => seat(id) })
  return { tab, made, released, ctl, tick: ms => { clock = ms } }
}

test('gt-fork-open acquireFork on a cold slot leaves the main tab alone; close is idempotent, and closing the last page frees the slot so the next acquire / acquireFork starts clean', async t => {
  const { tab, made, released } = await forkSetup(t)
  const f1 = await tab.acquireFork({ botId: 'bot-a', forkId: 'f1' })
  assert.deepEqual(made, ['gemini-bot-a'])
  await f1.close(); await f1.close()
  assert.deepEqual(released, ['gemini-bot-a'], 'last page closed: slot freed once, not wedged')
  const main = await tab.acquire({ botId: 'bot-a' })
  assert.deepEqual(made, ['gemini-bot-a', 'gemini-bot-a'])
  const f2 = await tab.acquireFork({ botId: 'bot-a' , forkId: 'f2' })
  assert.notEqual(f2.tabId, main.tabId)
  await f2.close()
  assert.deepEqual(released, ['gemini-bot-a'], 'a fork closing beside a live main tab never frees the slot')
  assert.equal((await tab.acquire({ botId: 'bot-a' })).tabId, main.tabId)
  await tab.release({ botId: 'bot-a' })
  const f3 = await tab.acquireFork({ botId: 'bot-a', forkId: 'f3' })
  assert.ok(f3.tabId)
  await f3.close()
})

test('gt-fork-wedge a wedged createTab frees the slot only with no live main tab, no handoff and no sibling fork', async t => {
  const { tab, released, ctl } = await forkSetup(t)
  const main = await tab.acquire({ botId: 'bot-a' })
  ctl.wedgeCreate = 1
  await assert.rejects(tab.acquireFork({ botId: 'bot-a', forkId: 'f1' }), { code: 'BROWSER_CDP_TIMEOUT' })
  assert.deepEqual(released, [], 'live main tab: no slot release')
  await tab.requestOwnerLogin({ botId: 'bot-a' })
  ctl.wedgeCreate = 1
  await assert.rejects(tab.acquireFork({ botId: 'bot-a', forkId: 'f1' }), { code: 'BROWSER_CDP_TIMEOUT' })
  assert.deepEqual(released, [], 'Owner handoff: no slot release')
  await tab.release({ botId: 'bot-a' })
  released.length = 0
  const f1 = await tab.acquireFork({ botId: 'bot-a', forkId: 'f1' })
  ctl.wedgeCreate = 1
  await assert.rejects(tab.acquireFork({ botId: 'bot-a', forkId: 'f2' }), { code: 'BROWSER_CDP_TIMEOUT' })
  assert.deepEqual(released, [], 'sibling fork: no slot release')
  await f1.close(); released.length = 0
  ctl.wedgeCreate = 1
  assert.ok((await tab.acquireFork({ botId: 'bot-a', forkId: 'f3' })).tabId, 'nothing depends on the slot: released once and retried')
  assert.deepEqual(released, ['gemini-bot-a'])
  assert.ok(main.tabId)
})

test('gt-fork-idle an active fork holds the idle stop and its CDP calls count as use; release and seat deletion close every fork', async t => {
  let alive = true
  const { tab, released, tick } = await forkSetup(t, { seat: () => alive })
  const main = await tab.acquire({ botId: 'bot-a' })
  const f1 = await tab.acquireFork({ botId: 'bot-a', forkId: 'f1' })
  tick(5000); await tab.reconcile()
  assert.deepEqual(released, [], 'fork open: idle stop held')
  await f1.close()
  tick(5000); await tab.reconcile()
  assert.deepEqual(released, ['gemini-bot-a'], 'no fork left: idle as before')
  tick(6000)
  const f2 = await tab.acquireFork({ botId: 'bot-a', forkId: 'f2' })
  const f3 = await tab.acquireFork({ botId: 'bot-a', forkId: 'f3' })
  alive = false; await tab.reconcile()
  assert.equal(released.length, 2, 'seat gone: forks closed and the slot freed')
  await f2.close(); await f3.close() // already closed: no-op
  assert.equal(released.length, 2)
  alive = true
  const f4 = await tab.acquireFork({ botId: 'bot-a', forkId: 'f4' })
  await f4.cdp.send('Runtime.evaluate', { expression: '1' })
  await tab.release({ botId: 'bot-a' })
  assert.equal(released.length, 3)
  assert.ok(main.tabId)
})
