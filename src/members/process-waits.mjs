// Lease-based background command wait (docs/architecture/modules/members/process-waits.md). Parent-hosted beside BotScheduler.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { validConnect } from '../schedule-definition.mjs'
import { tokyoMaintenanceDate } from '../scheduler.mjs'
import { createRunner } from '../diagrams/runner.mjs'
import machine from './process-wait.machine.json' with { type: 'json' }

const MAX_MINUTES = 1440
const RETAIN_MS = 24 * 60 * 60 * 1000
const ACTIVE = ['connecting', 'running', 'needs_decision']
const LIVE = [...ACTIVE, 'settling']
// A remove for a target that was never added counts as settled (R4).
const NEVER_ADDED = /NOT_FOUND|NOT_ADDED|NOT_CONNECTED/i
// Lattice answers a missing connection as code CONNECTION_INVALID with the cause only in message/detail.reason, so all three are read.
const refusalText = out => [out.reason, out.value?.result?.message, out.value?.result?.detail?.reason].filter(Boolean).join(' ')
const fail = (code, status) => Object.assign(new Error(code), { code, status })
const tailOf = (stdout = '', stderr = '') => (stdout.trim() || stderr.trim()).split('\n').slice(-20).join('\n').slice(-4096)

// record.status is the saved value of the machine; its time limits stay on the tick, so no timers here.
const NO_TIMERS = { now: Date.now, setTimer: () => null, clearTimer: () => {} }
function nextState(status, type) {
  const runner = createRunner(machine, { clock: NO_TIMERS, saved: { id: machine.id, version: machine.version, value: status, timers: [] } })
  runner.send({ type })
  return runner.value
}

export class ProcessWaitHost {
  constructor({ file, registry, messenger, runLattice, runCommand, paused = () => false, bootId = randomUUID(), now = () => new Date(), killGroup = defaultKillGroup, log = line => process.stderr.write(line + '\n'), intervalMs = 15_000 }) {
    Object.assign(this, { file, registry, messenger, runLattice, runCommand, paused, bootId, now, killGroup, log, intervalMs })
    this.jobs = new Map()
    this.adding = new Map()
    this.busy = new Set()
    this.timer = null
    this.stopping = false
    this.records = new Map(load(file).map(record => [record.id, record]))
  }

  start() { if (!this.timer) this.timer = setInterval(() => this.tick().catch(error => this.log(`BellTeam process-wait error: ${error.message}`)), this.intervalMs) }
  stop() { clearInterval(this.timer); this.timer = null }

  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify([...this.records.values()], null, 2))
    renameSync(tmp, this.file)
  }

  move(record, event, patch = {}) {
    const from = record.status
    // "Listed" decides, not a changed value: EXTENDED keeps running as running.
    if (!machine.states[from]?.on?.[event]) return
    const to = nextState(from, event)
    Object.assign(record, patch, { status: to, revision: (record.revision ?? 0) + 1 })
    this.save()
    // One structured line per transition (A6a); never the command or its output.
    this.log(JSON.stringify({ processWait: record.id, ownerId: record.ownerId, from, to, pgid: record.pgid, leaseCount: record.leaseCount, settleAttempts: record.settleAttempts, told: record.told, latticeOutcome: record.lastLatticeOutcome, elapsedSec: elapsed(record, this.now()), reason: record.reason }))
  }

  async startWait({ ownerId, fork, clone, name, command, checkAfterMinutes, connect }) {
    if (fork) throw fail('PROCESS_WAIT_FORK_FORBIDDEN', 403)
    if (this.paused()) throw fail('AI_GLOBAL_PAUSED', 423)
    if (typeof name !== 'string' || !name.length || name.length > 100) throw fail('PROCESS_WAIT_INVALID', 400)
    if (typeof command !== 'string' || !command.length || command.length > 8000) throw fail('PROCESS_WAIT_INVALID', 400)
    if (!Number.isInteger(checkAfterMinutes) || checkAfterMinutes < 1) throw fail('PROCESS_WAIT_INVALID', 400)
    if (!validConnect(connect)) throw fail('PROCESS_WAIT_CONNECT_REQUIRED', 400)
    // Only a wait on the clone's own task belongs to it (cancelClone, clone_stopped, Lattice process_wait_own); any other is saved as the main seat's and outlives the clone.
    const own = clone?.taskKeys.includes(`${connect.project}/${connect.plan}/${connect.task}`)
    const bot = this.registry.get(ownerId)
    if (!bot) throw fail('BOT_NOT_FOUND', 404)
    const now = this.now()
    const record = { id: `pw-${randomUUID()}`, name, ownerId, bootId: this.bootId, startedAt: now.toISOString(), checkAfter: addMinutes(now, checkAfterMinutes), leaseCount: 1, revision: 0, connect: { ...connect }, command, pgid: null, status: 'connecting', told: false, settleAttempts: 0, lastLatticeOutcome: null, tail: '', project: bot.project, ...(own && { cloneId: clone.cloneId, ...(!bot.terminalId && { cwd: clone.cloneDir }) }) }
    this.records.set(record.id, record)
    this.save()
    // A stop that arrives while the add is in flight is applied here, instead of spawning.
    const { promise: done, resolve } = Promise.withResolvers()
    const adding = { done, stop: null }
    this.adding.set(record.id, adding)
    try {
      return await this.connectAndSpawn(record, adding, () => this.runLattice(ownerId, connect.project, ['todo', 'connect', 'condition', 'add', '--plan', connect.plan, '--task', connect.task, '--to', `schedule:${record.id}`, '--reason', name]))
    } finally { this.adding.delete(record.id); resolve() }
  }

  async connectAndSpawn(record, adding, add) {
    const added = await add()
    if (added.ok && this.stopping) {
      this.move(record, 'END', { terminalOutcome: 'interrupted', reason: 'body_restarted', settleAction: 'remove', endedAt: this.now().toISOString() })
      return { wait: view(record, this.now()) }
    }
    if (added.ok && adding.stop) {
      this.move(record, 'END', { ...adding.stop, settleAction: 'remove', endedAt: this.now().toISOString() })
      if (!adding.deferSettle) await this.settle(record)
      return { wait: view(record, this.now()) }
    }
    if (added.ok) {
      this.move(record, 'ADDED')
      this.spawn(record)
      return { wait: view(record, this.now()) }
    }
    if (added.outcome === 'not_accepted') {
      this.records.delete(record.id)
      this.save()
      throw fail('PROCESS_WAIT_CONNECT_FAILED', 409)
    }
    // Unknown: no spawn; settle by removing a target that may or may not exist (R4).
    this.move(record, 'END', { terminalOutcome: 'failed', reason: 'connect_unknown', settleAction: 'remove' })
    this.settle(record).catch(error => this.log(error.message))
    throw Object.assign(fail('PROCESS_WAIT_CONNECT_UNKNOWN', 502), { waitId: record.id })
  }

  spawn(record) {
    const controller = new AbortController()
    const job = { controller, terminal: null }
    this.jobs.set(record.id, job)
    job.completion = Promise.resolve()
      .then(() => this.runCommand({ command: record.command, cwd: record.cwd ?? record.project, project: record.project, signal: controller.signal, onSpawn: pid => { record.pgid = pid; this.save() } }))
      // An abort we requested rejects with ABORT_ERR; that is not output, so keep the tail empty.
      .catch(error => ({ code: null, signal: null, stdout: '', stderr: controller.signal.aborted ? '' : error.message, spawnError: !controller.signal.aborted }))
      .then(result => this.exited(record, job, result))
    return job
  }

  async exited(record, job, result) {
    this.jobs.delete(record.id)
    if (!ACTIVE.includes(record.status)) return result
    const patch = { exitCode: result.code ?? null, signal: result.signal ?? null, endedAt: this.now().toISOString(), tail: tailOf(result.stdout, result.stderr) }
    if (job.terminal) this.move(record, 'END', { ...patch, ...job.terminal, settleAction: 'remove' })
    else if (result.code === 0) this.move(record, 'END', { ...patch, terminalOutcome: 'completed', settleAction: 'resolve', reason: 'exit_0' })
    else this.move(record, 'END', { ...patch, terminalOutcome: 'failed', settleAction: 'remove', reason: result.spawnError ? 'spawn_error' : result.signal ? `signal_${result.signal}` : `exit_${result.code}` })
    if (!job.deferSettle) await this.settle(record)
    return result
  }

  // Kill the live group (if any) and settle; the job's exit path writes the settling state with this terminal.
  async terminate(record, terminal, { deferSettle = false } = {}) {
    const adding = this.adding.get(record.id)
    if (adding) {
      adding.stop = terminal
      adding.deferSettle = deferSettle
      // With deferSettle the add is not awaited: it is itself a Lattice write that an exchange may hold.
      if (deferSettle) return true
      await adding.done
      return true
    }
    const job = this.jobs.get(record.id)
    if (!job) return null
    job.terminal = terminal
    job.deferSettle = deferSettle
    job.controller.abort()
    const result = await job.completion
    return result?.stopConfirmed ?? true
  }

  // deferSettle leaves the Lattice write to the next tick().
  async cancelRecord(record, reason, told, { deferSettle = false } = {}) {
    const terminal = { terminalOutcome: 'cancelled', reason, told }
    const confirmed = await this.terminate(record, terminal, { deferSettle })
    if (confirmed === null && ACTIVE.includes(record.status)) {
      this.move(record, 'END', { ...terminal, settleAction: 'remove', endedAt: this.now().toISOString() })
      if (!deferSettle) await this.settle(record)
      return true
    }
    return confirmed
  }

  owned(ownerId, id) {
    const record = this.records.get(id)
    if (!record || record.ownerId !== ownerId) throw fail('PROCESS_WAIT_NOT_FOUND', 404)
    return record
  }

  list({ ownerId, includeClosed = false }) {
    const now = this.now()
    return { waits: [...this.records.values()].filter(r => r.ownerId === ownerId && (includeClosed || r.status !== 'closed')).map(r => view(r, now, this.jobs.has(r.id))) }
  }

  async extend({ ownerId, fork, id, checkAfterMinutes }) {
    if (fork) throw fail('PROCESS_WAIT_FORK_FORBIDDEN', 403)
    if (!Number.isInteger(checkAfterMinutes) || checkAfterMinutes < 1) throw fail('PROCESS_WAIT_INVALID', 400)
    const record = this.owned(ownerId, id)
    if (!['running', 'needs_decision'].includes(record.status) || !this.jobs.has(id)) throw fail('PROCESS_WAIT_NOT_EXTENDABLE', 409)
    this.move(record, 'EXTENDED', { checkAfter: addMinutes(this.now(), checkAfterMinutes), leaseCount: record.leaseCount + 1, decisionRequestedAt: null, decisionNotified: false })
    return { wait: view(record, this.now(), true) }
  }

  async cancel({ ownerId, fork, id, reason }) {
    if (fork) throw fail('PROCESS_WAIT_FORK_FORBIDDEN', 403)
    const record = this.owned(ownerId, id)
    if (!ACTIVE.includes(record.status)) throw fail('PROCESS_WAIT_NOT_ACTIVE', 409)
    const stopConfirmed = await this.cancelRecord(record, reason || 'cancelled by owner', true)
    return { id, status: record.status, stopConfirmed }
  }

  cancelOwner(ownerId) {
    return Promise.all([...this.records.values()].filter(r => r.ownerId === ownerId && ACTIVE.includes(r.status)).map(r => this.cancelRecord(r, 'bot_deleted', true)))
  }

  // seat-clones stops a clone's writers before capturing its folder; false = a command may still be writing.
  async cancelClone({ ownerId, cloneId }) {
    if (!cloneId) throw fail('PROCESS_WAIT_INVALID', 400)
    const confirms = await Promise.all([...this.records.values()].filter(r => r.ownerId === ownerId && r.cloneId === cloneId && ACTIVE.includes(r.status)).map(r => this.cancelRecord(r, 'clone_stopped', true)))
    return { stopConfirmed: confirms.every(confirmed => confirmed !== false) }
  }

  // Lattice told us these connected tasks ended (R6): cancel only waits still active.
  // This runs inside a lattice root call, so it must not wait for a new Lattice write (a module exchange holds it).
  async taskEnded(ids) {
    const accepted = []
    for (const id of ids) {
      const record = this.records.get(id)
      if (!record || !ACTIVE.includes(record.status)) continue
      accepted.push(id)
      await this.cancelRecord(record, 'task_ended', true, { deferSettle: true })
    }
    return { accepted }
  }

  // Global AI pause: kill every group; the settling notice retries after resume.
  async interruptAll() {
    const confirms = await Promise.all([...this.records.values()].filter(r => ACTIVE.includes(r.status)).map(async record => {
      const terminal = { terminalOutcome: 'interrupted', reason: 'global_pause', told: false }
      const confirmed = await this.terminate(record, terminal)
      if (confirmed === null) this.move(record, 'END', { ...terminal, settleAction: 'remove', endedAt: this.now().toISOString() })
      return confirmed !== false
    }))
    return confirms.every(Boolean)
  }

  // Body stop: kill every live group and only record it; the next boot's tick() settles and notifies.
  async shutdown() {
    this.stopping = true
    await Promise.all([...this.jobs].map(async ([id, job]) => {
      job.terminal ??= { terminalOutcome: 'interrupted', reason: 'body_restarted', told: false }
      job.controller.abort()
      const result = await job.completion
      if (result?.stopConfirmed === false) this.log(`BellTeam process-wait stop unconfirmed: ${id}`)
    }))
  }

  // Never re-run: a wait from an earlier boot kills its leftover group and settles as interrupted (A1).
  async reconcileBoot() {
    for (const record of this.records.values()) {
      if (!ACTIVE.includes(record.status) || record.bootId === this.bootId) continue
      if (record.pgid) await this.killGroup(record.pgid).catch(error => this.log(error.message))
      this.move(record, 'END', { terminalOutcome: 'interrupted', reason: 'body_restarted', settleAction: 'remove', told: false, endedAt: this.now().toISOString() })
    }
  }

  readSchedules() {
    return [...this.records.values()].filter(r => LIVE.includes(r.status)).map(r => ({ id: r.id, name: r.name, enabled: true, nextRunAt: r.checkAfter, source: 'process_wait', waitState: r.status, ownerId: r.ownerId, leaseCount: r.leaseCount, startedAt: r.startedAt, connect: r.connect, ...(r.cloneId && { cloneId: r.cloneId }) }))
  }

  async tick() {
    if (this.paused() || this.stopping) return
    const now = this.now()
    for (const record of [...this.records.values()]) {
      if (record.status === 'settling') await this.settle(record)
      else if (record.status === 'running' && Date.parse(record.checkAfter) <= now.getTime() && this.jobs.has(record.id)) await this.leaseExpired(record)
      else if (record.status === 'needs_decision' && !record.decisionNotified) await this.notifyDecision(record)
      else if (record.status === 'closed' && tokyoMaintenanceDate(now) && Date.parse(record.endedAt) <= now.getTime() - RETAIN_MS) { this.records.delete(record.id); this.save() }
    }
  }

  // One lease-expiry handling per wait: the interval ticks again while `todo show` or the notice is still pending (F56).
  // The key is separate from settle's, so exit and cancel never wait for it.
  async holdingLease(record, work) {
    const key = `lease:${record.id}`
    if (this.busy.has(key)) return
    this.busy.add(key)
    try { await work(record.leaseCount) } finally { this.busy.delete(key) }
  }

  leaseExpired(record) {
    return this.holdingLease(record, async leaseCount => {
      const { project, plan, task } = record.connect
      const shown = await this.runLattice(record.ownerId, project, ['todo', 'show', '--plan', plan, '--task', task])
      // An exit, cancel, pause or extend during the await wins over this stale expiry.
      if (this.paused() || this.stopping || record.status !== 'running' || record.leaseCount !== leaseCount || !this.jobs.has(record.id)) return
      if (['done', 'retired'].includes(shown.value?.result?.state?.status) || shown.reason === 'NOTE_TASK_NOT_FOUND') return void await this.cancelRecord(record, 'task_ended', true)
      // The process is never signalled; the connection stays open and ownerId decides (A2).
      this.move(record, 'EXPIRED', { decisionRequestedAt: this.now().toISOString(), decisionNotified: false })
      await this.sendDecisionNotice(record, leaseCount)
    })
  }

  notifyDecision(record) {
    return this.holdingLease(record, leaseCount => this.sendDecisionNotice(record, leaseCount))
  }

  async sendDecisionNotice(record, leaseCount) {
    try {
      if (natural(this.registry.get(record.ownerId))) await this.messenger.sendmessage({ from: 'scheduler', target: replyTo(record), message: `「${record.name}」の待ち時間が過ぎたが、処理はまだ動いている（経過${elapsed(record, this.now())}秒、延長${record.leaseCount - 1}回）。止めてはいない。待ち続けるなら待ち時間を延ばし、やめるなら待ちを取り消してほしい。` })
      else await this.messenger.sendmessage({ from: 'scheduler', target: replyTo(record), message: `[BellTeam process wait ${record.id}] 「${record.name}」は期限（${record.checkAfter}）を過ぎてもまだ動いている（経過${elapsed(record, this.now())}秒、延長${record.leaseCount - 1}回）。止めてはいない。続けるなら extend_process_wait、やめるなら cancel_process_wait を呼ぶ。出力の末尾は list_process_waits で見る。` })
      if (record.status !== 'needs_decision' || record.leaseCount !== leaseCount) return
      record.decisionNotified = true
      this.save()
    } catch (error) { this.log(`BellTeam process-wait notice failed: ${error.message}`) }
  }

  // Retried every tick until Lattice is settled AND the owner was told (R1).
  async settle(record) {
    if (this.busy.has(record.id) || record.status !== 'settling' || this.paused() || this.stopping) return
    this.busy.add(record.id)
    try {
      record.settleAttempts += 1
      // Once only: a task its owner already closed needs no notice (a failed show fails open and notifies).
      if (!record.told && record.reason !== 'connect_unknown' && record.connect && this.registry.get(record.ownerId)) {
        const { project, plan, task } = record.connect
        const shown = await this.runLattice(record.ownerId, project, ['todo', 'show', '--plan', plan, '--task', task])
        if (shown.reason === 'NOTE_TASK_NOT_FOUND') Object.assign(record, { told: true, latticeDone: true, lastLatticeOutcome: 'NOTE_TASK_NOT_FOUND' })
        else if (['done', 'retired'].includes(shown.value?.result?.state?.status)) record.told = true
      }
      if (!record.latticeDone) {
        const { project, plan, task } = record.connect
        const base = ['todo', 'connect', 'condition', record.settleAction, '--plan', plan, '--task', task, '--to', `schedule:${record.id}`]
        const args = record.settleAction === 'resolve'
          ? [...base, '--message', `process wait ${record.id}: exit 0 (elapsed ${elapsed(record, this.now())}s, leases ${record.leaseCount})`]
          : [...base, '--reason', record.reason]
        const out = await this.runLattice(record.ownerId, project, args)
        record.lastLatticeOutcome = out.ok ? 'ok' : out.reason ?? 'failed'
        // A remove of a never-added target and a resolve of a vanished connection both have nothing left to settle.
        record.latticeDone = out.ok || (record.settleAction === 'remove' ? NEVER_ADDED : /connection_not_found/).test(refusalText(out))
      }
      if (!record.told && this.registry.get(record.ownerId)) {
        try { await this.messenger.sendmessage({ from: 'scheduler', target: replyTo(record), message: finalNotice(record, this.now(), natural(this.registry.get(record.ownerId))) }); record.told = true }
        catch (error) { this.log(`BellTeam process-wait notice failed: ${error.message}`) }
      } else if (!record.told) record.told = true
      if (record.latticeDone && record.told) this.move(record, 'SETTLED', { endedAt: record.endedAt ?? this.now().toISOString() })
      else this.save()
    } finally { this.busy.delete(record.id) }
  }
}

// A clone's notice goes to the clone; conversation falls back to the main seat after the fold.
const replyTo = record => record.cloneId ? `${record.ownerId}#${record.cloneId}` : record.ownerId

// A gemini-web seat gets pure natural language: no [BellTeam ...] tag, no exit-code or reason-code syntax.
const natural = bot => bot?.harness === 'gemini-web'

function finalNotice(record, now, plain = false) {
  const head = `${plain ? '' : `[BellTeam process wait ${record.id}] `}「${record.name}」`
  const facts = `経過${elapsed(record, now)}秒、延長${record.leaseCount - 1}回`
  const connection = record.latticeDone ? '' : '（工程表の接続の更新は再試行中）'
  if (record.terminalOutcome === 'completed') {
    const { connect } = record
    const resume = connect ? `\n他の操作（マージ・編集・確認など）をする前に、まず Lattice で ${connect.project}/${connect.plan}/${connect.task} を todo start してから作業を再開すること。` : ''
    return `${head}が${plain ? '正常に' : '終了コード0で'}終わった（${facts}）。\n${record.tail}${resume}`
  }
  if (record.reason === 'body_restarted') return `${head}は本体の再起動で中断した。再実行はしていない（${facts}）。接続は外す${connection}。`
  if (record.reason === 'global_pause') return `${head}はAI全体停止で中断した。再実行はしていない（${facts}）。`
  if (record.reason === 'connect_unknown') return `${head}は工程表への接続が確認できず、${plain ? '処理を始めなかった' : 'コマンドを実行しなかった'}。`
  return `${head}が失敗した（${plain ? '' : `${record.reason}、`}${facts}）。\n${record.tail}`
}

const elapsed = (record, now) => Math.max(0, Math.round(((record.endedAt ? Date.parse(record.endedAt) : now.getTime()) - Date.parse(record.startedAt)) / 1000))
const addMinutes = (now, minutes) => new Date(now.getTime() + Math.min(minutes, MAX_MINUTES) * 60_000).toISOString()

function view(record, now, pidAlive = false) {
  const { id, name, status, terminalOutcome = null, startedAt, checkAfter, leaseCount, pgid, exitCode = null, signal = null, reason = null, settleAttempts, lastLatticeOutcome, told, tail, connect } = record
  return { id, name, status, terminalOutcome, startedAt, elapsedSec: elapsed(record, now), checkAfter, leaseCount, pidAlive, pgid, exitCode, signal, reason, settleAttempts, lastLatticeOutcome, told, tail, connect, ...(record.cloneId && { cloneId: record.cloneId }) }
}

function load(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

export async function defaultKillGroup(pgid) {
  const send = signal => { try { process.kill(-pgid, signal) } catch (error) { if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error } }
  send('SIGTERM')
  await new Promise(resolve => setTimeout(resolve, 250))
  send('SIGKILL')
}
