// terminals.project.writeHarnessHooks: the script the terminal runs, against a temp home and a stand-in codex app-server.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { HARNESS_TABLE } from '../src/members/harness-table.mjs'
import { remoteCommand } from '../src/terminals/docs-sync.mjs'

// stand-in: lists the project hooks only once the project is trusted, "trusted" once their hash was written (as codex 0.177.3 does)
const CODEX = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), state = { trust: false, hash: false }
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  let result = {}
  if (method === 'config/read') result = { config: {} }
  if (method === 'config/batchWrite') {
    fs.appendFileSync(process.env.LOG, JSON.stringify([process.env.CODEX_HOME, params]) + '\\n')
    for (const edit of params.edits) { if (edit.keyPath.endsWith('.trust_level')) state.trust = true; if (edit.keyPath.endsWith('.trusted_hash')) state.hash = !process.env.REFUSE }
  }
  if (method === 'hooks/list') result = { data: [{ hooks: state.trust ? [{ key: 'k', currentHash: 'h', enabled: true, trustStatus: state.hash ? 'trusted' : 'untrusted', sourcePath: fs.realpathSync(path.join(params.cwds[0], '.codex/hooks.json')) }] : [] }] }
  process.stdout.write(JSON.stringify({ id, result }) + '\\n')
})
`

test('writeHarnessHooks script: each harness file, other keys kept, Codex trusted by its own app-server', t => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'harness-hooks-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home'), botDir = join(root, 'bots/bot-1'), log = join(root, 'codex.log'), bin = join(root, 'bin')
  for (const dir of [home, botDir, bin, join(root, 'codex-home')]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(join(bin, 'codex'), CODEX, { mode: 0o755 })
  const run = (harness, hooks, env = {}) => {
    const { args } = remoteCommand('harness-hooks', botDir)
    const ran = spawnSync(process.execPath, args, { input: JSON.stringify({ harness, parts: HARNESS_TABLE[harness].hooks.project.split('/'), hooks }), encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, PATH: bin + ':' + process.env.PATH, LOG: log, ...env } })
    return JSON.parse(ran.stdout)
  }
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
  const hooks = { PreToolUse: [{ hooks: [{ type: 'command', command: 'x' }] }] }

  assert.ok(run('cursor', { preToolUse: [{ command: 'x' }] }).ok)
  assert.deepEqual(read(join(botDir, '.cursor/hooks.json')), { version: 1, hooks: { preToolUse: [{ command: 'x' }] } })
  assert.ok(run('grok', hooks).ok)
  assert.deepEqual(read(join(botDir, '.grok/hooks/bellteam-ratchet.json')), { hooks })
  const agy = join(botDir, '.agents/hooks.json')
  fs.mkdirSync(join(botDir, '.agents'))
  fs.writeFileSync(agy, JSON.stringify({ mine: { Stop: [] } }))
  assert.ok(run('antigravity', { ratchet: hooks }).ok)
  assert.deepEqual(read(agy), { mine: { Stop: [] }, ratchet: hooks })
  fs.writeFileSync(agy, '[]')
  assert.equal(run('antigravity', { ratchet: hooks }).error, 'DOCS_SETTINGS_INVALID')
  assert.equal(fs.readFileSync(agy, 'utf8'), '[]')
  fs.rmSync(join(botDir, '.grok'), { recursive: true })
  fs.symlinkSync(home, join(botDir, '.grok'))
  assert.equal(run('grok', hooks).error, 'DOCS_NOT_DIRECTORY')
  assert.ok(!fs.existsSync(join(home, 'hooks')), 'nothing written through the link')

  assert.ok(run('codex', hooks).ok)
  assert.deepEqual(read(join(botDir, '.codex/hooks.json')), { hooks })
  const writes = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(writes[0][0], join(root, 'codex-home'))
  assert.deepEqual(writes.flatMap(([, params]) => params.edits.map(edit => edit.keyPath)),
    ['projects.' + JSON.stringify(botDir) + '.trust_level', 'features.hooks', 'hooks.state."k".trusted_hash', 'hooks.state."k".enabled'])
  assert.equal(run('codex', hooks, { REFUSE: '1' }).error, 'DOCS_CODEX_HOOK_NOT_TRUSTED')
  assert.equal(run('codex', hooks, { PATH: join(root, 'none') }).error, 'DOCS_CODEX_UNAVAILABLE')

  // a clone: files in <botDir>/work/.clones/<id>, which must exist and hold no link; codex-home stays the workspace's
  const cloneId = '0123456789ab', cloneDir = join(botDir, 'work', '.clones', cloneId)
  const runClone = (harness, value) => {
    const { args } = remoteCommand('harness-hooks', botDir)
    return JSON.parse(spawnSync(process.execPath, args, { input: JSON.stringify({ harness, parts: HARNESS_TABLE[harness].hooks.project.split('/'), hooks: value, cloneId }), encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}:${process.env.PATH}`, LOG: log } }).stdout)
  }
  assert.equal(runClone('claude', hooks).error, 'FOLDER_MISSING')
  assert.ok(!fs.existsSync(join(botDir, 'work')), 'a missing clone is not created')
  fs.mkdirSync(cloneDir, { recursive: true })
  assert.ok(runClone('claude', hooks).ok)
  assert.deepEqual(read(join(cloneDir, '.claude/settings.json')), { hooks })
  fs.writeFileSync(log, '')
  assert.ok(runClone('codex', hooks).ok)
  const [codexHome, params] = JSON.parse(fs.readFileSync(log, 'utf8').split('\n')[0])
  assert.equal(codexHome, join(root, 'codex-home'))
  assert.equal(params.edits[0].keyPath, 'projects.' + JSON.stringify(cloneDir) + '.trust_level')
  fs.rmSync(join(cloneDir, '.claude'), { recursive: true })
  fs.symlinkSync(home, join(cloneDir, '.claude'))
  assert.equal(runClone('claude', hooks).error, 'DOCS_NOT_DIRECTORY')
  fs.rmSync(cloneDir, { recursive: true })
  fs.symlinkSync(home, cloneDir)
  assert.equal(runClone('cursor', hooks).error, 'DOCS_NOT_DIRECTORY')
  assert.ok(!fs.existsSync(join(home, '.cursor')), 'nothing written through the link')

  // OpenCode: the plugin folder of the Bot, server.js and the server names beside it; a linked folder refuses it
  const plugin = { 'package.json': '{"type":"module"}', 'server.js': 'export default {}' }
  const runPlugin = () => JSON.parse(spawnSync(process.execPath, remoteCommand('harness-hooks', botDir).args, { input: JSON.stringify({ harness: 'opencode', plugin, hooks, servers: ['bellteam'] }), encoding: 'utf8' }).stdout)
  assert.ok(runPlugin().ok)
  const pluginDir = join(botDir, '.opencode/plugins/bellteam-hooks')
  assert.equal(fs.readFileSync(join(pluginDir, 'server.js'), 'utf8'), plugin['server.js'])
  assert.equal(fs.readFileSync(join(pluginDir, 'package.json'), 'utf8'), plugin['package.json'])
  assert.deepEqual(read(join(pluginDir, 'bellteam-hooks.json')), { hooks, servers: ['bellteam'] })
  fs.rmSync(join(botDir, '.opencode'), { recursive: true })
  fs.symlinkSync(home, join(botDir, '.opencode'))
  assert.equal(runPlugin().error, 'DOCS_NOT_DIRECTORY')
  assert.ok(!fs.existsSync(join(home, 'plugins')), 'nothing written through the link')

  const line = remoteCommand('harness-hooks', 'C:\\Users\\someone\\BellTeam\\bots\\bot-12345678').args.join(' ')
  assert.ok(line.length < 8000, 'Windows cmd line limit 8191: ' + line.length)
})
