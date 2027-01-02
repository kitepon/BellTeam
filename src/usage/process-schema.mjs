import { rateLimitFallbackInputValid, routingInputValid } from '../feature-settings.mjs'
import { HARNESS_KIND } from '../onboarding.mjs'
import { backgroundInputValid } from './background-agent-settings.mjs'
import { memoryBudgetInputValid } from './memory-budget-settings.mjs'
import { credentialContextValid, credentialScopeValid } from './secret-credentials.mjs'
import { INSTALL_IDS } from './harness-cli-notice.mjs'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' && value.length > 0 && !value.includes('\0')
const id = value => text(value) && value.length <= 200
const feature = value => ['routing', 'callBridge', 'cloudflare', 'diagnostics', 'notifications', 'webPush', 'onePassword', 'thinkingDisplay', 'openCodeCredit'].includes(value)
const harness = value => Object.hasOwn(HARNESS_KIND, value)
const settingsHarness = value => INSTALL_IDS.includes(value)
const accountSlot = value => ['1st', '2nd'].includes(value)
// A remote terminal (registry id) is named instead of a slot: the two never travel together.
const terminalId = value => typeof value === 'string' && /^[\w.:-]{1,200}$/u.test(value)
const authTarget = (required, extra = {}) => value => shape(required, { slot: accountSlot, terminalId, ...extra })(value) && !(Object.hasOwn(value, 'slot') && Object.hasOwn(value, 'terminalId'))
export const terminalOs = value => ['macos', 'linux', 'windows'].includes(value)
const none = value => object(value) && Object.keys(value).length === 0
const shape = (required, optional = {}) => value => object(value)
  && Object.keys(value).every(key => Object.hasOwn(required, key) || Object.hasOwn(optional, key))
  && Object.entries(required).every(([key, valid]) => Object.hasOwn(value, key) && valid(value[key]))
  && Object.entries(optional).every(([key, valid]) => !Object.hasOwn(value, key) || valid(value[key]))
const target = value => shape({}, { botId: id, roomId: id })(value) && Number(Object.hasOwn(value, 'botId')) + Number(Object.hasOwn(value, 'roomId')) === 1
const kinds = {
  read: ['owner', 'bot', 'system'], owner: ['owner'], bot: ['bot'], system: ['system'],
}
const spec = (valid, actors = kinds.read) => ({ valid, actors })
const cardRead = spec(shape({ id }))

// Only this closed table is an IPC business surface; service names are never invoked dynamically.
export const usageMethods = {
  'settings.list': spec(none),
  'settings.rateLimitFallback': spec(none, ['owner', 'system']),
  'settings.updateRateLimitFallback': spec(rateLimitFallbackInputValid, kinds.owner),
  'settings.routing': spec(none, ['owner', 'system']),
  'settings.updateRouting': spec(routingInputValid, kinds.owner),
  'settings.routingRuntimeConfig': spec(none, kinds.system),
  'settings.backgroundAgent': spec(none),
  'settings.updateBackgroundAgent': spec(backgroundInputValid, kinds.owner),
  'settings.memoryBudget': spec(none),
  'settings.updateMemoryBudget': spec(memoryBudgetInputValid, kinds.owner),
  'settings.configuration': spec(shape({ id: feature }), kinds.system),
  'settings.update': spec(shape({ id: feature, input: object }), ['owner', 'bot']),
  'settings.setError': spec(shape({ id: feature, epoch: value => Number.isSafeInteger(value) && value >= 0, error: shape({ code: text }, { recovered: value => value === true }) }), kinds.system),
  'onboarding.snapshot': spec(none), 'onboarding.status': spec(none),
  'onboarding.select': spec(shape({ harness }), kinds.owner),
  'onboarding.input': spec(shape({ input: object }), kinds.owner),
  'onboarding.start': spec(shape({}, { locale: text })),
  'onboarding.complete': spec(none),
  'onboarding.prepareStartup': spec(shape({ botId: id }), kinds.system),
  'auth.geminiWebRow': spec(none, kinds.owner),
  'auth.list': spec(shape({}, { antigravityRelogin: value => value === true })), 'auth.status': spec(authTarget({ harness: settingsHarness })),
  'auth.start': spec(value => authTarget({ harness: settingsHarness }, { antigravityRelogin: enabled => enabled === true })(value)
    && (!value.antigravityRelogin || value.harness === 'antigravity'), kinds.owner),
  'auth.input': spec(authTarget({ harness: settingsHarness, input: object }), kinds.owner),
  'auth.cancel': spec(authTarget({ harness: settingsHarness }), kinds.owner),
  'auth.remove': spec(authTarget({ harness: settingsHarness }), kinds.owner),
  'harnessCli.install': spec(shape({ harness: settingsHarness }), kinds.owner),
  'harnessCli.recheck': spec(shape({ harness: settingsHarness }), ['owner', 'system']),
  'onboarding.install': spec(none, kinds.owner),
  'onboarding.authStart': spec(none, kinds.owner),
  'secrets.create': spec(shape({ toolId: text, label: text, message: text }, { roomId: value => value === null || id(value), oneTime: value => typeof value === 'boolean', cloneId: id }), kinds.bot),
  'secrets.requestTerminalKey': spec(value => shape({ terminalId: id, purpose: text, label: text }, { os: terminalOs })(value)
    && (!Object.hasOwn(value, 'os') || value.purpose === 'terminal.login'), kinds.system),
  'secrets.current': spec(shape({ scope: credentialScopeValid }), kinds.system),
  'secrets.unbind': spec(shape({ handle: id, scope: credentialScopeValid }), kinds.system),
  'secrets.revokeTerminalRequests': spec(shape({ scope: credentialScopeValid }), kinds.system),
  'secrets.get': cardRead,
  'secrets.submit': spec(shape({ id, value: value => typeof value === 'string' }, { locale: text }), kinds.owner),
  'secrets.resolveRequest': spec(shape({ id }), kinds.system),
  'secrets.bind': spec(shape({ id, scope: credentialScopeValid }), kinds.system),
  'secrets.credential': spec(shape({ handle: id, context: credentialContextValid }), kinds.system),
  'secrets.resolve': spec(shape({ handle: id, context: credentialContextValid }), kinds.system),
  'secrets.replace': spec(shape({ handle: id, id, context: credentialContextValid }), kinds.system),
  'secrets.put': spec(shape({ scope: credentialScopeValid, value: text }), kinds.system),
  'secrets.erase': spec(shape({ scope: credentialScopeValid }), kinds.system),
  'secrets.refresh': spec(none, kinds.system),
  'secrets.cancel': spec(shape({ id }, { locale: text }), kinds.owner),
  'secrets.withdraw': spec(shape({ id }), kinds.bot),
  'secrets.notifyOwnerGuide': spec(shape({ id }), kinds.system),
  'secrets.timeline': spec(shape({ target }), kinds.system),
  'questions.create': spec(shape({ question: text, options: Array.isArray }, { allowOther: value => typeof value === 'boolean', cloneId: id }), kinds.bot),
  'questions.get': cardRead,
  'questions.answer': spec(shape({ id, input: shape({}, { choice: value => value === null || text(value), text: value => value === null || text(value), locale: text }) }), kinds.owner),
  'questions.timeline': spec(shape({ target }), kinds.system),
  // a485: the login-billing home part. System only: the body drives it (route, timer, console); no owner or Bot is an actor of a stranger's login.
  'home.handle': spec(shape({ method: text, path: value => typeof value === 'string' && value.length <= 512, peer: value => typeof value === 'string' && value.length <= 128 },
    { bearer: value => typeof value === 'string' && value.length <= 1024, body: value => typeof value === 'string' && value.length <= 16384 }), kinds.system),
  'home.sweep': spec(shape({ used: ids => Array.isArray(ids) && ids.length <= 10_000 && ids.every(id), streaming: ids => Array.isArray(ids) && ids.length <= 10_000 && ids.every(id) }), kinds.system),
  'home.setupCode': spec(none, kinds.system), 'home.publish': spec(none, kinds.system),
  'home.console': spec(shape({ op: text }, { id: text, action: text, address: text }), kinds.system),
  'subscriptions.status': spec(none), 'subscriptions.current': spec(none),
  'subscriptions.refresh': spec(shape({}, { force: value => typeof value === 'boolean' }), ['owner', 'system']),
  'subscriptions.completeSetup': spec(shape({ botId: id }), kinds.system),
  'subscriptions.runSetupTest': spec(shape({ botId: id }), kinds.owner),
}

export function usageError(code, status = 503) { return Object.assign(new Error(code), { code, status }) }
export function validateUsageActor(actor) {
  return shape({ kind: value => ['owner', 'bot', 'system'].includes(value), botId: value => value === null || id(value) })(actor)
    && (actor.kind === 'bot' ? actor.botId !== null : actor.botId === null)
}
export function validateUsageRequest(method, params, actor) {
  if (!Object.hasOwn(usageMethods, method) || !usageMethods[method].valid(params)
    || method.startsWith('auth.') && params.slot === '2nd' && params.harness !== 'claude') throw usageError('USAGE_INPUT_INVALID', 400)
  if (!validateUsageActor(actor) || !usageMethods[method].actors.includes(actor.kind)
    || actor.kind === 'bot' && method === 'settings.update' && params.id === 'webPush') throw usageError('USAGE_ACTOR_FORBIDDEN', 403)
}
