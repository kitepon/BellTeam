import assert from 'node:assert/strict'
import baseTest from 'node:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createRatchetRulesApi } from '../src/http-ratchet-rules-api.mjs'
import { BUNDLED_RATCHET_RULES_CLI, createRatchetRulesPort, RATCHET_RULES_CLI, ratchetRulesCli } from '../src/ratchet-rules-port.mjs'

const cli = new URL('../integrations/ratchet/bin/bellteam-ratchet-rules.mjs', import.meta.url).pathname
const bin = new URL('../integrations/ratchet/bin/ratchet', import.meta.url).pathname
// The lint needs the pinned binary from integrations/ratchet/install.sh --in-tree (not in git); same skip as the sibling ratchet tests.
const test = (name, fn) => existsSync(bin) ? baseTest(name, fn) : baseTest(name, { skip: 'run integrations/ratchet/install.sh --in-tree first' }, fn)
const good = '## my-rule\n\n```rule\nlevel: warn\nwhen: run\nsay: no\npattern: \\bfoo-bar-baz\\b\nbad: foo-bar-baz\nok: ls\n```\n'

async function call(api, method, path, body, { internal = false } = {}) {
  const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: {} })
  const out = {}
  const response = { writeHead: (status, headers) => { out.status = status }, end: data => { out.body = data ? JSON.parse(data) : null }, setHeader() {} }
  const handled = await api(request, response, new URL(path, 'http://x'))
  return { handled, ...out }
}

test('owner reads, validates and saves custom rules through the port; stale hash conflicts; Bot port is refused', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ratchet-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  process.env.BELLTEAM_RATCHET_CUSTOM_RULES = join(dir, 'custom-rules.md')
  process.env.BELLTEAM_RATCHET_BIN = bin
  const ratchetRules = createRatchetRulesPort({ cli })
  const api = createRatchetRulesApi({ ratchetRules, internal: false })

  const first = await call(api, 'GET', '/api/ratchet-rules')
  assert.equal(first.status, 200)
  assert.ok(first.body.builtin.rules.length > 0)
  assert.deepEqual({ text: first.body.custom.text, hash: first.body.custom.hash, rules: first.body.custom.rules }, { text: '', hash: 'none', rules: [] })
  assert.equal('path' in first.body.custom, false)

  assert.equal((await call(api, 'PUT', '/api/ratchet-rules', { text: good })).status, 400) // expect is required

  const bad = await call(api, 'POST', '/api/ratchet-rules/validate', { text: '## x\n```rule\nlevel: nope\nwhen: run\ndeny: a\n```\n' })
  assert.equal(bad.status, 200); assert.equal(bad.body.ok, false)
  const rejected = await call(api, 'PUT', '/api/ratchet-rules', { text: 'x\0y', expect: 'none' })
  assert.equal(rejected.status, 422); assert.equal(rejected.body.error, 'RATCHET_RULES_INVALID')

  const saved = await call(api, 'PUT', '/api/ratchet-rules', { text: good, expect: 'none' })
  assert.equal(saved.status, 200); assert.equal(saved.body.rules[0].id, 'my-rule')
  assert.equal(await readFile(process.env.BELLTEAM_RATCHET_CUSTOM_RULES, 'utf8'), good)

  const stale = await call(api, 'PUT', '/api/ratchet-rules', { text: '', expect: 'none' })
  assert.equal(stale.status, 409); assert.equal(stale.body.hash, saved.body.hash)
  assert.equal((await call(api, 'PUT', '/api/ratchet-rules', { text: '', expect: saved.body.hash })).status, 200)

  assert.equal((await call(api, 'DELETE', '/api/ratchet-rules')).status, 405)
  assert.equal((await call(api, 'GET', '/api/other')).handled, false)
  assert.equal((await call(createRatchetRulesApi({ ratchetRules, internal: true }), 'GET', '/api/ratchet-rules')).status, 403)
  assert.equal((await call(createRatchetRulesApi({ ratchetRules: createRatchetRulesPort({ cli: join(dir, 'missing.mjs') }), internal: false }), 'GET', '/api/ratchet-rules')).status, 503)
})

baseTest('only the bundled CLI is spawned with the public profile; the rest of the env is inherited', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ratchet-env-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const node = join(dir, 'fake-node')
  await writeFile(node, '#!/bin/sh\nprintf \'{"profile":"%s","path":"%s"}\' "$BELLTEAM_RATCHET_PROFILE" "$PATH"\n', { mode: 0o755 })
  const inherited = process.env.BELLTEAM_RATCHET_PROFILE ?? ''
  assert.deepEqual(await createRatchetRulesPort({ cli: BUNDLED_RATCHET_RULES_CLI, node }).get(), { profile: 'public', path: process.env.PATH })
  assert.deepEqual(await createRatchetRulesPort({ cli: RATCHET_RULES_CLI, node }).get(), { profile: inherited, path: process.env.PATH })
})

test('CLI: override, then the in-house shared tool, then the copy bundled with the app', () => {
  assert.equal(ratchetRulesCli({ BELLTEAM_RATCHET_RULES_CLI: '/x.mjs' }, () => true), '/x.mjs')
  assert.equal(ratchetRulesCli({}, () => true), RATCHET_RULES_CLI)
  assert.equal(ratchetRulesCli({}, () => false), BUNDLED_RATCHET_RULES_CLI)
  assert.ok(existsSync(BUNDLED_RATCHET_RULES_CLI))
})
