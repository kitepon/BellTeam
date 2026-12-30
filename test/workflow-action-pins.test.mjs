import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'

const dir = new URL('../.github/workflows/', import.meta.url)
const files = (await readdir(dir)).filter(name => name.endsWith('.yml'))

// SEC-171: workflows that hold write tokens must not follow a mutable tag. Workflow files come in two spellings (YAML `uses: x@sha` and JSON-in-.yml `"uses": "x@sha"`); both are read.
// Pinned versions (what the major tags resolved to on 2026-12-08): checkout v7.0.1, setup-node v7.2.0, upload-artifact v7.0.2, download-artifact v7.0.0, docker/login-action v4.8.0, docker/setup-buildx-action v4.4.1.
test('every external action in .github/workflows is pinned to a 40-character commit SHA, in both file spellings', async () => {
  let seen = 0
  for (const name of files) {
    const text = await readFile(new URL(name, dir), 'utf8')
    for (const [, spec] of text.matchAll(/(?:^\s*(?:-\s+)?uses:\s*|"uses":\s*")([^\s"]+)/gmu)) {
      seen++
      if (spec.startsWith('./')) continue
      assert.match(spec, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/u, `${name}: ${spec}`)
    }
  }
  assert.ok(seen > 100, `only ${seen} uses: found; the scan is not reading the workflows`)
})

test('the scan catches a tag-pinned uses in either spelling', () => {
  const find = text => [...text.matchAll(/(?:^\s*(?:-\s+)?uses:\s*|"uses":\s*")([^\s"]+)/gmu)].map(match => match[1])
  assert.deepEqual(find('  - uses: actions/checkout@v7\n    "uses": "actions/setup-node@v7",'), ['actions/checkout@v7', 'actions/setup-node@v7'])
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

test('publish-server-image.yml: no attestation manifest in the pushed image (promotion accepts only the two platforms)', async () => {
  assert.match(await readFile(new URL('publish-server-image.yml', dir), 'utf8'), /docker build [^\n]*--provenance=false/)
})
