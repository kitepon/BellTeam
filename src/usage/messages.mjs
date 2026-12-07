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

export function message(key, values = {}, locale = 'ja') {
  const source = ja[key]
  if (typeof source !== 'string') throw new Error(`MESSAGE_KEY_UNKNOWN: ${key}`)
  // A locale file missing a key falls back to ja, never to an empty text.
  const text = catalogs.get(resolveLocale(locale))?.[key] ?? source
  return text.replace(/\{(\w+)\}/gu, (whole, name) => Object.hasOwn(values, name) ? String(values[name]) : whole)
}
