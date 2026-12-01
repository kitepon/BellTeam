import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:net'
import test from 'node:test'
import { frame, unlock } from '../scripts/auth-mediation/opend-unlock.mjs'
import { planRun } from '../src/auth-mediation/run.mjs'

const PASSWORD = 'synthetic-trade-pw-4821', HELPER = new URL('../scripts/auth-mediation/opend-unlock.mjs', import.meta.url).pathname

// A mock OpenD speaking the documented JSON form: 44-byte header (FT, id, fmt, ver, serial, length, SHA-1), then the body.
function mockOpenD({ accept = PASSWORD, initRet = 0, silent = false } = {}) {
  const seen = []
  const server = createServer(socket => {
    let buffer = Buffer.alloc(0)
    socket.on('error', () => {})
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 44 && buffer.length >= 44 + buffer.readUInt32LE(12)) {
        const length = buffer.readUInt32LE(12), body = buffer.subarray(44, 44 + length)
        assert.ok(createHash('sha1').update(body).digest().equals(buffer.subarray(16, 36)), 'request SHA-1')
        assert.equal(buffer[6], 1) // JSON
        const id = buffer.readUInt32LE(2), serial = buffer.readUInt32LE(8), c2s = JSON.parse(body).c2s
        buffer = buffer.subarray(44 + length); seen.push({ id, c2s })
        if (silent) return
        const ret = id === 1001 ? initRet : createHash('md5').update(accept).digest('hex') === c2s.pwdMD5 ? 0 : -1
        socket.write(frame(id, serial, { retType: ret, retMsg: ret ? 'echo ' + JSON.stringify(c2s) : '', errCode: ret ? 4 : 0, s2c: {} }))
      }
    })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ seen, port: server.address().port, close: () => server.close() })))
}

test('unlock: InitConnect then Trd_UnlockTrade with the MD5 and the FUTUJP firm; only a status comes back', async () => {
  const mock = await mockOpenD()
  try {
    assert.deepEqual(await unlock({ password: PASSWORD, address: `127.0.0.1:${mock.port}`, plain: true }), { status: 'unlocked' })
    assert.deepEqual(mock.seen.map(s => s.id), [1001, 2005])
    assert.deepEqual(mock.seen[1].c2s, { unlock: true, pwdMD5: createHash('md5').update(PASSWORD).digest('hex'), securityFirm: 7 })
    const wrong = await unlock({ password: 'other', address: `127.0.0.1:${mock.port}`, plain: true })
    assert.deepEqual(wrong, { status: 'failed', stage: 'unlock', code: 4 }) // OpenD's text (which could echo the request) is dropped
  } finally { mock.close() }
})

test('unlock: refused init, unreachable peer, bad address and silent peer all end as a status', async () => {
  const refusing = await mockOpenD({ initRet: -1 }), silent = await mockOpenD({ silent: true })
  try {
    assert.equal((await unlock({ password: PASSWORD, address: `127.0.0.1:${refusing.port}`, plain: true })).stage, 'init')
    assert.equal((await unlock({ password: PASSWORD, address: '127.0.0.1:1', plain: true })).stage, 'connect')
    assert.equal((await unlock({ password: PASSWORD, address: 'bad address', plain: true })).stage, 'input')
    assert.equal((await unlock({ password: '', address: '127.0.0.1:1', plain: true })).stage, 'input')
    assert.equal((await unlock({ password: PASSWORD, address: `127.0.0.1:${silent.port}`, timeoutMs: 300, plain: true })).stage, 'closed')
  } finally { refusing.close(); silent.close() }
})

test('the helper as the module runs it: password on stdin, status line only, nothing secret on either stream; item plan takes no caller input', async () => {
  const mock = await mockOpenD(), fields = { run_argv: JSON.stringify([process.execPath, HELPER]), run_stdin_prefix: PASSWORD, run_stdin: '0', run_max_seconds: '30', run_env_OPEND_ADDR: `127.0.0.1:${mock.port}`, run_env_OPEND_PLAIN: '1' }
  try {
    const plan = planRun(fields)
    assert.equal(plan.stdin, false); assert.equal(plan.prefix, PASSWORD) // no caller bytes; the module writes only the prefix
    const run = (input, address) => new Promise(resolve => {
      const child = spawn(plan.argv[0], plan.argv.slice(1), { env: { PATH: process.env.PATH, OPEND_ADDR: address, OPEND_PLAIN: '1' }, stdio: ['pipe', 'pipe', 'pipe'] })
      let out = '', err = ''; child.stdout.on('data', c => { out += c }); child.stderr.on('data', c => { err += c })
      child.stdin.end(input); child.on('close', code => resolve({ code, out, err }))
    })
    const ok = await run(PASSWORD + '\n', fields.run_env_OPEND_ADDR)
    assert.deepEqual([ok.code, ok.out, ok.err], [0, '{"status":"unlocked"}\n', ''])
    const bad = await run('wrong\n', fields.run_env_OPEND_ADDR)
    assert.equal(bad.code, 1); assert.equal(bad.out, '{"status":"failed","stage":"unlock","code":4}\n')
    const down = await run(PASSWORD + '\n', '127.0.0.1:1')
    assert.equal(down.code, 1); assert.doesNotMatch(down.out + down.err, new RegExp(PASSWORD + '|' + createHash('md5').update(PASSWORD).digest('hex')))
  } finally { mock.close() }
})

// The encrypted form (RSA InitConnect, AES-CBC after) is checked against an oracle built on the official SDK's own crypto code (Quincy's venv); skipped where that SDK is absent.
const SDK_PYTHON = process.env.OPEND_SDK_PYTHON || '/srv/bellteam/bots/bot-4816082e/.work/venv/bin/python'
const ORACLE = new URL('./fixtures/opend-sdk-oracle.py', import.meta.url).pathname
const haveSdk = existsSync(SDK_PYTHON) && spawnSync(SDK_PYTHON, ['-c', 'import moomoo.common.sys_config, Crypto']).status === 0
const startOracle = (keyFile, password) => new Promise((resolve, reject) => {
  const child = spawn(SDK_PYTHON, [ORACLE, keyFile, password], { stdio: ['ignore', 'pipe', 'ignore'] })
  const lines = []; let wake; const next = () => lines.length ? Promise.resolve(lines.shift()) : new Promise(r => { wake = r })
  child.stdout.setEncoding('utf8'); child.stdout.on('data', d => { for (const l of d.split('\n').filter(Boolean)) { lines.push(l); wake?.(lines.shift()); wake = null } })
  next().then(port => resolve({ port: Number(port), seen: next, kill: () => child.kill() }), reject)
})

test('encrypted: RSA InitConnect and AES-CBC unlock are accepted by the SDK-based oracle; a wrong password and a missing or wrong key end as a status', { skip: !haveSdk }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opend-enc-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const pem = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs1', format: 'pem' }), keyFile = join(dir, 'key.pem')
  await writeFile(keyFile, pem)
  const good = await startOracle(keyFile, PASSWORD)
  assert.deepEqual(await unlock({ password: PASSWORD, address: `127.0.0.1:${good.port}`, rsaKey: pem }), { status: 'unlocked' })
  assert.deepEqual(JSON.parse(await good.seen()), { init: { packetEncAlgo: 2 }, unlock: { proto: 2005, unlock: true, firm: 7, md5_ok: true } })
  const bad = await startOracle(keyFile, PASSWORD)
  assert.deepEqual(await unlock({ password: 'other', address: `127.0.0.1:${bad.port}`, rsaKey: pem }), { status: 'failed', stage: 'unlock', code: 4 })
  bad.kill(); good.kill()
  // no key, a malformed key and a 2048-bit key never connect: the password is not sent unencrypted
  let connections = 0
  const spy = createServer(s => { connections++; s.destroy() }); await new Promise(r => spy.listen(0, '127.0.0.1', r))
  const address = `127.0.0.1:${spy.address().port}`
  try {
    for (const rsaKey of [undefined, 'not a key', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' })])
      assert.deepEqual(await unlock({ password: PASSWORD, address, rsaKey }), { status: 'failed', stage: 'input', code: 0 })
    assert.equal(connections, 0)
    // a key that is not OpenD's: the answer cannot be opened, so the status is a frame failure and no password was sent
    const other = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs1', format: 'pem' }), otherFile = join(dir, 'other.pem'); await writeFile(otherFile, other)
    const oracle = await startOracle(keyFile, PASSWORD)
    assert.equal((await unlock({ password: PASSWORD, address: `127.0.0.1:${oracle.port}`, rsaKey: other })).stage, 'closed')
    oracle.kill()
  } finally { spy.close() }
})

test('encrypted helper as the module runs it: the key arrives as a file path, status only, no password on either stream', { skip: !haveSdk }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opend-enc-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const keyFile = join(dir, 'opend_rsa_key')
  await writeFile(keyFile, generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs1', format: 'pem' }), { mode: 0o600 })
  const oracle = await startOracle(keyFile, PASSWORD)
  const plan = planRun({ run_argv: JSON.stringify([process.execPath, HELPER]), run_stdin_prefix: PASSWORD, run_stdin: '0', run_file_OPEND_RSA_KEY: 'pem placeholder' })
  assert.equal(plan.stdin, false); assert.ok('OPEND_RSA_KEY' in plan.files)
  const out = await new Promise(resolve => {
    const child = spawn(plan.argv[0], plan.argv.slice(1), { env: { PATH: process.env.PATH, OPEND_ADDR: `127.0.0.1:${oracle.port}`, OPEND_RSA_KEY: keyFile }, stdio: ['pipe', 'pipe', 'pipe'] })
    let o = '', e = ''; child.stdout.on('data', c => { o += c }); child.stderr.on('data', c => { e += c }); child.stdin.end(PASSWORD + '\n'); child.on('close', code => resolve({ code, o, e }))
  })
  assert.deepEqual([out.code, out.o, out.e], [0, '{"status":"unlocked"}\n', ''])
  oracle.kill()
})
