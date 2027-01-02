import { createDiagramViewCore } from './diagram-view/core.mjs'
import { createDiagramViewDispatcher } from './diagram-view-dispatcher.mjs'
import { createDiagramViewChildChannel } from './diagram-view-ipc.mjs'
import { verifyDiagramViewLocks } from './diagram-view-locks.mjs'

try {
  if (process.argv.length !== 3 || process.argv[2] !== 'builtin' && !/^[a-f0-9]{64}$/u.test(process.argv[2]))
    throw new Error('DIAGRAM_VIEW_ENTRY_INVALID')
  verifyDiagramViewLocks()
  // Unset: places and gone boxes live in memory only.
  const dispatcher = createDiagramViewDispatcher({ core: createDiagramViewCore({ stateDir: process.env.DIAGRAM_VIEW_STATE || null }) })
  createDiagramViewChildChannel({ dispatcher })
} catch {
  process.stderr.write('DIAGRAM_VIEW_START_FAILED\n')
  process.exitCode = 1
  if (process.connected) process.disconnect()
}
