// The one way members hands a project to runtime: folder operations and the rendered body (never a profile) over runtime's contracted port.
// `call(method, params)` is the effect call in the members child and seatRuntime.membersProject in the body.
import { join } from 'node:path'

const failure = code => Object.assign(new Error(code), { code, outcome: 'not_accepted', status: 503 })

export function createProjectPort({ botsRoot, call }) {
  // Antigravity truncates one rule file at 24,000 B: runtime cuts the composed project body (job-titles.md).
  const split = profile => profile.harness === 'antigravity' ? { split: 'antigravity' } : {}
  function projectId(project) {
    const id = project.slice(project.lastIndexOf('/') + 1)
    if (project !== join(botsRoot, id)) throw failure('MEMBERS_PROJECT_INVALID')
    return id
  }
  return {
    ensureRoot: () => call('project.ensureRoot', {}),
    claim: project => call('project.claim', { botId: projectId(project) }),
    initialize: project => call('project.initialize', { botId: projectId(project) }),
    remove: project => call('project.remove', { botId: projectId(project) }),
    readPreviousSession: profile => call('project.readPreviousSession', { botId: profile.id }),
    writeInstructions: (profile, body) => call('project.writeInstructions', { botId: profile.id, body, ...split(profile) }),
    prepareStartupContext: (profile, previousSession, body) => call('project.prepareStartupContext', { botId: profile.id, previousSession, body, ...split(profile) }),
    appendInstructions: (profile, text) => call('project.appendInstructions', { botId: profile.id, text }),
  }
}
