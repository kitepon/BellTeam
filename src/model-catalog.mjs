// ハーネス固有の取得・モデルID・エフォートの変換はAitermが所有する。
// BellTeamは編集時と設定変更時に実行環境の一覧を取得し、永続化・再試行はしない。
import { AitermClient } from './aiterm-client.mjs'
import fillMachine from './model-label-fill.machine.json' with { type: 'json' }
import { mcpDisconnectContext } from './mcp-request-context.mjs'
import { harnessCliWait, HARNESS_NOT_INSTALLED, NAMES } from './harness-cli-wait.mjs'
import { OPENCODE_MACHINE, fuelOf, openCodeCreditOn, openCodeKeyEnv, openCodeKeyRevision, openCodeLaunchRow, openCodeModelName } from './opencode-fuel.mjs'

const HARNESSES = { claude: 'claude-code', codex: 'codex-cli', grok: 'grok-cli', cursor: 'cursor-cli', antigravity: 'antigravity-cli' }

export const CATALOG_HARNESSES = Object.freeze(Object.keys(HARNESSES))

// opencode-seat.md "Ports for the apps": nothing to list without a sign-in on this server or a key.
const SIGN_IN_OR_KEY = '「AIの認証」でログインするか、Gemini APIキーを登録してください。お試しのモデルは、端末で使う時も、このサーバーでのログインが必要です。'

export class ModelCatalogError extends Error {
  constructor(code, harness, detail) {
    super(code === HARNESS_NOT_INSTALLED ? detail : `${NAMES[harness] ?? harness}のモデル一覧を取得できません（${detail}）`)
    this.code = code
    this.harness = harness
  }
}

export class LiveModelCatalog {
  // harnessCli: usage's window or a function returning it (a451, cli-not-installed.md N6); null reads every CLI as installed.
  // harnesses: members' harness list (array or function returning it), the only holder of the developer gate (gemini-web README section 6); null = no gemini-web.
  // geminiWeb: the geminiWebSeat port or a function returning it (gemini-web-seat.md "Models and settings"); the parent attaches it where it builds the seat.
  constructor({ client = () => new AitermClient(), cwd = process.env.BELLTEAM_ROOT ?? process.cwd(), harnessCli = null, harnesses = null, geminiWeb = null, openCode = null, log = line => process.stdout.write(`${line}\n`), now = Date.now } = {}) {
    this.harnesses = harnesses
    this.geminiWeb = geminiWeb
    // opencode-seat.md: the switch and the key; null = trial models only.
    this.openCode = openCode
    this.client = client
    this.log = log
    this.harnessCli = harnessCli
    this.cwd = cwd
    this.now = now
    this.labels = new Map() // harness -> Map(model id -> display_name), memory only
    this.labelFills = new Set()
    this.labelQuietUntil = new Map()
    this.labelWatchers = new Set()
  }

  // Port `model-catalog` (members/profiles.md "Model pill display label"): never waits and never throws; a miss fills in the background.
  labelOf(harness, modelId) {
    if (!modelId) return null
    const label = this.labels.get(harness)?.get(modelId)
    if (label) return label
    // Only the CLI catalogs fill on a miss: gemini-web is read when asked (signed out, its read opens the Owner's login pane).
    const state = this.labelFills.has(harness) ? 'reading' : this.now() < this.labelQuietUntil.get(harness) ? 'quiet' : 'idle'
    if (Object.hasOwn(HARNESSES, harness) && fillMachine.states[state].on.MISS) {
      this.labelFills.add(harness)
      // The read logs its own failure (forHarness); the labels already held stay.
      this.forHarness(harness).catch(() => {}).finally(() => this.labelFills.delete(harness))
    }
    return null
  }

  watchLabels(listener) {
    this.labelWatchers.add(listener)
    return () => this.labelWatchers.delete(listener)
  }

  logRead(harness, started, failure) {
    const ended = Date.now(), exit = mcpDisconnectContext(failure)
    this.log(`model-catalog harness=${harness} start=${new Date(started).toISOString()} end=${new Date(ended).toISOString()} ms=${ended - started} outcome=${failure ? `error code=${failure.code ?? 'UNKNOWN'} message=${JSON.stringify(String(failure.message).slice(0, 200))}${exit ? ` exit_code=${exit.exit_code} signal=${exit.signal} initiator=${exit.initiator}` : ''}` : 'ok'}`)
  }

  holdLabels(harness, models) {
    const next = new Map(), older = []
    for (const model of models) {
      const label = typeof model.display_name === 'string' ? model.display_name.trim() : ''
      if (!label) continue
      next.set(model.id, label)
      // profiles.md "Effort-suffixed Antigravity IDs": saved profiles still hold the older <family>-<effort> IDs Aiterm accepts.
      if (harness === 'antigravity') for (const effort of model.efforts ?? []) older.push([`${model.id}-${effort}`, label])
    }
    // After every listed ID, so a listed one wins whatever the order.
    for (const [id, label] of older) if (!next.has(id)) next.set(id, label)
    const held = this.labels.get(harness)
    this.labels.set(harness, next)
    if (next.size === (held?.size ?? 0) && [...next].every(([id, label]) => held?.get(id) === label)) return
    for (const listener of this.labelWatchers) {
      try { listener(harness) } catch (error) { this.log(`model-catalog labels listener failed: ${error.message}`) }
    }
  }

  attachGeminiWeb(geminiWeb) { this.geminiWeb = geminiWeb }
  attachOpenCode(openCode) { this.openCode = openCode }

  // gw05 (gemini-web-seat.md "Models and settings"): the Gemini Web picker is not an Aiterm CLI; its list is read live from the page (no file: the Body image ships no config/models.json), developer builds only.
  servesGeminiWeb() {
    const list = typeof this.harnesses === 'function' ? this.harnesses() : this.harnesses
    return Array.isArray(list) && list.includes('gemini-web')
  }

  // a451: a missing CLI has no model list. Not a failure: the install notice comes back (nothing filed in BugHub).
  async requireCli(harness) {
    const port = typeof this.harnessCli === 'function' ? this.harnessCli() : this.harnessCli
    // usage asks the box about these two only on demand, so right after a restart nothing is known yet: ask before calling Aiterm.
    // A failed question leaves the read to decide.
    if (harness === 'antigravity' || harness === 'opencode') {
      try {
        if ([undefined, 'checking'].includes(port?.installed?.()?.[harness]?.state)) await port?.recheck?.(harness)
      } catch {}
    }
    const wait = harnessCliWait(port, harness)
    if (wait) throw new ModelCatalogError(HARNESS_NOT_INSTALLED, harness, wait.notice ?? '確かめています')
  }

  // Read each time: the switch decides which providers are asked and whether the key goes along.
  // Callers at the same moment with the same switch and key share the running read; nothing is kept after it ends.
  async forOpenCode() {
    await this.requireCli('opencode')
    const credit = await openCodeCreditOn(this.openCode)
    const key = credit ? await openCodeKeyRevision(this.openCode) : false
    const reads = this.openCodeReads ??= new Map()
    if (!reads.has(key)) reads.set(key, this.readOpenCode(credit).finally(() => reads.delete(key)))
    return reads.get(key)
  }

  async readOpenCode(credit) {
    const started = Date.now(), client = this.client()
    let failure = null
    try {
      const read = async keyed => {
        const options = client.seatProject != null ? { launchProject: this.cwd } : keyed ? { env: process.env } : {}
        const result = await client.call('agent_models', { harness: OPENCODE_MACHINE, cwd: this.cwd, allowed_providers: keyed ? ['google-ai-plan', 'google'] : ['google-ai-plan'] },
          { ...options, ...(keyed ? { privateEnv: openCodeKeyEnv(this.openCode) } : {}) })
        const value = result.structuredContent ?? JSON.parse(result.content.find(item => item.type === 'text')?.text)
        if (value?.schema !== 'aiterm.agent-models.v1' || value.harness !== OPENCODE_MACHINE || !Array.isArray(value.efforts) || !Array.isArray(value.models)
          || !value.models.every(model => typeof model?.id === 'string' && Array.isArray(model.efforts)))
          throw new ModelCatalogError('MODEL_CATALOG_INVALID', 'opencode', 'Aitermの応答形式が一致しません')
        return value
      }
      let value
      // A key that cannot be had leaves the trial models listed.
      try { value = await read(credit) } catch (error) {
        if (!credit || error?.code !== 'OPENCODE_API_KEY_PROBLEM') throw error
        value = await read(false)
      }
      const models = value.models.filter(model => fuelOf(model.id) === 'trial' || credit && fuelOf(model.id) === 'credit')
        .map(model => ({ ...model, fuel: fuelOf(model.id), display_name: openCodeModelName(model) }))
      if (!models.length) throw new ModelCatalogError('MODEL_CATALOG_UNAVAILABLE', 'opencode', SIGN_IN_OR_KEY)
      return { efforts: value.efforts, models, source: value.source, harnessVersion: value.harness_version,
        defaultModel: models.find(model => model.fuel === 'trial')?.id ?? models[0].id, fastUnavailable: null }
    } catch (error) {
      failure = error
      if (error instanceof ModelCatalogError) throw error
      // A session that did not open for want of a sign-in or a key names both ways out.
      throw new ModelCatalogError('MODEL_CATALOG_UNAVAILABLE', 'opencode', openCodeLaunchRow('google-ai-plan/', error) ? SIGN_IN_OR_KEY : error.publicMessage ?? error.message)
    } finally {
      this.logRead('opencode', started, failure)
      await client.close()
    }
  }

  async forGeminiWeb() {
    const port = typeof this.geminiWeb === 'function' ? this.geminiWeb() : this.geminiWeb
    if (typeof port?.listModels !== 'function') throw new ModelCatalogError('MODEL_CATALOG_UNAVAILABLE', 'gemini-web', 'Gemini Webの席から一覧を取得できません')
    let value
    try { value = await port.listModels() }
    catch (error) {
      throw new ModelCatalogError('MODEL_CATALOG_UNAVAILABLE', 'gemini-web', error?.code === 'GEMINI_WEB_AUTH_REQUIRED' ? 'Gemini Webにログインしてください' : (error?.message ?? 'unknown'))
    }
    const strings = list => Array.isArray(list) && list.every(item => typeof item === 'string')
    if (!Array.isArray(value?.models) || value.models.length === 0 || !value.models.every(model => typeof model?.id === 'string' && model.id && typeof model.label === 'string' && strings(model.efforts)))
      throw new ModelCatalogError('MODEL_CATALOG_INVALID', 'gemini-web', 'Gemini Webの応答形式が一致しません')
    return { efforts: [...new Set(value.models.flatMap(model => model.efforts))],
      models: value.models.map(model => ({ id: model.id, display_name: model.label, efforts: model.efforts, default_effort: null, hidden: false, fast: false })),
      source: 'gemini-web picker', harnessVersion: null, defaultModel: value.models[0].id, fastUnavailable: null }
  }

  // Every successful read feeds the labels. A read that ended is not repeated for a label for 10 minutes;
  // a CLI that is not ready yet spawned nothing, so the next miss asks again.
  async forHarness(harness) {
    let value
    try { value = await this.readHarness(harness) }
    catch (error) {
      if (error?.code !== HARNESS_NOT_INSTALLED) this.labelQuietUntil.set(harness, this.now() + 600_000)
      throw error
    }
    this.labelQuietUntil.set(harness, this.now() + 600_000)
    this.holdLabels(harness, value.models)
    return value
  }

  async readHarness(harness) {
    if (harness === 'gemini-web' && this.servesGeminiWeb()) return this.forGeminiWeb()
    // opencode-seat.md: in every distribution. Not in HARNESSES: never an automatic continuation target.
    if (harness === 'opencode') return this.forOpenCode()
    const kind = HARNESSES[harness]
    if (!Object.hasOwn(HARNESSES, harness)) throw new ModelCatalogError('MODEL_HARNESS_INVALID', harness, '未対応のCLIです')
    await this.requireCli(harness)
    // CLIの一覧取得で会話・配送用のMCP接続を待たせないよう、短命の接続を使う。
    const client = this.client()
    const started = Date.now()
    let failure
    try {
      // boundary-details.md (a04): Claudeの一覧は席と同じ枠ログインで取る。渡すのは枠名だけ。
      // shortcut: 有効枠でなく常に1st。両枠が同じ一覧を返す間だけ有効。枠で一覧が分かれたらHarnessAccounts.effectiveSlotを接続する。
      const result = await client.call('agent_models', { harness: kind, cwd: this.cwd }, harness === 'claude' ? { claudeLogin: '1st' } : {})
      const value = result.structuredContent ?? JSON.parse(result.content.find(item => item.type === 'text')?.text)
      // 外部MCPの形式異常を空の候補として扱わない。
      if (value?.schema !== 'aiterm.agent-models.v1' || value.harness !== kind
        || !Array.isArray(value.efforts) || !value.efforts.every(effort => typeof effort === 'string')
        || !Array.isArray(value.models) || value.models.length === 0
        || !value.models.every(model => typeof model.id === 'string' && Array.isArray(model.efforts)
          && model.efforts.every(effort => typeof effort === 'string'))
        || (value.fast_unavailable != null && typeof value.fast_unavailable.message !== 'string'))
        throw new ModelCatalogError('MODEL_CATALOG_INVALID', harness, 'Aitermの応答形式が一致しません')
      // fast_unavailable: そのCLIのアカウントでファストモードを使えない時の理由（{ code, message }）。使える時と、先に分からないCLIは null。
      return { efforts: value.efforts, models: value.models, source: value.source,
        harnessVersion: value.harness_version, defaultModel: value.default_model,
        fastUnavailable: value.fast_unavailable ?? null }
    } catch (error) {
      failure = error
      if (error instanceof ModelCatalogError) throw error
      const code = error instanceof SyntaxError ? 'MODEL_CATALOG_INVALID'
        : error.message.includes('MODEL_CATALOG_INVALID') ? 'MODEL_CATALOG_INVALID' : 'MODEL_CATALOG_UNAVAILABLE'
      throw new ModelCatalogError(code, harness, error.message)
    } finally {
      // One line per read in the kept Body journal, so a slow /api/models names the harness (bug 8c6fded6, 2026-12-19: 125 s, no log named it).
      // The Aiterm child's stderr is inherited by the Body's own stderr.
      this.logRead(harness, started, failure)
      await client.close()
    }
  }

  // Audit F47: the MCP's `list_models` is asked by seats again and again; it may read one list a minute (the settings screen keeps reading live).
  listCached(harness, options) {
    return this.#cached(harness ?? '', () => this.list(harness), options)
  }

  // Audit F62: background summaries check the selected model on every run; one CLI read a minute is enough.
  forHarnessCached(harness, options) {
    return this.#cached(`one:${harness}`, () => this.forHarness(harness), options)
  }

  #cached(key, load, { ttlMs = 60_000, now = Date.now } = {}) {
    const hit = (this.cached ??= new Map()).get(key)
    if (hit && now() - hit.at < ttlMs) return hit.read
    const read = load()
    this.cached.set(key, { at: now(), read })
    // A refusal (an unsupported harness) is not worth keeping.
    read.catch(() => this.cached.delete(key))
    return read
  }

  async list(harness) {
    const names = harness ? [harness] : [...Object.keys(HARNESSES), ...(this.servesGeminiWeb() ? ['gemini-web'] : []), 'opencode']
    if (harness && !Object.hasOwn(HARNESSES, harness) && !(harness === 'gemini-web' && this.servesGeminiWeb()) && harness !== 'opencode') throw new ModelCatalogError('MODEL_HARNESS_INVALID', harness, '未対応のCLIです')
    const results = await Promise.allSettled(names.map(name => this.forHarness(name)))
    return Object.fromEntries(results.map((result, i) => [names[i], result.status === 'fulfilled' ? result.value
      : { efforts: [], models: [], error: { code: result.reason.code, message: result.reason.message } }]))
  }
}
