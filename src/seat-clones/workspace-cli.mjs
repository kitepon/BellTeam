// Run as the seat user by the Body (seat-clones-parent.mjs): one workspace operation, JSON on stdin and stdout.
import { text } from 'node:stream/consumers'
import { capture, cleanup, createWorkspace, remove } from './workspace.mjs'

const [op, cloneDir] = process.argv.slice(2)
const input = JSON.parse(await text(process.stdin) || '{}')
const run = {
  createWorkspace: () => createWorkspace(cloneDir, input.taskText),
  capture: () => capture(cloneDir),
  cleanup: () => cleanup(cloneDir, input.options),
  remove: () => remove(cloneDir),
}[op]
if (!run) throw new Error('CLONE_WORKSPACE_OPERATION_INVALID')
process.stdout.write(JSON.stringify(await run() ?? null))
