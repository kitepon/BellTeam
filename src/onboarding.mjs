import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { authUi } from './auth-ui.mjs'
import guide from '../config/setup-guide.json' with { type: 'json' }
import { message } from './usage/messages.mjs'
import { cliNotice } from './usage/harness-cli-notice.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'
import { createRunner } from './diagrams/runner.mjs'
import setupMachine from './setup.machine.json' with { type: 'json' }

// First setup offers the table's rows that run a CLI. A probedByParent one is offered only once the parent's probe answered.
const OFFERED = Object.entries(HARNESS_TABLE).filter(([, row]) => row.runsCli)
export const HARNESS_KIND = Object.fromEntries(OFFERED.map(([id, row]) => [id, row.aiterm.cli]))
export const HARNESS = Object.fromEntries(Object.entries(HARNESS_KIND).filter(([id]) => !HARNESS_TABLE[id].probedByParent))
export const HARNESSES = OFFERED.map(([id, { name }]) => ({ id, name }))
export const PROBED_BY_PARENT = OFFERED.filter(([, row]) => row.probedByParent).map(([id]) => id)
// readyBySetting (the paid API key): the named setting is on and holds a key. The key itself is not kept.
export const settingReady = settings => harness => {
  const id = HARNESS_TABLE[harness]?.readyBySetting
  if (!id) return false
  try { const value = settings().configuration(id); return value?.enabled === true && Boolean(value.apiKey) } catch { return false }
}
const READY = { status: 'authenticated', url: null, user_code: null, input_required: false, message: null, session_id: null, auth_ui: authUi({ status: 'authenticated', message: null }, null) }
// HarnessAuth errors that the setup routes have always answered under a SETUP_ code.
const SETUP_CODE = { HARNESS_AUTH_NOT_RUNNING: ['SETUP_AUTH_NOT_RUNNING', 'onboarding.authNotRunning'], HARNESS_AUTH_RESPONSE_UNCONFIRMED: ['SETUP_AUTH_RESPONSE_UNCONFIRMED', 'auth.responseUnconfirmed'],
  HARNESS_AUTH_RESPONSE_INVALID: ['SETUP_AUTH_RESPONSE_INVALID', 'auth.responseInvalid'] }
export const GUIDE_BOT_ID = 'bot-guide'

export class OnboardingError extends Error {
  constructor(code, status, message) { super(message); this.code = code; this.status = status }
}

export class Onboarding {
  constructor({ root, path = join(root, 'shared/onboarding.json'), bots, auth, subscriptions, startConversation, projectFiles = null, cli = null, ready = () => false }) {
    this.cli = cli
    this.ready = ready
    this.driver = auth // the one auth driver (HarnessAuth); this class keeps only the setup state
    this.path = path
    this.bots = bots
    this.subscriptions = subscriptions
    this.startConversation = startConversation
    this.projectFiles = projectFiles
    this.state = { harness: null, guideBotId: null, authSession: null, started: false, complete: false }
    this.auth = null
    this.pending = Promise.resolve()
  }

  // The state of setup.machine.json, read from the saved fields.
  phase() { const { harness, started, complete } = this.state; return complete ? 'complete' : started ? 'ready' : harness ? 'authenticate' : 'select_harness' }
  takes(type) { return Boolean(setupMachine.states[this.phase()].on?.[type]) }
  step(type) {
    const runner = createRunner(setupMachine, { saved: { id: setupMachine.id, version: setupMachine.version, value: this.phase(), timers: [] } })
    runner.send({ type })
    this.state.started = ['ready', 'complete'].includes(runner.value)
    this.state.complete = runner.value === 'complete'
  }

  async initialize({ readOnly = false } = {}) {
    try {
      const { addedHarness, ...state } = JSON.parse(await readFile(this.path, 'utf8'))
      // An id older versions refuse is saved beside harness:null (save()).
      if (addedHarness !== undefined) state.harness = addedHarness
      if (state.schema !== 'bellteam.onboarding.v1' || (state.harness !== null && !Object.hasOwn(HARNESS_KIND, state.harness))
        || typeof state.started !== 'boolean' || typeof state.complete !== 'boolean'
        || !(state.guideBotId === null || typeof state.guideBotId === 'string')
        || !(state.authSession === null || typeof state.authSession === 'string')) throw new OnboardingError('SETUP_STATE_INVALID', 500, message('onboarding.stateInvalid'))
      // Antigravity is offered only while agy is probed, which a restart has not done yet: a stored choice before the guide conversation started means no choice yet (the file is left as it is).
      this.state = state.harness === 'antigravity' && !state.started ? { ...state, harness: null, authSession: null } : state
      // A login that was running when the process stopped is the driver's session again (it reads the real state on the next status).
      if (this.state.harness && this.state.authSession && !this.state.started) this.driver.adopt(this.key(), this.state.authSession)
    } catch (error) {
      if (error.code !== 'ENOENT' || readOnly) throw error
      // 既存の利用環境では初回設定を要求せず、現在のメンバーを保持する。
      if (this.bots.size) this.state = { ...this.state, started: true, complete: true } // existing members: the machine starts at complete
      await this.save()
    }
  }

  snapshot() {
    const install = id => this.cli?.view(id) ?? null, chosen = this.state.harness ? install(this.state.harness) : null
    return {
      phase: this.phase() === 'complete' ? 'ready' : this.phase(),
      harness: this.state.harness, harnesses: HARNESSES.filter(item => !HARNESS_TABLE[item.id].probedByParent || install(item.id)).map(item => install(item.id) ? { ...item, install: install(item.id) } : item), guideBotId: this.state.guideBotId,
      ...(chosen ? { install: chosen } : {}),
      ...(this.terms() && !this.state.started ? { startTerms: message(this.terms()) } : {}),
      complete: this.state.complete, auth: this.auth,
    }
  }

  status() {
    return this.change(async () => {
      if (this.state.harness && !this.state.started) { if (this.absent()) this.blockAuth(); else await this.readAuth() }
      return this.snapshot()
    })
  }

  select(harness) {
    return this.change(async () => {
      if (!Object.hasOwn(HARNESS_KIND, harness) || HARNESS_TABLE[harness].probedByParent && !this.cli?.view(harness))
        throw new OnboardingError('SETUP_HARNESS_INVALID', 400, message('onboarding.harnessInvalid'))
      if (!this.takes('SELECT')) throw new OnboardingError('SETUP_ALREADY_STARTED', 409, message('onboarding.alreadyStarted'))
      if (this.state.authSession) await this.driver.cancel(this.state.harness, this.target())
      this.step('SELECT')
      this.state.harness = harness
      this.state.authSession = null
      await this.save()
      const existing = this.bots.get(GUIDE_BOT_ID)
      const bot = existing ? await this.bots.update(existing.id, { harness }) : await this.bots.create({ ...guide, harness }, { id: GUIDE_BOT_ID })
      this.state.guideBotId = bot.id
      await this.save()
      // a451: the AI is not on this server yet; the first step is to install it (install()), the login follows.
      if (this.absent()) this.blockAuth()
      else await this.signIn()
      return this.snapshot()
    })
  }

  // A sign-in with terms never starts by itself: authStart() starts it once they are agreed.
  terms() { return HARNESS_TABLE[this.state.harness]?.signInTerms ?? null }
  async signIn() {
    if (this.terms()) await this.readAuth()
    else await this.take(this.driver.start(this.state.harness, { ...this.target(), relogin: false }))
  }
  // The saved key is enough while no sign-in runs; without either, the blocked sentence names both ways.
  async readAuth() {
    if (this.ready(this.state.harness) && !this.state.authSession) { this.auth = READY; return }
    await this.take(this.driver.status(this.state.harness, this.target()))
    if (this.terms() && !this.state.authSession && this.auth.status === 'blocked') this.blocked(message('onboarding.openCodeSignIn'))
  }

  authStart() {
    return this.change(async () => {
      if (!this.terms() || this.state.started) throw new OnboardingError('SETUP_AUTH_NOT_RUNNING', 409, message('onboarding.authNotRunning'))
      if (this.absent()) this.blockAuth()
      else await this.take(this.driver.start(this.state.harness, { ...this.target(), relogin: false }))
      return this.snapshot()
    })
  }

  // The setup login is the '1st' login of the chosen AI, the same one Settings drives; `relogin: false` never restarts a login that already works.
  target() { return { slot: '1st' } }
  key() { return this.state.harness }
  // Take the driver's answer as the setup auth state; the session id the driver holds is the one we persist (null once it ended).
  async take(answer) {
    try { this.auth = (await answer).auth } catch (error) { throw this.setupError(error) }
    const session = this.driver.sessions.get(this.key()) ?? null
    if (session !== this.state.authSession) { this.state.authSession = session; await this.save() }
  }
  // After a handoff the driver holds the receipt; the setup state shows it again without waiting for the next poll.
  restore() {
    const harness = this.state.harness, receipt = harness && !this.state.started ? this.driver.receipts.get(harness) : null
    if (receipt) this.auth = this.driver.snapshot(harness, receipt).auth
  }
  setupError(error) {
    const [code, text] = SETUP_CODE[error?.code] ?? []
    if (!code) return error
    const wrapped = new OnboardingError(code, error.status, message(text))
    wrapped.cause = error
    wrapped.effect = error.effect
    return wrapped
  }

  // A stored choice of a parent-probed AI that is not there (or not probed yet) can only show the install notice, never a login.
  absent() { const harness = this.state.harness; return Boolean(harness && (this.cli?.absent(harness) || HARNESS_TABLE[harness].probedByParent && !this.cli?.view(harness))) }
  // Same closed shape as an Aiterm receipt, so a client that does not know `install` still shows one plain sentence and no wrong button.
  blockAuth() {
    this.blocked(this.cli?.notice(this.state.harness) ?? cliNotice(this.state.harness, 'not_installed'))
  }
  blocked(notice) {
    this.auth = { status: 'blocked', url: null, user_code: null, input_required: false, message: notice, session_id: null, auth_ui: authUi({ status: 'blocked', message: notice }, null) }
  }

  // a451: install the chosen AI (minutes). Not held inside change(): status polls must keep answering while it runs.
  async install() {
    if (!this.state.harness) throw new OnboardingError('SETUP_HARNESS_REQUIRED', 409, message('onboarding.harnessRequired'))
    if (this.state.started) throw new OnboardingError('SETUP_ALREADY_STARTED', 409, message('onboarding.alreadyStarted'))
    if (!this.cli?.supported) throw new OnboardingError('CLI_INSTALL_UNSUPPORTED', 409, message('onboarding.installUnsupported'))
    const harness = this.state.harness
    await this.cli.install(harness)
    return this.change(async () => {
      if (this.state.harness !== harness || this.state.started) return this.snapshot()
      if (this.cli.absent(harness)) this.blockAuth()
      else if (!this.state.authSession) await this.signIn()
      return this.snapshot()
    })
  }

  input(input) {
    return this.change(async () => {
      if (!this.state.authSession || this.state.started) throw new OnboardingError('SETUP_AUTH_NOT_RUNNING', 409, message('onboarding.authNotRunning'))
      await this.take(this.driver.input(this.state.harness, input, this.target()))
      return this.snapshot()
    })
  }

  // locale: the app's non-ja language; the guide is started and instructed in it (absent = ja).
  start(_, locale) {
    return this.change(async () => {
      if (this.state.started) return this.snapshot()
      if (!this.state.harness || !this.state.guideBotId) throw new OnboardingError('SETUP_HARNESS_REQUIRED', 409, message('onboarding.harnessRequired'))
      // status closes a running login terminal once the official CLI reports authenticated (HarnessAuth.observe).
      // The saved key wins over a trial sign-in left running.
      if (this.ready(this.state.harness) && this.state.authSession) { await this.driver.cancel(this.state.harness, this.target()); this.state.authSession = null }
      await this.readAuth()
      if (this.auth.status !== 'authenticated') throw new OnboardingError('SETUP_AUTH_REQUIRED', 409, this.auth.message || message('onboarding.authRequired'))
      const bot = this.bots.get(this.state.guideBotId)
      if (!bot) throw new OnboardingError('SETUP_GUIDE_MISSING', 500, message('onboarding.guideMissing'))
      // Kept in the state file (not the snapshot): prepareStartup appends the same language to the guide's rules, also after a restart.
      this.state.locale = locale
      await this.startConversation(bot, this.guideInstructions())
      this.step('GUIDE_STARTED')
      await this.save()
      return this.snapshot()
    })
  }

  async prepareStartup(bot, context) {
    if (bot.id !== this.state.guideBotId || this.state.complete) return
    const text = message('onboarding.guideSection', { instructions: this.guideInstructions() }, this.state.locale)
    if (this.projectFiles) await this.projectFiles.appendInstructions(bot, text, context)
    else await appendFile(join(bot.project, 'AGENTS.md'), text)
  }

  guideInstructions() { return message('onboarding.guideInstructions', {}, this.state.locale) }

  complete(botId = this.state.guideBotId) {
    return this.change(async () => {
      if (!this.takes('COMPLETE') || botId !== this.state.guideBotId) throw new OnboardingError('SETUP_GUIDE_REQUIRED', 409, message('onboarding.guideRequired'))
      await this.subscriptions.completeSetup(botId)
      this.step('COMPLETE')
      await this.save()
      return this.snapshot()
    })
  }

  change(run) { const result = this.pending.then(run, run); this.pending = result; return result }
  async save() {
    await mkdir(dirname(this.path), { recursive: true })
    // Older versions refuse an unknown harness value and lose the module after a rollback; they ignore an added field.
    const added = HARNESS_TABLE[this.state.harness]?.olderUsageRefusesId ? { harness: null, addedHarness: this.state.harness } : {}
    await writeFile(this.path + '.tmp', JSON.stringify({ schema: 'bellteam.onboarding.v1', ...this.state, ...added }) + '\n', { mode: 0o600 })
    await rename(this.path + '.tmp', this.path)
  }
}
