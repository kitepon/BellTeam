import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { FeatureSettings, RateLimitFallbackSettings } from '../feature-settings.mjs'
import { Onboarding } from '../onboarding.mjs'
import { HarnessAuth, harnessAuthStateKeyValid } from '../harness-auth.mjs'
import { HarnessCli } from '../harness-cli.mjs'
import { settingReady } from '../onboarding.mjs'
import { SecretRequests, secretCompletionMessage } from '../secret-requests.mjs'
import { OwnerQuestions, ownerAnswerMessage } from '../owner-questions.mjs'
import { Subscriptions } from '../subscriptions.mjs'
import { authReceipt, authUi } from '../auth-ui.mjs'
import { usageError, validateUsageRequest } from './process-schema.mjs'
import { BackgroundAgentSettings } from './background-agent-settings.mjs'
import { MemoryBudgetSettings } from './memory-budget-settings.mjs'
import { createRunner } from '../diagrams/runner.mjs'
import projectionMachine from '../usage-projection.machine.json' with { type: 'json' }
import { createHomeLogin, migrateLegacyHome } from './home-login.mjs'

const clone = value => structuredClone(value)
// `terminal` (the live screen) is deliberately absent: it is volatile and may hold what the user typed; a handoff or restart re-reads it from Aiterm.
const receiptKeys = ['loggedIn', 'slot', 'account_label', 'schema', 'status', 'session_id', 'url', 'user_code', 'input_required', 'message', 'relogin_safety']
function receipt(value, session) {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ['session_id', 'url', 'user_code', 'message'].some(key => value[key] !== undefined && value[key] !== null && typeof value[key] !== 'string')
    || value.loggedIn !== undefined && typeof value.loggedIn !== 'boolean'
    || value.input_required !== undefined && typeof value.input_required !== 'boolean'
    || value.slot !== undefined && !['1st', '2nd'].includes(value.slot)
    || value.account_label !== undefined && value.account_label !== null && typeof value.account_label !== 'string'
    || session && value.session_id && value.session_id !== session) throw usageError('USAGE_HANDOFF_INVALID')
  authReceipt({ structuredContent: value }, session, () => usageError('USAGE_HANDOFF_INVALID'))
  return { ...Object.fromEntries(receiptKeys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])), auth_ui: authUi(value, session ?? value.session_id) }
}
function volatileState(value) {
  if (!value || value.schema !== 'bellteam.usage-volatile.v1'
    || Object.keys(value).sort().join(',') !== 'epochs,errors,onboardingAuth,receipts,schema,sessions'
    || !['errors', 'sessions', 'receipts', 'epochs'].every(key => Array.isArray(value[key]))) throw usageError('USAGE_HANDOFF_INVALID')
  const map = (rows, validate) => {
    const result = new Map()
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 2 || result.has(row[0]) || !validate(...row)) throw usageError('USAGE_HANDOFF_INVALID')
      result.set(row[0], clone(row[1]))
    }
    return result
  }
  // a479 / a487n stage 1: a handoff from a usage module that predates thinkingDisplay, or that has dropped webPush, carries fewer epochs; the six core ones are required.
  // 2026-11-27: a handoff from an older child may still carry the onePassword epoch (the feature is gone); it is read and dropped. The five core ones are required.
  const epochs = map(value.epochs, (id, epoch) => ['routing', 'callBridge', 'cloudflare', 'diagnostics', 'notifications', 'webPush', 'onePassword', 'thinkingDisplay', 'openCodeCredit'].includes(id) && Number.isSafeInteger(epoch) && epoch >= 0)
  if (epochs.size !== 5 + Number(epochs.has('webPush')) + Number(epochs.has('thinkingDisplay')) + Number(epochs.has('openCodeCredit')) + Number(epochs.has('onePassword'))) throw usageError('USAGE_HANDOFF_INVALID')
  const sessions = map(value.sessions, (key, session) => harnessAuthStateKeyValid(key) && typeof session === 'string' && session.length > 0)
  const receipts = map(value.receipts, (key, item) => harnessAuthStateKeyValid(key) && item !== null
    && (item.slot === undefined ? key !== 'claude:2nd' : item.slot === (key === 'claude:2nd' ? '2nd' : '1st')) && Boolean(receipt(item, sessions.get(key))))
  const errors = map(value.errors, (id, code) => ['routing', 'callBridge', 'cloudflare', 'diagnostics', 'notifications', 'webPush', 'onePassword', 'thinkingDisplay', 'openCodeCredit'].includes(id) && typeof code === 'string' && /^[A-Z_0-9]+$/u.test(code))
  return { epochs, sessions, receipts: new Map([...receipts].map(([h, item]) => [h, receipt(item, sessions.get(h))])), errors, onboardingAuth: receipt(value.onboardingAuth) }
}

// Runtime owns the process/lock and supplies only fixed parent effects and registry ports.
export function createUsageServices({ root, bots, rooms, effect, onProjection = () => {}, secretProviders,
  environment = {}, seatRuntime = false, subscription = {} }) {
  // a485: mounted only when the operator is configured; without it every home call is unavailable and the body stays Legacy.
  // Home's document lives in state/ (the Usage UID's writable volume; shared/ is not writable in the signed layout). A copy left in shared/ by a dev server moves once, never overwriting.
  const homePath = join(root, 'state/login-home.json')
  if (environment.BELLTEAM_HOME_OPERATOR) {
    mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
    migrateLegacyHome({ from: join(root, 'shared/login-home.json'), to: homePath })
  }
  const home = environment.BELLTEAM_HOME_OPERATOR ? createHomeLogin({ path: homePath, operator: environment.BELLTEAM_HOME_OPERATOR }) : null
  const homeReady = () => home ?? (() => { throw usageError('SESSION_STORE_UNAVAILABLE') })()
  let accepting = false, initialized = false, settingsReady = false, stopped = false, quiesced = false, wave = 0, revision = 0
  let settingsInitializing = false, initializing = false, subscriptionReady = false, subscriptionInitializing = false
  const projection = createRunner(projectionMachine), projectionBehind = () => projection.value !== 'synced'
  let projectionFailures = 0, projectionTail = Promise.resolve()
  const epochs = new Map(['routing', 'callBridge', 'cloudflare', 'diagnostics', 'notifications', 'thinkingDisplay', 'openCodeCredit'].map(id => [id, 0]))
  const pending = new Set(), effectScope = new AsyncLocalStorage()
  const track = run => {
    const result = Promise.resolve().then(run)
    pending.add(result)
    result.then(() => pending.delete(result), () => pending.delete(result))
    return result
  }
  const scoped = run => {
    const result = track(run), scope = effectScope.getStore()
    if (scope) { scope.effects.add(result); result.then(() => scope.effects.delete(result), () => scope.effects.delete(result)) }
    return result
  }
  const callEffect = (method, params) => {
    const published = projectionTail
    return scoped(async () => { await published; if (projectionBehind()) throw usageError('USAGE_PROJECTION_UNAVAILABLE'); return effect(method, clone(params)) })
  }
  const settings = new FeatureSettings({ root, environment,
    onChange: async (id, configuration) => {
      const epoch = epochs.get(id) + 1; epochs.set(id, epoch)
      publish(settingsProjection())
      return callEffect('settings.changed', { id, configuration, epoch })
    } })
  const rateLimitFallback = new RateLimitFallbackSettings({ root })
  const backgroundAgent = new BackgroundAgentSettings({ root,
    models: harness => callEffect('backgroundAgent.models', { harness }),
    probe: selection => callEffect('backgroundAgent.probe', selection),
    onChange: configuration => {
      publish(settingsProjection())
      return callEffect('backgroundAgent.changed', { configuration })
    } })
  const memoryBudget = new MemoryBudgetSettings({ root,
    onChange: configuration => {
      publish(settingsProjection())
      return callEffect('memoryBudget.changed', { configuration })
    } })
  const subscriptions = new Subscriptions({ path: join(root, seatRuntime ? 'state/subscription.json' : 'shared/subscription.json'), environment: subscription.environment ?? 'Production' })
  const client = { authOptions: () => ({}), call: (method, params) => {
    if (method !== 'agent_auth') throw usageError('USAGE_EFFECT_INVALID')
    const { cwd, ...auth } = params
    return callEffect('auth.call', auth)
  } }
  // a451: the one fact "which AI CLI is installed"; the box answers through parent effects. Rows reach the parent window on every change.
  const cli = new HarnessCli({ probe: harness => callEffect('cli.probe', { harness }), install: harness => callEffect('cli.install', { harness }),
    onChange: () => { if (initialized) { void publish({ type: 'auth', value: harnessAuth.list() }); void publish({ type: 'onboarding', value: onboarding.snapshot() }) } } })
  const harnessAuth = new HarnessAuth({ bots, client, cli, accounts: { prepare: async (harness, slot) => {
    try { return await callEffect('auth.prepareAccount', { harness, slot, tokenFile: true }) }
    // A body older than one-login-per-slot refuses the flag before running it; the root alone keeps that body's login.
    catch (error) { if (error?.code !== 'USAGE_IPC_INVALID' || error.outcome !== 'not_accepted') throw error }
    return callEffect('auth.prepareAccount', { harness, slot })
  },
    list: () => callEffect('auth.listAccounts', {}), removeLogin: (harness, slot) => callEffect('auth.removeAccountLogin', { harness, slot }) } })
  const onboarding = new Onboarding({ root, cli, ready: settingReady(() => settings), ...(seatRuntime ? { path: join(root, 'state/onboarding.json') } : {}), bots, auth: harnessAuth, subscriptions,
    projectFiles: { appendInstructions: (bot, text) => callEffect('onboarding.prepareStartup', { botId: bot.id, text }) },
    startConversation: (bot, message) => callEffect('onboarding.startConversation', { botId: bot.id, message }) })
  const background = (method, params) => { void callEffect(method, params).catch(() => {}) }
  const secretRequests = new SecretRequests({ root, bots, rooms, secretProviders, credentialRetryMs: 0,
    onSave: item => { if (initialized) publish({ type: 'secret', value: item }) },
    onRequest: item => background('secret.created', { item }),
    notify: item => callEffect('secret.completed', { botId: item.botId, message: secretCompletionMessage(item), ...(item.cloneId ? { cloneId: item.cloneId } : {}) }) })
  const ownerQuestions = new OwnerQuestions({ root, bots,
    onSave: item => publish({ type: 'question', value: item }),
    onRequest: item => background('question.created', { item }),
    notify: item => callEffect('question.answered', { botId: item.botId, message: ownerAnswerMessage(item), ...(item.cloneId ? { cloneId: item.cloneId } : {}) }) })
  const assertOpen = (method, actor) => {
    if (projectionBehind()) throw usageError('USAGE_PROJECTION_UNAVAILABLE')
    if (!initialized && settingsReady && !stopped && actor.kind === 'system' && ['settings.list', 'settings.configuration', 'settings.setError', 'settings.backgroundAgent', 'settings.memoryBudget', 'settings.routing', 'settings.routingRuntimeConfig'].includes(method)) return
    if (stopped || !initialized || !accepting) throw usageError('USAGE_UNAVAILABLE')
  }
  const getOwned = (service, id, actor, code) => {
    const item = service.get(id)
    if (actor.kind === 'bot' && item.botId !== actor.botId) throw Object.assign(new Error(code), { code, status: 404 })
    return item
  }
  const handlers = {
    'settings.list': () => settings.list(),
    'settings.configuration': ({ id }) => settings.configuration(id),
    'settings.update': ({ id, input }, actor) => settings.update(id, input, { secretRequests, botId: actor.botId, allowSecretValues: actor.kind === 'owner' }),
    'settings.rateLimitFallback': () => rateLimitFallback.configuration(),
    'settings.updateRateLimitFallback': input => rateLimitFallback.update(input),
    'settings.routing': () => settings.routingPublic(),
    'settings.updateRouting': input => settings.updateRouting(input),
    'settings.routingRuntimeConfig': () => settings.routingRuntimeConfig(),
    'settings.backgroundAgent': () => backgroundAgent.configuration(),
    'settings.updateBackgroundAgent': input => backgroundAgent.update(input),
    'settings.memoryBudget': () => memoryBudget.configuration(),
    'settings.updateMemoryBudget': input => memoryBudget.update(input),
    'settings.setError': ({ id, error, epoch }) => {
      if (epoch !== epochs.get(id)) throw usageError('USAGE_SETTINGS_STALE', 409)
      return settings.setError(id, error)
    },
    'onboarding.snapshot': () => onboarding.snapshot(), 'onboarding.status': () => onboarding.status(),
    'onboarding.select': ({ harness }) => onboarding.select(harness), 'onboarding.install': () => onboarding.install(),
    'onboarding.authStart': () => onboarding.authStart(),
    'harnessCli.install': ({ harness }) => cli.install(harness), 'harnessCli.recheck': ({ harness }) => cli.recheck(harness),
    'onboarding.input': ({ input }) => onboarding.input(input), 'onboarding.start': ({ locale }) => onboarding.start(null, locale),
    'onboarding.complete': (_, actor) => onboarding.complete(actor.kind === 'bot' ? actor.botId : undefined),
    'onboarding.prepareStartup': async ({ botId }) => {
      await bots.refresh()
      const bot = bots.get(botId)
      if (!bot) throw usageError('BOT_NOT_FOUND', 404)
      return onboarding.prepareStartup(bot)
    },
    'auth.geminiWebRow': async () => { const asked = await callEffect('auth.geminiWebReady', { members: true }).catch(error => {
      // A body older than the members flag refuses it before running; ask the plain question and keep usage's own count.
      if (error?.code !== 'USAGE_IPC_INVALID' || error.outcome !== 'not_accepted') throw error
      return callEffect('auth.geminiWebReady', {})
    })
    return asked.listed ? harnessAuth.buildGeminiWebRow(asked.login, asked.members) : null },
    'auth.list': options => harnessAuth.list(options), 'auth.status': ({ harness, slot, terminalId }) => harnessAuth.status(harness, { slot, terminalId }),
    'auth.start': ({ harness, ...options }) => harnessAuth.start(harness, options), 'auth.input': ({ harness, input, slot, terminalId }) => harnessAuth.input(harness, input, { slot, terminalId }),
    'auth.cancel': ({ harness, slot, terminalId }) => harnessAuth.cancel(harness, { slot, terminalId }),
    'auth.remove': ({ harness, slot, terminalId }) => harnessAuth.remove(harness, { slot, terminalId }),
    'secrets.create': (params, actor) => secretRequests.create({ ...params, botId: actor.botId }),
    'secrets.requestTerminalKey': params => secretRequests.requestTerminalKey(params),
    'secrets.current': ({ scope }) => secretRequests.currentCredential(scope),
    'secrets.unbind': ({ handle, scope }) => secretRequests.unbindCredential(handle, scope),
    'secrets.revokeTerminalRequests': ({ scope }) => secretRequests.revokeTerminalRequests(scope),
    'secrets.get': ({ id }, actor) => getOwned(secretRequests, id, actor, 'SECRET_REQUEST_NOT_FOUND'),
    'secrets.resolveRequest': ({ id }) => secretRequests.resolveValue(id),
    'secrets.bind': ({ id, scope }) => secretRequests.bindCredential(id, scope),
    'secrets.credential': ({ handle, context }) => secretRequests.credential(handle, context),
    'secrets.resolve': ({ handle, context }) => secretRequests.withResolved(handle, context, value => value),
    'secrets.replace': ({ handle, id, context }) => secretRequests.replaceCredential(handle, id, context),
    'secrets.put': ({ scope, value }) => secretRequests.putCredential(scope, value),
    'secrets.erase': ({ scope }) => secretRequests.eraseCredential(scope),
    'secrets.refresh': () => secretRequests.credentials.refreshAvailability(),
    'secrets.submit': ({ id, value, locale }) => secretRequests.submit(id, value, null, locale), 'secrets.cancel': ({ id, locale }) => secretRequests.cancel(id, null, locale),
    'secrets.withdraw': ({ id }, actor) => secretRequests.withdraw(id, actor.botId),
    'secrets.notifyOwnerGuide': ({ id }) => secretRequests.notifyOwnerGuide(id),
    'secrets.timeline': ({ target }) => secretRequests.timeline(target),
    'questions.create': (params, actor) => ownerQuestions.create({ ...params, botId: actor.botId }),
    'questions.get': ({ id }, actor) => getOwned(ownerQuestions, id, actor, 'OWNER_QUESTION_NOT_FOUND'),
    'questions.answer': ({ id, input }) => ownerQuestions.answer(id, input),
    'questions.timeline': ({ target }) => ownerQuestions.timeline(target),
    'home.handle': params => homeReady().handle(params), 'home.sweep': params => homeReady().sweep(params),
    'home.setupCode': () => homeReady().setupCode(), 'home.publish': () => homeReady().publish(), 'home.console': params => homeReady().console(params),
    'subscriptions.status': () => subscriptions.status(), 'subscriptions.current': () => subscriptions.current(),
    'subscriptions.refresh': () => subscriptions.refresh(),
    'subscriptions.completeSetup': ({ botId }) => subscriptions.completeSetup(botId),
    'subscriptions.runSetupTest': ({ botId }) => subscriptions.runSetupTest(botId, () => callEffect('subscription.setupTest', { botId })),
  }
  const publish = (record, { quiet = false } = {}) => {
    const row = clone({ ...record, revision: ++revision }), previous = projectionTail
    const result = scoped(async () => { await previous; await onProjection(row) })
    projectionTail = result.catch(() => { projectionFailures++; if (!quiet) projection.send({ type: 'PUBLISH_FAILED' }) })
    return result
  }
  // a500: a failed publish leaves the parent's copy stale for that row; the exit is to publish the whole current state again.
  // The closing lifts only when every row was acknowledged and no other publish failed meanwhile; otherwise the next entry tries again.
  let resyncing = null
  const resync = () => resyncing ??= (async () => {
    const failures = projectionFailures
    projection.send({ type: 'REQUEST' })
    try {
      for (const row of fullProjection()) await publish(row, { quiet: true })
      projection.send({ type: projectionFailures === failures ? 'RESYNC_DONE' : 'RESYNC_FAILED' })
    } catch { projection.send({ type: 'RESYNC_FAILED' }) } finally { resyncing = null }
  })()
  const settingsProjection = () => ({ type: 'settings', epochs: Object.fromEntries(epochs), list: settings.list(), configurations: Object.fromEntries(settings.list().map(({ id }) => [id, settings.configuration(id)])), ...backgroundAgent.projection(), ...memoryBudget.projection() })
  const fullProjection = () => [...baseProjection(), ...[...secretRequests.items.keys()].map(id => ({ type: 'secret', value: secretRequests.get(id) })),
    ...[...ownerQuestions.items.values()].map(item => ({ type: 'question', value: item }))]
  const baseProjection = () => [{ ...settingsProjection() }, { type: 'onboarding', value: onboarding.snapshot() }, { type: 'auth', value: harnessAuth.list() }, { type: 'subscription', value: subscriptions.status() }]
  secretRequests.watch(event => { if (initialized) publish({ type: 'event', value: event }) })
  secretRequests.watchCredentials(value => { if (initialized) publish({ type: 'credential', value }) })
  secretRequests.watchRecovery(value => { if (initialized) publish({ type: 'credentialRecovery', value }) })
  ownerQuestions.watch(event => publish({ type: 'event', value: event }))
  const dispatch = (method, params, actor) => {
    return track(() => effectScope.run({ effects: new Set() }, async () => {
        try { const result = await handlers[method](params, actor); return result === undefined ? null : clone(result) }
        finally {
          for (const row of initialized ? baseProjection() : [settingsProjection()]) publish(row)
          const { effects } = effectScope.getStore()
          while (effects.size) await Promise.allSettled([...effects])
          if (projectionBehind()) throw usageError('USAGE_PROJECTION_UNAVAILABLE')
        }
      }))
  }
  const initializeSubscriptions = async ({ restore = false } = {}) => {
    if (!settingsReady || subscriptionInitializing || stopped) throw usageError('USAGE_INITIALIZATION_ORDER', 409)
    subscriptionInitializing = true
    await subscriptions.initialize({ readOnly: restore }); subscriptionReady = true
    return { type: 'subscription', value: subscriptions.status(), revision }
  }
  return {
    initializeSubscriptions,
    async initializeSettings({ restore = false } = {}) {
      if (settingsReady || settingsInitializing || stopped) throw usageError('USAGE_ALREADY_INITIALIZED', 409)
      settingsInitializing = true
      await settings.initialize({ readOnly: restore })
      await Promise.all([backgroundAgent.initialize(), rateLimitFallback.initialize(), memoryBudget.initialize()])
      settingsReady = true
      return clone({ ...settingsProjection(), revision })
    },
    async initialize({ restore = false, handoff = null } = {}) {
      if (!settingsReady || initialized || initializing || stopped) throw usageError('USAGE_INITIALIZATION_ORDER', 409)
      initializing = true
      const state = handoff === null ? null : volatileState(handoff)
      if (!subscriptionReady) await initializeSubscriptions({ restore })
      await bots.refresh?.()
      await onboarding.initialize({ readOnly: restore })
      await secretRequests.initialize({ readOnly: restore })
      await ownerQuestions.initialize({ readOnly: restore })
      if (state) {
        // a487n: a handoff from an older child may carry a feature this child no longer has (webPush); only the ids of this child's own list are taken.
        for (const [id, epoch] of state.epochs) if (epochs.has(id)) epochs.set(id, epoch)
        if (Object.hasOwn(settings, 'routingEpoch')) settings.routingEpoch = epochs.get('routing')
        for (const [id, code] of state.errors) if (epochs.has(id)) settings.setError(id, { code })
        harnessAuth.sessions = state.sessions; harnessAuth.receipts = state.receipts
        // An older child kept the setup login in its own field; it becomes the driver's receipt for the chosen AI.
        if (state.onboardingAuth && onboarding.state.harness && onboarding.state.authSession && !harnessAuth.receipts.has(onboarding.state.harness)) {
          harnessAuth.adopt(onboarding.state.harness, onboarding.state.authSession); harnessAuth.receipts.set(onboarding.state.harness, state.onboardingAuth)
        }
        onboarding.restore()
      }
      await cli.probeAll()
      initialized = true; accepting = true
    },
    async request(method, params, actor) {
      validateUsageRequest(method, params, actor)
      if (projectionBehind() && initialized && accepting && !stopped) await resync()
      assertOpen(method, actor); params = clone(params); actor = { ...actor }
      return dispatch(method, params, actor)
    },
    callback(method, params, actor) {
      try {
        validateUsageRequest(method, params, actor)
        if (method !== 'settings.setError' || actor.kind !== 'system' || stopped || quiesced || !pending.size) throw usageError('USAGE_CALLBACK_UNAVAILABLE')
      } catch (error) { return Promise.reject(error) }
      return dispatch(method, params, actor)
    },
    async quiesce() {
      if (!initialized || stopped) throw usageError('USAGE_UNAVAILABLE')
      accepting = false; quiesced = false; const captured = ++wave
      while (pending.size) await Promise.allSettled([...pending])
      quiesced = !accepting && !stopped && wave === captured
      return quiesced
    },
    resume() { if (stopped || !initialized) throw usageError('USAGE_UNAVAILABLE'); wave++; quiesced = false; accepting = true },
    exportState() {
      if (!initialized || !quiesced || pending.size) throw usageError('USAGE_NOT_QUIESCED', 409)
      return clone({ schema: 'bellteam.usage-volatile.v1', epochs: [...epochs], errors: [...settings.errors].map(([id, error]) => [id, error.code]),
        sessions: [...harnessAuth.sessions], receipts: [...harnessAuth.receipts].map(([h, value]) => [h, receipt(value, harnessAuth.sessions.get(h))]),
        onboardingAuth: null })
    },
    *snapshot() {
      if (!initialized || stopped) throw usageError('USAGE_UNAVAILABLE')
      const captured = revision
      for (const row of fullProjection()) yield clone({ ...row, revision: captured })
    },
    close() {
      if (!quiesced || pending.size) throw usageError('USAGE_NOT_QUIESCED', 409)
      secretRequests.close()
      stopped = true; accepting = false; harnessAuth.sessions.clear(); harnessAuth.receipts.clear(); onboarding.auth = null
    },
  }
}


export function usageHandoffValid(value) {
  try { volatileState(value); return true } catch { return false }
}
