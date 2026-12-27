import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { kitetabBotId } from '../src/kitetab-launcher.mjs'

const launcher = fileURLToPath(new URL('../src/kitetab-launcher.mjs', import.meta.url))
const BOT = 'bot-1234abcd'
// Stands in for the kitetab package: `relay` answers the proof and verb upgrades; `mcp`/`ab` record their call.
const stand = `#!/usr/bin/env node
const fs = require('node:fs'), http = require('node:http'), { createHmac, randomBytes } = require('node:crypto')
const [command, ...args] = process.argv.slice(2), note = value => fs.appendFileSync(process.env.STAND_LOG, JSON.stringify(value) + '\\n')
if (command === 'relay') {
  const file = args[args.indexOf('--state-file') + 1], key = randomBytes(32).toString('hex')
  const server = http.createServer().on('upgrade', (req, socket) => {
    note({ verb: req.url })
    socket.end('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nX-KiteTab-Proof: ' + createHmac('sha256', Buffer.from(key, 'hex')).update(req.headers['x-kitetab-nonce']).digest('hex') + '\\r\\n\\r\\n')
    if (req.url.endsWith('/shutdown')) process.exit(0)
  })
  server.listen(0, '127.0.0.1', () => {
    fs.writeFileSync(file, JSON.stringify({ url: 'ws://127.0.0.1:' + server.address().port + '/devtools/browser', token: 'a'.repeat(32), proofKey: key }))
    note({ relay: process.pid, url: process.env.KITETAB_UPSTREAM_URL, headers: process.env.KITETAB_UPSTREAM_HEADERS, idle: process.env.KITETAB_IDLE_EXIT_MS })
  })
} else {
  note({ command, args })
  if (args.includes('refused')) { fs.appendFileSync(process.env.STAND_RELAY_LOG, 'BELLTEAM_CDP_OWNER_PROFILE\\n'); process.exit(1) }
  if (command === 'mcp') setInterval(() => {}, 1000)
}
`

async function seat(t) {
  const root = await mkdtemp(join(tmpdir(), 'kitetab-launcher-'))
  await mkdir(join(root, 'bin'), { recursive: true }); await mkdir(join(root, 'bots', BOT), { recursive: true })
  await writeFile(join(root, 'bin/kitetab'), stand); await chmod(join(root, 'bin/kitetab'), 0o755)
  const dir = join(root, '.cache/bellteam-kitetab', BOT), log = join(root, 'stand.log')
  const env = { PATH: `${join(root, 'bin')}:${process.env.PATH}`, BELLTEAM_HOME: root, BELLTEAM_ROOT: root, AITERM_SESSION_ID: `${BOT}-1st-x1`, STAND_LOG: log, STAND_RELAY_LOG: join(dir, 'relay.log') }
  const run = (...args) => promisify(execFile)(process.execPath, [launcher, ...args], { env })
  const notes = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const relays = async () => (await notes()).filter(entry => entry.relay).map(entry => entry.relay)
  t.after(async () => { await run('remove', BOT).catch(() => {}); await rm(root, { recursive: true, force: true }) })
  return { root, dir, env, run, notes, relays }
}

test('the Bot of a session: account and fork suffixes dropped, a session that is no Bot gets nothing', async t => {
  const { root } = await seat(t)
  const id = session => kitetabBotId({ BELLTEAM_ROOT: root, AITERM_SESSION_ID: session })
  for (const session of [BOT, `${BOT}-2nd-k9`, `${BOT}-fork-0123456789ab`, `${BOT}-1st-x-fork-0123456789ab`]) assert.equal(id(session), BOT)
  for (const session of [undefined, 'child-seat', 'bot-ffffffff', '${env:AITERM_SESSION_ID}', '../x']) assert.equal(id(session), null)
})

test('one relay per Bot, reused; the probe never touches the Bot scope; a refused ab call shows the reason', async t => {
  const { run, notes, relays, env } = await seat(t)
  await run('ab', 'get', 'url'); await run('ab', 'get', 'title')
  const all = await notes()
  assert.equal((await relays()).length, 1)
  const relay = all.find(entry => entry.relay)
  assert.equal(relay.url, 'ws://127.0.0.1:4181/api/browser/cdp')
  assert.deepEqual(JSON.parse(relay.headers), { 'X-Bellteam-Seat': BOT })
  assert.ok(Number(relay.idle) > 10 * 60_000)
  assert.deepEqual(all.find(entry => entry.command).args, ['--scope', BOT, 'get', 'url'])
  assert.ok(all.filter(entry => entry.verb).every(entry => entry.verb === '/devtools/browser/bellteam-probe/close'))
  await assert.rejects(run('ab', 'refused'), error => /BellTeam browser: BELLTEAM_CDP_OWNER_PROFILE/.test(error.stderr) && error.stdout === '')
  await assert.rejects(promisify(execFile)(process.execPath, [launcher, 'ab', 'x'], { env: { ...env, AITERM_SESSION_ID: 'child-seat' } }), /only inside a BellTeam Bot seat/)
})

test('a running mcp ends when its relay is gone, the next call starts another, and remove leaves nothing', { timeout: 30_000 }, async t => {
  const { run, relays, env, dir } = await seat(t)
  const mcp = spawn(process.execPath, [launcher, 'mcp'], { env, stdio: ['pipe', 'ignore', 'inherit'] })
  const exit = new Promise(resolve => mcp.once('exit', resolve))
  t.after(() => mcp.kill())
  await run('ab', 'get', 'url') // concurrent with the mcp start: the flock gives them one relay
  while (!(await relays().catch(() => [])).length) await sleep(50)
  assert.equal((await relays()).length, 1)
  await sleep(500); process.kill((await relays())[0])
  assert.notEqual(await exit, 0)
  await run('ab', 'get', 'url')
  assert.equal((await relays()).length, 2)
  await run('remove', BOT)
  await assert.rejects(stat(dir), { code: 'ENOENT' })
  for (const pid of await relays()) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('Codex and Cursor entries name every variable the launcher reads from the seat', async () => {
  const { mcpServers: { kitetab } } = JSON.parse(await readFile(new URL('../config/kitetab-harness-entries.json', import.meta.url), 'utf8'))
  const names = ['AITERM_SESSION_ID', 'BELLTEAM_HOME', 'BELLTEAM_ROOT']
  assert.deepEqual(kitetab.codex.env_vars, names)
  assert.deepEqual(kitetab.cursor.env, Object.fromEntries(names.map(name => [name, `\${env:${name}}`])))
})
