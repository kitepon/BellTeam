import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { runtimeEnvironment } from './runtime-home.mjs'
import { authUi, authResponse, authReceipt } from './auth-ui.mjs'
import guide from '../config/setup-guide.json' with { type: 'json' }
import { retiredHarness } from './retired-harness.mjs'

export const HARNESS = { claude: 'claude-code', codex: 'codex-cli', grok: 'grok-cli', cursor: 'cursor-cli' }
export const HARNESSES = Object.entries({ claude: 'Claude', codex: 'Codex', grok: 'Grok', cursor: 'Cursor' }).map(([id, name]) => ({ id, name }))
export const GUIDE_BOT_ID = 'bot-guide'
export const GUIDE_INSTRUCTIONS = `あなたはBellTeamの初期設定と最初のチーム体験を案内するメンバーです。最初に利用者へ簡潔に挨拶し、設定の質問から入るのではなく、まず最初のAIチームを1つ作って動かしてみる体験を提案してください。\n次の定番テンプレートを提示し、利用者が選べばcreate_botとcreate_roomを使って2〜3人のメンバーとルームをすぐ作成し、そのルームで最初の相談を試すよう案内してください：\n1. 開発チーム（設計担当・実装担当・レビュー担当）\n2. リサーチ・企画チーム（調査担当・まとめ提案担当）\n3. パーソナル秘書チーム（予定とタスク整理担当・調べもの担当）\n4. 自分で決める（1人ずつカスタム作成）\n追加機能の設定は、最初のチーム体験の後や利用者から希望があったときに進めます。現在の状態はget_settings、設定の更新はupdate_settingsを使います。必要な機能だけ有効にし、不要・未設定の機能は無効のままにします。設定の入力値を推測で作らず、外部サービスの準備が必要な場合は公式手順を調べて利用者と進めます。\nAPIキーや合言葉はrequest_secret(toolId="bellteam-settings")で専用入力を依頼してください。提出後に届くrequestIdをupdate_settingsのsecretRequestIdへ渡せます。値を表示したり、会話へ書いたりしないでください。\n最初のチーム体験や利用者が希望した設定の実動作を確認し、利用者と初期設定が済んだと合意したらcomplete_setupを使います。サーバー本体・初期設定の案内・保存した会話の閲覧や書き出し・管理操作は無料で使えます。初期設定後の各ネイティブアプリ（iPhone・iPad・Mac・Windows・Linux・Android）からの通常会話と予定操作には月額980円（税込・最初の1か月無料）の購読が必要で、購入・復元・解約は各アプリの設定「利用と課金」から行います。App Store・Google Playの購読は同じアカウントで全アプリから利用できます。`

export class OnboardingError extends Error {
  constructor(code, status, message) { super(message); this.code = code; this.status = status }
}

export class Onboarding {
  constructor({ root, path = join(root, 'shared/onboarding.json'), bots, client, subscriptions, startConversation, projectFiles = null, cli = null }) {
    this.cli = cli
    this.path = path
    this.bots = bots
    this.client = client
    this.subscriptions = subscriptions
    this.startConversation = startConversation
    this.projectFiles = projectFiles
    this.state = { harness: null, guideBotId: null, authSession: null, started: false, complete: false }
    this.auth = null
    this.pending = Promise.resolve()
  }

  async initialize({ readOnly = false } = {}) {
    try {
      const state = JSON.parse(await readFile(this.path, 'utf8'))
      if (state.schema !== 'bellteam.onboarding.v1' || (state.harness !== null && !Object.hasOwn(HARNESS, state.harness) && !retiredHarness(state.harness))
        || typeof state.started !== 'boolean' || typeof state.complete !== 'boolean'
        || !(state.guideBotId === null || typeof state.guideBotId === 'string')
        || !(state.authSession === null || typeof state.authSession === 'string')) throw new OnboardingError('SETUP_STATE_INVALID', 500, '初期設定の保存内容を読み取れません。')
      // a365: a retired choice before the guide conversation started means no choice yet; the file itself is left as it is.
      this.state = retiredHarness(state.harness) && !state.started ? { ...state, harness: null, authSession: null } : state
    } catch (error) {
      if (error.code !== 'ENOENT' || readOnly) throw error
      // 既存の利用環境では初回設定を要求せず、現在のメンバーを保持する。
      if (this.bots.size) this.state = { ...this.state, started: true, complete: true }
      await this.save()
    }
  }

  snapshot() {
    const install = id => this.cli?.view(id) ?? null, chosen = this.state.harness && Object.hasOwn(HARNESS, this.state.harness) ? install(this.state.harness) : null
    return {
      phase: this.state.started ? 'ready' : this.state.harness ? 'authenticate' : 'select_harness',
      harness: this.state.harness, harnesses: HARNESSES.map(item => install(item.id) ? { ...item, install: install(item.id) } : item), guideBotId: this.state.guideBotId,
      ...(chosen ? { install: chosen } : {}),
      complete: this.state.complete, auth: this.auth && {
        status: this.auth.status, url: this.auth.url ?? null, user_code: this.auth.user_code ?? null,
        input_required: this.auth.input_required === true, message: this.auth.message ?? null,
        session_id: this.state.authSession,
        auth_ui: authUi(this.auth, this.state.authSession),
      },
    }
  }

  status() {
    return this.change(async () => {
      if (this.state.harness && !this.state.started) { if (this.absent()) this.blockAuth(); else await this.callAuth('status') }
      return this.snapshot()
    })
  }

  select(harness) {
    return this.change(async () => {
      if (!Object.hasOwn(HARNESS, harness)) throw new OnboardingError('SETUP_HARNESS_INVALID', 400, '使うAIを選んでください。')
      if (this.state.started) throw new OnboardingError('SETUP_ALREADY_STARTED', 409, '案内役との会話は開始済みです。メンバーの設定からAIを変更してください。')
      if (this.state.authSession) await this.callAuth('cancel')
      this.state.harness = harness
      this.state.authSession = null
      await this.save()
      const existing = this.bots.get(GUIDE_BOT_ID)
      const bot = existing ? await this.bots.update(existing.id, { harness }) : await this.bots.create({ ...guide, harness }, { id: GUIDE_BOT_ID })
      this.state.guideBotId = bot.id
      await this.save()
      // a451: the AI is not on this server yet; the first step is to install it (install()), the login follows.
      if (this.absent()) { this.blockAuth(); return this.snapshot() }
      await this.callAuth('start')
      this.state.authSession = this.auth.session_id
      await this.save()
      return this.snapshot()
    })
  }

  absent() { return Boolean(this.state.harness && this.cli?.absent(this.state.harness)) }
  // Same closed shape as an Aiterm receipt, so a client that does not know `install` still shows one plain sentence and no wrong button.
  blockAuth() { this.auth = { status: 'blocked', url: null, user_code: null, input_required: false, message: this.cli.notice(this.state.harness) } }

  // a451: install the chosen AI (minutes). Not held inside change(): status polls must keep answering while it runs.
  async install() {
    if (!this.state.harness) throw new OnboardingError('SETUP_HARNESS_REQUIRED', 409, '最初に使うAIを選んでください。')
    if (this.state.started) throw new OnboardingError('SETUP_ALREADY_STARTED', 409, '案内役との会話は開始済みです。メンバーの設定からAIを変更してください。')
    if (!this.cli?.supported) throw new OnboardingError('CLI_INSTALL_UNSUPPORTED', 409, 'このBellTeamの本体は、入れる機能にまだ対応していません。BellTeamを更新してください。')
    const harness = this.state.harness
    await this.cli.install(harness)
    return this.change(async () => {
      if (this.state.harness !== harness || this.state.started) return this.snapshot()
      if (this.cli.absent(harness)) this.blockAuth()
      else if (!this.state.authSession) {
        await this.callAuth('start')
        this.state.authSession = this.auth.session_id
        await this.save()
      }
      return this.snapshot()
    })
  }

  input(input) {
    return this.change(async () => {
      if (!this.state.authSession || this.state.started) throw new OnboardingError('SETUP_AUTH_NOT_RUNNING', 409, '公式認証を開始してください。')
      const options = authResponse(input, this.state.authSession, authUi(this.auth ?? {}, this.state.authSession))
      try { await this.callAuth('respond', options) }
      catch (cause) {
        const error = new OnboardingError('SETUP_AUTH_RESPONSE_UNCONFIRMED', 502, '認証結果を確認できませんでした。状態を更新してください。')
        error.cause = cause
        error.effect = cause.effect ?? 'unknown'
        if (cause.code === 'AUTH_RESPONSE_NOT_ISSUED') { error.code = cause.code; error.status = 409; error.message = cause.message }
        throw error
      }
      return this.snapshot()
    })
  }

  start() {
    return this.change(async () => {
      if (this.state.started) return this.snapshot()
      if (!this.state.harness || !this.state.guideBotId) throw new OnboardingError('SETUP_HARNESS_REQUIRED', 409, '最初に使うAIを選んでください。')
      await this.callAuth('status')
      if (this.auth.status !== 'authenticated') throw new OnboardingError('SETUP_AUTH_REQUIRED', 409, this.auth.message || '公式認証を完了してから確認してください。')
      if (this.state.authSession) {
        const authenticated = this.auth
        await this.callAuth('cancel')
        this.auth = authenticated
        this.state.authSession = null
        await this.save()
      }
      const bot = this.bots.get(this.state.guideBotId)
      if (!bot) throw new OnboardingError('SETUP_GUIDE_MISSING', 500, '初期設定の案内役が見つかりません。')
      await this.startConversation(bot, GUIDE_INSTRUCTIONS)
      this.state.started = true
      await this.save()
      return this.snapshot()
    })
  }

  async prepareStartup(bot, context) {
    if (bot.id !== this.state.guideBotId || this.state.complete) return
    const text = `\n# 初期設定の案内\n\n${GUIDE_INSTRUCTIONS}\n`
    if (this.projectFiles) await this.projectFiles.appendInstructions(bot, text, context)
    else await appendFile(join(bot.project, 'AGENTS.md'), text)
  }

  complete(botId = this.state.guideBotId) {
    return this.change(async () => {
      if (!this.state.started || botId !== this.state.guideBotId) throw new OnboardingError('SETUP_GUIDE_REQUIRED', 409, '案内役と初期設定を進めてください。')
      await this.subscriptions.completeSetup(botId)
      this.state.complete = true
      await this.save()
      return this.snapshot()
    })
  }

  async callAuth(action, options = {}) {
    const result = await this.client.call('agent_auth', {
      harness: HARNESS[this.state.harness], action,
      ...options,
      ...(this.state.authSession ? { session_id: this.state.authSession } : {}),
      ...(this.state.guideBotId ? { cwd: this.bots.get(this.state.guideBotId)?.project } : {}),
    }, this.client.authOptions?.() ?? { env: runtimeEnvironment() })
    const receipt = authReceipt(result, this.state.authSession, () => new OnboardingError('SETUP_AUTH_RESPONSE_INVALID', 502, 'Aitermの公式認証の応答を読み取れません。'))
    this.auth = receipt
  }

  change(run) { const result = this.pending.then(run, run); this.pending = result; return result }
  async save() {
    await mkdir(dirname(this.path), { recursive: true })
    await writeFile(this.path + '.tmp', JSON.stringify({ schema: 'bellteam.onboarding.v1', ...this.state }) + '\n', { mode: 0o600 })
    await rename(this.path + '.tmp', this.path)
  }
}
