import { developerAccessAllowed as distributionDeveloperAccess } from '../distribution-profile.mjs'
import { rateLimitFallbackError, rateLimitFallbackInputValid, routingError, routingInputValid, ROUTING_FALLBACK_REASONS } from '../feature-settings.mjs'
import { json, readJson } from '../http-response.mjs'
import { SubscriptionAccessError } from '../subscriptions.mjs'
import { harnessAuthSlot, harnessAuthTerminalValid, HarnessAuthError } from '../harness-auth.mjs'
import { HARNESSES, GUIDE_BOT_ID, PROBED_BY_PARENT } from '../onboarding.mjs'
import { HARNESS_TABLE } from '../members/harness-table.mjs'
import guide from '../../config/setup-guide.json' with { type: 'json' }
import { backgroundAgentError, backgroundInputValid } from './background-agent-settings.mjs'
import { memoryBudgetError, memoryBudgetInputValid } from './memory-budget-settings.mjs'
import { cliNotice } from './harness-cli-notice.mjs'
import { errorText, localizeJsonText, message, resolveLocale } from './messages.mjs'
import { antigravityReloginAvailable, aitermAtLeast } from '../usage-parent-effects.mjs'

const GUIDE_TEXT_KEYS = { name: 'onboarding.guide.name', position: 'onboarding.guide.position', profileText: 'onboarding.guide.profileText',
  personality: 'onboarding.guide.personality', speechStyle: 'onboarding.guide.speechStyle', role: 'onboarding.guide.role' }

// The sign-in sentences execution writes (in Japanese) into a model list's error; every other reason stays the generic sentence.
const SIGN_IN_KEYS = ['models.signIn.opencode', 'models.signIn.geminiWeb']

// GET /api/models is served by the common entrance; its per-CLI error sentences are restored here in the caller's language (F27).
export function localizingModelsResponse(response, acceptLanguage) {
  const locale = resolveLocale(acceptLanguage)
  if (locale === 'ja') return response
  let head
  return { writeHead: (status, headers) => { head = [status, headers] }, end: body => {
    const value = JSON.parse(body)
    for (const [name, { error, models }] of Object.entries(value.models ?? {})) {
      // OpenCode models name their fuel in display_name (opencode-seat.md); execution writes it in Japanese.
      for (const model of models ?? []) if (model.fuel) model.display_name = message(model.fuel === 'credit' ? 'models.fuel.credit' : 'models.fuel.trial', { name: model.display_name.replace(/（(?:Ultraお試し|APIキー|お試し|100ドル枠)）$/u, '') }, locale)
      if (!error) continue
      // The "not installed" family are catalog sentences; a probe still running and a failed list read are not, but a sign-in step is named.
      const signIn = SIGN_IN_KEYS.find(key => error.message.endsWith(`（${message(key)}）`))
      error.message = error.message === '確かめています' ? message('models.checking', {}, locale)
        : error.code === 'HARNESS_NOT_INSTALLED' ? JSON.parse(localizeJsonText(JSON.stringify(error.message), locale))
          : message(signIn ?? 'models.listFailed', { name }, locale)
    }
    const text = JSON.stringify(value)
    response.writeHead(head[0], { ...head[1], 'content-length': Buffer.byteLength(text) }); response.end(text)
  } }
}

// The Owner's app language for the message the Bot conversation gets (absent = ja); it comes from the header, never the body.
const ownerLocale = request => {
  const locale = resolveLocale(request.headers?.['accept-language'])
  return locale === 'ja' ? undefined : locale
}

export function createUsageApi({ onboarding, internal, notify, harnessAuth, settings, secretRequests, subscriptions, bots, transport, notifications, ownerQuestions, authMode, captureUsageContext, resolveSeat, backgroundSummary, readRoutingRuntime, developerAccessAllowed = distributionDeveloperAccess }) {
  // a374: the setup record crosses the usage IPC with its six fields; the notice for a retired AI is added here.
  // a451: an install takes minutes and is one long usage operation. Answer when it has visibly started (the parent copy shows busy) or has ended.
  const started = pending => {
    pending.catch(() => {})
    let timer
    return Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, 1500); timer.unref?.() })]).finally(() => clearTimeout(timer))
  }
  const handle = async (request, response, url) => {
    const context = method => captureUsageContext?.(request, method)
    // The asking clone comes only from the resolved seat (seat-clones SC8b); a body cloneId is dropped.
    const asked = async (request, limit) => {
      const { cloneId: _, ...body } = await readJson(request, limit) ?? {}
      const clone = resolveSeat ? (await resolveSeat(request))?.clone : null
      return clone ? { ...body, cloneId: clone.cloneId } : body
    }
    if (url.pathname === '/api/setup' && request.method === 'GET') {
      if (!onboarding) return json(response, 200, { phase: 'ready', harness: null, harnesses: [], guideBotId: null, complete: true, auth: null })
      // A fresh body has not asked about the parent-probed AIs yet: all while the user is still choosing (a card is offered only once its
      // probe answered), else the chosen one, which a restart forgot. Before the status, which reads that fact.
      const held = !internal && harnessAuth?.prepare ? onboarding.snapshot?.() : null
      const unprobed = held?.phase === 'select_harness' ? PROBED_BY_PARENT : held?.phase === 'authenticate' ? PROBED_BY_PARENT.filter(id => id === held.harness) : []
      for (const id of unprobed) await harnessAuth.prepare(id, () => context('harnessCli.recheck'))
      const setup = await onboarding.status(await context('onboarding.status'))
      return json(response, 200, setup)
    }
    if (url.pathname.startsWith('/api/setup/') && request.method === 'POST') {
      if (!onboarding) return json(response, 404, { error: 'NOT_FOUND' })
      if (internal && ['/api/setup/harness', '/api/setup/auth/start', '/api/setup/auth/input', '/api/setup/install'].includes(url.pathname)) return json(response, 403, { error: 'HARNESS_AUTH_OWNER_REQUIRED' })
      const body = await readJson(request, 16384)
      const actions = {
        '/api/setup/harness': async () => {
          const selected = await onboarding.select(body.harness, await context('onboarding.select'))
          await localizeGuide(request)
          if (selected?.install?.state === 'not_installed' && typeof onboarding.install === 'function') {
            try { await started(onboarding.install(await context('onboarding.install'))) } catch {}
            return typeof onboarding.snapshot === 'function' ? onboarding.snapshot() : selected
          }
          return selected
        },
        // opencode-seat.md "Google's data terms come first": an app that did not show them starts no trial sign-in.
        '/api/setup/auth/start': async () => {
          if (body?.terms_shown !== true) throw new HarnessAuthError('HARNESS_AUTH_TERMS_REQUIRED', 409, message('auth.openCode.termsRequired'))
          return onboarding.authStart(await context('onboarding.authStart'))
        },
        '/api/setup/auth/input': async () => onboarding.input(body, await context('onboarding.input')),
        '/api/setup/start': async () => onboarding.start(await context('onboarding.start'), ownerLocale(request)),
        '/api/setup/install': async () => { await started(onboarding.install(await context('onboarding.install'))); return onboarding.snapshot() },
        '/api/setup/complete': async () => onboarding.complete(internal ? body.botId : undefined, await context('onboarding.complete')),
      }
      if (!actions[url.pathname]) return json(response, 404, { error: 'NOT_FOUND' })
      const setup = await actions[url.pathname]()
      notify({ type: 'setup' })
      return json(response, 200, setup)
    }
    // 初期設定の後に、AIの公式認証をやり直す入口。認証が切れて全員が止まった時も、利用者がここから戻せる。
    const harnessAuthMatch = url.pathname.match(/^\/api\/harness-auth(?:\/([a-z]+)(?:\/(start|input|cancel|remove|install))?)?$/u)
    if (harnessAuthMatch) {
      if (!harnessAuth) return json(response, 404, { error: 'NOT_FOUND' })
      const [, harness, action] = harnessAuthMatch
      if (internal && request.method !== 'GET') return json(response, 403, { error: 'HARNESS_AUTH_OWNER_REQUIRED' })
      // Remote-terminal login (2026-12-08 ruling): ?terminalId=<id> names a registered terminal; Owner only, never with ?slot=, never for install/remove.
      const terminalIds = url.searchParams.getAll('terminalId')
      if (terminalIds.length) {
        if (internal) return json(response, 403, { error: 'HARNESS_AUTH_OWNER_REQUIRED' })
        if (terminalIds.length > 1 || !harness && (request.method !== 'GET' || action) || !harnessAuthTerminalValid(terminalIds[0]) || ['install'].includes(action))
          throw new HarnessAuthError('HARNESS_AUTH_TERMINAL_INVALID', 400, message('auth.terminalInvalid'))
        if (url.searchParams.has('slot')) throw new HarnessAuthError('HARNESS_AUTH_TERMINAL_SLOT_CONFLICT', 400, message('auth.terminalSlotConflict'))
      }
      if (!internal && !terminalIds.length && (harness === 'antigravity' || !harness && request.method === 'GET'))
        await harnessAuth.prepareAntigravity?.(() => context('harnessCli.recheck'))
      if (!internal && !terminalIds.length && (harness === 'opencode' || !harness && request.method === 'GET'))
        await harnessAuth.prepare?.('opencode', () => context('harnessCli.recheck'))
      if (harness === 'antigravity' && !terminalIds.length && !harnessAuth.list().harnesses.some(item => item.id === harness))
        throw new HarnessAuthError('CLI_INSTALL_UNSUPPORTED', 409, message('auth.antigravityInstallUnsupported'))
      const slots = url.searchParams.getAll('slot')
      if (slots.length > 1 || slots.length && !harness) throw new HarnessAuthError('HARNESS_AUTH_SLOT_INVALID', 400, message('auth.slotInvalid'))
      const options = terminalIds.length ? { terminalId: terminalIds[0] } : slots.length ? { slot: harnessAuthSlot(harness, slots[0]) } : {}
      if (action === 'install') {
        const entry = () => harnessAuth.list().harnesses.find(item => item.id === harness)
        if (!entry()) throw new HarnessAuthError('HARNESS_AUTH_HARNESS_INVALID', 400, message('auth.harnessInvalid'))
        if (request.method === 'POST') await started(harnessAuth.install(harness, await context('harnessCli.install')))
        else if (request.method !== 'GET') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
        if (!entry().install) throw new HarnessAuthError('CLI_INSTALL_UNSUPPORTED', 409, message('onboarding.installUnsupported'))
        return json(response, 200, { harness, install: entry().install })
      }
      // The module IPC carries only the code, so the parent writes the plain sentence from the state it already holds.
      const plain = async run => {
        try { return await run() } catch (error) {
          if (error?.code === 'HARNESS_NOT_INSTALLED') error.publicMessage = cliNotice(harness, harnessAuth.list().harnesses.find(item => item.id === harness)?.install?.state) ?? error.message
          const text = { HARNESS_AUTH_TERMINAL_UNAVAILABLE: 'auth.terminalUnavailable', HARNESS_AUTH_REMOTE_TARGET_CHANGED: 'auth.remoteTargetChanged' }[error?.code]
          if (text) error.publicMessage = message(text, {}, request.headers?.['accept-language'])
          if (error?.code === 'HARNESS_AUTH_RELOGIN_CONNECTION_CHANGED')
            error.publicMessage = message('auth.reloginConnectionChanged')
          throw error
        }
      }
      const withRelogin = async (supported, run, fallback) => {
        if (supported && await antigravityReloginAvailable(transport?.client)) {
          try { return await run() }
          catch (error) {
            if (error?.code !== 'USAGE_INPUT_INVALID' || error.outcome !== 'not_accepted') throw error
          }
        }
        return fallback()
      }
      // usage does not know OpenCode members (they reach it as harness null), so the parent counts them.
      const openCode = list => ({ ...list, harnesses: list.harnesses.map(row => row.id !== 'opencode' ? row
        : { ...row, members: [...bots?.values() ?? []].filter(bot => bot.harness === 'opencode').length }) })
      // usage offers sign-out from the release the table names; the connected Aiterm is only known here.
      const signOut = async row => {
        const since = HARNESS_TABLE[row.id ?? row.harness]?.logoutSinceAiterm
        return terminalIds.length || !row.removable || !since || since === 'any' || await aitermAtLeast(transport?.client, since) ? row : { ...row, removable: false }
      }
      // opencode-seat.md "Google's data terms come first": an app that did not show them starts no trial sign-in. No state is kept.
      if (request.method === 'POST' && action === 'start' && harness === 'opencode'
        && (await readJson(request, 4096).catch(() => null))?.terms_shown !== true)
        throw new HarnessAuthError('HARNESS_AUTH_TERMS_REQUIRED', 409, message('auth.openCode.termsRequired'))
      if (request.method === 'GET' && !action) {
        if (harness) return json(response, 200, await signOut(await plain(async () => harnessAuth.status(harness, await context('auth.status'), options))))
        // A terminal's list is its own official CLIs: the Body's install state and a missing local agy do not apply to it.
        if (terminalIds.length) {
          const local = new Map(harnessAuth.list().harnesses.map(row => [row.id, row]))
          const rows = HARNESSES.map(({ id, name }) => {
            const { signInTerms, logoutSinceAiterm } = HARNESS_TABLE[id]
            const { install, ...row } = local.get(id) ?? { id, name, members: 0, startWarning: null, reloginSupported: true }
            // A terminal signs out with its own Aiterm, which refuses when it is older than the release.
            return { ...row, removable: logoutSinceAiterm !== 'unreleased', ...(signInTerms ? { startTerms: message(`${signInTerms}Terminal`) } : {}) }
          })
          return json(response, 200, openCode({ harnesses: rows }))
        }
        const held = harnessAuth.list()
        const counted = openCode(await withRelogin(!internal && harnessAuth.listWithAntigravityRelogin && held.harnesses.some(row => row.id === 'antigravity'),
          async () => harnessAuth.listWithAntigravityRelogin(await context('auth.list')), () => held))
        const listed = { ...counted, harnesses: await Promise.all(counted.harnesses.map(signOut)) }
        // gw06e: the gemini-web row exists only when the parent says so (pull); an older parent, an older usage or a failed read leaves it out.
        if (internal || !harnessAuth.geminiWebRow) return json(response, 200, listed)
        const row = await harnessAuth.geminiWebRow(await context('auth.geminiWebRow')).catch(() => null)
        return json(response, 200, row ? { ...listed, harnesses: [...listed.harnesses, row] } : listed)
      }
      // A terminal's Aiterm decides relogin support itself (the parent checks its version and answers 409 HARNESS_AUTH_RELOGIN_UNSUPPORTED).
      if (terminalIds.length && request.method === 'POST' && action === 'start' && harness === 'antigravity')
        return json(response, 200, await plain(async () => harnessAuth.start(harness, await context('auth.start'), { ...options, antigravityRelogin: true })))
      if (request.method === 'POST' && action === 'start' && harness === 'antigravity') {
        const start = async selected => harnessAuth.start(harness, await context('auth.start'), selected)
        return json(response, 200, await plain(() => withRelogin(harnessAuth.listWithAntigravityRelogin,
          () => start({ ...options, antigravityRelogin: true }), () => start(options))))
      }
      if (request.method === 'POST' && action === 'input') return json(response, 200, await plain(async () => harnessAuth.input(harness, await readJson(request, 16384), await context('auth.input'), options)))
      if (request.method === 'POST' && action) return json(response, 200, await plain(async () => harnessAuth[action](harness, await context('auth.' + action), options)))
      return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    }
    if (url.pathname === '/api/settings' && request.method === 'GET') {
      const backgroundAgent = settings?.hasBackgroundAgent?.() ? await settings.backgroundAgentConfiguration() : null
      const memoryBudget = settings?.hasMemoryBudget?.() ? await settings.memoryBudgetConfiguration() : null
      return json(response, 200, {
        settings: settings?.list() ?? [],
        ...(backgroundAgent ? { backgroundAgent } : {}),
        // A real run of the saved choice was refused by the account's plan (memory only, execution's read-only answer).
        ...(backgroundAgent?.revision && backgroundSummary?.refusedRevision?.() === backgroundAgent.revision
          ? { backgroundAgentNotice: message('backgroundAgent.modelRefused', {}, request.headers?.['accept-language']) } : {}),
        ...(memoryBudget ? { memoryBudget } : {}),
        ...(settings?.backgroundAgentUnknown?.() ? { backgroundAgentNotice: message('backgroundAgent.unknownHarness', {}, request.headers?.['accept-language']) } : {}),
      })
    }
    if (url.pathname === '/api/settings/rateLimitFallback') {
      if (!['GET', 'PATCH'].includes(request.method)) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      if (internal) throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_OWNER_REQUIRED', 403)
      if (!settings?.rateLimitFallback || !settings.updateRateLimitFallback) throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_UNAVAILABLE', 503)
      let rateLimitFallback
      try {
        if (request.method === 'GET') {
          rateLimitFallback = await settings.rateLimitFallback({ usageContext: await context('settings.rateLimitFallback') })
        } else {
          if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? ''))
            throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_INPUT_INVALID')
          const input = await readJson(request, 192 * 1024)
          if (!rateLimitFallbackInputValid(input)
            || !developerAccessAllowed && input.patterns.some(({ steps: [home] }) => home.harness === 'gemini-web')) throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_INPUT_INVALID')
          rateLimitFallback = await settings.updateRateLimitFallback(input, { usageContext: await context('settings.updateRateLimitFallback') })
        }
      } catch (error) {
        if (['INVALID_JSON', 'REQUEST_TOO_LARGE'].includes(error.message)) throw rateLimitFallbackError('RATE_LIMIT_FALLBACK_INPUT_INVALID')
        if (error.code?.startsWith('RATE_LIMIT_FALLBACK_')) throw rateLimitFallbackError(error.code, error.status)
        throw error
      }
      return json(response, 200, { rateLimitFallback })
    }
    if (url.pathname === '/api/settings/backgroundAgent') {
      if (request.method !== 'PATCH') return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      if (internal) return json(response, 403, { error: 'BACKGROUND_AGENT_OWNER_REQUIRED' })
      if (!settings?.updateBackgroundAgent || !settings.hasBackgroundAgent?.()) throw backgroundAgentError('BACKGROUND_AGENT_UNAVAILABLE', 503)
      if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '')) throw backgroundAgentError('BACKGROUND_AGENT_INPUT_INVALID')
      let input
      try { input = await readJson(request, 4096) }
      catch (error) {
        if (['INVALID_JSON', 'REQUEST_TOO_LARGE'].includes(error.message)) throw backgroundAgentError('BACKGROUND_AGENT_INPUT_INVALID')
        throw error
      }
      if (!backgroundInputValid(input)) throw backgroundAgentError('BACKGROUND_AGENT_INPUT_INVALID')
      let configuration
      try { configuration = await settings.updateBackgroundAgent(input, { usageContext: await context('settings.updateBackgroundAgent') }) }
      catch (error) {
        if (error.code?.startsWith('BACKGROUND_AGENT_')) throw backgroundAgentError(error.code, error.status)
        throw error
      }
      return json(response, 200, { backgroundAgent: configuration })
    }
    if (url.pathname === '/api/settings/memoryBudget') {
      if (!['GET', 'PATCH'].includes(request.method)) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      if (internal) throw memoryBudgetError('MEMORY_BUDGET_OWNER_REQUIRED', 403)
      if (!settings?.updateMemoryBudget || !settings.hasMemoryBudget?.()) throw memoryBudgetError('MEMORY_BUDGET_UNAVAILABLE', 503)
      let memoryBudget
      try {
        if (request.method === 'GET') {
          memoryBudget = await settings.memoryBudgetConfiguration()
        } else {
          if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '')) throw memoryBudgetError('MEMORY_BUDGET_INPUT_INVALID')
          const input = await readJson(request, 4096)
          if (!memoryBudgetInputValid(input)) throw memoryBudgetError('MEMORY_BUDGET_INPUT_INVALID')
          if (input.softPercent >= input.holdPercent) throw memoryBudgetError('MEMORY_BUDGET_THRESHOLD_ORDER_INVALID')
          memoryBudget = await settings.updateMemoryBudget(input, { usageContext: await context('settings.updateMemoryBudget') })
        }
      } catch (error) {
        if (['INVALID_JSON', 'REQUEST_TOO_LARGE'].includes(error.message)) throw memoryBudgetError('MEMORY_BUDGET_INPUT_INVALID')
        if (error.code?.startsWith('MEMORY_BUDGET_')) throw memoryBudgetError(error.code, error.status)
        throw error
      }
      return json(response, 200, { memoryBudget })
    }
    if (url.pathname === '/api/settings/routing') {
      if (!['GET', 'PATCH'].includes(request.method)) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      if (internal) return json(response, 403, { error: 'SETTINGS_FEATURE_OWNER_ONLY', message: message('settings.ownerRequired', {}, request.headers?.['accept-language']) })
      if (!settings) return json(response, 404, { error: 'NOT_FOUND' })
      const locale = resolveLocale(request.headers?.['accept-language'])
      const composeRuntime = routing => {
        const hasAnyKey = Boolean(routing.providers?.typesafe?.configured || routing.providers?.gemini?.configured)
        const enabled = hasAnyKey && Boolean(routing.features?.roomRouting || routing.features?.cloneOffload)
        const effectivePrimary = !enabled ? null : routing.providers?.[routing.priority]?.configured ? routing.priority : routing.priority === 'typesafe' ? 'gemini' : 'typesafe'
        let snap = null
        try { snap = readRoutingRuntime?.() ?? null } catch { snap = null }
        if (!snap) {
          return { state: enabled ? 'normal' : 'inactive', activeProvider: effectivePrimary, fallbackFrom: null, fallbackReason: null, cooldownUntil: null, message: null }
        }
        const reason = ROUTING_FALLBACK_REASONS.includes(snap.fallbackReason) ? snap.fallbackReason : null
        const fallbackKeys = {
          quota: 'routing.fallback.quota',
          rate_limit: 'routing.fallback.rate_limit',
          auth: 'routing.fallback.auth',
          timeout: 'routing.fallback.timeout',
          server_error: 'routing.fallback.server_error',
        }
        return {
          state: ['inactive', 'normal', 'fallback', 'unavailable'].includes(snap.state) ? snap.state : enabled ? 'normal' : 'inactive',
          activeProvider: snap.activeProvider ?? effectivePrimary,
          fallbackFrom: snap.fallbackFrom ?? null,
          fallbackReason: reason,
          cooldownUntil: typeof snap.cooldownUntil === 'string' ? snap.cooldownUntil : null,
          message: reason ? message(fallbackKeys[reason], {}, locale) : null,
        }
      }
      const readCurrent = async () => {
        const routing = settings.routing ? await settings.routing({ usageContext: await context('settings.routing') }) : settings.routingPublic()
        return { ...routing, runtime: composeRuntime(routing) }
      }
      try {
        if (request.method === 'GET') {
          return json(response, 200, { routing: await readCurrent() })
        }
        if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '')) throw routingError('ROUTING_INPUT_INVALID', 400)
        const input = await readJson(request, 32768)
        if (!routingInputValid(input)) throw routingError('ROUTING_INPUT_INVALID', 400)
        const updated = await settings.updateRouting(input, { usageContext: await context('settings.updateRouting') })
        notify?.({ type: 'settings', featureId: 'routing' })
        return json(response, 200, { routing: { ...updated.routing, runtime: composeRuntime(updated.routing) }, setting: updated.setting })
      } catch (error) {
        if (['INVALID_JSON', 'REQUEST_TOO_LARGE'].includes(error.message)) {
          return json(response, 400, { error: 'ROUTING_INPUT_INVALID', message: message('routing.inputInvalid', {}, locale) })
        }
        if (error.code === 'ROUTING_REVISION_CONFLICT') {
          const routing = error.routing ? { ...error.routing, runtime: composeRuntime(error.routing) } : await readCurrent().catch(() => null)
          return json(response, 409, { error: 'ROUTING_REVISION_CONFLICT', message: message('routing.revisionConflict', {}, locale), ...(routing ? { routing } : {}) })
        }
        if (error.code === 'ROUTING_INPUT_INVALID') {
          return json(response, 400, { error: 'ROUTING_INPUT_INVALID', message: message('routing.inputInvalid', {}, locale) })
        }
        if (error.code === 'ROUTING_KEY_REQUIRED') {
          return json(response, 400, { error: 'ROUTING_KEY_REQUIRED', message: message('routing.keyRequired', {}, locale) })
        }
        throw error
      }
    }
    const settingsMatch = url.pathname.match(/^\/api\/settings\/([A-Za-z]+)$/u)
    if (settingsMatch && request.method === 'PATCH') {
      if (!settings) return json(response, 404, { error: 'NOT_FOUND' })
      const body = await readJson(request, 32768)
      // SEC-173 (b): the internal (seat) listener never changes the Cloudflare Access authorizer; only the Owner's public route does.
      if (internal && settingsMatch[1] === 'cloudflare') return json(response, 403, { error: 'SETTINGS_FEATURE_OWNER_ONLY', message: message('settings.ownerRequired') })
      // The key spends money: the Owner's choice alone, no seat turns it on or changes it.
      if (settingsMatch[1] === 'openCodeCredit' && internal) return json(response, 403, { error: 'SETTINGS_FEATURE_OWNER_ONLY', message: message('settings.ownerRequired') })
      const botId = internal ? body.botId : undefined
      if (internal) delete body.botId
      const setting = await settings.update(settingsMatch[1], body, { secretRequests, botId, allowSecretValues: !internal, usageContext: await context('settings.update') })
      return json(response, 200, { setting })
    }
    if (url.pathname.startsWith('/api/subscription')) {
      if (!subscriptions) return json(response, 503, { error: 'SUBSCRIPTION_NOT_CONFIGURED' })
      // a540: the server checks, keeps and overlays nothing about money; the apps check their own store. refresh stays for installed apps (same fixed answer).
      if (request.method === 'GET' && url.pathname === '/api/subscription')
        return json(response, 200, { subscription: await subscriptions.current(await context('subscriptions.current')) })
      if (request.method === 'POST' && url.pathname === '/api/subscription/refresh')
        return json(response, 200, { subscription: await subscriptions.refresh({}, await context('subscriptions.refresh')) })
      if (request.method === 'POST' && url.pathname === '/api/subscription/setup-test') {
        if (onboarding && !onboarding.snapshot().complete) return json(response, 409, { error: 'SETUP_GUIDE_REQUIRED', message: message('setup.guideRequired') })
        const { botId } = await readJson(request, 4096)
        await bots.refresh?.()
        const bot = bots.get(botId)
        if (!bot) return json(response, 404, { error: 'BOT_NOT_FOUND' })
        if (!transport.isIdle(bot.id)) throw new SubscriptionAccessError('SETUP_BOT_BUSY', 409, message('setup.botBusy'))
        return json(response, 200, await subscriptions.runSetupTest(bot.id, () => transport.setupTest(bot), await context('subscriptions.runSetupTest')))
      }
      return json(response, 404, { error: 'NOT_FOUND' })
    }
    if (url.pathname.startsWith('/api/notifications')) {
      if (!notifications) return json(response, 404, { error: 'NOT_FOUND' })
      if (request.method === 'GET' && url.pathname === '/api/notifications') {
        const options = {}
        for (const key of ['attemptId', 'before', 'deviceOffset']) if (url.searchParams.has(key)) {
          const value = url.searchParams.get(key)
          options[key] = key === 'deviceOffset' ? /^\d+$/u.test(value) ? Number(value) : NaN : value
        }
        return json(response, 200, await notifications.status(options))
      }
      if (url.pathname.startsWith('/api/notifications/android')) {
        if (request.method === 'GET' && url.pathname === '/api/notifications/android') return json(response, 200, await notifications.androidStatus())
        if (request.method === 'POST' && url.pathname === '/api/notifications/android/devices') {
          const body = await readJson(request, 8192)
          // a540: no proof of payment exists on the server; a client that still sends one is refused as before.
          if (body && typeof body === 'object' && Object.hasOwn(body, 'proof')) throw Object.assign(new Error('PUSH_DEVICE_INVALID'), { code: 'PUSH_DEVICE_INVALID' })
          return json(response, 200, await notifications.androidRegister(body))
        }
        if (request.method === 'POST' && url.pathname === '/api/notifications/android/unregister') return json(response, 200, await notifications.androidUnregister(await readJson(request, 4096)))
        return json(response, 404, { error: 'NOT_FOUND' })
      }
      if (request.method === 'POST' && url.pathname === '/api/notifications/devices')
        return json(response, 200, await notifications.register(await readJson(request, 32768)))
      if (request.method === 'POST' && url.pathname === '/api/notifications/unregister')
        return json(response, 200, await notifications.unregister(await readJson(request, 4096)))
      return json(response, 404, { error: 'NOT_FOUND' })
    }
    if (url.pathname.startsWith('/api/secret-requests')) {
      if (!secretRequests) return json(response, 404, { error: 'NOT_FOUND' })
      if (request.method === 'POST' && url.pathname === '/api/secret-requests' && internal) {
        return json(response, 201, { request: await secretRequests.create(await asked(request, 8192), await context('secrets.create')) })
      }
      const match = url.pathname.match(/^\/api\/secret-requests\/([a-f0-9-]+)(?:\/(submit|cancel|use))?$/u)
      if (!match) return json(response, 404, { error: 'NOT_FOUND' })
      const [, id, action] = match
      if (request.method === 'GET' && !action) return json(response, 200, { request: secretRequests.read ? await secretRequests.read(id, await context('secrets.get')) : secretRequests.get(id) })
      // 席（内側）から出来るのは、依頼したBotが自分の未入力の依頼を取り下げる事と、入力済みの値を自分の席のコマンドへ渡す事だけ。値の登録は、オーナーの画面の専用経路だけが受ける。
      if (internal && request.method === 'POST' && action === 'use') {
        if (!secretRequests.useValue || !resolveSeat) return json(response, 503, { error: 'SECRET_USE_UNAVAILABLE' })
        // The user is the seat resolved at ingress, never body.botId. A fork never runs a command (Owner 2026-11-10: no project writes).
        const seat = await resolveSeat(request)
        if (!seat?.botId) return json(response, 403, { error: 'BELLTEAM_SEAT_UNRESOLVED' })
        if (seat.fork) return json(response, 403, { error: 'FORK_PROJECT_WRITE_REFUSED' })
        const body = await readJson(request, 65536)
        return json(response, 200, { result: await secretRequests.useValue(id, { command: body?.command, args: body?.args, botId: seat.botId, ...(seat.clone ? { cwd: seat.clone.cloneDir, ...(seat.clone.terminalId && { terminalId: seat.clone.terminalId }) } : {}) }) })
      }
      if (internal && request.method === 'POST' && action === 'cancel') {
        const body = await readJson(request, 8192)
        return json(response, 200, { request: await secretRequests.withdraw(id, body?.botId, await context('secrets.withdraw')) })
      }
      if (request.method !== 'POST' || !action || internal) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      if (authMode(request) !== 'local' && !request.socket.encrypted && request.headers['x-forwarded-proto'] !== 'https') {
        return json(response, 426, { error: 'SECRET_HTTPS_REQUIRED' })
      }
      if (!request.headers['content-type']?.startsWith('application/json')
        || request.headers['sec-fetch-site'] === 'cross-site') {
        return json(response, 400, { error: 'SECRET_REQUEST_INVALID' })
      }
      const body = await readJson(request, 131072)
      const locale = ownerLocale(request)
      const result = action === 'submit'
        ? await secretRequests.submit(id, body?.source === undefined ? body?.value : body, await context('secrets.submit'), locale)
        : await secretRequests.cancel(id, await context('secrets.cancel'), locale)
      return json(response, 200, { request: result })
    }
    if (url.pathname.startsWith('/api/owner-questions')) {
      if (!ownerQuestions) return json(response, 404, { error: 'NOT_FOUND' })
      if (request.method === 'POST' && url.pathname === '/api/owner-questions' && internal) {
        return json(response, 201, { question: await ownerQuestions.create(await asked(request, 65536), await context('questions.create')) })
      }
      const match = url.pathname.match(/^\/api\/owner-questions\/([a-f0-9-]+)(?:\/(answer))?$/u)
      if (!match) return json(response, 404, { error: 'NOT_FOUND' })
      const [, id, action] = match
      if (request.method === 'GET' && !action) return json(response, 200, { question: ownerQuestions.read ? await ownerQuestions.read(id, await context('questions.get')) : ownerQuestions.get(id) })
      if (request.method !== 'POST' || !action || internal) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
      const { locale: _, ...input } = await readJson(request, 65536) ?? {}
      const locale = ownerLocale(request)
      return json(response, 200, { question: await ownerQuestions.answer(id, locale ? { ...input, locale } : input, await context('questions.answer')) })
    }
    return false
  }
  // The app's language (Accept-Language) reaches the setup and auth answers here: success texts and typed-error texts that match the catalog are restored in that locale.
  // The guide is seeded in Japanese; a caller in another language gets the fields still holding the seed in its own (renamed fields stay).
  const localizeGuide = async request => {
    const locale = resolveLocale(request.headers?.['accept-language']), bot = bots?.get(GUIDE_BOT_ID)
    if (locale === 'ja' || !bot) return
    const changes = Object.entries(GUIDE_TEXT_KEYS)
      .filter(([field]) => (field === 'position' ? bot.assignment ?? bot.position : bot[field]) === guide[field])
      .map(([field, key]) => [field === 'position' ? 'assignment' : field, message(key, {}, locale)])
    if (changes.length) await bots.update(bot.id, Object.fromEntries(changes))
  }
  return async (request, response, url) => {
    const locale = resolveLocale(request.headers?.['accept-language'])
    if (!/^\/api\/(setup|harness-auth|settings|notifications)(\/|$)/u.test(url.pathname)) return handle(request, response, url)
    // A typed error crossed the usage IPC as its code alone; its sentence is restored here, in Japanese too.
    const explain = error => { const text = errorText(error, locale); if (text && !error.publicMessage) error.publicMessage = text; throw error }
    if (locale === 'ja') return handle(request, response, url).catch(explain)
    const localized = { writeHead: (status, headers) => { localized.head = [status, headers] },
      end: body => { const text = localizeJsonText(body, locale); const [status, headers] = localized.head; response.writeHead(status, { ...headers, 'content-length': Buffer.byteLength(text) }); response.end(text) } }
    try { return await handle(request, localized, url) }
    catch (error) { explain(error) }
  }
}
