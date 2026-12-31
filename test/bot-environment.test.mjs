import assert from 'node:assert/strict'
import { access, lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BOT_GIT_IDENTITY, loadBotEnvironment, removeSeatClaudeCopies, removeSeatThroughlineCopies, pruneHomeCaches, restoreBotEnvironments, restoreBotEnvironmentsInBackground } from '../src/bot-environment.mjs'
import { AitermClient, AitermTransport } from '../src/aiterm-transport.mjs'
import { runShellCommand } from '../src/scheduler.mjs'
import { runtimeEnvironment, runtimeEnvironmentKeys, runtimeHome } from '../src/runtime-home.mjs'

const present = async path => access(path).then(() => true, () => false)

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'bellteam environment-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bots = new Map()
  for (const id of ['bot-a', 'bot-b']) {
    const project = join(root, id)
    await mkdir(join(project, 'environment'), { recursive: true })
    bots.set(id, { id, project, harness: 'grok' })
  }
  return { root, bots, a: bots.get('bot-a').project, b: bots.get('bot-b').project }
}

test('Bot別のPATH・npm導入先・複雑な環境変数を子プロセスへ渡し、親と他Botへ混ぜない', async t => {
  const { a, b } = await fixture(t)
  await writeFile(join(a, 'environment/env.sh'), 'CUSTOM_VALUE=\'line one\n$literal "quote"\'\nPATH="$BELLTEAM_PROJECT/custom bin:$PATH"\necho harmless-output\n')
  const originalPath = process.env.PATH
  const [envA, envB] = await Promise.all([loadBotEnvironment(a), loadBotEnvironment(b)])
  assert.equal(envA.CUSTOM_VALUE, 'line one\n$literal "quote"')
  assert.equal(envB.CUSTOM_VALUE, undefined)
  assert.equal(process.env.CUSTOM_VALUE, undefined)
  assert.equal(process.env.PATH, originalPath)
  assert.equal(envA.npm_config_prefix, join(a, '.local'))
  assert.equal(envB.npm_config_prefix, join(b, '.local'))
  assert.equal(envA.npm_config_cache, join(a, '.cache/npm'))
  assert.equal(envB.PIP_CACHE_DIR, join(b, '.cache/pip'))
  assert.equal(envB.SQLITE_TMPDIR, join(b, '.cache/sqlite'))
  assert.ok((await lstat(envB.SQLITE_TMPDIR)).isDirectory())
  for (const env of [envA, envB]) {
    assert.equal(env.GH_CONFIG_DIR, '/srv/bellteam/shared/tools/github/gh')
    assert.equal(env.GIT_CONFIG_SYSTEM, '/srv/bellteam/shared/tools/github/gitconfig')
    assert.equal(env.GIT_CONFIG_GLOBAL, undefined)
    for (const role of ['AUTHOR', 'COMMITTER']) {
      assert.equal(env[`GIT_${role}_NAME`], BOT_GIT_IDENTITY?.name)
      assert.equal(env[`GIT_${role}_EMAIL`], BOT_GIT_IDENTITY?.email)
    }
  }
  assert.ok(envA.PATH.startsWith(`${a}/custom bin:${a}/.local/bin:`))
  assert.ok(!envB.PATH.includes(a))
  const result = await runShellCommand({ cwd: a, command: 'printf "%s" "$CUSTOM_VALUE"' })
  assert.equal(result.code, 0)
  assert.equal(result.stdout, envA.CUSTOM_VALUE)
})

test('席ではClaude Codeを自動更新させず、ハーネス独自の自動メモリも無効にする', async t => {
  const { a } = await fixture(t)
  const env = await loadBotEnvironment(a)
  assert.equal(env.DISABLE_AUTOUPDATER, '1')
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
  assert.equal(env.CLAUDE_CODE_BASH_EDIT_DIFF, '0')
  const result = await runShellCommand({ cwd: a, command: 'printf "%s:%s" "$DISABLE_AUTOUPDATER" "$CLAUDE_CODE_DISABLE_AUTO_MEMORY"' })
  assert.equal(result.stdout, '1:1')
})

test('本体だけが使う合鍵は、席の復元・コマンド予定・CLI起動のどの環境にも入らない', async t => {
  const { bots, a, b } = await fixture(t)
  const previous = process.env.BELLTEAM_BUGHUB_KEY
  process.env.BELLTEAM_BUGHUB_KEY = 'diagnostic-secret'
  t.after(() => {
    if (previous === undefined) delete process.env.BELLTEAM_BUGHUB_KEY
    else process.env.BELLTEAM_BUGHUB_KEY = previous
  })
  // bot-b：env.shが同じ名前を自分で入れても、席の環境には出さない。
  await writeFile(join(b, 'environment/env.sh'), 'BELLTEAM_BUGHUB_KEY=own-copy\nOWN_MARKER=kept\n')
  for (const project of [a, b]) {
    const env = await loadBotEnvironment(project)
    assert.equal(Object.hasOwn(env, 'BELLTEAM_BUGHUB_KEY'), false)
    const result = await runShellCommand({ cwd: project, command: 'printf "%s" "${BELLTEAM_BUGHUB_KEY-absent}"' })
    assert.equal(result.stdout, 'absent')
  }
  assert.equal((await loadBotEnvironment(b)).OWN_MARKER, 'kept')
  await writeFile(join(a, 'environment/setup.sh'), 'printf "%s" "${BELLTEAM_BUGHUB_KEY-absent}" > setup-result\n')
  await restoreBotEnvironments(bots, { report() {} })
  assert.equal(await readFile(join(a, 'setup-result'), 'utf8'), 'absent')
  const calls = []
  const client = { async call(name, args, options) {
    calls.push({ name, args, options })
    return { structuredContent: { session_id: args.session_name } }
  } }
  const transport = new AitermTransport({ client, handoffContext: async () => '' })
  for (const harness of ['grok', 'claude', 'codex', 'cursor']) {
    await transport.wake({ id: harness, harness, project: b })
    assert.equal(calls.at(-1).name, 'agent_launch')
    assert.equal(Object.hasOwn(calls.at(-1).options.env, 'BELLTEAM_BUGHUB_KEY'), false)
    assert.equal(JSON.stringify(calls.at(-1)).includes('diagnostic-secret'), false)
  }
  // 本体の環境は変えない（診断の管理口は本体が自分の環境から読む）。
  assert.equal(process.env.BELLTEAM_BUGHUB_KEY, 'diagnostic-secret')
})

test('席に出来たClaude Codeの写しとその入口だけを片付け、席のほかの物を残す', async t => {
  const { bots, a, b } = await fixture(t)
  // bot-a：自動更新で出来た写しと入口。同じ置き場に、席が入れた別の道具と、同じscopeの別のパッケージがある。
  await mkdir(join(a, '.local/lib/node_modules/@anthropic-ai/claude-code/bin'), { recursive: true })
  await writeFile(join(a, '.local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe'), 'copy')
  await mkdir(join(a, '.local/lib/node_modules/@anthropic-ai/sdk'), { recursive: true })
  await writeFile(join(a, '.local/lib/node_modules/@anthropic-ai/sdk/index.js'), 'sdk')
  await mkdir(join(a, '.local/lib/node_modules/mcp-remote'), { recursive: true })
  await writeFile(join(a, '.local/lib/node_modules/mcp-remote/proxy.js'), 'tool')
  await mkdir(join(a, '.local/bin'), { recursive: true })
  await symlink('../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe', join(a, '.local/bin/claude'))
  await symlink('../lib/node_modules/mcp-remote/proxy.js', join(a, '.local/bin/mcp-remote'))
  // bot-b：写しは無く、席が自分で置いた `claude` という名前の入口だけがある。
  await mkdir(join(b, '.local/bin'), { recursive: true })
  await writeFile(join(b, '.local/bin/claude'), '#!/bin/sh\n')
  const reports = []

  assert.deepEqual(await removeSeatClaudeCopies(bots, { report: message => reports.push(message) }), ['bot-a'])

  assert.equal(await present(join(a, '.local/lib/node_modules/@anthropic-ai/claude-code')), false)
  assert.equal(await present(join(a, '.local/bin/claude')), false)
  assert.equal(await readFile(join(a, '.local/lib/node_modules/@anthropic-ai/sdk/index.js'), 'utf8'), 'sdk')
  assert.equal(await readFile(join(a, '.local/bin/mcp-remote'), 'utf8'), 'tool')
  assert.equal(await readFile(join(b, '.local/bin/claude'), 'utf8'), '#!/bin/sh\n')
  assert.equal(reports.length, 1)
  // 2回目は何もしない。
  assert.deepEqual(await removeSeatClaudeCopies(bots, { report: message => reports.push(message) }), [])
  assert.equal(reports.length, 1)
})

test('a seat\'s own global Throughline and its entry are removed, other files and project dependencies are not', async t => {
  const { a, b, bots } = await fixture(t)
  await mkdir(join(a, '.local/lib/node_modules/throughline/bin'), { recursive: true })
  await writeFile(join(a, '.local/lib/node_modules/throughline/bin/t.mjs'), 'old')
  await mkdir(join(a, '.local/bin'), { recursive: true })
  await symlink('../lib/node_modules/throughline/bin/t.mjs', join(a, '.local/bin/throughline'))
  await mkdir(join(a, 'node_modules/throughline'), { recursive: true })
  await writeFile(join(a, 'node_modules/throughline/index.js'), 'dependency')
  // bot-b: the copy is already gone (dangling entry), and lib/node_modules holds another tool.
  await mkdir(join(b, '.local/bin'), { recursive: true })
  await symlink('../lib/node_modules/throughline/bin/t.mjs', join(b, '.local/bin/throughline'))
  assert.deepEqual(await removeSeatThroughlineCopies(bots, { report: () => {} }), ['bot-a', 'bot-b'])
  assert.equal(await present(join(a, '.local/lib/node_modules/throughline')), false)
  assert.equal(await present(join(a, '.local/bin/throughline')), false)
  await assert.rejects(lstat(join(b, '.local/bin/throughline')), { code: 'ENOENT' })
  assert.equal(await readFile(join(a, 'node_modules/throughline/index.js'), 'utf8'), 'dependency')
  assert.deepEqual(await removeSeatThroughlineCopies(bots, { report: () => {} }), [])
})

test('a linked checkout loses only the link, a linked .local is left alone', async t => {
  const { a, b, bots } = await fixture(t)
  await mkdir(join(a, 'checkout'), { recursive: true })
  await writeFile(join(a, 'checkout/keep'), 'x')
  await mkdir(join(a, '.local/lib/node_modules'), { recursive: true })
  await symlink(join(a, 'checkout'), join(a, '.local/lib/node_modules/throughline'))
  await mkdir(join(b, 'elsewhere/lib/node_modules/throughline'), { recursive: true })
  await symlink(join(b, 'elsewhere'), join(b, '.local'))
  assert.deepEqual(await removeSeatThroughlineCopies(bots, { report: () => {} }), ['bot-a'])
  assert.equal(await readFile(join(a, 'checkout/keep'), 'utf8'), 'x')
  assert.equal(await present(join(b, 'elsewhere/lib/node_modules/throughline')), true)
})

test('env.sh that leaves a background job holding its output does not stop loading (Rapunzel 2026-12-02)', async t => {
  const { a } = await fixture(t)
  await writeFile(join(a, 'environment/env.sh'), 'export KEPT=yes\n( cd "$BELLTEAM_PROJECT" && sleep 3 >/dev/null 2>&1 < /dev/null & )\n')
  const started = Date.now()
  assert.equal((await loadBotEnvironment(a)).KEPT, 'yes')
  assert.ok(Date.now() - started < 2000, 'the loader waited for the background job')
})

test('復元はenv.shより先に実行でき、失敗したBotのログを残して次のBotへ進む', async t => {
  const { bots, a, b } = await fixture(t)
  await writeFile(join(a, 'environment/env.sh'), '. ./not-created-yet\n')
  await writeFile(join(a, 'environment/setup.sh'), 'echo install-failed\nexit 7\n')
  await writeFile(join(b, 'environment/setup.sh'), 'echo restored > restored.txt\n')
  const results = await restoreBotEnvironments(bots, { report() {} })
  assert.deepEqual(results, [{ botId: 'bot-a', code: 7 }, { botId: 'bot-b', code: 0 }])
  assert.match(await readFile(join(a, 'environment/setup.log'), 'utf8'), /install-failed[\s\S]*終了コード: 7/u)
  assert.equal(await readFile(join(b, 'restored.txt'), 'utf8'), 'restored\n')
  await assert.rejects(loadBotEnvironment(a), /not-created-yet/u)
})

test('生成物を消した次の起動で構築手順から復元でき、既存スクリプトを上書きしない', async t => {
  const { bots, a } = await fixture(t)
  const script = 'mkdir -p output\nprintf "%s" "$BELLTEAM_PROJECT" > output/result\n'
  await writeFile(join(a, 'environment/setup.sh'), script)
  await restoreBotEnvironments(bots, { report() {} })
  await rm(join(a, 'output'), { recursive: true })
  await restoreBotEnvironments(bots, { report() {} })
  assert.equal(await readFile(join(a, 'output/result'), 'utf8'), a)
  assert.equal(await readFile(join(a, 'environment/setup.sh'), 'utf8'), script)
})

test('4種のCLI起動へBotの環境を値の混在なしで渡す', async t => {
  const { a } = await fixture(t)
  await writeFile(join(a, 'environment/env.sh'), 'LAUNCH_MARKER=own-tool\nCLAUDE_CONFIG_DIR=/wrong-claude\n' + runtimeEnvironmentKeys.map(key => `${key}=/wrong-home\n`).join(''))
  const calls = []
  const client = { async call(name, args, options) {
    calls.push({ name, args, options })
    return { structuredContent: { session_id: args.session_name } }
  } }
  const transport = new AitermTransport({ client, handoffContext: async () => '' })
  for (const harness of ['grok', 'claude', 'codex', 'cursor']) {
    await transport.wake({ id: harness, harness, project: a })
    assert.equal(calls.at(-1).name, 'agent_launch')
    assert.equal(calls.at(-1).options.env.LAUNCH_MARKER, 'own-tool')
    assert.equal(calls.at(-1).options.env.BELLTEAM_PROJECT, a)
    assert.equal(calls.at(-1).options.env.HOME, runtimeHome())
    assert.equal(calls.at(-1).options.env.CODEX_HOME, join(runtimeHome(), '.codex'))
    assert.equal(calls.at(-1).options.env.GROK_HOME, join(runtimeHome(), '.grok'))
    for (const key of runtimeEnvironmentKeys) assert.equal(calls.at(-1).options.env[key], runtimeEnvironment()[key])
    assert.equal(calls.at(-1).options.env.CLAUDE_CONFIG_DIR, undefined)
    assert.equal(JSON.stringify(calls.at(-1).args).includes('own-tool'), false)
  }
})

test('Aitermの短命MCP接続は環境値を個別に持ち、ツール引数へ変数名だけを渡す', async t => {
  const { root } = await fixture(t)
  const previousHome = process.env.BELLTEAM_HOME
  process.env.BELLTEAM_HOME = join(root, 'runtime')
  t.after(() => {
    if (previousHome === undefined) delete process.env.BELLTEAM_HOME
    else process.env.BELLTEAM_HOME = previousHome
  })
  const command = join(root, 'fake-aiterm')
  const sdk = new URL('../node_modules/@modelcontextprotocol/sdk/dist/esm/', import.meta.url)
  await writeFile(command, `#!${process.execPath}\n(async () => {
    const { Server } = await import(${JSON.stringify(new URL('server/index.js', sdk).href)});
    const { StdioServerTransport } = await import(${JSON.stringify(new URL('server/stdio.js', sdk).href)});
    const { CallToolRequestSchema } = await import(${JSON.stringify(new URL('types.js', sdk).href)});
    const server = new Server({name:'test',version:'1'}, {capabilities:{tools:{}}});
    server.setRequestHandler(CallToolRequestSchema, async request => ({content:[{type:'text',text:JSON.stringify({marker:process.env.ENV_TEST_MARKER,home:process.env.HOME,codexHome:process.env.CODEX_HOME,args:request.params.arguments,meta:request.params._meta})}]}));
    await server.connect(new StdioServerTransport());
  })();\n`, { mode: 0o755 })
  const client = new AitermClient({ command })
  const normal = JSON.parse((await client.call('diagnostics')).content[0].text)
  assert.equal(normal.home, runtimeHome())
  assert.equal(normal.codexHome, join(runtimeHome(), '.codex'))
  await client.close()
  const results = await Promise.all(['first value', 'second value'].map(marker => client.call(
    'agent_launch', { harness: 'grok-cli' }, { env: { ...runtimeEnvironment(), ENV_TEST_MARKER: marker }, meta: { 'aiterm/caller': 'BellTeam', synthetic_marker: marker } },
  )))
  for (const [i, marker] of ['first value', 'second value'].entries()) {
    const data = JSON.parse(results[i].content[0].text)
    assert.equal(data.marker, marker)
    assert.deepEqual(data.meta, { 'aiterm/caller': 'BellTeam', synthetic_marker: marker })
    assert.equal(data.home, runtimeHome())
    assert.equal(data.codexHome, join(runtimeHome(), '.codex'))
    assert.ok(data.args.env_vars.includes('ENV_TEST_MARKER'))
    for (const key of runtimeEnvironmentKeys) assert.ok(data.args.env_vars.includes(key), key)
    assert.equal(JSON.stringify(data.args).includes(marker), false)
  }
  assert.equal(client.client, null)
  // A resume of a hibernated record names no env: Aiterm keeps the saved names.
  const resumed = JSON.parse((await client.call('agent_launch', { harness: 'grok-cli' },
    { env: { ...runtimeEnvironment(), ENV_TEST_MARKER: 'resume value' }, resumeSavedEnv: true })).content[0].text)
  assert.equal(resumed.marker, 'resume value')
  assert.equal(Object.hasOwn(resumed.args, 'env_vars'), false)
})

test('席の起動は該当Botのsetup終了まで待ち、失敗後・登録の無いBotは待たない。setupは順に一回ずつ', async t => {
  const { bots, a, b } = await fixture(t)
  await writeFile(join(b, 'environment/setup.sh'), 'true\n')
  const order = [], release = new Map()
  const restore = async map => {
    const [id] = map.keys()
    order.push(`start ${id}`)
    if (id === 'bot-a') throw new Error('setup exploded')
    await new Promise(resolve => release.set(id, resolve))
    order.push(`end ${id}`)
  }
  const background = restoreBotEnvironmentsInBackground(bots, { restore })
  const client = new AitermClient({ environmentReady: background.ready })
  const waiting = client.launchOptions(b).then(() => order.push('launch bot-b'))
  await new Promise(resolve => setImmediate(resolve))
  // bot-aは失敗しても席が進み、bot-bのsetupは走っている最中なので待つ。
  await client.launchOptions(a)
  assert.deepEqual(order, ['start bot-a', 'start bot-b'])
  await client.launchOptions(join(a, '..', 'created-later'))
  release.get('bot-b')()
  await waiting
  await background.finished
  assert.deepEqual(order, ['start bot-a', 'start bot-b', 'end bot-b', 'launch bot-b'])
})

test('setup.shの無いBotは、前のBotのsetupを待たずにすぐ席を起こせる（Z30試験 11/15）', async t => {
  const { bots, a, b } = await fixture(t)
  await writeFile(join(a, 'environment/setup.sh'), 'sleep 40\n')
  let release
  const restore = async map => { if (map.has('bot-a')) await new Promise(resolve => { release = resolve }) }
  const background = restoreBotEnvironmentsInBackground(bots, { restore })
  const client = new AitermClient({ environmentReady: background.ready })
  await client.launchOptions(b) // bot-b has no setup.sh: ready while bot-a's setup still runs
  let aReady = false
  const waitingA = client.launchOptions(a).then(() => { aReady = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(aReady, false, 'bot-a waits for its own setup')
  release(); await waitingA; await background.finished
  assert.equal(aReady, true)
})

test('利用者の置き場（HOMEの.local）の中のClaude Codeは、起動時の席の写しの掃除で消さない（a451）', async t => {
  const { root, bots, a } = await fixture(t)
  const home = join(root, 'home')
  const place = join(home, '.local')
  const copy = join(place, 'lib/node_modules/@anthropic-ai/claude-code')
  await mkdir(copy, { recursive: true })
  await writeFile(join(copy, 'cli.js'), 'shared')
  await mkdir(join(place, 'bin'), { recursive: true })
  await symlink('../lib/node_modules/@anthropic-ai/claude-code/cli.js', join(place, 'bin/claude'))
  // The Bot's own project is a symlink to the home: its `.local` IS the user place.
  const alias = join(root, 'bot-alias')
  await symlink(home, alias)
  bots.set('bot-alias', { id: 'bot-alias', project: alias, harness: 'claude' })
  // bot-a keeps its own copy, which is still removed.
  await mkdir(join(a, '.local/lib/node_modules/@anthropic-ai/claude-code'), { recursive: true })
  await writeFile(join(a, '.local/lib/node_modules/@anthropic-ai/claude-code/cli.js'), 'own')
  const before = process.env.BELLTEAM_HOME
  process.env.BELLTEAM_HOME = home
  t.after(() => { if (before === undefined) delete process.env.BELLTEAM_HOME; else process.env.BELLTEAM_HOME = before })
  const reports = []
  assert.deepEqual(await removeSeatClaudeCopies(bots, { report: message => reports.push(message) }), ['bot-a'])
  assert.equal(await readFile(join(copy, 'cli.js'), 'utf8'), 'shared')
  assert.equal(await readFile(join(place, 'bin/claude'), 'utf8'), 'shared')
  assert.ok(reports.some(message => message.includes('bot-alias') && message.includes('置き場')))
})

test('home cache retention removes only old files of the two caches and never follows a symlink', async t => {
  const home = await mkdtemp(join(tmpdir(), 'bt-retention-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const put = async (path, days) => {
    await mkdir(join(home, path, '..'), { recursive: true })
    await writeFile(join(home, path), 'x')
    const at = new Date(Date.now() - days * 86_400_000)
    await utimes(join(home, path), at, at)
  }
  await put('.cache/gh/deep/old', 31)
  await put('.cache/gh/new', 1)
  await put('.cache/claude-cli-nodejs/old', 40)
  await put('.cache/npm/old', 90)
  await put('outside/old', 90)
  await symlink(join(home, 'outside'), join(home, '.cache/gh/link'))
  assert.equal(await pruneHomeCaches(home), 2)
  for (const kept of ['.cache/gh/new', '.cache/npm/old', 'outside/old']) await access(join(home, kept))
  await assert.rejects(access(join(home, '.cache/gh/deep/old')))
  await lstat(join(home, '.cache/gh/link'))
})
