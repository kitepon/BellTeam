import assert from 'node:assert/strict'
import { chmod, link, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callHttp } from '../src/auth-mediation/http.mjs'
import { createPolicyStore, importV1, readOwnerFile } from '../src/auth-mediation/policy.mjs'
import { createAuthMediationService } from '../src/auth-mediation/service.mjs'

const dir = await mkdtemp(join(tmpdir(), 'owner-file-')), me = process.getuid()
test.after(() => rm(dir, { recursive: true, force: true }))
const put = async (path, value, mode = 0o640) => { await rm(path, { force: true }); await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value)); await chmod(path, mode) }
const GOOD = { admins: ['bot-aaaaaaaa'], vault: 'My Vault' }

test('owner file: absent is silent; only the exact shape from the right owner is taken', async () => {
  const path = join(dir, 'o')
  assert.deepEqual(await readOwnerFile(join(dir, 'none'), me), {})
  await put(path, GOOD); assert.deepEqual(await readOwnerFile(path, me), { value: GOOD })
  assert.equal((await readOwnerFile(path, me + 1)).invalid, 'file')
  await put(path, GOOD, 0o660); assert.equal((await readOwnerFile(path, me)).invalid, 'file')
  await put(path, GOOD); await link(path, path + '.hard'); assert.equal((await readOwnerFile(path, me)).invalid, 'file'); await rm(path + '.hard')
  await symlink(path, path + '.sym'); assert.equal((await readOwnerFile(path + '.sym', me)).invalid, 'ELOOP')
  await put(path, '{nope'); assert.equal((await readOwnerFile(path, me)).invalid, 'json')
  for (const bad of [{ ...GOOD, extra: 1 }, { admins: GOOD.admins }, { ...GOOD, admins: [] }, { ...GOOD, admins: ['bot-a', 'bot-a'] }, { ...GOOD, admins: ['Bot A'] },
    { ...GOOD, admins: Array.from({ length: 9 }, (_, i) => 'bot-' + i) }, { ...GOOD, vault: '  ' }, { ...GOOD, vault: '-x' }, { ...GOOD, vault: 'a\nb' }, { ...GOOD, vault: 'v'.repeat(129) }]) {
    await put(path, bad); assert.equal((await readOwnerFile(path, me)).invalid, 'shape', JSON.stringify(bad))
  }
})

test('owner file: live grant and revocation, never persisted by admin writes', async () => {
  const policyPath = join(dir, 'policy.json'), ownerPath = join(dir, 'owner.json')
  const service = createAuthMediationService({ policyPath, auditPath: join(dir, 'audit'), ownerPath, ownerUid: me, appendLine: async () => {} })
  const effect = async method => method === 'members.roots' ? { roots: { 'bot-aaaaaaaa': '/seat/a' } } : { unavailable: true }
  const admin = (verb, args = {}) => service.admin({ cwd: '/seat/a', verb, args }, effect)
  assert.equal((await admin('show')).outcome, 'denied') // no owner yet
  await put(ownerPath, GOOD)
  assert.equal((await admin('grant', { bot: 'bot-x', command: 'c' })).outcome, 'ok') // next request, no restart
  assert.equal((await admin('show')).policy.vault, 'My Vault')
  const disk = JSON.parse(await readFile(policyPath, 'utf8'))
  assert.deepEqual([disk.admins, disk.vault, disk.bots['bot-x'].grants], [[], '', [{ command: 'c' }]])
  await rm(ownerPath)
  assert.equal((await admin('show')).outcome, 'denied')
})

test('persisted admins and vault survive writes; an import fills an empty persisted vault', async () => {
  const path = join(dir, 'p2.json'), store = createPolicyStore(path, { ownerPath: join(dir, 'none') })
  await writeFile(path, JSON.stringify({ admins: ['bot-old'] }))
  const policy = await store.read()
  Object.assign(policy, importV1(policy, { vault: 'imported', bots: [] }, 'main-server').policy)
  await store.write(policy)
  const disk = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual([disk.admins, disk.vault], [['bot-old'], 'imported'])
})

test('a broken owner file is ignored, reported once per broken state, and re-armed by recovery', async () => {
  const path = join(dir, 'p3.json'), ownerPath = join(dir, 'o3'), seen = []
  await writeFile(path, JSON.stringify({ admins: ['bot-old'] }))
  const store = createPolicyStore(path, { ownerPath, ownerUid: me, onInvalid: reason => seen.push(reason) })
  await put(ownerPath, '{secret-ish')
  assert.deepEqual((await store.read()).admins, ['bot-old']); await store.read(); assert.deepEqual(seen, ['json'])
  await put(ownerPath, GOOD); assert.deepEqual((await store.read()).admins, ['bot-old', 'bot-aaaaaaaa'])
  await put(ownerPath, '{secret-ish'); await store.read(); assert.deepEqual(seen, ['json', 'json'])
})

test('Call Bridge item fields: plain http to a private host name keeps the bridge headers; a public answer is refused', async () => {
  let got
  const server = createServer((request, response) => { got = request; response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's2' }); response.end('{}') })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const item = { http_base: `http://call-bridge:${server.address().port}/mcp`, http_auth: 'bearer', http_secret: 'tok-0123456789abcdef', http_methods: 'POST,DELETE', http_allow_plain: '1',
    http_allow_headers: 'x-call-bridge-caller-id,mcp-protocol-version,mcp-session-id,mcp-method,mcp-name,last-event-id' }
  const request = { method: 'POST', path: '/mcp', headers: { 'X-Call-Bridge-Caller-Id': 'bot-x', 'mcp-session-id': 's1' } }
  const lookup = address => async () => [{ address, family: 4 }]
  try {
    const answer = await callHttp(item, request, fetch, null, { lookup: lookup('127.0.0.1') })
    assert.equal(answer.status, 200)
    assert.deepEqual([got.headers.host, got.headers.authorization, got.headers['x-call-bridge-caller-id'], got.headers['mcp-session-id']],
      [`call-bridge:${server.address().port}`, 'Bearer ' + item.http_secret, 'bot-x', 's1'])
    got = null
    await assert.rejects(callHttp(item, request, fetch, null, { lookup: lookup('8.8.8.8') }), { code: 'HTTP_FAILED' })
    await assert.rejects(callHttp({ ...item, http_auth: 'header:x-key' }, request, fetch, null, { lookup: lookup('127.0.0.1') }), { code: 'HTTP_REFUSED' })
    assert.equal(got, null)
  } finally { server.close() }
})
