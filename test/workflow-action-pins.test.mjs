import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'

const dir = new URL('../.github/workflows/', import.meta.url)
const files = (await readdir(dir)).filter(name => name.endsWith('.yml'))

// SEC-171: workflows that hold write tokens must not follow a mutable tag.
test('every external action in .github/workflows is pinned to a 40-character commit SHA', async () => {
  for (const name of files) {
    const text = await readFile(new URL(name, dir), 'utf8')
    for (const [, spec] of text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gmu)) {
      if (spec.startsWith('./')) continue
      assert.match(spec, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/u, `${name}: ${spec}`)
    }
  }
})

test('publish-server-image.yml: packages: write only on the jobs that push', async () => {
  const text = await readFile(new URL('publish-server-image.yml', dir), 'utf8')
  const top = text.slice(text.indexOf('\npermissions:'), text.indexOf('\nenv:'))
  assert.doesNotMatch(top, /packages:\s*write/u)
  const job = name => text.slice(text.indexOf(`\n  ${name}:\n`)).split(/\n  [a-z-]+:\n/u)[1] ?? ''
  assert.match(job('build'), /packages:\s*write/u)
  assert.match(job('candidate'), /packages:\s*write/u)
  assert.match(job('bundled-swap'), /packages:\s*read/u)
})
