// browser-gemini-tab: one dedicated tab per Gemini seat, each seat in its own sidecar slot (Xvfb + Chromium `gemini-<botId>`), driven by gemini-web through a tab-scoped CDP handle.
// Tabs live only in this table, never in the engine's session map, so browser_navigate/snapshot/... answer BROWSER_SESSION_NOT_FOUND for them.
import { browserError } from './settings.mjs'

export const GEMINI_URL = 'https://gemini.google.com/app'

export function createGeminiTab({ browser, developerAccessAllowed, seatExists = () => true, reconcileMs = 60_000, idleMs = 600_000, now = () => Date.now() }) {
  const tabs = new Map() // botId -> { targetId, driver, cdp, unwatch, handoff }
  const lastUsed = new Map() // botId -> ms of the last acquire or CDP call through the tab handle
  const stopping = new Map() // botId -> Promise: a stop in flight; acquire waits for it, then starts the slot again

  const slotFree = botId => browser.releaseGeminiSlot?.(botId)?.catch?.(() => {})
  const forget = botId => {
    const tab = tabs.get(botId)
    if (!tab) return
    tabs.delete(botId)
    tab.unwatch?.(); tab.cdp.dispose()
  }
  // Closes the tab before the table entry goes: dropping the entry alone leaves the page open in Chromium (the leak behind BROWSER_CDP_TIMEOUT).
  const discard = async botId => {
    const tab = tabs.get(botId)
    if (!tab) return
    forget(botId)
    await tab.driver.closeTab(tab.targetId).catch(() => {})
  }
  // Seats deleted while their tab was open: nothing calls release for them.
  // Tab closed first, then the seat's Xvfb + Chromium stop; the profile dir stays on disk, so the Google login survives and the next acquire starts the slot again.
  const stop = async botId => {
    const p = (async () => { await discard(botId); await slotFree(botId); lastUsed.delete(botId) })()
    stopping.set(botId, p)
    try { await p } finally { stopping.delete(botId) }
  }
  const isCdpWedge = err => {
    const wedge = err?.code === 'BROWSER_CDP_TIMEOUT' || err?.code === 'BROWSER_CDP_CLOSED'
    if (wedge) browser.runtimeHint?.()
    return wedge
  }
  // Seats deleted while their tab was open, and seats with no turn for idleMs (never while the Owner is handling a login in that tab, and never the id being acquired right now).
  const reconcile = async (skipBotId = null) => {
    for (const [botId, tab] of [...tabs]) {
      if (botId === skipBotId) continue
      if (!seatExists(botId) || (!tab.handoff && now() - (lastUsed.get(botId) ?? 0) >= idleMs)) await stop(botId)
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
      const entry = { targetId: created.targetId, driver: activeDriver, cdp, unwatch: null, handoff: false }
      entry.unwatch = activeDriver.onTargetEvent(event => {
        const gone = event.type === 'closed' || (event.type === 'destroyed' && event.targetId === entry.targetId)
        if (gone && tabs.get(botId) === entry) forget(botId)
      })
      tabs.set(botId, entry)
      return { tabId: entry.targetId, cdp: entry.cdp }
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
      tab.handoff = true // the Owner is in this tab: no idle stop until it closes
      await browser.adoptOwnerSession({ targetId: tab.targetId, url: GEMINI_URL, reason, botId })
      return { ok: true }
    },
  }
}
