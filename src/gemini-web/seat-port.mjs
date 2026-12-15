// geminiWebSeat: the port execution (Kilo) consumes (execution/gemini-web-seat.md). Wraps the driver: ready/watch, run with emit and error codes, stop.
import { readFile } from 'node:fs/promises'
import { GEMINI_WEB_AUTH_REQUIRED } from './driver.mjs'

const fail = code => Object.assign(new Error(code), { code })
const NOTICE = 'Geminiにログインしていません。右ペインのブラウザでログインしてください'

// driver = createDriver(...) with page events; instructions(botId) -> launchContext text; login(botId) -> { ok } opens the owner login (browser-gemini-tab requestOwnerLogin).
// waitLogin(botId) resolves when the Owner has logged in (polls the tab); it rejects when the tab is gone, which clears the wait so the next run tries again.
export function createGeminiWebSeatPort({ driver, instructions, requestLogin = async () => ({ ok: true }), waitLogin = null }) {
  const login = new Map() // botId -> true while the Owner has to log in
  const listeners = new Set()
  const set = (botId, needed) => {
    if (Boolean(login.get(botId)) === needed) return
    if (needed) login.set(botId, true); else login.delete(botId)
    for (const listener of listeners) listener({ botId, state: needed ? 'login_required' : 'ready' })
  }
  return {
    ready: botId => (login.get(botId) ? { state: 'login_required', notice: NOTICE } : { state: 'ready', notice: null }),
    watch(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    // The page adapter calls this when it sees the Owner has logged in (tab URL left accounts.google.com).
    loginDone: botId => set(botId, false),
    async run({ botId, text, images = [], files = [], mode = 'main', model = null, reasoningEffort = null, runtimeMode = 'turbo', signal, emit = () => {} }) {
      if (signal?.aborted) throw fail('ABORT_ERR')
      const onAbort = () => driver.stop(botId)
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const launchContext = await instructions(botId)
        const attached = await Promise.all(images.map(async path => (await readFile(path)).toString('base64')))
        const result = await driver.run({ botId, text, launchContext, images: attached, mode, files, model, reasoningEffort, runtimeMode, emit, onSent: () => emit({ kind: 'sent' }) })
        if (result.state === 'stopped') throw fail('ABORT_ERR')
        if (result.state === 'awaiting_login') { set(botId, true); await requestLogin({ botId }); waitLogin?.(botId).then(() => set(botId, false), () => set(botId, false)); throw fail(GEMINI_WEB_AUTH_REQUIRED) }
        set(botId, false)
        emit({ kind: 'text', text: result.text })
        return { text: result.text }
      } finally { signal?.removeEventListener('abort', onAbort) }
    },
    // The Owner profile is one, so the list is read in a reserved tab whatever botId is given (none from the catalog).
    async listModels() {
      const result = await driver.listModels()
      if (result.state === 'awaiting_login') { await requestLogin({ botId: 'gemini-web-models' }); throw fail(GEMINI_WEB_AUTH_REQUIRED) }
      return { models: result.models.map(({ id, label, efforts }) => ({ id, label, efforts })) }
    },
    stop: botId => driver.stop(botId),
    // Parent-only (not in execution's exactPort): an explicit restart_session forgets the chat; the next turn starts a fresh thread with summary(botId).
    reset: botId => driver.reset(botId),
  }
}
