// container-update-bundled.md "Throughline run by the server": every Throughline process the server starts is the server's own
// binary, never a name looked up on a Bot's PATH.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { runtimeEnvironment } from './runtime-home.mjs'
import { captureRuntime } from './runtime-selection.mjs'
import { createSeatProcessRunner } from './seat-process.mjs'

const execFileAsync = promisify(execFile)

// Resolved for each call, so a runtime update applies to the next one. An established selection that cannot be read throws.
export async function throughlineBinary({ capture = captureRuntime } = {}) {
  return (await capture()).components['runtime-throughline'].bin.throughline
}

// execFile ignores an input option; explicitly close stdin and collect close even on abort.
export async function runObserverCommand(command, args, options) {
  const task = execFileAsync(command, args, options)
  const child = task.child
  const closed = new Promise(resolve => child.once('close', resolve))
  let inputError, size = 0, overflow = false
  const capture = chunk => {
    size += Buffer.byteLength(chunk)
    if (size > options.maxBuffer) { overflow = true; child.kill('SIGTERM') }
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  child.stdin.on('error', error => { inputError = error })
  child.stdin.end(options.input)
  try {
    const result = await task
    if (inputError || overflow) throw new Error('THROUGHLINE_OBSERVER_CHECK_INVALID')
    return result
  } finally { await closed }
}

// -> run(args, { input?, signal?, maxBuffer?, acceptNonzero? }) -> { stdout, stderr, code, signal }
// seatCommands: the seat user, anchored at the installation root with environment 'base'; otherwise this process's own user.
// A non-zero exit or a signal throws unless acceptNonzero; stdin is closed in both modes. No env option.
export function createThroughlineRunner({ root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam', seatCommands = false, capture = captureRuntime,
  seatRunner = createSeatProcessRunner, standalone = runObserverCommand } = {}) {
  return async (args, { acceptNonzero = false, maxBuffer = 16 * 1024 * 1024, ...options } = {}) => {
    const binary = await throughlineBinary({ capture })
    if (seatCommands) return { code: 0, signal: null, ...await seatRunner(root, { environment: 'base' })(binary, args, { ...options, maxBuffer, acceptNonzero }) }
    try {
      return { code: 0, signal: null, ...await standalone(binary, args, { ...options, maxBuffer, env: runtimeEnvironment() }) }
    } catch (error) {
      if (!acceptNonzero || !(typeof error?.code === 'number' || error?.signal && !error.code)) throw error
      return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? null, signal: error.signal ?? null }
    }
  }
}
