// execFile-compatible reader for seat commands. The privileged entry and seat
// wrapper own identity/environment and group cancellation, not this caller.
import { spawn } from 'node:child_process'
import runMachine from './seat-run.machine.json' with { type: 'json' }
import { timeOperation } from './loop-stall-log.mjs'
import { seatCommandSpec, validateSecretEnv } from './seat-command.mjs'
import { runtimeHome } from './runtime-home.mjs'

const failure = (code, properties = {}) => Object.assign(new Error(code), { code, ...properties })

// `spawn` is injectable only so a test can stand in for the privileged sudo entry; production always uses node's.
export function createSeatProcessRunner(project, { environment = 'configured', spawn: spawnProcess = spawn } = {}) {
  // Validate before a caller can supply input or start a process.
  seatCommandSpec('true', [], { project, environment })
  return (command, args = [], options = {}) => {
    if (Object.hasOwn(options, 'env')) throw failure('SEAT_DYNAMIC_ENV_UNWIRED')
    const { signal, onSpawn, input, maxBuffer = 16 * 1024 * 1024, acceptNonzero = false, secretEnv, discardOutput = false } = options
    // O2: the only way an environment enters. Validated before a process starts; the value goes on the stdin line, never into argv or a file.
    if (secretEnv !== undefined) validateSecretEnv(secretEnv)
    if (typeof acceptNonzero !== 'boolean') throw failure('SEAT_EXIT_MODE_INVALID')
    // A long-lived command (the terminal key holder) writes for as long as it runs: its output is never read, so it is neither kept nor counted against maxBuffer.
    if (typeof discardOutput !== 'boolean') throw failure('SEAT_DISCARD_INVALID')
    const spec = seatCommandSpec(command, args, { project, environment, secretEnv: secretEnv !== undefined })
    if (!Number.isSafeInteger(maxBuffer) || maxBuffer < 1) throw failure('SEAT_BUFFER_INVALID')
    if (input !== undefined && typeof input !== 'string' && !Buffer.isBuffer(input)) throw failure('SEAT_INPUT_INVALID')
    if (signal?.aborted) return Promise.reject(failure('ABORT_ERR', { name: 'AbortError', effect: 'not_started' }))
    return new Promise((resolve, reject) => {
      const child = timeOperation('seat.spawn', () => spawnProcess(spec.command, spec.args, { env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] }))
      onSpawn?.(child.pid) // the sudo entry's pid: the seat wrapper owns the group, so this is the liveness handle only
      const stdout = [], stderr = []
      let size = 0, stopped = null, spawnError = null, inputError = null, phase = runMachine.initial
      // A process outside the command's group (ssh ControlMaster) can keep a pipe open after the entry exits, so 'close'
      // never comes. A stopped run's output is discarded anyway; a run that was not stopped still reads to the end.
      const release = () => { for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.destroy() }
      const advance = event => {
        const next = runMachine.states[phase].on?.[event]?.target
        if (!next) return
        phase = next
        if (runMachine.states[next].entry?.some(action => action.type === 'release')) release()
      }
      const stop = error => {
        if (stopped) return
        stopped = error
        // sudo forwards this to the fixed wrapper, which starts escalation at
        // signal receipt. Do not report cancellation before its stdio closes.
        child.kill('SIGTERM')
        advance('STOP') // after an exit no further one will come
      }
      child.once('exit', () => advance('EXIT'))
      const abort = () => stop(failure('ABORT_ERR', { name: 'AbortError' }))
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      const capture = list => chunk => {
        if (discardOutput) return
        size += chunk.length
        if (size > maxBuffer) stop(failure('SEAT_BUFFER_EXCEEDED'))
        else if (!stopped) list.push(chunk)
      }
      child.stdout.on('data', capture(stdout))
      child.stderr.on('data', capture(stderr))
      child.once('error', error => { spawnError = failure('SEAT_PROCESS_START_FAILED', { cause: error }) })
      child.stdin.on('error', () => { inputError = failure('SEAT_INPUT_FAILED') })
      child.once('close', (exitCode, exitSignal) => {
        advance('CLOSE')
        signal?.removeEventListener('abort', abort)
        if (spawnError || stopped) return reject(spawnError ?? stopped)
        if (inputError) return reject(inputError)
        if (!acceptNonzero && (exitCode !== 0 || exitSignal)) return reject(failure('SEAT_PROCESS_FAILED', { exitCode, signal: exitSignal }))
        resolve({ stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(),
          ...(acceptNonzero ? { code: exitCode, signal: exitSignal } : {}) })
      })
      // Fixed-stdin consumers require EOF; no input means an empty stream.
      if (secretEnv !== undefined) child.stdin.write(JSON.stringify(secretEnv) + '\n')
      child.stdin.end(input)
    })
  }
}

// The user place (a451, runtime/user-cli-place.md): AI CLIs the user installs live in the container user's /home/bell/.local, one copy
// for every seat. The privileged entry does not look at `project`, and base mode builds the environment from it, so project = HOME
// yields the place itself: PATH first /home/bell/.local/bin, npm prefix /home/bell/.local. Same sudo rule, limits and cancel as a seat.
export const userPlace = (environment = process.env) => `${runtimeHome(environment)}/.local`
export const createUserPlaceRunner = (environment = process.env) => createSeatProcessRunner(runtimeHome(environment), { environment: 'base' })
