import { createModuleProcess } from './module-process.mjs'
import { createDiagramViewParentChannel } from './diagram-view-ipc.mjs'
import { validateDiagramViewReady } from './diagram-view-protocol.mjs'
import { prepareModuleRelease } from './module-release.mjs'

// No ready probe of its own: every root call needs a chart, and the ready handshake already proves the child serves.
export function createDiagramViewProcess({ root, onEffect, onState, onModuleChildExit, onModuleRestartLimit, exchangeMutex,
  prepareRelease = (versionId, options) => prepareModuleRelease('diagram-view', versionId, options), spawnProcess } = {}) {
  return createModuleProcess({ component: 'diagram-view', root, onState, onModuleChildExit, onModuleRestartLimit, exchangeMutex, spawnProcess,
    createChannel: (child, options) => createDiagramViewParentChannel(child, { ...options, onEffect }),
    validateReady: validateDiagramViewReady, prepareRelease, probeCandidate: async () => {} })
}
