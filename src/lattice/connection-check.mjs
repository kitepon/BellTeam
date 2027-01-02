// Connection checks (README "Connection checks"): the only place for the question wording, the thresholds, what is sent, and both triggers.
// A judgment never guards anything: every failure of it allows the write and flags nothing.
import { createHash } from 'node:crypto'
import entryMachine from './connection-entry-check.machine.json' with { type: 'json' }
import auditMachine from './connection-audit-scan.machine.json' with { type: 'json' }
import { delayOf, step } from './machine-step.mjs'
import { isWeb } from './web-seats.mjs'

export const REJECTED_CODE = 'LATTICE_CONNECTION_SEMANTIC_REJECTED'
const TIMEOUT_MS = 1500, TEXT = 600, LIMIT = 4000, BATCH = 5
const DAY = 24 * 3_600_000, WEEK = 7 * DAY
const ACCEPTED = ['running', 'steered', 'queued', 'delivered', 'answered']

export const QUESTIONS = Object.freeze({
  blocks_start: { type: 'noul', instructions: 'Does `waitingTask` strictly require the concrete output or completion of `target` before it can start?', criteria: {
    true: '`waitingTask` uses an artifact, decision, merge, deployment or completed external prerequisite that `target` produces.',
    false: '`waitingTask` can be done without `target` finishing or producing anything.' } },
  non_release_on_store_review: { type: 'noul', instructions: 'Is `target` a wait for an app-store review to finish while `waitingTask` is work other than the next store submission or release promotion?', criteria: {
    true: '`target` waits for an App Store, Google Play or other store review, and `waitingTask` is documentation, README, landing page, video or marketing copy, coding, bug fixing, refactoring or building.',
    false: '`target` is not a store review wait, or `waitingTask` submits the next version to that store or promotes the reviewed release.' } },
  watch_or_unrelated_hold: { type: 'noul', instructions: 'Is `target` a passive recurrence watch or an unrelated long hold that produces no input `waitingTask` needs?', criteria: {
    true: '`target` is a monitoring or wait-and-see schedule, or an unrelated external deadline or account review, whose result `waitingTask` does not use.',
    false: '`target` performs or resolves the concrete blocker that `waitingTask` uses.' } },
})

// Truth table: the rules that make a wait suspicious; [] = ok (the middle band included); null = not an answer.
export function rulesOf(answers) {
  const p = id => answers?.[id]?.noul
  if (!Object.keys(QUESTIONS).every(id => typeof p(id) === 'number' && p(id) >= 0 && p(id) <= 1)) return null
  return [p('non_release_on_store_review') >= 0.7 && 'non_release_on_store_review', p('watch_or_unrelated_hold') >= 0.7 && 'watch_or_unrelated_hold', p('blocks_start') <= 0.3 && 'blocks_start'].filter(Boolean)
}

// null = unavailable: disabled, an older Body that refuses the effect, an error, a malformed answer, or no answer in time.
export async function ask(effect, state, waitMs = delayOf(entryMachine, 'judging')) {
  let timer
  try {
    const value = await Promise.race([effect('routing.decide', { state, questions: QUESTIONS, timeoutMs: TIMEOUT_MS, feature: 'connectionCheck' }),
      new Promise(resolve => { timer = setTimeout(resolve, waitMs, null) })])
    return value?.unavailable ? null : rulesOf(value?.answers)
  } catch { return null } finally { clearTimeout(timer) }
}

// A schedule's reason can be its raw command (security ruling 2027-01-03): it leaves only when it is the schedule's name, or when the
// stored row has no name yet (an update adds the connection before it saves) and the text is plainly words: non-ASCII letters, no shell marks or flags.
const plainWords = text => /(?=[^\p{ASCII}])\p{L}/u.test(text) && !/[\\/$|&;<>=`\r\n]|(^|\s)--?\w/u.test(text)
export const scheduleReason = (reason, name) => reason && (reason === name || !name && plainWords(reason)) ? reason : null

const clean = (value, max = TEXT) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, max)
const filled = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== '').map(([key, value]) => [key, clean(value)]))
const TASK_REF = /^task:([^/]+)\/([^/]+)\/([^/]+)$/u

// What is judged for one wait. show(project, plan, task) -> the task of `todo show`; laneName(lane) -> a member's name.
// rows: schedules.read. null = nothing to judge (a process wait, or a schedule that says nothing about itself). A failed read throws.
export async function connectionState({ project, plan, task, to, reason }, { show, rows, laneName, daily = false }) {
  let target, connectionReason
  const other = TASK_REF.exec(to)
  if (other) {
    const found = await show(other[1], other[2], other[3])
    target = filled({ kind: 'task', ref: to, titleOrName: found.title, targetPurpose: found.purpose ?? found.done_condition })
    connectionReason = reason
  } else {
    const id = to.replace(/^schedule:/u, '')
    if (!to.startsWith('schedule:') || id.startsWith('pw-')) return null
    const row = (await rows()).find(item => item.id === id)
    if (!row) return null
    connectionReason = daily ? null : scheduleReason(reason, row.name)
    if (!row.name && !row.templateKind && !connectionReason) return null
    target = filled({ kind: 'schedule', ref: to, titleOrName: row.name || connectionReason, scheduleKind: row.kind, atOrUntil: row.until || row.at || row.nextRunAt, template: row.templateKind })
  }
  const own = await show(project, plan, task)
  return { waitingTask: filled({ project, plan, task, title: own.title, purpose: own.purpose, doneCondition: own.done_condition, lane: own.lane && laneName(own.lane) }),
    target, ...connectionReason && { connectionReason: clean(connectionReason) } }
}

const NEXT = 'Nothing was written. Remove or omit this wait if the task can start without it. If it really cannot, ask again with --reason naming the concrete output this task needs from the target.'
const NEXT_SCHEDULE = NEXT + ' set_schedule takes no reason: omit connect, or call it again with a descriptive schedule name (the name is the reason).'
const NEXT_WEB = '何も書き込んでいません。この待ちが無くてもこの工程を始められるなら、待ちを付けないでください。本当に必要なら、相手の何の成果をこの工程が使うのかを理由に書いて（予定なら、内容が分かる予定名を付けて）、もう一度頼んでください。'

const flag = (args, name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
export const isConditionAdd = args => args.slice(0, 4).join(' ') === 'todo connect condition add' && !args.includes('--help')

// Entry check (connection-entry-check.machine.json). The memory is this child's: key -> the reason refused, for a while.
export function createEntryCheck({ now }) {
  const challenged = new Map()
  // -> the refused rules, or null = write it. judge(wait) -> rules, [] or null.
  return async function check({ project, args }, judge) {
    const plan = flag(args, '--plan'), task = flag(args, '--task'), to = flag(args, '--to'), reason = flag(args, '--reason')
    if (!plan || !task || !to || !reason) return null // Lattice refuses it itself
    for (const [key, row] of challenged) if (now() - row.at >= delayOf(entryMachine, 'challenged')) challenged.delete(key)
    // A retried set_schedule makes a new schedule id, so every schedule target of one task is one key.
    const key = [project, plan, task, to.startsWith('schedule:') ? 'schedule' : to].join('\0'), held = challenged.get(key)
    const digest = createHash('sha256').update(reason).digest('hex')
    if (held) {
      if (step(entryMachine, 'challenged', held.digest === digest ? 'SAME_REASON' : 'NEW_REASON') === 'challenged') return held.rules
      challenged.delete(key)
      return null
    }
    const rules = await judge({ project, plan, task, to, reason })
    const event = rules === null ? 'UNAVAILABLE' : rules.length ? 'SUSPICIOUS' : 'OK'
    if (step(entryMachine, 'judging', event) !== 'challenged') return null
    challenged.set(key, { digest, rules, at: now() })
    return rules
  }
}

export const refusal = (rules, { web, schedule }) => ({ exitCode: 1, stdout: null, stderr: '',
  result: { schema: 'bellteam.lattice-connection-refusal.v1', code: REJECTED_CODE, rules, next_action: web ? NEXT_WEB : schedule ? NEXT_SCHEDULE : NEXT } })

const itemLines = (item, web) => {
  const call = { project: item.project, args: ['todo', 'connect', 'condition', 'remove', '--plan', item.plan, '--task', item.task, '--to', item.to, '--reason', 'the wait is not needed'] }
  return '- ' + clean(item.project + '/' + item.plan + '/' + item.task, 200) + ' waits for ' + clean(item.to, 200) + ' (' + item.rules.join(', ') + ')'
    + (web ? '' : '\n  ' + JSON.stringify(call))
}
export function auditMessage(items, web) {
  let text = 'Lattice: a daily check found waits of tasks in charts you own that look unnecessary. Advice, not an order: nothing was removed. '
    + (web ? 'Remove the ones the task does not need with the lattice tool.' : 'Remove the ones the task does not need with the bellteam MCP tool lattice.')
  let left = 0
  for (const item of items) {
    const next = text + '\n' + itemLines(item, web)
    if (left || next.length > LIMIT - 80) left++
    else text = next
  }
  return left ? text + '\n... and ' + left + ' more such waits.' : text
}

// The daily scan (connection-audit-scan.machine.json), one nudge tick. record is changed in place and saved.
// collect() -> [{project, plan, task, to, reason, owner}], throws when the charts cannot be read; judge(item) -> rules, [] or null (unavailable).
export async function auditTick(record, { collect, judge, effect, save, webSeats, log, now }) {
  const state = () => record.state ?? 'idle'
  const move = type => {
    const next = step(auditMachine, state(), type)
    if (next !== state()) record.startedAt = now()
    record.state = next
    if (next === 'idle') for (const key of ['startedAt', 'queue', 'flagged', 'unavailable']) delete record[key]
  }
  if (state() !== 'idle' && now() - record.startedAt >= delayOf(auditMachine, state())) { log('lattice-connection-audit expired ' + state()); move('EXPIRED'); await save() }
  if (state() === 'idle') {
    if (now() - (record.lastCollectedAt ?? -DAY) < DAY) return
    let queue
    try { queue = await collect() } catch (error) { log('lattice-connection-audit read ' + (error?.code ?? 'FAILED')); move('READ_FAILED'); return }
    record.lastCollectedAt = now()
    move(queue.length ? 'COLLECTED' : 'NOTHING')
    if (queue.length) Object.assign(record, { queue, flagged: [], unavailable: [] })
    else record.told = {}
    await save()
    return // judged from the next tick, so the reading and the judging never share one
  }
  if (state() === 'judging') {
    // One at a time; the first unavailable answer ends the batch: the providers' cooldown is shared with room routing.
    for (let i = 0; i < BATCH && record.queue.length; i++) {
      const item = record.queue.shift()
      const rules = await judge(item)
      if (rules === null) { record.unavailable.push(item.owner); break }
      if (rules.length) record.flagged.push({ ...item, rules })
    }
    if (record.queue.length) { move('BATCH'); await save(); return }
    const told = record.told ??= {}, mails = [], owners = new Map()
    for (const item of record.flagged) owners.set(item.owner, [...owners.get(item.owner) ?? [], item])
    for (const owner of Object.keys(told)) if (!owners.has(owner) && !record.unavailable.includes(owner)) delete told[owner]
    for (const [owner, items] of owners) {
      const digest = createHash('sha256').update(items.map(item => [item.project, item.plan, item.task, item.to, item.rules.join()].join('|')).sort().join('\n')).digest('hex')
      const recent = told[owner] && now() - told[owner].at < WEEK
      if (recent && (told[owner].digest === digest || record.unavailable.includes(owner))) continue
      mails.push({ owner, items, digest })
    }
    move(mails.length ? 'FLAGGED' : 'CLEAN')
    if (mails.length) record.flagged = mails
    await save()
    if (!mails.length) return
  }
  const web = await webSeats()
  for (const mail of [...record.flagged]) {
    const value = await effect('messages.send', { from: 'scheduler', target: mail.owner, message: auditMessage(mail.items, isWeb(web, mail.owner)) }).catch(() => null)
    if (!ACCEPTED.includes(value?.delivery)) { log('lattice-connection-audit not-accepted ' + mail.owner); continue }
    ;(record.told ??= {})[mail.owner] = { digest: mail.digest, at: now() }
    record.flagged = record.flagged.filter(other => other !== mail)
    log('lattice-connection-audit sent ' + mail.owner + ' ' + mail.items.length)
  }
  move(record.flagged.length ? 'NOT_ACCEPTED' : 'ALL_ACCEPTED')
  await save()
}
