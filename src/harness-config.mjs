import { MANAGED_MCP_IDS, codemodeManifestPath } from './user-tools.mjs'
import { CODEMODE_COMMAND, codemodeHarnesses, readCodemodeManifest } from './codemode.mjs'
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { runtimeEnvironment, runtimeHome } from './runtime-home.mjs'
import { purgeBotsClaudeAutoMemory, pruneHomeCaches } from './bot-environment.mjs'
import { defaultCallBridgeMcpUrl } from './distribution-profile.mjs'
import { BELLTEAM_MCP_PATH, CALL_BRIDGE_MCP_PATH, SEAT_HEADER, SEAT_VARIABLE, LAUNCH_HEADER, LAUNCH_VARIABLE } from './seat-mcp.mjs'
import { configureHarnessEntries, safeMessage, opencodeEntry, writeOpencodeServers } from './harness-entries.mjs'
import { aitermEntryVars, aitermRegistration, aitermRelay, configureAitermHooks } from './aiterm-hooks.mjs'
import { configureCursorInstructions } from './cursor-instructions.mjs'
import { writeAtomic } from './json-file.mjs'
import { throughlineBinary } from './throughline-runner.mjs'
import { fixedResumeBase } from './resume-policy.mjs'
import { isNativeRegistration } from './aiterm-native.mjs'

const appRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const execFileAsync = promisify(execFile)

export async function configureHarnesses(bots, home = runtimeHome(), { run = execFileAsync, aitermHooks = configureAitermHooks, entryVars = aitermEntryVars, aiterm = aitermRegistration, relay = aitermRelay, cursorInstructions = configureCursorInstructions, productEntries = configureHarnessEntries, callBridge, personalMcps = [], codemodeActive = codemodeHarnesses(), report = message => process.stderr.write(`${message}\n`) } = {}) {
  const registration = await aiterm().catch(() => null)
  const codemode = await writeHarnessConfig(bots, home, { callBridge, aiterm: async () => registration, relay, codemodeActive, report })
  // bd14 step 3 (Throughline >= 0.21.0): install places only Throughline's own files (commands, codex skill); its hooks come from its E1 below.
  await run(await throughlineBinary(), ['install', '--own-files'], { env: runtimeEnvironment(process.env, home) })
  // Cursor CLIは ~/.cursor/AGENTS.md を読まないので、起動時指示はsessionStartのhookで渡す。
  try {
    await cursorInstructions(home)
  } catch (error) {
    report(`BellTeam Cursor: 起動時指示のhookを登録できませんでした（${safeMessage(error)}）`)
  }
  // bd14: BellTeam is the one writer of the MCP entries and hooks of the products in config/harness-products.json (RTK and Aiterm included).
  // It runs where the RTK writer ran (after Throughline and the Cursor instructions); `aiterm` is the last E2 item, so each hook event keeps today's key and array order. A failure keeps the seat running.
  // With a native registration the Aiterm item gets its scope, provider and Codex binary as `vars`; without them (or without a native registration) that item is reported unusable and the seat keeps its hooks.
  const native = isNativeRegistration(registration?.args)
  let vars
  if (native) {
    try {
      vars = await entryVars(registration)
    } catch (error) {
      report(`BellTeam Aiterm: hookの登録に使う値を用意できませんでした（${safeMessage(error)}）`)
    }
  }
  let personalFailures = []
  try {
    personalFailures = (await productEntries(home, { run, report, relay: await relay(), personalMcps, ...(codemode ? { codemode } : {}), ...(vars ? { vars } : {}) }))?.personalFailures ?? []
  } catch (error) {
    personalFailures = [`MCPと hook の登録を適用できませんでした（${safeMessage(error)}）`]
    report(`BellTeam products: 製品のMCP・hook登録を適用できませんでした（${safeMessage(error)}）`)
  }
  // 旧登録（native以外）の席だけ、Aitermの公開登録関数で親配送hookを登録する。登録できなくてもBotは動かし、理由を記録する。
  if (!native) try {
    const { codex } = await aitermHooks(home, registration ? { registration } : {}) ?? {}
    // 席が動いている間に初めて登録した時は restart_required になる（その席は起き直すまで、番の途中の配送を受けない）。
    if (codex && codex.status !== 'ready')
      report(`BellTeam Aiterm: Codexの親配送hookは ${codex.status}${codex.reason_code ? `（${codex.reason_code}）` : ''}`)
  } catch (error) {
    report(`BellTeam Aiterm: 親配送のhookを登録できませんでした（${safeMessage(error)}）`)
  }
  return { personalFailures }
}

// CodexとCursorはMCPプロセスへ HOME・PATH・SHELL・TERM しか渡さない。Aitermは自分の環境を、開く端末へ受け継ぐ。
// この2つの席が開く端末でも git・gh・npm などの設定が効くように、席の環境から渡す変数を名前で挙げる。
// 本体専用の変数（合鍵など）は挙げない。
// BellTeamがどの席にも必ず付ける変数（bot-environment.mjs・runtime-home.mjs）。
const AITERM_SEAT_ENV_VARS = [
  'BELLTEAM_HOME', 'BELLTEAM_PROJECT', 'CODEX_HOME', 'GROK_HOME',
  'GH_CONFIG_DIR', 'GIT_CONFIG_SYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
  'npm_config_cache', 'npm_config_prefix', 'PIP_CACHE_DIR', 'SQLITE_TMPDIR', 'THROUGHLINE_HOME', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_BASH_EDIT_DIFF',
]
// 本体の環境にある時だけ席へ受け継がれる変数。
const AITERM_INHERITED_ENV_VARS = ['BELLTEAM_ROOT', 'PLAYWRIGHT_BROWSERS_PATH', 'RTK_TELEMETRY_DISABLED', 'RTK_SUPPRESS_HOOK_WARNING', 'LC_CTYPE']
// AitermがCLI起動時に付ける。本体の環境にはまだ無い場合がある。
// Aitermの子起動は、AITERM_AGENT_SESSION_IDがあるとrole/depth/lineage/delegationも読む（readAgentLineageSeed）。片方だけ渡すとCodex/Cursorの席から子を起こせない（Z11 lab 2026-11-14）。
const AITERM_RUNTIME_ENV_VARS = ['AITERM_SESSION_ID', 'AITERM_AGENT_SESSION_ID', 'AITERM_AGENT_LAUNCH_ID', 'AITERM_AGENT_ROLE', 'AITERM_AGENT_DEPTH', 'AITERM_AGENT_LINEAGE', 'AITERM_AGENT_DELEGATION_ALLOWED', 'AITERM_STATE_BASE', 'BELLTEAM_RUNTIME_GENERATION', 'CODEX_BIN', 'CLAUDE_BIN']
const AITERM_TEMP_ENV_VARS = ['TMPDIR', 'XDG_RUNTIME_DIR', 'TEMP', 'TMP']
const UNUSABLE_CODEX_MCPS = ['xcodebuildmcp', 'openai-api-key-local-confirmation']

export async function writeHarnessConfig(bots, home = runtimeHome(), { callBridge, aiterm = aitermRegistration, relay = aitermRelay, platform = process.platform, internalPort = Number(process.env.BELLTEAM_INTERNAL_PORT ?? 4181), environment = process.env, codemodeActive = codemodeHarnesses(environment), report = message => process.stderr.write(`${message}\n`) } = {}) {
  await Promise.all([
    mkdir(join(home, '.claude'), { recursive: true }),
    mkdir(join(home, '.codex'), { recursive: true }),
    mkdir(join(home, '.grok'), { recursive: true }),
    mkdir(join(home, '.cursor'), { recursive: true }),
  ])

  // bellteamと通話MCPはsupervisorの内部入口を使う。
  // 席の名札は各CLIの環境からヘッダへ写す。CLIごとの書き方の差はここだけに置く。
  const callBridgeEnabled = callBridge === undefined ? Boolean(process.env.BELLTEAM_CALL_BRIDGE_MCP_URL || defaultCallBridgeMcpUrl) : Boolean(callBridge.enabled)
  const seatUrl = path => `http://127.0.0.1:${internalPort}${path}`
  const seatServers = [['bellteam', BELLTEAM_MCP_PATH], ...(callBridgeEnabled ? [['call-bridge', CALL_BRIDGE_MCP_PATH]] : [])]
  // Code Mode: a server its registered gateway already carries gets no direct entry (configureHarnessEntries moves new ones).
  const behindGateway = async harness => {
    if (!codemodeActive.includes(harness)) return []
    const config = await readFile(join(home, harness === 'codex' ? '.codex/config.toml' : '.cursor/mcp.json'), 'utf8').catch(() => '')
    return config.includes(JSON.stringify(codemodeManifestPath(home, harness))) ? Object.keys(readCodemodeManifest(home, harness)) : []
  }
  const [codexGateway, cursorGateway] = await Promise.all(['codex', 'cursor'].map(behindGateway))
  // ask_readonly from a fork waits for the answer with no limit of its own; 30 days keeps the CLI from cutting that wait.
  const tomlSeat = (header, tail = '', skip = []) => seatServers.filter(([id]) => !skip.includes(id)).map(([id, path]) =>
    `[mcp_servers.${id}]\nurl = "${seatUrl(path)}"\n${header}\nstartup_timeout_sec = 30\ntool_timeout_sec = 2592000\n${tail}`).join('\n')
  const jsonSeat = (entry, skip = []) => Object.fromEntries(seatServers.filter(([id]) => !skip.includes(id)).map(([id, path]) => [id, entry(seatUrl(path))]))
  // Aitermの本体は、公開の入口 setup-node の mcpRegistration() が返す形（aiterm-setup が書く形と同じ）で起こす。同梱のaiterm-mcpを読めない環境では、PATH上の aiterm-mcp を起動先にする。
  // 中継（mcp-lazy）がある環境では、その本体を中継ごしに登録する。本体は席がAitermの道具を呼ぶまで起きない。
  const bundledAiterm = await aiterm().catch(() => null)
  const relayPath = bundledAiterm ? await relay() : null
  const resumeBase = fixedResumeBase(environment)
  const runtimeNames = AITERM_RUNTIME_ENV_VARS.filter(name => !resumeBase || name !== 'AITERM_STATE_BASE')
  const aitermFor = harness => {
    const server = relayPath ? relayedAiterm(relayPath, bundledAiterm, harness, home) : bundledAiterm ?? { command: 'aiterm-mcp', args: [] }
    return resumeBase ? { ...server, env: { ...server.env, AITERM_STATE_BASE: resumeBase } } : server
  }
  const aitermToml = harness => {
    const server = aitermFor(harness)
    const env = server.env ? `env = { ${Object.entries(server.env).map(([name, value]) => `${name} = ${JSON.stringify(value)}`).join(', ')} }\n` : ''
    return `[mcp_servers.aiterm]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\n${env}startup_timeout_sec = 30\ntool_timeout_sec = 120\n`
  }
  // Codexは、挙げた名前が席の環境に無ければ渡さないだけなので、全部挙げる。
  const codexMcp = `${tomlSeat(`env_http_headers = { "${SEAT_HEADER}" = "${SEAT_VARIABLE}", "${LAUNCH_HEADER}" = "${LAUNCH_VARIABLE}" }`, '', codexGateway)}\n${aitermToml('codex')}env_vars = ${JSON.stringify([...AITERM_SEAT_ENV_VARS, ...AITERM_INHERITED_ENV_VARS, ...runtimeNames, ...AITERM_TEMP_ENV_VARS])}\n`
  // Cursorは \${env:名前} を席の環境の値へ置き換える。環境に無い名前は置き換えず、その文字列のまま渡してしまう。
  // 受け継ぐだけの変数は、本体の環境にある時だけ挙げる。
  // runtimeと一時領域はCLI固有の値もあるため、本体の有無で除外しない。
  // 未定義の参照はrun-aiterm-mcpがAiterm/中継へ渡す前に取り除く。
  const cursorAitermEnv = Object.fromEntries([...AITERM_SEAT_ENV_VARS, ...AITERM_INHERITED_ENV_VARS.filter(name => environment[name]), ...runtimeNames, ...AITERM_TEMP_ENV_VARS]
    .map(name => [name, `\${env:${name}}`]))
  const grokMcp = `${tomlSeat(`headers = { "${SEAT_HEADER}" = "\${${SEAT_VARIABLE}}", "${LAUNCH_HEADER}" = "\${${LAUNCH_VARIABLE}}" }`, 'enabled = true\n')}\n${aitermToml('grok')}enabled = true\n`
  const claudeMcp = { ...jsonSeat(url => ({ type: 'http', url, headers: { [SEAT_HEADER]: `\${${SEAT_VARIABLE}}`, [LAUNCH_HEADER]: `\${${LAUNCH_VARIABLE}}` } })), aiterm: aitermFor('claude') }
  const cursorAiterm = aitermFor('cursor')
  const cursorMcp = { ...jsonSeat(url => ({ url, headers: { [SEAT_HEADER]: `\${env:${SEAT_VARIABLE}}`, [LAUNCH_HEADER]: `\${env:${LAUNCH_VARIABLE}}` } }), cursorGateway), aiterm: {
    ...cursorAiterm,
    command: process.execPath,
    args: [join(appRoot, 'src/run-aiterm-mcp.mjs'), cursorAiterm.command, ...(cursorAiterm.args ?? [])],
    env: { ...cursorAitermEnv, ...cursorAiterm.env },
  } }
  // What configureHarnessEntries needs to put behind the gateway: the seat servers and each CLI's own form of the one entry.
  const seatEntries = jsonSeat(url => ({ url, headers: { [SEAT_HEADER]: `\${${SEAT_VARIABLE}}`, [LAUNCH_HEADER]: `\${${LAUNCH_VARIABLE}}` } }))
  const aitermVariables = [...AITERM_SEAT_ENV_VARS, ...AITERM_INHERITED_ENV_VARS, ...runtimeNames, ...AITERM_TEMP_ENV_VARS]
  const codemodeEntry = (harness, { path, variables }) => {
    const args = ['--config', path]
    if (harness === 'codex') return { command: CODEMODE_COMMAND, args, env_vars: [...new Set([...aitermVariables, ...variables])], startup_timeout_sec: 30, tool_timeout_sec: 2592000 }
    const extra = Object.fromEntries(variables.filter(name => environment[name]).map(name => [name, `\${env:${name}}`]))
    return { command: process.execPath, args: [join(appRoot, 'src/run-aiterm-mcp.mjs'), CODEMODE_COMMAND, ...args], env: { ...extra, ...cursorAitermEnv } }
  }
  // Codexのアカウントに入っているプラグインは、席ごとにMCPを起こす。
  // build-ios-apps の `npx xcodebuildmcp` はXcodeの無い環境では使えない。
  // openai-developers の `openai-api-key-local-confirmation` はAPIキー設定の確認フォームで、人のいない席では答えられない。
  // 同じ名前の無効なMCPをこの設定に置いて起動させない。
  // アカウントのプラグインは外さない（外すと、同じアカウントのMacからも消える）。
  const codexUnusableMcp = platform === 'darwin' ? '' : UNUSABLE_CODEX_MCPS.map(id => `\n[mcp_servers.${id}]\ncommand = "true"\nenabled = false\n`).join('')
  const codexProjects = [...bots.values()].map(bot => `\n[projects."${bot.project}"]\ntrust_level = "trusted"\n`).join('')
  await Promise.all([
    writeCodexConfig(join(home, '.codex/config.toml'), bots, `approval_policy = "never"\nsandbox_mode = "danger-full-access"\n\n${codexMcp}${codexUnusableMcp}${codexProjects}`),
    writeGrokConfig(join(home, '.grok/config.toml'), `[ui]\npermission_mode = "always-approve"\n\n${grokMcp}`),
    trustGrokFolders(join(home, '.grok/trusted_folders.toml'), [...bots.values()].map(bot => bot.project)),
    mergeMcpConfig(join(home, '.claude.json'), claudeMcp, [...bots.values()].map(bot => bot.project)),
    acceptBypassPrompt(join(home, '.claude/settings.json')),
    mergeMcpConfig(join(home, '.cursor/mcp.json'), cursorMcp),
    writeAntigravityMcp(join(home, '.gemini/config/mcp_config.json'), aitermFor('antigravity'))
      .catch(error => report(`BellTeam Antigravity: MCP登録を適用できませんでした（${safeMessage(error)}）`)),
    // OpenCode gets bellteam and call-bridge only through the launch (per-seat headers): one route per server.
    writeOpencodeServers(home, { aiterm: opencodeEntry(aitermFor('opencode')) }, ['bellteam', 'call-bridge'])
      .catch(error => report(`BellTeam OpenCode: MCP登録を適用できませんでした（${safeMessage(error)}）`)),
    purgeBotsClaudeAutoMemory([...bots.values()].map(bot => bot.project), { home }).catch(() => {}),
    withDeadline(pruneHomeCaches(home), 60_000).catch(error => report(`BellTeam cache: 古いキャッシュを消せませんでした（${safeMessage(error)}）`)),
  ])
  return codemodeActive.length ? { harnesses: codemodeActive, seatServers: seatEntries, entry: codemodeEntry } : null
}

const withDeadline = (work, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('DEADLINE')), ms)
  work.then(resolve, reject).finally(() => clearTimeout(timer))
})

// 親配送を引き取る判定（aiterm-delivery-wake）がある親の種類。Grokの親には親配送が無い。
const AITERM_WAKE_PARENTS = ['codex', 'claude', 'cursor']

// Aitermの本体を、MCPを使う時だけ起こす中継ごしにする登録。使っていない席では本体（実占有 約45MB）が起きず、中継（約4MB）だけが残る。
// - 記録（初期化と道具の一覧の控え）はCLIの種類ごとに分ける。Aitermの一覧は席の環境で変わらないので、同じ種類の席は共有する。
// - 本体は一度起きたら席が終わるまで保つ（開いた端末と配送を持つので、途中で止めない）。
// - 本体が眠っている間は、終了した席の親配送を引き取る者が居ない。Aitermの判定が「引き取る配送がある」と答えた時に、中継が本体を起こす。
// 席を閉じる時の数え方は、Aiterm（0.51.0から）が中継の直接の子を数えない取り決めに依る。
function relayedAiterm(relay, server, harness, home) {
  const native = isNativeRegistration(server.args)
  // Native MCP uses the same lazy relay, but not its old static-profile worker
  // or 18-tool cache. Once invoked it stays connected for the session lifetime.
  const wake = !native && AITERM_WAKE_PARENTS.includes(harness)
    ? { MCP_LAZY_WAKE_COMMAND: JSON.stringify([server.command, join(dirname(server.args[0]), 'delivery-wake-cli.js'), '--parent', harness]), MCP_LAZY_WAKE_INTERVAL: '30s' }
    : {}
  return {
    command: relay,
    args: [server.command, ...server.args],
    env: { MCP_LAZY_CACHE_DIR: join(home, '.cache/mcp-lazy', `aiterm-${native ? 'native-' : ''}${harness}`), MCP_LAZY_IDLE_STOP: '0', ...wake },
  }
}

async function writeCodexConfig(path, bots, managedConfig) {
  let current = ''
  try {
    current = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const projects = [...bots.values()].map(bot => bot.project)
  const projectRoots = new Set(projects.map(project => dirname(project)))
  const { preamble, sections } = splitToml(current)
  const preservedPreamble = preamble.split(/\r?\n/u)
    .filter(line => !/^\s*(approval_policy|sandbox_mode)\s*=/u.test(line))
    .join('\n')
    .trim()
  const preservedSections = sections.filter(section => {
    const header = section.match(/^\s*(\[[^\n]+\])/u)?.[1]
    // Codex batchWrite can quote either key without changing the table path.
    const mcp = header?.match(/^\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(['"]?)([\w-]+)\1\s*[.\]]/u)?.[2]
    if (MANAGED_MCP_IDS.includes(mcp) || UNUSABLE_CODEX_MCPS.includes(mcp)) return false
    const project = header?.match(/^\[projects\."([^"]+)"\]$/u)?.[1]
    return !project || (!projects.includes(project) && !projectRoots.has(dirname(project)))
  }).map(section => section.trim()).filter(Boolean)
  const next = [preservedPreamble, managedConfig.trim(), ...preservedSections].filter(Boolean).join('\n\n') + '\n'
  if (next !== current) await writeFile(path, next, { mode: 0o600 })
}

// GrokはBellTeam管理節だけを書き直し、Botが登録した他のMCPと残りの節を保持する。
async function writeGrokConfig(path, managedConfig) {
  let current = ''
  try {
    current = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const { sections } = splitToml(current)
  const preservedSections = sections.filter(section => {
    const header = section.match(/^\s*(\[[^\n]+\])/u)?.[1]
    if (header === '[ui]') return false
    return !isManagedMcpSection(header)
  }).map(section => section.trim()).filter(Boolean)
  const next = [managedConfig.trim(), ...preservedSections].filter(Boolean).join('\n\n') + '\n'
  if (next !== current) await writeFile(path, next, { mode: 0o600 })
}

// Grokは信頼していないフォルダのプロジェクトAGENTS.mdを読まない。Codex/Claudeと同じく、Botのフォルダが無ければ信頼済みで足す。
// 既にある項目（利用者が決めたものも含む）は書き換えず、足すだけ。
async function trustGrokFolders(path, projects) {
  let current = ''
  try {
    current = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const known = new Set([...current.matchAll(/^\s*\[folders\.("(?:[^"\\\n]|\\.)*")\]/gmu)].map(match => match[1]))
  const decidedAt = Math.floor(Date.now() / 1000)
  const added = projects.map(project => JSON.stringify(project)).filter(key => !known.has(key))
    .map(key => `[folders.${key}]\ntrusted = true\ndecided_at = ${decidedAt}\n`)
  if (added.length) await writeFile(path, `${current}${current && !current.endsWith('\n\n') ? (current.endsWith('\n') ? '\n' : '\n\n') : ''}${added.join('\n')}`, { mode: 0o600 })
}

// BellTeamが書き直すMCPの節と、その下の表（headers・envなど）。
// 下の表を残すと、ほかの道具が設定を書き直した後に同じ表が二重になり、CLIが設定全体を読めなくなる。
function isManagedMcpSection(header) {
  return MANAGED_MCP_IDS.some(id => header === `[mcp_servers.${id}]` || header?.startsWith(`[mcp_servers.${id}.`))
}

function splitToml(text) {
  const preamble = []
  const sections = []
  let current = null
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s*\[[^\n]+\]\s*(?:#.*)?$/u.test(line)) {
      current = [line]
      sections.push(current)
    } else if (current) {
      current.push(line)
    } else {
      preamble.push(line)
    }
  }
  return {
    preamble: preamble.join('\n'),
    sections: sections.map(section => section.join('\n')),
  }
}

// Every Claude seat starts with --dangerously-skip-permissions inside the container; its one-time accept screen would stop the
// first seat of a new install (a15). Other settings (hooks, theme...) are kept.
async function acceptBypassPrompt(path) {
  let current = {}
  try {
    current = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (current.skipDangerousModePermissionPrompt !== true) await writeAtomic(path, { ...current, skipDangerousModePermissionPrompt: true })
}

// Claude Codeは初めて開くフォルダで信頼確認の画面を出し、Botの起動がそこで止まる。
// Codexの[projects]と同じく、BellTeamが所有するBotのフォルダは信頼済みとして書く。
async function mergeMcpConfig(path, servers, trustedProjects = []) {
  let current = {}
  try {
    current = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const projects = { ...(current.projects ?? {}) }
  for (const project of trustedProjects) projects[project] = { ...(projects[project] ?? {}), hasTrustDialogAccepted: true }
  await writeAtomic(path, {
    ...current,
    // A Web-only login never ran claude by hand; without this the first seat stops at the first-run screens (a15).
    hasCompletedOnboarding: true,
    mcpServers: { ...Object.fromEntries(Object.entries(current.mcpServers ?? {}).filter(([id]) => !MANAGED_MCP_IDS.includes(id))), ...servers },
    ...(trustedProjects.length ? { projects } : {}),
  })
}

async function writeAntigravityMcp(path, aiterm) {
  let current = {}
  try {
    current = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, ''))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  await mkdir(dirname(path), { recursive: true })
  await writeAtomic(path, { ...current, mcpServers: { ...current.mcpServers, aiterm } })
}
