import { randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from './json-file.mjs'
import accountLimit from './account-limit.machine.json' with { type: 'json' }
import limitContinuation from './limit-continuation.machine.json' with { type: 'json' }
import { createRunner } from './diagrams/runner.mjs'
import { MODEL_FAMILIES, modelScope, parseLimitText } from './claude-limit-text.mjs'
import { fuelOf, fuelProvider } from './opencode-fuel.mjs'

// harness-accounts.md: 1st/2nd slots per harness, limits per (slot, model scope). No secrets are stored here.
// Selection is limit-driven only (Owner ruling 2026-11-09): 1st unless the model is limited there; no preference rules.
export const ACCOUNT_SLOTS = ['1st', '2nd']
// Accounts per harness: Claude has the two slots, the other providers have one shared login each.
export const ACCOUNT_SLOTS_OF = Object.freeze({ claude: ACCOUNT_SLOTS, antigravity: ['1st'], codex: ['1st'], grok: ['1st'], cursor: ['1st'], 'gemini-web': ['1st'], opencode: ['1st'] })
export const ACCOUNT_HARNESSES = Object.keys(ACCOUNT_SLOTS_OF)
const hasSlot = (harness, slot) => ACCOUNT_SLOTS_OF[harness]?.includes(slot) === true
const ASSUMED_LIMIT_MS = 3_600_000
const SCHEMA = 'bellteam.harness-accounts.v1'
const REREAD_MS = 600_000
const MAX_TIMER_MS = 2_147_000_000
const CLEAR_RETRY_MS = 60_000
const SCOPES = new Set(['all', ...MODEL_FAMILIES])
const CURSOR_MODEL_SCOPE = /^other_models:[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,119}$/u
const GEMINI_WEB_MODEL_SCOPE = /^model:[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/u
const validScope = (harness, scope) => scope === 'all' || (harness === 'claude' && SCOPES.has(scope))
  || (harness === 'antigravity' && scope === 'third_party')
  || (harness === 'cursor' && typeof scope === 'string' && CURSOR_MODEL_SCOPE.test(scope))
  || (harness === 'gemini-web' && typeof scope === 'string' && GEMINI_WEB_MODEL_SCOPE.test(scope))
  // opencode-seat.md "Rate-limit fallback": one pool per fuel, every model of it.
  || (harness === 'opencode' && (scope === 'trial' || scope === 'credit'))
// The picker dropped and may restore a version prefix ("4-carbon" / "carbon"): one model, one limit and one fallback home.
export const bareModel = model => String(model ?? '').replace(/^\d+-/u, '')
// The retired placeholder id 'gemini-web' is no model (gemini-web-seat.mjs settingsOf).
const geminiWebScope = model => model && model !== 'gemini-web' ? 'model:' + bareModel(model) : null
export const antigravityThirdPartyModel = model => Boolean(model) && !/^gemini-/u.test(model)
const fail = code => Object.assign(new Error(code), { code, status: 400 })
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
const limitId = entry => entry.limitId ?? `legacy:${entry.slot}:${entry.scope}:${entry.since}`
const publicLimit = entry => ({
  scope: entry.scope, since: entry.since, resetAt: entry.resetAt, resetSource: entry.resetSource, limitId: limitId(entry),
})

async function present(path) {
  try { return await lstat(path) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

// THIRD-PARTY UNOFFICIAL (harness-accounts.md, bd15): 'prepare', 'label' and 'usage' below are the only BellTeam code that reads
// Claude Code's private files (~/.claude entries, .credentials.json) and endpoints (/api/oauth/profile, /api/oauth/usage); every
// other part uses this module's outputs. A Claude Code change breaks only these ops.
// Runs as the seat user (harness-accounts.md "Identity"): the engine is another user and cannot open the seat's files.
// Self-contained on purpose: it is stringified into `node -e` for the parent's seat runner. No module-scope names.
export async function seatFiles(op, ...args) {
  const { chmod, copyFile, lstat, mkdir, readdir, readFile, rename, symlink, unlink } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const error = code => Object.assign(new Error(code), { code })
  const present = async path => { try { return await lstat(path) } catch (cause) { if (cause.code === 'ENOENT') return null; throw cause } }
  const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
  if (op === 'prepare') {
    const [home, harness, slot] = args
    const parent = join(home, '.bellteam-accounts'), root = join(parent, harness, slot), primary = join(home, `.${harness}`)
    await mkdir(root, { recursive: true, mode: 0o711 })
    // Traverse only, for the engine's lstat (loggedIn); no listing, no reading.
    for (const directory of [parent, join(parent, harness), root]) await chmod(directory, 0o711)
    // Only the login differs (Owner 2026-11-09): every entry of the 1st root and the 1st config file are links here;
    // only .credentials.json is the slot's own. The CLI writes through a linked config file (checked 2026-11-09).
    const entries = (await readdir(primary)).filter(name => name !== '.credentials.json').map(name => [name, join(primary, name)])
    entries.push([`.${harness}.json`, join(home, `.${harness}.json`)])
    for (const [name, target] of entries) {
      const link = join(root, name), entry = await present(link)
      if (entry?.isSymbolicLink()) continue
      // An entry the slot made itself is moved aside, never deleted (protection: data loss), then linked.
      if (entry) {
        await mkdir(join(root, '.bellteam-previous'), { recursive: true, mode: 0o700 })
        // A seat still running on the slot's own config may write it through the new link once: keep the 1st as it was.
        if (name === `.${harness}.json`) await copyFile(target, join(root, '.bellteam-previous', `1st${name}.${Date.now()}`)).catch(() => {})
        await rename(link, join(root, '.bellteam-previous', `${name}.${Date.now()}`))
      }
      await symlink(target, link)
    }
    return { configurationRoot: root, history: 'shared' }
  }
  if (op === 'label') {
    // The config file is the 1st's now, so the e-mail comes from the slot's own login (the profile endpoint Claude Code uses).
    let token
    try { token = (await readJson(join(args[0], '.credentials.json')))?.claudeAiOauth?.accessToken } catch { token = null }
    if (typeof token !== 'string' || !token) return null
    try {
      const response = await fetch('https://api.anthropic.com/api/oauth/profile', { headers: { Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code', 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20_000) })
      if (!response.ok) return null
      const value = (await response.json())?.account?.email
      return typeof value === 'string' && value ? value : null
    } catch { return null }
  }
  // Sign-out of a slot: its token file and its root's .credentials.json (the login). Missing files are already out.
  if (op === 'remove') {
    for (const path of args) { try { await unlink(path) } catch (cause) { if (cause.code !== 'ENOENT') throw cause } }
    return null
  }
  // Several token mtimes in one seat process (F19): args[0] is a list of paths, the answer a list in the same order.
  if (op === 'stamps') return Promise.all(args[0].map(async path => { const entry = await present(path); return entry?.isFile() ? entry.mtimeMs : null }))
  // The token file's mtime only (one login per slot); never its content.
  if (op === 'stamp') { const entry = await present(args[0]); return entry?.isFile() ? entry.mtimeMs : null }
  // Token probe (harness-accounts.md "Signed out"): does the API accept the slot's token? verdict 'accepted' (200), 'rejected'
  // (401), else 'unknown', with the mtime of the very token it sent (one open handle), so a caller binds the verdict to a stamp.
  // /v1/models takes a setup-token and costs no inference. The token never leaves this process.
  if (op === 'probe') {
    const { open } = await import('node:fs/promises')
    let token, stamp
    try {
      const handle = await open(args[0], 'r')
      try { stamp = (await handle.stat()).mtimeMs; token = (await handle.readFile('utf8')).trim() } finally { await handle.close() }
    } catch { return { verdict: 'unknown', stamp: null } }
    try {
      const response = await fetch('https://api.anthropic.com/v1/models', { headers: { Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20', 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(20_000) })
      return { verdict: response.status === 200 ? 'accepted' : response.status === 401 ? 'rejected' : 'unknown', stamp }
    } catch { return { verdict: 'unknown', stamp } }
  }
  if (op === 'usage') {
    // The usage endpoint Claude Code itself uses (scripts/claude-usage.py). The token never leaves this process.
    let token
    try { token = (await readJson(join(args[0], '.credentials.json')))?.claudeAiOauth?.accessToken } catch { token = null }
    if (typeof token !== 'string' || !token) throw error('ACCOUNT_USAGE_UNAVAILABLE')
    let body
    try {
      const response = await fetch('https://api.anthropic.com/api/oauth/usage', { headers: { Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code', 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20_000) })
      if (!response.ok) throw error('ACCOUNT_USAGE_UNAVAILABLE')
      body = await response.json()
    } catch { throw error('ACCOUNT_USAGE_UNAVAILABLE') }
    return (Array.isArray(body?.limits) ? body.limits : []).map(row => ({ kind: row?.kind ?? null,
      model: row?.scope?.model?.display_name ?? null, percent: row?.percent ?? null, resets_at: row?.resets_at ?? null }))
  }
  throw error('ACCOUNT_SEAT_OP_INVALID')
}

export const SEAT_FILES_SCRIPT = `(${seatFiles})(...JSON.parse(process.argv[1])).then(value => process.stdout.write(JSON.stringify({ ok: true, value: value ?? null })),
  error => process.stdout.write(JSON.stringify({ ok: false, code: typeof error?.code === 'string' && /^[A-Z_0-9]{1,100}$/.test(error.code) ? error.code : 'FAILED' })))`

// The parent's seat runner (ports.seat.waitProcess: sudo seat-exec as the seat user, stdout parsed as JSON).
export function seatFilesOver(waitProcess) {
  return async (op, ...args) => {
    const result = await waitProcess({ executable: process.execPath, args: ['-e', SEAT_FILES_SCRIPT, JSON.stringify([op, ...args])] }, null)
    if (result?.ok === true) return result.value
    const code = typeof result?.code === 'string' ? result.code : 'ACCOUNT_SEAT_FAILED'
    throw Object.assign(new Error(code), { code })
  }
}

export async function readClaudeUsage(root, { seat = seatFiles } = {}) {
  const rows = await seat('usage', root)
  return (Array.isArray(rows) ? rows : []).map(row => ({
    scope: row?.kind === 'weekly_scoped' ? modelScope(row?.model) : 'all',
    percent: Number(row?.percent), resetsAt: iso(row?.resets_at) ? new Date(row.resets_at).toISOString() : null,
  })).filter(row => row.scope && Number.isFinite(row.percent))
}

// The state is what the registry's row already says; the machine only gives the next one.
function next(machine, state, type) {
  const runner = createRunner(machine, { saved: { id: machine.id, version: machine.version, value: state, timers: [] } })
  runner.send({ type })
  return runner.value
}
const limitAfter = (row, type) => next(accountLimit, row ? 'limited' : 'free', type)
// resumed[botId] = {at, deliveryId|null} for the limit end `at`; another `at` (or none) is a limit end still due.
const continuationOf = (entry, at) => entry?.at !== at ? 'due' : entry.deliveryId ? 'claimed' : 'intended'

export class HarnessAccounts {
  constructor({ home, statePath, seat = seatFiles, readUsage = root => readClaudeUsage(root, { seat }), now = () => Date.now(),
    timers = { set: setTimeout, clear: clearTimeout }, timeZone = process.env.TZ || 'UTC', log = line => process.stderr.write(`${line}\n`) }) {
    Object.assign(this, { home, statePath, seat, readUsage, now, timers, timeZone, log })
    this.labels = new Map()
    this.tokenStamps = new Map()
    this.state = { schema: SCHEMA, limits: [], seats: {}, logins: {}, signedOut: [], renew: [], stops: {}, resumed: {}, inputs: {}, cuts: {} }
    // Assumed (no provider time) limits seen by this engine, for the doubling in recordLimit.
    this.assumed = new Map()
    this.listeners = new Set()
    this.resetTimers = new Map()
    this.reread = null
    this.writing = Promise.resolve()
    // Accepted inputs this engine saw, visible to its recovery before (or without) the registry write.
    this.inputsSeen = new Map()
  }

  root(harness, slot) {
    return slot === '1st' ? join(this.home, `.${harness}`) : join(this.home, '.bellteam-accounts', harness, slot)
  }

  // One login per slot (harness-accounts.md 2026-11-11): the slot's setup-token file, 1st and 2nd alike (Aiterm's token_file form).
  tokenFile(harness, slot) { return join(this.home, '.bellteam-accounts', harness, slot, 'oauth-token') }

  // Aiterm E1 allows only direct children of this parent besides the default root.
  configRootsParent(harness = 'claude') { return join(this.home, '.bellteam-accounts', harness) }

  async load() {
    try {
      const value = JSON.parse(await readFile(this.statePath, 'utf8'))
      if (value?.schema === SCHEMA) this.state = {
        schema: SCHEMA,
        limits: (value.limits ?? []).filter(entry => hasSlot(entry?.harness, entry.slot) && validScope(entry.harness, entry.scope)),
        seats: Object.fromEntries(Object.entries(value.seats ?? {}).filter(([, slot]) => ACCOUNT_SLOTS.includes(slot))),
        logins: Object.fromEntries(Object.entries(value.logins ?? {}).filter(([, stamp]) => stamp === null || Number.isFinite(stamp))),
        signedOut: (value.signedOut ?? []).filter(entry => entry?.harness === 'claude' && ACCOUNT_SLOTS.includes(entry.slot) && Number.isFinite(entry.stamp)),
        renew: (value.renew ?? []).filter(botId => typeof botId === 'string'),
        // A `pending` key (execution dc4b63be / eb8c94a5) is dropped: the continuation is derived from Aiterm's limit end.
        stops: Object.fromEntries(Object.entries(value.stops ?? {}).filter(([, at]) => typeof at === 'string' && Number.isFinite(Date.parse(at)))),
        inputs: Object.fromEntries(Object.entries(value.inputs ?? {}).filter(([, at]) => typeof at === 'string' && Number.isFinite(Date.parse(at)))),
        cuts: Object.fromEntries(Object.entries(value.cuts ?? {}).filter(([, entry]) => typeof entry?.at === 'string' && Number.isFinite(Date.parse(entry.at))
          && (entry.deliveryId === null || typeof entry.deliveryId === 'string'))),
        resumed: Object.fromEntries(Object.entries(value.resumed ?? {}).filter(([, entry]) => typeof entry?.at === 'string' && Number.isFinite(Date.parse(entry.at))
          && (entry.deliveryId === null || typeof entry.deliveryId === 'string'))),
      }
    } catch (error) { if (error.code !== 'ENOENT') this.log(`BellTeam accounts: registry unreadable, starting empty (${error.code ?? 'INVALID'})`) }
    // Re-arm after a restart or a body exchange; an entry whose time passed clears now.
    for (const entry of [...this.state.limits]) this.arm(entry)
    this.syncReread()
  }

  close() {
    for (const timer of this.resetTimers.values()) this.timers.clear(timer)
    this.resetTimers.clear()
    if (this.reread) this.timers.clear(this.reread)
    this.reread = null
  }

  watch(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  // force: a change the registry itself does not show (a login file added or removed), so listeners must not skip it (audit F21).
  emit(force = false) { for (const listener of this.listeners) { try { listener(force) } catch {} } }

  // A failed write keeps the previous state in memory and on disk. `change` computes the next state from the state current
  // inside the serialized write (two clears at one resetAt must not restore each other, production 2026-11-11 22:25 JST);
  // it returns the same object for no change.
  update(change) {
    const run = this.writing.then(async () => {
      const next = change(this.state)
      if (next === this.state) return
      await writeAtomic(this.statePath, next)
      this.state = next
      this.emit()
    })
    this.writing = run.catch(() => {})
    return run
  }

  async prepare(harness, slot) {
    if (harness !== 'claude' || !ACCOUNT_SLOTS.includes(slot)) throw fail('ACCOUNT_SLOT_INVALID')
    if (slot === '1st') return { configurationRoot: this.root(harness, slot), history: 'shared', tokenFile: this.tokenFile(harness, slot) }
    try {
      const prepared = await this.seat('prepare', this.home, harness, slot)
      if (prepared?.configurationRoot !== this.root(harness, slot) || !['shared', 'separate'].includes(prepared.history)) throw Object.assign(new Error(), { code: 'ACCOUNT_SEAT_INVALID' })
      return { ...prepared, tokenFile: this.tokenFile(harness, slot) }
    } catch (error) {
      this.log(`BellTeam accounts: prepare ${harness} ${slot} failed (${error?.code ?? 'FAILED'})`)
      throw Object.assign(new Error('ACCOUNT_ROOT_UNAVAILABLE'), { code: 'ACCOUNT_ROOT_UNAVAILABLE', status: 503 })
    }
  }

  // The slot each Claude seat was last launched on (kept across restarts and engine exchanges).
  seatSlot(botId) { return this.state.seats[botId] ?? null }
  // stamp: the token file's mtime the seat was launched with (null: legacy 1st), so a failure names the login it really used.
  async setSeat(botId, slot, stamp) {
    await this.update(state => {
      const login = stamp === undefined ? state.logins[botId] ?? null : stamp, renew = state.renew.filter(id => id !== botId)
      if (state.seats[botId] === slot && (state.logins[botId] ?? null) === login && renew.length === state.renew.length) return state
      return { ...state, seats: { ...state.seats, [botId]: slot }, logins: { ...state.logins, [botId]: login }, renew }
    })
  }

  // harness-accounts.md "limit end": the member's last stop. A limit end before it gets no continuation (the stop ended that work).
  stoppedAt(botId) { return this.state.stops[botId] ?? null }
  setStopped(botId) {
    return this.update(state => ({ ...state, stops: { ...state.stops, [botId]: new Date(this.now()).toISOString() } }))
  }
  // harness-accounts.md "later turn, durable": when the member's latest accepted input began (taken before it was typed). A limit
  // end after that time ended a turn that is not later; one before it was followed by a later turn, also when that turn's seat
  // has no pty_list row any more (a closed seat).
  inputAt(botId) { return later(this.state.inputs[botId], this.inputsSeen.get(botId)) }
  // Visible to this engine at once; written in the serialized registry write. A failed write is logged, stays visible here, and
  // is written again with the next recorded input (every seen input newer than the registry's goes with each write).
  recordInput(botId, at) {
    this.inputsSeen.set(botId, later(this.inputsSeen.get(botId), at))
    return this.update(state => {
      const newer = [...this.inputsSeen].filter(([id, seen]) => later(state.inputs[id], seen) !== (state.inputs[id] ?? null))
      return newer.length ? { ...state, inputs: { ...state.inputs, ...Object.fromEntries(newer) } } : state
    }).catch(error => {
      this.log(`BellTeam accounts: accepted input not written: ${botId} ${error?.code ?? error?.message ?? 'UNKNOWN'}`)
      throw error
    })
  }
  // harness-accounts.md "A cut turn of any AI": the member's last turn that a provider limit cut where Aiterm lists no limit_end.
  cut(botId) { return this.state.cuts[botId] ?? null }
  recordCut(botId, at, deliveryId = null) {
    return this.update(state => Date.parse(state.cuts[botId]?.at ?? '') >= Date.parse(at) ? state : { ...state, cuts: { ...state.cuts, [botId]: { at, deliveryId } } })
  }
  // harness-accounts.md "one continuation": {at, deliveryId|null} per member. The intent (deliveryId null) is written before the
  // send and never suppresses a resend; the accepted continuation message claims it (deliveryId), at the send and again at the
  // engine's input boundary, and any other delivery for the same limit end is refused there.
  resumed(botId) { return this.state.resumed[botId] ?? null }
  intendResume(botId, at) {
    return this.update(state => {
      const before = continuationOf(state.resumed[botId], at)
      return next(limitContinuation, before, 'INTEND') === before ? state : { ...state, resumed: { ...state.resumed, [botId]: { at, deliveryId: null } } }
    })
  }
  // 'claimed' (this delivery owns the continuation), 'duplicate' (another delivery does), 'obsolete' (a newer limit end exists),
  // 'stopped' (the member was stopped after that limit end: the stop ended that work).
  async claimResume(botId, at, deliveryId) {
    let outcome = 'claimed'
    await this.update(state => {
      const entry = state.resumed[botId]
      if (Date.parse(state.stops[botId] ?? '') >= Date.parse(at)) { outcome = 'stopped'; return state }
      if (entry && Date.parse(entry.at) > Date.parse(at)) { outcome = 'obsolete'; return state }
      const before = continuationOf(entry, at)
      if (before === 'claimed' && entry.deliveryId !== deliveryId) { outcome = 'duplicate'; return state }
      if (next(limitContinuation, before, 'CLAIM') === before) return state
      return { ...state, resumed: { ...state.resumed, [botId]: { at, deliveryId } } }
    })
    return outcome
  }
  // The effective slot when it is logged in and not limited for the model, else null (every usable slot limited).
  async freeSlot(harness, model) {
    const slot = await this.effectiveSlot(harness, model)
    return !this.limitFor(harness, slot, model).length && await this.loggedIn(harness, slot) ? slot : null
  }

  // Display label: the e-mail of the slot's own login (not a credential). Read as the seat user, cached until a new login.
  async label(harness, slot) {
    const stamp = (await present(join(this.root(harness, slot), '.credentials.json')).catch(() => null))?.mtimeMs ?? null
    const key = `${harness}:${slot}`, cached = this.labels.get(key)
    if (cached && cached.stamp === stamp) return cached.value
    try { const read = await this.seat('label', this.root(harness, slot)), value = typeof read === 'string' && read ? read : null; this.labels.set(key, { stamp, value }); return value }
    catch { return null }
  }

  // The slot's token file mtime, or null without one. An installed home is 0700 (install.sh umask 077): the engine cannot
  // traverse it, so the seat user answers instead. A check that fails both ways is null (lab 2026-11-11).
  async stamp(harness, slot) {
    const path = this.tokenFile(harness, slot)
    try { const entry = await present(path); return entry?.isFile() ? entry.mtimeMs : null }
    catch { return this.seat('stamp', path).then(value => Number.isFinite(value) ? value : null, () => null) }
  }

  // Every slot's stamp: an untraversable home (0700) costs ONE seat process for all slots, not one per slot (audit F19).
  async stamps(harness) {
    const out = {}, missing = []
    for (const slot of ACCOUNT_SLOTS) {
      try { const entry = await present(this.tokenFile(harness, slot)); out[slot] = entry?.isFile() ? entry.mtimeMs : null } catch { missing.push(slot) }
    }
    if (missing.length) {
      const read = await this.seat('stamps', missing.map(slot => this.tokenFile(harness, slot))).catch(() => null)
      missing.forEach((slot, index) => { out[slot] = Array.isArray(read) && Number.isFinite(read[index]) ? read[index] : null })
    }
    return out
  }

  signedOutEntry(harness, slot, stamp) { return this.state.signedOut.find(entry => entry.harness === harness && entry.slot === slot && entry.stamp === stamp) ?? null }

  // Logged in = the slot's token, unless it failed authentication at this very mtime. No token = not logged in, the 1st too:
  // the root's .credentials.json can be present and expired (2026-11-11), so it never shows the 1st as logged in.
  async loggedIn(harness, slot) {
    return this.loggedInAt(harness, slot, await this.stamp(harness, slot))
  }

  loggedInAt(harness, slot, stamp) {
    return stamp !== null && !this.signedOutEntry(harness, slot, stamp)
  }

  // The API's verdict ('accepted' | 'rejected' | 'unknown') on the slot's token at `stamp`, asked as the seat user. A token
  // that changed before the probe read it says nothing about `stamp`: 'unknown'.
  async probe(harness, slot, stamp) {
    const result = await this.seat('probe', this.tokenFile(harness, slot)).catch(() => null)
    return result?.stamp === stamp && ['accepted', 'rejected'].includes(result.verdict) ? result.verdict : 'unknown'
  }

  // E6 on a seat of `slot` is only a trigger: the slot is marked only when the API rejects its token (a77 / 2026-11-14: a
  // Cloudflare 403 page and one remote seat's failure had marked working slots). Returns 'signed_out' (the slot is marked; move
  // like a limit), 'stale' (the seat ran an older token, or the token is not proven bad: renew only that seat) or null (no token).
  async recordSignedOut({ harness, slot, botId, text }) {
    const stamp = await this.stamp(harness, slot)
    if (stamp === null) return null
    const current = (this.state.logins[botId] ?? null) === stamp
    const rejected = current && await this.probe(harness, slot, stamp) === 'rejected'
    if (current && !rejected) this.log(`BellTeam accounts: ${harness} ${slot} token not rejected, only ${botId} renews: ${String(text ?? '').slice(0, 300)}`)
    let outcome
    await this.update(state => {
      const renew = [...new Set([...state.renew, botId])]
      if ((state.logins[botId] ?? null) !== stamp || !rejected) { outcome = 'stale'; return { ...state, renew } }
      outcome = 'signed_out'
      const previous = state.signedOut.find(entry => entry.harness === harness && entry.slot === slot && entry.stamp === stamp)
      const entry = previous ?? { harness, slot, since: new Date(this.now()).toISOString(), stamp, text: String(text ?? '').slice(0, 300) }
      if (!previous) this.log(`BellTeam accounts: ${harness} ${slot} signed out: ${entry.text}`)
      return { ...state, renew, signedOut: [...state.signedOut.filter(value => value !== previous), entry] }
    })
    this.syncReread()
    return outcome
  }

  // The self-exit of signed out: a different token mtime is a new login (list() and the 10-minute re-read); the re-read also
  // clears an entry whose token the API accepts, which needs no seat on the slot (a signed-out slot holds none).
  async refreshSignedOut({ probe = false } = {}) {
    const renewed = []
    for (const entry of this.state.signedOut) {
      const stamp = await this.stamp(entry.harness, entry.slot)
      if (stamp !== null && (stamp !== entry.stamp || probe && await this.probe(entry.harness, entry.slot, entry.stamp) === 'accepted')) renewed.push(this.key(entry) + entry.stamp)
    }
    if (renewed.length) await this.update(state => {
      const kept = state.signedOut.filter(entry => !renewed.includes(this.key(entry) + entry.stamp))
      return kept.length === state.signedOut.length ? state : { ...state, signedOut: kept }
    }).then(() => this.syncReread(), () => {})
  }

  // Detect a slot's new login (token mtime change) even when the slot was never marked signedOut,
  // so running seats on older tokens are reviewed and moved at their next idle boundary.
  async refreshTokenStamps() {
    let changed = false
    // Claude only: stamp() spawns a seat subprocess on EACCES and state.seats tracks Claude seats alone.
    for (const harness of ['claude']) {
      for (const slot of ACCOUNT_SLOTS) {
        const stamp = await this.stamp(harness, slot)
        if (stamp === null || this.signedOutEntry(harness, slot, stamp)) continue
        const key = `${harness}:${slot}`
        if (this.tokenStamps.get(key) === stamp) continue
        const hasStaleSeat = Object.entries(this.state.seats).some(([botId, recordedSlot]) =>
          recordedSlot === slot && Number.isFinite(this.state.logins[botId]) && this.state.logins[botId] !== stamp)
        this.tokenStamps.set(key, stamp)
        if (hasStaleSeat) changed = true
      }
    }
    if (changed) this.emit(true)
  }

  // Seats that must start again on their effective slot even when it is the same one (a running CLI keeps its env token).
  // Only onto a logged-in slot: a seat whose every slot is signed out waits for a new login instead of relaunching in a loop.
  // Includes any seat still recorded on an older token stamp of that slot (e.g. a manual re-login before or without E6).
  async renewDue(botId, harness, model, resolved = null) {
    const { slot, stamp } = resolved && 'stamp' in resolved ? resolved
      : resolved?.slot ? { slot: resolved.slot, stamp: await this.stamp(harness, resolved.slot) } : await this.resolveSlot(harness, model)
    if (stamp === null || this.signedOutEntry(harness, slot, stamp)) return false
    if (this.state.renew.includes(botId)) return true
    return this.state.seats[botId] === slot && Number.isFinite(this.state.logins[botId]) && this.state.logins[botId] !== stamp
  }

  limitFor(harness, slot, model) {
    let scope = null
    if (harness === 'claude') scope = modelScope(model)
    if (harness === 'antigravity' && antigravityThirdPartyModel(model)) scope = 'third_party'
    if (harness === 'cursor' && model) scope = 'other_models:' + model
    if (harness === 'gemini-web') scope = geminiWebScope(model)
    if (harness === 'opencode') scope = fuelOf(model)
    return this.state.limits.filter(entry => entry.harness === harness && entry.slot === slot && (entry.scope === 'all' || entry.scope === scope))
  }

  // Only positively identified limits may change the provider. The normal Claude slot policy also handles ambiguous reports.
  // Signed-out slots are excluded. The legacy first slot applies if no slot has an explicit login.
  async bothLimited(model) { return await this.knownLimit(model) !== null }

  // null, or { resetAt } (ISO, null = unknown) when every usable slot has a live confirmed limit for this model: the earliest slot
  // that frees, a slot freeing when its last live limit ends. Used by dispatch to hold a delivery instead of calling the limited harness.
  async knownLimit(model) {
    // Audit F19: with no limit recorded on any slot the answer is null whatever the logins are; skip the stamp read.
    if (!ACCOUNT_SLOTS.some(slot => this.limitFor('claude', slot, model).length)) return null
    const stamps = await this.stamps('claude')
    const loggedIn = ACCOUNT_SLOTS.filter(slot => this.loggedInAt('claude', slot, stamps[slot]))
    return this.knownLimitForModel(model, loggedIn, this.now())
  }

  knownLimitForModel(model, loggedIn, now) {
    const usable = loggedIn.length ? loggedIn : ['1st']
    const resets = []
    for (const slot of usable) {
      const live = this.limitFor('claude', slot, model).filter(entry =>
        (entry.scopeConfirmed === true || entry.resetSource === 'usage' || parseLimitText(entry.text).scope === entry.scope)
        && (entry.resetAt === null || Date.parse(entry.resetAt) > now))
      if (!live.length) return null
      resets.push(Math.max(...live.map(entry => entry.resetAt === null ? Infinity : Date.parse(entry.resetAt))))
    }
    const at = Math.min(...resets)
    return { resetAt: Number.isFinite(at) ? new Date(at).toISOString() : null }
  }

  // Never refuses: with every slot limited for this scope, the earliest known reset wins.
  // Only logged-in slots are usable (a signed-out 1st never holds seats while the 2nd works); none: the 1st.
  async effectiveSlot(harness, model) { return (await this.resolveSlot(harness, model)).slot }

  // The slot and its stamp from ONE read of the slots' stamps.
  async resolveSlot(harness, model) {
    const stamps = await this.stamps(harness)
    const usable = ACCOUNT_SLOTS.filter(slot => stamps[slot] !== null && !this.signedOutEntry(harness, slot, stamps[slot]))
    const free = usable.find(slot => !this.limitFor(harness, slot, model).length)
    const reset = slot => Math.max(...this.limitFor(harness, slot, model).map(entry => entry.resetAt ? Date.parse(entry.resetAt) : Infinity))
    const slot = free ?? usable.sort((a, b) => reset(a) - reset(b))[0] ?? '1st'
    return { slot, stamp: stamps[slot] ?? null }
  }

  async selection(harness, model) {
    const { slot, stamp } = await this.resolveSlot(harness, model)
    return { slot, configurationRoot: this.root(harness, slot), stamp }
  }

  // A seat's own limit signal. The text decides scope and time first; the usage reading only fills what it lacks.
  // A Claude limit is read from the seat's text and the usage reading. A shared provider account or pool limit
  // comes from the provider's own result: resetAt as given, else one hour (harness-accounts.md "Provider account limits").
  async recordLimit({ harness, slot, model, text, quotaGroup, resetAt: given = null }) {
    if (harness !== 'claude') {
      if (!hasSlot(harness, slot)) throw fail('ACCOUNT_SLOT_INVALID')
      const known = typeof given === 'string' && this.trusted(given)
      let scope = 'all'
      if (harness === 'antigravity' && quotaGroup === 'third_party') scope = 'third_party'
      if (harness === 'cursor' && quotaGroup === 'Other Models') scope = 'other_models:' + (model ?? '')
      if (harness === 'gemini-web') scope = geminiWebScope(model) ?? 'all'
      if (harness === 'opencode') scope = fuelOf(model)
      if (!validScope(harness, scope)) throw fail('ACCOUNT_LIMIT_SCOPE_INVALID')
      // An assumed limit hit again right after it ended doubles: 1, 2, 4, then 6 h.
      const now = this.now(), key = `${harness}:${slot}:${scope}`, prior = this.assumed.get(key)
      const assumed = !prior || now > prior.until + ASSUMED_LIMIT_MS ? ASSUMED_LIMIT_MS : now < prior.until ? prior.ms : Math.min(prior.ms * 2, 6 * ASSUMED_LIMIT_MS)
      if (!known) this.assumed.set(key, { ms: assumed, until: now + assumed })
      const entry = { harness, slot, scope, scopeConfirmed: true, since: new Date(this.now()).toISOString(), limitId: randomUUID(),
        resetAt: new Date(known ? Date.parse(given) : now + assumed).toISOString(), resetSource: known ? 'provider' : 'assumed',
        text: String(text ?? '').slice(0, 300) }
      this.log(`BellTeam accounts: ${harness} ${slot} limited for ${scope} until ${entry.resetAt} (source ${entry.resetSource})`)
      await this.store(entry)
      this.arm(entry)
      return structuredClone(entry)
    }
    const parsed = parseLimitText(text, { now: this.now(), timeZone: this.timeZone })
    let scope = parsed.scope, resetAt = parsed.resetAt, resetSource = resetAt ? 'message' : null
    if (!scope || !resetAt) {
      const rows = await this.readUsage(this.root(harness, slot)).catch(() => [])
      const family = modelScope(model)
      const full = rows.filter(row => row.percent >= 100 && (row.scope === 'all' || row.scope === family))
      scope ??= full.some(row => row.scope === family) ? family : full.length ? 'all' : null
      const row = full.find(value => value.scope === scope)
      if (!resetAt && row?.resetsAt && this.trusted(row.resetsAt)) { resetAt = row.resetsAt; resetSource = 'usage' }
    }
    const scopeConfirmed = scope !== null
    scope ??= 'all'
    const entry = { harness, slot, scope, scopeConfirmed, since: new Date(this.now()).toISOString(), limitId: randomUUID(), resetAt, resetSource, text: String(text ?? '').slice(0, 300) }
    this.log(`BellTeam accounts: ${harness} ${slot} limited for ${scope} until ${resetAt ?? 'unknown'} (source ${resetSource ?? 'none'}, zone ${parsed.zone}, parsed ${parsed.parsedAt ?? 'none'}): ${entry.text}`)
    await this.store(entry)
    this.arm(entry)
    this.syncReread()
    return structuredClone(entry)
  }

  store(entry) {
    return this.update(state => {
      const prior = state.limits.find(value => this.key(value) === this.key(entry))
      return limitAfter(prior, 'RECORD') === 'limited' ? { ...state, limits: [...state.limits.filter(value => value !== prior), entry] } : state
    })
  }

  trusted(value) {
    const at = Date.parse(value), now = this.now()
    return at > now && at - now <= 8 * 86_400_000
  }

  key(entry) { return `${entry.harness}:${entry.slot}:${entry.scope}` }

  // retryMs: after a failed clear write the entry stays limited and the clear is retried later, never in a hot loop.
  arm(entry, retryMs = null) {
    if (!this.state.limits.includes(entry)) return
    const key = this.key(entry)
    if (this.resetTimers.has(key)) this.timers.clear(this.resetTimers.get(key))
    this.resetTimers.delete(key)
    if (!entry.resetAt) return
    const delay = retryMs ?? Date.parse(entry.resetAt) - this.now()
    const fire = () => {
      if (this.resetTimers.get(key) !== timer) return
      this.resetTimers.delete(key)
      if (!this.state.limits.includes(entry)) return
      if (Date.parse(entry.resetAt) > this.now()) return this.arm(entry)
      void this.clear(entry, 'RESET_TIME_REACHED').catch(error => {
        if (!retryMs) this.log(`BellTeam accounts: reset write failed, retrying every ${CLEAR_RETRY_MS / 1000}s: ${key} ${error?.code ?? 'UNKNOWN'}`)
        this.arm(entry, CLEAR_RETRY_MS)
      })
    }
    const timer = this.timers.set(fire, Math.max(0, Math.min(delay, MAX_TIMER_MS)))
    this.resetTimers.set(key, timer)
  }

  async clear(entry, exit = 'OWNER_RESET') {
    await this.update(state => {
      const limits = state.limits.filter(value => this.key(value) !== this.key(entry) || limitId(value) !== limitId(entry) || limitAfter(value, exit) !== 'free')
      return limits.length === state.limits.length ? state : { ...state, limits }
    })
    this.syncReread()
  }

  // Owner 2026-12-06: delete the login of an authenticated slot. Claude only: the other harnesses' credentials belong to their CLIs (Aiterm).
  // Seats already running keep the token in their env until they restart; the slot is not logged in from now, so no seat is placed on it.
  async removeLogin(harness, slot) {
    if (harness !== 'claude') throw fail('ACCOUNT_HARNESS_INVALID')
    if (!hasSlot(harness, slot)) throw fail('ACCOUNT_SLOT_INVALID')
    await this.seat('remove', this.tokenFile(harness, slot), join(this.root(harness, slot), '.credentials.json'))
    await this.update(state => ({ ...state, signedOut: state.signedOut.filter(entry => entry.harness !== harness || entry.slot !== slot) }))
    this.labels.delete(`${harness}:${slot}`)
    this.tokenStamps.delete(`${harness}:${slot}`)
    this.syncReread()
    this.emit(true)
    return { harness, slot, loggedIn: false }
  }

  async resetLimits(slot, observedLimits, harness = 'claude') {
    if (!ACCOUNT_SLOTS_OF[harness]) throw fail('ACCOUNT_HARNESS_INVALID')
    if (!hasSlot(harness, slot)) throw fail('ACCOUNT_SLOT_INVALID')
    if (!Array.isArray(observedLimits) || (harness !== 'cursor' && harness !== 'gemini-web' && observedLimits.length > SCOPES.size)) throw fail('ACCOUNT_LIMIT_RESET_INVALID')
    const observed = new Map()
    for (const entry of observedLimits) {
      if (!validScope(harness, entry?.scope) || typeof entry.limitId !== 'string'
        || !entry.limitId || entry.limitId.length > 80 || observed.has(entry.scope)) throw fail('ACCOUNT_LIMIT_RESET_INVALID')
      observed.set(entry.scope, entry.limitId)
    }
    const inSlot = entry => entry.harness === harness && entry.slot === slot
    const removed = []
    let remaining
    await this.update(state => {
      const limits = state.limits.filter(entry => {
        if (!inSlot(entry) || observed.get(entry.scope) !== limitId(entry) || limitAfter(entry, 'OWNER_RESET') !== 'free') return true
        removed.push(entry)
        return false
      })
      remaining = limits.filter(inSlot).map(publicLimit)
      return removed.length ? { ...state, limits } : state
    })
    for (const entry of removed) {
      const key = this.key(entry)
      if (this.state.limits.some(value => this.key(value) === key)) continue
      if (this.resetTimers.has(key)) this.timers.clear(this.resetTimers.get(key))
      this.resetTimers.delete(key)
    }
    this.syncReread()
    return { slot, clearedScopes: removed.map(entry => entry.scope), limits: remaining }
  }

  // Re-read usage while a slot is limited, including when capacity returns before the announced reset.
  syncReread() {
    const needsReread = this.state.limits.some(entry => entry.harness === 'claude') || this.state.signedOut.length > 0
    if (!needsReread && this.reread) { this.timers.clear(this.reread); this.reread = null }
    if (needsReread && !this.reread) this.reread = this.timers.set(() => { this.reread = null; void this.rereadLimits().then(() => this.refreshSignedOut({ probe: true })).finally(() => this.syncReread()) }, REREAD_MS)
  }

  async rereadLimits() {
    for (const entry of this.state.limits.filter(value => value.harness === 'claude')) {
      const rows = await this.readUsage(this.root(entry.harness, entry.slot)).catch(() => null)
      const matching = rows?.filter(value => value.scope === entry.scope)
      if (!matching?.length) continue
      if (matching.every(row => row.percent < 100)) {
        await this.clear(entry, 'USAGE_BELOW_FULL').catch(() => {})
        continue
      }
      const row = matching.find(value => value.percent >= 100)
      if (!entry.resetAt && row?.resetsAt && this.trusted(row.resetsAt)) {
        const next = { ...entry, resetAt: row.resetsAt, resetSource: 'usage' }, same = value => this.key(value) === this.key(entry) && limitId(value) === limitId(entry)
        await this.update(state => state.limits.some(same) ? { ...state, limits: state.limits.map(value => same(value) ? next : value) } : state)
          .then(() => this.arm(next), () => {})
      }
    }
  }

  // A turn in scope that ends done is an exit only for an entry whose reset time is unknown.
  async turnSucceeded(harness, slot, model, botId = null) {
    for (const entry of this.limitFor(harness, slot, model).filter(value => !value.resetAt)) await this.clear(entry, 'TURN_SUCCEEDED').catch(() => {})
    // harness-accounts.md "Signed-out self-exit by proof": a seat that ran this very token finished a turn after the mark.
    const login = botId === null ? null : this.state.logins[botId] ?? null, at = this.now()
    const proven = this.state.signedOut.filter(entry => entry.harness === harness && entry.slot === slot
      && login !== null && entry.stamp === login && Date.parse(entry.since) < at)
    if (!proven.length) return
    await this.update(state => {
      const signedOut = state.signedOut.filter(entry => !proven.some(value => value.stamp === entry.stamp && this.key(value) === this.key(entry)))
      return signedOut.length === state.signedOut.length ? state : { ...state, signedOut }
    }).then(() => { this.log(`BellTeam accounts: ${harness} ${slot} signed-out mark cleared: ${botId} finished a turn on the same token`); this.syncReread() }, () => {})
  }

  async list() {
    await this.refreshSignedOut()
    await this.refreshTokenStamps()
    const seats = Object.entries(this.state.seats).map(([botId, slot]) => ({ botId, harness: 'claude', slot }))
    const harnesses = []
    const claudeStamps = await this.stamps('claude')
    for (const harness of ACCOUNT_HARNESSES) {
      const slots = []
      for (const slot of ACCOUNT_SLOTS_OF[harness]) {
        const limits = this.state.limits.filter(entry => entry.harness === harness && entry.slot === slot).map(publicLimit)
        // Non-Claude account login belongs to HarnessAuth; this port lists only recorded limits.
        if (harness !== 'claude') { slots.push({ slot, loggedIn: null, signedOutAt: null, label: null, history: 'shared', limits, seats: [] }); continue }
        const loggedIn = this.loggedInAt(harness, slot, claudeStamps[slot])
        const history = slot === '1st' ? 'shared' : await present(join(this.root(harness, slot), 'projects'))
          .then(entry => !entry || entry.isSymbolicLink() ? 'shared' : 'separate', () => 'shared')
        const signedOutAt = this.state.signedOut.find(entry => entry.harness === harness && entry.slot === slot)?.since ?? null
        slots.push({ slot, loggedIn, signedOutAt, label: loggedIn ? await this.label(harness, slot) : null, history, limits,
          seats: seats.filter(seat => seat.harness === harness && seat.slot === slot).map(seat => seat.botId) })
      }
      const scopes = [...new Set(this.state.limits.filter(entry => entry.harness === harness).map(entry => entry.scope))]
      const allLimited = scopes.flatMap(scope => {
        const model = scope === 'all' ? '' : harness === 'opencode' ? fuelProvider(scope) + '/' : scope.replace(/^(?:other_models|model):/u, '')
        const entries = ACCOUNT_SLOTS_OF[harness].map(slot => this.limitFor(harness, slot, model))
        if (entries.some(list => !list.length)) return []
        const known = entries.flat().map(entry => entry.resetAt).filter(Boolean).sort()
        return [{ scope, earliestResetAt: known[0] ?? null }]
      })
      const row = { harness, slots, allLimited }
      if (harness === 'claude') {
        const loggedIn = slots.filter(slot => slot.loggedIn).map(slot => slot.slot)
        const now = this.now()
        row.knownLimited = [...SCOPES].flatMap(scope => {
          const limit = this.knownLimitForModel(scope, loggedIn, now)
          return limit ? [{ scope, resetAt: limit.resetAt }] : []
        })
      }
      harnesses.push(row)
    }
    // shortcut: `rules: []` stays for clients that still read it; drop it once Web, Apple and Windows remove the switch.
    return { harnesses, rules: [] }
  }
}

function later(a, b) {
  if (!a || !b) return a ?? b ?? null
  return Date.parse(b) > Date.parse(a) ? b : a
}
