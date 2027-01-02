import { EventEmitter } from 'node:events'
import { rateLimitFallbackError } from '../feature-settings.mjs'
import { terminalOs } from './process-schema.mjs'
import { CLI_HARNESSES } from '../usage-cli-effects.mjs'
import { INSTALL_IDS } from './harness-cli-notice.mjs'
import { HARNESS_TABLE } from '../members/harness-table.mjs'

// Request context is a parent-captured capability; caller fields never grant authority.
export function createUsageFacade({ request, projection, toolsDirectory }) {
  const events = new EventEmitter()
  const call = (method, params, context) => request(method, params, context)
  // An older usage child refuses locale before accepting; ask once more without it (ja text), so body and usage update in either order.
  const localized = (locale, send) => locale === undefined ? send({}) : send({ locale }).catch(error => {
    if (error?.code !== 'USAGE_INPUT_INVALID' || error.outcome !== 'not_accepted') throw error
    return send({})
  })
  const fallbackCall = async (method, params, context) => {
    try { return await call(method, params, context) }
    catch (error) {
      if (error?.code === 'USAGE_INPUT_INVALID' && error.outcome === 'not_accepted')
        throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_UNAVAILABLE', 503)
      throw error
    }
  }
  const authTarget = (harness, options) => ({ harness, ...(options.slot === undefined ? {} : { slot: options.slot }), ...(options.terminalId === undefined ? {} : { terminalId: options.terminalId }) })
  const withoutPath = ({ path, ...item }) => item
  const cards = kind => ({
    get: id => projection.get(kind, id),
    read: (id, context) => call(kind === 'secret' ? 'secrets.get' : 'questions.get', { id }, context),
    timeline: target => projection.timeline(kind, target),
    timelineView: target => projection.timelineView(kind, target),
    watch(listener) { events.on(kind, listener); return () => events.off(kind, listener) },
  })
  const cliState = id => {
    const install = projection.auth()?.harnesses?.find(item => item.id === id)?.install
    return install ? { harness: id, state: install.state, version: install.version, source: install.source, busy: install.busy } : null
  }
  const cliList = () => Object.fromEntries(INSTALL_IDS.filter(id => !HARNESS_TABLE[id].probedByParent || cliState(id)).map(id => [id, cliState(id)]))
  const cliLast = new Map()
  const facade = {
    settings: {
      list: () => projection.list(), configuration: id => projection.configuration(id),
      rateLimitFallback: (options = {}) => fallbackCall('settings.rateLimitFallback', {}, options.usageContext),
      updateRateLimitFallback: (input, options = {}) => fallbackCall('settings.updateRateLimitFallback', input, options.usageContext),
      routing: (options = {}) => call('settings.routing', {}, options.usageContext),
      updateRouting: (input, options = {}) => call('settings.updateRouting', input, options.usageContext),
      routingRuntimeConfig: (options = {}) => call('settings.routingRuntimeConfig', {}, options.usageContext),
      hasBackgroundAgent: () => projection.hasBackgroundAgent(),
      backgroundAgentUnknown: () => projection.backgroundAgentUnknown(),
      backgroundAgentConfiguration: async () => projection.backgroundAgent(),
      updateBackgroundAgent: (input, options = {}) => call('settings.updateBackgroundAgent', input, options.usageContext),
      hasMemoryBudget: () => projection.hasMemoryBudget(),
      memoryBudgetConfiguration: async () => projection.memoryBudget(),
      memoryBudgetSync: () => projection.memoryBudget(),
      updateMemoryBudget: (input, options = {}) => call('settings.updateMemoryBudget', input, options.usageContext),
      routingState: () => ({ enabled: projection.configuration('routing').enabled, epoch: projection.epoch('routing') }),
      configurationState: id => ({ configuration: projection.configuration(id), epoch: projection.epoch(id) }),
      update: (id, input, options = {}) => call('settings.update', { id, input }, options.usageContext),
      setError: (id, error, options = {}) => call('settings.setError', { id, epoch: options.epoch, error: error ? { code: /^[A-Z_0-9]+$/u.test(error.code ?? '') ? error.code : 'FEATURE_APPLY_FAILED', ...(error.recovered === true ? { recovered: true } : {}) } : null }, options.usageContext),
    },
    onboarding: {
      snapshot: () => projection.onboarding(), status: context => call('onboarding.status', {}, context),
      select: (harness, context) => call('onboarding.select', { harness }, context),
      input: (input, context) => call('onboarding.input', { input }, context),
      authStart: context => call('onboarding.authStart', {}, context),
      start: (context, locale) => localized(locale, extra => call('onboarding.start', extra, context)), install: context => call('onboarding.install', {}, context),
      complete: (_, context) => call('onboarding.complete', {}, context),
      prepareStartup: (bot, context) => call('onboarding.prepareStartup', { botId: bot.id }, context),
    },
    harnessAuth: {
      // The AIs the parent asks the box about from Settings (an older usage module refuses the id; that is no error).
      async prepare(harness, context) {
        if (!CLI_HARNESSES.includes(harness) || cliState(harness)) return
        try { await call('harnessCli.recheck', { harness }, await context()) }
        catch (error) {
          if (error?.code !== 'USAGE_INPUT_INVALID' || error.outcome !== 'not_accepted') throw error
        }
      },
      prepareAntigravity(context) { return this.prepare('antigravity', context) },
      list: () => projection.auth(),
      geminiWebRow: context => call('auth.geminiWebRow', {}, context),
      listWithAntigravityRelogin: context => call('auth.list', { antigravityRelogin: true }, context),
      status: (harness, context, options = {}) => call('auth.status', authTarget(harness, options), context),
      start: (harness, context, options = {}) => call('auth.start', {
        ...authTarget(harness, options), ...(options.antigravityRelogin === true ? { antigravityRelogin: true } : {}),
      }, context),
      input: (harness, input, context, options = {}) => call('auth.input', { ...authTarget(harness, options), input }, context),
      cancel: (harness, context, options = {}) => call('auth.cancel', authTarget(harness, options), context),
      remove: (harness, context, options = {}) => call('auth.remove', authTarget(harness, options), context),
      install: (harness, context) => call('harnessCli.install', { harness }, context),
    },
    // a451 (usage/harness-cli.md): the parent window on the AI CLI facts, answered from the copy the child pushes (the `install` of the auth row).
    harnessCli: {
      get: id => cliState(id), list: () => cliList(), installed: () => cliList(),
      watch(listener) { events.on('harnessCli', listener); return () => events.off('harnessCli', listener) },
      recheck: (harness, context) => call('harnessCli.recheck', { harness }, context),
    },
    secretRequests: {
      ...cards('secret'), toolsDirectory,
      create: ({ botId, ...input }, context) => call('secrets.create', input, context),
      // An older usage child refuses os before accepting; ask once more without it (Mac text) so body and usage update in either order.
      requestTerminalKey: ({ os, ...input }, context) => os === undefined ? call('secrets.requestTerminalKey', input, context)
        : call('secrets.requestTerminalKey', { ...input, os }, context).catch(error => {
          if (error?.code !== 'USAGE_INPUT_INVALID' || error.outcome !== 'not_accepted' || !terminalOs(os)) throw error
          return call('secrets.requestTerminalKey', input, context)
        }),
      currentCredential: (scope, context) => call('secrets.current', { scope }, context),
      unbindCredential: (handle, scope, context) => call('secrets.unbind', { handle, scope }, context),
      revokeTerminalRequests: (scope, context) => call('secrets.revokeTerminalRequests', { scope }, context),
      submit: (id, value, context, locale) => localized(locale, extra => call('secrets.submit', { id, value, ...extra }, context)),
      resolveValue: (id, context) => call('secrets.resolveRequest', { id }, context),
      bindCredential: (id, scope, context) => call('secrets.bind', { id, scope }, context),
      credential: (handle, target, context) => call('secrets.credential', { handle, context: target }, context),
      replaceCredential: (handle, id, target, context) => call('secrets.replace', { handle, id, context: target }, context),
      async withResolved(handle, target, consume, context) {
        let value = await call('secrets.resolve', { handle, context: target }, context)
        try { return await consume(value) } finally { value = null }
      },
      watchCredentials(listener) { events.on('credential', listener); return () => events.off('credential', listener) },
      watchRecovery(listener) { events.on('credentialRecovery', listener); return () => events.off('credentialRecovery', listener) },
      putCredential: (scope, value, context) => call('secrets.put', { scope, value }, context),
      eraseCredential: (scope, context) => call('secrets.erase', { scope }, context),
      refreshCredentials: context => call('secrets.refresh', {}, context),
      cancel: (id, context, locale) => localized(locale, extra => call('secrets.cancel', { id, ...extra }, context)),
      withdraw: (id, botId, context) => call('secrets.withdraw', { id }, context),
      notifyOwnerGuide: (id, context) => call('secrets.notifyOwnerGuide', { id }, context),
      // secret-mirror.md: status changes of the projected requests, never a value or a path.
      watchLifecycle(listener) { events.on('secretLifecycle', listener); return () => events.off('secretLifecycle', listener) },
      pending: () => projection.pendingSecrets().map(withoutPath),
    },
    ownerQuestions: {
      ...cards('question'),
      create: ({ botId, ...input }, context) => call('questions.create', input, context),
      answer: (id, { locale, ...input }, context) => localized(locale, extra => call('questions.answer', { id, input: { ...input, ...extra } }, context)),
    },
    // a485: the home part; system calls from the body only. The answer's `row` is the guard's set, kept by the body.
    home: {
      handle: (params, context) => call('home.handle', params, context), sweep: (params, context) => call('home.sweep', params, context),
      setupCode: context => call('home.setupCode', {}, context), publish: context => call('home.publish', {}, context),
      console: (params, context) => call('home.console', params, context),
    },
    subscriptions: {
      status: () => projection.subscription(), current: context => call('subscriptions.current', {}, context),
      refresh: (input = {}, context) => call('subscriptions.refresh', input, context),
      completeSetup: (botId, context) => call('subscriptions.completeSetup', { botId }, context),
      runSetupTest: (botId, run, context) => call('subscriptions.runSetupTest', { botId }, context),
    },
    accept(row, generation, beforeNotify) {
      const before = row.type === 'secret' ? (() => { try { return projection.get('secret', row.value?.id).status } catch { return undefined } })() : undefined
      projection.accept(row, generation)
      const notify = () => {
        if (row.type === 'secret' && row.value.status !== before) {
          // A mirror listener must never break the usage projection.
          try { events.emit('secretLifecycle', { event: row.value.status === 'pending' ? 'created' : row.value.status, item: withoutPath(structuredClone(row.value)) }) } catch {}
        }
        if (row.type === 'credential') events.emit('credential', structuredClone(row.value))
        if (row.type === 'credentialRecovery') events.emit('credentialRecovery', structuredClone(row.value))
        if (row.type === 'auth') for (const { id } of row.value.harnesses) {
          const next = cliState(id), key = JSON.stringify(next)
          if (next && cliLast.get(id) !== key) { cliLast.set(id, key); events.emit('harnessCli', next) }
        }
        if (row.type === 'event') {
          if (row.value.topics.includes('requests')) events.emit('secret', structuredClone(row.value))
          if (row.value.topics.includes('questions')) events.emit('question', structuredClone(row.value))
        }
      }
      if (beforeNotify) return Promise.resolve().then(beforeNotify).then(notify)
      notify()
    },
  }
  return facade
}
