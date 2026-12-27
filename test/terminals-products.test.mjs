import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import test from 'node:test'
import { createProductUpkeep, kitetabPin } from '../src/terminals/products.mjs'

const { upkeep } = createRequire(import.meta.url)('../src/terminals/products-remote.cjs')
const temp = async t => { const dir = await mkdtemp(join(tmpdir(), 'products-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir }

test('the KiteTab pin is the higher of Body\'s value and the minimum; anything but x.y.z is the minimum', () => {
  assert.deepEqual(['0.2.0', '0.1.10', '0.1.3', 'latest', undefined].map(kitetabPin), ['0.2.0', '0.1.10', '0.1.4', '0.1.4', '0.1.4'])
})

test('the terminal program installs the pins once, and a failed install is reported per product without throwing', async t => {
  const home = await temp(t), installs = []
  const exec = async (command, args) => {
    if (args.includes('install') && args.includes('-g')) { installs.push(args.at(-1)); return { code: 1, stdout: '', stderr: 'offline' } }
    return { code: 1, stdout: '', stderr: '' }
  }
  const run = () => upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec, waitMs: 1 })
  const result = await run()
  assert.deepEqual([result.kitetab.state, result.kitetab.reason, result.agentDesktop.reason], ['failed', 'NPM_INSTALL_FAILED', 'NPM_INSTALL_FAILED'])
  assert.ok(installs.some(spec => spec === 'kitetab@0.1.4') && installs.includes('agent-desktop@1.4.1'), installs.join(' '))
  const old = await upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '20.0.0', exec, waitMs: 1 })
  assert.deepEqual([old.kitetab.reason, old.agentDesktop.reason], ['NODE_TOO_OLD', 'NODE_TOO_OLD'])
})

test('the terminal program leaves a run held by a live process alone', async t => {
  const home = await temp(t)
  mkdirSync(join(home, '.bellteam', 'products'), { recursive: true })
  const exec = async () => ({ code: 1, stdout: '', stderr: '' })
  const deps = { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec, waitMs: 1 }
  let inner
  const slow = upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, { ...deps, exec: async () => { inner ??= await upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, deps); return { code: 1, stdout: '', stderr: '' } } })
  await slow
  assert.deepEqual(inner, { busy: true })
})

const record = { terminalId: 'mac', host: 'h', user: 'u', port: 22, os: 'macos' }
function upkeepFor(answer, file = null) {
  const sent = []
  const products = createProductUpkeep({ file, pin: '0.2.0', registry: { target: async () => record }, remoteFor: async () => ({ remote: {} }),
    native: { async runRemote(req) { sent.push(req); return { exitCode: 0, stdout: JSON.stringify(answer()) + '\n' } } } })
  return { products, sent }
}

test('the stored result shows a state and an action, and only a claude-code launch gets the MCP servers', async t => {
  const file = join(await temp(t), 'terminal-products.json')
  let answer = { kitetab: { state: 'needs-person', reason: 'CHROME_REMOTE_DEBUGGING', command: '/n', args: ['k'] }, agentDesktop: { state: 'needs-person', reason: 'ACCESSIBILITY', command: '/a', args: ['mcp'] } }
  const { products, sent } = upkeepFor(() => answer, file)
  assert.equal(products.view(record), null)
  products.start(record); await products.settled()
  assert.deepEqual(sent[0].args, ['-', '0.2.0', '1.4.1'])
  assert.deepEqual(products.mcpServers(record, 'claude-code'), { kitetab: { command: '/n', args: ['k'] } })
  assert.equal(products.mcpServers(record, 'codex-cli'), null)
  assert.equal(products.mcpServers({ ...record, host: 'other' }, 'claude-code'), null, 'a result of another machine is not used')
  assert.match(products.view(record).agentDesktop.action, /アクセシビリティ/)
  assert.ok(JSON.parse(await readFile(file, 'utf8')).mac)
  answer = { busy: true }
  products.start(record); await products.settled()
  assert.equal(products.view(record).agentDesktop.reason, 'BUSY')
  assert.equal(products.view(record).agentDesktop.state, 'needs-person', 'a run that could not answer keeps the previous state')
  products.drop('mac')
  assert.equal(products.view(record), null)
})

test('a first run that cannot answer is failed, and a busy one unknown', async () => {
  const lost = upkeepFor(() => ({})), busy = upkeepFor(() => ({ busy: true }))
  for (const { products } of [lost, busy]) { products.start(record); await products.settled() }
  assert.deepEqual([lost.products.view(record).kitetab.state, busy.products.view(record).kitetab.state], ['failed', 'unknown'])
})
