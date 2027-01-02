import { isDeepStrictEqual } from 'node:util'
import { canonicalFallbackPatterns, rateLimitFallbackRecordValid, routingPublicValid, routingRuntimeConfigValid } from '../feature-settings.mjs'
import { usageMethods } from './process-schema.mjs'
import { usageProjectionRecordValid, usageSettingValid, usageConfigurationValid, usageFeatureIdsValid } from './projection.mjs'
import { backgroundRecordValid } from './background-agent-settings.mjs'
import { memoryBudgetRecordValid } from './memory-budget-settings.mjs'
import { credentialDtoValid } from './secret-credentials.mjs'

const object = value => value && typeof value === 'object' && !Array.isArray(value)
const exact = (value, names) => object(value) && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key))
const record = (type, value) => usageProjectionRecordValid({ type, value, revision: 0 })
const named = (value, required, optional = []) => object(value) && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...required, ...optional].includes(key))
// terminal: Aiterm's live login screen (redacted there); only what the clients read is checked, so a field Aiterm adds later is not refused.
const terminalValid = value => object(value) && typeof value.screen === 'string' && value.screen.length <= 65536 && typeof value.alive === 'boolean'
  && (value.seq === undefined || Number.isSafeInteger(value.seq))
const auth = value => value === null || named(value, ['status', 'url', 'user_code', 'input_required', 'message', 'session_id', 'auth_ui'], ['terminal'])
  && ['waiting', 'authenticated', 'blocked', 'failed'].includes(value.status) && typeof value.input_required === 'boolean'
  && (!Object.hasOwn(value, 'terminal') || terminalValid(value.terminal))
// removable / startWarning ride on every snapshot (uniform sign-out and the relogin warning); a body older than this reads neither.
// startTerms rides on OpenCode's (opencode-seat.md).
const snapshotExtras = ['removable', 'startWarning', 'startTerms']
const extrasValid = value => (!Object.hasOwn(value, 'removable') || typeof value.removable === 'boolean')
  && (!Object.hasOwn(value, 'startWarning') || value.startWarning === null || typeof value.startWarning === 'string')
  && (!Object.hasOwn(value, 'startTerms') || typeof value.startTerms === 'string')
const timeline = (kind, value) => Array.isArray(value) && value.every(row => exact(row, ['id', 'kind', 'direction', 'at', 'message', 'sender', kind])
  && row.kind === kind && row.direction === 'incoming' && typeof row.message === 'string'
  && exact(row.sender, ['id', 'name']) && typeof row.sender.name === 'string' && record(kind === 'secret_request' ? 'secret' : 'question', row[kind]))

// a485: the home part's answers. `row` is the guard's set for the body; it is never a projection row (the body keeps it in memory).
// a540: no entitlement state; an older usage child still sends `states`, which is read and dropped.
const homeRow = value => object(value) && Object.keys(value).every(key => ['v', 'bound', 'enforced', 'hashes', 'states'].includes(key)) && ['v', 'bound', 'enforced', 'hashes'].every(key => Object.hasOwn(value, key)) && value.v === 1 && typeof value.bound === 'boolean' && typeof value.enforced === 'boolean'
  && object(value.hashes) && Object.values(value.hashes).every(id => typeof id === 'string')
const homeWithRow = (value, names) => object(value) && Object.keys(value).every(key => key === 'row' || names.includes(key)) && (!Object.hasOwn(value, 'row') || value.row === undefined || homeRow(value.row))
function homeResultValid(method, value) {
  if (method === 'home.handle') return homeWithRow(value, ['status', 'headers', 'body', 'setupNeeded']) && Number.isSafeInteger(value.status) && typeof value.body === 'string' && object(value.headers)
  if (method === 'home.sweep' || method === 'home.publish') return homeWithRow(value, [])
  if (method === 'home.setupCode') return exact(value, ['code', 'expiresAt', 'bound']) && typeof value.code === 'string' && typeof value.expiresAt === 'string' && typeof value.bound === 'boolean'
  return object(value) && Object.keys(value).length <= 8 // home.console: a small private answer for the host's user
}

// The channel validates a reply before it becomes a successful public business result.
export function usageResultValid(method, value, params = {}) {
  if (!Object.hasOwn(usageMethods, method)) return false
  if (method === 'settings.rateLimitFallback') return rateLimitFallbackRecordValid(value)
  if (method === 'settings.updateRateLimitFallback') return rateLimitFallbackRecordValid(value)
    // As sent (an older usage child) or with old Antigravity names rewritten.
    && (isDeepStrictEqual(value.patterns, params.patterns) || isDeepStrictEqual(value.patterns, canonicalFallbackPatterns(params.patterns)))
  if (method === 'settings.routing') return routingPublicValid(value)
  if (method === 'settings.updateRouting') return exact(value, ['routing', 'setting']) && routingPublicValid(value.routing) && usageSettingValid(value.setting) && value.setting.id === 'routing'
  if (method === 'settings.routingRuntimeConfig') return routingRuntimeConfigValid(value)
  if (method === 'settings.backgroundAgent') return backgroundRecordValid(value)
  if (method === 'settings.updateBackgroundAgent') return backgroundRecordValid(value) && value.selection !== null
    && ['harness', 'model', 'reasoningEffort'].every(key => value.selection[key] === params[key])
  if (method === 'settings.memoryBudget') return memoryBudgetRecordValid(value)
  if (method === 'settings.updateMemoryBudget') return memoryBudgetRecordValid(value)
    && ['limitGb', 'softPercent', 'holdPercent', 'idleMinutes'].every(key => value.settings[key] === params[key])
  if (method === 'settings.list') return Array.isArray(value) && usageFeatureIdsValid(value.map(item => item?.id)) && value.every(usageSettingValid)
  if (method === 'settings.configuration') return usageConfigurationValid(params.id, value)
  if (method === 'settings.update') return usageSettingValid(value) && value.id === params.id
  if (['settings.setError', 'onboarding.prepareStartup', 'secrets.notifyOwnerGuide'].includes(method)) return value === null
  if (method.startsWith('home.')) return homeResultValid(method, value)
  if (method === 'secrets.refresh') return exact(value, ['recoveryNeeded']) && typeof value.recoveryNeeded === 'boolean'
  if (['secrets.revokeTerminalRequests', 'secrets.erase'].includes(method)) return value === null
  if (method === 'secrets.requestTerminalKey') return exact(value, ['secretRequest']) && record('secret', value.secretRequest) && value.secretRequest.botId === null
  if (method === 'secrets.current') return value === null || exact(value, ['handle', 'revision', 'available', 'requestId'])
    && credentialDtoValid({ handle: value.handle, revision: value.revision, available: value.available }) && typeof value.requestId === 'string'
  if (method === 'harnessCli.install') return exact(value, ['state', 'version', 'source', 'busy', 'lastError', 'message', 'action', 'label']) && typeof value.message === 'string'
  if (method === 'harnessCli.recheck') return exact(value, ['harness', 'state', 'version', 'source', 'busy']) && value.harness === params.harness && typeof value.busy === 'boolean'
  if (method.startsWith('onboarding.')) return record('onboarding', value)
  if (method === 'auth.geminiWebRow') return value === null || object(value) && ['id', 'name', 'members', 'startWarning', 'reloginSupported'].every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => ['id', 'name', 'members', 'startWarning', 'reloginSupported', 'login'].includes(key))
    && value.id === 'gemini-web' && value.name === 'Gemini Web' && Number.isInteger(value.members) && value.startWarning === null && value.reloginSupported === false
    && (!Object.hasOwn(value, 'login') || exact(value.login, ['state', 'notice']) && ['ready', 'login_required'].includes(value.login.state) && (value.login.notice === null || typeof value.login.notice === 'string'))
  if (method === 'auth.list') return record('auth', value)
  if (method.startsWith('auth.')) {
    const slot = params.slot ?? '1st'
    const legacy = named(value, ['harness', 'auth'], snapshotExtras) && slot === '1st'
    const scoped = params.harness === 'claude' && named(value, ['harness', 'slot', 'account_label', 'auth'], snapshotExtras)
      && value.slot === slot && (value.account_label === null || typeof value.account_label === 'string')
    // A terminal's answer names the terminal (not a slot); reloginSupported rides along only for Antigravity's relogin.
    const terminal = typeof params.terminalId === 'string' && object(value) && value.terminalId === params.terminalId
      && Object.keys(value).every(key => ['harness', 'terminalId', 'reloginSupported', 'auth', ...snapshotExtras].includes(key))
      && ['harness', 'terminalId', 'auth'].every(key => Object.hasOwn(value, key))
      && (!Object.hasOwn(value, 'reloginSupported') || typeof value.reloginSupported === 'boolean')
    return (legacy || scoped || terminal) && extrasValid(value) && value.harness === params.harness && auth(value.auth)
  }
  if (['secrets.resolve', 'secrets.resolveRequest'].includes(method)) return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 16384 && !value.includes('\0')
  if (['secrets.bind', 'secrets.credential', 'secrets.replace', 'secrets.unbind', 'secrets.put'].includes(method)) return credentialDtoValid(value) && (!params.handle || value.handle === params.handle)
  if (method === 'secrets.timeline') return timeline('secret_request', value)
  if (method.startsWith('secrets.')) return record('secret', value) && (!params.id || value.id === params.id)
  if (method === 'questions.timeline') return timeline('owner_question', value)
  if (method.startsWith('questions.')) return record('question', value) && (!params.id || value.id === params.id)
  if (method === 'subscriptions.runSetupTest') return exact(value, ['subscription', 'reply']) && record('subscription', value.subscription) && typeof value.reply === 'string' && value.reply.trim().length > 0
  return method.startsWith('subscriptions.') && record('subscription', value)
}
