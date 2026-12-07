// User-facing server text: the Japanese source catalog (i18n step 2, Owner ruling 2026-11-28: ja is the source, no in-app language picker).
// Code asks for a stable key; the wording lives in messages.ja.json so translations can be added beside it without touching the code.
import ja from './messages.ja.json' with { type: 'json' }

export function message(key, values = {}) {
  const text = ja[key]
  if (typeof text !== 'string') throw new Error(`MESSAGE_KEY_UNKNOWN: ${key}`)
  return text.replace(/\{(\w+)\}/gu, (whole, name) => Object.hasOwn(values, name) ? String(values[name]) : whole)
}
