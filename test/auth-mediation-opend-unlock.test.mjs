import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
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
    assert.deepEqual(await unlock({ password: PASSWORD, address: `127.0.0.1:${mock.port}` }), { status: 'unlocked' })
    assert.deepEqual(mock.seen.map(s => s.id), [1001, 2005])
    assert.deepEqual(mock.seen[1].c2s, { unlock: true, pwdMD5: createHash('md5').update(PASSWORD).digest('hex'), securityFirm: 7 })
    const wrong = await unlock({ password: 'other', address: `127.0.0.1:${mock.port}` })
    assert.deepEqual(wrong, { status: 'failed', stage: 'unlock', code: 4 }) // OpenD's text (which could echo the request) is dropped
  } finally { mock.close() }
})

test('unlock: refused init, unreachable peer, bad address and silent peer all end as a status', async () => {
  const refusing = await mockOpenD({ initRet: -1 }), silent = await mockOpenD({ silent: true })
  try {
    assert.equal((await unlock({ password: PASSWORD, address: `127.0.0.1:${refusing.port}` })).stage, 'init')
    assert.equal((await unlock({ password: PASSWORD, address: '127.0.0.1:1' })).stage, 'connect')
    assert.equal((await unlock({ password: PASSWORD, address: 'bad address' })).stage, 'input')
    assert.equal((await unlock({ password: '', address: '127.0.0.1:1' })).stage, 'input')
    assert.equal((await unlock({ password: PASSWORD, address: `127.0.0.1:${silent.port}`, timeoutMs: 300 })).stage, 'closed')
  } finally { refusing.close(); silent.close() }
})

test('the helper as the module runs it: password on stdin, status line only, nothing secret on either stream; item plan takes no caller input', async () => {
  const mock = await mockOpenD(), fields = { run_argv: JSON.stringify([process.execPath, HELPER]), run_stdin_prefix: PASSWORD, run_stdin: '0', run_max_seconds: '30', run_env_OPEND_ADDR: `127.0.0.1:${mock.port}` }
  try {
    const plan = planRun(fields)
    assert.equal(plan.stdin, false); assert.equal(plan.prefix, PASSWORD) // no caller bytes; the module writes only the prefix
    const run = (input, address) => new Promise(resolve => {
      const child = spawn(plan.argv[0], plan.argv.slice(1), { env: { PATH: process.env.PATH, OPEND_ADDR: address }, stdio: ['pipe', 'pipe', 'pipe'] })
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
