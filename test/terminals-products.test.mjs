import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import test from 'node:test'
import { createProductUpkeep, kitetabPin } from '../src/terminals/products.mjs'

const { upkeep } = createRequire(import.meta.url)('../src/terminals/products-remote.cjs')
const temp = async t => { const dir = await mkdtemp(join(tmpdir(), 'products-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir }

test('the KiteTab pin is the higher of Body\'s value and the minimum; anything but x.y.z is the minimum', () => {
  assert.deepEqual(['0.3.0', '0.2.10', '0.2.0', 'latest', undefined].map(kitetabPin), ['0.3.0', '0.2.10', '0.2.1', '0.2.1', '0.2.1'])
})

test('the terminal program installs the pins once, and a failed install is reported per product without throwing', async t => {
  const home = await temp(t), installs = []
  const exec = (command, args) => {
    if (args.includes('install') && args.includes('-g')) installs.push(args.at(-1))
    return { status: 1, stdout: '', stderr: 'offline' }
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
  const exec = () => ({ status: 1, stdout: '' })
  const deps = { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec, waitMs: 1 }
  let inner
  await upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, { ...deps, exec: () => { inner ??= upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, deps); return { status: 1, stdout: '' } } })
  assert.deepEqual(await inner, { busy: true })
})

test('a taken relay port: the installer gets KITETAB_PORT=0, also for our own stopped service; macOS gets the command to run', async t => {
  const home = await temp(t), calls = []
  const modules = join(home, '.bellteam', 'products', 'lib', 'node_modules')
  for (const [name, version] of [['kitetab', '0.2.1'], ['agent-desktop', '1.4.1']]) {
    mkdirSync(join(modules, name), { recursive: true }); writeFileSync(join(modules, name, 'package.json'), JSON.stringify({ version }))
  }
  const units = join(home, '.config', 'systemd', 'user'), unit = join(units, 'kitetab.service')
  const writeUnit = port => { mkdirSync(units, { recursive: true }); writeFileSync(unit, `${join(modules, 'kitetab')} ${port}`) }
  const exec = (command, args, options) => {
    if (args.includes('--version')) return { status: 0, stdout: '0.2.1\n' }
    if (command === 'sh') { calls.push(`install:${options.env.KITETAB_PORT ?? 'default'}`); writeUnit(`--port "${options.env.KITETAB_PORT ?? relayPort}"`); return { status: 0, stdout: '' } }
    if (args.includes('start')) calls.push('start')
    if (args.includes('is-enabled') || command === 'launchctl') return { status: 0, stdout: '' }
    return { status: 1, stdout: '' }
  }
  const other = createServer(socket => socket.destroy())
  t.after(() => other.close())
  await new Promise(resolve => other.listen(0, '127.0.0.1', resolve))
  const relayPort = other.address().port
  const run = async (platform = 'linux') => (await upkeep({ kitetab: '0.2.1', agentDesktop: '1.4.1' }, { platform, arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec, waitMs: 1, relayPort })).kitetab
  await run()
  assert.deepEqual(calls.splice(0), ['install:0', 'start'], 'no service yet')
  await run()
  assert.deepEqual(calls.splice(0), ['start'], 'port 0 cannot be taken')
  writeUnit('') // a unit of an older kitetab names no port
  await run()
  assert.deepEqual(calls.splice(0), ['install:0'])
  await rm(unit)
  assert.match((await run('darwin')).installer, /^KITETAB_PORT=0 sh '/)
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true }); mkdirSync(join(home, '.ssh'))
  writeFileSync(join(home, 'Library', 'LaunchAgents', 'dev.kitepon.kitetab.plist'), join(modules, 'kitetab'))
  writeFileSync(join(home, '.ssh', 'authorized_keys'), `from="127.0.0.1",command="'/d/run-relay.sh' '/n' '' '${relayPort}'" ssh-ed25519 AAAA kitetab-loopback\n`)
  assert.match((await run('darwin')).installer, /^KITETAB_PORT=0 sh '/, 'our stopped macOS service')
  await new Promise(resolve => other.close(resolve))
  await run()
  assert.deepEqual(calls.splice(0), ['install:default', 'start'], 'a free port is the installer\'s own default')
})

test('the Linux agent-desktop command takes the display from the systemd user manager, keeping what is already set', async t => {
  const home = await temp(t), bin = join(home, 'bin'), modules = join(home, '.bellteam', 'products', 'lib', 'node_modules')
  const native = join(modules, 'agent-desktop', 'bin', 'agent-desktop-linux-x64')
  mkdirSync(join(modules, 'agent-desktop', 'bin'), { recursive: true }); mkdirSync(bin)
  writeFileSync(join(modules, 'agent-desktop', 'package.json'), JSON.stringify({ version: '1.4.1' }))
  writeFileSync(native, '#!/bin/sh\necho "$DISPLAY|$WAYLAND_DISPLAY|$XAUTHORITY|$DBUS_SESSION_BUS_ADDRESS|$1"\n', { mode: 0o755 })
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\ncat <<EOF\nDISPLAY=:0\nWAYLAND_DISPLAY=wayland-0\nXAUTHORITY="/run/a b"\nDBUS_SESSION_BUS_ADDRESS=unix:path=/run/bus\nEOF\n', { mode: 0o755 })
  let command
  const exec = file => { if (file.endsWith('agent-desktop-session')) command = file; return { status: 1, stdout: '' } }
  await upkeep({ kitetab: '0.2.1', agentDesktop: '1.4.1' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec, waitMs: 1 })
  const through = env => spawnSync('/bin/sh', [command, 'mcp'], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, ...env } }).stdout.trim()
  assert.equal(through({}), ':0|wayland-0|/run/a b|unix:path=/run/bus|mcp')
  assert.equal(through({ DISPLAY: ':7' }), ':7||||mcp')
})

test('KiteRecall: needs uv; a removed or unset-up copy asks a person; a set-up one gets skills once and is handed out', async t => {
  const home = await temp(t), bin = join(home, '.local', 'bin'), prefix = join(home, '.bellteam', 'products')
  mkdirSync(bin, { recursive: true })
  const put = name => { writeFileSync(join(bin, name), '#!/bin/sh\n', { mode: 0o755 }) }
  let listed = '', configured = false, skill = { detected: true, installed: false, current: false }
  const calls = []
  const exec = (command, args, options) => {
    const line = [command.split('/').at(-1), ...args].join(' ')
    calls.push(line)
    if (command === '/bin/sh') return { status: 0, stdout: bin + '\n' }
    if (line === 'uv tool dir --bin') return { status: 0, stdout: bin + '\n' }
    if (line === 'uv tool list --show-version-specifiers') return { status: 0, stdout: listed }
    if (line.startsWith('uv tool install')) { listed = 'kiterecall v0.4.1 [required:  https://github.com/kitepon/kiterecall/archive/x.tar.gz]\n- kiterecall\n'; put('kiterecall'); return { status: 0, stdout: '' } }
    if (line === 'kitetab --version') return { status: 0, stdout: '0.1.4\n' }
    if (line === 'kiterecall status') return { status: 0, stdout: JSON.stringify({ phonebooks: '/data/kiterecall/phonebooks', browser: { history_readable: true }, harnesses: { claude: skill, codex: { ...skill, detected: false } } }) }
    if (line === 'kiterecall install') { assert.equal(options.env.KITERECALL_HOME, '/data/kiterecall'); return { status: configured ? 0 : 1, stdout: '' } }
    return { status: 1, stdout: '' }
  }
  const run = async () => (await upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec, waitMs: 1 })).kiterecall
  assert.equal((await run()).reason, 'UV_MISSING')
  put('uv'); put('kitetab')
  assert.equal((await run()).reason, 'TYPESAFE_KEY')
  assert.equal(calls.some(line => line.includes('harness install')), false, 'no skill before the person set it up')
  configured = true
  const set = await run()
  assert.equal(set.reason, 'CHROME_REMOTE_DEBUGGING')
  assert.deepEqual(calls.filter(line => line.includes('harness install')), ['kiterecall harness install claude'])
  skill = { detected: true, installed: false, current: false }
  calls.length = 0; await run()
  assert.equal(calls.some(line => line.includes('harness install')), false, 'a removed skill stays removed')
  listed = ''
  assert.equal((await run()).reason, 'KITERECALL_REMOVED')
  listed = 'kiterecall v0.4.0\n'
  assert.equal((await run()).reason, 'KITERECALL_OLD')
  const { products } = upkeepFor(() => ({ kitetab: { state: 'failed' }, agentDesktop: { state: 'failed' }, kiterecall: { ...set, note: 'TYPESAFE' } }))
  products.start(record); await products.settled()
  assert.deepEqual(products.mcpServers(record, 'claude-code'), { kiterecall: { command: join(bin, 'kiterecall'), args: ['mcp'] } })
  assert.match(products.view(record).kiterecall.note, /TypeSafe/)
})

const record = { terminalId: 'mac', host: 'h', user: 'u', port: 22, os: 'macos' }
function upkeepFor(answer, file = null) {
  const sent = []
  const products = createProductUpkeep({ file, pin: '0.3.0', registry: { target: async () => record }, remoteFor: async () => ({ remote: {} }),
    native: { async runRemote(req) { sent.push(req); return { exitCode: 0, stdout: JSON.stringify(answer()) + '\n' } } } })
  return { products, sent }
}

test('the stored result shows a state and an action, and only a claude-code launch gets the MCP servers', async t => {
  const file = join(await temp(t), 'terminal-products.json')
  let answer = { kitetab: { state: 'needs-person', reason: 'CHROME_REMOTE_DEBUGGING', command: '/n', args: ['k'] }, agentDesktop: { state: 'needs-person', reason: 'ACCESSIBILITY', command: '/a', args: ['mcp'] }, kiterecall: { state: 'failed' } }
  const { products, sent } = upkeepFor(() => answer, file)
  assert.equal(products.view(record), null)
  products.start(record); await products.settled()
  assert.deepEqual(sent[0].args, ['-', '0.3.0', '1.4.1'])
  assert.deepEqual(products.mcpServers(record, 'claude-code'), { kitetab: { command: '/n', args: ['k'] } })
  const at = version => ({ container: version, terminal: version })
  assert.equal(products.mcpServers(record, 'codex-cli'), null, 'versions unknown')
  assert.equal(products.mcpServers(record, 'grok-cli', { container: '0.70.192', terminal: '0.70.193' }), null)
  assert.equal(products.mcpServers(record, 'cursor-machine', { container: '0.70.193', terminal: '0.70.192' }), null)
  assert.equal(products.mcpServers(record, 'claude-machine', at('0.70.193')), null)
  for (const harness of ['codex-cli', 'antigravity-machine']) assert.deepEqual(products.mcpServers(record, harness, at('0.71.0')), { kitetab: { command: '/n', args: ['k'] } })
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
