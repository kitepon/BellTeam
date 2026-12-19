import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey, randomBytes, verify } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { sshIdentity, sshSign } from '../src/auth-mediation/sshkey.mjs'
import { validateAuthMediationRequest } from '../src/auth-mediation-protocol.mjs'
import { relayAnswer } from '../src/auth-mediation-relay.mjs'

const AUTH = new URL('../scripts/auth-mediation/auth', import.meta.url).pathname
const dir = await mkdtemp(join(tmpdir(), 'ssh-test-'))
const gen = (name, ...args) => { const r = spawnSync('ssh-keygen', ['-q', '-N', '', '-C', name, '-f', join(dir, name), ...args]); assert.equal(r.status, 0, String(r.stderr)) }
const keys = {}
for (const [name, args] of Object.entries({ ed: ['-t', 'ed25519'], rsa: ['-t', 'rsa', '-b', '2048'], p256: ['-t', 'ecdsa', '-b', '256'], p384: ['-t', 'ecdsa', '-b', '384'], p521: ['-t', 'ecdsa', '-b', '521'] })) { gen(name, ...args); keys[name] = { ssh_key: await readFile(join(dir, name), 'utf8') } }
test.after(() => rm(dir, { recursive: true, force: true }))

const reader = buf => { let at = 0; const string = () => { const n = buf.readUInt32BE(at); at += 4; const out = buf.subarray(at, at + n); at += n; return out }; return { string } }
const unsignedPad = (b, size) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; const t = b.subarray(i); return Buffer.concat([Buffer.alloc(Math.max(0, size - t.length)), t]) }
// Independent check: the signature blob verifies under the public key blob the module published.
function check(blobB64, sigB64, data, flags = 0) {
  const pub = reader(Buffer.from(blobB64, 'base64')), type = pub.string().toString(), sig = reader(Buffer.from(sigB64, 'base64')), alg = sig.string().toString(), raw = sig.string()
  if (type === 'ssh-ed25519') { assert.equal(alg, 'ssh-ed25519'); return verify(null, data, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub.string().toString('base64url') }, format: 'jwk' }), raw) }
  if (type === 'ssh-rsa') { const e = pub.string(), n = pub.string(); assert.equal(alg, flags & 4 ? 'rsa-sha2-512' : 'rsa-sha2-256')
    return verify(flags & 4 ? 'sha512' : 'sha256', data, createPublicKey({ key: { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') }, format: 'jwk' }), raw) }
  const curve = pub.string().toString(), point = pub.string(), size = { nistp256: 32, nistp384: 48, nistp521: 66 }[curve], r = reader(raw); assert.equal(alg, type)
  const p1363 = Buffer.concat([unsignedPad(r.string(), size), unsignedPad(r.string(), size)])
  return verify({ nistp256: 'sha256', nistp384: 'sha384', nistp521: 'sha512' }[curve], data, { key: createPublicKey({ key: { kty: 'EC', crv: { nistp256: 'P-256', nistp384: 'P-384', nistp521: 'P-521' }[curve], x: point.subarray(1, 1 + size).toString('base64url'), y: point.subarray(1 + size).toString('base64url') }, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, p1363)
}

test('ssh: ed25519, rsa and ecdsa keys sign inside the module; every signature verifies under the published public key (rsa only with sha2 flags)', () => {
  const data = Buffer.from('session-bytes-to-sign')
  for (const name of ['ed', 'p256', 'p384', 'p521']) assert.ok(check(sshIdentity(keys[name]), sshSign(keys[name], data.toString('base64'), 0), data), name)
  assert.ok(check(sshIdentity(keys.rsa), sshSign(keys.rsa, data.toString('base64'), 2), data, 2)); assert.ok(check(sshIdentity(keys.rsa), sshSign(keys.rsa, data.toString('base64'), 4), data, 4))
  assert.throws(() => sshSign(keys.rsa, data.toString('base64'), 0), /SSHKEY_REFUSED/u) // the old sha1 ssh-rsa is refused
  assert.equal(sshIdentity(keys.ed), (await_pub('ed')))
})
function await_pub(name) { return Buffer.from(spawnSync('cat', [join(dir, name + '.pub')]).stdout.toString().split(' ')[1], 'base64').toString('base64') }

test('ssh: an encrypted key, a non-OpenSSH text, a missing field or bad input is refused with nothing said', () => {
  const r = spawnSync('ssh-keygen', ['-q', '-N', 'secret', '-t', 'ed25519', '-f', join(dir, 'enc')]); assert.equal(r.status, 0)
  const enc = { ssh_key: spawnSync('cat', [join(dir, 'enc')]).stdout.toString() }
  for (const fields of [enc, { ssh_key: 'nope' }, {}, { ssh_key: keys.ed.ssh_key.replace(/\n[^\n]*\n/u, '\nAAAA\n') }]) assert.throws(() => sshIdentity(fields), /SSHKEY_REFUSED|Error/u)
  assert.throws(() => sshSign(keys.ed, 'not base64!'), /SSHKEY_REFUSED/u)
})

test('ssh: same grants as the other key uses ("sshkey <name> sign" for list and sign); the audit records the action, never the data or the signature', async () => {
  const lines = [], UNIT = '/home/kite/ssh'
  const store = { policy: { ...emptyPolicy(), vault: 'v', units: { [UNIT]: { grants: [{ command: 'sshkey ed sign' }] } } }, read: async () => structuredClone(store.policy) }
  const core = createAuthCore({ store, items: createItemCache({ runOp: async args => JSON.stringify({ fields: [{ label: 'ssh_key', value: keys.ed.ssh_key }] }) }), audit: l => lines.push(l), roots: () => ({}) })
  const call = (action, extra = {}) => core.keyuse({ action, name: 'ed', via: 'host-socket', cwd: UNIT, unit: UNIT, ...extra })
  const id = await call('ssh-identity'); assert.equal(id.outcome, 'granted'); assert.equal(id.data, sshIdentity(keys.ed))
  const data = Buffer.from('x').toString('base64'), s = await call('ssh-sign', { data, flags: 0 }); assert.equal(s.outcome, 'granted')
  assert.equal((await core.keyuse({ action: 'ssh-sign', name: 'other', data, via: 'host-socket', cwd: UNIT, unit: UNIT })).outcome, 'denied')
  await new Promise(r => setImmediate(r)); const log = JSON.stringify(lines)
  assert.ok(!log.includes(data) && !log.includes(s.data) && !log.includes('BEGIN OPENSSH'))
  assert.deepEqual(lines.map(l => [l.action, l.item, l.outcome]), [['ssh-identity', 'sshkey ed sign', 'granted'], ['ssh-sign', 'sshkey ed sign', 'granted'], ['ssh-sign', 'sshkey other sign', 'denied']])
})

test('ssh: relay and protocol carry ssh-identity (no data) and ssh-sign (data, flags) for every transport', async () => {
  const seen = []; const facade = { keyuse: async p => (seen.push(p), { outcome: 'granted', data: 'AA==' }) }
  await relayAnswer({ via: 'host-socket', peer: null, request: { op: 'ssh-identity', name: 'ed', cwd: '/c' } }, facade)
  await relayAnswer({ via: 'caller-socket', unit: '/x/a.sock', peer: null, request: { op: 'ssh-sign', name: 'ed', data: 'AA==', flags: 2 } }, facade)
  assert.deepEqual(seen, [{ action: 'ssh-identity', name: 'ed', via: 'host-socket', cwd: '/c', unit: '/c' }, { action: 'ssh-sign', name: 'ed', data: 'AA==', flags: 2, via: 'caller-socket', unit: '/x/a.sock' }])
  const ctx = { generation: 'g1' }
  assert.doesNotThrow(() => validateAuthMediationRequest('keyuse', { action: 'ssh-identity', name: 'ed', via: 'host-socket', cwd: '/c', unit: '/c' }, ctx))
  for (const bad of [{ action: 'sign', name: 'a', unit: '/c' }, { action: 'ssh-sign', name: 'a', data: 'AA==', flags: 9, unit: '/c' }]) assert.throws(() => validateAuthMediationRequest('keyuse', bad, ctx), /AUTH_MEDIATION_INVALID/u)
})

// End to end with the real OpenSSH tools: the client's per-run agent forwards to a module stand-in that holds the keys.
async function fakeModule() {
  const sock = join(dir, 'm.sock'), seen = []
  const server = createServer(c => { let buf = ''; c.on('data', d => { buf += d; if (!buf.includes('\n')) return; const req = JSON.parse(buf); seen.push(req.op); const k = keys[req.name]
    const data = req.op === 'ssh-identity' ? sshIdentity(k) : sshSign(k, req.data, req.flags); c.end(JSON.stringify({ outcome: 'granted', data }) + '\n') }) })
  await new Promise(r => server.listen(sock, r)); return { sock, seen, close: () => server.close() }
}
// Async on purpose: the module stand-in lives in this process, so a blocking spawn would starve it.
const sh = (env, script) => new Promise(resolve => { const c = spawn('python3', [AUTH, 'ssh', ...script], { env: { ...process.env, ...env } }); let stdout = '', stderr = ''; c.stdout.on('data', d => { stdout += d }); c.stderr.on('data', d => { stderr += d }); c.on('close', status => resolve({ status, stdout, stderr })) })

test('auth ssh: ssh-add -L lists the module\'s key by name; ssh-keygen -Y sign through the agent makes a signature OpenSSH itself accepts; the socket is gone afterwards', async () => {
  const m = await fakeModule(), env = { AUTH_SOCK: m.sock }
  try {
    const list = await sh(env, ['ed,rsa', '--', 'ssh-add', '-L']); assert.equal(list.status, 0, list.stderr)
    assert.match(list.stdout, /^ssh-ed25519 \S+ ed$/mu); assert.match(list.stdout, /^ssh-rsa \S+ rsa$/mu)
    for (const name of ['ed', 'rsa', 'p256']) {
      await writeFile(join(dir, name + '.msg'), 'hello ' + name)
      const signed = await sh(env, [name, '--', 'ssh-keygen', '-Y', 'sign', '-n', 'file', '-f', join(dir, name + '.pub'), '-U', join(dir, name + '.msg')]); assert.equal(signed.status, 0, signed.stderr)
      const ok = spawnSync('ssh-keygen', ['-Y', 'check-novalidate', '-n', 'file', '-s', join(dir, name + '.msg.sig')], { input: 'hello ' + name }); assert.equal(ok.status, 0, String(ok.stderr))
    }
    assert.ok(m.seen.includes('ssh-sign') && m.seen.includes('ssh-identity'))
    const gone = await sh(env, ['ed', '--', 'sh', '-c', 'echo $SSH_AUTH_SOCK']); assert.equal(spawnSync('ls', [gone.stdout.trim()]).status !== 0, true)
  } finally { m.close() }
})

// The same agent over stdin/stdout (the forced command of a restricted entry key): a Node bridge plays the remote forwarder (named pipe -> ssh stdio), here a unix socket -> the child's stdio.
test('auth ssh-stdio: the agent protocol on stdin/stdout: ssh-add -L and ssh-keygen -Y sign through it work; a failure answer for anything but list and sign; a huge frame ends the conversation', async () => {
  const m = await fakeModule(), env = { ...process.env, AUTH_SOCK: m.sock }
  const sock = join(dir, 'bridge.sock')
  const child = spawn('python3', [AUTH, 'ssh-stdio', 'ed,rsa'], { env, cwd: dir })
  const server = createServer(c => { c.pipe(child.stdin, { end: false }); child.stdout.on('data', d => c.write(d)); c.on('error', () => {}) })
  await new Promise(r => server.listen(sock, r))
  try {
    const run = (cmd, args) => new Promise(resolve => { const c = spawn(cmd, args, { env: { ...process.env, SSH_AUTH_SOCK: sock } }); let out = ''; c.stdout.on('data', d => { out += d }); c.stderr.on('data', d => { out += d }); c.on('close', code => resolve({ code, out })) })
    const list = await run('ssh-add', ['-L']); assert.equal(list.code, 0, list.out); assert.match(list.out, /^ssh-ed25519 \S+ ed$/mu); assert.match(list.out, /^ssh-rsa \S+ rsa$/mu)
    await writeFile(join(dir, 'stdio.msg'), 'hello stdio')
    const signed = await run('ssh-keygen', ['-Y', 'sign', '-n', 'file', '-f', join(dir, 'ed.pub'), '-U', join(dir, 'stdio.msg')]); assert.equal(signed.code, 0, signed.out)
    const ok = spawnSync('ssh-keygen', ['-Y', 'check-novalidate', '-n', 'file', '-s', join(dir, 'stdio.msg.sig')], { input: 'hello stdio' }); assert.equal(ok.status, 0, String(ok.stderr))
    assert.ok(m.seen.includes('ssh-sign') && m.seen.includes('ssh-identity'))
  } finally { server.close(); child.stdin.end(); child.kill(); m.close() }
  // protocol edges on a fresh child: an unknown request is a failure answer (5); an oversized frame ends the conversation without buffering it
  const m2 = await fakeModule(), edge = spawn('python3', [AUTH, 'ssh-stdio', 'ed'], { env: { ...process.env, AUTH_SOCK: m2.sock }, cwd: dir })
  const answer = () => new Promise(resolve => { let b = Buffer.alloc(0); const on = d => { b = Buffer.concat([b, d]); if (b.length >= 4 && b.length >= 4 + b.readUInt32BE(0)) { edge.stdout.off('data', on); resolve(b.subarray(4)) } }; edge.stdout.on('data', on) })
  edge.stdin.write(Buffer.from([0, 0, 0, 1, 99])); assert.equal((await answer())[0], 5)
  const exited = new Promise(resolve => edge.on('close', resolve)); const big = Buffer.alloc(4); big.writeUInt32BE(300000); edge.stdin.write(big)
  assert.equal(await exited, 0); m2.close()
})

test('auth ask: a full listen queue (EAGAIN) is waited out, not turned into a refusal; a failed agent request prints one line without data', () => {
  const script = [
    'import importlib.machinery as m, importlib.util as u, socket, sys, os, threading, time, json, io',
    'p = sys.argv[1] + "/q.sock"; os.environ["AUTH_SOCK"] = p',
    'l = socket.socket(socket.AF_UNIX); l.bind(p); l.listen(1)',
    'fill = []',
    'for _ in range(8):',
    '    s = socket.socket(socket.AF_UNIX); s.setblocking(False)',
    '    try: s.connect(p); fill.append(s)',
    '    except BlockingIOError: break',
    'def serve():',
    '    time.sleep(0.4)',
    '    for s in fill: s.close()',
    '    while True:',
    '        c, _ = l.accept()',
    '        try: c.makefile().readline(); c.sendall(b"{\\"outcome\\": \\"denied\\"}\\n"); c.close()',
    '        except OSError: pass',
    'threading.Thread(target=serve, daemon=True).start()',
    'spec = m.SourceFileLoader("auth", sys.argv[2]); mod = u.module_from_spec(u.spec_from_loader("auth", spec)); spec.exec_module(mod)',
    'sys.stderr = io.StringIO(); out = []',
    'req = b"\\x00\\x00\\x00\\x01\\x0b"; pos = [0]',
    'def recv(n): b = req[pos[0]:pos[0] + n]; pos[0] += n; return b',
    'mod.serve_agent(recv, out.append, ["ed"], "/")',
    'sys.stderr = io.StringIO(); out2 = []; pos[0] = 0; mod.SOCK = p + ".gone"; mod.serve_agent(recv, out2.append, ["ed"], "/"); assert b"".join(out2) == b"\\x00\\x00\\x00\\x01\\x05"',
    'print(json.dumps({"answer": b"".join(out).hex(), "log": sys.stderr.getvalue()}), file=sys.__stdout__)',
  ].join('\n')
  const r = spawnSync('python3', ['-I', '-c', script, dir, AUTH], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr)
  const { answer, log } = JSON.parse(r.stdout)
  assert.match(answer, /^000000050c00000000$/u) // the list reached the module after the queue drained (an empty key list, since it said denied): 0c, not a failure (05)
  assert.match(log, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ auth agent: list ed: FileNotFoundError\n$/u) // the second list, to a socket that is gone, is refused with one line and no data
})

test('ssh agent: a list that leaves out a refused key still answers with the zero-identity reply, and logs the refusal with the module audit id', () => {
  const script = [
    'import importlib.machinery as m, importlib.util as u, io, json, struct, sys',
    'spec = m.SourceFileLoader("auth", sys.argv[1]); mod = u.module_from_spec(u.spec_from_loader("auth", spec)); spec.exec_module(mod)',
    'answers = iter([{"outcome": "denied", "error": "This command is not permitted.", "request_id": "11111111-2222-3333-4444-555555555555"}])',
    'mod.ask = lambda request: next(answers)',
    'def run(names):',
    '    req = b"\\x00\\x00\\x00\\x01\\x0b"; pos = [0]; out = []',
    '    def recv(n): b = req[pos[0]:pos[0] + n]; pos[0] += n; return b',
    '    sys.stderr = io.StringIO(); mod.serve_agent(recv, out.append, names, "/")',
    '    return b"".join(out).hex(), sys.stderr.getvalue()',
    'print(json.dumps({"denied": run(["ed"])}), file=sys.__stdout__)',
  ].join('\n')
  const r = spawnSync('python3', ['-I', '-c', script, AUTH], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr)
  const { denied } = JSON.parse(r.stdout)
  assert.equal(denied[0], '000000050c00000000') // the SSH reply is unchanged: zero identities, not a failure
  assert.equal(denied[1].replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ /u, ''), 'auth agent: list refused ed [denied: This command is not permitted.; id 11111111-2222-3333-4444-555555555555]: listed without it\n')
})

// Root cause of a ~1/128 flake: the seed or public key of an ed25519 key can start with 0x00, and an integer helper that strips leading zeros made it 31 bytes ("Invalid JWK OKP key").
test('ssh: an ed25519 key whose seed or public key starts with 0x00 parses and signs', () => {
  const str = b => Buffer.concat([Buffer.from([b.length >>> 24, b.length >>> 16 & 255, b.length >>> 8 & 255, b.length & 255]), b])
  const keyWith = leading => { // the OpenSSH container of an ed25519 key whose seed ('seed') or public key ('pub') starts with 0x00
    for (;;) {
      const seed = randomBytes(32); if (leading === 'seed') seed[0] = 0
      const pub = createPublicKey(createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })).export({ format: 'jwk' }).x
      const raw = Buffer.from(pub, 'base64url'); if (leading === 'pub' && raw[0] !== 0) continue
      const blob = Buffer.concat([str(Buffer.from('ssh-ed25519')), str(raw)]), check = Buffer.from([1, 2, 3, 4])
      let priv = Buffer.concat([check, check, blob, str(Buffer.concat([seed, raw])), str(Buffer.from('t'))]); for (let i = 1; priv.length % 8; i++) priv = Buffer.concat([priv, Buffer.from([i])])
      const file = Buffer.concat([Buffer.from('openssh-key-v1\0'), str(Buffer.from('none')), str(Buffer.from('none')), str(Buffer.alloc(0)), Buffer.from([0, 0, 0, 1]), str(blob), str(priv)])
      return { ssh_key: '-----BEGIN OPENSSH PRIVATE KEY-----\n' + file.toString('base64') + '\n-----END OPENSSH PRIVATE KEY-----\n', raw, seed }
    }
  }
  const data = Buffer.from('session-bytes-to-sign')
  for (const leading of ['seed', 'pub']) {
    const k = keyWith(leading); assert.equal(leading === 'seed' ? k.seed[0] : k.raw[0], 0)
    assert.ok(check(sshIdentity(k), sshSign(k, data.toString('base64'), 0), data), leading)
  }
})
