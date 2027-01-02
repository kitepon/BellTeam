// The run channel (README F22): the item fixes the command and holds the secrets; the caller only pipes bytes in and out. The secrets live in this process, in the run's
// environment, in 0600 files on a tmpfs folder that is deleted at the end, and in a per-run ssh-agent; never in argv and never in the answer.
import { spawn as nodeSpawn } from 'node:child_process'
import { connect as netConnect } from 'node:net'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { appendFile, chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import definition from './run.machine.json' with { type: 'json' }
import { createRunner } from '../diagrams/runner.mjs'

export const RUN_ROOT = '/run/bellteam-server/auth-run'
export const STATE_ROOT = '/srv/bellteam/state/auth-mediation/run-state' // persistent, owned by the child
export const SOCKET_ROOT = '/srv/bellteam/shared/tools/auth-mediation/run-sockets' // shared with the host: a service's unix socket here is reachable from main-server (relay.py makes it 1777)
export const LOG_ROOT = SOCKET_ROOT + '/.logs' // run_log (F22): a leading dot, so no item folder can ever take this name
const LOG_MAX = 1 << 20, LOG_LINE = 4096 // current.log rotates to previous.log at 1 MiB: at most 2 MiB per item
const HEARTBEAT_MS = 15000, MAX_RUNS = 4, STDERR_MAX = 65536, DEFAULT_SECONDS = 3600, MAX_SECONDS = 86400, DEFAULT_IN = 4 * 2 ** 30
const PATH_ENV = '/srv/bellteam/shared/tools/age/bin:/srv/bellteam/shared/tools/cloudflared/bin:/usr/local/bin:/usr/bin:/bin'
const refuse = message => Object.assign(new Error(message), { code: 'RUN_REFUSED' })
const live = new Map() // run id -> { item, run (state machine auth-run), done, survive, holder }

export const stopRuns = (item, ends = () => true) => { for (const slot of live.values()) if ((!item || slot.item === item) && ends(slot.holder, slot.item)) slot.run.send({ type: 'STOP' }) }
// The child's own end (disconnect, SIGTERM, a row exchange): every command dies and its folder is removed before the process goes.
// A run_survive run (README F25) lives in the run host and outlives its caller's stream; the host lists them for the child's reconcile.
export const liveRuns = () => [...live.values()].map(({ item, holder, survive }) => ({ item, holder, survive }))
export const stopAllRuns = async () => { const all = [...live.values()]; stopRuns(); await Promise.allSettled(all.map(run => run.done)) }

// The run_log of one run: stdout and stderr line by line with a UTC stamp, secret values replaced, into <logRoot>/<item>/current.log (0644 in a 0755 folder owned by this uid, so a seat can read it).
// Logging never stops the run: any failure (a folder someone else made, a full disk) just means no log.
async function openRunLog(logRoot, folder, secrets, logMax) {
  let dir
  try {
    for (const d of [logRoot, join(logRoot, folder)]) { await mkdir(d, { mode: 0o755 }).catch(e => { if (e.code !== 'EEXIST') throw e }); const s = await lstat(d); if (!s.isDirectory() || s.uid !== process.getuid()) return null; await chmod(d, 0o755); dir = d }
  } catch { return null }
  const file = join(dir, 'current.log'); let size = (await stat(file).catch(() => null))?.size ?? 0, chain = Promise.resolve()
  const put = text => { chain = chain.then(async () => { try { if (size >= logMax) { await rename(file, join(dir, 'previous.log')); size = 0 } await appendFile(file, text, { mode: 0o644 }); size += Buffer.byteLength(text) } catch {} }) }
  const line = (tag, text) => put(`${new Date().toISOString()} ${tag} ${secrets.reduce((all, s) => all.split(s).join('[redacted]'), text.slice(0, LOG_LINE))}\n`) // shortcut: a secret split across two lines is not scrubbed; the item owners keep secrets out of the output they ask to log
  const stream = tag => { let rest = ''; return { push(chunk) { const parts = (rest + chunk.toString('utf8')).split('\n'); rest = parts.pop(); if (rest.length > LOG_LINE) { parts.push(rest); rest = '' } for (const p of parts) line(tag, p) }, flush() { if (rest) line(tag, rest); rest = '' } } }
  return { out: stream('out'), err: stream('err'), note: text => line('run', text), close: () => chain }
}

// A run folder records the process group of its command and its agent (pid + start time, so a reused pid is never hit). At child start every folder left by a child that was
// killed hard is swept: the leftover command and agent die and the secret files go.
const startOf = pid => { try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19] } catch { return null } }
export async function sweepStaleRuns(root = RUN_ROOT) {
  let names = []; try { names = await readdir(root) } catch { return 0 }
  for (const name of names.filter(n => n.startsWith('run-'))) {
    try { for (const p of JSON.parse(readFileSync(join(root, name, 'pids.json'), 'utf8')).procs) if (startOf(p.pid) === p.start) { try { process.kill(p.group ? -p.pid : p.pid, 'SIGKILL') } catch {} } } catch {}
    await rm(join(root, name), { recursive: true, force: true }).catch(() => {})
  }
  return names.length
}

// Pure: the item's fields -> the plan of one run, or a refusal. Secrets are every run_env_*, run_file_*, run_ssh_key and run_stdin_prefix value.
export function planRun(fields) {
  let argv
  try { argv = JSON.parse(fields.run_argv ?? '') } catch { throw refuse('The key item has no usable command.') }
  if (!Array.isArray(argv) || argv.length < 1 || argv.length > 64 || !argv.every(a => typeof a === 'string' && a.length >= 1 && a.length <= 4096 && !a.includes('\0')) || !argv[0].startsWith('/') && !/^[A-Za-z0-9._-]+$/u.test(argv[0])) throw refuse('The key item has no usable command.')
  const env = {}, files = {}, secrets = []
  for (const [label, value] of Object.entries(fields)) {
    let m
    if ((m = /^run_env_([A-Z][A-Z0-9_]{0,63})$/u.exec(label))) { env[m[1]] = value; secrets.push(value) }
    else if ((m = /^run_file_([A-Z][A-Z0-9_]{0,63})$/u.exec(label))) { files[m[1]] = value; secrets.push(value) }
  }
  if (fields.run_ssh_key) secrets.push(fields.run_ssh_key)
  if (fields.run_stdin_prefix) secrets.push(fields.run_stdin_prefix)
  for (const secret of secrets) if (secret.length >= 6 && argv.some(a => a.includes(secret))) throw refuse('The key item puts a secret in the command line.') // argv is visible to every process
  if (fields.run_survive !== undefined && fields.run_survive !== '0' && fields.run_survive !== '1') throw refuse('The key item has no usable survive flag.')
  const survive = fields.run_survive === '1'
  if (survive && (fields.run_stdin !== '0' || fields.run_stdin_prefix)) throw refuse('A survive run takes no input.') // a reattach has no input to pipe again
  if (fields.run_log !== undefined && fields.run_log !== '0' && fields.run_log !== '1') throw refuse('The key item has no usable log flag.')
  const seconds = Number(fields.run_max_seconds ?? DEFAULT_SECONDS), bytesIn = Number(fields.run_max_bytes_in ?? DEFAULT_IN)
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_SECONDS || !Number.isFinite(bytesIn) || bytesIn < 0) throw refuse('The key item has no usable limits.')
  const name = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u
  if ((fields.run_state_dir !== undefined && fields.run_state_dir !== '1') || (fields.run_socket_dir !== undefined && fields.run_socket_dir !== '1')) throw refuse('The key item has no usable folders.')
  return { stateDir: fields.run_state_dir === '1', socketDir: fields.run_socket_dir === '1', folderName: name, argv, env, files, sshKey: fields.run_ssh_key, prefix: fields.run_stdin_prefix, stdin: fields.run_stdin !== '0', seconds: seconds || 0, bytesIn, secrets: secrets.filter(s => s.length >= 6), parallel: fields.run_parallel === '1', survive, log: fields.run_log === '1' }
}

// A survive run that is still alive takes a new stream (the caller came back after a Body swap); only the caller that started it may. Returns false when no such run lives.
export async function attachRun(item, holder, stream, { connect = netConnect } = {}) {
  const slot = [...live.values()].find(r => r.item === item && r.survive)
  if (!slot) return false
  if (slot.holder !== holder || slot.run.value === 'starting' || slot.run.value === 'stop_requested') throw refuse('This key is already in use.') // that run is still starting
  const socket = await new Promise((resolve, reject) => { const s = connect({ path: stream, allowHalfOpen: true }); s.once('connect', () => resolve(s)); s.once('error', () => reject(refuse('The caller is gone.'))) })
  // The run can end during the connect. Not false: the run host would start a new command on this stream, which the listener accepts only once.
  if (slot.run.value === 'ended') { socket.destroy(); throw refuse('This run has just ended.') }
  slot.run.send({ type: 'ATTACH', stream: socket })
  return true
}

const frame = (tag, data) => { const head = Buffer.alloc(5); head[0] = tag; head.writeUInt32BE(data.length, 1); return Buffer.concat([head, data]) }

// Starts the run and returns once the process is spawned and joined to the caller's stream; the end (exit code, counts) goes to onEnd.
export async function startRun(plan, { item, stream, onEnd, holder = null, spawn = nodeSpawn, connect = netConnect, root = RUN_ROOT, stateRoot = STATE_ROOT, socketRoot = SOCKET_ROOT, logRoot = LOG_ROOT, logMax = LOG_MAX }) {
  if (!plan.parallel && [...live.values()].some(run => run.item === item)) throw refuse('This key is already in use.')
  // A permanent single-instance run (run_max_seconds=0, not run_parallel) takes no slot: there is at most one per item, and services must not starve short runs.
  const counted = !(plan.seconds === 0 && !plan.parallel)
  if (counted && [...live.values()].filter(run => run.counted).length >= MAX_RUNS) throw refuse('Too many runs are in progress.')
  let finish; const done = new Promise(resolve => { finish = resolve })
  // Reserved before the first await, so concurrent starts see it and a stop during startup is not lost.
  // The actions work on what exists once the command is spawned; the machine sends them only from then on.
  let child = null, out = null, killed = null // out: where frames go now; a survive run may have none (its caller is gone) and drops the output
  const watch = s => { const lost = () => { if (out !== s) return; out = null; run.send({ type: 'STREAM_LOST' }) }; s.on('close', lost); s.on('error', lost) } // only the current stream counts: a replaced one closes later
  const swapStream = ({ stream: next }) => { const old = out; out = next; watch(next); try { old?.destroy() } catch {} }
  const kill = (_event, { reason }) => {
    killed ??= reason
    try { child.stdout?.resume(); child.stderr?.resume() } catch {}
    try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} }
  }
  const run = createRunner(definition, { guards: { survive: () => plan.survive }, actions: { kill, swapStream } })
  const id = Symbol(), slot = { item, counted, survive: plan.survive, holder, done, run }
  live.set(id, slot)
  const release = () => { live.delete(id); finish() }
  const dir = await mkdir(root, { recursive: true, mode: 0o700 }).then(() => mkdtemp(join(root, 'run-'))).catch(error => { release(); throw error })
  const agents = []
  const record = group => writeFileSync( // sync: a yield between spawn and its listeners loses a quick command's output and close
    join(dir, 'pids.json'), JSON.stringify({ procs: [...agents.map(a => ({ pid: a.pid, start: startOf(a.pid), group: false })), ...(group ? [{ pid: group, start: startOf(group), group: true }] : [])] }), { mode: 0o600 })
  const cleanup = async () => { for (const a of agents) try { a.kill('SIGKILL') } catch {}; await rm(dir, { recursive: true, force: true }).catch(() => {}) }
  let socket
  try {
    const env = { PATH: PATH_ENV, HOME: dir, LANG: 'C.UTF-8', ...plan.env }
    // Item-asked folders, named after the item (never after the caller): a persistent state folder (0700) and a socket folder (0755) the host can reach.
    const folder = item.replace(/^run /u, '')
    if (plan.stateDir || plan.socketDir || plan.log) { if (!plan.folderName.test(folder)) throw refuse('The key item has no usable folders.') }
    if (plan.stateDir) { env.STATE_DIR = join(stateRoot, folder); await mkdir(env.STATE_DIR, { recursive: true, mode: 0o700 }) }
    if (plan.socketDir) { env.SOCKET_DIR = join(socketRoot, folder); await mkdir(env.SOCKET_DIR, { recursive: true, mode: 0o755 }); await chmod(env.SOCKET_DIR, 0o755) }
    for (const [name, value] of Object.entries(plan.files)) { const path = join(dir, name.toLowerCase()); await writeFile(path, value.endsWith('\n') ? value : value + '\n', { mode: 0o600 }); env[name] = path }
    if (plan.sshKey) {
      const sock = join(dir, 'agent.sock'), agent = spawn('ssh-agent', ['-D', '-a', sock], { stdio: 'ignore', env: { PATH: PATH_ENV } }); agents.push(agent)
      for (let i = 0; i < 60 && !existsSync(sock); i++) await new Promise(r => setTimeout(r, 50))
      await new Promise((resolve, reject) => { const add = spawn('ssh-add', ['-q', '-'], { stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: PATH_ENV, SSH_AUTH_SOCK: sock } }); add.on('exit', code => code === 0 ? resolve() : reject(refuse('The key item has no usable ssh key.'))); add.on('error', () => reject(refuse('The key item has no usable ssh key.'))); add.stdin.end(plan.sshKey.endsWith('\n') ? plan.sshKey : plan.sshKey + '\n') })
      env.SSH_AUTH_SOCK = sock
      record(null)
    }
    socket = await new Promise((resolve, reject) => { const s = connect({ path: stream, allowHalfOpen: true }); s.once('connect', () => resolve(s)); s.once('error', () => reject(refuse('The caller is gone.'))) })
    const log = plan.log ? await openRunLog(logRoot, folder, plan.secrets, logMax) : null // before spawn: an await after it could miss the child's close
    if (run.value === 'stop_requested') throw refuse('This key was stopped.') // no await between this check and the spawn
    child = spawn(plan.argv[0], plan.argv.slice(1), { env, cwd: dir, detached: true, stdio: [plan.stdin || plan.prefix ? 'pipe' : 'ignore', 'pipe', 'pipe'] }) // own process group: a kill reaches what the command started
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => reject(refuse('The command cannot start.'))) })
    log?.note(`start pid ${child.pid}`)
    const started = Date.now(); let bytesIn = 0, bytesOut = 0
    out = socket
    record(child.pid)
    run.send({ type: 'SPAWNED' }) // a stop that came between the spawn and here kills now
    // A heartbeat frame (tag 4, empty) every 15 s: when the caller is gone, the relay's write fails and it closes the stream, so a silent long-lived command (cloudflared) still ends with its caller.
    const beat = setInterval(() => { try { out?.write(frame(4, Buffer.alloc(0))) } catch {} }, HEARTBEAT_MS)
    const timer = plan.seconds ? setTimeout(() => run.send({ type: 'TIME_LIMIT' }), plan.seconds * 1000) : null
    if (child.stdin) {
      child.stdin.on('error', () => {})
      if (plan.prefix) child.stdin.write(plan.prefix.endsWith('\n') ? plan.prefix : plan.prefix + '\n')
      if (plan.stdin) {
        socket.on('data', chunk => { bytesIn += chunk.length; if (bytesIn > plan.bytesIn) return run.send({ type: 'INPUT_LIMIT' }); if (!child.stdin.write(chunk)) { socket.pause(); child.stdin.once('drain', () => socket.resume()) } })
        socket.on('end', () => child.stdin.end())
      } else child.stdin.end()
    }
    child.stdout.on('data', chunk => {
      bytesOut += chunk.length; log?.out.push(chunk)
      const o = out
      if (o && !o.destroyed && !o.write(frame(1, chunk))) {
        child.stdout.pause()
        const resume = () => { o.off('drain', resume); o.off('close', resume); o.off('error', resume); child.stdout.resume() }
        o.once('drain', resume); o.once('close', resume); o.once('error', resume)
      }
    })
    let errSize = 0
    child.stderr.on('data', chunk => { log?.err.push(chunk); if (errSize >= STDERR_MAX) return; let text = chunk.subarray(0, STDERR_MAX - errSize); errSize += text.length; text = Buffer.from(plan.secrets.reduce((all, s) => all.split(s).join('[redacted]'), text.toString('latin1')), 'latin1'); out?.write(frame(2, text)) })
    watch(socket)
    child.once('close', async (code, signal) => {
      if (run.value === 'ended') return
      run.send({ type: 'CLOSED' }); clearTimeout(timer); clearInterval(beat); live.delete(id)
      const exit = killed ? 124 + (killed === 'hangup' ? 0 : 1) : code ?? 128, summary = { exit, reason: killed ?? (signal ? 'signal' : 'exit'), bytes_in: bytesIn, bytes_out: bytesOut, seconds: Math.round((Date.now() - started) / 1000) }
      try { out?.write(frame(3, Buffer.from(String(exit)))); out?.end() } catch {}
      if (log) { log.out.flush(); log.err.flush(); log.note(`end exit ${exit} reason ${summary.reason} seconds ${summary.seconds}`); await log.close() }
      await cleanup(); finish()
      onEnd?.(summary)
    })
  } catch (error) { run.send({ type: 'SETUP_FAILED' }); socket?.destroy(); await cleanup(); release(); throw error }
}
