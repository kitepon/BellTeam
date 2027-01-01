// 初期設定の後に、AIの公式認証をやり直す入口（オーナー裁定 2026-10-05、Approval Box K-UTA3UC）。
// AIの認証が切れると、その種類のメンバーは全員止まり、入り直しを頼める席も無くなる。
// 設置した人が設定の画面から自分で戻せるように、初期設定と同じ公式認証の進行をここでも渡す。
// 認証の画面の出し方と資格情報は、Aitermと公式CLIが持つ。BellTeamは進行を中継するだけで、資格情報に触れない。
import { isAbsolute, join } from 'node:path'
import { runtimeEnvironment } from './runtime-home.mjs'
import { HARNESS_KIND, HARNESSES } from './onboarding.mjs'
import { authUi, authResponse, authInput, authReceipt } from './auth-ui.mjs'
import { message } from './usage/messages.mjs'
import loginMachine from './auth-login.machine.json' with { type: 'json' }
import queueMachine from './harness-auth-queue.machine.json' with { type: 'json' }

// 認証し直しを始める前に、利用者へ知らせる事。Antigravityは常に専用アカウントの案内。
// Codex: Aiterm >= 0.70.183 は relogin_safety を返す（destructive の時だけ警告）。返さない古いAitermでは、従来どおり常に警告する。
// Grokは 1.0.106 で途中でやめても残ると確認済み（エレグ、2026-12-20）なので警告しない。
const START_WARNING = {
  codex: message('auth.startWarning.codex'),
  antigravity: message('auth.startWarning.antigravity'),
}
const SAFETY = ['destructive', 'non_destructive']

// 公式の状態を見ただけの時に、利用者へ出す文。Aitermの文は道具を呼ぶ側（AI）へ向けた物なので、設定の画面にはこちらを出す。
const STATUS_MESSAGE = {
  blocked: message('auth.status.blocked'),
  failed: message('auth.status.failed'),
}
// Claudeの公式CLIは、期限が切れた後も認証済みと答える（Aiterm 0.53.1 でも見分けられない）。
const CLAUDE_AUTHENTICATED_MESSAGE = message('auth.claudeAuthenticated')

// OpenCode (opencode-seat.md) signs in here but is no first-setup AI, so it is not in HARNESS_KIND. The sign-in is bound to the machine that starts it.
const AUTH_KIND = { ...HARNESS_KIND, opencode: 'opencode-machine' }
const OPENCODE_SIGN_IN_MESSAGE = message('auth.openCode.signIn')
const OPENCODE_ADDRESS_REFUSED_MESSAGE = message('auth.openCode.addressRefused')
// Aiterm names OpenCode's own refusal of a pasted address before its instruction: "OpenCode: <reason>. Open the sign-in address...".
const OPENCODE_REFUSAL = /^OpenCode: .*Open the sign-in address/su
// Google's data terms of the trial, on the row and every snapshot; apps show them before each start.
const OPENCODE_TERMS = message('auth.openCode.startTerms'), OPENCODE_TERMINAL_TERMS = message('auth.openCode.startTermsTerminal')

export class HarnessAuthError extends Error {
  constructor(code, status, message) { super(message); this.code = code; this.status = status }
}

export function harnessAuthSlot(harness, slot = '1st') {
  if (!['1st', '2nd'].includes(slot) || harness !== 'claude' && slot !== '1st')
    throw new HarnessAuthError('HARNESS_AUTH_SLOT_INVALID', 400, message('auth.slotInvalid'))
  return slot
}
// A remote terminal is addressed like a slot: "@<terminalId>" (state key "<harness>@<terminalId>").
export const harnessAuthTerminalValid = value => typeof value === 'string' && /^[\w.:-]{1,200}$/u.test(value)
export function harnessAuthTarget(harness, selected = {}) {
  if (selected?.terminalId === undefined) return harnessAuthSlot(harness, selected?.slot)
  if (!harnessAuthTerminalValid(selected.terminalId)) throw new HarnessAuthError('HARNESS_AUTH_TERMINAL_INVALID', 400, message('auth.terminalInvalid'))
  if (selected.slot !== undefined) throw new HarnessAuthError('HARNESS_AUTH_TERMINAL_SLOT_CONFLICT', 400, message('auth.terminalSlotConflict'))
  return `@${selected.terminalId}`
}
export const harnessAuthKey = (harness, slot) => slot.startsWith('@') ? `${harness}${slot}` : slot === '2nd' ? `${harness}:2nd` : harness
export const harnessAuthStateKeyValid = key => Object.hasOwn(AUTH_KIND, key) || key === 'claude:2nd'
  || /^(claude|codex|grok|cursor|antigravity|opencode)@[\w.:-]{1,200}$/u.test(key)

// Who a snapshot is about: a terminal by id, a Claude slot by slot + account label, others by harness alone.
const identity = (harness, slot, accountLabel) => slot.startsWith('@') ? { terminalId: slot.slice(1) }
  : harness === 'claude' ? { slot, account_label: accountLabel } : {}

export class HarnessAuth {
  constructor({ bots, client, accounts, cli = null }) {
    this.bots = bots
    this.cli = cli
    this.client = client
    this.accounts = accounts
    // 1st keeps the legacy key; only the second Claude slot adds a separate session.
    this.sessions = new Map()
    this.receipts = new Map()
    // Per terminal: whether its Aiterm can relogin (antigravity); the parent decides from the terminal's os and Aiterm version.
    this.reloginByKey = new Map()
    // Aiterm >= 0.70.183 says per login whether starting it again would erase the current one (relogin_safety on start/status receipts).
    this.safetyByKey = new Map()
    // Tail of the operation queue per state key, so one slow terminal never delays another login.
    this.pending = new Map()
    // The status entry at the tail of a key's queue that has not started: later status calls share it.
    this.waiting = new Map()
  }

  // auth-login.machine.json: a key with a session id is running. Only step() writes the sessions, as the machine says.
  takes(key, type) { return loginMachine.states[this.sessions.has(key) ? 'running' : 'idle'].on[type]?.target }
  step(key, type, session = this.sessions.get(key)) {
    const next = this.takes(key, type)
    if (next === 'running') this.sessions.set(key, session)
    else if (next === 'idle') this.sessions.delete(key)
  }
  // A session that was running before a restart is taken over; the next status reads its real state.
  adopt(key, session) { this.step(key, 'ADOPT', session) }

  list({ antigravityRelogin = false } = {}) {
    const members = id => [...this.bots.values()].filter(bot => bot.harness === id).length
    return { harnesses: [...HARNESSES, { id: 'opencode', name: 'OpenCode' }].flatMap(({ id, name }) => {
      const install = this.cli?.view(id)
      if ((id === 'antigravity' || id === 'opencode') && !install) return []
      return [{ id, name, members: members(id), startWarning: this.warning(id, id), removable: this.removable(id), reloginSupported: id !== 'antigravity' || antigravityRelogin,
        ...(id === 'opencode' ? { startTerms: OPENCODE_TERMS } : {}), ...(install ? { install } : {}) }]
    }) }
  }

  warning(harness, key) { return harness === 'codex' && this.safetyByKey.get(key) === 'non_destructive' ? null : START_WARNING[harness] ?? null }
  // Whether this body can sign the AI out: Claude's login is a token file the accounts port deletes; the others go through Aiterm's logout.
  // Aiterm refuses logout for opencode-machine, so OpenCode is never offered for removal.
  removable(harness, slot = '1st') { return harness !== 'opencode' && (harness !== 'claude' || slot.startsWith('@') || typeof this.accounts?.removeLogin === 'function') }

  // gemini-web (README §6/§7): a row only the parent can allow, built on request and never held in the projection; no CLI, so no install,
  // relogin or start/input (require() refuses the id).
  buildGeminiWebRow(login, members = [...this.bots.values()].filter(bot => bot.harness === 'gemini-web').length) {
    return { id: 'gemini-web', name: 'Gemini Web', members,
      startWarning: null, reloginSupported: false, ...(login ? { login } : {}) }
  }

  status(harness, options = {}, selected = options) {
    return this.change(harness, selected, async () => {
      this.require(harness, selected)
      this.requireInstalled(harness, selected)
      const slot = harnessAuthTarget(harness, selected)
      return this.observe(harness, slot)
    }, true)
  }

  start(harness, options = {}, selected = options) {
    return this.change(harness, selected, async () => {
      this.require(harness, selected)
      this.requireInstalled(harness, selected)
      const slot = harnessAuthTarget(harness, selected), key = harnessAuthKey(harness, slot)
      const previous = this.receipts.get(key)
      if (this.sessions.has(key)) await this.end(harness, slot)
      // 認証済みに見える時も公式ログインを始める。
      // relogin: false (setup) never restarts a login that already works.
      const relogin = selected.relogin !== false && (harness !== 'antigravity' || selected.antigravityRelogin === true
        && (await this.call(harness, 'status', {}, slot)).status === 'authenticated')
      // Claude's token login always opens setup-token on start, so a slot that already works is asked first.
      if (selected.relogin === false && harness === 'claude') {
        // A parent older than this code refuses status under the setup roots: then start the login as before.
        const current = await this.call(harness, 'status', {}, slot, previous).catch(() => null)
        if (current?.status === 'authenticated') return this.snapshot(harness, current, slot)
      }
      const receipt = await this.call(harness, 'start', relogin ? { relogin: true } : {}, slot, previous)
      // relogin を知らないAitermは引数を捨て、認証済みなら何も始めずに返す。始まっていない事を、認証済みと取り違えない。
      if (relogin && receipt.status === 'authenticated' && !receipt.session_id)
        throw new HarnessAuthError('HARNESS_AUTH_RELOGIN_UNSUPPORTED', 409, message('auth.reloginUnsupported'))
      if (receipt.session_id) this.step(key, 'STARTED', receipt.session_id)
      return this.snapshot(harness, receipt, slot)
    })
  }

  input(harness, input, options = {}, selected = options) {
    return this.change(harness, selected, async () => {
      this.require(harness, selected)
      const slot = harnessAuthTarget(harness, selected), key = harnessAuthKey(harness, slot)
      const session = this.sessions.get(key)
      if (!this.takes(key, 'INPUT')) throw new HarnessAuthError('HARNESS_AUTH_NOT_RUNNING', 409, message('auth.notRunning'))
      // The live-terminal form {session_id, text, submit?} / {session_id, key} is gated by the session id only; the older bound form keeps its binding and digest.
      const live = input && typeof input === 'object' && ['session_id', 'text', 'key'].some(name => Object.hasOwn(input, name))
      const responseOptions = live ? authInput(input, session) : authResponse(input, session, authUi(this.receipts.get(key) ?? {}, session))
      let receipt
      try { receipt = await this.call(harness, live ? 'input' : 'respond', responseOptions, slot) }
      catch (cause) {
        const error = new HarnessAuthError('HARNESS_AUTH_RESPONSE_UNCONFIRMED', 502, message('auth.responseUnconfirmed'))
        error.cause = cause
        error.effect = cause.effect ?? 'unknown'
        if (cause.code === 'AUTH_RESPONSE_NOT_ISSUED') { error.code = cause.code; error.status = 409; error.message = cause.message }
        throw error
      }
      await this.settle(harness, slot, receipt)
      return this.snapshot(harness, receipt, slot)
    })
  }

  cancel(harness, options = {}, selected = options) {
    return this.change(harness, selected, async () => {
      this.require(harness, selected)
      const slot = harnessAuthTarget(harness, selected), key = harnessAuthKey(harness, slot)
      if (this.sessions.has(key)) await this.end(harness, slot)
      return { harness, ...identity(harness, slot, null), ...this.terms(harness, slot), auth: null }
    })
  }

  // Owner 2026-12-06 / 2026-12-20: sign an AI out, one policy for all five AIs and for terminals.
  // Local Claude: its login is the slot's token file, deleted by the accounts port (execution accounts.removeLogin).
  // Everything else (and a terminal's Claude, which logs in with the terminal's own CLI): Aiterm agent_auth logout (aiterm-mcp >= 0.70.153).
  remove(harness, options = {}, selected = options) {
    return this.change(harness, selected, async () => {
      this.require(harness, selected)
      this.requireInstalled(harness, selected)
      const slot = harnessAuthTarget(harness, selected), key = harnessAuthKey(harness, slot)
      if (harness === 'opencode') throw new HarnessAuthError('HARNESS_AUTH_LOGOUT_UNSUPPORTED', 409, message('auth.logoutUnsupported'))
      if (this.sessions.has(key)) await this.end(harness, slot)
      if (harness === 'claude' && !slot.startsWith('@')) {
        if (typeof this.accounts?.removeLogin !== 'function') throw new HarnessAuthError('HARNESS_AUTH_ACCOUNTS_UNAVAILABLE', 503, message('auth.accountsUnavailable'))
        await this.accounts.removeLogin(harness, slot)
        const receipt = { schema: 'aiterm.agent-auth-result.v1', status: 'blocked', loggedIn: false, slot, account_label: null }
        this.receipts.set(key, receipt)
        return this.snapshot(harness, receipt, slot)
      }
      let receipt
      try { receipt = await this.call(harness, 'logout', {}, slot) }
      catch (cause) {
        // shortcut: an older Aiterm's refusal of an unknown action is recognised by its message, not a code; tighten when Aiterm names one.
        if (cause?.code === 'REMOTE_AITERM_TOO_OLD' || /action/iu.test(String(cause?.message)) && !/LOGOUT_REJECTED/u.test(String(cause?.code))) {
          const error = new HarnessAuthError('HARNESS_AUTH_LOGOUT_UNSUPPORTED', 409, message('auth.logoutUnsupported'))
          error.cause = cause
          throw error
        }
        throw cause
      }
      if (receipt.status === 'failed')
        throw new HarnessAuthError('HARNESS_AUTH_LOGOUT_FAILED', 502, receipt.message ?? message('auth.logoutFailed'))
      return this.snapshot(harness, receipt, slot)
    })
  }

  // a451: an AI that is not on this server cannot log in; say so in the one plain sentence instead of an Aiterm failure.
  requireInstalled(harness, selected) {
    // A terminal runs its own CLI; the server's install state says nothing about it.
    if (selected?.terminalId === undefined && this.cli?.absent(harness)) throw new HarnessAuthError('HARNESS_NOT_INSTALLED', 409, this.cli.notice(harness))
  }

  require(harness, selected) {
    if (!Object.hasOwn(AUTH_KIND, harness) || harness === 'antigravity' && selected?.terminalId === undefined && !this.cli?.view(harness)
      || harness === 'opencode' && selected?.terminalId === undefined && !this.cli?.view(harness))
      throw new HarnessAuthError('HARNESS_AUTH_HARNESS_INVALID', 400, message('auth.harnessInvalid'))
  }

  // 公式の状態を見る。進行中の認証が通っていたら、その端末を閉じる。
  async observe(harness, slot) {
    const receipt = await this.call(harness, 'status', {}, slot)
    await this.settle(harness, slot, receipt)
    return this.snapshot(harness, receipt, slot)
  }

  // Self-exit of Running (state table): authenticated closes the terminal; a failed login, or a blocked answer without a session (expired idle/absolute TTL, pane gone),
  // means Aiterm no longer holds it, so the id is forgotten and never polled again. The final receipt (with its last screen) is returned once by the caller.
  async settle(harness, slot, receipt) {
    const key = harnessAuthKey(harness, slot)
    if (!this.sessions.has(key)) return
    if (receipt.status === 'authenticated') {
      await this.end(harness, slot)
      if (harness === 'claude' && !slot.startsWith('@')) await this.accounts?.list?.().catch(() => {})
    } else if (receipt.status === 'failed' || receipt.status === 'blocked' && !receipt.session_id) this.step(key, 'GONE')
  }

  async end(harness, slot) {
    const key = harnessAuthKey(harness, slot)
    // Claude: a session from the older auth-login mode is refused by the token mode; forgetting it lets the next start run.
    try { await this.call(harness, 'cancel', {}, slot) } catch (error) { if (harness !== 'claude') throw error }
    this.step(key, 'ENDED')
    this.receipts.delete(key)
  }

  async call(harness, action, options = {}, slot = '1st', previous = this.receipts.get(harnessAuthKey(harness, slot))) {
    const key = harnessAuthKey(harness, slot)
    let configurationRoot, tokenFile
    // A terminal logs in with its own official CLI account: no server slot, token file or configuration root ever goes with it.
    const terminalId = slot.startsWith('@') ? slot.slice(1) : null
    if (harness === 'claude' && !terminalId) {
      try {
        if (!this.accounts?.prepare) throw new HarnessAuthError('HARNESS_AUTH_ACCOUNTS_UNAVAILABLE', 503, message('auth.accountsUnavailable'))
        const prepared = await this.accounts.prepare(harness, slot)
        if (typeof prepared?.configurationRoot !== 'string' || !isAbsolute(prepared.configurationRoot) || prepared.configurationRoot.includes('\0'))
          throw new HarnessAuthError('HARNESS_AUTH_ACCOUNTS_INVALID', 502, message('auth.accountsInvalid'))
        if (prepared.tokenFile !== undefined && (typeof prepared.tokenFile !== 'string' || !isAbsolute(prepared.tokenFile) || prepared.tokenFile.includes('\0')))
          throw new HarnessAuthError('HARNESS_AUTH_ACCOUNTS_INVALID', 502, message('auth.accountsInvalid'))
        configurationRoot = prepared.configurationRoot
        tokenFile = prepared.tokenFile
      } catch (error) {
        if (slot === '1st' && ['HARNESS_AUTH_ACCOUNTS_UNAVAILABLE', 'EXECUTION_REQUEST_INVALID'].includes(error?.code)) configurationRoot = undefined
        else throw new HarnessAuthError('HARNESS_AUTH_ACCOUNTS_UNAVAILABLE', 503, message('auth.accountsUnavailable'))
      }
    }
    let account
    if (harness === 'claude' && !terminalId && action !== 'cancel') {
      // Login metadata enriches the display; its absence must not stop official auth.
      try {
        const accounts = await this.accounts?.list?.()
        account = accounts?.harnesses?.find(value => value.harness === harness)?.slots?.find(value => value.slot === slot)
      } catch {}
    }
    // One login per slot (execution harness-accounts.md): every seat logs in from the slot's oauth-token; Aiterm writes it via setup-token.
    // A body older than PR #1048 gives no tokenFile: 1st keeps the CLI login, 2nd keeps its previous root path.
    if (harness === 'claude' && !tokenFile && slot === '2nd') tokenFile = join(configurationRoot, 'oauth-token')
    const tokenLogin = tokenFile ? { login: 'oauth_token', token_file: tokenFile } : {}
    const session = this.sessions.get(key)
    // A terminal has no server project: the remote Aiterm uses the terminal's own HOME.
    const cwd = terminalId ? undefined : [...this.bots.values()].find(bot => bot.harness === harness)?.project
    let result
    try {
      result = await this.client.call('agent_auth', {
        harness: AUTH_KIND[harness], action, ...options, ...tokenLogin,
        // Only the trial provider signs in; the API key is a setting, never part of this flow.
        ...(harness === 'opencode' ? { allowed_providers: ['google-ai-plan'] } : {}),
        ...(configurationRoot ? { configuration_root: configurationRoot } : {}),
        ...(terminalId ? { terminalId } : {}),
        ...(session ? { session_id: session } : {}),
        ...(cwd ? { cwd } : {}),
      }, this.client.authOptions?.() ?? { env: runtimeEnvironment() })
    } catch (error) {
      // The terminal's connection changed under a running login: that session can never continue, so forget it.
      if (error?.code === 'HARNESS_AUTH_REMOTE_TARGET_CHANGED') { this.step(key, 'TARGET_CHANGED'); this.receipts.delete(key) }
      throw error
    }
    if (terminalId && typeof result?.reloginSupported === 'boolean') this.reloginByKey.set(key, result.reloginSupported)
    const receipt = authReceipt(result, session, () => new HarnessAuthError('HARNESS_AUTH_RESPONSE_INVALID', 502, message('auth.responseInvalid')))
    if (SAFETY.includes(receipt.relogin_safety)) this.safetyByKey.set(key, receipt.relogin_safety)
    // An older Aiterm drops login/token_file and would run `claude auth login`, which never makes the slot usable for seats.
    if (tokenLogin.login && receipt.login !== 'oauth_token')
      throw new HarnessAuthError('HARNESS_AUTH_LOGIN_UNSUPPORTED', 409, message(`auth.loginUnsupported.${slot}`))
    if (harness === 'claude' && !terminalId && receipt.account_label !== undefined && receipt.account_label !== null && typeof receipt.account_label !== 'string')
      throw new HarnessAuthError('HARNESS_AUTH_RESPONSE_INVALID', 502, message('auth.responseInvalid'))
    const active = action !== 'cancel' && receipt.status !== 'authenticated' && Boolean(session || receipt.session_id)
    const loggedIn = account?.loggedIn === true || active && (previous?.status === 'authenticated'
      || account?.loggedIn !== false && previous?.loggedIn === true)
    const relogin = active && loggedIn
    const value = harness === 'claude' && !terminalId ? { ...receipt, slot,
      status: relogin && receipt.status === 'blocked' ? 'waiting' : receipt.status,
      account_label: relogin ? account?.label ?? previous?.account_label ?? receipt.account_label ?? null : receipt.account_label ?? null,
      loggedIn: receipt.status === 'authenticated' || loggedIn } : receipt
    this.receipts.set(key, value)
    return value
  }

  terms(harness, slot) {
    return harness === 'opencode' ? { startTerms: slot.startsWith('@') ? OPENCODE_TERMINAL_TERMS : OPENCODE_TERMS } : {}
  }

  // 初期設定の auth と同じ形。無い値はnull、input_required は必ず真偽で返す（アプリは初期設定と同じ型で読む）。
  // message は、公式認証が進行中ならAitermの案内をそのまま、状態を見ただけなら利用者向けの文にする。
  snapshot(harness, receipt, slot = '1st') {
    const key = harnessAuthKey(harness, slot)
    const signingIn = harness === 'opencode' && receipt.url && this.sessions.has(key)
    const refused = signingIn && OPENCODE_REFUSAL.test(receipt.message ?? '')
    const message = this.sessions.has(key) ? (refused ? OPENCODE_ADDRESS_REFUSED_MESSAGE : signingIn ? OPENCODE_SIGN_IN_MESSAGE : receipt.message ?? null)
      : receipt.status === 'authenticated' ? (harness === 'claude' ? CLAUDE_AUTHENTICATED_MESSAGE : null)
        : STATUS_MESSAGE[receipt.status] ?? receipt.message ?? null
    return { harness, ...identity(harness, slot, receipt.account_label ?? null),
      ...(slot.startsWith('@') && this.reloginByKey.has(key) ? { reloginSupported: this.reloginByKey.get(key) } : {}),
      removable: receipt.status === 'authenticated' && this.removable(harness, slot), startWarning: this.warning(harness, key), ...this.terms(harness, slot), auth: {
      status: receipt.status, url: receipt.url ?? null, user_code: receipt.user_code ?? null,
      input_required: receipt.input_required === true, message,
      session_id: this.sessions.get(key) ?? null,
      auth_ui: authUi({ ...receipt, message, ...(refused && receipt.auth_ui ? { auth_ui: { ...receipt.auth_ui, message } } : {}) }, this.sessions.get(key) ?? receipt.session_id),
      // The live screen (redacted by Aiterm). Volatile: never in a handoff, never persisted.
      ...(receipt.terminal ? { terminal: receipt.terminal } : {}),
    } }
  }

  // Same key runs in order; an unparsable target gets no lane and rejects inside run.
  // A shared entry (status) is joined only before it starts, so its answer is never older than the question.
  change(harness, selected, run, shared = false) {
    let key = null
    try { if (Object.hasOwn(AUTH_KIND, harness)) key = harnessAuthKey(harness, harnessAuthTarget(harness, selected)) } catch {}
    if (key === null) return Promise.resolve().then(run)
    // harness-auth-queue.machine.json: waiting holds the shareable tail, pending the tail of any other kind.
    const state = () => this.waiting.has(key) ? 'shareable' : this.pending.has(key) ? 'busy' : 'idle'
    const takes = type => queueMachine.states[state()].on[type]?.target
    if (shared && state() === 'shareable') return this.waiting.get(key)
    const start = () => {
      if (this.waiting.get(key) === result && takes('START') === 'busy') this.waiting.delete(key)
      return run()
    }
    const result = (this.pending.get(key) ?? Promise.resolve()).then(start, start)
    const next = takes(shared ? 'STATUS' : 'CHANGE')
    this.pending.set(key, result)
    if (next === 'shareable') this.waiting.set(key, result)
    else this.waiting.delete(key)
    const clear = () => { if (this.pending.get(key) === result && takes('SETTLED') === 'idle') this.pending.delete(key) }
    result.then(clear, clear)
    return result
  }
}
