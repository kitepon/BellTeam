// The neighbors of createCloneManager, as effects of the Body (seat-clones README §3). The child is the server uid and cannot
// write a Bot project, so the workspace runs in the Body as the seat user.
import { hasArtifacts, META, retained } from './workspace.mjs'

export function createChildPorts(effect) {
  return {
    members: { bot: botId => effect('member.bot', { botId }), cancelClone: input => effect('member.cancelClone', input) },
    observe: { activeCounts: published => effect('observe.activeCounts', published) },
    lattice: { taskStates: input => effect('lattice.taskStates', input), taskNote: input => effect('lattice.taskNote', input),
      taskStart: input => effect('lattice.taskStart', input), taskRelease: input => effect('lattice.taskRelease', input) },
    execution: {
      runClone: input => effect('execution.runClone', { input }),
      sendClone: (sessionName, message, options) => effect('execution.sendClone', { sessionName, message, options }),
      cloneStatus: target => effect('execution.cloneStatus', { target }),
      stopClone: (target, options) => effect('execution.stopClone', { target, options }),
    },
    conversation: {
      recordCloneTurn: (botId, input) => effect('conversation.recordCloneTurn', { botId, input }),
      releaseCloneDeliveries: (botId, cloneId) => effect('conversation.releaseCloneDeliveries', { botId, cloneId }),
    },
    workspace: {
      META, hasArtifacts, retained,
      createWorkspace: (cloneDir, taskText) => effect('workspace.createWorkspace', { cloneDir, taskText }),
      capture: cloneDir => effect('workspace.capture', { cloneDir }),
      integrate: (cloneDir, options) => effect('workspace.integrate', { cloneDir, options }),
      cleanup: (cloneDir, options) => effect('workspace.cleanup', { cloneDir, options }),
      captureReadOnly: cloneDir => effect('workspace.captureReadOnly', { cloneDir }),
      recycle: (cloneDir, options) => effect('workspace.recycle', { cloneDir, options }),
      remove: cloneDir => effect('workspace.remove', { cloneDir }),
    },
  }
}
