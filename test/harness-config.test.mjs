import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { before, after } from 'node:test'

import { configureHarnesses, writeHarnessConfig } from '../src/harness-config.mjs'
import { throughlineBinary } from '../src/throughline-runner.mjs'

// These fixtures exercise legacy registration; resume-runtime tests the explicit fixed H1 base.
const inheritedStateBase = process.env.AITERM_STATE_BASE
before(() => { delete process.env.AITERM_STATE_BASE })
after(() => {
  if (inheritedStateBase === undefined) delete process.env.AITERM_STATE_BASE
  else process.env.AITERM_STATE_BASE = inheritedStateBase
})

test('normal configure preserves malformed Antigravity JSON, redacts the report and continues', async t => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-antigravity-config-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.gemini/config'), { recursive: true })
  const path = join(home, '.gemini/config/mcp_config.json')
  const malformed = 'synthetic-private-content'
  await writeFile(path, malformed)
  const reports = [], continued = []
  await configureHarnesses(new Map(), home, {
    aiterm: async () => null, relay: async () => null,
    run: async () => {}, cursorInstructions: async () => {},
    productEntries: async () => { continued.push('products') },
    aitermHooks: async () => { continued.push('hooks') },
    report: message => reports.push(message),
  })
  assert.equal(await readFile(path, 'utf8'), malformed)
  assert.ok(JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).mcpServers.bellteam)
  assert.deepEqual(continued, ['products', 'hooks'])
  assert.equal(reports.length, 1)
  assert.match(reports[0], /BellTeam Antigravity/u)
  assert.doesNotMatch(reports[0], /synthetic-private-content/u)
})

test('四つのCLIと親hookへ同一native登録を渡し旧lazy wakeを起こさない', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-native-registration-'))
  const registration = { command: '/candidate/node', args: ['/candidate/dist/execution-native-server.js',
    '--execution-interrupt', '--state-root', '/isolated/state', '--socket', '/isolated/tmux.sock', '--steer-provider', '/candidate/steer/index.js'] }
  const vars = { stateRoot: '/isolated/state', socket: '/isolated/tmux.sock', steerProvider: '/candidate/steer/index.js', codexBinary: '/candidate/codex' }
  const calls = []
  await configureHarnesses(new Map(), home, {
    productEntries: async (_, options) => { calls.push(['products', options.vars]) },
    aiterm: async () => registration,
    entryVars: async value => { calls.push(['vars', value]); return vars },
    relay: async () => null,
    run: async () => {}, cursorInstructions: async () => {},
    aitermHooks: async () => { calls.push(['legacy hooks']) },
  })
  // The Aiterm hooks come from the E2 `aiterm` item with the registration's own scope: the legacy function is not called for a native registration.
  assert.deepEqual(calls, [['vars', registration], ['products', vars]])
  assert.deepEqual(JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).mcpServers.aiterm, registration)
  const cursor = JSON.parse(await readFile(join(home, '.cursor/mcp.json'), 'utf8')).mcpServers.aiterm
  assert.deepEqual(cursor.args.slice(1), [registration.command, ...registration.args])
  for (const file of ['.codex/config.toml', '.grok/config.toml']) {
    const config = await readFile(join(home, file), 'utf8')
    assert.ok(config.includes(`command = ${JSON.stringify(registration.command)}`))
    assert.ok(config.includes(`args = ${JSON.stringify(registration.args)}`))
    assert.doesNotMatch(config, /MCP_LAZY_WAKE/)
  }
})

test('native入口も既存relayを使い、scope引数を保持して旧cacheとwakeを共有しない', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-native-lazy-'))
  const registration = { command: '/candidate/node', args: ['/candidate/dist/execution-native-server.js',
    '--execution-interrupt', '--state-root', '/isolated/state', '--socket', '/isolated/tmux.sock', '--steer-provider', '/candidate/steer/index.js'] }
  await writeHarnessConfig(new Map(), home, { aiterm: async () => registration, relay: async () => '/candidate/mcp-lazy' })
  const claude = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).mcpServers.aiterm
  assert.equal(claude.command, '/candidate/mcp-lazy')
  assert.deepEqual(claude.args, [registration.command, ...registration.args])
  assert.equal(claude.env.MCP_LAZY_IDLE_STOP, '0')
  assert.equal(claude.env.MCP_LAZY_CACHE_DIR, join(home, '.cache/mcp-lazy/aiterm-native-claude'))
  assert.equal(claude.env.MCP_LAZY_WAKE_COMMAND, undefined)
  const cursor = JSON.parse(await readFile(join(home, '.cursor/mcp.json'), 'utf8')).mcpServers.aiterm
  assert.deepEqual(cursor.args.slice(1), [claude.command, ...claude.args])
  assert.equal(cursor.env.MCP_LAZY_IDLE_STOP, '0')
  for (const file of ['.codex/config.toml', '.grok/config.toml']) {
    const config = await readFile(join(home, file), 'utf8')
    assert.ok(config.includes(`args = ${JSON.stringify([registration.command, ...registration.args])}`))
    assert.doesNotMatch(config, /MCP_LAZY_WAKE/)
    assert.match(config, /aiterm-native-/)
  }
})

test('通話OFFでは四つのCLIから管理登録を外し、他のMCPを保持する', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-call-disabled-'))
  const bots = new Map()
  await writeHarnessConfig(bots, home, { callBridge: { enabled: true, url: 'http://localhost:18910/mcp' } })
  const claudePath = join(home, '.claude.json')
  const claude = JSON.parse(await readFile(claudePath, 'utf8'))
  claude.mcpServers.other = { command: 'other' }
  await writeFile(claudePath, JSON.stringify(claude))
  await writeHarnessConfig(bots, home, { callBridge: { enabled: false } })
  for (const path of ['.codex/config.toml', '.grok/config.toml', '.claude.json', '.cursor/mcp.json'])
    assert.doesNotMatch(await readFile(join(home, path), 'utf8'), /call-bridge/u)
  assert.equal(JSON.parse(await readFile(claudePath, 'utf8')).mcpServers.other.command, 'other')
})

test('四つのハーネスへBellTeam設定を反映する', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-harness-config-'))
  const bots = new Map([['bot-new', { project: '/srv/bellteam/bots/bot-new' }]])

  await writeHarnessConfig(bots, home)

  const config = await readFile(join(home, '.codex/config.toml'), 'utf8')
  assert.match(config, /\[projects\."\/srv\/bellteam\/bots\/bot-new"\]\ntrust_level = "trusted"/u)
  // 席ごとのnodeを起こさず、supervisorの内部入口へHTTPで直結する。席の名札は各CLIの書き方で環境変数から写す。
  assert.match(config, /\[mcp_servers\.bellteam\]\nurl = "http:\/\/127\.0\.0\.1:4181\/mcp"\nenv_http_headers = \{ "X-Bellteam-Seat" = "AITERM_SESSION_ID", "X-Bellteam-Launch-Id" = "AITERM_AGENT_LAUNCH_ID" \}\nstartup_timeout_sec = 30\ntool_timeout_sec = 2592000\n/u)
  assert.match(config, /\[mcp_servers\.call-bridge\]\nurl = "http:\/\/127\.0\.0\.1:4181\/mcp\/call-bridge"\nenv_http_headers = /u)
  const grok = await readFile(join(home, '.grok/config.toml'), 'utf8')
  assert.match(grok, /\[mcp_servers\.bellteam\]\nurl = "http:\/\/127\.0\.0\.1:4181\/mcp"\nheaders = \{ "X-Bellteam-Seat" = "\$\{AITERM_SESSION_ID\}", "X-Bellteam-Launch-Id" = "\$\{AITERM_AGENT_LAUNCH_ID\}" \}\nstartup_timeout_sec = 30\ntool_timeout_sec = 2592000\nenabled = true\n/u)
  assert.match(grok, /\[mcp_servers\.call-bridge\]\nurl = "http:\/\/127\.0\.0\.1:4181\/mcp\/call-bridge"\nheaders = [^\n]+\nstartup_timeout_sec = 30\ntool_timeout_sec = 2592000\nenabled = true\n/u)
  const claude = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8'))
  const cursor = JSON.parse(await readFile(join(home, '.cursor/mcp.json'), 'utf8'))
  for (const value of [claude, cursor]) assert.deepEqual(Object.keys(value.mcpServers).sort(), ['aiterm', 'bellteam', 'call-bridge'])
  assert.deepEqual(claude.mcpServers.bellteam, { type: 'http', url: 'http://127.0.0.1:4181/mcp', headers: { 'X-Bellteam-Seat': '${AITERM_SESSION_ID}', 'X-Bellteam-Launch-Id': '${AITERM_AGENT_LAUNCH_ID}' } })
  assert.deepEqual(claude.mcpServers['call-bridge'], { type: 'http', url: 'http://127.0.0.1:4181/mcp/call-bridge', headers: { 'X-Bellteam-Seat': '${AITERM_SESSION_ID}', 'X-Bellteam-Launch-Id': '${AITERM_AGENT_LAUNCH_ID}' } })
  assert.deepEqual(cursor.mcpServers.bellteam, { url: 'http://127.0.0.1:4181/mcp', headers: { 'X-Bellteam-Seat': '${env:AITERM_SESSION_ID}', 'X-Bellteam-Launch-Id': '${env:AITERM_AGENT_LAUNCH_ID}' } })
  assert.deepEqual(cursor.mcpServers['call-bridge'], { url: 'http://127.0.0.1:4181/mcp/call-bridge', headers: { 'X-Bellteam-Seat': '${env:AITERM_SESSION_ID}', 'X-Bellteam-Launch-Id': '${env:AITERM_AGENT_LAUNCH_ID}' } })
  // 合言葉と通話ブリッジの接続先は、席のCLIの設定へ書かない。
  for (const path of ['.codex/config.toml', '.grok/config.toml', '.claude.json', '.cursor/mcp.json'])
    assert.doesNotMatch(await readFile(join(home, path), 'utf8'), /Bearer |18910|header-file|mcp-remote/u)
})

test('Grokの信頼フォルダへBotのフォルダを足し、既存の項目は変えない', async t => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-grok-trust-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.grok'), { recursive: true })
  const path = join(home, '.grok/trusted_folders.toml')
  const existing = '[folders."/elsewhere/project"]\ntrusted = true\ndecided_at = 1\n\n[folders."/srv/bellteam/bots/bot-denied"]\ntrusted = false\ndecided_at = 2\n'
  await writeFile(path, existing)
  const bots = new Map([['bot-new', { project: '/srv/bellteam/bots/bot-new' }], ['bot-denied', { project: '/srv/bellteam/bots/bot-denied' }]])

  await writeHarnessConfig(bots, home)
  const first = await readFile(path, 'utf8')
  assert.ok(first.startsWith(existing))
  assert.match(first, /\[folders\."\/srv\/bellteam\/bots\/bot-new"\]\ntrusted = true\ndecided_at = \d+\n/u)
  assert.equal(first.match(/bot-denied/gu).length, 1)

  await writeHarnessConfig(bots, home)
  assert.equal(await readFile(path, 'utf8'), first)
})

test('BellTeam設定の後に公式Throughline installを実行する', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-throughline-config-'))
  const calls = []
  await configureHarnesses(new Map(), home, {
    productEntries: async (value, options) => { calls.push(['products', value, options.relay]) },
    relay: async () => '/relay/mcp-lazy',
    run: async (command, args, options) => { calls.push([command, args, options.env.HOME]) },
    aitermHooks: async value => { calls.push(['aiterm', value]) },
  })
  assert.deepEqual(calls, [[await throughlineBinary(), ['install', '--own-files'], home], ['products', home, '/relay/mcp-lazy'], ['aiterm', home]])
  assert.match(await readFile(join(home, '.codex/config.toml'), 'utf8'), /mcp_servers\.bellteam/u)
})

test('native登録の値を用意できない時は、報告してvarsなしで製品を適用し、旧hook関数は呼ばない', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-native-vars-failure-'))
  const registration = { command: '/candidate/node', args: ['/candidate/dist/execution-native-server.js', '--execution-interrupt'] }
  const reported = [], calls = []
  await configureHarnesses(new Map(), home, {
    productEntries: async (_, options) => { calls.push(Object.keys(options)) },
    aiterm: async () => registration,
    entryVars: async () => { throw new Error('EXECUTION_INVALID') },
    relay: async () => null,
    run: async () => {}, cursorInstructions: async () => {},
    aitermHooks: async () => { calls.push('legacy hooks') },
    report: message => reported.push(message),
  })
  assert.deepEqual(reported, ['BellTeam Aiterm: hookの登録に使う値を用意できませんでした（EXECUTION_INVALID）'])
  assert.deepEqual(calls, [['run', 'report', 'relay', 'personalMcps']])
})

test('旧登録（native以外）の席は、旧hook関数で登録し、varsは渡さない', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-legacy-registration-'))
  const registration = { command: '/usr/local/bin/node', args: ['/aiterm/dist/index.js'] }
  const calls = []
  await configureHarnesses(new Map(), home, {
    productEntries: async (_, options) => { calls.push(['products', Object.keys(options)]) },
    aiterm: async () => registration,
    entryVars: async () => { throw new Error('must not be called') },
    relay: async () => null,
    run: async () => {}, cursorInstructions: async () => {},
    aitermHooks: async (_, options) => { calls.push(['legacy hooks', options]) },
  })
  assert.deepEqual(calls, [['products', ['run', 'report', 'relay', 'personalMcps']], ['legacy hooks', { registration }]])
})

test('製品のMCP・hookを登録できなくても設定の反映は止めず、理由を記録する', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-products-failure-'))
  const reported = []
  await configureHarnesses(new Map(), home, {
    productEntries: async () => { throw new Error('E2 がありません') },
    run: async () => {},
    aitermHooks: async () => {},
    report: message => reported.push(message),
  })
  assert.deepEqual(reported, ['BellTeam products: 製品のMCP・hook登録を適用できませんでした（E2 がありません）'])
})

test('Codex設定更新はhookの信頼記録と他プロジェクトを保持する', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-codex-trust-'))
  await mkdir(join(home, '.codex'), { recursive: true })
  await writeFile(join(home, '.codex/config.toml'), `approval_policy = "never"

[mcp_servers.bellteam]
command = "old"

[mcp_servers.call-bridge]
command = "old-call-bridge"

[projects."/srv/bellteam/bots/old-bot"]
trust_level = "trusted"

[projects."/work/unrelated"]
trust_level = "trusted"

[features]
codex_hooks = true

[hooks.state."/home/bell/.codex/hooks.json:Stop:0:0"]
trusted_hash = "sha256:kept"
`, 'utf8')

  await writeHarnessConfig(new Map([['bot-new', { project: '/srv/bellteam/bots/bot-new' }]]), home)

  const config = await readFile(join(home, '.codex/config.toml'), 'utf8')
  assert.match(config, /\[hooks\.state\."\/home\/bell\/\.codex\/hooks\.json:Stop:0:0"\]\ntrusted_hash = "sha256:kept"/u)
  assert.match(config, /\[features\]\ncodex_hooks = true/u)
  assert.match(config, /\[projects\."\/work\/unrelated"\]/u)
  assert.match(config, /\[projects\."\/srv\/bellteam\/bots\/bot-new"\]/u)
  assert.doesNotMatch(config, /\[projects\."\/srv\/bellteam\/bots\/old-bot"\]/u)
  assert.equal(config.match(/\[mcp_servers\.bellteam\]/gu)?.length, 1)
  assert.equal(config.match(/\[mcp_servers\.call-bridge\]/gu)?.length, 1)
  assert.match(config, /\[mcp_servers\.call-bridge\]\nurl = "http:/u)
  assert.doesNotMatch(config, /command = "old"/u)
  assert.doesNotMatch(config, /old-call-bridge/u)
})

test('Grok設定更新はbellteam/aiterm以外のMCPを保持する', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-grok-mcp-'))
  await mkdir(join(home, '.grok'), { recursive: true })
  await writeFile(join(home, '.grok/config.toml'), `[ui]
permission_mode = "always-approve"

[mcp_servers.bellteam]
command = "old"
enabled = true

[mcp_servers.aiterm]
command = "old-aiterm"
enabled = true

[mcp_servers.call-bridge]
command = "old-call-bridge"

[mcp_servers.call-bridge.headers]
Authorization = "Bearer stale"

[mcp_servers.x-article]
url = "http://192.168.1.2:39210/mcp"

[mcp_servers.x-article.headers]
Authorization = "Bearer keep-me"

[marketplace]
default_skills_installs_purged = true
`, 'utf8')

  // 同梱のaiterm-mcpを読めない環境。Aitermの起動先はPATH上の aiterm-mcp になり、中継があっても通さない。
  await writeHarnessConfig(new Map(), home, { aiterm: async () => { throw new Error('ERR_MODULE_NOT_FOUND') }, relay: async () => '/usr/local/bin/mcp-lazy' })

  const config = await readFile(join(home, '.grok/config.toml'), 'utf8')
  assert.match(config, /\[mcp_servers\.x-article\]\nurl = "http:\/\/192\.168\.1\.2:39210\/mcp"/u)
  assert.match(config, /\[mcp_servers\.x-article\.headers\]\nAuthorization = "Bearer keep-me"/u)
  assert.match(config, /\[marketplace\]\ndefault_skills_installs_purged = true/u)
  assert.equal(config.match(/\[mcp_servers\.bellteam\]/gu)?.length, 1)
  assert.equal(config.match(/\[mcp_servers\.call-bridge\]/gu)?.length, 1)
  assert.match(config, /\[mcp_servers\.call-bridge\]\nurl = "http:/u)
  assert.equal(config.match(/\[ui\]/gu)?.length, 1)
  assert.doesNotMatch(config, /command = "old"/u)
  assert.doesNotMatch(config, /Bearer stale|old-call-bridge/u)
  assert.match(config, /\[mcp_servers\.aiterm\]\ncommand = "aiterm-mcp"\nargs = \[\]\nstartup_timeout_sec = 30\ntool_timeout_sec = 120\nenabled = true/u)
})

test('ほかの道具が管理節の下へ書き分けた表を残さず、GrokとCodexの設定を読める形に保つ', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-managed-subtables-'))
  await mkdir(join(home, '.grok'), { recursive: true })
  await mkdir(join(home, '.codex'), { recursive: true })
  // Approval Boxのsetupは設定を書き直す時、行内の表（headers = { … }）を下の表へ書き分ける。
  const rewritten = `[mcp_servers.bellteam]
url = "http://127.0.0.1:4181/mcp"
enabled = true

[mcp_servers.bellteam.headers]
X-Bellteam-Seat = "\${AITERM_SESSION_ID}"

[mcp_servers.aiterm]
command = "/usr/local/bin/node"

[mcp_servers.aiterm.env]
STALE = "1"

[mcp_servers.call-bridge]
url = "http://127.0.0.1:4181/mcp/call-bridge"

[mcp_servers.call-bridge.headers]
X-Bellteam-Seat = "\${AITERM_SESSION_ID}"

[mcp_servers.approval-box]
command = "/usr/local/bin/node"

[mcp_servers.approval-box.env]
KEEP = "1"
`
  await writeFile(join(home, '.grok/config.toml'), rewritten, 'utf8')
  await writeFile(join(home, '.codex/config.toml'), rewritten, 'utf8')

  await writeHarnessConfig(new Map(), home)

  for (const path of ['.grok/config.toml', '.codex/config.toml']) {
    const config = await readFile(join(home, path), 'utf8')
    const headers = [...config.matchAll(/^\[([^\n]+)\]$/gmu)].map(match => match[1])
    assert.equal(new Set(headers).size, headers.length, `${path} に同じ節が二重にある`)
    assert.deepEqual(headers.filter(header => /^mcp_servers\.(bellteam|aiterm|call-bridge)\./u.test(header)), [], `${path} に管理節の下の表が残っている`)
    assert.doesNotMatch(config, /STALE/u)
    assert.match(config, /\[mcp_servers\.approval-box\.env\]\nKEEP = "1"/u)
  }
  // 行内のheadersと下の表のheadersが両方あると、Grokは設定全体を読めず、MCPが1つも無い状態になる。
  const grok = await readFile(join(home, '.grok/config.toml'), 'utf8')
  assert.equal(grok.match(/X-Bellteam-Seat/gu)?.length, 2)
})

test('Codex registration replaces both spellings of managed MCP tables after batchWrite', async t => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-codex-quoted-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.codex'), { recursive: true })
  const configPath = join(home, '.codex/config.toml')
  const ids = ['bellteam', 'aiterm', 'call-bridge', 'xcodebuildmcp', 'openai-api-key-local-confirmation']
  const unmanaged = `["mcp_servers"."aiterm.user"]
command = "user-tool"

["mcp_servers".bellteam-extra]
command = "another-user-tool"

[hooks.state."Stop:0:0"]
trusted_hash = "sha256:keep"`
  await writeFile(configPath, [
    ...ids.map(id => `[mcp_servers.${id}]\ncommand = "stale"`),
    ...ids.map(id => `["mcp_servers".${id}]\ncommand = "stale-quoted"`),
    `['mcp_servers' . "aiterm".env] # stale subtable\nOLD = "value"`,
    unmanaged,
  ].join('\n\n') + '\n')

  const writeConfig = () => writeHarnessConfig(new Map(), home, {
    platform: 'linux', callBridge: { enabled: true }, aiterm: async () => null,
  })
  await writeConfig()
  const config = await readFile(configPath, 'utf8')
  assert.doesNotMatch(config, /stale/u)
  for (const id of ids) assert.equal(config.split(`[mcp_servers.${id}]`).length - 1, 1)
  assert.ok(config.includes(unmanaged))
  await writeConfig()
  assert.equal(await readFile(configPath, 'utf8'), config)
})

test('中継の無い環境では、Aitermの登録はaiterm-setupが書くものと同じ形にし、timeoutを付ける', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-aiterm-registration-'))
  const registration = { command: '/usr/local/bin/node', args: ['/aiterm/dist/index.js'] }

  await writeHarnessConfig(new Map(), home, { aiterm: async () => registration, relay: async () => null })

  const section = '[mcp_servers.aiterm]\ncommand = "/usr/local/bin/node"\nargs = ["/aiterm/dist/index.js"]\nstartup_timeout_sec = 30\ntool_timeout_sec = 120\n'
  assert.ok((await readFile(join(home, '.codex/config.toml'), 'utf8')).includes(section))
  assert.ok((await readFile(join(home, '.grok/config.toml'), 'utf8')).includes(`${section}enabled = true\n`))
  assert.deepEqual(JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).mcpServers.aiterm, registration)
  const cursor = JSON.parse(await readFile(join(home, '.cursor/mcp.json'), 'utf8')).mcpServers.aiterm
  assert.equal(cursor.command, process.execPath)
  assert.match(cursor.args[0], /\/src\/run-aiterm-mcp\.mjs$/u)
  assert.deepEqual(cursor.args.slice(1), [registration.command, ...registration.args])
})

test('CodexのAiterm登録にだけ、席の環境から渡す変数名を挙げ、本体専用の変数は挙げない', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-aiterm-env-'))

  await writeHarnessConfig(new Map(), home, { aiterm: async () => ({ command: '/usr/local/bin/node', args: ['/aiterm/dist/index.js'] }) })

  const codex = await readFile(join(home, '.codex/config.toml'), 'utf8')
  const names = JSON.parse(codex.match(/\[mcp_servers\.aiterm\]\n(?:[^\[\n][^\n]*\n)*?env_vars = (\[[^\n]+\])\n/u)[1])
  for (const name of ['BELLTEAM_PROJECT', 'GH_CONFIG_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL', 'XDG_CONFIG_HOME', 'THROUGHLINE_HOME', 'npm_config_prefix', 'AITERM_SESSION_ID', 'AITERM_AGENT_SESSION_ID', 'AITERM_AGENT_LAUNCH_ID', 'AITERM_AGENT_ROLE', 'AITERM_AGENT_DEPTH', 'AITERM_AGENT_LINEAGE', 'AITERM_AGENT_DELEGATION_ALLOWED', 'AITERM_STATE_BASE', 'TMPDIR', 'XDG_RUNTIME_DIR', 'TEMP', 'TMP'])
    assert.ok(names.includes(name), name)
  assert.deepEqual(names.filter(name => /KEY|TOKEN|SECRET|_CF_/u.test(name)), [])
  assert.doesNotMatch(await readFile(join(home, '.grok/config.toml'), 'utf8'), /env_vars/u)
})

test('CursorのAiterm登録は、席の環境にある変数だけを名前で渡し、Claudeの登録には足さない', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-aiterm-cursor-env-'))
  const aiterm = async () => ({ command: '/usr/local/bin/node', args: ['/aiterm/dist/index.js'] })

  await writeHarnessConfig(new Map(), home, { aiterm, relay: async () => null, environment: { RTK_TELEMETRY_DISABLED: '1', BELLTEAM_BUGHUB_KEY: 'secret' } })

  const env = JSON.parse(await readFile(join(home, '.cursor/mcp.json'), 'utf8')).mcpServers.aiterm.env
  assert.equal(env.BELLTEAM_PROJECT, '${env:BELLTEAM_PROJECT}')
  assert.equal(env.GH_CONFIG_DIR, '${env:GH_CONFIG_DIR}')
  assert.equal(env.RTK_TELEMETRY_DISABLED, '${env:RTK_TELEMETRY_DISABLED}')
  // 本体に無くてもCLI起動時の値を動的に読む。未展開値は入口で除く。
  for (const name of ['AITERM_SESSION_ID', 'AITERM_AGENT_SESSION_ID', 'AITERM_AGENT_LAUNCH_ID', 'AITERM_AGENT_ROLE', 'AITERM_AGENT_DEPTH', 'AITERM_AGENT_LINEAGE', 'AITERM_AGENT_DELEGATION_ALLOWED', 'AITERM_STATE_BASE', 'TMPDIR', 'XDG_RUNTIME_DIR', 'TEMP', 'TMP'])
    assert.equal(env[name], `\${env:${name}}`, name)
  // 本体の環境に無い変数を挙げると、Cursorは「${env:…}」という文字列をそのまま値にしてしまう。
  for (const name of ['PLAYWRIGHT_BROWSERS_PATH', 'LC_CTYPE', 'BELLTEAM_ROOT', 'BELLTEAM_BUGHUB_KEY']) assert.equal(Object.hasOwn(env, name), false, name)
  assert.deepEqual(Object.keys(env).filter(name => /KEY|TOKEN|SECRET|_CF_/u.test(name)), [])
  assert.equal(Object.hasOwn(JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).mcpServers.aiterm, 'env'), false)
})

test('中継のある環境では、Aitermの本体を中継ごしに登録し、親配送の判定を親の種類ごとに書く', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-aiterm-relay-'))
  const aiterm = async () => ({ command: '/usr/local/bin/node', args: ['/aiterm/dist/index.js'] })
  const relay = '/usr/local/bin/mcp-lazy'
  const relayed = harness => ({
    MCP_LAZY_CACHE_DIR: join(home, '.cache/mcp-lazy', `aiterm-${harness}`),
    MCP_LAZY_IDLE_STOP: '0',
    ...(harness === 'grok' ? {} : { MCP_LAZY_WAKE_COMMAND: JSON.stringify(['/usr/local/bin/node', '/aiterm/dist/delivery-wake-cli.js', '--parent', harness]), MCP_LAZY_WAKE_INTERVAL: '30s' }),
  })

  for (let pass = 0; pass < 2; pass += 1) await writeHarnessConfig(new Map(), home, { aiterm, relay: async () => relay, environment: { RTK_TELEMETRY_DISABLED: '1' } })

  const claude = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).mcpServers.aiterm
  assert.deepEqual(claude, { command: relay, args: ['/usr/local/bin/node', '/aiterm/dist/index.js'], env: relayed('claude') })
  const cursor = JSON.parse(await readFile(join(home, '.cursor/mcp.json'), 'utf8')).mcpServers.aiterm
  assert.equal(cursor.command, process.execPath)
  assert.match(cursor.args[0], /\/src\/run-aiterm-mcp\.mjs$/u)
  assert.deepEqual(cursor.args.slice(1), [claude.command, ...claude.args])
  // Cursorは、席の環境から渡す変数と中継の設定を同じ env に持つ。
  assert.equal(cursor.env.BELLTEAM_PROJECT, '${env:BELLTEAM_PROJECT}')
  assert.equal(cursor.env.RTK_TELEMETRY_DISABLED, '${env:RTK_TELEMETRY_DISABLED}')
  for (const [name, value] of Object.entries(relayed('cursor'))) assert.equal(cursor.env[name], value, name)

  // CodexとGrokは行内の表で渡す。TOMLの文字列はJSONと同じ逃がし方で書ける。
  const inline = (config, harness) => {
    const line = config.match(/\[mcp_servers\.aiterm\]\ncommand = "\/usr\/local\/bin\/mcp-lazy"\nargs = \["\/usr\/local\/bin\/node","\/aiterm\/dist\/index\.js"\]\nenv = \{ ([^\n]+) \}\nstartup_timeout_sec = 30\ntool_timeout_sec = 120\n/u)?.[1]
    assert.ok(line, `${harness} のAiterm登録が中継つきの形でない`)
    return Object.fromEntries([...line.matchAll(/(\w+) = ("(?:[^"\\]|\\.)*")/gu)].map(([, name, value]) => [name, JSON.parse(value)]))
  }
  const codex = await readFile(join(home, '.codex/config.toml'), 'utf8')
  assert.deepEqual(inline(codex, 'codex'), relayed('codex'))
  // Codexへ席の環境から渡す変数名は、中継つきでも同じ表に残す。
  assert.match(codex, /\[mcp_servers\.aiterm\]\n(?:[^\[\n][^\n]*\n)*?env_vars = \[[^\n]+\]\n/u)
  const grok = await readFile(join(home, '.grok/config.toml'), 'utf8')
  assert.deepEqual(inline(grok, 'grok'), relayed('grok'))
  assert.doesNotMatch(grok, /MCP_LAZY_WAKE/u)
  for (const config of [codex, grok]) assert.equal(config.match(/\[mcp_servers\.aiterm\]/gu)?.length, 1)
})

test('Claude設定にBotフォルダの信頼済み記録を書き、既存の項目は保持する', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-claude-trust-'))
  await mkdir(join(home, '.claude'), { recursive: true })
  await writeFile(join(home, '.claude.json'), JSON.stringify({
    numStartups: 3,
    mcpServers: { other: { command: 'keep' } },
    projects: { '/bots/bot-a': { allowedTools: ['Bash'] }, '/elsewhere': { hasTrustDialogAccepted: true } },
  }), 'utf8')
  const bots = new Map([
    ['bot-a', { id: 'bot-a', project: '/bots/bot-a' }],
    ['bot-b', { id: 'bot-b', project: '/bots/bot-b' }],
  ])

  await writeHarnessConfig(bots, home)

  const config = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8'))
  assert.equal(config.numStartups, 3)
  assert.equal(config.mcpServers.other.command, 'keep')
  assert.deepEqual(config.projects['/bots/bot-a'], { allowedTools: ['Bash'], hasTrustDialogAccepted: true })
  assert.deepEqual(config.projects['/bots/bot-b'], { hasTrustDialogAccepted: true })
  assert.deepEqual(config.projects['/elsewhere'], { hasTrustDialogAccepted: true })
})

test('Cursorの起動時指示のhookを登録できなくても設定の反映は止めず、理由を記録する', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-cursor-instructions-failure-'))
  const reported = []
  await configureHarnesses(new Map(), home, {
    productEntries: async () => {},
    run: async () => {},
    aitermHooks: async () => {},
    cursorInstructions: async () => { throw new Error('CURSOR_HOOK_CONFIG_INVALID') },
    report: message => reported.push(message),
  })
  assert.deepEqual(reported, ['BellTeam Cursor: 起動時指示のhookを登録できませんでした（CURSOR_HOOK_CONFIG_INVALID）'])
})

test('Aitermの親配送hookを登録できなくても設定の反映は止めず、理由を記録する', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-aiterm-hooks-failure-'))
  const reported = []
  await configureHarnesses(new Map(), home, {
    productEntries: async () => {},
    run: async () => {},
    aitermHooks: async () => { throw new Error('ERR_MODULE_NOT_FOUND') },
    report: message => reported.push(message),
  })
  assert.deepEqual(reported, ['BellTeam Aiterm: 親配送のhookを登録できませんでした（ERR_MODULE_NOT_FOUND）'])
})

test('Codexの親配送hookが ready 以外で返った時は、設定の反映を止めず、状態と理由を記録する', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-aiterm-codex-hooks-status-'))
  const reported = []
  const configure = codex => configureHarnesses(new Map(), home, {
    productEntries: async () => {},
    run: async () => {},
    aitermHooks: async () => ({ codex }),
    report: message => reported.push(message),
  })
  await configure({ status: 'ready', changed: false })
  await configure(null)
  assert.deepEqual(reported, [])
  await configure({ status: 'failed', reason_code: 'CODEX_APP_SERVER_UNAVAILABLE', changed: false })
  await configure({ status: 'restart_required', changed: true })
  assert.deepEqual(reported, [
    'BellTeam Aiterm: Codexの親配送hookは failed（CODEX_APP_SERVER_UNAVAILABLE）',
    'BellTeam Aiterm: Codexの親配送hookは restart_required',
  ])
})

test('Mac以外では、席で使えないCodexプラグインのMCPを起動させない設定を1つずつだけ置く', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-harness-xcode-'))
  const names = ['xcodebuildmcp', 'openai-api-key-local-confirmation']
  const disabled = name => `[mcp_servers.${name}]\ncommand = "true"\nenabled = false\n`

  await writeHarnessConfig(new Map(), home, { platform: 'linux' })
  await writeHarnessConfig(new Map(), home, { platform: 'linux' })
  const config = await readFile(join(home, '.codex/config.toml'), 'utf8')
  for (const name of names) assert.equal(config.split(disabled(name)).length - 1, 1)
  assert.doesNotMatch(await readFile(join(home, '.grok/config.toml'), 'utf8'), /xcodebuildmcp|openai-api-key-local-confirmation/u)

  await writeHarnessConfig(new Map(), home, { platform: 'darwin' })
  assert.doesNotMatch(await readFile(join(home, '.codex/config.toml'), 'utf8'), /xcodebuildmcp|openai-api-key-local-confirmation/u)
})

test('a15: 新しい環境の最初のClaude席が初回案内とBypass確認で止まらないよう、2つの答えを書き他の項目を保つ', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-claude-first-run-'))
  await writeHarnessConfig(new Map(), home, { aiterm: async () => null, relay: async () => null })
  assert.equal(JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).hasCompletedOnboarding, true)
  assert.deepEqual(JSON.parse(await readFile(join(home, '.claude/settings.json'), 'utf8')), { skipDangerousModePermissionPrompt: true })
  await writeFile(join(home, '.claude/settings.json'), JSON.stringify({ hooks: { Stop: [] }, theme: 'dark', skipDangerousModePermissionPrompt: false }))
  await writeFile(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: false, oauthAccount: { emailAddress: 'a' } }))
  await writeHarnessConfig(new Map(), home, { aiterm: async () => null, relay: async () => null })
  assert.deepEqual(JSON.parse(await readFile(join(home, '.claude/settings.json'), 'utf8')), { hooks: { Stop: [] }, theme: 'dark', skipDangerousModePermissionPrompt: true })
  const claude = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8'))
  assert.equal(claude.hasCompletedOnboarding, true); assert.deepEqual(claude.oauthAccount, { emailAddress: 'a' })
})

test('OpenCode: AitermだけをOpenCodeの設定へ書き、BellTeamと通話は起動時だけに渡して他の項目は保つ', async () => {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-opencode-config-'))
  const path = join(home, '.config/opencode/opencode.json')
  await mkdir(join(home, '.config/opencode'), { recursive: true })
  await writeFile(path, JSON.stringify({ model: 'kept', mcp: { servers: { bellteam: { type: 'remote', url: 'http://old' }, other: { type: 'local', command: ['o'] } } } }))
  await writeHarnessConfig(new Map(), home, { aiterm: async () => ({ command: '/n', args: ['/a.js'] }), relay: async () => null, callBridge: { enabled: true } })
  const config = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(config.model, 'kept')
  assert.deepEqual(Object.keys(config.mcp.servers).sort(), ['aiterm', 'other'])
  assert.deepEqual(config.mcp.servers.aiterm.command, ['/n', '/a.js'])
})
