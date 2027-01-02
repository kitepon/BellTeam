import assert from 'node:assert/strict'
import test from 'node:test'
import { createConnection, createServer } from 'node:net'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { spawn } from 'node:child_process'
import { pbkdf2 } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { attachRun, liveRuns, planRun, startRun, stopAllRuns, stopRuns, sweepStaleRuns } from '../src/auth-mediation/run.mjs'
import { validateAuthMediationRequest } from '../src/auth-mediation-protocol.mjs'
import definition from '../src/auth-mediation/run.machine.json' with { type: 'json' }
import { createRunner } from '../src/diagrams/runner.mjs'

// The relay's side of a run: a socket the module child joins; frames come back as [tag, bytes].
async function relaySide(feed) {
  const dir = await mkdtemp(join(tmpdir(), 'run-')), path = join(dir, 'x.sock'), frames = []
  let buffer = Buffer.alloc(0), done
  const finished = new Promise(resolve => { done = resolve })
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on('data', chunk => { buffer = Buffer.concat([buffer, chunk]); while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) { const n = buffer.readUInt32BE(1); frames.push([buffer[0], buffer.subarray(5, 5 + n)]); buffer = buffer.subarray(5 + n) } })
    socket.on('end', () => socket.end()); socket.on('close', done); feed?.(socket)
  })
  await new Promise(resolve => server.listen(path, resolve))
  return { path, dir, frames, finished, server, bytes: tag => Buffer.concat(frames.filter(f => f[0] === tag).map(f => f[1])) }
}
const FIELDS = { run_argv: JSON.stringify(['/bin/sh', '-c', 'cat']), run_max_seconds: '20' }
const go = async (fields, input, { feed } = {}) => {
  const side = await relaySide(socket => feed ? feed(socket) : (socket.end(input)))
  let end; const ended = new Promise(resolve => { end = resolve })
  await startRun(planRun(fields), { item: 'run t', stream: side.path, onEnd: end, root: join(side.dir, 'runs') })
  const summary = await ended; await side.finished; side.server.close()
  return { side, summary, exit: Number(side.bytes(3)) }
}

test('run: a binary stream goes in and comes back unchanged through the fixed command; the exit code and counts come last', async () => {
  const data = Buffer.alloc(5 * 1048576 + 7); for (let i = 0; i < data.length; i++) data[i] = (i * 31 + 7) & 255
  const r = await go(FIELDS, data)
  assert.ok(r.side.bytes(1).equals(data)); assert.equal(r.exit, 0); assert.equal(r.summary.bytes_in, data.length); assert.equal(r.summary.bytes_out, data.length); assert.equal(r.summary.reason, 'exit')
})

test('run: secrets reach the command as env and as a 0600 file, and the first stdin bytes are the secret prefix; stderr never shows a secret', async () => {
  const fields = { run_argv: JSON.stringify(['/bin/sh', '-c', 'read first; printf "%s|%s|" "$first" "$TOKEN"; cat "$KEYFILE" | head -c 6; stat -c %a "$KEYFILE" >&2; echo "$TOKEN" >&2; cat']), run_env_TOKEN: 'tok-secret-12345', run_file_KEYFILE: 'file-secret-67890', run_stdin_prefix: 'prefix-secret-1' }
  const r = await go(fields, 'tail-bytes')
  assert.equal(r.side.bytes(1).toString(), 'prefix-secret-1|tok-secret-12345|file-stail-bytes') // a fixed command's stdout is its product
  assert.match(r.side.bytes(2).toString(), /^600\n\[redacted\]\n$/u); assert.equal(r.exit, 0)
})

test('run: an item with a secret in the command line is refused; a bad command or limits are refused', () => {
  assert.throws(() => planRun({ run_argv: JSON.stringify(['/bin/echo', 'tok-secret-12345']), run_env_TOKEN: 'tok-secret-12345' }), /command line/u)
  for (const run_argv of ['nope', '[]', '[1]', '[""]', JSON.stringify(['a\0b']), JSON.stringify(['has space/x']), undefined]) assert.throws(() => planRun({ run_argv }), /usable command/u)
  assert.throws(() => planRun({ ...FIELDS, run_max_seconds: '-1' }), /limits/u)
})

test('run: the command is the item\'s, a wrong exit code is the caller\'s exit code, input over the limit stops the run, stop kills it', async () => {
  assert.equal((await go({ run_argv: JSON.stringify(['/bin/sh', '-c', 'exit 3']) }, '')).exit, 3)
  const big = await go({ ...FIELDS, run_max_bytes_in: '1000' }, Buffer.alloc(100000, 1)); assert.equal(big.summary.reason, 'size')
  const slow = await go({ run_argv: JSON.stringify(['/bin/sh', '-c', 'sleep 30']), run_max_seconds: '0' }, '', { feed: socket => setTimeout(() => stopRuns('run t'), 200) }); assert.equal(slow.summary.reason, 'stopped'); assert.ok(slow.exit >= 124)
})

test('run: one run per item at a time unless the item says run_parallel', async () => {
  const first = relaySide(() => {}); const a = await first
  await startRun(planRun({ run_argv: JSON.stringify(['/bin/sh', '-c', 'sleep 5']), run_max_seconds: '0' }), { item: 'run one', stream: a.path, root: join(a.dir, 'runs') })
  const b = await relaySide(() => {})
  await assert.rejects(startRun(planRun(FIELDS), { item: 'run one', stream: b.path, root: join(b.dir, 'runs') }), /already in use/u)
  stopRuns('run one'); a.server.close(); b.server.close()
})

test('run: permanent single-instance runs take no slot; parallel and timed runs stay capped at 4', async () => {
  const sides = []
  const start = async (item, extra) => { const side = await relaySide(() => {}); sides.push(side); return startRun(planRun({ run_argv: JSON.stringify(['/bin/sh', '-c', 'sleep 30']), ...extra }), { item, stream: side.path, root: join(side.dir, 'runs') }) }
  try {
    for (let i = 0; i < 4; i++) await start(`run perm${i}`, { run_max_seconds: '0' })
    for (let i = 0; i < 2; i++) await start(`run timed${i}`, { run_max_seconds: '20' })
    for (let i = 0; i < 2; i++) await start('run par', { run_max_seconds: '0', run_parallel: '1' })
    await assert.rejects(start('run timed9', { run_max_seconds: '20' }), /Too many runs are in progress/u)
    await assert.rejects(start('run par', { run_max_seconds: '0', run_parallel: '1' }), /Too many runs are in progress/u)
    await assert.rejects(start('run perm0', { run_max_seconds: '0' }), /already in use/u)
    await start('run perm9', { run_max_seconds: '0' })
  } finally { await stopAllRuns(); for (const side of sides) side.server.close() }
})

test('run: a second start of the same item while the first is starting is refused, and a stop during startup leaves no process', async () => {
  const side = await relaySide(() => {})
  const plan = planRun({ run_argv: JSON.stringify(['/bin/sh', '-c', 'sleep 30']), run_max_seconds: '0' })
  const options = { item: 'run race', stream: side.path, root: join(side.dir, 'runs') }
  const first = assert.rejects(startRun(plan, options), /stopped/u), second = assert.rejects(startRun(plan, options), /already in use/u)
  stopRuns('run race')
  await Promise.all([first, second])
  assert.deepEqual(liveRuns(), []); assert.deepEqual(await readdir(join(side.dir, 'runs')), [])
  side.server.close()
})

test('protocol: run takes exactly name, via, the relay\'s stream path and the caller identity', () => {
  const ok = { name: 'age-restore', via: 'host-socket', cwd: '/home/kite/x', stream: '/srv/bellteam/shared/tools/auth-mediation/runs/0f8fad5b-d9cb-469f-a165-70867728950e.sock' }
  const context = { generation: 'g1' }; validateAuthMediationRequest('run', ok, context)
  for (const bad of [{ ...ok, stream: '/tmp/x.sock' }, { ...ok, stream: undefined }, { ...ok, extra: 1 }, { ...ok, name: '../x' }]) assert.throws(() => validateAuthMediationRequest('run', bad, context))
})

test('run through the core: needs the grant "run <name>", reads the item, hands the plan and the relay\'s stream to the runner, audits start and end without any secret', async () => {
  const UNIT = '/home/kite/gretel', lines = [], calls = []
  const store = { policy: { ...emptyPolicy(), vault: 'v', units: { [UNIT]: { grants: [{ command: 'run age-restore' }] } } }, read: async () => structuredClone(store.policy) }
  const fields = { run_argv: JSON.stringify(['/bin/cat']), run_file_AGE: 'AGE-SECRET-KEY-1ABCDEF' }
  const items = createItemCache({ runOp: async () => JSON.stringify({ fields: Object.entries(fields).map(([label, value]) => ({ label, value })) }) })
  const core = createAuthCore({ store, items, audit: l => lines.push(l), roots: () => ({}), runner: async (plan, options) => { calls.push({ plan, options }); options.onEnd({ exit: 0, reason: 'exit', bytes_in: 5, bytes_out: 5, seconds: 1 }) } })
  const ask = (name, extra = {}) => core.run({ name, via: 'host-socket', cwd: UNIT, unit: UNIT, stream: '/s/runs/x.sock', ...extra })
  assert.deepEqual(await ask('age-restore'), { outcome: 'granted' }); assert.equal(calls[0].options.stream, '/s/runs/x.sock'); assert.equal(calls[0].plan.files.AGE, 'AGE-SECRET-KEY-1ABCDEF')
  assert.equal((await ask('other')).outcome, 'denied'); assert.equal(calls.length, 1)
  await new Promise(r => setImmediate(r)); assert.ok(!JSON.stringify(lines).includes('AGE-SECRET')); assert.deepEqual(lines.map(l => l.outcome), ['granted', 'run-ended', 'denied'].sort((a, b) => lines.findIndex(l => l.outcome === a) - lines.findIndex(l => l.outcome === b)))
  assert.equal(lines.find(l => l.outcome === 'run-ended').bytes_in, 5)
})

const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const until = async (check, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await check()) return true; await new Promise(r => setTimeout(r, 50)) } return false }

test('run: a grant or resume ends no live run; a revoke ends only the run whose caller lost the grant; stop ends the rest', async () => {
  const A = '/home/kite/a', B = '/home/kite/b', C = '/home/kite/c', lines = []
  const store = { policy: { ...emptyPolicy(), vault: 'v', admins: ['bot-x'], units: { [A]: { grants: [{ command: 'run shared' }] }, [B]: { grants: [{ command: 'run shared' }] } } }, read: async () => structuredClone(store.policy), write: async p => { store.policy = p } }
  const fields = { run_argv: JSON.stringify(['/bin/sh', '-c', 'sleep 60']), run_parallel: '1' }
  const items = createItemCache({ runOp: async () => JSON.stringify({ fields: Object.entries(fields).map(([label, value]) => ({ label, value })) }) })
  const side = await relaySide(() => {}), root = join(side.dir, 'runs')
  const core = createAuthCore({ store, items, audit: l => lines.push(l), roots: () => ({}), runner: (plan, options) => startRun(plan, { ...options, root }) })
  const ended = () => lines.filter(l => l.outcome === 'run-ended').map(l => l.cwd)
  for (const unit of [A, B]) assert.equal((await core.run({ name: 'shared', via: 'host-socket', cwd: unit, unit, stream: side.path })).outcome, 'granted')
  for (const [verb, args] of [['grant', { unit: C }], ['resume', {}]]) assert.equal((await core.admin('bot-x', verb, { ...args, command: 'run shared' })).outcome, 'ok')
  assert.equal(liveRuns().length, 2)
  await core.admin('bot-x', 'revoke', { unit: A, command: 'run shared' })
  assert.ok(await until(() => ended().length === 1)); assert.deepEqual(ended(), [A]); assert.equal(liveRuns().length, 1)
  await core.admin('bot-x', 'stop', { command: 'run shared' })
  assert.ok(await until(() => ended().length === 2)); side.server.close()
})

test('run: the child\'s own end stops every run and removes its folder', async () => {
  const side = await relaySide(() => {}), root = join(side.dir, 'runs')
  await startRun(planRun({ run_argv: JSON.stringify(['/bin/sh', '-c', 'sleep 120']), run_env_SECRETX: 'secret-value-xyz', run_max_seconds: '0' }), { item: 'run end', stream: side.path, root })
  assert.equal((await readdir(root)).length, 1)
  await stopAllRuns(); assert.deepEqual(await readdir(root), []); side.server.close()
})

test('run: a child killed hard leaves its command and secret file behind; the next child sweeps both at start', async () => {
  const side = await relaySide(() => {}), root = join(side.dir, 'runs')
  const script = `import { planRun, startRun } from ${JSON.stringify(new URL('../src/auth-mediation/run.mjs', import.meta.url).href)}
    await startRun(planRun({ run_argv: JSON.stringify(['/bin/sh', '-c', 'sleep 120']), run_env_SECRETX: 'secret-value-xyz', run_max_seconds: '0' }), { item: 'run x', stream: process.argv[1], root: process.argv[2] }); console.log('up'); setInterval(() => {}, 1000)`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, side.path, root]); await new Promise(resolve => child.stdout.once('data', resolve))
  const [folder] = await readdir(root), pids = JSON.parse(await readFile(join(root, folder, 'pids.json'), 'utf8')), command = pids.procs.find(p => p.group).pid
  child.kill('SIGKILL'); await until(() => child.exitCode !== null || child.signalCode !== null)
  assert.ok(alive(command)) // the orphan the hard kill leaves
  assert.equal(await sweepStaleRuns(root), 1)
  assert.ok(await until(() => !alive(command))); assert.deepEqual(await readdir(root), []); side.server.close()
})

test('run: run_state_dir / run_socket_dir give the process persistent and host-reachable folders named after the item, never after the caller', async () => {
  const side = await relaySide(() => {}), root = join(side.dir, 'runs'), stateRoot = join(side.dir, 'state'), socketRoot = join(side.dir, 'socks')
  const plan = planRun({ run_argv: JSON.stringify(['/bin/sh', '-c', 'echo $STATE_DIR $SOCKET_DIR > "$STATE_DIR/seen.txt"; sleep 1']), run_state_dir: '1', run_socket_dir: '1', run_max_seconds: '20' })
  await startRun(plan, { item: 'run mabimoba-bot', stream: side.path, root, stateRoot, socketRoot })
  await until(async () => (await import('node:fs')).existsSync(join(stateRoot, 'mabimoba-bot', 'seen.txt')))
  assert.equal((await readFile(join(stateRoot, 'mabimoba-bot', 'seen.txt'), 'utf8')).trim(), join(stateRoot, 'mabimoba-bot') + ' ' + join(socketRoot, 'mabimoba-bot'))
  const { stat } = await import('node:fs/promises'); assert.equal((await stat(join(stateRoot, 'mabimoba-bot'))).mode & 0o777, 0o700); assert.equal((await stat(join(socketRoot, 'mabimoba-bot'))).mode & 0o777, 0o755)
  stopRuns('run mabimoba-bot'); side.server.close()
  assert.throws(() => planRun({ run_argv: JSON.stringify(['/bin/true']), run_state_dir: 'yes' }), /folders/u)
  await assert.rejects(startRun(planRun({ run_argv: JSON.stringify(['/bin/true']), run_state_dir: '1' }), { item: 'run ../x', stream: '/nope', root, stateRoot, socketRoot }), /folders/u)
})

test('run: a command that ends while the file system is slow keeps its output and reports its end', async () => {
  const side = await relaySide(() => {}), root = join(side.dir, 'runs')
  const spawnBusy = (...args) => { const child = spawn(...args); for (let i = 0; i < 8; i++) pbkdf2('a', 'b', 200000, 64, 'sha512', () => {}); return child } // file work queues behind these
  let end; const ended = new Promise(resolve => { end = resolve })
  await startRun(planRun({ run_argv: JSON.stringify(['/bin/sh', '-c', 'echo quick']), run_stdin: '0' }), { item: 'run quick', stream: side.path, onEnd: end, root, spawn: spawnBusy })
  assert.equal((await ended).bytes_out, 6); side.server.close()
})

test('run: run_log keeps a bounded, rotated, secret-scrubbed log of stdout and stderr where a seat can read it; without it nothing is kept', async () => {
  const { stat } = await import('node:fs/promises')
  const side = await relaySide(() => {}), root = join(side.dir, 'runs'), logRoot = join(side.dir, 'logs')
  let end; const ended = new Promise(resolve => { end = resolve })
  const script = 'echo hello out; i=0; while [ $i -lt 40 ]; do echo "line $i padding padding padding padding"; i=$((i+1)); done; sleep 0.2; echo "err line $TOKEN" >&2; printf partial'
  await startRun(planRun({ run_argv: JSON.stringify(['/bin/sh', '-c', script]), run_env_TOKEN: 'tok-secret-12345', run_stdin: '0', run_log: '1', run_max_seconds: '20' }), { item: 'run lg', stream: side.path, onEnd: end, root, logRoot, logMax: 600 })
  await ended; side.server.close()
  const dir = join(logRoot, 'lg'), cur = await readFile(join(dir, 'current.log'), 'utf8'), prev = await readFile(join(dir, 'previous.log'), 'utf8')
  assert.match(prev + cur, /\d{4}-\d\d-\d\dT[\d:.]+Z out line \d+ padding/u); assert.match(prev + cur, / err err line \[redacted\]/u); assert.match(prev + cur, / out partial/u); assert.match(cur, / run end exit 0 reason exit/u) // the last lines can straddle a rotation
  assert.ok(!(prev + cur).includes('tok-secret-12345')); assert.ok(prev.length > 0) // older lines than 2 x logMax are gone: bounded
  assert.equal((await stat(join(dir, 'current.log'))).mode & 0o777, 0o644); assert.equal((await stat(dir)).mode & 0o777, 0o755); assert.ok(cur.length < 1200)
  const side2 = await relaySide(() => {}); let end2; const ended2 = new Promise(resolve => { end2 = resolve })
  await startRun(planRun({ run_argv: JSON.stringify(['/bin/sh', '-c', 'echo x']), run_stdin: '0' }), { item: 'run quiet', stream: side2.path, onEnd: end2, root, logRoot }); await ended2; side2.server.close()
  assert.deepEqual(await readdir(logRoot), ['lg'])
  assert.throws(() => planRun({ run_argv: JSON.stringify(['/bin/true']), run_log: 'yes' }), /log flag/u)
})

test('auth-run machine: every row of its table', () => {
  const path = { starting: [], stop_requested: ['STOP'], attached: ['SPAWNED'], detached: ['SPAWNED', 'STREAM_LOST'], killing: ['SPAWNED', 'STOP'], ended: ['SPAWNED', 'CLOSED'] }
  const rows = [
    ['starting', 'STOP', 'stop_requested'], ['starting', 'SETUP_FAILED', 'ended'], ['starting', 'SPAWNED', 'attached'], ['starting', 'ATTACH', 'starting'],
    ['stop_requested', 'SETUP_FAILED', 'ended'], ['stop_requested', 'SPAWNED', 'killing', 'stopped'],
    ['attached', 'STREAM_LOST', 'detached'], ['attached', 'STREAM_LOST', 'killing', 'hangup', false], ['attached', 'ATTACH', 'attached', 'swap'],
    ['attached', 'STOP', 'killing', 'stopped'], ['attached', 'TIME_LIMIT', 'killing', 'time'], ['attached', 'INPUT_LIMIT', 'killing', 'size'], ['attached', 'CLOSED', 'ended'],
    ['detached', 'ATTACH', 'attached', 'swap'], ['detached', 'STOP', 'killing', 'stopped'], ['detached', 'TIME_LIMIT', 'killing', 'time'], ['detached', 'CLOSED', 'ended'],
    ['killing', 'ATTACH', 'killing', 'swap'], ['killing', 'STOP', 'killing', 'stopped'], ['killing', 'TIME_LIMIT', 'killing', 'time'], ['killing', 'INPUT_LIMIT', 'killing', 'size'], ['killing', 'STREAM_LOST', 'killing'], ['killing', 'CLOSED', 'ended'],
    ['ended', 'ATTACH', 'ended'],
  ]
  for (const [from, type, to, did, survive = true] of rows) {
    const done = []
    const run = createRunner(definition, { guards: { survive: () => survive }, actions: { kill: (_e, { reason }) => done.push(reason), swapStream: () => done.push('swap') } })
    for (const event of path[from]) run.send({ type: event })
    assert.equal(run.value, from); done.length = 0
    run.send({ type })
    assert.deepEqual([run.value, done], [to, did ? [did] : []], `${from} ${type}`)
  }
})

test('run: an attach whose run ends during the connect is refused and its stream is closed', async t => {
  const side = await relaySide(), next = await relaySide()
  let lateSocket
  t.after(() => { lateSocket?.destroy(); side.server.close(); next.server.close() }) // a failing assert must not leave the process waiting
  let end; const ended = new Promise(resolve => { end = resolve })
  await startRun(planRun({ run_argv: JSON.stringify(['/bin/sh', '-c', 'sleep 30']), run_survive: '1', run_stdin: '0' }), { item: 'run late', holder: 'h', stream: side.path, onEnd: end, root: join(side.dir, 'runs') })
  const late = options => { // "connect" arrives only after the command has closed
    const socket = lateSocket = createConnection(options), once = socket.once.bind(socket)
    socket.once = (event, listener) => once(event, event === 'connect' ? () => { stopRuns('run late'); ended.then(() => listener()) } : listener)
    return socket
  }
  await assert.rejects(attachRun('run late', 'h', next.path, { connect: late }), /just ended/u)
  await next.finished // the new stream was closed
})
