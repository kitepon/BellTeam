import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCdpSidecarDriver } from '../src/browser/drivers.mjs'
import { createBrowserService } from '../src/browser/engine.mjs'
import { createGeminiTab } from '../src/browser/gemini-tab.mjs'
import { acceptWebSocketUpgrade } from '../src/browser/ws-protocol.mjs'

// Tab leak (BugHub BellTeam::7681ba251d63): tabs left in the sidecar Chromium by a previous Body process, by a deleted seat, or by a dropped table entry.

async function fakeSidecar(t, pages) {
  const log = []
  const server = createServer((req, res) => { req.resume(); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ wsEndpoint: 'ws://sidecar/v1/cdp/x' })) }) })
  server.on('upgrade', (req, socket, head) => {
    const conn = acceptWebSocketUpgrade(req, socket, head)
    conn.on('message', raw => {
      const msg = JSON.parse(raw); log.push(msg)
      const result = msg.method === 'Target.getTargets' ? { targetInfos: [...pages, { targetId: 'bg', type: 'service_worker' }] }
        : msg.method === 'Target.createBrowserContext' ? { browserContextId: 'ctx1' } : msg.method === 'Target.createTarget' ? { targetId: 'iso1' } : msg.method === 'Target.attachToTarget' ? { sessionId: 'S-' + msg.params.targetId } : {}
      conn.send({ id: msg.id, result })
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  return { log, driver: () => createCdpSidecarDriver({ sidecarEndpoint: 'http://127.0.0.1:' + server.address().port, profileSlot: 'owner' }) }
}
const closed = log => log.filter(m => m.method === 'Target.closeTarget').map(m => m.params.targetId)

test('sweepTabs closes every page outside keep and leaves other target types alone', async t => {
  const sc = await fakeSidecar(t, [{ targetId: 'a', type: 'page' }, { targetId: 'b', type: 'page' }, { targetId: 'c', type: 'page' }])
  const driver = await sc.driver(); t.after(() => driver.close())
  assert.equal(await driver.sweepTabs(['b']), 2)
  assert.deepEqual(closed(sc.log), ['a', 'c'])
})

test('drv-sweep-last-window sweepTabs keeps one blank page when every page is an orphan (Chromium exits with its last window)', async t => {
  const sc = await fakeSidecar(t, [{ targetId: 'a', type: 'page' }, { targetId: 'b', type: 'page' }])
  const driver = await sc.driver(); t.after(() => driver.close())
  assert.equal(await driver.sweepTabs([]), 1)
  assert.deepEqual(closed(sc.log), ['a'])
  assert.equal(sc.log.find(m => m.method === 'Page.navigate')?.params.url, 'about:blank')
})

function fakeDriver() {
  const closedIds = [], dead = new Set(); let n = 0
  return { closedIds, dead, sweeps: [], onTargetEvent: () => () => {}, createTab: async url => ({ targetId: 'tab' + ++n, url, title: url }),
    cdpForTarget: async id => ({ send: async () => { if (dead.has(id)) throw new Error('timeout'); return {} }, onEvent: () => () => {}, dispose() {} }),
    closeTab: async id => { closedIds.push(id) }, close: async () => {}, startScreencast: async () => {}, stopScreencast: async () => {},
    sweepTabs(keep) { this.sweeps.push(keep); return Promise.resolve(0) } }
}
async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-tab-leak-')); t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a' }]]); bots.refresh = async () => {}
  const driver = fakeDriver()
  const browser = createBrowserService({ root, bots, driverFactory: async () => driver }); await browser.initialize(); t.after(() => browser.close())
  return { driver, browser, tab: createGeminiTab({ browser, developerAccessAllowed: true, ...options }) }
}

test('drv-sweep a new driver is swept once before use, keeping only tabs of live sessions', async t => {
  const { driver, browser } = await setup(t)
  const { activeTargetId } = await browser.openSession({ actorKind: 'owner', profileMode: 'owner', url: 'https://example.org/' })
  await browser.ownerProfileDriver() // same cached driver: no second sweep
  assert.deepEqual(driver.sweeps, [[]]) // swept at creation, before the session existed
  assert.ok(activeTargetId)
})

test('gt-dead-recreate acquire closes the tab it drops when the liveness probe fails, instead of leaking it', async t => {
  const { tab, driver } = await setup(t)
  const a = await tab.acquire({ botId: 'bot-a' })
  driver.dead.add(a.tabId)
  const b = await tab.acquire({ botId: 'bot-a' })
  assert.notEqual(b.tabId, a.tabId)
  assert.deepEqual(driver.closedIds, [a.tabId])
})

test('gt-seat-gone a seat that no longer exists loses its tab on the next acquire and on the periodic reconcile', async t => {
  const alive = new Set(['bot-a', 'bot-b'])
  const { tab, driver } = await setup(t, { seatExists: id => alive.has(id), reconcileMs: 20 })
  const a = await tab.acquire({ botId: 'bot-a' })
  const b = await tab.acquire({ botId: 'bot-b' })
  alive.delete('bot-a')
  await new Promise(r => setTimeout(r, 80)) // the timer, no acquire
  assert.deepEqual(driver.closedIds, [a.tabId])
  alive.delete('bot-b')
  await tab.reconcile()
  assert.deepEqual(driver.closedIds, [a.tabId, b.tabId])
})

test('drv-create-fail: a driver that fails to start is dropped from the table, so the next call builds a new one', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-drv-fail-')); t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map([['bot-a', { id: 'bot-a' }]]); bots.refresh = async () => {}
  let calls = 0
  const browser = createBrowserService({ root, bots, driverFactory: async () => { if (++calls === 1) throw new Error('sidecar down'); return fakeDriver() } })
  await browser.initialize(); t.after(() => browser.close())
  await assert.rejects(browser.openSession({ actorKind: 'owner', profileMode: 'owner', url: 'https://example.org/' }))
  assert.ok((await browser.openSession({ actorKind: 'owner', profileMode: 'owner', url: 'https://example.org/' })).activeTargetId)
  assert.equal(calls, 2)
})

test('ux-isolated-tab: an audit tab lives in its own browser context, which is disposed with the tab', async t => {
  const sc = await fakeSidecar(t, [])
  const driver = await sc.driver(); t.after(() => driver.close())
  assert.deepEqual(await driver.createIsolatedTab(), { targetId: 'iso1' })
  assert.deepEqual(sc.log.find(m => m.method === 'Target.createTarget').params, { url: 'about:blank', browserContextId: 'ctx1' })
  await driver.closeTab('iso1')
  assert.equal(sc.log.find(m => m.method === 'Target.disposeBrowserContext')?.params.browserContextId, 'ctx1')
})

test('lp-foreground-driver: bringToFront sends Page.bringToFront to that tab only', async t => {
  const sc = await fakeSidecar(t, [{ targetId: 'a', type: 'page' }])
  const driver = await sc.driver(); t.after(() => driver.close())
  await driver.bringToFront('a')
  const sent = sc.log.filter(m => m.method === 'Page.bringToFront')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].sessionId, 'S-a')
})
