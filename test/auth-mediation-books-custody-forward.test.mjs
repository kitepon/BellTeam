import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { planRun } from '../src/auth-mediation/run.mjs'

const HELPER = new URL('../scripts/auth-mediation/books-custody-forward.mjs', import.meta.url).pathname
const PAIR = { client_id: 'cf-id-synthetic-4410.access', client_secret: 'cf-secret-synthetic-8821-abcdef' }

// A mock Sakura writer: records each line it gets and answers with the given reply.
async function writer(dir, reply) {
  const path = join(dir, 'writer.sock'), lines = []
  const server = createServer(socket => { let data = ''; socket.setEncoding('utf8'); socket.on('error', () => {}); socket.on('data', c => { data += c; if (data.includes('\n')) { lines.push(data); if (reply !== null) socket.end(typeof reply === 'function' ? reply() : reply) } }) })
  await new Promise(resolve => server.listen(path, resolve))
  return { path, lines, close: () => server.close() }
}
const run = (socket, input) => new Promise(resolve => {
  const child = spawn(process.execPath, [HELPER], { env: { PATH: process.env.PATH, ...(socket ? { BOOKS_CUSTODY_SOCKET: socket } : {}) }, stdio: ['pipe', 'pipe', 'pipe'] }); let out = '', err = ''
  child.stdout.on('data', c => { out += c }); child.stderr.on('data', c => { err += c }); child.stdin.on('error', () => {}); child.stdin.end(input); child.on('close', code => resolve({ code, out, err }))
})
const quiet = r => assert.doesNotMatch(r.out + r.err, new RegExp(Object.values(PAIR).join('|'), 'u'))

test('books custody forward: the validated pair goes to the protected writer as one fixed line; exit 0 only on "stored"; nothing secret leaves', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'custody-')); try {
    const w = await writer(dir, '{"status":"stored"}\n'); const r = await run(w.path, JSON.stringify(PAIR))
    assert.deepEqual([r.code, r.out, r.err], [0, '{"status":"stored"}\n', '']); quiet(r)
    assert.deepEqual(w.lines.map(l => JSON.parse(l)), [{ item: 'http books-cf-soda', ...PAIR }]) // the item name is the helper's, not the caller's
    w.close()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('books custody forward: the writer\'s refusals map to exit codes; a conflict is kept (3); an unknown, oversized or silent reply and a missing socket fail closed (2)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'custody-')); try {
    for (const [reply, code, status] of [['{"status":"exists"}\n', 3, 'exists'], ['{"status":"not-verified"}\n', 4, 'not-verified'], ['{"status":"invalid"}\n', 1, 'invalid'], ['{"status":"unavailable"}\n', 2, 'unavailable'], ['{"status":"surprise"}\n', 2, 'unavailable'],
      ['not json\n', 2, 'unavailable'], ['{"status":"' + 'x'.repeat(400) + '"}\n', 2, 'unavailable'], ['{"ok":true}\n', 2, 'unavailable'], ['', 2, 'unavailable']]) {
      const w = await writer(dir, reply); const r = await run(w.path, JSON.stringify(PAIR)); w.close(); await rm(w.path, { force: true })
      assert.deepEqual([r.code, r.out], [code, JSON.stringify({ status }) + '\n'], reply.slice(0, 30)); quiet(r)
    }
    const gone = await run(join(dir, 'missing.sock'), JSON.stringify(PAIR)); assert.deepEqual([gone.code, gone.out], [2, '{"status":"unavailable"}\n'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('books custody forward: only exactly one bounded pair is forwarded; refused input never reaches the writer, nor does a bad socket path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'custody-')); try {
    const w = await writer(dir, '{"status":"stored"}\n')
    for (const input of [JSON.stringify({ ...PAIR, extra: 'x' }), JSON.stringify({ client_id: PAIR.client_id }), JSON.stringify({ ...PAIR, client_secret: 'has space' }), JSON.stringify({ client_id: 'x'.repeat(5000), client_secret: 'y' }), 'not json', '']) {
      const r = await run(w.path, input); assert.deepEqual([r.code, r.out], [1, '{"status":"invalid"}\n'], input.slice(0, 30)); quiet(r)
    }
    for (const bad of [undefined, 'relative.sock', '/a/../b.sock', '/a b/c.sock']) { const r = await run(bad, JSON.stringify(PAIR)); assert.deepEqual([r.code, r.out], [1, '{"status":"invalid"}\n'], String(bad)) }
    assert.deepEqual(w.lines, []); w.close()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('books custody forward: the run item plans with no write token; the module secret is only the socket path', async () => {
  const fields = { run_argv: JSON.stringify(['/usr/local/bin/node', '/app/scripts/auth-mediation/books-custody-forward.mjs']), run_env_BOOKS_CUSTODY_SOCKET: '/srv/bellteam-books-custody/soda/custody.sock', run_max_seconds: '60', run_max_bytes_in: '4096' }
  const plan = planRun(fields); assert.equal(plan.stdin, true); assert.deepEqual(Object.keys(plan.env), ['BOOKS_CUSTODY_SOCKET']); assert.equal(plan.parallel, false)
})
