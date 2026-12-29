import { checkObserverProjects, observerCheckRequests, validateObserverCheckResult } from '../observer-check.mjs'
import { readObserverTurns } from '../self-turns.mjs'
import { normalizeConversationObserverResult, validateConversationEffect, validateConversationEffectResult } from './effects.mjs'
import { observerProjectScope } from './observer.mjs'

const invalid = () => { throw Object.assign(new Error('CONVERSATION_OBSERVER_SOURCE_CHANGED'), { code: 'CONVERSATION_OBSERVER_SOURCE_CHANGED' }) }

// snapshot/current read the parent's same operation; neither raw paths nor CLI options come from the child.
export function createConversationObserverParentEffects({ snapshot, current, check = checkObserverProjects, read = readObserverTurns }) {
  const polls = new WeakMap()
  return async (method, params, context) => {
    const { generation, operationId, actor, continuation } = context
    validateConversationEffect(method, params, { generation, operationId, actor, continuation })
    if (context.rootMethod !== 'observation.poll' || context.actor?.kind !== 'observer') invalid()
    if (method === 'runtime.observer.snapshot') {
      if (polls.has(context)) invalid()
      const bots = await snapshot(context)
      observerCheckRequests(bots.map(bot => ({ id: bot.id, projectPath: bot.project, after: null })))
      const captures = new Map(bots.map(bot => [bot.id, { project: bot.project, scope: observerProjectScope(bot.project) }]))
      polls.set(context, captures)
      const result = { projects: [...captures].map(([botId, entry]) => ({ botId, scope: entry.scope, projectBytes: Buffer.byteLength(JSON.stringify(entry.project), 'utf8') })) }
      validateConversationEffectResult(method, result, params)
      return result
    }
    const captures = polls.get(context)
    if (!captures) invalid()
    // Members projection returns a fresh clone per read, so bind by id + project value, never object identity.
    // A Bot deleted or moved mid-poll is an ordinary race, not a source mismatch (BugHub 9d0288c9): name it so SelfTurns only logs it.
    const raced = code => { throw Object.assign(new Error(code), { code }) }
    const match = (bot, id, scope) => {
      const entry = captures.get(id)
      if (!entry || entry.scope !== scope) invalid()
      if (!bot) raced('BOT_NOT_FOUND')
      if (bot.id !== id) invalid()
      if (bot.project !== entry.project) raced('OBSERVER_PROJECT_CHANGED')
      return entry
    }
    const bound = async (id, scope) => match(captures.get(id)?.scope === scope ? await current(id, context) : null, id, scope)
    // check covers many Bots: one fresh roster read for all of them, not one read per Bot (2N^2 stat every 5s).
    const roster = async () => new Map((await snapshot(context)).map(bot => [bot.id, bot]))
    if (method === 'runtime.observer.check') {
      const before = await roster()
      const projects = params.projects.map(item => ({ id: item.id, projectPath: match(before.get(item.id), item.id, item.scope).project, after: item.after }))
      const requests = observerCheckRequests(projects)
      if (requests.length !== 1 || requests[0].projects.length !== projects.length) invalid()
      const result = await check(requests[0], context)
      const after = await roster()
      for (const item of params.projects) match(after.get(item.id), item.id, item.scope)
      validateObserverCheckResult(result, requests[0])
      return result
    }
    if (method === 'runtime.observer.read') {
      const { botId, scope, ...cursor } = params, entry = await bound(botId, scope)
      const result = normalizeConversationObserverResult(await read({ project: entry.project, ...cursor }, context))
      await bound(botId, scope)
      return result
    }
    invalid()
  }
}
