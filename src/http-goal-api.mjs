import { unsupportedSnapshot } from './bot-goals.mjs'
import { json, readJson } from './http-response.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'

const actions = new Set(['create', 'edit', 'pause', 'resume', 'clear'])
// Shipped apps drop the whole goal list on a kind they do not know, so a later kind goes only to a request naming it
// in ?kinds= (app-harness-list.md "Goals of a new kind"). The kind of a member is the Aiterm CLI name of its harness.
const shippedKinds = new Set(['codex-cli', 'claude-code', 'grok-cli'])
const memberKind = bot => HARNESS_TABLE[bot.harness]?.goal ? HARNESS_TABLE[bot.harness].aiterm.cli : null
const invalid = response => json(response, 400, { error: 'GOAL_INPUT_INVALID', message: 'ゴールの入力を確認してください。' })

// The injected service owns native binding, capabilities and readback. HTTP
// routes select registered Bots and preserve explicit Owner action provenance.
export function createGoalApi({ bots, goals, aiControl, notify, ownerActions = true }) {
  return async (request, response, url) => {
    const match = url.pathname.match(/^\/api\/bots\/([a-z0-9-]+)\/goal$/u)
    if (url.pathname !== '/api/goals' && !match) return false
    if (!['GET', 'POST'].includes(request.method) || url.pathname === '/api/goals' && request.method !== 'GET')
      return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    const bot = match ? bots.get(match[1]) : null
    if (match && !bot) return json(response, 404, { error: 'BOT_NOT_FOUND' })
    // Loopback seat ingress does not assert an explicit Owner UI action.
    if (request.method === 'POST' && !ownerActions)
      return json(response, 403, { error: 'GOAL_OWNER_ACTION_REQUIRED' })
    if (!goals) return json(response, 503, { error: 'GOALS_UNAVAILABLE', message: 'ゴールの状態を取得できません。' })
    const named = new Set(url.searchParams.getAll('kinds').flatMap(value => value.split(',')))
    const sendable = kind => !kind || shippedKinds.has(kind) || named.has(kind)
    // The goal's own kind too: a seat can still run the harness its member has just left.
    const shown = (member, snapshot) => sendable(snapshot.goal?.kind) ? snapshot : unsupportedSnapshot(member)
    if (request.method === 'GET' && match)
      return json(response, 200, { snapshot: sendable(memberKind(bot)) ? shown(bot, await goals.inspect(bot)) : unsupportedSnapshot(bot) })
    if (request.method === 'GET') {
      // A member of an unnamed kind is answered without asking its seat; the others keep their order.
      const members = [...bots.values()]
      const read = await goals.list(members.filter(member => sendable(memberKind(member))))
      let next = 0
      return json(response, 200, { goals: members.map(member => sendable(memberKind(member))
        ? shown(member, read[next++]) : unsupportedSnapshot(member)) })
    }
    if (!sendable(memberKind(bot)))
      return json(response, 503, { error: 'GOAL_UNAVAILABLE', message: 'このメンバーのゴールを現在操作できません。' })

    const input = await readJson(request)
    if (!input || Array.isArray(input) || typeof input !== 'object' || !actions.has(input.action)
      || Object.keys(input).some(key => !['action', 'binding', 'objective', 'tokenBudget'].includes(key))) return invalid(response)
    if (!input.binding || typeof input.binding !== 'object' || Array.isArray(input.binding)) return invalid(response)
    const editing = input.action === 'create' || input.action === 'edit'
    if (!editing && (Object.hasOwn(input, 'objective') || Object.hasOwn(input, 'tokenBudget'))) return invalid(response)
    if (Object.hasOwn(input, 'objective') && (typeof input.objective !== 'string' || !input.objective.trim() || [...input.objective].length > 4000)) return invalid(response)
    if (Object.hasOwn(input, 'tokenBudget') && (!Number.isSafeInteger(input.tokenBudget) || input.tokenBudget < 1)) return invalid(response)
    if (input.action === 'create' && !Object.hasOwn(input, 'objective')) return invalid(response)
    if (input.action === 'edit' && !Object.hasOwn(input, 'objective') && !Object.hasOwn(input, 'tokenBudget')) return invalid(response)
    if (['create', 'edit', 'resume'].includes(input.action)) aiControl?.assertEnabled()
    const result = await goals.mutate(bot, input, { origin: 'user' })
    notify({ type: 'goals', botId: bot.id })
    return json(response, result.outcome === 'confirmed' ? 200 : 202, { ...result, snapshot: shown(bot, result.snapshot) })
  }
}
