// geminiWebSeat: the port execution (Kilo) consumes (execution/gemini-web-seat.md). Wraps the driver: ready/watch, run with emit and error codes, stop.
import { readFile } from 'node:fs/promises'
import { GEMINI_WEB_AUTH_REQUIRED, MODELS_TAB } from './driver.mjs'

const fail = code => Object.assign(new Error(code), { code })
const NOTICE = 'Geminiにログインしていません。右ペインのブラウザでログインしてください'

// g0e: { data, mime } passes through (the caller's temp file is not readable here); a path is read.
const loadImage = async image => (typeof image === 'string' ? { data: (await readFile(image)).toString('base64'), mime: 'image/png' } : image)

// driver = createDriver(...) with page events; instructions(botId) -> launchContext text; login(botId) -> { ok } opens the owner login (browser-gemini-tab requestOwnerLogin).
// waitLogin(botId) resolves when the Owner has logged in (polls the tab); it rejects when the tab is gone, which clears the wait so the next run tries again.
export function createGeminiWebSeatPort({ driver, instructions, requestLogin = async () => ({ ok: true }), waitLogin = null, ensureGoogleLogin = null, retryAfterMs = 60_000, now = Date.now, listBudgetMs = 30_000 }) {
  // gw41/gw45/gw64: no hammering Google's login while a failed try is unresolved. Two marks (a models-tab try never blocks a seat's turn); each clears on a working login, on waitLogin settling, or after retryAfterMs, so nothing locks a seat out until restart.
  // gw67: one mark per botId (the models tab is its own key): every seat has its own browser profile, so another seat's try or success must never skip or clear this seat's login.
  const triedAt = new Map()
  const clearTried = botId => triedAt.delete(botId)
  const autoLogin = async botId => {
    const last = triedAt.get(botId)
    if (!ensureGoogleLogin || (last !== undefined && now() - last < retryAfterMs)) return false
    triedAt.set(botId, now())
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
    ready: botId => (login.get(botId) && !(ensureGoogleLogin && (!triedAt.has(botId) || now() - triedAt.get(botId) >= retryAfterMs)) ? { state: 'login_required', notice: NOTICE } : { state: 'ready', notice: null }),
    watch(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    // The page adapter calls this when it sees the Owner has logged in (tab URL left accounts.google.com).
    loginDone: botId => { clearTried(botId); set(botId, false) },
    async run({ botId, sessionName = null, text, images = [], files = [], mode = 'main', model = null, reasoningEffort = null, runtimeMode = 'turbo', signal, emit = () => {} }) {
      if (signal?.aborted) throw fail('ABORT_ERR')
      const fork = mode === 'fork'
      if (fork && !sessionName) throw fail('GEMINI_WEB_FORK_NAME_REQUIRED')
      const onAbort = () => driver.stop(fork ? sessionName : botId) // a fork's stop never reaches the parent's turn
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const launchContext = await instructions(botId)
        const attached = await Promise.all(images.map(loadImage))
        const go = () => driver.run({ botId, sessionName, text, launchContext, images: attached, mode, files, model, reasoningEffort, runtimeMode, emit, onSent: () => emit({ kind: 'sent' }) })
        let result = await go()
        // A fork never touches the parent's login state: no auto-login, no Owner login pane, no wait, no ready/login_required change.
        if (fork) {
          if (result.state === 'stopped') throw fail('ABORT_ERR')
          if (result.state === 'awaiting_login') throw fail(GEMINI_WEB_AUTH_REQUIRED)
          emit({ kind: 'text', text: result.text })
          return { text: result.text }
        }
        if (result.state === 'awaiting_login' && await autoLogin(botId)) result = await go()
        if (result.state !== 'awaiting_login') clearTried(botId)
        if (result.state === 'stopped') throw fail('ABORT_ERR')
        if (result.state === 'awaiting_login') { set(botId, true); await requestLogin({ botId }); waitLogin?.(botId).then(() => { clearTried(botId); set(botId, false) }, () => { clearTried(botId); set(botId, false) }); throw fail(GEMINI_WEB_AUTH_REQUIRED) }
        set(botId, false)
        emit({ kind: 'text', text: result.text })
        return { text: result.text }
      } finally { signal?.removeEventListener('abort', onAbort) }
    },
    // The Owner profile is one, so the list is read in a reserved tab whatever botId is given (none from the catalog).
    // gw63/gw64: ONE budget (listBudgetMs, 30 s) over the whole call. Signed out: the models-tab Google auto-login runs (one at a time, own mark) inside that budget and the list is re-read at once when it worked, so the first call can already return the models. A login still running when the budget ends keeps running; a call that arrives while it runs waits for it and never touches the tab (driver.listModels would Page.navigate it off accounts.google.com). The Owner's pane opens when the auto-login failed, is off or is cooling down.
    async listModels() {
      const end = Date.now() + listBudgetMs, left = () => Math.max(1, end - Date.now())
      const within = promise => { let timer; return Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, left(), 'budget') })]).finally(() => clearTimeout(timer)) }
      if (modelsLogin && await within(modelsLogin) === 'budget') throw fail(GEMINI_WEB_AUTH_REQUIRED)
      let result = await driver.listModels({ deadlineMs: left() })
      if (result.state === 'awaiting_login') {
        modelsLogin ??= autoLogin(MODELS_TAB).then(ok => ok || requestLogin({ botId: MODELS_TAB }).then(() => false, () => false), () => false).finally(() => { modelsLogin = null })
        if (await within(modelsLogin) === true) result = await driver.listModels({ deadlineMs: left() })
      }
      if (result.state === 'awaiting_login') throw fail(GEMINI_WEB_AUTH_REQUIRED)
      clearTried(MODELS_TAB)
      return { models: result.models.map(({ id, label, efforts }) => ({ id, label, efforts })) }
    },
    // Mid-turn Steer into the running main turn (README "返信の途中の差し込み").
    async steer({ botId, text, images = [], onReady }) { return driver.steer(botId, { text, images: await Promise.all(images.map(loadImage)), onReady }) },
    stop: botId => driver.stop(botId),
    // Parent-only (not in execution's exactPort): an explicit restart_session forgets the chat; the next turn starts a fresh thread with summary(botId).
    reset: botId => driver.reset(botId),
  }
}
