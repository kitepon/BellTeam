// Z-c body update hold (docs/architecture/modules/execution/update-hold.md). Parent-resident in the execution assembly.
import { readFile, rm } from 'node:fs/promises'
import { createRunner } from './diagrams/runner.mjs'
import { writeAtomic } from './json-file.mjs'
import holdMachine from './update-hold.machine.json' with { type: 'json' }
import browserMachine from './browser-hold.machine.json' with { type: 'json' }

const SCHEMA = 'bellteam.update-hold.v1'
const BROWSER_SCHEMA = 'bellteam.browser-hold.v1'
// A gemini-web turn the Body update (or the shutdown it ends in) stops: the row is stopped, never a delivery failure (update-hold.md H9, H11).
const UPDATE_STOP = Object.freeze({ reason: 'update' })
const BROWSER_HOLD_LEASE_MS = Number(Object.keys(browserMachine.states.held.after)[0]) // the job budget (update-hold.md H7)

export const updateHoldError = () => Object.assign(new Error('BOT_UPDATE_HOLD'), { code: 'BOT_UPDATE_HOLD', status: 503, effect: 'not_started',
  publicMessage: 'BellTeam本体の更新中のため、このメッセージは保留しました。更新後に順番どおり届けます。' })

// H8: a gemini-web seat only; same code and not_started effect, so durable receipts keep the row queued.
export const browserHoldError = () => Object.assign(new Error('BOT_UPDATE_HOLD'), { code: 'BOT_UPDATE_HOLD', status: 503, effect: 'not_started',
  publicMessage: 'ブラウザの更新中のため、このメッセージは保留しました。更新後に順番どおり届けます。' })

export class UpdateHold {
  constructor({ path, active = () => [], now = () => Date.now(),
    setTimer = (callback, ms) => { const timer = setTimeout(callback, ms); timer.unref?.(); return timer }, clearTimer = clearTimeout,
    report = () => {},
    browserPath = null, browserTurns = () => [], stopBrowserTurns = async () => {} } = {}) {
    Object.assign(this, { path, active, now, setTimer, clearTimer, report, browserPath, browserTurns, stopBrowserTurns })
    this.browser = null // H7: the scoped browser-runtime hold, independent of the body hold
    this.state = null
    this.quiescing = null
    this.listeners = new Set()
    const clock = { now: () => this.now(), setTimer: (run, ms) => this.setTimer(run, ms), clearTimer: handle => this.clearTimer(handle) }
    // The body hold's state and its lease exit are update-hold.machine.json.
    this.machine = createRunner(holdMachine, { clock, actions: { expire: () => { this.release('expired').catch(error => this.report(error)) } } })
    this.browserMachine = createRunner(browserMachine, { clock, actions: {
      expire: () => { this.releaseBrowser(this.browser?.jobId, 'expired').catch(error => this.report(error)) } } })
  }

  get held() { return this.state !== null }

  assertInput() { if (this.state) throw updateHoldError() }

  assertBrowserInput() { if (this.browser) throw browserHoldError() }

  // H7: the parent's Update Center job runner calls this before the host step. Same jobId answers again; another jobId is refused.
  async holdBrowser({ jobId }) {
    if (typeof jobId !== 'string' || !jobId) throw Object.assign(new Error('BROWSER_HOLD_INVALID'), { code: 'BROWSER_HOLD_INVALID', status: 400 })
    if (this.browser) {
      if (this.browser.jobId === jobId) return { result: 'held', interrupted: this.browser.interrupted }
      throw Object.assign(new Error('BROWSER_HOLD_BUSY'), { code: 'BROWSER_HOLD_BUSY', status: 409, holder: this.browser.jobId })
    }
    // H9: running gemini-web turns are not waited for; they are stopped and recorded (the stop ends them as BOT_STOPPED, never a delivery failure).
    const running = this.browserTurns()
    this.browser = { schema: BROWSER_SCHEMA, jobId, startedAt: this.now(), leaseUntil: this.now() + BROWSER_HOLD_LEASE_MS, interrupted: running }
    this.browserMachine.send({ type: 'HOLD' })
    try {
      await this.saveBrowser()
      await this.stopBrowserTurns(running.map(item => item.botId), UPDATE_STOP).catch(error => this.report(error))
    } catch (error) { await this.releaseBrowser(jobId, 'hold_failed').catch(() => {}); throw error }
    // Not for a hold released meanwhile: the lease belongs to the hold that is still current.
    if (this.browser?.jobId === jobId) this.browserMachine.send({ type: 'STOPPED' })
    return { result: 'held', interrupted: running }
  }

  // H10: only the holder's jobId releases; everything else is a no-op.
  async releaseBrowser(jobId, reason = 'job_end') {
    if (!this.browser || (jobId !== null && this.browser.jobId !== jobId)) return { result: 'not_holder' }
    this.browserMachine.send({ type: 'RELEASE' })
    this.browser = null
    if (this.browserPath) await rm(this.browserPath, { force: true }).catch(error => this.report(error))
    for (const listener of [...this.listeners]) { try { listener({ released: true, scope: 'browser', reason }) } catch (error) { this.report(error) } }
    return { result: 'released' }
  }

  async saveBrowser() { if (this.browserPath) await writeAtomic(this.browserPath, this.browser) }

  // Both holds saved by the replaced box end here (bh-restart / H4).
  async releaseStartup() { await this.releaseBrowser(null, 'startup'); return this.release('startup') }

  // A hold saved by the previous box stays active until afterListenReady releases it.
  async initialize() {
    if (this.browserPath) {
      try {
        const value = JSON.parse(await readFile(this.browserPath, 'utf8'))
        this.browser = value?.schema === BROWSER_SCHEMA ? value : { schema: BROWSER_SCHEMA, jobId: null, startedAt: this.now(), leaseUntil: null, interrupted: [] }
      } catch (error) {
        if (error.code !== 'ENOENT') this.browser = { schema: BROWSER_SCHEMA, jobId: null, startedAt: this.now(), leaseUntil: null, interrupted: [] }
      }
      if (this.browser) this.browserMachine.send({ type: 'SAVED_FOUND' })
    }
    try {
      const value = JSON.parse(await readFile(this.path, 'utf8'))
      this.state = value?.schema === SCHEMA ? value : { schema: SCHEMA, requestId: null, startedAt: this.now(), answeredAt: null, result: null, interrupted: [] }
    } catch (error) {
      // An unreadable file is still a hold: the previous box was being replaced, so input waits for startup release.
      if (error.code !== 'ENOENT') this.state = { schema: SCHEMA, requestId: null, startedAt: this.now(), answeredAt: null, result: null, interrupted: [] }
    }
    if (this.state) this.machine.send({ type: 'SAVED_FOUND' })
  }

  activeDeliveries() {
    return this.active().filter(item => item.status !== 'failed')
      .map(item => ({ botId: item.botId, deliveryId: item.groupId ?? item.id, startedAt: item.startedAt ?? null }))
  }

  // In call order: a shutdown save and quiesce's save overlap, and the older snapshot must not land last.
  save() {
    const state = this.state
    return this.saving = (this.saving ?? Promise.resolve()).catch(() => {}).then(() => writeAtomic(this.path, state))
  }

  quiesce({ requestId, deadline }) {
    if (this.quiescing?.requestId === requestId) return this.quiescing.answer
    if (this.state?.requestId === requestId && this.state.result) return Promise.resolve({ result: this.state.result })
    const answer = (async () => {
      this.state = { schema: SCHEMA, requestId, deadline, startedAt: this.now(), answeredAt: null, result: null, interrupted: [] }
      this.machine.send({ type: 'QUIESCE' })
      // The hold is durable before anything waits on it.
      await this.save()
      // Owner 2026-11-08: never wait for running work; it is recorded as interrupted and resumed after the swap.
      const running = this.activeDeliveries()
      // H11: the hold is saved, so no queued row starts now; running gemini-web turns end stopped here, before the installer's SIGTERM closes the browser under them.
      await this.stopBrowserTurns(this.browserTurns().map(item => item.botId), UPDATE_STOP).catch(error => this.report(error))
      Object.assign(this.state, { answeredAt: this.now(), result: running.length ? 'deadline' : 'drained', interrupted: running })
      await this.save()
      this.machine.send({ type: 'ANSWERED' })
      return { result: this.state.result }
    })().catch(async error => {
      // An unanswered quiesce must not leave input refused: the installer stops anyway (quiesce=unconfirmed).
      await this.release('quiesce_failed').catch(() => {})
      throw error
    }).finally(() => { if (this.quiescing?.answer === answer) this.quiescing = null })
    this.quiescing = { requestId, answer }
    return answer
  }

  // Shutdown before an answer (or without quiesce): keep what is still running as interrupted.
  async onShutdownSignal() {
    const unanswered = this.state && !this.state.answeredAt
    if (unanswered) this.state.interrupted = this.activeDeliveries()
    // H11: this runs before services.browser.close(); a turn still running would die as BROWSER_CDP_CLOSED / BOT_DELIVERY_FAILED instead.
    const stopping = this.stopBrowserTurns(this.browserTurns().map(item => item.botId), UPDATE_STOP).catch(error => this.report(error))
    if (unanswered) await this.save()
    await stopping
  }

  async release(reason) {
    if (!this.state) return false
    this.machine.send({ type: 'RELEASE' })
    // Clear first so the exit is unconditional; a file that cannot be removed only re-holds until the next startup release.
    this.state = null
    await this.saving?.catch(() => {})
    await rm(this.path, { force: true }).catch(error => this.report(error))
    // Listeners hear the release only after input is admitted again; an earlier wake would only be held again.
    for (const listener of [...this.listeners]) { try { listener({ released: true, reason }) } catch (error) { this.report(error) } }
    return true
  }

  watch(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  close() { this.machine.stop(); this.browserMachine.stop(); this.listeners.clear() }
}
