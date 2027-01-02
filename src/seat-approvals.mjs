import { EventEmitter } from 'node:events'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeAtomic } from './json-file.mjs'
import seatApproval from './seat-approval.machine.json' with { type: 'json' }
import { createRunner } from './diagrams/runner.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'

// seat-approval-to-abx (execution/seat-approvals.md): a seat blocked on a tool-approval prompt reaches the Owner, as an Approval Box card
// when the body's own QR-paired connector has a token (Delta's contract #2538), and always as an entry inside BellTeam. One record per prompt occurrence; every front answers through
// the same Aiterm respond with the digest stored here, so the first answer wins. Unanswered prompts auto-deny after timeoutMs (or immediately when neither an Approval Box card nor a connected screen viewer is present).
export const SEAT_APPROVALS_SCHEMA = 'bellteam.seat-approvals.v1'
export const DEFAULT_APPROVAL_TIMEOUT_MS = 60_000
export const TIMEOUT_DENY_MESSAGE = 'BellTeam: 対話承認の待機時間切れ（または画面未接続）のため自動拒否しました。同じコマンドを繰り返さず、権限確認の不要な別手段・専用ツールへ書き換えるか、どうしてもオーナーの承認が必要な操作であればチャット（決裁箱がある場合は request_decision）で承認を依頼してこのターンを終了してください。'
const harnessIds = field => new Set(Object.keys(HARNESS_TABLE).filter(id => HARNESS_TABLE[id][field]))
const HARNESSES = harnessIds('runsCli')
const SCREEN_APPROVAL_HARNESSES = harnessIds('screenApproval')
const CHOICES = Object.freeze([{ decision: 'approve_once', label: '1回だけ許可する' }, { decision: 'deny', label: '許可しない' }])
const OPTIONS = Object.freeze(CHOICES.map(({ decision, label }) => ({ id: decision, label })))
const CUT = 2000, KEEP_CLOSED = 50, RECENT_ANSWER_SETTLE_MS = 15_000
// Claude asks in its own words; every other harness by its display name.
const REASON = { claude: 'Claude Code は、この操作を自動では許可しません（権限の確認）。' }
// A bound row is the profile's own codex/ACP machine seat; an unbound row is the legacy `claude-machine` line, which also serves a fallback session of any profile (machine-stream.md).
const rowHarness = (bot, row) => row.bound === true ? bot.harness : 'claude'
const failure = (code, status) => Object.assign(new Error(code), { code, status })

// The state is the record's saved status; the machine only gives the next one.
function next(status, type) {
  const runner = createRunner(seatApproval, { saved: { id: seatApproval.id, version: seatApproval.version, value: status, timers: [] } })
  runner.send({ type })
  return runner.value
}

// shortcut: a pattern list, not a parser; extend when a real token shape leaks, the card is stored by Approval Box.
const SECRET = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, '[秘密鍵を伏せました]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, '$1 ***'],
  [/\b(?:sk|pk|ghp|gho|ghs|github_pat|xox[abprs]|AKIA|AIza)[A-Za-z0-9_-]{10,}/gu, '***'],
  [/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL)[A-Za-z0-9_]*)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|\S+)/giu, '$1$2***'],
  [/(--?(?:password|passwd|token|secret|api-?key)[= ])(?:"[^"]*"|'[^']*'|\S+)/giu, '$1***'],
]
export const maskSecrets = text => SECRET.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), String(text ?? ''))
const cut = text => text.length > CUT ? `${text.slice(0, CUT)}（以下省略）` : text
const jst = ms => new Date(ms + 9 * 3600_000).toISOString().replace('T', ' ').slice(0, 16)

const cardText = (record, name) => ({
  title: `${name}が、「${record.facts.tool ?? '権限の確認'}」を1回だけ実行してよいか、決めてください`,
  context: [`Bot: ${name}`, `ハーネス: ${record.harness}`, record.facts.command ? `内容:\n${record.facts.command}` : '内容: この席の画面で確かめてください。',
    `理由: ${record.facts.reason}`, `出た時刻: ${jst(record.firstSeen)} JST`].join('\n'),
})
const labelOf = record => `Seat ${record.botId} ${record.digest.slice(7, 23)} ${Math.floor(record.firstSeen / 1000)}`
const view = (record, name) => ({ id: record.id, botId: record.botId, botName: name, harness: record.harness, tool: record.facts.tool, command: record.facts.command,
  reason: record.facts.reason, since: new Date(record.firstSeen).toISOString(), choices: CHOICES, card: record.decisionId ? 'filed' : 'none' })

// bots: the Bot Map; transport: screenApproval + currentWork; machineStream.pendingApprovals(botId); decisions: the 決裁箱拡張 P1 port
// (approvals.decisions: file / read(id) / cancel(id, reason), no token held here); push.seatApproval(item); hasViewer(): whether an Owner screen SSE stream is connected; tick every intervalMs once start()ed.
export function createSeatApprovals({ path, bots, transport, machineStream = null, decisions = null, push = null, hasViewer = () => true, timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS, now = Date.now, intervalMs = 10_000 }) {
  const events = new EventEmitter()
  let records = null, queue = Promise.resolve(), timer = null, ticking = null
  const serial = work => { const next = queue.then(work); queue = next.catch(() => {}); return next }
  const nameOf = botId => bots.get(botId)?.name ?? botId
  const viewerPresent = () => { try { return Boolean(hasViewer?.()) } catch { return false } }
  const deadlineOf = record => (record.decisionId || viewerPresent()) ? timeoutMs : 0
  const isExpired = record => Number.isFinite(timeoutMs) && timeoutMs >= 0 && (now() - record.firstSeen) >= deadlineOf(record)

  async function load() {
    if (records) return records
    try {
      const value = JSON.parse(await readFile(path, 'utf8'))
      records = value?.schema === SEAT_APPROVALS_SCHEMA && Array.isArray(value.records) ? value.records : []
    } catch { records = [] }
    return records
  }
  async function save() {
    const closed = records.filter(record => record.status !== 'open').slice(-KEEP_CLOSED)
    records = [...records.filter(record => record.status === 'open'), ...closed]
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeAtomic(path, { schema: SEAT_APPROVALS_SCHEMA, records })
  }
  const changed = botId => events.emit('change', { all: false, topics: ['seat_approvals'], botIds: [botId], roomIds: [] })

  // The card is withdrawn when the prompt ended another way; an answered card answers 4xx, which is not a problem.
  const withdraw = (record, reason) => record.decisionId && decisions
    ? decisions.cancel(record.decisionId, reason).catch(() => {}) : Promise.resolve()

  async function close(record, event, answeredBy, reason) {
    Object.assign(record, { status: next(record.status, event), ...(answeredBy ? { answeredBy } : {}) })
    await save()
    if (answeredBy !== 'card') await withdraw(record, reason)
    changed(record.botId)
  }

  // The facts of the prompt: a machine seat's first pending approval row, Codex's prompt text, nothing for a TUI Claude (Aiterm gives none).
  function factsOf(bot, inspected) {
    const harness = inspected.streamRow ? rowHarness(bot, inspected.streamRow) : bot.harness
    const reason = REASON[harness] ?? `${HARNESS_TABLE[harness]?.name ?? harness} が、この操作の許可を求めています。`
    if (inspected.streamRow) {
      const row = inspected.streamRow
      return {
        tool: row.tool ?? null,
        command: row.command ? cut(maskSecrets(row.command)) : null,
        reason: row.reason ? (harness === 'claude' ? `${reason}\nClaude Code の理由: ${cut(maskSecrets(row.reason))}` : `${reason}\n理由: ${cut(maskSecrets(row.reason))}`) : reason,
      }
    }
    const command = typeof inspected.prompt === 'string' && inspected.prompt ? cut(maskSecrets(inspected.prompt)) : null
    return { tool: typeof inspected.kind === 'string' ? inspected.kind : null, command, reason }
  }

  const autoDeny = record => respond(record, 'deny', 'timeout', {
    closeReason: '時間切れのため自動で拒否しました。',
    message: TIMEOUT_DENY_MESSAGE,
  }).catch(() => {})

  const recentlyAnswered = (botId, digest) => records.some(record =>
    record.botId === botId && record.status === 'answered' && record.digest === digest
    && typeof record.answeredAt === 'number' && (now() - record.answeredAt) < RECENT_ANSWER_SETTLE_MS)

  async function open(bot, inspected) {
    if (recentlyAnswered(bot.id, inspected.promptDigest)) return
    const firstSeen = now()
    const digestKey = inspected.promptDigest.startsWith('sha256:')
      ? inspected.promptDigest.slice(7, 23)
      : inspected.promptDigest.replace(/[^a-zA-Z0-9_-]/gu, '').slice(0, 16)
    const record = { id: `sa-${bot.id}-${digestKey}-${Math.floor(firstSeen / 1000)}`, botId: bot.id, harness: inspected.streamRow ? rowHarness(bot, inspected.streamRow) : bot.harness,
      digest: inspected.promptDigest, ...(inspected.streamRequestId ? { streamRequestId: inspected.streamRequestId } : {}),
      firstSeen, facts: factsOf(bot, inspected), status: seatApproval.initial, decisionId: null }
    records.push(record)
    await save()
    changed(bot.id)
    const cardFiled = await fileCard(record, bot)
    if (isExpired(record)) {
      await autoDeny(record)
      return
    }
    // No card (no connector secret yet, or file() failed): the Owner is told by a push; with a card the card brings its own.
    if (!cardFiled) push?.seatApproval?.({ id: record.id, botId: bot.id, tool: record.facts.tool })
  }

  async function fileCard(record, bot) {
    if (record.decisionId) return true
    if (!decisions) return false
    try {
      const filed = await decisions.file({ ...cardText(record, bot.name ?? record.botId), options: OPTIONS, requester: bot.name ?? record.botId, session_label: labelOf(record), origin: 'seat-approval' })
      record.decisionId = filed.decisionId
      await save()
      changed(record.botId)
      return true
    } catch { return false }
  }

  async function refreshCurrent(current, bot) {
    await fileCard(current, bot)
    await readCard(current)
    if (current.status === 'open' && isExpired(current)) await autoDeny(current)
  }

  // The prompt as Aiterm shows it now: the open record keeps its digest, a new digest is a new occurrence.
  async function watchBot(bot, running) {
    const current = records.find(record => record.botId === bot.id && record.status === 'open')
    // Any machine seat, bound or not, whatever the profile's harness says: the pending row is the prompt (seat-approvals.md Rules).
    const [row] = machineStream?.pendingApprovals?.(bot.id) ?? []
    if (row) {
      const digest = `stream:${row.id}`
      if (current?.digest === digest) return refreshCurrent(current, bot)
      if (current) await close(current, 'GONE', null, '席の権限の確認が、別のものに替わりました。')
      return open(bot, { status: 'approval_required', promptDigest: digest, streamRequestId: row.id, streamRow: row })
    }
    if (!SCREEN_APPROVAL_HARNESSES.has(bot.harness)) {
      return current && close(current, 'GONE', null, '席の権限の確認が、もうありません。')
    }
    // A seat that no longer exists has no prompt (live 11/28: a closed seat kept its card open, the stream still listed the request as pending); any other failure is "Aiterm did not answer".
    const inspected = !running ? null : !running.has(bot.id) ? { status: 'none' }
      : await transport.screenApproval(bot, { action: 'inspect', running: true }).catch(error => error?.code === 'SCREEN_SEAT_ABSENT' ? { status: 'none' } : null)
    if (!inspected) return // Aiterm did not answer: the record stays as it is, the next tick looks again
    if (inspected.status !== 'approval_required') return current && close(current, 'GONE', null, '席の権限の確認が、もうありません。')
    if (current?.digest === inspected.promptDigest) return refreshCurrent(current, bot)
    if (current) await close(current, 'GONE', null, '席の権限の確認が、別のものに替わりました。')
    return open(bot, inspected)
  }

  // The Owner answered the card: apply it to the same prompt, with the digest stored at filing.
  async function readCard(record) {
    if (record.status !== 'open' || !record.decisionId || !decisions) return
    const card = await decisions.read(record.decisionId).catch(() => null)
    if (card?.status === 'cancelled') { record.decisionId = null; return save() }
    if (card?.status !== 'answered') return
    const decision = CHOICES.some(choice => choice.decision === card.answer?.optionId) ? card.answer.optionId : 'deny' // free text counts as deny
    await respond(record, decision, 'card').catch(() => {})
  }

  async function respond(record, decision, by, { closeReason = 'BellTeamの画面で答えられました。', message } = {}) {
    const bot = bots.get(record.botId)
    if (!bot) { await close(record, 'GONE', null, 'Botが見つかりません。'); throw failure('SEAT_APPROVAL_CLOSED', 409) }
    const streamId = record.streamRequestId
    if (streamId && typeof machineStream?.answer === 'function') {
      try {
        await machineStream.answer(streamId, { decision: decision === 'approve_once' ? 'allow' : 'deny', ...(message ? { message } : {}) })
      } catch (error) {
        if (!['REQUEST_NOT_PENDING', 'SEAT_REQUEST_CLOSED', 'SEAT_REQUEST_NOT_FOUND'].includes(error?.code)) throw error
        await close(record, 'GONE', null, '席の権限の確認が、もうありません。')
        throw failure('SEAT_APPROVAL_CLOSED', 409)
      }
    } else {
      try { await transport.screenApproval(bot, { action: 'respond', decision, promptDigest: record.digest }) } catch (error) {
        if (error?.code === 'SCREEN_APPROVAL_CHANGED' || error?.code === 'SCREEN_SEAT_ABSENT') { await close(record, 'GONE', null, '席の権限の確認が、もうありません。'); throw failure('SEAT_APPROVAL_CLOSED', 409) }
        throw error
      }
    }
    record.decision = decision
    record.answeredAt = now()
    await close(record, 'ANSWERED', by, closeReason)
    return { id: record.id, status: 'answered', decision }
  }

  async function tick() {
    await load()
    // A machine seat stopped at a tool approval reads `unknown` within seconds (Centi's lab 11/24), so working is not enough; its pending approval
    // row in the machine stream is a free, certain signal. Not `unknown` itself: every Bot with no running seat reads it, and each inspect starts tmux (Epinel).
    const watched = bot => transport.currentWork?.(bot)?.state === 'working' || (machineStream?.pendingApprovals?.(bot.id).length ?? 0) > 0
    const stalled = bot => (machineStream?.pendingApprovals?.(bot.id).length ?? 0) > 0
    const candidates = [...bots.values()].filter(bot => stalled(bot) || (HARNESSES.has(bot.harness) && watched(bot)))
    // A Bot no longer watched keeps no open record (its seat stopped): close it so the card is withdrawn.
    for (const record of records) if (record.status === 'open' && !candidates.some(bot => bot.id === record.botId)) await close(record, 'GONE', null, '席が止まりました。')
    // One list answers "is the seat there" for the whole tick: asked per Bot it was one pty_list each, one after another (load survey 2027-01-01).
    // null = Aiterm did not answer; the screen seats are looked at again on the next tick.
    const screened = candidates.filter(bot => SCREEN_APPROVAL_HARNESSES.has(bot.harness))
    const running = screened.length ? await transport.runningBots(screened, { refreshRemote: true }).catch(() => null) : new Set()
    for (const bot of candidates) await watchBot(bot, running).catch(() => {})
  }

  return {
    watch(listener) { events.on('change', listener); return () => events.off('change', listener) },
    async list() { await load(); return records.filter(record => record.status === 'open').sort((a, b) => a.firstSeen - b.firstSeen).map(record => view(record, nameOf(record.botId))) },
    // A tick joins the one that is queued or running: a slow Aiterm never piles ticks up in front of the Owner's answer.
    tick: () => (ticking ??= serial(tick).finally(() => { ticking = null })),
    answer: (id, decision) => serial(async () => {
      await load()
      if (!CHOICES.some(choice => choice.decision === decision)) throw failure('SEAT_APPROVAL_INVALID', 400)
      const record = records.find(item => item.id === id)
      if (!record) throw failure('SEAT_APPROVAL_NOT_FOUND', 404)
      if (record.status !== 'open') throw failure('SEAT_APPROVAL_CLOSED', 409)
      return respond(record, decision, 'app')
    }),
    start() { if (!timer) { timer = setInterval(() => { void this.tick().catch(() => {}) }, intervalMs); timer.unref?.() } },
    stop() { clearInterval(timer); timer = null },
  }
}
