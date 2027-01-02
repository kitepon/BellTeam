import { CurrentWork, watchCurrentTurn, interimStartCursor, dormantSeats } from './current-work.mjs'
import { parseLimitText } from './claude-limit-text.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { MembersAdmission } from './members-admission.mjs'
import { configurationError } from './configuration-request.mjs'
import configurationApply from './configuration-apply.machine.json' with { type: 'json' }
import { createRunner } from './diagrams/runner.mjs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { loadBotEnvironment } from './bot-environment.mjs'
import { sendStopOperations, sendText, withoutImageText, imagePaths, plainLine } from './execution-transport.mjs'
import { sendSessionStop, confirmedSessionClosure } from './session-interruption.mjs'
import { mcpRequestContext, sendOutcomeUnknown } from './mcp-request-context.mjs'
import { returnedExecutionError, returnedWaitFailure } from './execution-error.mjs'
import { AitermClient, textResult } from './aiterm-client.mjs'
import { latestThroughlineHandoffContext, NIGHTLY_RESTART_TURNS } from './throughline-context.mjs'
import { runWaitProcess } from './aiterm-wait-process.mjs'
import lostWaitMachine from './lost-wait.machine.json' with { type: 'json' }
import seatExitMachine from './seat-exit.machine.json' with { type: 'json' }
import limitWaitMachine from './limit-wait.machine.json' with { type: 'json' }
import lostRouteMachine from './lost-route-resume.machine.json' with { type: 'json' }
import { BotSessionState } from './bot-session-state.mjs'
import { SeatFeed } from './seat-feed.mjs'
import { DeliveryJob } from './delivery-job.mjs'
import { SeatActivity, SeatTurnWatch } from './seat-activity.mjs'
import { executionFailureReport, failedSendStep, reportExecutionFailure, statusExecutionFailure } from './execution-failure-report.mjs'
import { continuationKeyOf, recoverableTurnFailure } from './capacity-continuation.mjs'
import { isLimitText } from './claude-limit-text.mjs'
import { ACCOUNT_SLOTS, ACCOUNT_HARNESSES, antigravityThirdPartyModel, bareModel } from './harness-accounts.mjs'
import { quietSession } from './idle-sessions.mjs'
import { LaunchGate } from './launch-gate.mjs'
import { CloneSeats } from './clone-seats.mjs'
import forkLaunchMachine from './fork-launch.machine.json' with { type: 'json' }
import { memoryPressure } from './memory-pressure.mjs'
import { stoppedError } from './bot-execution-errors.mjs'
import { returnedMcpError } from './returned-mcp-error.mjs'
import { antigravityModelId } from './antigravity-model-id.mjs'
import { OPENCODE_MACHINE, providerOf, fuelOf, openCodeFuel, openCodeCreditOn, openCodeKeyRevision, joinPrivateEnv, openCodeFailureRow, openCodeLaunchRow, openCodeQuotaFailure, openCodeUnknownRow, openCodeTurnUnderWay } from './opencode-fuel.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'
import { aitermFailureCause, authenticationPreflightFailure, baseHarness, isMachineHarness, launchRefusal } from './agent-launch-error.mjs'
import { harnessCliWait, harnessCliRefusal, HARNESS_NOT_INSTALLED } from './harness-cli-wait.mjs'
import { GeminiWebSeats, REROUTE, rateLimitWait } from './gemini-web-seat.mjs'
import { captureRuntime as captureSelectedRuntime } from './runtime-selection.mjs'
import { normalizeSeatCapabilities, OBSERVE_RESULT_SCHEMA } from './execution-seat-capabilities.mjs'
import { codeOf, MachineStreamReaders } from './machine-stream-reader.mjs'
import { writeAtomic } from './json-file.mjs'
import { readRunningExclusions, exclusionsMeta } from './running-exclusions.mjs'
import { genericSeatData, SeatViewShadow } from './seat-view-shadow.mjs'
import { codeModeHarness, gatewayEntry, hasGateway, isRemoteBot, seatTarget, KEY_RELOAD, remoteSeatNotStarted, SEAT_MCP_LAUNCH_HEADERS, reachability } from './remote-seats.mjs'

export { AitermClient } from './aiterm-client.mjs'
export { runWaitProcess } from './aiterm-wait-process.mjs'
export { completedThroughlineTurns, latestThroughlineHandoffContext, NIGHTLY_RESTART_TURNS } from './throughline-context.mjs'

// control-details.md: reads a screen waits on; the MCP SDK cancels them in Aiterm at this limit.
const INSPECT_READ = Object.freeze({ timeoutMs: 15_000 })

// harness-table.md: member harness to Aiterm launch name, and the facts by machine harness name.
const CLI_ROWS = Object.entries(HARNESS_TABLE).filter(([, row]) => row.runsCli)
const HARNESS = new Map(CLI_ROWS.map(([id, row]) => [id, row.aiterm.launch]))
const MACHINE_ROWS = new Map(CLI_ROWS.map(([, row]) => [row.aiterm.machine, row]))
const ACP_ROWS = CLI_ROWS.map(([, row]) => row).filter(row => row.protocol === 'acp')
// A row's launchSet names the function that checks its fuel and hands out its key.
const LAUNCH_SETS = { openCodeFuel }
const codexAccountSession = (botId, session) => typeof session === 'string' && session.startsWith(`${botId}-1st-codex`)
  && /^[a-z0-9]+$/u.test(session.slice(botId.length + '-1st-codex'.length))
const fallbackSession = (botId, session) => codexAccountSession(botId, session)
  || typeof session === 'string' && session.startsWith(`${botId}-1st-fallback`)
    && /^[a-f0-9]{32}$/u.test(session.slice(botId.length + '-1st-fallback'.length))
const accountSessionName = (botId, slot) => `${botId}-${slot}-${Date.now().toString(36)}`
const fallbackBot = (bot, plan) => ({ ...bot, reasoningEffort: null, ...plan.steps[plan.index], fastMode: false })
const sameFallbackStep = (a, b) => a?.harness === b?.harness && a?.model === b?.model
  && (a?.reasoningEffort ?? null) === (b?.reasoningEffort ?? null)
const sameFallbackSteps = (a, b) => Array.isArray(a) && Array.isArray(b)
  && a.length === b.length && a.every((step, index) => sameFallbackStep(step, b[index]))
const earlierFallback = (current, selected) => selected?.index < current?.index && sameFallbackSteps(current.steps, selected.steps)
const fallbackIdle = observed => observed && (observed.exists === false || ['idle', 'hibernated'].includes(observed.state))
  && !(observed.pending_child_deliveries > 0)
const openCodeCreditStep = step => step?.harness === 'opencode' && fuelOf(step.model) === 'credit'
const antigravityThirdPartyStep = step => step?.harness === 'antigravity' && antigravityThirdPartyModel(step.model)
function nextFallback(steps, after, exhausted, skipped) {
  return steps.findIndex((step, index) => index > after
    && !skipped(step)
    && !(exhausted?.vendor === 'antigravity' && exhausted.quotaGroup === 'third_party' && antigravityThirdPartyStep(step))
    && !steps.slice(0, index).some(previous =>
      previous.harness === step.harness && previous.model === step.model
      && (previous.reasoningEffort === undefined || step.reasoningEffort === undefined || previous.reasoningEffort === step.reasoningEffort)))
}
// A gemini-web home is the model alone: the picker may add or drop a version prefix, and it has no effort.
const homeModelMatches = (harness, a, b) => harness === 'gemini-web' ? bareModel(a) === bareModel(b) : a === b
const patternSteps = record => record?.patterns?.flatMap(pattern => pattern.steps) ?? []
// The list that applies to this member: the pattern whose first step is its home.
function homeSteps(bot, record) {
  const effort = bot.reasoningEffort ?? null
  return record?.patterns.find(({ steps: [first] }) => first.harness === bot.harness && homeModelMatches(bot.harness, first.model, bot.model)
    && (bot.harness === 'gemini-web' || first.reasoningEffort === undefined || first.reasoningEffort === effort))?.steps
}
function configuredFallback(bot, record, skipped) {
  const home = { harness: bot.harness, model: bot.model, reasoningEffort: bot.reasoningEffort ?? null }
  const steps = homeSteps(bot, record)
  if (!steps) return null
  const index = nextFallback(steps, 0, null, skipped)
  return index === -1 ? null : { home, steps: structuredClone(steps), index }
}
// 合間の言葉を取りに行く間隔。Aitermのpty_observeは画面本文を読まない軽い呼び出し。
const INTERIM_INTERVAL_MS = 3000
const BUSY_FALLBACK_RETRY_MS = 2000
// A delivery's wait ends when the seat's own stream has said "idle, nothing pending" this long while Aiterm still reports the turn running.
const STREAM_IDLE_SETTLE_MS = 120_000
// remote-seat.md "Resume after the route came back": a failed resume is tried again after this, never given up.
const RESUME_RETRY_MS = 60_000
// wait-contract.md "A wait killed from outside": delay before reading again, the last one repeats.
const KILLED_WAIT_DELAYS_MS = [1000, 5000, 25_000, 60_000]
const killedFromOutside = error => error?.code === 'AITERM_WAIT_INVALID' && ['SIGKILL', 'SIGTERM', 'SIGHUP', 'SIGINT'].includes(error.signal)
const hopLost = error => error?.code === 'AITERM_WAIT_INVALID' && error.waitLayer === 'ssh'
// wait-contract.md "The CLI exits during a turn": how often a followed turn's seat is read; two dead reads in a row end it.
const SEAT_EXIT_CHECK_MS = 30_000
// The held list of local seats (localSessions) lives three patrol intervals (seat-turns.mjs), so a running patrol always renews it first.
const SESSIONS_HELD_MS = 15_000
// Aiterm looks at its seats every 2 s (seat-changes.md): a fed table confirmed sooner after our own launch or close may predate it.
const SEAT_LOOK_MS = 3000
// A limit of its own: a slow terminal is still judged, only later.
const SEAT_EXIT_READ_MS = 60_000
const cliExitedTurn = () => Object.assign(new Error('AITERM_TURN_CLI_EXITED'), { waitOutcome: 'closed', turnCompleted: true })
// A dead read counts only when it names a launch and that launch is the turn's.
const deadSeatOf = (seat, launchId) => seat?.state === 'dead' && Boolean(seat.launch_id) && (!launchId || seat.launch_id === launchId)
const unsettledTurn = () => Object.assign(new Error('AITERM_TURN_UNSETTLED: the seat stream says idle while Aiterm still reports the turn running'), { waitOutcome: 'unsettled' })
const SCREEN_SHARE_MS = 500
// limit-wait.md: a held delivery re-asks every 6 h at most; no refusal for this long means nothing is held any more.
const HELD_WAIT_MS = 7 * 60 * 60_000
const limitKey = bot => [bot?.harness, bot?.model, bot?.reasoningEffort ?? null].join('|')
// A member row's wait after an event (limit-wait.machine.json); an event the state does not take changes nothing.
const limitWaitState = (state, type) => {
  const runner = createRunner(limitWaitMachine, { saved: { id: limitWaitMachine.id, version: limitWaitMachine.version, value: state, timers: [] } })
  runner.send({ type })
  return runner.value
}
// Claude's prompt cache lives one hour after the last turn.
const PROMPT_CACHE_MS = 60 * 60_000
// delivery-details.md "Stale verdict" (Owner 2026-12-30): a hibernated conversation over this many tokens starts fresh.
const FRESH_CONTEXT_TOKENS = 200_000
const CONTEXT_SIZE_LIMIT_MS = 2000
const CONTEXT_USAGE_REQUEST = { type: 'control_request', request: { subtype: 'get_context_usage' } }
const controlSuccess = (msg, id) => msg?.type === 'control_response' && msg.response?.request_id === id && msg.response?.subtype === 'success'
  ? (msg.response.response ?? null) : undefined
// pty_close {hibernate:true} answers about the seat itself (background work, no resume recipe): asking again before it works is futile.
const SEAT_REFUSALS = new Set(['AGENT_BUSY', 'AGENT_HIBERNATE_UNAVAILABLE'])
// A remote seat's refusal can arrive with the code only in the "aiterm: CODE: text" message (BugHub 829de1dc, 1,659: reason=none, AGENT_BUSY).
const aitermCode = error => error?.aitermErrorCode ?? error?.code ?? /^(?:aiterm: )?([A-Z][A-Z0-9_]{2,63}):/u.exec(String(error?.message ?? ''))?.[1] ?? null
// The model / effort / fast a launch or configure applied (delivery-details.md "Hibernated seat after a settings change"): a record that differs from the saved ones means a resume would use stale ones.
const seatSettings = bot => ({ model: bot?.model ?? null, reasoningEffort: bot?.reasoningEffort ?? null, fastMode: bot?.fastMode === true })
// configuration-requests.md "Hibernated seat": Aiterm refused agent_configure before touching a seat that is not running (AGENT_RESUME_REQUIRED, not_started);
// the saved settings apply at the next wake, so this is a deferral, not a failure. The code rides the error (tracked) or its "aiterm: CODE:" message (untracked remote).
const resumeRequiredRefusal = error => aitermCode(error) === 'AGENT_RESUME_REQUIRED'
  && (error?.effect === 'not_started' || error?.aitermResponseReturned === true
    && error.agentConfigureResult?.outcome === 'not_applied' && error.agentConfigureResult?.effect === 'not_started')
// dormantSeats (current-work.mjs): pty_list current_command of a listed seat that is not running (Aiterm agent lifecycle/resume states and "vanished").
// shortcut: a state name Aiterm adds later reads as a running seat (goal read failure shape), extend this set when one appears.
// a442b (remote-seat.md "Code Mode for every Claude seat"): every claude-code launch asks for Code Mode through Aiterm's settings_env.
const CODE_MODE_ENV = Object.freeze({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' })
const codeMode = harness => harness === 'claude-code' ? { settings_env: CODE_MODE_ENV } : {}
// A terminal Aiterm below 0.70.76, or Code Mode's first-start confirm that Aiterm ends by closing the seat it made: the seat starts without it.
const refusalName = (error, names) => {
  if (error?.launch || error?.effect && !['not_started', 'not_issued'].includes(error.effect)
    || error?.executionError?.effect === 'possible' || mcpRequestContext(error)?.outcome === 'unknown') return null
  const proof = launchRefusal(error?.launchRefusal)
  const code = proof?.code ?? (['not_started', 'not_issued'].includes(error?.effect) ? error.code : null)
    // Legacy Aiterm returns these specific no-seat refusals as standalone response codes.
    ?? (error?.aitermResponseReturned === true ? /^(?:aiterm: )?([A-Z][A-Z0-9_]+):/u.exec(error.message ?? '')?.[1] : null)
  return names.includes(code) ? code : null
}
const resumeRefusal = error => refusalName(error, ['AGENT_RESUME_CONFLICT', 'AGENT_RESUME_UNCONFIRMED', 'AGENT_RESUME_FAILED'])
const codeModeRefusal = error => refusalName(error, ['REMOTE_AITERM_TOO_OLD', 'AGENT_STARTUP_BLOCKED'])
// One more launch without settings_env, never a loop; `skipped(name)` tells the caller which refusal it was.
async function launchWithCodeMode(args, call, skipped = () => {}) {
  try { return await call(args) } catch (error) {
    const name = args.settings_env ? codeModeRefusal(error) : null
    if (!name) throw error
    process.stderr.write(`BellTeam Aiterm: Code Mode refused (${name}), launching without it: ${args.session_name}\n`)
    const { settings_env, ...plain } = args
    const launched = await call(plain)
    skipped(name)
    return launched
  }
}
// a471-switch-harness (Elegg a471-harness-split): machine mode is Aiterm's own harness. The member's harness stays claude (HARNESS maps it to claude-code);
// only the harness of the launch call changes. settings_env's Code Mode stays in the args (kept in the resume recipe for a later TUI wake).
const MACHINE_HARNESS = 'claude-machine'
const OPTIONAL_ACP = new Map(ACP_ROWS.filter(({ aiterm }) => aiterm.launch !== aiterm.machine).map(({ aiterm }) => [aiterm.launch, aiterm.machine]))
const SEND_TEXT_MAX_BYTES = 60_000 // under Aiterm's 65,536-byte pty_send text limit, leaving room for the attachment lines
const ACP_HARNESSES = new Set(ACP_ROWS.map(({ aiterm }) => aiterm.machine))
// Aiterm has no TUI harness for these: the member's harness is the machine harness itself.
const MACHINE_ONLY = new Set(ACP_ROWS.filter(({ aiterm }) => aiterm.launch === aiterm.machine).map(({ aiterm }) => aiterm.machine))
const machineFor = harness => OPTIONAL_ACP.get(harness) ?? (harness === 'codex-cli' ? 'codex-machine' : MACHINE_HARNESS)
const recordUsesMachine = (record, harness) => record?.machine === true && record.harness === harness
// Every Claude launch (main, fork, local or remote) asks for the machine harness (a471-all-container); launchWithMachine falls back once to the TUI.
const claudeLaunch = harness => ({ ...codeMode(harness), ...(harness === 'claude-code' ? { harness: MACHINE_HARNESS } : {}) })
const isMachineLaunch = args => isMachineHarness(args.harness)
// REMOTE_AITERM_TOO_OLD (a terminal below 0.70.85, before anything is sent), AGENT_MACHINE_UNAVAILABLE (the CLI did not come up in machine mode; Aiterm closed the half-made session)
// or AGENT_HARNESS_UNAVAILABLE (the container's Aiterm does not list the harness: AitermClient's probe, nothing was sent).
const machineRefusal = error => refusalName(error, ['REMOTE_AITERM_TOO_OLD', 'AGENT_MACHINE_UNAVAILABLE', 'AGENT_HARNESS_UNAVAILABLE'])
const machineReceipt = (launch, args) => launch?.structuredContent?.harness === args.harness

function modeControlLines(harness, { interactionMode = 'default', runtimeMode = 'turbo' } = {}) {
  const isPlan = interactionMode === 'plan'
  const isSupervised = runtimeMode === 'supervised'
  if (harness === 'claude-machine') {
    const mode = isPlan ? 'plan' : (isSupervised ? 'default' : 'bypassPermissions')
    // Aiterm 0.70.137: Plan's approval choice is its own control (Owner ExitPlanMode approval stays); sent after the mode so it is not reset.
    return [{ type: 'control_request', request: { subtype: 'set_permission_mode', mode } },
      ...(isPlan ? [{ type: 'control_request', request: { subtype: 'set_auto_approve', enabled: !isSupervised } }] : [])]
  }
  if (harness === 'codex-machine') {
    return [{ type: 'control', request: { subtype: 'set_overrides', mode: isPlan ? 'plan' : 'default', approvalPolicy: isSupervised ? 'on-request' : 'never' } }]
  }
  if (harness === 'cursor-machine') {
    return [
      { type: 'control', request: { subtype: 'set_mode', modeId: isPlan ? 'plan' : 'agent' } },
      { type: 'control', request: { subtype: 'set_auto_approve', enabled: !isSupervised } },
    ]
  }
  if (harness === 'antigravity-machine') {
    return [
      { type: 'control', request: { subtype: 'set_mode', modeId: isPlan ? 'plan' : (isSupervised ? 'default' : 'auto') } },
      { type: 'control', request: { subtype: 'set_auto_approve', enabled: !isSupervised } },
    ]
  }
  if (harness === OPENCODE_MACHINE) {
    return [
      { type: 'control', request: { subtype: 'set_mode', modeId: isPlan ? 'plan' : 'build' } },
      { type: 'control', request: { subtype: 'set_auto_approve', enabled: !isSupervised } },
    ]
  }
  if (harness === 'grok-machine') {
    return [{ type: 'control', request: { subtype: 'set_auto_approve', enabled: !isSupervised } }]
  }
  return null
}

// Receivers older than Aiterm 0.70.136 may drop or reject a mode control, so a requested Plan/supervised mode counts only once
// the seat's own state.effective reads it back (before input, and before the UI reports it). shortcut: polls 3s, then refuses.
function modeEffective(harness, effective, { interactionMode = 'default', runtimeMode = 'turbo' } = {}) {
  if (!effective) return false
  const plan = interactionMode === 'plan', supervised = runtimeMode === 'supervised'
  if ((harness !== 'claude-machine' || plan) && effective.auto_approve !== !supervised) return false
  if (harness === 'claude-machine') return plan ? effective.mode === 'plan' : (supervised ? effective.mode === 'default' : effective.mode === 'bypassPermissions')
  return harness === 'grok-machine' || (effective.mode === 'plan') === plan
}
async function applyModes(client, session_id, harness, modes) {
  const lines = modeControlLines(harness, modes)
  if (!lines) return null
  await client.call('stream_send', { session_id, lines })
  const deadline = Date.now() + 3000
  for (;;) {
    const effective = (await client.call('stream_read', { session_id, max_lines: 1, wait_ms: 200 }).catch(() => null))?.structuredContent?.state?.effective
    if (modeEffective(harness, effective, modes)) return effective
    if (Date.now() > deadline) throw Object.assign(new Error('SEAT_MODE_NOT_EFFECTIVE'), { code: 'SEAT_MODE_NOT_EFFECTIVE', status: 409, effect: 'not_started' })
  }
}

// seat-capabilities.md "Turbo baseline": these hosts start with auto_approve=false on every process start.
const ASKING_ACP = new Set(ACP_ROWS.filter(row => row.asksApprovalsOverAcp).map(({ aiterm }) => aiterm.machine))
const TURBO_CONTROL_LIMIT_MS = 5000
const autoApproveLine = enabled => ({ type: 'control', request: { subtype: 'set_auto_approve', enabled } })
function within(promise, ms) {
  let timer
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('TURBO_CONTROL_TIMEOUT')), ms) })])
    .finally(() => clearTimeout(timer))
}
const turboFailed = bot => error => process.stderr.write(`BellTeam Aiterm: Turbo control not applied: ${bot.id}: ${error?.code ?? error?.message}\n`)

function normalizeMcpServers(raw) {
  if (!raw) return null
  if (Array.isArray(raw)) {
    return raw.flatMap(entry => {
      if (!entry || typeof entry !== 'object') return []
      const name = typeof entry.name === 'string' ? entry.name : (typeof entry.serverName === 'string' ? entry.serverName : null)
      if (!name) return []
      const status = typeof entry.status === 'string' ? entry.status : (typeof entry.authStatus === 'string' ? entry.authStatus : null)
      const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : null
      return [{ name, status, enabled }]
    })
  }
  if (typeof raw === 'object') {
    if (Array.isArray(raw.mcpServers)) return normalizeMcpServers(raw.mcpServers)
    if (Array.isArray(raw.servers)) return normalizeMcpServers(raw.servers)
    if (Array.isArray(raw.data)) return normalizeMcpServers(raw.data)
    return Object.entries(raw).flatMap(([name, val]) => {
      if (!val || typeof val !== 'object') return [{ name, status: typeof val === 'string' ? val : null, enabled: null }]
      const status = typeof val.status === 'string' ? val.status : (typeof val.authStatus === 'string' ? val.authStatus : null)
      const enabled = typeof val.enabled === 'boolean' ? val.enabled : null
      return [{ name, status, enabled }]
    })
  }
  return null
}
function requireAcpReceipt(receipt, session, harness) {
  // Published agent_launch confirms readiness and session. The dispatch and stream receipts separately bind the launch.
  if (receipt?.schema !== 'aiterm.agent-launch-result.v1' || receipt.harness !== harness
    || receipt.session_id !== session || receipt.startup?.status !== 'ready' || receipt.initial_prompt?.status !== 'not_requested'
    || (receipt.launch_id != null && (typeof receipt.launch_id !== 'string' || !/^[a-f0-9]{32}$/u.test(receipt.launch_id))))
    throw Object.assign(new Error(`AITERM_LAUNCH_RECEIPT_INVALID: ${harness}`), { effect: 'possible' })
}
// One more launch with the member's own harness (the TUI), never a loop; `machineSkipped(name)` tells the caller which refusal it was.
// The second launch keeps its own single Code Mode fallback.
async function launchWithMachine(args, call, codeModeSkipped = () => {}, machineSkipped = () => {}) {
  if (!isMachineLaunch(args)) return launchWithCodeMode(args, call, codeModeSkipped)
  const fallback = baseHarness(args.harness)
  if (fallback === args.harness) return call(args)
  // The first call keeps a442b's Code Mode fallback (a remote Aiterm can still hit Code Mode's first-start confirm).
  try { return await launchWithCodeMode(args, call, codeModeSkipped) } catch (error) {
    const name = machineRefusal(error)
    if (!name) throw error
    process.stderr.write(`BellTeam Aiterm: machine launch refused (${name}), launching the old way: ${args.session_name}\n`)
    const launched = await launchWithCodeMode({ ...args, harness: fallback }, call, codeModeSkipped)
    machineSkipped(name)
    return launched
  }
}
// 起こした直後の席へ同じ文を送る回数の上限（sendToWokenSession）。
const WOKEN_SEND_ATTEMPTS = 3
// Pre-input refusals of a live seat that clear by themselves (slow readiness, previous input still being taken).
const RESENDABLE = ['BOT_INPUT_NOT_READY', 'BOT_SEND_BUSY']
// The periodic Lattice sweep prompt (src/lattice/nudge.mjs HEAD / REASSIGN); other Lattice notices are not it.
const SWEEP_PROMPT = /^Lattice: (?:you are not running|on charts you created)\b/u
// An SDK error may be frozen: add fields to a copy that keeps its class, own fields and request context.
const writable = error => {
  if (Object.isExtensible(error)) return error
  const request = mcpRequestContext(error)
  return Object.create(error, Object.fromEntries(Object.entries({ ...error, ...(request ? { mcp_request: request } : {}) })
    .map(([key, value]) => [key, { value, writable: true, enumerable: true, configurable: true }])))
}
// One stderr line per exit of the send-refusal recovery in dispatch, so a failed delivery names the branch it left by (BugHub b740c850, delivery-details.md).
const recoveryExit = (bot, exit, refusal, observed) => process.stderr.write(`BellTeam Aiterm send recovery: ${bot.id} exit=${exit} refusal=${refusal?.aitermErrorCode ?? refusal?.code ?? 'unknown'} seat=${observed ? `${observed.exists === true ? 'live' : 'absent'}/${observed.state ?? 'none'}` : 'unobserved'}\n`)
const seatTurnRunning = refusal => Object.assign(new Error(refusal.publicMessage ?? refusal.message, { cause: refusal }),
  { code: 'BOT_AWAITING_USER', status: 409, effect: 'not_started', awaitingReason: 'SEAT_TURN_RUNNING' })
// Aiterm refused before any keystroke and the seat cannot take input until it is closed and relaunched.
const SEAT_INPUT_UNUSABLE = ['AGENT_TUI_BACKGROUNDED', 'AGENT_TTY_COOKED']
// sendEffect is the client's reading of aiterm/send_effect for the requested session (delivery-details.md "Typed pty_send refusals").
const seatInputUnusable = error => error?.sendEffect === 'not_started' && SEAT_INPUT_UNUSABLE.includes(error.aitermErrorCode) ? error.aitermErrorCode : null
const explicitlyUnsent = error => !sendOutcomeUnknown(error)
  && (error.sendEffect === 'not_started' || error.effect === 'not_started' || error.executionError?.effect === 'not_started'
    || ['AGENT_SESSION_REQUIRED', ...SEAT_INPUT_UNUSABLE, 'BOT_AWAITING_USER', 'BOT_IMAGE_UNSUPPORTED', 'AGENT_RESUME_PENDING', ...RESENDABLE].includes(error.code))
// remote-seat.md "Send refused at the connection": the terminal never took the pty_send, so there is no seat to observe or close.
const refusedAtConnection = (bot, error) => isRemoteBot(bot) && error.sendEffect === 'not_started'
  && ['CONNECTION_REFUSED', 'UNREACHABLE'].includes(error.aitermErrorCode)
// A conversation lease or an execution generation closed under the job (module swap).
// BOT_UPDATE_HOLD (update-hold.md H2): refused before typing, so the saved receipt waits queued and the release drains it.
const SWAP_CODES = ['CONVERSATION_NOT_ACCEPTED', 'EXECUTION_GENERATION_RETIRED', 'BOT_UPDATE_HOLD']
// Typed "not started" for a job a module swap ended before any words could reach the CLI; the record owner requeues it.
const swapNotStarted = () => ({ schema: 'aiterm.execution-error.v1', code: 'EXECUTION_STALE_GENERATION', effect: 'not_started', follow_up: 'none' })
// Aitermは、要求の_metaにこの印がある時だけ、BellTeamのための手がかりを結果へ足す（Aiterm ADR 0071・0122）。
const CALLER_META = { 'aiterm/caller': 'BellTeam' }
// a521 image_read (remote-seat.md): Aiterm's codes as the names conversation already returns to the seat; the rest is "unavailable".
const IMAGE_READ_CHUNK = 6 * 2 ** 20
const IMAGE_READ_CODES = { IMAGE_NOT_FOUND: 'IMAGE_FILE_NOT_FOUND', IMAGE_TOO_LARGE: 'IMAGE_FILE_TOO_LARGE', IMAGE_NOT_AN_IMAGE: 'IMAGE_FILE_INVALID',
  IMAGE_PATH_INVALID: 'IMAGE_FILE_INVALID', IMAGE_PATH_NOT_ALLOWED: 'IMAGE_PATH_NOT_ALLOWED' }
const IMAGE_READ_FINAL = new Set(['IMAGE_FILE_TOO_LARGE', 'IMAGE_FILE_INVALID'])

const configurationNeedsRestart = (current, next, reapply) => current.harness !== next.harness
  || (current.model && !next.model) || (current.reasoningEffort && !next.reasoningEffort)
  || (reapply && (!next.model || !next.reasoningEffort))

async function writeLocalImage(path, bytes) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
}

// Ordinary delivery uses Aiterm directly. Execution tracking never gates input.
// Stop forwarding uses the direct agent_stop control.
// wait-contract.md (a443): the conversation gets the harness's own reason or a plain sentence, never the AITERM_TURN_ code.
export function turnFailureWords(message) {
  const reason = /^AITERM_TURN_(?:ERROR|RATE_LIMITED): (.+)$/su.exec(String(message))?.[1]?.trim()
  if (reason) return reason
  if (String(message) === 'AITERM_TURN_CLI_EXITED') return 'AIのプログラムが途中で止まったため、このターンはここで止まりました。'
  if (String(message) === 'AITERM_TURN_CLOSED') return '席が閉じられたため、このターンはここで止まりました。'
  if (String(message) === 'AITERM_TURN_RATE_LIMITED') return '利用上限に達したため、このターンはここで止まりました。'
  return 'このターンの終わりを確かめられませんでした。'
}

export function createManagedTransport({ client = new AitermClient(), pressure = memoryPressure(), memoryRecord = null, ...options } = {}) {
  // a505c (memory-budget.md): the production transport has the launch gate; tests build AitermTransport directly and get none.
  return new AitermTransport({ launchGate: new LaunchGate({ pressure, record: memoryRecord }), ...options, client,  requestStop: (sessions, stopOptions) => sendSessionStop(client, sessions, stopOptions) })
}

// One native.pin() for an execution operation and the operations bound to its native values
// (docs/architecture/modules/execution/aiterm-generation-pin.md). The pin is released once, when the
// owner and every hold have ended. A client without pin() is used as is.
export function operationLease(client) {
  const pin = typeof client?.pin === 'function' ? client.pin() : null
  let holds = 1
  const drop = () => { if (--holds === 0) pin?.release() }
  const once = release => { let done = false; return () => { if (!done) { done = true; release() } } }
  return {
    client: pin ?? client,
    generation: pin ? pin.generation : undefined,
    hold() {
      if (holds === 0) throw Object.assign(new Error('AITERM_LEASE_RELEASED'), { code: 'AITERM_LEASE_RELEASED' })
      holds++
      return once(drop)
    },
    release: once(drop),
  }
}

// BellTeamとAitermの間。席の状態（BotSessionState）と席の活動（SeatActivity）を持ち、一回の配送（DeliveryJob）を進める。
// Aitermのnativeな実行判断はAitermに在り、ここは返却を事実として受け取る。
const SCREEN_KEYS = new Set(['Enter', 'Escape', 'Tab', 'Up', 'Down', 'Left', 'Right', 'C-c', ...'0123456789'])
const screenFailure = (code, status) => Object.assign(new Error(code), { code, status, effect: 'not_started' })

// a469g: a resume that found a turn running keeps the saved fast switch (Aiterm 0.70.81 does not restore fast then).
const resumedRunningFastKept = (bot, receipt) => bot.fastMode === true && receipt?.fast === false
  && receipt.startup?.reason === 'turn_running' && receipt.fast_error?.code === 'FAST_MODE_UNCONFIRMED'

export class AitermTransport {
  constructor({ screenShareMs = SCREEN_SHARE_MS, resolveBot = null, backgroundSummary = null, conversationAdmission = null, trackCompletion = () => {}, configurationRequests = null, membersAdmission = new MembersAdmission(), requireMember = async () => {}, client = new AitermClient(), requestStop = null, tempRoot = tmpdir(), writeTemporaryImage = writeLocalImage, removeTemporaryImage = path => rm(path, { force: true }), waitProcess = runWaitProcess, handoffContext = latestThroughlineHandoffContext, seatActivity = null, prepareStartup = async () => {}, updateSession = async () => {}, updateFastMode = async () => {}, requireAccess = async () => {}, assertWorkAllowed = () => {}, assertInputAllowed = () => {}, assertBrowserInputAllowed = () => {}, activeId = randomUUID, activityPath = null, captureRuntime = captureSelectedRuntime, runtimeLaunchesPath = null, runningExclusionsPath = null, now = () => new Date().toISOString(), interimInterval = INTERIM_INTERVAL_MS, reportError = () => {}, accounts = null, remoteSeats = null, seatMcpSeen = null, configurationLock = null, harnessCli = null, geminiWebSeat = null, geminiWebImageTray = null, seatStream = null, localSeatMcp = null, openCode = null, rateLimitFallback = null, refastRetry = 30_000, launchGate = null, rulesRevision = null, killedWaitDelays = KILLED_WAIT_DELAYS_MS, seatExitCheckMs = SEAT_EXIT_CHECK_MS, seatExitReadMs = SEAT_EXIT_READ_MS, sessionsHeldMs = SESSIONS_HELD_MS } = {}) {
    this.sessionsHeldMs = sessionsHeldMs
    this.heldSessions = null // { all, live, at }: localSessions
    this.sessionsVersion = 0
    this.sessionsDroppedAt = 0
    this.seatFeed = null // SeatFeed of this machine while the observer runs (startSeatFeed)
    this.killedWaitDelays = killedWaitDelays
    this.seatExitCheckMs = seatExitCheckMs
    this.seatExitReadMs = seatExitReadMs
    this.exitedLaunches = new Map() // session_id -> launch_id whose CLI exit ended a turn here; that turn is never shown running again
    this.launchGate = launchGate
    this.backgroundSummary = backgroundSummary
    this.summaryJobs = new Set()
    this.latestSummaryInputs = new Map()
    this.conversationAdmission = conversationAdmission
    this.trackCompletion = trackCompletion
    this.resolveBot = resolveBot
    this.configurationRequests = configurationRequests
    this.configurationLock = configurationLock
    this.membersAdmission = membersAdmission
    this.requireMember = requireMember
    this.client = client
    this.requestStop = requestStop
    this.interimInterval = interimInterval
    this.tempRoot = tempRoot
    this.writeTemporaryImage = writeTemporaryImage
    this.removeTemporaryImage = removeTemporaryImage
    this.waitProcess = waitProcess
    this.leaving = new AbortController() // aborted once, by endTurnWaits (wait-contract.md "Body shutdown ends turn waits")
    this.reportError = reportError
    this.handoffContext = handoffContext
    this.seatActivity = seatActivity
    this.prepareStartup = prepareStartup
    this.rulesRevision = rulesRevision
    this.updateSession = updateSession
    this.updateFastMode = updateFastMode
    this.requireAccess = requireAccess
    this.assertWorkAllowed = assertWorkAllowed
    this.assertInputAllowed = assertInputAllowed
    this.assertBrowserInputAllowed = assertBrowserInputAllowed
    this.captureRuntime = captureRuntime
    this.runtimeLaunchesPath = runtimeLaunchesPath
    this.runningExclusionsPath = runningExclusionsPath
    this.runtimeLaunches = null
    this.runtimeLaunchQueue = Promise.resolve()
    this.activeId = activeId
    this.refastRetry = refastRetry
    this.now = now
    this.retainedImages = new Map()
    this.activity = new SeatActivity()
    // current-work.md "Last turn end": botId -> epoch ms of the last transition out of working; a restart empties it (null = unknown).
    this.lastEndedAt = new Map()
    // Harness of the seat this transport launched per Bot, for the current-work read (current-work.md A-1).
    this.seatHarnesses = new Map()
    this.activity.groupReleased = groupId => this.backgroundSummary?.forgetRequest?.(groupId)
    // Claude 1st/2nd accounts (harness-accounts.md). Null keeps every launch on the default root.
    this.accounts = accounts
    this.rateLimitFallback = rateLimitFallback
    this.filedDeliveryFailures = new Set()
    this.filedDeliveryFailureNotices = new Set()
    this.failureNotice = null // set by the assembly: ({ from, message }) => scheduler-scoped sendmessage to the sender
    this.remoteSeats = remoteSeats
    this.localSeatMcp = localSeatMcp
    // opencode-seat.md: {creditEnabled(), key()}; null = the switch reads off and no key exists.
    this.openCode = openCode
    // a451 (cli-not-installed.md): usage's harnessCli window. cliWaits: botId -> {code, action|null, terminalId, at}, a local Bot refused for a CLI that is not ready.
    this.harnessCli = harnessCli
    this.cliWaits = new Map()
    // a471 (machine-stream.md): one reader per machine seat relays stream_read lines to conversation's seatStream port (null = no relay).
    this.machineStreams = new MachineStreamReaders({ client: { call: (...args) => this.client.call(...args) }, port: seatStream,
      current: async session => (await this.readRuntimeLaunches())[session]?.machine === true,
      gone: async session => (await this.client.call('pty_observe', { session_id: session }))?.structuredContent?.exists === false })
    this.machineNotices = new Map() // botId -> {code, action, at}: a471 machine launch that started the old way
    this.cliUnsubscribe = harnessCli?.watch?.(change => this.cliChanged(change)) ?? null
    // gw05 (gemini-web-seat.md): a gemini-web seat's turn runs in the gemini-web module; null port = every such turn is refused GEMINI_WEB_UNAVAILABLE.
    this.geminiWebSeats = new GeminiWebSeats({ port: geminiWebSeat, imageTray: geminiWebImageTray, seatStream, assertBrowserInput: () => this.assertBrowserInputAllowed(), emitQueue: item => this.emitQueue(item),
      emitChange: () => this.activity.emitChange({ all: false, topics: ['bots'], botIds: [], roomIds: [] }),
      imageFiles: (images, files) => this.imageFiles(images, files), removeImages: files => this.removeTemporaryImages(files),
      jobsOf: botId => [...this.activity.jobs].filter(job => job.bot.id === botId),
      onWork: (id, row) => { this.activity.emit({ bot: { id }, info: row }); this.#stampEnded(id) },
      limits: { current: bot => this.accounts ? this.providerLimit(bot) : null, record: (bot, error) => this.recordGeminiWebLimit(bot, error) } })
    // t29 (remote-seat.md "Resume after the route came back"): SM10 last seat-MCP request (ms) and refusals per (session, route).
    this.seatMcpSeen = seatMcpSeen; this.routeResumes = new Map(); this.routeWakes = new Map(); this.routeReported = new Set()
    this.accountMoves = new Map()
    this.moveRetryMs = 60_000
    this.moveRetryTimer = null
    // Members whose account recovery is sending their continuation: the observer keeps their old watch until it is sent.
    this.accountRecoveries = new Set()
    this.reviewedRecovery = null
    this.holdReleasePollMs = 300
    // Limit holds this engine pressed (`<session>@<limit_end.at>`): never a second Esc on one hold.
    this.pressedHolds = new Set()
    // Members whose last move ended unconfirmed, with their count of unconfirmed moves in a row (retryMoves).
    this.moveFailures = new Map()
    this.screenShareMs = screenShareMs
    this.screenReads = new Map() // `${session}:${history}` -> { at, read }: the last screen read, shared for SCREEN_SHARE_MS (audit F41)
    this.accountsUnsubscribe = accounts?.watch(force => {
      // Audit F21: a recorded input, intent, claim or seat record writes the registry on every delivery; the settings screens show only
      // limits, signed-out marks, seats and login stamps, so only a change of those (or a forced one) is announced.
      const shown = accounts.state ? JSON.stringify([accounts.state.limits, accounts.state.signedOut, accounts.state.seats, [...(accounts.tokenStamps ?? [])]]) : null
      if (force === true || shown === null || shown !== this.shownAccounts) {
        this.shownAccounts = shown
        this.activity.emitChange({ all: false, topics: ['accounts'], botIds: [], roomIds: [] })
      }
      // harness-accounts.md "Triggers": only limits, signedOut, or a slot's observed token stamp review every member;
      // inputs, intents, claims and seat records write the registry too, and a review on each of them reran every member's recovery many times a minute (11-26 OOM).
      const reviewed = accounts.state
        ? JSON.stringify([accounts.state.limits, accounts.state.signedOut, [...(accounts.tokenStamps ?? [])]])
        : Symbol('unknown')
      if (reviewed === this.reviewedRegistry) return
      this.reviewedRegistry = reviewed
      // limit-wait.md: held deliveries are released by this change and ask again; a cut turn stays until its home is free.
      for (const botId of this.limitWaits?.keys() ?? []) this.clearLimitWait(botId, 'ACCOUNTS_CHANGED')
      void this.reviewAccounts()
    }) ?? null
    this.limitWaits = new Map() // botId -> { bot, resetAt, state, key, at } (limit-wait.machine.json); no entry = none
    this.unconfirmedJobs = new Map() // job -> {botId, session, seq, retire}: accepted deliveries whose completion is unknown
    this.seatViewShadow = new SeatViewShadow()
    this.workState = new CurrentWork({ now, activityPath, reportActivity: () => this.reportError({ code: 'RESTART_ACTIVITY_UNAVAILABLE', module: 'execution' }), notify: id => { this.activity.emit({ bot: { id } }) }, ended: id => this.#stampEnded(id), observed: () => this.retireSettledUnconfirmed() })
    this.restarts = new Map()
    // Bots whose record this transport closed without hibernating; wakeNow need not observe them (see changeSession).
    this.plainClosed = new Set()
    this.sessionState = new BotSessionState({
      assertWorkAllowed: () => this.assertWorkAllowed(),
      call: (name, args, options) => this.client.call(name, args, options),
      invalidateRunning: () => this.dropSessions(),
      seatChange: session => {
        const settle = [this.seatFeed?.setAside(session), ...(this.remoteSeats?.routes?.setAside?.(session) ?? [])].filter(Boolean)
        return (ok, launchId) => { for (const done of settle) done(ok, launchId) }
      },
      invalidateWork: (id, options) => { this.workState.invalidate(id, options); this.backgroundSummary?.invalidate(id) },
      activity: {
        configuration: id => this.activity.configurationChanges.has(id),
        waking: id => this.activity.waking.has(id),
        hasJobs: id => this.activity.hasJobs(id),
        idle: id => this.activity.idle(id),
      },
    })
    // Aitermへ向く処理（execution-transport）に渡す席の窓口。transport全体ではなく、使う操作だけ。
    const transport = this
    this.seat = {
      sessionState: this.sessionState,
      // An engine handover may replace the registry with the predecessor's live one.
      get activity() { return transport.activity },
      requestStop: (sessions, options) => this.requestStop(sessions, options),
      session: bot => this.session(bot),
      observe: bot => this.observe(bot),
      wake: (bot, options) => this.wake(bot, options),
      imageFiles: (images, files) => this.imageFiles(images, files),
      removeTemporaryImages: files => this.removeTemporaryImages(files),
    }
    // Compatibility references share the components' actual state, never copies.
    this.sessions = this.sessionState.sessions
    this.stopVersions = this.sessionState.stopVersions
    this.stopSessions = this.sessionState.stopSessions
    this.sessionChanges = this.sessionState.sessionChanges
    this.active = this.activity.active
    this.jobs = this.activity.jobs
    this.watches = this.activity.watches
    this.followedTurns = this.activity.followedTurns
    this.configurationChanges = this.activity.configurationChanges
    this.dispatches = this.activity.dispatches
    this.waking = this.activity.waking
  }

  get executionStopping() { return this.sessionState.stopping }
  set executionStopping(value) { this.sessionState.stopping = value }

  async isRunning(bot, options) {
    return (await this.runningBots([bot], { ...options, refreshRemote: true })).has(bot.id)
  }

  // The roster uses the last remote observation. A fresh read can wait for a terminal through the MCP timeout.
  // The held list of local seats (localSessions) answers local members. Operational checks can read unobserved remote seats.
  async runningBots(bots, { liveOnly = false, refreshRemote = liveOnly } = {}) {
    const remote = bots.filter(isRemoteBot), local = bots.filter(bot => !isRemoteBot(bot))
    // remote-seat.md "Seat liveness": liveOnly asks the row's current_command (a hibernated seat is listed but not live); the roster's online stays listed.
    const listed = bot => liveOnly ? this.workState.live(bot.id, this.session(bot)) : this.workState.listed(bot.id, this.session(bot))
    const unread = refreshRemote ? remote.filter(bot => listed(bot) === null) : []
    const [sessions] = await Promise.all([local.length ? this.localSessions({ liveOnly }) : new Set(),
      unread.length ? this.seatTurns(unread).catch(() => null) : null])
    return new Set([...local.filter(bot => sessions.has(this.session(bot))), ...remote.filter(bot => listed(bot) === true)].map(bot => bot.id))
  }

  // Owner 2027-01-01: the list of local seats is held, not asked for again by every reader. Every list BellTeam reads anyway
  // replaces it (the patrol's, #seatTurns), and it is dropped when BellTeam itself starts or ends a seat (dropSessions).
  // A seat Aiterm ends alone is seen by the next patrol; with no patrol (an Aiterm without seat turns) it is read again after sessionsHeldMs.
  async localSessions({ liveOnly = false } = {}) {
    const held = this.heldSessions
    if (held && Date.now() - held.at < this.sessionsHeldMs) return held[liveOnly ? 'live' : 'all']
    const version = this.sessionsVersion, at = Date.now()
    const pending = this.runningSnapshot ??= Promise.resolve().then(() => this.client.call('pty_list'))
      .then(result => {
        const rows = result?.structuredContent?.sessions
        // An Aiterm that answers in text: one "id<TAB>command" line per seat.
        return this.holdSessions(Array.isArray(rows) ? rows : textResult(result).split('\n').filter(Boolean).map(line => {
          const [session_id, current_command] = line.split('\t')
          return { session_id, current_command }
        }), version, at)
      })
    try { return (await pending)[liveOnly ? 'live' : 'all'] }
    finally { if (this.runningSnapshot === pending) this.runningSnapshot = null }
  }

  // A list read before BellTeam started or ended a seat is not kept: it may lack that change.
  holdSessions(rows, version, at) {
    const all = new Set(), live = new Set()
    for (const row of rows) {
      if (typeof row?.session_id !== 'string' || !row.session_id) continue
      all.add(row.session_id)
      if (!dormantSeats.has(row.current_command)) live.add(row.session_id)
    }
    if (version === this.sessionsVersion) this.heldSessions = { all, live, at }
    return { all, live }
  }

  dropSessions() {
    this.runningSnapshot = this.heldSessions = null
    this.sessionsVersion++
    this.sessionsDroppedAt = Date.now()
  }

  // While the observer runs, seat rows come from a waiting pty_list per machine, not from a timed read. onChange = rows changed.
  startSeatFeed(onChange) {
    const feed = (base, held = false) => new SeatFeed({ mark: () => ++this.workState.seq, onChange, held,
      call: async (args, { meta, ...options }) => this.client.call('pty_list', { ...await base(), include: ['turn', 'own_work'], ...args },
        { meta: meta ?? CALLER_META, ...options }) })
    this.seatFeed = feed(() => ({}))
    this.remoteSeats?.routes?.startFeeds?.(route => feed(async () => ({ remote: (await route()).remote }), true))
  }

  async stopSeatFeed() {
    const feed = this.seatFeed
    this.seatFeed = null
    await Promise.all([feed?.stop(), this.remoteSeats?.routes?.stopFeeds?.()])
  }

  // 履歴表示もscreen captureを使い、配送の共有読取位置を進めない。
  // a471 (screen-observation.md): `machine` = the seat was launched in machine mode, read from BellTeam's own launch record (no native call).
  // Audit F41: terminals watching the same seat share one read for 500 ms (each polls once a second); a screen key or approval answer drops it.
  screen(bot, options = {}) {
    const key = `${this.session(bot)}:${options.history === true}`, hit = this.screenReads.get(key), at = Date.now()
    if (hit && at - hit.at < this.screenShareMs) return hit.read
    const read = this.readScreen(bot, options)
    this.screenReads.set(key, { at, read })
    return read
  }

  async readScreen(bot, { history = false } = {}) {
    let result
    try {
      const acp = await this.seatAcpEvidence(bot, { observe: true, options: INSPECT_READ })
      if (acp) {
        const { observation } = acp
        const machine = observation?.harness === acp.harness
        return { online: machine && observation.exists === true && observation.pane_alive === true && observation.harness_alive !== false, screen: '', machine }
      }
      result = await this.client.call('pty_read', {
        session_id: this.session(bot), screen: true, raw: true, timeout: 0, lines: history ? 10000 : 40,
      }, INSPECT_READ)
    } catch (error) {
      console.error('Screen read failed', error)
      return { online: false, screen: '', machine: false }
    }
    const machine = (await this.readRuntimeLaunches())[this.session(bot)]?.machine === true
    return { online: true, screen: cleanScreen(textResult(result), history ? 10000 : 25), machine }
  }

  // N5 screen input (screen-input.md): one Owner key or approval answer into the seat the screen view shows.
  // machine-stream.md: after an engine start, every listed machine seat gets its reader again (it reads its cursor from conversation).
  // A remote seat, or a terminal that connects later, is offered by the seat-view reads (#seatTurns).
  async resumeMachineStreams() {
    if (!this.machineStreams.port) return
    this.machineStreams.open()
    const readAt = this.machineStreams.beginRead()
    await this.#offerMachineStreams((await this.client.call('pty_list')).structuredContent?.sessions, readAt)
  }

  // One filter for both reads: the Bot's current main session, a machine launch record, a row that is running.
  async #offerMachineStreams(rows, readAt) {
    if (!this.machineStreams.port || !Array.isArray(rows)) return
    const launches = await this.readRuntimeLaunches()
    for (const row of rows) {
      try {
        const seat = launches[row?.session_id], bot = seat?.machine === true && seat.botId ? this.resolveBot?.(seat.botId) : null
        // A hibernated row has no stream to read; its reader starts when it is listed running again.
        if (bot && this.session(bot) === row.session_id && !dormantSeats.has(row.current_command)) this.machineStreams.resume(bot, row.session_id,
          { harness: row.harness, launchId: row.launch_id }, readAt)
      } catch (error) { process.stderr.write(`BellTeam machine stream resume: ${row?.session_id}: ${error?.message}\n`) }
    }
  }

  // machine-stream.md: the Owner's answer lines (conversation builds them) go to the seat unchanged; Aiterm's result or error comes back as is.
  async streamSend(bot, { lines, expected_launch_id } = {}) {
    if (!Array.isArray(lines) || lines.length < 1 || lines.length > 20 || lines.some(line => !line || typeof line !== 'object' || Array.isArray(line)))
      throw Object.assign(new Error('STREAM_SEND_INVALID'), { code: 'STREAM_SEND_INVALID', status: 400 })
    const session_id = this.session(bot)
    if (expected_launch_id === undefined) return (await this.client.call('stream_send', { session_id, lines })).structuredContent
    if (typeof expected_launch_id !== 'string' || !/^[a-f0-9]{32}$/u.test(expected_launch_id))
      throw Object.assign(new Error('STREAM_SEND_INVALID'), { code: 'STREAM_SEND_INVALID', status: 400, effect: 'not_started' })
    const unknown = cause => Object.assign(new Error('STREAM_SEND_OUTCOME_UNKNOWN', { cause }),
      { code: 'STREAM_SEND_OUTCOME_UNKNOWN', effect: 'possible', status: 502 })
    let receipt
    try { receipt = (await this.client.call('stream_send', { session_id, lines, expected_launch_id })).structuredContent }
    catch (error) { if (error?.effect === 'not_started') throw error; throw unknown(error) }
    if (receipt?.schema !== 'aiterm.stream-send.v1' || receipt.session_id !== session_id || receipt.launch_id !== expected_launch_id
      || receipt.accepted !== lines.length || !Array.isArray(receipt.items) || receipt.items.length !== lines.length
      || lines.some((line, index) => {
        const item = receipt.items[index]
        if (!item || typeof item.type !== 'string' || item.type !== line.type) return true
        if (line.type === 'user') return typeof line.uuid === 'string' && item.uuid !== line.uuid
        const id = line.type === 'control_response' ? line.response?.request_id : line.request_id
        const response = line.type === 'response' || line.type === 'control_response'
        return response ? (typeof id !== 'string' || !id || item.request_id !== id)
          : typeof id === 'string' && item.request_id !== id
      }))
      throw unknown()
    return receipt
  }

  async streamSendBound(bot, input) {
    if (input?.expected_launch_id === undefined)
      throw Object.assign(new Error('STREAM_SEND_INVALID'), { code: 'STREAM_SEND_INVALID', status: 400, effect: 'not_started' })
    return this.streamSend(bot, input)
  }

  // remote-seat.md "Reading an image the remote seat saved" (a521): one image file on the seat's terminal, chunked, no wake and no relaunch.
  // A path in a terminal clone's folder is read through that clone's seat (the main one may not be launched).
  async readSeatImage(bot, path, maxBytes) {
    const fail = code => Object.assign(new Error(code), { code })
    const session = this.cloneSeats.sessionAt(bot.id, path) ?? this.session(bot)
    if (!session) throw fail('IMAGE_REMOTE_READ_UNAVAILABLE')
    if (typeof path !== 'string' || !path || !(maxBytes > 0)) throw fail('IMAGE_FILE_INVALID')
    const parts = []
    let offset = 0, total = 0, sha256 = null
    try {
      do {
        const chunk = (await this.client.call('image_read', { session_id: session, path, offset, length: IMAGE_READ_CHUNK })).structuredContent
        if (typeof chunk?.chunk_base64 !== 'string' || !Number.isSafeInteger(chunk.total_bytes) || chunk.offset !== offset
          || (offset > 0 && (chunk.total_bytes !== total || chunk.sha256 !== sha256))) throw fail('IMAGE_REMOTE_READ_UNAVAILABLE')
        if (chunk.total_bytes > maxBytes) throw fail('IMAGE_FILE_TOO_LARGE')
        if (offset === 0) { total = chunk.total_bytes; sha256 = chunk.sha256 }
        const bytes = Buffer.from(chunk.chunk_base64, 'base64')
        if (!bytes.length && offset < total) throw fail('IMAGE_REMOTE_READ_UNAVAILABLE')
        parts.push(bytes); offset += bytes.length
      } while (offset < total)
    } catch (error) {
      throw fail(IMAGE_READ_CODES[error?.aitermErrorCode] ?? (IMAGE_READ_FINAL.has(error?.code) ? error.code : 'IMAGE_REMOTE_READ_UNAVAILABLE'))
    }
    const image = Buffer.concat(parts)
    if (image.length !== total || createHash('sha256').update(image).digest('hex') !== sha256) throw fail('IMAGE_REMOTE_READ_UNAVAILABLE')
    return image
  }

  async screenKey(bot, key) {
    this.screenReads.clear()
    if (!SCREEN_KEYS.has(key)) throw screenFailure('SCREEN_KEY_INVALID', 400)
    if (!await this.isRunning(bot)) throw screenFailure('SCREEN_SEAT_ABSENT', 409)
    try { await this.client.call('pty_key', { session_id: this.session(bot), key }) }
    catch { throw screenFailure('SCREEN_INPUT_FAILED', 502) }
    return { key, outcome: 'accepted' }
  }

  // running: the seat-approvals tick read the seat as listed in its one list for the tick (N watched Bots were N pty_list per tick).
  async screenApproval(bot, { action, decision, promptDigest, running = false } = {}) {
    this.screenReads.clear()
    const tool = { claude: 'claude_approval', codex: 'agent_approval' }[bot.harness]
    const digest = value => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value)
    if (action === 'respond' && (!['approve_once', 'deny'].includes(decision) || !digest(promptDigest))) throw screenFailure('SCREEN_APPROVAL_INVALID', 400)
    if (!['inspect', 'respond'].includes(action)) throw screenFailure('SCREEN_APPROVAL_INVALID', 400)
    if (!(action === 'inspect' && running === true) && !await this.isRunning(bot)) throw screenFailure('SCREEN_SEAT_ABSENT', 409)
    if (!tool) {
      if (action === 'inspect') return { status: 'none' }
      throw screenFailure('SCREEN_APPROVAL_UNSUPPORTED', 422)
    }
    const session_id = this.session(bot)
    if (action === 'inspect') {
      let result
      // No dialog on screen comes back as a tool refusal; the view then shows only the key bar.
      // An engine that may not call the tool is not "no dialog": EXECUTION_REQUEST_INVALID reaches the HTTP layer (503 SCREEN_INPUT_UNAVAILABLE).
      try { result = (await this.client.call(tool, { action: 'inspect', session_id }))?.structuredContent } catch (error) { if (error?.code === 'EXECUTION_REQUEST_INVALID') throw error; return { status: 'none' } }
      if (result?.status !== 'approval_required' || !digest(result.prompt_digest) || !Array.isArray(result.choices)) return { status: 'none' }
      // seat-approvals.md: Codex's agent_approval also names what it asks (prompt, kind); the Owner's entry shows them.
      return { status: 'approval_required', promptDigest: result.prompt_digest,
        choices: result.choices.filter(choice => ['approve_once', 'deny'].includes(choice?.decision) && typeof choice.label === 'string')
          .map(choice => ({ decision: choice.decision, label: choice.label.slice(0, 200) })),
        ...(typeof result.prompt === 'string' && result.prompt ? { prompt: result.prompt.slice(0, 2000) } : {}),
        ...(typeof result.kind === 'string' && result.kind ? { kind: result.kind.slice(0, 100) } : {}) }
    }
    let result
    try { result = (await this.client.call(tool, { action: 'respond', session_id, approval_choice: decision, observed_prompt_digest: promptDigest }))?.structuredContent }
    catch (error) { throw error?.code === 'EXECUTION_REQUEST_INVALID' ? error : screenFailure('SCREEN_APPROVAL_CHANGED', 409) }
    if (result?.status !== 'submitted') throw screenFailure('SCREEN_INPUT_FAILED', 502)
    return { status: 'submitted', decision }
  }

  async ensure(bot) {
    this.assertWorkAllowed()
    const version = this.captureStopVersion(bot)
    this.requireStopVersion(bot.id, version)
    const running = await this.isRunning(bot)
    this.requireStopVersion(bot.id, version)
    if (running) return this.session(bot)
    return this.wake(bot)
  }

  memberOperation(bot, operation, { membersLease, expected } = {}) {
    return this.membersAdmission.withLease(async lease => {
      await this.requireMember(bot, { membersLease: lease })
      this.membersAdmission.assertLease(lease)
      return operation(lease)
    }, { lease: membersLease, expected })
  }

  wake(bot, options = {}) {
    this.assertWorkAllowed()
    const version = this.captureStopVersion(bot)
    // setup.sh待ちはmembers leaseを取る前に行う。起動直後の一斉wakeでlease枠を埋めない。
    const ready = options.membersLease ? null : this.client.environmentReady?.(bot.project)
    const pending = Promise.resolve(ready).then(() => this.memberOperation(bot, async membersLease => {
      this.requireStopVersion(bot.id, version)
      this.sessionState.launchIssued.delete(bot.id)
      const waking = this.wakeNow(bot, { ...options, membersLease }).finally(() => this.sessionState.launchIssued.delete(bot.id))
      return this.activity.waking.track(bot.id, waking)
    }, options))
    return options.job ? this.untilJobStopped(bot, options.job, pending) : pending
  }

  // A stopped delivery whose wake never issued its launch has nothing to wait for: end it as BOT_STOPPED (no receipt, no resend) so the
  // seat's FIFO moves on. Once agent_launch was issued the wake is still awaited (a late launch must be closed, not overlapped).
  untilJobStopped(bot, job, pending) {
    return new Promise((resolve, reject) => {
      pending.then(resolve, reject)
      const stop = () => { if (!this.sessionState.launchIssued.has(bot.id)) reject(stoppedError()) }
      if (job.controller.signal.aborted) stop(); else job.controller.signal.addEventListener('abort', stop, { once: true })
    })
  }

  // a505c (memory-budget.md): while the container's memory is full, a Lattice sweep prompt that would start a cold seat is refused. The sweep
  // asks again next minute, so there is no line. Anything else (Owner, members, rooms, calls, other schedules) is never refused (11-07 ruling).
  async refuseSweepUnderPressure(job) {
    if (job.info?.from !== 'scheduler' || !SWEEP_PROMPT.test(job.info.message ?? '') || !await this.launchGate?.tight()) return
    this.launchGate.record?.refusal()
    job.deliveryStage = 'BOT_MEMORY_PRESSURE'
    throw Object.assign(new Error('BOT_MEMORY_PRESSURE'), { code: 'BOT_MEMORY_PRESSURE', status: 503, effect: 'not_started',
      executionError: { schema: 'aiterm.execution-error.v1', code: 'EXECUTION_BUSY', effect: 'not_started', follow_up: 'none' } })
  }

  // agent_launch already answered ready, so a refused mode leaves a running seat without the requested policy; the next ordinary
  // delivery would run input on it. Close it (the generic cleanup needs error.launch, which this error does not carry).
  async applyModesOrClose(bot, session_id, harness, modes) {
    try { return await applyModes(this.client, session_id, harness, modes) } catch (error) {
      await this.changeSession(bot, 'pty_close', { session_id }).catch(closeError => process.stderr.write(`BellTeam Aiterm: モード未成立の席を閉じられませんでした: ${bot.id}: ${closeError.message}\n`))
      throw error
    }
  }

  savedModes(bot) {
    const saved = this.resolveBot?.(bot.id) ?? bot
    return { interactionMode: saved.interactionMode ?? 'default', runtimeMode: saved.runtimeMode ?? 'turbo' }
  }

  // After every launch/resume, before input. Plan/Supervised stay strict; the Turbo baseline never refuses the seat.
  // The modes are read again after each read-back: set_modes does not wait for a wake in flight.
  async applySavedModes(bot, session_id, harness, { turbo = true } = {}) {
    for (let modes = this.savedModes(bot); ;) {
      if (modes.interactionMode === 'plan' || modes.runtimeMode === 'supervised') await this.applyModesOrClose(bot, session_id, harness, modes)
      // A terminal's own Codex config may ask for approvals that nobody answers; the server's says never (harness-config.mjs).
      else if (turbo && (ASKING_ACP.has(harness) || harness === 'codex-machine' && isRemoteBot(bot))) await within(applyModes(this.client, session_id, harness, modes), TURBO_CONTROL_LIMIT_MS).catch(turboFailed(bot))
      else return
      const now = this.savedModes(bot)
      if (now.interactionMode === modes.interactionMode && now.runtimeMode === modes.runtimeMode) return
      modes = now
    }
  }

  // Around a delivery to a Turbo cursor/grok machine seat; never throws. Before the send a local hibernated record is resumed
  // (a bare pty_send would restart its host asking); a live seat that still asks is told again (auto_approve only: a turn may run).
  async keepTurbo(bot, session, { beforeSend = false } = {}) {
    try {
      const turbo = () => this.savedModes(bot).runtimeMode === 'turbo'
      if (!turbo()) return
      const record = (await this.readRuntimeLaunches())[session]
      // A machine-only harness is recorded under its machine name, the others under their own.
      if (!record?.machine || !ASKING_ACP.has(record.harness) && !ASKING_ACP.has(OPTIONAL_ACP.get(baseHarness(record.harness)))) return
      if (beforeSend) {
        const observed = await this.observeForDispatch(bot)
        if (observed?.exists !== true) return
        if (observed.state === 'hibernated') {
          if (!isRemoteBot(bot)) await this.resumePreviouslyActive(bot, { harness: record.harness, sessionId: session, launchId: record.launchId })
          return
        }
      }
      await within((async () => {
        const effective = (await this.client.call('stream_read', { session_id: session, max_lines: 1, wait_ms: 200 }))?.structuredContent?.state?.effective
        if (effective?.auto_approve !== false || !turbo()) return
        await this.client.call('stream_send', { session_id: session, lines: [autoApproveLine(true)] })
        if (!turbo()) await this.client.call('stream_send', { session_id: session, lines: [autoApproveLine(false)] })
      })(), TURBO_CONTROL_LIMIT_MS)
    } catch (error) { turboFailed(bot)(error) }
  }

  localSeatMcpArgs(bot, harness) {
    if (!MACHINE_ROWS.get(harness)?.seatMcpAtLaunch || isRemoteBot(bot) || !this.localSeatMcp) return {}
    // code-mode.md: runtime's port names the gateway whose manifest it wrote; null (switched off, or a harness it keeps direct) = today's entries.
    const id = codeModeHarness(bot, harness)
    const gateway = id ? this.localSeatMcp.codeMode?.(bot, id) : null
    if (gateway) return { mcp_config: { mcpServers: { codemode: { ...gatewayEntry(gateway), replace: true } } } }
    const origin = `http://127.0.0.1:${this.localSeatMcp.internalPort}`
    const entry = path => ({ type: 'http', url: origin + path, headers: SEAT_MCP_LAUNCH_HEADERS, replace: true })
    return { mcp_config: { mcpServers: {
      bellteam: entry('/mcp'),
      ...(this.localSeatMcp.callBridgeEnabled() ? { 'call-bridge': entry('/mcp/call-bridge') } : {}),
    } } }
  }

  // null for a harness without fuels; a refused fuel throws before anything is prepared (opencode-seat.md).
  async launchFuel(use) {
    const name = HARNESS_TABLE[use.harness]?.launchSet
    return name ? LAUNCH_SETS[name](use.model, this.openCode) : null
  }

  // opencode-parity.md "One launch set for main and clone". `machine` is the machine harness this launch picks itself
  // (null = the member's own, or claude's and codex's default); `record` is what a later staleness check compares, read after the launch.
  launchSet(use, machine, { fuel = null, setupTest = false, fast = true } = {}) {
    const row = MACHINE_ROWS.get(machine)
    return {
      args: {
        // Fast is off by default (Owner 2026-10-12): always a boolean, so a shared setting cannot turn it on.
        ...(fast && (!row || row.machineTakesFast) ? { fast: use.fastMode === true } : {}),
        ...(machine ? { harness: machine } : {}),
        ...this.localSeatMcpArgs(use, machine),
        ...(row?.autoApproveAtLaunch && !setupTest ? { auto_approve: use.runtimeMode !== 'supervised' } : {}),
        ...(fuel ? { allowed_providers: [fuel.provider] } : {}),
      },
      privateEnv: fuel?.privateEnv ?? null,
      record: () => ({ ...(fuel ? { fuelModel: use.model } : {}), ...(fuel?.fuel === 'credit' ? { keyRevision: fuel.used.revision ?? null } : {}) }),
    }
  }

  async wakeNow(bot, { setupTest = false, execution = null, membersLease, admissionCheck, sessionName = null, job = null, allowFreshAcp = true, priorObservation = undefined } = {}) {
    if (!membersLease) return this.memberOperation(bot, lease => this.wakeNow(bot, { setupTest, execution, membersLease: lease, admissionCheck, sessionName, job, allowFreshAcp, priorObservation }))
    this.membersAdmission.assertLease(membersLease)
    // gw05: no Aiterm session to launch; the login and the driver are judged per turn (gemini-web-seat.md "Entry points").
    // A fallback session is an Aiterm seat; a fallback name with no live plan (the home model changed) returns to the home name.
    if (this.geminiWebSeats.owns(bot)) {
      const name = sessionName ?? this.session(bot)
      if (!fallbackSession(bot.id, name)) return this.session(bot)
      if (!await this.currentFallback(bot, name)) {
        await this.updateSession(bot.id, bot.id, { membersLease })
        this.sessions.set(bot.id, bot.id)
        this.activity.emitChange({ all: false, topics: ['bots'], botIds: [bot.id], roomIds: [] })
        return bot.id
      }
    }
    // a505d (memory-budget.md): the one place every cold launch and resume passes; a Lattice sweep prompt is refused here while memory is full.
    if (job) await this.refuseSweepUnderPressure(job)
    const version = this.captureStopVersion(bot)
    await this.requireAccess({ setupTest, botId: bot.id })
    await mkdir(bot.project, { recursive: true })
    const currentSession = this.session(bot)
    const boundSession = execution?.reservation.target.session_id ?? sessionName
    const fallback = setupTest ? null : boundSession
      ? (await this.readRuntimeLaunches())[boundSession]?.fallback : await this.currentFallback(bot, currentSession)
    const legacyResume = !setupTest && !fallback && codexAccountSession(bot.id, boundSession)
    if (fallback) bot = fallbackBot(bot, fallback)
    else if (legacyResume) bot = { ...bot, harness: 'codex', model: null, reasoningEffort: null, fastMode: undefined }
    const crossedProvider = !boundSession && !fallback && fallbackSession(bot.id, currentSession)
    const harness = HARNESS.get(bot.harness)
    if (!harness) throw Object.assign(new Error(`HARNESS_UNSUPPORTED: ${bot.harness}`), { code: 'HARNESS_UNSUPPORTED', effect: 'not_started' })
    const antigravity = harness === 'antigravity-machine', opencode = harness === OPENCODE_MACHINE
    // opencode-seat.md: the fuel is checked before anything is prepared.
    const fuel = await this.launchFuel(bot)
    // a451: a local seat whose CLI is not ready is refused before anything is prepared; remote terminals run their own CLI.
    if (!isRemoteBot(bot)) this.requireCli(bot)
    // Audit F20: the slot choice only reads accounts state; it runs beside the startup preparation instead of after it.
    const accountRead = harness === 'claude-code' && this.accounts ? this.accounts.selection('claude', bot.model) : null
    accountRead?.catch(() => {})
    const shortTermMemory = isRemoteBot(bot) && this.remoteSeats
      ? await this.remoteSeats.handoffContext(bot.id) : await this.handoffContext(bot.project)
    const startupRules = await this.prepareStartup(bot, shortTermMemory, { membersLease })
    this.membersAdmission.assertLease(membersLease)
    // fresh-wake-after-cache (Owner 2026-11-28, 2026-12-30): a hibernated Claude seat over 200K tokens, or long and past its 1-hour prompt cache, starts fresh from Throughline memory.
    // Its observation is reused below so one wake observes once.
    const staleSeen = !boundSession && !crossedProvider && harness === 'claude-code' ? await this.discardStaleHibernated(bot, version, () => {
      this.membersAdmission.assertLease(membersLease)
      admissionCheck?.()
    }, priorObservation) : undefined
    const runtime = await this.captureLaunchRuntime()
    // Protects the wrong target: a terminal-bound member never starts in the server folder. Exit: an engine with the
    // terminals ports (next body start) drains the same queued ID.
    if (isRemoteBot(bot) && !this.remoteSeats) throw Object.assign(new Error('TERMINALS_UNAVAILABLE'), { code: 'TERMINALS_UNAVAILABLE', effect: 'not_started', status: 503 })
    const launchOptions = this.client.launchOptions
      ? await this.client.launchOptions(bot.project, runtime) : { env: await loadBotEnvironment(bot.project) }
    let launch
    const activeRecord = (await this.readRuntimeLaunches())[boundSession ?? currentSession]
    const keepCodexMachine = harness === 'codex-cli' && !crossedProvider && activeRecord?.harness === harness && activeRecord.machine === true
    const acp = OPTIONAL_ACP.get(harness)
    const reservedFallback = fallback && fallbackSession(bot.id, currentSession) && activeRecord?.generation === null
      && !Object.hasOwn(activeRecord, 'launchId')
    // Codex takes the machine harness on a terminal too: a TUI there follows the terminal's approval config, which nobody answers.
    const remoteTui = Boolean(acp) && isRemoteBot(bot) && !reservedFallback
    const firstWake = allowFreshAcp && !setupTest && (!boundSession || boundSession === currentSession)
      && (reservedFallback || !activeRecord && currentSession === bot.id && !remoteTui)
    const observeShared = (acp || (harness === 'codex-cli' && !legacyResume))
      && (!activeRecord || reservedFallback) && !setupTest && allowFreshAcp
      && (!boundSession || boundSession === currentSession) && !remoteTui
    const sharedObservation = observeShared
      ? (priorObservation !== undefined ? priorObservation : await this.observeForDispatch(bot, () => this.requireStopVersion(bot.id, version)))
      : null
    const observed = acp ? sharedObservation : null
    const keepAcp = acp && (recordUsesMachine(activeRecord, harness) || observed?.exists === true && observed.harness === acp)
    const freshAcp = acp && firstWake && (observed?.exists === false && observed.state === 'missing')
    const selectedAcp = MACHINE_ONLY.has(harness) ? harness : (keepAcp || freshAcp ? acp : null)
    const strictAcp = MACHINE_ONLY.has(harness) || keepAcp
    const codexObserved = harness === 'codex-cli' && !legacyResume ? sharedObservation : null
    // A record of another harness means the Bot was switched: its Codex seat is new (restartNow wakes without allowFreshAcp).
    const switchedToCodex = harness === 'codex-cli' && !legacyResume && !crossedProvider && !fallback && !setupTest
      && Boolean(activeRecord?.harness) && baseHarness(activeRecord.harness) !== 'codex-cli'
    const useCodexMachine = keepCodexMachine || switchedToCodex
      || (harness === 'codex-cli' && !legacyResume && (
        (codexObserved?.exists === true && codexObserved.harness === 'codex-machine')
        || (firstWake && codexObserved?.exists === false && codexObserved.state === 'missing')
      ))
    // harness-accounts.md: every seat runs on the 1st root; a 2nd seat differs only in the login the CLI gets (env token).
    const account = accountRead ? await accountRead : null
    let remote = null, issuedLaunch = false, machineLaunched = false, counted = null
    // remote-seat.md "... MCP servers across a resume": the terminal definitions and user-tool names the accepted launch carried.
    let sentMcp = {}, set
    try {
      this.requireStopVersion(bot.id, version)
      admissionCheck?.()
      // a505c (memory-budget.md): every cold launch of a container seat counts for the next 30 s, so a refusal sees what is about to be used.
      // A terminal seat runs on the terminal, not in this container; a launch that fails is taken back below (Z220 11/27: failing terminal launches filled the window).
      counted = isRemoteBot(bot) ? null : this.launchGate?.launched() ?? null
      set = this.launchSet(bot, selectedAcp, { fuel, setupTest, fast: !legacyResume })
      let launchArgs = {
        harness,
        cwd: bot.project,
        // An account seat (harness-accounts.md) keeps its own name; any other fresh launch uses the Bot id as before.
        session_name: boundSession ?? (crossedProvider ? accountSessionName(bot.id, account?.slot ?? '1st')
          : currentSession.startsWith(`${bot.id}-`) ? currentSession : bot.id),
        trust_project: true,
        ...(bot.model ? { model: bot.model } : {}),
        ...(bot.reasoningEffort ? { reasoning_effort: bot.reasoningEffort } : {}),
        ...(legacyResume ? { require_existing_resume: true } : {}),
        ...claudeLaunch(harness),
        ...(useCodexMachine ? { harness: 'codex-machine' } : {}),
        ...set.args,
      }
      // remote-seat.md (one launch path): a member bound to a terminal gets the terminal target, its folder, the launch context
      // and the seat MCP config on the same agent_launch; the existing checkpoint reruns after that async preparation.
      // One login per slot (harness-accounts.md 2026-11-11): every slot passes its login; legacy 1st adds nothing in the launcher.
      let claudeLogin = account?.slot ?? null
      const baseArgs = launchArgs
      const remoteOptions = { shortTermMemory, context: { membersLease }, slot: account?.slot ?? null, harness, deferRoute: true }
      if (isRemoteBot(bot)) {
        remote = await this.remoteSeats.prepare(bot, launchArgs, remoteOptions)
        launchArgs = remote.args
        claudeLogin = remote.claudeLogin
        this.membersAdmission.assertLease(membersLease)
        this.requireStopVersion(bot.id, version)
        admissionCheck?.()
      }
      issuedLaunch = true
      let codeModeSkipped = null, machineSkipped = null, baseCallerContext = null
      // delivery-details.md (BugHub 3beb1932-r11): a local hibernated record is resumed with its saved env names, so no env_vars are sent.
      let resumeSavedEnv = false
      // A record this transport just closed (no hibernate) is gone: nothing to resume, so no extra pty_observe.
      // Read once: a wake that never reached agent_launch must not leave the skip behind.
      const closedHere = this.plainClosed.delete(bot.id)
      // An OpenCode resume always names its whole set (model, providers, key names), never the saved env names.
      if (!opencode && !isRemoteBot(bot) && !execution && !setupTest && !closedHere) {
        const seen = priorObservation !== undefined ? priorObservation : observeShared ? sharedObservation : staleSeen ?? await this.observeForDispatch(bot, () => this.requireStopVersion(bot.id, version))
        resumeSavedEnv = seen?.exists === true && seen.state === 'hibernated' && seen.session_id === launchArgs.session_name
          && baseHarness(seen.harness) === baseHarness(launchArgs.harness)
      }
      const attemptLaunch = args => {
        const invoke = plain => {
          this.membersAdmission.assertLease(membersLease)
          this.requireStopVersion(bot.id, version)
          admissionCheck?.()
          return this.changeSession(bot, 'agent_launch', plain, { ...launchOptions,
            ...(claudeLogin ? { claudeLogin } : {}), ...(remote ? { privateEnv: fuel?.privateEnv ? joinPrivateEnv(remote.privateEnv, fuel.privateEnv) : remote.privateEnv }
              : fuel?.privateEnv ? { privateEnv: fuel.privateEnv } : {}), ...(execution ? { execution } : {}),
            ...(resumeSavedEnv ? { resumeSavedEnv } : {}) })
        }
        const call = async plain => {
          if (baseCallerContext !== null) return invoke({ ...plain, append_system_prompt: baseCallerContext })
          try { return await invoke(plain) }
          catch (error) {
            baseCallerContext = await remote?.contextAfterRefusal?.(error) ?? null
            if (baseCallerContext === null) throw error
            return invoke({ ...plain, append_system_prompt: baseCallerContext })
          }
        }
        return strictAcp ? call(args)
          : launchWithMachine(args, call, name => { codeModeSkipped = name }, name => { machineSkipped = name })
      }
      // code-mode.md "Resume": grok/cursor machine resume their saved server set and ignore mcp_config, so the record keeps its mode.
      let savedSetMode = null
      const recorded = remote && selectedAcp && !antigravity && launchArgs.session_name === currentSession
        ? (await this.readRuntimeLaunches())[currentSession] : null
      if (recorded && (recorded.codeMode || remote.gatewayAvailable)) {
        const seen = await this.observeForDispatch(bot, () => this.requireStopVersion(bot.id, version), remote.route?.remote)
        if (seen?.state === 'hibernated') savedSetMode = recorded.codeMode === true
      }
      // A resume must name the servers of its launch: on AGENT_RESUME_CONFLICT only, ask once more with the recorded names.
      const launchWith = async args => {
        const sent = (terminalMcp, userMcp, userDirect, codeMode) => ({ terminalMcp, userMcp,
          ...(userDirect.length ? { userDirect } : {}), ...(codeMode ? { codeMode: true } : {}) })
        sentMcp = sent(remote?.terminalMcp ?? {}, remote?.userMcp ?? [], remote?.userDirect ?? [], savedSetMode ?? hasGateway(args.mcp_config))
        try { return await attemptLaunch(args) } catch (error) {
          if (!remote || resumeRefusal(error) !== 'AGENT_RESUME_CONFLICT') throw error
          const record = (await this.readRuntimeLaunches())[args.session_name]
          const current = sentMcp
          // A record without userMcp does not know the names: keep this launch's.
          const saved = { terminalMcp: record?.terminalMcp ?? {}, userMcp: record?.userMcp ?? current.userMcp, userDirect: record?.userDirect ?? [], codeMode: record?.codeMode === true }
          const names = sent => JSON.stringify([[...new Set([...Object.keys(sent.terminalMcp), ...sent.userMcp])].sort(), [...sent.userDirect ?? []].sort(), sent.codeMode === true])
          // code-mode.md "Rollback": a gateway this terminal no longer offers cannot be named again, so the seat starts fresh below.
          if (names(saved) === names(current) || saved.codeMode && !remote.gatewayAvailable) throw error
          const terminalMcp = Object.fromEntries(Object.entries(saved.terminalMcp).map(([name, definition]) => [name, current.terminalMcp[name] ?? definition]))
          const mcpConfig = await remote.configFor(terminalMcp, saved.userMcp, { direct: saved.userDirect, codeMode: saved.codeMode })
          sentMcp = sent(terminalMcp, saved.userMcp, saved.userDirect, hasGateway(mcpConfig))
          return attemptLaunch({ ...args, mcp_config: mcpConfig })
        }
      }
      try { launch = await launchWith(launchArgs) } catch (error) {
        // BugHub 3beb1932-r11: Aiterm names no field of a resume refusal, so the inputs it compared are logged (names and settings only, no values of env).
        if (resumeRefusal(error)) {
          const { harness, model, reasoning_effort, fast, cwd, session_name } = launchArgs
          process.stderr.write(`BellTeam Aiterm: resume refused ${resumeRefusal(error)}: ${bot.id} ${JSON.stringify({ harness, model, reasoning_effort, fast, cwd, session_name, fallback: Boolean(fallback), env: error.launchEnvNames })}\n`)
        }
        if (remote && refusalName(error, ['SESSION_EXISTS'])) {
          issuedLaunch = false
          if (remote.route && job && !setupTest && !execution && !job.inputMayHaveStarted
            && launchArgs.session_name === currentSession && activeRecord?.botId === bot.id
            && activeRecord.target === seatTarget(bot, remote.args.cwd) && baseHarness(activeRecord.harness) === harness) {
            const check = () => {
              this.membersAdmission.assertLease(membersLease)
              this.requireStopVersion(bot.id, version)
              admissionCheck?.()
            }
            const existing = await this.observeForDispatch(bot, check, remote.route.remote)
            if (existing?.exists && existing.pane_alive === true && existing.harness_alive !== false
              && ['idle', 'busy'].includes(existing.state) && baseHarness(existing.harness) === harness
              && (!activeRecord.launchId || activeRecord.launchId === existing.launch_id)) {
              await remote.revoke()
              check()
              remote.registerRoute()
              this.seatHarnesses.set(bot.id, { session: currentSession, harness })
              this.remoteSeats.launched(bot, existing, { route: remote.route, cwd: remote.args.cwd })
              await this.recordRuntimeLaunch(currentSession, activeRecord, harness, {
                ...activeRecord, route: 'remote', launchId: existing.launch_id, machine: isMachineHarness(existing.harness),
              })
              return currentSession
            }
          }
          throw error
        }
        // delivery-details.md (a67): a launch that met a hibernated record of the same name whose resume Aiterm refused
        // (it answered) closes that record and starts fresh once; reached by every wake, also when the record was not observed.
        if (!execution && (!selectedAcp || antigravity) && resumeRefusal(error)) { // Grok/Cursor machine seats keep 'no close/retry after a failed saved wake'
          // A stop or admission change seen before the close keeps the hibernated record (its conversation) untouched.
          this.membersAdmission.assertLease(membersLease)
          this.requireStopVersion(bot.id, version)
          admissionCheck?.()
          process.stderr.write(`BellTeam Aiterm: hibernated seat not resumed, starting fresh: ${bot.id}: ${resumeRefusal(error)}\n`)
          await this.changeSession(bot, 'pty_close', { session_id: launchArgs.session_name,
            ...(remote?.route ? { remote: remote.route.remote } : {}) })
          // Closing a held remote seat revokes the credential of that name, so the fresh launch gets its own.
          if (remote) {
            issuedLaunch = false
            remote = await this.remoteSeats.prepare(bot, baseArgs, remoteOptions)
            launchArgs = remote.args
            claudeLogin = remote.claudeLogin
          }
          this.membersAdmission.assertLease(membersLease)
          this.requireStopVersion(bot.id, version)
          admissionCheck?.()
          issuedLaunch = true
          resumeSavedEnv = false // the record is closed: this launch is fresh and names its env
          launch = await launchWith(launchArgs)
        } else {
        // remote-seat.md R13: Aiterm's key agent was gone or older; load the key again and launch once more.
        // A seat launched on `remote` has no Aiterm-held credential to reload (the key lives in terminals' agent).
        if (!remote || remote.route || !KEY_RELOAD.has(error?.code)) throw error
        // Aiterm refused before contacting the terminal: nothing was launched with this seat credential yet.
        issuedLaunch = false
        const terminal = await remote.reloadKey()
        // The existing checkpoint again: a stop or admission change during the reload starts nothing.
        this.membersAdmission.assertLease(membersLease)
        this.requireStopVersion(bot.id, version)
        admissionCheck?.()
        issuedLaunch = true
        launch = await launchWith({ ...launchArgs, terminal })
        }
      }
      if (selectedAcp && !machineSkipped) requireAcpReceipt(launch?.structuredContent, launchArgs.session_name, selectedAcp)
      if (remote) {
        remote.registerRoute?.()
        await remote.activate?.()
        this.remoteSeats.launched(bot, launch?.structuredContent, { route: remote.route ?? null, cwd: remote.args.cwd })
      }
      if (remote && codeModeSkipped) this.remoteSeats.codeModeSkipped(bot, codeModeSkipped)
      // remote-seat.md "Claude machine mode": the fallback shows the plain notice; the next machine launch clears it.
      // An Aiterm that strips the unknown key starts a TUI seat and sends no receipt field: the same notice as a too-old terminal.
      if (isMachineLaunch(launchArgs) && !machineSkipped && !machineReceipt(launch, launchArgs)) machineSkipped = 'REMOTE_AITERM_TOO_OLD'
      if (machineSkipped) this.machineNotice(bot, machineSkipped)
      else this.machineNotices.delete(bot.id)
      machineLaunched = isMachineLaunch(launchArgs) && !machineSkipped
      if (machineLaunched) await this.applySavedModes(bot, launchArgs.session_name, launchArgs.harness, { turbo: !setupTest })
      if (account) void this.accounts.setSeat(bot.id, account.slot, account.stamp ?? null).catch(() => {})
      else if (fallback && this.accounts && !this.accounts.seatSlot(bot.id))
        void this.accounts.setSeat(bot.id, '1st', null).catch(() => {})
    } catch (error) {
      if (counted) this.launchGate.abandon?.(counted)
      if (remote && issuedLaunch) {
        if (refusalName(error, ['SESSION_EXISTS'])) issuedLaunch = false
        else remote.registerRoute?.()
      }
      // a451 N5: a local launch Aiterm answered with a failure while usage says installed: the CLI may be gone, so usage looks again once.
      if (!remote && issuedLaunch && !launch) error = await this.recheckedCliRefusal(bot) ?? error
      // A credential issued for a launch that was never issued is revoked; a launch possibly running keeps its own.
      // Aiterm's connectivity codes keep the message queued and arm terminals' observer (remote-seat.md "Pending delivery").
      if (remote) this.remoteSeats.launchFailed(bot, error)
      // Aiterm 0.70.116 masks it; the container log is its only home, so the next stopped start shows its screen.
      if (opencode && !error.openCodeRow) {
        const row = openCodeLaunchRow(bot.model, error)
        if (row) Object.assign(error = writable(error), { openCodeRow: row, publicMessage: row.text })
      }
      if (error?.startupScreenExcerpt) process.stderr.write(`BellTeam Aiterm: 起動で止まった席の画面（${bot.id}）:\n${error.startupScreenExcerpt}\n`)
      // TERMINAL_UNRESPONSIVE (a443): Aiterm may still have started the seat with this credential, so it is kept.
      if (remote && (!issuedLaunch || ['not_started', 'not_issued'].includes(error?.effect)) && error?.code !== 'TERMINAL_UNRESPONSIVE') await remote.revoke()
      // 起動の準備が終わらなかった席は、Aitermの端末だけが残る（認証が切れたCLIがサインインの画面で止まった時など。2026-10-05、Codex）。
      // 残すと席が「動いている」扱いになり、次の送信から起こし直せず、入力も受け付けない。BellTeamの席には、その画面へ答える人が居ない。
      // 残った端末を閉じて、次の送信がもう一度起こせるようにする。ここでは起こし直しも送り直しもしない（オーナー裁定 K-UTA3UC）。
      const leftover = error.launch?.session_id
      if (!execution && typeof leftover === 'string' && leftover) {
        try {
          await this.changeSession(bot, 'pty_close', { session_id: leftover })
        } catch (closeError) {
          process.stderr.write(`BellTeam Aiterm: 起動に失敗した席を閉じられませんでした: ${bot.id}: ${closeError.message}\n`)
        }
        const reason = error.launch.startup?.reason
        error.publicMessage ??= reason === 'startup_dialog'
          ? 'このBotを起動できず、メッセージは送信されませんでした。AIが起動時の画面で止まりました。AIの認証が切れている可能性があります。'
          : `このBotを起動できず、メッセージは送信されませんでした（${reason ?? '理由不明'}）。`
      }
      throw error
    }
    const session = launch.structuredContent?.session_id
    if (typeof session !== 'string' || !session) throw new Error(`AITERM_LAUNCH_RECEIPT_INVALID: ${bot.id}`)
    this.sessions.set(bot.id, session)
    this.seatHarnesses.set(bot.id, { session, harness })
    // rules-relaunch.md: the revision of the rules this launch read, so a later render can be told from it.
    const rules = remote ? remote.rules : startupRules
    await this.recordRuntimeLaunch(session, runtime, harness,
      { ...(/^[a-f0-9]{16}$/u.test(rules) ? { rules } : {}), ...(remote ? { target: seatTarget(bot, remote.args.cwd), botId: bot.id, launchId: launch.structuredContent.launch_id ?? null, ...(remote.route ? { route: 'remote' } : {}), ...sentMcp } : {}), ...(fallback ? { launchId: launch.structuredContent.launch_id ?? null } : {}), ...(machineLaunched ? { machine: true, botId: bot.id, launchId: launch.structuredContent.launch_id ?? null } : {}),
        // `settings` are the member's saved ones; a fallback step runs another model, so the fuel's model is recorded too.
        ...set.record(), settings: seatSettings(this.resolveBot?.(bot.id) ?? bot) })
    try {
      this.membersAdmission.assertLease(membersLease)
      await this.updateSession(bot.id, session, { membersLease })
      this.membersAdmission.assertLease(membersLease)
      // Aitermは、ファストモードにできなかった席も通常の速度で起こし、実際の状態を返す（利用枠が尽きた時など）。
      // 保存が「有効」のまま実際は通常の速度、という食い違いを残さないよう、保存を実際へ合わせる。
      if (!fallback && resumedRunningFastKept(bot, launch.structuredContent)) this.refastAfterResume(bot, session)
      else if (bot.fastMode === true && launch.structuredContent.fast === false) {
        const reason = launch.structuredContent.fast_error?.code
        process.stderr.write(`BellTeam Aiterm: ファストモードで起こせなかったため、通常の速度で起こしました: ${bot.id}${typeof reason === 'string' ? `（${reason}）` : ''}\n`)
        await this.updateFastMode(bot.id, false, { membersLease })
        this.membersAdmission.assertLease(membersLease)
      }
    } catch (error) {
      throw error
    }
    // machine-stream.md: the one reader of a confirmed machine main seat (a fork has none); idempotent per session.
    if (machineLaunched) this.machineStreams.start(bot, session, { harness: launch.structuredContent.harness, launchId: launch.structuredContent.launch_id })
    // configuration-lock.md: a new launch has no Aiterm lock; the Owner's switch is read fresh, a failure only logs.
    if ((this.resolveBot?.(bot.id) ?? bot).configurationLocked === true) await this.setConfigurationLock(bot, true)
    return session
  }

  // delivery-details.md "Stale verdict": why the hibernated record should not be resumed ('size' / 'age'). Every unknown resumes, so
  // nothing here can keep a seat from waking. `seen` is the observation taken, for the launch to reuse.
  async staleSeat(bot, observed = null) {
    if (isRemoteBot(bot) || !this.seatActivity) return {}
    let seen
    try {
      seen = observed ?? await this.observe(bot)
      if (seen?.state !== 'hibernated') return { seen }
      const { turns, lastCompletedAt } = await this.seatActivity(bot.project)
      if (!Number.isFinite(lastCompletedAt)) return { seen }
      if ((await this.readRuntimeLaunches())[this.session(bot)]?.contextTokens > FRESH_CONTEXT_TOKENS) return { seen, reason: 'size' }
      if (turns >= NIGHTLY_RESTART_TURNS && Date.parse(this.now()) - lastCompletedAt > PROMPT_CACHE_MS) return { seen, reason: 'age' }
    } catch {}
    return { seen }
  }

  // Closes (discards) the hibernated record so the launch below starts fresh.
  async discardStaleHibernated(bot, version, admit = () => {}, observed = null) {
    const { seen, reason } = await this.staleSeat(bot, observed)
    if (!reason) return seen
    // Observed again directly before the close: pty_close has no "only if hibernated".
    const latest = await this.observe(bot).catch(() => null)
    if (latest?.state !== 'hibernated') return latest ?? undefined
    this.requireStopVersion(bot.id, version)
    admit()
    process.stderr.write(`BellTeam Aiterm: hibernated seat ${reason === 'size' ? 'over 200K tokens' : 'past its prompt cache'}, starting fresh: ${bot.id}\n`)
    await this.changeSession(bot, 'pty_close', { session_id: this.session(bot) })
  }

  // Before the first send: a hibernated Claude seat of the container is woken, not sent to. Its launch carries private values Aiterm
  // does not save, so pty_send only answers AGENT_RESUME_SECRETS_REQUIRED, and a resume inside pty_send would skip wakeNow's verdict.
  async hibernatedClaude(bot, session) {
    const fallback = fallbackSession(bot.id, session) ? await this.currentFallback(bot, session) : null
    if (fallbackSession(bot.id, session) && !fallback) return false
    if (HARNESS.get((fallback ? fallbackBot(bot, fallback) : bot).harness) !== 'claude-code') return false
    return (await this.staleSeat(bot)).seen?.state === 'hibernated'
  }

  // The size a resume would re-read, asked of the live seat before the idle sweep hibernates it. No answer in time removes it.
  async recordContextSize(bot, session) {
    if (isRemoteBot(bot)) return
    const record = (await this.readRuntimeLaunches())[session]
    if (!record?.harness || baseHarness(record.harness) !== 'claude-code') return
    const answer = await within(this.queryControl(session, CONTEXT_USAGE_REQUEST, controlSuccess), CONTEXT_SIZE_LIMIT_MS).catch(() => null)
    await this.patchRuntimeLaunch(session, { contextTokens: Number.isFinite(answer?.totalTokens) ? answer.totalTokens : undefined })
  }

  // configuration-delivery.md (a469g): Aiterm 0.70.81 resumes a fast seat that already runs a turn without restoring fast. The turn is
  // not a BellTeam job, so there is nothing to wait on: ask again every REFAST_RETRY_MS while Aiterm refuses for the running turn.
  // Self-exit: applied, saved fastMode off, session replaced, stop/lease error, or any other failure (logged; the saved value stays).
  refastAfterResume(bot, session) {
    void (async () => {
      for (;;) {
        const current = this.resolveBot?.(bot.id) ?? bot
        if (current.fastMode !== true || this.session(current) !== session) return
        try { return await this.reconfigureNow({ ...current, fastMode: false }, current, {}, false) } catch (error) {
          if (error?.code !== 'CONFIGURATION_NOT_APPLIED' || error.effect !== 'not_started' || error.refusal) throw error
          await new Promise(resolve => setTimeout(resolve, this.refastRetry))
        }
      }
    })().catch(error => process.stderr.write(`BellTeam Aiterm: fast mode not restored after resume: ${bot.id}: ${error?.refusal?.code ?? error?.code ?? error?.message ?? 'failed'}\n`))
  }

  // configuration-lock.md (a339): after this engine starts, a seat that was already running keeps no lock the previous body never
  // sent; lock every running seat whose Bot has the switch on. The same key locks again as a no-op. Failures only log.
  async relockSeats(bots) {
    const locked = bots.filter(bot => (this.resolveBot?.(bot.id) ?? bot).configurationLocked === true)
    if (!locked.length || !this.configurationLock) return 0
    let count = 0
    try {
      const running = await this.runningBots(locked, { liveOnly: true })
      for (const bot of locked) if (running.has(bot.id) && await this.setConfigurationLock(bot, true)) count++
    } catch (error) { process.stderr.write(`BellTeam Aiterm: configuration relock not completed: ${error?.code ?? 'failed'}\n`) }
    return count
  }

  // configuration-lock.md: one lock/unlock call. "Not confirmed" (old terminal, foreign lock, Aiterm down) is logged and means
  // not locked; it never stops the seat or refuses the Owner.
  async setConfigurationLock(bot, locked) {
    const key = await this.configurationLock?.key(bot.id).catch(() => null)
    if (!key) return false
    try {
      await this.changeSession(bot, 'agent_configure', { session_id: this.session(bot),
        configuration_lock: locked ? 'lock' : 'unlock', configuration_lock_key: key })
      return true
    } catch (error) {
      process.stderr.write(`BellTeam Aiterm: configuration ${locked ? 'lock' : 'unlock'} not confirmed: ${bot.id}: ${error?.configureRefusal?.code ?? error?.code ?? 'failed'}\n`)
      return false
    }
  }

  async resumePreviouslyActive(bot, reference) {
    // A remote seat survives on its terminal; the normal wake takes it over there (remote-seat.md).
    if (isRemoteBot(bot)) return null
    // A working seat that cannot be resumed here is not left down: the typed refusal sends it the fresh continuation.
    const notResumable = () => Object.assign(new Error('RESUME_CAPABILITY_UNAVAILABLE'), { code: 'RESUME_CAPABILITY_UNAVAILABLE', effect: 'not_started' })
    const harness = baseHarness(reference.harness)
    await this.readRuntimeLaunches()
    const supported = ['claude-code', 'codex-cli'].includes(harness) || MACHINE_ONLY.has(harness) || OPTIONAL_ACP.has(harness)
    if (!supported || this.seatHarness(bot) !== harness
      || this.session(bot) !== reference.sessionId) throw notResumable()
    await this.client.environmentReady?.(bot.project)
    return this.memberOperation(bot, async membersLease => {
        const version = this.captureStopVersion(bot)
      await this.requireAccess({ setupTest: false, botId: bot.id })
      this.requireStopVersion(bot.id, version)
      if (this.session(bot) !== reference.sessionId) throw notResumable()
      // Resume is the same launch: keep the generation recorded for this session (none recorded = current).
      const runtime = await this.captureLaunchRuntime({ generation: await this.recordedRuntimeGeneration(reference.sessionId) })
      const options = this.client.launchOptions ? await this.client.launchOptions(bot.project, runtime) : { env: await loadBotEnvironment(bot.project) }
      this.requireStopVersion(bot.id, version)
      // E7: the resume takes the slot's current token from this launch's env, never the recipe's older one.
      // The seat's login proof follows the token this resume really carries, so a later E6 signs that token out (not 'stale').
      // Decided by the seat's real harness (checked equal to this.seatHarness above), not the Bot's configured CLI: an antigravity Bot's Claude 1st-fallback seat needs its slot login too.
      const claudeLogin = harness === 'claude-code' && this.accounts ? this.accounts.seatSlot(bot.id) ?? '1st' : null
      const stamp = claudeLogin ? await this.accounts.stamp('claude', claudeLogin) : null
      // remote-seat.md "Claude machine mode": a restart never changes a seat's mode; the launch record says which harness it woke with.
      const machine = isMachineHarness(reference.harness) || (await this.readRuntimeLaunches())[reference.sessionId]?.machine === true
      const launchHarness = machine && !MACHINE_ONLY.has(harness) ? machineFor(harness) : harness
      const acp = ACP_HARNESSES.has(launchHarness)
      // opencode-seat.md: the resume carries the saved profile's whole set. A credit model with the switch off is not resumed:
      // the next delivery refuses it with its row, and nothing runs on the credit.
      const current = await this.runningBot(this.resolveBot?.(bot.id) ?? bot, reference.sessionId)
      const opencode = harness === OPENCODE_MACHINE
      if (opencode && fuelOf(current.model) === 'credit' && !await openCodeCreditOn(this.openCode)) return null
      const fuel = opencode ? await this.launchFuel({ harness: 'opencode', model: current.model }) : null
      const set = this.launchSet(current, fuel ? launchHarness : null, { fuel })
      let result
      try {
        result = await this.changeSession(bot, 'agent_launch', { harness: launchHarness, cwd: bot.project,
          session_name: reference.sessionId, require_existing_resume: true,
          ...(fuel ? { model: current.model, ...set.args, ...(current.reasoningEffort ? { reasoning_effort: current.reasoningEffort } : {}) }
            : this.localSeatMcpArgs(bot, launchHarness)) },
        { ...options, ...(claudeLogin ? { claudeLogin } : {}), ...(set.privateEnv ? { privateEnv: set.privateEnv } : {}) })
      } catch (error) {
        // An Aiterm without the machine harness cannot resume this seat: the same typed refusal as any resume it cannot do (the fresh continuation then falls back once).
        if (!acp && error?.code === 'AGENT_HARNESS_UNAVAILABLE') throw notResumable()
        // opencode-seat.md: an expired sign-in or a missing key can show up first on a restart resume.
        const row = opencode && openCodeLaunchRow(current.model, error)
        if (row) Object.assign(error = writable(error), { openCodeRow: row, publicMessage: row.text })
        throw error
      }
      if (claudeLogin) await this.accounts.setSeat(bot.id, claudeLogin, stamp).catch(() => {})
      this.membersAdmission.assertLease(membersLease)
      this.requireStopVersion(bot.id, version)
      const receipt = result?.structuredContent
      if (acp) requireAcpReceipt(receipt, reference.sessionId, launchHarness)
      if (receipt?.schema !== 'aiterm.agent-launch-result.v1' || receipt.session_id !== reference.sessionId
        || receipt.startup?.status !== 'ready' || receipt.initial_prompt?.status !== 'not_requested')
        await this.recordDeliveryFailure(bot.id, reference.launchId, 'RESTART_RESUME_UNCONFIRMED')
      // A resumed machine seat gets the saved modes back before any input.
      const saved = this.resolveBot?.(bot.id) ?? bot
      if (machine) await this.applySavedModes(bot, reference.sessionId, receipt?.harness ?? launchHarness)
      this.seatHarnesses.set(bot.id, { session: reference.sessionId, harness })
      if (acp) await this.recordRuntimeLaunch(reference.sessionId, runtime, harness,
        { machine: true, botId: bot.id, launchId: receipt.launch_id ?? null, ...set.record(), settings: seatSettings(saved) })
      if (machine) this.machineStreams.start(bot, reference.sessionId, { harness: receipt?.harness, launchId: receipt?.launch_id })
      if ((!acp || launchHarness === 'cursor-machine') && !fallbackSession(bot.id, reference.sessionId)
        && resumedRunningFastKept(this.resolveBot?.(bot.id) ?? bot, receipt)) this.refastAfterResume(bot, reference.sessionId)
      if ((this.resolveBot?.(bot.id) ?? bot).configurationLocked === true) await this.setConfigurationLock(bot, true)
      return { sessionId: receipt.session_id, resumedAt: this.now() }
    })
  }

  // Z-b2 C1/C2 (docs/architecture/modules/execution/runtime-capture.md): one capture per logical launch.
  // RUNTIME_BINDING_UNAVAILABLE refuses only this launch and never falls back to builtin code.
  async captureLaunchRuntime(options) {
    try { return await this.captureRuntime(options) }
    catch (error) { throw Object.assign(error, { effect: 'not_started' }) }
  }

  async readRuntimeLaunches() {
    if (!this.runtimeLaunchesPath) return this.runtimeLaunches ??= {}
    if (!this.runtimeLaunches) {
      // Absent or unreadable record = nothing recorded; resume then takes the current capture.
      try { this.runtimeLaunches = JSON.parse(await readFile(this.runtimeLaunchesPath, 'utf8')).launches ?? {} }
      catch { this.runtimeLaunches = {} }
      // limit-wait.md "Part 1": names recorded before Aiterm's family + effort list.
      for (const { harness, settings, fallback } of Object.values(this.runtimeLaunches)) {
        if (settings && /^antigravity(-machine)?$/u.test(harness ?? '')) Object.assign(settings, antigravityModelId(settings.model, settings.reasoningEffort))
        if (fallback?.home?.harness === 'antigravity') Object.assign(fallback.home, antigravityModelId(fallback.home.model, fallback.home.reasoningEffort))
      }
    }
    return this.runtimeLaunches
  }

  async recordedRuntimeGeneration(sessionName) {
    return (await this.readRuntimeLaunches())[sessionName]?.generation
  }

  // D5 live reference. shortcut: entries are overwritten per session, not removed at close; P8 over-retains closed launches.
  recordRuntimeLaunch(sessionName, runtime, harness = null, seat = {}, { required = false } = {}) {
    if (!this.runtimeLaunchesPath && !required) return
    const pending = this.runtimeLaunchQueue.then(async () => {
      const launches = await this.readRuntimeLaunches()
      const existing = launches[sessionName]?.fallback
      const record = { generation: runtime.generation, capturedAt: this.now(), ...(harness ? { harness } : {}),
        ...(existing ? { fallback: existing } : {}), ...seat }
      if (!required) launches[sessionName] = record
      if (this.runtimeLaunchesPath) {
        await mkdir(dirname(this.runtimeLaunchesPath), { recursive: true, mode: 0o700 })
        await writeAtomic(this.runtimeLaunchesPath, { schema: 'bellteam.runtime-launches.v1', launches: { ...launches, [sessionName]: record } })
      }
      if (required) launches[sessionName] = record
    })
    this.runtimeLaunchQueue = pending.catch(() => this.reportError({ code: 'RUNTIME_LAUNCH_RECORD_UNAVAILABLE', module: 'execution' }))
    return required ? pending : this.runtimeLaunchQueue
  }

  // remote-seat.md: the recorded target of the running session ('' = local) differs from the member's terminal/folder now.
  // No record (launched before records) = unchanged.
  async seatTargetChanged(bot) {
    const recorded = (await this.readRuntimeLaunches())[this.session(bot)]
    return recorded ? (recorded.target ?? '') !== seatTarget(bot) : false
  }

  // rules-relaunch.md: the recorded launch rules differ from the current ones. No record, no `rules`, or a failed read = unchanged.
  async seatRulesChanged(bot, context) {
    const recorded = (await this.readRuntimeLaunches())[this.session(bot)]?.rules
    if (!recorded || !this.rulesRevision) return false
    try { const current = await this.rulesRevision(bot.id, context); return /^[a-f0-9]{16}$/u.test(current) && current !== recorded } catch { return false }
  }

  async restart(bot, { membersLease } = {}) {
    const existing = this.restarts.get(bot.id)
    if (existing) return existing
    return this.membersAdmission.withLease(lease => this.restartWithLease(bot, lease), { lease: membersLease })
  }

  async restartWithLease(bot, membersLease) {
    this.membersAdmission.assertLease(membersLease)
    const existing = this.restarts.get(bot.id)
    if (existing) return existing
    this.assertWorkAllowed()
    // 明示再起動は、終了できないターンからも席を戻す操作。旧設定の
    // idle待ちを無効にし、旧CLIを閉じてから保存済み設定で起動する。
    const retiring = this.retireSeatWork(bot)
    const { version } = retiring
    const pending = (async () => {
      await this.requireMember(bot, { membersLease })
      this.membersAdmission.assertLease(membersLease)
      await retiring.issued
      this.requireStopVersion(bot.id, version)
      const session = await this.restartNow(bot, version, retiring.closed, membersLease)
      return { botId: bot.id, session }
    })()
    this.restarts.set(bot.id, pending)
    const clear = () => { if (this.restarts.get(bot.id) === pending) this.restarts.delete(bot.id) }
    pending.then(clear, clear)
    return this.activity.configurationChanges.track(bot.id, pending)
  }

  // Explicit restart and member DELETE end a turn that may never finish (Claude first-run screen, lab 2026-11-12).
  // The stop generation moves now; only issued launch/configure RPCs are awaited, never the turn or an unissued idle wait.
  // closed(closure, session) retires the old jobs and watch once Aiterm confirmed that session's close.
  retireSeatWork(bot) {
    this.sessionState.invalidate(bot.id)
    const version = this.captureStopVersion(bot)
    const previousJobs = [...this.activity.jobs].filter(job => job.bot.id === bot.id)
    const previousWatch = this.activity.watches.get(bot.id)
    const previousChanges = [...(this.sessionChanges.get(bot.id) ?? [])]
    // A wake that has not issued its launch has nothing to return and may never settle (stuck before the RPC): restart must not wait for it.
    const previousWake = this.sessionState.launchIssued.has(bot.id) ? this.activity.waking.get(bot.id) : undefined
    // a446: the waiter sees our close before pty_close returns; a 'closed' wait from here on is this close, not a tracking failure.
    for (const job of previousJobs) job.seatClosing = true
    const closed = (closure, closedSession) => {
      if (!confirmedSessionClosure(closure, closedSession)) return
      for (const job of previousJobs) {
        if (job.nativeSession === closedSession) {
          if (job.receipt && job.conversationDelivery && job.nativeCompletion && !job.nativeTerminal)
            this.conversationAdmission?.confirmNativeClosure?.(job.conversationDelivery, job.receipt, closure)
          job.nativeClosure = structuredClone(closure.structuredContent)
          const release = () => { this.activity.release(job); job.native?.release(); this.#jobEnded(job) }
          job.completion.then(release, release)
        }
        job.markStopped()
      }
      previousWatch?.end()
    }
    return { version, closed, issued: Promise.allSettled([...previousChanges, ...(previousWake ? [previousWake] : [])]) }
  }

  // configuration-delivery.md (b5159a79): restart when the live seat runs another harness than requested, even if saved matches.
  needsRestart(current, next, reapply) {
    return configurationNeedsRestart(current, next, reapply) || this.seatHarness(current) !== HARNESS.get(next.harness)
  }

  // configuration-delivery.md "Restart path": a fallback seat is not closed for a home dispatch would not call; the next delivery routes it.
  async limitedFallbackSeat(current, next) {
    if (!fallbackSession(next.id, this.session(current))) return false
    const claude = this.claudeAccountBot(next)
    const limit = claude ? await this.accounts.knownLimit?.(next.model) : this.homeAccountBot(next) ? this.providerLimit(next) : null
    return Boolean(limit) && this.ownerAccountDomain(next, next.harness)
  }

  reconfigure(current, next, options = {}) {
    if (this.needsRestart(current, next, options.reapply)) {
      const restart = this.reconfigureNow(current, next, options)
      restart.awaitsDeliveries = true
      return this.activity.configurationChanges.track(current.id, restart)
    }
    const version = this.captureStopVersion(current)
    // b8: Claude's picker switches the model mid-turn, so a model/effort-only change waits for no turn; a refusal while a turn
    // runs still lands in the a53 loop below. shortcut: Aiterm builds without the in-turn picker refuse once first, upgrade by capability.
    const inTurn = this.seatHarness(current) === 'claude-code' && !options.reapply && (current.fastMode === true) === (next.fastMode === true)
    let turns = inTurn ? [] : this.activity.of(current.id)
    let applying, applyOptions = options
    const state = createRunner(configurationApply)
    const apply = () => applying ??= (state.send({ type: 'BOUNDARY' }), Promise.resolve().then(() => {
      this.requireStopVersion(current.id, version)
      return this.reconfigureNow(current, next, applyOptions, false)
    }))
    const pending = (async () => {
      for (;;) {
        await Promise.all(turns.map(turn => (turn.nativeCompletion ?? turn.completion).catch(() => {})))
        state.send({ type: 'BOUNDARY' })
        const ordered = (this.activity.dispatches.get(current.id) ?? Promise.resolve()).then(apply)
        this.activity.dispatches.track(current.id, ordered.then(() => {}, () => {}))
        try {
          const result = await ordered
          state.send({ type: 'SETTLED' })
          return result
        } catch (error) {
          // configuration-delivery.md (a53): a delivery that reached the CLI before this boundary was seen started a new turn,
          // and Aiterm refused the apply without issuing it. Apply again when the turns running now end; any other failure ends here.
          const running = this.activity.of(current.id).filter(turn => !turn.nativeTerminal)
          // a78: a picker refusal (Aiterm's configure_error) is not a running-turn refusal; it ends here, visible with its reason.
          if (error?.code !== 'CONFIGURATION_NOT_APPLIED' || error.effect !== 'not_started' || error.refusal || error.aitermErrorCode === 'AGENT_RESUME_REQUIRED' || !running.length) {
            state.send({ type: 'FAILED' })
            throw error
          }
          state.send({ type: 'REFUSED_WHILE_TURN_RUNS' })
          process.stderr.write(`BellTeam configuration: not applied while a turn runs, again at its end: ${current.id}\n`)
          turns = running
          applying = undefined
          // The refused request stays terminal under its ID (configuration-requests.md); the next apply is a new request.
          const { requestId: _refused, ...rest } = options
          applyOptions = rest
        }
      }
    })()
    pending.deferredSettings = true
    pending.awaitsDeliveries = true
    pending.atBoundary = () => state.value !== 'waiting_boundary' || turns.every(turn => turn.nativeTerminal)
    pending.applyAtBoundary = apply
    return this.activity.configurationChanges.track(current.id, pending)
  }

  async reconfigureNow(current, next, { reapply = false, admissionCheck, requestId } = {}, waitForIdle = true) {
    const expected = this.membersAdmission.capture()
    this.membersAdmission.assertOpen(expected)
    this.assertWorkAllowed()
    const version = this.captureStopVersion(current)
    await this.requireAccess({ setupTest: false, botId: next.id })
    const restarting = this.restarts.get(current.id)
    if (restarting) await restarting
    if (waitForIdle) await this.idle(current.id)
    return this.memberOperation(current, async membersLease => {
      admissionCheck?.()
      this.requireStopVersion(current.id, version)
      // gw05: a model / effort / fast change of a gemini-web seat has no Aiterm process to configure (gemini-web-seat.md "Entry points").
      // On a fallback session only a model change restarts it (to leave the old plan).
      if (this.geminiWebSeats.owns(current) && this.geminiWebSeats.owns(next) && (this.onGeminiWeb(current) || current.model === next.model)) return { botId: next.id, session: this.session(next), mode: 'configure' }
      const requiresRestart = this.needsRestart(current, next, reapply)
      if (requiresRestart) {
        if (await this.limitedFallbackSeat(current, next)) return { botId: next.id, session: this.session(next), mode: 'deferred', reason: 'rate_limited' }
        const session = await this.restartNow(next, version, undefined, membersLease, admissionCheck)
        return { botId: next.id, session, mode: 'restart' }
      }
      // opencode-seat.md: the other fuel is another process set. Close the idle seat; the next delivery resumes the conversation with the new set.
      if (next.harness === 'opencode' && providerOf(current.model) !== providerOf(next.model)) {
        await this.openCodeClose(next)
        return { botId: next.id, session: this.session(next), mode: 'deferred', reason: 'hibernated' }
      }
      const configuration = { session_id: this.session(next) }
      if (reapply || current.model !== next.model) configuration.model = next.model
      if (reapply || current.reasoningEffort !== next.reasoningEffort
        || current.model !== next.model && next.reasoningEffort) configuration.reasoning_effort = next.reasoningEffort
      if (reapply || (current.fastMode === true) !== (next.fastMode === true)) configuration.fast = next.fastMode === true
      if (next.harness === 'cursor' && configuration.reasoning_effort && !configuration.model) configuration.model = next.model
      let receipt
      // configuration-requests.md "Remote seat": root Aiterm refuses a tracked configure to a terminal (REMOTE_UNSUPPORTED).
      const tracked = this.configurationRequests && !isRemoteBot(current)
      try {
        const key = tracked ? null : await this.configurationLock?.key(next.id).catch(() => null)
        receipt = tracked ? await this.applyConfigurationRequest(current, configuration, version, requestId)
          : await this.changeSession(current, 'agent_configure', key ? { ...configuration, configuration_lock_key: key } : configuration)
        if (receipt?.deferred) return { botId: next.id, session: this.session(next), mode: 'deferred', reason: receipt.deferred }
      } catch (error) {
        if (resumeRequiredRefusal(error)) return { botId: next.id, session: this.session(next), mode: 'deferred', reason: 'hibernated' }
        // configuration-lock.md: a lock BellTeam did not set refuses even the keyed call. The Owner's change must land, so the
        // relaunch (which drops that lock and starts with the saved model/effort) takes it; the launch locks again if the switch is on.
        if ((error?.refusal ?? error?.configureRefusal)?.code !== 'AGENT_CONFIGURATION_LOCKED') throw error
        const session = await this.restartNow(next, version, undefined, membersLease, admissionCheck)
        return { botId: next.id, session, mode: 'restart' }
      }
      // A model change keeps the seat; its account follows the new model's limit state at the next idle boundary.
      if (configuration.model !== undefined && this.claudeAccountBot(next) && !this.accountMoves.has(next.id)) this.moveAtBoundary(next.id)
      await this.recordSeatSettings(this.session(next), next)
      return { botId: next.id, session: this.session(next), mode: 'configure',
        ...(tracked ? { configurationRequest: receipt } : {}) }
    }, { expected })
  }

  async applyConfigurationRequest(bot, configuration, stopVersion, requestId, expectedLaunch) {
    this.requireStopVersion(bot.id, stopVersion)
    const { session_id, ...settings } = configuration
    const observed = expectedLaunch ? { launch_id: expectedLaunch } : await this.observe(bot)
    this.requireStopVersion(bot.id, stopVersion)
    // A hibernated/resuming seat takes no tracked intent: the saved settings apply at its next wake (configuration-requests.md "Hibernated seat").
    if (!expectedLaunch && dormantSeats.has(observed?.state)) return { deferred: 'hibernated' }
    if (!/^[a-f0-9]{32}$/u.test(observed?.launch_id ?? ''))
      return { request_state: 'not_recorded', outcome: 'outcome_unknown' }
    return this.configurationRequests.apply(bot.id, session_id, observed.launch_id, settings, requestId)
  }

  async reconcileConfiguration(bot, id) {
    if (!this.configurationRequests) throw configurationError('CONFIGURATION_UNAVAILABLE')
    const original = await this.configurationRequests.intents.read(bot.id, id)
    return this.membersAdmission.withLease(async membersLease => {
      await this.requireMember(bot, { membersLease })
      this.membersAdmission.assertLease(membersLease)
      const receipt = await this.configurationRequests.reconcile(bot.id, id)
      return { configurationRequest: receipt, fence: 'absent' }
    })
  }

  async stop(bot, version = this.captureStopVersion(bot), { membersLease, expected = this.membersAdmission.capture(), allSessions = false } = {}) {
    // Removal deletes bot.project with its clone folders, so an unconfirmed clone seat stops it (clone-seats.md).
    if (allSessions && this.cloneSeats.rowsOf([bot]).length && (await this.cloneSeats.closeBots([bot])).length)
      throw Object.assign(new Error('BOT_STOP_UNCONFIRMED'), { code: 'BOT_STOP_UNCONFIRMED' })
    // harness-accounts.md "Member DELETE": deletion does not wait for the running turn; it closes like an explicit restart.
    // gw05: no Aiterm session to close; the driver stops a running turn.
    if (this.geminiWebSeats.owns(bot) && !this.onGeminiWeb(bot)) this.geminiWebSeats.forget(bot.id)
    if (this.onGeminiWeb(bot)) { await this.geminiWebSeats.stop(bot); this.geminiWebSeats.forget(bot.id); if (allSessions) { this.lastEndedAt.delete(bot.id) } return { session_id: null, closed: false } }
    const retiring = allSessions ? this.retireSeatWork(bot) : null
    if (retiring) version = retiring.version
    // harness-accounts.md: a stop ends the member's interrupted turn, so no continuation is sent for it later.
    if (this.accountMember(bot)) await this.accounts.setStopped?.(bot.id).catch(() => {})
    await (retiring ? retiring.issued : this.idle(bot.id))
    return this.memberOperation(bot, async () => {
      this.requireStopVersion(bot.id, version)
      const current = this.session(bot)
      const result = await this.changeSession(bot, 'pty_close', { session_id: current })
      retiring?.closed(result, current)
      await this.removeRetainedImages(bot.id)
      if (allSessions) { await this.closeMemberSessions(bot, current); this.lastEndedAt.delete(bot.id) }
      return result
    }, { membersLease, expected })
  }

  // harness-accounts.md "Old seat exit" (a48): a seat an account move left closes once Aiterm sees it quiet (the closeIdle rule);
  // its turn, background work or a waited child keeps it until a later tick. Not the Bot's seat, so no changeSession.
  async closeOldSeats(bots) {
    const launches = await this.readRuntimeLaunches(), rows = (await this.client.call('pty_list')).structuredContent?.sessions ?? []
    const localIds = new Set(rows.map(row => row?.session_id).filter(Boolean))
    const dormant = new Set(rows.filter(row => dormantSeats.has(row?.current_command)).map(row => row.session_id)), closed = []
    const accountSeat = new RegExp(`^(.+)-(?:${ACCOUNT_SLOTS.join('|')})-[a-z0-9]+$`, 'u')
    const belongsTo = (id, botId) => id === botId || accountSeat.exec(id)?.[1] === botId
    const gone = []
    for (const bot of bots) {
      const current = this.session(bot)
      const old = id => typeof id === 'string' && id !== current && !dormant.has(id) && !/-fork-[0-9a-f]{12}$/u.test(id)
        && belongsTo(id, bot.id)
      const sessions = new Set([...Object.entries(launches).filter(([id, seat]) => seat?.botId === bot.id && !seat.gone && old(id)
        && (Boolean(seat?.target) || !seat?.machine || localIds.has(id))).map(([id]) => id), ...[...localIds].filter(old)])
      for (const session_id of sessions) {
        try {
          const observation = (await this.client.call('pty_observe', { session_id })).structuredContent
          if (observation?.exists !== true) {
            if (launches[session_id]?.route === 'remote') this.remoteSeats?.routes?.remove(session_id)
            if (observation?.exists === false && launches[session_id] && !this.executionStopping) gone.push([session_id, launches[session_id]])
            continue
          }
          if (!quietSession(observation) || this.activity.sessionInUse(bot.id, session_id)) continue
          await this.client.call('pty_close', { session_id })
          closed.push(session_id)
        } catch (error) { process.stderr.write(`BellTeam old seat: ${bot.id} ${session_id}: ${error?.code ?? error?.message}\n`) }
      }
    }
    if (gone.length) await this.markRuntimeLaunchesGone(gone)
    if (closed.length) this.dropSessions()
    return closed
  }

  // "Old seat exit": the record stays (resume, member DELETE); only this sweep skips it. A new launch of the name writes a new record.
  markRuntimeLaunchesGone(gone) {
    this.runtimeLaunchQueue = this.runtimeLaunchQueue.then(async () => {
      const launches = await this.readRuntimeLaunches()
      for (const [id, record] of gone) if (launches[id] === record) launches[id] = { ...record, gone: true }
      if (!this.runtimeLaunchesPath) return
      await mkdir(dirname(this.runtimeLaunchesPath), { recursive: true, mode: 0o700 })
      await writeAtomic(this.runtimeLaunchesPath, { schema: 'bellteam.runtime-launches.v1', launches })
    }).catch(() => this.reportError({ code: 'RUNTIME_LAUNCH_RECORD_UNAVAILABLE', module: 'execution' }))
    return this.runtimeLaunchQueue
  }

  // harness-accounts.md "Member DELETE": a deleted member leaves no seat on any terminal, also the one an account move left.
  async closeMemberSessions(bot, closed) {
    const own = id => typeof id === 'string' && id !== closed && (id === bot.id || id.startsWith(`${bot.id}-`))
    const sessions = new Set(Object.entries(await this.readRuntimeLaunches()).filter(([, seat]) => seat?.botId === bot.id).map(([id]) => id))
    try { for (const row of (await this.client.call('pty_list')).structuredContent?.sessions ?? []) sessions.add(row?.session_id) }
    catch (error) { process.stderr.write(`BellTeam delete: local seats unreadable: ${bot.id}: ${error?.code ?? error?.message}\n`) }
    for (const session_id of [...sessions].filter(own)) {
      // A seat already gone also lands here; its exit is Aiterm's idle clock, and the deletion goes on.
      try { await this.client.call('pty_close', { session_id }) }
      catch (error) { process.stderr.write(`BellTeam delete: seat not closed: ${bot.id} ${session_id}: ${error?.code ?? error?.message}\n`) }
    }
    this.dropSessions()
  }

  // 会話を残した現在処理の中断。通常の停止配送か旧追跡adapterを使う。
  interrupt(bot) {
    if (!this.requestStop) {
      this.modelHandoff?.ownerStop(bot.id)
      return Promise.reject(Object.assign(new Error('処理の中断を確認できませんでした。'), { code: 'BOT_STOP_UNCONFIRMED' }))
    }
    return this.interruptMany([bot]).then(result => {
      if (result.unconfirmedBotIds.length) throw Object.assign(
        new Error('処理の中断を確認できませんでした。'), { code: 'BOT_STOP_UNCONFIRMED', cascade: result.cascade })
      return result.requestSent ? { botId: bot.id, status: 'stop_sent' }
        : { botId: bot.id, status: 'interrupted', sessionPreserved: true }
    })
  }

  interruptMany(bots, options = {}) {
    // A body or browser update stop keeps clone seats and their chats; an Owner or global stop closes the clones too.
    if (!this.cloneSeats.rowsOf(bots).length) return this.#interruptMain(bots, options)
    if (options.reason === 'update') return this.cloneSeats.stopForUpdate(bots).then(() => this.#interruptMain(bots, options))
    const clones = this.cloneSeats.closeBots(bots)
    const main = Promise.resolve().then(() => this.#interruptMain(bots, options))
    return Promise.allSettled([main, clones]).then(([result, failed]) => {
      if (result.status === 'rejected') throw result.reason
      return { ...result.value, unconfirmedBotIds: [...new Set([...result.value.unconfirmedBotIds, ...failed.value])] }
    })
  }

  #interruptMain(bots, options) {
    for (const bot of bots) this.modelHandoff?.ownerStop(bot.id)
    // gw05: a gemini-web seat has no Aiterm session; its driver stops the turn (gemini-web-seat.md).
    const own = bots.filter(bot => this.onGeminiWeb(bot))
    if (own.length) {
      const rest = bots.filter(bot => !own.includes(bot))
      const done = Promise.all(own.map(bot => this.geminiWebSeats.stop(bot, options).then(() => this.geminiWebSeats.unwound(bot.id)).then(() => null, () => bot.id)))
      const other = rest.length ? (this.requestStop ? sendStopOperations(this.seat, rest, options) : Promise.reject(Object.assign(new Error('STOP_REQUEST_REQUIRED'), { code: 'BOT_STOP_UNCONFIRMED' }))) : Promise.resolve({ requestSent: false, cascade: { status: 'sent', targets: [] }, unconfirmedBotIds: [] })
      return Promise.all([done, other]).then(([failed, result]) => ({ ...result, requestSent: true, unconfirmedBotIds: [...result.unconfirmedBotIds, ...failed.filter(Boolean)] }))
    }
    if (!this.requestStop) throw Object.assign(new Error('STOP_REQUEST_REQUIRED'), { code: 'BOT_STOP_UNCONFIRMED' })
    return sendStopOperations(this.seat, bots, options)
  }

  requireStopVersion(botId, version) {
    return this.sessionState.requireStopVersion(botId, version)
  }

  // session_idだけに作用する変更の発行と返却を追う。応答待ちのcloseを残したまま同じ席を起こさない。
  captureStopVersion(bot) {
    return this.sessionState.captureStopVersion(bot)
  }

  changeSession(bot, name, args, options) {
    const changed = this.sessionState.changeSession(bot, name, args, options)
    if (name === 'agent_launch') changed.finally(() => this.plainClosed.delete(bot.id)).catch(() => {})
    else if (name === 'pty_close') args?.hibernate ? this.plainClosed.delete(bot.id) : this.plainClosed.add(bot.id)
    return changed
  }

  reconcileLaunch(bot, request, target) {
    return this.sessionState.reconcileLaunch(bot, request, target)
  }

  closeLaunch(bot, inputRequest, inputTarget) {
    return this.sessionState.closeLaunch(bot, inputRequest, inputTarget)
  }

  // セッションの状態と活動をAitermに観測させる。cursorを渡すと、前回の観測からの変化も返る。
  async observe(bot, cursor, options) {
    const result = await this.client.call('pty_observe', { session_id: this.session(bot), ...(cursor ? { cursor } : {}) }, options)
    return result.structuredContent
  }

  // A cursor belongs to the Aiterm generation that issued it. After a switch the chain restarts without it (aiterm-generation-pin.md).
  async observeChain(bot, previous = null) {
    const lease = operationLease(this.client)
    try {
      const generation = lease.generation ?? null
      const cursor = previous?.cursor && (previous.generation ?? null) === generation ? previous.cursor : null
      const result = await lease.client.call('pty_observe', { session_id: this.session(bot), ...(cursor ? { cursor } : {}) })
      return { observation: result.structuredContent, generation }
    } finally { lease.release() }
  }

  async seatCapabilities(bot) {
    const target = this.resolveBot?.(bot.id) ?? bot
    const lease = operationLease(this.client)
    const session_id = this.session(target)
    const generation = lease.generation
    const runtime = { route: isRemoteBot(target) ? 'remote' : 'local', generation }
    let observe = null
    try {
      observe = (await lease.client.call('pty_observe', { session_id }, INSPECT_READ)).structuredContent
      if (generation !== undefined && observe?.schema === OBSERVE_RESULT_SCHEMA && observe.session_id === session_id && observe.launch_id
        && runtime.route === 'local' && typeof lease.client.readToolSchemas === 'function') {
        const list = (await lease.client.call('pty_list', undefined, INSPECT_READ)).structuredContent
        const sameLaunch = list?.schema === 'aiterm.pty-list-result.v1' && Array.isArray(list.sessions)
          && list.sessions.some(row => row?.session_id === session_id && row.launch_id === observe.launch_id && row.harness === observe.harness)
        if (sameLaunch) {
          const tools = await lease.client.readToolSchemas()
          if (Array.isArray(tools)) runtime.toolsList = { ok: true, scope: 'resident', generation, tools }
        }
      }
    } catch { /* Keep the observed seat even when schema evidence cannot be obtained. */ }
    finally { lease.release() }
    return normalizeSeatCapabilities({ binding: { session_id, launch_id: observe?.launch_id, generation }, observe, runtime })
  }

  async seatControl(bot, action = {}) {
    const target = this.resolveBot?.(bot.id) ?? bot
    const session_id = this.session(target)
    const observe = (await this.client.call('pty_observe', { session_id }).catch(() => null))?.structuredContent
    const observedHarness = observe?.harness ?? null
    const liveMachine = observe?.exists === true && isMachineHarness(observedHarness)
      && !['dead', 'missing', 'hibernated'].includes(observe.state)

    if (action.type === 'set_modes') {
      const interactionMode = action.interactionMode ?? target.interactionMode ?? 'default'
      const runtimeMode = action.runtimeMode ?? target.runtimeMode ?? 'turbo'
      if (target.harness === 'grok' && interactionMode === 'plan') {
        throw Object.assign(new Error('INTERACTION_MODE_UNSUPPORTED'), { code: 'INTERACTION_MODE_UNSUPPORTED', status: 400 })
      }
      if (!liveMachine) {
        return { ok: true, appliedLive: false, harness: observedHarness, reason: 'seat_not_running', effective: null }
      }
      const effective = await applyModes(this.client, session_id, observedHarness, { interactionMode, runtimeMode })
      if (!effective) return { ok: true, appliedLive: false, harness: observedHarness, reason: 'harness_unsupported', effective: null }
      return { ok: true, appliedLive: true, harness: observedHarness, effective }
    }

    if (action.type === 'mcp_reconnect' || action.type === 'mcp_toggle') {
      if (!liveMachine || observedHarness !== 'claude-machine') {
        throw Object.assign(new Error('MCP_CONTROL_UNSUPPORTED'), { code: 'MCP_CONTROL_UNSUPPORTED', status: 400 })
      }
      const serverName = typeof action.serverName === 'string' ? action.serverName.trim() : ''
      if (!serverName) throw Object.assign(new Error('MCP_SERVER_NAME_REQUIRED'), { code: 'MCP_SERVER_NAME_REQUIRED', status: 400 })
      const request = action.type === 'mcp_reconnect'
        ? { subtype: 'mcp_reconnect', serverName }
        : { subtype: 'mcp_toggle', serverName, enabled: Boolean(action.enabled) }
      await this.client.call('stream_send', { session_id, lines: [{ type: 'control_request', request }] })
      return { ok: true, appliedLive: true, harness: observedHarness }
    }

    throw Object.assign(new Error('SEAT_CONTROL_INVALID'), { code: 'SEAT_CONTROL_INVALID', status: 400 })
  }

  // One control request on a live machine stream; null on any failure or after 1.5 s of polling.
  async queryControl(session_id, line, matchResponse) {
    try {
      const before = (await this.client.call('stream_read', { session_id, max_lines: 1000, wait_ms: 0 }, INSPECT_READ))?.structuredContent
      let cursor = before?.cursor
      const sent = (await this.client.call('stream_send', { session_id, lines: [line] }))?.structuredContent
      const reqId = sent?.items?.[0]?.request_id
      if (!reqId) return null
      const deadline = Date.now() + 1500
      while (Date.now() < deadline) {
        const poll = (await this.client.call('stream_read', { session_id, ...(cursor ? { cursor } : {}), max_lines: 200, wait_ms: 300 }, INSPECT_READ))?.structuredContent
        if (poll?.cursor) cursor = poll.cursor
        for (const raw of poll?.lines ?? []) {
          if (!raw.includes(reqId)) continue
          try {
            const parsed = JSON.parse(raw)
            const matched = matchResponse(parsed, reqId)
            if (matched !== undefined) return matched
          } catch { /* ignore non-JSON */ }
        }
      }
    } catch { /* best-effort inspection */ }
    return null
  }

  async seatInspect(bot) {
    const target = this.resolveBot?.(bot.id) ?? bot
    const session_id = this.session(target)
    const observe = (await this.client.call('pty_observe', { session_id }, INSPECT_READ).catch(() => null))?.structuredContent
    const observedHarness = observe?.harness ?? null
    const liveMachine = observe?.exists === true && isMachineHarness(observedHarness)
      && !['dead', 'missing', 'hibernated'].includes(observe.state)
    const base = {
      schema: 'bellteam.seat-inspection.v1',
      botId: target.id,
      harness: observedHarness ?? HARNESS.get(target.harness) ?? target.harness,
      machine: isMachineHarness(observedHarness),
      state: observe?.state ?? 'missing',
      interactionMode: target.interactionMode ?? 'default',
      runtimeMode: target.runtimeMode ?? 'turbo',
      planSupported: target.harness !== 'grok',
      effective: null,
      contextUsage: null,
      mcpServers: null,
    }
    if (!liveMachine) return base

    const initialRead = (await this.client.call('stream_read', { session_id, max_lines: 1, wait_ms: 0 }, INSPECT_READ).catch(() => null))?.structuredContent
    if (initialRead?.state?.effective) base.effective = initialRead.state.effective

    const queryControl = (line, matchResponse) => this.queryControl(session_id, line, matchResponse)

    if (observedHarness === 'claude-machine') {
      const [ctx, mcp] = await Promise.all([
        queryControl(CONTEXT_USAGE_REQUEST, controlSuccess),
        queryControl(
          { type: 'control_request', request: { subtype: 'mcp_status' } },
          (msg, id) => msg?.type === 'control_response' && msg.response?.request_id === id && msg.response?.subtype === 'success'
            ? (msg.response.response?.mcpServers ?? msg.response.response ?? null) : undefined,
        ),
      ])
      base.contextUsage = ctx
      base.mcpServers = normalizeMcpServers(mcp)
    } else if (observedHarness === 'codex-machine') {
      const mcp = await queryControl(
        { type: 'control', request: { subtype: 'query', method: 'mcpServerStatus/list' } },
        (msg, id) => msg?.aiterm === 'control_response' && msg.request_id === id && msg.ok === true
          ? (msg.result?.data ?? msg.result ?? null) : undefined,
      )
      base.mcpServers = normalizeMcpServers(mcp)
    }
    return base
  }

  // control-details.md Goal: what is known about a terminal seat without a native call; null = a body seat.
  async goalSeat(bot) {
    if (!isRemoteBot(bot)) return null
    const session = this.session(bot)
    const live = this.workState.live(bot.id, session)
    // routes.of names a seat launched on Aiterm's `remote` input (agent_goal cannot reach it); a terminal-bound seat has none.
    return { live, remoteRoute: live !== false && await this.remoteSeats?.routes.of(session) != null }
  }

  // Goal一覧の対象だけをまとめて読む。Goal本体と変更権限は、このsnapshotから作らない。
  async goalTargets(bots) {
    const result = (await this.client.call('pty_list', undefined, INSPECT_READ)).structuredContent
    if (result?.schema !== 'aiterm.pty-list-result.v1' || !Array.isArray(result.sessions)
      || !Number.isFinite(Date.parse(result.observed_at))) throw new Error('GOAL_TARGETS_INVALID')
    const sessions = new Map()
    for (const row of result.sessions) {
      if (typeof row?.session_id !== 'string' || !row.session_id || sessions.has(row.session_id)) throw new Error('GOAL_TARGETS_INVALID')
      sessions.set(row.session_id, row)
    }
    return new Map(bots.flatMap(bot => {
      const session = this.session(bot), row = sessions.get(session)
      // A terminal seat has no row in this Aiterm's pty_list (calls by its session name are forwarded to the terminal), so it is
      // read one by one: pty_observe tells running from idle there (control-details.md Goal, chart a05).
      if (isRemoteBot(bot)) return [[bot.id, { session_id: session }]]
      // A dormant row is a seat that is not running now (the next send resumes it), so it is no goal target.
      return row && !dormantSeats.has(row.current_command)
        ? [[bot.id, { session_id: session, ...(Object.hasOwn(row, 'launch_id') ? { launch_id: row.launch_id } : {}) }]] : []
    }))
  }

  // 動いていない席を休止する（a478、オーナー裁定 2026-11-21）。配送中・配送待ちがあれば休止しない。休止はプロセスを止め、会話と
  // 1時間のプロンプトキャッシュを残す。次の配送が通常の復旧（wake）で同じ会話へ起こす。
  // AGENT_BUSYは席の処理・子・配送が動いているので、休止せず次のtickで確かめ直す。それ以外にAitermが答えた断り（再開の記録が無い
  // AGENT_HIBERNATE_UNAVAILABLE＝モデル・エフォート未指定の機械席、hibernate入力の無いAitermなど）は、従来どおり閉じる。
  closeIdle(bot) {
    if (!this.isIdle(bot.id) || this.activity.configurationChanges.has(bot.id)) return Promise.resolve(false)
    // 休止・閉じている間の送信は、設定変更と同じ順序で、終わってから通常の不達復旧へ進める。
    return this.memberOperation(bot, () => this.activity.configurationChanges.track(bot.id, (async () => {
      const session = this.session(bot)
      await this.recordContextSize(bot, session)
      try { await this.changeSession(bot, 'pty_close', { session_id: session, hibernate: true }) } catch (error) {
        const code = error?.aitermErrorCode ?? error?.code ?? /^(?:aiterm: )?([A-Z][A-Z0-9_]+):/u.exec(String(error?.message ?? ''))?.[1]
        if (code === 'AGENT_BUSY') return false
        // delivery-details.md: any answered hibernate refusal, or an Aiterm without the hibernate input, closes as before; only an unanswered call (timeout) is retried next tick.
        if (error?.aitermResponseReturned !== true && code !== 'ACCOUNT_CAPABILITY_UNAVAILABLE') throw error
        await this.changeSession(bot, 'pty_close', { session_id: session })
        await this.removeRetainedImages(bot.id)
        this.machineStreams.stop(session)
        return true
      }
      this.machineStreams.stop(session)
      return true
    })()))
  }

  // Hibernates a live idle OpenCode seat (the conversation stays); a busy one is left to end its turn.
  // false = not closed: busy, or not observed (an unreachable terminal is never read as closed).
  async openCodeClose(bot, check = () => {}) {
    const observed = await this.observeForDispatch(bot, check)
    if (!observed) return false
    if (observed.exists !== true || observed.state === 'hibernated') return true
    if (observed.state !== 'idle') return false
    const session = this.session(bot)
    await this.changeSession(bot, 'pty_close', { session_id: session, hibernate: true })
    this.machineStreams.stop(session)
    return true
  }

  // True while the seat was launched with the API key and the switch is off, or the saved key is another one by now.
  // Read from the launch record, so it survives a restart, and holds for a fallback seat of another member's harness.
  async openCodeCreditStale(bot, session = this.session(bot)) {
    return this.openCodeRecordStale((await this.readRuntimeLaunches())[session])
  }

  // The same for any record of a launch: the main seat's, or a clone row's.
  async openCodeRecordStale(record) {
    if (record?.harness !== OPENCODE_MACHINE || fuelOf(record.fuelModel ?? record.settings?.model) !== 'credit') return false
    if (!await openCodeCreditOn(this.openCode)) return true
    const revision = await openCodeKeyRevision(this.openCode)
    return !revision || record.keyRevision !== revision
  }

  // opencode-seat.md "One seat's fuel": idle stale seats close now; a busy one closes by the idle sweep after its turn.
  // The save never waits for this: a terminal may not answer.
  openCodeCreditChanged() {
    // A key or switch that became usable can end a cut member's wait.
    void this.reviewCutTurns().catch(error => process.stderr.write(`BellTeam Aiterm: cut turns not reviewed: ${error?.code ?? error?.message}\n`))
    this.openCodeClosing = this.closeStaleOpenCodeSeats().catch(error =>
      process.stderr.write(`BellTeam Aiterm: OpenCode API key seats not checked: ${error?.code ?? error?.message}\n`))
  }

  async closeStaleOpenCodeSeats() {
    const launches = Object.entries(await this.readRuntimeLaunches()).filter(([, record]) => record.harness === OPENCODE_MACHINE)
    await Promise.all(launches.map(async ([session, record]) => {
      try {
        const bot = this.resolveBot?.(record.botId)
        if (!bot || !await this.openCodeCreditStale(bot, session)) return
        if (session === this.session(bot)) {
          if (this.isIdle(bot.id)) await this.memberOperation(bot, () => this.openCodeClose(bot))
          return
        }
        // A seat a fallback move left behind: closed while quiet, else by closeOldSeats later.
        const seen = (await this.client.call('pty_observe', { session_id: session })).structuredContent
        if (seen?.exists === true && seen.state !== 'hibernated' && quietSession(seen) && !this.activity.sessionInUse(bot.id, session))
          await this.client.call('pty_close', { session_id: session, hibernate: true }).finally(() => this.dropSessions())
      } catch (error) {
        process.stderr.write(`BellTeam Aiterm: OpenCode API key seat not closed: ${record.botId}: ${error?.code ?? error?.message}\n`)
      }
    }))
    // Clones on a removed or replaced key close as soon as they are quiet, without the idle time.
    await this.cloneSeats.closeStale()
  }

  // The model the failed turn ran on: a provider change saved mid-turn applies only after it.
  async #turnModel(bot, session, receipt) {
    const record = (await this.readRuntimeLaunches())[session]
    return record?.fuelModel && record.launchId === receipt?.launch_id ? record.fuelModel : (await this.runningBot(bot, session)).model
  }

  // opencode-seat.md "One seat's fuel", at the real send: refuse the key while off, and never type into a seat of the other fuel or an old key.
  async openCodeBeforeSend(bot, session, { check, membersLease }) {
    // A running turn already runs on its fuel and the words join it: no check, no close.
    const seen = await this.observeForDispatch(bot, check)
    if (seen?.exists === true && seen.harness_alive === true && openCodeTurnUnderWay(seen)) return
    const close = () => this.memberOperation(bot, () => this.openCodeClose(bot, check), { membersLease })
    let fuel
    try { fuel = await openCodeFuel((await this.runningBot(bot, session)).model, this.openCode) } catch (error) {
      if (error.code === 'OPENCODE_API_KEY_OFF' && await this.openCodeCreditStale(bot)) await close()
      throw error
    }
    const record = (await this.readRuntimeLaunches())[session]
    const launched = record?.fuelModel ?? record?.settings?.model
    if (record?.harness !== OPENCODE_MACHINE || !launched
      || providerOf(launched) === fuel.provider && !await this.openCodeCreditStale(bot)) return
    if (!await close()) throw seatTurnRunning(Object.assign(new Error('OPENCODE_SEAT_BUSY'), { publicMessage: 'このBotは前のターンを実行中で、メッセージは送信されませんでした。終わった後に届けます。' }))
  }

  stopForConfiguration(bot, { membersLease } = {}) {
    const expected = this.membersAdmission.capture()
    if (!membersLease) this.membersAdmission.assertOpen(expected)
    else this.membersAdmission.assertLease(membersLease)
    const version = this.captureStopVersion(bot)
    const run = async () => {
      return this.stop(bot, version, { membersLease, expected })
    }
    const previous = this.activity.configurationChanges.get(bot.id) ?? Promise.resolve()
    const pending = previous.then(run, run)
    pending.awaitsDeliveries = true
    // This map orders pending operations; failure state belongs to sessionState/application.
    return this.activity.configurationChanges.track(bot.id, pending)
  }

  turn(bot, message, { images = [], files = [], queue = {}, onStatus = null, onInterim = null, onStreamReply = null, admissionCheck = () => {}, membersLease, conversationDelivery, summaryAuthority, durableReceipt = false } = {}) {
    return this.submit(bot, message, { summaryAuthority, images, files, info: queue, onStatus, onInterim, onStreamReply, admissionCheck, transcript: true, membersLease, conversationDelivery, durableReceipt })
  }

  // BellTeamが追っているターンの合間の言葉を、完了まで数秒おきにAitermから受け取る。
  // stop()は最後にもう一度読んでターン末尾の言葉を拾い、エラーの知らせを受け取ったかを返す。
  // fromは読み始める位置（差し込みの返りと席の今のターンが返す値）。無い時は最後のdispatchから読む。
  // turnIdを渡すと、ほかのターンの言葉を出さない（読み始める位置より後は、次のターンの言葉も返るため）。
  followInterim(session, receipt, onInterim, { from = null, turnId = null, client = this.client } = {}) {
    let after = 0
    let stopped = false
    let broken = false
    let wake = null
    const route = { stream: true }
    const seen = { error: false }
    const leaving = this.leaving.signal // a leaving engine reads no more: a read after client.close() would start Aiterm again
    const read = async () => {
      if (broken || leaving.aborted) return
      try {
        const data = await this.readInterim(session, after, from, client, route)
        if (leaving.aborted || !data || data.event_cursor !== receipt.event_cursor) return
        const fresh = data.words.filter(word => word.seq > after)
        if (!fresh.length) return
        after = fresh.at(-1).seq
        const words = turnId ? fresh.filter(word => !word.turn_id || word.turn_id === turnId) : fresh
        if (!words.length) return
        if (words.some(word => word.kind === 'error')) seen.error = true
        // chat-from-stream (execution machine-stream.md): while this seat's stream is read, conversation draws its words; only errors stay (limit recording).
        const relay = this.machineStreams.displays(session) ? words.filter(word => word.kind === 'error') : words
        if (relay.length) await onInterim(relay.map(word => ({ text: word.text, kind: word.kind, ...(word.at ? { at: word.at } : {}) })))
      } catch (error) {
        broken = true
        process.stderr.write(`BellTeam interim words error: ${error.stack ?? error.message}\n`)
      }
    }
    const loop = (async () => {
      while (!stopped && !leaving.aborted) {
        await new Promise(resolve => {
          const timer = setTimeout(() => wake(), this.interimInterval)
          wake = () => { clearTimeout(timer); leaving.removeEventListener('abort', wake); resolve() }
          leaving.addEventListener('abort', wake, { once: true })
        })
        if (!stopped) await read()
      }
    })()
    return {
      stop: async () => {
        stopped = true
        wake?.()
        await loop
        await read()
        return seen
      },
    }
  }

  // Aitermは_metaに"aiterm/caller": "BellTeam"がある時だけ、結果の_metaへ合間の言葉を付ける（Aiterm ADR 0071）。
  // stream_readは席を点検しないので先に使う。言葉が付かない（古いAiterm）・断られる（画面の席、閉じた席）followerは、同じ読みでpty_observeへ移って戻らない。
  async readInterim(session, after, from = null, client = this.client, route = { stream: true }) {
    const options = { meta: { ...CALLER_META, 'aiterm/interim_after': after, ...(from ? { 'aiterm/interim_from': from } : {}) } }
    let result
    if (route.stream) {
      try { result = await client.call('stream_read', { session_id: session, max_lines: 1 }, options) }
      catch (error) { if (!['STREAM_UNSUPPORTED', 'REMOTE_AITERM_TOO_OLD'].includes(codeOf(error))) throw error }
      route.stream = Boolean(result?._meta?.['aiterm/interim_words'])
    }
    if (!route.stream) {
      if (this.leaving.signal.aborted) return null // see followInterim: a call after client.close() would start Aiterm again
      result = await client.call('pty_observe', { session_id: session }, options)
    }
    const data = result?._meta?.['aiterm/interim_words']
    if (!data) return null
    if (data.schema !== 'aiterm.interim-words.v1' || data.error || !Array.isArray(data.words))
      throw new Error(`AITERM_INTERIM_WORDS_INVALID: ${data.error ?? data.schema}`)
    return data
  }

  setupTest(bot) {
    return this.submit(bot, 'BellTeamのセットアップの動作確認です。「接続できました」と一文で返答してください。ツールで他のメンバーへ連絡する必要はありません。', { transcript: true, setupTest: true })
  }

  // 通知で始まったターンの最後の回答は誰にも配送しない。onAnswerがあれば、そのBotの会話画面へ出すために渡す。
  notify(bot, message, options = {}) {
    return options.clone ? this.cloneSeats.notify(bot, message, options) : this.#notify(bot, message, options)
  }

  get cloneSeats() {
    return this.clones ??= new CloneSeats(this, { HARNESS, OPTIONAL_ACP, MACHINE_ONLY, claudeLaunch, launchWithMachine, isMachineHarness, fallbackBot, operationLease, rateLimitWait })
  }

  // clone-seats.md: the seat-clones ports; CloneSeats owns the clone registry, apart from every main-seat map.
  runClone(input) { return this.cloneSeats.runClone(input) }
  sendClone(sessionName, message, options) { return this.cloneSeats.sendClone(sessionName, message, options) }
  stopClone(target, options) { return this.cloneSeats.stopClone(target, options) }
  cloneStatus(target) { return this.cloneSeats.cloneStatus(target) }
  onCloneTurn(listener) { return this.cloneSeats.onTurn(listener) }
  onCloneWords(listener) { return this.cloneSeats.onWords(listener) }
  cloneLoad() { return this.cloneSeats.cloneLoad() }
  closeIdleClones(options) { return this.cloneSeats.closeIdle(options) }
  mainState(botId) {
    const state = this.runningState(botId)
    return state === 'unknown' ? 'unknown' : { running: state === 'working', lastTurnEndAt: this.lastTurnEndedAt(botId) }
  }

  async #notify(bot, message, { images = [], files = [], queue = {}, onStatus = null, onInterim = null, onAnswer = null, onSummary = null, executionSource, recoveredExecution, membersLease, conversationDelivery, admissionCheck, summaryAuthority, durableReceipt = false } = {}) {
    const accountContinuation = await this.claimContinuation(bot, message, queue)
    message += await this.carryCut(bot, message, queue)
    const completion = this.submit(bot, message, { summaryAuthority, images, files, info: queue, onStatus, onInterim, onAnswer, onSummary, executionSource, recoveredExecution, membersLease, conversationDelivery, admissionCheck, accountContinuation, durableReceipt })
    completion.catch(error => process.stderr.write(`BellTeam Aiterm delivery error: ${error.stack ?? error.message}\n`))
    return completion.accepted
  }

  async restartNow(bot, version = this.stopVersions.get(bot.id), onClosed = () => {}, membersLease, admissionCheck) {
    if (!membersLease) return this.memberOperation(bot, lease => this.restartNow(bot, version, onClosed, lease, admissionCheck))
    this.membersAdmission.assertLease(membersLease)
    await this.requireAccess({ setupTest: false, botId: bot.id })
    this.requireStopVersion(bot.id, version)
    admissionCheck?.()
    const closedSession = this.session(bot)
    let closure
    try { closure = await this.changeSession(bot, 'pty_close', { session_id: closedSession }) }
    catch (error) {
      if (['not_started', 'not_issued'].includes(error?.effect)) throw error
      await this.recordDeliveryFailure(bot.id, closedSession, 'BOT_LAUNCH_FAILED')
      // control-details.md: a close Aiterm answered as failed keeps the old seat, so nothing is launched (it would meet the
      // same name or add a second seat). A close with no answer stays today's recorded unknown and launches.
      if (error?.aitermResponseReturned === true) throw Object.assign(new Error('RESTART_CLOSE_FAILED', { cause: error }), { code: 'RESTART_CLOSE_FAILED', effect: 'not_started',
        reason: String(error?.message ?? '').split('\n', 1)[0].slice(0, 300) })
    }
    if (closure) onClosed(closure, closedSession)
    await this.removeRetainedImages(bot.id)
    this.requireStopVersion(bot.id, version)
    admissionCheck?.()
    return this.wake(bot, { membersLease, allowFreshAcp: false, ...(admissionCheck ? { admissionCheck } : {}) })
  }

  // 一回の配送。受付（Aitermの受理）までと、受理したターンの終わりまでを一つのjobとして進める。
  // 続けてよいかはjobの停止結論と席の状態に聞き、停止の結論を決めるのはjob（DeliveryJob）だけ。
  submit(bot, message, { images = [], files = [], info = {}, onStatus = null, onInterim = null, onAnswer = null, onSummary = null, onStreamReply = null, transcript = false, setupTest = false, admissionCheck = () => {}, executionSource, recoveredExecution = null, membersLease, conversationDelivery, summaryAuthority = null, accountContinuation = null, durableReceipt = false } = {}) {
    const recoveryVersion = this.captureStopVersion(bot)
    let recoverySession = this.session(bot)
    if (membersLease) this.membersAdmission.assertLease(membersLease)
    const job = new DeliveryJob({
      id: this.activeId(), bot, startedAt: this.now(),
      executionSource: executionSource ? structuredClone(executionSource) : null,
      info: { ...info, message: info.message ?? message, image: images.length > 0, ...(images.length ? { image_count: images.length } : {}), ...(files.length ? { file_count: files.length } : {}) },
      stopping: () => this.executionStopping,
    })
    let conversationCallbacks = null
    if (conversationDelivery) {
      if (!this.conversationAdmission || onStatus || onInterim || onAnswer || onSummary)
        throw Object.assign(new Error('CONVERSATION_NOT_ACCEPTED'), { code: 'CONVERSATION_NOT_ACCEPTED', status: 503, effect: 'not_started' })
      const kind = transcript ? 'turn' : 'notify'
      this.conversationAdmission.claimNative(conversationDelivery, { deliveryId: info.groupId ?? job.id, target: bot.id, kind })
      job.conversationGeneration = conversationDelivery.generation
      job.conversationDelivery = conversationDelivery
      conversationCallbacks = this.conversationAdmission.callbacks(conversationDelivery)
      this.trackCompletion(this.conversationAdmission.deliveryCompletion(conversationDelivery))
      ;({ onStatus = null, onInterim = null, onAnswer = null, onSummary = null } = conversationCallbacks)
    }
    job.onSummary = onSummary
    // Every RPC of this delivery's chain goes to one Aiterm generation (aiterm-generation-pin.md).
    job.native = operationLease(this.client)
    this.activity.register(job)
    // Runs only before input is typed, so a body update hold (Z-c) refuses new input without touching running turns.
    const check = () => {
      job.assertNotStopped()
      this.assertWorkAllowed()
      this.assertInputAllowed()
      admissionCheck()
      if (membersLease) this.membersAdmission.assertLease(membersLease)
    }
    const parent = this.activity.latest(bot.id)
    let accept
    let rejectAcceptance
    const accepted = new Promise((resolve, reject) => { accept = resolve; rejectAcceptance = reject })
    accepted.catch(() => {})
    let acknowledged = false
    let endAdmission
    const admissionCompletion = new Promise(resolve => { endAdmission = resolve })
    if (membersLease) this.membersAdmission.trackCompletion(membersLease, admissionCompletion)
    let delivery, followed = false
    const completion = (async () => {
      // 差し込んだ文を取ったターンの終わりまで追ったか。追えなかった差し込みの画像は、次のターンまで残す。
      try {
        this.latestSummaryInputs.set(bot.id, job.id)
        this.backgroundSummary?.invalidate(bot.id)
        await this.executionStopping?.catch(() => {})
        job.assertNotStopped()
        // Wait for ordering, then judge the target independently of setting failure. Read again after each wait: admitted below
        // with no such change under way, so a restart or stop change found later waits for this one (switchAccount).
        for (let waited, configuration; (configuration = this.activity.configurationChanges.get(bot.id)) && configuration !== waited && !configuration.deferredSettings; waited = configuration)
          await configuration.catch(() => {})
        check()
        if (recoveredExecution) {
          if (recoveredExecution.reservation.request.kind !== 'delivery'
            || recoveredExecution.reservation.request.delivery_id !== info.groupId
            || recoveredExecution.binding?.target?.launch.session_id !== this.session(bot))
            throw Object.assign(new Error('EXECUTION_INVALID'), { code: 'EXECUTION_INVALID', effect: 'not_started' })
          // An ordinary recovery (normal configuration) is redelivered by ordinary dispatch.
          if (!recoveredExecution.ordinary) { job.execution = recoveredExecution; job.executionWasPresent = true }
        }
        check()
        this.activity.admit(job)
        await this.requireAccess({ setupTest, botId: bot.id })
        check()
        // gw05: no Aiterm session; the callbacks, failure path and release below are the same as for any delivery.
        // Repeats only for a steer whose turn ended before anything was typed: routing and limits are judged again.
        for (;;) {
          if (this.geminiWebSeats.owns(bot)) await this.routeGeminiWeb(bot, { check, membersLease, job })
          if (!this.onGeminiWeb(bot)) break
          if (!setupTest && this.accounts && this.providerLimit(bot)) {
            const { resetAt } = await this.rateLimitHold(bot, null)
            throw Object.assign(new Error('BOT_RATE_LIMIT_WAIT: the Gemini Web model is limited and no fallback step is usable'),
              { code: 'BOT_RATE_LIMIT_WAIT', effect: 'not_started', resetAt })
          }
          const webInputFrom = this.accountMember(bot) ? new Date(this.accounts.now?.() ?? Date.now()).toISOString() : null
          const answer = await this.geminiWebSeats.turn(job, message, { check, images, files, onStatus, onAnswer, transcript,
            accepted: (value = { delivery: 'running' }) => { acknowledged = true; this.activity.clearFailure(bot.id); this.clearLimitWait(bot.id); if (webInputFrom) void this.accounts.recordInput?.(bot.id, webInputFrom).catch(() => {}); accept(value); endAdmission() } })
          if (answer !== REROUTE) return answer
        }
        // harness-accounts.md "later turn, durable": taken before the input is typed, so this turn's own limit end is after it.
        const inputFrom = this.accountMember(bot) ? new Date(this.accounts.now?.() ?? Date.now()).toISOString() : null
        delivery = await this.dispatchInOrder(bot, message, images, { setupTest, check, executionJob: job, membersLease, files, accountContinuation })
        // 受理した。送信中に届いた停止の結果があれば、この受理と照らす。
        job.receipt = delivery.receipt
        // harness-accounts.md "later turn, durable": survives the seat's row (a closed seat has none).
        // Recorded only once Aiterm accepted it; a failed write is logged by the registry and stays visible to this engine.
        if (inputFrom) void this.accounts.recordInput?.(bot.id, inputFrom).catch(() => {})
        job.restartActivity = this.workState.startedActivity(bot.id, this.seatHarness(bot), delivery.session, delivery.receipt)
        job.nativeSession = delivery.session
        this.startWorkSummary(job, delivery, summaryAuthority, recoveryVersion)
        this.startRequestSummary(job, summaryAuthority)
        const tracking = this.followAcceptedDelivery(job, delivery)
        const { steered, follower } = tracking
        followed = tracking.followed
        if (followed) {
          job.nativeCompletion = this.waitUntilDone(delivery.receipt, job.controller.signal, delivery.session, job).then(async native => {
            job.nativeTerminal = true
            // a333: a stop in flight decides first; a confirmed stop must not be followed by a completion finish (checkpoint() does the same).
            await job.stopping()?.catch(() => {})
            if (!job.stopped) await job.finishExecution('completion')
            if (native.turn_id) this.activity.followedTurns.set(bot.id, native.turn_id)
            return native
          }, error => {
            // a333: our own confirmed stop aborted this wait; the turn is interrupted, not unconfirmed (idle() would throw the abort).
            // anis-deliveries-stuck (wait-contract.md): AITERM_TURN_UNSETTLED releases SeatActivity even without turnCompleted.
            job.nativeTerminal = error.turnCompleted === true || error.waitOutcome === 'unsettled' || job.stopped === true
            if (!job.nativeTerminal) {
              job.nativeUnconfirmed = error
              // control-details.md "受付後の追跡失敗の自己退役": the next valid read showing no turn on this session retires it.
              this.unconfirmedJobs.set(job, { botId: bot.id, session: delivery.session, seq: this.workState.seq, retire: async () => {
                if (job.conversationDelivery) this.conversationAdmission?.confirmNativeSettled?.(job.conversationDelivery, delivery.receipt)
                this.activity.release(job); job.native.release(); this.#jobEnded(job)
                if (!this.retainUntrackedImages(job, delivery, followed, parent)) await this.removeTemporaryImages(delivery?.imageFiles)
              } })
            }
            throw error
          })
          job.nativeCompletion.catch(() => {})
          if (conversationDelivery) {
            this.conversationAdmission.trackNativeContinuation(conversationDelivery, delivery.receipt, job.nativeCompletion, delivery.session)
            if (job.nativeClosure)
              this.conversationAdmission.confirmNativeClosure(conversationDelivery, delivery.receipt, { structuredContent: job.nativeClosure })
          }
        }
        await job.applyStopResult(job.executionStopResult)
        await job.checkpoint()
        job.step = 'running'
        await onStatus?.('running')
        job.step = 'completion'
        await job.checkpoint()
        acknowledged = true
        this.activity.clearFailure(bot.id)
        this.clearLimitWait(bot.id)
        accept({ delivery: steered ? 'steered' : 'running' })
        endAdmission()
        // 待つ手がかりを返さない差し込み（Aiterm 0.59.1まで）は、同じ席のjobの終わりを待つ。無ければ、終わりを知る道が無い。
        if (!followed) {
          if (parent) await parent.completion
          await job.checkpoint()
          await onStatus?.('delivered', null, null, { steered: true })
          return { delivery: 'steered' }
        }
        const completion = await this.waitForTurnCompletion(job, delivery, onInterim, job.nativeCompletion)
        await job.checkpoint()
        if (!job.nativeCompletion) await job.finishExecution('completion')
        if (completion.turn_id) this.activity.followedTurns.set(bot.id, completion.turn_id)
        // 動いていたターンが取り込んだ差し込みは、そのターンの一部。回答は、そのターンを始めた側が出す
        // （BellTeamが始めたターンは元の配送、席が自分で始めたターンはself-turns.mjs）。
        // 取り込まれたかを見分けられなかった時（unknown）も、回答を2回出さないよう同じに扱う。
        if (steered && completion.steer?.placement !== 'next_turn') {
          await follower?.completion.catch(() => {})
          await job.checkpoint()
          await onStatus?.('delivered', null, null, { steered: true })
          return { delivery: 'steered' }
        }
        // ここから先は、この文が始めたターン（前のターンが終わった後で新しいターンになった差し込みも含む）。
        job.step = 'answer'
        const answer = transcript ? await this.readTurnAnswer(delivery, completion, job.native.client) : undefined
        await job.checkpoint()
        // 画面に出すだけの回答なので、読めなくても配送は完了として扱う。
        if (!transcript && onAnswer && !this.machineStreams.displays(delivery.session)) {
          try {
            const text = await this.readTurnAnswer(delivery, completion, job.native.client)
            await job.checkpoint()
            if (typeof text === 'string' && text.trim()) await onAnswer(text)
          } catch (error) {
            process.stderr.write(`BellTeam answer read error: ${error.stack ?? error.message}\n`)
          }
        }
        await job.checkpoint()
        job.step = 'delivered'
        await onStatus?.('delivered')
        return transcript ? answer : { delivery: 'delivered' }
      } catch (cause) {
        // Accepted, then failed before its end: the conversation side only sees the delivery stage, so name the step here.
        // job.failure settles job.stopped (a BOT_STOPPED the driver raised before stop() marked the job, BugHub 7681ba25 r33), so it runs before the report reads it.
        let error = await job.failure(cause)
        if (acknowledged && !job.waitFailure && !job.stopped)
          void reportExecutionFailure(this.reportError, bot.id, 'delivery_completion', cause, { jobId: job.id, groupId: info.groupId, step: job.step })
        // The receipt owns the retry for this pre-input wait. A failed status would be saved before it can hold the receipt.
        // A caller holding a durable receipt (durableReceipt) owns the same retry for a seat waiting on its user (BOT_AWAITING_USER): no failed status at all.
        if (!acknowledged && !job.receipt && !job.stopped && !job.inputMayHaveStarted && error.effect === 'not_started'
          && (error.code === 'BOT_RATE_LIMIT_WAIT' || (durableReceipt && (error.code === 'BOT_AWAITING_USER' || error.code === 'BOT_BROWSER_WAIT')))) {
          if (error.code === 'BOT_AWAITING_USER') job.awaitRefused = true
          if (error.code === 'BOT_RATE_LIMIT_WAIT') error.switching ? this.clearLimitWait(bot.id, 'SWITCHING') : this.noteLimitWait(bot, error.resetAt ?? null)
          rejectAcceptance(error)
          throw error
        }
        // Ended by a module swap before any words could reach the CLI: the usual failed status is kept for every
        // caller (each has its exit: explicit resume), and the error carries the typed not-started marker so a
        // requeuing record owner (durable receipts) can deliver the same ID after the swap.
        const swapped = !job.receipt && !job.stopped && !job.inputMayHaveStarted && SWAP_CODES.includes(error.code)
        if (swapped) error.executionError = swapNotStarted()
        // a413: refused for an open question dialog (nothing typed): not a delivery failure to count or report; the failed status is kept
        // for every caller, and the durable receipt (parent) turns it back into queued.
        const awaitingUser = error.code === 'BOT_AWAITING_USER' && !job.receipt && !job.stopped && !job.inputMayHaveStarted
        // remote-seat.md "Remote-seat not-started proof": the launch never reached the CLI, so the receipt may queue the same ID.
        const remoteProof = !job.receipt && !job.stopped && !job.inputMayHaveStarted
          ? remoteSeatNotStarted(this.resolveBot?.(bot.id) ?? bot, info.groupId, error) : null
        if (remoteProof) error.remoteSeatNotStarted = remoteProof
        // delivery-details.md: nothing was typed, so the durable receipt ends failed (resendable), never unknown.
        // Only for its holder: any other caller's HTTP answer keeps the returned reason.
        if (durableReceipt && !job.receipt && !job.stopped && !job.inputMayHaveStarted && !sendOutcomeUnknown(error) && !returnedExecutionError(error.executionError))
          (error = writable(error)).executionError = { schema: 'aiterm.execution-error.v1', code: 'EXECUTION_UNCONFIRMED', effect: 'not_started', follow_up: 'none' }
        // Accepted input remains accepted when only its completion tracking fails.
        // A turn that ended with its seat keeps the accepted / completion-unknown label; turnCompleted alone silences its reports.
        const seatEnded = error.turnCompleted === true && error.waitOutcome === 'closed'
        const tracking = job.receipt && !job.stopped && (seatEnded || !job.nativeTerminal && !error.turnCompleted)
          ? [{ schema: 'bellteam.delivery-tracking.v1', admission: 'accepted', completion: 'unknown' }] : []
        const stage = job.deliveryStage ?? 'BOT_DELIVERY_FAILED'
        // Same safe fields the conversation writer stores; built here so the execution closure imports no conversation file.
        const detail = returnedMcpError(error)
        const statusFailure = { code: stage, delivery_error: { code: stage },
          ...(tracking.length ? { execution_failure: statusExecutionFailure(job.waitFailure ? 'wait' : job.step ?? 'completion', job.waitFailure ?? cause) } : {}),
          ...(detail ? { mcp_error: detail } : {}),
          ...(error.turnCompleted === true ? { turnCompleted: true } : {}) }
        // The cause of a launch-stage failure that carries no Aiterm answer was in no record (BugHub 3beb1932 / 7681ba25): keep one stderr line.
        if (!detail && !job.receipt && !job.stopped && !awaitingUser) {
          try { process.stderr.write(`BellTeam delivery failed at ${stage}: ${bot.id} ${error?.code ?? error?.name ?? 'Error'}: ${String(error?.message ?? '').slice(0, 160)}${error?.launchMeta || error?.metaKeys ? ` ${JSON.stringify({ meta_keys: error.metaKeys ?? null, launch_meta: error.launchMeta ?? null })}` : ''}\n`) } catch { /* logging only */ }
        }
        if (!job.receipt && !job.stopped && !awaitingUser) this.activity.recordFailure(job, stage)
        // a526 (harness-accounts.md "A delivery whose turn ends at the usage limit"): the seat took the text and only the TURN stopped at the
        // limit, so the delivery is delivered; the limit words, the registry entry and the one continuation at the reset are unchanged.
        const limited = error.turnCompleted === true && Boolean(job.receipt) && !job.stopped
          && (error.waitOutcome === 'rate_limited' || error.failureCategory === 'rate_limited')
        try {
          // update-hold.md H11: a Body update stopped this turn; the stopped row carries no delivery_error, so say why in words.
          const refusedRow = cause?.openCodeRow ?? error.openCodeRow
          if (!job.stopped && refusedRow) { try { await onInterim?.([refusedRow]) } catch { /* the failed status below is the record */ } }
          if (job.stopped && job.stopNotice) { try { await onInterim?.([{ text: job.stopNotice, kind: 'error' }]) } catch { /* the notice is best effort; the stopped status below is the record */ } }
          await (limited ? onStatus?.('delivered') : onStatus?.(job.stopped ? 'stopped' : 'failed', statusFailure, ...tracking))
          if (!limited && !job.stopped && !awaitingUser && !swapped && !remoteProof && error.code !== 'BOT_IMAGE_UNSUPPORTED' && error.code !== 'BOT_MEMORY_PRESSURE') await this.noticeSenderOfFailure(info, bot, stage, error)
          if (!acknowledged && !job.stopped && !awaitingUser && !swapped && error.code !== 'BOT_IMAGE_UNSUPPORTED' && error.code !== 'BOT_MEMORY_PRESSURE' && !remoteProof
            // delivery-failure-report.md: the receipt holder (direct-receipt-assembly) is the only reporter of its delivery.
            && !durableReceipt && !seatEnded && !refusedRow) await this.recordDeliveryFailure(bot.id, info.groupId ?? job.id, stage, { ...aitermFailureCause(error), ...failedSendStep(error) },
              { accepted: tracking.length > 0, outcomeUnknown: sendOutcomeUnknown(error) })
        } catch (callbackError) { if (!conversationDelivery) throw callbackError }
        finally { if (!acknowledged) rejectAcceptance(error) }
        throw error
      } finally {
        this.backgroundSummary?.invalidate(bot.id, job.id)
        this.summaryJobs.delete(job)
        endAdmission()
      }
    })()
    const release = async () => {
      try {
        if (job.nativeCompletion) await job.nativeCompletion.catch(() => {})
        if ((!job.nativeUnconfirmed || job.nativeClosure) && !this.retainUntrackedImages(job, delivery, followed, parent))
          await this.removeTemporaryImages(delivery?.imageFiles)
      } finally {
        if (!job.nativeUnconfirmed || job.nativeClosure) { this.activity.release(job); job.native.release(); this.#jobEnded(job, acknowledged) }
      }
    }
    // A leaving engine refuses the rest of the delivery; that is not its end, so the resume record stays.
    const finishActivity = () => { if (!this.leaving.signal.aborted) this.workState.finishedActivity(bot.id, job.restartActivity) }
    completion.then(finishActivity, finishActivity)
    job.completion = completion.then(async value => { await release(); return value }, async error => { await release(); throw error })
    job.completion.catch(() => {})
    let result = conversationDelivery ? completion : job.completion
    // The direct route has no user.complete: tell the same fact (machine-stream.md) before the reply is handed back to be saved.
    if (!conversationDelivery && onStreamReply) result = job.completion.then(reply => { if (this.streamDisplays(bot)) onStreamReply(); return reply })
    if (conversationDelivery) {
      // submit yields before native work, so all real references exist before issuance.
      this.conversationAdmission.trackCompletion(conversationDelivery, job.completion)
      if (conversationCallbacks.userComplete) {
        result = completion.then(async reply => { await conversationCallbacks.userComplete(reply, { stream: this.streamDisplays(bot) }); return reply })
        this.conversationAdmission.trackCompletion(conversationDelivery, result)
      }
      const finish = () => this.conversationAdmission.finish(conversationDelivery)
      result.then(finish, finish)
    }
    result.accepted = accepted
    result.admissionCompletion = admissionCompletion
    job.completion.then(() => {
      this.continuation?.succeeded(bot.id, info.groupId ?? job.id)
      if (!fallbackSession(bot.id, delivery?.session)) this.accountTurnDone(bot)
    }, async error => {
      if (job.stopped || job.stopRequested
        || job.conversationGeneration && job.conversationGeneration !== this.conversationAdmission?.capture().generation) return
      // Taken on entry: a later input or stop is after this time.
      const at = new Date(this.accounts?.now?.() ?? Date.now()).toISOString()
      let claudeLimit = false
      const onFallback = fallbackSession(bot.id, job.nativeSession)
      let failure = error.recoveryFailure ?? null
      if (onFallback) {
        claudeLimit = await this.recordFallbackClaudeLimit(bot, error, job.nativeSession)
        if (!failure?.quotaExceeded && !claudeLimit) return
        if (claudeLimit) failure = { ...failure, vendor: 'claude' }
      }
      const accountLimit = onFallback ? null : this.recordAccountLimit(bot, error) ?? this.recordAccountSignedOut(bot, error)
      // An account limit continues on the other account even without Aiterm's terminal-failure proof (harness-accounts.md).
      if (!failure && !accountLimit) return
      // Recorded where the context is processed, so a turn that ends after an engine exchange is written by the running engine.
      const cut = this.accounts && this.accountMember(bot) && (failure?.quotaExceeded && failure.vendor !== 'claude' || claudeLimit && !this.claudeAccountBot(bot))
        ? { at, failure, session: job.nativeSession, deliveryId: info.groupId ?? job.id } : null
      this.continuation?.failed({ bot, deliveryId: info.groupId ?? job.id, failure, accountLimit, onFallback, cut,
        original: { text: job.info.message, from: job.info.from ?? null, fromName: job.info.fromName ?? null },
        reconfigured: () => { this.requireStopVersion(bot.id, recoveryVersion); recoverySession = this.session(bot) },
        check: allowedMessage => {
          if (conversationDelivery) {
            if (job.conversationGeneration !== this.conversationAdmission.capture().generation)
              throw Object.assign(new Error('CONTINUATION_SUPERSEDED'), { code: 'CONTINUATION_SUPERSEDED', effect: 'not_started' })
            this.conversationAdmission.assertOpen()
          }
          this.assertConversationOccupation(bot.id)
          this.assertWorkAllowed()
          this.requireStopVersion(bot.id, recoveryVersion)
          if (this.session(bot) !== recoverySession || [...this.activity.jobs].some(other => other.bot.id === bot.id
            && !(allowedMessage && other.info.from === 'scheduler' && other.info.message === allowedMessage)))
            throw Object.assign(new Error('CONTINUATION_SUPERSEDED'), { code: 'CONTINUATION_SUPERSEDED', effect: 'not_started' })
        } })
    }).catch(() => {})
    return result
  }

  followAcceptedDelivery(job, delivery) {
    const steered = delivery.receipt.mode === 'agent_steer'
    const followed = !delivery.untracked && (!steered || delivery.steer !== null)
    // 次の送信もこの印を使うため、追跡担当の選択と設定は同期で行う。
    const follower = steered ? this.activity.follower(job.bot.id) : null
    job.follows = followed && !follower
    const { event_cursor: cursor, launch_id: launchId } = delivery.receipt
    // current-work.md "Non-Codex word watch": a span whose start token is not past this cursor holds this sent turn.
    if (Number.isInteger(cursor)) this.activity.sentCursors.set(job.bot.id, { launchId, cursor })
    // Aiterm dispatches only to an idle seat, so a word watch's turn is over; its token reads would take this turn's words.
    if (!steered) { const watch = this.activity.watches.get(job.bot.id); if (watch?.wordsOnly) watch.end() }
    return { steered, followed, follower }
  }

  async readTurnAnswer(delivery, completion, client = this.client) {
    // Bind the read to this delivery's Claude input: a next input to the seat must not change which answer is read (wait-contract.md).
    const inputId = !completion.operation_id && /^[a-f0-9]{32}$/u.test(delivery.receipt?.input_id ?? '') ? delivery.receipt.input_id : null
    // A steer that started the next turn has no input_id; its input_ref binds the read the same way (a445).
    const inputRef = !completion.operation_id && !inputId && completion.steer?.placement === 'next_turn'
      && (delivery.receipt?.vendor === 'claude' || ACP_HARNESSES.has(delivery.receipt?.harness))
      ? delivery.steer?.inputRef ?? null : null
    try {
      return transcriptText(await client.call('pty_read', {
        session_id: delivery.session,
        agent_transcript: true,
        ...(completion.operation_id ? { operation_id: completion.operation_id } : {}),
        ...(inputId ? { input_id: inputId } : {}),
        ...(inputRef ? { input_ref: inputRef } : {}),
      }), completion)
    } catch (error) {
      // The turn completed (the caller holds its completion); Aiterm only says a later turn's result replaced this input's text, so the
      // delivery stands with an empty answer instead of a tracking failure (wait-contract.md "Replaced answer", BugHub 95f155b7/7681ba25).
      if (/\bAITERM_TRANSCRIPT_INPUT_REPLACED\b/u.test(`${error?.aitermErrorCode ?? ''} ${error?.message ?? ''}`)) return ''
      throw error
    }
  }

  retainUntrackedImages(job, delivery, followed, parent) {
    const temporary = delivery?.imageFiles.filter(file => file.temporary) ?? []
    // An accepted send whose end cannot be followed (untracked dispatch) keeps its images until the seat's next dispatch.
    if (job.stopped || (delivery?.receipt.mode !== 'agent_steer' && !delivery?.untracked) || followed || parent || !temporary.length) return false
    const retained = this.retainedImages.get(job.bot.id) ?? []
    retained.push(...temporary)
    this.retainedImages.set(job.bot.id, retained)
    return true
  }

  async waitForTurnCompletion(job, delivery, onInterim, nativeCompletion) {
    // opencode-seat.md "Failures": one row per failed turn, so the stream's own error words are not relayed for OpenCode.
    const opencode = delivery.receipt?.harness ? delivery.receipt.harness === OPENCODE_MACHINE : job.bot.harness === 'opencode'
    const relay = opencode && onInterim ? words => { const rest = words.filter(word => word.kind !== 'error'); return rest.length ? onInterim(rest) : undefined } : onInterim
    const interim = relay && job.follows
      ? this.followInterim(delivery.session, delivery.receipt, relay, { from: delivery.steer?.interimFrom, client: job.native?.client }) : null
    let completion
    try {
      completion = await (nativeCompletion ?? this.waitUntilDone(delivery.receipt, job.controller.signal, delivery.session, job, null))
    } catch (error) {
      void reportExecutionFailure(this.reportError, job.bot.id, 'delivery_wait', error, {
        jobId: job.id, groupId: job.info?.groupId, stopRequested: job.stopRequested,
        stopped: job.stopped, waitAborted: job.controller.signal.aborted, seatClosing: job.seatClosing === true,
      })
      job.waitFailure = error
      const seen = await interim?.stop()
      // BugHub 95f155b7: our own restart/delete close ended the wait before its confirmation reached the job; it ends as the stop it is.
      if (job.seatClosing === true && [undefined, 'closed'].includes(error?.waitOutcome)) {
        job.markStopped()
        throw stoppedError()
      }
      // 記録にエラーの知らせが無い時（Grok・Cursor、記録に残らない利用上限）は、Aitermが返した理由を代わりに出す。
      const model = opencode ? await this.#turnModel(job.bot, delivery.session, delivery.receipt) : null
      const failed = opencode ? openCodeFailureRow(model, error.failureReason) : null
      // opencode-seat.md: a refused key closes the process, so the next message takes the key saved by then.
      if (failed?.code === 'OPENCODE_API_KEY_PROBLEM') await this.patchRuntimeLaunch(delivery.session, { keyRevision: null })
      if ((opencode ? onInterim : interim && !seen.error) && String(error.message).startsWith('AITERM_TURN_'))
        await onInterim([failed || (opencode && await openCodeUnknownRow(model, error, this.openCode)) || { text: turnFailureWords(error.message), kind: 'error' }])
      throw error
    }
    await interim?.stop()
    return completion
  }

  // その席のターンを終わりまで追っているjob（配送で始めたターン、追っている差し込み、見つけた席のターン）。
  follower(botId) {
    return this.activity.follower(botId)
  }

  startWorkSummary(job, delivery, authority, stopVersion) {
    const receipt = delivery.receipt, bot = job.bot
    if (!this.backgroundSummary || !authority || receipt?.schema !== 'aiterm.pty-send-result.v1'
      || receipt.session_id !== delivery.session || !/^[a-f0-9]{32}$/u.test(receipt.launch_id)
      || this.latestSummaryInputs.get(bot.id) !== job.id) return
    const input = { botId: bot.id, sessionId: delivery.session, launchId: receipt.launch_id, inputRevision: job.id,
      deliveryId: job.info.groupId, context: job.info.context, contextId: job.info.contextId }
    const assertCurrent = expected => {
      if (!Object.keys(input).every(key => expected[key] === input[key]) || job.stopped || job.stopRequested || job.nativeTerminal || job.nativeUnconfirmed
        || this.latestSummaryInputs.get(bot.id) !== job.id || this.session(bot) !== delivery.session
        || this.stopVersions.get(bot.id) !== stopVersion || this.sessionChanges.has(bot.id)) return false
      this.assertWorkAllowed()
      return true
    }
    this.summaryJobs.add(job)
    // The sender's request (and its leases) ends at acceptance; the summary lives as long as this job, so it
    // keeps only who sent it. Its read runs in its own short operation (current-work.md).
    const context = Object.freeze({ actor: authority.context.actor, rootMethod: authority.context.rootMethod })
    this.backgroundSummary.accept(input, { context, assertCurrent })
  }

  // One summary per Bot-to-Bot delivery group; the room responders of one post share it (current-work.md "Request summary").
  startRequestSummary(job, authority) {
    const groupId = job.info.groupId
    if (typeof this.backgroundSummary?.request !== 'function' || authority?.context?.actor?.kind !== 'bot'
      || !['direct', 'room'].includes(job.info.context) || typeof groupId !== 'string' || !groupId) return
    const jobs = () => [...this.activity.active.values()].filter(item => item.info?.groupId === groupId)
    this.backgroundSummary.request(groupId, job.info.message, {
      current: () => jobs().length > 0,
      ready: () => {
        for (const item of jobs()) this.activity.emit(item)
        // delivery.summary (current-work.md "Request summary"): the same phrase as the edge label, once per delivery, 1-200 characters; a refused or late callback never matters.
        const phrase = [...(this.backgroundSummary.requestSummary(groupId) ?? '')]
        if (!phrase.length) return
        const text = phrase.length > 200 ? phrase.slice(0, 199).join('') + '…' : phrase.join('')
        for (const item of jobs()) if (typeof item.onSummary === 'function') Promise.resolve().then(() => item.onSummary(text)).catch(() => {})
      },
    })
  }

  // one-running-judgment (current-work.md "One judgment"): the one place that decides "is this seat working". The Lattice nudge (turns.read),
  // the member list, the 相関図 and the apps all read it; a schedule is never an input (a71). a485: a turn BellTeam runs or follows counts at once.
  runningState(botId) {
    const state = this.workState.turn(botId).state
    if (this.geminiWebSeats.running.has(botId)) return 'working'
    if (state === 'working' || (state === 'idle' && this.workState.own(botId))) return 'working'
    // A stop or a new session resets the observation to unknown on purpose; only a read taken after that lets the running turn override it.
    return !this.isIdle(botId) && this.workState.readAfterReset(botId) ? 'working' : state
  }

  currentWork(bot) {
    const native = this.workState.snapshot(bot.id, this.session(bot), !this.sessionChanges.has(bot.id))
    // The DTO's working/idle is the judgment's; the native observation only fills the time and the summary around it.
    const snapshot = native.state !== 'working' && this.runningState(bot.id) === 'working' ? { ...native, state: 'working', observedAt: native.observedAt ?? this.now() } : native
    return this.backgroundSummary ? this.backgroundSummary.snapshot(bot.id, this.session(bot), snapshot)
      : { ...snapshot, summary: null, summaryStatus: 'missing', summaryUpdatedAt: null, source: null }
  }

  currentWorkBinding() { return null }

  currentTurn(botId, options) { return this.workState.turn(botId, options) }
  // The lattice nudge's post-turn cooldown reads it. Never stamped by a fork or by a job that sent nothing.
  lastTurnEndedAt(botId) { return this.lastEndedAt.get(botId) ?? null }
  #stampEnded(botId) { if (this.runningState(botId) !== 'working') this.lastEndedAt.set(botId, Date.parse(this.now())) }
  #jobEnded(job, acknowledged = false) { if (acknowledged || job.receipt || job.inputMayHaveStarted === true) this.#stampEnded(job.bot.id) }
  // a41: why an idle seat still works on its own ({kind, detail, since}) or null; the facade composes it into working.
  ownWork(botId) { return this.workState.own(botId) }

  // The same after_turn stream for the managed (no execution factory) path; the facade wraps the engine instead.
  watchCurrentTurn(listener) { return watchCurrentTurn(listener => this.watchQueue(listener), botId => this.currentTurn(botId, { startedAt: true }), listener) }

  updateWorkSummary() {
    throw Object.assign(new Error('CURRENT_WORK_FORBIDDEN'), { code: 'CURRENT_WORK_FORBIDDEN', status: 403 })
  }

  // 席の今のターン（Aiterm 0.60.0、ADR 0122）。席のsessionごとに、動いているターン・{ state: 'idle' }・null（分からない）。
  // All supported activity rows feed CurrentWork; only Codex supplies the legacy watch/wait contract.
  seatTurns(bots = []) { return this.#seatTurns(bots, this.client) }

  // The live seat's harness until a relaunch replaces it; a saved harness change applies from that relaunch.
  // After an engine exchange the in-memory record is empty; the launch record (D5) keeps the last launch's harness.
  seatHarness(bot) {
    const session = this.session(bot), seat = this.seatHarnesses.get(bot.id)
    if (seat?.session === session) return seat.harness
    const recorded = this.runtimeLaunches?.[session]?.harness
    return [...HARNESS.values()].includes(recorded) ? recorded
      : this.claudeAccountBot(bot) && codexAccountSession(bot.id, session) ? 'codex-cli' : HARNESS.get(bot.harness)
  }

  async seatAcpEvidence(bot, { observe = false, options } = {}) {
    const record = (await this.readRuntimeLaunches())[this.session(bot)]
    const effective = record?.fallback ? record.harness : HARNESS.get(bot.harness)
    const recorded = effective === 'antigravity-machine' ? effective
      : record?.machine === true ? OPTIONAL_ACP.get(record.harness) : null
    if (recorded) return { harness: recorded, observation: observe ? await this.observeForDispatch(bot, undefined, null, options) : null }
    const harness = OPTIONAL_ACP.get(effective)
    if (record || !harness) return null
    const observation = await this.observeForDispatch(bot, undefined, null, options)
    return observation?.exists === true && observation.harness === harness ? { harness, observation } : null
  }

  async #seatTurns(bots, client, feed = null) {
    await this.readRuntimeLaunches()
    const read = this.workState.beginRead(bots.map(bot => {
      const session = this.session(bot), version = this.stopVersions.get(bot.id), harness = this.seatHarness(bot)
      return { botId: bot.id, sessionId: session, harness, current: () => this.session(bot) === session
        && this.seatHarness(bot) === harness && this.stopVersions.get(bot.id) === version && !this.sessionChanges.has(bot.id) }
    }))
    // a41: the Owner-approved exclusion list travels with the read; own_work counts processes only when Aiterm echoes its digest.
    const exclusions = await readRunningExclusions(this.runningExclusionsPath)
    if ((exclusions === null) !== Boolean(this.exclusionsBroken)) {
      this.exclusionsBroken = exclusions === null
      if (this.exclusionsBroken) this.reportError({ code: 'RUNNING_EXCLUSIONS_UNAVAILABLE', module: 'execution' })
    }
    const sent = exclusions && exclusionsMeta(exclusions, read.targets)
    read.digest = sent?.digest ?? null
    const readAt = this.machineStreams.beginRead()
    const meta = sent ? { ...CALLER_META, 'aiterm/own_work_exclusions': sent } : null
    let result, fed = null, extra = null
    let sessionsVersion = this.sessionsVersion
    const listedAt = Date.now()
    try {
      if (feed) {
        fed = await feed.list(meta ?? CALLER_META)
        sessionsVersion = this.sessionsVersion
        result = fed.result ?? { structuredContent: { sessions: fed.sessions } }
      } else result = await client.call('pty_list', { include: ['turn', 'own_work'] }, { meta: meta ?? CALLER_META })
    } catch (error) {
      // Seats on `remote` are read per machine, so a failed local list must not skip their rows or their lost-route resume.
      const remote = await this.remoteSeats?.routes.views(meta, Boolean(feed)).catch(() => null)
      const answered = new Set([...(remote?.rows.map(row => row.session_id) ?? []), ...(remote?.unread ?? [])])
      this.workState.endRead({ seq: read.seq, targets: read.targets.filter(target => answered.has(target.sessionId)) },
        { schema: 'aiterm.seat-turns.v1', seats: remote?.rows, unread: remote?.unread, asOf: remote?.mark })
      this.workState.endRead({ seq: read.seq, targets: read.targets.filter(target => !answered.has(target.sessionId)) }, null)
      if (this.seatMcpSeen) this.resumeLostRoutes(bots, remote?.rows ?? [])
      throw error
    }
    const aiterm = result?._meta?.['aiterm/seat_turns']
    let data = genericSeatData(aiterm, result?.structuredContent?.sessions)
    // remote-route.md: seats launched on `remote` are not in this relayed list; one pty_list per machine adds their rows (same shape).
    if (data && Array.isArray(data.seats) && this.remoteSeats) {
      extra = await this.remoteSeats.routes.views(meta, Boolean(feed)).catch(() => null)
      if (extra) data = { ...data, seats: [...data.seats, ...extra.rows], unread: [...(Array.isArray(data.unread) ? data.unread : []), ...extra.unread] }
    }
    // A held row is confirmed as of the start of the last answered call: settledAfter and a pending summary judge by that.
    const held = fed && !fed.result ? fed : null, marks = [held?.mark, extra?.mark].filter(Number.isInteger)
    if (data && marks.length) data = { ...data, unread: [...(Array.isArray(data.unread) ? data.unread : []), ...(held?.unread ?? [])],
      asOf: Math.min(...marks) }
    // machine-stream.md "Readers after a body restart": listed rows (with or without a turn) offer their stream reader; never breaks the seat view.
    const listed = result?.structuredContent?.sessions
    // The same rows as a plain pty_list (hibernated and vanished seats included): they renew the held list (localSessions).
    if (!fed || fed.result) { if (Array.isArray(listed)) this.holdSessions(listed, sessionsVersion, listedAt) }
    // Held from the merged table, never from the changed rows; a table that may predate our own launch or close is not held.
    else if (fed.all && fed.at >= this.sessionsDroppedAt + SEAT_LOOK_MS && fed.at > (this.heldSessions?.at ?? 0))
      this.holdSessions(fed.all, sessionsVersion, fed.at)
    await this.#offerMachineStreams([...(Array.isArray(listed) ? listed : []), ...(extra?.listed ?? [])], readAt)
      .catch(error => process.stderr.write(`BellTeam machine stream resume: ${error?.message}\n`))
    // A dead CLI leaves its turn record open (Codex rollout): the launch that ended here is idle and not live.
    if (this.exitedLaunches.size && Array.isArray(data?.seats)) data = { ...data, seats: data.seats.map(seat =>
      seat?.launch_id && this.exitedLaunches.get(seat.session_id) === seat.launch_id
        ? { ...seat, turn: { state: 'idle' }, ...(typeof seat.current_command === 'string' ? { current_command: 'bash' } : {}) } : seat) }
    this.workState.endRead(read, data)
    try { this.seatViewShadow.compare(aiterm, result) } catch { this.seatViewShadow.unavailable++ }
    if (this.seatMcpSeen && Array.isArray(data?.seats)) this.resumeLostRoutes(bots, data.seats)
    if (!data) return null
    if (data.schema !== 'aiterm.seat-turns.v1' || data.error || !Array.isArray(data.seats))
      throw new Error(`AITERM_SEAT_TURNS_INVALID: ${data.error ?? data.schema}`)
    // Codex rows keep the watch/wait contract; other rows carry their launch for the word-watch start check.
    // An unread session is still held by Aiterm: null (unknown) keeps its watch, while a gone session is absent and ends it.
    const unread = (Array.isArray(data.unread) ? data.unread : []).map(id => [id, null])
    return new Map(unread.concat(data.seats.filter(seat => seat?.session_id).map(seat => [seat.session_id, baseHarness(seat.harness) === 'codex-cli' && seat.turn?.wait_process || !seat.turn
      ? seat.turn && (seat.launch_id ? Object.assign(seat.turn, { launch_id: seat.launch_id }) : seat.turn) : { ...seat.turn, codex: false, launch_id: seat.launch_id }])))
  }

  // remote-seat.md "Resume after the route came back" (t29): the forward was rebuilt after this seat launched and its CLI has
  // not reached the seat MCP since, so it may have given up on its tools. Resume the same conversation once it is idle.
  resumeLostRoutes(bots, rows) {
    const now = Date.now()
    for (const bot of bots) {
      if (!isRemoteBot(bot) || !['claude-code', 'codex-cli'].includes(this.seatHarness(bot))) continue
      const session = this.session(bot), launched = Date.parse(this.runtimeLaunches?.[session]?.capturedAt)
      // Closed but not woken: hibernation may remove the row, so this record drives the retry. Exit: our wake succeeds,
      // or any later launch (ordinary wake, restart) moves capturedAt past the close.
      const waking = this.routeWakes.get(session)
      if (waking) {
        if (Number.isFinite(launched) && launched > waking.closedAt) { waking.link.send({ type: 'LAUNCHED' }); this.routeWakes.delete(session); continue }
        if (waking.link.value !== 'closed' || now < waking.retryAt || !this.isIdle(bot.id)) continue
        waking.link.send({ type: 'WAKE' })
        void this.resumeRemoteSeat(bot, { closed: true }).then(done => {
          waking.link.send({ type: done ? 'RESUMED' : 'NOT_TAKEN' })
          if (done) this.routeWakes.delete(session)
        }, error => { waking.retryAt = this.routeRetryAt(bot, `${session}@wake`, error); waking.link.send({ type: 'WAKE_FAILED' }) })
        continue
      }
      const row = rows.find(item => item?.session_id === session), route = Date.parse(row?.route_since)
      // A hibernated/resuming seat is not woken by a Body restart (remote-seat.md "Seat liveness").
      if (dormantSeats.has(row?.current_command)) continue
      if (!Number.isFinite(route) || !Number.isFinite(launched) || route <= launched) continue
      const seen = this.seatMcpSeen(session)
      if (Number.isFinite(seen) && seen >= route) continue
      // The states of one rebuilt route are lost-route-resume.machine.json.
      const key = `${session}@${row.route_since}`, lost = this.routeResumes.get(key) ?? { link: createRunner(lostRouteMachine), retryAt: 0 }
      // remote-seat.md: Aiterm's answer about the seat itself holds until the seat runs a turn; seeing it work re-arms the close.
      if (lost.link.value === 'held') { if (!this.isIdle(bot.id) || this.currentTurn(bot.id).state !== 'idle') lost.link.send({ type: 'SEAT_WORKED' }); continue }
      if (lost.link.value === 'resuming' || now < lost.retryAt || !this.isIdle(bot.id) || this.currentTurn(bot.id).state !== 'idle') continue
      this.routeResumes.set(key, lost)
      lost.link.send({ type: 'CLOSE' })
      void this.resumeRemoteSeat(bot).then(done => {
        lost.link.send({ type: done ? 'RESUMED' : 'NOT_TAKEN' })
        if (done) this.routeResumes.delete(key)
      }, error => {
        if (!Number.isFinite(error?.routeClosedAt)) {
          // remote-seat.md: the hold until the seat's next turn is the designed path, not a failure; it files no diagnostic (829de1dc).
          const refused = SEAT_REFUSALS.has(aitermCode(error))
          lost.retryAt = refused ? 0 : this.routeRetryAt(bot, key, error)
          lost.link.send({ type: refused ? 'SEAT_REFUSED' : 'CLOSE_FAILED' })
          return
        }
        this.routeResumes.delete(key)
        lost.link.send({ type: 'WAKE_FAILED' })
        this.routeWakes.set(session, { link: lost.link, closedAt: error.routeClosedAt, retryAt: this.routeRetryAt(bot, `${session}@wake`, error) })
      })
    }
  }

  // No give-up: AGENT_BUSY tries at the next idle poll, any other failure after RESUME_RETRY_MS (one diagnostic per route and stage).
  // The close stage holds SEAT_REFUSALS until the seat's next turn instead (resumeLostRoutes).
  routeRetryAt(bot, key, error) {
    const code = aitermCode(error)
    // a401b: a close that timed out and whose seat could not be read proves no failure; asked again at the retry.
    // An unreachable terminal (asleep, offline) is the designed wait: the reachability notice tells the Owner and the retry below resumes by itself (829de1dc).
    // An Owner pause or stop ends the resume on purpose: not filed, and the retry below resumes once it is lifted.
    if (!this.routeReported.has(key) && error?.closeUnconfirmed !== true && !reachability(code) && code !== 'AI_GLOBAL_PAUSED' && code !== 'BOT_STOPPED') {
      this.routeReported.add(key)
      // diagnostics accepts the detail only as diagnostic_log text (src/diagnostics.mjs).
      const message = String(error?.message ?? '').replace(/\s+/gu, ' ').slice(0, 300)
      this.reportError({ code: 'REMOTE_SEAT_RESUME_REFUSED', module: 'execution',
        diagnostic_log: `bot=${bot.id} stage=${key.endsWith('@wake') ? 'wake' : 'close'} reason=${code ?? 'none'}${error?.seatOpen === true ? ' seat=open' : ''} message=${message || 'none'}` })
    }
    return code === 'AGENT_BUSY' ? 0 : Date.now() + RESUME_RETRY_MS
  }

  // remote-seat.md "Close timeout" (a401b, BugHub 829de1dc): the 60 s MCP limit ends the wait, not Aiterm's close. Read the seat once;
  // a closed seat is a success (returns), an open seat or an unreadable one rethrows the original error with what the read proved.
  async seatClosedAfterTimeout(bot, error, session = this.session(bot)) {
    if (error?.code !== -32001 || error.aitermResponseReturned === true) throw error
    let observation
    try {
      observation = session === this.session(bot) ? await this.observe(bot)
        : (await this.client.call('pty_observe', { session_id: session })).structuredContent
    } catch { observation = null }
    const valid = observation?.schema === 'aiterm.pty-observe-result.v1' && observation.session_id === session
    // Only the lifecycle state proves the close finished: exists:false / pane_alive:false also show while Aiterm is still stopping.
    if (valid && observation.state === 'hibernated') return
    const open = valid && observation.exists === true && observation.pane_alive !== false && !['hibernated', 'unknown'].includes(observation.state)
    throw Object.assign(writable(error), open ? { seatOpen: true } : { closeUnconfirmed: true })
  }

  // Hibernate keeps the conversation; the ordinary wake resumes it with a fresh seat credential (Aiterm 0.70.41 E8).
  // A wake failure after a successful close carries routeClosedAt, so the caller retries the wake alone.
  resumeRemoteSeat(bot, { closed = false } = {}) {
    if (!this.isIdle(bot.id) || this.activity.configurationChanges.has(bot.id)) return Promise.resolve(false)
    return this.memberOperation(bot, membersLease => this.activity.configurationChanges.track(bot.id, (async () => {
      let closedAt = null
      if (!closed) {
        try { await this.changeSession(bot, 'pty_close', { session_id: this.session(bot), hibernate: true }) }
        catch (error) { await this.seatClosedAfterTimeout(bot, error) }
        closedAt = Date.now()
      }
      try { await this.wake(bot, { membersLease }) } catch (error) {
        if (closedAt === null) throw error
        throw Object.assign(new Error(error?.message ?? 'REMOTE_SEAT_WAKE_FAILED', { cause: error }),
          { code: error?.code, aitermErrorCode: error?.aitermErrorCode, routeClosedAt: closedAt })
      }
      return true
    })()))
  }

  // BellTeamが始めていないターン（Aitermの子の結果で始まったターンなど）を見つけて追う。
  // 席の今のターンを返さない版のAitermではfalseを返す。
  async watchSeatTurns(bots, { onInterim = null, groupId = randomUUID, allowNew = () => true } = {}) {
    const versions = new Map(bots.map(bot => [bot.id, this.stopVersions.get(bot.id)]))
    // Turns read here carry this generation's wait process and interim offsets; each started watch holds it.
    const lease = operationLease(this.client)
    try { return await this.#watchSeatTurns(bots, versions, lease, { onInterim, groupId, allowNew }) }
    finally { lease.release() }
  }

  async #watchSeatTurns(bots, versions, lease, { onInterim, groupId, allowNew }) {
    const turns = await this.#seatTurns(bots, lease.client, this.seatFeed)
    if (!turns) return false
    for (const bot of bots) {
      if (versions.get(bot.id) !== this.stopVersions.get(bot.id) || this.accountRecoveries.has(bot.id)) continue
      const session = this.session(bot)
      const turn = turns.get(session)
      const watch = this.activity.watches.get(bot.id)
      // 追っているターンがもう動いていない。止められたターンでは、Aitermの待ちは返らない（完了の印だけを待つ）。
      // nullは「分からない」なので、追い続ける。
      const watchable = turn?.state === 'running' && (turn.codex !== false || this.wordWatchable(bot.id, turn))
      // A row says running, no job or watch shows it, and none will start: the lamp stays idle. Say why once per turn, so a wrong lamp has a reason on record.
      if (turn?.state === 'running' && !watch && this.isIdle(bot.id) && this.#unwatchedTurns.get(bot.id) !== turn.turn_id) {
        const reason = !allowNew() ? 'not_accepting' : !watchable ? 'not_watchable' : this.activity.followedTurns.get(bot.id) === turn.turn_id ? 'already_followed' : null
        if (reason) {
          this.#unwatchedTurns.set(bot.id, turn.turn_id)
          process.stderr.write(`BellTeam seat turn not watched: ${bot.id} ${session} turn=${turn.turn_id} reason=${reason} codex=${turn.codex} interim_from=${turn.interim_from ?? null}\n`)
        }
      }
      if (watch && turn?.state === 'running' && turn.turn_id !== watch.turnId) {
        if (allowNew() && watchable) this.watchTurn(bot, session, turn, { onInterim, groupId, lease })
        watch.end()
        continue
      }
      if (watch && (turn === undefined || turn?.state === 'idle')) watch.end()
      if (allowNew() && watchable && this.isIdle(bot.id) && this.activity.followedTurns.get(bot.id) !== turn.turn_id)
        this.watchTurn(bot, session, turn, { onInterim, groupId, lease })
    }
    return true
  }

  // 見つけたターンを終わりまで「処理中」に出し、合間の言葉を出す。
  // 回答は運ばない。席が自分で始めたターンの回答は、self-turns.mjsがThroughlineから出す（オーナー裁定 2026-10-01）。
  assertConversationOccupation(botId) {
    const generation = this.conversationAdmission?.capture().generation
    if (this.activity.of(botId).some(item => item.nativeUnconfirmed
      || item.conversationGeneration && item.conversationGeneration !== generation))
      throw Object.assign(new Error('CONVERSATION_NOT_ACCEPTED'), { code: 'CONVERSATION_NOT_ACCEPTED', status: 503, effect: 'not_started' })
  }

  // current-work.md "Non-Codex word watch": a start token, and no BellTeam-sent turn of this launch inside the span.
  wordWatchable(botId, turn) {
    const start = interimStartCursor(turn.interim_from), sent = this.activity.sentCursors.get(botId)
    return start !== null && !(sent && sent.launchId === turn.launch_id && sent.cursor >= start)
  }

  watchTurn(bot, session, turn, { onInterim, groupId, lease = null }) {
    try { this.assertConversationOccupation(bot.id) } catch { return null }
    const watch = new SeatTurnWatch({ id: this.activeId(), bot, session, turn, groupId: groupId(), now: this.now() })
    // The seat's own turn is shown from the stream: conversation's SelfTurns must not draw its answer again (shown.read stream).
    if (this.machineStreams.displays(session)) watch.shown.stream = true
    // A non-Codex span has no waiter; its readInterim answer carries the token's cursor instead of the null event_cursor.
    const wordsOnly = watch.wordsOnly = turn.codex === false
    const receipt = wordsOnly ? { ...turn, event_cursor: interimStartCursor(turn.interim_from) } : turn
    let operationLease, conversationDelivery, words = onInterim
    if (this.conversationAdmission) {
      operationLease = this.conversationAdmission.tryEnter(undefined, watch.id)
      watch.conversationGeneration = operationLease?.generation
      if (!operationLease) return null
      try {
        conversationDelivery = this.conversationAdmission.registerDelivery(operationLease, {
          deliveryId: watch.info.groupId, target: bot.id, kinds: onInterim ? ['delivery.words'] : [],
          dispatch: (kind, params, binding) => onInterim(bot.id, watch.info.groupId, params.words, binding),
        })
        words = onInterim ? (botId, groupId, value) => this.conversationAdmission.invoke(conversationDelivery, 'delivery.words', { words: value }) : null
      } catch (error) { this.conversationAdmission.finish(operationLease); throw error }
    }
    const startedAt = new Date(this.accounts?.now?.() ?? Date.now()).toISOString()
    watch.completion = (async () => {
      // The observer's lifetime is registered before the first native waiter/interim read.
      await Promise.resolve()
      const say = words ? async value => {
        // harness-accounts.md: a self-started turn's limit reaches BellTeam only as this word (no wait result).
        const limit = value.find(word => word.kind === 'error' && isLimitText(word.text))
        if (limit) limited = true
        if (limit && !fallbackSession(bot.id, session))
          this.recordAccountLimit(bot, { waitOutcome: 'rate_limited', limitText: limit.text })
        await words(bot.id, watch.info.groupId, value)
        watch.shown.words.push(...value.filter(word => word.kind !== 'error').map(word => word.text.trim()).filter(Boolean))
      } : null
      const interim = say ? this.followInterim(session, receipt, say, { from: turn.interim_from, turnId: turn.turn_id, client: lease?.client }) : null
      let turnCompleted = false, limited = false, clean = false
      // A words-only watch has no waiter: the exit check is its only way to end on a dead CLI.
      const exit = wordsOnly ? this.#watchSeatExit(turn.launch_id, session, lease?.client) : null
      try {
        let failure = null
        await Promise.race([watch.ended, (exit ? exit.seen.then(() => { throw cliExitedTurn() })
          : this.waitUntilDone(turn, watch.stop.signal, session, null, lease?.client ?? null))
          .then(() => { turnCompleted = true }, error => { failure = error; turnCompleted = error.turnCompleted === true })])
        const seen = await interim?.stop()
        clean = !failure && !watch.stop.signal.aborted
        if (!failure || watch.stop.signal.aborted) return
        void reportExecutionFailure(this.reportError, bot.id, 'seat_watch', failure)
        // エラーや利用上限で終わったターンは、配送したターンと同じく、記録に知らせが無い時だけAitermが返した理由を出す。
        if (say && !seen?.error && /^AITERM_TURN_(?:ERROR|RATE_LIMITED|CLI_EXITED)\b/u.test(failure.message))
          await say([{ text: turnFailureWords(failure.message), kind: 'error' }])
        else {
          try { process.stderr.write(`BellTeam seat turn: ${turnCompleted ? failure.message : JSON.stringify(executionFailureReport(bot.id, 'seat_watch', failure))}\n`) }
          catch { /* Logging must not end a running native turn. */ }
        }
      } catch (error) {
        void reportExecutionFailure(this.reportError, bot.id, 'seat_watch', error)
        try { process.stderr.write(`BellTeam seat turn error: ${JSON.stringify(executionFailureReport(bot.id, 'seat_watch', error))}\n`) }
        catch { /* Logging must not end a running native turn. */ }
      } finally {
        exit?.stop()
        // A failed waiter does not prove native completion; the existing seat observer ends this watch.
        if (!turnCompleted && !watch.stop.signal.aborted) await watch.ended
        // harness-accounts.md: a turn the seat ran by itself to a normal end came after the cut.
        if (clean && !limited && this.accounts?.cut?.(bot.id)) void this.accounts.recordInput(bot.id, startedAt).catch(() => {})
        watch.shown.endedAt = Date.parse(this.now())
        this.activity.endWatch(watch); this.#stampEnded(bot.id)
      }
    })()
    this.activity.beginWatch(watch)
    if (lease) { const release = lease.hold(); watch.completion.then(release, release) }
    if (conversationDelivery) {
      this.conversationAdmission.trackCompletion(conversationDelivery, watch.completion)
      const finish = () => this.conversationAdmission.finish(conversationDelivery)
      watch.completion.then(finish, finish)
      this.conversationAdmission.finish(operationLease)
    }
    return watch
  }

  #unwatchedTurns = new Map() // botId -> turn_id already logged as "row says running, no watch"

  // 席が自分で始めたターンのうち、最後に追ったターンで合間の言葉として出した文と、追い終えた時刻。
  shownInSelfTurn(botId) {
    return this.activity.shownWords.get(botId) ?? null
  }

  consumeShownWords(botId, shown, prefix) {
    if (!Array.isArray(prefix) || prefix.some(word => typeof word !== 'string'))
      throw Object.assign(new Error('CONVERSATION_SHOWN_INVALID'), { code: 'CONVERSATION_SHOWN_INVALID' })
    if (!prefix.length || !shown || this.shownInSelfTurn(botId) !== shown
      || !prefix.every((word, index) => shown.words[index] === word)) return false
    shown.words.splice(0, prefix.length)
    return true
  }

  idle(botId) {
    return this.activity.whenIdle(botId)
  }

  isIdle(botId) {
    return this.activity.idle(botId)
  }

  restartIfIdle(bot) {
    if (!this.isIdle(bot.id)) return Promise.resolve({ restarted: false, reason: 'busy' })
    return this.restart(bot).then(result => ({ restarted: true, ...result }))
  }

  deliveryBots() {
    return this.activity.stopTargets().map(job => job.bot)
  }

  // requestSummary: the 相関図 edge label (current-work.md "Request summary"); null until ready, on failure, or on an older body.
  queueItems(filter = {}) {
    const forks = [...(this.activity.forks?.values() ?? [])].map(fork => fork.row).filter(row => !filter.botId || row.botId === filter.botId)
      .filter(row => !filter.roomId || (row.context === 'room' && row.contextId === filter.roomId))
    const items = [...this.activity.items(filter), ...forks], summary = this.backgroundSummary
    if (typeof summary?.requestSummary !== 'function') return items
    return items.map(item => ({ ...item, requestSummary: item.status === 'running' && item.groupId ? summary.requestSummary(item.groupId) : null }))
  }

  watchQueue(listener) {
    return this.activity.watch(listener)
  }

  // execution/fork.md SK01: {botId, forkId} of a running fork seat, else null.
  forkSeat(sessionName) {
    const fork = this.activity.forks?.get(sessionName)
    return fork ? { botId: fork.botId, forkId: fork.forkId } : null
  }

  // execution/fork.md: a disposable fork of the main seat's latest saved conversation. Never the main queue, stop
  // version, steer or wake. Resolves once the fork accepted its first input; the turn is followed in the background.
  retireSettledUnconfirmed() {
    for (const [job, mark] of this.unconfirmedJobs) {
      if (job.nativeClosure) { this.unconfirmedJobs.delete(job); continue }
      if (!this.workState.settledAfter(mark.botId, mark.session, mark.seq)) continue
      this.unconfirmedJobs.delete(job)
      job.nativeSettled = true
      void mark.retire().catch(() => {})
    }
  }

  async forkInquiry(bot, envelope, { forkId, deliveryId = null, queue = {}, onStatus = null, onInterim = null, onAnswer = null,
    conversationDelivery = null, membersLease = null, admissionCheck = null } = {}) {
    if (typeof forkId !== 'string' || !forkId || forkId.length > 200 || typeof envelope !== 'string' || !envelope.trim())
      throw Object.assign(new Error('FORK_INVALID'), { code: 'FORK_INVALID', effect: 'not_started', status: 400 })
    // gemini-web serves its own fork (GeminiWebSeats.forkInquiry); an ACP machine main still refuses.
    // A machine-only seat has no record that says ACP, so the running harness decides (harness-table.md "fork").
    const machineOnly = MACHINE_ONLY.has(HARNESS.get((await this.runningBot(bot)).harness))
    if (machineOnly || !this.onGeminiWeb(bot) && await this.seatAcpEvidence(bot).catch(error => { throw forkNotStarted(error) }))
      throw Object.assign(new Error('FORK_UNAVAILABLE: unsupported_harness'), { code: 'FORK_UNAVAILABLE', reason: 'unsupported_harness', effect: 'not_started', status: 409 })
    // fork.md B7: from the conversation child the callbacks and the lifetime are the registered delivery's, as for notify.
    let finishDelivery = () => {}
    if (conversationDelivery) {
      if (!this.conversationAdmission || onStatus || onInterim || onAnswer)
        throw Object.assign(new Error('CONVERSATION_NOT_ACCEPTED'), { code: 'CONVERSATION_NOT_ACCEPTED', status: 503, effect: 'not_started' })
      this.conversationAdmission.claimNative(conversationDelivery, { deliveryId, target: bot.id, kind: 'notify' })
      ;({ onStatus = null, onInterim = null, onAnswer = null } = this.conversationAdmission.callbacks(conversationDelivery))
      finishDelivery = () => this.conversationAdmission.finish(conversationDelivery)
    }
    const check = () => {
      this.assertWorkAllowed()
      admissionCheck?.()
      if (membersLease) this.membersAdmission.assertLease(membersLease)
    }
    let main, gemini, fallback
    try {
      check()
      main = this.session(bot)
      gemini = this.onGeminiWeb(bot)
      fallback = gemini ? null : await this.currentFallback(bot, main)
    } catch (error) { finishDelivery(); throw forkNotStarted(error) }
    if (fallback) bot = fallbackBot(bot, fallback)
    else if (!gemini && codexAccountSession(bot.id, main)) bot = { ...bot, harness: 'codex', model: null, reasoningEffort: null }
    const harness = HARNESS.get(bot.harness)
    const forkPrefixMax = 64 - '-fork-'.length - 12
    const compact = main.length > forkPrefixMax
    const prefix = compact ? bot.id.slice(0, forkPrefixMax) : main
    const forkKey = compact ? JSON.stringify([main, bot.id, forkId]) : forkId
    const sessionName = `${prefix}-fork-${createHash('sha256').update(forkKey).digest('hex').slice(0, 12)}`
    const startedAt = this.now()
    const row = { id: sessionName, botId: bot.id, botName: bot.displayName ?? bot.name ?? bot.id, status: 'running', startedAt,
      context: 'direct', contextId: bot.id, groupId: deliveryId, target: bot.id, ...queue, steered: false, seat: { kind: 'fork', forkId } }
    if (this.activity.forks.has(sessionName)) {
      finishDelivery()
      throw Object.assign(new Error('FORK_INVALID: fork_id is running'), { code: 'FORK_INVALID', effect: 'not_started', status: 409 })
    }
    if (gemini) {
      // Registered by the seat before port.run (SK01); its background's end clears the registry and the delivery.
      try {
        const result = await this.geminiWebSeats.forkInquiry(bot, envelope, { forkId, sessionName, row, forks: this.activity.forks, onStatus, onAnswer,
          track: background => {
            this.trackCompletion(background)
            if (conversationDelivery) this.conversationAdmission.trackForkContinuation(conversationDelivery, background)
            if (conversationDelivery) this.conversationAdmission.trackCompletion(conversationDelivery, background)
            background.then(finishDelivery, finishDelivery)
          } })
        this.activity.emit({ bot, info: row })
        return result
      } catch (error) { finishDelivery(); throw error }
    }
    // Registered before the launch: the fork's MCP calls in its first turn resolve as this Bot's fork (SK01).
    this.activity.forks.set(sessionName, { botId: bot.id, forkId, row })
    let remote = null, receipt, machineSkipped, seatToClose = false
    // The states of the launch, and which of them end with the seat closed, are fork-launch.machine.json.
    const launchState = createRunner(forkLaunchMachine, { actions: { closeSeat: () => { seatToClose = true } } })
    let startupStage = 'setup'
    const native = operationLease(this.client)
    const close = async () => {
      if (seatToClose) await native.client.call('pty_close', { session_id: sessionName }).catch(error =>
        process.stderr.write(`BellTeam fork: close failed: ${sessionName}: ${error.message}\n`))
      native.release()
      if (remote) await this.remoteSeats.revoke(sessionName)
      this.activity.forks.delete(sessionName)
      this.activity.emit({ bot, info: row })
    }
    try {
      const runtime = await this.captureLaunchRuntime()
      const launchOptions = this.client.launchOptions
        ? await this.client.launchOptions(bot.project, runtime) : { env: await loadBotEnvironment(bot.project) }
      // The main's account: a 2nd-slot seat gets the same login (harness-accounts.md); Aiterm keeps the main's root.
      const slot = this.claudeAccountBot(bot) ? this.accounts.seatSlot(bot.id) : null
      let claudeLogin = slot ?? null
      // cwd = the main's folder: Aiterm accepts the same real path, the seat launcher requires it.
      // fork.md: the same saved model/effort as a main launch, so an opusplan Bot's fork also runs Opus in plan mode.
      const parentMachine = harness === 'codex-cli' && (await this.readRuntimeLaunches())[main]?.machine === true
      let args = { harness, cwd: bot.project, session_name: sessionName, prompt: envelope, fork_from: { session_id: main, fork_id: forkId },
        ...(bot.model ? { model: bot.model } : {}), ...(bot.reasoningEffort ? { reasoning_effort: bot.reasoningEffort } : {}), ...claudeLaunch(harness),
        ...(parentMachine ? { harness: 'codex-machine' } : {}) }
      if (isRemoteBot(bot)) {
        startupStage = 'remote_preparation'
        if (!this.remoteSeats) throw Object.assign(new Error('TERMINALS_UNAVAILABLE'), { code: 'TERMINALS_UNAVAILABLE', effect: 'not_started', status: 503 })
        remote = await this.remoteSeats.prepare(bot, args, { shortTermMemory: '', context: {}, slot, harness, kind: 'fork' })
        args = remote.args
        claudeLogin = remote.claudeLogin
      }
      const launch = await launchWithMachine(args, async plain => {
        // A fallback attempt refused by check() must not inherit the first attempt's launch.
        launchState.send({ type: 'FALLBACK_ATTEMPT' })
        startupStage = 'launch_admission'
        check()
        launchState.send({ type: 'LAUNCH_ISSUED' })
        startupStage = 'agent_launch'
        try {
          return await native.client.call('agent_launch', plain, { ...launchOptions,
            ...(claudeLogin ? { claudeLogin } : {}), ...(remote ? { privateEnv: remote.privateEnv } : {}) })
        } catch (error) {
          // Taken here, not in launchWithMachine: the name is wanted even when the fallback launch fails.
          if (baseHarness(plain.harness) !== plain.harness) machineSkipped = machineRefusal(error) ?? machineSkipped
          throw error
        }
      })
      startupStage = 'launch_receipt'
      receipt = launch?.structuredContent
      if (receipt) launchState.send({ type: 'RECEIPT' })
      // Protects the project folder: only a launch Aiterm proved write-banned counts as a fork.
      if (!receipt?.fork_of?.write_ban || !receipt.wait_process) throw forkUnavailable()
      startupStage = 'acceptance'
      if (remote) await remote.activate?.()
      await onStatus?.('running')
      launchState.send({ type: 'ACCEPTED' })
    } catch (caught) {
      const error = writable(caught)
      // Aiterm returns its fork_from refusals only as text "aiterm: FORK_*: ..." (no _meta code); they come before any seat.
      const refusal = !error.code && /^aiterm: (FORK_[A-Z_]+):/u.exec(error.message ?? '')?.[1]
      const returned = error.aitermResponseReturned === true
      const knownRefusal = startupStage === 'agent_launch' && returned
        && ['FORK_SOURCE_UNAVAILABLE', 'FORK_INVALID', 'FORK_UNSUPPORTED'].includes(refusal) ? refusal : null
      const code = error.aitermErrorCode ?? error.code ?? knownRefusal
      const requestPhase = mcpRequestContext(error)?.phase ?? null
      const unenforceable = /READONLY_UNENFORCEABLE/u.test(`${error.code} ${error.aitermErrorCode} ${error.message}`)
      // 409, not 503: the target has nothing to fork (fork.md); a 503 would be recorded as a server outage.
      if (refusal) Object.assign(error, { code: refusal, effect: 'not_started', status: refusal === 'FORK_INVALID' ? 400 : 409 })
      // fork.md "No seat proven". A launch that answered without a receipt may have a seat, so it is closed whatever its effect says.
      const proven = launchState.value === 'registered' || launchState.value === 'launching' && (startupStage === 'agent_launch' && (requestPhase === 'connect' || unenforceable
        || error.code === 'SEAT_LAUNCH_ARGUMENTS' || error.effect === 'not_started' || error.effect === 'not_issued'
        || launchRefusal(error.launchRefusal) !== null || authenticationPreflightFailure(error.agentLaunchError) !== null
        || error.launchMeta?.phase === 'vendor_launcher' && error.launchMeta.code === 'AGENT_LAUNCH_NOT_STARTED'))
      launchState.send({ type: proven ? 'NO_SEAT_PROVEN' : 'FAILED' })
      if (proven) {
        error.effect = 'not_started'
        if (!forkOutage(error.code)) error.status ??= 409
      } else if (error.code !== 'FORK_UNAVAILABLE' && error.status >= 400 && error.status < 500) {
        // conversation reads any 4xx as not started; a fork that may be running stays 503.
        error.status = 503
      }
      try {
        const uuid = id => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(id) ? id : null
        // Every token is checked again here: launch errors cross the UID-1000 seat launcher.
        const token = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/u.test(value) ? value : undefined
        const meta = error.launchMeta
        const tokens = {
          route: remote ? (remote.args.remote ? 'remote' : 'terminal') : isRemoteBot(bot) ? 'terminal' : 'local',
          proven: proven ? 'yes' : 'no',
          phase: token(error.launchRefusal?.phase ?? error.agentLaunchError?.phase ?? meta?.phase),
          native_reason: aitermFailureCause(error).native_reason ?? undefined,
          ...Object.fromEntries(['launch_stage', 'error_name', 'cause_code', 'probe', 'probe_code', 'leading_code']
            .map(key => [key, token(meta?.[key])])),
          machine_skipped: token(machineSkipped),
        }
        const safeCode = Number.isSafeInteger(code) || typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/u.test(code) ? code : null
        process.stderr.write(`BellTeam fork startup failure: ${JSON.stringify({
          fork_id: uuid(forkId), delivery_id: uuid(deliveryId), stage: startupStage,
          request_phase: requestPhase, returned, code: safeCode, ...tokens,
        })}\n`)
        const designed = unenforceable || [error.code, code].some(value => typeof value === 'string' && (value.startsWith('FORK_')
          || reachability(value) || SWAP_CODES.includes(value) || value === 'AI_GLOBAL_PAUSED' || value === 'BOT_STOPPED'))
        if (startupStage === 'agent_launch' && !designed) {
          const diagnostic_log = Object.entries({ fork: uuid(forkId), delivery: uuid(deliveryId), code: safeCode, ...tokens })
            .filter(([, value]) => value != null).map(([key, value]) => `${key}=${value}`).join(' ')
          // Not awaited: a refused or unknown report code must change neither the refusal nor the process.
          void Promise.resolve().then(() => this.reportError({ code: 'FORK_LAUNCH_REFUSED', module: 'execution', diagnostic_log })).catch(() => {})
        }
      } catch { /* Observability must not change the refusal or cleanup. */ }
      await close()
      finishDelivery()
      if (error?.code === 'FORK_UNAVAILABLE') throw error
      throw unenforceable ? forkUnavailable(error) : error
    }
    const background = (async () => {
      const interim = onInterim ? this.followInterim(sessionName, receipt, onInterim, { client: native.client }) : null
      try {
        const completion = await this.waitUntilDone(receipt, null, receipt.session_id, null, native.client).finally(() => interim?.stop())
        const text = await this.readTurnAnswer({ session: sessionName, receipt }, completion, native.client)
        if (typeof text === 'string' && text.trim()) await onAnswer?.(text)
        await onStatus?.('delivered')
      } catch (error) {
        process.stderr.write(`BellTeam fork: turn failed: ${sessionName}: ${error.message}\n`)
        await Promise.resolve(onStatus?.('failed', { code: 'FORK_FAILED', delivery_error: { code: 'FORK_FAILED' }, reason: forkFailureReason(error) }))
          .catch(() => {})
      } finally {
        // remote-seat.md C7: the fork's transcript once, labelled from the launch receipt, before its seat closes.
        if (remote) await this.remoteSeats.forward({ sessionName, botId: bot.id, terminalId: bot.terminalId, projectRoot: remote.args.cwd,
          launchId: typeof receipt.launch_id === 'string' ? receipt.launch_id : null, cursor: null,
          fork: { parentSessionId: receipt.fork_of.vendor_session_id, forkId } })
        launchState.send({ type: 'TURN_ENDED' })
        await close()
      }
    })()
    this.trackCompletion(background)
    if (conversationDelivery) {
      this.conversationAdmission.trackForkContinuation(conversationDelivery, background)
      this.conversationAdmission.trackCompletion(conversationDelivery, background)
      background.then(finishDelivery, finishDelivery)
    }
    this.activity.emit({ bot, info: row })
    return { delivery: 'running', forkId }
  }

  emitQueue(item) {
    this.activity.emit(item)
  }

  // 同じ席への送信は、前の送信をAitermが受け付けてから始める。起こしている途中の席へ次の文が重なると、
  // Aitermは両方を新しいターンとして入力受付を待たせ、後の方を「未解決のturnがある」と断る（Aiterm 0.52.0）。
  // 受け付けた後なら、次の文は実行中のターンへの差し込みになる。
  dispatchInOrder(bot, message, images, options) {
    const run = async () => {
      options?.check?.()
      const configuration = this.activity.configurationChanges.get(bot.id)
      // A ready configuration may be queued behind this slot; apply it here, never wait on ourselves.
      if (configuration?.deferredSettings && configuration.atBoundary?.())
        await configuration.applyAtBoundary().catch(() => {})
      options?.check?.()
      return this.dispatch(bot, message, images, options)
    }
    const delivery = (this.activity.dispatches.get(bot.id) ?? Promise.resolve()).then(run)
    this.activity.dispatches.track(bot.id, delivery.then(() => {}, () => {}))
    return delivery
  }

  // delivery-details.md "受け付けた配送が後で失敗したら": a queued Bot-to-Bot delivery that ends failed tells its sender once; never an automatic resend.
  async noticeSenderOfFailure(info, bot, stage, error) {
    const from = info?.from, deliveryId = info?.groupId
    if (!this.failureNotice || typeof from !== 'string' || from === bot.id || !this.resolveBot?.(from) || typeof deliveryId !== 'string') return
    const key = `${from}|${deliveryId}|${stage}`
    if (this.filedDeliveryFailureNotices.has(key)) return
    this.filedDeliveryFailureNotices.add(key)
    // shortcut: oldest-first drop at 2000 keys, like filedDeliveryFailures; a very old delivery that fails again is told once more.
    if (this.filedDeliveryFailureNotices.size > 2000) this.filedDeliveryFailureNotices.delete(this.filedDeliveryFailureNotices.values().next().value)
    const message = `Your message to ${bot.id} (delivery ${deliveryId}) was accepted but then failed: ${stage}${error?.code ? ` (${error.code})` : ''}. It was not completed. Resend it if it is still needed.`
    try { await this.failureNotice({ from, message }) } catch (noticeError) { process.stderr.write(`BellTeam failure notice error: ${noticeError?.code ?? String(noticeError?.message).split(':')[0]}\n`) }
  }

  // One filing per delivery and stage: a durable receipt re-asks a not-started launch every ~1 s, and each attempt filed again
  // (BugHub 7681ba25 reached 11,997 from a few deliveries retried for up to an hour). The retry itself belongs to the receipt drain.
  async recordDeliveryFailure(botId, deliveryId, code, cause = {}, { accepted = false, outcomeUnknown = false } = {}) {
    const key = `${botId}|${deliveryId}|${code}`
    if (this.filedDeliveryFailures.has(key)) return
    this.filedDeliveryFailures.add(key)
    // shortcut: oldest-first drop at 2000 keys; a very old delivery that fails again after that is filed once more.
    if (this.filedDeliveryFailures.size > 2000) this.filedDeliveryFailures.delete(this.filedDeliveryFailures.values().next().value)
    try {
      // delivery-failure-report.md: TURN_TRACKING only for accepted input.
      const report = accepted ? 'SERVER_TURN_TRACKING_FAILED' : outcomeUnknown ? 'SERVER_DELIVERY_OUTCOME_UNKNOWN'
        : ['BOT_LAUNCH_FAILED', 'RESTART_RESUME_UNCONFIRMED'].includes(code) ? 'SERVER_DELIVERY_LAUNCH_FAILED'
          : code === 'BOT_SEND_FAILED' ? 'SERVER_DELIVERY_SEND_FAILED' : 'SERVER_DELIVERY_FAILED'
      await this.reportError({ code: report, module: 'queue',
        diagnostic_log: JSON.stringify({ stage: 'delivery', botId, deliveryId, code, ...cause }) })
    } catch { /* Diagnostic failure never changes admission. */ }
  }

  async observeForDispatch(bot, check = () => {}, remote = null, options) {
    let observed
    try {
      observed = remote
        ? (await this.client.call('pty_observe', { session_id: this.session(bot), remote })).structuredContent
        : await this.observe(bot, undefined, options)
    }
    catch { check(); return null }
    check()
    if (observed?.schema !== 'aiterm.pty-observe-result.v1' || observed.session_id !== this.session(bot)
      || typeof observed.exists !== 'boolean' || (observed.exists ? !/^[a-f0-9]{32}$/u.test(observed.launch_id ?? '') : observed.launch_id !== null))
      return null
    return observed
  }

  // The last launch of this local seat ran other model / effort / fast than the saved ones: a hibernated record would resume on the old ones inside pty_send, so wake it instead.
  async hibernatedStaleSettings(bot, session) {
    if (isRemoteBot(bot) || fallbackSession(bot.id, session)) return false
    const recorded = (await this.readRuntimeLaunches())[session]?.settings
    if (!recorded || JSON.stringify(recorded) === JSON.stringify(seatSettings(bot.harness === 'antigravity' ? { ...bot, ...antigravityModelId(bot.model, bot.reasoningEffort) } : bot))) return false
    return (await this.observeForDispatch(bot))?.state === 'hibernated'
  }

  // A configure that landed moves the recorded settings (capturedAt and the rest of the launch record stay).
  recordSeatSettings(session, bot) {
    return this.patchRuntimeLaunch(session, { settings: seatSettings(bot) })
  }

  patchRuntimeLaunch(session, patch) {
    const pending = this.runtimeLaunchQueue.then(async () => {
      const launches = await this.readRuntimeLaunches()
      if (!launches[session]) return
      launches[session] = { ...launches[session], ...patch }
      if (this.runtimeLaunchesPath) {
        await mkdir(dirname(this.runtimeLaunchesPath), { recursive: true, mode: 0o700 })
        await writeAtomic(this.runtimeLaunchesPath, { schema: 'bellteam.runtime-launches.v1', launches })
      }
    })
    this.runtimeLaunchQueue = pending.catch(() => this.reportError({ code: 'RUNTIME_LAUNCH_RECORD_UNAVAILABLE', module: 'execution' }))
    return this.runtimeLaunchQueue
  }

  // The last launch of this session ran another base harness than the saved one: only then is the seat observed before the send.
  async hibernatedOtherHarness(bot, session) {
    const recorded = (await this.readRuntimeLaunches())[session]?.harness
    const target = fallbackSession(bot.id, session) ? null : HARNESS.get(bot.harness)
    if (!recorded || !target || baseHarness(recorded) === baseHarness(target)) return false
    return (await this.observeForDispatch(bot))?.state === 'hibernated'
  }

  async dispatch(bot, message, images, { setupTest = false, check: checkAdmission = () => {}, executionJob, membersLease, files = [], accountContinuation = null } = {}) {
    const check = checkAdmission
    bot = this.resolveBot?.(bot.id) ?? bot
    check()
    const imageFiles = await this.imageFiles(images, files)
    try {
      check()
      // BugHub 3beb1932: Aiterm's pty_send refuses text over 65,536 bytes, so an oversize body was asked again forever. The body goes as a 0600 file the seat reads by path.
      // shortcut: a terminal-bound seat cannot read the server's file, so it still gets the full text; split or refuse there when Aiterm adds a remote file hand-off.
      if (!isRemoteBot(bot) && Buffer.byteLength(message) > SEND_TEXT_MAX_BYTES) {
        const path = join(this.tempRoot, `bellteam-file-${randomUUID()}.txt`), bytes = Buffer.from(message)
        await this.writeTemporaryImage(path, bytes)
        imageFiles.push({ path, temporary: true, attachment: { name: 'message.txt', mime: 'text/plain', size: bytes.length } })
        message = `${message.slice(0, 2000)}\n\n（本文が長いため、全文は下の添付ファイルにあります。先に全文を読んでください。）`
      }
      let session = this.session(bot)
      let result
      if ((this.claudeAccountBot(bot) || this.homeAccountBot(bot) || fallbackSession(bot.id, session)) && !executionJob?.execution) {
        const originalSession = session
        const refreshOrder = !setupTest && !accountContinuation
        const fallback = await this.accountFallback(bot, { refreshOrder })
        const current = await this.currentFallback(bot, session)
        // Owner 2026-12-09: a harness BellTeam already knows is limited, with no fallback step, is not called. Nothing is sent to Aiterm;
        // the receipt keeps the same ID queued until resetAt or releaseRateLimitWait (durable-receipt.md "Rate-limit wait").
        if (!fallback && !setupTest && (this.claudeAccountBot(bot) || this.homeAccountBot(bot))) {
          // Audit F59: the in-memory limit first; whose terminal it is matters only when something is limited.
          const limited = await this.rateLimitHold(bot, current)
          if (limited && await this.ownerAccountDomain(bot, bot.harness)) throw Object.assign(new Error('BOT_RATE_LIMIT_WAIT: the home harness is limited and no fallback step is usable'),
            { code: 'BOT_RATE_LIMIT_WAIT', effect: 'not_started', resetAt: limited.resetAt })
        }
        const renew = !fallback && this.claudeAccountBot(bot) && await this.accounts.renewDue(bot.id, 'claude', bot.model)
          || Boolean(fallback) && fallback === current && await this.fallbackSlotMoved(bot, current)
        // The return to a gemini-web home has no Aiterm launch: routeGeminiWeb and the review do it, never this dispatch.
        if (!(this.geminiWebSeats.owns(bot) && !fallback) && (fallback !== current || !fallback && fallbackSession(bot.id, session) || renew)) {
          const observed = await this.observeForDispatch(bot, check)
          // A limit-ended seat (Claude keeps the cut turn on hold) can read busy or unobservable; Aiterm's limit_end proves its boundary.
          const held = !earlierFallback(current, fallback) && await this.limitHeldBoundary(bot)
          const atBoundary = fallbackIdle(observed) || held
          if (atBoundary && !this.activity.of(bot.id).some(turn => turn !== executionJob)) {
            const moved = await this.switchAccount(bot, { admissionCheck: check, membersLease, refreshOrder, job: executionJob })
            check()
            session = moved.session
          }
        }
        const activeStep = current?.steps[current.index] ?? bot
        if (session === originalSession && !setupTest && this.homeAccountBot(activeStep)) {
          const limited = this.providerLimit(activeStep)
          if (limited && await this.ownerAccountDomain(bot, activeStep.harness)) {
            const alternate = fallback !== current
            const resetAt = alternate ? new Date(Math.min(Date.parse(limited.resetAt ?? '') || Infinity,
              this.accounts.now() + BUSY_FALLBACK_RETRY_MS)).toISOString() : limited.resetAt
            throw Object.assign(new Error('BOT_RATE_LIMIT_WAIT: the current provider pool is limited'),
              { code: 'BOT_RATE_LIMIT_WAIT', effect: 'not_started', resetAt, switching: alternate })
          }
        }
      }
      // remote-seat.md "Target revision": every member update path (HTTP administration or members' MCP update_bot) reaches
      // this delivery, so the move happens here. An idle seat on another terminal/folder (or local <-> remote) is closed
      // and woken on the new target; a running turn keeps today's delivery and the next delivery moves it.
      const targetChanged = await this.seatTargetChanged(bot)
      if (targetChanged || await this.seatRulesChanged(bot, { membersLease })) {
        const observed = await this.observeForDispatch(bot, check)
        // rules-relaunch.md "Seat not readable": null is not "no seat"; for a rules change alone the input goes to this seat.
        // "Seat in use": Aiterm idle does not mean the accepted deliveries have been read.
        if ((observed || targetChanged) && !(observed?.exists === true && (observed.state === 'busy' || observed.pending_child_deliveries > 0
          || this.activity.sessionInUse(bot.id, session, executionJob)))) {
          if (executionJob) executionJob.deliveryStage = 'BOT_LAUNCH_FAILED'
          session = await this.memberOperation(bot, async lease => {
            if (observed?.exists === true) {
              await this.changeSession(bot, 'pty_close', { session_id: session })
              await this.removeRetainedImages(bot.id)
            }
            check()
            return this.wake(bot, { setupTest, membersLease: lease, admissionCheck: check, job: executionJob })
          }, { membersLease })
          check()
        }
      }
      // The running step decides, not the member's saved AI: a fallback seat can be OpenCode, and an OpenCode member can run elsewhere.
      const running = await this.runningBot(bot, session)
      const opencode = running.harness === 'opencode' && (running !== bot || !fallbackSession(bot.id, session))
      if (opencode) await this.openCodeBeforeSend(bot, session, { check, membersLease })
      try {
        if (executionJob) executionJob.deliveryStage = 'BOT_SEND_FAILED'
        if (executionJob) executionJob.nativeSession = session
        // Aiterm's pty_send resumes a hibernated record under its SAVED harness and accepts the input, so a harness change never meets
        // the refusal below: a hibernated seat of another harness takes the refusal's recovery (close, start fresh) before any send.
        // pty_send would resume an OpenCode record with its saved set and no fuel check, so BellTeam wakes it.
        if (opencode && (await this.observeForDispatch(bot, check))?.state === 'hibernated'
          || await this.hibernatedOtherHarness(bot, session) || await this.hibernatedStaleSettings(bot, session)
          || !setupTest && !executionJob?.execution && await this.hibernatedClaude(bot, session)) throw Object.assign(new Error('AGENT_SESSION_REQUIRED: hibernated seat of another harness or settings'),
          { code: 'AGENT_SESSION_REQUIRED', aitermResponseReturned: true, effect: 'not_started' })
        if (!setupTest) { await this.keepTurbo(bot, session, { beforeSend: true }); check() }
        result = await this.sendToSession(session, message, imageFiles, check, executionJob?.native?.client, executionJob)
        if (!setupTest) await this.keepTurbo(bot, session)
      } catch (error) {
        check()
        // a413: a question dialog is open, so the seat waits on its user. No observe, close or launch; the receipt owner queues the same ID.
        if (error.code === 'BOT_AWAITING_USER') throw error
        // The resume is pending in Aiterm (restart-resume.md): the seat finishes it itself; never observe, close or relaunch it.
        if (error.code === 'AGENT_RESUME_PENDING') throw error
        // a463: the refusal is about the input (an image for a remote seat), not the seat: nothing typed, no observe, close or relaunch.
        if (error.code === 'BOT_IMAGE_UNSUPPORTED') throw error
        // Wake-first (docs/architecture/delivery-details.md). Kept failures and their exits are listed there.
        // A missing pane after a lost reply cannot prove the message was never accepted, so unknown outcomes never replay.
        // Typed resume refusals (AGENT_RESUME_FAILED / AGENT_RESUME_UNCONFIRMED) explicitly report input=not_sent,
        // so they never lock a bot out of dispatch (Owner rule 2026-11-07).
        if (sendOutcomeUnknown(error)) { recoveryExit(bot, 'outcome_unknown', error); throw error }
        if (refusedAtConnection(bot, error)) { recoveryExit(bot, 'terminal_refused', error); throw error }
        const observed = await this.observeForDispatch(bot, check)
        const live = observed?.exists === true
        const turnRunning = live && (observed.state === 'busy' || observed.state === 'blocked' || observed.pending_child_deliveries > 0)
        let refusal = error
        // A live seat that is only slow or still taking the previous input gets the same words again first.
        if (error.agentResumeResult?.reason === 'identity_unknown') {
          if (!live || observed.reason === 'agent_failed' || error.agentResumeResult.input !== 'not_sent') { recoveryExit(bot, 'identity_unknown_not_retried', error, observed); throw error }
          result = await this.sendToSession(session, message, imageFiles, check, executionJob?.native?.client, executionJob)
        } else if (live && observed.reason !== 'agent_failed' && RESENDABLE.includes(error.code) && !error.agentResumeResult) {
          try { result = await this.sendToWokenSession(bot, session, message, imageFiles, check, executionJob?.native?.client, executionJob) }
          catch (again) { if (sendOutcomeUnknown(again)) throw again; refusal = again }
        }
        if (!result) {
          // Never close a terminal whose turn is running; that turn ends and the next delivery is taken.
          // An unreadable native identity (Aiterm reason identity_unknown) is not a replaced seat: nothing typed, so it is neither closed nor relaunched.
          // delivery-details.md "Seat input unusable": Aiterm proved the agent cannot take input (not foreground after fg / cooked tty), so its turn cannot be progressing: close (hibernate keeps the conversation) and relaunch.
          const unusable = SEAT_INPUT_UNUSABLE.includes(refusal.code)
          // wait-contract.md "The CLI exits during a turn": the exit check is about to end the turn still followed on this launch.
          // Closing now would end it as unknown and drop an unread answer. Only `dead` is held: `unknown` never ends by itself.
          if (!unusable && !refusal.agentResumeResult && this.#followsDeadTurn(bot.id, observed, executionJob)) {
            recoveryExit(bot, 'exit_check_pending', refusal, observed)
            throw seatTurnRunning(refusal)
          }
          if ((turnRunning && !unusable) || refusal.agentResumeResult?.reason === 'identity_unknown') {
            recoveryExit(bot, turnRunning ? 'turn_running' : 'identity_unknown_kept', refusal, observed)
            // delivery-details.md "動いているターンで入力を受けない席": nothing typed and the turn will end, so the receipt keeps the same ID queued (BugHub 3beb1932 / b740c850).
            throw turnRunning && ['BOT_INPUT_NOT_READY', 'BOT_SEND_BUSY'].includes(refusal.code) && !refusal.agentResumeResult ? seatTurnRunning(refusal) : refusal
          }
          // a443: a live seat of a terminal that is not answering is kept (RemoteSeats.holdLiveSeat); its turn may only be frozen by the host.
          // A hibernated record has no turn to freeze: it takes wake_hibernated below (delivery-details.md, bug-ad25bad2bdce-r5).
          const held = live && !unusable && observed.state !== 'hibernated' && isRemoteBot(bot) ? this.remoteSeats?.holdLiveSeat(bot, refusal) : null
          if (held) { recoveryExit(bot, 'remote_seat_held', refusal, observed); throw held }
          // Close what Aiterm still holds: a live terminal, or a launch record kept after its terminal vanished
          // (2026-11-08 body swap). An unreadable observation closes nothing; agent_launch refuses a live seat.
          const close = live || (observed && refusal.code !== 'AGENT_SESSION_REQUIRED')
          recoveryExit(bot, live && observed.state === 'hibernated' ? 'wake_hibernated' : close ? 'close_and_wake' : 'wake', refusal, observed)
          if (executionJob) executionJob.deliveryStage = 'BOT_LAUNCH_FAILED'
          session = await this.memberOperation(bot, async lease => {
            // delivery-details.md (a49 / a67): a hibernated record holds the conversation; wakeNow resumes it and only
            // closes + starts fresh on an answered resume refusal (resumeRefusal). An unconfirmed launch outcome
            // (e.g. AGENT_LAUNCH_UNCONFIRMED) must never fall through to close the seat using the pre-launch observation.
            // A hibernated seat of another harness (e.g. claude-machine after switching to antigravity) cannot be resumed
            // under the new harness; close it and launch fresh instead of failing with AGENT_RESUME_CONFLICT.
            const targetHarness = fallbackSession(bot.id, session) ? null : HARNESS.get(bot.harness)
            const hibernatedSameHarness = !observed?.harness || !targetHarness
              || baseHarness(observed.harness) === baseHarness(targetHarness)
            if (live && observed.state === 'hibernated' && hibernatedSameHarness) {
              check()
              return this.wake(bot, { setupTest, membersLease: lease, admissionCheck: check, job: executionJob, priorObservation: observed })
            }
            if (close) {
              process.stderr.write(`BellTeam Aiterm agent registration unavailable, restarting: ${bot.id}\n`)
              // delivery-details.md (kiro-launch-fail-rapi): a live CLI is hibernated so a failed launch never costs its conversation.
              // A seat whose resume already failed/unconfirmed (agentResumeResult) has no healthy live conversation to hibernate,
              // so close it directly and start fresh instead of preserving the broken resume state.
              let hibernated = false
              if (live && observed.state !== 'hibernated' && observed.pane_alive !== false && !refusal.agentResumeResult) {
                try { await this.changeSession(bot, 'pty_close', { session_id: session, hibernate: true }); hibernated = true }
                catch (error) {
                  // delivery-details.md "close_and_wake": a busy seat with accepted work is never closed; the receipt waits and retries.
                  if (error?.aitermResponseReturned === true && aitermCode(error) === 'AGENT_BUSY'
                    && this.activity.of(bot.id).some(item => !item.nativeUnconfirmed && (Boolean(item.receipt) || item.follows))) {
                    recoveryExit(bot, 'hibernate_busy_kept', refusal, observed)
                    throw seatTurnRunning(refusal)
                  }
                  if (error?.aitermResponseReturned !== true && error?.effect !== 'not_started') {
                    // delivery-details.md "close_and_wake": an unanswered close goes on only when the seat reads hibernated.
                    await this.seatClosedAfterTimeout(bot, error, session)
                    hibernated = true
                  } else process.stderr.write(`BellTeam Aiterm: seat not hibernated, closing: ${bot.id}: ${aitermFailureCause(error).cause ?? 'unknown'}\n`)
                  check()
                }
              }
              if (!hibernated) await this.changeSession(bot, 'pty_close', { session_id: session })
              await this.removeRetainedImages(bot.id)
            }
            check()
            return this.wake(bot, { setupTest, membersLease: lease, admissionCheck: check, job: executionJob, ...(!close ? { priorObservation: observed } : {}) })
          }, { membersLease })
          check()
          if (executionJob) executionJob.nativeSession = session
          result = await this.sendToWokenSession(bot, session, message, imageFiles, check, executionJob?.native?.client, executionJob)
        }
      }
      // Aiterm accepted the words. A receipt without follow data stays accepted; only its completion is untracked.
      const receipt = result.structuredContent ?? {}
      // The seat took the words: a later failure (the turn's wait) is a delivery failure, not the launch or send stage set above.
      if (executionJob) executionJob.deliveryStage = null
      const untracked = receipt.mode !== 'agent_steer'
        && (receipt.mode !== 'agent_dispatch' || !Number.isInteger(receipt.event_cursor) || !receipt.wait_process)
      if (untracked) process.stderr.write(`BellTeam Aiterm: accepted send without follow data: ${bot.id}\n`)
      if (receipt.mode === 'agent_dispatch') await this.removeRetainedImages(bot.id)
      return { receipt, imageFiles, session, untracked, steer: receipt.mode === 'agent_steer' ? steerFollow(result) : null }
    } catch (error) {
      // Every send of this dispatch leaves here: wait for the terminal under the same ID (terminals' reachable drains it).
      if (refusedAtConnection(bot, error)) { error.code ??= error.aitermErrorCode; this.remoteSeats?.launchFailed(bot, error) }
      await this.removeTemporaryImages(imageFiles)
      throw error
    }
  }

  #followsDeadTurn(botId, observed, own) {
    const followed = launchId => Boolean(launchId) && deadSeatOf(observed, launchId)
    return followed(this.activity.watches.get(botId)?.launchId)
      || this.activity.of(botId).some(item => item !== own && !item.nativeUnconfirmed && !item.nativeTerminal && followed(item.receipt?.launch_id))
  }

  // agent_launchのreadyとpty_sendの入力受付確認はAitermの中で別々の30秒予算。起こした直後の席は入力欄を描いた後も
  // 起動の仕事（MCP初期化・hook・履歴の描画）を続け、同時起動の負荷では二つ目の予算が尽きてAGENT_INPUT_NOT_READYで
  // 断られる（2026-11-07 20:18、起こした6席が全て、生きていた4席は全て通過）。Aitermは本文を送っておらず「少し後で再度
  // pty_send」と案内するので、このdispatchで起こした席だけ同じ文を送り直す。待ちはAitermの受付確認（最長30秒）が持つ。
  // shortcut: 上限3回（起動後およそ90秒）、同時起動の山でも足りない実測が出たら上限を見直す。
  async sendToWokenSession(bot, session, message, imageFiles, admissionCheck, client, job = null) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.sendToSession(session, message, imageFiles, admissionCheck, client, job)
      } catch (error) {
        if (error.code !== 'BOT_INPUT_NOT_READY' || error.agentResumeResult || attempt >= WOKEN_SEND_ATTEMPTS) throw error
        admissionCheck?.()
        process.stderr.write(`BellTeam Aiterm: woken seat not ready for input, sending again (${attempt}/${WOKEN_SEND_ATTEMPTS}): ${bot.id}\n`)
      }
    }
  }

  // 画像はaitermのimage引数へ渡す。harness別の添付手順（パスの先打鍵等）はaitermが吸収する（0.30.0）。
  // require_agentで、登録が無い席へ普通の端末として打たれる（mode=sent）のを止める。
  // BellTeamの印を付けると、差し込みの返りに、その文を取ったターンを追う手がかりが入る（Aiterm 0.60.0、ADR 0122）。
  // job.inputMayHaveStarted: once a pty_send was issued and not refused with an explicit not-sent answer, the words
  // may be in the CLI, and the job never claims "not started" again.
  async sendToSession(session, message, imageFiles, admissionCheck, client = this.client, job = null) {
    this.assertWorkAllowed()
    let issued = false
    const fallback = job && fallbackSession(job.bot.id, session)
    const issue = () => {
      admissionCheck?.()
      // A later input can invalidate cursor-only evidence even if that input finishes first.
      if (fallback) for (const other of this.activity.jobs) {
        if (other !== job && other.nativeSession === session && !other.nativeTerminal && other.inputMayHaveStarted) {
          other.quotaInputOverlap = true
          job.quotaInputOverlap = true
        }
      }
      issued = true
    }
    try {
      const target = { session_id: session }
      const addressed = fallback && this.remoteSeats ? await this.remoteSeats.routes.withRoute(target) : target
      if (fallback) job.quotaRemote = addressed.remote ?? null
      const send = (text, image) => client.call('pty_send', { ...addressed, text, require_agent: true, ...(image.length ? { image } : {}) },
        { meta: CALLER_META, ...(admissionCheck || job ? { admissionCheck: issue } : {}) })
      const image = imagePaths(imageFiles)
      const result = await send(sendText(message, imageFiles), image).catch(error => {
        // a521: nothing was typed (a463), the seat is fine: the same text once more without the image, said so in the text (steer or new turn alike).
        if (error?.code !== 'BOT_IMAGE_UNSUPPORTED' || !image.length) throw error
        process.stderr.write(`BellTeam Aiterm: image not delivered (${error.imageRefusal ?? 'remote seat'}), text sent without it: ${session}\n`)
        return send(withoutImageText(sendText(message, imageFiles), error.imageRefusal), [])
      })
      if (job) job.inputMayHaveStarted = true
      return result
    } catch (error) {
      const unusable = seatInputUnusable(error)
      if (unusable) error.code = unusable
      if (job && issued && !explicitlyUnsent(error)) job.inputMayHaveStarted = true
      throw error
    } finally {
      // A send resumes a hibernated seat without changeSession: a held list that does not know the seat live is read again.
      // A remote Bot's seat is never in the local list, so its sends leave the list alone.
      if (!(job && isRemoteBot(job.bot)) && !this.heldSessions?.live.has(session)) this.dropSessions()
    }
  }

  session(bot) {
    return this.sessionState.session(bot)
  }

  // images then files share one temporary list, so retention and cleanup treat both alike (delivery-details.md).
  async imageFiles(images, attachments = []) {
    const files = []
    try {
      for (const image of images) files.push(await this.imageFile(image))
      for (const attachment of attachments) files.push(await this.attachmentFile(attachment))
      return files
    } catch (error) {
      await this.removeTemporaryImages(files)
      throw error
    }
  }

  async imageFile(image) {
    if (typeof image.path === 'string') return { path: image.path, temporary: false }
    if (typeof image.data !== 'string') throw new Error('IMAGE_INVALID')
    const path = join(this.tempRoot, `bellteam-image-${randomUUID()}.${imageExtension(image.mime)}`)
    await this.writeTemporaryImage(path, Buffer.from(image.data, 'base64'))
    return { path, temporary: true }
  }

  // A non-image file: 0600 temporary copy named by a safe extension only; the seat reads it by the path in the message text.
  async attachmentFile(file) {
    if (typeof file?.name !== 'string' || !file.name || typeof file.data !== 'string') throw new Error('FILE_INVALID')
    const extension = /\.([a-z0-9]{1,10})$/iu.exec(file.name)?.[1].toLowerCase()
    const path = join(this.tempRoot, `bellteam-file-${randomUUID()}${extension ? `.${extension}` : ''}`)
    const bytes = Buffer.from(file.data, 'base64')
    await this.writeTemporaryImage(path, bytes)
    return { path, temporary: true, attachment: { name: plainLine(file.name, 200), mime: plainLine(file.mime, 100), size: bytes.length } }
  }

  // wait-contract.md "席ごとに待ちのprocessは同時に1つ": a busy seat's queued deliveries each have their own wait (own --input / --input-ref), but
  // their turns end in order, so a later one starts its process only when the earlier ones are done. A wait reads the seat's event log from a
  // cursor, so starting late loses nothing; memory stays at one wait process per seat however long the queue is.
  #seatWaits = new Map() // session_id -> tail of the seat's wait queue
  #takeSeatWait(session, signal) {
    if (typeof session !== 'string') return Promise.resolve(() => {})
    const before = this.#seatWaits.get(session) ?? Promise.resolve()
    let release
    const mine = new Promise(resolve => { release = resolve })
    const tail = before.then(() => mine)
    this.#seatWaits.set(session, tail)
    const done = () => { release(); if (this.#seatWaits.get(session) === tail) this.#seatWaits.delete(session) }
    const aborted = () => Object.assign(new Error('ABORT_ERR'), { code: 'ABORT_ERR', name: 'AbortError' })
    return new Promise((resolve, reject) => {
      const onAbort = () => { done(); reject(aborted()) }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) return onAbort()
      before.then(() => { signal?.removeEventListener('abort', onAbort); resolve(done) })
    })
  }

  async matchFallbackQuotaSession(job, receipt, result) {
    if (!job || job.quotaInputOverlap || job.nativeSession !== receipt.session_id || (isRemoteBot(job.bot) && !job.quotaRemote)) return false
    // The machine thread is stable per launch. The list read binds the ID, while the waiter binds the turn.
    const response = await job.native.client.call('pty_list', job.quotaRemote ? { remote: job.quotaRemote } : {}).catch(() => null)
    const list = response?.structuredContent
    if (job.quotaInputOverlap || response?.isError || list?.schema !== 'aiterm.pty-list-result.v1'
      || !Array.isArray(list.sessions)) return false
    const rows = list.sessions.filter(row => row.session_id === receipt.session_id
      && row.harness === receipt.harness && row.launch_id === receipt.launch_id)
    return rows.length === 1 && rows[0].vendor_session_id === result.vendor_session_id
  }

  // signalは、追うのをやめた時に待ちのprocessを止める（watchTurn）。
  // The caller passes the seat it knows: a dispatch receipt or a seat_turns turn may carry no session_id, and a wait without a key skips the queue (Z213 live: launch wait + queued DM wait at once).
  async waitUntilDone(receipt, signal = null, session = receipt.session_id, job = null, client = job?.native?.client ?? null) {
    const release = await this.#takeSeatWait(session, signal)
    try { return await this.#followTurn(receipt, signal, session, job, client) } finally { release() }
  }

  // Audit F9: an Aiterm that lists `agent_wait` (>= 0.70.154) waits for the turn over the existing MCP connection: no sudo, run-seat-command or
  // aiterm-wait-cli process per running turn (about 60-70 MB each). Only a local seat whose wait command is exactly the known flags; anything else,
  // an older Aiterm, or any error of the call keeps the process path, so the receipt and the turn-end rules are the same.
  // The call goes through the delivery job's own pinned Aiterm generation (aiterm-generation-pin.md), like its pty_send; a wait without a job
  // (seat-turn watch, fork) has no pinned client here and keeps the process path (shortcut: move those when their lease exposes its client).
  async waitStep(receipt, signal, session, client = null) {
    const leaving = this.leaving.signal
    if (leaving.aborted) return parked()
    try {
      const result = await this.#waitOnce(receipt, signal ? AbortSignal.any([signal, leaving]) : leaving, session, client)
      if (!leaving.aborted) return result
    } catch (error) { if (!leaving.aborted) throw error }
    return parked()
  }

  async #waitOnce(receipt, signal, session, client) {
    const input = client ? agentWaitInput(receipt, session) : null
    const listed = input && await this.agentWaitListed(client)
    if (this.leaving.signal.aborted) return null // left during the tool-list read: nothing may start now
    if (listed) {
      try { return await abortable(client.call('agent_wait', input, { signal }).then(result => result.structuredContent), signal) } catch (error) {
        if (signal.aborted) throw error
        // A refusal Aiterm returned is about this seat; anything else puts every wait on the process path for 10 minutes.
        if (error.aitermResponseReturned !== true) this.agentWaitSeen = { at: Date.now(), value: false }
      }
    }
    // The session goes along: a remote seat's wait is `ssh ... '<aiterm-wait command>'` (one string, or base64 on Windows), so --session is not an argument of it.
    return this.waitProcess(receipt.wait_process, signal, { session })
  }

  // Body shutdown: end this engine's waits and start none. An ended wait never settles, so nothing is reported or recorded and the next Body resumes.
  endTurnWaits() { this.leaving.abort() }

  // Does the connected Aiterm list agent_wait? One tool-list read per 10 minutes; a failed read is not remembered.
  async agentWaitListed(client) {
    const seen = this.agentWaitSeen
    if (seen && Date.now() - seen.at < 600_000) return seen.value
    try {
      const tools = await client.readToolSchemas?.()
      if (!Array.isArray(tools)) return false
      this.agentWaitSeen = { at: Date.now(), value: tools.some(tool => tool.name === 'agent_wait') }
      return this.agentWaitSeen.value
    } catch { return false }
  }

  // Ends early on the caller's abort or on leaving; the loop then stops or parks.
  #killedWaitDelay(ms, signal) {
    const ends = [this.leaving.signal, signal].filter(Boolean)
    if (ends.some(end => end.aborted)) return Promise.resolve()
    return new Promise(resolve => {
      const wake = () => { clearTimeout(timer); for (const end of ends) end.removeEventListener('abort', wake); resolve() }
      const timer = setTimeout(wake, ms)
      for (const end of ends) end.addEventListener('abort', wake, { once: true })
    })
  }

  // Reads the seat every seatExitCheckMs; `seen` resolves once two reads in a row prove this launch's CLI gone, and never otherwise.
  // A failed or late read, or any other state, starts the count again. pause() (a lost wait's delay) drops the count; resume() arms the timer again.
  #watchSeatExit(launchId, session, client) {
    const stopped = new AbortController()
    const end = AbortSignal.any([stopped.signal, this.leaving.signal])
    const reads = createRunner(seatExitMachine)
    // An exit of this launch already ended a turn here: one more dead read is enough.
    if (Boolean(launchId) && this.exitedLaunches.get(session) === launchId) reads.send({ type: 'DEAD_READ' })
    let timer = null, run = 0, resolve
    const seen = new Promise(done => { resolve = done })
    const next = () => {
      if (end.aborted) return
      const armed = run
      timer = setTimeout(async () => {
        let seat = null
        const limit = AbortSignal.any([end, AbortSignal.timeout(this.seatExitReadMs)])
        try { seat = (await abortable((client ?? this.client).call('pty_observe', { session_id: session }, { signal: limit }), limit)).structuredContent } catch { /* unproven */ }
        if (end.aborted || armed !== run) return
        reads.send({ type: deadSeatOf(seat, launchId) ? 'DEAD_READ' : 'NOT_PROVEN' })
        if (reads.value !== 'exited') return next()
        this.exitedLaunches.set(session, seat.launch_id)
        process.stderr.write(`BellTeam Aiterm: turn ended, the CLI exited (${seat.reason ?? 'no reason'}): ${session}\n`)
        resolve()
      }, this.seatExitCheckMs)
      timer.unref?.() // the check alone never keeps the process alive: the wait it watches does
    }
    end.addEventListener('abort', () => clearTimeout(timer), { once: true })
    next()
    return { seen, stop: () => stopped.abort(), pause: () => { run++; clearTimeout(timer); reads.send({ type: 'NOT_PROVEN' }) }, resume: next }
  }

  // Parks when the engine leaves; 'there', { state, reason, launch_id } when the seat is gone, or null = nothing proven.
  async #seatAfterLoss(launchId, session, signal, client) {
    const leaving = this.leaving.signal, end = signal ? AbortSignal.any([signal, leaving]) : leaving
    if (end.aborted) return leaving.aborted ? parked() : null
    let seat
    try { seat = (await abortable((client ?? this.client).call('pty_observe', { session_id: session }, { signal: end }), end)).structuredContent }
    catch { return leaving.aborted ? parked() : null }
    if (leaving.aborted) return parked()
    const relaunched = Boolean(launchId && seat?.launch_id && seat.launch_id !== launchId)
    if (relaunched) return { state: 'relaunched' }
    if (seat?.exists === false && seat.state === 'missing' || seat?.state === 'hibernated' || seat?.state === 'dead') return { state: seat.state, reason: seat.reason, launch_id: seat.launch_id }
    return seat?.exists === true && ['busy', 'idle', 'blocked'].includes(seat.state) && (!launchId || seat.launch_id === launchId) ? 'there' : null
  }

  async #followTurn(receipt, signal, session, job, client) {
    const idle = () => (this.machineStreams.idleFor(session) ?? 0) >= STREAM_IDLE_SETTLE_MS
    let kills = 0 // consecutive lost waits: killed from outside, or the SSH hop
    const link = createRunner(lostWaitMachine) // none / killed / hop: a wait was lost and the seat has not been seen alive since
    let hopAt = null // when the SSH hop was first lost, for the log line
    const exit = this.#watchSeatExit(receipt.launch_id, session, client)
    const abandon = new AbortController() // ends the running wait once the CLI is proven gone
    const waitSignal = signal ? AbortSignal.any([signal, abandon.signal]) : abandon.signal
    const exited = exit.seen.then(() => { abandon.abort(); if (job && !job.clone) this.workState.invalidate(job.bot.id); throw cliExitedTurn() })
    exited.catch(() => {})
    try { while (!signal?.aborted) {
      let result
      try { result = await Promise.race([this.waitStep(receipt, waitSignal, session, client), exited]) } catch (error) {
        if (abandon.signal.aborted) await exited
        // wait-contract.md: only the reader died or lost its link. Read again from the same receipt.
        const hop = hopLost(error)
        if (!hop && !killedFromOutside(error)) throw error
        // An explicit restart or member removal is the way out of a terminal that never answers: no new read.
        const stopIfClosing = () => { if (job?.seatClosing === true) { job.markStopped(); throw stoppedError() } }
        stopIfClosing()
        link.send({ type: hop ? 'HOP_LOST' : 'KILLED' })
        if (hop) hopAt ??= Date.now()
        kills += 1
        // Only once the short delays are used up: the answer may still be unread after an early kill.
        if (kills >= this.killedWaitDelays.length && idle()) throw unsettledTurn()
        process.stderr.write(`BellTeam Aiterm: wait ${hop ? 'lost (ssh)' : `killed (${error.signal})`}, waiting again (${kills}): ${session}\n`)
        exit.pause()
        await this.#killedWaitDelay(this.killedWaitDelays[Math.min(kills, this.killedWaitDelays.length) - 1], signal)
        stopIfClosing()
        exit.resume()
        continue
      }
      kills = 0
      let endedWithSeat = false
      if (receipt.launch_id && result.launch_id && receipt.launch_id !== result.launch_id) result = { outcome: 'closed' }
      else if (link.value !== 'none' && (result.outcome === 'timeout' || result.outcome === 'running')) {
        // wait-contract.md "A terminal that comes back without the seat": aiterm-wait only reads records and never says so.
        const seat = await this.#seatAfterLoss(receipt.launch_id ?? result.launch_id, session, signal, client)
        if (signal?.aborted) break
        // A dead seat of this launch is left to the exit check: a turn that ended just before the exit still wins.
        if (seat === 'there' || deadSeatOf(seat, receipt.launch_id)) { link.send({ type: 'SEEN_ALIVE' }); hopAt = null }
        else if (seat) {
          // wait-contract.md "A seat proven gone after a lost link": only a read of this turn's own launch proves it had not ended.
          endedWithSeat = link.value === 'hop' && Boolean(receipt.launch_id) && result.launch_id === receipt.launch_id
            && (seat.state === 'relaunched' || seat.state === 'missing' || seat.state === 'hibernated' && seat.reason === 'native_vanished')
          if (endedWithSeat) process.stderr.write(`BellTeam Aiterm: turn ended with the seat (${seat.state}, ${seat.reason ?? 'no reason'}, ${Math.round((Date.now() - hopAt) / 1000)}s after the lost hop): ${session}\n`)
          result = { outcome: 'closed' }
        }
      }
      const recoveryFailure = recoverableTurnFailure(receipt, result) ?? (receipt.harness === OPENCODE_MACHINE && job
        ? openCodeQuotaFailure(receipt, result, await this.#turnModel(job.bot, session, receipt)) : null)
      if (recoveryFailure?.quotaSource && await this.matchFallbackQuotaSession(job, receipt, result))
        recoveryFailure.quotaExceeded = true
      if (result.outcome === 'done') { this.workState.completedTurn(result); return result }
      if (result.outcome === 'timeout' || result.outcome === 'running') {
        // anis-deliveries-stuck: Aiterm waits for a Stop that never came (its hook failed) while the seat's own stream says idle. The turn is over; the answer is unknown, the delivery stays accepted.
        if (idle()) throw unsettledTurn()
        continue
      }
      // error: harnessの記録でturnがAPIエラー等で打ち切られた（Aiterm 0.31.0）。本文を残して配送失敗にする。
      // failureCategory/limitText: the seat's own limit line for the account registry (harness-accounts.md).
      const limit = { failureCategory: result.failure?.category ?? null, limitText: result.rate_limit ?? result.error ?? null,
        ...(result.failure?.reason ? { failureReason: result.failure.reason } : {}) }
      if (result.outcome === 'error') throw Object.assign(new Error(`AITERM_TURN_ERROR: ${result.error ?? 'unknown'}`), { waitOutcome: result.outcome, turnCompleted: true, ...limit, ...(recoveryFailure ? { recoveryFailure } : {}) })
      // rate_limited: harnessの利用上限。Aitermが画面や記録から拾った上限の知らせを理由に残す。
      if (result.outcome === 'rate_limited' && (result.rate_limit || result.failure?.reason || recoveryFailure?.quotaExceeded)) throw Object.assign(new Error(`AITERM_TURN_RATE_LIMITED: ${result.rate_limit ?? result.error ?? 'confirmed quota exhaustion'}`), { waitOutcome: result.outcome, turnCompleted: true, ...limit, ...(recoveryFailure ? { recoveryFailure } : {}) })
      // BugHub 7681ba25: an aiterm-wait that failed prints {ok:false, code} with no outcome; keep the code token so the row names it.
      const envelopeCode = result.ok === false && typeof result.code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/u.test(result.code) ? result.code : null
      // Aiterm's failure = {kind, probe, code, signal} (Elegg t00c1); only the closed kind and code tokens are kept.
      const failure = envelopeCode && result.failure && typeof result.failure === 'object' ? result.failure : null
      const waitFailure = returnedWaitFailure(failure)
      throw Object.assign(new Error(`AITERM_TURN_${String(result.outcome).toUpperCase()}`), { waitOutcome: result.outcome, ...(endedWithSeat ? { turnCompleted: true } : {}), ...(envelopeCode ? { waitFailureCode: envelopeCode } : {}), ...(waitFailure ? { waitFailure } : {}) })
    }
    throw new Error('AITERM_WAIT_STOPPED')
    } finally { exit.stop() }
  }

  async removeTemporaryImages(imageFiles = []) {
    await Promise.all(imageFiles.filter(file => file.temporary).map(file => this.removeTemporaryImage(file.path)))
  }

  async removeRetainedImages(botId) {
    const images = this.retainedImages.get(botId) ?? []
    this.retainedImages.delete(botId)
    await this.removeTemporaryImages(images)
  }

  // harness-accounts.md "A cut turn of any AI": every member on a shared account, Claude or not.
  accountMember(bot) { return this.claudeAccountBot(bot) || this.homeAccountBot(bot) }

  claudeAccountBot(bot) { return Boolean(this.accounts && bot && HARNESS.get(bot.harness) === 'claude-code') }

  // gemini-web-seat.md "Rate limit and configured fallback": the seat is in the browser unless its pointer is on a fallback session.
  onGeminiWeb(bot) { return this.geminiWebSeats.owns(bot) && !fallbackSession(bot.id, this.session(bot)) }

  // Before a gemini-web delivery: move to the fallback while the model is limited, back once it is not (idle seat only).
  async routeGeminiWeb(bot, { check, membersLease, job = null }) {
    const onFallback = fallbackSession(bot.id, this.session(bot))
    if (!this.accounts || !onFallback && !this.providerLimit(bot)) return
    if (onFallback) {
      const fallback = await this.accountFallback(bot, { refreshOrder: true })
      if (fallback && fallback === await this.currentFallback(bot) && !await this.fallbackSlotMoved(bot, fallback)) return
      if (!fallbackIdle(await this.observeForDispatch(bot, check))) return
      // A delivery still on its way to the fallback seat has no nativeSession yet (gemini-web-seat.md, rules-relaunch.md).
      if (this.activity.dispatches.has(bot.id) || this.activity.waking.has(bot.id)
        || this.activity.sessionInUse(bot.id, this.session(bot), job)) return
    }
    await this.switchAccount(bot, { admissionCheck: check, membersLease, refreshOrder: true, job })
    check()
  }

  // limit-wait.md "Part 2": why a member is silent, kept in memory for its row; every exit is checked here or at the event.
  limitWait(botId) {
    const wait = this.limitWaits.get(botId)
    if (!wait) return null
    const bot = this.resolveBot?.(botId) ?? wait.bot, now = Date.parse(this.now())
    // What this read finds; the machine says which of it ends this wait.
    const found = [wait.key !== limitKey(bot) && 'MEMBER_CHANGED', wait.resetAt && Date.parse(wait.resetAt) <= now && 'RESET_PASSED',
      now - wait.at > HELD_WAIT_MS && 'REASK_OVERDUE', wait.state === 'cut' && !this.providerLimit(bot) && 'HOME_FREE']
    if (found.some(type => type && limitWaitState(wait.state, type) === 'none')) {
      this.limitWaits.delete(botId)
      return null
    }
    return { resetAt: wait.resetAt }
  }

  noteLimitWait(bot, resetAt = null, cut = false) {
    const state = limitWaitState(this.limitWaits.get(bot.id)?.state ?? 'none', cut ? 'TURN_CUT' : 'REFUSED')
    this.limitWaits.set(bot.id, { bot, resetAt, state, key: limitKey(bot), at: Date.parse(this.now()) })
    this.activity.emitChange({ all: false, topics: ['bots'], botIds: [bot.id], roomIds: [] })
  }

  clearLimitWait(botId, event = 'ACCEPTED') {
    const wait = this.limitWaits.get(botId)
    if (wait && limitWaitState(wait.state, event) === 'none' && this.limitWaits.delete(botId)) this.activity.emitChange({ all: false, topics: ['bots'], botIds: [botId], roomIds: [] })
  }

  // The queued answer is saved before the first dispatch refused anything, so this judges now by the dispatch's own rule: no Aiterm call, no switch.
  async judgeLimitWait(botId, { cloneId = null } = {}) {
    const bot = this.resolveBot?.(botId)
    if (!bot || !this.accounts) return null
    if (cloneId !== null) {
      const own = this.cloneSeats.limitWait(botId, cloneId)
      if (own !== undefined) return own
    }
    if (!(this.claudeAccountBot(bot) || this.homeAccountBot(bot)) || await this.accountFallback(bot)) return null
    const hold = await this.rateLimitHold(bot, await this.currentFallback(bot))
    return hold && await this.ownerAccountDomain(bot, bot.harness) ? hold : null
  }

  // resetAt for the waiting receipt: at once (2 s) when a fallback step can take it, else when the limit ends.
  async recordGeminiWebLimit(bot, error) {
    if (!this.accounts) return { resetAt: error.resetAt ?? null }
    await this.accounts.recordLimit({ harness: 'gemini-web', slot: '1st', model: bot.model, resetAt: error.resetAt, text: error.notice ?? error.code })
    const fallback = await this.accountFallback(bot)
    return { resetAt: fallback ? new Date(this.accounts.now() + BUSY_FALLBACK_RETRY_MS).toISOString() : this.providerLimit(bot)?.resetAt ?? null, switching: Boolean(fallback) }
  }

  async ownerAccountDomain(bot, harness = 'claude') {
    if (!isRemoteBot(bot)) return true
    // Audit F59: the registry record says whose machine it is; target() would open the terminal and update its CLI.
    const registry = this.remoteSeats?.terminals?.registry
    if (typeof registry?.get === 'function')
      return (await registry.get(bot.terminalId).catch(() => null))?.accountOwner === 'owner'
    // A parent body that does not mount the registry port yet: as before.
    const target = await this.remoteSeats?.terminals?.connection?.target?.({
      terminalId: bot.terminalId, memberId: bot.id, projectRoot: bot.projectRoot, harness: HARNESS.get(harness),
    }).catch(() => null)
    return target?.accountOwner === 'owner'
  }

  async currentFallback(bot, session = this.session(bot)) {
    const plan = (await this.readRuntimeLaunches())[session]?.fallback
    if (plan?.steps?.[plan.index] && plan.home?.harness === bot.harness && homeModelMatches(bot.harness, plan.home.model, bot.model)
      && (bot.harness === 'gemini-web' || plan.home.reasoningEffort === (bot.reasoningEffort ?? null))) return plan
    return null
  }

  // The member as its seat runs: the fallback step of a fallback session, else the saved settings.
  async runningBot(bot, session = this.session(bot)) {
    const plan = fallbackSession(bot.id, session) ? await this.currentFallback(bot, session) : null
    return plan ? fallbackBot(bot, plan) : bot
  }

  async accountFallback(bot, { refreshOrder = false } = {}) {
    if (!this.claudeAccountBot(bot)) return this.homeAccountFallback(bot, { refreshOrder })
    const current = await this.currentFallback(bot)
    if (current) {
      if (await this.accounts.freeSlot('claude', bot.model)) return null
      return this.selectActiveFallback(bot, current, refreshOrder)
    }
    if (!this.rateLimitFallback || await this.accounts.bothLimited?.(bot.model) !== true || !await this.ownerAccountDomain(bot)) return null
    const record = await this.rateLimitFallback().catch(() => null)
    return await this.accounts.bothLimited(bot.model) === true ? configuredFallback(bot, record, await this.fallbackSkip(bot, patternSteps(record))) : null
  }

  async selectActiveFallback(bot, current, refreshOrder) {
    const skip = await this.fallbackSkip(bot, current.steps)
    const usable = !skip(current.steps[current.index])
    const index = nextFallback(current.steps, usable ? 0 : current.index, null, skip)
    // A limited active step still advances forward, even without a settings refresh.
    if (!usable && index !== -1) return { ...current, index }
    if (this.rateLimitFallback && (refreshOrder || !usable && this.homeAccountBot(bot))) {
      const record = await this.rateLimitFallback().catch(() => null)
      const configured = configuredFallback(bot, record, await this.fallbackSkip(bot, patternSteps(record)))
      if (configured && (!usable || !sameFallbackSteps(current.steps, configured.steps))) return configured
    }
    if (!usable) return null
    return index !== -1 && index < current.index ? { ...current, index } : current
  }

  // harness-accounts.md "Claude step login": a running Claude step keeps the login it was launched with, so it is compared like a Claude-home seat.
  async fallbackSlotMoved(bot, plan) {
    const step = plan?.steps[plan.index]
    if (!this.accounts || step?.harness !== 'claude' || !await this.ownerAccountDomain(bot)) return false
    const selected = await this.accounts.selection('claude', step.model)
    return (this.accounts.seatSlot(bot.id) ?? '1st') !== selected.slot || this.accounts.renewDue(bot.id, 'claude', step.model, selected)
  }

  // Registry limits belong to the shared account. Keep independently authenticated remote seats out of that decision.
  async fallbackSkip(bot, steps = []) {
    // opencode-seat.md: a credit step while the switch is off or no key is saved can start nothing, on whoever's machine.
    const keyless = steps.some(openCodeCreditStep) && await openCodeKeyRevision(this.openCode) === null ? openCodeCreditStep : () => false
    if (!this.accounts) return keyless
    const limited = new Set()
    let harness = null
    for (const step of steps) {
      if (!ACCOUNT_HARNESSES.includes(step.harness)) continue
      if (step.harness === 'claude' ? await this.accounts.bothLimited?.(step.model) : this.providerLimit(step) !== null) {
        harness ??= step.harness
        if (step.harness === 'claude') limited.add(step.model)
      }
    }
    // Audit F59: accountOwner belongs to the terminal, so it is read at most once, and only when a step is limited.
    if (!harness || !await this.ownerAccountDomain(bot, harness)) return keyless
    return step => keyless(step) || ACCOUNT_HARNESSES.includes(step.harness) && (step.harness === 'claude'
      ? limited.has(step.model) : this.providerLimit(step) !== null)
  }

  // null, or { resetAt } (ISO, null = unknown): the model frees when its last applicable live limit ends.
  providerLimit({ harness, model }) {
    const now = this.accounts?.now?.() ?? Date.now()
    const live = this.accounts?.limitFor?.(harness, '1st', model).filter(entry => !entry.resetAt || Date.parse(entry.resetAt) > now) ?? []
    if (!live.length) return null
    const at = Math.max(...live.map(entry => entry.resetAt ? Date.parse(entry.resetAt) : Infinity))
    return { resetAt: Number.isFinite(at) ? new Date(at).toISOString() : null }
  }

  // Known-limited hold (harness-accounts.md): the home harness is limited and no fallback step is usable -> { resetAt }, else null.
  // resetAt = the earliest known reset across the home harness and every limited fallback step (the provider that unblocks first).
  async rateLimitHold(bot, current) {
    const home = this.claudeAccountBot(bot) ? await this.accounts.knownLimit?.(bot.model) ?? null : this.providerLimit(bot)
    if (!home) return null
    const record = current ? null : await this.rateLimitFallback?.().catch(() => null)
    const times = [home]
    for (const step of current?.steps ?? homeSteps(bot, record) ?? []) {
      if (step.harness === 'claude') times.push(await this.accounts.knownLimit?.(step.model) ?? null)
      else if (this.homeAccountBot(step)) times.push(this.providerLimit(step))
    }
    const at = Math.min(...times.filter(Boolean).map(({ resetAt }) => resetAt ? Date.parse(resetAt) : Infinity))
    return { resetAt: Number.isFinite(at) ? new Date(at).toISOString() : null }
  }

  homeAccountBot(bot) { return Boolean(this.accounts) && bot?.harness !== 'claude' && ACCOUNT_HARNESSES.includes(bot?.harness) }

  // A Bot on a shared provider goes straight to its configured fallback while its quota is limited, and back home once the
  // limit is gone (expired or reset by the Owner). The one routing decision for that account; no per-session copy of the limit.
  // refreshOrder (a delivery): a saved setting that differs from the running plan replaces it, as for Claude-home Bots.
  async homeAccountFallback(bot, { refreshOrder = false } = {}) {
    if (!this.homeAccountBot(bot) || !this.providerLimit(bot) || !await this.ownerAccountDomain(bot, bot.harness)) return null
    const current = await this.currentFallback(bot)
    if (current) return this.selectActiveFallback(bot, current, refreshOrder)
    if (!this.rateLimitFallback) return null
    const record = await this.rateLimitFallback().catch(() => null)
    return configuredFallback(bot, record, await this.fallbackSkip(bot, patternSteps(record)))
  }

  // Aiterm reported a provider quota exhausted on this home seat (bound evidence): record the pool,
  // then move the idle seat's pointer to the configured fallback (every other Bot of that account follows by its next delivery).
  async startHomeFallback(bot, failure) {
    const { session_id: session, launch_id: launch } = failure
    bot = this.resolveBot?.(bot.id) ?? bot
    if (this.accountRecoveryAllowed?.() === false || !this.homeAccountBot(bot) || failure.vendor !== bot.harness || this.session(bot) !== session
      || fallbackSession(bot.id, session) || !this.isIdle(bot.id) || !await this.ownerAccountDomain(bot, bot.harness)) return false
    const observed = await this.observeForDispatch(bot)
    if (!observed || observed.exists && (observed.launch_id !== launch || observed.state === 'busy' || observed.pending_child_deliveries > 0)) return false
    await this.recordSharedQuota(bot, failure)
    const moved = await this.switchAccount(bot)
    if (fallbackSession(bot.id, moved.session)) return true
    this.noteLimitWait(bot, this.providerLimit(bot)?.resetAt ?? null, true)
    return false
  }

  async advanceFallback(bot, failure, check) {
    const { session_id: session, launch_id: launch } = failure
    if (this.accountRecoveryAllowed?.() === false || this.session(bot) !== session || !this.isIdle(bot.id)) return
    bot = this.resolveBot?.(bot.id) ?? bot
    const current = await this.currentFallback(bot, session)
    if (!current || current.steps[current.index].harness !== failure.vendor) return
    const step = current.steps[current.index]
    if (failure.quotaSource && this.homeAccountBot(step) && await this.ownerAccountDomain(bot, step.harness))
      await this.recordSharedQuota(step, failure).catch(() => {})
    const index = nextFallback(current.steps, current.index, failure, await this.fallbackSkip(bot, current.steps))
    const observed = await this.observeForDispatch(bot, check)
    if (!observed || observed.exists && (observed.launch_id !== launch || observed.state === 'busy' || observed.pending_child_deliveries > 0)) return false
    const moved = await this.switchAccount(bot, { advance: { current, index, session }, admissionCheck: check })
    if (index === -1 && failure.quotaSource && this.homeAccountBot(bot) && this.providerLimit(bot)) this.noteLimitWait(bot, this.providerLimit(bot).resetAt, true)
    return index !== -1 && moved.session !== session
  }

  recordSharedQuota(step, { quotaGroup, quotaResetAt, quotaSource }) {
    const text = step.harness === 'antigravity' ? quotaGroup + '_quota_reached' : quotaSource
    return this.accounts.recordLimit({ harness: step.harness, slot: '1st', model: step.model, quotaGroup, resetAt: quotaResetAt, text })
  }

  // A Claude step of a fallback plan (an Antigravity-home member, or a later step) hit a rate limit: record the slot's limit like a Claude-home
  // seat does, so the plan advances instead of sticking. True only with Aiterm's recoveryFailure (the launch it must match), a Claude limit text that names its reset time (an ordinary throttle has none) and the Owner's account domain.
  recordFallbackClaudeLimit(bot, error, session) {
    if (!this.accounts || !error?.recoveryFailure || !parseLimitText(error.limitText ?? '').resetAt || !(error.waitOutcome === 'rate_limited' || error.failureCategory === 'rate_limited' || error.recoveryFailure.category === 'rate_limited')) return false
    return this.currentFallback(bot, session).then(async plan => {
      const step = plan?.steps[plan.index]
      if (step?.harness !== 'claude' || !await this.ownerAccountDomain(bot)) return false
      await this.accounts.recordLimit({ harness: 'claude', slot: this.accounts.seatSlot(bot.id) ?? '1st', model: step.model, text: error.limitText ?? error.message })
      return true
    }).catch(() => false)
  }

  // A seat's own limit signal -> registry entry for the slot it runs on. Returns {slot, recorded} or null.
  recordAccountLimit(bot, error, ran = null) {
    if (!this.claudeAccountBot(bot) || !(error?.waitOutcome === 'rate_limited' || error?.failureCategory === 'rate_limited'
      || error?.recoveryFailure?.category === 'rate_limited')) return null
    const slot = ran ?? this.accounts.seatSlot(bot.id) ?? '1st'
    const mark = () => this.accounts.recordLimit({ harness: 'claude', slot, model: bot.model, text: error.limitText ?? error.message })
    const recorded = isRemoteBot(bot) ? this.ownerAccountDomain(bot).then(owner => owner ? mark() : null) : mark()
    recorded.catch(() => {})
    return { slot, recorded }
  }

  // clone-seats.md "Usage limit": a clone turn's limit goes to the account it ran on, on the evidence a main turn needs.
  // Resolves null for another failure, else { resetAt } (ISO, null = unknown).
  async recordCloneLimit(bot, row, error) {
    const failure = error?.recoveryFailure
    if (![error?.waitOutcome, error?.failureCategory, failure?.category].includes('rate_limited')) return null
    const use = { ...bot, harness: row.harness, model: row.model }, claude = this.claudeAccountBot(use)
    const read = claude ? parseLimitText(error.limitText ?? '', { now: this.accounts.now?.() ?? Date.now(), timeZone: this.accounts.timeZone }).resetAt
      : failure?.quotaResetAt ?? null
    let recorded = null
    // A Claude fallback step of another home needs a named reset time (recordFallbackClaudeLimit). A row without a slot is not guessed.
    if (claude) {
      if (row.slot && (read || this.claudeAccountBot(bot))) recorded = await this.recordAccountLimit(use, error, row.slot).recorded
    } else if (failure?.quotaExceeded && this.homeAccountBot(use) && failure.vendor === use.harness && await this.ownerAccountDomain(use, use.harness)) {
      recorded = await this.recordSharedQuota(use, failure)
    }
    return { resetAt: recorded?.resetAt ?? read }
  }

  // E6: the seat's login failed. Marks the slot signed out (or only this seat, when it ran an older token) and continues
  // like a limit: a new seat on a usable slot plus the continuation message (harness-accounts.md "Signed out").
  recordAccountSignedOut(bot, error) {
    if (!this.claudeAccountBot(bot) || !(error?.failureCategory === 'authentication' || error?.recoveryFailure?.category === 'authentication')) return null
    const slot = this.accounts.seatSlot(bot.id) ?? '1st'
    const recorded = this.accounts.recordSignedOut({ harness: 'claude', slot, botId: bot.id, text: error.limitText ?? error.message })
    recorded.catch(() => {})
    return { slot, recorded, kind: 'authentication' }
  }

  accountTurnDone(bot) {
    if (!this.claudeAccountBot(bot)) return
    void this.accounts.turnSucceeded('claude', this.accounts.seatSlot(bot.id) ?? '1st', bot.model, bot.id).catch(() => {})
  }

  // remote-seat.md "Launch notice": the latest not-started remote launch of this member, or null.
  seatLaunch(botId) {
    const wait = this.cliWaits.get(botId)
    return this.remoteSeats?.launchNotice(this.resolveBot?.(botId)) ?? (wait?.action ? { code: wait.code, action: wait.action, terminalId: wait.terminalId, at: wait.at } : null) ?? this.geminiWebSeats.notice(botId) ?? this.machineNotices.get(botId) ?? null
  }

  // remote-seat.md "Claude machine mode": the seat started the old way; the one step is Aiterm's, named plainly. Cleared by the next machine launch.
  machineNotice(bot, code) {
    const cli = { codex: 'Codex', cursor: 'Cursor', grok: 'Grok' }[bot.harness] ?? 'Claude'
    const action = code === 'REMOTE_AITERM_TOO_OLD'
      ? `${bot.terminalId ? `端末 ${bot.terminalId} の` : ''}Aitermを更新すると機械の口で起動します`
      : `${bot.terminalId ? `端末 ${bot.terminalId} の` : ''}${cli}が機械の口で起動できませんでした。従来の画面で動いています`
    const notice = { code: 'MACHINE_MODE_SKIPPED', action, at: new Date().toISOString() }
    if (isRemoteBot(bot)) this.remoteSeats.notice(bot, notice)
    else this.machineNotices.set(bot.id, notice)
  }

  // a451 N2/N3: a local Bot whose CLI is not ready waits (BOT_AWAITING_USER, not_started); a ready one clears its notice.
  // not_installed is remembered by usage, so nothing else asks again: each refused launch fires one recheck, whose change event drains cliWaits (cliChanged).
  requireCli(bot, recheck = true) {
    const wait = harnessCliWait(this.harnessCli, bot.harness)
    if (!wait) { this.clearCliWait(bot.id); return }
    const held = this.cliWaits.get(bot.id)
    this.cliWaits.set(bot.id, { harness: bot.harness, code: HARNESS_NOT_INSTALLED, action: wait.notice, terminalId: null, at: held?.action === wait.notice ? held.at : new Date().toISOString() })
    if (held?.action !== wait.notice) this.activity.emitChange({ all: false, topics: ['bots'], botIds: [], roomIds: [] })
    if (recheck && wait.state === 'not_installed') void Promise.resolve().then(() => this.harnessCli.recheck?.(bot.harness)).catch(() => {})
    throw harnessCliRefusal(bot.harness, wait)
  }

  streamDisplays(bot) { return this.onGeminiWeb(bot) ? this.geminiWebSeats.displays() : this.machineStreams.displays(this.session(bot)) }

  clearCliWait(botId) {
    if (this.cliWaits.delete(botId)) this.activity.emitChange({ all: false, topics: ['bots'], botIds: [], roomIds: [] })
  }

  // a451 N5: only an 'installed' answer reaches here; a recheck that finds it gone becomes the same wait.
  async recheckedCliRefusal(bot) {
    if (typeof this.harnessCli?.recheck !== 'function' || harnessCliWait(this.harnessCli, bot.harness)) return null
    try { await this.harnessCli.recheck(bot.harness) } catch { return null }
    try { this.requireCli(bot, false) } catch (refusal) { return refusal }
    return null
  }

  // a451 N4: usage's watch. A ready harness drains the same IDs of its waiting Bots through the existing queue edge.
  cliChanged(change) {
    for (const botId of [...this.cliWaits.keys()]) {
      const bot = this.resolveBot?.(botId)
      const harness = this.cliWaits.get(botId)?.harness ?? bot?.harness
      if (!bot || harness !== change?.harness) continue
      const wait = harnessCliWait(this.harnessCli, harness)
      if (wait) { const held = this.cliWaits.get(botId); this.cliWaits.set(botId, { ...held, action: wait.notice }); this.activity.emitChange({ all: false, topics: ['bots'], botIds: [], roomIds: [] }); continue }
      this.clearCliWait(botId)
      this.emitQueue({ bot: { id: botId } })
    }
  }

  // The model and effort of the temporary seat while the member runs on a rate-limit fallback, else null (read from the in-memory launch records, like seatLaunch).
  seatFallback(botId) {
    const bot = this.resolveBot?.(botId), session = bot ? this.session(bot) : null
    const plan = fallbackSession(botId, session) ? this.runtimeLaunches?.[session]?.fallback : null
    const step = plan?.steps?.[plan.index]
    return step ? { harness: step.harness, model: step.model, reasoningEffort: step.reasoningEffort ?? null } : null
  }

  seatAccount(botId) {
    const bot = this.resolveBot?.(botId), slot = this.claudeAccountBot(bot) ? this.accounts.seatSlot(botId) : null
    // shortcut: preferredSlot is always '1st' (no rules); drop it once Web, Apple and Windows stop reading it.
    return slot && !fallbackSession(botId, this.session(bot)) ? { harness: 'claude', slot, preferredSlot: '1st' } : null
  }

  // harness-accounts.md: a new seat on the selected slot; the old seat is left as it is (Owner 2026-11-09, "1stは放置").
  // It cannot use its limited slot anyway; its background processes keep running until closeOldSeats sees it quiet (a48).
  switchAccount(bot, { admissionCheck, membersLease: lease, advance = null, refreshOrder = false, job = null } = {}) {
    const version = this.captureStopVersion(bot)
    const run = () => this.memberOperation(bot, async membersLease => {
      this.requireStopVersion(bot.id, version)
      admissionCheck?.()
      let fallback = advance ? null : await this.accountFallback(bot, { refreshOrder })
      const current = this.session(bot)
      const currentPlan = await this.currentFallback(bot, current)
      const wasFallback = fallbackSession(bot.id, current)
      if (advance) {
        if (current !== advance.session || currentPlan !== advance.current || !this.isIdle(bot.id)
          || this.accountRecoveryAllowed?.() === false) return { botId: bot.id, session: current, slot: null }
        if (advance.index !== -1) fallback = { ...currentPlan, index: advance.index }
      }
      const claude = this.claudeAccountBot(bot)
      const account = fallback || !claude ? null : await this.accounts.selection('claude', bot.model)
      const slot = account?.slot ?? null
      if (fallback ? fallback === currentPlan && !await this.fallbackSlotMoved(bot, fallback)
        : !wasFallback && (!claude || (this.accounts.seatSlot(bot.id) ?? '1st') === slot
          && !await this.accounts.renewDue(bot.id, 'claude', bot.model))) return { botId: bot.id, session: current, slot }
      // The new Claude step seat's login is recorded at the move, so the next delivery does not move it again before its launch.
      const step = fallback?.steps[fallback.index]
      const stepAccount = step?.harness === 'claude' && await this.ownerAccountDomain(bot) ? await this.accounts.selection('claude', step.model) : null
      const session = fallback ? `${bot.id}-1st-fallback${randomUUID().replaceAll('-', '')}` : claude ? accountSessionName(bot.id, slot ?? '1st') : bot.id
      if (fallback) await this.recordRuntimeLaunch(session, { generation: null }, HARNESS.get(fallback.steps[fallback.index].harness),
        { fallback, botId: bot.id, target: seatTarget(bot) }, { required: true })
      this.requireStopVersion(bot.id, version)
      admissionCheck?.()
      if (advance && (!this.isIdle(bot.id) || this.accountRecoveryAllowed?.() === false)) return { botId: bot.id, session: current, slot: null }
      // The move only names the new seat; the member's next delivery launches it. Launching here put a second seat beside every
      // idle member at a limit reset (2026-11-26 04:00 JST: 50 seats at once, the box ran out of memory).
      await this.updateSession(bot.id, session, { membersLease })
      this.sessions.set(bot.id, session)
      // The fallback started, advanced or cleared: clients re-read the member's seatFallback.
      this.activity.emitChange({ all: false, topics: ['bots'], botIds: [bot.id], roomIds: [] })
      const login = account ?? stepAccount
      if (login) await this.accounts.setSeat(bot.id, login.slot, login.stamp ?? null).catch(() => {})
      return { botId: bot.id, session, slot }
    }, { membersLease: lease })
    const previous = this.activity.configurationChanges.get(bot.id)
    // configuration-delivery.md "A delivery moves past a change that waits for it": waiting here would be a circle. The change stays tracked.
    if (previous?.awaitsDeliveries && job && this.activity.active.has(job.id)) return run()
    const pending = (previous ?? Promise.resolve()).then(run, run)
    pending.awaitsDeliveries = previous?.awaitsDeliveries
    return this.activity.configurationChanges.track(bot.id, pending)
  }

  // After a registry change: seats whose effective slot differs move at their next idle boundary. A running turn is never stopped.
  // Limit-ended members get the account recovery (harness-accounts.md "limit end"), from one pty_list per review.
  reviewAccounts(only = null) {
    // One review at a time: a second one during the list would move a member twice.
    const run = (this.accountReview ?? Promise.resolve()).then(() => this.reviewAccountsNow(only))
    this.accountReview = run.catch(() => {})
    return run
  }

  async reviewAccountsNow(only = null) {
    // An engine that is not running (starting, quiescing, handed over) leaves moves to the running one.
    if (!this.accounts || this.accountRecoveryAllowed?.() === false) return
    const ends = await this.limitEnds().catch(error => {
      process.stderr.write(`BellTeam accounts: limit end review unavailable: ${error?.code ?? error?.message ?? 'UNKNOWN'}\n`)
      return new Map()
    })
    // The 1st slot's token is read through a seat process, so the effective slot is asked once per model in a review, not once per seat
    // (a review of ~90 seats started ~90 processes in 7 s, 2026-11-26; Molly #2596, folded here).
    const effective = new Map(), stamps = new Map()
    const effectiveSlot = model => effective.get(model) ?? effective.set(model, this.accounts.effectiveSlot('claude', model)).get(model)
    const slotStamp = typeof this.accounts.stamp === 'function'
      ? slot => stamps.get(slot) ?? stamps.set(slot, this.accounts.stamp('claude', slot)).get(slot)
      : null
    // gemini-web members on a fallback session have no account seat row; their launch records name them.
    const onFallback = only ? [] : Object.values(await this.readRuntimeLaunches())
      .filter(record => record?.fallback?.home?.harness === 'gemini-web').map(record => record.botId)
    for (const botId of only ?? new Set([...Object.keys(this.accounts.state.seats), ...ends.keys(), ...onFallback, ...Object.keys(this.accounts.state.cuts ?? {})])) {
      const bot = this.resolveBot?.(botId)
      // Every recorded seat, also one launched by an earlier engine (the session map starts empty after an exchange).
      const claude = this.claudeAccountBot(bot)
      // A member whose continuation chain is running is left to it (it calls recoverAccount when it ends without sending).
      if (this.accountMoves.has(botId) || this.continuation?.states.get(botId)?.running
        || !claude && !(this.homeAccountBot(bot) && (fallbackSession(botId, this.session(bot)) || this.accounts.cut?.(botId)))) continue
      const fallback = await this.accountFallback(bot), current = await this.currentFallback(bot)
      if (!claude) {
        if (this.homeCutDue(bot, fallback) || fallbackSession(botId, this.session(bot))
          && (earlierFallback(current, fallback) || !fallback && this.geminiWebSeats.owns(bot))) this.moveAtBoundary(botId)
        else this.moveFailures.delete(botId)
        continue
      }
      const seats = ends.get(botId) ?? []
      const needsSlotMove = async () => {
        const slot = await effectiveSlot(bot.model)
        if ((this.accounts.seatSlot(botId) ?? '1st') !== slot) return true
        const resolved = slotStamp ? { slot, stamp: await slotStamp(slot) } : { slot }
        return this.accounts.renewDue(botId, 'claude', bot.model, resolved)
      }
      if (this.recoveryDue(botId, seats)
        || fallback !== current || !fallback && fallbackSession(botId, this.session(bot))
        || await needsSlotMove()) this.moveAtBoundary(botId, seats)
      else this.moveFailures.delete(botId)
    }
  }

  // A member's turn ended on an account limit (CapacityContinuation): its recovery now or when a slot frees.
  recoverAccount(botId) {
    if (this.accountMoves.has(botId)) return
    const run = this.limitEnds().then(ends => ends.get(botId) ?? [], () => [])
    this.accountMoves.set(botId, run)
    void run.then(seats => { this.accountMoves.delete(botId); this.moveAtBoundary(botId, seats) })
  }

  // harness-accounts.md "one continuation": the input boundary of every delivery. A scheduler message carrying a continuation key
  // claims that limit end durably before any effect; a second delivery for it (a resend after a crash or a refusal, or the
  // parent's redelivery) is refused here, never input. Returns the claim, or null for any other delivery.
  async claimContinuation(bot, message, queue) {
    const at = queue?.from === 'scheduler' && this.accountMember(bot) ? continuationKeyOf(message) : null
    if (!at || typeof queue.groupId !== 'string') return null
    const outcome = await this.accounts.claimResume(bot.id, at, queue.groupId)
    if (outcome !== 'claimed') throw Object.assign(new Error(`CONTINUATION_DUPLICATE: ${outcome}`), { code: 'CONTINUATION_SUPERSEDED', effect: 'not_started' })
    return { at, deliveryId: queue.groupId }
  }

  // harness-accounts.md "A cut turn of any AI": a message that arrives before the continuation takes the cut work with it ("" = nothing to carry).
  async carryCut(bot, message, queue) {
    const cut = this.accounts?.cut?.(bot.id)
    if (!cut || typeof queue?.groupId !== 'string' || !this.homeAccountBot(bot) || queue.from === 'scheduler' && continuationKeyOf(message)) return ''
    const resumed = this.accounts.resumed(bot.id)
    if (!(resumed?.at === cut.at && resumed.deliveryId === queue.groupId)) {
      if (!this.continuationDue(bot.id, cut) || this.providerLimit(bot) && !await this.accountFallback(bot)) return ''
      if (await this.accounts.claimResume(bot.id, cut.at, queue.groupId) !== 'claimed') return ''
    }
    return `\n\n（前の作業は利用上限で途中で止まりました。元の依頼は保存された会話履歴のdelivery_id=${cut.deliveryId}です。このメッセージに別の指示がなければ、残りを続けてください。実行済みの操作は繰り返さないでください。）`
  }

  // Written by the running engine for a turn a provider limit cut: the account limit first, so a cut never exists without it.
  async recordCut(bot, { at, failure, session, deliveryId }) {
    bot = this.resolveBot?.(bot.id) ?? bot
    if (!this.accounts || !this.accountMember(bot)) return false
    if (failure.vendor !== 'claude') { // a Claude step's limit is already recorded (recordFallbackClaudeLimit)
      const plan = fallbackSession(bot.id, session) ? await this.currentFallback(bot, session) : null
      const step = plan?.steps[plan.index] ?? bot
      if (step.harness !== failure.vendor || !this.homeAccountBot(step) || !await this.ownerAccountDomain(bot, step.harness)) return false
      await this.recordSharedQuota(step, failure)
    }
    await this.accounts.recordCut(bot.id, at, deliveryId)
    return true
  }

  // Saves that can free a waiting cut without a limit change (the member's AI settings, the fallback list): the parent calls this.
  reviewCutTurns(botIds = Object.keys(this.accounts?.state.cuts ?? {})) {
    return botIds.length ? this.reviewAccounts(botIds) : Promise.resolve()
  }

  // The later of the last turn's limit_end row (Claude) and the recorded cut.
  lastEnd(botId, seats) {
    const row = lastTurn(seats)?.end, cut = this.accounts.cut?.(botId)
    return cut && !(row && Date.parse(row.at) >= Date.parse(cut.at)) ? { at: cut.at } : row
  }

  // A member whose home is not Claude: its cut turn can go on now, at home or on a usable step.
  homeCutDue(bot, fallback) {
    const cut = this.accounts.cut?.(bot.id)
    return Boolean(cut) && this.continuationDue(bot.id, cut) && Boolean(fallback || !this.providerLimit(bot))
  }

  // Aiterm 0.70.26 limit end (harness-accounts.md): the Claude rows of account members, current and old seats, by member.
  // Seat names: <botId> or <botId>-<slot>-<base36>. A row without the fields (older Aiterm) gives nothing: no screen inference.
  async limitEnds() {
    const listed = (await this.client.call('pty_list', {}))?.structuredContent?.sessions
    if (!Array.isArray(listed)) throw Object.assign(new Error('AITERM_SESSIONS_UNAVAILABLE'), { code: 'AITERM_SESSIONS_UNAVAILABLE' })
    const ends = new Map(), suffix = new RegExp(`^(.+)-(?:${ACCOUNT_SLOTS.join('|')})-[a-z0-9]+$`, 'u')
    for (const seat of listed) {
      if (baseHarness(seat?.harness) !== 'claude-code' || typeof seat.session_id !== 'string' || !('limit_end' in seat)) continue
      const botId = suffix.exec(seat.session_id)?.[1] ?? seat.session_id
      if (!this.claudeAccountBot(this.resolveBot?.(botId))) continue
      ends.set(botId, [...(ends.get(botId) ?? []), { session: seat.session_id, lastInputAt: seat.last_input_at ?? null, end: seat.limit_end ?? null }])
    }
    return ends
  }

  // An armed hold to cancel, or a last turn (greatest last_input_at) cut by a limit with nothing after it and no stop since.
  recoveryDue(botId, seats) {
    if (seats.some(seat => seat.end?.hold === 'armed' && !this.pressedHolds.has(`${seat.session}@${seat.end.at}`))) return true
    return this.continuationDue(botId, this.lastEnd(botId, seats))
  }

  // Due while the last turn is still that limit end and no continuation message for it was accepted yet. Once one was (its id is
  // the claim), none other is sent for that limit end, whatever its delivery's fate: a failed or unknown delivery stays the
  // conversation queue's, as any message (11-25: a resend after each failed delivery sent ~340 per member).
  continuationDue(botId, end) {
    if (!end || end.continued || Date.parse(this.accounts.stoppedAt(botId) ?? '') >= Date.parse(end.at)
      || Date.parse(this.accounts.inputAt(botId) ?? '') > Date.parse(end.at)) return false
    const resumed = this.accounts.resumed(botId)
    return !(resumed?.at === end.at && resumed.deliveryId)
  }

  moveAtBoundary(botId, seats = []) {
    const pending = (async () => {
      for (;;) {
        const bot = this.resolveBot?.(botId)
        // A handed-over engine (quiescing) stops here: its registry copy is stale, and the successor reviews the member itself
        // (production 2026-11-12 01:14 JST: the retiring dc4b63be engine launched a second seat for Elegg next to the successor's).
        const claude = this.claudeAccountBot(bot)
        if ((!claude && !this.homeAccountBot(bot)) || this.accountRecoveryAllowed?.() === false) return
        const fallback = await this.accountFallback(bot)
        const wasFallback = fallbackSession(botId, this.session(bot))
        const current = await this.currentFallback(bot)
        const promotion = earlierFallback(current, fallback)
        const geminiReturn = !fallback && wasFallback && this.geminiWebSeats.owns(bot)
        const cutDue = !claude && this.homeCutDue(bot, fallback)
        if (!claude && !promotion && !geminiReturn && !cutDue) return
        const providerChanged = fallback !== current || !fallback && wasFallback
        const slot = fallback || !claude ? null : await this.accounts.freeSlot('claude', bot.model)
        const recover = claude ? (slot || fallback) && this.recoveryDue(botId, seats) : cutDue
        // A non-Claude seat can be running a turn of its own, so it always passes the idle boundary below.
        if (recover && claude && !wasFallback) return await this.recoverMember(bot, slot, seats)
        if (!recover && !providerChanged && (!slot || ((this.accounts.seatSlot(botId) ?? '1st') === slot
          && !await this.accounts.renewDue(botId, 'claude', bot.model)))) return
        if (this.isIdle(botId) && !this.activity.configurationChanges.has(botId) && !this.activity.waking.has(botId)) {
          if (providerChanged) {
            const observed = await this.observe(bot).catch(() => null)
            if (observed?.state === 'busy' || observed?.pending_child_deliveries > 0 || promotion && !fallbackIdle(observed))
              throw Object.assign(new Error('Seat is not confirmed idle'), { code: 'AGENT_BUSY' })
            if (!this.isIdle(botId) || this.activity.configurationChanges.has(botId) || this.activity.waking.has(botId)) continue
          }
          return recover ? await this.recoverMember(bot, slot, seats) : await this.switchAccount(bot)
        }
        const active = this.activity.of(botId)
        const unknown = active.find(turn => turn.nativeUnconfirmed)
        if (unknown) throw unknown.nativeUnconfirmed
        await Promise.all(active.map(turn => (turn.completion ?? turn.nativeCompletion)?.catch(() => {})))
        await this.activity.configurationChanges.get(botId)?.catch(() => {})
        await this.activity.waking.get(botId)?.catch(() => {})
      }
    })().then(() => { this.moveFailures.delete(botId) }, error => {
      process.stderr.write(`BellTeam accounts: seat move unconfirmed: ${botId} ${error?.code ?? 'UNKNOWN'}\n`)
      this.retryMoves(botId)
    }).finally(() => this.accountMoves.delete(botId))
    this.accountMoves.set(botId, pending)
  }

  // harness-accounts.md "Idle-boundary moves": only the members whose move ended unconfirmed are looked at again, on one shared
  // timer that waits 1, 2, 4 ... 32 minutes as that member's moves keep failing. A move that ends without error clears the member.
  retryMoves(botId) {
    if (this.accountRecoveryAllowed?.() === false) return
    const failures = (this.moveFailures.get(botId) ?? 0) + 1
    this.moveFailures.set(botId, failures)
    if (this.moveRetryTimer) return
    this.moveRetryTimer = setTimeout(() => {
      this.moveRetryTimer = null
      void this.reviewAccounts([...this.moveFailures.keys()]).catch(() => {})
    }, this.moveRetryMs * 2 ** Math.min(failures - 1, 5))
    this.moveRetryTimer.unref?.()
  }

  // The member's last Claude turn was cut by a limit and nothing was input since (continuationDue's own test, without the
  // claim): the turn is closed, so an ordinary delivery may move the seat to the temporary provider. Its armed hold is cancelled
  // first, or it would continue the cut turn next to the new seat at its reset (two turns over one work).
  async limitHeldBoundary(bot) {
    const seats = (await this.limitEnds().catch(() => new Map())).get(bot.id) ?? []
    const end = lastTurn(seats)?.end
    if (!end || end.continued || Date.parse(this.accounts.inputAt(bot.id) ?? '') > Date.parse(end.at)) return false
    return Boolean(await this.cancelLimitHolds(bot, seats))
  }

  // One Esc per armed hold and engine (two open Claude Code's rewind menu); Aiterm's next list confirms it. Returns the member's
  // rows once none is armed, null when this engine may not act or a hold stays armed (it would continue its turn at its reset).
  async cancelLimitHolds(bot, seats) {
    const allowed = () => this.accountRecoveryAllowed?.() !== false
    const armed = seats.filter(seat => seat.end?.hold === 'armed' && !this.pressedHolds.has(`${seat.session}@${seat.end.at}`))
    for (const seat of armed) {
      if (!allowed()) return null
      this.pressedHolds.add(`${seat.session}@${seat.end.at}`)
      await this.client.call('pty_key', { session_id: seat.session, key: 'Escape' })
        .catch(error => process.stderr.write(`BellTeam accounts: limit hold key not sent: ${seat.session} ${error?.code ?? error?.message ?? 'UNKNOWN'}\n`))
    }
    let rows = seats
    for (let read = 0; armed.length && read < 10 && (read === 0 || rows.some(seat => seat.end?.hold === 'armed')); read++) {
      await new Promise(resolve => setTimeout(resolve, this.holdReleasePollMs))
      rows = (await this.limitEnds()).get(bot.id) ?? []
    }
    return rows.some(seat => seat.end?.hold === 'armed') ? null : rows
  }

  // harness-accounts.md "account recovery" with a free slot. Aiterm closed the limit-ended turn, so the seat is at a boundary.
  async recoverMember(bot, slot, seats) {
    const allowed = () => this.accountRecoveryAllowed?.() !== false
    const rows = await this.cancelLimitHolds(bot, seats)
    // A hold still armed would continue its turn at its reset next to the continuation: none now (two turns over one work).
    if (!rows) {
      if (allowed()) process.stderr.write(`BellTeam accounts: limit hold still armed, no continuation: ${bot.id}\n`)
      return
    }
    const end = this.lastEnd(bot.id, rows)
    if (!this.continuationDue(bot.id, end)) return
    // Each effect is fenced right before it: a handed-over (quiescing) engine stops, and the intent left behind never
    // suppresses the successor's send (only a claim at the input boundary does).
    if (!allowed()) return
    await this.accounts.intendResume(bot.id, end.at)
    this.accountRecoveries.add(bot.id)
    try {
      const move = !slot || fallbackSession(bot.id, this.session(bot)) || (this.accounts.seatSlot(bot.id) ?? '1st') !== slot
        || await this.accounts.renewDue(bot.id, 'claude', bot.model)
      if (!allowed()) return
      if (move) ({ slot } = await this.switchAccount(bot))
      // A stop during the move ended that work: no send (the input boundary refuses a keyed delivery after it too).
      if (!allowed() || !this.continuationDue(bot.id, end)) return
      // The message names the member's original request, never an earlier continuation (CapacityContinuation keeps it as origin).
      const state = this.continuation?.states.get(bot.id)
      const sent = await this.continuation?.resume(bot, { slot, limitEnd: end.at, deliveryId: state?.origin ?? state?.deliveryId ?? this.accounts.cut?.(bot.id)?.deliveryId ?? null,
        home: !this.claudeAccountBot(bot) && !fallbackSession(bot.id, this.session(bot)) })
      // The accepted message is the one continuation for this limit end from now on; its own delivery claims the same id.
      if (sent?.delivery_id) await this.accounts.claimResume(bot.id, end.at, sent.delivery_id)
    } finally { this.accountRecoveries.delete(bot.id) }
  }

  async close() {
    this.cliUnsubscribe?.()
    this.accountsUnsubscribe?.()
    clearTimeout(this.moveRetryTimer)
    this.moveRetryTimer = null
    this.accounts?.close()
    const recovery = this.continuation?.close()
    for (const job of this.summaryJobs) this.backgroundSummary?.invalidate(job.bot.id, job.id)
    this.summaryJobs.clear()
    this.workState.close()
    for (const watch of this.activity.watches.values())
      if (!watch.conversationGeneration || watch.conversationGeneration === this.conversationAdmission?.capture().generation) watch.end()
    // Body stop must not wait for live turns (minutes): hold.onShutdownSignal records them interrupted and the next Body resumes them.
    await recovery
    await this.client.close?.()
  }
}



const parked = () => new Promise(() => {}) // holds no handle; the process exit is its end

// wait_process -> agent_wait input (audit F9). null = not a plain local aiterm-wait command: keep the process.
const WAIT_FLAGS = new Map([['--cursor', 'cursor'], ['--input', 'input_id'], ['--input-ref', 'input_ref'], ['--operation', 'operation_id'], ['--timeout', 'wait_ms'], ['--launch', 'expected_launch_id']])
// session: a seat_turns row carries no session_id, so the caller names the seat it waits for.
export function agentWaitInput(receipt, session = receipt?.session_id) {
  const args = receipt?.wait_process?.args
  if (!Array.isArray(args) || args.length < 2 || args.length % 2 === 0 || args.some(value => typeof value !== 'string')) return null
  // args = [script, --flag, value, ...]: the script path is whatever Aiterm gave; only the flags are read.
  const input = {}
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i] === '--session' ? 'session_id' : WAIT_FLAGS.get(args[i])
    if (!key || Object.hasOwn(input, key)) return null
    input[key] = args[i + 1]
  }
  if (!session || input.session_id !== session) return null
  for (const key of ['cursor', 'wait_ms']) if (Object.hasOwn(input, key)) {
    if (!/^\d{1,9}$/u.test(input[key])) return null
    input[key] = Number(input[key]) * (key === 'wait_ms' ? 1000 : 1)
  }
  input.wait_ms ??= 600_000 // the process path's own restart interval
  return input.wait_ms <= 600_000 ? input : null
}

function abortable(promise, signal) {
  if (!signal) return promise
  const abort = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
  if (signal.aborted) { promise.catch(() => {}); return Promise.reject(abort()) }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abort())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

// 差し込みの返りにある、その文を取ったターンを追う手がかり（Aiterm 0.60.0、ADR 0122）。
// Aitermは、差し込みの控えを取れた時だけ、完了の位置・待ち・合間の言葉の読み始めをそろえて返す。
// そろっていない返り（0.59.1まで、控えを取れなかった時）は、追わずに今までどおり扱う。
function steerFollow(result) {
  const receipt = result.structuredContent
  const reference = result._meta?.['aiterm/steer']
  if (!Number.isInteger(receipt.event_cursor) || !receipt.wait_process) return null
  if (reference?.schema !== 'aiterm.steer-ref.v1' || typeof reference.interim_from !== 'string') return null
  return { interimFrom: reference.interim_from, inputRef: /^[a-f0-9]{16}$/u.test(reference.input_ref ?? '') ? reference.input_ref : null }
}

// fork.md "failure after accept" (a533): conversation keeps only a token reason, so a free-text message must not be the reason.
const FORK_REASON = /^[A-Za-z][A-Za-z0-9_]{0,99}$/u
export const forkFailureReason = error => [error?.code, error?.failureCategory, error?.waitOutcome].find(value => typeof value === 'string' && FORK_REASON.test(value)) ?? 'unknown'
// fork.md "Refused fork launch": a server or control outage keeps 503; any other proven non-start is 409, so no SERVER_HTTP_503 row.
const forkOutage = code => SWAP_CODES.includes(code) || ['AI_CONTROL_DISABLED', 'AI_GLOBAL_PAUSED', 'TERMINALS_UNAVAILABLE'].includes(code)
  || /^(?:MEMBERS|EXECUTION)_/u.test(code ?? '')
const forkNotStarted = caught => {
  const error = writable(caught)
  error.effect = 'not_started'
  if (!forkOutage(error.code)) error.status ??= 409
  return error
}
const forkUnavailable = cause => Object.assign(new Error('FORK_UNAVAILABLE: readonly_unenforceable', cause ? { cause } : {}),
  { code: 'FORK_UNAVAILABLE', reason: 'readonly_unenforceable', effect: 'not_started', status: 409 })

function transcriptText(result, completion) {
  if (result?.structuredContent?.schema === 'aiterm.pty-read-result.v1'
    && result.structuredContent.mode === 'agent_transcript') {
    if (completion.turn_id && result.structuredContent.turn_id !== completion.turn_id)
      throw new Error('AITERM_TRANSCRIPT_TURN_MISMATCH')
    return result.structuredContent.text
  }
  return textResult(result)
}

function imageExtension(mime) {
  const extension = new Map([
    ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/gif', 'gif'],
  ]).get(mime)
  if (!extension) throw new Error('IMAGE_INVALID')
  return extension
}

// 人が見るための画面整形。起動時のシェルコマンドの塊（プロンプト行から起動引数の終わりまで）を落とし、
// 行末の空白を削り、連続する空行を1行にまとめ、末尾だけを返す。
export function cleanScreen(text, maxLines = 25) {
  const lines = String(text).replace(/\r/g, '').split('\n').map(line => line.replace(/\s+$/u, ''))
  const launchStart = lines.findIndex(line => /^[^\s]+@[^\s]+:[^\s]*\$ cd '/u.test(line))
  if (launchStart >= 0) {
    const launchEnd = lines.findIndex((line, index) => index >= launchStart && /<\/aiterm_subagent_context>'?\s*$/u.test(line))
    lines.splice(launchStart, (launchEnd >= launchStart ? launchEnd : launchStart) - launchStart + 1)
  }
  const collapsed = []
  for (const line of lines) {
    if (line === '' && collapsed.at(-1) === '') continue
    collapsed.push(line)
  }
  while (collapsed.at(-1) === '') collapsed.pop()
  while (collapsed[0] === '') collapsed.shift()
  return collapsed.slice(-maxLines).join('\n')
}

// harness-accounts.md "limit end": the member's last turn is its seat with the greatest last_input_at (null is oldest).
function lastTurn(seats) {
  return seats.reduce((last, seat) => !last || Date.parse(seat.lastInputAt ?? '') > Date.parse(last.lastInputAt ?? '') || (!last.lastInputAt && seat.lastInputAt) ? seat : last, null)
}
