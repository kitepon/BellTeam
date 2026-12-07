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
  HARNESS_AUTH_REMOVE_CLAUDE: 'auth.removeClaude', HARNESS_AUTH_LOGOUT_UNSUPPORTED: 'auth.logoutUnsupported', HARNESS_AUTH_LOGOUT_FAILED: 'auth.logoutFailed',
  HARNESS_AUTH_TERMINAL_INVALID: 'auth.terminalInvalid', HARNESS_AUTH_TERMINAL_SLOT_CONFLICT: 'auth.terminalSlotConflict', HARNESS_AUTH_REMOVE_TERMINAL: 'auth.removeTerminal',
  HARNESS_AUTH_TERMINAL_UNAVAILABLE: 'auth.terminalUnavailable', HARNESS_AUTH_REMOTE_TARGET_CHANGED: 'auth.remoteTargetChanged',
  HARNESS_AUTH_HARNESS_INVALID: 'auth.harnessInvalid', HARNESS_AUTH_ACCOUNTS_UNAVAILABLE: 'auth.accountsUnavailable', HARNESS_AUTH_ACCOUNTS_INVALID: 'auth.accountsInvalid',
})
// shortcut: HARNESS_AUTH_LOGIN_UNSUPPORTED names no slot in its code, so it stays Japanese; carry the slot in the error when it matters.
const keyByText = new Map(Object.entries(ja).filter(([, text]) => !/\{\w+\}/u.test(text)).map(([key, text]) => [text, key]))

// The localized text of a typed error, or undefined when its message is a dynamic one (an Aiterm text) that no catalog entry covers.
export function errorText(error, locale) {
  const key = ERROR_MESSAGE_KEY[error?.code]
  return key && (error.message === error.code || keyByText.has(error.message)) ? message(key, {}, locale) : undefined
}

// A JSON body whose strings equal a Japanese catalog text answers in the locale; every other string (names, Aiterm text) is untouched.
export function localizeJsonText(body, locale) {
  if (resolveLocale(locale) === 'ja') return body
  let changed = false
  const walk = value => typeof value === 'string' ? (keyByText.has(value) ? (changed = true, message(keyByText.get(value), {}, locale)) : value)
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
