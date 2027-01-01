import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createBellTeamServer } from '../src/http-server.mjs'
import { createSecretUse } from '../src/secret-use.mjs'
import { usageToolHandlers } from '../src/usage/mcp-tools.mjs'
import { forkWritesProject } from '../src/mcp-tools.mjs'

test('use_secret hands the requester its own submitted value on its seat command stdin and masks it in the reply', async () => {
  const items = { mine: { botId: 'bot-a', status: 'submitted', oneTime: true }, other: { botId: 'bot-b', status: 'submitted' }, open: { botId: 'bot-a', status: 'pending' }, gone: { botId: 'bot-a', status: 'cancelled' } }
  const runs = [], resolved = []
  const use = createSecretUse({ secretRequests: { get: id => items[id], resolveValue: async id => { resolved.push(id); return 'tok-123\n' } },
    projectPath: id => `/srv/bots/${id}`,
    runner: project => async (command, args, options) => {
      runs.push({ project, command, args, input: options.input, acceptNonzero: options.acceptNonzero })
      return { stdout: 'got tok-123\n', stderr: 'echo tok-123\n\n', code: 3, signal: null }
    } })
  const result = await use('mine', { botId: 'bot-a', command: '/bin/sh', args: ['-c', 'cat'] })
  assert.deepEqual(runs, [{ project: '/srv/bots/bot-a', command: '/bin/sh', args: ['-c', 'cat'], input: 'tok-123\n', acceptNonzero: true }])
  assert.deepEqual(result, { exitCode: 3, signal: null, stdout: 'got [secret]\n', stderr: 'echo [secret]\n\n', oneTime: true })
  await assert.rejects(use('other', { botId: 'bot-a', command: 'true' }), { code: 'SECRET_REQUEST_NOT_FOUND' })
  await assert.rejects(use('open', { botId: 'bot-a', command: 'true' }), { code: 'SECRET_REQUEST_PENDING', status: 409 })
  await assert.rejects(use('gone', { botId: 'bot-a', command: 'true' }), { code: 'SECRET_REQUEST_CLOSED', status: 409 })
  await assert.rejects(use('mine', { botId: 'bot-a', command: '' }), { code: 'SECRET_USE_COMMAND_INVALID' })
  await assert.rejects(use('mine', { botId: 'bot-a', command: 'true', args: ['a\0'] }), { code: 'SECRET_USE_COMMAND_INVALID' })
  assert.deepEqual(resolved, ['mine'])

  const calls = []
  await usageToolHandlers.use_secret({ args: { requestId: 'mine', command: 'gh' }, from: 'bot-a', useSecret: async (...value) => calls.push(value) })
  assert.deepEqual(calls, [['mine', { command: 'gh', args: [] }]])
  assert.equal(forkWritesProject('use_secret', { requestId: 'mine', command: 'gh' }), true)
})

test('internal /use binds the user to the resolved seat, ignores a spoofed body botId and refuses a fork', async t => {
  const bots = new Map([['bot-a', { id: 'bot-a' }], ['bot-b', { id: 'bot-b' }]])
  const calls = []
  const server = createBellTeamServer({ bots, rooms: new Map(), internal: true, authorize: () => true, store: { timeline: async () => [], watch: async () => () => {} },
    transport: { forkSeat: async name => name === 'bot-a-fork-0123456789ab' ? { botId: 'bot-a', forkId: 'f' } : null },
    secretRequests: { get: () => { throw new Error('unused') }, useValue: async (id, input) => { calls.push([id, input]); return { exitCode: 0 } } } })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const use = seat => fetch(`http://127.0.0.1:${server.address().port}/api/secret-requests/0a1b/use`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(seat ? { 'x-bellteam-seat': seat } : {}) }, body: JSON.stringify({ botId: 'bot-b', command: 'true', args: ['x'] }) })
  const own = await use('bot-a')
  assert.equal(own.status, 200)
  assert.deepEqual(calls, [['0a1b', { command: 'true', args: ['x'], botId: 'bot-a' }]])
  const unresolved = await use(null)
  assert.deepEqual([unresolved.status, (await unresolved.json()).error], [403, 'BELLTEAM_SEAT_UNRESOLVED'])
  const fork = await use('bot-a-fork-0123456789ab')
  assert.deepEqual([fork.status, (await fork.json()).error], [403, 'FORK_PROJECT_WRITE_REFUSED'])
  assert.equal(calls.length, 1)
})

test('use_secret for a Bot with a terminalId runs on its terminal with the value as stdin only; others stay local; no port refuses', async () => {
  const items = { mine: { botId: 'bot-r', status: 'submitted', oneTime: true }, loc: { botId: 'bot-l', status: 'submitted' } }
  const calls = [], local = []
  const members = { 'bot-r': { terminalId: 'rabbit', projectRoot: '/home/k/BellTeam/r' } }
  const make = terminals => createSecretUse({ secretRequests: { get: id => items[id], resolveValue: async () => 'tok-9\n' }, projectPath: id => `/srv/bots/${id}`,
    runner: project => async (command, args, options) => { local.push([project, command, options.input]); return { stdout: '', stderr: '', code: 0, signal: null } },
    terminals, memberTerminal: async botId => members[botId] ?? null })
  const use = make({ runOnTerminalStdin: async request => { calls.push(request); return { exitCode: 2, stdout: 'x tok-9', stderr: 'y' } } })
  assert.deepEqual(await use('mine', { botId: 'bot-r', command: 'adb', args: ['shell'] }), { exitCode: 2, signal: null, stdout: 'x [secret]', stderr: 'y', oneTime: true })
  assert.deepEqual(calls, [{ botId: 'bot-r', terminalId: 'rabbit', cwd: '/home/k/BellTeam/r', command: 'adb', args: ['shell'], stdin: 'tok-9\n', timeoutMs: 600000 }])
  assert.deepEqual(local, []) // the container never ran it
  await use('loc', { botId: 'bot-l', command: 'true' })
  assert.deepEqual(local, [['/srv/bots/bot-l', 'true', 'tok-9\n']]); assert.equal(calls.length, 1)
  await assert.rejects(make(null)('mine', { botId: 'bot-r', command: 'adb' }), { code: 'SECRET_USE_UNAVAILABLE', status: 503 })
  assert.equal(local.length, 1)

  // A terminal clone runs in its own folder; once the member left that terminal it is refused, never run elsewhere.
  const cwd = '/home/k/BellTeam/r/work/.clones/0123456789ab'
  await use('mine', { botId: 'bot-r', command: 'adb', cwd, terminalId: 'rabbit' })
  assert.deepEqual([calls.at(-1).terminalId, calls.at(-1).cwd], ['rabbit', cwd])
  await assert.rejects(use('mine', { botId: 'bot-r', command: 'adb', cwd, terminalId: 'fox' }), { code: 'TERMINAL_NOT_REGISTERED', status: 409 })
  await assert.rejects(use('loc', { botId: 'bot-l', command: 'adb', cwd, terminalId: 'fox' }), { code: 'TERMINAL_NOT_REGISTERED', status: 409 })
  assert.deepEqual([calls.length, local.length], [2, 1])
})
