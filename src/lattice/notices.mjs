// Audit finding notices (Lattice i2, 2026-12-05) go to the task's lane Bot through the same relay (README L10); startable notices (Lattice 0.90.0; waiting marks 0.92.0, Lattice docs/architecture/dfd-done-notice.md) to every waiting Bot only
// (plain lane notices abolished 2026-11-13: the 1-minute sweep in nudge.mjs prompts the idle lane) through the public send path (effect messages.send -> messenger.sendmessage; waking a sleeping seat stays the messenger's). README L10-L12.
import { isWeb, webSeats } from './web-seats.mjs'
import { step, tagged } from './machine-step.mjs'
import deliveryMachine from './notice-delivery.machine.json' with { type: 'json' }
import chartMachine from './notice-chart.machine.json' with { type: 'json' }
export const NOTICE_SLICE = 50
// One deliver call may hold the module exchange drain (60 s) closed to seat reads: it stops listing charts after this long (live 2026-12-13 14:46Z: 204 charts took over 97 s).
export const DELIVER_MS = 15_000
// Messenger results that confirm the message was accepted; anything else (refused, unknown, failed, stopped, thrown) is retried later.
const ACCEPTED = new Set(['running', 'steered', 'queued', 'delivered', 'answered'])

const triggerText = trigger => `${trigger.kind ?? 'change'} of ${trigger.plan_key}/${trigger.task_id ?? trigger.phase_id}`
  + (trigger.actor?.agent ? ` by ${trigger.actor.agent}` : '')

// Owner ruling 2026-11-12: a startable notice is information, never an order; the lane decides whether to start.
// A recipient that ran `todo connect priority` (old `todo wait`, 0.92.0) is woken by it: the text names its wait; a waiter that is not the lane is told who starts it.
// web: a gemini-web recipient gets plain words (no todo command, no raw next_action; README "Gemini Web: natural language only").
export function noticeMessage(projectId, notice, target = notice.lane, web = false) {
  const done = notice.triggers?.length ? ` (prerequisite ${notice.triggers.map(triggerText).join(', ')})` : ''
  const wait = notice.waiting?.find(entry => entry.agent === target)
  const waited = wait ? `, which you are waiting for (優先接続 since ${wait.since}${wait.reason ? `: ${wait.reason}` : ''}),` : ''
  const lane = target === notice.lane
  return [
    `Lattice notice (information, not a request): task ${notice.plan_key}/${notice.task_id} 「${notice.title}」 on chart ${projectId} (lane ${notice.lane})${waited} can start now${done}.`,
    lane ? 'Whether and when to start is your call; keep your current work if it comes first.'
      : `The lane ${notice.lane} starts it; your 優先接続 ends when it is started or retired${web ? ' (you can also end it now by cancelling your priority connection)' : ' (todo connect priority --cancel ends it now)'}.`,
    notice.done_condition ? `Done condition: ${notice.done_condition}` : null,
    lane ? (web ? `For reference, if you start it, ask the lattice tool (project ${projectId}) to start task ${notice.plan_key}/${notice.task_id}.` : `For reference, if you start it: ${notice.next_action} (lattice tool, project ${projectId}).`) : null,
  ].filter(Boolean).join('\n').slice(0, 4000)
}

// Audit finding (Lattice i2, kind 'audit_finding'): advice for the task's lane; the contract's own one-line summary is the text.
export const auditMessage = (projectId, notice, web = false) => `Lattice audit finding (advice, not an order) on chart ${projectId}: ${(web ? null : notice.summary) ?? `${notice.plan_key}/${notice.task_id}: ${notice.why ?? notice.finding}`}`.slice(0, 4000)

// Connection notice (Lattice 0.120.0, kinds connection_settled | connection_removed): addressed to the WAITING task's lane on the waiting chart; the contract's one-line summary is the text.
export const connectionMessage = (notice, web = false) => `Lattice notice (information, not a request) on chart ${notice.project_id}: ${(web ? null : notice.summary) ?? `${notice.plan_key}/${notice.task_id}: ${notice.why ?? notice.reason}`}`.slice(0, 4000)
const CONNECTION = new Set(['connection_settled', 'connection_removed'])

// run(id, args) -> parsed Lattice JSON, throws on a failed CLI run.
export function createNoticeDelivery({ run, log }) {
  // Charts whose notices may still be unacked (failed send, notices:null, slice exhausted): re-listed at their next run and at deliver.
  const pending = new Set()
  // Charts a deliver call stopped before reaching (out of time): listed by the next nudge tick(s), never lost.
  const unvisited = new Set()
  // Recipients already covered per unacked (chart, notice_id, waiting_digest), so a retry wakes nobody twice.
  // shortcut: an entry is kept after its ack (a list read before the ack landed must not send again), so the map grows by one per notice until the child generation ends; prune if memory ever shows it.
  const covered = new Map()
  // README L11a: chart -> {lanes: lane -> Map(covered key -> notice id), done}. One `todo notice ack` per chart at a time, outside the root call.
  const acking = new Map(), queued = new Set()

  // The two sets are the two regions of notice-chart.machine.json.
  function mark(chart, type) {
    const next = step(chartMachine, { retry: pending.has(chart) ? 'pending' : 'clear', reach: unvisited.has(chart) ? 'unvisited' : 'reached' }, type)
    if (next.retry === 'pending') pending.add(chart); else pending.delete(chart)
    if (next.reach === 'unvisited') unvisited.add(chart); else unvisited.delete(chart)
  }

  function queueAck(chart, lane, id, key) {
    if (!tagged(deliveryMachine, queued.has(key) ? 'acking' : 'open', 'queues')) return
    queued.add(key)
    let queue = acking.get(chart)
    if (!queue) acking.set(chart, queue = { lanes: new Map() })
    const entries = queue.lanes.get(lane) ?? new Map()
    queue.lanes.set(lane, entries.set(key, id))
  }

  async function ackChart(chart, queue) {
    // A lane queued again while its ack runs is visited again by this same iteration.
    for (const [lane, entries] of queue.lanes) {
      queue.lanes.delete(lane)
      let answer = 'ACK_OK'
      try { await run(chart, ['todo', 'notice', 'ack', '--lane', lane, '--notice', [...entries.values()].join(',')]) } catch (error) {
        answer = 'ACK_FAILED'
        mark(chart, 'RETRY_NEEDED')
        log(`lattice-notice-ack ${chart} ${error.code ?? 'LATTICE_CLI_FAILED'}`)
      }
      for (const key of entries.keys()) if (step(deliveryMachine, 'acking', answer) === 'open') queued.delete(key)
    }
    acking.delete(chart)
  }

  // Sends each notice to its roster waiters, then acks per lane once all are covered.
  // sender = the Bot whose write released them; null = recovery.
  async function send(projectId, notices, { sender, roster, effect, budget }) {
    const bots = new Set(roster.filter(member => !member.deleting).map(member => member.id))
    const out = { delivered: 0, failed: 0 }
    // R3 (Owner 2026-12-05): a lane is told at the moment only when the reminder of the chart of its task is OFF; ON -> acked with nothing sent, the 1-minute sweep prompts.
    // One read per call; an unreadable setting counts as OFF (a notice too many, never one lost).
    let switches, seats
    const reminderOn = async chart => {
      switches ??= effect('reminders.read', {}).catch(() => null)
      const value = await switches
      return value ? (value.charts[chart] ?? value.default) : false
    }
    for (const notice of notices) {
      if (notice.acked) continue
      // A connection notice is derived in the waiting chart (project_id) and also rides the result of the chart that changed.
      const chart = notice.project_id ?? projectId
      // The lane is a recipient only through its own waiting mark; a notice with no roster waiter is acked with nothing sent.
      // An audit finding goes to its lane Bot; a lane that is no roster Bot (not the Owner's) falls to the chart creator, as L14 does. Everything else: the waiters.
      const audit = notice.kind === 'audit_finding', connection = CONNECTION.has(notice.kind)
      const lane = !audit && bots.has(notice.lane) && !(await reminderOn(chart)) ? [notice.lane] : []
      const recipients = audit
        ? [bots.has(notice.lane) ? notice.lane : notice.lane !== 'owner' && bots.has(notice.chart_owner) ? notice.chart_owner : null].filter(Boolean)
        : [...new Set([...connection ? [] : (notice.waiting ?? []).map(entry => entry.agent), ...lane])].filter(id => bots.has(id))
      const actor = notice.triggers?.at(-1)?.actor?.agent
      const from = sender ?? (bots.has(actor) ? actor : 'scheduler')
      const key = `${chart}\0${notice.notice_id}\0${notice.waiting_digest ?? ''}`
      // The releasing Bot already sees it in its own tool result; acked_recipients were informed under an earlier waiter set.
      const done = covered.get(key) ?? new Set([from, ...(notice.acked_recipients ?? [])])
      covered.set(key, done)
      let complete = true
      for (const target of recipients) {
        if (done.has(target)) continue
        if (budget.left <= 0) { mark(chart, 'RETRY_NEEDED'); complete = false; break }
        budget.left--
        const web = isWeb(seats ??= await webSeats(effect), target)
        const value = await effect('messages.send', { from, target, message: audit ? auditMessage(chart, notice, web) : connection ? connectionMessage(notice, web) : noticeMessage(chart, notice, target, web) }).catch(() => null)
        // Only a confirmed acceptance covers a recipient; the notice stays unacked and the chart is re-listed at the next run or generation.
        // AI stop: kept unacked for the first tick after resume, not a failure.
        if (value?.delivery === 'stopped') { mark(chart, 'OUT_OF_TIME'); complete = false; break }
        if (!ACCEPTED.has(value?.delivery)) { out.failed++; mark(chart, 'RETRY_NEEDED'); complete = false; continue }
        done.add(target)
        out.delivered++
      }
      // shortcut: a notice with no lane cannot be acked; only `covered` stops re-sends, so a new child generation sends it again. Upgrade if lane-less waited tasks appear.
      if (complete && typeof notice.lane === 'string') queueAck(chart, notice.lane, notice.notice_id, key)
      if (budget.left <= 0 && !complete) break
    }
    // Queued above, started here, so every lane of this call is in the queue before its first ack runs.
    for (const [chart, queue] of acking) queue.done ??= ackChart(chart, queue)
    return out
  }

  async function recover(projectId, context) {
    mark(projectId, 'LISTED')
    let listed
    try { listed = await run(projectId, ['todo', 'notice', 'list', '--json']) } catch (error) {
      mark(projectId, 'RETRY_NEEDED')
      log(`lattice-notice-list ${projectId} ${error.code ?? 'LATTICE_CLI_FAILED'}`)
      return { delivered: 0, failed: 0 }
    }
    return send(projectId, Array.isArray(listed?.notices) ? listed.notices : [], { ...context, sender: null })
  }

  return {
    // README L11a: resolves once every queued ack has run.
    async idle() { while (acking.size) await Promise.all([...acking.values()].map(queue => queue.done)) },
    busy: () => acking.size > 0,
    // After a seat run: the result's notices first; a chart with notices:null or earlier failures is re-listed.
    async afterRun(projectId, result, { from, roster, effect }) {
      // No roster yet (first members.list failed): nothing can be matched to a Bot, so the chart waits for the next run or deliver.
      if (!roster.length) { mark(projectId, 'RETRY_NEEDED'); return }
      const context = { roster, effect, budget: { left: NOTICE_SLICE } }
      // Only notices left from before this run (or notices:null) are re-listed, so a send that just failed is not retried at once.
      const earlier = pending.has(projectId)
      const carries = result && typeof result === 'object' && Object.hasOwn(result, 'notices')
      if (carries && Array.isArray(result.notices)) await send(projectId, result.notices, { ...context, sender: from })
      if (earlier || (carries && !Array.isArray(result.notices))) await recover(projectId, context)
    },
    // Root deliver (each new child generation): every chart, at most NOTICE_SLICE sends per call; the rest wait for the next run or deliver.
    async deliverAll(ids, { roster, effect, lock = (id, fn) => fn(), now = Date.now, limitMs = DELIVER_MS }) {
      const budget = { left: NOTICE_SLICE }, total = { delivered: 0, failed: 0 }, stop = now() + limitMs
      for (const id of ids) {
        if (budget.left <= 0) { mark(id, 'RETRY_NEEDED'); continue }
        if (now() >= stop) { mark(id, 'OUT_OF_TIME'); continue }
        mark(id, 'VISITED')
        const out = await lock(id, () => recover(id, { roster, effect, budget }))
        total.delivered += out.delivered; total.failed += out.failed
      }
      return total
    },
    // Every nudge tick: the charts the last deliver ran out of time for, in the same bounded way.
    hasUnvisited: () => unvisited.size > 0,
    // AI stop: nothing is listed; the first tick after resume does.
    defer: ids => { for (const id of ids) mark(id, 'OUT_OF_TIME') },
    deliverUnvisited(ctx) { return ctx.roster.length && unvisited.size ? this.deliverAll([...unvisited], ctx) : { delivered: 0, failed: 0 } },
  }
}
