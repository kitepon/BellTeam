import { JA } from './i18n-ja.mjs'

export const DEFAULT_LOCALE = 'ja'
// Other locales register here as { 'en': EN }. A partial catalog falls back to ja per key.
export const CATALOGS = { ja: JA }

// Picks the best catalog for an Accept-Language header: exact tag, then primary subtag, else ja.
export function resolveLocale(acceptLanguage = '', catalogs = CATALOGS) {
  const available = new Map(Object.keys(catalogs).map(key => [key.toLowerCase(), key]))
  const wanted = String(acceptLanguage ?? '').split(',').map((part, index) => {
    const [tag, ...params] = part.trim().split(';')
    const q = params.map(p => p.trim()).find(p => p.startsWith('q='))
    return { tag: tag.trim().toLowerCase(), q: q === undefined ? 1 : Number(q.slice(2)), index }
  }).filter(item => item.tag && item.q > 0).sort((a, b) => b.q - a.q || a.index - b.index)
  for (const { tag } of wanted) {
    const hit = available.get(tag) ?? available.get(tag.split('-')[0])
    if (hit) return hit
  }
  return DEFAULT_LOCALE
}

export function catalogFor(locale, catalogs = CATALOGS) {
  return { ...JA, ...catalogs[locale] }
}

export function format(str, params) {
  return String(str).replace(/\{(\w+)\}/g, (match, name) => (params && name in params ? params[name] : match))
}
