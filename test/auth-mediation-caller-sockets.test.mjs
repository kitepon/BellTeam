import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAuthMediationCallerSockets } from '../src/auth-mediation-caller-sockets.mjs'
import { relayAnswer } from '../src/auth-mediation-relay.mjs'

const ask = (path, line) => new Promise((resolve, reject) => { const c = connect(path); let out = ''; c.setEncoding('utf8'); c.on('error', reject); c.on('data', d => { out += d }); c.on('end', () => resolve(out)); c.on('connect', () => c.write(line)) })
const setup = async t => { const dir = await mkdtemp(join(tmpdir(), 'body-callers-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir }

test('body-hosted callers: a folder owned by this uid is served (0660 socket), the path is the identity, grants run through the same facade; an unowned folder is left to the relay', async t => {
  const root = await setup(t), seen = []
  for (const name of ['moomoo-live', 'books']) await mkdir(join(root, name), { mode: 0o750 })
  const facade = { keyuse: async p => (seen.push(p), { outcome: 'granted', data: 'AA==' }), http: async p => (seen.push(p), { outcome: 'granted', status: 200 }) }
  const hosted = createAuthMediationCallerSockets({ facade, root, names: ['moomoo-live', 'books', 'moomoo-japan'], streamDir: join(root, '.streams') })
  await hosted.start(); t.after(() => hosted.close())
  assert.deepEqual(hosted.status().serving.sort(), ['books', 'moomoo-live']) // moomoo-japan has no folder: not served here
  const live = join(root, 'moomoo-live', 'moomoo-live.sock'); assert.equal((await stat(live)).mode & 0o777, 0o660)
  assert.deepEqual(hosted.units(), new Set([live, join(root, 'books', 'books.sock')]))
  assert.equal(JSON.parse(await ask(live, JSON.stringify({ op: 'ssh-identity', name: 'k' }) + '\n')).outcome, 'granted')
  assert.equal(seen[0].unit, live); assert.equal(seen[0].via, 'caller-socket') // never what the client wrote
  assert.equal(JSON.parse(await ask(live, JSON.stringify({ op: 'ssh-identity', name: 'k', unit: '/elsewhere' }) + '\n')).outcome, 'granted'); assert.equal(seen[1].unit, live)
  assert.equal(JSON.parse(await ask(live, 'not json\n')).error, 'Bad request.')
  assert.equal(JSON.parse(await ask(live, JSON.stringify({ op: 'exec', command: ['x'] }) + '\n')).error, 'Bad request.') // no exec, no admin on a caller socket
})

test('the open relay endpoint refuses frames that name a body-hosted unit (forgery), and still serves the others', async () => {
  const facade = { keyuse: async () => ({ outcome: 'granted' }) }, unit = '/srv/x/callers/books/books.sock'
  const frame = unit_ => ({ via: 'caller-socket', peer: null, unit: unit_, request: { op: 'wrap', name: 'k', data: 'AA==' } })
  assert.equal((await relayAnswer(frame(unit), facade, new Set([unit]))).outcome, 'unknown-caller')
  assert.equal((await relayAnswer(frame(unit), facade)).outcome, 'granted') // not hosted: legacy relay path unchanged
  assert.equal((await relayAnswer(frame('/srv/x/callers/mmobank/mmobank.sock'), facade, new Set([unit]))).outcome, 'granted')
})

test('a run through a body-hosted caller: the module child joins the stream socket the body made, bytes flow both ways, the stream file is gone after', async t => {
  const root = await setup(t); await mkdir(join(root, 'moomoo-live'), { mode: 0o750 })
  const streamDir = join(root, '.streams'), unit = join(root, 'moomoo-live', 'moomoo-live.sock')
  const facade = { run: async p => { // the module child: joins p.stream, sends one framed stdout line, then ends
    assert.equal(p.unit, unit); assert.match(p.stream, /\.sock$/u)
    setImmediate(() => { const c = connect(p.stream); c.on('connect', () => { c.write(Buffer.from('child-says-hi')); c.end() }); c.on('data', () => {}) })
    return { outcome: 'granted' } } }
  const hosted = createAuthMediationCallerSockets({ facade, root, names: ['moomoo-live'], streamDir }); await hosted.start(); t.after(() => hosted.close())
  const out = await ask(unit, JSON.stringify({ op: 'run', name: 'moomoo-opend-unlock' }) + '\n')
  assert.equal(out, '{"outcome":"granted"}\nchild-says-hi')
  await new Promise(r => setTimeout(r, 100)); assert.equal((await stat(streamDir)).isDirectory(), true)
  assert.equal(spawnSync('sh', ['-c', 'ls ' + streamDir + ' | wc -l'], { encoding: 'utf8' }).stdout.trim(), '0')
})

test('relay.py leaves a caller folder owned by another uid alone and keeps serving the rest', { skip: process.getuid() === 0 }, async t => {
  const dir = await setup(t), share = join(dir, 'share')
  await mkdir(join(share, 'callers', 'books'), { recursive: true }); await mkdir(join(share, 'callers', 'mmobank'), { recursive: true })
  const script = [
    'import importlib.machinery as m, importlib.util as u, os, sys, json',
    'spec = m.SourceFileLoader("relay", sys.argv[1]); mod = u.module_from_spec(u.spec_from_loader("relay", spec)); spec.exec_module(mod)',
    'mod.os.getuid = lambda: os.stat(os.path.join(mod.DIR, "callers", "books")).st_uid + 1  # as if the folder belonged to the body',
    'names = []',
    'mod.threading.Thread = lambda target, args, daemon: type("T", (), {"start": lambda self: names.append(os.path.basename(args[1]))})()',
    'mod.signal.pause = lambda: None',
    'mod.main()',
    'print(json.dumps(sorted(names)), file=sys.__stdout__)',
  ].join('\n')
  const r = spawnSync('python3', ['-I', '-c', script, new URL('../scripts/auth-mediation/relay.py', import.meta.url).pathname], { encoding: 'utf8', env: { AUTH_RELAY_DIR: share } })
  assert.equal(r.status, 0, r.stderr)
  const served = JSON.parse(r.stdout.trim().split('\n').at(-1))
  assert.ok(!served.includes('books.sock')); assert.ok(served.includes('mmobank.sock'))
})
