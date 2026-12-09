import { Cron } from 'croner'
import { scheduleRevision } from './schedule-mutations.mjs'
import { expandTemplate, parseIsoTimestamp, validateTemplate } from './schedule-templates.mjs'

export function normalizeSchedule(value, now, { partialUpdate = false, enforceTemplateCommand = false, strictUntil = true, strictTemplateUntil = strictUntil } = {}) {
  if (typeof value.id !== 'string' || value.id.length === 0) throw new Error('SCHEDULE_ID_INVALID')
  if (!['once', 'cron', 'interval_days', 'interval_hours', 'after_turn'].includes(value.kind)) throw new Error('SCHEDULE_KIND_INVALID')
  const prompt = typeof value.prompt === 'string' ? value.prompt.trim() : ''
  let command = typeof value.command === 'string' ? value.command.trim() : ''
  let expandedTemplate
  if (value.template !== undefined) {
    if (prompt.length > 0 || value.kind === 'after_turn') throw new Error('SCHEDULE_TEMPLATE_INVALID')
    validateTemplate(value.template, { strictUntil: strictTemplateUntil })
    expandedTemplate = expandTemplate(value.template, { strictUntil: strictTemplateUntil })
    if (!command) command = expandedTemplate
    else if (enforceTemplateCommand && command !== expandedTemplate) throw new Error('SCHEDULE_TEMPLATE_INVALID')
  }
  // AIへの指示（prompt）か、AIを起こさないコマンド（command）のどちらか一方だけを持つ。
  if ((prompt.length === 0) === (command.length === 0)) throw new Error('SCHEDULE_ACTION_INVALID')
  if (prompt.length > 8_000) throw new Error('SCHEDULE_PROMPT_INVALID')
  if (command.length > 8_000) throw new Error('SCHEDULE_COMMAND_INVALID')
  const enabled = value.enabled !== false
  // notify=result: the command's own completion is delivered to the owning Bot (not only failures).
  if (![undefined, 'failure', 'result'].includes(value.notify) || (value.notify === 'result' && (!command || value.kind === 'after_turn')))
    throw new Error('SCHEDULE_NOTIFY_INVALID')
  // connect: this command schedule is a one-shot check of a Lattice 他条件に接続 (a164); the body settles it, never the module.
  const connect = value.connect
  if (connect !== undefined && (!command || value.kind === 'after_turn' || value.notify === 'result' || !validConnect(connect))) throw new Error('SCHEDULE_CONNECT_INVALID')
  const repeating = !['once', 'after_turn'].includes(value.kind)
  let until
  if (value.until !== undefined) {
    const untilMs = strictUntil ? parseIsoTimestamp(value.until) : (typeof value.until === 'string' ? Date.parse(value.until) : Number.NaN)
    const deferUntilOwnerCheck = partialUpdate && Boolean(value.id) && value.notify === undefined && connect === undefined
    if (!command || !repeating || (!deferUntilOwnerCheck && connect === undefined && value.notify !== 'result')
      || !Number.isFinite(untilMs))
      throw new Error('SCHEDULE_UNTIL_INVALID')
    const normalizedUntil = new Date(untilMs).toISOString()
    const templateUntilMs = value.template !== undefined
      ? (strictTemplateUntil ? parseIsoTimestamp(value.template.until) : Date.parse(value.template.until))
      : Number.NaN
    if (value.template !== undefined && normalizedUntil !== new Date(templateUntilMs).toISOString())
      throw new Error('SCHEDULE_UNTIL_INVALID')
    if (value.template === undefined) until = normalizedUntil
  }
  const base = {
    id: value.id,
    name: typeof value.name === 'string' ? value.name.slice(0, 100) : '',
    kind: value.kind,
    ...(command ? { command } : { prompt }),
    ...(value.notify === 'result' ? { notify: 'result' } : {}),
    ...(connect ? { connect: { project: connect.project, plan: connect.plan, task: connect.task } } : {}),
    ...(value.template ? { template: { kind: value.template.kind, params: { ...value.template.params }, until: value.template.until } } : {}),
    ...(until ? { until } : {}),
    enabled,
    lastRunAt: value.lastRunAt ?? null,
    ...(Object.hasOwn(value, 'revision') ? { revision: scheduleRevision(value) } : {}),
  }
  if (value.kind === 'after_turn') {
    if (command || ['at', 'expression', 'timezone', 'intervalDays', 'startDate', 'time', 'intervalHours', 'startHour', 'endHour', 'minute'].some(key => Object.hasOwn(value, key)))
      throw new Error('SCHEDULE_AFTER_TURN_INVALID')
    const afterTurn = value.afterTurn ?? { state: 'unknown', turnId: null }
    validateScheduleTurn(afterTurn)
    return { ...base, afterTurn: { ...afterTurn }, nextRunAt: null,
      state: enabled ? 'waiting-for-turn-end' : base.lastRunAt ? 'completed' : 'disabled' }
  }
  if (value.kind === 'once') {
    const date = new Date(value.at)
    if (!Number.isFinite(date.getTime())) throw new Error('SCHEDULE_AT_INVALID')
    const at = date.toISOString()
    return { ...base, at, nextRunAt: enabled ? at : null }
  }
  const timezone = value.timezone || 'Asia/Tokyo'
  if (value.kind === 'interval_days') {
    if (!Number.isSafeInteger(value.intervalDays) || value.intervalDays < 1) throw new Error('SCHEDULE_INTERVAL_DAYS_INVALID')
    const start = Date.parse(`${value.startDate}T00:00:00Z`)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value.startDate) || !Number.isFinite(start)
      || new Date(start).toISOString().slice(0, 10) !== value.startDate) throw new Error('SCHEDULE_START_DATE_INVALID')
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value.time)) throw new Error('SCHEDULE_TIME_INVALID')
    const schedule = { ...base, timezone, intervalDays: value.intervalDays, startDate: value.startDate, time: value.time }
    return { ...schedule, nextRunAt: enabled ? intervalDaysNext(schedule, now) : null }
  }
  if (value.kind === 'interval_hours') {
    if (!Number.isInteger(value.intervalHours) || value.intervalHours < 1 || value.intervalHours > 24) throw new Error('SCHEDULE_INTERVAL_HOURS_INVALID')
    for (const hour of [value.startHour, value.endHour]) {
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error('SCHEDULE_HOUR_INVALID')
    }
    const minute = value.minute ?? 0
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) throw new Error('SCHEDULE_MINUTE_INVALID')
    const hours = []
    const span = (value.endHour - value.startHour + 24) % 24
    for (let offset = 0; offset <= span; offset += value.intervalHours) hours.push((value.startHour + offset) % 24)
    return {
      ...base, timezone, intervalHours: value.intervalHours, startHour: value.startHour, endHour: value.endHour, minute,
      nextRunAt: enabled ? cronNext(`${minute} ${hours.join(',')} * * *`, timezone, now) : null,
    }
  }
  const expression = value.expression
  if (!enabled) {
    try { new Cron(expression, { timezone, paused: true }) }
    catch (error) { throw new Error(`SCHEDULE_EXPRESSION_INVALID: ${error.message}`) }
  }
  const nextRunAt = enabled ? cronNext(expression, timezone, now) : null
  return { ...base, expression, timezone, nextRunAt }
}

const LATTICE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/u
export const validConnect = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === 'plan,project,task'
  && LATTICE_ID.test(value.project) && ['plan', 'task'].every(key => typeof value[key] === 'string' && /^[\w.-]{1,128}$/u.test(value[key]))

export const scheduleDeadline = schedule => schedule?.until ?? schedule?.template?.until ?? null

function intervalDaysNext(schedule, now) {
  const { time, timezone, startDate, intervalDays } = schedule
  const [hour, minute] = time.split(':').map(Number)
  const candidate = new Date(cronNext(`${minute} ${hour} * * *`, timezone, now))
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(candidate).map(part => [part.type, part.value]))
  // 暦の日数で間隔を数える。月末や夏時間をまたいでも開始日からの周期を保つ。
  const dayMs = 86_400_000
  const candidateDay = Date.parse(`${parts.year}-${parts.month}-${parts.day}T00:00:00Z`)
  const start = Date.parse(`${startDate}T00:00:00Z`)
  const periods = Math.max(0, Math.ceil((candidateDay - start) / dayMs / intervalDays))
  const nextDay = new Date(start + periods * intervalDays * dayMs)
  if (!Number.isFinite(nextDay.getTime())) throw new Error('SCHEDULE_INTERVAL_DAYS_INVALID')
  return cronNext(`${nextDay.toISOString().slice(0, 10)}T${time}:00`, timezone, now)
}

function cronNext(expression, timezone, from) {
  try {
    const run = new Cron(expression, { timezone, paused: true }).nextRun(from)
    if (!run) throw new Error('no next run')
    return run.toISOString()
  } catch (error) {
    throw new Error(`SCHEDULE_EXPRESSION_INVALID: ${error.message}`)
  }
}

export function scheduleDocument(schedules) {
  return { schema: 'bellteam.schedule.v1', schedules }
}


export function validateScheduleTurn(value) {
  if (!value || !['working', 'idle', 'unknown'].includes(value.state)
    || (value.state === 'working' ? typeof value.turnId !== 'string' || !value.turnId || value.turnId.includes('\0') : value.turnId !== null)
    || Object.keys(value).some(key => !['state', 'turnId'].includes(key))) throw new Error('SCHEDULE_TURN_INVALID')
}
