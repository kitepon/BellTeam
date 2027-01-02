import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runtimeEnvironment } from './runtime-home.mjs'
import { createSeatProcessRunner } from './seat-process.mjs'
import { createRunner } from './diagrams/runner.mjs'
import commandRunMachine from './members/command-run.machine.json' with { type: 'json' }
import { scheduleDeadline } from './schedule-definition.mjs'
import { scheduleRevision } from './schedule-mutations.mjs'

import { completedThroughlineTurns, NIGHTLY_RESTART_TURNS } from './throughline-context.mjs'

const MAINTENANCE_HOUR = 3
const STOPPED = ['AI_GLOBAL_PAUSED', 'BOT_STOPPED', 'BODY_STOPPING']
const RETIRED_SCHEDULE_RETENTION_MS = 24 * 60 * 60 * 1000
const NIGHTLY_RESTART_CONCURRENCY = 8
const SELF_REMOVED_TTL_MS = 24 * 60 * 60 * 1000
const SELF_REMOVED_MAX = 1000
const COMMAND_OUTPUT_LIMIT = 1024 * 1024
const TOKYO_TIME_ZONE = 'Asia/Tokyo'
const SCHEDULE_INPUT = ['id', 'name', 'kind', 'at', 'expression', 'timezone', 'command', 'prompt', 'notify', 'until', 'intervalDays', 'startDate', 'time', 'intervalHours', 'startHour', 'endHour', 'minute']

export class BotScheduler {
  constructor({ registry, messenger, transport = null, intervalMs = 15_000, completedTurns = completedThroughlineTurns, runCommand = runShellCommand, paused = () => false, assertWorkAllowed = () => {}, admitWork = null, membersAdmission = transport?.membersAdmission ?? null, moduleOperations = null, lattice = null, processWaits = null, now = () => new Date() }) {
    this.registry = registry
    this.messenger = messenger
    this.runCommand = runCommand
    this.transport = transport
    this.intervalMs = intervalMs
    this.timer = null
    this.running = false
    this.completedTurns = completedTurns
    this.maintenanceDate = null
    this.paused = paused
    this.assertWorkAllowed = assertWorkAllowed
    this.moduleOperations = moduleOperations
    // Lazy: the scheduler is built before the lattice facade (application-services).
    this.lattice = lattice
    // Lazy like lattice: the process-wait host is built after the scheduler.
    this.processWaits = processWaits
    this.now = now
    this.selfRemoved = new Map()
    this.membersAdmission = membersAdmission
    this.admitWork = admitWork ?? (() => () => this.assertWorkAllowed())
    this.commandJobs = new Set()
    this.stopping = false
    this.currentRun = null
    this.afterTurnRun = null
    this.afterTurnBots = new Set()
    this.afterTurnAll = false
    this.turnUnsubscribe = null
    this.scheduleUnsubscribe = null
  }

  start() {
    if (this.timer) return
    if (this.transport?.watchCurrentTurn) {
      this.turnUnsubscribe = this.transport.watchCurrentTurn(({ botId }) => this.requestAfterTurn(botId))
      // The changed Bots only (all when the event names none).
      this.scheduleUnsubscribe = this.registry.watch?.(change => change?.all !== true && change?.botIds?.length
        ? change.botIds.forEach(id => this.requestAfterTurn(id)) : this.requestAfterTurn())
      this.requestAfterTurn()
    }
    this.runDue().catch(reportError)
    this.timer = setInterval(() => this.runDue().catch(reportError), this.intervalMs)
  }

  stop() {
    clearInterval(this.timer)
    this.timer = null
    this.turnUnsubscribe?.()
    this.scheduleUnsubscribe?.()
    this.turnUnsubscribe = this.scheduleUnsubscribe = null
  }

  requestAfterTurn(botId) {
    if (botId) this.afterTurnBots.add(botId)
    else this.afterTurnAll = true
    if (!this.afterTurnRun) {
      this.afterTurnRun = Promise.resolve().then(async () => {
        while (this.afterTurnAll || this.afterTurnBots.size) {
          const botIds = this.afterTurnAll ? null : [...this.afterTurnBots]
          this.afterTurnAll = false
          this.afterTurnBots.clear()
          await this.runAfterTurn(botIds)
        }
      }).finally(() => { this.afterTurnRun = null })
      this.afterTurnRun.catch(reportError)
    }
    return this.afterTurnRun
  }

  async runAfterTurn(botIds = null) {
    if (this.paused()) return
    return this.withOperationContext(async options => {
      await this.refreshRoster(options)
      const bots = botIds ? botIds.map(id => this.registry.get(id)).filter(Boolean) : [...this.registry.values()]
      // A run for every Bot (any roster change names none) reads them in one call, as the due check does; a Bot the answer leaves out is read alone.
      // A row changed since this read is refused by the claim's expectedRevision, and its own change starts the next run.
      let listed = new Map()
      if (!botIds) {
        try { listed = new Map((await this.registry.listAllSchedules?.(options) ?? []).map(item => [item.id, item.schedules])) }
        catch (error) {
          if (STOPPED.includes(error.code) || error.code === 'MEMBERS_NOT_ACCEPTED') return
          reportError(error)
        }
      }
      for (const bot of bots) {
        try {
          for (const schedule of listed.get(bot.id) ?? await this.registry.listSchedules(bot.id, options)) {
            if (schedule.kind !== 'after_turn' || !schedule.enabled) continue
            const observedTurn = this.transport.currentTurn(bot.id)
            if (observedTurn.state === 'unknown') continue
            const check = this.admitWork()
            check()
            const claimed = await this.registry.claimAfterTurn({ botId: bot.id, scheduleId: schedule.id,
              expectedRevision: scheduleRevision(schedule), expectedAfterTurn: schedule.afterTurn, observedTurn, ranAt: new Date().toISOString() }, options)
            if (!claimed) continue
            try {
              check()
              this.assertNotStopping()
            } catch (error) {
              // Nothing was sent yet: wait for a turn end again, as a once is re-armed. The claim keeps the revision.
              if (STOPPED.includes(error.code)) await this.enableAfterDisable(bot, claimed, { options, bumps: 0 })
              throw error
            }
            await this.dispatchBotSchedule(bot, claimed, options)
          }
        } catch (error) {
          if (STOPPED.includes(error.code) || error.code === 'MEMBERS_NOT_ACCEPTED') return
          reportError(error)
        }
      }
    })
  }

  // The members projection already holds every committed roster change; only a stale view re-reads (F7).
  refreshRoster(options) {
    return (this.registry.readCached ?? this.registry.refresh).call(this.registry, options)
  }

  async runDue(now = new Date()) {
    if (this.running || this.paused() || this.stopping) return
    this.running = true
    let release
    this.currentRun = new Promise(resolve => { release = resolve })
    const maintenanceDate = tokyoMaintenanceDate(now)
    const runMaintenance = Boolean(maintenanceDate && maintenanceDate !== this.maintenanceDate)
    const cutoffMs = now.getTime() - RETIRED_SCHEDULE_RETENTION_MS
    let maintenanceClaimed = false
    try {
      await this.withOperationContext(async options => {
        await this.refreshRoster(options)
        const sources = [this.registry]
        const retiredByOwner = new Map()
        for (const registry of sources) {
          // One read for every owner; an owner it leaves out (unreadable file, older members child, a plain registry) is read alone as before.
          const listed = new Map((await registry.listAllSchedules?.(options) ?? []).map(item => [item.id, item.schedules]))
          for (const owner of [...registry.values()]) {
            for (const schedule of listed.get(owner.id) ?? await registry.listSchedules(owner.id, options)) {
              if (!schedule.enabled) {
                if (runMaintenance && typeof registry.removeSchedule === 'function') {
                  const action = retiredScheduleAction(schedule, cutoffMs)
                  if (action) {
                    if (!retiredByOwner.has(owner.id)) retiredByOwner.set(owner.id, { owner, registry, items: [] })
                    retiredByOwner.get(owner.id).items.push({ schedule, action })
                  }
                }
                continue
              }
              const expiredDeadline = schedule.command && schedule.kind !== 'once' && (schedule.connect || schedule.notify === 'result')
                ? expiredScheduleDeadline(schedule, now) : null
              if (expiredDeadline === null && (!schedule.nextRunAt || new Date(schedule.nextRunAt) > now)) continue
              let claimed
              try {
                if (this.stopping) return
                const check = this.admitWork()
                check()
                if (expiredDeadline !== null) {
                  await this.dispatchBotSchedule(owner, schedule, { ...options, expiredDeadline })
                  continue
                }
                // A claim compares revision and nextRunAt: one whose answer was lost is safe to ask again on a later tick.
                claimed = await registry.claimDue({ botId: owner.id,
                  scheduleId: schedule.id, expectedRevision: scheduleRevision(schedule), expectedNextRunAt: schedule.nextRunAt,
                  ranAt: now.toISOString() }, options)
                if (!claimed) continue
                try {
                  check()
                  this.assertNotStopping()
                } catch (error) {
                  // Nothing was sent yet: a once stopped here stays due for the resume. A claim keeps the revision.
                  if (claimed.kind === 'once' && STOPPED.includes(error.code)) await this.enableAfterDisable(owner, claimed, { options, bumps: 0 })
                  throw error
                }
                await this.dispatchBotSchedule(owner, claimed, options)
              } catch (error) {
                if (STOPPED.includes(error.code) || error.code === 'MEMBERS_NOT_ACCEPTED') return
                // Consumption precedes dispatch; an unknown grant or dispatch is never replayed.
                reportError(error)
              }
            }
          }
        }
        if (runMaintenance) {
          this.maintenanceDate = maintenanceDate
          maintenanceClaimed = true
          await this.pruneRetiredSchedules(retiredByOwner, options)
        }
      })
      // After the due schedules are claimed, so the nightly check never delays them (F44).
      if (maintenanceClaimed) await this.runNightlySessionRestarts()
    } finally {
      this.running = false
      this.currentRun = null
      release()
    }
  }

  // Still paused: skip only repeating schedules already overdue at this OFF request; a missed once runs after it.
  // Later, newly created requests with past dates retain ordinary scheduler behavior.
  async prepareResume(at) {
    await this.currentRun
    return this.withOperationContext(async options => {
      for (const [kind, registry] of [['bot', this.registry]]) {
        if (!registry) continue
        await registry.refresh(options)
        for (const owner of [...registry.values()]) {
          for (const schedule of await registry.listSchedules(owner.id, options)) {
            if (schedule.kind !== 'once' && schedule.enabled && schedule.nextRunAt && new Date(schedule.nextRunAt) <= at)
              await registry.skipDue({ botId: owner.id, scheduleId: schedule.id,
                expectedRevision: scheduleRevision(schedule), expectedNextRunAt: schedule.nextRunAt, ranAt: at.toISOString() }, options)
          }
        }
      }
    })
  }

  withOperationContext(operation, context) {
    const enter = () => {
      if (this.moduleOperations) return this.moduleOperations.withContext(operation, context)
      if (!this.membersAdmission) return operation(context ?? {})
      return this.membersAdmission.withLease(lease => operation({ membersLease: lease }), { lease: context?.membersLease })
    }
    // A fresh run reserves inside members admission once open (as HTTP reads do) instead of being refused and lost.
    return !context && this.membersAdmission?.whenOpen ? this.membersAdmission.whenOpen(enter) : enter()
  }

  // manual is a flag beside options so the accepted operation context is passed on as the same object (its identity is checked).
  // A stopping Body sends and starts nothing: shutdownCommands() has already taken its snapshot of the jobs.
  assertNotStopping() {
    if (this.stopping) throw Object.assign(new Error('BODY_STOPPING'), { code: 'BODY_STOPPING' })
  }

  async dispatchBotSchedule(bot, schedule, options = {}, { manual = false } = {}) {
    this.assertNotStopping()
    this.assertWorkAllowed()
    if (schedule.command) {
      // 正常commandはAIを起こさず、失敗だけ予定所有BotとOwnerへ届ける。notify=resultは成功も予定所有Botへ届ける。
      // A previous run of the same schedule still alive: skip this one (F28), say so once.
      const live = [...this.commandJobs].find(job => job.key === `${bot.id}\0${schedule.id}`)
      if (live && !manual) {
        if (!live.skipNoticed) { live.skipNoticed = true; process.stderr.write(`BellTeam scheduler: ${bot.id} ${schedule.id} skipped, previous command still running\n`) }
        return
      }
      this.runCommandSchedule(bot, schedule, { manual, expiredDeadline: options.expiredDeadline }).catch(reportError)
      return
    }
    await this.messenger.sendmessage({
      from: 'scheduler',
      target: bot.id,
      message: isNatural(bot) ? `${schedule.prompt}\n\n（この予定のID: ${schedule.id}）` : `${tagOf(bot, schedule.id)}${schedule.prompt}`,
    }, options)
  }

  runCommandSchedule(bot, schedule, options = {}) {
    this.assertWorkAllowed()
    const job = { controller: new AbortController(), key: `${bot.id}\0${schedule.id}`, runner: createRunner(commandRunMachine) }
    job.controller.signal.addEventListener('abort', () => job.runner.send({ type: 'ABORT' }))
    this.commandJobs.add(job)
    const operation = this.performCommandSchedule(bot, schedule, job, options)
    job.completion = operation
    const finish = () => {
      this.commandJobs.delete(job)
      job.runner.send({ type: 'SETTLED' })
      job.runner.stop()
    }
    operation.then(finish, finish)
    return operation
  }

  async performCommandSchedule(bot, schedule, job, { manual = false, expiredDeadline } = {}) {
    if (schedule.connect && await this.removeWhenTaskEnded(bot, schedule)) return { code: null, signal: null, stdout: '', stderr: 'task ended', taskEnded: true }
    const deadlineMs = expiredDeadline ?? expiredScheduleDeadline(schedule, this.now())
    const expired = deadlineMs !== null
    let result
    if (expired) {
      result = { code: 1, signal: null, stdout: '', stderr: `deadline passed: ${new Date(deadlineMs).toISOString()}`, expired: true }
    } else if (this.stopping) {
      job.controller.abort()
      result = { code: null, signal: null, stdout: '', stderr: '', stopConfirmed: true }
    } else {
      try {
        result = await this.runCommand({ command: schedule.command, cwd: bot.project, signal: job.controller.signal })
      } catch (error) {
        result = { code: null, signal: null, stdout: '', stderr: error.message }
      }
      // Only a run that says its processes may survive leaves the stop unconfirmed; with no process there is nothing to confirm.
      job.stopUnconfirmed = result.stopConfirmed === false
    }
    if (job.controller.signal.aborted) {
      // A once schedule was disabled at claim, so this run is gone: say so while the messenger is still up. A manual run keeps its schedule.
      if (this.stopping && schedule.kind === 'once' && !manual) await this.noticeRestartAbort(bot, schedule)
      return result
    }
    job.runner.send({ type: 'SETTLING' })
    if (schedule.connect) return this.settleConnection(bot, schedule, result, { manual })
    if (schedule.notify === 'result' && expired) {
      let status
      try { status = await this.disableSchedule(bot, schedule) } catch (error) { reportError(error); return { ...result, disableFailed: true } }
      // A timer-claimed once was already disabled at claim.
      if (status === 'disabled' || (status === 'already_disabled' && schedule.kind === 'once' && !manual)) {
        await this.messenger.sendmessage({ from: 'scheduler', target: bot.id,
          message: `${tagOf(bot, schedule.id)}予定「${nameOf(bot, schedule)}」${idOf(bot, schedule)}が期限（${new Date(deadlineMs).toISOString()}）を過ぎたため、予定を止めた。` })
      }
      return result
    }
    if (schedule.notify === 'result' && result.code === 75 && schedule.kind !== 'once') return result
    if (result.code === 0) {
      if (schedule.notify !== 'result') return result
      const tail = (result.stdout.trim() || result.stderr.trim()).split('\n').slice(-5).join('\n')
      await this.messenger.sendmessage({ from: 'scheduler', target: bot.id,
        message: isNatural(bot) ? `予定「${nameOf(bot, schedule)}」${idOf(bot, schedule)}が正常に終わった。\n${tail}` : `[BellTeam schedule ${schedule.id}] 予定「${schedule.name || schedule.command}」のコマンドが終了コード0で終わった。\n${tail}` })
      return result
    }
    const outcome = result.code === null ? `シグナル${result.signal ?? '不明'}` : `終了コード${result.code}`
    const tail = (result.stderr.trim() || result.stdout.trim()).split('\n').slice(-5).join('\n')
    const message = isNatural(bot) ? `予定「${nameOf(bot, schedule)}」${idOf(bot, schedule)}が失敗した。\n${tail}` : `[BellTeam schedule ${schedule.id}] 予定「${schedule.name || schedule.command}」のコマンドが${outcome}で失敗した。\n${tail}`
    // notify=result tells the owning Bot only; the Owner never sees a Bot's own awaited failure.
    const deliveries = await Promise.allSettled([
      { from: 'scheduler', target: bot.id, message },
      ...(schedule.notify === 'result' ? [] : [{ from: bot.id, target: 'user', message }]),
    ].map(async input => this.messenger.sendmessage(input)))
    const failures = deliveries.filter(delivery => delivery.status === 'rejected').map(delivery => delivery.reason)
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'SCHEDULE_COMMAND_NOTIFICATION_FAILED')
    return result
  }

  async noticeRestartAbort(bot, schedule) {
    const text = natural => `${natural ? '' : `[BellTeam schedule ${schedule.id}] `}予定「${nameOf(bot, schedule)}」${idOf(bot, schedule)}は本体の再起動で中断した。再実行はしていない。`
    if (schedule.connect) return this.notifyLane(bot.id, schedule.connect, text)
    await this.messenger.sendmessage({ from: 'scheduler', target: bot.id, message: text(isNatural(bot)) })
  }

  // A connected schedule is a one-shot check of a Lattice 他条件に接続: 0 resolves it, 75 waits, anything else tells the task's lane.
  async settleConnection(bot, schedule, result, { manual = false } = {}) {
    // A once schedule is disabled at claim and is never checked again, so its 75 is a failure; any other kind checks again.
    if (result.code === 75 && schedule.kind !== 'once') return result
    const { project, plan, task } = schedule.connect
    const label = `予定「${nameOf(bot, schedule)}」${idOf(bot, schedule)}`
    let problem
    if (result.code === 0) {
      const tail = (result.stdout.trim() || result.stderr.trim()).split('\n').slice(-5).join('\n') || '終了コード0'
      const resolved = await this.runLattice(bot.id, project, ['todo', 'connect', 'condition', 'resolve', '--plan', plan, '--task', task, '--to', `schedule:${schedule.id}`, '--message', tail])
      problem = resolved.ok ? null : natural => natural ? `${label}は正常に終わったが、待ちの完了を記録できなかった。` : `${label}のコマンドは終了コード0で終わったが、接続の完了を記録できなかった（${resolved.reason}）。`
    } else {
      const outcome = result.code === null ? `シグナル${result.signal ?? '不明'}` : `終了コード${result.code}`
      const failTail = (result.stderr.trim() || result.stdout.trim()).split('\n').slice(-5).join('\n')
      problem = natural => natural ? `${label}が失敗した。\n${failTail}` : `${label}のコマンドが${outcome}で失敗した。\n${failTail}`
    }
    // One run settles the schedule either way; only announce a stop once disable is verified.
    // A timer-claimed once schedule was already disabled at claim; a manual run-now did not claim it, so disable it here.
    const claimedOnce = schedule.kind === 'once' && !manual
    let status = claimedOnce ? 'disabled' : 'failed'
    if (!claimedOnce) {
      try { status = await this.disableSchedule(bot, schedule) } catch (error) { reportError(error); status = 'failed' }
    }
    if (problem && (status === 'disabled' || (manual && status === 'already_disabled'))) {
      const tail = status === 'disabled' ? 'この予定は止めた。' : 'この予定は停止中のまま。'
      try {
        await this.notifyLane(bot.id, schedule.connect, natural => `${natural ? '' : `[BellTeam schedule ${schedule.id}] `}${problem(natural)}\n${natural ? '待ち' : '接続'}（${plan}/${task}）は開いたままで、${tail}`)
      } catch (error) {
        // A stop nobody heard leaves the 接続 open and the task stalled: re-enable so the next tick settles and notifies again.
        // shortcut: a once schedule was disabled at claim and has no re-run, so it stays stopped; upgrade if once connections need delivery retry.
        if (status === 'disabled' && !claimedOnce) await this.enableAfterDisable(bot, schedule).catch(reportError)
        throw error
      }
    }
    return result
  }

  // A connected schedule ends with its task: done, retired or gone -> no run, no notice, removed (its removal closes the 接続). Any other read result is unknown: run as before.
  async removeWhenTaskEnded(bot, schedule) {
    const { project, plan, task } = schedule.connect
    const shown = await this.runLattice(bot.id, project, ['todo', 'show', '--plan', plan, '--task', task])
    if (!(['done', 'retired'].includes(shown.value?.result?.state?.status) || shown.reason === 'NOTE_TASK_NOT_FOUND')) return false
    await this.withOperationContext(async options => {
      const current = (await this.registry.listSchedules(bot.id, options)).find(item => item.id === schedule.id)
      // A newer revision means an editor changed it meanwhile; the editor wins and the next run reads the task again.
      if (current && scheduleRevision(current) === scheduleRevision(schedule)) await this.registry.removeSchedule(bot.id, schedule.id, options)
    })
    return true
  }

  // After the schedule is durably removed (BotRegistry.onScheduleRemoved): close its 接続; idempotent in Lattice.
  async releaseConnection(botId, schedule, options, removedBy) {
    const { project, plan, task } = schedule.connect
    // Remembered before the Lattice write so the resulting news can already be recognised as the Bot's own doing.
    if (removedBy === botId) this.#rememberSelfRemoved(schedule.id)
    const removed = await this.runLattice(botId, project, ['todo', 'connect', 'condition', 'remove', '--plan', plan, '--task', task, '--to', `schedule:${schedule.id}`, '--reason', 'schedule removed'])
    // Lattice refuses removing an absent 接続 as CONNECTION_INVALID with the cause in message/detail.reason: it is already released.
    const result = removed.value?.result
    const gone = [result?.message, result?.detail?.reason].includes('connection_not_found')
    if (!removed.ok && !gone) await this.notifyLane(botId, schedule.connect, natural => natural ? `予定「${schedule.name || '名前のない予定'}」（ID: ${schedule.id}）を削除したが、待ち（${plan}/${task}）を外せなかった。待ちは開いたまま。` : `[BellTeam schedule ${schedule.id}] 予定「${schedule.name || schedule.command}」を削除したが、接続（${plan}/${task}）を外せなかった（${removed.reason}）。接続は開いたまま。`, options)
  }

  // shortcut: in-memory only (lost on parent restart, then one news line as before); upgrade if Flora needs it durable.
  #rememberSelfRemoved(scheduleId) {
    const now = this.now().getTime()
    for (const [id, expires] of this.selfRemoved) if (expires <= now) this.selfRemoved.delete(id)
    this.selfRemoved.delete(scheduleId)
    this.selfRemoved.set(scheduleId, now + SELF_REMOVED_TTL_MS)
    while (this.selfRemoved.size > SELF_REMOVED_MAX) this.selfRemoved.delete(this.selfRemoved.keys().next().value)
  }

  // Ids of connected schedules removed by their own Bot within the last day (read by Flora's nudge via schedules.selfRemoved).
  selfRemovedIds() {
    const now = this.now().getTime()
    return [...this.selfRemoved].filter(([, expires]) => expires > now).map(([id]) => id)
  }

  // Lattice write through the parent facade. Never throws: ok=false covers no facade, a refusal, and an unsent or still-pending write.
  async runLattice(from, projectId, args) {
    const add = args[0] === 'todo' && args[1] === 'connect' && args[2] === 'condition' && args[3] === 'add'
    try {
      const facade = this.lattice?.()
      if (!facade) return add ? { ok: false, reason: 'LATTICE_UNAVAILABLE', outcome: 'not_accepted' } : { ok: false, reason: 'LATTICE_UNAVAILABLE' }
      const params = { from, projectId, args }
      // Every internal write waits for its real answer: a PENDING answer would make the facade DM "finished" to the Bot later (a ticking retry spammed Epinel).
      const value = args[1] === 'show' ? await facade.run(params) : await facade.run(params, { waitForCompletion: true })
      const code = value?.result?.code
      if (value?.exitCode === 0 && code !== 'LATTICE_WRITE_PENDING') return { ok: true, value }
      if (add) {
        const refused = Number.isInteger(value?.exitCode) && value.exitCode !== 0 && code !== 'LATTICE_WRITE_PENDING'
        return { ok: false, reason: code ?? (refused ? `exit ${value.exitCode}` : 'LATTICE_RESULT_MISSING'), outcome: refused ? 'not_accepted' : 'unknown', ...(refused && { value }) }
      }
      return { ok: false, reason: code ?? `exit ${value?.exitCode}`, value }
    } catch (error) {
      const reason = error?.code ?? error?.message ?? String(error)
      if (!add) return { ok: false, reason }
      return { ok: false, reason, outcome: error?.cause === 'CHILD_NOT_ACCEPTED' ? 'not_accepted' : 'unknown' }
    }
  }

  // The task's lane Bot only (never the Owner); the schedule's owner when the lane is not a Bot.
  async notifyLane(ownerId, { project, plan, task }, message, options) {
    const shown = await this.runLattice(ownerId, project, ['todo', 'show', '--plan', plan, '--task', task])
    const lane = shown.value?.result?.task?.lane
    const target = this.registry.get?.(lane) ? lane : ownerId
    // message is a function of "the recipient is a gemini-web seat": that seat gets pure natural language, never a tag or CLI syntax.
    const input = { from: 'scheduler', target, message: typeof message === 'function' ? message(isNatural(this.registry.get?.(target))) : message }
    await (options ? this.messenger.sendmessage(input, options) : this.messenger.sendmessage(input))
  }

  async disableSchedule(bot, schedule) {
    return this.withOperationContext(async options => {
      const current = (await this.registry.listSchedules(bot.id, options)).find(item => item.id === schedule.id)
      if (!current) return 'missing'
      // A newer revision means an editor changed it meanwhile; the editor wins.
      if (scheduleRevision(current) !== scheduleRevision(schedule)) return 'stale'
      if (!current.enabled) return 'already_disabled'
      // The members protocol accepts only editable fields; connect/template are kept when omitted.
      const input = Object.fromEntries(SCHEDULE_INPUT.filter(key => Object.hasOwn(current, key)).map(key => [key, current[key]]))
      await this.registry.setSchedule(bot.id, { ...input, enabled: false }, options)
      return 'disabled'
    })
  }

  // Undo our own disable only: the stored revision is the one our write left (+1 after disableSchedule, +0 after a claim), so no editor wrote meanwhile.
  async enableAfterDisable(bot, schedule, { options: context, bumps = 1 } = {}) {
    return this.withOperationContext(async options => {
      const current = (await this.registry.listSchedules(bot.id, options)).find(item => item.id === schedule.id)
      if (!current || current.enabled || scheduleRevision(current) !== scheduleRevision(schedule) + bumps) return
      const input = Object.fromEntries(SCHEDULE_INPUT.filter(key => Object.hasOwn(current, key)).map(key => [key, current[key]]))
      await this.registry.setSchedule(bot.id, { ...input, enabled: true }, options)
    }, context)
  }

  async interruptCommands() {
    const jobs = [...this.commandJobs]
    for (const job of jobs) job.controller.abort()
    const [, waitsConfirmed] = await Promise.all([Promise.allSettled(jobs.map(job => job.completion)), this.processWaits?.()?.interruptAll() ?? true])
    return waitsConfirmed && jobs.every(job => !job.stopUnconfirmed)
  }

  // Body stop (runtime/body-shutdown.md A1): kill live commands so they do not hold the event loop. AI pause state is not touched.
  async shutdownCommands() {
    this.stopping = true
    const jobs = [...this.commandJobs]
    for (const job of jobs) job.controller.abort()
    const [results] = await Promise.all([Promise.allSettled(jobs.map(job => job.completion)), this.processWaits?.()?.shutdown()])
    for (const result of results) {
      if (result.status === 'rejected') reportError(result.reason)
      else if (result.value?.stopConfirmed === false) reportError(new Error('SCHEDULE_COMMAND_STOP_UNCONFIRMED'))
    }
  }

  // 手動の「今すぐ実行」。予定の次回時刻と有効状態は動かさない。
  async runBotSchedule(botId, scheduleId, options) {
    return this.withOperationContext(async options => {
      await this.registry.refresh(options)
      const bot = this.registry.get(botId)
      if (!bot) throw new Error(`BOT_NOT_FOUND: ${botId}`)
      const schedule = (await this.registry.listSchedules(botId, options)).find(item => item.id === scheduleId)
      if (!schedule) throw new Error(`SCHEDULE_NOT_FOUND: ${scheduleId}`)
      await this.dispatchBotSchedule(bot, schedule, options, { manual: true })
      return { id: schedule.id }
    }, options)
  }

  async pruneRetiredSchedules(retiredByOwner, options) {
    for (const { owner, registry, items } of retiredByOwner.values()) {
      try {
        const currentById = new Map((await registry.listSchedules(owner.id, options)).map(item => [item.id, item]))
        for (const { schedule, action } of items) {
          const current = currentById.get(schedule.id)
          if (!current || current.enabled || scheduleRevision(current) !== scheduleRevision(schedule)) continue
          if (action === 'check_task') {
            const { project, plan, task } = current.connect
            const shown = await this.runLattice(owner.id, project, ['todo', 'show', '--plan', plan, '--task', task])
            if (!(['done', 'retired'].includes(shown.value?.result?.state?.status) || shown.reason === 'NOTE_TASK_NOT_FOUND')) continue
          }
          await registry.removeSchedule(owner.id, current.id, options)
        }
      } catch (error) {
        if (error.code === 'AI_GLOBAL_PAUSED' || error.code === 'MEMBERS_NOT_ACCEPTED') return
        reportError(error)
      }
    }
  }

  async runNightlySessionRestarts() {
    if (!this.transport) return
    // shortcut: fixed pool, raise NIGHTLY_RESTART_CONCURRENCY if the 3 AM restarts take too long.
    const queue = [...this.registry.values()]
    await Promise.all(Array.from({ length: NIGHTLY_RESTART_CONCURRENCY }, async () => {
      for (let bot; (bot = queue.shift());) {
        try { await this.restartLongSession(bot) } catch (error) { reportError(error) }
      }
    }))
  }

  async restartLongSession(bot) {
    if (!this.transport.isIdle(bot.id) || !await this.transport.isRunning(bot, { liveOnly: true })) return
    if (await this.completedTurns(bot.project) < NIGHTLY_RESTART_TURNS) return
    await this.transport.restartIfIdle(bot)
  }
}

function retiredScheduleAction(schedule, cutoffMs) {
  if (schedule.enabled) return null
  if (schedule.kind === 'once') {
    const at = Date.parse(schedule.lastRunAt ?? schedule.at)
    return Number.isFinite(at) && at <= cutoffMs ? 'remove' : null
  }
  if (schedule.kind === 'after_turn') {
    const ran = schedule.lastRunAt ? Date.parse(schedule.lastRunAt) : Number.NaN
    return Number.isFinite(ran) && ran <= cutoffMs ? 'remove' : null
  }
  const deadline = Date.parse(scheduleDeadline(schedule))
  if (schedule.connect) {
    const settled = schedule.lastRunAt ? Date.parse(schedule.lastRunAt) : deadline
    if (Number.isFinite(settled)) return settled <= cutoffMs ? 'remove' : null
    return 'check_task'
  }
  return Number.isFinite(deadline) && deadline <= cutoffMs ? 'remove' : null
}

function expiredScheduleDeadline(schedule, now) {
  const deadline = Date.parse(scheduleDeadline(schedule))
  return Number.isFinite(deadline) && deadline <= now.getTime() ? deadline : null
}

export function tokyoMaintenanceDate(now) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TOKYO_TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(part => [part.type, part.value]))
  if (Number(values.hour) !== MAINTENANCE_HOUR || Number(values.minute) !== 0) return null
  return `${values.year}-${values.month}-${values.day}`
}

export async function runShellCommand({ command, cwd, signal: commandSignal, onSpawn }, options = {}) {
  const signal = commandSignal ?? options.signal
  if (signal?.aborted) return { code: null, signal: 'SIGTERM', stdout: '', stderr: '', stopConfirmed: true }
  if (Object.hasOwn(options, 'seatProject')) {
    // A seat clone's command runs in its own folder under the project; the environment stays the project's.
    const clone = cwd?.startsWith(`${options.seatProject}/work/.clones/`) && /\/\.clones\/[0-9a-f]{12}$/u.test(cwd)
    if (options.seatProject !== cwd && !clone) throw Object.assign(new Error('SEAT_PROJECT_MISMATCH'), { code: 'SEAT_PROJECT_MISMATCH' })
    const run = (options.seatRunner ?? createSeatProcessRunner)(options.seatProject)
    try {
      return await run('sh', clone ? ['-c', 'cd -- "$1" && exec sh -c "$2"', 'sh', cwd, command] : ['-c', command], { signal, acceptNonzero: true, onSpawn })
    } catch (error) {
      // The seat runner rejects ABORT_ERR only after the privileged entry has ended its group: the stop is confirmed.
      if (error.code !== 'ABORT_ERR') throw error
      return { code: null, signal: 'SIGTERM', stdout: '', stderr: '', stopConfirmed: true }
    }
  }
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32'
    // Environment loading belongs to the same cancellable process group as the command.
    const child = spawn(process.execPath, [fileURLToPath(new URL('./run-command.mjs', import.meta.url)), command], {
      cwd, env: runtimeEnvironment(), detached: grouped, stdio: ['ignore', 'pipe', 'pipe'],
    })
    onSpawn?.(child.pid)
    let stdout = ''
    let stderr = ''
    let cancellation = null
    const alive = () => {
      try { process.kill(grouped ? -child.pid : child.pid, 0); return true }
      catch (error) { return error.code !== 'ESRCH' }
    }
    const send = kind => {
      try { if (grouped) process.kill(-child.pid, kind); else child.kill(kind) }
      catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    const cancel = () => {
      if (cancellation) return
      cancellation = (async () => {
        if (!child.pid) return false
        send('SIGTERM')
        await new Promise(r => setTimeout(r, 250))
        if (alive()) send('SIGKILL')
        for (let i = 0; i < 50 && alive(); i++) await new Promise(r => setTimeout(r, 20))
        return grouped && !alive()
      })().catch(() => false).finally(() => {
        // A process outside the group can keep a pipe open, so 'close' would never come.
        child.stdout.destroy()
        child.stderr.destroy()
      })
    }
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout = (stdout + chunk).slice(-COMMAND_OUTPUT_LIMIT) })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-COMMAND_OUTPUT_LIMIT) })
    child.once('error', error => { signal?.removeEventListener('abort', cancel); reject(error) })
    child.once('close', async (code, exitSignal) => {
      signal?.removeEventListener('abort', cancel)
      resolve({ code, signal: exitSignal, stdout, stderr, ...(cancellation ? { stopConfirmed: await cancellation } : {}) })
    })
  })
}

function reportError(error) {
  process.stderr.write(`BellTeam scheduler error: ${error.stack ?? error.message}\n`)
}

// gemini-web seats receive pure natural language: no [BellTeam ...] tag, no raw command string, no exit-code syntax.
export const isNatural = bot => bot?.harness === 'gemini-web'
const tagOf = (bot, id) => isNatural(bot) ? '' : `[BellTeam schedule ${id}] `
// A gemini-web seat has no tag to read the id from, so the plain id rides in the sentence (remove_schedule needs it).
const idOf = (bot, schedule) => isNatural(bot) ? `（ID: ${schedule.id}）` : ''
const nameOf = (bot, schedule) => schedule.name || (isNatural(bot) ? '名前のない予定' : schedule.command)
