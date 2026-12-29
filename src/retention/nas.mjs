// docs/architecture/modules/runtime/data-retention.md "Destinations": an SMB share through rclone, run as the server user.
// The password goes to rclone on stdin to be obscured, then only into the 0600 config; it is never on a command line, returned or logged.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename as renameFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { writeAtomic } from '../json-file.mjs'

export const MARKER = 'bellteam-archive.json'
const SETUP_DEADLINE_MS = 60_000
const fail = code => Object.assign(new Error(code), { code })

// rclone's messages for the states the screens have words for; anything else is "unreachable" when no connection was made.
const reasonOf = stderr => /logon|password|authentication|LOGON_FAILURE|ACCOUNT_/iu.test(stderr) ? 'auth_failed'
  : /share name cannot be found|network name|BAD_NETWORK_NAME/iu.test(stderr) ? 'share_not_found'
    : /disk is full|not enough space|no space|DISK_FULL/iu.test(stderr) ? 'destination_full'
      : /access(?: is)? denied|permission denied|ACCESS_DENIED|read.only/iu.test(stderr) ? 'write_refused'
        : /dial |i\/o timeout|no such host|refused|unreachable|reset by peer|couldn't connect/iu.test(stderr) ? 'unreachable' : 'failed'

const invalid = () => fail('RETENTION_DESTINATION_INVALID')
const text = (value, pattern) => { if (typeof value !== 'string' || !pattern.test(value)) throw invalid(); return value }
const SHARE = /^(?!\.\.?$)[^\p{Cc}/\\:*?"<>|]{1,80}$/u
function parse({ kind, server, port = 445, share, folder, user, password }) {
  if (kind !== 'nas' || !Number.isInteger(port) || port < 1 || port > 65535 || typeof folder !== 'string') throw invalid()
  return { server: text(server, /^[A-Za-z0-9._-]{1,253}$/u), port, share: text(share, SHARE),
    folder: folder.split('/').filter(Boolean).map(part => text(part, SHARE)).join('/'),
    user: text(user, /^[^\p{Cc}]{1,104}$/u), password: text(password, /^[^\p{Cc}]{1,256}$/u) }
}

export function createNasDestination({ root, command = ['rclone'], env = {}, deadlineMs = SETUP_DEADLINE_MS }) {
  const directory = join(root, 'state/retention')
  const configPath = join(directory, 'rclone.conf'), settingsPath = join(directory, 'nas.json')
  const saved = async () => { try { return JSON.parse(await readFile(settingsPath, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return null; throw error } }
  const target = (settings, path) => `nas:${[settings.share, settings.folder, path].filter(Boolean).join('/')}`

  function start(config, args, signal) {
    const [binary, ...first] = command
    const child = spawn(binary, [...first, '--config', config, '--retries', '1', '--low-level-retries', '2', '--contimeout', '15s', '--timeout', '60s', '--ask-password=false', ...args],
      { env: { PATH: process.env.PATH, HOME: directory, ...env }, stdio: ['pipe', 'pipe', 'pipe'], signal })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
    child.stdin.on('error', () => {}) // the exit code reports it
    const done = new Promise((resolve, reject) => {
      child.once('error', error => reject(fail(error.name === 'AbortError' ? 'unreachable' : 'failed')))
      child.once('close', code => code === 0 ? resolve() : reject(fail(reasonOf(stderr))))
    })
    done.catch(() => {})
    return { child, done }
  }
  async function output(config, args, { input, signal } = {}) {
    const { child, done } = start(config, args, signal)
    const chunks = []
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.stdin.end(input)
    await done
    return Buffer.concat(chunks).toString()
  }
  // The id in the marker tells this archive from any other share that answers at the same address.
  async function marker(config, settings, signal) {
    try {
      const value = JSON.parse(await output(config, ['cat', target(settings, MARKER)], { signal }))
      return typeof value?.id === 'string' ? value.id : null
    } catch (error) {
      if (error.code === 'failed' || error instanceof SyntaxError) return null // no such file
      throw error
    }
  }

  async function state() {
    const settings = await saved()
    if (!settings) return { ready: false, reason: 'not_configured' }
    const { id, ...shown } = settings
    try { return await marker(configPath, settings) === id ? { ready: true, ...shown } : { ready: false, reason: 'marker_missing', ...shown } }
    catch (error) { return { ready: false, reason: error.code, ...shown } }
  }

  async function put(path, readable) {
    const { child, done } = start(configPath, ['rcat', target(await saved(), path)])
    child.stdout.resume()
    readable.once('error', () => child.kill('SIGTERM'))
    readable.pipe(child.stdin)
    try { await done } finally { readable.unpipe(child.stdin) }
  }

  async function read(path) {
    const { child, done } = start(configPath, ['cat', target(await saved(), path)])
    const out = new PassThrough()
    child.stdout.pipe(out, { end: false })
    child.stdin.end()
    done.then(() => out.end(), error => out.destroy(error))
    out.once('close', () => { if (child.exitCode === null) child.kill('SIGTERM') })
    return out
  }

  async function rename(from, to) {
    const settings = await saved()
    await output(configPath, ['moveto', target(settings, from), target(settings, to)])
  }

  // A setup that fails leaves the previous setting as it was.
  async function configure(input) {
    const { password, ...settings } = parse(input)
    const signal = AbortSignal.timeout(deadlineMs)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const temporary = `${configPath}.${randomUUID()}.tmp`
    try {
      const obscured = (await output(temporary, ['obscure', '-'], { input: password, signal })).trim()
      await writeFile(temporary, ['[nas]', 'type = smb', `host = ${settings.server}`, `port = ${settings.port}`, `user = ${settings.user}`, `pass = ${obscured}`, ''].join('\n'), { mode: 0o600 })
      await output(temporary, ['lsf', `nas:${settings.share}`, '--max-depth', '1'], { signal }) // sign-in and share
      let id = await marker(temporary, settings, signal)
      if (!id) {
        id = randomUUID()
        await output(temporary, ['rcat', target(settings, MARKER)], { input: JSON.stringify({ id }), signal })
        if (await marker(temporary, settings, signal) !== id) throw fail('write_refused')
      }
      await renameFile(temporary, configPath)
      await writeAtomic(settingsPath, { ...settings, id })
      return { ready: true, ...settings }
    } catch (error) {
      throw signal.aborted ? fail('unreachable') : error
    } finally { await rm(temporary, { force: true }) }
  }

  return { state, put, read, rename, configure }
}
