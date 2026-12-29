// docs/architecture/modules/runtime/data-retention.md "Destinations": rclone, run as the server user. Secrets reach it on stdin
// or through a 0600 config, never on a command line.
import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'

export const fail = code => Object.assign(new Error(code), { code })

// rclone's messages for the states the screens have words for; anything else is "unreachable" when no connection was made.
const reasonOf = stderr => /logon|password|authentication|LOGON_FAILURE|ACCOUNT_|invalid_grant|invalid_client|unauthorized/iu.test(stderr) ? 'auth_failed'
  : /share name cannot be found|network name|BAD_NETWORK_NAME/iu.test(stderr) ? 'share_not_found'
    : /disk is full|not enough space|no space|DISK_FULL|storageQuotaExceeded|storage quota/iu.test(stderr) ? 'destination_full'
      : /access(?: is)? denied|permission denied|ACCESS_DENIED|read.only|insufficient(?:File)?Permissions/iu.test(stderr) ? 'write_refused'
        : /dial |i\/o timeout|no such host|refused|unreachable|reset by peer|couldn't connect/iu.test(stderr) ? 'unreachable' : 'failed'

export function createRclone({ directory, command = ['rclone'], env = {} }) {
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

  // The byte paths of the destination port; target is a full remote path.
  async function put(config, target, readable) {
    const { child, done } = start(config, ['rcat', target])
    child.stdout.resume()
    readable.once('error', () => child.kill('SIGTERM'))
    readable.pipe(child.stdin)
    try { await done } finally { readable.unpipe(child.stdin) }
  }

  function read(config, target) {
    const { child, done } = start(config, ['cat', target])
    const out = new PassThrough()
    child.stdout.pipe(out, { end: false })
    child.stdin.end()
    done.then(() => out.end(), error => out.destroy(error))
    out.once('close', () => { if (child.exitCode === null) child.kill('SIGTERM') })
    return out
  }

  return { output, put, read }
}
