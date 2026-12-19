// geminiWebSeat: the port execution (Kilo) consumes (execution/gemini-web-seat.md). Wraps the driver: ready/watch, run with emit and error codes, stop.
import { readFile } from 'node:fs/promises'
import { GEMINI_WEB_AUTH_REQUIRED, MODELS_TAB } from './driver.mjs'

const fail = code => Object.assign(new Error(code), { code })
const NOTICE = 'Geminiにログインしていません。右ペインのブラウザでログインしてください'

// driver = createDriver(...) with page events; instructions(botId) -> launchContext text; login(botId) -> { ok } opens the owner login (browser-gemini-tab requestOwnerLogin).
// waitLogin(botId) resolves when the Owner has logged in (polls the tab); it rejects when the tab is gone, which clears the wait so the next run tries again.
export function createGeminiWebSeatPort({ driver, instructions, requestLogin = async () => ({ ok: true }), waitLogin = null, ensureGoogleLogin = null, retryAfterMs = 60_000, now = Date.now }) {
  // gw41/gw45/gw64: no hammering Google's login while a failed try is unresolved. Two marks (a models-tab try never blocks a seat's turn); each clears on a working login, on waitLogin settling, or after retryAfterMs, so nothing locks a seat out until restart.
  const triedAt = { models: null, turn: null }
  const clearTried = () => { triedAt.models = triedAt.turn = null }
  const autoLogin = async botId => {
    const key = botId === MODELS_TAB ? 'models' : 'turn'
    if (!ensureGoogleLogin || (triedAt[key] !== null && now() - triedAt[key] < retryAfterMs)) return false
    triedAt[key] = now()
    try {
      const res = await ensureGoogleLogin({ botId })
      if (res?.ok !== true) console.warn('[gemini-web] google auto-login:', res?.reason ?? 'failed')
      return res?.ok === true
    } catch { console.warn('[gemini-web] google auto-login:', 'threw'); return false }
  }
  let modelsLogin = null // the background auto-login of the models tab, while it runs
  const login = new Map() // botId -> true while the Owner has to log in
  const listeners = new Set()
  const set = (botId, needed) => {
    if (Boolean(login.get(botId)) === needed) return
    if (needed) login.set(botId, true); else login.delete(botId)
    for (const listener of listeners) listener({ botId, state: needed ? 'login_required' : 'ready' })
  }
  return {
    // gw61: login_required refuses a delivery before run, and auto-login runs only inside run: once the no-hammering mark has expired the seat reports ready so the next delivery reaches run and retries (self-exit). The mark stays: inside retryAfterMs nothing is retried.
    ready: botId => (login.get(botId) && !(ensureGoogleLogin && (triedAt.turn === null || now() - triedAt.turn >= retryAfterMs)) ? { state: 'login_required', notice: NOTICE } : { state: 'ready', notice: null }),
    watch(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    // The page adapter calls this when it sees the Owner has logged in (tab URL left accounts.google.com).
    loginDone: botId => { clearTried(); set(botId, false) },
    async run({ botId, text, images = [], files = [], mode = 'main', model = null, reasoningEffort = null, runtimeMode = 'turbo', signal, emit = () => {} }) {
      if (signal?.aborted) throw fail('ABORT_ERR')
      const onAbort = () => driver.stop(botId)
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const launchContext = await instructions(botId)
        const attached = await Promise.all(images.map(async image => (typeof image === 'string' ? { data: (await readFile(image)).toString('base64'), mime: 'image/png' } : image))) // g0e: { data, mime } passes through; the caller's temp file is not readable here
        const go = () => driver.run({ botId, text, launchContext, images: attached, mode, files, model, reasoningEffort, runtimeMode, emit, onSent: () => emit({ kind: 'sent' }) })
        let result = await go()
        if (result.state === 'awaiting_login' && await autoLogin(botId)) result = await go()
        if (result.state !== 'awaiting_login') clearTried()
        if (result.state === 'stopped') throw fail('ABORT_ERR')
        if (result.state === 'awaiting_login') { set(botId, true); await requestLogin({ botId }); waitLogin?.(botId).then(() => { clearTried(); set(botId, false) }, () => { clearTried(); set(botId, false) }); throw fail(GEMINI_WEB_AUTH_REQUIRED) }
        set(botId, false)
        emit({ kind: 'text', text: result.text })
        return { text: result.text }
      } finally { signal?.removeEventListener('abort', onAbort) }
    },
    // The Owner profile is one, so the list is read in a reserved tab whatever botId is given (none from the catalog).
    // gw63/gw64: one deadline (the driver's 30 s) and the request never waits on a login. Signed out: the Google auto-login starts in the background (its own mark, one at a time); this call answers AUTH_REQUIRED at once and the next call lists the models once it has worked. The Owner's login pane opens only when no auto-login runs or it failed.
    async listModels() {
      const result = await driver.listModels()
      if (result.state === 'awaiting_login') {
        modelsLogin ??= autoLogin(MODELS_TAB).then(ok => ok ? null : requestLogin({ botId: MODELS_TAB })).catch(() => {}).finally(() => { modelsLogin = null }) // autoLogin answers false at once when it is off or inside its cooldown: the Owner's pane opens then
        throw fail(GEMINI_WEB_AUTH_REQUIRED)
      }
      triedAt.models = null
      return { models: result.models.map(({ id, label, efforts }) => ({ id, label, efforts })) }
    },
    stop: botId => driver.stop(botId),
    // Parent-only (not in execution's exactPort): an explicit restart_session forgets the chat; the next turn starts a fresh thread with summary(botId).
    reset: botId => driver.reset(botId),
  }
}
