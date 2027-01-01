import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import guide from '../config/setup-guide.json' with { type: 'json' }
import { HARNESS, HARNESS_KIND, GUIDE_BOT_ID, settingReady } from './onboarding.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'
import { runtimeEnvironment } from './runtime-home.mjs'
import { usageError } from './usage/process-schema.mjs'
import { usageEffectResultValid, usageKnownHarness } from './usage/channel-protocol.mjs'
import { createCliEffects } from './usage-cli-effects.mjs'

const metadata = ({ id, name, harness }) => ({ id, name, harness: harness ?? null })
const complete = async attempt => {
  try { const value = await attempt; await attempt?.completion; return value }
  catch (error) { await Promise.allSettled([attempt?.completion]); throw error }
}
const unavailable = () => { throw usageError('USAGE_EFFECT_UNAVAILABLE') }

// Auth effects run for the auth.* roots and for the unified onboarding roots (HarnessAuth is the one driver; Onboarding only calls it).
const ONBOARDING_AUTH_ROOTS = ['onboarding.select', 'onboarding.status', 'onboarding.input', 'onboarding.start', 'onboarding.install', 'onboarding.authStart']
const authRoot = method => method.startsWith('auth.') || ONBOARDING_AUTH_ROOTS.includes(method)
const INPUT_KEYS = ['Enter', 'Up', 'Down', 'Left', 'Right', 'Escape', 'Tab', 'Backspace', 'Ctrl+C', 'Space']
// Live-PTY input: session_id plus exactly one of {text, submit?} or {key}; the fields are not valid for any other action.
function liveInputValid(params) {
  const typed = ['text', 'submit', 'key'].filter(key => Object.hasOwn(params, key))
  if (params.action !== 'input') return !typed.length
  if (typeof params.session_id !== 'string' || !params.session_id) return false
  if (Object.hasOwn(params, 'key')) return typed.length === 1 && INPUT_KEYS.includes(params.key)
  return Object.hasOwn(params, 'text') && typeof params.text === 'string' && (!Object.hasOwn(params, 'submit') || typeof params.submit === 'boolean')
}

const antigravityReloginPlatform = ['linux', 'darwin'].includes(process.platform)
function supportsAntigravityRelogin(connection) {
  const server = connection?.getServerVersion?.()
  if (server?.name !== 'aiterm') return false
  const version = /^(\d+)\.(\d+)\.(\d+)(?:\+[a-zA-Z0-9.-]+)?$/u.exec(server.version)
  return Boolean(version && (+version[1] > 0 || +version[2] > 70 || +version[2] === 70 && +version[3] >= 128))
}

// A terminal's own Aiterm: Antigravity relogin needs aiterm-mcp 0.70.155 on every OS (Elegg 2026-12-08; Aiterm gates the same number and
// answers REMOTE_AITERM_TOO_OLD below it, and the target os is not guaranteed). One constant, no per-OS table.
export const REMOTE_RELOGIN_MIN = Object.freeze([0, 70, 155])
export function remoteSupportsRelogin({ aitermVersion } = {}) {
  const version = /^(\d+)\.(\d+)\.(\d+)/u.exec(typeof aitermVersion === 'string' ? aitermVersion : '')
  if (!version) return false
  for (let index = 0; index < 3; index++) if (+version[index + 1] !== REMOTE_RELOGIN_MIN[index]) return +version[index + 1] > REMOTE_RELOGIN_MIN[index]
  return true
}

// The connected Aiterm is at or above `since` ("x.y.z").
export async function aitermAtLeast(client, since) {
  if (typeof client?.connect !== 'function') return false
  try { await client.connect() } catch { return false }
  const server = (client.sdk ?? client.client)?.getServerVersion?.()
  const have = server?.name === 'aiterm' && /^(\d+)\.(\d+)\.(\d+)/u.exec(server.version)
  if (!have) return false
  const want = since.split('.').map(Number), at = want.findIndex((part, index) => +have[index + 1] !== part)
  return at < 0 || +have[at + 1] > want[at]
}

export async function antigravityReloginAvailable(client) {
  if (!antigravityReloginPlatform || typeof client?.connect !== 'function') return false
  try { await client.connect() } catch { return false }
  return supportsAntigravityRelogin(client.sdk ?? client.client)
}

// opencode-setup.md "Start": the guide has no model, and an OpenCode seat needs one of a fuel it can use:
// the paid key's while the switch is on with a key, else the trial's. The catalog names each model's fuel.
export async function setGuideModel({ bots, models, keyReady }, bot, context) {
  if (bot.harness !== 'opencode') return
  const fuel = keyReady(bot.harness) ? 'credit' : 'trial'
  const catalog = (await complete(models?.list?.('opencode')))?.opencode
  const listed = catalog?.error ? [] : catalog?.models ?? []
  if (listed.some(item => item.id === bot.model && item.fuel === fuel)) return
  const model = listed.find(item => item.fuel === fuel)
  if (!model) throw usageError('BACKGROUND_AGENT_MODELS_UNAVAILABLE', 503)
  await complete(bots.update(bot.id, { model: model.id }, context))
}

// The caller owns validated channel context, actor authority and callback lifetime.
export function createUsageParentEffects({ getServices, getFeatures, seatRuntime, cli = null, probeMs = 20_000 }) {
  // a451: the parent runs the vendor installers for the usage child (runtime/user-cli-place.md). Built on first use.
  let cliEffects = cli
  // session_id -> { terminalId, revision }: the connection revision a remote login started on (wrong-target guard).
  const remoteLogins = new Map()
  const cliPort = () => cliEffects ??= createCliEffects()
  const readMember = async (bots, id, context) => {
    if (bots.readMember) return complete(bots.readMember(id, context))
    await complete(bots.refresh(context))
    const bot = bots.get(id)
    if (!bot) throw usageError('BOT_NOT_FOUND', 404)
    return bot
  }
  return async (method, params, context) => {
    const services = getServices()
    if (!services) unavailable()
    const { bots, rooms, transport, notifications, messenger } = services
    let result = null
    switch (method) {
      case 'settings.changed': {
        const features = getFeatures()
        if (typeof features?.onChange !== 'function') unavailable()
        await complete(features.onChange(params.id, params.configuration, { epoch: params.epoch }))
        break
      }
      case 'backgroundAgent.models': {
        if (typeof services.models?.list !== 'function') throw usageError('BACKGROUND_AGENT_MODELS_UNAVAILABLE')
        const catalog = (await complete(services.models.list(params.harness)))?.[params.harness]
        if (!catalog || catalog.error || !Array.isArray(catalog.models) || !catalog.models.length)
          throw usageError('BACKGROUND_AGENT_MODELS_UNAVAILABLE')
        result = catalog.models.map(({ id, efforts }) => ({ id, efforts }))
        break
      }
      case 'backgroundAgent.probe':
        // The limit lives here: no abort crosses the usage channel, and Windows cancels the whole PATCH at 30 s.
        result = { refused: await complete(services.backgroundSummary?.refused?.(params, { signal: AbortSignal.timeout(probeMs) })) === true }
        break
      case 'backgroundAgent.changed':
        try {
          if (typeof services.backgroundSummary?.configure !== 'function') throw usageError('BACKGROUND_AGENT_UNAVAILABLE')
          await complete(services.backgroundSummary.configure(params.configuration))
        } finally { services.notify?.({ type: 'settings', featureId: 'backgroundAgent' }) }
        break
      case 'memoryBudget.changed':
        services.notify?.({ type: 'settings', featureId: 'memoryBudget' })
        break
      case 'auth.prepareAccount': {
        if (params.harness !== 'claude' || !['1st', '2nd'].includes(params.slot) || !authRoot(context.method)) throw usageError('USAGE_EFFECT_INVALID')
        if (!services.accounts?.prepare) throw usageError('HARNESS_AUTH_ACCOUNTS_UNAVAILABLE')
        const prepared = await complete(services.accounts.prepare(params.harness, params.slot))
        // tokenFile only for a child that asked; an older child's result check accepts configurationRoot alone.
        result = { configurationRoot: prepared?.configurationRoot, ...(params.tokenFile === true && prepared?.tokenFile !== undefined ? { tokenFile: prepared.tokenFile } : {}) }
        break
      }
      case 'auth.removeAccountLogin': {
        if (params.harness !== 'claude' || !['1st', '2nd'].includes(params.slot) || !context.method.startsWith('auth.')) throw usageError('USAGE_EFFECT_INVALID')
        if (!services.accounts?.removeLogin) throw usageError('HARNESS_AUTH_ACCOUNTS_UNAVAILABLE')
        result = await complete(services.accounts.removeLogin(params.harness, params.slot))
        break
      }
      case 'auth.geminiWebReady': {
        if (context.kind !== 'root' || context.method !== 'auth.geminiWebRow') throw usageError('USAGE_EFFECT_INVALID')
        // The parent answers (gw06d): listed = MEMBER_HARNESSES has gemini-web, login = geminiWebSeat.ready. Without the reader: not listed.
        const answer = services.geminiWebReady ? await complete(services.geminiWebReady()) : null
        const listed = answer?.listed === true
        // members.read sends gemini-web as harness null for old-archive compatibility, so usage cannot count them: count from the parent's refreshed registry,
        // only when the child asks (an older usage validates exactly listed,login and would drop the whole row).
        const wantMembers = listed && params.members === true
        if (wantMembers) await complete(bots.refresh(context))
        result = { listed, login: listed && answer.login ? { state: answer.login.state, notice: answer.login.notice ?? null } : null,
          ...(wantMembers ? { members: [...bots.values()].filter(bot => bot.harness === 'gemini-web').length } : {}) }
        break
      }
      case 'auth.listAccounts': {
        if (context.kind !== 'root' || !['auth.start', 'auth.status', 'auth.input', ...ONBOARDING_AUTH_ROOTS].includes(context.method)) throw usageError('USAGE_EFFECT_INVALID')
        if (!services.accounts?.list) { result = { harnesses: [] }; break }
        let accounts
        try { accounts = await complete(services.accounts.list()) }
        catch (error) {
          if (error?.code !== 'EXECUTION_REQUEST_INVALID') throw error
          result = { harnesses: [] }
          break
        }
        const row = accounts?.harnesses?.find(value => value.harness === 'claude')
        result = row ? { harnesses: [{ harness: 'claude', slots: row.slots.map(({ slot, loggedIn, label }) => ({ slot, loggedIn, label })) }] } : { harnesses: [] }
        break
      }
      case 'auth.call': {
        const keys = ['harness', 'action', 'session_id', 'relogin', 'expected_binding', 'expected_prompt_digest', 'response', 'configuration_root', 'login', 'token_file', 'terminalId', 'text', 'submit', 'key', 'allowed_providers']
        const harness = params.harness === 'antigravity-cli' && authRoot(context.method) ? 'antigravity'
          : params.harness === 'opencode-machine' && authRoot(context.method) ? 'opencode'
          : Object.keys(HARNESS).find(key => HARNESS[key] === params.harness)
        if (!harness || Object.keys(params).some(key => !keys.includes(key)) || !liveInputValid(params)) throw usageError('USAGE_EFFECT_INVALID')
        const { terminalId, ...auth } = params
        // Remote terminal (2026-12-08 ruling): the target is resolved here, from terminals, on EVERY call; usage never holds SSH data.
        let remote = null
        if (terminalId !== undefined) {
          const port = services.terminals?.connection
          try { remote = await complete(port.resolveAuthTarget({ terminalId })) } catch { throw usageError('HARNESS_AUTH_TERMINAL_UNAVAILABLE', 503) }
          if (!remote?.remote || remote.revision === undefined) throw usageError('HARNESS_AUTH_TERMINAL_UNAVAILABLE', 503)
          // A running login belongs to the connection revision it started on; any other revision (or a session this process never saw) is a different target.
          if (params.session_id !== undefined) {
            const bound = remoteLogins.get(params.session_id)
            if (!bound || bound.terminalId !== terminalId || bound.revision !== remote.revision) { remoteLogins.delete(params.session_id); throw usageError('HARNESS_AUTH_REMOTE_TARGET_CHANGED', 409) }
          }
        }
        let bot
        if (terminalId !== undefined) bot = undefined
        else if (context.method.startsWith('onboarding.')) bot = await readMember(bots, GUIDE_BOT_ID, context)
        else {
          await complete(bots.refresh(context))
          bot = [...bots.values()].find(value => value.harness === harness)
          if (bot) bot = await readMember(bots, bot.id, context)
        }
        const cwd = bot ? bots.projectPath?.(bot.id) ?? bot.project : undefined
        if (bot && !cwd) unavailable()
        const client = transport?.client
        if (!client?.call) unavailable()
        const relogin = harness === 'antigravity' && params.relogin === true
        const lease = relogin && !remote ? client.pin?.() : null
        const receiver = lease ?? client
        try {
          let options
          if (remote) {
            if (relogin && !remoteSupportsRelogin(remote)) throw usageError('HARNESS_AUTH_RELOGIN_UNSUPPORTED', 409)
            options = receiver.authOptions?.() ?? { env: runtimeEnvironment() }
          } else if (relogin) {
            let connection
            if (antigravityReloginPlatform) {
              try { connection = await receiver.prepareAuthConnection?.() }
              catch (error) {
                if (error?.code === 'AITERM_AUTH_CONNECTION_UNCONFIRMED') throw error
              }
            }
            if (!supportsAntigravityRelogin(connection)) throw usageError('HARNESS_AUTH_RELOGIN_UNSUPPORTED', 409)
            options = { expectedAuthConnection: connection }
          } else options = receiver.authOptions?.() ?? { env: runtimeEnvironment() }
          const value = await complete(receiver.call('agent_auth', { ...auth, ...(remote ? { remote: remote.remote } : {}), ...(cwd && !remote ? { cwd } : {}) }, options))
          result = { structuredContent: value?.structuredContent, ...(Object.hasOwn(value ?? {}, 'isError') ? { isError: value.isError } : {}),
            ...(remote && harness === 'antigravity' ? { reloginSupported: remoteSupportsRelogin(remote) } : {}) }
          if (remote) {
            const session = value?.structuredContent?.session_id
            if (params.session_id !== undefined) remoteLogins.delete(params.session_id)
            if (typeof session === 'string' && session) remoteLogins.set(session, { terminalId, revision: remote.revision })
          }
        } catch (error) {
          if (relogin && error?.code === 'AITERM_AUTH_CONNECTION_UNCONFIRMED' && error.effect === 'not_issued')
            throw usageError('HARNESS_AUTH_RELOGIN_CONNECTION_CHANGED', 409)
          throw error
        } finally { lease?.release() }
        break
      }
      case 'members.read':
        await complete(bots.refresh(context))
        // A harness usage does not know (gemini-web) would invalidate the whole answer, older archives included, so it is sent as null.
        // The row stays: usage looks members up by id (a gemini-web Bot's fallback seat runs onboarding.prepareStartup).
        // Also null for an id an older usage module refuses with the whole list (the table's olderUsageRefusesId).
        result = [...bots.values()].map(metadata).map(row => usageKnownHarness(row.harness) && !HARNESS_TABLE[row.harness]?.olderUsageRefusesId ? row : { ...row, harness: null })
        break
      case 'rooms.read':
        await complete(rooms.refresh(context))
        result = [...rooms.values()].map(({ id, memberIds }) => ({ id, memberIds: [...memberIds] }))
        break
      case 'onboarding.ensureGuide': {
        if (!Object.hasOwn(HARNESS_KIND, params.harness)) throw usageError('USAGE_EFFECT_INVALID')
        await complete(bots.refresh(context))
        const bot = bots.has(GUIDE_BOT_ID)
          ? await complete(bots.update(GUIDE_BOT_ID, { harness: params.harness }, context))
          : await complete(bots.create({ ...guide, harness: params.harness }, { ...context, id: GUIDE_BOT_ID }))
        result = metadata(bot)
        break
      }
      case 'onboarding.prepareStartup': {
        if (params.botId !== GUIDE_BOT_ID) throw usageError('USAGE_EFFECT_INVALID')
        const bot = await readMember(bots, params.botId, context)
        if (seatRuntime?.membersProject) await complete(seatRuntime.membersProject('project.appendInstructions', { botId: bot.id, text: params.text }))
        else {
          const project = bots.projectPath?.(bot.id) ?? bot.project
          if (!project) unavailable()
          await appendFile(join(project, 'AGENTS.md'), params.text)
        }
        break
      }
      case 'onboarding.startConversation':
        if (params.botId !== GUIDE_BOT_ID) throw usageError('USAGE_EFFECT_INVALID')
        await setGuideModel({ bots, models: services.models, keyReady: settingReady(() => services.settings) },
          await readMember(bots, GUIDE_BOT_ID, context), context)
        await complete(messenger.enqueueUserTurn({ target: GUIDE_BOT_ID, message: params.message, recordUser: false }))
        break
      case 'secret.created': await complete(notifications.secret(params.item)); break
      case 'question.created': await complete(notifications.question(params.item)); break
      case 'secret.completed': case 'question.answered':
        await complete(messenger.enqueueUserTurn({ target: params.botId, message: params.message, ...(params.cloneId ? { cloneId: params.cloneId } : {}) }))
        break
      case 'subscription.setupTest': {
        const bot = await readMember(bots, params.botId, context)
        if (!transport.isIdle(bot.id)) throw usageError('SETUP_BOT_BUSY', 409)
        result = await complete(transport.setupTest(bot))
        break
      }
      case 'cli.probe': result = await cliPort().probe(params.harness); break
      case 'cli.install':
        result = await cliPort().install(params.harness)
        // Registered before usage learns the CLI is ready, so no seat starts without its MCP entries and hooks.
        await getServices().cliRegistration?.installed(params.harness)
        break
      default: throw usageError('USAGE_EFFECT_UNSUPPORTED')
    }
    if (!usageEffectResultValid(method, result)) throw usageError('USAGE_EFFECT_RESULT_INVALID', 502)
    return result
  }
}
