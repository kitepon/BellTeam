import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, access } from 'node:fs/promises'

// Node port of linux/BellTeam.Linux.Tests/LocaleParityTests.cs, so PR CI needs no dotnet: every locale has every key with the same {n} placeholders and URLs.
const root = new URL('../', import.meta.url)
const catalogs = ['windows/BellTeam.Core/Resources', 'windows/BellTeam.App/Resources', 'linux/BellTeam.Linux/Resources', 'android/BellTeam.Android/Text']
const TOKEN = /\{\d+(?:[:,][^}]*)?\}|https?:\/\/[\w./:%?&=#~+-]+/g
const decode = s => s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (_, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e])
const tokens = s => [...s.matchAll(TOKEN)].map(m => m[0]).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join('\u0001')
const load = async path => new Map([...(await readFile(path, 'utf8')).matchAll(/<data\s+name="([^"]*)"[^>]*>\s*<value>((?:(?!<\/data>)[\s\S])*?)<\/value>(?:\s*<comment>[\s\S]*?<\/comment>)?\s*<\/data>/g)].map(m => [decode(m[1]), decode(m[2])]))
const exists = path => access(path).then(() => true, () => false)

test('every locale has every key with the same placeholders (Strings.*.resx)', async () => {
  const config = JSON.parse(await readFile(new URL('config/i18n-locales.json', root), 'utf8'))
  const locales = config.locales.map(l => l.dotnet).filter(id => id !== 'ja')
  assert.equal(locales.length, 42)
  const problems = []
  for (const dir of catalogs) {
    const source = await load(new URL(`${dir}/Strings.resx`, root))
    for (const id of locales) {
      const path = new URL(`${dir}/Strings.${id}.resx`, root)
      if (!(await exists(path))) { problems.push(`${dir} missing ${id}`); continue }
      const target = await load(path)
      for (const [key, ja] of source) {
        const text = target.get(key)
        if (text === undefined || text.length === 0) problems.push(`${dir} ${id} lacks ${key}`)
        else if (tokens(text) !== tokens(ja)) problems.push(`${dir} ${id} placeholders differ in ${key}`)
      }
      for (const key of target.keys()) if (!source.has(key)) problems.push(`${dir} ${id} has extra ${key}`)
    }
  }
  assert.equal(problems.length, 0, problems.slice(0, 30).join('\n'))
})
