import { baseHarness } from './agent-launch-error.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'
// Native CLI state is authoritative. No goal file or continuation loop lives here.
const actions = ['inspect', 'create', 'edit', 'pause', 'resume', 'clear']
const statuses = new Set(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'])
const noCapabilities = () => Object.fromEntries(actions.map(action => [action, false]))
const fieldCapabilities = (capabilities, fields) => Object.fromEntries(['create', 'edit'].map(action => [action, {
  objective: capabilities[action] && (fields ? fields[action].objective : true),
  tokenBudget: capabilities[action] && (fields ? fields[action].token_budget : true),
  combined: capabilities[action] && (fields ? fields[action].objective && fields[action].token_budget && fields[action].combined !== false : true),
}]))
const failure = (code, status, message) => Object.assign(new Error(message), { code, status, publicMessage: message })
const failedMessage = 'ゴールの状態を取得できません。更新して確認してください。'
// The seat is not running now: a normal state, not a read failure. The next send resumes it.
const idleMessage = '休止中です。メッセージを送ると再開します。'
const unsupportedMessage = 'このメンバーではゴール機能をまだ利用できません。'
// Saved harnesses whose CLI has a goal; any other is unsupported whether or not its seat runs.
const goalHarnesses = new Set(Object.entries(HARNESS_TABLE).filter(([, row]) => row.goal).map(([id]) => id))
const inspectRead = Object.freeze({ timeoutMs: 15_000 })
const validLaunch = id => typeof id === 'string' && /^[0-9a-f]{32}$/u.test(id)
const validGoal = (goal, thread) => goal === null || goal && goal.threadId === thread
  && typeof goal.objective === 'string' && goal.objective.trim() && statuses.has(goal.status)
  && (goal.tokenBudget === null || Number.isSafeInteger(goal.tokenBudget) && goal.tokenBudget > 0)
  && Number.isSafeInteger(goal.tokensUsed) && goal.tokensUsed >= 0
  && ['timeUsedSeconds', 'createdAt', 'updatedAt'].every(key => Number.isFinite(goal[key]) && goal[key] >= 0)
const keysOnly = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key))
const natural = value => Number.isSafeInteger(value) && value >= 0
const claudeStatus = native => keysOnly(native, ['type', 'condition', 'met', 'sentinel', 'reason', 'iterations', 'durationMs', 'tokens'])
  && native.type === 'goal_status' && typeof native.condition === 'string' && native.condition.length > 0 && typeof native.met === 'boolean'
  && (!Object.hasOwn(native, 'sentinel') || typeof native.sentinel === 'boolean')
  && (!Object.hasOwn(native, 'reason') || typeof native.reason === 'string')
  && ['iterations', 'tokens'].every(key => !Object.hasOwn(native, key) || natural(native[key]))
  && (!Object.hasOwn(native, 'durationMs') || Number.isFinite(native.durationMs) && native.durationMs >= 0)
const grokPhases = ['Idle', 'Planning', 'Executing']
const grokCounters = ['elapsed_ms', 'total_worker_rounds', 'total_verify_rounds', 'token_baseline', 'tokens_used_high_water',
  'parent_tokens_spent', 'last_session_tokens_seen', 'evaluator_blocked_streak', 'classifier_runs_attempted',
  'rounds_since_verify', 'classifier_stall_count', 'consecutive_not_achieved', 'last_strategist_fired_at', 'strategist_cap_bonus']
const grokSnapshot = native => keysOnly(native, ['goal_id', 'objective', 'status', 'phase', 'token_budget', 'created_at',
  'current_subagent_id', 'current_subagent_role', 'history', 'verifier_id', ...grokCounters])
  && typeof native.goal_id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(native.goal_id)
  && typeof native.objective === 'string' && native.objective.length > 0
  && typeof native.status === 'string' && native.status.length > 0 && grokPhases.includes(native.phase)
  && Number.isSafeInteger(native.token_budget) && native.token_budget > 0
  && typeof native.created_at === 'string' && Number.isFinite(Date.parse(native.created_at))
  && ['current_subagent_id', 'current_subagent_role'].every(key => native[key] === null || typeof native[key] === 'string')
  && typeof native.verifier_id === 'string' && native.verifier_id.length > 0
  && grokCounters.every(key => natural(native[key]))
  && Array.isArray(native.history) && native.history.every(row => keysOnly(row, ['timestamp', 'event', 'detail'])
    && typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) && typeof row.event === 'string'
    && (!Object.hasOwn(row, 'detail') || typeof row.detail === 'string'))
// The persisted phase and accounting are not the current worker observation.
const grokDisplay = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
const grokElapsed = value => typeof value === 'string' && value.length <= 64
  && /^(?:\d+s|\d+m[0-5]\ds|\d+h[0-5]\dm)$/u.test(value)
const grokCurrent = current => (
  keysOnly(current, ['source', 'status', 'phase', 'tokens_used', 'elapsed_display'])
    && current.source === '/goal status' && ['Active', 'UserPaused'].includes(current.status) && grokPhases.includes(current.phase)
    && Number.isSafeInteger(current.tokens_used)
  || keysOnly(current, ['source', 'status', 'phase', 'tokens_used', 'status_display', 'phase_display', 'budget_display', 'elapsed_display'])
    && current.source === 'goal detail' && ['Active', 'Paused'].includes(current.status)
    && current.phase === null && current.tokens_used === null && grokDisplay(current.status_display, 128)
    && (current.phase_display === null || grokDisplay(current.phase_display, 64)) && grokDisplay(current.budget_display, 128)
) && grokElapsed(current.elapsed_display)
// aiterm-mcp opencode-machine-adapter.md "Goal": status and reason are OpenCode's words, passed through. No token budget.
const openCodeGoal = native => keysOnly(native, ['id', 'objective', 'status', 'reason', 'rounds', 'maxRounds', 'updatedAt'])
  && ['id', 'objective', 'status'].every(key => typeof native[key] === 'string' && native[key].length > 0)
  && (native.reason === null || typeof native.reason === 'string')
  && ['rounds', 'maxRounds', 'updatedAt'].every(key => natural(native[key]))
const validNativeGoal = (goal, result) => goal === null || (
  goal?.kind === 'codex-cli' && result.harness === 'codex-cli' && keysOnly(goal, ['kind', 'native'])
    && keysOnly(goal.native, ['threadId', 'objective', 'status', 'tokenBudget', 'tokensUsed', 'timeUsedSeconds', 'createdAt', 'updatedAt'])
    && validGoal(goal.native, result.binding?.thread_id)
    && goal.native !== null
  || goal?.kind === 'claude-code' && baseHarness(result.harness) === 'claude-code' && keysOnly(goal, ['kind', 'phase', 'native', 'reported_turns'])
    && goal.phase === 'active' && claudeStatus(goal.native) && goal.native.met === false
    && (!Object.hasOwn(goal, 'reported_turns') || natural(goal.reported_turns))
  || goal?.kind === 'grok-cli' && result.harness === 'grok-cli' && keysOnly(goal, ['kind', 'native', 'current_status'])
    && grokSnapshot(goal.native) && (!Object.hasOwn(goal, 'current_status') || grokCurrent(goal.current_status))
  || goal?.kind === 'opencode-machine' && result.harness === 'opencode-machine' && keysOnly(goal, ['kind', 'native'])
    && openCodeGoal(goal.native)
)
export const goalStatus = goal => ['codex-cli', 'opencode-machine'].includes(goal?.kind) ? goal.native.status : goal?.kind === 'claude-code' ? goal.phase
  : goal?.kind === 'grok-cli' ? goal.current_status ? ['UserPaused', 'Paused'].includes(goal.current_status.status) ? 'paused' : 'active'
    // Saved status is open (Grok 1.0.77: budget_limited and more); only active/user_paused allow pause/resume.
    : grokPhaseOf.get(goal.native.status) ?? goal.native.status : goal?.status
const grokPhaseOf = new Map([['active', 'active'], ['user_paused', 'paused']])
const grokStatusText = new Map([['active', '進行中'], ['user_paused', '一時停止'], ['budget_limited', '予算上限']])
const grokElapsedText = ms => {
  const s = Math.floor(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60), pad = n => String(n).padStart(2, '0')
  return h ? `${h}h${pad(m % 60)}m` : m ? `${m}m${pad(s % 60)}s` : `${s}s`
}
// Aiterm a09+ inspect returns the saved state only. The public shape the shipped clients decode stays (Trony a08):
// current_status = the last saved state in the "goal detail" form (phase/tokens null), labelled as saved, never a fresh UI read.
const grokPublic = goal => goal.current_status ? goal : { ...goal, current_status: {
  // Shipped clients decode status as Active/Paused only: anything not active shows as Paused, the real value in status_display.
  source: 'goal detail', status: goal.native.status === 'active' ? 'Active' : 'Paused', phase: null, tokens_used: null,
  status_display: `${grokStatusText.get(goal.native.status) ?? goal.native.status.slice(0, 64)}（保存時点）`, phase_display: null,
  budget_display: `保存時点 ${goal.native.tokens_used_high_water.toLocaleString('en-US')} / ${goal.native.token_budget.toLocaleString('en-US')} tokens`,
  elapsed_display: grokElapsedText(goal.native.elapsed_ms) } }

export function unsupportedSnapshot(bot, observedAt = new Date().toISOString()) {
  const capabilities = noCapabilities()
  return { botId: bot.id, availability: 'unsupported', reason: null, capabilities, fieldCapabilities: fieldCapabilities(capabilities), binding: null,
    observedAt, message: unsupportedMessage }
}

export class BotGoals {
  constructor({ transport, admitWork = () => () => {}, reportError = async () => {}, now = () => new Date().toISOString() }) {
    this.transport = transport; this.admitWork = admitWork; this.reportError = reportError; this.now = now
  }
  unavailable(bot, reason = 'read_failed') {
    const capabilities = noCapabilities()
    return { botId: bot.id, availability: 'unavailable', reason, capabilities, fieldCapabilities: fieldCapabilities(capabilities), binding: null,
      observedAt: this.now(), message: reason === 'seat_idle' ? idleMessage : failedMessage }
  }
  // A seat that is not running: unsupported for a harness without goals (same as when it runs), seat_idle otherwise.
  idle(bot) {
    return goalHarnesses.has(bot.harness) ? this.unavailable(bot, 'seat_idle') : unsupportedSnapshot(bot, this.now())
  }
  async list(bots) {
    if (!bots.length) return []
    let targets
    const read = bots.filter(bot => goalHarnesses.has(bot.harness))
    try { targets = read.length ? await this.transport.goalTargets(read) : new Map() }
    catch (error) { await this.reportError(error); return bots.map(bot => goalHarnesses.has(bot.harness) ? this.unavailable(bot) : this.idle(bot)) }
    return Promise.all(bots.map(async bot => {
      const known = await this.withoutRead(bot)
      if (known) return known
      const target = targets.get(bot.id)
      if (!target) return this.idle(bot)
      if (!Object.hasOwn(target, 'launch_id')) return this.inspect(bot)
      return validLaunch(target.launch_id) ? this.inspect(bot, target) : this.unavailable(bot)
    }))
  }

  // Answers that need no goal read (control-details.md Goal); null = read the seat.
  async withoutRead(bot) {
    if (!goalHarnesses.has(bot.harness)) return this.idle(bot)
    let seat
    // A remote-route seat whose route cannot be named: the reachability notice already tells the Owner.
    try { seat = await this.transport.goalSeat?.(bot) }
    catch (error) {
      if (error.code !== 'REMOTE_ROUTE_UNAVAILABLE') await this.reportError(error)
      return this.unavailable(bot)
    }
    if (seat?.live === false) return this.idle(bot)
    if (!seat?.remoteRoute) return null
    if (seat.live === true) return this.unavailable(bot)
    try { await this.generation(bot, inspectRead) }
    catch (error) { if (error.seatIdle) return this.idle(bot) }
    return this.unavailable(bot)
  }

  async generation(bot, options) {
    const session = this.transport.session(bot)
    // Normal pty_observe reads an existing launch. It does not wake a Bot.
    const observation = await this.transport.observe(bot, undefined, options)
    const valid = observation?.schema === 'aiterm.pty-observe-result.v1' && observation.session_id === session
    // shortcut: a dormant seat is read from Aiterm's reason "agent_<state>"; upgrade when pty_observe names dormancy itself.
    const idle = valid && (observation.exists === false || observation.pane_alive === false || /^agent_/u.test(observation.reason ?? ''))
    if (!valid || idle || observation.exists !== true || !validLaunch(observation.launch_id))
      throw Object.assign(failure('GOAL_UNAVAILABLE', 503, 'このメンバーのゴールを現在取得できません。'), { seatIdle: idle })
    return { session_id: session, launch_id: observation.launch_id }
  }
  async call(args, ownerAction = false) {
    let result
    try {
      const response = await this.transport.client.call('agent_goal', args, ownerAction ? { meta: { 'aiterm/goal': { origin: 'user' } } }
        : args.action === 'inspect' ? inspectRead : {})
      result = response?.structuredContent
    } catch (error) {
      if (!error.agentGoalResult) throw error
      result = error.agentGoalResult
    }
    if (!['aiterm.agent-goal-result.v1', 'aiterm.agent-goal-result.v2'].includes(result?.schema) || result.session_id !== args.session_id || result.launch_id !== args.launch_id
      || !['available', 'unsupported', 'unavailable'].includes(result.availability)
      || !['observed', 'applied', 'rejected', 'outcome_unknown', 'unavailable', 'unsupported'].includes(result.outcome)
      || !['not_requested', 'not_issued', 'acknowledged', 'rejected', 'outcome_unknown'].includes(result.mutation)
      || !['confirmed', 'not_attempted', 'failed', 'mismatch'].includes(result.readback)
      || !actions.every(action => typeof result.capabilities?.[action] === 'boolean')
      || typeof result.reason !== 'string' || !Number.isFinite(Date.parse(result.observed_at))) throw new Error('GOAL_RESULT_INVALID')
    if (Object.hasOwn(result, 'field_capabilities') && !['create', 'edit'].every(action => {
      const fields = result.field_capabilities?.[action]
      return fields && typeof fields.objective === 'boolean' && typeof fields.token_budget === 'boolean'
        && (!Object.hasOwn(fields, 'combined') || typeof fields.combined === 'boolean')
    })) throw new Error('GOAL_FIELD_CAPABILITIES_INVALID')
    const binding = result.binding
    if (binding !== null && (!binding || binding.session_id !== args.session_id || binding.launch_id !== args.launch_id
      || typeof binding.thread_id !== 'string' || !binding.thread_id
      || args.expected_thread_id && binding.thread_id !== args.expected_thread_id)) throw new Error('GOAL_BINDING_INVALID')
    if (Object.hasOwn(result, 'goal') && !(result.schema === 'aiterm.agent-goal-result.v2'
      ? validNativeGoal(result.goal, result) : validGoal(result.goal, binding?.thread_id))) throw new Error('GOAL_STATE_INVALID')
    if (Object.hasOwn(result, 'native_history')) {
      const history = result.native_history
      if (result.schema !== 'aiterm.agent-goal-result.v2' || baseHarness(result.harness) !== 'claude-code'
        || !keysOnly(history, ['kind', 'terminal', 'native']) || history.kind !== 'claude-code'
        || !claudeStatus(history.native) || history.native.met !== true
        || (history.terminal === 'cleared' ? history.native.sentinel !== true
          : history.terminal !== 'achieved' || history.native.sentinel === true)) throw new Error('GOAL_HISTORY_INVALID')
    }
    return result
  }
  snapshot(bot, result) {
    // A seat before its first turn has no conversation yet (Codex binds it on the first turn): idle, not a failed read.
    if (result.availability === 'unavailable' && result.reason === 'thread_binding_unavailable' && !result.binding)
      return { ...this.unavailable(bot, 'seat_idle'), observedAt: result.observed_at }
    const known = result.availability === 'available' && result.binding && Object.hasOwn(result, 'goal')
    const availability = known ? 'available' : result.availability === 'unsupported' ? 'unsupported' : 'unavailable'
    const capabilities = known ? { ...result.capabilities } : noCapabilities()
    if (known) {
      capabilities.create &&= result.goal === null
      capabilities.edit &&= result.goal !== null
      capabilities.clear &&= result.goal !== null
      capabilities.pause &&= goalStatus(result.goal) === 'active'
      capabilities.resume &&= goalStatus(result.goal) === 'paused'
    }
    return { botId: bot.id, availability, reason: availability === 'unavailable' ? 'read_failed' : null, capabilities, fieldCapabilities: fieldCapabilities(capabilities, result.field_capabilities),
      binding: result.binding ? { sessionId: result.binding.session_id, launchId: result.binding.launch_id, threadId: result.binding.thread_id } : null,
      ...(Object.hasOwn(result, 'goal') ? { goal: structuredClone(result.goal?.kind === 'grok-cli' ? grokPublic(result.goal) : result.goal) } : {}),
      ...(Object.hasOwn(result, 'native_history') ? { nativeHistory: structuredClone(result.native_history) } : {}),
      observedAt: result.observed_at,
      message: availability === 'available' ? null : availability === 'unsupported'
        ? unsupportedMessage : failedMessage }
  }
  async inspect(bot, target = null) {
    // list() has already asked withoutRead for the targets it passes in.
    if (!target) { const known = await this.withoutRead(bot); if (known) return known }
    try {
      if (target && this.transport.session(bot) !== target.session_id) return this.unavailable(bot)
      const result = await this.call({ ...(target ?? await this.generation(bot, inspectRead)), action: 'inspect' })
      return target && this.transport.session(bot) !== target.session_id ? this.unavailable(bot) : this.snapshot(bot, result)
    }
    catch (error) {
      // A remote seat's route cannot be named (machine unreachable): the reachability notice already tells the Owner; a read-only inspect is unavailable, not a warn.
      if (error.code !== 'GOAL_UNAVAILABLE' && error.code !== 'REMOTE_ROUTE_UNAVAILABLE') await this.reportError(error)
      return error.seatIdle ? this.idle(bot) : this.unavailable(bot, 'read_failed')
    }
  }
  async mutate(bot, input, { origin } = {}) {
    if (origin !== 'user') throw failure('GOAL_OWNER_ACTION_REQUIRED', 403, 'オーナーの操作が必要です。')
    const stillAllowed = ['create', 'edit', 'resume'].includes(input.action) ? this.admitWork() : () => {}
    // agent_goal has no `remote` input, so a remote-route seat cannot be changed (not a diagnostic).
    if ((await this.transport.goalSeat?.(bot))?.remoteRoute) throw failure('GOAL_UNAVAILABLE', 503, 'このメンバーのゴールを現在操作できません。')
    const target = await this.generation(bot)
    const expected = input.binding
    if (expected?.sessionId !== target.session_id || expected.launchId !== target.launch_id || typeof expected.threadId !== 'string' || !expected.threadId)
      throw failure('GOAL_BINDING_CHANGED', 409, 'メンバーの会話が変わりました。ゴールを更新して確認してください。')
    stillAllowed()
    const args = { ...target, action: input.action, expected_thread_id: expected.threadId,
      ...(Object.hasOwn(input, 'objective') ? { objective: input.objective } : {}),
      ...(Object.hasOwn(input, 'tokenBudget') ? { token_budget: input.tokenBudget } : {}) }
    let result
    try { result = await this.call(args, true) }
    catch (error) { await this.reportError(error); return { outcome: 'unconfirmed', snapshot: this.unavailable(bot) } }
    if (result.outcome === 'rejected') throw failure('GOAL_REJECTED', 409, 'このゴールの状態では操作できません。更新して確認してください。')
    if (['unavailable', 'unsupported'].includes(result.outcome)) throw failure('GOAL_UNAVAILABLE', 503, 'このメンバーのゴールを現在操作できません。')
    const confirmed = result.outcome === 'applied' && result.mutation === 'acknowledged' && result.readback === 'confirmed'
    return { outcome: confirmed ? 'confirmed' : 'unconfirmed', snapshot: this.snapshot(bot, result) }
  }
}
