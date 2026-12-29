import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createRetentionApi } from '../src/http-retention-api.mjs'
import { createNasDestination } from '../src/retention/nas.mjs'

// A stand-in for rclone over a local folder: the same subcommands, stdin and exit codes. No SMB server is involved.
const FAKE = `
const fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2), config = args[args.indexOf('--config') + 1]
const [op, a, b] = args.slice(args.indexOf('--ask-password=false') + 1)
const fail = text => { process.stderr.write(text); process.exit(1) }
const local = value => path.join(process.env.SHARE, value.replace(/^nas:archive\\/?/, ''))
if (op === 'obscure') { process.stdout.write('obscured-' + fs.readFileSync(0, 'utf8').length); process.exit(0) }
if (!fs.readFileSync(config, 'utf8').includes('pass = obscured-6')) fail('response error: The attempted logon is invalid')
if (!a.startsWith('nas:archive')) fail('The specified share name cannot be found on the remote server')
if (op === 'cat') { try { process.stdout.write(fs.readFileSync(local(a))) } catch { fail('directory not found') } }
else if (op === 'rcat') { fs.mkdirSync(path.dirname(local(a)), { recursive: true }); fs.writeFileSync(local(a), fs.readFileSync(0)) }
else if (op === 'moveto') { fs.mkdirSync(path.dirname(local(b)), { recursive: true }); fs.renameSync(local(a), local(b)) }
`

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'nas-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'fake.cjs'), FAKE)
  return { root, nas: createNasDestination({ root, command: [process.execPath, join(root, 'fake.cjs')], env: { SHARE: join(root, 'share') } }) }
}
const input = { kind: 'nas', server: '192.168.1.3', share: 'archive', folder: 'body/', user: 'svc', password: 'secret' }

test('setup writes a marker and a 0600 config without the password; copies round trip', async t => {
  const { root, nas } = await fixture(t)
  assert.deepEqual(await nas.state(), { ready: false, reason: 'not_configured' })
  const shown = { ready: true, server: '192.168.1.3', port: 445, share: 'archive', folder: 'body', user: 'svc' }
  assert.deepEqual(await nas.configure(input), shown)
  assert.deepEqual(await nas.state(), shown)
  const config = join(root, 'state/retention/rclone.conf')
  assert.equal((await stat(config)).mode & 0o777, 0o600)
  assert.doesNotMatch(await readFile(config, 'utf8') + await readFile(join(root, 'state/retention/nas.json'), 'utf8'), /secret/u)
  await nas.put('chat/a/x.part', Readable.from(['alpha']))
  await nas.rename('chat/a/x.part', 'chat/a/x')
  let back = ''
  for await (const chunk of await nas.read('chat/a/x')) back += chunk
  assert.equal(back, 'alpha')
  await assert.rejects(async () => { for await (const _ of await nas.read('chat/a/missing')); })
  await rm(join(root, 'share/body/bellteam-archive.json'))
  assert.equal((await nas.state()).reason, 'marker_missing')
})

test('a failed setup names the reason and keeps the previous setting; bad input is refused', async t => {
  const { nas } = await fixture(t)
  await nas.configure(input)
  await assert.rejects(nas.configure({ ...input, password: 'wrong' }), { code: 'auth_failed' })
  await assert.rejects(nas.configure({ ...input, share: 'other' }), { code: 'share_not_found' })
  assert.equal((await nas.state()).ready, true)
  for (const bad of [{ server: 'a b' }, { share: '..' }, { folder: 'a/../b' }, { user: 'x\npass = y' }, { port: 0 }, { password: undefined }])
    await assert.rejects(nas.configure({ ...input, ...bad }), { code: 'RETENTION_DESTINATION_INVALID' })
})

test('HTTP: the destination route answers 200, 400 and 422 and never returns the password; seats are refused', async t => {
  const { root, nas } = await fixture(t)
  const serve = async internal => {
    const handle = createRetentionApi({ root, retention: {}, destinations: { nas }, internal })
    const server = createServer((request, response) => handle(request, response, new URL(request.url, 'http://local')))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    return body => fetch(`http://127.0.0.1:${server.address().port}/api/retention/destination`, { method: 'POST', body: JSON.stringify(body) })
  }
  const owner = await serve(false)
  const ok = await owner(input)
  assert.equal(ok.status, 200)
  assert.doesNotMatch(await ok.text(), /secret/u)
  assert.equal((await owner({ kind: 'drive' })).status, 400)
  assert.deepEqual(await (await owner({ ...input, password: 'wrong' })).json(), { error: 'RETENTION_DESTINATION_UNREACHABLE', reason: 'auth_failed' })
  assert.equal((await (await serve(true))(input)).status, 403)
})
