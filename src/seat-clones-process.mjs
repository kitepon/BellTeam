import { createModuleProcess } from './module-process.mjs'
import { createSeatClonesParentChannel } from './seat-clones-ipc.mjs'
import { validateSeatClonesReady } from './seat-clones-protocol.mjs'
import { prepareModuleRelease } from './module-release.mjs'

// startValues(): AiControl's pause and the execution release, read at every child start. Ready probe: a memory read of an unused name.
export function createSeatClonesProcess({ root, onEffect, startValues, onState, onModuleChildExit, onModuleRestartLimit, exchangeMutex,
  prepareRelease = (versionId, options) => prepareModuleRelease('seat-clones', versionId, options), spawnProcess } = {}) {
  return createModuleProcess({ component: 'seat-clones', root, onState, onModuleChildExit, onModuleRestartLimit, exchangeMutex, spawnProcess,
    initializeParams: ({ generation, mode }) => ({ generation, mode, ...startValues() }),
    createChannel: (child, options) => createSeatClonesParentChannel(child, { ...options, onEffect }),
    validateReady: validateSeatClonesReady, prepareRelease, probeCandidate: channel => channel.request('resolveSession', { sessionName: 'ready-probe' }) })
}
