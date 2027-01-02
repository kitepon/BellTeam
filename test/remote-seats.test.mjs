import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteSeats, gitIdentityEnv, pieces, remoteSeatNotStarted, workspaceRootFor } from '../src/remote-seats.mjs'
import { remoteHooks } from '../integrations/ratchet/bin/bellteam-ratchet-remote.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'
import { BOT_GIT_IDENTITY } from '../src/bot-environment.mjs'
import { AitermClient } from '../src/aiterm-client.mjs'

// SEC-111: a terminal seat gets the same noreply commit identity as a container seat, by name through the private env.
const GIT_NAMES = [...(BOT_GIT_IDENTITY ? ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'] : []), 'CLAUDE_CODE_DISABLE_AUTO_MEMORY']
const GIT_VALUES = { ...(BOT_GIT_IDENTITY ? { GIT_AUTHOR_NAME: BOT_GIT_IDENTITY.name, GIT_AUTHOR_EMAIL: BOT_GIT_IDENTITY.email,
  GIT_COMMITTER_NAME: BOT_GIT_IDENTITY.name, GIT_COMMITTER_EMAIL: BOT_GIT_IDENTITY.email } : {}), CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }

test('an installation without a commit identity forces no git author on a terminal seat', () => {
  assert.deepEqual(gitIdentityEnv(null), { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' })
})

const bot = { id: 'bot-aaaa1111', terminalId: 'mac-1', projectRoot: '/Users/quo/work/app', fastMode: false }
const code = value => Object.assign(new Error(value), { code: value })
const terminal = { ref: 'owner-macbook', target: { host: 'mac', user: 'quo', port: 22 }, trustRevision: 't1', credentialRevision: 'c1' }

function fixture({ targetErrors = [], accountOwner = 'owner', onTarget = () => {}, os, mcpServers } = {}) {
  const log = [], watchers = new Set(), queued = []
  const terminals = {
    connection: { async target(request) {
      log.push({ op: 'target', request })
      onTarget(request)
      const failure = targetErrors.shift()
      if (failure) throw Object.assign(code(failure), { effect: 'not_started' })
      return { terminal, cwd: request.projectRoot, accountOwner, ...(os ? { os } : {}), ...(mcpServers ? { mcpServers: mcpServers() } : {}) }
    } },
    watch(listener) { watchers.add(listener); return () => watchers.delete(listener) },
  }
  const ingress = { seatCredential: {
    async issue(request) { log.push({ op: 'issue', request }); return { url: 'http://127.0.0.1:4183/api/seat-mcp', credentialRef: { opaque: true } } },
    async revoke(request) { log.push({ op: 'revoke', request }) },
    async reveal(ref) { log.push({ op: 'reveal', ref }); return 'secret-token' },
  } }
  const launchContext = async (botId, request) => { log.push({ op: 'context', botId, request }); return { text: 'RULES', revision: 'r1' } }
  const records = {}
  const seats = new RemoteSeats({ terminals, ingress, launchContext, emitQueue: item => queued.push(item.bot.id), recorded: async name => records[name] ?? null, throughlineBinary: async () => '/server/bin/throughline' })
  return { seats, log, queued, records, emit: event => { for (const listener of watchers) listener(event) } }
}

const launchArgs = { harness: 'claude-code', cwd: '/srv/bellteam/bots/bot-aaaa1111', session_name: 'bot-aaaa1111-2nd-x1', model: 'opus' }

test('prepare passes BELLTEAM_ROOT = the terminal workspace root on Mac, Linux and Windows, and nothing without a workspace', async () => {
  for (const [root, sep] of [['/Users/quo/BellTeam', '/'], ['/home/quo/BellTeam', '/'], [String.raw`C:\Users\quo\BellTeam`, '\\']]) {
    const { seats } = fixture()
    seats.terminals.connection.workspace = async () => ({ reason: null, workspaceRevision: '1'.repeat(16), botDir: { path: `${root}${sep}bots${sep}${bot.id}`, shared: `${root}${sep}shared`, ready: true } })
    const prepared = await seats.prepare(bot, launchArgs, { harness: 'claude-code' })
    assert.ok(prepared.privateEnv.names.includes('BELLTEAM_ROOT'))
    assert.equal((await prepared.privateEnv.resolve()).BELLTEAM_ROOT, root)
  }
  const none = await fixture().seats.prepare(bot, launchArgs, { harness: 'claude-code' })
  assert.equal(none.privateEnv.names.includes('BELLTEAM_ROOT'), false)
  assert.equal(workspaceRootFor(undefined, String.raw`C:\Users\quo\BellTeam\bots\bot-x`), String.raw`C:\Users\quo\BellTeam`)
  assert.equal(workspaceRootFor(undefined, '/Users/quo/work/app'), null)
})

test('prepare: the same agent_launch args plus terminal target, folder, context and MCP names; 2nd login only on the Owner terminal', async () => {
  const { seats, log } = fixture()
  const prepared = await seats.prepare(bot, launchArgs, { shortTermMemory: 'prev', context: { membersLease: 'L' }, slot: '2nd', harness: 'claude-code' })
  assert.deepEqual(prepared.args.terminal, terminal)
  assert.equal(prepared.args.cwd, bot.projectRoot)
  assert.equal(prepared.args.session_name, launchArgs.session_name)
  assert.equal(prepared.args.append_system_prompt, 'RULES')
  assert.equal(prepared.args.mcp_config.mcpServers.bellteam.headers.Authorization, 'Bearer ${BELLTEAM_MCP_TOKEN}')
  assert.equal(JSON.stringify(prepared.args).includes('secret-token'), false)
  assert.equal(prepared.claudeLogin, '2nd')
  assert.deepEqual(prepared.privateEnv.names, ['BELLTEAM_MCP_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', ...GIT_NAMES])
  assert.equal(log.some(entry => entry.op === 'reveal'), false, 'the value is read only inside the launch call')
  assert.deepEqual(await prepared.privateEnv.resolve(), { BELLTEAM_MCP_TOKEN: 'secret-token', ...GIT_VALUES })
  assert.deepEqual(log.find(entry => entry.op === 'context').request, { sessionName: launchArgs.session_name, shortTermMemory: 'prev' })

  const other = fixture({ accountOwner: 'user-b' })
  const theirs = await other.seats.prepare(bot, launchArgs, { slot: '2nd', harness: 'claude-code' })
  assert.equal(theirs.claudeLogin, null)
  assert.deepEqual(theirs.privateEnv.names, ['BELLTEAM_MCP_TOKEN', ...GIT_NAMES])
})

test('prepare registers the custom-rule hook of every harness family (F24), merged with the shared Claude hook; a failed write never stops the launch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ratchet-e1-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const e1 = join(dir, 'harness-entries.json')
  await writeFile(e1, JSON.stringify({ hooks: { claude: { PreToolUse: [{ matcher: 'Bash|Edit|Write|MultiEdit', hooks: [{ type: 'command', command: 'node /srv/bellteam/shared/tools/ratchet/current/bin/bellteam-ratchet.mjs hook claude' }] }] } } }))
  const written = []
  const run = async (args, { reason = null, ratchetEntries = e1 } = {}) => {
    const { seats } = fixture()
    seats.ratchetEntries = ratchetEntries
    seats.terminals.connection.workspace = async () => ({ reason: null, workspaceRevision: '1'.repeat(16), botDir: { path: String.raw`C:\Users\quo\BellTeam\bots\bot-aaaa1111`, shared: String.raw`C:\Users\quo\BellTeam\shared`, ready: true } })
    seats.terminals.connection.writeClaudeHooks = async request => { written.push(request); return { reason } }
    seats.terminals.connection.writeHarnessHooks = async request => { written.push(request); return { reason } }
    return seats.prepare(bot, args, { harness: args.harness })
  }
  await run(launchArgs)
  const [shared, custom] = written[0].hooks.PreToolUse
  assert.equal(written[0].terminalId, bot.terminalId)
  assert.equal(shared.hooks[0].command, 'node "C:/Users/quo/BellTeam/shared/tools/ratchet-hook/bin/bellteam-ratchet.mjs" hook claude')
  assert.deepEqual(custom, remoteHooks('claude').PreToolUse[0])
  await run(launchArgs, { ratchetEntries: join(dir, 'missing.json') })
  assert.deepEqual(written[1].hooks, remoteHooks('claude'), 'a public install still gets the custom rules')
  for (const harness of ['codex-cli', 'cursor-machine', 'grok-machine', 'antigravity-machine']) {
    written.length = 0
    await run({ ...launchArgs, harness })
    const family = harness.split('-')[0]
    assert.deepEqual(written, [{ terminalId: bot.terminalId, botId: bot.id, harness: family, hooks: remoteHooks(family) }])
  }
  const prepared = await run(launchArgs, { reason: 'TERMINAL_UNAVAILABLE' })
  assert.ok(prepared.args.terminal, 'the launch inputs are still prepared')
})

test('OpenCode on a terminal: Claude-format groups go through the plugin writer with the plugin files and every launch MCP server name', async () => {
  const written = [], files = { 'package.json': '{}', 'server.js': '//' }
  const run = async pluginFiles => {
    const { seats } = fixture({ mcpServers: () => ({ kitetab: { command: 'node' } }) })
    seats.pluginFiles = pluginFiles
    seats.ratchetEntries = join(tmpdir(), 'no-such-e1.json')
    seats.terminals.connection.writeClaudeHooks = async () => assert.fail('never the Claude writer')
    seats.terminals.connection.writeHarnessHooks = async request => { written.push(request); return { reason: null } }
    return seats.prepare(bot, { ...launchArgs, harness: 'opencode-machine' }, { harness: 'opencode-machine' })
  }
  const prepared = await run(async () => files)
  assert.deepEqual(written, [{ terminalId: bot.terminalId, botId: bot.id, harness: 'opencode', hooks: remoteHooks('claude'), plugin: files, servers: Object.keys(prepared.args.mcp_config.mcpServers) }])
  assert.deepEqual(written[0].servers, ['kitetab', 'bellteam', 'call-bridge'])
  assert.ok((await run(null)).args.terminal, 'without the runtime port nothing is written and the launch goes on')
  assert.equal(written.length, 1)
})

test('BELLTEAM_RATCHET_URL carries the terminal-side forward port on both routes, never the container port (F24)', async () => {
  const run = async (answer, { remote } = {}) => {
    const { seats } = fixture()
    const calls = []
    seats.routes.client = { async call(name, args) { calls.push([name, args]); return answer(args) } }
    if (remote) {
      const target = seats.terminals.connection.target
      seats.terminals.connection.target = async request => ({ ...await target(request), remote: { host: 'mac' }, forward: { id: 'mac-fwd' } })
    }
    const prepared = await seats.prepare(bot, launchArgs, { harness: 'claude-code' })
    return { calls, env: await prepared.privateEnv.resolve(), names: prepared.privateEnv.names }
  }
  const terminalRoute = await run(() => ({ structuredContent: { port: 51000 } }))
  assert.deepEqual(terminalRoute.calls, [['ensure_forward', { id: terminal.ref, to: { host: '127.0.0.1', port: 4183 } }]])
  assert.equal(terminalRoute.env.BELLTEAM_RATCHET_URL, 'http://127.0.0.1:51000/api/seat-mcp/ratchet')
  assert.ok(terminalRoute.names.includes('BELLTEAM_RATCHET_URL'))
  const remoteRoute = await run(() => ({ structuredContent: { port: 52000 } }), { remote: true })
  assert.equal(remoteRoute.calls.length, 1)
  assert.equal(remoteRoute.env.BELLTEAM_RATCHET_URL, 'http://127.0.0.1:52000/api/seat-mcp/ratchet')
  const none = await run(() => { throw code('FORWARD_NOT_READY') })
  assert.equal('BELLTEAM_RATCHET_URL' in none.env, false)
  assert.equal(none.names.includes('BELLTEAM_RATCHET_URL'), false)
})

test('remote Codex launch recomposes oversize context within the byte budget without changing the rules', async () => {
  const heading = '# Remote seat\n# Rules\n'
  const suffix = '\n# Member rules'
  const prefix = heading + 'r'.repeat(64 * 1024 - heading.length - suffix.length - 10)
  const memory = '過去の作業'.repeat(20)
  for (const harness of ['codex-cli', 'codex-machine']) {
    const { seats, log } = fixture()
    const memories = []
    seats.launchContext = async (botId, { shortTermMemory }) => {
      assert.equal(botId, bot.id)
      memories.push(shortTermMemory)
      return { text: prefix + shortTermMemory + suffix }
    }
    const prepared = await seats.prepare(bot, { ...launchArgs, harness }, { shortTermMemory: memory, harness })
    const text = prepared.args.append_system_prompt
    assert.equal(text, prefix + memories.at(-1) + suffix)
    assert.ok(text.startsWith('# Remote seat\n# Rules\n'))
    assert.ok(text.endsWith(suffix))
    assert.ok(Buffer.byteLength(text) <= 64 * 1024)
    assert.ok(memories.at(-1).length > 0 && memory.startsWith(memories.at(-1)))
    assert.deepEqual(memories.slice(0, 2), [memory, ''])
    assert.equal(memories.length, 3)
    assert.equal(log.filter(entry => entry.op === 'issue').length, 1)
  }
})

test('remote Codex always rewrites the static layers through members and sends only note + memory; other harnesses send the full text', async () => {
  const staticText = 'S'.repeat(100)
  const fakeContext = (calls, fail) => async (_botId, { shortTermMemory, writeStatic }) => {
    calls.push(writeStatic === true)
    if (writeStatic && fail) throw Object.assign(new Error('TERMINALS_UNAVAILABLE'), { code: 'TERMINALS_UNAVAILABLE' })
    const dynamicText = 'NOTE' + (shortTermMemory ?? '')
    return writeStatic ? { text: dynamicText, staticWritten: true, revision: 'r1' } : { text: staticText + dynamicText, staticText, dynamicText, revision: 'r1' }
  }
  for (const harness of ['codex-cli', 'codex-machine']) for (const memory of ['', '過去の作業']) {
    const { seats, log } = fixture()
    const calls = []
    seats.launchContext = fakeContext(calls)
    const prepared = await seats.prepare(bot, { ...launchArgs, harness }, { shortTermMemory: memory, harness })
    assert.equal(prepared.args.append_system_prompt, 'NOTE' + memory)
    assert.deepEqual(calls, [false, true])
    assert.equal(log.filter(entry => entry.op === 'issue').length, 1)
  }
  const claude = fixture()
  const claudeCalls = []
  claude.seats.launchContext = fakeContext(claudeCalls)
  assert.equal((await claude.seats.prepare(bot, launchArgs, { slot: '1st' })).args.append_system_prompt, staticText + 'NOTE')
  assert.deepEqual(claudeCalls, [false])
  const { seats, log } = fixture()
  seats.launchContext = fakeContext([], true)
  await assert.rejects(seats.prepare(bot, { ...launchArgs, harness: 'codex-cli' }, { harness: 'codex-cli' }), error => error.effect === 'not_started')
  assert.equal(log.some(entry => entry.op === 'issue'), false)
})

test('remote Codex fork in another cwd keeps the full text and never asks members to write static layers', async () => {
  const { seats } = fixture()
  const calls = []
  seats.launchContext = async (_botId, request) => {
    calls.push(request)
    return { text: 'STATICNOTE', staticText: 'STATIC', dynamicText: 'NOTE', revision: 'r1' }
  }
  seats.seatOf = async () => ({ botId: bot.id, terminalId: bot.terminalId, projectRoot: '/Users/quo/other' })
  const prepared = await seats.prepare(bot, { ...launchArgs, harness: 'codex-cli', fork_from: { session_id: 'parent' } }, { harness: 'codex-cli', kind: 'fork' })
  assert.equal(prepared.args.append_system_prompt, 'STATICNOTE')
  assert.deepEqual(calls.map(c => c.writeStatic), [undefined])
  assert.equal(calls[0].forkCwd, '/Users/quo/other')
})

test('remote Codex forwards isolated codexHome as CODEX_HOME in privateEnv and rejects codexHome drift on reloadKey', async () => {
  const codexHome = '/Users/quo/BellTeam/codex-home'
  let returnedCodexHome = codexHome
  const { seats } = fixture()
  const baseTarget = seats.terminals.connection.target
  seats.terminals.connection.target = async request => ({ ...(await baseTarget(request)), codexHome: returnedCodexHome })
  const prepared = await seats.prepare(bot, { ...launchArgs, harness: 'codex-cli' }, { harness: 'codex-cli' })
  assert.ok(prepared.privateEnv.names.includes('CODEX_HOME'))
  assert.equal((await prepared.privateEnv.resolve()).CODEX_HOME, codexHome)
  assert.deepEqual(await prepared.reloadKey(), terminal)
  returnedCodexHome = '/Users/quo/Other/codex-home'
  await assert.rejects(prepared.reloadKey(), { code: 'TERMINAL_TARGET_CHANGED', effect: 'not_started' })
})

test('remote Codex without codexHome (preparation fell back to the host CODEX_HOME) launches with no CODEX_HOME and survives the fallback flipping on reloadKey', async () => {
  const codexHome = '/Users/quo/BellTeam/codex-home'
  let returned
  const { seats } = fixture()
  const baseTarget = seats.terminals.connection.target
  seats.terminals.connection.target = async request => ({ ...(await baseTarget(request)), ...(returned ? { codexHome: returned } : {}) })
  const prepared = await seats.prepare(bot, { ...launchArgs, harness: 'codex-cli' }, { harness: 'codex-cli' })
  assert.ok(!prepared.privateEnv.names.includes('CODEX_HOME'))
  assert.equal((await prepared.privateEnv.resolve()).CODEX_HOME, undefined)
  returned = codexHome // the next preparation succeeded: not a changed target
  assert.deepEqual(await prepared.reloadKey(), terminal)
  returned = undefined
  assert.deepEqual(await prepared.reloadKey(), terminal)
})

test('asleep terminal: not started without a credential, then the availability event drains the same Bot', async () => {
  const { seats, log, queued, emit } = fixture({ targetErrors: ['TERMINAL_UNAVAILABLE'] })
  await assert.rejects(seats.prepare(bot, launchArgs, { slot: '1st' }), error => error.effect === 'not_started')
  assert.equal(log.some(entry => entry.op === 'issue'), false)
  emit({ terminalId: 'mac-1', reachable: false })
  assert.deepEqual(queued, [])
  emit({ terminalId: 'mac-1', reachable: true })
  assert.deepEqual(queued, ['bot-aaaa1111'])
})

test('an unlisted pre-launch refusal gets the proof and drains on the availability event (BugHub 3beb1932 r15)', async () => {
  const { seats, queued, emit } = fixture({ targetErrors: ['AITERM_FAILED'] })
  const error = await seats.prepare(bot, launchArgs, { slot: '1st' }).catch(value => value)
  assert.equal(remoteSeatNotStarted(bot, 'd-1', error).code, 'AITERM_FAILED')
  assert.equal(remoteSeatNotStarted(bot, 'd-1', Object.assign(code('AITERM_FAILED'), { effect: 'not_started' })), null, 'not marked by prepare')
  emit({ terminalId: 'mac-1', reachable: true })
  assert.deepEqual(queued, ['bot-aaaa1111'])
})

test('call count: the routed client names the asker although it awaits the route before it calls', async () => {
  const { seats } = fixture()
  const noted = []
  const base = new AitermClient({ callCounts: { note: (...seen) => noted.push(seen) } })
  base.client = { async callTool() { return { structuredContent: { sessions: [] } } } }
  const client = seats.route(base)
  // The asker does not await, as localSessions' snapshot: after the wrapper's await only the stack it took is left.
  await Promise.resolve().then(() => client.call('pty_list'))
  await client.call('pty_observe', { session_id: 'bot-local' }, { callStack: 'Error\n    at members (file:///app/src/members/profiles-http.mjs:58:9)' })
  assert.deepEqual(noted.map(([name, , site]) => [name, site.replace(/:\d+$/u, '')]), [['pty_list', 'remote-seats.test.mjs'], ['pty_observe', 'profiles-http.mjs']])
})

test('credential release: a successful pty_close of a remote seat revokes it, also after a body restart; other names stay', async () => {
  const { seats, log, records } = fixture()
  seats.launched(bot, { session_id: launchArgs.session_name, launch_id: 'a'.repeat(32) })
  seats.launched(bot, { session_id: 'bot-aaaa1111-1st-x2', launch_id: 'b'.repeat(32) })
  records['bot-aaaa1111-1st-x9'] = { target: 'mac-1\n/Users/quo/work/app', botId: bot.id, launchId: 'c'.repeat(32) }
  const client = seats.route({ call: async () => ({}) })
  await client.call('pty_close', { session_id: launchArgs.session_name })
  await client.call('pty_close', { session_id: 'bot-local' })
  await client.call('pty_close', { session_id: 'bot-aaaa1111-1st-x9' })
  assert.deepEqual(log.filter(entry => entry.op === 'revoke').map(entry => entry.request.sessionName), [launchArgs.session_name, 'bot-aaaa1111-1st-x9'])
  assert.deepEqual([...seats.seats.keys()], ['bot-aaaa1111-1st-x2'])
})

test('C7: a completed remote turn hands the completed prefix to Throughline; only its ACK cursor stays', async () => {
  const { seats } = fixture()
  const commands = [], reads = []
  let served = 0
  seats.seatCommand = async process => {
    if (process.executable === 'aiterm-transcript-read') {
      reads.push(process.args)
      return served++ < 2 ? { schema: 'aiterm.transcript-read.v1', entries: ['{"a":1}\n', '{"b":2}\n'], cursor: { claudeSessionId: 'c1', offset: 12 } } : { entries: [] }
    }
    const [, script, binary, args, ...parts] = process.args
    assert.ok(script.includes('spawn(bin,'))
    assert.equal(binary, '/server/bin/throughline') // the server's own binary, not a PATH lookup
    const input = parts.join('')
    commands.push({ args: JSON.parse(args), input: input ? JSON.parse(input) : null })
    if (commands.length === 1) return { status: 'error', code: 'E_REMOTE_GAP', expectedCursor: { claudeSessionId: 'c1', offset: 0 } }
    return { schema: 'throughline.remote_ingest.v1', status: 'ready', ackedCursor: { claudeSessionId: 'c1', offset: 12 } }
  }
  seats.launched(bot, { session_id: launchArgs.session_name, launch_id: 'a'.repeat(32) })
  const seat = seats.seats.get(launchArgs.session_name)
  const local = async () => ({ outcome: 'done' })
  assert.deepEqual(await seats.waitProcess(local)({ args: ['/x/aiterm-wait.js', '--session', seat.sessionName] }), { outcome: 'done' })
  await new Promise(resolve => setImmediate(resolve))
  while (seat.forwarding) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(commands[0].args, ['remote-ingest', '--json'])
  assert.equal(commands[0].input.launchId, 'a'.repeat(32))
  assert.deepEqual(reads[0], ['--session', seat.sessionName, '--max-bytes', '1048576'])
  assert.deepEqual(seat.cursor, { claudeSessionId: 'c1', offset: 0 }) // the gap stops this pass at Throughline's expected cursor
  await seats.forward(seat)
  assert.deepEqual(reads[1], ['--session', seat.sessionName, '--cursor-session', 'c1', '--offset', '0', '--max-bytes', '1048576'])
  assert.deepEqual(seat.cursor, { claudeSessionId: 'c1', offset: 12 })
  assert.deepEqual(await seats.waitProcess(local)({ args: ['--session', 'bot-local'] }), { outcome: 'done' })
  // a532b2s2f: a remote seat's wait is ssh with ONE command string; the session comes from the receipt, not from the arguments.
  const before = reads.length
  const sshWait = { executable: 'ssh', args: ['-T', 'kite@192.168.1.12', "/bin/sh -c 'exec \"$p\" --session " + seat.sessionName + " --timeout 600'"] }
  assert.deepEqual(await seats.waitProcess(local)(sshWait, null, { session: seat.sessionName }), { outcome: 'done' })
  while (seat.forwarding) await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(reads.length > before, 'the ssh-shaped wait hands the transcript over')
  const afterWith = reads.length
  await seats.waitProcess(local)(sshWait)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads.length, afterWith, 'without the session the ssh wait names no seat')
  seats.seatCommand = async () => { throw new Error('missing') }
  assert.equal(await seats.handoffContext(bot.id), '')
})

test('C7: completed turns of a non-Claude terminal seat reach remote-ingest as turns; more:false ends the pass', async () => {
  const { seats } = fixture()
  const reads = [], inputs = []
  const turns = [{ turnNumber: 3, user: 'u', assistant: 'a' }], cursor = { conversationId: 'ses_1', offset: 3 }
  seats.seatCommand = async process => {
    if (process.executable === 'aiterm-transcript-read') { reads.push(process.args); return { schema: 'aiterm.transcript-turns.v1', turns: reads.length === 1 ? turns : [], cursor, more: false } }
    inputs.push(JSON.parse(process.args.slice(4).join('')))
    return { status: 'ready', ackedCursor: cursor }
  }
  seats.launched(bot, { session_id: launchArgs.session_name, launch_id: 'a'.repeat(32) })
  const seat = seats.seats.get(launchArgs.session_name)
  await seats.forward(seat)
  assert.equal(reads.length, 1)
  assert.deepEqual(inputs, [{ botId: bot.id, sessionName: seat.sessionName, launchId: 'a'.repeat(32), conversationId: 'ses_1', turns, cursor }])
  await seats.forward(seat)
  assert.deepEqual(reads[1], ['--session', seat.sessionName, '--cursor-session', 'ses_1', '--offset', '3', '--max-bytes', '1048576'])
  assert.equal(inputs.length, 1, 'an empty page stores nothing')
  seat.cursor = { conversationId: '', offset: 3 }
  await seats.forward(seat)
  assert.deepEqual(reads[2], ['--session', seat.sessionName, '--max-bytes', '1048576'])
})

test('argv pieces: at most 96 KiB UTF-8 bytes each, never inside a code point, joined exactly', () => {
  const text = JSON.stringify({ entries: ['日本語の記録'.repeat(30000), 'a😀'.repeat(40000), 'é'.repeat(70000)] })
  const parts = pieces(text)
  assert.ok(parts.length > 3)
  for (const part of parts) {
    assert.ok(Buffer.byteLength(part) <= 96 * 1024)
    assert.equal(Buffer.from(part, 'utf8').toString('utf8'), part) // no lone surrogate
  }
  assert.equal(parts.join(''), text)
  assert.deepEqual(pieces(''), [])
})

async function transportFixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'remote-seat-'))
  const calls = []
  const client = { call: async (name, args, callOptions) => { calls.push({ name, args, options: callOptions })
    return { content: [], structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name ?? args.session_id, launch_id: 'd'.repeat(32), startup: { status: 'ready' } } } } }
  const membersAdmission = { assertLease() {}, withLease: fn => fn('L'), capture() {}, assertOpen() {} }
  const remote = fixture(options)
  const transport = new AitermTransport({ client, membersAdmission, remoteSeats: remote.seats, runtimeLaunchesPath: join(root, 'launches.json') })
  transport.captureLaunchRuntime = async () => ({ generation: 'g1' })
  const member = { ...bot, harness: 'claude', project: join(root, 'bot'), session: 'bot-aaaa1111' }
  return { root, calls, transport, member, remote }
}

test('a remote Codex input-budget refusal retries once without the handoff and preserves the launch binding', async t => {
  const message = 'aiterm: AGENT_LAUNCH_NOT_STARTED: append_system_prompt must be non-empty and at most 64 KiB for codex-cli (it travels in argv)'
  for (const result of ['accepted', 'refused twice', 'unreturned']) {
    const { root, calls, transport, member, remote } = await transportFixture()
    t.after(() => rm(root, { recursive: true, force: true }))
    transport.remoteSeats.handoffContext = async () => 'optional handoff'
    remote.seats.launchContext = async (_botId, { shortTermMemory }) => ({ text: ['RULES', shortTermMemory].filter(Boolean).join('\n') })
    const frames = []
    transport.sessionState.writeLog = line => frames.push(JSON.parse(line.slice('BellTeam session result: '.length)))
    transport.client.call = async (name, args, options) => {
      calls.push({ name, args, options })
      const attempts = calls.filter(call => call.name === 'agent_launch')
      if (attempts.length === 1 || result === 'refused twice') throw Object.assign(Error(message), {
        aitermResponseReturned: result !== 'unreturned',
      })
      return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, startup: { status: 'ready' } } }
    }
    const wake = transport.wakeNow({ ...member, harness: 'codex' }, { membersLease: 'L' })
    if (result === 'accepted') assert.equal(await wake, member.id)
    else await assert.rejects(wake, /AGENT_LAUNCH_NOT_STARTED/u)
    const launches = calls.filter(call => call.name === 'agent_launch')
    assert.equal(launches.length, result === 'unreturned' ? 1 : 2)
    assert.equal(launches[0].args.append_system_prompt, 'RULES\noptional handoff')
    if (launches.length === 2) {
      assert.deepEqual(launches[1].args, { ...launches[0].args, append_system_prompt: 'RULES' })
      assert.equal(launches[1].options.privateEnv, launches[0].options.privateEnv)
    }
    assert.equal(remote.log.filter(entry => entry.op === 'issue').length, 1)
    assert.deepEqual(frames.map(frame => [frame.harness, frame.callerContextBytes]),
      launches.map(({ args }) => [args.harness, Buffer.byteLength(args.append_system_prompt)]))
    assert.doesNotMatch(JSON.stringify(frames), /optional handoff|RULES/u)
  }
})

test('delivery wake reconnects only to the proven managed remote seat after SESSION_EXISTS', async t => {
  for (const outcome of ['managed', 'unmanaged', 'different launch', 'observation unavailable', 'input uncertain']) {
    await t.test(outcome, async t => {
      const { root, calls, transport, member, remote } = await transportFixture()
      t.after(() => rm(root, { recursive: true, force: true }))
      const target = { ssh: { host: 'mac', user: 'quo' } }
      const priorTarget = { ssh: { host: 'mac-verified', user: 'quo' } }
      const unrelatedSession = 'bot-bbbb2222'
      const prior = { remote: priorTarget, forward: { id: 'mac-1' } }
      remote.seats.routes.add(unrelatedSession, member.terminalId, prior)
      if (outcome === 'different launch') remote.seats.routes.add(member.session, member.terminalId, prior)
      const priorSessionTarget = outcome === 'different launch' ? priorTarget : undefined
      const launchId = '7'.repeat(32)
      const capturedAt = '2026-12-09T16:00:00.000Z'
      const saved = { generation: 'g0', capturedAt, botId: member.id, harness: 'claude-code',
        target: `${member.terminalId}\n${member.projectRoot}`, launchId: outcome === 'different launch' ? '8'.repeat(32) : null }
      await writeFile(join(root, 'launches.json'), JSON.stringify({
        schema: 'bellteam.runtime-launches.v1', launches: { [member.session]: saved },
      }))
      remote.seats.terminals.connection.target = async request => ({
        terminal, cwd: request.projectRoot, accountOwner: 'owner', remote: target, forward: { id: 'mac-1' },
      })
      const base = { call: async (name, args, options) => {
        calls.push({ name, args })
        options?.admissionCheck?.()
        if (name === 'pty_send' && args.remote !== target)
          throw Object.assign(code('AGENT_SESSION_REQUIRED'), { effect: 'not_started', aitermResponseReturned: true })
        if (name === 'pty_observe' && args.remote === target && outcome === 'observation unavailable') throw code('UNREACHABLE')
        if (name === 'pty_observe') return { structuredContent: {
          schema: 'aiterm.pty-observe-result.v1', session_id: args.session_id, exists: args.remote === target,
          launch_id: args.remote === target && outcome !== 'unmanaged' ? launchId : null,
          state: args.remote === target ? 'idle' : 'missing', pane_alive: args.remote === target,
          harness: outcome === 'unmanaged' ? null : 'claude-machine',
        } }
        if (name === 'ensure_forward') return { structuredContent: { port: 4183 } }
        if (name === 'agent_launch') {
          assert.equal(args.remote, target)
          assert.equal((await remote.seats.routes.withRoute({ session_id: member.session })).remote, priorSessionTarget)
          assert.equal((await remote.seats.routes.withRoute({ session_id: unrelatedSession })).remote, priorTarget)
          throw Object.assign(new Error('aiterm: SESSION_EXISTS: session is already present'), { aitermResponseReturned: true })
        }
        assert.equal(name, 'pty_send')
        return { structuredContent: { mode: 'agent_dispatch', event_cursor: 1, wait_process: {} } }
      } }
      transport.client = remote.seats.route(base)
      const job = {
        bot: member, controller: new AbortController(), native: { client: transport.client },
        inputMayHaveStarted: outcome === 'input uncertain',
      }
      const sent = transport.dispatch(member, 'pending message', [], { executionJob: job })
      if (outcome === 'managed') {
        assert.equal((await sent).session, member.session)
        assert.deepEqual((await transport.readRuntimeLaunches())[member.session], {
          ...saved, route: 'remote', launchId, machine: true,
        })
      } else await assert.rejects(sent, /SESSION_EXISTS/u)
      assert.equal(calls.filter(call => call.name === 'agent_launch').length, 1)
      assert.deepEqual(calls.filter(call => call.name === 'pty_send').map(call => call.args.remote),
        outcome === 'managed' ? [priorSessionTarget, target] : [priorSessionTarget])
      assert.deepEqual(calls.filter(call => call.name === 'pty_observe' && call.args.remote === target).map(call => call.args.remote),
        outcome === 'input uncertain' ? [] : [target])
      assert.equal(calls.some(call => call.name === 'pty_close'), false)
      assert.deepEqual(remote.log.filter(entry => entry.op === 'revoke').map(entry => entry.request.ref), [{ opaque: true }])
      if (outcome !== 'managed') {
        await transport.client.call('pty_observe', { session_id: member.session })
        await transport.client.call('pty_observe', { session_id: unrelatedSession })
        assert.deepEqual(calls.slice(-2).map(call => call.args.remote), [priorSessionTarget, priorTarget])
      }
    })
  }
})

test('a443: a terminal launch that timed out keeps the seat credential (Aiterm may have started the seat) and rejects as not started', async () => {
  const { root, calls, transport, member, remote } = await transportFixture()
  try {
    transport.client.call = async (name, args, callOptions) => {
      calls.push({ name, args, options: callOptions })
      if (name === 'agent_launch') throw Object.assign(new Error('MCP error -32001: Request timed out'), { code: -32001, mcp_request: { phase: 'call', tool: 'agent_launch', outcome: 'unknown' } })
      return { content: [], structuredContent: {} }
    }
    await assert.rejects(transport.wakeNow(member, { membersLease: 'L', admissionCheck: () => {} }), { code: 'TERMINAL_UNRESPONSIVE', effect: 'not_started' })
    assert.ok(calls.some(call => call.name === 'agent_launch'))
    assert.equal(remote.log.some(entry => entry.op === 'revoke'), false, 'the credential of a launch that may be running is kept')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('one launch path: the same agent_launch with terminal + cwd; the checkpoint reruns after the async preparation', async () => {
  let admitted = true
  const { root, calls, transport, member, remote } = await transportFixture({ onTarget: () => { admitted = false } })
  try {
    await assert.rejects(transport.wakeNow(member, { membersLease: 'L', admissionCheck: () => { if (!admitted) throw code('ADMISSION_CHANGED') } }), { code: 'ADMISSION_CHANGED' })
    assert.equal(calls.some(call => call.name === 'agent_launch'), false)
    assert.ok(remote.log.some(entry => entry.op === 'revoke'), 'the unused credential is revoked')
    assert.deepEqual(remote.log.filter(entry => entry.op === 'revoke').map(entry => entry.request.ref), [{ opaque: true }], 'only that issue is revoked (RS04 ref)')
    admitted = true
    remote.log.length = 0
    const session = await transport.wakeNow(member, { membersLease: 'L', admissionCheck: () => {} })
    const launch = calls.find(call => call.name === 'agent_launch')
    assert.equal(session, 'bot-aaaa1111')
    assert.deepEqual(launch.args.terminal, terminal)
    assert.equal(launch.args.cwd, bot.projectRoot)
    assert.deepEqual(launch.options.privateEnv.names, ['BELLTEAM_MCP_TOKEN', ...GIT_NAMES])
    assert.equal(remote.log.some(entry => entry.op === 'revoke'), false)
    assert.equal(remote.seats.seats.get('bot-aaaa1111').launchId, 'd'.repeat(32))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('workspace startup uses the terminal-native provisioned cwd and records the actual launch target', async t => {
  for (const projectRoot of ['/home/quo/BellTeam space/bots/bot-aaaa1111', String.raw`C:\Users\quo\BellTeam\bots\bot-aaaa1111`]) {
    const { root, calls, transport, member, remote } = await transportFixture()
    t.after(() => rm(root, { recursive: true, force: true }))
    const workspaceCalls = []
    remote.seats.terminals.connection.workspace = async request => {
      workspaceCalls.push(request)
      return { botDir: { path: projectRoot, ready: true }, reason: null, workspaceRevision: '1'.repeat(16) }
    }
    const session = await transport.wakeNow({ ...member, projectRoot: '' }, { membersLease: 'L' })
    assert.deepEqual(workspaceCalls, [{ terminalId: member.terminalId, botId: member.id }])
    assert.equal(remote.log.find(entry => entry.op === 'target').request.projectRoot, projectRoot)
    assert.equal(remote.log.find(entry => entry.op === 'target').request.workspaceRevision, '1'.repeat(16))
    assert.equal(calls.find(call => call.name === 'agent_launch').args.cwd, projectRoot)
    assert.equal((await transport.readRuntimeLaunches())[session].target, member.terminalId + '\n' + projectRoot)
    assert.equal((await remote.seats.seatOf(session)).projectRoot, projectRoot)
    assert.equal(await transport.seatTargetChanged({ ...member, projectRoot }), false)
    assert.equal(await transport.seatTargetChanged({ ...member, projectRoot: projectRoot + '-next' }), true)
  }
})

test('a terminal change after provisioning refuses launch and the next wake provisions with a fresh pin', async t => {
  const { root, calls, transport, member, remote } = await transportFixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const connection = remote.seats.terminals.connection
  const oldRevision = '1'.repeat(16)
  const currentRevision = '2'.repeat(16)
  const currentPath = '/Volumes/Work/BellTeam/bots/bot-aaaa1111'
  const observed = []
  let provisioned = 0
  connection.observe = terminalId => observed.push(terminalId)
  connection.workspace = async () => ({
    reason: null,
    workspaceRevision: provisioned++ ? currentRevision : oldRevision,
    botDir: { path: provisioned === 1 ? '/old/BellTeam/bots/bot-aaaa1111' : currentPath, ready: true },
  })
  const target = connection.target
  connection.target = async request => {
    if (request.workspaceRevision !== currentRevision) throw code('TERMINAL_TARGET_CHANGED')
    return target(request)
  }
  await assert.rejects(transport.wakeNow(member, { membersLease: 'L' }), { code: 'TERMINAL_TARGET_CHANGED', effect: 'not_started' })
  assert.deepEqual(observed, [member.terminalId])
  assert.equal(remote.log.some(entry => entry.op === 'issue'), false)
  assert.equal(calls.some(call => call.name === 'agent_launch'), false)
  remote.emit({ terminalId: member.terminalId, reachable: true })
  assert.deepEqual(remote.queued, [member.id])
  await transport.wakeNow({ ...member, projectRoot: currentPath }, { membersLease: 'L' })
  assert.equal(calls.find(call => call.name === 'agent_launch').args.cwd, currentPath)
  assert.equal(provisioned, 2)
})

test('credential reload retains the workspace pin and refuses a changed terminal', async () => {
  const { seats, log } = fixture()
  const connection = seats.terminals.connection
  const workspaceRevision = '1'.repeat(16)
  connection.workspace = async () => ({ reason: null, workspaceRevision, botDir: { path: bot.projectRoot, ready: true } })
  const prepared = await seats.prepare(bot, launchArgs, {})
  await prepared.reloadKey()
  assert.deepEqual(log.filter(entry => entry.op === 'target').map(entry => entry.request.workspaceRevision),
    [workspaceRevision, workspaceRevision])
  connection.target = async request => {
    assert.equal(request.workspaceRevision, workspaceRevision)
    throw code('TERMINAL_TARGET_CHANGED')
  }
  await assert.rejects(prepared.reloadKey(), { code: 'TERMINAL_TARGET_CHANGED' })
})

test('missing, refused, or unpinned remote workspace never issues a launch or a seat credential', async t => {
  for (const reason of ['TERMINAL_NOT_FOUND', 'FOLDER_INSIDE_GIT_REPO', 'TARGET_MISMATCH']) {
    const { root, calls, transport, member, remote } = await transportFixture()
    t.after(() => rm(root, { recursive: true, force: true }))
    remote.seats.terminals.connection.workspace = async () => reason === 'TARGET_MISMATCH'
      ? { reason: null, botDir: { path: member.projectRoot, ready: true } } : { reason }
    const missing = { ...member, projectRoot: '' }
    await assert.rejects(transport.wakeNow(missing, { membersLease: 'L' }), { code: reason, effect: 'not_started' })
    assert.equal(calls.some(call => call.name === 'agent_launch'), false)
    assert.equal(remote.log.some(entry => entry.op === 'target' || entry.op === 'issue'), false)
    assert.equal(remote.seats.launchNotice(missing).code, reason)
    assert.equal(remoteSeatNotStarted(missing, 'delivery', { code: reason, effect: 'not_started' }).code, reason)
  }
})

test('a fork and reconnect keep the recorded cwd of a legacy parent on the same terminal', async () => {
  const { seats, records, log } = fixture()
  const projectRoot = '/Users/quo/BellTeam/bots/bot-aaaa1111'
  const migrated = { ...bot, projectRoot }
  seats.terminals.connection.workspace = async () => ({ reason: null, workspaceRevision: '1'.repeat(16), botDir: { path: projectRoot, ready: true } })
  const parent = bot.id
  records[parent] = { target: bot.terminalId + '\n' + bot.projectRoot, botId: bot.id }
  const args = { ...launchArgs, fork_from: { session_id: parent, fork_id: 'migration' } }
  const prepared = await seats.prepare(migrated, args, { kind: 'fork' })
  assert.equal(prepared.args.cwd, bot.projectRoot)
  assert.equal(log.find(entry => entry.op === 'context').request.forkCwd, bot.projectRoot)
  await prepared.reloadKey()
  await seats.reloadKey(parent)
  assert.deepEqual(log.filter(entry => entry.op === 'target').map(entry => entry.request.projectRoot),
    [bot.projectRoot, bot.projectRoot, bot.projectRoot])
  const laterContext = await seats.prepare(bot, { ...args, session_name: 'stale-projection-fork' }, { kind: 'fork' })
  assert.equal(laterContext.args.cwd, bot.projectRoot)
  assert.equal(log.filter(entry => entry.op === 'context').at(-1).request.forkCwd, bot.projectRoot)
  const rebound = await seats.prepare({ ...migrated, terminalId: 'other-terminal' }, args, { kind: 'fork' })
  assert.equal(rebound.args.cwd, projectRoot)
  assert.equal(Object.hasOwn(log.filter(entry => entry.op === 'context').at(-1).request, 'forkCwd'), false)
})

test('target revision at the delivery: an idle seat on another target is closed and woken there; a running turn keeps it', async () => {
  const { root, calls, transport, member } = await transportFixture()
  try {
    await transport.wakeNow(member, { membersLease: 'L' })
    await transport.runtimeLaunchQueue
    assert.equal(await transport.seatTargetChanged(member), false)
    assert.equal(await transport.seatTargetChanged({ ...member, terminalId: '', projectRoot: '' }), true, 'remote -> local')
    const woken = [], sent = []
    let state = 'idle'
    transport.observeForDispatch = async () => ({ exists: true, state })
    transport.wake = async target => { woken.push(target.projectRoot); return 'bot-aaaa1111' }
    transport.sendToSession = async session => { sent.push(session); return { content: [], structuredContent: { mode: 'sent' } } }
    const moved = { ...member, projectRoot: '/Users/quo/work/other' }
    await transport.dispatch(member, 'same target', []).catch(() => {})
    assert.deepEqual(woken, [], 'unchanged target: no relaunch')
    state = 'busy'
    await transport.dispatch(moved, 'busy', []).catch(() => {})
    assert.deepEqual(woken, [], 'a running turn is never closed')
    state = 'idle'
    calls.length = 0
    await transport.dispatch(moved, 'moved', []).catch(() => {})
    assert.deepEqual(calls.map(call => call.name), ['pty_close'])
    assert.deepEqual(woken, ['/Users/quo/work/other'])
    assert.equal(sent.length, 3)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('agent_launch terminal codes after a good target: connectivity queues and arms the observer; a missing folder is a visible failure', () => {
  const { seats } = fixture()
  const observed = []
  seats.terminals.connection.observe = terminalId => observed.push(terminalId)
  const unreachable = code('UNREACHABLE')
  seats.launchFailed(bot, unreachable)
  assert.equal(unreachable.effect, 'not_started')
  assert.deepEqual(observed, ['mac-1'])
  const mismatch = code('HOST_KEY_MISMATCH')
  seats.launchFailed(bot, mismatch)
  assert.equal(mismatch.effect, 'not_started')
  assert.deepEqual(observed, ['mac-1'], 'waits for the registry-change edge')
  const folder = code('CWD_UNAVAILABLE')
  seats.launchFailed(bot, folder)
  assert.equal(folder.effect, undefined)
  assert.deepEqual([...seats.waiting.get('mac-1')], ['bot-aaaa1111'])
})

test('a443: a terminal agent_launch that outlived the 60 s MCP request limit stays queued as TERMINAL_UNRESPONSIVE and arms the observer', () => {
  const { seats } = fixture()
  const observed = []
  seats.terminals.connection.observe = terminalId => observed.push(terminalId)
  // The shape the seat launcher returns for an SDK request timeout (aiterm-client launchProject branch).
  const timedOut = Object.assign(new Error('MCP error -32001: Request timed out'), { code: -32001, mcp_request: { phase: 'call', tool: 'agent_launch', outcome: 'unknown' } })
  seats.launchFailed(bot, timedOut)
  assert.equal(timedOut.code, 'TERMINAL_UNRESPONSIVE')
  assert.equal(timedOut.effect, 'not_started')
  assert.deepEqual(observed, ['mac-1'])
  assert.equal(remoteSeatNotStarted(bot, 'd-1', timedOut).code, 'TERMINAL_UNRESPONSIVE')
  // A timeout on another tool, or with no request context, is not this case.
  const other = Object.assign(new Error('MCP error -32001: Request timed out'), { code: -32001, mcp_request: { phase: 'call', tool: 'pty_send', outcome: 'unknown' } })
  seats.launchFailed(bot, other)
  assert.equal(other.code, -32001)
  assert.equal(other.effect, undefined)
})

test('a443: the terminal answering again clears its reachability notice (a drain may reach a running seat without a launch); other notices stay', () => {
  const { seats } = fixture()
  seats.terminals.connection.observe = () => {}
  seats.launchFailed(bot, code('UNREACHABLE'))
  assert.equal(seats.launchNotice(bot).code, 'UNREACHABLE')
  seats.available({ terminalId: 'other-terminal', reachable: true })
  assert.equal(seats.launchNotice(bot).code, 'UNREACHABLE', 'another terminal leaves it')
  seats.available({ terminalId: 'mac-1', reachable: true })
  assert.equal(seats.launchNotice(bot), null)
  seats.launchFailed(bot, code('HOST_KEY_MISMATCH'))
  seats.available({ terminalId: 'mac-1', reachable: true })
  assert.equal(seats.launchNotice(bot).code, 'HOST_KEY_MISMATCH', 'the Owner still has to act on a trust code')
})

test('a443: after a timed-out launch, a second delivery to a live idle seat with a failing send does not close it; the terminal answering ends the hold', async () => {
  const { root, calls, transport, member, remote } = await transportFixture()
  try {
    transport.client.call = async (name, args, callOptions) => {
      calls.push({ name, args, options: callOptions })
      if (name === 'agent_launch') throw Object.assign(new Error('MCP error -32001: Request timed out'), { code: -32001, mcp_request: { phase: 'call', tool: 'agent_launch', outcome: 'unknown' } })
      return { content: [], structuredContent: {} }
    }
    remote.seats.terminals.connection.observe = () => {}
    await assert.rejects(transport.wakeNow(member, { membersLease: 'L', admissionCheck: () => {} }), { code: 'TERMINAL_UNRESPONSIVE' })
    transport.observeForDispatch = async () => ({ exists: true, state: 'idle', pane_alive: true })
    transport.sendToSession = async () => { throw Object.assign(new Error('input not accepted'), { code: 'BOT_SEND_FAILED' }) }
    let woken = 0
    transport.wake = async () => { woken++; return 'bot-aaaa1111' }
    calls.length = 0
    await assert.rejects(transport.dispatch(member, 'second', []), { code: 'TERMINAL_UNRESPONSIVE', effect: 'not_started' })
    assert.equal(calls.some(call => call.name === 'pty_close'), false, 'the live seat is not hibernated or closed')
    assert.equal(woken, 0)
    assert.ok(remote.seats.waiting.get('mac-1').has(bot.id), 'the same member drains when the terminal answers')
    remote.seats.available({ terminalId: 'mac-1', reachable: true })
    await assert.rejects(transport.dispatch(member, 'third', []), () => true)
    assert.ok(calls.some(call => call.name === 'pty_close'), 'with no notice held the failed send recovers by closing, as before')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a remote hibernated seat refused with AGENT_RESUME_SECRETS_REQUIRED wakes (wake_hibernated) even with a reachability notice held', async () => {
  const { root, calls, transport, member, remote } = await transportFixture()
  try {
    transport.client.call = async (name, args, callOptions) => { calls.push({ name, args, options: callOptions }); return { content: [], structuredContent: {} } }
    remote.seats.terminals.connection.observe = () => {}
    remote.seats.launchFailed(member, code('UNREACHABLE'))
    transport.observeForDispatch = async () => ({ exists: true, state: 'hibernated', pane_alive: false })
    let sends = 0
    transport.sendToSession = async () => { throw Object.assign(new Error('AGENT_RESUME_SECRETS_REQUIRED: login needed'), { code: 'AGENT_RESUME_SECRETS_REQUIRED', aitermResponseReturned: true }) }
    transport.sendToWokenSession = async () => { sends++; return { structuredContent: { mode: 'agent_dispatch' } } }
    let woken = 0
    transport.wake = async () => { woken++; return 'bot-aaaa1111' }
    calls.length = 0
    await transport.dispatch(member, 'hello', [])
    assert.equal(woken, 1, 'the hibernated seat is woken (agent_launch path)')
    assert.equal(sends, 1)
    assert.equal(calls.some(call => call.name === 'pty_close'), false, 'nothing is closed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a442b: a Claude launch asks for Code Mode; a too-old terminal or the confirm screen gets one launch without it, never a loop', async () => {
  for (const refusal of ['REMOTE_AITERM_TOO_OLD', 'AGENT_STARTUP_BLOCKED']) {
    const { root, calls, transport, member, remote } = await transportFixture()
    try {
      let refused = true
      transport.client.call = async (name, args, callOptions) => {
        calls.push({ name, args, options: callOptions })
        if (name === 'agent_launch' && args.settings_env && refused) throw Object.assign(new Error(`aiterm: ${refusal}: x`), { aitermResponseReturned: true })
        return { content: [], structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, launch_id: 'd'.repeat(32), startup: { status: 'ready' }, harness: args.harness } }
      }
      await transport.wakeNow(member, { membersLease: 'L', admissionCheck: () => {} })
      const launches = calls.filter(call => call.name === 'agent_launch').map(call => call.args)
      assert.equal(launches.length, 2)
      assert.deepEqual(launches[0].settings_env, { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' })
      assert.equal('settings_env' in launches[1], false, 'the second launch carries no Code Mode')
      assert.equal(remote.seats.launchNotice(member).code, 'CODE_MODE_SKIPPED')
      assert.match(remote.seats.launchNotice(member).action, /mac-1/)
      // the next launch tries Code Mode again, and the notice ends with it
      refused = false
      calls.length = 0
      await transport.wakeNow(member, { membersLease: 'L', admissionCheck: () => {} })
      assert.deepEqual(calls.find(call => call.name === 'agent_launch').args.settings_env, { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' })
      assert.equal(remote.seats.launchNotice(member), null)
    } finally { await rm(root, { recursive: true, force: true }) }
  }
  // both attempts refused: one fallback only, then the ordinary failure
  const { root, calls, transport, member } = await transportFixture()
  try {
    transport.client.call = async (name, args, callOptions) => {
      calls.push({ name, args, options: callOptions })
      if (name === 'agent_launch') throw Object.assign(new Error('aiterm: AGENT_STARTUP_BLOCKED: x'), { aitermResponseReturned: true })
      return { content: [], structuredContent: {} }
    }
    await assert.rejects(transport.wakeNow(member, { membersLease: 'L', admissionCheck: () => {} }), /AGENT_STARTUP_BLOCKED/)
    assert.equal(calls.filter(call => call.name === 'agent_launch').length, 2)
  } finally { await rm(root, { recursive: true, force: true }) }
  // other harnesses never get it
  const other = await transportFixture()
  try {
    await other.transport.wakeNow({ ...other.member, harness: 'codex' }, { membersLease: 'L', admissionCheck: () => {} })
    assert.equal('settings_env' in other.calls.find(call => call.name === 'agent_launch').args, false)
  } finally { await rm(other.root, { recursive: true, force: true }) }
})

test('a471: every Claude seat asks for harness claude-machine; a refusal or a receipt of another harness starts the old way once, with a notice', async () => {
  const run = async (answer, check) => {
    const fx = await transportFixture()
    try {
      const member = fx.member
      fx.transport.client.call = async (name, args, callOptions) => {
        fx.calls.push({ name, args, options: callOptions })
        if (name === 'pty_read') return { content: [{ type: 'text', text: 'hi' }] }
        if (name === 'stream_read') return { structuredContent: { launch_id: 'L', lines: ['{"type":"system"}'], cursor: 'L:1', state: { state: 'exited', reason: null, pending: [] } } }
        if (name === 'stream_send') return { structuredContent: { sent: args.lines.length } }
        return answer(args)
      }
      // machine-stream.md: the seatStream port of conversation; only a confirmed machine seat gets a reader
      fx.ingested = []
      fx.transport.machineStreams.port = { cursor: async () => null, ingest: async envelope => (fx.ingested.push(envelope), { status: 'stored' }) }
      await fx.transport.wakeNow(member, { membersLease: 'L', admissionCheck: () => {} })
      await new Promise(resolve => setTimeout(resolve, 20))
      await check({ ...fx, member })
    } finally { await rm(fx.root, { recursive: true, force: true }) }
  }
  const receipt = (args, machine = true) => ({ content: [], structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, launch_id: 'd'.repeat(32), startup: { status: 'ready' }, harness: machine ? 'claude-machine' : 'claude-code' } })
  const launches = calls => calls.filter(call => call.name === 'agent_launch').map(call => call.args)
  // machine seat: the harness and Code Mode's settings_env go together, the receipt proves it, the screen says so
  await run(args => receipt(args), async ({ calls, transport, member, remote }) => {
    assert.equal(launches(calls).length, 1)
    assert.equal(launches(calls)[0].harness, 'claude-machine')
    assert.deepEqual(launches(calls)[0].settings_env, { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' })
    assert.equal(remote.seats.launchNotice(member), null)
    assert.equal((await transport.screen(member)).machine, true)
  })
  // the same confirmed machine seat: one reader hands the stream lines to conversation unchanged, and streamSend forwards unchanged
  await run(args => receipt(args), async ({ calls, transport, member, ingested }) => {
    assert.equal(ingested.length, 1)
    assert.deepEqual([ingested[0].botId, ingested[0].session, ingested[0].lines], [member.id, launches(calls)[0].session_name, ['{"type":"system"}']])
    assert.deepEqual(await transport.streamSend(member, { lines: [{ type: 'user' }] }), { sent: 1 })
    assert.equal(calls.find(call => call.name === 'stream_send').args.session_id, transport.session(member))
    await assert.rejects(transport.streamSend(member, { lines: [] }), { code: 'STREAM_SEND_INVALID' })
  })
  // AGENT_MACHINE_UNAVAILABLE: one launch with the member's own harness, a plain notice, the screen is a terminal screen
  await run(args => { if (args.harness === 'claude-machine') throw Object.assign(new Error('aiterm: AGENT_MACHINE_UNAVAILABLE: x'), { aitermResponseReturned: true }); return receipt(args, false) },
    async ({ calls, transport, member, remote, ingested }) => {
      assert.equal(launches(calls).length, 2)
      assert.equal(ingested.length, 0, 'a seat that started the old way has no stream reader')
      assert.equal(launches(calls)[1].harness, 'claude-code')
      assert.equal(remote.seats.launchNotice(member).code, 'MACHINE_MODE_SKIPPED')
      assert.equal((await transport.screen(member)).machine, false)
    })
  // the container's Aiterm does not list the harness (the client's probe, nothing sent) and a terminal below 0.70.85: the same one fallback
  for (const code of ['AGENT_HARNESS_UNAVAILABLE', 'REMOTE_AITERM_TOO_OLD'])
    await run(args => { if (args.harness === 'claude-machine') throw Object.assign(new Error(`${code}: x`), { code, effect: 'not_started' }); return receipt(args, false) },
      async ({ calls, member, remote }) => {
        // REMOTE_AITERM_TOO_OLD is also Code Mode's refusal name: its own single retry (still machine) comes first, as before the harness split
        assert.deepEqual([launches(calls)[0].harness, launches(calls).at(-1).harness], ['claude-machine', 'claude-code'])
        assert.equal(remote.seats.launchNotice(member).code, 'MACHINE_MODE_SKIPPED')
      })
  // a receipt of another harness (the seat is up): a TUI seat, says so, no relaunch
  await run(args => receipt(args, false), async ({ transport, member, remote }) => {
    assert.equal(remote.seats.launchNotice(member).code, 'MACHINE_MODE_SKIPPED')
    assert.equal((await transport.screen(member)).machine, false)
  })
  // Code Mode's first-start confirm with the machine harness: a442b's fallback still applies (one launch without settings_env, harness kept)
  await run(args => { if (args.settings_env) throw Object.assign(new Error('aiterm: AGENT_STARTUP_BLOCKED: x'), { aitermResponseReturned: true }); return receipt(args) },
    async ({ calls, member, remote }) => {
      assert.equal(launches(calls).length, 2)
      assert.equal('settings_env' in launches(calls)[1], false)
      assert.equal(launches(calls)[1].harness, 'claude-machine')
      assert.equal(remote.seats.launchNotice(member).code, 'CODE_MODE_SKIPPED')
    })
})

test('a443: turn-failure words in the conversation never show the AITERM_TURN_ code', async () => {
  const { turnFailureWords } = await import('../src/aiterm-transport.mjs')
  assert.equal(turnFailureWords('AITERM_TURN_ERROR: API Error: 529 overloaded'), 'API Error: 529 overloaded')
  assert.equal(turnFailureWords('AITERM_TURN_RATE_LIMITED: limit resets 5pm'), 'limit resets 5pm')
  assert.equal(turnFailureWords('AITERM_TURN_CLOSED'), '席が閉じられたため、このターンはここで止まりました。')
  assert.equal(turnFailureWords('AITERM_TURN_TIMEOUT'), 'このターンの終わりを確かめられませんでした。')
})

const keyed = { ref: 'owner-macbook', target: terminal.target, trustRevision: 't1', credential: { handle: '11111111-2222-4333-8444-555555555555', revision: 3 } }

function keyFixture({ receipt = request => ({ schema: 'aiterm.credential-load.v1', accepted: true, ref: request.ref, handle: request.handle, revision: request.revision }) } = {}) {
  const base = fixture()
  const loads = [], observed = []
  base.seats.terminals.connection.target = async request => { base.log.push({ op: 'target', request }); return { terminal: keyed, cwd: request.projectRoot, accountOwner: 'owner' } }
  base.seats.terminals.connection.observe = terminalId => observed.push(terminalId)
  base.seats.ingress.seatCredential.loadTerminalKey = async request => { loads.push(request); return receipt(request) }
  return { ...base, loads, observed }
}

test('R13: an app-set key is loaded by the parent before the launch; execution passes only the handle and revision', async () => {
  const { seats, loads } = keyFixture()
  const prepared = await seats.prepare(bot, launchArgs, { slot: '1st', harness: 'claude-code' })
  assert.deepEqual(prepared.args.terminal.credential, keyed.credential)
  assert.deepEqual(loads, [{ terminalId: 'mac-1', memberId: bot.id, ref: 'owner-macbook', handle: keyed.credential.handle, revision: 3 }])

  const native = fixture()
  native.seats.ingress.seatCredential.loadTerminalKey = async () => assert.fail('a native key is never loaded')
  await native.seats.prepare(bot, launchArgs, { slot: '1st', harness: 'claude-code' })
})

test('R13: a refused load is not started, arms the observer and queues the Bot', async () => {
  const { seats, observed, log } = keyFixture({ receipt: () => { throw code('TERMINAL_KEY_LOAD_UNAVAILABLE') } })
  await assert.rejects(seats.prepare(bot, launchArgs, { slot: '1st' }), error => error.code === 'CREDENTIAL_UNAVAILABLE' && error.effect === 'not_started')
  assert.deepEqual(observed, ['mac-1'])
  assert.deepEqual([...seats.waiting.get('mac-1')], [bot.id])
  assert.equal(log.some(entry => entry.op === 'issue'), false)
})

test('R13: a fresh body loads the key once per terminal with a recorded remote seat; local and malformed records load nothing; a refusal stops nothing', async () => {
  const { seats, loads, observed, log } = keyFixture()
  const launches = {
    'bot-aaaa1111': { generation: 'g', target: 'mac-1\n/Users/quo/work/app', botId: 'bot-aaaa1111', harness: 'claude-code' },
    'bot-bbbb2222': { generation: 'g', target: 'mac-1\n/Users/quo/work/other', botId: 'bot-bbbb2222', harness: 'codex-cli' },
    'bot-cccc3333': { generation: 'g', target: 'win-1\nC:\\work', botId: 'bot-cccc3333' },
    'bot-local': { generation: 'g', target: '' }, 'bot-old': { generation: 'g' }, 'bot-odd': { generation: 'g', target: 'mac-2\n/x' },
  }
  assert.deepEqual(await seats.warm(launches), ['mac-1', 'win-1'])
  assert.deepEqual(loads.map(load => load.terminalId), ['mac-1', 'win-1'])
  assert.equal(loads[0].memberId, 'bot-aaaa1111')
  // RS13 contact: handle + revision of the validated binding; target asked with no harness, so no C8 runs.
  assert.deepEqual(loads[0], { terminalId: 'mac-1', memberId: 'bot-aaaa1111', ref: 'owner-macbook', handle: keyed.credential.handle, revision: 3 })
  assert.deepEqual(log.filter(entry => entry.op === 'target').map(entry => entry.request.harness), [null, null])
  assert.deepEqual(await seats.warm({}), [])
  const refused = keyFixture({ receipt: () => { throw code('TERMINAL_KEY_LOAD_UNAVAILABLE') } })
  assert.deepEqual(await refused.seats.warm(launches), ['mac-1', 'win-1'])
  assert.deepEqual(refused.observed, ['mac-1', 'win-1'])
  assert.deepEqual(observed, [])
})

test('R13: CREDENTIAL_NOT_LOADED on a session call loads again and issues the same call once more', async () => {
  const { seats, loads } = keyFixture()
  seats.launched(bot, { session_id: launchArgs.session_name, launch_id: 'a'.repeat(32) })
  const issued = []
  let refuse = 1
  const client = seats.route({ call: async (name, args) => { issued.push(name); if (refuse-- > 0) throw code('CREDENTIAL_NOT_LOADED'); return { ok: true } } })
  assert.deepEqual(await client.call('pty_send', { session_id: launchArgs.session_name, text: 'x' }), { ok: true })
  assert.deepEqual(issued, ['pty_send', 'pty_send'])
  assert.equal(loads.length, 1)
  refuse = 1
  await assert.rejects(client.call('pty_send', { session_id: 'bot-local', text: 'x' }), { code: 'CREDENTIAL_NOT_LOADED' })
})

test('R13: a pty_close refused as text only (after a body swap) loads the key and closes once more', async () => {
  const { seats, loads } = keyFixture()
  seats.launched(bot, { session_id: launchArgs.session_name, launch_id: 'a'.repeat(32) })
  const issued = []
  let refuse = 1
  const client = seats.route({ call: async name => {
    issued.push(name)
    if (refuse-- > 0) throw Object.assign(new Error("aiterm: CREDENTIAL_NOT_LOADED: the terminal's credential is not loaded"), { aitermResponseReturned: true })
    return { content: [] }
  } })
  await client.call('pty_close', { session_id: launchArgs.session_name })
  assert.deepEqual(issued, ['pty_close', 'pty_close'])
  assert.equal(loads.length, 1)
})

test('R13: Aiterm 0.70.5 error_code _meta on a session call drives the key reload without text', async () => {
  const { seats, loads } = keyFixture()
  seats.launched(bot, { session_id: launchArgs.session_name, launch_id: 'a'.repeat(32) })
  const issued = []
  let refuse = 1
  const client = seats.route({ call: async name => {
    issued.push(name)
    if (refuse-- > 0) throw Object.assign(new Error('refused'), { aitermResponseReturned: true, aitermErrorCode: 'CREDENTIAL_NOT_LOADED' })
    return { content: [] }
  } })
  await client.call('pty_close', { session_id: launchArgs.session_name })
  assert.deepEqual(issued, ['pty_close', 'pty_close'])
  assert.equal(loads.length, 1)
})

test('R13: CREDENTIAL_REVISION_STALE on agent_launch loads again and launches once more with the fresh terminal', async () => {
  const { root, calls, transport, member } = await transportFixture()
  try {
    const k = keyFixture()
    transport.remoteSeats = k.seats
    let refuse = 1
    const client = transport.client, original = client.call
    client.call = async (name, args, options) => { if (name === 'agent_launch' && refuse-- > 0) { calls.push({ name, args }); throw code('CREDENTIAL_REVISION_STALE') } return original(name, args, options) }
    assert.equal(await transport.wakeNow(member, { membersLease: 'L' }), 'bot-aaaa1111')
    assert.equal(calls.filter(call => call.name === 'agent_launch').length, 2)
    assert.equal(k.loads.length, 2, 'loaded before the launch and again after the refusal')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('R13: a stop/admission change while the reload is suspended starts no second agent_launch', async () => {
  const { root, calls, transport, member } = await transportFixture()
  try {
    const k = keyFixture()
    transport.remoteSeats = k.seats
    let admitted = true
    const load = k.seats.ingress.seatCredential.loadTerminalKey
    k.seats.ingress.seatCredential.loadTerminalKey = async request => { if (k.loads.length === 1) admitted = false; return load(request) }
    const client = transport.client
    client.call = async (name, args) => { calls.push({ name, args }); if (name === 'agent_launch') throw code('CREDENTIAL_NOT_LOADED'); return {} }
    await assert.rejects(transport.wakeNow(member, { membersLease: 'L', admissionCheck: () => { if (!admitted) throw code('ADMISSION_CHANGED') } }), { code: 'ADMISSION_CHANGED' })
    assert.equal(calls.filter(call => call.name === 'agent_launch').length, 1)
    assert.equal(k.loads.length, 2)
    assert.ok(k.log.some(entry => entry.op === 'revoke'), 'the seat credential of the refused launch is revoked')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('R13: an accountOwner change during the reload launches nothing more and never sends the Owner login elsewhere', async () => {
  const { root, calls, transport, member } = await transportFixture()
  try {
    const k = keyFixture()
    transport.remoteSeats = k.seats
    transport.accounts = { watch: () => () => {}, selection: async () => ({ slot: '2nd' }), setSeat: async () => {} }
    let owner = 'owner'
    k.seats.terminals.connection.target = async request => ({ terminal: keyed, cwd: request.projectRoot, accountOwner: owner })
    const client = transport.client
    client.call = async (name, args, options) => { calls.push({ name, args, options }); if (name === 'agent_launch') { owner = 'user-b'; throw code('CREDENTIAL_NOT_LOADED') } return {} }
    await assert.rejects(transport.wakeNow(member, { membersLease: 'L' }), error => error.code === 'TERMINAL_TARGET_CHANGED' && error.effect === 'not_started')
    const launches = calls.filter(call => call.name === 'agent_launch')
    assert.equal(launches.length, 1)
    assert.equal(launches[0].options.claudeLogin, '2nd', 'the first launch was on the Owner terminal')
    assert.ok(k.log.some(entry => entry.op === 'revoke'))
    assert.deepEqual(k.observed, ['mac-1'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('launch notice: a not-started launch shows its code and action on the member until a launch succeeds; no drain', async () => {
  const notified = []
  const { seats, queued } = fixture({ targetErrors: ['TARGET_MISMATCH'] })
  seats.notify = () => notified.push('bots')
  const mismatch = await seats.prepare(bot, launchArgs, { slot: '1st' }).catch(error => error)
  assert.equal(mismatch.effect, 'not_started')
  const notice = seats.launchNotice(bot)
  assert.deepEqual({ ...notice, at: typeof notice.at }, { code: 'TARGET_MISMATCH', action: null, terminalId: 'mac-1', at: 'string' })
  seats.launchFailed(bot, Object.assign(code('UNREACHABLE'), { action: '  confirm the host key of 192.168.1.12  ' }))
  assert.equal(seats.launchNotice(bot).action, 'confirm the host key of 192.168.1.12')
  assert.equal(seats.launchNotice({ ...bot, terminalId: 'mac-2' }), null, 'another terminal')
  assert.equal(seats.launchNotice({ ...bot, terminalId: '', projectRoot: '' }), null, 'moved to local')
  assert.deepEqual(queued, [], 'the notice never names the Bot on the queue stream')
  seats.launched(bot, { session_id: launchArgs.session_name, launch_id: 'a'.repeat(32) })
  assert.equal(seats.launchNotice(bot), null)
  assert.equal(notified.length, 3)
})

test('launch notice: a launch refusal from terminals C8 in prepare shows its action, arms no wait', async () => {
  const launchRefusal = { schema: 'aiterm.agent-launch-error.v1', harness: 'codex-cli', code: 'AGENT_AUTH_REQUIRED', phase: 'input',
    effect: 'not_started', session_created: false, action: 'MacのCodex CLIにログインが必要です。ログインした後に送ったメッセージから起動します' }
  const { seats } = fixture({ onTarget: () => { throw Object.assign(code('AGENT_AUTH_REQUIRED'), { effect: 'not_started', launchRefusal }) } })
  let waited = 0
  seats.wait = () => { waited += 1 }
  const refusal = await seats.prepare(bot, { ...launchArgs, harness: 'codex-cli' }, { slot: '1st', harness: 'codex-cli' }).catch(error => error)
  assert.equal(refusal.effect, 'not_started')
  assert.deepEqual({ ...seats.launchNotice(bot), at: 0 }, { code: 'AGENT_AUTH_REQUIRED', action: launchRefusal.action, terminalId: 'mac-1', at: 0 })
  assert.equal(waited, 0)
})

test('launch notice: transport.seatLaunch reads it for the current member; a body without remote seats answers null', () => {
  const remoteSeats = { launchNotice: member => member?.terminalId === 'mac-1' ? { code: 'TARGET_MISMATCH' } : null }
  const transport = new AitermTransport({ resolveBot: id => id === bot.id ? bot : null, remoteSeats })
  assert.deepEqual(transport.seatLaunch(bot.id), { code: 'TARGET_MISMATCH' })
  assert.equal(transport.seatLaunch('bot-none'), null)
  assert.equal(new AitermTransport({ resolveBot: () => bot }).seatLaunch(bot.id), null)
})

test('a send the terminal refused (not_started) stays queued without observing away, closing or relaunching the seat', async () => {
  for (const effect of ['not_started', 'possible']) {
    const { root, calls, transport, member, remote } = await transportFixture()
    try {
      transport.resolveBot = () => member
      transport.membersAdmission.trackCompletion = () => {}
      remote.seats.terminals.connection.observe = () => {}
      transport.observeForDispatch = async () => null
      let woken = 0
      transport.wake = async () => { woken++; return member.session }
      transport.client.call = async (name, args, options) => {
        calls.push({ name, args })
        if (name !== 'pty_send') return { content: [], structuredContent: {} }
        options?.admissionCheck?.()
        const error = Object.assign(new Error('aiterm: CONNECTION_REFUSED: the terminal refused the SSH connection'),
          { aitermResponseReturned: true, aitermErrorCode: 'CONNECTION_REFUSED', sendEffect: effect })
        // AitermClient classifies a possible send as unknown.
        if (effect === 'possible') Object.assign(error, { code: 'BOT_SEND_OUTCOME_UNKNOWN', effect: 'possible' })
        throw error
      }
      const error = await transport.notify(member, 'hello', { membersLease: 'L',
        queue: { context: 'direct', contextId: member.id, groupId: 'd-be234438', target: member.id },
        onStatus: async () => {} }).then(() => null, failure => failure)
      assert.equal(woken, 0)
      assert.equal(calls.some(call => ['pty_close', 'agent_launch'].includes(call.name)), false)
      if (effect === 'possible') assert.equal(error.remoteSeatNotStarted, undefined, 'a possible send is never requeued')
      else {
        assert.deepEqual(error.remoteSeatNotStarted, { schema: 'bellteam.remote-seat-not-started.v1', code: 'CONNECTION_REFUSED',
          deliveryId: 'd-be234438', botId: member.id, terminalId: 'mac-1' })
        assert.ok(remote.seats.waiting.get('mac-1').has(member.id), 'drains when the terminal answers')
      }
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})

test('not-started proof: a remote launch refused before agent_launch rejects with the delivery-bound proof; the failed status stays', async () => {
  const { root, calls, transport, member } = await transportFixture({ targetErrors: ['TARGET_MISMATCH'] })
  try {
    transport.resolveBot = () => member
    transport.membersAdmission.trackCompletion = () => {}
    transport.observeForDispatch = async () => ({ exists: false })
    transport.sendToSession = async () => { throw code('AGENT_SESSION_REQUIRED') }
    const statuses = [], reports = []
    transport.reportError = async report => { reports.push(report) }
    const error = await transport.notify(member, 'hello', { membersLease: 'L',
      queue: { context: 'direct', contextId: member.id, groupId: 'd-46427226', target: member.id },
      onStatus: async status => { statuses.push(status) } }).then(() => null, failure => failure)
    assert.equal(error?.code, 'TARGET_MISMATCH')
    assert.deepEqual(error.remoteSeatNotStarted, { schema: 'bellteam.remote-seat-not-started.v1', code: 'TARGET_MISMATCH',
      deliveryId: 'd-46427226', botId: 'bot-aaaa1111', terminalId: 'mac-1' })
    assert.ok(Object.keys(error).includes('remoteSeatNotStarted'), 'own enumerable: the parent wrapper copies it')
    assert.deepEqual(statuses, ['failed'])
    assert.deepEqual(reports, [], 'a designed wait files no tracking diagnostic (BugHub 7681ba25-r14)')
    assert.equal(calls.some(call => call.name === 'agent_launch'), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('not-started proof: only a remote member, a delivery ID and a not-started code; no-exit codes and local seats get none', async () => {
  const { remoteSeatNotStarted } = await import('../src/remote-seats.mjs')
  const failure = value => Object.assign(code(value), { effect: 'not_started' })
  assert.equal(remoteSeatNotStarted(bot, 'd-1', failure('UNREACHABLE')).code, 'UNREACHABLE')
  assert.equal(remoteSeatNotStarted(bot, 'd-1', failure('CREDENTIAL_NOT_LOADED')).code, 'CREDENTIAL_NOT_LOADED')
  assert.equal(remoteSeatNotStarted(bot, 'd-1', failure('CWD_UNAVAILABLE')), null, 'without Aiterm\'s launch refusal: not proven')
  assert.equal(remoteSeatNotStarted(bot, 'd-1', code('TARGET_MISMATCH')), null, 'no effect: not proven')
  assert.equal(remoteSeatNotStarted({ ...bot, terminalId: '' }, 'd-1', failure('TARGET_MISMATCH')), null)
  assert.equal(remoteSeatNotStarted(bot, undefined, failure('TARGET_MISMATCH')), null)
})

test('Claude auth not ready on the terminal: not started with the delivery-bound proof and the login notice; a login screen is information only', async () => {
  const { remoteSeatNotStarted } = await import('../src/remote-seats.mjs')
  const LOGIN_ACTION = 'Macのclaudeにログインが必要' // no target.os yet: Mac
  const { seats, queued } = fixture()
  const observed = []
  seats.terminals.connection.observe = terminalId => observed.push(terminalId)
  const preflight = value => Object.assign(code(value), { agentLaunchError: { schema: 'aiterm.agent-launch-error.v1', harness: 'claude-code',
    code: value, phase: 'authentication_preflight', effect: 'not_issued', session_created: false } })
  const auth = preflight('CLAUDE_AUTH_NOT_AUTHENTICATED')
  seats.launchFailed(bot, auth)
  assert.equal(auth.effect, 'not_started')
  assert.equal(remoteSeatNotStarted(bot, 'd-1', auth).code, 'CLAUDE_AUTH_NOT_AUTHENTICATED')
  assert.deepEqual({ ...seats.launchNotice(bot), at: 0 }, { code: 'CLAUDE_AUTH_NOT_AUTHENTICATED', action: LOGIN_ACTION, terminalId: 'mac-1', at: 0 })
  assert.deepEqual(observed, [], 'no terminals observer: the next drain of the member is the exit')
  assert.equal(seats.waiting.size, 0)
  assert.deepEqual(queued, [])
  const unproven = code('CLAUDE_AUTH_STATUS_TIMEOUT')
  seats.launchFailed(bot, unproven)
  assert.equal(unproven.effect, undefined, 'a code without the Aiterm preflight structure is not proven')
  const screen = Object.assign(new Error('blocked'), { launch: { schema: 'aiterm.agent-launch-result.v1', session_id: 's',
    startup: { status: 'blocked', reason: 'vendor_onboarding_required' } } })
  seats.launchFailed(bot, screen)
  assert.equal(screen.effect, undefined)
  assert.equal(remoteSeatNotStarted(bot, 'd-1', screen), null)
  assert.equal(seats.launchNotice(bot).code, 'VENDOR_ONBOARDING_REQUIRED')
  for (const [os, name] of [['windows', 'Windows'], ['linux', 'Linux']]) {
    const named = fixture({ os }).seats
    await named.target(bot)
    named.launchFailed(bot, preflight('CLAUDE_AUTH_NOT_AUTHENTICATED'))
    assert.equal(named.launchNotice(bot).action, `${name}のclaudeにログインが必要`, 'the login text names the terminal\'s OS')
  }
})

test('Aiterm launch refusal before any seat: not started with the proof and Aiterm\'s action; auth keeps the login text', async () => {
  const { remoteSeatNotStarted } = await import('../src/remote-seats.mjs')
  const LOGIN_ACTION = 'Macのclaudeにログインが必要' // no target.os yet: Mac
  const { seats, queued } = fixture()
  const observed = []
  seats.terminals.connection.observe = terminalId => observed.push(terminalId)
  const refusal = (value, phase = 'terminal', effect = 'not_started', action = '端末に作業フォルダがありません。') => Object.assign(code(value), {
    launchRefusal: { schema: 'aiterm.agent-launch-error.v1', harness: 'claude-code', code: value, phase, effect, session_created: false, action } })
  for (const value of ['CWD_UNAVAILABLE', 'REMOTE_AITERM_TOO_OLD']) {
    const error = refusal(value)
    seats.launchFailed(bot, error)
    assert.equal(error.effect, 'not_started')
    assert.equal(remoteSeatNotStarted(bot, 'd-1', error).code, value)
    assert.deepEqual({ ...seats.launchNotice(bot), at: 0 }, { code: value, action: '端末に作業フォルダがありません。', terminalId: 'mac-1', at: 0 })
  }
  const auth = Object.assign(refusal('CLAUDE_AUTH_NOT_AUTHENTICATED', 'authentication_preflight', 'not_issued', 'aiterm text'), {
    agentLaunchError: { schema: 'aiterm.agent-launch-error.v1', harness: 'claude-code', code: 'CLAUDE_AUTH_NOT_AUTHENTICATED',
      phase: 'authentication_preflight', effect: 'not_issued', session_created: false } })
  seats.launchFailed(bot, auth)
  assert.equal(seats.launchNotice(bot).action, LOGIN_ACTION)
  const mismatched = Object.assign(refusal('CWD_UNAVAILABLE'), { code: 'OTHER' })
  seats.launchFailed(bot, mismatched)
  assert.equal(mismatched.effect, undefined, 'the refusal must name the thrown code')
  assert.deepEqual(observed, [])
  assert.equal(seats.waiting.size, 0)
  assert.deepEqual(queued, [])
})

// a67 (delivery-details.md): a wake whose agent_launch met a hibernated record and Aiterm refused its resume closes that
// record and starts fresh once, with a new seat credential; any other refusal stays a launch failure.
test('I4b: terminal MCP servers are spread first and recorded; a resume conflict asks once with the recorded names before anything is closed', async () => {
  let offered = { kitetab: { command: 'node-1' } }
  const { root, calls, transport, member } = await transportFixture({ mcpServers: () => offered })
  try {
    let conflicts = 0
    const original = transport.client.call
    transport.client.call = async (name, args, options) => {
      if (name === 'agent_launch' && conflicts-- > 0) { calls.push({ name, args }); throw Object.assign(new Error('aiterm: AGENT_RESUME_CONFLICT: x'), { aitermResponseReturned: true }) }
      return original(name, args, options)
    }
    const launched = () => calls.filter(call => call.name === 'agent_launch').map(call => call.args.mcp_config.mcpServers)
    const recorded = async () => Object.values(await transport.readRuntimeLaunches())[0].terminalMcp
    await transport.wakeNow(member, { membersLease: 'L' })
    assert.deepEqual(Object.keys(launched()[0]), ['kitetab', 'bellteam', 'call-bridge'])
    assert.deepEqual(await recorded(), { kitetab: { command: 'node-1' } })
    offered = { kitetab: { command: 'node-2' }, 'agent-desktop': { command: 'desk' } }
    conflicts = 1; calls.length = 0
    await transport.wakeNow(member, { membersLease: 'L' })
    assert.deepEqual(launched().map(servers => Object.keys(servers)), [['kitetab', 'agent-desktop', 'bellteam', 'call-bridge'], ['kitetab', 'bellteam', 'call-bridge']])
    assert.equal(launched()[1].kitetab.command, 'node-2')
    assert.equal(calls.some(call => call.name === 'pty_close'), false)
    assert.deepEqual(await recorded(), { kitetab: { command: 'node-2' } })
    conflicts = 2; calls.length = 0
    await transport.wakeNow(member, { membersLease: 'L' })
    assert.deepEqual(calls.filter(call => ['agent_launch', 'pty_close'].includes(call.name)).map(call => call.name), ['agent_launch', 'agent_launch', 'pty_close', 'agent_launch'])
    assert.deepEqual(await recorded(), offered)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('user tools: a resume replays the recorded names (kiterecall included); a failed list keeps them instead of sending none', async () => {
  let offered = ['notes'], fail = false
  const { root, calls, transport, member, remote } = await transportFixture({ mcpServers: () => ({ kiterecall: { command: 'recall' } }) })
  remote.seats.ingress.userTools = { callerReplace: true, list: async () => { if (fail) throw code('X'); return offered.map(name => ({ name })) } }
  remote.seats.recorded = async name => (await transport.readRuntimeLaunches())[name] ?? null
  try {
    let conflicts = 0
    const original = transport.client.call
    transport.client.call = async (name, args, options) => {
      if (name === 'agent_launch' && conflicts-- > 0) { calls.push({ name, args }); throw Object.assign(new Error('aiterm: AGENT_RESUME_CONFLICT: x'), { aitermResponseReturned: true }) }
      return original(name, args, options)
    }
    const launched = () => calls.filter(call => call.name === 'agent_launch').map(call => Object.keys(call.args.mcp_config.mcpServers))
    const same = ['kiterecall', 'notes', 'bellteam', 'call-bridge']
    await transport.wakeNow(member, { membersLease: 'L' })
    fail = true; calls.length = 0
    await transport.wakeNow(member, { membersLease: 'L' })
    assert.deepEqual(launched(), [same])
    fail = false; offered = ['notes', 'mail']; conflicts = 1; calls.length = 0
    await transport.wakeNow(member, { membersLease: 'L' })
    assert.deepEqual(launched(), [['kiterecall', 'notes', 'mail', 'bellteam', 'call-bridge'], same])
    assert.equal(calls.some(call => call.name === 'pty_close'), false)
    assert.deepEqual(Object.values(await transport.readRuntimeLaunches())[0].userMcp, ['notes'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('i5 Finding A: the terminal product server wins over a same-name user tool, at launch and on the saved resume attempt', async () => {
  const { root, calls, transport, member, remote } = await transportFixture({ mcpServers: () => ({ kitetab: { command: 'terminal-kitetab' } }) })
  let offered = ['kitetab', 'notes']
  remote.seats.ingress.userTools = { callerReplace: true, list: async () => offered.map(name => ({ name })) }
  remote.seats.recorded = async name => (await transport.readRuntimeLaunches())[name] ?? null
  try {
    let conflicts = 0
    const original = transport.client.call
    transport.client.call = async (name, args, options) => {
      if (name === 'agent_launch' && conflicts-- > 0) { calls.push({ name, args }); throw Object.assign(new Error('aiterm: AGENT_RESUME_CONFLICT: x'), { aitermResponseReturned: true }) }
      return original(name, args, options)
    }
    const launched = () => calls.filter(call => call.name === 'agent_launch').map(call => call.args.mcp_config.mcpServers)
    await transport.wakeNow(member, { membersLease: 'L' })
    offered = ['kitetab', 'notes', 'mail']; conflicts = 1
    await transport.wakeNow(member, { membersLease: 'L' })
    assert.equal(launched().length, 3)
    for (const servers of launched()) {
      assert.deepEqual(servers.kitetab, { command: 'terminal-kitetab' })
      assert.match(servers.notes.url, /\/user\/notes$/u)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a67: AGENT_RESUME_CONFLICT on agent_launch closes the hibernated record and launches fresh once', async () => {
  const { root, calls, transport, member } = await transportFixture()
  try {
    const k = keyFixture()
    transport.remoteSeats = k.seats
    let refuse = 1
    const client = transport.client, original = client.call
    client.call = async (name, args, options) => {
      if (name === 'agent_launch' && refuse-- > 0) { calls.push({ name, args }); throw Object.assign(new Error('aiterm: AGENT_RESUME_CONFLICT: 同名の休止席は…'), { aitermResponseReturned: true }) }
      return original(name, args, options)
    }
    assert.equal(await transport.wakeNow(member, { membersLease: 'L' }), 'bot-aaaa1111')
    const names = calls.map(call => call.name).filter(name => ['agent_launch', 'pty_close'].includes(name))
    assert.deepEqual(names, ['agent_launch', 'pty_close', 'agent_launch'])
    assert.equal(calls.find(call => call.name === 'pty_close').args.session_id, 'bot-aaaa1111')
    assert.equal(k.log.filter(entry => entry.op === 'issue').length, 2, 'the fresh launch gets its own seat credential')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a67: a refusal with no answer, or a stop before the close, closes nothing', async () => {
  for (const [error, admissionCheck, expected] of [
    [Object.assign(new Error('aiterm: AGENT_RESUME_CONFLICT: x'), { aitermResponseReturned: false }), undefined, 'AGENT_RESUME_CONFLICT'],
    [Object.assign(new Error('aiterm: AGENT_RESUME_CONFLICT: x'), { aitermResponseReturned: true }), 'stop', 'ADMISSION_CHANGED']]) {
    const { root, calls, transport, member } = await transportFixture()
    try {
      transport.remoteSeats = keyFixture().seats
      let launched = false
      const client = transport.client, original = client.call
      client.call = async (name, args, options) => {
        if (name === 'agent_launch') { calls.push({ name, args }); launched = true; throw error }
        return original(name, args, options)
      }
      await assert.rejects(transport.wakeNow(member, { membersLease: 'L',
        ...(admissionCheck ? { admissionCheck: () => { if (launched) throw code('ADMISSION_CHANGED') } } : {}) }),
        thrown => String(thrown.code ?? thrown.message).includes(expected))
      assert.equal(calls.filter(call => call.name === 'pty_close').length, 0)
      assert.equal(calls.filter(call => call.name === 'agent_launch').length, 1)
    } finally { await rm(root, { recursive: true, force: true }) }
  }
})

test('a532b2s2h: the transport hands the receipt session to the wait wrapper, so an ssh-shaped remote wait hands its transcript over', async () => {
  const { seats } = fixture()
  const reads = []
  seats.seatCommand = async process => process.executable === 'aiterm-transcript-read' ? (reads.push(process.args), { entries: [] }) : {}
  seats.launched(bot, { session_id: 'bot-aaaa1111', launch_id: 'a'.repeat(32) })
  const transport = new AitermTransport({ waitProcess: seats.waitProcess(async () => ({ outcome: 'done' })) })
  const receipt = { session_id: 'bot-aaaa1111', wait_process: { executable: 'ssh', args: ['-T', 'kite@mac', "/bin/sh -c 'exec \"$p\" --session bot-aaaa1111 --timeout 600 --cursor 3'"] } }
  assert.deepEqual(await transport.waitUntilDone(receipt), { outcome: 'done' })
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads.length, 1)
})

test('a532b2s2t: a remote launch result has launch_id null; forward takes the id from pty_observe, and says so when there is none', async () => {
  const { seats } = fixture()
  const observed = [], ingested = [], logs = []
  let observeAnswer = { structuredContent: { launch_id: 'b'.repeat(32) } }
  seats.route({ call: async (name, args) => { observed.push([name, args]); if (observeAnswer instanceof Error) throw observeAnswer; return observeAnswer } })
  seats.seatCommand = async process => {
    if (process.executable === 'aiterm-transcript-read') return { entries: ['{"a":1}\n'], cursor: { claudeSessionId: 'c1', offset: 8 } }
    ingested.push(JSON.parse(process.args.at(-1) ? process.args.slice(4).join('') : '{}'))
    return { status: 'ready', ackedCursor: { claudeSessionId: 'c1', offset: 8 } }
  }
  seats.launched(bot, { session_id: 'bot-aaaa1111', launch_id: null })
  const seat = seats.seats.get('bot-aaaa1111')
  assert.equal(seat.launchId, null)
  await seats.forward(seat)
  assert.deepEqual(observed[0], ['pty_observe', { session_id: 'bot-aaaa1111' }])
  assert.equal(ingested[0].launchId, 'b'.repeat(32))
  // No id from the seat: nothing is read, and the log names the reason.
  observeAnswer = new Error('gone'); ingested.length = 0
  const write = process.stderr.write; process.stderr.write = line => { logs.push(String(line)); return true }
  try { await seats.forward(seat) } finally { process.stderr.write = write }
  assert.equal(ingested.length, 0)
  assert.ok(logs.some(line => line.includes('transcript not read') && line.includes('NO_LAUNCH_ID')))
})

test('remote Codex seat route follows recorded mode only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-machine-route-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const member = { id: 'bot-codex-1', harness: 'codex', project: root, terminalId: 'macbook', projectRoot: '/work/app' }
  const cases = [
    ['fresh remote seat', null, 'codex-machine'],
    ['saved machine', { harness: 'codex-cli', machine: true }, 'codex-machine'],
    ['saved TUI', { harness: 'codex-cli' }, 'codex-cli'],
  ]
  for (const [label, saved, harness] of cases) await t.test(label, async t => {
    const { seats } = fixture(), calls = [], approvals = []
    const transport = new AitermTransport({ remoteSeats: seats, captureRuntime: async () => ({ generation: null }),
      runtimeLaunchesPath: join(root, `${label}.json`), client: { launchOptions: async () => ({}), async call(name, args) {
        if (name === 'pty_observe') return { structuredContent: { schema: 'aiterm.pty-observe-result.v1', session_id: args.session_id,
          exists: false, state: 'missing', launch_id: null } }
        if (name === 'stream_send') approvals.push(...args.lines.map(line => line.request.approvalPolicy))
        if (name !== 'agent_launch') return { structuredContent: { state: { effective: { mode: 'default', auto_approve: true } } } }
        calls.push(args)
        return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name,
          harness: args.harness, launch_id: 'a'.repeat(32), startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
      } } })
    t.after(() => transport.close())
    if (saved) transport.runtimeLaunches = { [member.id]: saved }
    await transport.wake(member)
    assert.deepEqual(calls.map(args => args.harness), [harness])
    if (!saved) assert.deepEqual(approvals, ['never'])
  })
})

test('Remote Antigravity requests Turbo and preserves the old receiver refusal', async t => {
  const { root, transport, member, remote } = await transportFixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  t.after(() => transport.close())
  const input = { ...member, harness: 'antigravity' }
  const launches = []
  let oldReceiver = false
  const action = '端末の Aiterm を更新してください。'
  transport.client.launchOptions = async () => ({})
  transport.client.call = async (name, args) => {
    assert.equal(name, 'agent_launch')
    launches.push(args)
    if (oldReceiver) throw Object.assign(code('REMOTE_AITERM_TOO_OLD'), {
      launchRefusal: { schema: 'aiterm.agent-launch-error.v1', harness: 'antigravity-machine', code: 'REMOTE_AITERM_TOO_OLD',
        phase: 'terminal', effect: 'not_started', session_created: false, action },
    })
    return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name,
      harness: args.harness, startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
  }
  assert.equal(await transport.wake(input), input.session)
  oldReceiver = true
  await assert.rejects(transport.wake(input), { code: 'REMOTE_AITERM_TOO_OLD', effect: 'not_started' })
  assert.equal(remote.seats.launchNotice(input).action, action)
  assert.deepEqual(launches.map(args => [args.harness, args.auto_approve]), [['antigravity-machine', true], ['antigravity-machine', true]])
  assert.deepEqual(launches[0].terminal, terminal)
  assert.equal(launches[0].cwd, input.projectRoot)
  assert.deepEqual(Object.keys(launches[0].mcp_config.mcpServers), ['bellteam', 'call-bridge'])
})

test('Cursor seat route follows recorded mode only: no hardcoded fixture, no forced read-only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cursor-machine-route-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const member = { id: 'bot-cursor-1', harness: 'cursor', project: root, terminalId: 'macbook', projectRoot: '/work/app' }
  const cases = [
    ['fresh remote seat', null, 'cursor-cli'],
    ['saved machine', { harness: 'cursor-cli', machine: true }, 'cursor-machine'],
    ['saved TUI', { harness: 'cursor-cli' }, 'cursor-cli'],
  ]
  for (const [label, saved, harness] of cases) await t.test(label, async t => {
    const { seats } = fixture(), calls = []
    const transport = new AitermTransport({ remoteSeats: seats, captureRuntime: async () => ({ generation: null }),
      runtimeLaunchesPath: join(root, `${label}.json`), client: { launchOptions: async () => ({}), async call(name, args) {
        assert.equal(name, 'agent_launch')
        calls.push(args)
        return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name,
          harness: args.harness, startup: { status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
      } } })
    t.after(() => transport.close())
    if (saved) transport.runtimeLaunches = { [member.id]: saved }
    await transport.wake(member)
    assert.deepEqual(calls.map(args => [args.harness, args.write_scope]), [[harness, undefined]])
  })
})

test('two-phase credential (ref): refused relaunch keeps live token, route, and user tools; resume-refusal retry retires abandoned token on activate', async t => {
  const { createSeatCredentials } = await import('../src/seat-credentials.mjs')
  const root = await mkdtemp(join(tmpdir(), 'remote-two-phase-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const credentials = createSeatCredentials({ path: join(root, 'seat-credentials.json') })
  const closedTools = []
  const ingress = { seatCredential: {
    async issue(request) { return { url: 'http://127.0.0.1:4183/api/seat-mcp', credentialRef: await credentials.issue(request) } },
    activate: ({ sessionName, ref }) => { closedTools.push(sessionName); return credentials.activate({ sessionName, ref }) },
    revoke: ({ sessionName, ref }) => { if (ref === undefined) closedTools.push(sessionName); return credentials.revoke({ sessionName, ...(ref !== undefined ? { ref } : {}) }) },
    reveal: ref => credentials.reveal(ref),
  } }
  const terminals = {
    connection: { async target(request) { return { terminal, cwd: request.projectRoot, accountOwner: 'owner' } } },
    watch() { return () => {} },
  }
  const seats = new RemoteSeats({ terminals, ingress, launchContext: async () => ({ text: 'RULES', revision: 'r1' }) })
  // Initial launch succeeds -> token1 is active and route is registered.
  const first = await seats.prepare(bot, launchArgs, { slot: '1st', harness: 'claude-code' })
  const token1 = (await first.privateEnv.resolve()).BELLTEAM_MCP_TOKEN
  seats.routes.add(launchArgs.session_name, bot.terminalId, { remote: { host: 'mac' }, forward: { id: 'f1' } })
  await first.activate()
  seats.launched(bot, { session_id: launchArgs.session_name, launch_id: 'a'.repeat(32) }, { route: { remote: { host: 'mac' } } })
  assert.equal((await credentials.verify(`Bearer ${token1}`)).sessionName, launchArgs.session_name)
  assert.equal(closedTools.length, 1)

  // Refused relaunch revokes only its own ref: live token, route, and user-tool hosts all stay intact.
  const failed = await seats.prepare(bot, launchArgs, { slot: '1st', harness: 'claude-code' })
  const token2 = (await failed.privateEnv.resolve()).BELLTEAM_MCP_TOKEN
  await failed.revoke()
  assert.equal(await credentials.verify(`Bearer ${token2}`), null)
  assert.equal((await credentials.verify(`Bearer ${token1}`)).sessionName, launchArgs.session_name)
  assert.equal(seats.routes.sessions.get(launchArgs.session_name), bot.terminalId)
  assert.equal(closedTools.length, 1)

  // Resume-refusal retry (wakeNow reprepare): first attempt fails with AGENT_RESUME_FAILED, pty_close revokes all,
  // reprepare issues token4 and fresh launch succeeds -> activate promotes token4 and retires abandoned tokens.
  let launches = 0
  const seenTokens = []
  const client = seats.route({
    async launchOptions() { return {} },
    async call(name, args, options) {
      if (name === 'agent_launch') {
        launches += 1
        seenTokens.push((await options.privateEnv.resolve()).BELLTEAM_MCP_TOKEN)
        if (launches === 1) throw Object.assign(code('AGENT_RESUME_FAILED'), { aitermResponseReturned: true, effect: 'not_started' })
        return { structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name, launch_id: 'b'.repeat(32), startup: { status: 'ready' } } }
      }
      if (name === 'pty_close') return { isError: false, structuredContent: { outcome: 'closed' } }
      return { structuredContent: {} }
    },
  })
  const member = { ...bot, harness: 'claude', project: root, session: launchArgs.session_name }
  const transport = new AitermTransport({ remoteSeats: seats, client, captureRuntime: async () => ({ generation: null }) })
  t.after(() => transport.close())
  await transport.wake(member)
  assert.equal(launches, 2)
  assert.equal(seenTokens.length, 2)
  assert.equal(await credentials.verify(`Bearer ${token1}`), null)
  assert.equal(await credentials.verify(`Bearer ${seenTokens[0]}`), null, 'abandoned pre-retry token is retired')
  assert.equal((await credentials.verify(`Bearer ${seenTokens[1]}`)).sessionName, launchArgs.session_name, 'fresh launch token is active')
})

test('a non-Codex launch removes the old rules file by members mark; Codex, forks and a failed removal never stop it', async () => {
  const run = async ({ harness = 'claude-code', remove = async () => ({ reason: null, removed: true }), mark = 'MARK' } = {}) => {
    const { seats } = fixture()
    const asked = []
    seats.terminals.connection.removeInstructions = async request => { asked.push(request); return remove() }
    seats.launchContext = async () => ({ text: 'RULES', revision: 'r1', ...(mark ? { staticMark: mark } : {}) })
    const prepared = await seats.prepare(bot, { ...launchArgs, harness }, { harness })
    assert.equal(prepared.args.append_system_prompt, 'RULES')
    return asked
  }
  assert.deepEqual(await run(), [{ terminalId: bot.terminalId, botId: bot.id, containing: 'MARK' }])
  assert.equal((await run({ harness: 'codex-cli' })).length, 0)
  assert.equal((await run({ mark: null })).length, 0)
  assert.equal((await run({ remove: async () => ({ reason: 'TERMINAL_TIMEOUT' }) })).length, 1)
  assert.equal((await run({ remove: async () => { throw code('INVALID_PROJECT_INSTRUCTIONS') } })).length, 1)
  const fork = fixture()
  fork.seats.terminals.connection.removeInstructions = async () => assert.fail('a fork never removes')
  fork.seats.launchContext = async () => ({ text: 'RULES', revision: 'r1', staticMark: 'MARK' })
  fork.seats.seatOf = async () => ({ botId: bot.id, terminalId: bot.terminalId, projectRoot: '/Users/quo/other' })
  await fork.seats.prepare(bot, { ...launchArgs, fork_from: { session_id: 'parent' } }, { harness: 'claude-code', kind: 'fork' })
})

test('remote Codex Turbo launch sets mcp_config approve:true only when terminal Aiterm >= 0.70.221', async () => {
  const run = async ({ harness = 'codex-machine', runtimeMode = 'turbo', aitermVersion = '0.70.221' } = {}) => {
    const { seats } = fixture()
    seats.terminals.connection.target = async () => ({
      terminal: { ref: 'term-ref', target: { host: 'host', user: 'user' } },
      cwd: '/Users/quo/bot',
      accountOwner: 'owner',
      mcpServers: { kitetab: { type: 'http', url: 'http://127.0.0.1:9/kitetab' } },
      ...(aitermVersion ? { aitermVersion } : {}),
    })
    seats.ingress.userTools = { callerReplace: true, list: async () => [{ name: 'notes' }] }
    const prepared = await seats.prepare({ ...bot, runtimeMode }, { ...launchArgs, harness }, { harness: 'codex-cli' })
    return { initial: prepared.args.mcp_config.mcpServers, rebuilt: (await prepared.configFor({ kitetab: { type: 'http', url: 'http://127.0.0.1:9/kitetab' } }, ['notes'])).mcpServers }
  }
  for (const harness of ['codex-cli', 'codex-machine']) {
    const { initial, rebuilt } = await run({ harness })
    for (const servers of [initial, rebuilt]) {
      assert.deepEqual(Object.keys(servers).sort(), ['bellteam', 'call-bridge', 'kitetab', 'notes'])
      for (const [name, def] of Object.entries(servers)) assert.equal(def.approve, true, `${harness}:${name}`)
    }
  }
  for (const opts of [
    { runtimeMode: 'supervised', aitermVersion: '0.70.221' },
    { runtimeMode: 'turbo', aitermVersion: '0.70.220' },
    { runtimeMode: 'turbo', aitermVersion: null },
    { harness: 'claude-code', runtimeMode: 'turbo', aitermVersion: '0.70.221' },
  ]) {
    const { initial } = await run(opts)
    for (const [name, def] of Object.entries(initial)) assert.equal(Object.hasOwn(def, 'approve'), false, `${JSON.stringify(opts)}:${name}`)
  }
})
