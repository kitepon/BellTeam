import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { configureHarnessEntries, mergeProducts, opencodePluginFiles, parseEntries } from '../src/harness-entries.mjs'
import { throughlineBinary } from '../src/throughline-runner.mjs'

const xarticle = {
  claude: { type: 'http', url: 'http://x.invalid/mcp', headersHelper: '/x/headers.sh' },
  codex: { command: '/x/launch.sh', args: [], startup_timeout_sec: 60 },
  grok: { command: '/x/launch.sh', args: [], startup_timeout_sec: 60, enabled: true },
  cursor: { command: '/x/launch.sh', args: [] },
}
const typesafe = {
  claude: { type: 'http', url: 'https://t.invalid/mcp' },
  codex: { url: 'https://t.invalid/mcp' },
  grok: { url: 'https://t.invalid/mcp', enabled: true },
  cursor: { url: 'https://t.invalid/mcp' },
}
const e1 = (product, server, extra = {}) => ({ schema: 'bellteam.harness-entries.v1', product, version: '1', mcpServers: { [product]: server }, ...extra })

// A seat home whose files already hold today's entries, plus fakes for the CLI and the Codex app-server.
async function fixture({ products = { xarticle: e1('xarticle', xarticle), typesafe: e1('typesafe', typesafe) }, failAdd = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-harness-entries-'))
  const home = join(dir, 'home')
  await mkdir(join(home, '.cursor'), { recursive: true })
  const registry = []
  for (const [product, value] of Object.entries(products)) {
    const file = join(dir, `${product}.json`)
    if (value !== null) await writeFile(file, JSON.stringify(value))
    registry.push({ product, file })
  }
  await writeFile(join(dir, 'registry.json'), JSON.stringify(registry))
  const claude = { mcpServers: { xarticle: xarticle.claude, typesafe: typesafe.claude, other: { url: 'keep' } }, unrelated: 1 }
  await writeFile(join(home, '.claude.json'), JSON.stringify(claude))
  await writeFile(join(home, '.cursor/mcp.json'), JSON.stringify({ mcpServers: { xarticle: xarticle.cursor, typesafe: typesafe.cursor, other: { url: 'keep' } }, top: true }))
  const grok = [{ ...xarticle.grok, name: 'xarticle', scope: 'user' }, { ...typesafe.grok, name: 'typesafe', scope: 'user' }]
  const codex = { xarticle: { ...xarticle.codex, environment_id: 'local', enabled: true, tool_timeout_sec: null }, typesafe: { ...typesafe.codex, environment_id: 'local', enabled: true, tool_timeout_sec: null } }
  const calls = [], requests = [], reports = []
  const run = async (command, args) => {
    calls.push([command, ...args])
    const failure = failAdd && failAdd(command, args)
    if (failure) throw failure instanceof Error ? failure : new Error('synthetic add failure')
    return { stdout: JSON.stringify(grok) }
  }
  const appServer = async (_env, use) => use(async (method, params) => {
    requests.push([method, params])
    if (method === 'config/read') return { config: { mcp_servers: codex } }
    if (method === 'config/batchWrite') { const [{ keyPath, value }] = params.edits; codex[keyPath.split('.')[1]] = { ...value, environment_id: 'local', enabled: true, tool_timeout_sec: null } }
  })
  const apply = () => configureHarnessEntries(home, { registry: join(dir, 'registry.json'), run, appServer, report: message => reports.push(message) })
  return { dir, home, calls, requests, reports, apply, claude, files: () => Promise.all(['.claude.json', '.cursor/mcp.json'].map(name => readFile(join(home, name), 'utf8'))) }
}
const writes = calls => calls.filter(call => !(call[0] === 'grok' && call[2] === 'list'))

test('Antigravity and legacy Gemini product targets share the documented global MCP file', async t => {
  const f = await fixture({ products: {
    lattice: e1('lattice', { gemini: { command: '/bin/lattice-mcp' } }),
    product: e1('product', {
      gemini: { serverUrl: 'https://legacy.invalid/mcp' },
      antigravity: { command: '/bin/product' },
    }),
  } })
  t.after(() => rm(f.dir, { recursive: true, force: true }))
  const path = join(f.home, '.gemini/config/mcp_config.json')
  await mkdir(dirname(path), { recursive: true })
  const aiterm = { command: '/bin/aiterm' }
  await writeFile(path, JSON.stringify({ mcpServers: { aiterm } }))
  await f.apply()
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).mcpServers, {
    aiterm, lattice: { command: '/bin/lattice-mcp' }, product: { command: '/bin/product' },
  })
  assert.deepEqual(f.reports, [])
  assert.deepEqual(f.calls, [])
})

test('Antigravity accepts a native Throughline Stop group and preserves other hooks', async t => {
  const Stop = [{ type: 'command', command: 'throughline synthetic-stop', timeout: 12 }]
  const throughline = e1('throughline', {}, { hooks: { antigravity: { throughline: { Stop } } } })
  const f = await fixture({ products: { throughline } })
  t.after(() => rm(f.dir, { recursive: true, force: true }))
  const path = join(f.home, '.gemini/config/hooks.json')
  const existing = {
    userGroup: { Stop: [{ command: 'user-hook' }] },
    throughline: { enabled: false, SessionStart: [{ command: 'existing-start' }], Stop: [{ command: 'old-stop' }] },
  }
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(existing))

  await f.apply()
  const installed = await readFile(path, 'utf8')
  assert.deepEqual(JSON.parse(installed), { ...existing, throughline: { ...existing.throughline, Stop } })
  assert.deepEqual(f.reports, [])
  const before = await stat(path)
  await f.apply()
  assert.equal((await stat(path)).ino, before.ino)
  assert.equal(await readFile(path, 'utf8'), installed)
  assert.throws(() => parseEntries('throughline', { ...throughline, hooks: { antigravity: { throughline: { Stop: {} } } } }), /invalid hook group/u)
})

test('Antigravity rejects an E1 that claims another product’s named hook group', async t => {
  const Stop = [{ type: 'command', command: 'throughline owned-stop' }]
  const f = await fixture({ products: {
    throughline: e1('throughline', {}, { hooks: { antigravity: { throughline: { Stop } } } }),
    other: e1('other', { cursor: { command: 'other-mcp' } }, {
      hooks: { antigravity: { throughline: { Stop: [{ command: 'foreign-stop' }] } } },
    }),
  } })
  t.after(() => rm(f.dir, { recursive: true, force: true }))
  const path = join(f.home, '.gemini/config/hooks.json')
  const cursorBefore = await readFile(join(f.home, '.cursor/mcp.json'), 'utf8')
  await f.apply()
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { throughline: { Stop } })
  assert.equal(await readFile(join(f.home, '.cursor/mcp.json'), 'utf8'), cursorBefore)
  assert.equal(f.reports.length, 1)
  assert.match(f.reports[0], /other.*hooks\.antigravity\.throughline: group must belong to other/u)
})

test('entries identical to the seat files run no write command and change no file', async () => {
  const f = await fixture()
  const before = await f.files()
  await f.apply()
  assert.deepEqual(writes(f.calls), [])
  assert.deepEqual(f.requests.map(([method]) => method), ['config/read'])
  assert.deepEqual(await f.files(), before)
  assert.deepEqual(f.reports, [])
  const applied = JSON.parse(await readFile(join(f.home, '.bellteam-cli-registration/applied.json'), 'utf8'))
  assert.deepEqual(applied.xarticle.entries.sort(), ['claude:xarticle', 'codex:xarticle', 'cursor:xarticle', 'grok:xarticle', 'opencode:xarticle'])
  await f.apply()
  assert.deepEqual(writes(f.calls), [])
})

test('one changed claude entry gives exactly one remove and add-json for that server', async () => {
  const changed = { ...xarticle, claude: { ...xarticle.claude, url: 'http://new.invalid/mcp' } }
  const f = await fixture({ products: { xarticle: e1('xarticle', changed), typesafe: e1('typesafe', typesafe) } })
  await f.apply()
  assert.deepEqual(writes(f.calls), [
    ['claude', 'mcp', 'remove', 'xarticle', '--scope', 'user'],
    ['claude', 'mcp', 'add-json', 'xarticle', JSON.stringify(changed.claude), '--scope', 'user'],
  ])
  assert.deepEqual(f.requests.map(([method]) => method), ['config/read'])
})

test('a changed codex entry is upserted through config/batchWrite for that key only (undeclared keys stay)', async () => {
  const changed = { ...typesafe, codex: { url: 'https://new.invalid/mcp' } }
  const f = await fixture({ products: { typesafe: e1('typesafe', changed) } })
  await f.apply()
  const batch = f.requests.filter(([method]) => method === 'config/batchWrite')
  assert.equal(batch.length, 1)
  assert.deepEqual(batch[0][1].edits, [{ keyPath: 'mcp_servers.typesafe', value: changed.codex, mergeStrategy: 'upsert' }])
  assert.deepEqual(f.reports, [])
})

test('grok entry with a field grok mcp add cannot write is reported and left alone', async () => {
  const changed = { ...xarticle, grok: { ...xarticle.grok, startup_timeout_sec: 90 } }
  const f = await fixture({ products: { xarticle: e1('xarticle', changed) } })
  await f.apply()
  assert.deepEqual(writes(f.calls), [])
  assert.match(f.reports.join('\n'), /grok.*xarticle.*startup_timeout_sec/u)
})

test('cursor merge changes only the named server and keeps other keys', async () => {
  const changed = { ...xarticle, cursor: { command: '/x/new.sh', args: ['a'] } }
  const f = await fixture({ products: { xarticle: e1('xarticle', changed) } })
  await f.apply()
  const cursor = JSON.parse(await readFile(join(f.home, '.cursor/mcp.json'), 'utf8'))
  assert.deepEqual(cursor, { mcpServers: { xarticle: changed.cursor, typesafe: typesafe.cursor, other: { url: 'keep' } }, top: true })
  assert.deepEqual(writes(f.calls), [])
})

test('an invalid or missing E1 writes nothing for that product while the other product still applies', async () => {
  const typesafeChanged = { ...typesafe, claude: { type: 'http', url: 'https://new.invalid/mcp' } }
  const f = await fixture({ products: { xarticle: { ...e1('xarticle', xarticle), product: 'other' }, typesafe: e1('typesafe', typesafeChanged), broken: null } })
  await f.apply()
  assert.deepEqual(writes(f.calls).map(call => call[3]), ['typesafe', 'typesafe'])
  assert.equal(f.reports.length, 2)
  assert.match(f.reports[0], /xarticle/u)
  assert.match(f.reports[1], /broken.*がありません/u)
  const applied = JSON.parse(await readFile(join(f.home, '.bellteam-cli-registration/applied.json'), 'utf8'))
  assert.deepEqual(Object.keys(applied), ['typesafe'])
})

test('permissions for a harness or key BellTeam does not apply are reported and skipped while the rest of the product applies', async () => {
  const changed = { ...xarticle, claude: { type: 'http', url: 'http://new.invalid' } }
  const f = await fixture({ products: { xarticle: e1('xarticle', changed, { permissions: { gemini: { allow: ['x'] }, cursor: { allow: ['Mcp(x:y)'], deny: ['z'] } } }) } })
  await f.apply()
  assert.deepEqual(f.reports, ['BellTeam 権限 xarticle: permissions.gemini は適用しません', 'BellTeam 権限 xarticle: permissions.cursor.deny は適用しません'])
  assert.ok(writes(f.calls).some(call => call[2] === 'add-json' && call[4].includes('new.invalid')))
  assert.equal(JSON.parse(await readFile(join(f.home, '.cursor/cli-config.json'), 'utf8')).permissions.allow.at(-1), 'Mcp(x:y)')
})

test('merge rule: declared keys win, undeclared keys and env keys stay, env:{} clears nothing', async () => {
  const { mergeEntry } = await import('../src/harness-entries.mjs')
  const current = { command: '/old', args: ['x'], env: { A: '1', B: '2' }, startup_timeout_sec: 90, custom: true }
  assert.deepEqual(mergeEntry(current, { command: '/new', args: [], env: { B: '3' } }),
    { command: '/new', args: [], env: { A: '1', B: '3' }, startup_timeout_sec: 90, custom: true })
  assert.deepEqual(mergeEntry(current, { command: '/old', args: ['x'], env: {} }).env, { A: '1', B: '2' })
  assert.deepEqual(mergeEntry(undefined, { url: 'u' }), { url: 'u' })
})

test('remove succeeded, new add failed: the previous entry is added back (claude and grok)', async () => {
  const changed = { ...typesafe, claude: { type: 'http', url: 'https://new.invalid/mcp' }, grok: { url: 'https://new.invalid/mcp', enabled: true } }
  const failAdd = (command, args) => args[0] === 'mcp' && (args[1] === 'add-json' || args[1] === 'add') && JSON.stringify(args).includes('new.invalid')
  const f = await fixture({ products: { typesafe: e1('typesafe', changed) }, failAdd })
  await f.apply()
  assert.deepEqual(writes(f.calls), [
    ['claude', 'mcp', 'remove', 'typesafe', '--scope', 'user'],
    ['claude', 'mcp', 'add-json', 'typesafe', JSON.stringify(changed.claude), '--scope', 'user'],
    ['claude', 'mcp', 'add-json', 'typesafe', JSON.stringify(typesafe.claude), '--scope', 'user'],
    ['grok', 'mcp', 'remove', 'typesafe', '--scope', 'user'],
    ['grok', 'mcp', 'add', 'typesafe', '--scope', 'user', '--transport', 'http', 'https://new.invalid/mcp'],
    ['grok', 'mcp', 'add', 'typesafe', '--scope', 'user', '--transport', 'http', typesafe.grok.url],
  ])
  assert.equal(f.reports.length, 2)
  assert.match(f.reports.join('\n'), /synthetic add failure/u)
})

test('a missing E2 registry is an error (reported by configureHarnesses), not a silent no-op', async () => {
  const f = await fixture()
  await assert.rejects(configureHarnessEntries(f.home, { registry: join(f.dir, 'absent.json'), run: async () => ({ stdout: '[]' }), report: () => {} }), /E2 .*absent\.json/u)
})

test('a failed CLI call carrying a credential reports only product, harness, program and exit code', async () => {
  const secret = 'SYNTHETIC-SECRET-1436'
  const changed = { ...typesafe, claude: { type: 'http', url: 'https://new.invalid/mcp', headers: { Authorization: `Bearer ${secret}` } } }
  // execFile's Error: message and cmd carry the whole argv, stderr may echo it.
  const failAdd = (command, args) => command === 'claude' && args[1] === 'add-json' && JSON.stringify(args).includes(secret)
    && Object.assign(new Error(`Command failed: claude ${args.join(' ')}\n${secret}`), { cmd: `claude ${args.join(' ')}`, code: 1, stderr: secret })
  const f = await fixture({ products: { typesafe: e1('typesafe', changed) }, failAdd })
  await f.apply()
  assert.equal(f.reports.length, 1)
  assert.doesNotMatch(f.reports[0], new RegExp(secret, 'u'))
  assert.match(f.reports[0], /typesafe: claude の typesafe を適用できませんでした（claude が終了コード 1 で失敗しました）/u)
})

test('Codex app-server failures carrying a credential (remote error, stderr on exit) report only codes', async () => {
  const secret = 'SYNTHETIC-SECRET-1436-CODEX'
  const changed = { ...typesafe, codex: { url: 'https://new.invalid/mcp', http_headers: { Authorization: `Bearer ${secret}` } } }
  for (const [mode, expected] of [['error', /codex の typesafe を適用できませんでした（CODEX_APP_SERVER_ERROR: -32000）/u], ['exit', /Codexのapp-serverを使えませんでした（CODEX_APP_SERVER_EXITED: 3）/u]]) {
    // A fake `codex` on PATH driven through the real codexAppServer: batchWrite answers an error object echoing the secret
    // (per-entry report), or the server prints it on stderr and exits (outer report).
    const bin = await mkdtemp(join(tmpdir(), 'bellteam-fake-codex-'))
    await writeFile(join(bin, 'codex'), `#!/usr/bin/env node
const rl = require('node:readline').createInterface({ input: process.stdin })
rl.on('line', line => { const m = JSON.parse(line); if (m.id === undefined) return
  if (m.method === 'initialize') return console.log(JSON.stringify({ id: m.id, result: {} }))
  if (${JSON.stringify(mode)} === 'exit') { process.stderr.write('config ${secret}\\n'); process.exit(3) }
  if (m.method === 'config/read') return console.log(JSON.stringify({ id: m.id, result: { config: { mcp_servers: {} } } }))
  console.log(JSON.stringify({ id: m.id, error: { code: -32000, message: 'bad ${secret}', data: { value: '${secret}' } } })) })
`, { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      const f = await fixture({ products: { typesafe: e1('typesafe', changed) } })
      await configureHarnessEntries(f.home, { registry: join(f.dir, 'registry.json'), run: async () => ({ stdout: '[]' }), report: message => f.reports.push(message) })
      const codexReports = f.reports.filter(line => /codex|Codex/u.test(line))
      assert.ok(codexReports.length >= 1, f.reports.join('\n'))
      assert.doesNotMatch(f.reports.join('\n'), new RegExp(secret, 'u'))
      assert.match(codexReports.join('\n'), expected)
    } finally { process.env.PATH = path }
  }
})

// bd14 second switch: RTK's hooks. RTK's E1 (Drilly, v1.1) as published, and the bytes the old configureRtk wrote (test/fixtures/rtk-switch.json, frozen from origin/main c685e719).
const gate = harness => `node /srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs hook ${harness}`
const rtkE1 = {
  schema: 'bellteam.harness-entries.v1', product: 'rtk', version: 'rtk 1.2.0 via testgate current', mcpServers: {},
  hooks: {
    claude: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: gate('claude') }] }] },
    codex: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: gate('codex') }] }] },
    cursor: { preToolUse: [{ command: gate('cursor'), matcher: 'Shell' }] },
    grok: { hooks: { PreToolUse: [{ matcher: '^run_terminal_command$', hooks: [{ type: 'command', command: gate('grok'), timeout: 5, env: { RTK_BIN: '/usr/local/bin/rtk' } }] }] } },
  },
  owns: { commandIncludes: ['/srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs hook ', 'rtk hook ', 'integrations/rtk/grok-hook.mjs'] },
}
const OLD = JSON.parse(await readFile(new URL('./fixtures/rtk-switch.json', import.meta.url), 'utf8'))
const HOOK_PATHS = ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json', '.grok/hooks/rtk.json']

async function hookSeat(before = {}, e1 = rtkE1) {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-hook-entries-'))
  const home = join(dir, 'home')
  for (const [file, text] of Object.entries(before)) {
    await mkdir(join(home, file, '..'), { recursive: true })
    await writeFile(join(home, file), text)
  }
  await writeFile(join(dir, 'rtk.json'), JSON.stringify(e1))
  await writeFile(join(dir, 'registry.json'), JSON.stringify([{ product: 'rtk', file: join(dir, 'rtk.json') }]))
  const requests = [], reports = []
  const appServer = async (_env, use) => use(async (method, params) => {
    requests.push([method, params])
    const source = await realpath(join(home, '.codex/hooks.json'))
    const hooks = []
    for (const [event, groups] of Object.entries(JSON.parse(await readFile(source, 'utf8')).hooks ?? {}))
      groups.forEach((group, gi) => group.hooks.forEach((hook, hi) => hooks.push({ key: `${source}:${event}:${gi}:${hi}`, command: hook.command, sourcePath: source, enabled: true, trustStatus: 'trusted', currentHash: 'h' })))
    return { data: [{ hooks }] }
  })
  const apply = () => configureHarnessEntries(home, { registry: join(dir, 'registry.json'), run: async () => ({ stdout: '[]' }), appServer, report: message => reports.push(message) })
  const read = async file => readFile(join(home, file), 'utf8').catch(() => null)
  return { home, requests, reports, apply, read, bytes: () => Promise.all(HOOK_PATHS.map(read)) }
}

for (const name of ['seat', 'legacy', 'fresh']) {
  test(`RTK hooks from E1 give the bytes the old configureRtk wrote (${name})`, async () => {
    const f = await hookSeat(OLD[name].before)
    await f.apply()
    assert.deepEqual(f.reports, [])
    assert.deepEqual(await f.bytes(), HOOK_PATHS.map(file => OLD[name].after[file]))
  })
}

test('a seat already holding the old writer output is not written at all (same bytes, same inode, trust only read)', async () => {
  const f = await hookSeat(OLD.legacy.after)
  const inodes = async () => (await Promise.all(HOOK_PATHS.map(file => stat(join(f.home, file))))).map(info => info.ino)
  const before = await inodes()
  await f.apply()
  await f.apply()
  assert.deepEqual(await f.bytes(), HOOK_PATHS.map(file => OLD.legacy.after[file]))
  assert.deepEqual(await inodes(), before)
  assert.deepEqual([...new Set(f.requests.map(([method]) => method))], ['hooks/list'])
  assert.deepEqual(f.reports, [])
  const applied = JSON.parse(await f.read('.bellteam-cli-registration/applied.json'))
  assert.deepEqual(applied.rtk.entries, ['claude:hooks:PreToolUse', 'codex:hooks:PreToolUse', 'cursor:hooks:preToolUse', 'grok:hooks', 'opencode:hooks:PreToolUse'])
})

test('the OpenCode plugin is registered once and reads the claude hooks of lattice, ratchet and rtk only', async t => {
  const hooks = command => ({ claude: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } })
  const f = await fixture({ products: { rtk: e1('rtk', {}, { mcpServers: {}, hooks: hooks('rtk hook claude') }), other: e1('other', {}, { mcpServers: {}, hooks: hooks('other hook') }) } })
  t.after(() => rm(f.dir, { recursive: true, force: true }))
  await mkdir(join(f.home, '.config/opencode'), { recursive: true })
  await writeFile(join(f.home, '.config/opencode/opencode.json'), JSON.stringify({ plugins: ['mine'] }))
  await f.apply()
  await f.apply()
  const config = JSON.parse(await readFile(join(f.home, '.config/opencode/opencode.json'), 'utf8'))
  assert.equal(config.plugins.length, 2)
  assert.equal(config.plugins[0], 'mine')
  assert.match(config.plugins[1], /integrations\/opencode\/bellteam-hooks$/u)
  const file = JSON.parse(await readFile(join(f.home, '.config/opencode/bellteam-hooks.json'), 'utf8'))
  assert.deepEqual(file.hooks, hooks('rtk hook claude').claude)
  assert.deepEqual(file.servers, ['bellteam', 'aiterm', 'call-bridge'])
  assert.deepEqual(Object.keys(await opencodePluginFiles()), ['package.json', 'server.js'])
})

test('a hook item the product owns is replaced in place; user hooks, group metadata and undeclared item fields stay', async () => {
  const f = await hookSeat(OLD.legacy.before)
  await f.apply()
  const claude = JSON.parse(await f.read('.claude/settings.json'))
  assert.deepEqual(claude.hooks.PreToolUse[1], { matcher: 'Bash', note: 'user group metadata', hooks: [{ type: 'command', command: gate('claude'), timeout: 9 }, { type: 'command', command: 'user-second' }] })
  assert.equal(claude.hooks.PreToolUse.length, 3)
  assert.deepEqual(JSON.parse(await f.read('.codex/hooks.json')).hooks.PreToolUse, [{ matcher: 'Bash', hooks: [{ type: 'command', command: gate('codex') }] }, { hooks: [{ type: 'command', command: 'later' }] }])
})

test('a changed E1 matcher reaches an existing group that holds only the product; a group shared with a user hook keeps its matcher', async () => {
  const wide = 'Bash|Edit|Write|MultiEdit'
  const e1 = { ...rtkE1, hooks: { claude: { PreToolUse: [{ matcher: wide, hooks: [{ type: 'command', command: gate('claude') }] }] } } }
  const own = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: gate('claude') }] }] } })
  const f = await hookSeat({ '.claude/settings.json': own }, e1)
  await f.apply()
  assert.deepEqual(JSON.parse(await f.read('.claude/settings.json')).hooks.PreToolUse, [{ matcher: wide, hooks: [{ type: 'command', command: gate('claude') }] }])
  const shared = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: gate('claude') }, { type: 'command', command: 'user-second' }] }] } })
  const g = await hookSeat({ '.claude/settings.json': shared }, e1)
  await g.apply()
  assert.equal(JSON.parse(await g.read('.claude/settings.json')).hooks.PreToolUse[0].matcher, 'Bash')
})

test('codex trust is re-issued for the changed handler through hooks/list and config/batchWrite', async () => {
  const e1 = { ...rtkE1, hooks: { codex: rtkE1.hooks.codex } }
  const f = await hookSeat({ '.codex/hooks.json': JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook codex' }] }] } }) }, e1)
  const source = await realpath(join(f.home, '.codex/hooks.json'))
  const key = `${source}:PreToolUse:0:0`
  let trusted = false
  const requests = []
  await configureHarnessEntries(f.home, { registry: join(f.home, '../registry.json'), run: async () => ({ stdout: '[]' }), report: message => f.reports.push(message), appServer: async (_env, use) => use(async (method, params) => {
    requests.push([method, params])
    if (method === 'config/batchWrite') { trusted = true; return {} }
    return { data: [{ hooks: [{ key, command: gate('codex'), sourcePath: source, enabled: trusted, trustStatus: trusted ? 'trusted' : 'untrusted', currentHash: 'sha256:g' }] }] }
  }) })
  assert.deepEqual(f.reports, [])
  assert.deepEqual(requests.map(([method]) => method), ['hooks/list', 'config/batchWrite', 'hooks/list'])
  assert.deepEqual(requests[1][1].edits.map(edit => edit.keyPath), [`hooks.state.${JSON.stringify(key)}.trusted_hash`, `hooks.state.${JSON.stringify(key)}.enabled`])
})

test('two existing owned items for one E1 item report an error and leave the file untouched', async () => {
  const text = JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook claude' }] }, { matcher: 'Bash', hooks: [{ type: 'command', command: gate('claude') }] }] } })
  const f = await hookSeat({ '.claude/settings.json': text })
  await f.apply()
  assert.equal(await f.read('.claude/settings.json'), text)
  assert.match(f.reports.join('\n'), /rtk.*claude.*2件/u)
  // the other harnesses of the product still apply
  assert.equal(await f.read('.cursor/hooks.json'), OLD.fresh.after['.cursor/hooks.json'])
})

test('an invalid hooks E1 keeps the seat hook files and is reported', async () => {
  const f = await hookSeat(OLD.legacy.before, { ...rtkE1, hooks: { claude: { PreToolUse: 'x' } } })
  await f.apply()
  assert.deepEqual(await f.bytes(), HOOK_PATHS.map(file => OLD.legacy.before[file] ?? null))
  assert.match(f.reports[0], /rtk.*claude.*PreToolUse/u)
})

// bd14 third switch: Throughline's E1 is printed by its CLI (command form in E2). TL is `throughline harness-entries --json` of 0.20.0 and the files `throughline install` + the old RTK pass left (frozen).
const TL = JSON.parse(await readFile(new URL('./fixtures/throughline-switch.json', import.meta.url), 'utf8'))
const TL_PATHS = ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json', '.grok/hooks/throughline.json', '.grok/hooks/rtk.json']
const TL_COMMAND = ['throughline', 'harness-entries', '--json', '--home', '{home}']

async function tlSeat(before = {}, { e1 = TL.e1, features = { hooks: true }, fail = null, version = '0.22.1' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-throughline-entries-'))
  const home = join(dir, 'home')
  for (const [file, text] of Object.entries(before)) {
    await mkdir(join(home, file, '..'), { recursive: true })
    await writeFile(join(home, file), text)
  }
  await writeFile(join(dir, 'rtk.json'), JSON.stringify(rtkE1))
  await writeFile(join(dir, 'registry.json'), JSON.stringify([{ product: 'throughline', command: TL_COMMAND }, { product: 'rtk', file: join(dir, 'rtk.json') }]))
  const requests = [], reports = [], commands = []
  const run = async (program, args, options) => {
    commands.push([program, args, options.env.HOME])
    if (fail) throw fail
    if (args[0] === '--version') return { stdout: version }
    return { stdout: typeof e1 === 'string' ? e1 : JSON.stringify(e1) }
  }
  const appServer = async (_env, use) => use(async (method, params) => {
    requests.push([method, params])
    if (method === 'config/read') return { config: { mcp_servers: {}, features } }
    if (method === 'config/batchWrite') return {}
    const source = await realpath(join(home, '.codex/hooks.json'))
    const hooks = []
    for (const [event, groups] of Object.entries(JSON.parse(await readFile(source, 'utf8')).hooks ?? {}))
      groups.forEach((group, gi) => group.hooks.forEach((hook, hi) => hooks.push({ key: `${source}:${event}:${gi}:${hi}`, command: hook.command, sourcePath: source, enabled: true, trustStatus: 'trusted', currentHash: 'h' })))
    return { data: [{ hooks }] }
  })
  const apply = () => configureHarnessEntries(home, { registry: join(dir, 'registry.json'), run, appServer, report: message => reports.push(message) })
  const read = file => readFile(join(home, file), 'utf8').catch(() => null)
  return { home, requests, reports, commands, apply, read, bytes: () => Promise.all(TL_PATHS.map(read)) }
}

test('a seat holding what throughline install and the old RTK pass wrote is not written at all (command E2, no codex batchWrite)', async () => {
  const f = await tlSeat(TL.after)
  const inodes = async () => (await Promise.all(TL_PATHS.map(file => stat(join(f.home, file))))).map(info => info.ino)
  const before = await inodes()
  await f.apply()
  assert.deepEqual(await f.bytes(), TL_PATHS.map(file => TL.after[file]))
  assert.deepEqual(await inodes(), before)
  assert.deepEqual(f.commands, [[await throughlineBinary(), ['--version'], f.home], [await throughlineBinary(), ['harness-entries', '--json', '--home', f.home], f.home]])
  assert.equal(await f.read('.gemini/config/hooks.json'), null)
  assert.deepEqual([...new Set(f.requests.map(([method]) => method))], ['config/read', 'hooks/list'])
  assert.deepEqual(f.reports, [])
  const applied = JSON.parse(await f.read('.bellteam-cli-registration/applied.json'))
  assert.deepEqual(applied.throughline.entries, ['codex:settings:features.hooks', 'claude:hooks:SessionStart', 'claude:hooks:Stop', 'claude:hooks:UserPromptSubmit', 'codex:hooks:PreCompact', 'codex:hooks:UserPromptSubmit', 'codex:hooks:PostToolUse', 'codex:hooks:Stop', 'cursor:hooks:sessionStart', 'cursor:hooks:beforeSubmitPrompt', 'cursor:hooks:stop', 'grok:hooks'])
})

test('an empty seat gets the same hook bytes as throughline install plus the old RTK pass (throughline before rtk)', async () => {
  const f = await tlSeat()
  await f.apply()
  assert.deepEqual(f.reports, [])
  assert.deepEqual(await f.bytes(), TL_PATHS.map(file => TL.after[file]))
})

test('Throughline 0.23.0 requests Antigravity alongside the four existing hook hosts', async t => {
  const groups = { throughline: { Stop: [{ type: 'command', command: 'throughline synthetic-stop' }] } }
  const f = await tlSeat(TL.after, { version: '0.23.0', e1: { ...TL.e1, hooks: { ...TL.e1.hooks, antigravity: groups } } })
  t.after(() => rm(dirname(f.home), { recursive: true, force: true }))
  await f.apply()
  assert.deepEqual(f.commands, [[await throughlineBinary(), ['--version'], f.home], [await throughlineBinary(), ['harness-entries', '--json', '--home', f.home, '--antigravity'], f.home]])
  assert.deepEqual(JSON.parse(await f.read('.gemini/config/hooks.json')), groups)
  assert.deepEqual(await f.bytes(), TL_PATHS.map(file => TL.after[file]))
  assert.deepEqual(f.reports, [])
})

test('codex features.hooks is written through config/batchWrite only while the key is absent; an explicit false stays', async () => {
  const absent = await tlSeat(TL.after, { features: {} })
  await absent.apply()
  assert.deepEqual(absent.requests.filter(([method]) => method === 'config/batchWrite').map(([, params]) => params), [{ edits: [{ keyPath: 'features.hooks', value: true, mergeStrategy: 'upsert' }], filePath: join(absent.home, '.codex/config.toml') }])
  assert.ok(JSON.parse(await absent.read('.bellteam-cli-registration/applied.json')).throughline.entries.includes('codex:settings:features.hooks'))
  const off = await tlSeat(TL.after, { features: { hooks: false } })
  await off.apply()
  assert.deepEqual(off.requests.filter(([method]) => method === 'config/batchWrite'), [])
  assert.ok(!JSON.parse(await off.read('.bellteam-cli-registration/applied.json')).throughline.entries.includes('codex:settings:features.hooks'))
  assert.deepEqual(off.reports, [])
})

test('a settings key outside the allowlist is reported and skipped while the product hooks still apply', async () => {
  const f = await tlSeat({}, { e1: { ...TL.e1, settings: { codex: { 'features.hooks': true, 'approval_policy': 'never' }, claude: { theme: 'x' } } } })
  await f.apply()
  assert.deepEqual(f.reports, ['BellTeam 設定 throughline: codex の approval_policy は許可された設定ではないので適用しません', 'BellTeam 設定 throughline: claude の theme は許可された設定ではないので適用しません'])
  assert.deepEqual(await f.bytes(), TL_PATHS.map(file => TL.after[file]))
})

test('a failed or unreadable E1 command keeps the seat as it was and reports only the program and exit code', async () => {
  const secret = 'sk-live-secret'
  for (const [options, expected] of [
    [{ fail: Object.assign(new Error(`Command failed: throughline harness-entries ${secret}`), { cmd: `throughline harness-entries ${secret}`, code: 2 }) }, /throughline が終了コード 2 で失敗しました/u],
    [{ e1: `not json ${secret}` }, /JSON として読めません/u],
  ]) {
    const f = await tlSeat(TL.after, options)
    await f.apply()
    assert.deepEqual(await f.bytes(), TL_PATHS.map(file => TL.after[file]))
    assert.match(f.reports[0], /throughline.*E1を使えない/u)
    assert.match(f.reports[0], expected)
    assert.doesNotMatch(f.reports.join('\n'), new RegExp(secret, 'u'))
    assert.deepEqual(f.requests.filter(([method]) => method === 'config/batchWrite'), [])
  }
})

// bd14 fourth switch: Aiterm's E1 is printed by `aiterm-setup harness-entries` (0.70.58); command parts take {name} values from `vars`.
// The fixture freezes the E1 and the bytes the old path (configureNativeExecutionHooks, real Aiterm 0.70.58 + real Codex app-server on temp homes) left from three starting states.
const AT = JSON.parse(await readFile(new URL('./fixtures/aiterm-switch.json', import.meta.url), 'utf8'))
const AT_PATHS = ['.claude/settings.json', '.codex/hooks.json', '.cursor/hooks.json']
const E2_AITERM = JSON.parse(await readFile(new URL('../config/harness-products.json', import.meta.url), 'utf8')).find(item => item.product === 'aiterm')
const atFile = (text, home) => text === null ? null : text.replaceAll('@HOME@', home)

async function aitermSeat(before = {}, { vars = AT.vars, command = E2_AITERM.command, noCodex = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-aiterm-entries-'))
  const home = join(dir, 'home')
  for (const [file, text] of Object.entries(before)) if (text !== null) {
    await mkdir(join(home, file, '..'), { recursive: true })
    await writeFile(join(home, file), atFile(text, home))
  }
  await writeFile(join(dir, 'registry.json'), JSON.stringify([{ product: 'aiterm', command }]))
  const requests = [], reports = [], commands = []
  const run = async (program, args) => { commands.push([program, args]); return { stdout: atFile(JSON.stringify(AT.e1), home) } }
  const appServer = noCodex ? async () => { throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT', syscall: 'spawn codex', errno: -2 }) } : async (_env, use) => use(async (method, params) => {
    requests.push([method, params])
    const source = await realpath(join(home, '.codex/hooks.json'))
    const hooks = []
    for (const [event, groups] of Object.entries(JSON.parse(await readFile(source, 'utf8')).hooks ?? {}))
      groups.forEach((group, gi) => group.hooks.forEach((hook, hi) => hooks.push({ key: `${source}:${event}:${gi}:${hi}`, command: hook.command, sourcePath: source, enabled: true, trustStatus: 'trusted', currentHash: 'h' })))
    return { data: [{ hooks }] }
  })
  const apply = () => configureHarnessEntries(home, { vars, registry: join(dir, 'registry.json'), run, appServer, report: message => reports.push(message) })
  const read = file => readFile(join(home, file), 'utf8').catch(() => null)
  return { home, requests, reports, commands, apply, read, bytes: () => Promise.all(AT_PATHS.map(read)) }
}

// claude and cursor: the same bytes. codex: Aiterm's own writer printed compact JSON, BellTeam writes every hook file as 2-space JSON like the RTK and Throughline passes: same content, so the expectation is the old content in BellTeam's format.
const oldBytes = (name, home) => AT_PATHS.map(file => {
  const text = atFile(AT.cases[name].after[file], home)
  return file === '.codex/hooks.json' ? `${JSON.stringify(JSON.parse(text), null, 2)}\n` : text
})

for (const name of ['empty', 'seat', 'noaiterm']) {
  test(`Aiterm hooks from E1 give the old configureNativeExecutionHooks content (${name})`, async () => {
    const f = await aitermSeat(AT.cases[name].before)
    await f.apply()
    assert.deepEqual(f.reports, [])
    assert.deepEqual(await f.bytes(), oldBytes(name, f.home))
    assert.deepEqual(f.commands, [['aiterm-setup', ['hook-entries', '--json', '--home', f.home, '--state-root', AT.vars.stateRoot, '--socket', AT.vars.socket,
      '--steer-provider', AT.vars.steerProvider, '--codex-binary', AT.vars.codexBinary, '--clients', 'claude,cursor,codex']]])
    const applied = JSON.parse(await f.read('.bellteam-cli-registration/applied.json'))
    assert.deepEqual(applied.aiterm.entries, ['claude:hooks:PreToolUse', 'claude:hooks:PostToolUse', 'claude:hooks:SessionEnd', 'cursor:hooks:afterMCPExecution', 'cursor:hooks:postToolUse', 'codex:hooks:PostToolUse', 'codex:hooks:Stop'])
  })
}

test('the old writer left a seat byte-for-byte as it was; the new pass writes nothing on it (same inode, trust only read)', async () => {
  for (const file of AT_PATHS) assert.equal(AT.cases.seat.after[file], AT.cases.seat.before[file])
  const f = await aitermSeat(AT.cases.seat.before)
  const inodes = async () => (await Promise.all(AT_PATHS.map(file => stat(join(f.home, file))))).map(info => info.ino)
  const before = await inodes()
  await f.apply()
  await f.apply()
  assert.deepEqual(await f.bytes(), AT_PATHS.map(file => atFile(AT.cases.seat.before[file], f.home)))
  assert.deepEqual(await inodes(), before)
  assert.deepEqual([...new Set(f.requests.map(([method]) => method))], ['hooks/list'])
  assert.deepEqual(f.reports, [])
})

test('an E2 command part takes {name} from vars (and {home} from the seat) and nothing else is changed in the part', async () => {
  const f = await aitermSeat({}, { command: ['p', '--a={stateRoot}/{socket}', '--h', '{home}', 'plain', '{home}{home}'], vars: { stateRoot: '/s', socket: 'k', home: '/not-the-seat' } })
  await f.apply()
  assert.deepEqual(f.commands, [['p', [`--a=/s/k`, '--h', f.home, 'plain', `${f.home}${f.home}`]]])
})

test('a {name} without a value makes that product E1 unusable: reported, the program is not run, the seat files stay', async () => {
  for (const vars of [{}, { ...AT.vars, steerProvider: undefined }, { ...AT.vars, socket: '' }, { ...AT.vars, codexBinary: null }]) {
    const f = await aitermSeat(AT.cases.seat.before, { vars })
    await f.apply()
    assert.deepEqual(f.commands, [])
    assert.equal(f.reports.length, 1)
    assert.match(f.reports[0], /aiterm.*E1を使えない.*\{(stateRoot|socket|steerProvider|codexBinary)\} の値がありません/u)
    assert.deepEqual(await f.bytes(), AT_PATHS.map(file => atFile(AT.cases.seat.before[file], f.home)))
    assert.deepEqual(f.requests, [])
    assert.equal(JSON.parse(await f.read('.bellteam-cli-registration/applied.json')).aiterm, undefined)
  }
})

// bd14 fifth switch: Approval Box's E1 (0.1.37) and what the real `mcp-lazy wrap-entry` (0.4.0) printed for each raw entry are frozen in the fixture.
const AB = JSON.parse(await readFile(new URL('./fixtures/approval-box-switch.json', import.meta.url), 'utf8'))
const E2_AB = JSON.parse(await readFile(new URL('../config/harness-products.json', import.meta.url), 'utf8')).find(item => item.product === 'approval-box')
const abItem = dir => ({ product: 'approval-box', file: join(dir, 'ab-e1.json'), wrap: E2_AB.wrap })
const RAW = AB.e1.mcpServers['approval-box']
const ALLOW = AB.e1.permissions.cursor.allow
const at = (value, home) => JSON.parse(JSON.stringify(value).replaceAll('@HOME@', home))
const json = value => `${JSON.stringify(value, null, 2)}\n`
const AB_FILES = ['.claude/settings.json', '.cursor/hooks.json', '.cursor/cli-config.json', '.cursor/mcp.json']

// A seat as production holds it on 2026-11-14: codex, cursor and grok wrapped, claude raw, the hooks and the Cursor allow items in place.
async function abSeat({ relay = AB.relay, claude = RAW.claude, cursorConfig = { permissions: { allow: ['Shell(ls)', ...ALLOW], deny: [] }, version: 1 }, wrap = null, e1: product = AB.e1 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-ab-entries-'))
  const home = join(dir, 'home')
  const wrapped = at(AB.wrapped, home)
  await mkdir(join(home, '.claude'), { recursive: true })
  await mkdir(join(home, '.cursor'), { recursive: true })
  await writeFile(join(home, '.claude.json'), json({ mcpServers: { 'approval-box': claude === 'wrapped' ? wrapped.claude : claude, other: { url: 'keep' } }, numStartups: 3 }))
  await writeFile(join(home, '.claude/settings.json'), json({ hooks: AB.e1.hooks.claude, model: 'opus' }))
  await writeFile(join(home, '.cursor/hooks.json'), json({ version: 1, hooks: AB.e1.hooks.cursor }))
  await writeFile(join(home, '.cursor/mcp.json'), json({ mcpServers: { 'approval-box': wrapped.cursor } }))
  if (cursorConfig) await writeFile(join(home, '.cursor/cli-config.json'), json(cursorConfig))
  // The production E2 item reads the module's published file (a parent-side publisher, 決裁箱拡張 P5); the test points the same item shape at a file of its own.
  await writeFile(join(dir, 'ab-e1.json'), JSON.stringify(product))
  await writeFile(join(dir, 'registry.json'), JSON.stringify([abItem(dir)]))
  const calls = [], requests = [], reports = [], inputs = []
  const run = async (program, args, options) => {
    calls.push([program, ...args])
    if (program === join(home, '.approval-box/bin/approval-box')) return { stdout: JSON.stringify(product) }
    if (program === AB.relay) {
      const harness = args.find(arg => arg.startsWith('MCP_LAZY_CACHE_DIR=')).split('-').at(-1)
      inputs.push([harness, options.input])
      if (wrap === harness) throw Object.assign(new Error(`Command failed: ${program} ${args.join(' ')}`), { cmd: `${program} ${args.join(' ')}`, code: 1 })
      return { stdout: JSON.stringify(wrapped[harness]) }
    }
    if (program === 'grok' && args[1] === 'list') return { stdout: JSON.stringify([{ ...wrapped.grok, enabled: true, name: 'approval-box', scope: 'user' }]) }
    return { stdout: '' }
  }
  let codex = { ...wrapped.codex, environment_id: 'local', enabled: true, tool_timeout_sec: null }
  const appServer = async (_env, use) => use(async (method, params) => {
    requests.push([method, params])
    if (method === 'config/read') return { config: { mcp_servers: { 'approval-box': codex } } }
    if (method === 'config/batchWrite') codex = { ...codex, ...params.edits[0].value }
  })
  const apply = () => configureHarnessEntries(home, { relay, registry: join(dir, 'registry.json'), run, appServer, report: message => reports.push(message) })
  const read = file => readFile(join(home, file), 'utf8').catch(() => null)
  return { home, calls, requests, reports, inputs, apply, read, wrapped, bytes: () => Promise.all(AB_FILES.map(read)) }
}
const abWrites = calls => calls.filter(call => ['claude', 'grok'].includes(call[0]) && !(call[0] === 'grok' && call[2] === 'list'))

test('Approval Box: a production seat changes only the claude entry (raw to wrapped); hooks, cursor mcp.json, cli-config, codex and grok are not touched', async () => {
  const f = await abSeat()
  const before = await f.bytes()
  const inodes = async () => (await Promise.all(AB_FILES.map(file => stat(join(f.home, file))))).map(info => info.ino)
  const ino = await inodes()
  await f.apply()
  assert.deepEqual(f.reports, [])
  assert.deepEqual(await f.bytes(), before)
  assert.deepEqual(await inodes(), ino)
  assert.deepEqual(f.requests.map(([method]) => method), ['config/read'])
  // the E1 now comes from the published file, so the seats' own binary is never run by the registration pass
  assert.deepEqual(f.calls.filter(call => call[0] === join(f.home, '.approval-box/bin/approval-box')), [])
  // each raw entry goes to the relay on stdin; argv names the relay and the per-client cache dir only
  assert.deepEqual(f.inputs.map(([harness, input]) => [harness, JSON.parse(input)]), ['claude', 'codex', 'cursor', 'grok'].map(harness => [harness, RAW[harness]]))
  assert.deepEqual(f.calls.find(call => call[0] === AB.relay), [AB.relay, 'wrap-entry', '--json', '--relay', AB.relay, '--env', `MCP_LAZY_CACHE_DIR=${f.home}/.cache/mcp-lazy/approval-box-claude`, '--env', 'MCP_LAZY_IDLE_STOP=0'])
  assert.deepEqual(abWrites(f.calls), [
    ['claude', 'mcp', 'remove', 'approval-box', '--scope', 'user'],
    ['claude', 'mcp', 'add-json', 'approval-box', JSON.stringify({ type: 'stdio', command: AB.relay, args: ['/usr/local/bin/node', '/home/bell/.approval-box/runtime/0.1.37/cli.mjs', 'mcp'], env: { MCP_LAZY_CACHE_DIR: `${f.home}/.cache/mcp-lazy/approval-box-claude`, MCP_LAZY_IDLE_STOP: '0' } }), '--scope', 'user'],
  ])
  const applied = JSON.parse(await f.read('.bellteam-cli-registration/applied.json'))
  assert.deepEqual(applied['approval-box'].entries, ['claude:approval-box', 'grok:approval-box', 'cursor:approval-box', 'opencode:approval-box', 'codex:approval-box', 'claude:hooks:PreToolUse', 'claude:hooks:PostToolUse', 'claude:hooks:Stop', 'claude:hooks:SessionStart', 'claude:hooks:SessionEnd', 'cursor:hooks:afterMCPExecution', 'cursor:hooks:postToolUse', 'cursor:permissions'])
})

test('Approval Box: a seat that already holds the wrapped claude entry is not written at all (second pass)', async () => {
  const f = await abSeat({ claude: 'wrapped' })
  await f.apply()
  assert.deepEqual(abWrites(f.calls), [])
  assert.deepEqual(f.requests.map(([method]) => method), ['config/read'])
  assert.deepEqual(f.reports, [])
})

test('Approval Box: an empty seat gets the four entries, the hooks and the Cursor allow items; cli-config.json is created with allow and deny', async () => {
  const f = await abSeat({ cursorConfig: null })
  await f.apply()
  assert.equal(await f.read('.cursor/cli-config.json'), json({ permissions: { allow: ALLOW, deny: [] } }))
  assert.deepEqual(f.reports, [])
})

test('Cursor permissions.allow appends only the missing E1 items in E1 order and keeps every other item, deny and key', async () => {
  const user = ['Shell(ls)', ALLOW[3], 'Read(~/x)', ALLOW[0]]
  const f = await abSeat({ cursorConfig: { version: 1, permissions: { allow: user, deny: ['Shell(rm)'], extra: 1 }, editor: { vimMode: false } } })
  await f.apply()
  assert.equal(await f.read('.cursor/cli-config.json'), json({ version: 1, permissions: { allow: [...user, ...ALLOW.filter(rule => !user.includes(rule))], deny: ['Shell(rm)'], extra: 1 }, editor: { vimMode: false } }))
  const once = await f.read('.cursor/cli-config.json')
  await f.apply()
  assert.equal(await f.read('.cursor/cli-config.json'), once)
})

test('Approval Box: permissions for another harness or key are reported and skipped, the product still applies', async () => {
  const f = await abSeat({ cursorConfig: { permissions: { allow: [], deny: [] } }, e1: { ...AB.e1, permissions: { ...AB.e1.permissions, gemini: { allow: ['x'] }, cursor: { ...AB.e1.permissions.cursor, deny: ['y'] } } } })
  await f.apply()
  assert.deepEqual(f.reports, ['BellTeam 権限 approval-box: permissions.cursor.deny は適用しません', 'BellTeam 権限 approval-box: permissions.gemini は適用しません'])
  assert.deepEqual(JSON.parse(await f.read('.cursor/cli-config.json')).permissions, { allow: ALLOW, deny: [] })
  assert.equal(abWrites(f.calls).length, 2)
})

test('Approval Box: a failed transform is reported without the entry and that entry stays as the seat holds it; the others still apply', async () => {
  const f = await abSeat({ wrap: 'claude', cursorConfig: { permissions: { allow: [], deny: [] } } })
  await f.apply()
  assert.equal(f.reports.length, 1)
  assert.match(f.reports[0], /approval-box: claude の approval-box をmcp-lazyで包めなかった.*\/usr\/local\/bin\/mcp-lazy が終了コード 1 で失敗しました/u)
  assert.doesNotMatch(f.reports[0], /cli\.mjs|wrap-entry/u)
  assert.deepEqual(abWrites(f.calls), [])
  assert.deepEqual(JSON.parse(await f.read('.claude.json')).mcpServers['approval-box'], RAW.claude)
  assert.deepEqual(JSON.parse(await f.read('.cursor/cli-config.json')).permissions.allow, ALLOW)
  assert.ok(!JSON.parse(await f.read('.bellteam-cli-registration/applied.json'))['approval-box'].entries.includes('claude:approval-box'))
})

test('Approval Box: without an executable relay the raw E1 entry is written, no transform runs', async () => {
  const f = await abSeat({ relay: null })
  await f.apply()
  assert.deepEqual(f.calls.filter(call => call[0] === AB.relay), [])
  assert.deepEqual(f.reports, [])
  // claude already holds the raw entry: nothing to write for it; the wrapped cursor entry takes E1's raw command (E1 wins, the seat's extra env stays)
  assert.deepEqual(abWrites(f.calls).map(call => call.slice(0, 3)), [['grok', 'mcp', 'remove'], ['grok', 'mcp', 'add']])
  assert.equal(JSON.parse(await f.read('.cursor/mcp.json')).mcpServers['approval-box'].command, RAW.cursor.command)
})

test('an E2 idleStop reaches the relay as MCP_LAZY_IDLE_STOP; a value that is not a duration makes that product E1 unusable (incident 2026-11-26)', async () => {
  const f = await abSeat()
  await writeFile(join(f.home, '../registry.json'), JSON.stringify([{ ...abItem(join(f.home, '..')), idleStop: '10m' }]))
  await f.apply()
  assert.deepEqual(f.calls.find(call => call[0] === AB.relay), [AB.relay, 'wrap-entry', '--json', '--relay', AB.relay, '--env', `MCP_LAZY_CACHE_DIR=${f.home}/.cache/mcp-lazy/approval-box-claude`, '--env', 'MCP_LAZY_IDLE_STOP=10m'])
  const g = await abSeat()
  await writeFile(join(g.home, '../registry.json'), JSON.stringify([{ ...abItem(join(g.home, '..')), idleStop: 'soon' }]))
  const before = await g.bytes()
  await g.apply()
  assert.match(g.reports[0], /approval-box.*E1を使えない.*idleStop "soon" は時間の書式ではありません/u)
  assert.deepEqual(await g.bytes(), before)
})

test('an E2 wrap value other than mcp-lazy makes that product E1 unusable', async () => {
  const f = await abSeat()
  await writeFile(join(f.home, '../registry.json'), JSON.stringify([{ ...abItem(join(f.home, '..')), wrap: 'other' }]))
  const before = await f.bytes()
  await f.apply()
  assert.match(f.reports[0], /approval-box.*E1を使えない.*wrap "other" は未対応です/u)
  assert.deepEqual(await f.bytes(), before)
})

// bd14 sixth switch: Caveat's E1 (0.21.20, run from shared/tools/caveat/current) and the production seat's codex hooks.json before and after one real pass
// (real Caveat, grok and Codex app-server on a temp copy of the seat) are frozen in the fixture. The three old Caveat hooks sit at post_tool_use:2:0, user_prompt_submit:1:0 and stop:2:0.
const CV = JSON.parse(await readFile(new URL('./fixtures/caveat-switch.json', import.meta.url), 'utf8'))
// The Caveat item lives in the host overlay now (runtime/mcp-inventory.md), not in config/harness-products.json.
const E2_CV = {"product":"caveat","command":["node","/srv/bellteam/shared/tools/caveat/current/node_modules/caveat-cli/dist/caveat.js","harness-entries","--json","--harness","codex","--harness","grok"]}
const snake = event => event.replace(/(?<=.)[A-Z]/gu, letter => `_${letter.toLowerCase()}`).toLowerCase()

async function caveatSeat() {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-caveat-entries-'))
  const home = join(dir, 'home')
  await mkdir(join(home, '.codex'), { recursive: true })
  const text = `${JSON.stringify(CV.codexHooksBefore, null, 2)}\n`
  await writeFile(join(home, '.codex/hooks.json'), text)
  await writeFile(join(dir, 'registry.json'), JSON.stringify([E2_CV]))
  const calls = [], requests = [], reports = []
  let grok = { ...CV.before.grok }
  let codex = { ...CV.before.codex, environment_id: 'local', enabled: true, tool_timeout_sec: null }
  const trusted = new Map()
  const listed = async () => {
    const source = await realpath(join(home, '.codex/hooks.json'))
    const hooks = []
    for (const [event, groups] of Object.entries(JSON.parse(await readFile(source, 'utf8')).hooks ?? {}))
      groups.forEach((group, gi) => group.hooks.forEach((hook, hi) => hooks.push({ key: `${source}:${snake(event)}:${gi}:${hi}`, command: hook.command, sourcePath: source, currentHash: `h:${hook.command}` })))
    return hooks
  }
  for (const hook of await listed()) trusted.set(hook.key, hook.currentHash)
  const run = async (program, args) => {
    calls.push([program, ...args])
    if (program === E2_CV.command[0]) return { stdout: JSON.stringify(CV.e1) }
    if (program === 'grok' && args[1] === 'list') return { stdout: JSON.stringify([{ ...grok, name: 'caveat', scope: 'user' }]) }
    if (program === 'grok' && args[1] === 'add') { const at = args.indexOf('--'); grok = { command: args[at + 1], args: args.slice(at + 2), enabled: true } }
    return { stdout: '' }
  }
  const appServer = async (_env, use) => use(async (method, params) => {
    requests.push([method, params])
    if (method === 'config/read') return { config: { mcp_servers: { caveat: codex }, features: { hooks: true } } }
    if (method === 'hooks/list') return { data: [{ hooks: (await listed()).map(hook => ({ ...hook, enabled: trusted.get(hook.key) === hook.currentHash, trustStatus: trusted.get(hook.key) === hook.currentHash ? 'trusted' : 'untrusted' })) }] }
    if (method === 'config/batchWrite') for (const { keyPath, value } of params.edits) {
      if (keyPath === 'mcp_servers.caveat') codex = { ...codex, ...value }
      else if (keyPath.endsWith('.trusted_hash')) trusted.set(JSON.parse(keyPath.slice('hooks.state.'.length, -'.trusted_hash'.length)), value)
    }
  })
  const apply = () => configureHarnessEntries(home, { overlay: join(dir, 'absent-overlay.json'), registry: join(dir, 'registry.json'), run, appServer, report: message => reports.push(message) })
  const read = file => readFile(join(home, file), 'utf8').catch(() => null)
  return { home, calls, requests, reports, apply, read, text, trusted, grok: () => grok, codex: () => codex }
}

test('Caveat: the host overlay puts the E2 item after rtk and it names the current link with codex and grok only', async () => {
  const commercial = JSON.parse(await readFile(new URL('../config/harness-products.json', import.meta.url), 'utf8'))
  const products = mergeProducts(commercial, [{ ...E2_CV, after: 'rtk' }]).map(item => item.product)
  assert.deepEqual(products.slice(products.indexOf('rtk')), ['rtk', 'caveat', 'approval-box', 'aiterm', 'ratchet'])
  assert.deepEqual(E2_CV.command, ['node', '/srv/bellteam/shared/tools/caveat/current/node_modules/caveat-cli/dist/caveat.js', 'harness-entries', '--json', '--harness', 'codex', '--harness', 'grok'])
})

test('Caveat: the production seat moves the codex/grok MCP to current and replaces the three old hooks in place with the E1 items, trust re-issued for exactly those positions', async () => {
  const f = await caveatSeat()
  await f.apply()
  assert.deepEqual(f.reports, [])
  // hooks.json: same bytes as the real pass; only the three Caveat items differ from before, each at its old group/item index and equal to the E1 item
  const after = await f.read('.codex/hooks.json')
  assert.equal(after, `${JSON.stringify(CV.codexHooksAfter, null, 2)}\n`)
  const hooks = JSON.parse(after).hooks
  const index = { UserPromptSubmit: 1, PostToolUse: 2, Stop: 2 }
  for (const [event, groups] of Object.entries(CV.codexHooksBefore.hooks)) groups.forEach((group, at) => {
    if (index[event] === at) assert.deepEqual(hooks[event][at], CV.e1.hooks.codex[event][0])
    else assert.deepEqual(hooks[event][at], group)
    assert.equal(hooks[event].length, groups.length)
  })
  assert.deepEqual(Object.keys(hooks), Object.keys(CV.codexHooksBefore.hooks))
  // Codex: one MCP write, then a trust write of the three changed positions only (hash and enabled), nothing else
  const writesOf = f.requests.filter(([method]) => method === 'config/batchWrite').map(([, params]) => params.edits)
  const source = await realpath(join(f.home, '.codex/hooks.json'))
  assert.deepEqual(writesOf[0], [{ keyPath: 'mcp_servers.caveat', value: CV.e1.mcpServers.caveat.codex, mergeStrategy: 'upsert' }])
  const keys = Object.keys(CV.trust.newHash).map(position => `${source}:${position}`)
  assert.deepEqual(writesOf.slice(1).flat().map(edit => edit.keyPath).sort(), keys.flatMap(key => [`hooks.state.${JSON.stringify(key)}.enabled`, `hooks.state.${JSON.stringify(key)}.trusted_hash`]).sort())
  assert.deepEqual(f.codex().args, CV.e1.mcpServers.caveat.codex.args)
  // grok: remove then add with the E1 command
  assert.deepEqual(f.calls.filter(call => call[0] === 'grok' && call[2] !== undefined && call[1] === 'mcp' && call[2] !== 'list'), [
    ['grok', 'mcp', 'remove', 'caveat', '--scope', 'user'],
    ['grok', 'mcp', 'add', 'caveat', '--scope', 'user', '--', 'node', ...CV.e1.mcpServers.caveat.grok.args],
  ])
  const applied = JSON.parse(await f.read('.bellteam-cli-registration/applied.json'))
  assert.deepEqual(applied.caveat, { version: '0.21.20', entries: ['grok:caveat', 'codex:caveat', 'codex:settings:features.hooks', 'codex:hooks:UserPromptSubmit', 'codex:hooks:PostToolUse', 'codex:hooks:Stop'] })
})

test('Caveat: a second pass writes nothing (no CLI write, no batchWrite, hooks.json untouched)', async () => {
  const f = await caveatSeat()
  await f.apply()
  const hooks = await f.read('.codex/hooks.json')
  const inode = (await stat(join(f.home, '.codex/hooks.json'))).ino
  const calls = f.calls.length, requests = f.requests.length
  await f.apply()
  assert.deepEqual(f.calls.slice(calls).filter(call => call[0] === 'grok' && call[2] !== 'list' && call[1] === 'mcp'), [])
  assert.deepEqual(f.requests.slice(requests).filter(([method]) => method === 'config/batchWrite'), [])
  assert.equal(await f.read('.codex/hooks.json'), hooks)
  assert.equal((await stat(join(f.home, '.codex/hooks.json'))).ino, inode)
  assert.deepEqual(f.reports, [])
})

// a532b2 stage 5: Aiterm's `hook-entries` prints the same E1 under its own schema name; no other product may use it.
test('Aitermの hook-entries のschemaを受け、他の製品の同じschemaと、未知のschemaは拒否する', async () => {
  const { parseEntries } = await import('../src/harness-entries.mjs')
  const e1 = { ...AT.e1, schema: 'aiterm.hook-entries.v1' }
  assert.deepEqual(parseEntries('aiterm', e1).hooks, parseEntries('aiterm', AT.e1).hooks)
  assert.throws(() => parseEntries('rtk', { ...e1, product: 'rtk' }), /schema is not bellteam\.harness-entries\.v1/u)
  assert.throws(() => parseEntries('aiterm', { ...e1, schema: 'aiterm.hook-entries.v2' }), /schema is not bellteam\.harness-entries\.v1/u)
})
test('E2のaitermは hook-entries を呼ぶ', () => assert.equal(E2_AITERM.command[1], 'hook-entries'))

// a532b2s5f (Z186 lab, Tronie's ruling): a home without a Codex binary is normal (users install their own CLIs). The pass reports the Codex step as skipped, never as a failure; the hook files are still written.
test('Codexが無い家では、codexの手順を「省いた」と報告し、失敗とは報告せず、hookファイルは書く', async () => {
  const f = await aitermSeat(AT.cases.empty.before, { noCodex: true })
  await f.apply()
  assert.deepEqual(f.reports, ['BellTeam hook aiterm: Codex が入っていないため、codex のhookの信頼の設定を省きました'])
  assert.deepEqual(await f.bytes(), oldBytes('empty', f.home))
  assert.ok(JSON.parse(await f.read('.bellteam-cli-registration/applied.json')).aiterm.entries.includes('codex:hooks:Stop'))
})

test('production E2 item for approval-box reads the published seat entry of the module (a parent-side file in a folder the seat uid can read) and wraps it with mcp-lazy', () => {
  assert.deepEqual(E2_AB, { product: 'approval-box', file: '/srv/bellteam/state/approval-box-entries/harness-entries.json', wrap: 'mcp-lazy', optional: true })
})

// Host overlay (runtime/mcp-inventory.md): the same product replaces in place, `after` inserts after that product, otherwise the item is appended; absent or broken = commercial only.
test('mergeProducts: replace in place, insert after, append; absent, non-array and bad items leave the commercial list', () => {
  const commercial = [{ product: 'a' }, { product: 'rtk', file: 'commercial' }, { product: 'z' }]
  const reports = []
  const merged = mergeProducts(commercial, [{ product: 'rtk', file: 'internal' }, { product: 'x', after: 'a' }, { product: 'tail', after: 'missing' }, { nope: true }], message => reports.push(message))
  assert.deepEqual(merged.map(item => item.product), ['a', 'x', 'rtk', 'z', 'tail'])
  assert.equal(merged[2].file, 'internal')
  assert.equal(reports.length, 1)
  assert.deepEqual(mergeProducts(commercial, null), commercial)
  assert.deepEqual(mergeProducts(commercial, undefined), commercial)
  assert.deepEqual(mergeProducts(commercial, { not: 'an array' }, message => reports.push(message)), commercial)
  assert.equal(reports.length, 2)
})

test('config/harness-products.json is commercial only: no shared-tools host file or command, exactly one rtk item, and the rtk E1 hooks the baked binary for every hook harness', async () => {
  const products = JSON.parse(await readFile(new URL('../config/harness-products.json', import.meta.url), 'utf8'))
  for (const item of products) assert.doesNotMatch(JSON.stringify([item.file, item.command]), /\/srv\/bellteam\/shared\/tools\//u, item.product)
  assert.deepEqual(products.filter(item => item.product === 'rtk').length, 1)
  const e1 = JSON.parse(await readFile(new URL('../config/rtk-harness-entries.json', import.meta.url), 'utf8'))
  const parsed = parseEntries('rtk', e1)
  assert.deepEqual(Object.keys(parsed.hooks).sort(), ['antigravity', 'claude', 'codex', 'cursor'])
  const commands = JSON.stringify(e1.hooks).match(/"command":"[^"]+"/gu)
  assert.equal(commands.length, 4)
  assert.ok(commands.every(text => text.startsWith('"command":"/usr/local/bin/rtk hook ')), commands.join())
  assert.deepEqual(parsed.owns, ['/usr/local/bin/rtk hook '])
})
test('optional: a missing file of an optional item is silent; a missing file of a normal item is still reported', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-optional-'))
  const registry = join(dir, 'registry.json')
  await writeFile(registry, JSON.stringify([{ product: 'later', file: join(dir, 'later.json'), optional: true }, { product: 'needed', file: join(dir, 'needed.json') }]))
  const reports = []
  await configureHarnessEntries(join(dir, 'home'), { registry, run: async () => ({ stdout: '[]' }), report: message => reports.push(message) })
  assert.equal(reports.length, 1, reports.join('\n'))
  assert.match(reports[0], /needed/u)
  const products = JSON.parse(await readFile(new URL('../config/harness-products.json', import.meta.url), 'utf8'))
  assert.equal(products.find(item => item.product === 'approval-box').optional, true)
})

test('personal MCPs: upserted into every harness, removed when dropped, a failed removal stays recorded and is retried', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-personal-'))
  const home = join(dir, 'home')
  await writeFile(join(dir, 'registry.json'), '[]')
  const reports = [], codexServers = {}
  let grokDown = false
  const run = async (program, args) => {
    if (program === 'grok' && args[1] === 'list') { if (grokDown) throw new Error('grok down'); return { stdout: '[]' } }
    return { stdout: '' }
  }
  const appServer = async (_env, use) => use(async (method, params) => {
    if (method === 'config/read') return { config: { mcp_servers: codexServers } }
    if (method === 'config/batchWrite') for (const { keyPath, value } of params.edits) {
      const name = keyPath.replace(/^mcp_servers\./u, '')
      if (value === null) delete codexServers[name]; else codexServers[name] = { ...codexServers[name], ...value }
    }
  })
  const apply = personalMcps => configureHarnessEntries(home, { registry: join(dir, 'registry.json'), overlay: join(dir, 'none.json'), run, appServer, personalMcps, report: message => reports.push(message) })
  const record = { id: 'my-tool', name: 'My tool', transport: 'stdio', command: 'my-mcp', args: ['--x'], env: { K: 'v' } }
  const recorded = async () => JSON.parse(await readFile(join(home, '.bellteam-cli-registration/applied.json'), 'utf8'))['personal-mcps']?.entries
  await apply([record])
  assert.deepEqual((await recorded()).sort(), ['antigravity:my-tool', 'claude:my-tool', 'codex:my-tool', 'cursor:my-tool', 'grok:my-tool', 'opencode:my-tool'])
  assert.deepEqual(JSON.parse(await readFile(join(home, '.cursor/mcp.json'), 'utf8')).mcpServers['my-tool'], { command: 'my-mcp', args: ['--x'], env: { K: 'v' } })
  assert.equal(codexServers['my-tool'].command, 'my-mcp')
  grokDown = true
  assert.equal((await apply([])).personalFailures.length, 1)
  assert.deepEqual(JSON.parse(await readFile(join(home, '.cursor/mcp.json'), 'utf8')).mcpServers, {})
  assert.deepEqual(JSON.parse(await readFile(join(home, '.gemini/config/mcp_config.json'), 'utf8')).mcpServers, {})
  assert.deepEqual(codexServers, {})
  assert.deepEqual(await recorded(), ['grok:my-tool'], 'only the failed grok removal stays recorded')
  assert.equal(reports.length, 1)
  assert.match(reports[0], /grok の my-tool を外せませんでした/u)
  grokDown = false
  await apply([])
  assert.deepEqual(await recorded(), [])
})

test('host overlay: a configured overlay file replaces and appends E2 items; a broken one is reported and the commercial list still applies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-overlay-'))
  await writeFile(join(dir, 'registry.json'), JSON.stringify([{ product: 'base', file: join(dir, 'base.json') }]))
  await writeFile(join(dir, 'overlay.json'), JSON.stringify([{ product: 'extra', file: join(dir, 'extra.json') }]))
  const reports = []
  const apply = overlay => configureHarnessEntries(join(dir, 'home'), { registry: join(dir, 'registry.json'), overlay, run: async () => ({ stdout: '' }), report: message => reports.push(message) })
  await apply(join(dir, 'overlay.json'))
  assert.deepEqual(['base', 'extra'].map(name => reports.some(line => line.includes('MCP ' + name))), [true, true])
  reports.length = 0
  await writeFile(join(dir, 'broken.json'), '{nope')
  await apply(join(dir, 'broken.json'))
  assert.ok(reports.some(line => line.includes('host overlayをJSONとして読めない')))
  assert.ok(reports.some(line => line.includes('MCP base')) && !reports.some(line => line.includes('MCP extra')))
  reports.length = 0
  await apply(join(dir, 'absent.json'))
  assert.deepEqual(reports.map(line => /MCP base/u.test(line)), [true])
})

test('OpenCode takes the claude entry of each product and the personal MCPs, and drops a removed personal one', async t => {
  const f = await fixture({ products: { xarticle: e1('xarticle', xarticle), local: e1('local', { claude: { type: 'stdio', command: '/bin/l', args: ['mcp'], env: { K: 'v' } } }) } })
  t.after(() => rm(f.dir, { recursive: true, force: true }))
  const servers = async () => JSON.parse(await readFile(join(f.home, '.config/opencode/opencode.json'), 'utf8')).mcp.servers
  const options = personalMcps => ({ registry: join(f.dir, 'registry.json'), run: async () => ({ stdout: '[]' }), appServer: async () => {}, report: () => {}, personalMcps })
  await configureHarnessEntries(f.home, options([{ id: 'mine', transport: 'http', url: 'https://m.invalid/mcp', headers: { A: 'b' } }]))
  assert.deepEqual(await servers(), {
    xarticle: { type: 'remote', url: 'http://x.invalid/mcp' },
    local: { type: 'local', command: ['/bin/l', 'mcp'], environment: { K: 'v' } },
    mine: { type: 'remote', url: 'https://m.invalid/mcp', headers: { A: 'b' } },
  })
  await configureHarnessEntries(f.home, options([]))
  assert.deepEqual(Object.keys(await servers()).sort(), ['local', 'xarticle'])
})
