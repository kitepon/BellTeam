// execution/clone-seats.md: seats that work one Lattice task each in <bot.project>/work/.clones/<cloneId>.
// A clone is never in the main seat's sessions, jobs, watches or stop maps; this module owns its rows, input lane and turn following.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { loadBotEnvironment } from './bot-environment.mjs'
import { hasGateway, isRemoteBot, KEY_RELOAD } from './remote-seats.mjs'
import { portFiles, sendText } from './execution-transport.mjs'
import { quietSession, IDLE_CLOSE_MS } from './idle-sessions.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'
import { joinPrivateEnv, openCodeFailureRow, openCodeLaunchRow, openCodeTurnUnderWay } from './opencode-fuel.mjs'
import seatMachine from './clone-seat.machine.json' with { type: 'json' }
import turnMachine from './clone-turn.machine.json' with { type: 'json' }

const fail = (code, extra = {}) => Object.assign(new Error(code), { code, effect: 'not_started', permanent: false, ...extra })
const unknown = cause => Object.assign(new Error('CLONE_LAUNCH_UNKNOWN', { cause }), { code: 'CLONE_LAUNCH_UNKNOWN', effect: 'unknown', permanent: false })
// Only a launch refusal or a not_started effect proves that no seat was made; an answer such as CONNECTION_LOST does not.
const refused = error => Boolean(error?.launchRefusal) || ['not_started', 'not_issued'].includes(error?.effect)
const RESUME_GONE = /\b(AGENT_RESUME_CONFLICT|AGENT_RESUME_FAILED|AGENT_RESUME_UNAVAILABLE|AGENT_SESSION_REQUIRED|AGENT_SESSION_NOT_FOUND)\b/u
// The launch arguments Aiterm compares with the saved seat on a resume; the row keeps what the first launch sent.
const RECIPE = ['harness', 'model', 'reasoning_effort', 'fast', 'auto_approve']
const NO_SEAT = /\b(SESSION_NOT_FOUND|no such session|can't find (session|pane))\b/iu
const text = error => `${error?.aitermErrorCode ?? ''} ${error?.code ?? ''} ${error?.message ?? ''}`
// Holds that keep a queued receipt and a hibernated row.
const HELD = ['BOT_RATE_LIMIT_WAIT', 'AI_STOPPED', 'BOT_UPDATE_HOLD', 'CLONE_LAUNCH_HELD_MEMORY', 'CLONE_LAUNCH_HELD_SEAT']
const fuelled = harness => Boolean(HARNESS_TABLE[harness]?.launchSet)
// opencode-parity.md "Failures": a fuel a person can restore (switch, key, sign-in) holds the clone's task and inputs.
const FUEL_HELD = ['OPENCODE_API_KEY_OFF', 'OPENCODE_API_KEY_PROBLEM']
const fuelHold = (use, error) => fuelled(use.harness) && (FUEL_HELD.includes(error.code) || openCodeLaunchRow(use.model, error))
  ? fail('CLONE_LAUNCH_HELD_SEAT', { cause: error }) : error
// The target of an event, or undefined: an event without a transition changes nothing.
const after = (machine, state, event) => machine.states[state].on?.[event]?.target
// The state of a row (clone-seat.machine.json) is read from its saved fields, so clone-seats.json keeps its format.
const rowState = row => !row ? 'none' : row.resumable === false ? 'unresumable' : row.phase

export class CloneSeats {
  constructor(transport, kit) {
    this.t = transport
    this.kit = kit
    this.path = transport.runtimeLaunchesPath ? join(dirname(transport.runtimeLaunchesPath), 'clone-seats.json') : null
    // Shared with a successor engine: rows, running turns and listeners.
    this.state = transport.activity.clones ??= { rows: this.load(), live: new Map(), listeners: new Set() }
    this.state.words ??= new Set() // rows shared by an older engine have none
  }

  load() {
    if (!this.path) return new Map()
    try { return new Map(Object.entries(JSON.parse(readFileSync(this.path, 'utf8')))) } catch (error) {
      // A lost registry never proves absence: status and stop still ask Aiterm by name.
      if (error.code !== 'ENOENT') process.stderr.write(`BellTeam clone: registry unreadable: ${error.message}\n`)
      return new Map()
    }
  }

  // Synchronous, so two engines sharing the rows cannot interleave writes.
  save() {
    if (!this.path) return
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    writeFileSync(`${this.path}.tmp`, JSON.stringify(Object.fromEntries(this.state.rows)), { mode: 0o600 })
    renameSync(`${this.path}.tmp`, this.path)
  }

  entry(name) {
    let entry = this.state.live.get(name)
    if (!entry) this.state.live.set(name, entry = { turn: null, lane: Promise.resolve(), pending: 0, abort: new AbortController(), run: null, idleSince: this.clock(), limitUntil: 0 })
    return entry
  }

  clock() { return Date.parse(this.t.now()) }
  put(row, entry) { this.state.rows.set(row.sessionName, row); this.state.live.set(row.sessionName, entry); this.save() }
  // Files of an input no followed turn owns stay under the clone's name until its next new turn, hibernation or removal.
  keepFiles(sessionName, files) {
    const temporary = files.filter(file => file.temporary)
    if (temporary.length) this.t.retainedImages.set(sessionName, [...this.t.retainedImages.get(sessionName) ?? [], ...temporary])
  }
  drop(name) { this.state.rows.delete(name); this.state.live.delete(name); this.save(); this.t.removeRetainedImages(name).catch(() => {}) }
  // One event of clone-seat.machine.json. A launch writes a new row over whatever the name has.
  move(sessionName, event, row = this.state.rows.get(sessionName), entry = undefined) {
    const to = after(seatMachine, rowState(event === 'LAUNCH' ? this.state.rows.get(sessionName) : row), event)
    if (to === 'none') return this.drop(sessionName)
    if (to === 'launching') return this.put(row, entry)
    if (to === 'open') row.phase = 'open'
    else if (to === 'unresumable') row.resumable = false
    else return
    this.save()
  }
  // clone-turn.machine.json; entry.turn is null until the first turn.
  turnEvent(entry, event) { entry.turn = after(turnMachine, entry.turn ?? 'unknown', event) ?? entry.turn }
  onTurn(listener) { this.state.listeners.add(listener); return () => this.state.listeners.delete(listener) }
  onWords(listener) { this.state.words.add(listener); return () => this.state.words.delete(listener) }

  // conversation clone-chat.md: the text a clone says before its answer. Best effort: at most once, never kept.
  followWords(row, receipt, turnId, client) {
    if (!this.state.words.size) return null
    let seq = 0
    return this.t.followInterim(row.sessionName, receipt, words => {
      for (const word of words) {
        if (word.kind === 'answer' || word.kind === 'error' || !word.text) continue
        const event = { sessionName: row.sessionName, cloneId: row.cloneId, turnId, seq: ++seq, text: word.text, at: word.at ?? this.t.now() }
        for (const listener of this.state.words) Promise.resolve().then(() => listener(event))
          .catch(error => process.stderr.write(`BellTeam clone: words listener failed: ${error.message}\n`))
      }
    }, { client })
  }

  emit(row, turnId, outcome, answer) {
    for (const listener of this.state.listeners) Promise.resolve().then(() => listener({ sessionName: row.sessionName, cloneId: row.cloneId, turnId, outcome, answer, at: this.t.now() }))
      .catch(error => process.stderr.write(`BellTeam clone: turn listener failed: ${error.message}\n`))
  }

  // One launch, input or stop of a clone at a time; a running turn does not hold the lane.
  lane(name, operation) {
    const entry = this.entry(name)
    const result = entry.lane.then(() => operation(entry))
    entry.lane = result.catch(() => {})
    return result
  }

  cloneLoad() {
    return [...this.state.rows.values()].map(row => ({ sessionName: row.sessionName, botId: row.botId, harness: row.harness, turn: this.state.live.get(row.sessionName)?.turn ?? 'unknown' }))
  }

  check(bot, version) {
    this.t.assertWorkAllowed()
    this.t.assertInputAllowed()
    this.t.requireStopVersion(bot.id, version)
  }

  async observe(name) {
    let seen
    try { seen = (await this.t.client.call('pty_observe', { session_id: name })).structuredContent } catch { return { state: 'unknown' } }
    if (seen?.schema !== 'aiterm.pty-observe-result.v1' || seen.session_id !== name || typeof seen.exists !== 'boolean') return { state: 'unknown' }
    if (seen.state === 'hibernated') return { state: 'hibernated', turn: 'idle', seen }
    if (['stopping', 'resuming'].includes(seen.state)) return { state: 'unknown', seen }
    if (!seen.exists || seen.pane_alive === false || seen.harness_alive === false || seen.reason === 'agent_failed'
      || ['missing', 'dead', 'vanished', 'failed'].includes(seen.state)) return { state: 'absent', seen }
    return { state: 'live', turn: seen.state === 'idle' ? 'idle' : 'working', seen }
  }

  async status({ sessionName }, { inLane = false } = {}) {
    const row = this.state.rows.get(sessionName), entry = this.state.live.get(sessionName)
    if (!inLane && entry?.pending) return { state: 'unknown', turn: 'unknown' }
    if (row?.resumable === false) return { state: 'absent', turn: 'idle' }
    if (row?.gemini) return { state: entry?.run ? 'live' : 'hibernated', turn: entry?.run ? 'working' : 'idle' }
    const { state, turn, seen } = await this.observe(sessionName)
    if (state === 'unknown') return { state, turn: 'unknown' }
    // The launch request has ended (nothing is pending, or the Body restarted): what Aiterm shows now is the truth.
    // A launch cut half-way can leave a seat without its CLI: the row stays until that seat is closed.
    if (state === 'absent' && seen.exists && row?.phase === 'launching' && await this.close(sessionName) !== 'absent') return { state: 'unknown', turn: 'unknown' }
    if (row && (inLane || !this.state.live.get(sessionName)?.pending)) this.move(sessionName, state === 'absent' ? 'SEEN_MISSING' : 'SEEN_ALIVE', row)
    return { state, turn: state === 'live' ? (entry?.run ? 'working' : turn) : 'idle', seen }
  }

  // limit-wait.md: undefined = not yet woken, the member's own rule applies.
  limitWait(botId, cloneId) {
    const row = [...this.state.rows.values()].find(item => item.botId === botId && item.cloneId === cloneId)
    if (!row) return undefined
    const until = this.state.live.get(row.sessionName)?.limitUntil
    if (until > this.clock()) return { resetAt: new Date(until).toISOString() }
    const limited = row.gemini ? this.t.geminiWebSeats.limits?.current(this.t.resolveBot?.(botId)) : null
    return limited ? { resetAt: limited.resetAt } : null
  }

  async cloneStatus(input) {
    const { state, turn } = await this.status(input)
    return { state, turn }
  }

  // A terminal member's folders are in the terminal's own path form (either separator).
  validate({ bot, cloneId, sessionName, project, cwd }) {
    const remote = isRemoteBot(bot), slashed = value => String(value).replaceAll('\\', '/')
    if (remote && (!this.t.remoteSeats || this.t.geminiWebSeats.owns(bot))) throw fail('CLONE_UNSUPPORTED', { permanent: true })
    const folder = remote ? project === bot.projectRoot && slashed(cwd) === `${slashed(project).replace(/\/$/u, '')}/work/.clones/${cloneId}`
      : project === bot.project && cwd === join(bot.project, 'work', '.clones', cloneId)
    if (!/^[0-9a-f]{12}$/u.test(cloneId ?? '') || !sessionName?.endsWith(`-clone-${cloneId}`) || sessionName.length > 64 || !folder)
      throw fail('CLONE_LAUNCH_FAILED', { permanent: true })
  }

  // The launch record of a terminal clone, in the shape execution's seat and route lookups read for a main seat.
  record(sessionName) {
    const row = this.state.rows.get(sessionName)
    if (!row?.terminalId) return null
    return { botId: row.botId, cloneId: row.cloneId, target: `${row.terminalId}\n${row.projectRoot}`, launchId: row.launchId ?? null,
      userMcp: row.userMcp ?? [], ...(row.userDirect?.length ? { userDirect: row.userDirect } : {}), ...(row.route ? { route: row.route } : {}) }
  }

  // The terminal clone seat whose folder holds this path: its images are read through that seat, not the main one.
  sessionAt(botId, path) {
    const slashed = value => String(value).replaceAll('\\', '/'), wanted = slashed(path)
    return [...this.state.rows.values()].find(row => row.botId === botId && row.terminalId && wanted.startsWith(`${slashed(row.cwd)}/`))?.sessionName
  }

  records() {
    return Object.fromEntries([...this.state.rows.keys()].map(name => [name, this.record(name)]).filter(([, record]) => record))
  }

  // §10.2: the terminal's Claude transcript of a clone goes to the Bot's remote store; a failure keeps the cursor for the next call.
  async forwardTranscript(row) {
    if (!row?.terminalId || !this.t.remoteSeats) return
    const entry = this.entry(row.sessionName)
    entry.transcript ??= { sessionName: row.sessionName, cloneId: row.cloneId, botId: row.botId, terminalId: row.terminalId,
      projectRoot: row.cwd, launchId: row.launchId ?? null, cursor: null }
    await this.t.remoteSeats.forward(entry.transcript)
  }

  // The gate measures this container: a terminal clone does not run in it (the terminal's memory is the probe's).
  async memoryGate(origin, bot) {
    if (origin !== 'sweep' || isRemoteBot(bot) || !await this.t.launchGate?.tight()) return
    this.t.launchGate.record?.refusal()
    throw fail('CLONE_LAUNCH_HELD_MEMORY')
  }

  // The launch choice of a first wake: home harness, or the usable fallback step while the home account is limited.
  async choose(bot, row) {
    let use = bot
    if (row) use = { ...bot, harness: row.harness, model: row.model, reasoningEffort: row.reasoningEffort }
    else {
      const fallback = await this.t.accountFallback(bot)
      if (fallback) use = this.kit.fallbackBot(bot, fallback)
    }
    const limit = this.t.claudeAccountBot(use) ? await this.t.accounts.knownLimit?.(use.model) : this.t.providerLimit(use)
    if (limit) throw this.kit.rateLimitWait(undefined, limit.resetAt)
    if (!this.kit.HARNESS.has(use.harness) || HARNESS_TABLE[use.harness]?.clone === false) throw fail('CLONE_UNSUPPORTED', { permanent: true })
    return use
  }

  async runClone(input) {
    const { bot, cloneId, sessionName, cwd, resume, origin, addendumPrompt, initialPrompt } = input
    this.validate(input)
    const version = this.t.captureStopVersion(bot)
    this.check(bot, version)
    return this.lane(sessionName, async entry => {
      const row = this.state.rows.get(sessionName)
      if (resume) {
        if (!row || row.resumable === false) throw fail('CLONE_RESUME_UNAVAILABLE')
        if (row.gemini) await this.geminiTurn(bot, row, entry, { text: initialPrompt, addendumPrompt, version })
        else {
          const { state } = await this.status(row, { inLane: true })
          if (state === 'live') return { accepted: true, sessionName }
          // Aiterm cannot require an existing record on another machine: a plain launch without one would start a new conversation.
          if (row.terminalId && state === 'absent') {
            this.move(sessionName, 'RESUME_REFUSED', row)
            throw fail('CLONE_RESUME_UNAVAILABLE')
          }
          if (row.terminalId && state !== 'hibernated') throw unknown()
          await this.wake(bot, row, entry, { origin, version, addendumPrompt })
          await this.send(bot, row, entry, initialPrompt, [], version)
        }
        return { accepted: true, sessionName }
      }
      await this.memoryGate(origin, bot)
      const gemini = this.t.geminiWebSeats.owns(bot) && !await this.t.accountFallback(bot)
      const use = gemini ? bot : await this.choose(bot, null)
      const next = { botId: bot.id, cloneId, sessionName, cwd, harness: use.harness, model: use.model ?? null,
        reasoningEffort: use.reasoningEffort ?? null, gemini, phase: 'launching', resumable: true,
        ...(isRemoteBot(bot) ? { terminalId: bot.terminalId, projectRoot: bot.projectRoot } : {}) }
      if (gemini) {
        await this.geminiTurn(bot, next, entry, { text: initialPrompt, addendumPrompt, version, first: true })
        return { accepted: true, sessionName }
      }
      // A previous seat of this name (not resumable, or a lost row) is closed first.
      const left = row ? null : await this.observe(sessionName)
      if ((row || left.state !== 'absent' || left.seen?.exists) && await this.close(sessionName) !== 'absent') throw unknown()
      entry.pending++
      try {
        this.move(sessionName, 'LAUNCH', next, entry)
        try { await this.launch(bot, next, entry, { version, addendumPrompt }) }
        catch (error) {
          // An answer without that proof is settled by the terminal: closed or never there, or else the row stays as unknown.
          if (!refused(error) && (error.aitermResponseReturned !== true || await this.close(sessionName) !== 'absent')) throw unknown(error)
          if (next.terminalId) await this.t.remoteSeats.revoke(sessionName)
          this.move(sessionName, 'NO_SEAT', next)
          throw HELD.includes(error.code) || error.code?.startsWith('CLONE_') ? error : fail('CLONE_LAUNCH_FAILED', { cause: error })
        }
        try { await this.send(bot, next, entry, initialPrompt, [], version) }
        catch (error) {
          if (await this.close(sessionName) === 'absent') { this.move(sessionName, 'NO_SEAT', next); throw fail('CLONE_LAUNCH_FAILED', { cause: error }) }
          this.move(sessionName, 'SEAT_NOT_CLOSED', next)
          throw unknown(error)
        }
      } finally { entry.pending-- }
      this.move(sessionName, 'INPUT_ACCEPTED', next)
      return { accepted: true, sessionName }
    })
  }

  async launch(bot, row, entry, options) {
    const use = await this.choose(bot, row)
    try { await this.launchSeat(bot, use, row, entry, options) }
    catch (error) { throw fuelHold(use, error) }
  }

  async launchSeat(bot, use, row, entry, { version, addendumPrompt = null, resume = false }) {
    const t = this.t, { HARNESS, OPTIONAL_ACP, MACHINE_ONLY, claudeLaunch, launchWithMachine, isMachineHarness } = this.kit
    const harness = HARNESS.get(use.harness), only = MACHINE_ONLY.has(harness)
    const machine = only ? harness : OPTIONAL_ACP.get(harness) ?? (harness === 'codex-cli' ? 'codex-machine' : null)
    // Before anything is prepared: a fallback step's fuel, not the member's saved one.
    const fuel = await t.launchFuel(use)
    const set = t.launchSet(use, machine, { fuel })
    if (entry.abort.signal.aborted) entry.abort = new AbortController()
    entry.asleep = false
    const terminal = isRemoteBot(bot)
    if (!terminal) t.requireCli(use)
    const account = t.claudeAccountBot(use) ? await t.accounts.selection('claude', use.model) : null
    // The account this launch runs on: where its limit is recorded.
    row.slot = account?.slot ?? null
    if (this.state.rows.get(row.sessionName) === row) this.save()
    let options = {}
    if (!terminal) {
      const runtime = await t.captureLaunchRuntime()
      options = t.client.launchOptions ? await t.client.launchOptions(bot.project, runtime) : { env: await loadBotEnvironment(bot.project) }
    }
    const args = { harness, cwd: row.cwd, session_name: row.sessionName, trust_project: true,
      ...(use.model ? { model: use.model } : {}), ...(use.reasoningEffort ? { reasoning_effort: use.reasoningEffort } : {}),
      ...claudeLaunch(harness), ...set.args,
      ...(addendumPrompt ? { append_system_prompt: addendumPrompt } : {}),
      ...(resume && !terminal ? { require_existing_resume: true } : {}) }
    const saved = resume ? row.launched : null
    if (saved) { for (const key of RECIPE) delete args[key]; Object.assign(args, saved) }
    this.check(bot, version)
    if (terminal) {
      const launched = await this.launchOnTerminal(bot, row, entry, { args, harness, version, addendumPrompt, resume, saved, slot: account?.slot ?? null, fuelEnv: set.privateEnv })
      this.recordFuel(row, set)
      if (!resume) row.launched = Object.fromEntries(RECIPE.filter(key => Object.hasOwn(launched, key)).map(key => [key, launched[key]]))
      if (isMachineHarness(launched.harness)) await t.applySavedModes(use, row.sessionName, launched.harness)
      return
    }
    const counted = t.launchGate?.launched() ?? null
    let launched = args
    const call = plain => {
      this.check(bot, version)
      launched = plain
      return t.client.call('agent_launch', plain, { ...options, ...(account?.slot ? { claudeLogin: account.slot } : {}), ...(set.privateEnv ? { privateEnv: set.privateEnv } : {}),
        cloneEnv: { THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: row.cloneId, THROUGHLINE_PROJECT_PATH: bot.project } })
    }
    // A resume never falls back from the saved machine harness: another harness is another seat to Aiterm.
    try { await (only || saved && isMachineHarness(args.harness) ? call(args) : launchWithMachine(args, call)) }
    catch (error) {
      if (counted) t.launchGate.abandon?.(counted)
      throw error
    }
    this.recordFuel(row, set)
    if (!resume) row.launched = Object.fromEntries(RECIPE.filter(key => Object.hasOwn(launched, key)).map(key => [key, launched[key]]))
    if (isMachineHarness(launched.harness)) await t.applySavedModes(use, row.sessionName, launched.harness)
  }

  // What a later staleness check compares (fuelModel, keyRevision): the key that actually went out is known only now.
  recordFuel(row, set) {
    Object.assign(row, set.record())
    if (this.state.rows.get(row.sessionName) === row) this.save()
  }

  staleFuel(row) {
    return fuelled(row.harness) ? this.t.openCodeRecordStale({ harness: this.kit.HARNESS.get(row.harness), fuelModel: row.fuelModel ?? row.model, keyRevision: row.keyRevision }) : false
  }

  async hibernate(sessionName) {
    await this.t.client.call('pty_close', { session_id: sessionName, hibernate: true })
    await this.t.removeRetainedImages(sessionName)
  }

  // opencode-parity.md "Before each input": an idle clone never gets input on a switched-off or replaced key. Returns the state after it.
  async fuelBeforeSend(row, state) {
    const close = async () => {
      if (!await this.staleFuel(row)) return false
      await this.hibernate(row.sessionName).catch(cause => { throw fail('CLONE_STATUS_UNKNOWN', { cause }) })
      return true
    }
    try { await this.t.launchFuel(row) } catch (error) {
      if (error.code === 'OPENCODE_API_KEY_OFF') await close()
      throw fuelHold(row, error)
    }
    return await close() ? 'hibernated' : state
  }

  // remote-seat.md "one launch path": the main seat's terminal inputs (login, seat MCP, private env, route) under the clone's own name.
  async launchOnTerminal(bot, row, entry, { args, harness, version, addendumPrompt, resume, saved, slot, fuelEnv }) {
    const t = this.t, { MACHINE_ONLY, launchWithMachine, isMachineHarness } = this.kit
    const remote = await t.remoteSeats.prepare(bot, args, { shortTermMemory: '', context: {}, slot, harness, kind: 'clone',
      cloneId: row.cloneId, cloneCwd: row.cwd, addendumPrompt, deferRoute: true })
    // A resume names the servers of its first launch: Aiterm compares them.
    const sent = resume ? { userMcp: row.userMcp ?? [], userDirect: row.userDirect ?? [], codeMode: row.codeMode === true,
      terminalMcp: Object.fromEntries(Object.entries(row.terminalMcp ?? {}).map(([name, definition]) => [name, remote.terminalMcp[name] ?? definition])) }
      : { userMcp: remote.userMcp, userDirect: remote.userDirect, codeMode: hasGateway(remote.args.mcp_config), terminalMcp: remote.terminalMcp }
    let issued = false, launched
    try {
      const runtime = await t.captureLaunchRuntime()
      const options = t.client.launchOptions ? await t.client.launchOptions(bot.project, runtime) : { env: await loadBotEnvironment(bot.project) }
      this.check(bot, version)
      // Saved before the launch: a lost answer must still leave the lookups that reach the seat.
      Object.assign(row, { projectRoot: remote.projectRoot, route: remote.route ? 'remote' : null, terminalMcp: sent.terminalMcp, userMcp: sent.userMcp, userDirect: sent.userDirect, codeMode: sent.codeMode, launchId: null })
      entry.transcript = null
      this.save()
      if (!remote.route) t.remoteSeats.routes.remove(row.sessionName)
      remote.registerRoute?.()
      let prepared = { ...remote.args, ...(resume ? { mcp_config: await remote.configFor(sent.terminalMcp, sent.userMcp, { direct: sent.userDirect, codeMode: sent.codeMode }) } : {}) }
      const invoke = plain => {
        this.check(bot, version)
        launched = plain
        issued = true
        // The client sends the private env only with the launch options, as on the main seat's launch.
        return t.client.call('agent_launch', plain, { ...options, ...(remote.claudeLogin ? { claudeLogin: remote.claudeLogin } : {}), privateEnv: fuelEnv ? joinPrivateEnv(remote.privateEnv, fuelEnv) : remote.privateEnv })
      }
      const call = async plain => {
        try { return await invoke(plain) }
        catch (error) {
          const shorter = await remote.contextAfterRefusal?.(error)
          if (shorter) return invoke({ ...plain, append_system_prompt: shorter })
          if (remote.route || !KEY_RELOAD.has(error?.code)) throw error
          return invoke({ ...plain, terminal: await remote.reloadKey() })
        }
      }
      const launch = await (saved && isMachineHarness(prepared.harness) || MACHINE_ONLY.has(harness) ? call(prepared) : launchWithMachine(prepared, call))
      const launchId = launch?.structuredContent?.launch_id
      row.launchId = typeof launchId === 'string' ? launchId : null
      this.save()
      await remote.activate?.()
      return launched
    } catch (error) {
      // A credential of a launch that was never issued, or was refused, is revoked; a seat possibly running keeps its own.
      if (!issued || refused(error)) await remote.revoke()
      throw error
    }
  }

  // Resume of a hibernated row. A definitive refusal marks it not resumable; anything else leaves it hibernated.
  async wake(bot, row, entry, { origin, version, addendumPrompt = null }) {
    await this.memoryGate(origin, bot)
    entry.pending++
    try { await this.launch(bot, row, entry, { version, addendumPrompt, resume: true }) }
    catch (error) {
      // UNAVAILABLE also means "arguments differ": for a row from before `launched`, that cannot be told apart, so it is kept.
      if (error.aitermResponseReturned === true && RESUME_GONE.test(text(error)) && (row.launched || error.code !== 'AGENT_RESUME_UNAVAILABLE')) {
        this.move(row.sessionName, 'RESUME_REFUSED', row)
        throw fail('CLONE_RESUME_UNAVAILABLE', { cause: error })
      }
      if (HELD.includes(error.code)) throw error
      // An answer without proof means no start only when the terminal still shows the seat hibernated.
      const notStarted = refused(error) || error.aitermResponseReturned === true && (await this.observe(row.sessionName)).state === 'hibernated'
      throw notStarted ? fail('CLONE_LAUNCH_FAILED', { cause: error }) : unknown(error)
    } finally { entry.pending-- }
  }

  // Types one input. A new turn is followed in the background; a steer joins the running one.
  async send(bot, row, entry, message, images, version) {
    const t = this.t, native = this.kit.operationLease(t.client)
    let followed = false
    try {
      this.check(bot, version)
      if (entry.abort.signal.aborted) entry.abort = new AbortController()
      const result = await t.sendToWokenSession(bot, row.sessionName, message, images, () => this.check(bot, version), native.client)
      const receipt = result.structuredContent ?? {}
      // Input typed into a running turn voids its shared-provider quota evidence, as on a main seat.
      if (receipt.mode === 'agent_steer' && entry.quota) entry.quota.quotaInputOverlap = true
      if ((receipt.mode === 'agent_steer' && entry.run) || !receipt.wait_process) return { steered: receipt.mode === 'agent_steer', done: entry.run ?? Promise.resolve(), unfollowed: true }
      // A new turn: the seat was idle, so it has read what was typed into it before.
      if (receipt.mode !== 'agent_steer') await t.removeRetainedImages(row.sessionName).catch(() => {}) // the input is typed: cleanup must not fail it
      const turnId = receipt.input_id ?? randomUUID(), signal = entry.abort.signal
      this.turnEvent(entry, 'TURN_STARTED')
      const words = this.followWords(row, receipt, turnId, native.client)
      // The part of a delivery job that binds a shared-provider quota to this seat's turn.
      const quota = entry.quota = { clone: true, bot: { ...bot, harness: row.harness, model: row.model }, nativeSession: row.sessionName, native }
      const done = (async () => {
        try {
          // The last read of the words ends before the turn is reported: words after the answer are dropped by seat-clones.
          const completion = await t.waitUntilDone(receipt, signal, row.sessionName, quota, native.client)
            .finally(async () => { await words?.stop(); await this.forwardTranscript(row) })
          const answer = await t.readTurnAnswer({ session: row.sessionName, receipt }, completion, native.client)
          this.emit(row, turnId, 'completed', answer || null)
        } catch (error) {
          // Before the report: the input and the next clone that follow it already see the limit.
          await this.recordLimit(bot, row, entry, error)
          // opencode-seat.md: a refused key closes the process, so the next input takes the key saved by then.
          if (fuelled(row.harness) && openCodeFailureRow(row.fuelModel ?? row.model, error.failureReason)?.code === 'OPENCODE_API_KEY_PROBLEM') {
            row.keyRevision = null
            this.save()
          }
          this.emit(row, turnId, signal.aborted ? 'stopped' : 'failed', null)
          throw error
        } finally {
          native.release()
          if (entry.run === done) { entry.run = null; this.turnEvent(entry, 'TURN_ENDED'); entry.idleSince = this.clock() }
        }
      })()
      followed = true
      entry.run = done
      done.catch(error => process.stderr.write(`BellTeam clone: turn failed: ${row.sessionName}: ${error.message}\n`))
      t.trackCompletion(done.catch(() => {}))
      return { steered: false, done }
    } finally {
      if (!followed) native.release()
    }
  }

  // A limit holds this clone until the reset read from it (one hour when none) and is recorded on its account.
  async recordLimit(bot, row, entry, error) {
    const hour = () => this.clock() + 60 * 60_000
    if (/AITERM_TURN_RATE_LIMITED/u.test(text(error))) entry.limitUntil = hour()
    const limit = await this.t.recordCloneLimit(bot, row, error).catch(failure => {
      process.stderr.write(`BellTeam clone: limit not recorded: ${row.sessionName}: ${failure.message}\n`)
      return null
    })
    if (limit) entry.limitUntil = limit.resetAt ? Date.parse(limit.resetAt) : hour()
  }

  // SC2b: one port.run per turn; the port keeps the chat record under cwd.
  async geminiTurn(bot, row, entry, { text: message, addendumPrompt = null, images = [], files = [], version, first = false }) {
    const seats = this.t.geminiWebSeats
    if (entry.run) throw fail('GEMINI_WEB_CLONE_BUSY', { status: 409 })
    this.check(bot, version)
    try {
      seats.assertBrowserInput()
      seats.gate(bot)
    } catch (error) { throw first ? fail('CLONE_LAUNCH_HELD_SEAT', { cause: error }) : error }
    const limited = seats.limits?.current(bot)
    if (limited) throw this.kit.rateLimitWait(undefined, limited.resetAt)
    const turnId = randomUUID(), abort = entry.abort = new AbortController()
    let sent
    const accepted = new Promise(resolve => { sent = resolve })
    if (first) this.move(row.sessionName, 'LAUNCH', row, entry)
    const settled = seats.port.run({ mode: 'clone', botId: bot.id, sessionName: row.sessionName, cwd: row.cwd, text: message, images, files,
      ...(addendumPrompt ? { addendumPrompt } : {}), ...(row.model ? { model: row.model } : {}), ...(row.reasoningEffort ? { reasoningEffort: row.reasoningEffort } : {}),
      signal: abort.signal, emit: event => { if (event?.kind === 'sent') sent() } }).then(result => ({ result }), error => ({ error }))
    const done = settled.then(async ({ result, error }) => {
      if (entry.run === done) { entry.run = null; this.turnEvent(entry, 'TURN_ENDED') }
      if (error?.code === 'GEMINI_WEB_RATE_LIMITED') await seats.limits?.record(bot, error)
      this.emit(row, turnId, error ? (abort.signal.aborted ? 'stopped' : 'failed') : 'completed', result?.text || null)
      if (error) throw error
    })
    entry.run = done
    this.turnEvent(entry, 'TURN_STARTED')
    done.catch(() => {})
    this.t.trackCompletion(done.catch(() => {}))
    const early = await Promise.race([accepted.then(() => null), settled])
    if (early?.error) {
      await done.catch(() => {})
      if (first) this.move(row.sessionName, 'NO_SEAT', row)
      if (early.error.code === 'GEMINI_WEB_AUTH_REQUIRED') throw fail('CLONE_LAUNCH_HELD_SEAT', { cause: early.error })
      if (early.error.code === 'GEMINI_WEB_RATE_LIMITED') throw this.kit.rateLimitWait(undefined, early.error.resetAt ?? null)
      // The port has no chat record to continue (SC2b): absent, so seat-clones relaunches with its addendum.
      if (early.error.code === 'GEMINI_WEB_CLONE_GONE') { this.move(row.sessionName, 'RESUME_REFUSED', row); throw fail('CLONE_GONE', { cause: early.error }) }
      throw first ? fail('CLONE_LAUNCH_FAILED', { cause: early.error }) : early.error
    }
    this.move(row.sessionName, 'INPUT_ACCEPTED', row)
    return { steered: false, done }
  }

  // Wake if needed, then type. Used by sendClone and by conversation deliveries.
  async input(bot, sessionName, message, { images = [], files = [], origin = 'delivery', version }) {
    return this.lane(sessionName, async entry => {
      const row = this.state.rows.get(sessionName)
      if (!row) throw fail((await this.observe(sessionName)).state === 'absent' ? 'CLONE_GONE' : 'CLONE_STATUS_UNKNOWN')
      if (entry.limitUntil > this.clock()) throw this.kit.rateLimitWait(undefined, new Date(entry.limitUntil).toISOString())
      if (row.gemini) return this.geminiTurn(bot, row, entry, { text: message, images, files, version })
      let { state, seen } = await this.status(row, { inLane: true })
      if (state === 'absent') throw fail('CLONE_GONE')
      if (state === 'unknown') throw fail('CLONE_STATUS_UNKNOWN')
      // A turn under way takes the words on the fuel it already runs on.
      if (state === 'live' && fuelled(row.harness) && !openCodeTurnUnderWay(seen)) state = await this.fuelBeforeSend(row, state)
      if (state === 'hibernated') {
        try { await this.wake(bot, row, entry, { origin, version }) }
        catch (error) { throw error.code === 'CLONE_RESUME_UNAVAILABLE' ? fail('CLONE_GONE', { cause: error }) : error }
      }
      entry.pending++
      try { return await this.send(bot, row, entry, message, images, version) } finally { entry.pending-- }
    })
  }

  async sendClone(sessionName, message, { origin = 'delivery' } = {}) {
    const row = this.state.rows.get(sessionName)
    const bot = row && this.t.resolveBot?.(row.botId)
    if (!bot) throw fail('CLONE_GONE')
    await this.input(bot, sessionName, message, { origin, version: this.t.captureStopVersion(bot) })
    return { accepted: true }
  }

  async notify(bot, message, { clone, queue = {}, images = [], files = [], onStatus = null, conversationDelivery = null, admissionCheck = null, membersLease = null }) {
    const admission = this.t.conversationAdmission
    let finish = () => {}
    if (conversationDelivery) {
      if (!admission || onStatus) throw fail('CONVERSATION_NOT_ACCEPTED', { status: 503 })
      admission.claimNative(conversationDelivery, { deliveryId: queue.groupId, target: bot.id, kind: 'notify' })
      ;({ onStatus = null } = admission.callbacks(conversationDelivery))
      finish = () => admission.finish(conversationDelivery)
    }
    let turn
    const imageFiles = []
    try {
      const version = this.t.captureStopVersion(bot)
      admissionCheck?.()
      if (membersLease) this.t.membersAdmission.assertLease(membersLease)
      this.check(bot, version)
      // A gemini-web port runs as a uid that cannot read our 0600 copies: images with bytes and files go in memory.
      const gemini = this.state.rows.get(clone.sessionName)?.gemini
      const inline = gemini ? images.filter(image => typeof image.data === 'string') : []
      const attached = gemini ? portFiles(files) : []
      imageFiles.push(...await this.t.imageFiles(images.filter(image => !inline.includes(image)), gemini ? [] : files))
      turn = await this.input(bot, clone.sessionName, gemini ? sendText(message, attached.map(attachment => ({ attachment })), { paths: false }) : message, { version, files: attached,
        images: gemini ? [...inline.map(image => ({ data: image.data, mime: image.mime || 'image/png' })), ...imageFiles.map(file => file.path)] : imageFiles })
      await onStatus?.('running')
    } catch (error) {
      await this.t.removeTemporaryImages(imageFiles)
      finish()
      throw error
    }
    const background = (turn.steered ? Promise.resolve(onStatus?.('delivered', null, null, { steered: true }))
      : turn.done.then(() => onStatus?.('delivered'), error => onStatus?.('failed', { code: 'BOT_DELIVERY_FAILED', delivery_error: { code: 'BOT_DELIVERY_FAILED' }, reason: error?.code })))
      .catch(error => process.stderr.write(`BellTeam clone: status failed: ${error.message}\n`))
      .finally(() => turn.unfollowed ? this.keepFiles(clone.sessionName, imageFiles) : this.t.removeTemporaryImages(imageFiles))
    this.t.trackCompletion(background)
    if (conversationDelivery) { admission.trackCompletion(conversationDelivery, background); background.then(finish, finish) }
    return { delivery: turn.steered ? 'steered' : 'running' }
  }

  // 'absent' or 'unknown'; "no such seat" counts as closed.
  async close(sessionName) {
    try { await this.t.client.call('pty_close', { session_id: sessionName }) } catch (error) {
      if (!NO_SEAT.test(text(error))) return 'unknown'
    }
    return 'absent'
  }

  async stopClone({ sessionName }, { force = false } = {}) {
    const entry = this.entry(sessionName)
    if (!force && (entry.run || entry.pending)) return { result: 'busy' }
    // Cancels an in-flight launch or followed turn before queueing behind it.
    entry.abort.abort()
    return this.lane(sessionName, async () => {
      const row = this.state.rows.get(sessionName)
      if (!force && row && !row.gemini && (await this.status(row, { inLane: true })).turn === 'working') return { result: 'busy' }
      if (row?.gemini) {
        try { await this.t.geminiWebSeats.port.stop({ sessionName, botId: row.botId, cwd: row.cwd }) } catch { return { result: 'unknown' } }
      } else {
        await this.forwardTranscript(row)
        if (await this.close(sessionName) !== 'absent') return { result: 'unknown' }
      }
      this.move(sessionName, 'STOPPED', row)
      return { result: 'absent' }
    })
  }

  rowsOf(bots) {
    const ids = new Set(bots.map(bot => bot.id))
    return [...this.state.rows.values()].filter(row => ids.has(row.botId))
  }

  // Bot stop, global stop and removal: close this registry's seats. Returns the Bot ids with an unanswered close.
  async closeBots(bots) {
    const failed = await Promise.all(this.rowsOf(bots).map(row => this.stopClone(row, { force: true })
      .then(({ result }) => result === 'absent' ? null : row.botId, () => row.botId)))
    return [...new Set(failed.filter(Boolean))]
  }

  // Body or browser update stop: browser clone runs are aborted and awaited; their chat records stay.
  async stopForUpdate(bots, ms = 5_000) {
    const runs = this.rowsOf(bots).filter(row => row.gemini).map(row => this.state.live.get(row.sessionName)).filter(entry => entry?.run)
    for (const entry of runs) entry.abort.abort()
    let timer
    try { await Promise.race([Promise.allSettled(runs.map(entry => entry.run)), new Promise(resolve => { timer = setTimeout(resolve, ms) })]) } finally { clearTimeout(timer) }
  }

  // The switch or key changed (openCodeCreditChanged): only stale rows are due; a busy one finishes and the next sweep closes it.
  async closeStale() {
    const bots = new Map([...this.state.rows.values()].map(row => [row.botId, this.t.resolveBot?.(row.botId)]))
    await this.closeIdle({ bots, idleMs: Infinity })
  }

  // The idle sweep (idle-sessions.mjs): the main seats' quiet rule, and hibernate only (a clone has nothing to restore context from).
  async closeIdle({ bots, idleMs = IDLE_CLOSE_MS, pendingDecisions = async () => 0 }) {
    for (const row of [...this.state.rows.values()]) {
      const entry = this.entry(row.sessionName)
      if (row.gemini || row.phase !== 'open' || entry.run || entry.pending) continue
      // A stale key does not wait for the idle time; a row already seen asleep holds no process.
      if (this.clock() - entry.idleSince < idleMs && (entry.asleep || !await this.staleFuel(row))) continue
      await this.lane(row.sessionName, async () => {
        const { state, seen } = await this.observe(row.sessionName)
        const bot = bots.get(row.botId)
        entry.asleep = state === 'hibernated'
        if (state !== 'live' || entry.run || !bot || !quietSession(seen) || await pendingDecisions(bot) !== 0) return
        await this.hibernate(row.sessionName)
        entry.asleep = true
      }).catch(error => process.stderr.write(`BellTeam clone: hibernate refused: ${row.sessionName}: ${error.message}\n`))
    }
  }
}
