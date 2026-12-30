// docs/architecture/modules/runtime/data-retention.md "Destinations": Google Drive through rclone, signed in with Google's
// device flow (https://developers.google.com/identity/protocols/oauth2/limited-input-device). Scope drive.file: only files BellTeam made.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename as renameFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRclone, fail } from './rclone.mjs'

// The "TVs and Limited Input devices" client of the bellteam-drive-cache project. Google does not treat the secret of an
// installed app as confidential; it is still kept out of git and put into the image by its build.
export const CLIENT_ID = '1064054022734-ufhk1pajea9u8bsvsmj4v1b133st6h1t.apps.googleusercontent.com'
export const CLIENT_SECRET_PATH = '/usr/local/share/bellteam/google-drive-client-secret'
const SCOPE = 'https://www.googleapis.com/auth/drive.file'
const FOLDER = 'BellTeam Archive'

export function readClientSecret(path = CLIENT_SECRET_PATH) {
  try { return readFileSync(path, 'utf8').trim() || null }
  // EACCES: not the server user (a seat running the tests); Drive is not offered there.
  catch (error) { if (error.code === 'ENOENT' || error.code === 'EACCES') return null; throw error }
}

export function createDriveDestination({ root, clientSecret, command, env, fetch = globalThis.fetch, secondMs = 1000, report = message => process.stderr.write(`${message}\n`) }) {
  const directory = join(root, 'state/retention')
  const configPath = join(directory, 'drive.conf')
  const rclone = createRclone({ directory, command, env })
  const target = path => `drive:${FOLDER}/${path}`
  // A sign-in lives only in memory: a restart drops the waiting code.
  let pending = null, failure = null, generation = 0

  const post = async (url, body) => {
    const response = await fetch(url, { method: 'POST', body: new URLSearchParams(body), signal: AbortSignal.timeout(20_000) })
    return { ok: response.ok, body: await response.json().catch(() => ({})) }
  }
  const config = () => readFile(configPath, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error })

  async function save(token) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = `${configPath}.${randomUUID()}.tmp`
    const stored = { access_token: token.access_token, token_type: token.token_type, refresh_token: token.refresh_token,
      expiry: new Date(Date.now() + token.expires_in * 1000).toISOString() }
    try {
      await writeFile(temporary, ['[drive]', 'type = drive', `client_id = ${CLIENT_ID}`, `client_secret = ${clientSecret}`, 'scope = drive.file', `token = ${JSON.stringify(stored)}`, ''].join('\n'), { mode: 0o600 })
      await renameFile(temporary, configPath)
    } finally { await rm(temporary, { force: true }) }
  }

  async function wait(mine, deviceCode, interval, expiresAt) {
    const end = reason => { if (mine === generation) { pending = null; failure = reason } }
    while (mine === generation) {
      await new Promise(resolve => setTimeout(resolve, interval * secondMs).unref())
      if (mine !== generation) return
      if (Date.now() >= expiresAt) return end('sign_in_expired')
      let answer
      try {
        answer = await post('https://oauth2.googleapis.com/token',
          { client_id: CLIENT_ID, client_secret: clientSecret, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' })
      } catch { continue } // no connection: the code stays good until it expires
      if (mine !== generation) return
      const { error } = answer.body
      if (answer.ok && answer.body.refresh_token) { await save(answer.body); return end(null) }
      if (error === 'slow_down') interval += 5
      else if (error !== 'authorization_pending') return end(error === 'access_denied' ? 'sign_in_denied' : error === 'expired_token' ? 'sign_in_expired' : 'failed')
    }
  }

  async function state() {
    const signIn = pending ? { signIn: pending } : {}
    if (!await config()) return { ready: false, reason: pending ? 'sign_in_pending' : failure ?? 'not_configured', ...signIn }
    // While a new sign-in waits, rclone is not asked: refreshing the old token would rewrite the config over the new one.
    if (pending) return { ready: true, ...signIn }
    try {
      await rclone.output(configPath, ['lsf', 'drive:', '--max-depth', '1'])
      return { ready: true, ...signIn }
    } catch (error) { return { ready: false, reason: error.code, ...signIn } }
  }

  // Starts a sign-in; a token that already works stays until the new one succeeds.
  async function configure() {
    let answer
    try { answer = await post('https://oauth2.googleapis.com/device/code', { client_id: CLIENT_ID, scope: SCOPE }) }
    catch { throw fail('unreachable') }
    const { device_code: deviceCode, user_code: userCode, verification_url: verificationUrl, expires_in: expiresIn, interval = 5 } = answer.body
    if (!answer.ok || !deviceCode) throw fail('failed')
    const expiresAt = Date.now() + expiresIn * 1000
    const mine = ++generation
    failure = null
    pending = { userCode, verificationUrl, expiresAt: new Date(expiresAt).toISOString() }
    wait(mine, deviceCode, interval, expiresAt).catch(error => {
      report(`RETENTION_DRIVE_SIGN_IN_FAILED ${error.code ?? error.message}`)
      if (mine === generation) { pending = null; failure = 'failed' }
    })
    return state()
  }

  function close() { generation += 1; pending = null }

  // The Owner stopped using Drive: the grant is revoked and the token removed. Files already there stay.
  async function disconnect() {
    close()
    failure = null
    const token = /^token = (.+)$/mu.exec(await config() ?? '')?.[1]
    if (!token) return
    try {
      const { ok } = await post('https://oauth2.googleapis.com/revoke', { token: JSON.parse(token).refresh_token })
      if (!ok) report('RETENTION_DRIVE_REVOKE_REFUSED')
    } catch (error) { report(`RETENTION_DRIVE_REVOKE_FAILED ${error.code ?? error.message}`) }
    await rm(configPath, { force: true })
  }

  return {
    state, configure, disconnect, close,
    put: (path, readable) => rclone.put(configPath, target(path), readable),
    read: async path => rclone.read(configPath, target(path)),
    rename: async (from, to) => { await rclone.output(configPath, ['moveto', target(from), target(to)]) },
  }
}
