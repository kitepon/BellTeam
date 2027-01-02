import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import { createProductUpkeep, kitetabPin } from '../src/terminals/products.mjs'

const { upkeep } = createRequire(import.meta.url)('../src/terminals/products-remote.cjs')
const temp = async t => { const dir = await mkdtemp(join(tmpdir(), 'products-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir }

test('the KiteTab pin is the higher of Body\'s value and the minimum; anything but x.y.z is the minimum', () => {
  assert.deepEqual(['1.1.0', '1.0.10', '0.2.1', 'latest', undefined].map(kitetabPin), ['1.1.0', '1.0.10', '1.0.2', '1.0.2', '1.0.2'])
})

test('the terminal program installs the pins once, and a failed install is reported per product without throwing', async t => {
  const home = await temp(t), installs = []
  const exec = (command, args) => {
    if (args.includes('install') && args.includes('-g')) installs.push(args.at(-1))
    return { status: 1, stdout: '', stderr: 'offline' }
  }
  const run = () => upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec })
  const result = await run()
  assert.deepEqual([result.kitetab.state, result.kitetab.reason, result.agentDesktop.reason], ['failed', 'NPM_INSTALL_FAILED', 'NPM_INSTALL_FAILED'])
  assert.ok(installs.some(spec => spec === 'kitetab@0.1.4') && installs.includes('agent-desktop@1.4.1'), installs.join(' '))
  const old = await upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '20.0.0', exec })
  assert.deepEqual([old.kitetab.reason, old.agentDesktop.reason], ['NODE_TOO_OLD', 'NODE_TOO_OLD'])
})

test('the terminal program leaves a run held by a live process alone', async t => {
  const home = await temp(t)
  mkdirSync(join(home, '.bellteam', 'products'), { recursive: true })
  const exec = () => ({ status: 1, stdout: '' })
  const deps = { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec }
  let inner
  await upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, { ...deps, exec: () => { inner ??= upkeep({ kitetab: '0.1.4', agentDesktop: '1.4.1' }, deps); return { status: 1, stdout: '' } } })
  assert.deepEqual(await inner, { busy: true })
})

test('KiteTab is set up by its add-on, Chrome open or not; no relay service is installed or started, and an old relay is not handed out', async t => {
  const home = await temp(t), calls = []
  const modules = join(home, '.bellteam', 'products', 'lib', 'node_modules')
  for (const [name, version] of [['kitetab', '0.2.1'], ['agent-desktop', '1.4.1']]) {
    mkdirSync(join(modules, name), { recursive: true }); writeFileSync(join(modules, name, 'package.json'), JSON.stringify({ version }))
  }
  const exec = (command, args) => {
    calls.push([command, ...args].join(' '))
    return args.includes('--version') ? { status: 0, stdout: '0.2.1\n' } : { status: 1, stdout: '' }
  }
  const run = async () => (await upkeep({ kitetab: '0.2.1', agentDesktop: '1.4.1' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec })).kitetab
  const relay = createServer()
  relay.on('upgrade', (request, socket) => socket.end(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-KiteTab-Proof: ${createHmac('sha256', Buffer.from('ab', 'hex')).update(request.headers['x-kitetab-nonce']).digest('hex')}\r\n\r\n`))
  t.after(() => relay.close())
  await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve))
  const endpoint = join(home, 'elsewhere')
  const serve = mode => writeFileSync(endpoint, JSON.stringify({ url: `ws://127.0.0.1:${relay.address().port}/devtools/browser`, token: 't', proofKey: 'ab', ...(mode ? { mode } : {}) }))
  mkdirSync(join(home, '.config', 'kitetab'), { recursive: true })
  serve(); writeFileSync(join(home, '.config', 'kitetab', 'endpoint'), await readFile(endpoint))
  assert.equal((await run()).reason, 'KITETAB_ADDON', 'an old relay answers, no add-on')
  const host = join(home, '.local', 'share', 'kitetab', 'host')
  mkdirSync(host, { recursive: true })
  writeFileSync(join(host, 'config.json'), JSON.stringify({ version: '1.0.0', stateFile: endpoint }))
  assert.equal((await run()).reason, 'KITETAB_ADDON', 'an old relay holds the endpoint')
  serve('extension')
  assert.deepEqual([(await run()).state, (await run()).note], ['ready', undefined])
  await rm(endpoint)
  assert.deepEqual([(await run()).state, (await run()).note], ['ready', 'KITETAB_OPEN_CHROME'], 'Chrome closed')
  assert.equal(calls.some(line => /install\.sh|register-task|systemctl .*kitetab/.test(line)), false)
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
  await upkeep({ kitetab: '0.2.1', agentDesktop: '1.4.1' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec })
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
    if (line.startsWith('uv tool install')) { listed = 'kiterecall v0.5.1 [required:  https://github.com/kitepon/kiterecall/archive/x.tar.gz]\n- kiterecall\n'; put('kiterecall'); return { status: 0, stdout: '' } }
    if (line === 'kitetab --version') return { status: 0, stdout: kitetabVersion + '\n' }
    if (line === 'kiterecall status') return { status: 0, stdout: JSON.stringify({ phonebooks: '/data/kiterecall/phonebooks', browser: { history_readable: true }, harnesses: { claude: skill, codex: { ...skill, detected: false } } }) }
    if (line === 'kiterecall install') { assert.equal(options.env.KITERECALL_HOME, '/data/kiterecall'); return { status: configured ? 0 : 1, stdout: '' } }
    return { status: 1, stdout: '' }
  }
  const run = async () => (await upkeep({ kitetab: '1.0.0', agentDesktop: '1.4.1' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec })).kiterecall
  assert.equal((await run()).reason, 'UV_MISSING')
  put('uv'); put('kitetab')
  let kitetabVersion = '0.2.1'
  assert.equal((await run()).reason, 'TYPESAFE_KEY')
  assert.equal(calls.some(line => line.includes('harness install')), false, 'no skill before the person set it up')
  configured = true
  assert.equal((await run()).reason, 'KITETAB_ADDON', 'no add-on')
  const host = join(home, '.local', 'share', 'kitetab', 'host'), modules = join(prefix, 'lib', 'node_modules', 'kitetab')
  mkdirSync(host, { recursive: true }); writeFileSync(join(host, 'config.json'), '{"version":"1.0.0"}')
  mkdirSync(modules, { recursive: true }); writeFileSync(join(modules, 'package.json'), '{"version":"0.2.1"}')
  // The link an earlier upkeep made to our older copy is removed; the stand-in below is the person's own kitetab.
  await rm(join(bin, 'kitetab')); symlinkSync(join(prefix, 'bin', 'kitetab'), join(bin, 'kitetab'))
  assert.equal((await run()).reason, 'KITETAB_ADDON')
  assert.equal(lstatSync(join(bin, 'kitetab'), { throwIfNoEntry: false }), undefined)
  put('kitetab')
  writeFileSync(join(modules, 'package.json'), '{"version":"1.0.0"}')
  assert.equal((await run()).reason, 'KITETAB_ADDON', 'the seat finds an older kitetab')
  kitetabVersion = '1.0.0'
  // Our installed copy must be the pin, or the run installs again.
  const tab = await upkeep({ kitetab: '1.0.0', agentDesktop: '1.4.1' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: process.execPath, nodeVersion: '22.1.0', exec: (command, args, options) => args.includes('--version') && args[0].endsWith('kitetab.mjs') ? { status: 0, stdout: '1.0.0\n' } : exec(command, args, options) })
  const set = tab.kiterecall
  assert.equal(set.state, 'ready')
  assert.deepEqual(calls.filter(line => line.includes('harness install')), ['kiterecall harness install claude'])
  skill = { detected: true, installed: false, current: false }
  calls.length = 0; await run()
  assert.equal(calls.some(line => line.includes('harness install')), false, 'a removed skill stays removed')
  listed = ''
  assert.equal((await run()).reason, 'KITERECALL_REMOVED')
  listed = 'kiterecall v0.4.0\n'
  assert.equal((await run()).reason, 'KITERECALL_OLD')
  const { products } = upkeepFor(() => ({ kitetab: { state: 'failed' }, agentDesktop: { state: 'failed' }, codemode: { state: 'failed' }, kiterecall: { ...set, note: 'TYPESAFE' } }))
  products.start(record); await products.settled()
  assert.deepEqual(products.mcpServers(record, 'claude-code'), { kiterecall: { command: join(bin, 'kiterecall'), args: ['mcp'] } })
  assert.match(products.view(record).kiterecall.note, /TypeSafe/)
})

const record = { terminalId: 'mac', host: 'h', user: 'u', port: 22, os: 'macos' }
function upkeepFor(answer, file = null) {
  const sent = []
  const products = createProductUpkeep({ file, pin: '1.1.0', registry: { target: async () => record }, remoteFor: async () => ({ remote: {} }),
    native: { async runRemote(req) { sent.push(req); return { exitCode: 0, stdout: JSON.stringify(answer()) + '\n' } } } })
  return { products, sent }
}

test('the stored result shows a state and an action, and only a claude-code launch gets the MCP servers', async t => {
  const file = join(await temp(t), 'terminal-products.json')
  let answer = { kitetab: { state: 'ready', command: '/n', args: ['k'] }, agentDesktop: { state: 'needs-person', reason: 'ACCESSIBILITY', command: '/a', args: ['mcp'] }, codemode: { state: 'failed' }, kiterecall: { state: 'failed' } }
  const { products, sent } = upkeepFor(() => answer, file)
  assert.equal(products.view(record), null)
  products.start(record); await products.settled()
  assert.deepEqual(sent[0].args, ['-', '1.1.0', '1.4.1', '0.1.0'])
  assert.deepEqual(products.mcpServers(record, 'claude-code'), { kitetab: { command: '/n', args: ['k'] } })
  const at = version => ({ container: version, terminal: version })
  assert.equal(products.mcpServers(record, 'codex-cli'), null, 'versions unknown')
  assert.equal(products.mcpServers(record, 'grok-cli', { container: '0.70.192', terminal: '0.70.193' }), null)
  assert.equal(products.mcpServers(record, 'cursor-machine', { container: '0.70.193', terminal: '0.70.192' }), null)
  assert.equal(products.mcpServers(record, 'claude-machine', at('0.70.193')), null)
  for (const harness of ['codex-cli', 'antigravity-machine']) assert.deepEqual(products.mcpServers(record, harness, at('0.71.0')), { kitetab: { command: '/n', args: ['k'] } })
  assert.equal(products.mcpServers(record, 'opencode-machine', at('0.70.206')), null)
  assert.deepEqual(products.mcpServers(record, 'opencode-machine', at('0.70.207')), { kitetab: { command: '/n', args: ['k'] } })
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

test('the Code Mode gateway has its own folder per pin, needs Node 24 and passes the stdio gate', async t => {
  const home = await temp(t), installs = []
  const at = join(home, '.bellteam', 'products', 'codemode', '0.1.0'), dir = join(at, 'lib', 'node_modules', 'mcp-lazy-codemode')
  const exec = (command, args) => {
    if (args[0] === 'install' && args.at(-1) === 'mcp-lazy-codemode@0.1.0') {
      installs.push(args[3])
      mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.1.0', bin: { 'mcp-lazy-codemode': 'src/cli.mjs' } }))
      return { status: 0, stdout: '' }
    }
    return args[0] === join(dir, 'src', 'cli.mjs') ? { status: 0, stdout: 'mcp-lazy-codemode 0.1.0\n' } : { status: 1, stdout: '' }
  }
  const run = nodeVersion => upkeep({ kitetab: '1.0.2', agentDesktop: '1.4.1', codemode: '0.1.0' }, { platform: 'linux', arch: 'x64', home, env: {}, execPath: '/n', nodeVersion, exec })
  const old = await run('22.1.0')
  assert.deepEqual([old.codemode.reason, old.kitetab.reason, installs.length], ['NODE_TOO_OLD', 'NPM_INSTALL_FAILED', 0])
  const ready = { state: 'ready', version: '0.1.0', command: '/n', args: [join(dir, 'src', 'cli.mjs')] }
  assert.deepEqual((await run('24.0.0')).codemode, ready)
  await run('24.0.0')
  assert.deepEqual(installs, [at], 'installed once')

  let answer = { kitetab: { state: 'failed' }, agentDesktop: { state: 'failed' }, codemode: ready, kiterecall: { state: 'failed' } }
  const { products } = upkeepFor(() => answer)
  products.start(record); await products.settled()
  assert.deepEqual(products.codeMode(record, 'codex-cli', { container: '0.71.0', terminal: '0.71.0' }), { command: '/n', args: ready.args })
  assert.equal(products.codeMode(record, 'codex-cli'), null, 'versions unknown')
  assert.equal(products.mcpServers(record, 'claude-code'), null, 'the gateway is not a product MCP server')
  answer = { ...answer, codemode: { state: 'failed', reason: 'NODE_TOO_OLD' } }
  products.start(record); await products.settled()
  assert.equal(products.codeMode(record, 'claude-code'), null)
  assert.match(products.view(record).codemode.action, /24以上/)
})

test('a result stored by the earlier program is not handed out', async t => {
  const file = join(await temp(t), 'terminal-products.json')
  writeFileSync(file, JSON.stringify({ mac: { identity: JSON.stringify(['h', 'u', 22, 'macos']), kitetab: { state: 'ready', command: '/n', args: [] }, agentDesktop: { state: 'failed' }, kiterecall: { state: 'failed' } } }))
  const { products } = upkeepFor(() => ({}), file)
  assert.equal(products.mcpServers(record, 'claude-code'), null)
})

test('a first run that cannot answer is failed, and a busy one unknown', async () => {
  const lost = upkeepFor(() => ({})), busy = upkeepFor(() => ({ busy: true }))
  for (const { products } of [lost, busy]) { products.start(record); await products.settled() }
  assert.deepEqual([lost.products.view(record).kitetab.state, busy.products.view(record).kitetab.state], ['failed', 'unknown'])
})
