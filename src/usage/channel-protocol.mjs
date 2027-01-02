import { isAbsolute } from 'node:path'
import { HARNESS, HARNESS_KIND, GUIDE_BOT_ID } from '../onboarding.mjs'
import { usageError, validateUsageActor } from './process-schema.mjs'
import { usageProjectionRecordValid } from './projection.mjs'
import { backgroundHarnesses, backgroundRecordValid, backgroundModelsValid, backgroundSelectionValid } from './background-agent-settings.mjs'
import { memoryBudgetRecordValid } from './memory-budget-settings.mjs'
import { INSTALL_IDS } from './harness-cli-notice.mjs'

export const object = value => value && typeof value === 'object' && !Array.isArray(value)
export const exact = (value, keys) => object(value) && Object.keys(value).sort().join(',') === keys.split(',').sort().join(',')
// The only parent callback a live usage effect may make (settings apply records its own error).
export const USAGE_CALLBACK_METHODS = Object.freeze(['settings.setError'])
export const check = (value, code = 'USAGE_IPC_INVALID') => { if (!value) throw usageError(code) }
export const contextValid = value => exact(value, 'generation,rootId,kind,method,mode,actor,continuation')
  && typeof value.generation === 'string' && value.generation.length > 0 && value.generation.length <= 200
  && typeof value.rootId === 'string' && /^[1-9][0-9]{0,15}$/.test(value.rootId) && Number.isSafeInteger(Number(value.rootId))
  && ['root', 'callback', 'control'].includes(value.kind) && typeof value.method === 'string'
  && (value.mode === null || ['settings', 'subscriptions', 'services', 'restore'].includes(value.mode))
  && validateUsageActor(value.actor) && typeof value.continuation === 'boolean'
export const sameContext = (left, right) => contextValid(left) && contextValid(right)
  && ['generation', 'rootId', 'kind', 'method', 'mode', 'continuation'].every(key => left[key] === right[key])
  && left.actor.kind === right.actor.kind && left.actor.botId === right.actor.botId
export const ackValid = value => exact(value, 'acknowledged') && value.acknowledged === true
export const marker = value => exact(value, 'streamed,collection,count') && value.streamed === true && typeof value.collection === 'boolean'
  && Number.isSafeInteger(value.count) && value.count >= 0 && (value.collection || value.count === 1)
export const publicationValid = value => exact(value, 'phase,row') && ['seed', 'snapshot', 'update'].includes(value.phase) && usageProjectionRecordValid(value.row)
// a399 (module-ipc.md): effect results are data the other half only reads; a field a newer body adds is not refused.
export const usageKnownHarness = harness => harness === null || Object.hasOwn(HARNESS_KIND, harness)
const metadata = value => object(value) && Object.hasOwn(value, 'harness') && typeof value.id === 'string' && typeof value.name === 'string' && usageKnownHarness(value.harness)
const text = value => typeof value === 'string'
const named = (value, required, optional = []) => object(value) && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...required, ...optional].includes(key))
const authActions = {
  'auth.status': ['status', 'cancel'], 'auth.start': ['start', 'cancel', 'status'], 'auth.input': ['respond', 'input', 'cancel'], 'auth.cancel': ['cancel'], 'auth.remove': ['cancel', 'logout'],
  // The setup roots drive the same HarnessAuth: a status poll closes a finished login (cancel); select starts, install starts after the CLI arrives.
  'onboarding.status': ['status', 'cancel'], 'onboarding.select': ['start', 'cancel', 'status'], 'onboarding.input': ['respond', 'input', 'cancel'], 'onboarding.start': ['status', 'cancel'],
  'onboarding.install': ['start', 'cancel', 'status'], 'onboarding.authStart': ['start', 'cancel', 'status'],
}
const INPUT_KEYS = ['Enter', 'Up', 'Down', 'Left', 'Right', 'Escape', 'Tab', 'Backspace', 'Ctrl+C', 'Space']
// action `input`: a session, and exactly one of {text, submit?} or {key}; none of text/submit/key on any other action.
const inputParamsValid = params => params.action !== 'input'
  ? !['text', 'submit', 'key'].some(key => Object.hasOwn(params, key))
  : text(params.session_id) && params.session_id.length > 0 && Object.hasOwn(params, 'text') !== Object.hasOwn(params, 'key')
    && (Object.hasOwn(params, 'text') ? typeof params.text === 'string' && params.text.length > 0 && params.text.length <= 8192 && !params.text.includes('\0')
      && (!Object.hasOwn(params, 'submit') || typeof params.submit === 'boolean')
      : !Object.hasOwn(params, 'submit') && INPUT_KEYS.includes(params.key))
const allowed = {
  'backgroundAgent.models': ['settings.updateBackgroundAgent'], 'backgroundAgent.probe': ['settings.updateBackgroundAgent'], 'backgroundAgent.changed': ['settings.updateBackgroundAgent'],
  'memoryBudget.changed': ['settings.updateMemoryBudget'],
  'settings.changed': ['settings.update', 'settings.updateRouting'], 'onboarding.ensureGuide': ['onboarding.select'],
  'onboarding.prepareStartup': ['onboarding.prepareStartup'], 'onboarding.startConversation': ['onboarding.start'],
  'secret.created': ['secrets.create'], 'question.created': ['questions.create'],
  'secret.completed': ['secrets.submit', 'secrets.cancel'], 'question.answered': ['questions.answer'],
  'subscription.setupTest': ['subscriptions.runSetupTest'], 'rooms.read': ['secrets.create'],
}
export function usageEffectValid(method, params, context, rootParams = {}) {
  if (!contextValid(context)) return false
  // a451 (usage/harness-cli.md): the child names only a harness; the parent owns every installer command.
  if (method === 'cli.probe' || method === 'cli.install') {
    if (!exact(params, 'harness') || !INSTALL_IDS.includes(params.harness)) return false
    const probing = method === 'cli.probe'
    if (probing && context.kind === 'control') return Object.hasOwn(HARNESS, params.harness)
      && context.method === 'initialize' && ['services', 'restore'].includes(context.mode)
    if (context.kind !== 'root') return false
    if (context.method === 'onboarding.install') return Object.hasOwn(HARNESS_KIND, params.harness)
    return (probing ? ['harnessCli.install', 'harnessCli.recheck'] : ['harnessCli.install']).includes(context.method) && params.harness === rootParams.harness
  }
  if (method === 'members.read') return exact(params, '') && (context.kind === 'control' && context.method === 'initialize' && ['services', 'restore'].includes(context.mode)
    || context.kind === 'root' && ['secrets.create', 'questions.create', 'onboarding.prepareStartup'].includes(context.method))
  if (context.kind !== 'root') return false
  // A setup root (onboarding.*) names no harness of its own for status/input; the setup login is always the '1st' one.
  const setup = context.method.startsWith('onboarding.')
  if (method === 'auth.prepareAccount') return (exact(params, 'harness,slot') || exact(params, 'harness,slot,tokenFile') && params.tokenFile === true) && params.harness === 'claude'
    && ['1st', '2nd'].includes(params.slot) && (setup ? params.slot === '1st' : params.harness === rootParams.harness && params.slot === (rootParams.slot ?? '1st'))
    && (setup || ['auth.start', 'auth.status', 'auth.input', 'auth.cancel', 'auth.remove'].includes(context.method)) && !Object.hasOwn(rootParams, 'terminalId')
  // Claude's login is the slot's token file: deleted by the accounts port, from the remove root only (owner), for the root's own slot.
  if (method === 'auth.removeAccountLogin') return exact(params, 'harness,slot') && context.method === 'auth.remove' && context.actor.kind === 'owner'
    && params.harness === 'claude' && params.harness === rootParams.harness && params.slot === (rootParams.slot ?? '1st') && !Object.hasOwn(rootParams, 'terminalId')
  if (method === 'auth.geminiWebReady') return (exact(params, '') || exact(params, 'members') && params.members === true) && context.method === 'auth.geminiWebRow'
  if (method === 'auth.listAccounts') return exact(params, '')
    && (setup || ['auth.start', 'auth.status', 'auth.input'].includes(context.method) && rootParams.harness === 'claude') && !Object.hasOwn(rootParams, 'terminalId')
  if (method === 'auth.call') return named(params, ['harness', 'action'], ['session_id', 'relogin', 'expected_binding', 'expected_prompt_digest', 'response', 'configuration_root', 'login', 'token_file', 'terminalId', 'text', 'submit', 'key', 'allowed_providers'])
    && inputParamsValid(params)
    // OpenCode signs in only to the trial provider.
    && (params.harness === 'opencode-machine'
      // A setup root names no harness of its own.
      ? (setup || rootParams.harness === 'opencode') && Array.isArray(params.allowed_providers) && params.allowed_providers.join() === 'google-ai-plan'
      : !Object.hasOwn(params, 'allowed_providers'))
    // A terminal call is the Owner's, names exactly the root's terminal, and carries no server path; a root without a terminal never names one.
    && Object.hasOwn(params, 'terminalId') === Object.hasOwn(rootParams, 'terminalId')
    && (!Object.hasOwn(params, 'terminalId') || text(params.terminalId) && params.terminalId === rootParams.terminalId && context.actor.kind === 'owner'
      && !['configuration_root', 'login', 'token_file'].some(key => Object.hasOwn(params, key)))
    && Object.hasOwn(params, 'login') === Object.hasOwn(params, 'token_file')
    && (!Object.hasOwn(params, 'login') || params.login === 'oauth_token' && (setup || rootParams.harness === 'claude')
      && params.harness === HARNESS.claude && typeof params.token_file === 'string' && isAbsolute(params.token_file) && !params.token_file.includes('\0'))
    && [...Object.values(HARNESS_KIND), 'opencode-machine'].includes(params.harness) && authActions[context.method]?.includes(params.action)
    && (context.method !== 'auth.start' || params.action !== 'status'
      || params.harness === 'antigravity-cli' && rootParams.antigravityRelogin === true)
    // select and install ask status only for Claude, whose token login opens a new sign-in on every start.
    && (!['onboarding.select', 'onboarding.install'].includes(context.method) || params.action !== 'status' || [HARNESS.claude, 'opencode-machine'].includes(params.harness))
    && (params.harness !== 'antigravity-cli' || (!context.method.startsWith('auth.') || rootParams.harness === 'antigravity')
      && (!Object.hasOwn(params, 'relogin') || context.actor.kind === 'owner' && context.method === 'auth.start'
        && params.action === 'start' && rootParams.antigravityRelogin === true && params.relogin === true))
    && (!params.session_id || text(params.session_id)) && (!Object.hasOwn(params, 'relogin') || typeof params.relogin === 'boolean')
    && (!Object.hasOwn(params, 'configuration_root') || (setup || rootParams.harness === 'claude') && params.harness === HARNESS.claude
      && typeof params.configuration_root === 'string' && isAbsolute(params.configuration_root) && !params.configuration_root.includes('\0'))
    && (params.action !== 'respond' || object(params.expected_binding) && text(params.expected_prompt_digest) && object(params.response))
  if (!allowed[method]?.includes(context.method)) return false
  if (method === 'backgroundAgent.models') return exact(params, 'harness') && backgroundHarnesses.includes(params.harness) && params.harness === rootParams.harness
  if (method === 'backgroundAgent.probe') return backgroundSelectionValid(params) && ['harness', 'model', 'reasoningEffort'].every(key => params[key] === rootParams[key])
  if (method === 'backgroundAgent.changed') return exact(params, 'configuration') && backgroundRecordValid(params.configuration)
    && params.configuration.selection !== null && ['harness', 'model', 'reasoningEffort'].every(key => params.configuration.selection[key] === rootParams[key])
  if (method === 'memoryBudget.changed') return exact(params, 'configuration') && memoryBudgetRecordValid(params.configuration)
    && ['limitGb', 'softPercent', 'holdPercent', 'idleMinutes'].every(key => params.configuration.settings[key] === rootParams[key])
  if (method === 'settings.changed') return exact(params, 'id,configuration,epoch') && (context.method === 'settings.updateRouting' ? params.id === 'routing' : params.id === rootParams.id) && object(params.configuration) && Number.isSafeInteger(params.epoch) && params.epoch >= 0
  if (method === 'onboarding.ensureGuide') return exact(params, 'harness') && Object.hasOwn(HARNESS_KIND, params.harness) && params.harness === rootParams.harness
  if (method === 'onboarding.prepareStartup') return exact(params, 'botId,text') && params.botId === rootParams.botId && text(params.text)
  if (method === 'onboarding.startConversation') return exact(params, 'botId,message') && params.botId === GUIDE_BOT_ID && text(params.message)
  if (method === 'rooms.read') return exact(params, '')
  if (method === 'subscription.setupTest') return exact(params, 'botId') && params.botId === rootParams.botId
  if (method === 'secret.created' || method === 'question.created') return exact(params, 'item') && params.item?.botId === context.actor.botId
    && usageProjectionRecordValid({ type: method === 'secret.created' ? 'secret' : 'question', value: params.item, revision: 0 })
  return named(params, ['botId', 'message'], ['cloneId']) && text(params.botId) && text(params.message)
    && (!Object.hasOwn(params, 'cloneId') || text(params.cloneId))
}
export function usageEffectResultValid(method, value) {
  if (method === 'cli.probe') return exact(value, 'installed,version,source') && typeof value.installed === 'boolean'
    && (value.version === null || text(value.version)) && ['user', 'image', null].includes(value.source)
  if (method === 'cli.install') return exact(value, 'version') && text(value.version)
  if (method === 'backgroundAgent.models') return backgroundModelsValid(value)
  if (method === 'backgroundAgent.probe') return exact(value, 'refused') && typeof value.refused === 'boolean'
  if (method === 'members.read') return Array.isArray(value) && value.every(metadata)
  if (method === 'onboarding.ensureGuide') return metadata(value) && value.id === GUIDE_BOT_ID
  if (method === 'rooms.read') return Array.isArray(value) && value.every(room => object(room) && text(room.id) && Array.isArray(room.memberIds) && room.memberIds.every(text))
  if (method === 'auth.prepareAccount') return named(value, ['configurationRoot'], ['tokenFile'])
    && [value.configurationRoot, value.tokenFile ?? '/'].every(path => typeof path === 'string' && isAbsolute(path) && !path.includes('\0'))
  if (method === 'auth.geminiWebReady') return named(value, ['listed', 'login'], ['members']) && typeof value.listed === 'boolean' && (value.members === undefined || Number.isInteger(value.members) && value.members >= 0) && (value.login === null || exact(value.login, 'state,notice') && ['ready', 'login_required'].includes(value.login.state) && (value.login.notice === null || typeof value.login.notice === 'string'))
  if (method === 'auth.removeAccountLogin') return exact(value, 'harness,slot,loggedIn') && value.harness === 'claude' && ['1st', '2nd'].includes(value.slot) && value.loggedIn === false
  if (method === 'auth.listAccounts') return exact(value, 'harnesses') && Array.isArray(value.harnesses) && value.harnesses.length <= 1
    && value.harnesses.every(row => exact(row, 'harness,slots') && row.harness === 'claude' && Array.isArray(row.slots) && row.slots.length <= 2
      && row.slots.every(slot => exact(slot, 'slot,loggedIn,label') && ['1st', '2nd'].includes(slot.slot)
        && (slot.loggedIn === null || typeof slot.loggedIn === 'boolean') && (slot.label === null || typeof slot.label === 'string'))
      && new Set(row.slots.map(slot => slot.slot)).size === row.slots.length)
  if (method === 'auth.call') return named(value, ['structuredContent'], ['isError', 'reloginSupported']) && object(value.structuredContent) && (!Object.hasOwn(value, 'isError') || typeof value.isError === 'boolean')
    && (!Object.hasOwn(value, 'reloginSupported') || typeof value.reloginSupported === 'boolean')
  if (method === 'subscription.setupTest') return text(value) && value.trim().length > 0
  return Object.hasOwn(allowed, method) && value === null
}
