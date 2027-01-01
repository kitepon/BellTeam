// Botのハーネスが自分から始めたターンの最後の回答を、Throughlineの記録から拾ってオーナーの会話画面へ出す（オーナー裁定 2026-10-01）。
// Claude Code・Grok・Cursorは、裏で動かした作業が終わると、BellTeamを通らずに次のターンを始める。
// BellTeamは配送したターンしか見ていないので、そのターンの報告がオーナーへ届かなかった（2026-10-01 ラプンツェル）。
// Throughlineはどう始まったターンもStop hookで記録し、turn_startで始まり方を返す（0.10.22、--wire v2）。
// BellTeamが配送したターン（prompt）は配送の側で画面に出しているので、ここでは自分から始まったターン（self）を出す。
// Aitermが子の結果を親の席へ渡して始めたターンも、記録ではpromptになる。BellTeamは配送していないので、selfと同じく出す
// （2026-10-13、リリーバイスの席で、子の結果で始まったターンの回答がオーナーの画面に出なかった）。
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkObserverProjects, observerCheckRequests, validateObserverCheckResult, runObserver } from './observer-check.mjs'
import { readSelfTurnsState } from './conversation/restore.mjs'
import { observerProjectScope, observerScopedRequests } from './conversation/observer.mjs'
import { captureRuntime } from './runtime-selection.mjs'
import { createThroughlineRunner } from './throughline-runner.mjs'
import { step } from './conversation/step.mjs'
import followMachine from './self-turns-follow.machine.json' with { type: 'json' }

// 公開checkと読み残しを確認する一巡の終了後から次巡までの間隔。
const INTERVAL_MS = 5000
// thread_switched（/clearなど）で読み終えた分がまた届くので、Botごとに最近の鍵を覚えて重複を落とす。
const SEEN_LIMIT = 500
const READ_CONCURRENCY = 4

async function eachLimited(items, limit, run) {
  const queue = [...items]
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => { for (let item; (item = queue.shift()) !== undefined;) await run(item) }))
}
// Aitermが子の結果を渡す文の頭は、Aitermが約束した入口 exports['./child-result'] の CHILD_RESULT_PREFACE だけから読む
// （Aiterm docs/architecture/bellteam-boundary.md「公開の入口」0.70.58、bd05c。図: conversation/flow.md）。
// 配送したターンの途中に子の結果が差し込まれた時は、頭が配送した文になるので当たらない。
export async function readChildResultPreface({ capture = captureRuntime } = {}) {
  try {
    const root = (await capture()).components['runtime-aiterm-mcp'].root
    const entry = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).exports?.['./child-result']
    if (typeof entry !== 'string' || !entry.startsWith('./')) throw new Error('no entry')
    const { CHILD_RESULT_PREFACE } = await import(pathToFileURL(join(root, entry)).href)
    if (typeof CHILD_RESULT_PREFACE !== 'string' || !CHILD_RESULT_PREFACE) throw new Error('no preface')
    return CHILD_RESULT_PREFACE
  } catch {
    throw Object.assign(new Error('AITERM_CHILD_RESULT_UNAVAILABLE'), { code: 'AITERM_CHILD_RESULT_UNAVAILABLE' })
  }
}

// 追ったターンの終わり（Aitermの待ちが返った時刻）と、Throughlineの記録の終わりを、同じターンとみなす幅。
const SAME_TURN_MS = 60_000

// 合間の言葉として先に画面へ出した文が、回答の頭に順番どおり全部並んでいる時だけ、その分を外す。
// Throughlineはターンの文を全部つなげて返すので、外さないと同じ文が2回出る（2026-10-14、Codexの席）。
// 1つでも合わない時、別のターンの分の時、外すと何も残らない時は、回答をそのまま出す。
function withoutShownWords(text, shown, completedAt) {
  if (!shown?.words.length) return text
  if (shown.endedAt !== null && Math.abs(completedAt - shown.endedAt) > SAME_TURN_MS) return text
  let rest = text
  for (const word of shown.words) {
    if (!rest.startsWith(word)) return text
    rest = rest.slice(word.length).trimStart()
  }
  return rest || text
}

// A failure crosses only as a code-like token; free text and paths stay in the stderr message.
const reasonOf = (error, fallback) => {
  const candidate = error?.code ?? String(error?.message ?? '').split(':')[0]
  return /^[A-Z][A-Z0-9_]{0,99}$/u.test(candidate) ? candidate : fallback
}


// One JSON line per resync, appended to path. A write failure must never reach the observer loop.
export function resyncLogAppender(path) {
  return info => { void mkdir(dirname(path), { recursive: true }).then(() => appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), ...info })}\n`)).catch(() => {}) }
}

export class SelfTurns {
  constructor({ bots, statePath, appendAnswer, afterTurn = () => {}, shown = () => null, consumeShown = null, observer = null, read = readObserverTurns, check = checkObserverProjects, report = message => process.stderr.write(`${message}\n`), log = info => process.stderr.write(`BellTeam self turns: resync ${JSON.stringify(info)}\n`), groupId = randomUUID, intervalMs = INTERVAL_MS, childResultPreface = readChildResultPreface }) {
    this.bots = bots
    this.statePath = statePath
    this.appendAnswer = appendAnswer
    this.afterTurn = afterTurn
    this.shown = shown
    this.consumeShown = consumeShown
    this.observer = observer
    this.read = read
    this.check = check
    this.report = report
    this.log = log // per-resync line; never BugHub (report files a diagnostic)
    this.groupId = groupId
    this.intervalMs = intervalMs
    this.childResultPreface = childResultPreface
    this.prefaceRead = null // per poll; a missing entry recovers when a later poll finds it
    this.state = {}
    this.pending = new Set()
    this.saving = Promise.resolve()
    this.failures = new Map() // key -> last reported reason: report once per reason change, not every retry
    this.timer = null
    this.running = null
    this.controller = null
    this.stopped = false
  }

  async initialize() {
    try {
      this.state = JSON.parse(await readFile(this.statePath, 'utf8')).bots ?? {}
    } catch (error) {
      if (error.code !== 'ENOENT') this.fail('state', reasonOf(error, 'SELF_TURNS_STATE_UNREADABLE'), `BellTeam self turns: 読んだ位置を読めませんでした（${error.message}）`)
      this.state = {}
    }
    return this
  }

  start() {
    if (this.timer) return
    this.stopped = false
    const tick = async () => {
      await this.poll().then(() => this.failures.delete('poll'),
        error => this.fail('poll', reasonOf(error, 'OBSERVER_POLL_FAILED'), 'BellTeam self turns: OBSERVER_POLL_FAILED'))
      if (!this.stopped) this.timer = setTimeout(tick, this.intervalMs)
    }
    this.timer = setTimeout(tick, 0)
  }

  async restore() { this.state = await readSelfTurnsState(this.statePath); return this }

  async stop() {
    this.stopped = true
    clearTimeout(this.timer)
    this.timer = null
    this.controller?.abort()
    await this.running
  }

  poll() {
    if (this.stopped) return Promise.resolve()
    if (this.running) return this.running
    this.controller = new AbortController()
    const running = this.pollBots(this.controller.signal).finally(() => {
      this.running = null
      this.controller = null
    })
    this.running = running
    return running
  }

  fail(key, reason, message) {
    if (this.failures.get(key) === reason) return
    this.failures.set(key, reason)
    this.report(message, { reason, ...(/^(?:check|poll|state|child-result|bot-[a-z0-9_-]{1,64})$/u.test(key) ? { target: key } : {}) })
  }

  stateFor(bot) {
    const current = this.state[bot.id]
    if (current && (current.project === undefined || observerProjectScope(current.project) === observerProjectScope(bot.project))) return current
    return this.state[bot.id] = { project: bot.project, cursor: null, seen: [], lastCompletedAt: null, checkToken: null }
  }

  assertCurrent(bot, signal) {
    signal?.throwIfAborted()
    if (this.observer ? !this.bots.has(bot.id) : this.bots.get(bot.id)?.project !== bot.project) throw new Error('OBSERVER_PROJECT_CHANGED')
  }

  async pollBots(signal) {
    this.prefaceRead = null
    const bots = this.observer ? await this.observer.snapshot() : [...this.bots.values()].map(({ id, project }) => ({ id, project }))
    const pending = new Set(this.pending)
    await eachLimited(bots.filter(bot => pending.has(bot.id)), READ_CONCURRENCY, bot => signal.aborted ? undefined : this.consume(bot, undefined, signal))
    if (signal.aborted) return
    const remaining = bots.filter(bot => !pending.has(bot.id))
    const requests = this.observer ? observerScopedRequests(remaining.map(bot => ({ id: bot.id, scope: bot.project,
      projectBytes: bot.projectBytes, after: this.stateFor(bot).checkToken ?? null })))
      : observerCheckRequests(remaining.map(bot => ({ id: bot.id, projectPath: bot.project, after: this.stateFor(bot).checkToken ?? null })))
    for (const request of requests) {
      if (signal.aborted) return
      let results
      try {
        const result = await (this.observer ? this.observer.check(request) : this.check(request, { signal }))
        signal.throwIfAborted()
        results = validateObserverCheckResult(result, request)
        this.failures.delete('check')
      } catch (error) {
        for (const item of request.projects) this.moveFollow(item.id, 'CHECK_FAILED')
        if (reasonOf(error) === 'BOT_NOT_FOUND') this.log({ action: 'bot-gone', check: true })
        else if (reasonOf(error) === 'OBSERVER_PROJECT_CHANGED') this.log({ action: 'project-changed', check: true })
        else if (!signal.aborted) this.fail('check', reasonOf(error, 'THROUGHLINE_OBSERVER_CHECK_FAILED'), 'BellTeam self turns: THROUGHLINE_OBSERVER_CHECK_FAILED')
        continue
      }
      // F34: each changed Bot is one Throughline read (~165 ms); a few run together, so 10 Bots ending at once are not read one after another.
      const changed = []
      for (const [index, result] of results.entries()) {
        if (result.status === 'unchanged') continue
        changed.push([bots.find(bot => bot.id === request.projects[index].id), result.status === 'changed' ? result.token : result.status === 'resync_required' ? null : undefined])
      }
      await eachLimited(changed, READ_CONCURRENCY, ([bot, token]) => signal.aborted ? undefined : this.consume(bot, token, signal))
      if (signal.aborted) return
    }
  }

  // `pending` holds the Bots in that state; any other Bot is settled. What follows what: self-turns-follow.machine.json.
  moveFollow(botId, event) {
    if (step(followMachine, this.pending.has(botId) ? 'pending' : 'settled', event) === 'pending') this.pending.add(botId)
    else this.pending.delete(botId)
  }

  async consume(bot, token, signal) {
    const current = this.stateFor(bot)
    const cursor = current.cursor, checkToken = current.checkToken, project = current.project
    this.moveFollow(bot.id, 'READ_STARTED')
    try {
      this.assertCurrent(bot, signal)
      const complete = await this.follow(bot, signal)
      this.assertCurrent(bot, signal)
      if (complete) {
        current.project = bot.project
        if (token !== undefined) current.checkToken = token
      }
      await this.save(signal)
      if (complete) { this.moveFollow(bot.id, 'READ_COMPLETE'); this.failures.delete(bot.id) }
    } catch (error) {
      current.cursor = cursor
      current.checkToken = checkToken
      current.project = project
      // BugHub 9d0288c9: the Bot left the set or changed project mid-read. The cursor is rolled back and `seen` dedups, so while the Bot
      // stays in the set the next poll reads the same turns again: nothing is lost, so it is a log line, not a diagnostic.
      if (reasonOf(error) === 'BOT_NOT_FOUND') this.log({ botId: bot.id, action: 'bot-gone' }) // removed from members mid-poll (BugHub 9d0288c9)
      else if (reasonOf(error) === 'OBSERVER_PROJECT_CHANGED') {
        if (!this.bots.has(bot.id)) this.moveFollow(bot.id, 'BOT_GONE')
        this.log({ botId: bot.id, action: 'project-changed' })
      } else if (!signal.aborted) this.fail(bot.id, reasonOf(error, 'OBSERVER_CONSUME_FAILED'), `BellTeam self turns: ${bot.id} OBSERVER_CONSUME_FAILED`)
    }
  }

  async follow(bot, signal) {
    const current = this.stateFor(bot)
    // 初めて見るBotは今の位置から始め、過去のターンを画面へ流し込まない。
    if (!current?.cursor) return this.reset(bot, signal)
    let throughCursor = null
    let pageToken = null
    do {
      this.assertCurrent(bot, signal)
      const result = await this.readForBot(bot, { afterCursor: current.cursor, throughCursor, pageToken }, signal)
      this.assertCurrent(bot, signal)
      if (result.status === 'resync_required') {
        // Legacy state has no project association; let the public cursor check it before binding.
        if (current.project === undefined) return this.reset(bot, signal)
        return this.resync(bot, current, signal, result.reason)
      }
      if (result.status === 'projection_pending' || result.status === 'ambiguous_parent') {
        this.moveFollow(bot.id, 'READ_DEFERRED')
        return false
      }
      if (result.status === 'error') throw new Error(result.code ?? 'THROUGHLINE_OBSERVER_READ_FAILED')
      requireReadPage(result)
      if (throughCursor && result.throughCursor !== throughCursor) throw new Error('THROUGHLINE_OBSERVER_READ_INVALID')
      for (const turn of result.turns) await this.accept(bot, current, turn, signal)
      throughCursor = result.throughCursor ?? throughCursor
      pageToken = result.page?.complete === false ? result.page.nextToken : null
    } while (pageToken)
    if (throughCursor) current.cursor = throughCursor
    return true
  }

  async accept(bot, current, turn, signal) {
    this.assertCurrent(bot, signal)
    const key = turn.source_sha256
    if (!key || current.seen.includes(key)) return
    const startedAt = current.lastCompletedAt
    const completedAt = Number.isFinite(turn.completed_at) ? turn.completed_at : Date.now()
    const whole = typeof turn.assistant === 'string' ? turn.assistant.trim() : ''
    if (whole && await this.startedOutsideDelivery(turn)) {
      const shown = await this.shown(bot.id)
      // a471-chat-from-stream: a machine seat's words are drawn from its stream, so this answer row is not written (the shown words are still consumed).
      const stream = shown?.stream === true
      const text = stream ? whole : withoutShownWords(whole, shown, completedAt)
      if (!stream) await this.appendAnswer(bot.id, this.groupId(), text)
      if ((stream || text !== whole) && !this.consumeShown) shown.words.length = 0
      current.seen = [...current.seen, key].slice(-SEEN_LIMIT)
      current.lastCompletedAt = Math.max(current.lastCompletedAt ?? 0, completedAt)
      this.afterTurn({ botId: bot.id, context: 'self',
        startedAt: new Date(startedAt ?? completedAt).toISOString(),
        endedAt: new Date(Math.max(completedAt, Date.now())).toISOString() })
      if ((stream || text !== whole) && this.consumeShown) await this.consumeShown(bot.id, shown)
    } else {
      current.seen = [...current.seen, key].slice(-SEEN_LIMIT)
      current.lastCompletedAt = Math.max(current.lastCompletedAt ?? 0, completedAt)
    }
  }

  // selfのターンと、Aitermの子の結果で始まったpromptのターンは、BellTeamが配送していない。
  async startedOutsideDelivery(turn) {
    if (turn.turn_start === 'self') return true
    if (turn.turn_start !== 'prompt' || typeof turn.user !== 'string') return false
    this.prefaceRead ??= this.childResultPreface().then(preface => { this.failures.delete('child-result'); return preface },
      error => { this.fail('child-result', reasonOf(error, 'AITERM_CHILD_RESULT_UNAVAILABLE'), 'BellTeam self turns: AITERM_CHILD_RESULT_UNAVAILABLE'); return null })
    const preface = await this.prefaceRead
    return preface !== null && turn.user.trimStart().startsWith(preface)
  }

  // 位置が無効になっても、その間に終わったターンは落とさない。最後に見たターンの完了時刻より後に終わった分を、Throughlineへ
// since読み（--since-completed-at、全会話・古い順）で頼み、ページごとに最後のターンの時刻から続けて、古い順に受け取る。
// 読み直しのたびに捨てていたので、その席が自分から始めたターンの回答が画面へ出なかった（2026-10-05、トロニーの席で2回）。
// 1行のログ（stderr）に残し、BugHubへ出すのは、窓から落ちた恐れ（historyTruncated）とページの穴の時だけ。きれいに戻った時はログだけ。
async resync(bot, current, signal, reason) {
    const info = { botId: bot.id, project: current.project, reason: reason ?? null, oldCursor: current.cursor, lastCompletedAt: current.lastCompletedAt, accepted: 0, skipped: 0 }
    // どこまで見たか分からない時は、初めて見るBotと同じく今の位置から始める（過去のターンを流し込まない。取りこぼしではない）。
    if (!Number.isFinite(current.lastCompletedAt)) {
      this.log({ ...info, action: 'reset' })
      return this.reset(bot, signal)
    }
    let from = current.lastCompletedAt, truncated = false, through = null
    for (;;) {
      this.assertCurrent(bot, signal)
      const result = await this.readForBot(bot, { sinceCompletedAt: from }, signal)
      this.assertCurrent(bot, signal)
      if (result.status === 'error') throw new Error(result.code ?? 'THROUGHLINE_OBSERVER_READ_FAILED')
      if (result.status === 'projection_pending' || result.status === 'ambiguous_parent') {
        this.moveFollow(bot.id, 'READ_DEFERRED')
        return false
      }
      requireReadPage(result, 'since')
      truncated ||= result.historyTruncated === true
      for (const turn of result.turns) {
        if (turn.source_sha256 && !current.seen.includes(turn.source_sha256)) info.accepted++; else info.skipped++
        await this.accept(bot, current, turn, signal)
      }
      if (result.page?.complete === false) {
        const last = result.turns.at(-1)?.completed_at
        // 時刻が進まない次ページは、同じ頁を読み続けるだけで、取りこぼしを見逃す。
        if (!Number.isFinite(last) || last <= from) throw new Error('THROUGHLINE_OBSERVER_READ_INVALID')
        from = last
        continue
      }
      through = result.throughCursor
      break
    }
    current.cursor = through
    this.log({ ...info, action: 'since', historyTruncated: truncated })
    if (truncated) this.fail(bot.id, 'OBSERVER_RESYNC_REQUIRED', `BellTeam self turns: ${bot.id} の読み直しで、古いターンが記録の窓から落ちた恐れがあります`)
    return true
  }

  async reset(bot, signal) {
    this.assertCurrent(bot, signal)
    const result = await this.readForBot(bot, {}, signal)
    this.assertCurrent(bot, signal)
    if (result.status === 'error') throw new Error(result.code ?? 'THROUGHLINE_OBSERVER_READ_FAILED')
    if (result.status === 'projection_pending' || result.status === 'ambiguous_parent') return false
    if (result.status === 'resync_required') throw new Error('THROUGHLINE_OBSERVER_READ_INVALID')
    requireReadPage(result)
    const turns = result.turns
    Object.assign(this.stateFor(bot), {
      cursor: result.throughCursor ?? null,
      seen: turns.map(turn => turn.source_sha256).filter(Boolean).slice(-SEEN_LIMIT),
      lastCompletedAt: Math.max(0, ...turns.map(turn => turn.completed_at).filter(Number.isFinite)) || null,
    })
    return true
  }

  readForBot(bot, request, signal) {
    return this.observer ? this.observer.read({ botId: bot.id, scope: bot.project, ...request })
      : this.read({ project: bot.project, ...request }, { signal })
  }

  // One write at a time: concurrent consumes share the temporary file name and the whole-state snapshot.
  save(signal) {
    const run = this.saving.then(() => this.write(signal))
    this.saving = run.catch(() => {})
    return run
  }

  async write(signal) {
    const body = `${JSON.stringify({ schema: 'bellteam.self-turns.v1', bots: this.state })}\n`
    // F34: a read that changed nothing does not rewrite the file. A failed write leaves `written` as it was, so the next save retries.
    if (body === this.written) return
    await mkdir(dirname(this.statePath), { recursive: true })
    const temporary = `${this.statePath}.${process.pid}.tmp`
    try {
      await writeFile(temporary, body, { mode: 0o600 })
      signal?.throwIfAborted()
      await rename(temporary, this.statePath)
      this.written = body
    } finally { await rm(temporary, { force: true }) }
  }
}

function requireReadPage(result, status = null) {
  const since = result?.status === 'since', open = result?.page?.complete === false
  if (!(status ? result?.status === status : ['snapshot', 'delta', 'thread_switched', 'host_switched'].includes(result?.status))
    || !Array.isArray(result.turns) || !(since && open) && (typeof result.throughCursor !== 'string' || !result.throughCursor)
    || open && !since && (typeof result.page.nextToken !== 'string' || !result.page.nextToken))
    throw new Error('THROUGHLINE_OBSERVER_READ_INVALID')
}

export async function readObserverTurns({ project, afterCursor, throughCursor, pageToken, sinceCompletedAt }, { run, seatCommands = false, root, signal } = {}) {
  const args = ['observer-read', '--project', project, '--wire', 'v2', '--limit', '100', '--json']
  // since読みはcursor系の引数と一緒に使えない（Throughline契約）。
  if (Number.isFinite(sinceCompletedAt)) args.push('--since-completed-at', String(sinceCompletedAt))
  else {
    if (afterCursor) args.push('--after-cursor', afterCursor)
    if (throughCursor) args.push('--through-cursor', throughCursor)
    if (pageToken) args.push('--page-token', pageToken)
  }
  signal?.throwIfAborted()
  const { stdout } = await runObserver(run ?? createThroughlineRunner({ root, seatCommands }), args, { signal, maxBuffer: 16 * 1024 * 1024 })
  signal?.throwIfAborted()
  const result = JSON.parse(stdout)
  if (result.schema !== 'throughline.observer_read.v2') throw new Error(`THROUGHLINE_OBSERVER_READ_INVALID: ${result.schema}`)
  return result
}
