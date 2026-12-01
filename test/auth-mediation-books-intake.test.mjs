import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { planRun } from '../src/auth-mediation/run.mjs'

const HELPER = new URL('../scripts/auth-mediation/books-intake-store.mjs', import.meta.url).pathname
const PAIR = { client_id: 'cf-id-synthetic-7731.access', client_secret: 'cf-secret-synthetic-9942-abcdef' }
const TOKEN = 'ops_writer-token-synthetic-5510'

// A mock "op": the vault is a JSON file; every call is logged with the token it saw. mode: 'drop' stores a wrong secret; 'listfail' fails the list.
async function mockOp(dir, { items = [], mode = '' } = {}) {
  const state = join(dir, 'vault.json'), log = join(dir, 'calls.json'), bin = join(dir, 'op')
  await writeFile(state, JSON.stringify(items)); await writeFile(log, '[]')
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs'), a = process.argv.slice(2), vault = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8')), calls = JSON.parse(fs.readFileSync(${JSON.stringify(log)}, 'utf8'))
let input = ''; try { input = fs.readFileSync(0, 'utf8') } catch {}
calls.push({ cmd: a.slice(0, 2).join(' '), token: process.env.OP_SERVICE_ACCOUNT_TOKEN, vault: a[a.indexOf('--vault') + 1], env: Object.keys(process.env).sort() }); fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(calls))
const save = () => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(vault))
if (a[0] === 'item' && a[1] === 'list') { if (${JSON.stringify(mode)} === 'listfail') process.exit(1); console.log(JSON.stringify(vault.map(i => ({ id: i.id, title: i.title })))) }
else if (a[0] === 'item' && a[1] === 'create') { const t = JSON.parse(input); if (${JSON.stringify(mode)} === 'drop') t.fields[1].value = 'altered'; const item = { ...t, id: 'new' + vault.length }; vault.push(item); save(); console.log(JSON.stringify({ id: item.id })) }
else if (a[0] === 'item' && a[1] === 'get') console.log(JSON.stringify(vault.find(i => i.id === a[2])))
else if (a[0] === 'item' && a[1] === 'delete') { vault.splice(vault.findIndex(i => i.id === a[2]), 1); save() }
else process.exit(9)
`); await chmod(bin, 0o755)
  return { bin, vault: async () => JSON.parse(await readFile(state, 'utf8')), calls: async () => JSON.parse(await readFile(log, 'utf8')) }
}
const run = (env, input) => new Promise(resolve => {
  const child = spawn(process.execPath, [HELPER], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] }); let out = '', err = ''
  child.stdout.on('data', c => { out += c }); child.stderr.on('data', c => { err += c }); child.stdin.on('error', () => {}); child.stdin.end(input); child.on('close', code => resolve({ code, out, err }))
})
const envFor = (mock, seat = 'blanc', extra = {}) => ({ BOOKS_INTAKE_SEAT: seat, BOOKS_INTAKE_ITEM: `books-cf-${seat}`, BOOKS_INTAKE_VAULT: 'v4ult1d', BOOKS_INTAKE_OP: mock.bin, OP_SERVICE_ACCOUNT_TOKEN: TOKEN, ...extra })
const quiet = result => assert.doesNotMatch(result.out + result.err, new RegExp(Object.values(PAIR).concat(TOKEN).join('|'), 'u'))

test('books intake: a new item is created, read back and only then exit 0; the writer token reaches op, nothing secret leaves', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'books-intake-')); try {
    const mock = await mockOp(dir), r = await run(envFor(mock, 'cocoa'), JSON.stringify(PAIR))
    assert.deepEqual([r.code, r.out, r.err], [0, '{"status":"stored"}\n', '']); quiet(r)
    const [item] = await mock.vault(); assert.equal(item.title, 'books-cf-cocoa'); assert.deepEqual(item.fields.map(f => [f.label, f.value]), Object.entries(PAIR))
    const calls = await mock.calls(); assert.deepEqual(calls.map(c => c.cmd), ['item list', 'item create', 'item get']); assert.ok(calls.every(c => c.token === TOKEN && c.vault === 'v4ult1d'))
    assert.deepEqual(calls[0].env.filter(k => !['PATH', 'HOME', 'OP_SERVICE_ACCOUNT_TOKEN'].includes(k)), []) // op sees only the writer token, not the issuer's world
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('books intake: an existing item with that title is preserved (exit 3, no create, no delete); other seats stay separate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'books-intake-')); try {
    const old = { id: 'old1', title: 'books-cf-noir', fields: [{ label: 'client_id', value: 'keep-id' }, { label: 'client_secret', value: 'keep-secret' }] }
    const mock = await mockOp(dir, { items: [old] }), r = await run(envFor(mock, 'noir'), JSON.stringify(PAIR))
    assert.deepEqual([r.code, r.out], [3, '{"status":"exists"}\n']); quiet(r)
    assert.deepEqual(await mock.vault(), [old]); assert.deepEqual((await mock.calls()).map(c => c.cmd), ['item list'])
    assert.equal((await run(envFor(mock, 'ade'), JSON.stringify(PAIR))).code, 0) // another seat is a different title
    assert.equal((await mock.vault()).length, 2)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('books intake: a read-back that differs deletes only the new item and fails (exit 4); a failing list or missing op fails closed (exit 2)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'books-intake-')); try {
    const other = { id: 'old1', title: 'books-cf-priv', fields: [] }, mock = await mockOp(dir, { items: [other], mode: 'drop' }), r = await run(envFor(mock, 'blanc'), JSON.stringify(PAIR))
    assert.deepEqual([r.code, r.out], [4, '{"status":"not-verified"}\n']); quiet(r); assert.deepEqual(await mock.vault(), [other])
    const down = await mockOp(dir, { mode: 'listfail' }), d = await run(envFor(down), JSON.stringify(PAIR))
    assert.deepEqual([d.code, d.out], [2, '{"status":"unavailable"}\n']); assert.deepEqual((await down.calls()).map(c => c.cmd), ['item list'])
    const gone = await run(envFor({ bin: join(dir, 'missing') }), JSON.stringify(PAIR)); assert.equal(gone.code, 2); quiet(gone)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('books intake: only the five seats and one bounded pair are accepted; refused input makes no op call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'books-intake-')); try {
    const mock = await mockOp(dir)
    for (const [env, input] of [[envFor(mock, 'other', { BOOKS_INTAKE_ITEM: 'books-cf-other' }), JSON.stringify(PAIR)], [envFor(mock, 'blanc', { BOOKS_INTAKE_ITEM: 'books-cf-noir' }), JSON.stringify(PAIR)], [envFor(mock, 'blanc', { BOOKS_INTAKE_SEAT: undefined }), JSON.stringify(PAIR)],
      [envFor(mock), JSON.stringify({ ...PAIR, extra: 'x' })], [envFor(mock), JSON.stringify({ client_id: PAIR.client_id })], [envFor(mock), JSON.stringify({ ...PAIR, client_secret: 'has space' })], [envFor(mock), JSON.stringify({ client_id: 'x'.repeat(5000), client_secret: 'y' })], [envFor(mock), 'not json'], [envFor(mock), '']]) {
      const r = await run(env, input); assert.deepEqual([r.code, r.out], [1, '{"status":"invalid"}\n'], input.slice(0, 40)); quiet(r)
    }
    assert.deepEqual(await mock.calls(), []); assert.deepEqual(await mock.vault(), [])
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('books intake: the run item for one seat plans as a fixed command with a stdin pair and the writer env; five seats, five items', async () => {
  const fields = { run_argv: JSON.stringify(['/usr/local/bin/node', '/app/scripts/auth-mediation/books-intake-store.mjs']), run_env_BOOKS_INTAKE_SEAT: 'priv', run_env_BOOKS_INTAKE_ITEM: 'books-cf-priv', run_env_BOOKS_INTAKE_VAULT: 'v4ult1d', run_env_OP_SERVICE_ACCOUNT_TOKEN: TOKEN, run_max_seconds: '60', run_max_bytes_in: '4096' }
  const plan = planRun(fields); assert.equal(plan.stdin, true); assert.equal(plan.env.BOOKS_INTAKE_SEAT, 'priv'); assert.equal(plan.env.OP_SERVICE_ACCOUNT_TOKEN, TOKEN); assert.equal(plan.seconds, 60)
  assert.throws(() => planRun({ ...fields, run_argv: JSON.stringify(['/usr/local/bin/node', '/app/x.mjs', TOKEN]) }), /secret in the command line/u)
})
