import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createRetentionApi } from '../src/http-retention-api.mjs'
import { createDriveDestination, readClientSecret } from '../src/retention/drive.mjs'

// Stand-ins for rclone (a local folder) and Google's endpoints. No network is involved.
const FAKE = `
const fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2), config = args[args.indexOf('--config') + 1]
const [op, a, b] = args.slice(args.indexOf('--ask-password=false') + 1)
const local = value => path.join(process.env.DRIVE, value.replace(/^drive:/, ''))
if (fs.readFileSync(config, 'utf8').includes('"refresh_token":"gone"')) { process.stderr.write("couldn't fetch token: invalid_grant"); process.exit(1) }
if (op === 'cat') process.stdout.write(fs.readFileSync(local(a)))
else if (op === 'rcat') { fs.mkdirSync(path.dirname(local(a)), { recursive: true }); fs.writeFileSync(local(a), fs.readFileSync(0)) }
else if (op === 'moveto') fs.renameSync(local(a), local(b))
`

const until = async check => { for (let i = 0; i < 400; i += 1) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)) } assert.fail('timed out') }

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'drive-'))
  await writeFile(join(root, 'fake.cjs'), FAKE)
  const google = { answers: [], sent: [], down: false }
  const fetch = async (url, { body }) => {
    if (google.down) throw new Error('offline')
    google.sent.push({ url, ...Object.fromEntries(body) })
    if (url.endsWith('/device/code')) return Response.json({ device_code: 'dc', user_code: 'ABCD-EFGH', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 1 })
    if (url.endsWith('/revoke')) return Response.json({})
    const answer = google.answers.shift() ?? { error: 'authorization_pending' }
    return Response.json(answer, { status: answer.error ? 428 : 200 })
  }
  const drive = createDriveDestination({ root, clientSecret: 'shh', command: [process.execPath, join(root, 'fake.cjs')], env: { DRIVE: join(root, 'drive') }, fetch, secondMs: 5 })
  t.after(async () => { drive.close(); await rm(root, { recursive: true, force: true }) })
  return { root, drive, google, config: join(root, 'state/retention/drive.conf') }
}
const granted = refresh => ({ access_token: 'at', token_type: 'Bearer', refresh_token: refresh, expires_in: 3600 })

test('device flow: a code is shown, the token is stored 0600, copies round trip', async t => {
  const { drive, google, config } = await fixture(t)
  assert.deepEqual(await drive.state(), { ready: false, reason: 'not_configured' })
  const shown = await drive.configure()
  assert.equal(shown.reason, 'sign_in_pending')
  assert.equal(shown.signIn.userCode, 'ABCD-EFGH')
  assert.equal(google.sent[0].scope, 'https://www.googleapis.com/auth/drive.file')
  google.answers.push(granted('rt'))
  // The token is saved before the pending sign-in is cleared: wait for both.
  await until(async () => { const state = await drive.state(); return state.ready && !state.signIn })
  assert.deepEqual(await drive.state(), { ready: true })
  assert.equal((await stat(config)).mode & 0o777, 0o600)
  assert.match(await readFile(config, 'utf8'), /scope = drive\.file\ntoken = \{.*"refresh_token":"rt"/u)
  await drive.put('chat/a/x.part', Readable.from(['alpha']))
  await drive.rename('chat/a/x.part', 'chat/a/x')
  let back = ''
  for await (const chunk of await drive.read('chat/a/x')) back += chunk
  assert.equal(back, 'alpha')
})

test('refused, offline and revoked sign-ins name the reason; a second sign-in keeps the working token', async t => {
  const { drive, google, config } = await fixture(t)
  google.down = true
  await assert.rejects(drive.configure(), { code: 'unreachable' })
  google.down = false
  google.answers.push({ error: 'access_denied' })
  await drive.configure()
  await until(async () => (await drive.state()).reason === 'sign_in_denied')
  google.answers.push(granted('rt'))
  await drive.configure()
  await until(async () => (await drive.state()).ready)
  assert.equal((await drive.configure()).ready, true)
  google.answers.push(granted('gone'))
  await until(async () => (await drive.state()).reason === 'auth_failed')
  assert.match(await readFile(config, 'utf8'), /gone/u)
  // A waiting sign-in does not run rclone on the old token.
  assert.equal((await drive.configure()).ready, true)
})

test('only leaving Drive in a saved policy revokes the token and removes it', async t => {
  const { root, drive, google, config } = await fixture(t)
  google.answers.push(granted('rt'))
  await drive.configure()
  await until(async () => (await drive.state()).ready)
  const handle = createRetentionApi({ root, retention: { kinds: ['chat'] }, destinations: { drive } })
  const server = createServer((request, response) => handle(request, response, new URL(request.url, 'http://local')))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const save = async (mode, destination) => assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/retention/policy`,
    { method: 'PUT', body: JSON.stringify({ version: 1, mode, destination, days: {} }) })).status, 200)
  const revoked = () => google.sent.filter(entry => entry.url.endsWith('/revoke')).map(entry => entry.token)
  await save('delete', null)
  await save('move', 'drive')
  await save('move', 'drive')
  assert.deepEqual(revoked(), [])
  await save('move', 'nas')
  assert.deepEqual(revoked(), ['rt'])
  await assert.rejects(stat(config), { code: 'ENOENT' })
})

test('a build without the client secret offers no Drive', async t => {
  const { root } = await fixture(t)
  assert.equal(readClientSecret(join(root, 'absent')), null)
  await writeFile(join(root, 'empty'), '')
  assert.equal(readClientSecret(join(root, 'empty')), null)
})
