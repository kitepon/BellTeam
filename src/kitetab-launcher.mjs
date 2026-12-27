#!/usr/bin/env node
// P-LAUNCH (docs/architecture/modules/runtime/kitetab-launcher.md): one KiteTab relay per Bot in front of the Body's P-CDP port, then `kitetab mcp|ab` in the Bot's scope.
import { spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { seatSessionBotIds } from './seat-name.mjs'

const START_MS = 10_000, PROBE_MS = 2000
// Longer than the MCP entry's idleStop (config/harness-products.json): a running forwarder cannot restart an exited relay.
const RELAY_IDLE_EXIT_MS = 30 * 60_000
const SELF = fileURLToPath(import.meta.url)

// Cursor leaves `${env:NAME}` as that text when the seat has no such variable.
const read = (env, name) => env[name] && !env[name].startsWith('${env:') ? env[name] : undefined
const botDir = (botId, env) => join(read(env, 'BELLTEAM_HOME') ?? homedir(), '.cache', 'bellteam-kitetab', botId)

export function kitetabBotId(env) {
  const bots = join(read(env, 'BELLTEAM_ROOT') ?? '/srv/bellteam', 'bots')
  return seatSessionBotIds(read(env, 'AITERM_SESSION_ID')).find(id => id.length <= 48 && existsSync(join(bots, id))) ?? null
}

// Upgrades a verb path on the relay under a scope no client uses (theirs are ab-<botId>): `close` there closes no tab,
// never opens the upstream and re-arms the idle timer, so it is the liveness probe.
function relayUpgrade(dir, verb) {
  let state
  try { state = JSON.parse(readFileSync(join(dir, 'endpoint'), 'utf8')) } catch { return Promise.resolve(false) }
  if (!state?.url || !state.token || !state.proofKey) return Promise.resolve(false)
  const url = new URL(state.url), nonce = randomBytes(16).toString('hex')
  const proof = createHmac('sha256', Buffer.from(state.proofKey, 'hex')).update(nonce, 'ascii').digest('hex')
  return new Promise(resolve => {
    const probe = request({ host: '127.0.0.1', port: url.port, path: `${url.pathname}/bellteam-probe/${verb}`, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      Authorization: `Bearer ${state.token}`, 'X-KiteTab-Nonce': nonce } })
    const timer = setTimeout(() => probe.destroy(), PROBE_MS)
    const done = value => { clearTimeout(timer); resolve(value) }
    probe.on('upgrade', (response, socket) => { socket.destroy(); done(response.headers['x-kitetab-proof'] === proof) })
    probe.on('response', response => { response.resume(); done(false) })
    probe.on('error', () => done(false))
    probe.on('close', () => done(false))
    probe.end()
  })
}

// The relay this launcher started, by pid and start time, so a reused pid is never signalled.
const startTime = pid => { try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' '); return fields[0] === 'Z' ? null : fields[19] } catch { return null } }
function recordedRelay(dir) {
  try {
    const { pid, start } = JSON.parse(readFileSync(join(dir, 'relay.pid'), 'utf8'))
    return Number.isInteger(pid) && pid > 1 && start && startTime(pid) === start ? { pid, start } : null
  } catch { return null }
}
async function stopRecordedRelay(dir) {
  const relay = recordedRelay(dir)
  if (!relay) return
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try { process.kill(relay.pid, signal) } catch { return }
    for (const deadline = Date.now() + 2000; Date.now() < deadline; await sleep(50)) if (startTime(relay.pid) !== relay.start) return
  }
}

// Runs under this Bot's flock, so an MCP start and a CLI call start one relay between them.
async function ensureRelay(botId, env) {
  const dir = botDir(botId, env), logFile = join(dir, 'relay.log')
  if (await relayUpgrade(dir, 'close')) return
  await stopRecordedRelay(dir)
  rmSync(join(dir, 'endpoint'), { force: true })
  const log = openSync(logFile, 'w', 0o600)
  const relay = spawn('kitetab', ['relay', '--port', '0', '--state-file', join(dir, 'endpoint')], { cwd: dir, detached: true, stdio: ['ignore', log, log], env: { ...env,
    // shortcut: the fixed internal port unless the environment names another; add it to the harness entry if installs change it.
    KITETAB_UPSTREAM_URL: `ws://127.0.0.1:${read(env, 'BELLTEAM_INTERNAL_PORT') ?? 4181}/api/browser/cdp`,
    KITETAB_UPSTREAM_HEADERS: JSON.stringify({ 'X-Bellteam-Seat': botId }),
    KITETAB_IDLE_EXIT_MS: String(RELAY_IDLE_EXIT_MS) } })
  closeSync(log)
  let ended = null
  relay.on('error', error => { ended = error.message })
  relay.on('exit', code => { ended = `exit ${code}` })
  if (relay.pid) writeFileSync(join(dir, 'relay.pid'), JSON.stringify({ pid: relay.pid, start: startTime(relay.pid) }), { mode: 0o600 })
  for (const deadline = Date.now() + START_MS; Date.now() < deadline && !ended; await sleep(100)) {
    if (await relayUpgrade(dir, 'close')) { relay.unref(); return }
  }
  relay.kill()
  throw new Error(`KiteTab relay did not start (${ended ?? 'no answer in 10 s'}): ${readFileSync(logFile, 'utf8').trim().slice(-500)}`)
}

// Runs a child on this process's stdio; `gone` (checked every `everyMs`, twice in a row) ends it.
function run(command, args, env, { gone, everyMs = 2000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env })
    const forwarders = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, () => child.kill(signal)])
    for (const [signal, forward] of forwarders) process.on(signal, forward)
    let misses = 0
    const watch = gone && setInterval(() => { misses = gone() ? misses + 1 : 0; if (misses === 2) child.kill('SIGTERM') }, everyMs)
    const stop = () => { clearInterval(watch); for (const [name, forward] of forwarders) process.off(name, forward) }
    child.once('error', error => { stop(); reject(error) })
    child.once('exit', (code, signal) => { stop(); resolve(code ?? (signal ? 1 : 0)) })
  })
}

async function remove(botId, env) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/u.test(botId ?? '')) throw new Error('usage: bellteam-kitetab remove <botId>')
  const dir = botDir(botId, env)
  if (!existsSync(dir)) return 0
  if (await relayUpgrade(dir, 'close')) {
    // agent-browser's background session outlives the relay; `close` ends it.
    await run('kitetab', ['ab', '--scope', botId, 'close'], { ...env, KITETAB_STATE_FILE: join(dir, 'endpoint') }).catch(() => {})
    await relayUpgrade(dir, 'shutdown')
  }
  await stopRecordedRelay(dir)
  rmSync(dir, { recursive: true, force: true })
  return 0
}

export async function main([command, ...args], env = process.env) {
  if (command === 'remove') return remove(args[0], env)
  if (command === 'ensure') { await ensureRelay(args[0], env); return 0 }
  if (command !== 'mcp' && command !== 'ab') throw new Error('usage: bellteam-kitetab mcp | ab <agent-browser args...>')
  const botId = kitetabBotId(env)
  if (!botId) throw new Error('bellteam-kitetab works only inside a BellTeam Bot seat (AITERM_SESSION_ID names no Bot here)')
  const dir = botDir(botId, env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // flock -o: the detached relay never inherits the lock. Nothing here writes stdout, which carries the MCP protocol.
  const locked = await run('flock', ['-o', '-w', '30', join(dir, 'lock'), process.execPath, SELF, 'ensure', botId], env)
  if (locked !== 0) return locked
  const logFile = join(dir, 'relay.log'), before = readFileSync(logFile, { flag: 'a+' }).length
  const code = await run('kitetab', [command, '--scope', botId, ...args], { ...env, KITETAB_STATE_FILE: join(dir, 'endpoint') },
    command === 'mcp' ? { gone: () => !recordedRelay(dir) } : {})
  // agent-browser drops the upstream's close reason; the relay writes it, one line per failed attempt.
  if (code !== 0 && command === 'ab') {
    const reason = readFileSync(logFile).subarray(before).toString().trim()
    if (reason) process.stderr.write(`BellTeam browser: ${reason}\n`)
  }
  return code
}

if (process.argv[1] && realpathSync(process.argv[1]) === SELF) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code }, error => { process.stderr.write(`bellteam-kitetab: ${error.message}\n`); process.exitCode = 1 })
}
