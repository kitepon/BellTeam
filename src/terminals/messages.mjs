// User-facing terminals text. Japanese (ja) is the source catalog and what AIs read through MCP; every other locale of config/i18n-locales.json sits beside it
// as messages/<id>.json (Owner ruling 2026-12-09: no untranslated Japanese in server answers). Code asks for a stable key; the HTTP edge turns the
// Japanese text of a response into the caller's Accept-Language (same method as usage/messages.mjs, its own catalog so the two modules stay apart).
import { readdirSync, readFileSync } from 'node:fs'
import { resolveLocale } from '../usage/messages.mjs'

const directory = new URL('./messages/', import.meta.url)
export const catalogs = new Map(readdirSync(directory).filter(name => name.endsWith('.json'))
  .map(name => [name.slice(0, -5), JSON.parse(readFileSync(new URL(name, directory), 'utf8'))]))
const ja = catalogs.get('ja')

export function message(key, values = {}, locale = 'ja') {
  const source = ja[key]
  if (typeof source !== 'string') throw new Error(`MESSAGE_KEY_UNKNOWN: ${key}`)
  const text = catalogs.get(resolveLocale(locale))?.[key] ?? source // a locale file missing a key falls back to ja, never to an empty text
  return text.replace(/\{(\w+)\}/gu, (whole, name) => Object.hasOwn(values, name) ? String(values[name]) : whole)
}

const keyByText = new Map(Object.entries(ja).filter(([, text]) => !/\{\w+\}/u.test(text)).map(([key, text]) => [text, key]))
// Texts with named values are matched as templates, longest fixed text first; a value that is itself a catalog text (the OS step) is localized too.
const templates = Object.entries(ja).filter(([, text]) => /\{\w+\}/u.test(text) && text.replace(/\{\w+\}/gu, '').trim().length >= 6).map(([key, text]) => {
  const names = [...text.matchAll(/\{(\w+)\}/gu)].map(match => match[1])
  const source = text.split(/\{\w+\}/u).map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('(.+?)')
  return { key, names, pattern: new RegExp(`^${source}$`, 'su'), weight: text.replace(/\{\w+\}/gu, '').length }
}).sort((a, b) => b.weight - a.weight)

export function localizeText(text, locale) {
  if (keyByText.has(text)) return message(keyByText.get(text), {}, locale)
  for (const { key, names, pattern } of templates) {
    const match = pattern.exec(text)
    if (match) return message(key, Object.fromEntries(names.map((name, index) => [name, keyByText.has(match[index + 1]) ? message(keyByText.get(match[index + 1]), {}, locale) : match[index + 1]])), locale)
  }
  return text
}

// Any JSON value: every string equal to a Japanese catalog text answers in the locale; names, hosts and Aiterm text are untouched.
export function localizeValue(value, locale) {
  if (resolveLocale(locale) === 'ja') return value
  const walk = item => typeof item === 'string' ? localizeText(item, locale)
    : Array.isArray(item) ? item.map(walk) : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([name, inner]) => [name, walk(inner)])) : item
  return walk(value)
}
