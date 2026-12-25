import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createAuthMediationCallerSockets } from '../src/auth-mediation-caller-sockets.mjs'
import { relayAnswer } from '../src/auth-mediation-relay.mjs'
import { validateAuthMediationRequest } from '../src/auth-mediation-protocol.mjs'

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
  await new Promise(r => setTimeout(r, 100)); assert.equal((await stat(streamDir)).isDirectory(), true)
  assert.equal(spawnSync('sh', ['-c', 'ls ' + join(streamDir, 'runs') + ' | wc -l'], { encoding: 'utf8' }).stdout.trim(), '0')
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
