import { createCloneManager } from './seat-clones/manager.mjs'
import { createChildPorts } from './seat-clones/child-ports.mjs'
import { createSeatClonesDispatcher } from './seat-clones-dispatcher.mjs'
import { createSeatClonesChildChannel } from './seat-clones-ipc.mjs'
import { verifyModuleLocks } from './module-locks.mjs'

try {
  if (process.argv.length !== 3 || process.argv[2] !== 'builtin' && !/^[a-f0-9]{64}$/u.test(process.argv[2])
    || !process.env.SEAT_CLONES_STATE?.startsWith('/')) throw new Error('SEAT_CLONES_ENTRY_INVALID')
  verifyModuleLocks('seat-clones')
  const log = (...args) => process.stderr.write(`${JSON.stringify({ code: 'SEAT_CLONES', detail: args.map(value => value?.code ?? value?.message ?? String(value)) })}\n`)
  const dispatcher = createSeatClonesDispatcher({ createManager: ({ paused, release, effect }) =>
    createCloneManager({ stateFile: `${process.env.SEAT_CLONES_STATE}/state.json`, paused, release, log, ...createChildPorts(effect) }) })
  createSeatClonesChildChannel({ dispatcher })
} catch {
  process.stderr.write('SEAT_CLONES_START_FAILED\n')
  process.exitCode = 1
  if (process.connected) process.disconnect()
}
