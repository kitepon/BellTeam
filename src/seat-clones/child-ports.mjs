// The neighbors of createCloneManager, as effects of the Body (seat-clones README §3). The child is the server uid and cannot
// write a Bot project, so the workspace runs in the Body as the seat user.
import { hasArtifacts, keepsFolder, looseFiles, META, retained } from './workspace.mjs'

export function createChildPorts(effect) {
  return {
    members: { bot: botId => effect('member.bot', { botId }), cancelClone: input => effect('member.cancelClone', input) },
    observe: { activeCounts: published => effect('observe.activeCounts', published) },
    lattice: { taskStates: input => effect('lattice.taskStates', input), taskNote: input => effect('lattice.taskNote', input),
      taskStart: input => effect('lattice.taskStart', input), taskRelease: input => effect('lattice.taskRelease', input),
      taskCreateAdhoc: input => effect('lattice.taskCreateAdhoc', input), taskArchiveAdhoc: input => effect('lattice.taskArchiveAdhoc', input) },
    execution: {
      runClone: input => effect('execution.runClone', { input }),
      sendClone: (sessionName, message, options) => effect('execution.sendClone', { sessionName, message, options }),
      cloneStatus: target => effect('execution.cloneStatus', { target }),
      stopClone: (target, options) => effect('execution.stopClone', { target, options }),
    },
    conversation: {
      recordCloneTurn: (botId, input) => effect('conversation.recordCloneTurn', { botId, input }),
      releaseCloneDeliveries: (botId, cloneId) => effect('conversation.releaseCloneDeliveries', { botId, cloneId }),
      deliverCloneReport: input => effect('conversation.deliverCloneReport', input),
      returnOffloadedDm: input => effect('conversation.returnOffloadedDm', input),
    },
    workspace: {
      META, hasArtifacts, retained, keepsFolder, looseFiles,
      // `at` (botId, terminalId, projectRoot) only for a folder on a terminal.
      createWorkspace: (cloneDir, taskText, at) => effect('workspace.createWorkspace', { cloneDir, taskText, ...(at && { at }) }),
      capture: (cloneDir, at) => effect('workspace.capture', { cloneDir, ...(at && { at }) }),
      integrate: (cloneDir, options, at) => effect('workspace.integrate', { cloneDir, options, ...(at && { at }) }),
      cleanup: (cloneDir, options, at) => effect('workspace.cleanup', { cloneDir, options, ...(at && { at }) }),
      captureReadOnly: (cloneDir, at) => effect('workspace.captureReadOnly', { cloneDir, ...(at && { at }) }),
      recycle: (cloneDir, options, at) => effect('workspace.recycle', { cloneDir, options, ...(at && { at }) }),
      remove: (cloneDir, at) => effect('workspace.remove', { cloneDir, ...(at && { at }) }),
      reclaim: (cloneDir, at) => effect('workspace.reclaim', { cloneDir, ...(at && { at }) }),
      list: () => effect('workspace.list', {}),
      probe: ({ botId }) => effect('workspace.probe', { botId }),
    },
  }
}
