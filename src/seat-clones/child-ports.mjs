// The neighbors of createCloneManager, as effects of the Body (seat-clones README §3). The child is the server uid and cannot
// write a Bot project, so the workspace runs in the Body as the seat user.
import { hasArtifacts, META } from './workspace.mjs'

export function createChildPorts(effect) {
  return {
    members: { bot: botId => effect('member.bot', { botId }), cancelClone: input => effect('member.cancelClone', input) },
    observe: { activeCounts: published => effect('observe.activeCounts', published) },
    lattice: { taskStates: input => effect('lattice.taskStates', input) },
    execution: {
      runClone: input => effect('execution.runClone', { input }),
      sendClone: (sessionName, message, options) => effect('execution.sendClone', { sessionName, message, options }),
      cloneStatus: target => effect('execution.cloneStatus', { target }),
      stopClone: (target, options) => effect('execution.stopClone', { target, options }),
      mainState: botId => effect('execution.mainState', { botId }),
    },
    conversation: {
      recordCloneTurn: (botId, input) => effect('conversation.recordCloneTurn', { botId, input }),
      releaseCloneDeliveries: (botId, cloneId) => effect('conversation.releaseCloneDeliveries', { botId, cloneId }),
      deliverFoldHandoff: (botId, handoff) => effect('conversation.deliverFoldHandoff', { botId, handoff }),
    },
    workspace: {
      META, hasArtifacts,
      createWorkspace: (cloneDir, taskText) => effect('workspace.createWorkspace', { cloneDir, taskText }),
      capture: cloneDir => effect('workspace.capture', { cloneDir }),
      cleanup: (cloneDir, options) => effect('workspace.cleanup', { cloneDir, options }),
      remove: cloneDir => effect('workspace.remove', { cloneDir }),
    },
  }
}
