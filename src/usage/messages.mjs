// User-facing server text. Japanese (ja) is the source catalog; every other locale of config/i18n-locales.json sits beside it as messages/<id>.json
// (i18n step 2, Owner ruling 2026-11-28: the language follows the caller's locale, there is no in-app picker). Code asks for a stable key.
import { readdirSync, readFileSync } from 'node:fs'

const directory = new URL('./messages/', import.meta.url)
export const catalogs = new Map(readdirSync(directory).filter(name => name.endsWith('.json'))
  .map(name => [name.slice(0, -5), JSON.parse(readFileSync(new URL(name, directory), 'utf8'))]))
const known = new Map([...catalogs.keys()].map(id => [id.toLowerCase(), id]))
const ja = catalogs.get('ja')

// Tags whose canonical locale id is not their own prefix: the script variants, Latin American Spanish, and Norwegian.
const ALIAS = new Map([
  ['zh', 'zh-Hans'], ['zh-cn', 'zh-Hans'], ['zh-sg', 'zh-Hans'], ['zh-tw', 'zh-Hant'], ['zh-hk', 'zh-Hant'], ['zh-mo', 'zh-Hant'],
  ['pt', 'pt-BR'], ['no', 'nb'], ['nn', 'nb'], ['in', 'id'],
  ...['mx', 'us', 'ar', 'bo', 'cl', 'co', 'cr', 'cu', 'do', 'ec', 'gt', 'hn', 'ni', 'pa', 'pe', 'pr', 'py', 'sv', 'uy', 've'].map(region => [`es-${region}`, 'es-419']),
])

// One BCP 47 tag (or an Accept-Language header: comma list with q values) -> a locale id we have, else ja.
export function resolveLocale(input) {
  if (typeof input !== 'string') return 'ja'
  const tags = input.split(',').map((part, order) => {
    const [tag, ...parameters] = part.trim().split(';')
    const q = Number(parameters.map(value => value.trim()).find(value => value.startsWith('q='))?.slice(2) ?? 1)
    return { tag: tag.trim().replaceAll('_', '-').toLowerCase(), q: Number.isFinite(q) ? q : 0, order }
  }).filter(({ tag, q }) => tag && tag !== '*' && q > 0).sort((a, b) => b.q - a.q || a.order - b.order)
  for (const { tag } of tags)
    for (let parts = tag.split('-'); parts.length; parts.pop()) {
      const candidate = parts.join('-')
      const id = known.get(candidate) ?? known.get(ALIAS.get(candidate)?.toLowerCase())
      if (id) return id
    }
  return 'ja'
}

// The usage IPC carries only a typed error's code, so the HTTP edge restores the Owner-facing text from the code, in the caller's locale.
const ERROR_MESSAGE_KEY = Object.freeze({
  SETUP_STATE_INVALID: 'onboarding.stateInvalid', SETUP_HARNESS_INVALID: 'onboarding.harnessInvalid', SETUP_ALREADY_STARTED: 'onboarding.alreadyStarted',
  SETUP_HARNESS_REQUIRED: 'onboarding.harnessRequired', CLI_INSTALL_UNSUPPORTED: 'onboarding.installUnsupported', SETUP_AUTH_NOT_RUNNING: 'onboarding.authNotRunning',
  SETUP_AUTH_REQUIRED: 'onboarding.authRequired', SETUP_GUIDE_MISSING: 'onboarding.guideMissing', SETUP_GUIDE_REQUIRED: 'onboarding.guideRequired',
  SETUP_AUTH_RESPONSE_UNCONFIRMED: 'auth.responseUnconfirmed', HARNESS_AUTH_RESPONSE_UNCONFIRMED: 'auth.responseUnconfirmed',
  SETUP_AUTH_RESPONSE_INVALID: 'auth.responseInvalid', HARNESS_AUTH_RESPONSE_INVALID: 'auth.responseInvalid',
  HARNESS_AUTH_SLOT_INVALID: 'auth.slotInvalid', HARNESS_AUTH_RELOGIN_UNSUPPORTED: 'auth.reloginUnsupported', HARNESS_AUTH_NOT_RUNNING: 'auth.notRunning',
  HARNESS_AUTH_LOGOUT_UNSUPPORTED: 'auth.logoutUnsupported', HARNESS_AUTH_LOGOUT_FAILED: 'auth.logoutFailed',
  HARNESS_AUTH_TERMINAL_INVALID: 'auth.terminalInvalid', HARNESS_AUTH_TERMINAL_SLOT_CONFLICT: 'auth.terminalSlotConflict',
  HARNESS_AUTH_TERMINAL_UNAVAILABLE: 'auth.terminalUnavailable', HARNESS_AUTH_REMOTE_TARGET_CHANGED: 'auth.remoteTargetChanged',
  FEATURE_NOT_FOUND: 'feature.notFound', FEATURE_INPUT_INVALID: 'feature.changeFormat', FEATURE_VALUE_INVALID: 'feature.valuesFormat',
  FEATURE_UNCONFIGURED: 'feature.unconfigured', FEATURE_SECRET_VALUE_FORBIDDEN: 'feature.secretForbidden', FEATURE_SECRET_REQUEST_INVALID: 'feature.secretRequestRequired',
  FEATURE_APPLY_FAILED: 'feature.applyFailedShort', FEATURE_SETTINGS_INVALID: 'feature.settingsUnreadable', FEATURE_SETTINGS_MISSING: 'feature.settingsMissing',
  ROUTING_INPUT_INVALID: 'routing.inputInvalid', ROUTING_REVISION_CONFLICT: 'routing.revisionConflict',
  ROUTING_KEY_REQUIRED: 'routing.keyRequired', ROUTING_CONFIG_UNREADABLE: 'routing.configUnreadable',
  HARNESS_AUTH_HARNESS_INVALID: 'auth.harnessInvalid', HARNESS_AUTH_ACCOUNTS_UNAVAILABLE: 'auth.accountsUnavailable', HARNESS_AUTH_ACCOUNTS_INVALID: 'auth.accountsInvalid',
})
// shortcut: HARNESS_AUTH_LOGIN_UNSUPPORTED names no slot in its code, so it stays Japanese; carry the slot in the error when it matters.
const keyByText = new Map(Object.entries(ja).filter(([, text]) => !/\{\w+\}/u.test(text)).map(([key, text]) => [text, key]))
// Texts with named values ({version}, {reason}, {name}) are matched as templates, longest fixed text first, and their values are carried over
// (a value that is itself a catalog text, such as an install reason, is localized too).
const templates = Object.entries(ja).filter(([, text]) => /\{\w+\}/u.test(text) && text.replace(/\{\w+\}/gu, '').trim().length >= 6).map(([key, text]) => {
  const names = [...text.matchAll(/\{(\w+)\}/gu)].map(match => match[1])
  const source = text.split(/\{\w+\}/u).map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('(.+?)')
  return { key, names, pattern: new RegExp(`^${source}$`, 'su'), weight: text.replace(/\{\w+\}/gu, '').length }
}).sort((a, b) => b.weight - a.weight)
function localizeText(text, locale) {
  if (keyByText.has(text)) return message(keyByText.get(text), {}, locale)
  for (const { key, names, pattern } of templates) {
    const match = pattern.exec(text)
    if (match) return message(key, Object.fromEntries(names.map((name, index) => [name, keyByText.has(match[index + 1]) ? message(keyByText.get(match[index + 1]), {}, locale) : match[index + 1]])), locale)
  }
  return text
}

// The localized text of a typed error, or undefined when its message is a dynamic one (an Aiterm text) that no catalog entry covers.
export function errorText(error, locale) {
  const key = ERROR_MESSAGE_KEY[error?.code]
  if (key && error.message === error.code) return message(key, {}, locale)
  // typed settings errors carry their ja catalog text (or a template of it) as the message
  const text = typeof error?.message === 'string' ? localizeText(error.message, locale) : undefined
  return text !== error?.message ? text : undefined
}

// A JSON body whose strings equal a Japanese catalog text answers in the locale; every other string (names, Aiterm text) is untouched.
export function localizeJsonText(body, locale) {
  if (resolveLocale(locale) === 'ja') return body
  let changed = false
  const walk = value => typeof value === 'string' ? (text => (text !== value && (changed = true), text))(localizeText(value, locale))
    : Array.isArray(value) ? value.map(walk) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item)])) : value
  const localized = walk(JSON.parse(body))
  return changed ? JSON.stringify(localized) : body
}

export function message(key, values = {}, locale = 'ja') {
  const source = ja[key]
  if (typeof source !== 'string') throw new Error(`MESSAGE_KEY_UNKNOWN: ${key}`)
  // A locale file missing a key falls back to ja, never to an empty text.
  const text = catalogs.get(resolveLocale(locale))?.[key] ?? source
  return text.replace(/\{(\w+)\}/gu, (whole, name) => Object.hasOwn(values, name) ? String(values[name]) : whole)
}
