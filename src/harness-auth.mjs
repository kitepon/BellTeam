// 初期設定の後に、AIの公式認証をやり直す入口（オーナー裁定 2026-10-05、Approval Box K-UTA3UC）。
// AIの認証が切れると、その種類のメンバーは全員止まり、入り直しを頼める席も無くなる。
// 設置した人が設定の画面から自分で戻せるように、初期設定と同じ公式認証の進行をここでも渡す。
// 認証の画面の出し方と資格情報は、Aitermと公式CLIが持つ。BellTeamは進行を中継するだけで、資格情報に触れない。
import { isAbsolute, join } from 'node:path'
import { runtimeEnvironment } from './runtime-home.mjs'
import { HARNESS, HARNESSES } from './onboarding.mjs'
import { authUi, authResponse, authReceipt } from './auth-ui.mjs'

const SETTINGS_HARNESS = { ...HARNESS, antigravity: 'antigravity-cli' }
const SETTINGS_HARNESSES = [...HARNESSES, { id: 'antigravity', name: 'Antigravity' }]

// 認証し直しを始める前に、利用者へ知らせる事。公式CLIの動きで、Aiterm 0.53.1 で確かめた範囲（エレグ、2026-10-06）。
// Codexの公式ログインは、始めた時点で今の資格情報を消す。ClaudeとCursorは、途中でやめれば残る。Grokは確かめられていない。
const START_WARNING = {
  codex: 'Codexは、認証し直しを始めた時点で今の認証が消えます。途中でやめても元に戻りません。認証が済むまで、Codexを使うメンバーは起動できません。',
  grok: 'Grokは、認証し直しを途中でやめた時に今の認証が残るかを確かめられていません。認証が済むまで、Grokを使うメンバーが起動できなくなる事があります。',
  antigravity: 'BellTeamは公式Antigravity CLI（agy acp）にACPクライアントとして接続します。個人向けのGoogle OAuthで認証する場合は、普段使うGoogleアカウントと分け、Antigravity専用のGoogleアカウントを使うことをおすすめします。',
}

// 公式の状態を見ただけの時に、利用者へ出す文。Aitermの文は道具を呼ぶ側（AI）へ向けた物なので、設定の画面にはこちらを出す。
const STATUS_MESSAGE = {
  blocked: 'このAIは認証されていないか、認証の期限が切れています。「認証する」から公式サイトで認証してください。',
  failed: '認証の状態を確かめられませんでした（通信できないか、認証の期限が切れています）。「認証し直す」で入り直せます。',
}
// Claudeの公式CLIは、期限が切れた後も認証済みと答える（Aiterm 0.53.1 でも見分けられない）。
const CLAUDE_AUTHENTICATED_MESSAGE = 'Claudeは、認証の期限切れを見分けられない事があります。Claudeのメンバーが認証の誤りで止まる時は、認証し直してください。'

export class HarnessAuthError extends Error {
  constructor(code, status, message) { super(message); this.code = code; this.status = status }
}

export function harnessAuthSlot(harness, slot = '1st') {
  if (!['1st', '2nd'].includes(slot) || harness !== 'claude' && slot !== '1st')
    throw new HarnessAuthError('HARNESS_AUTH_SLOT_INVALID', 400, '認証するアカウントを選んでください。')
  return slot
}
export const harnessAuthKey = (harness, slot) => slot === '2nd' ? `${harness}:2nd` : harness
export const harnessAuthStateKeyValid = key => Object.hasOwn(SETTINGS_HARNESS, key) || key === 'claude:2nd'

export class HarnessAuth {
  constructor({ bots, client, accounts, cli = null }) {
    this.bots = bots
    this.cli = cli
    this.client = client
    this.accounts = accounts
    // 1st keeps the legacy key; only the second Claude slot adds a separate session.
    this.sessions = new Map()
    this.receipts = new Map()
    this.pending = Promise.resolve()
  }

  list({ antigravityRelogin = false } = {}) {
    const members = id => [...this.bots.values()].filter(bot => bot.harness === id).length
    return { harnesses: SETTINGS_HARNESSES.flatMap(({ id, name }) => {
      const install = this.cli?.view(id)
      if (id === 'antigravity' && !install) return []
      return [{ id, name, members: members(id), startWarning: START_WARNING[id] ?? null, reloginSupported: id !== 'antigravity' || antigravityRelogin,
        ...(install ? { install } : {}) }]
    }) }
  }

  status(harness, options = {}, selected = options) {
    return this.change(async () => {
      this.require(harness)
      this.requireInstalled(harness)
      const slot = harnessAuthSlot(harness, selected?.slot)
      return this.observe(harness, slot)
    })
  }

  start(harness, options = {}, selected = options) {
    return this.change(async () => {
      this.require(harness)
      this.requireInstalled(harness)
      const slot = harnessAuthSlot(harness, selected?.slot), key = harnessAuthKey(harness, slot)
      const previous = this.receipts.get(key)
      if (this.sessions.has(key)) await this.end(harness, slot)
      // 認証済みに見える時も公式ログインを始める。
      const relogin = harness !== 'antigravity' || selected.antigravityRelogin === true
        && (await this.call(harness, 'status', {}, slot)).status === 'authenticated'
      const receipt = await this.call(harness, 'start', relogin ? { relogin: true } : {}, slot, previous)
      // relogin を知らないAitermは引数を捨て、認証済みなら何も始めずに返す。始まっていない事を、認証済みと取り違えない。
      if (relogin && receipt.status === 'authenticated' && !receipt.session_id)
        throw new HarnessAuthError('HARNESS_AUTH_RELOGIN_UNSUPPORTED', 409, 'このサーバーのAitermは、認証済みのAIの認証のやり直しに対応していません。BellTeamを更新してください。')
      if (receipt.session_id) this.sessions.set(key, receipt.session_id)
      return this.snapshot(harness, receipt, slot)
    })
  }

  input(harness, input, options = {}, selected = options) {
    return this.change(async () => {
      this.require(harness)
      const slot = harnessAuthSlot(harness, selected?.slot), key = harnessAuthKey(harness, slot)
      const session = this.sessions.get(key)
      if (!session) throw new HarnessAuthError('HARNESS_AUTH_NOT_RUNNING', 409, '認証のやり直しを開始してください。')
      const responseOptions = authResponse(input, session, authUi(this.receipts.get(key) ?? {}, session))
      let receipt
      try { receipt = await this.call(harness, 'respond', responseOptions, slot) }
      catch (cause) {
        const error = new HarnessAuthError('HARNESS_AUTH_RESPONSE_UNCONFIRMED', 502, '認証結果を確認できませんでした。状態を更新してください。')
        error.cause = cause
        error.effect = cause.effect ?? 'unknown'
        if (cause.code === 'AUTH_RESPONSE_NOT_ISSUED') { error.code = cause.code; error.status = 409; error.message = cause.message }
        throw error
      }
      if (receipt.status === 'authenticated') {
        await this.end(harness, slot)
        if (harness === 'claude') await this.accounts?.list?.().catch(() => {})
      }
      return this.snapshot(harness, receipt, slot)
    })
  }

  cancel(harness, options = {}, selected = options) {
    return this.change(async () => {
      this.require(harness)
      const slot = harnessAuthSlot(harness, selected?.slot), key = harnessAuthKey(harness, slot)
      if (this.sessions.has(key)) await this.end(harness, slot)
      return { harness, ...(harness === 'claude' ? { slot, account_label: null } : {}), auth: null }
    })
  }

  // Owner 2026-12-06: sign out an authenticated AI through the official CLI (Aiterm agent_auth logout, aiterm-mcp >= 0.70.153).
  // Claude is not here: its login is a token file execution deletes (DELETE /api/accounts/claude/:slot/login).
  remove(harness, options = {}, selected = options) {
    return this.change(async () => {
      this.require(harness)
      if (harness === 'claude')
        throw new HarnessAuthError('HARNESS_AUTH_REMOVE_CLAUDE', 400, 'Claudeの認証は、アカウントの画面から削除してください。')
      this.requireInstalled(harness)
      const slot = harnessAuthSlot(harness, selected?.slot)
      if (this.sessions.has(harnessAuthKey(harness, slot))) await this.end(harness, slot)
      let receipt
      try { receipt = await this.call(harness, 'logout', {}, slot) }
      catch (cause) {
        // shortcut: an older Aiterm's refusal of an unknown action is recognised by its message, not a code; tighten when Aiterm names one.
        if (/action/iu.test(String(cause?.message)) && !/LOGOUT_REJECTED/u.test(String(cause?.code))) {
          const error = new HarnessAuthError('HARNESS_AUTH_LOGOUT_UNSUPPORTED', 409, 'このサーバーのAitermは、認証の削除に対応していません。BellTeamを更新してください。')
          error.cause = cause
          throw error
        }
        throw cause
      }
      if (receipt.status === 'failed')
        throw new HarnessAuthError('HARNESS_AUTH_LOGOUT_FAILED', 502, receipt.message ?? '認証を削除できませんでした。')
      return this.snapshot(harness, receipt, slot)
    })
  }

  // a451: an AI that is not on this server cannot log in; say so in the one plain sentence instead of an Aiterm failure.
  requireInstalled(harness) {
    if (this.cli?.absent(harness)) throw new HarnessAuthError('HARNESS_NOT_INSTALLED', 409, this.cli.notice(harness))
  }

  require(harness) {
    if (!Object.hasOwn(SETTINGS_HARNESS, harness) || harness === 'antigravity' && !this.cli?.view(harness))
      throw new HarnessAuthError('HARNESS_AUTH_HARNESS_INVALID', 400, 'AIの種類を選んでください。')
  }

  // 公式の状態を見る。進行中の認証が通っていたら、その端末を閉じる。
  async observe(harness, slot) {
    const key = harnessAuthKey(harness, slot)
    const receipt = await this.call(harness, 'status', {}, slot)
    if (receipt.status === 'authenticated' && this.sessions.has(key)) {
      await this.end(harness, slot)
      if (harness === 'claude') await this.accounts?.list?.().catch(() => {})
    }
    return this.snapshot(harness, receipt, slot)
  }

  async end(harness, slot) {
    const key = harnessAuthKey(harness, slot)
    // Claude: a session from the older auth-login mode is refused by the token mode; forgetting it lets the next start run.
    try { await this.call(harness, 'cancel', {}, slot) } catch (error) { if (harness !== 'claude') throw error }
    this.sessions.delete(key)
    this.receipts.delete(key)
  }

  async call(harness, action, options = {}, slot = '1st', previous = this.receipts.get(harnessAuthKey(harness, slot))) {
    const key = harnessAuthKey(harness, slot)
    let configurationRoot, tokenFile
    if (harness === 'claude') {
      try {
        if (!this.accounts?.prepare) throw new HarnessAuthError('HARNESS_AUTH_ACCOUNTS_UNAVAILABLE', 503, 'アカウントの保存場所を用意できませんでした。少し待ってから、もう一度お試しください。')
        const prepared = await this.accounts.prepare(harness, slot)
        if (typeof prepared?.configurationRoot !== 'string' || !isAbsolute(prepared.configurationRoot) || prepared.configurationRoot.includes('\0'))
          throw new HarnessAuthError('HARNESS_AUTH_ACCOUNTS_INVALID', 502, '認証先のアカウントを確認できませんでした。')
        if (prepared.tokenFile !== undefined && (typeof prepared.tokenFile !== 'string' || !isAbsolute(prepared.tokenFile) || prepared.tokenFile.includes('\0')))
          throw new HarnessAuthError('HARNESS_AUTH_ACCOUNTS_INVALID', 502, '認証先のアカウントを確認できませんでした。')
        configurationRoot = prepared.configurationRoot
        tokenFile = prepared.tokenFile
      } catch (error) {
        if (slot === '1st' && ['HARNESS_AUTH_ACCOUNTS_UNAVAILABLE', 'EXECUTION_REQUEST_INVALID'].includes(error?.code)) configurationRoot = undefined
        else throw new HarnessAuthError('HARNESS_AUTH_ACCOUNTS_UNAVAILABLE', 503, 'アカウントの保存場所を用意できませんでした。少し待ってから、もう一度お試しください。')
      }
    }
    let account
    if (harness === 'claude' && action !== 'cancel') {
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
    const cwd = [...this.bots.values()].find(bot => bot.harness === harness)?.project
    const result = await this.client.call('agent_auth', {
      harness: SETTINGS_HARNESS[harness], action, ...options, ...tokenLogin,
      ...(configurationRoot ? { configuration_root: configurationRoot } : {}),
      ...(session ? { session_id: session } : {}),
      ...(cwd ? { cwd } : {}),
    }, this.client.authOptions?.() ?? { env: runtimeEnvironment() })
    const receipt = authReceipt(result, session, () => new HarnessAuthError('HARNESS_AUTH_RESPONSE_INVALID', 502, 'Aitermの公式認証の応答を読み取れません。'))
    // An older Aiterm drops login/token_file and would run `claude auth login`, which never makes the slot usable for seats.
    if (tokenLogin.login && receipt.login !== 'oauth_token')
      throw new HarnessAuthError('HARNESS_AUTH_LOGIN_UNSUPPORTED', 409, `このサーバーのAitermは、${slot === '2nd' ? '2つ目' : '1つ目'}のアカウントのログインに対応していません。BellTeamを更新してください。`)
    if (harness === 'claude' && receipt.account_label !== undefined && receipt.account_label !== null && typeof receipt.account_label !== 'string')
      throw new HarnessAuthError('HARNESS_AUTH_RESPONSE_INVALID', 502, 'Aitermの公式認証の応答を読み取れません。')
    const active = action !== 'cancel' && receipt.status !== 'authenticated' && Boolean(session || receipt.session_id)
    const loggedIn = account?.loggedIn === true || active && (previous?.status === 'authenticated'
      || account?.loggedIn !== false && previous?.loggedIn === true)
    const relogin = active && loggedIn
    const value = harness === 'claude' ? { ...receipt, slot,
      status: relogin && receipt.status === 'blocked' ? 'waiting' : receipt.status,
      account_label: relogin ? account?.label ?? previous?.account_label ?? receipt.account_label ?? null : receipt.account_label ?? null,
      loggedIn: receipt.status === 'authenticated' || loggedIn } : receipt
    this.receipts.set(key, value)
    return value
  }

  // 初期設定の auth と同じ形。無い値はnull、input_required は必ず真偽で返す（アプリは初期設定と同じ型で読む）。
  // message は、公式認証が進行中ならAitermの案内をそのまま、状態を見ただけなら利用者向けの文にする。
  snapshot(harness, receipt, slot = '1st') {
    const key = harnessAuthKey(harness, slot)
    const message = this.sessions.has(key) ? receipt.message ?? null
      : receipt.status === 'authenticated' ? (harness === 'claude' ? CLAUDE_AUTHENTICATED_MESSAGE : null)
        : STATUS_MESSAGE[receipt.status] ?? receipt.message ?? null
    return { harness, ...(harness === 'claude' ? { slot, account_label: receipt.account_label ?? null } : {}), auth: {
      status: receipt.status, url: receipt.url ?? null, user_code: receipt.user_code ?? null,
      input_required: receipt.input_required === true, message,
      session_id: this.sessions.get(key) ?? null,
      auth_ui: authUi({ ...receipt, message }, this.sessions.get(key) ?? receipt.session_id),
    } }
  }

  change(run) { const result = this.pending.then(run, run); this.pending = result; return result }
}
