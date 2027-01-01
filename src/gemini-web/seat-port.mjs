// geminiWebSeat: the port execution (Kilo) consumes (execution/gemini-web-seat.md). Wraps the driver: ready/watch, run with emit and error codes, stop.
import { readFile } from 'node:fs/promises'
import { createRunner } from '../diagrams/runner.mjs'
import cloneEntryMachine from './clone-entry.machine.json' with { type: 'json' }
import loginMachine from './login.machine.json' with { type: 'json' }
import { GEMINI_WEB_AUTH_REQUIRED, MODELS_TAB } from './driver.mjs'

const fail = code => Object.assign(new Error(code), { code })
const NOTICE = 'Geminiにログインしていません。右ペインのブラウザでログインしてください'

// g0e: { data, mime } passes through (the caller's temp file is not readable here); a path is read.
const loadImage = async image => (typeof image === 'string' ? { data: (await readFile(image)).toString('base64'), mime: 'image/png' } : image)

// driver = createDriver(...) with page events; instructions(botId) -> { text, rulesRevision } of the start context (a plain string carries no revision); login(botId) -> { ok } opens the owner login (browser-gemini-tab requestOwnerLogin).
// waitLogin(botId) resolves when the Owner has logged in (polls the tab); it rejects when the tab is gone, which clears the wait so the next run tries again.
export function createGeminiWebSeatPort({ driver, instructions, requestLogin = async () => ({ ok: true }), waitLogin = null, ensureGoogleLogin = null, retryAfterMs = 60_000, now = Date.now, listBudgetMs = 30_000, cloneStoreFor = null, openMainTab = async () => {}, stopBoundMs = 30_000 }) {
  const startContext = async botId => {
    const raw = await instructions(botId), { text, rulesRevision } = typeof raw === 'string' ? { text: raw } : raw
    return { launchContext: text, rulesRevision: /^[a-f0-9]{16}$/u.test(rulesRevision) ? rulesRevision : null }
  }
  // gw41/gw45/gw64: no hammering Google's login while a failed try is unresolved. The try mark (a models-tab try never blocks a seat's turn) clears on a working login, on waitLogin settling, or after retryAfterMs, so nothing locks a seat out until restart.
  // gw67: one login.machine.json per botId (the models tab is its own key): every seat has its own browser profile, so another seat's try or success must never skip or clear this seat's login.
  const loginStates = new Map() // botId -> { machine, triedAt, opening }
  const loginOf = botId => {
    if (!loginStates.has(botId)) {
      const entry = { triedAt: 0, opening: null }
      // deferred a microtask: the listeners hear login_required before the Owner's pane is asked for
      entry.machine = createRunner(loginMachine, { actions: { requestOwnerLogin: () => { entry.opening = Promise.resolve().then(() => requestLogin({ botId })) } } })
      loginStates.set(botId, entry)
    }
    return loginStates.get(botId)
  }
  const listeners = new Set()
  const tellLogin = (botId, type) => {
    const { machine } = loginOf(botId), before = machine.value.owner
    machine.send({ type })
    const after = machine.value.owner
    if (before !== after) for (const listener of listeners) listener({ botId, state: after === 'required' ? 'login_required' : 'ready' })
  }
  const cooling = entry => entry.machine.value.attempt === 'cooling' && now() - entry.triedAt < retryAfterMs
  const clearTried = botId => tellLogin(botId, 'TRY_CLEARED')
  const autoLogin = async botId => {
    const entry = loginOf(botId)
    if (!ensureGoogleLogin || cooling(entry)) return false
    if (entry.machine.value.attempt === 'cooling') tellLogin(botId, 'COOLDOWN_OVER')
    tellLogin(botId, 'AUTO_LOGIN')
    entry.triedAt = now()
    try {
      const res = await ensureGoogleLogin({ botId })
      if (res?.ok !== true) console.warn('[gemini-web] google auto-login:', res?.reason ?? 'failed')
      return res?.ok === true
    } catch { console.warn('[gemini-web] google auto-login:', 'threw'); return false }
  }
  let modelsLogin = null // the background auto-login of the models tab, while it runs
  const ownerLogin = async botId => {
    tellLogin(botId, 'OWNER_NEEDED')
    await loginOf(botId).opening
    const over = () => { clearTried(botId); tellLogin(botId, 'OWNER_WAIT_OVER') }
    waitLogin?.(botId).then(over, over)
  }

  // seat-clones SC2b: clone-entry.machine.json per clone, entered before the first await, so BUSY and stop see it at once. Only a clone that is not absent is kept.
  const clones = new Map() // sessionName -> { machine, turn, latestStop }
  const cloneOf = sessionName => {
    if (!clones.has(sessionName)) {
      const clone = { turn: null, latestStop: null }
      clone.machine = createRunner(cloneEntryMachine, { guards: { latestStop: event => event.stop === clone.latestStop } })
      clones.set(sessionName, clone)
    }
    return clones.get(sessionName)
  }
  const tell = (sessionName, clone, event) => {
    clone.machine.send(event)
    if (clone.machine.value === 'absent' && clones.get(sessionName) === clone) clones.delete(sessionName)
  }
  // The record is deleted under cwd: anything but a clone folder could be a member's own session.
  const cloneFolder = cwd => { if (!/\/work\/\.clones\/[0-9a-f]{12}$/u.test(cwd ?? '')) throw fail('GEMINI_WEB_CLONE_CWD_INVALID') }
  // The clone's tab cannot log in: ensureGoogleLogin and the Owner's pane act on the main tab. A running main turn meets the same login by itself.
  const logins = new Map()
  const cloneLogin = botId => {
    if (!logins.has(botId)) logins.set(botId, (async () => {
      await openMainTab(botId)
      if (await autoLogin(botId)) return true
      await ownerLogin(botId)
      return false
    })().finally(() => logins.delete(botId)))
    return logins.get(botId)
  }
  const runClone = async ({ botId, sessionName, cwd, text, images = [], files = [], addendumPrompt = null, model = null, reasoningEffort = null, runtimeMode = 'turbo', signal, emit = () => {} }) => {
    if (signal?.aborted) throw fail('ABORT_ERR')
    if (!sessionName) throw fail('GEMINI_WEB_CLONE_NAME_REQUIRED')
    cloneFolder(cwd)
    if (clones.has(sessionName)) throw Object.assign(fail('GEMINI_WEB_CLONE_BUSY'), { status: 409, effect: 'not_started' })
    const clone = cloneOf(sessionName), turn = { abort: new AbortController() }, onAbort = () => turn.abort.abort()
    turn.done = new Promise(resolve => { turn.end = resolve })
    clone.turn = turn
    tell(sessionName, clone, { type: 'RUN' })
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const context = await startContext(botId)
      const attached = await Promise.all(images.map(loadImage))
      const go = () => {
        if (turn.abort.signal.aborted) throw fail('ABORT_ERR')
        return driver.run({ botId, sessionName, cwd, addendumPrompt, text, ...context, images: attached, files, mode: 'clone', model, reasoningEffort, runtimeMode, emit, signal: turn.abort.signal, onSent: () => emit({ kind: 'sent' }) })
      }
      let result = await go()
      if (result.state === 'awaiting_login' && !driver.busy(botId) && await cloneLogin(botId)) result = await go()
      if (result.state === 'stopped') throw fail('ABORT_ERR')
      if (result.state === 'awaiting_login') throw fail(GEMINI_WEB_AUTH_REQUIRED)
      emit({ kind: 'text', text: result.text })
      return { text: result.text }
    } finally { signal?.removeEventListener('abort', onAbort); turn.ended = true; turn.end(); tell(sessionName, clone, { type: 'TURN_ENDED' }) }
  }
  // Stop the clone's turn, wait for its last save, delete its record. Bounded: a turn that does not end, or a failed delete, rejects and keeps the record (execution reports unknown and asks again).
  const stopClone = async ({ sessionName, botId, cwd }) => {
    cloneFolder(cwd)
    // Every stop waits for the turn itself: another stop ending (e.g. by timeout) says nothing about the turn.
    const clone = cloneOf(sessionName), stop = {}, turn = clone.turn
    clone.latestStop = stop
    tell(sessionName, clone, { type: 'STOP' })
    let outcome = 'REMOVE_FAILED'
    try {
      if (turn && !turn.ended) {
        turn.abort.abort()
        let timer
        const ended = await Promise.race([turn.done.then(() => true), new Promise(resolve => { timer = setTimeout(resolve, stopBoundMs, false) })]).finally(() => clearTimeout(timer))
        if (!ended) { outcome = 'STOP_TIMEOUT'; throw fail('GEMINI_WEB_CLONE_STOP_TIMEOUT') }
      }
      await cloneStoreFor(botId, cwd).remove()
      outcome = 'REMOVED'
    } finally { tell(sessionName, clone, { type: outcome, stop }) }
  }

  return {
    // gw61: login_required refuses a delivery before run, and auto-login runs only inside run: once the no-hammering mark has expired the seat reports ready so the next delivery reaches run and retries (self-exit). The mark stays: inside retryAfterMs nothing is retried.
    ready: botId => {
      const entry = loginStates.get(botId)
      return entry?.machine.value.owner === 'required' && (!ensureGoogleLogin || cooling(entry)) ? { state: 'login_required', notice: NOTICE } : { state: 'ready', notice: null }
    },
    watch(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    // The page adapter calls this when it sees the Owner has logged in (tab URL left accounts.google.com).
    loginDone: botId => { clearTried(botId); tellLogin(botId, 'OWNER_WAIT_OVER') },
    async run(input) {
      if (input.mode === 'clone') return runClone(input)
      const { botId, sessionName = null, text, images = [], files = [], mode = 'main', model = null, reasoningEffort = null, runtimeMode = 'turbo', signal, emit = () => {} } = input
      if (signal?.aborted) throw fail('ABORT_ERR')
      const fork = mode === 'fork'
      if (fork && !sessionName) throw fail('GEMINI_WEB_FORK_NAME_REQUIRED')
      // a fork's stop never reaches the parent's turn. catch: a rejected promise from an abort listener is an uncaught exception that ends the Body
      const onAbort = () => { driver.stop(fork ? sessionName : botId).catch(() => {}) }
      // driver.stop only knows a registered turn: the signal carries a stop that arrives outside driver.run
      const aborted = () => { if (signal?.aborted) throw fail('ABORT_ERR') }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        const context = await startContext(botId)
        const attached = await Promise.all(images.map(loadImage))
        const go = () => { aborted(); return driver.run({ botId, sessionName, text, ...context, images: attached, mode, files, model, reasoningEffort, runtimeMode, emit, onSent: () => emit({ kind: 'sent' }) }) }
        let result = await go()
        // A fork never touches the parent's login state: no auto-login, no Owner login pane, no wait, no ready/login_required change.
        if (fork) {
          if (result.state === 'stopped') throw fail('ABORT_ERR')
          if (result.state === 'awaiting_login') throw fail(GEMINI_WEB_AUTH_REQUIRED)
          emit({ kind: 'text', text: result.text })
          return { text: result.text }
        }
        if (result.state === 'awaiting_login') {
          aborted()
          const loggedIn = await autoLogin(botId)
          if (loggedIn) clearTried(botId)
          aborted()
          if (loggedIn) result = await go()
        }
        if (result.state !== 'awaiting_login') clearTried(botId)
        if (result.state === 'stopped') throw fail('ABORT_ERR')
        if (result.state === 'awaiting_login') { await ownerLogin(botId); throw fail(GEMINI_WEB_AUTH_REQUIRED) }
        tellLogin(botId, 'OWNER_WAIT_OVER')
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
    // A string stops the seat's turn; { sessionName, botId, cwd } stops a clone and deletes its record.
    stop: input => (typeof input === 'string' ? driver.stop(input) : stopClone(input)),
    // Parent-only (not in execution's exactPort): an explicit restart_session forgets the chat; the next turn starts a fresh thread with summary(botId).
    reset: botId => driver.reset(botId),
  }
}
