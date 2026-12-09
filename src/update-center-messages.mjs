// Update Center texts in the caller's locale (Owner ruling 2026-12-09: Accept-Language en answers with no Japanese).
// The update modules keep their Japanese literals (src/update-messages/ja.json is the source catalog; the guard test pins every literal to a key);
// the HTTP edge walks a JSON body and restores each string that equals a catalog text, or matches a "{name}" template, in the caller's locale.
import { readdirSync, readFileSync } from 'node:fs'
import { resolveLocale } from './usage/messages.mjs'

const directory = new URL('./update-messages/', import.meta.url)
export const updateCatalogs = new Map(readdirSync(directory).filter(name => name.endsWith('.json'))
  .map(name => [name.slice(0, -5), JSON.parse(readFileSync(new URL(name, directory), 'utf8'))]))
const ja = updateCatalogs.get('ja')
const keyByText = new Map(Object.entries(ja).filter(([, text]) => !/\{\w+\}/u.test(text)).map(([key, text]) => [text, key]))
// Texts with named values are matched as templates, longest fixed text first, so "{when} の更新は完了しました。" beats "{when} の更新は{cause}。".
const templates = Object.entries(ja).filter(([, text]) => /\{\w+\}/u.test(text)).map(([key, text]) => ({
  key, names: [...text.matchAll(/\{(\w+)\}/gu)].map(match => match[1]),
  pattern: new RegExp(`^${text.split(/\{\w+\}/u).map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('(.+?)')}$`, 'su'),
  weight: text.replace(/\{\w+\}/gu, '').length,
})).sort((a, b) => b.weight - a.weight)
const NO_SPACE = new Set(['zh-Hans', 'zh-Hant'])

// The Japanese status line shows a JST date as "12/9 08:40" (ja-JP); other locales get the same instant in their own format.
function localizeWhen(value, locale) {
  const match = /^(\d{1,2})\/(\d{1,2}) (\d{2}):(\d{2})$/u.exec(value)
  if (!match) return value
  const [month, day, hour, minute] = match.slice(1).map(Number)
  try {
    return new Intl.DateTimeFormat(locale, { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      .format(new Date(Date.UTC(2024, month - 1, day, hour - 9, minute)))
  } catch { return value }
}

function render(key, values, locale) {
  const text = updateCatalogs.get(locale)?.[key] ?? ja[key]
  return text.replace(/\{(\w+)\}/gu, (whole, name) => Object.hasOwn(values, name) ? String(values[name]) : whole)
}
function localizeSentence(text, locale) {
  if (keyByText.has(text)) return render(keyByText.get(text), {}, locale)
  for (const { key, names, pattern } of templates) {
    const match = pattern.exec(text)
    if (!match) continue
    return render(key, Object.fromEntries(names.map((name, index) => {
      const value = match[index + 1]
      // A value that is itself a catalog text (a job state, a failure cause) is localized too.
      return [name, keyByText.has(value) ? render(keyByText.get(value), {}, locale) : name === 'when' ? localizeWhen(value, locale) : value]
    })), locale)
  }
  return null
}
// A whole text is one key; a status line is several sentences, each of which is one key.
export function localizeUpdateText(text, acceptLanguage) {
  const locale = resolveLocale(acceptLanguage)
  if (locale === 'ja' || typeof text !== 'string') return text
  const sentences = text.split(/(?<=。)/u)
  // Several sentences: a whole-text key first, never a template (its value would swallow the neighbouring sentences).
  const whole = sentences.length < 2 ? localizeSentence(text, locale) : keyByText.has(text) ? render(keyByText.get(text), {}, locale) : null
  if (whole !== null) return whole
  if (sentences.length < 2) return text
  // At each point the longest run of sentences that is one key wins (a suffix text may hold two sentences), then a single sentence or template.
  const parts = []
  for (let at = 0; at < sentences.length;) {
    let size = sentences.length - at, found = null
    for (; size > 1 && found === null; size--) found = keyByText.has(sentences.slice(at, at + size).join('')) ? render(keyByText.get(sentences.slice(at, at + size).join('')), {}, locale) : null
    if (found === null) { size = 1; found = localizeSentence(sentences[at], locale) }
    else size++
    parts.push(found ?? sentences[at]); at += size
  }
  return parts.some((part, index) => part !== sentences[index]) ? parts.join(NO_SPACE.has(locale) ? '' : ' ') : text
}

// A response whose JSON body is localized on its way out (the handler still writes through json(); content-length follows the new body).
export function localizingResponse(response, acceptLanguage) {
  if (resolveLocale(acceptLanguage) === 'ja') return response
  let head
  return { writeHead: (status, headers) => { head = [status, headers] },
    end: body => { const text = localizeUpdateJson(body, acceptLanguage); response.writeHead(head[0], { ...head[1], 'content-length': Buffer.byteLength(text) }); response.end(text) } }
}

// Release notes (components[].changes) are written in the signed catalog, in Japanese, and the signed row format has no per-locale list.
// A non-ja caller never gets those raw Japanese lines: the list becomes one generic line (shortcut: upgrade to a per-locale list when the catalog row format gains one).
const JAPANESE = /[\u3040-\u30ff\u3400-\u9fff]/u
function localizeChanges(value, acceptLanguage) {
  if (!Array.isArray(value)) return value
  const localized = value.map(text => localizeUpdateText(text, acceptLanguage))
  return localized.some(text => typeof text === 'string' && JAPANESE.test(text)) ? [render('change.generic', {}, resolveLocale(acceptLanguage))] : localized
}

// body: a JSON text or a parsed value; the result has the same shape.
export function localizeUpdateJson(body, acceptLanguage) {
  if (resolveLocale(acceptLanguage) === 'ja') return body
  const walk = value => typeof value === 'string' ? localizeUpdateText(value, acceptLanguage)
    : Array.isArray(value) ? value.map(walk) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, name === 'changes' ? localizeChanges(item, acceptLanguage) : walk(item)])) : value
  return typeof body === 'string' ? JSON.stringify(walk(JSON.parse(body))) : walk(body)
}
