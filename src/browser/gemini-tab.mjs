// browser-gemini-tab: one dedicated tab per Gemini seat, each seat in its own sidecar slot (Xvfb + Chromium `gemini-<botId>`), driven by gemini-web through a tab-scoped CDP handle.
// Tabs live only in this table, never in the engine's session map, so browser_navigate/snapshot/... answer BROWSER_SESSION_NOT_FOUND for them.
import { browserError } from './settings.mjs'

export const GEMINI_URL = 'https://gemini.google.com/app'

export function createGeminiTab({ browser, developerAccessAllowed, seatExists = () => true, reconcileMs = 60_000 }) {
  const tabs = new Map() // botId -> { targetId, driver, cdp, unwatch }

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
  const reconcile = async () => { for (const botId of [...tabs.keys()]) if (!seatExists(botId)) { await discard(botId); await slotFree(botId) } }
  let timer = null
  const check = botId => {
    if (developerAccessAllowed !== true) throw browserError('GEMINI_TAB_UNAVAILABLE', 403, 'Gemini Web seat tabs are available only in developer environments')
    if (typeof botId !== 'string' || !botId) throw browserError('GEMINI_TAB_BAD_REQUEST', 400, 'botId is required')
  }

  return {
    async acquire({ botId }) {
      check(botId)
      const driver = await browser.geminiProfileDriver(botId)
      timer ??= setInterval(() => { void reconcile().catch(() => {}) }, reconcileMs).unref()
      await reconcile()
      let tab = tabs.get(botId)
      if (tab && tab.driver !== driver) { await discard(botId); tab = null } // the sidecar connection was replaced
      if (tab) {
        // A tab Chromium or the Owner closed is recreated here (the destroyed event below usually already dropped it).
        const alive = await tab.cdp.send('Runtime.evaluate', { expression: '1' }).then(() => true, () => false)
        if (alive) return { tabId: tab.targetId, cdp: tab.cdp }
        await discard(botId)
      }
      const created = await driver.createTab(GEMINI_URL)
      const entry = { targetId: created.targetId, driver, cdp: await driver.cdpForTarget(created.targetId), unwatch: null }
      entry.unwatch = driver.onTargetEvent(event => {
        const gone = event.type === 'closed' || (event.type === 'destroyed' && event.targetId === entry.targetId)
        if (gone && tabs.get(botId) === entry) forget(botId)
      })
      tabs.set(botId, entry)
      return { tabId: entry.targetId, cdp: entry.cdp }
    },

    async release({ botId }) {
      check(botId)
      await discard(botId)
      await slotFree(botId)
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
      await browser.adoptOwnerSession({ targetId: tab.targetId, url: GEMINI_URL, reason, botId })
      return { ok: true }
    },
  }
}
