// Run as the seat user by the Body (seat-clones-parent.mjs): one workspace operation, JSON on stdin and stdout.
import { text } from 'node:stream/consumers'
import { capture, captureReadOnly, cleanup, createWorkspace, integrate, recycle, remove } from './workspace.mjs'

const [op, cloneDir] = process.argv.slice(2)
const input = JSON.parse(await text(process.stdin) || '{}')
const run = {
  createWorkspace: () => createWorkspace(cloneDir, input.taskText),
  capture: () => capture(cloneDir),
  integrate: () => integrate(cloneDir, input.options),
  cleanup: () => cleanup(cloneDir, input.options),
  captureReadOnly: () => captureReadOnly(cloneDir),
  recycle: () => recycle(cloneDir, input.options),
  remove: () => remove(cloneDir),
}[op]
if (!run) throw new Error('CLONE_WORKSPACE_OPERATION_INVALID')
// A failure is answered on stdout: the seat process runner drops stderr, and the reason must reach the Body log.
let answer
try { answer = { ok: true, value: await run() ?? null } }
catch (error) {
  answer = { ok: false, code: typeof error.code === 'string' ? error.code : 'CLONE_WORKSPACE_FAILED', message: String(error.stderr || error.message).slice(0, 2000) }
}
process.stdout.write(JSON.stringify(answer))
