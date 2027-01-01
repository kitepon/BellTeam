// browser-gemini-tab: one dedicated tab per Gemini seat, each seat in its own sidecar slot (Xvfb + Chromium `gemini-<botId>`), driven by gemini-web through a tab-scoped CDP handle.
// Tabs live only in this table, never in the engine's session map, so browser_navigate/snapshot/... answer BROWSER_SESSION_NOT_FOUND for them.
import { createRunner } from '../diagrams/runner.mjs'
import machine from './gemini-tab.machine.json' with { type: 'json' }
import { browserError } from './settings.mjs'

export const GEMINI_URL = 'https://gemini.google.com/app'

export function createGeminiTab({ browser, developerAccessAllowed, seatExists = () => true, reconcileMs = 60_000, idleMs = 600_000, now = () => Date.now() }) {
  const tabs = new Map() // botId -> { targetId, driver, cdp, unwatch }
  const lastUsed = new Map() // botId -> ms of the last acquire or CDP call through the tab handle
  const forkTabs = new Map() // botId -> Set<{ forkId, targetId, driver, raw, unwatch, closed, close }>: ephemeral extra pages in the seat's slot, never in `tabs`
  const stopping = new Map() // botId -> Promise: a stop in flight; acquire waits for it, then starts the slot again

  const slotFree = botId => browser.releaseGeminiSlot?.(botId)?.catch?.(() => {})
  // Where a seat is (tab, Owner login, stop in flight) is gemini-tab.machine.json; the maps hold what its actions work on.
  const runners = new Map() // botId -> runner
  const seat = botId => {
    if (!runners.has(botId)) runners.set(botId, createRunner(machine, {
      guards: { noForks: () => !forkCount(botId) }, // GF-01: a seat with an open fork page never idles out
      actions: {
        // Tab closed first, then the seat's Xvfb + Chromium stop; the profile dir stays on disk, so the Google login survives and the next acquire starts the slot again.
        stopSeat: () => track(botId, async () => { await closeForks(botId); await discard(botId); await slotFree(botId); lastUsed.delete(botId) }),
        freeAfterFork: ({ driver, targetId }) => track(botId, async () => { await driver.closeTab(targetId).catch(() => {}); await slotFree(botId); lastUsed.delete(botId) }),
      },
    }))
    return runners.get(botId)
  }
  const track = (botId, work) => {
    stopping.set(botId, work().finally(() => { stopping.delete(botId); seat(botId).send({ type: 'STOPPED' }) }))
  }
  const forget = botId => {
    const tab = tabs.get(botId)
    if (!tab) return
    tabs.delete(botId)
    tab.unwatch?.(); tab.cdp.dispose()
    seat(botId).send({ type: 'TAB_LOST' })
  }
  // Closes the tab before the table entry goes: dropping the entry alone leaves the page open in Chromium (the leak behind BROWSER_CDP_TIMEOUT).
  const discard = async botId => {
    const tab = tabs.get(botId)
    if (!tab) return
    forget(botId)
    await tab.driver.closeTab(tab.targetId).catch(() => {})
  }
  const forkCount = botId => forkTabs.get(botId)?.size ?? 0
  const closeForks = botId => Promise.all([...(forkTabs.get(botId) ?? [])].map(entry => entry.shut(true)))
  // Seats deleted while their tab was open: nothing calls release for them.
  const stop = async botId => {
    seat(botId).send({ type: 'STOP' })
    await stopping.get(botId)
  }
  const isCdpWedge = err => {
    const wedge = err?.code === 'BROWSER_CDP_TIMEOUT' || err?.code === 'BROWSER_CDP_CLOSED'
    if (wedge) browser.runtimeHint?.()
    return wedge
  }
  // Seats deleted while their tab was open, and seats with no turn for idleMs (never while the Owner is handling a login in that tab, and never the id being acquired right now).
  // A deleted seat loses main tab and forks alike.
  const reconcile = async (skipBotId = null) => {
    for (const botId of new Set([...tabs.keys(), ...forkTabs.keys(), ...lastUsed.keys()])) { // lastUsed: a slot whose tab is gone still runs
      if (botId === skipBotId) continue
      if (!seatExists(botId)) await stop(botId)
      else if (now() - (lastUsed.get(botId) ?? 0) >= idleMs) {
        seat(botId).send({ type: 'IDLE' })
        await stopping.get(botId)
      }
    }
  }
  let timer = null
  const check = botId => {
    if (developerAccessAllowed !== true) throw browserError('GEMINI_TAB_UNAVAILABLE', 403, 'Gemini Web seat tabs are available only in developer environments')
    if (typeof botId !== 'string' || !botId) throw browserError('GEMINI_TAB_BAD_REQUEST', 400, 'botId is required')
  }

  return {
    async acquire({ botId }) {
      check(botId)
      await stopping.get(botId)
      lastUsed.set(botId, now())
      seat(botId).send({ type: 'ACQUIRE_STARTED' })
      timer ??= setInterval(() => { void reconcile().catch(() => {}) }, reconcileMs).unref()
      await reconcile(botId)
      const openFresh = async () => {
        const drv = await browser.geminiProfileDriver(botId)
        const created = await drv.createTab(GEMINI_URL)
        const raw = await drv.cdpForTarget(created.targetId)
        return { driver: drv, created, raw }
      }
      const recoverAndOpen = async () => {
        forget(botId)
        await slotFree(botId)
        return openFresh()
      }
      let driver
      try {
        driver = await browser.geminiProfileDriver(botId)
      } catch (err) {
        if (!isCdpWedge(err)) throw err
        driver = null
      }
      let tab = tabs.get(botId)
      if (tab && driver && tab.driver !== driver) { await discard(botId); tab = null } // the sidecar connection was replaced
      let opened = null
      if (tab && driver) {
        // A tab Chromium or the Owner closed is recreated here; a wedged/closed CDP link releases the slot at once instead of waiting another 20 s on closeTab.
        let probeErr = null
        const alive = await tab.cdp.send('Runtime.evaluate', { expression: '1' }).then(() => true, err => { probeErr = err; return false })
        if (alive) return { tabId: tab.targetId, cdp: tab.cdp }
        if (isCdpWedge(probeErr)) opened = await recoverAndOpen()
        else await discard(botId)
      } else if (!driver) {
        opened = await recoverAndOpen()
      }
      if (!opened) {
        try {
          const created = await driver.createTab(GEMINI_URL)
          const raw = await driver.cdpForTarget(created.targetId)
          opened = { driver, created, raw }
        } catch (err) {
          if (!isCdpWedge(err)) throw err
          opened = await recoverAndOpen()
        }
      }
      const { driver: activeDriver, created, raw } = opened
      const cdp = { ...raw, send: (...args) => { lastUsed.set(botId, now()); return raw.send(...args) } }
      const entry = { targetId: created.targetId, driver: activeDriver, cdp, unwatch: null }
      entry.unwatch = activeDriver.onTargetEvent(event => {
        const gone = event.type === 'closed' || (event.type === 'destroyed' && event.targetId === entry.targetId)
        if (gone && tabs.get(botId) === entry) forget(botId)
      })
      tabs.set(botId, entry)
      seat(botId).send({ type: 'ACQUIRED' })
      return { tabId: entry.targetId, cdp: entry.cdp }
    },

    // Ephemeral extra page in the seat's signed-in slot (gemini-<botId>); never touches tabs.get(botId).
    async acquireFork({ botId, forkId }) {
      check(botId)
      if (typeof forkId !== 'string' || !forkId) throw browserError('GEMINI_TAB_BAD_REQUEST', 400, 'forkId is required')
      await stopping.get(botId)
      lastUsed.set(botId, now())
      seat(botId).send({ type: 'ACQUIRE_STARTED' })
      timer ??= setInterval(() => { void reconcile().catch(() => {}) }, reconcileMs).unref()
      await reconcile(botId)
      for (const old of [...(forkTabs.get(botId) ?? [])]) if (old.forkId === forkId) await old.close() // same fork re-acquired: no orphan page
      const open = async () => {
        const drv = await browser.geminiProfileDriver(botId)
        const created = await drv.createTab(GEMINI_URL)
        return { drv, created, raw: await drv.cdpForTarget(created.targetId) }
      }
      // GF-01: freeing the slot kills every page in it, so only when no live main tab, no Owner handoff and no sibling fork depend on it.
      const mayFreeSlot = async () => {
        if (forkCount(botId)) return false
        const main = tabs.get(botId)
        if (!main) return true
        if (seat(botId).value === 'ownerLogin') return false
        if (await main.cdp.send('Runtime.evaluate', { expression: '1' }).then(() => true, () => false)) return false
        forget(botId)
        return true
      }
      let opened
      try {
        opened = await open()
      } catch (err) {
        if (!isCdpWedge(err) || !(await mayFreeSlot())) throw err
        await slotFree(botId)
        opened = await open()
      }
      const { drv, created, raw } = opened
      const entry = {
        forkId, targetId: created.targetId, driver: drv, closed: false, unwatch: null,
        raw: { ...raw, send: (...args) => { lastUsed.set(botId, now()); return raw.send(...args) } },
        // Idempotent; closes only this fork's page. The last page of a slot goes with the slot (Chromium exits on its last window), so the next acquire starts clean.
        close: () => entry.shut(false),
        shut: async skipSlot => {
          if (entry.closed) return
          entry.closed = true
          entry.unwatch?.(); raw.dispose()
          const set = forkTabs.get(botId)
          set?.delete(entry)
          if (set && !set.size) forkTabs.delete(botId)
          if (!skipSlot && !tabs.has(botId) && !forkCount(botId) && !stopping.has(botId)) {
            seat(botId).send({ type: 'LAST_FORK_CLOSED', driver: drv, targetId: entry.targetId })
            await stopping.get(botId)
          } else await drv.closeTab(entry.targetId).catch(() => {})
        },
      }
      entry.unwatch = drv.onTargetEvent(event => {
        if (event.type === 'closed' || (event.type === 'destroyed' && event.targetId === entry.targetId)) void entry.close()
      })
      if (!forkTabs.has(botId)) forkTabs.set(botId, new Set())
      forkTabs.get(botId).add(entry)
      return { tabId: entry.targetId, cdp: entry.raw, close: entry.close }
    },

    async release({ botId }) {
      check(botId)
      await stop(botId)
      return { ok: true }
    },

    reconcile,

    // Re-signs the Owner into Google in this seat's tab (internal; gemini-web calls it before requestOwnerLogin). Returns {ok, reason} only.
    async ensureGoogleLogin({ botId }) {
      check(botId)
      const tab = tabs.get(botId)
      if (!tab) throw browserError('GEMINI_TAB_GONE', 409, 'No Gemini tab for this seat: acquire again')
      if (typeof browser.ensureGoogleLogin !== 'function') return { ok: false, reason: 'credentials_unavailable' }
      return browser.ensureGoogleLogin({ targetId: tab.targetId, cdp: tab.cdp })
    },

    async requestOwnerLogin({ botId, reason = 'Gemini のログインまたは認証操作が必要です' }) {
      check(botId)
      const tab = tabs.get(botId)
      if (!tab) throw browserError('GEMINI_TAB_GONE', 409, 'No Gemini tab for this seat: acquire again')
      seat(botId).send({ type: 'OWNER_LOGIN' }) // the Owner is in this tab: no idle stop until it closes
      try {
        await browser.adoptOwnerSession({ targetId: tab.targetId, url: GEMINI_URL, reason, botId })
      } catch (err) {
        // No Owner session means nothing would ever end the handoff; a failed notice alone keeps it (the session is in the panel).
        if (!browser.hasOwnerSession(tab.targetId)) seat(botId).send({ type: 'HANDOVER_FAILED' })
        throw err
      }
      return { ok: true }
    },
  }
}
