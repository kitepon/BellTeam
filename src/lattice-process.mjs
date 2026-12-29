import { createModuleProcess } from './module-process.mjs'
import { createLatticeParentChannel } from './lattice-ipc.mjs'
import { validateLatticeReady, latticeRunReads, LATTICE_READ_METHODS } from './lattice-protocol.mjs'
import { prepareModuleRelease } from './module-release.mjs'
import { MODULE_HOLD_MS } from './module-child-restart.mjs'

// Ready probe: a refresh of a chart id nobody uses answers without spawning the Lattice CLI, so a slow chart cannot fail an exchange.
const PROBE = { projectIds: ['bellteam-ready-probe'] }
const READS = new Set(LATTICE_READ_METHODS)
const readOnly = (method, params) => READS.has(method) || method === 'run' && latticeRunReads(params)

export function createLatticeProcess({ root, onEffect, onGeneration, onState, onModuleChildExit, onModuleRestartLimit, exchangeMutex,
  prepareRelease = (versionId, options) => prepareModuleRelease('lattice', versionId, options), spawnProcess } = {}) {
  // Reads and writes wait for the new child as long as memory/notifications do: 5 s refused chart reads during a 2026-12-10 exchange (d0a42588).
  return createModuleProcess({ component: 'lattice', readOnly,
    // The sweep has no caller and the next Body's tick redoes it: close does not wait for it (body-shutdown.md C).
    abandonOnClose: method => method === 'nudge', requestWaitMs: MODULE_HOLD_MS, root, onGeneration, onState, onModuleChildExit, onModuleRestartLimit, exchangeMutex, spawnProcess,
    createChannel: (child, options) => createLatticeParentChannel(child, { ...options, onEffect }),
    validateReady: validateLatticeReady, prepareRelease, probeCandidate: channel => channel.request('refresh', PROBE) })
}
