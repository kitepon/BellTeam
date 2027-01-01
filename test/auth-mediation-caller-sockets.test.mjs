import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createAuthMediationCallerSockets } from '../src/auth-mediation-caller-sockets.mjs'
import { relayAnswer } from '../src/auth-mediation-relay.mjs'
import { validateAuthMediationRequest, HTTP_LINE_CEILING, CALLER_LINE_COST, CALLER_LINE_BUDGET, CALLER_LINE_IDLE_MS, CALLER_LINE_BASE_MS, CALLER_LINE_MIN_RATE, CALLER_MAX_DRAINING } from '../src/auth-mediation-protocol.mjs'

const ask = (path, line) => new Promise((resolve, reject) => { const c = connect(path); let out = ''; c.setEncoding('utf8'); c.on('error', reject); c.on('data', d => { out += d }); c.on('end', () => resolve(out)); c.on('connect', () => c.write(line)) })
const setup = async t => { const dir = await mkdtemp(join(tmpdir(), 'body-callers-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir }

test('body-hosted callers: a folder owned by this uid is served (0660 socket), the path is the identity, grants run through the same facade; an unowned folder is left to the relay', async t => {
  const dir = await setup(t), seen = [], root = join(dir, 'logical'), physicalRoot = join(dir, 'protected')
  for (const name of ['moomoo-live', 'books']) await mkdir(join(physicalRoot, name), { recursive: true, mode: 0o750 })
  const facade = { keyuse: async p => (seen.push(p), { outcome: 'granted', data: 'AA==' }), http: async p => (seen.push(p), { outcome: 'granted', status: 200 }) }
  const hosted = createAuthMediationCallerSockets({ facade, root, physicalRoot, streamDir: join(dir, '.streams') })
  await hosted.start(); t.after(() => hosted.close())
  assert.deepEqual(hosted.status().serving.sort(), ['books', 'moomoo-live']) // only the folders there are callers
  const live = join(root, 'moomoo-live', 'moomoo-live.sock'), physical = join(physicalRoot, 'moomoo-live', 'moomoo-live.sock'); assert.equal((await stat(physical)).mode & 0o777, 0o660)
  assert.deepEqual([...await hosted.units()].sort(), [join(root, 'books', 'books.sock'), live]) // the logical units are reserved; nothing was created under them
  await assert.rejects(stat(live)); assert.deepEqual(hosted.status().activated.sort(), ['books', 'moomoo-live'])
  assert.equal(JSON.parse(await ask(physical, JSON.stringify({ op: 'ssh-identity', name: 'k' }) + '\n')).outcome, 'granted')
  assert.equal(seen[0].unit, live); assert.equal(seen[0].via, 'caller-socket') // never what the client wrote
  assert.equal(JSON.parse(await ask(physical, JSON.stringify({ op: 'ssh-identity', name: 'k', unit: '/elsewhere' }) + '\n')).outcome, 'granted'); assert.equal(seen[1].unit, live)
  assert.equal(JSON.parse(await ask(physical, 'not json\n')).error, 'Bad request.')
  assert.equal(JSON.parse(await ask(physical, JSON.stringify({ op: 'exec', command: ['x'] }) + '\n')).error, 'Bad request.') // no exec, no admin on a caller socket
})

test('the open relay endpoint refuses frames that name a body-hosted unit (forgery), and still serves the others', async () => {
  const facade = { keyuse: async () => ({ outcome: 'granted' }) }, unit = '/srv/x/callers/books/books.sock'
  const frame = unit_ => ({ via: 'caller-socket', peer: null, unit: unit_, request: { op: 'wrap', name: 'k', data: 'AA==' } })
  assert.equal((await relayAnswer(frame(unit), facade, new Set([unit]))).outcome, 'unknown-caller')
  assert.equal((await relayAnswer(frame(unit), facade)).outcome, 'granted') // not hosted: legacy relay path unchanged
  assert.equal((await relayAnswer(frame('/srv/x/callers/mmobank/mmobank.sock'), facade, new Set([unit]))).outcome, 'granted')
})

test('every legacy ingress refuses a reserved unit, the host-socket line too (its unit is its cwd), and leaves unrelated callers and folders alone', async () => {
  const calls = [], unit = '/srv/x/callers/books/books.sock', other = '/srv/x/callers/mmobank/mmobank.sock', refused = new Set([unit])
  const facade = Object.fromEntries(['hostSocket', 'keyuse', 'gmail', 'mail', 'http', 'run', 'containerSocket'].map(m => [m, async p => (calls.push([m, p]), { outcome: 'granted' })]))
  const host = (request, cwd) => relayAnswer({ via: 'host-socket', peer: null, request: { ...request, cwd } }, facade, refused)
  const ops = [{ op: 'exec', command: ['x'] }, { op: 'wrap', name: 'k', data: 'AA==' }, { op: 'sign', name: 'k', data: 'AA==' }, { op: 'ssh-identity', name: 'k' }, { op: 'http', name: 'n', method: 'GET', path: '/' },
    { op: 'run', name: 'n' }, { op: 'http-stream', name: 'n', method: 'GET', path: '/' }, { op: 'mail-send', name: 'n', to: ['a@b.c'], subject: 's', text: 't' }, { op: 'mail-read', name: 'n' }, { op: 'gmail-list', name: 'n' }]
  for (const request of ops) {
    for (const cwd of [unit, unit.replace('/books/', '/books/./'), unit.replace('/books/', '/x/../books/')]) assert.equal((await host(request, cwd)).outcome, 'unknown-caller', request.op + ' ' + cwd)
    assert.equal((await host(request, other)).outcome, 'granted', request.op) // an unrelated unit is untouched
  }
  assert.equal(calls.length, ops.length)
  assert.equal((await host({ op: 'exec', command: ['x'] }, '/home/kite/some-unit')).outcome, 'granted') // an ordinary unit folder is untouched
  // the container socket never resolves a unit (its identity is the peer's cwd), so its path is unchanged
  assert.equal((await relayAnswer({ via: 'container-socket', peer: { uid: 1000, cwd: '/srv/bellteam/bots/bot-a' }, request: { op: 'exec', command: ['x'] } }, facade, refused)).outcome, 'granted')
})

test('an http-stream also gets a wire-valid private stream path', async t => {
  const dir = await setup(t), root = join(dir, 'logical'), physicalRoot = join(dir, 'protected'); await mkdir(join(physicalRoot, 'books'), { recursive: true, mode: 0o750 })
  let wire, problem; const facade = { http: async p => { wire = p; try { validateAuthMediationRequest('http', p, { generation: 'g1' }) } catch (error) { problem = error }; const c = connect(p.stream); await new Promise(resolve => c.once('connect', resolve)); c.end(); return { outcome: 'granted' } } }
  const hosted = createAuthMediationCallerSockets({ facade, root, physicalRoot, streamDir: join(dir, 'state', 'auth-mediation-streams') }); await hosted.start(); t.after(() => hosted.close())
  await ask(join(physicalRoot, 'books', 'books.sock'), JSON.stringify({ op: 'http-stream', name: 'n', method: 'GET', path: '/' }) + '\n')
  assert.equal(problem, undefined, String(problem)); assert.match(wire.stream, /\/auth-mediation-streams\/runs\/[a-f0-9-]{36}\.sock$/u)
})

test('one caller that cannot bind does not stop the others, and stays reserved', async t => {
  const dir = await setup(t), root = join(dir, 'logical'), physicalRoot = join(dir, 'protected')
  await mkdir(join(physicalRoot, 'books', 'books.sock'), { recursive: true }); await mkdir(join(physicalRoot, 'moomoo-live'), { recursive: true, mode: 0o750 }) // books: a directory squats on its socket path
  const hosted = createAuthMediationCallerSockets({ facade: {}, root, physicalRoot, streamDir: join(dir, '.s') }); t.after(() => hosted.close())
  await hosted.start()
  assert.deepEqual(hosted.status().serving, ['moomoo-live']); assert.deepEqual(Object.keys(hosted.status().failed), ['books'])
  assert.equal((await hosted.units()).size, 2)
})

test('a run through a body-hosted caller: the module child joins the stream socket the body made, bytes flow both ways, the stream file is gone after', async t => {
  const dir = await setup(t), root = join(dir, 'logical'), physicalRoot = join(dir, 'protected'); await mkdir(join(physicalRoot, 'moomoo-live'), { recursive: true, mode: 0o750 })
  const streamDir = join(dir, '.streams'), unit = join(root, 'moomoo-live', 'moomoo-live.sock'), physical = join(physicalRoot, 'moomoo-live', 'moomoo-live.sock')
  const facade = { run: async p => { // the module child: joins p.stream, sends one framed stdout line, then ends
    assert.equal(p.unit, unit); assert.match(p.stream, /\/runs\/[a-f0-9-]{36}\.sock$/u)
    assert.doesNotThrow(() => validateAuthMediationRequest('run', p, { generation: 'g1' })) // the real parent/child wire check, not a mock
    assert.equal((await stat(streamDir)).mode & 0o777, 0o700); assert.equal((await stat(join(streamDir, 'runs'))).mode & 0o777, 0o700); assert.equal((await stat(p.stream)).mode & 0o777, 0o600)
    // like the real startRun: the child connects to the stream BEFORE it can answer granted
    const c = connect(p.stream); c.on('data', () => {}); await new Promise((resolve, reject) => { c.once('connect', resolve); c.once('error', reject) })
    c.write(Buffer.from('child-says-hi')); c.end()
    return { outcome: 'granted' } } }
  const hosted = createAuthMediationCallerSockets({ facade, root, physicalRoot, streamDir }); await hosted.start(); t.after(() => hosted.close())
  const out = await ask(physical, JSON.stringify({ op: 'run', name: 'moomoo-opend-unlock' }) + '\n')
  assert.equal(out, '{"outcome":"granted"}\nchild-says-hi')
  assert.equal((await stat(streamDir)).isDirectory(), true)
  while ((await readdir(join(streamDir, 'runs'))).length) await new Promise(r => setTimeout(r, 10)) // the unawaited rm; only the test limit ends the wait
})

test('activation is decided before any listener and kept: a protected folder reserves its logical unit even when the listener cannot start or is stopped; absence is not activation', async t => {
  const dir = await setup(t), root = join(dir, 'logical'), physicalRoot = join(dir, 'protected')
  await mkdir(join(physicalRoot, 'moomoo-live', 'moomoo-live.sock'), { recursive: true }) // a directory squats on the socket path: the bind cannot happen
  const hosted = createAuthMediationCallerSockets({ facade: {}, root, physicalRoot, streamDir: join(dir, '.s') })
  t.after(() => hosted.close())
  assert.deepEqual([...await hosted.units()], [join(root, 'moomoo-live', 'moomoo-live.sock')]) // asked BEFORE start(): the legacy endpoint already refuses it
  const legacyHost = async () => relayAnswer({ via: 'host-socket', peer: null, request: { op: 'exec', command: ['x'], cwd: join(root, 'moomoo-live', 'moomoo-live.sock') } }, { hostSocket: async () => ({ outcome: 'granted' }) }, await hosted.units())
  assert.equal((await legacyHost()).outcome, 'unknown-caller') // normal startup, listener not yet up: the legacy host line is already refused
  await hosted.start(); assert.deepEqual(hosted.status().serving, [])
  assert.equal((await legacyHost()).outcome, 'unknown-caller') // failed bind
  await hosted.close(); assert.equal((await hosted.units()).size, 1) // not listening or stopped: still reserved
  assert.equal((await legacyHost()).outcome, 'unknown-caller') // restart window
})

test('a malformed protected child (a file, a symlink) keeps the identity reserved, is visible as failed, and the other callers still start', async t => {
  const dir = await setup(t), root = join(dir, 'logical'), physicalRoot = join(dir, 'protected'), events = []
  await mkdir(physicalRoot, { recursive: true, mode: 0o750 })
  await writeFile(join(physicalRoot, 'books'), 'not a directory'); await symlink(dir, join(physicalRoot, 'moomoo-japan')); await mkdir(join(physicalRoot, 'moomoo-live'), { mode: 0o750 })
  const hosted = createAuthMediationCallerSockets({ facade: {}, root, physicalRoot, streamDir: join(dir, '.s'), onFailure: (name, reason) => events.push([name, reason]) })
  t.after(() => hosted.close())
  assert.deepEqual([...await hosted.units()].map(u => u.split('/').at(-2)).sort(), ['books', 'moomoo-japan', 'moomoo-live']) // reserved before start
  await hosted.start()
  assert.deepEqual(hosted.status().serving, ['moomoo-live']); assert.deepEqual(hosted.status().failed, { books: 'malformed', 'moomoo-japan': 'malformed' })
  assert.deepEqual(events.sort(), [['books', 'malformed'], ['moomoo-japan', 'malformed']]) // visible (the body logs it as one JSON line)
})

test('bellteam-push (APNs and FCM signing): with a protected folder only that socket signs, the legacy relay unit is refused; with none the legacy route is unchanged', async t => {
  const dir = await setup(t), seen = [], root = join(dir, 'logical'), physicalRoot = join(dir, 'protected'), unit = join(root, 'bellteam-push', 'bellteam-push.sock')
  const facade = { keyuse: async p => (seen.push(p), { outcome: 'granted', data: 'AA==' }) }
  const absent = createAuthMediationCallerSockets({ facade, root, physicalRoot, streamDir: join(dir, '.s0') }); await absent.start(); t.after(() => absent.close())
  assert.deepEqual([...await absent.units()], []); assert.deepEqual(absent.status().serving, []) // no protected folder: Apple notifications keep the legacy route
  await mkdir(join(physicalRoot, 'bellteam-push'), { recursive: true, mode: 0o750 })
  const hosted = createAuthMediationCallerSockets({ facade, root, physicalRoot, streamDir: join(dir, '.s1') }); await hosted.start(); t.after(() => hosted.close())
  const physical = join(physicalRoot, 'bellteam-push', 'bellteam-push.sock'); assert.equal((await stat(physical)).mode & 0o777, 0o660); assert.deepEqual([...await hosted.units()], [unit])
  for (const name of ['apns', 'fcm']) assert.equal(JSON.parse(await ask(physical, JSON.stringify({ op: 'sign', name, data: 'AA==' }) + '\n')).outcome, 'granted')
  assert.deepEqual(seen.map(p => [p.unit, p.via]), [[unit, 'caller-socket'], [unit, 'caller-socket']]) // the legacy unit stays the identity: grants and audit unchanged
  const legacy = await relayAnswer({ via: 'caller-socket', peer: null, unit, request: { op: 'sign', name: 'fcm', data: 'AA==' } }, facade, await hosted.units()); assert.equal(legacy.outcome, 'unknown-caller'); assert.equal(seen.length, 2)
})

test('a protected root that is not a listable directory (dangling symlink, file, symlink, unreadable) fails closed for every caller unit, host-socket too, and says why once', async t => {
  const dir = await setup(t), root = join(dir, 'logical'), unit = join(root, 'any', 'any.sock')
  await writeFile(join(dir, 'file'), 'x'); await symlink(join(dir, 'gone'), join(dir, 'dangling')); await symlink(dir, join(dir, 'link')); await mkdir(join(dir, 'locked'), { mode: 0o000 })
  const cases = [['file', 'not-a-directory'], ['dangling', 'not-a-directory'], ['link', 'not-a-directory'], ...(process.getuid() === 0 ? [] : [['locked', 'EACCES']])]
  const facade = { hostSocket: async () => ({ outcome: 'granted' }), containerSocket: async () => ({ outcome: 'granted' }), keyuse: async () => ({ outcome: 'granted' }) }
  for (const [name, reason] of cases) {
    const events = [], hosted = createAuthMediationCallerSockets({ facade, root, physicalRoot: join(dir, name), streamDir: join(dir, '.s'), onFailure: (...e) => events.push(e) })
    const refused = await hosted.units(); await hosted.start(); t.after(() => hosted.close())
    assert.deepEqual(events, [['.', reason]], name); assert.deepEqual(hosted.status().failed, { '.': reason })
    const host = cwd => relayAnswer({ via: 'host-socket', peer: null, request: { op: 'exec', command: ['x'], cwd } }, facade, refused)
    for (const cwd of [unit, root, root + '/x/../any']) assert.equal((await host(cwd)).outcome, 'unknown-caller', cwd)
    assert.equal((await relayAnswer({ via: 'caller-socket', peer: null, unit, request: { op: 'wrap', name: 'k', data: 'AA==' } }, facade, refused)).outcome, 'unknown-caller')
    assert.equal((await host('/home/kite/unit')).outcome, 'granted'); assert.equal((await host(root + '-other')).outcome, 'granted') // diagnosis keeps working
    assert.equal((await relayAnswer({ via: 'container-socket', peer: { uid: 1000, cwd: '/srv/bellteam/bots/bot-a' }, request: { op: 'exec', command: ['x'] } }, facade, refused)).outcome, 'granted')
  }
  await chmod(join(dir, 'locked'), 0o700)
  const absent = createAuthMediationCallerSockets({ facade, root, physicalRoot: join(dir, 'nothing'), streamDir: join(dir, '.s') })
  assert.equal((await absent.units()).has(unit), false); assert.deepEqual(absent.status().failed, {})
})

test('an entry that is not a caller name is never served or reserved, and is reported', async t => {
  const dir = await setup(t), root = join(dir, 'logical'), physicalRoot = join(dir, 'protected'), long = 'a'.repeat(65)
  for (const name of ['books', 'Books', '-x', 'a.b', long]) await mkdir(join(physicalRoot, name), { recursive: true, mode: 0o750 })
  const events = [], hosted = createAuthMediationCallerSockets({ facade: {}, root, physicalRoot, streamDir: join(dir, '.s'), onFailure: (...e) => events.push(e) })
  t.after(() => hosted.close()); await hosted.start()
  assert.deepEqual(hosted.status().serving, ['books']); assert.equal((await hosted.units()).size, 1)
  assert.deepEqual(events.sort(), ['-x', 'Books', 'a.b', long].sort().map(name => [name, 'invalid-name']))
})

const RELAY = fileURLToPath(new URL('../scripts/auth-mediation/relay.py', import.meta.url))
const LEGACY_20261225 = ['mmobank', 'auctionbot', 'reminderbot-public', 'yuihome', 'forklore-web', 'forklore-mcp', 'ip-mcp', 'call-bridge', 'x-article-mcp', 'bingo', 'bellteam-push', 'bughub', 'approval-box', 'books', 'bellteam-body', 'moomoo-live', 'moomoo-japan', 'moomoo-manual', 'repopeek-mcp', 'repopatch-mcp', 'bellteam-mcp', 'odelic-bridge']

test('relay.py CALLERS only shrinks from the 2026-12-25 snapshot', async () => {
  const names = [...(await readFile(RELAY, 'utf8')).match(/^CALLERS = \((.*)\)$/mu)[1].matchAll(/"([^"]+)"/gu)].map(m => m[1])
  assert.deepEqual(names.filter(name => !LEGACY_20261225.includes(name)), [])
})

test('relay start removes the socket a retired caller left, and nothing else', async t => {
  const dir = await setup(t), sock = name => join(dir, 'callers', name, name + '.sock')
  for (const name of ['poly-daily', 'plain']) await mkdir(join(dir, 'callers', name), { recursive: true })
  assert.equal(spawnSync('python3', ['-I', '-c', 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])', sock('poly-daily')]).status, 0)
  await writeFile(sock('plain'), 'not a socket')
  const relay = spawn('python3', ['-I', RELAY], { env: { ...process.env, AUTH_RELAY_DIR: dir }, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => relay.kill())
  await new Promise((resolve, reject) => { relay.stdout.once('data', resolve); relay.once('exit', code => reject(new Error('relay exit ' + code))) })
  await assert.rejects(lstat(sock('poly-daily')), { code: 'ENOENT' })
  assert.equal((await lstat(sock('plain'))).isFile(), true); assert.equal((await lstat(sock('mmobank'))).isSocket(), true)
})

// Caller request-line admission (README "Caller request-line admission", SEC-342).
const BUSY = { outcome: 'error', error: 'The module is busy; try again.' }
const wrapLine = (data = 'AA==') => JSON.stringify({ op: 'wrap', name: 'k', data }) + '\n'
// Opens a connection, sends part of a line and keeps it: rest() sends the remainder; answer is what came back.
const hold = async (path, first) => {
  const c = connect({ path, allowHalfOpen: true }); let out = '', failed = false; c.setEncoding('utf8'); c.on('error', () => { failed = true }); c.on('data', d => { out += d })
  const answer = new Promise(resolve => { const end = () => resolve(out ? JSON.parse(out) : null); c.once('end', end); c.once('close', end) })
  await new Promise(resolve => c.once('connect', resolve))
  if (first) await new Promise(resolve => c.write(first, resolve))
  // true once a later write is refused: the other end closed, not merely finished writing
  const closed = async () => { c.write(' '); await pause(50); return failed }
  return { c, answer, closed, rest: text => c.write(text) }
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const served = async (t, facade, options = {}) => {
  const dir = await setup(t), physicalRoot = join(dir, 'protected')
  for (const name of ['one', 'two']) await mkdir(join(physicalRoot, name), { recursive: true, mode: 0o750 })
  const hosted = createAuthMediationCallerSockets({ facade, root: join(dir, 'logical'), physicalRoot, streamDir: join(dir, '.s'), ...options })
  await hosted.start(); t.after(() => hosted.close())
  return name => join(physicalRoot, name, name + '.sock')
}
const granted = { keyuse: async () => ({ outcome: 'granted' }) }
const small = { budget: 64 * 1024, cost: 1024, idleMs: 2000, baseMs: 5000, minRate: 1 << 20, maxDraining: 2 }

test('admission with the real limits: two 100 MiB image requests of one caller and one of another are answered, and a small call of the same caller passes while two maximal lines are held', async t => {
  const path = await served(t, granted), image = 'A'.repeat(Math.ceil((100 << 20) / 3) * 4), full = wrapLine(image)
  for (const reply of await Promise.all([ask(path('one'), full), ask(path('one'), full), ask(path('two'), full)])) assert.equal(JSON.parse(reply).outcome, 'granted')
  const maximal = wrapLine('A'.repeat(HTTP_LINE_CEILING - wrapLine('').length + 1)), open = maximal.slice(0, -1)
  const held = [await hold(path('one'), open), await hold(path('one'), open)]
  await pause(500)
  assert.equal(JSON.parse(await ask(path('one'), wrapLine())).outcome, 'granted')
  for (const one of held) { one.rest('\n'); assert.equal((await one.answer).outcome, 'granted') }
})

test('admission: only the excess connection of a caller is busy, the held one and the other caller are answered, and the budget comes back', async t => {
  const path = await served(t, granted, { limits: small }), half = 'A'.repeat(40 * 1024)
  const first = await hold(path('one'), '{"op":"wrap","name":"k","data":"' + half)
  await pause(50)
  assert.deepEqual(JSON.parse(await ask(path('one'), wrapLine(half))), BUSY)
  assert.equal(JSON.parse(await ask(path('two'), wrapLine(half))).outcome, 'granted')
  first.rest('"}\n'); assert.equal((await first.answer).outcome, 'granted')
  assert.equal(JSON.parse(await ask(path('one'), wrapLine(half))).outcome, 'granted')
})

test('admission: refused connections past the draining bound are closed at once', async t => {
  // the line and draining timers are far past the test limit, so a closed connection below was closed at once and not by a timer
  const path = await served(t, granted, { limits: { ...small, budget: 1024, idleMs: 600000, baseMs: 600000 } })
  await hold(path('one')); await pause(50)
  const drained = [await hold(path('one')), await hold(path('one'))]
  await pause(50)
  const past = await hold(path('one'))
  assert.deepEqual(await past.answer, BUSY)
  while (!await past.closed()) {}
  assert.deepEqual([await drained[0].closed(), await drained[1].closed()], [false, false])
})

test('admission: a trickled line is ended by the total deadline, which grows with the bytes received', async t => {
  // The real deadline arithmetic on a clock the test moves: one byte every 100 ms of that clock, whatever the host's speed.
  let time = 0, line = null, armed = 0
  const path = await served(t, granted, { limits: { ...small, idleMs: 400, baseMs: 600, minRate: 1024 }, now: () => time,
    setTimer: (fn, ms) => ms <= 400 ? (armed++, line = { fn, at: time + ms }) : setTimeout(fn, ms) })
  const rearmed = async before => { while (armed === before) await pause(1) }
  const trickle = async first => {
    const started = time; let before = armed
    const one = await hold(path('one'))
    await rearmed(before); before = armed; one.rest(first)
    for (;;) {
      await rearmed(before); before = armed
      if (line.at <= time + 100) { time = line.at; line.fn(); break }
      time += 100; one.rest(' ')
    }
    return { reply: await one.answer, ms: time - started }
  }
  const slow = await trickle('{'), bigger = await trickle('{' + ' '.repeat(2048))
  assert.equal(slow.reply.error, 'Bad request.'); assert.ok(slow.ms >= 500 && slow.ms < 1500, String(slow.ms))
  assert.ok(bigger.ms >= 2300, String(bigger.ms)) // 600 ms + 2 KiB at 1 KiB/s
})

test('admission: a timed-out http-stream keeps its request charged until the facade call settles', async t => {
  let settle; const facade = { ...granted, http: () => new Promise(resolve => { settle = resolve }) }
  const path = await served(t, facade, { limits: small, setTimer: (fn, ms) => setTimeout(fn, ms === 75000 ? 50 : ms) })
  const big = 'A'.repeat(40 * 1024)
  const reply = JSON.parse(await ask(path('one'), JSON.stringify({ op: 'http-stream', name: 'n', method: 'POST', path: '/', body: big }) + '\n'))
  assert.equal(reply.error, 'Timed out.')
  assert.deepEqual(JSON.parse(await ask(path('one'), wrapLine(big))), BUSY)
  settle({ outcome: 'denied' }); await pause(50)
  assert.equal(JSON.parse(await ask(path('one'), wrapLine(big))).outcome, 'granted')
})

test('admission: relay.py repeats the protocol numbers', () => {
  const py = spawnSync('python3', ['-c', 'import importlib.util as u,sys; s=u.spec_from_file_location("r",sys.argv[1]); r=u.module_from_spec(s); s.loader.exec_module(r); print(r.CALLER_LINE_COST,r.CALLER_LINE_BUDGET,r.CALLER_LINE_IDLE*1000,r.CALLER_LINE_BASE*1000,r.CALLER_LINE_MIN_RATE,r.CALLER_MAX_DRAINING)', RELAY], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })
  assert.equal(py.stdout.trim(), [CALLER_LINE_COST, CALLER_LINE_BUDGET, CALLER_LINE_IDLE_MS, CALLER_LINE_BASE_MS, CALLER_LINE_MIN_RATE, CALLER_MAX_DRAINING].join(' '), py.stderr)
})

test('admission in relay.py: excess is busy, others are answered, the draining bound holds, a trickled line ends', async t => {
  const dir = await setup(t), bodyPath = join(dir, 'body.sock')
  const body = createServer(c => { let buf = ''; c.on('data', d => { buf += d; if (buf.includes('\n')) c.end('{"outcome":"granted"}\n') }) })
  await new Promise(resolve => body.listen(bodyPath, resolve)); t.after(() => body.close())
  const boot = 'import importlib.util as u,sys; s=u.spec_from_file_location("r",sys.argv[1]); r=u.module_from_spec(s); s.loader.exec_module(r); r.CALLER_LINE_COST=1024; r.CALLER_LINE_BUDGET=65536; r.CALLER_LINE_IDLE=2; r.CALLER_LINE_BASE=1; r.CALLER_MAX_DRAINING=2; r.main()'
  const child = spawn('python3', ['-c', boot, RELAY], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', AUTH_RELAY_DIR: join(dir, 'share'), AUTH_RELAY_BODY: bodyPath } })
  t.after(() => child.kill('SIGTERM')); await new Promise(resolve => child.stdout.once('data', resolve))
  const path = name => join(dir, 'share', 'callers', name, name + '.sock'), half = 'A'.repeat(40 * 1024)
  const first = await hold(path('mmobank'), '{"op":"wrap","data":"' + half)
  await pause(100)
  assert.deepEqual(JSON.parse(await ask(path('mmobank'), wrapLine(half))), BUSY)
  assert.equal(JSON.parse(await ask(path('books'), wrapLine(half))).outcome, 'granted')
  assert.equal(JSON.parse(await ask(path('mmobank'), wrapLine())).outcome, 'granted')
  first.rest('"}\n'); assert.equal((await first.answer).outcome, 'granted')
  assert.equal(JSON.parse(await ask(path('mmobank'), wrapLine(half))).outcome, 'granted')
  const started = Date.now(), slow = await hold(path('books'), '{')
  assert.equal((await slow.answer).error, 'Bad request.'); assert.ok(Date.now() - started < 1900)
  const filler = await hold(path('ip-mcp'), 'x'.repeat(65000)); await pause(100)
  const refused = []; for (let i = 0; i < 4; i++) refused.push(await hold(path('ip-mcp')))
  for (const one of refused) assert.deepEqual(await one.answer, BUSY)
  filler.c.destroy()
})
