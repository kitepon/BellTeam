import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createRunner } from '../diagrams/runner.mjs'
import { userRulesDiff } from '../user-rules.mjs'
import machine from './job-title-request.machine.json' with { type: 'json' }
import { JOB_TITLE_PRESETS } from './job-title-presets.mjs'

// Job-title master, requests and history (docs/architecture/modules/members/job-titles.md). Owned by members.
export const JOB_TITLES_SCHEMA = 'bellteam.job-titles.v1'
const REQUEST_SCHEMA = 'bellteam.job-title-request.v1'
export const MAX_JOB_TITLES = 10
const TITLE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/u
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const OPS = { create: ['name', 'rules'], update: ['id', 'name', 'rules'], delete: ['id'], assign: ['botIds', 'jobTitleId'] }

const failure = (code, status = 400) => Object.assign(new Error(code), { code, status })
const plain = value => value && typeof value === 'object' && !Array.isArray(value)

async function writeText(path, text) {
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, text, { mode: 0o600 })
  await rename(temporary, path)
}

// The seat's title text as one block, so the Owner-facing diff shows name and rules together.
const titleText = title => title ? `# ${title.name}\n\n${title.rules}` : ''

/**
 * Applies changes in order on a copy. holders: Map botId -> current jobTitleId ('' = none).
 * Returns the new titles, the bots whose title changes (assignments) and the bots that only need regeneration.
 */
export function applyJobTitleChanges(titles, changes, { holders, now, newId }) {
  if (!Array.isArray(changes) || !changes.length || changes.length > 1000) throw failure('JOB_TITLE_CHANGES_INVALID')
  const working = titles.map(title => ({ ...title }))
  const assigned = new Map(holders)
  const edited = new Set()
  const find = id => {
    const title = typeof id === 'string' ? working.find(item => item.id === id) : undefined
    if (!title) throw failure('JOB_TITLE_NOT_FOUND', 404)
    return title
  }
  const name = value => {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 40) throw failure('JOB_TITLE_NAME_INVALID')
    return value.trim()
  }
  const rules = value => { if (typeof value !== 'string' || value.includes('\0')) throw failure('JOB_TITLE_RULES_INVALID'); return value }
  const unique = (value, self) => { if (working.some(item => item !== self && item.name === value)) throw failure('JOB_TITLE_NAME_DUPLICATE') }
  for (const change of changes) {
    const allowed = plain(change) && OPS[change.op]
    if (!allowed || Object.keys(change).some(key => key !== 'op' && !allowed.includes(key))) throw failure('JOB_TITLE_CHANGES_INVALID')
    if (change.op === 'create') {
      const title = { id: newId(), name: name(change.name), rules: rules(change.rules ?? ''), updatedAt: now }
      unique(title.name)
      working.push(title)
    } else if (change.op === 'update') {
      const title = find(change.id)
      if (change.name === undefined && change.rules === undefined) throw failure('JOB_TITLE_CHANGES_INVALID')
      if (change.name !== undefined) { title.name = name(change.name); unique(title.name, title) }
      if (change.rules !== undefined) title.rules = rules(change.rules)
      title.updatedAt = now
      edited.add(title.id)
    } else if (change.op === 'delete') {
      const title = find(change.id)
      working.splice(working.indexOf(title), 1)
      for (const [botId, id] of assigned) if (id === title.id) assigned.set(botId, '')
    } else {
      if (!Array.isArray(change.botIds) || !change.botIds.length) throw failure('JOB_TITLE_CHANGES_INVALID')
      const id = change.jobTitleId ?? ''
      if (typeof id !== 'string') throw failure('JOB_TITLE_CHANGES_INVALID')
      if (id) find(id)
      for (const botId of change.botIds) {
        if (!holders.has(botId)) throw failure('BOT_NOT_FOUND', 404)
        assigned.set(botId, id)
      }
    }
    if (working.length > MAX_JOB_TITLES) throw failure('JOB_TITLES_LIMIT')
  }
  const assignments = new Map([...assigned].filter(([botId, id]) => (holders.get(botId) || '') !== id))
  const regenerate = [...holders].filter(([botId, id]) => edited.has(id) && !assignments.has(botId)).map(([botId]) => botId)
  return { titles: working, assignments, regenerate }
}

// Server-computed view for approval screens: per changed title a userRulesDiff, and the bots whose title changes.
export function describeJobTitleChanges(titles, changes, { holders, names = new Map() }) {
  const before = new Map(titles.map(title => [title.id, title]))
  let result
  try { result = applyJobTitleChanges(titles, changes, { holders, now: '', newId: (n => () => `new-${++n}`)(0) }) }
  catch (error) { return { diff: [], affectedBots: [], invalid: error.code ?? 'JOB_TITLE_CHANGES_INVALID' } }
  const after = new Map(result.titles.map(title => [title.id, title]))
  const diff = []
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const from = before.get(id), to = after.get(id)
    const op = !from ? 'create' : !to ? 'delete' : titleText(from) === titleText(to) ? null : 'update'
    if (op) diff.push({ op, id: from ? id : null, name: (to ?? from).name, lines: userRulesDiff(titleText(from), titleText(to)) })
  }
  // A title created by this request has no id yet (the id is minted at approval).
  const label = id => { const title = after.get(id) ?? before.get(id); return title ? { id: before.has(id) ? id : null, name: title.name } : null }
  const affectedBots = [...result.assignments].map(([botId, id]) => ({ id: botId, name: names.get(botId) ?? botId,
    from: label(holders.get(botId) || ''), to: id ? label(id) : null }))
  return { diff, affectedBots }
}

// request.state is the saved value of the machine. A request leaves 'pending' once, so the callers check that first.
function decided(type) {
  const runner = createRunner(machine, { saved: { id: machine.id, version: machine.version, value: 'pending', timers: [] } })
  runner.send({ type })
  return runner.value
}

export class JobTitles {
  constructor({ directory, now = () => new Date(), newId = () => `t-${randomUUID().slice(0, 8)}`, requestId = randomUUID }) {
    this.directory = directory
    this.path = join(directory, 'job-titles.json')
    this.historyPath = join(directory, 'job-titles-history.jsonl')
    this.requestsPath = join(directory, 'job-title-requests')
    this.now = now
    this.newId = newId
    this.requestId = requestId
    this.writing = Promise.resolve()
  }

  // Master and request writes are one decision at a time (history, master, request state in that order).
  serialize(operation) {
    const task = this.writing.catch(() => {}).then(operation)
    this.writing = task
    return task
  }

  async read() {
    let text
    try { text = await readFile(this.path, 'utf8') } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    const value = JSON.parse(text)
    if (value?.schema !== JOB_TITLES_SCHEMA || !Number.isSafeInteger(value.version) || !Array.isArray(value.titles)
      || value.titles.length > MAX_JOB_TITLES || value.titles.some(title => !plain(title) || !TITLE_ID.test(title.id) || typeof title.name !== 'string' || typeof title.rules !== 'string'))
      throw failure('JOB_TITLES_FILE_INVALID', 503)
    return value
  }

  async current() { return await this.read() ?? { schema: JOB_TITLES_SCHEMA, version: 0, titles: [] } }

  // Presets only when the master is absent: an Owner-edited master is never overwritten.
  ensurePresets() {
    return this.serialize(async () => {
      if (await this.read()) return false
      const at = this.now().toISOString()
      await this.#commit({ schema: JOB_TITLES_SCHEMA, version: 0, titles: [] },
        { schema: JOB_TITLES_SCHEMA, version: 1, titles: JOB_TITLE_PRESETS.map(title => ({ ...title, updatedAt: at })) }, { at, actor: { kind: 'migration' } })
      return true
    })
  }

  async #commit(before, after, entry) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    await appendFile(this.historyPath, `${JSON.stringify({ ...entry, before, after })}\n`, { mode: 0o600 })
    await writeText(this.path, `${JSON.stringify(after, null, 2)}\n`)
  }

  // Shared apply order for approval and direct edit. baseVersion undefined = current (only the per-bot direct assignment).
  apply(changes, { baseVersion, staleCode = 'JOB_TITLES_CHANGED', actor = { kind: 'owner' }, requestId, requester, holders }) {
    return this.serialize(() => this.#apply(changes, { baseVersion, staleCode, actor, requestId, requester, holders }))
  }

  async #apply(changes, { baseVersion, staleCode, actor, requestId, requester, holders }) {
    const before = await this.current()
    if (baseVersion !== undefined && baseVersion !== before.version) throw failure(staleCode, 409)
    const at = this.now().toISOString()
    const result = applyJobTitleChanges(before.titles, changes, { holders, now: at, newId: this.newId })
    const after = { schema: JOB_TITLES_SCHEMA, version: before.version + 1, titles: result.titles }
    await this.#commit(before, after, { at, actor, ...(requestId ? { requestId } : {}), ...(requester ? { requester } : {}) })
    return { master: after, ...result }
  }

  async file({ requester, reason, baseVersion, changes, holders }) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 4000) throw failure('JOB_TITLE_REASON_INVALID')
    if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) throw failure('JOB_TITLE_BASE_VERSION_INVALID')
    // Validated against the current master; nothing is applied.
    applyJobTitleChanges((await this.current()).titles, changes, { holders, now: '', newId: this.newId })
    const request = { schema: REQUEST_SCHEMA, id: this.requestId(), requester, reason: reason.trim(), baseVersion, changes,
      state: 'pending', createdAt: this.now().toISOString() }
    await mkdir(this.requestsPath, { recursive: true, mode: 0o700 })
    await writeText(join(this.requestsPath, `${request.id}.json`), `${JSON.stringify(request)}\n`)
    return request
  }

  // A history line is written before its master, so a failed write leaves a line that never happened. A line counts only
  // while it is the last one for its version and the master reached that version. The master is read first: a commit
  // that lands in between then only adds lines above it.
  async #appliedRequestIds() {
    const { version } = await this.current()
    let text
    try { text = await readFile(this.historyPath, 'utf8') } catch (error) { if (error.code === 'ENOENT') return new Set(); throw error }
    const written = new Map()
    for (const line of text.split('\n').filter(Boolean)) {
      const { after, requestId } = JSON.parse(line)
      written.set(after.version, requestId)
    }
    return new Set([...written].filter(([at, requestId]) => at <= version && requestId).map(([, requestId]) => requestId))
  }

  // A crash between the master rename and the request write is replayed here: approved is derived from the history line.
  async request(id, applied) {
    if (typeof id !== 'string' || !REQUEST_ID.test(id)) throw failure('JOB_TITLE_REQUEST_NOT_FOUND', 404)
    let value
    try { value = JSON.parse(await readFile(join(this.requestsPath, `${id}.json`), 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') throw failure('JOB_TITLE_REQUEST_NOT_FOUND', 404); throw error }
    if (value?.schema !== REQUEST_SCHEMA || value.id !== id) throw failure('JOB_TITLE_REQUEST_FILE_INVALID', 503)
    if (value.state === 'pending' && (applied ?? await this.#appliedRequestIds()).has(id)) {
      value = { ...value, state: decided('APPROVED'), decidedAt: value.decidedAt ?? this.now().toISOString() }
      await writeText(join(this.requestsPath, `${id}.json`), `${JSON.stringify(value)}\n`)
    }
    return value
  }

  async requests({ state } = {}) {
    let names
    try { names = await readdir(this.requestsPath) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
    const applied = await this.#appliedRequestIds()
    const list = []
    for (const name of names) {
      const id = name.match(/^(.+)\.json$/u)?.[1]
      if (!id || !REQUEST_ID.test(id)) continue
      const request = await this.request(id, applied)
      if (!state || request.state === state) list.push(request)
    }
    return list.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }

  // One decision; the caller applies per-bot writes after this returns (they are not part of the atomicity).
  decide(id, decision, { holders }) {
    return this.serialize(async () => {
      const request = await this.request(id)
      if (request.state !== 'pending') throw Object.assign(failure('JOB_TITLE_REQUEST_DECIDED', 409), { request })
      const save = async (event, extra = {}) => {
        const value = { ...request, state: decided(event), decidedAt: this.now().toISOString(), ...extra }
        await writeText(join(this.requestsPath, `${id}.json`), `${JSON.stringify(value)}\n`)
        return value
      }
      if (decision === 'reject') return { request: await save('REJECTED') }
      if (decision !== 'approve') throw failure('JOB_TITLE_DECISION_INVALID')
      let applied
      try {
        applied = await this.#apply(request.changes, { baseVersion: request.baseVersion, staleCode: 'JOB_TITLES_STALE',
          actor: { kind: 'owner' }, requestId: id, requester: request.requester, holders })
      } catch (error) {
        if (error.code === 'JOB_TITLES_STALE') error.request = await save('STALE')
        throw error
      }
      return { ...applied, request: await save('APPROVED', { result: { version: applied.master.version } }) }
    })
  }
}

// Seat profiles written before v9 carry the free-text 役職 only (Owner-accepted mapping, 2026-12-10).
export function legacyJobTitleId({ assignment, role }) {
  if (assignment.includes('統括')) return 'coordinator'
  if (!assignment && !role) return ''
  return 'general'
}
