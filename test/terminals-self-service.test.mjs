import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTerminalsCore } from '../src/terminals/core.mjs'
import { until, fakeNative } from './helpers/terminals-native-double.mjs'

// Self-service step 3 (terminals README "Self-service registration and assignment"): check evidence reasons,
// provisioning, folder inspect/create and the one-time login password -> authorize-key.
const nativeHandle = 'a9b2c3d4-1234-4234-8234-123456789abc'
const loginA = 'b1b2c3d4-1234-4234-8234-123456789abc'
const loginB = 'b2b2c3d4-1234-4234-8234-123456789abc'
const mac = { terminalId: 'owner-macbook', host: '192.168.1.12', user: 'kite', os: 'macos', accountOwner: 'owner' }

function fakeCredentials() {
  const listeners = new Set()
  const calls = []
  const ids = [loginA, loginB]
  let next = 0
  const consumed = new Set()
  return {
    calls,
    emit(event) { for (const listener of listeners) listener(event) },
    async requestTerminalKey(input) { calls.push({ op: 'request', purpose: input.purpose, os: input.os }); return { secretRequest: { id: ids[next++ % ids.length], label: input.label, inputOptions: { preferred: 'stored' } } } },
    watchCredentials(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    async unbind(ref, scope) { calls.push({ op: 'unbind', ref, purpose: scope.purpose }) },
    credential(ref) { return { handle: ref, revision: 1, available: true } },
    async withResolved(ref, context, consume) {
      if (context.purpose === 'terminal.login') {
        // Mika #855: revoked first, consumed once.
        if (consumed.has(ref)) throw Object.assign(new Error('closed'), { code: 'SECRET_REQUEST_CLOSED' })
        consumed.add(ref)
        calls.push({ op: 'consume', ref })
        return consume('correct horse')
      }
      return consume({ nativeKeyRef: 'native-binding', revision: 3 })
    }
  }
}

async function setup(t, native = fakeNative()) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'terminals-self-service-'))
  t.after(() => rm(stateRoot, { recursive: true, force: true }))
  const credentials = fakeCredentials()
  const core = createTerminalsCore({ stateRoot, credentials, adapter: native })
  t.after(() => core.close())
  return { core, native, credentials, stateRoot }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 10))

test('check passes evidence reasons with a fix, and provisions a Mac without Aiterm once', async t => {
  const { core, native } = await setup(t)
  await core.registry.put({ ...mac, sshKeyRef: nativeHandle })

  native.connectError = Object.assign(new Error('x'), { code: 'CONNECTION_REFUSED' })
  const refused = await core.reachability.check('owner-macbook')
  assert.equal(refused.reason, 'CONNECTION_REFUSED')
  assert.match(refused.action, /リモートログイン/)
  native.connectError = Object.assign(new Error('x'), { code: 'AUTH_FAILED' })
  assert.match((await core.reachability.check('owner-macbook')).action, /このMacにこの鍵を入れる/)

  // Missing Aiterm: provision once, then reopen once.
  let opens = 0
  const connect = native.connect
  native.connectError = undefined
  native.connect = async request => { if (opens++ === 0) throw Object.assign(new Error('x'), { code: 'REMOTE_AITERM_UNAVAILABLE' }); return connect(request) }
  assert.equal((await core.reachability.check('owner-macbook')).reachable, true)
  assert.deepEqual(native.calls.filter(c => c.op === 'provision'), [{ op: 'provision', ref: 'native-binding' }])

  // Provision failure keeps the original reason.
  native.connect = async () => { throw Object.assign(new Error('x'), { code: 'REMOTE_AITERM_TOO_OLD' }) }
  native.provision = async () => { throw Object.assign(new Error('x'), { code: 'PROVISION_FAILED' }) }
  assert.equal((await core.reachability.check('owner-macbook')).reason, 'REMOTE_AITERM_TOO_OLD')
})

test('folder: inspect, create on request, permission refusal and availability as reasons', async t => {
  const { core, native } = await setup(t)
  await core.registry.put({ ...mac, sshKeyRef: nativeHandle })
  const path = '/Users/kite/BellTeam/crust'
  assert.throws(() => core.folder({ terminalId: 'owner-macbook', path: 'BellTeam/crust' }), { code: 'INVALID_PATH' })
  assert.throws(() => core.folder({ terminalId: 'owner-macbook', path: '/Users/kite/../x' }), { code: 'INVALID_PATH' })

  native.pathResult = () => ({ exists: false, directory: false, writable: false })
  const missing = await core.folder({ terminalId: 'owner-macbook', path })
  assert.equal(missing.reason, 'FOLDER_MISSING')
  assert.ok(missing.action)
  native.pathResult = op => (op === 'make_dir' ? { exists: true, directory: true, writable: true } : { exists: false, directory: false, writable: false })
  const created = await core.folder({ terminalId: 'owner-macbook', path, create: true })
  assert.deepEqual([created.reason, created.exists, created.directory, created.writable], [null, true, true, true])
  assert.deepEqual(native.calls.filter(c => c.op === 'command' && c.command === 'make_dir').map(c => c.args), [{ path }])

  native.pathResult = () => { throw Object.assign(new Error('x'), { code: 'FOLDER_NOT_PERMITTED' }) }
  assert.equal((await core.folder({ terminalId: 'owner-macbook', path: '/Users/kite/Documents/app' })).reason, 'FOLDER_NOT_PERMITTED')
  native.connectError = Object.assign(new Error('x'), { code: 'UNREACHABLE' })
  assert.equal((await core.folder({ terminalId: 'owner-macbook', path })).reason, 'UNREACHABLE', 'same evidence reason as check')
  assert.equal((await core.folder({ terminalId: 'nope', path })).reason, 'TERMINAL_NOT_FOUND')
})

test('workspaceRoot: OS default, stored override, native-form validation and a revision bump', async t => {
  const { core } = await setup(t)
  const pc = { ...mac, terminalId: 'owner-pc', user: 'kite_', os: 'windows' }
  const linux = { ...mac, terminalId: 'lab', user: 'lab', os: 'linux' }
  assert.equal((await core.registry.put(mac)).workspaceRoot, '/Users/kite/BellTeam')
  assert.equal((await core.registry.put(pc)).workspaceRoot, 'C:\\Users\\kite_\\BellTeam')
  assert.equal((await core.registry.put(linux)).workspaceRoot, '/home/lab/BellTeam')
  await assert.rejects(core.registry.put({ ...mac, terminalId: 'bad-1', workspaceRoot: 'C:\\BellTeam' }), { code: 'INVALID_TERMINAL' })
  await assert.rejects(core.registry.put({ ...pc, terminalId: 'bad-2', workspaceRoot: '/Users/kite/BellTeam' }), { code: 'INVALID_TERMINAL' })
  await assert.rejects(core.registry.put({ ...mac, terminalId: 'bad-3', workspaceRoot: '/Users/kite/../x' }), { code: 'INVALID_TERMINAL' })
  await assert.rejects(core.registry.put({ ...mac, terminalId: 'bad-4', workspaceRoot: '/' }), { code: 'INVALID_TERMINAL' })
  const before = (await core.registry.get('owner-macbook')).revision
  const moved = await core.registry.put({ terminalId: 'owner-macbook', workspaceRoot: '/Volumes/Work/BellTeam' })
  assert.deepEqual([moved.workspaceRoot, moved.revision > before], ['/Volumes/Work/BellTeam', true])
  assert.equal((await core.registry.put({ terminalId: 'owner-macbook', workspaceRoot: '' })).workspaceRoot, '/Users/kite/BellTeam', 'empty returns to the default')
  assert.equal((await core.registry.put({ ...mac, terminalId: 'mac-2', workspaceRoot: '' })).workspaceRoot, '/Users/kite/BellTeam')
  const seen = []
  const stop = core.watchWorkspaceRoot(event => seen.push(event.terminalId))
  await core.registry.put({ terminalId: 'mac-2', workspaceRoot: '/Volumes/Work/BellTeam' })
  await core.registry.put({ terminalId: 'mac-2', accountOwner: 'terminal-owner' })
  await core.registry.put({ terminalId: 'mac-2', workspaceRoot: '/Volumes/Work/BellTeam' })
  await core.registry.put({ terminalId: 'mac-2', user: 'kite2', workspaceRoot: '' })
  await core.registry.remove('mac-2')
  stop()
  await core.registry.remove('lab')
  assert.deepEqual(seen, ['mac-2', 'mac-2', 'mac-2'], 'root change, default change by user, removal; not an unrelated edit or the same root; none after unsubscribe')
})

test('workspace: Git ancestor refused, else bots/<botId> layout and shared made parents first on Mac and Windows', async t => {
  const { core, native } = await setup(t)
  await core.registry.put({ ...mac, sshKeyRef: nativeHandle })
  native.pathResult = (op, { path }) => ({ exists: !/[/\\]\.git$/.test(path), directory: true, writable: true })
  const root = '/Users/kite/BellTeam'
  const made = () => native.calls.filter(c => c.op === 'command' && c.command === 'make_dir').map(c => c.args.path)
  assert.throws(() => core.workspace({ terminalId: 'owner-macbook', botId: 'a/b' }), { code: 'INVALID_BOT_ID' })

  const ok = await core.workspace({ terminalId: 'owner-macbook', botId: 'bot-1' })
  const bot = `${root}/bots/bot-1`
  assert.deepEqual([ok.reason, ok.workspaceRoot, ok.botDir], [null, root, { path: bot, docs: `${bot}/docs`, work: `${bot}/work`, environment: `${bot}/environment`, assets: `${bot}/assets`, characterSheet: `${bot}/assets/character-sheet`, shared: `${root}/shared`, ready: true }])
  assert.deepEqual(made(), [root, `${root}/bots`, `${root}/shared`, bot, `${bot}/docs`, `${bot}/work`, `${bot}/environment`, `${bot}/assets`, `${bot}/assets/character-sheet`])
  const probed = native.calls.filter(c => c.command === 'path_status').map(c => c.args.path)
  assert.deepEqual(probed, [`${root}/.git`, '/Users/kite/.git', '/Users/.git', '/.git'], 'the whole ancestor chain')

  native.calls.length = 0
  native.pathResult = (op, { path }) => ({ exists: path === '/Users/.git', directory: true, writable: true })
  const inside = await core.workspace({ terminalId: 'owner-macbook', botId: 'bot-1' })
  assert.deepEqual([inside.reason, made(), inside.botDir], ['FOLDER_INSIDE_GIT_REPO', [], undefined])
  assert.ok(inside.action)

  native.calls.length = 0
  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: true, writable: !path.endsWith('/work') })
  const stuck = await core.workspace({ terminalId: 'owner-macbook', botId: 'bot-1' })
  assert.deepEqual([stuck.reason, stuck.botDir.ready], ['FOLDER_NOT_WRITABLE', false])

  native.calls.length = 0
  native.pathResult = (op, { path }) => ({ exists: false, directory: false, writable: false })
  assert.equal((await core.workspace({ terminalId: 'owner-macbook' })).reason, null, 'no botId: only the Git guard')
  assert.deepEqual(made(), [])

  await core.registry.put({ ...mac, terminalId: 'owner-pc', host: '192.168.1.20', user: 'kite_', os: 'windows', sshKeyRef: nativeHandle })
  native.calls.length = 0
  native.pathResult = (op, { path }) => ({ exists: !/[/\\]\.git$/.test(path), directory: true, writable: true })
  const w = await core.workspace({ terminalId: 'owner-pc', botId: 'bot-1' })
  const wroot = 'C:\\Users\\kite_\\BellTeam'
  assert.deepEqual([w.reason, w.botDir.path, w.botDir.characterSheet, w.botDir.shared], [null, `${wroot}\\bots\\bot-1`, `${wroot}\\bots\\bot-1\\assets\\character-sheet`, `${wroot}\\shared`])
  assert.deepEqual(native.calls.filter(c => c.command === 'path_status').map(c => c.args.path), [`${wroot}\\.git`, 'C:\\Users\\kite_\\.git', 'C:\\Users\\.git', 'C:\\.git'])
  assert.equal((await core.workspace({ terminalId: 'nope', botId: 'bot-1' })).reason, 'TERMINAL_NOT_FOUND')
})

test('save-time workspaceRoot check: inside a Git work tree or a file in the way is refused with nothing saved; unreachable or unchanged saves unchecked (h01)', async t => {
  const { core, native } = await setup(t)
  await core.registry.put({ ...mac, sshKeyRef: nativeHandle })
  const saved = async () => (await core.registry.get('owner-macbook')).workspaceRoot
  const statuses = () => native.calls.filter(c => c.command === 'path_status').length
  native.pathResult = (op, { path }) => ({ exists: path === '/Users/kite/Projects/.git', directory: true, writable: true })
  const inside = await core.registry.put({ terminalId: 'owner-macbook', workspaceRoot: '/Users/kite/Projects/app/BellTeam' }).catch(error => error)
  assert.deepEqual([inside.code, inside.status, typeof inside.action], ['FOLDER_INSIDE_GIT_REPO', 409, 'string'])
  assert.equal(await saved(), '/Users/kite/BellTeam', 'nothing was saved')

  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: false, writable: true })
  assert.equal((await core.registry.put({ terminalId: 'owner-macbook', workspaceRoot: '/Users/kite/file' }).catch(error => error)).code, 'FOLDER_NOT_DIRECTORY')

  native.pathResult = (op, { path }) => ({ exists: !path.endsWith('/.git'), directory: true, writable: true })
  assert.equal((await core.registry.put({ terminalId: 'owner-macbook', workspaceRoot: '/Volumes/Work/BellTeam' })).workspaceRoot, '/Volumes/Work/BellTeam')

  const before = statuses()
  await core.registry.put({ terminalId: 'owner-macbook', workspaceRoot: '/Volumes/Work/BellTeam' })
  assert.equal(statuses(), before, 'an unchanged root is not probed again')

  native.connectError = Object.assign(new Error('x'), { code: 'UNREACHABLE' })
  native.pathResult = () => ({ exists: true, directory: true, writable: true })
  assert.equal((await core.registry.put({ terminalId: 'owner-macbook', workspaceRoot: '/Volumes/Other/BellTeam' })).workspaceRoot, '/Volumes/Other/BellTeam', 'asleep: saved unchecked')
})

test('authorize: no password before trust; one consume to authorize-key; stale or superseded cards are dropped', async t => {
  const { core, native, credentials } = await setup(t)
  await core.registry.put({ terminalId: 'friend-mac', host: '192.168.1.40', user: 'yui', os: 'macos', accountOwner: 'terminal-owner' })
  await assert.rejects(core.keys.authorize('friend-mac'), { code: 'HOST_TRUST_MISSING', status: 409 })
  assert.equal(credentials.calls.some(c => c.op === 'request'), false, 'no card before trust')

  await core.registry.put({ ...mac, sshKeyRef: nativeHandle })
  const { secretRequest } = await core.keys.authorize('owner-macbook')
  assert.deepEqual(credentials.calls.at(-1), { op: 'request', purpose: 'terminal.login', os: 'macos' }, 'os picks the per-OS card (Mika #1060)')
  assert.equal((await core.registry.get('owner-macbook')).keyAuthorizationPending, true)

  // An event for another request is dropped (Mika value unbound), the pending one is consumed once.
  credentials.emit({ terminalId: 'owner-macbook', purpose: 'terminal.login', handle: 'h-other', revision: 1, available: true, requestId: 'other' })
  credentials.emit({ terminalId: 'owner-macbook', purpose: 'terminal.login', handle: 'h-login', revision: 1, available: true, requestId: secretRequest.id })
  await until(async () => !(await core.registry.get('owner-macbook')).keyAuthorizationPending)
  assert.deepEqual(credentials.calls.filter(c => c.op === 'unbind').map(c => c.ref), ['h-other'])
  assert.deepEqual(native.calls.filter(c => c.op === 'authorizeKey'), [{ op: 'authorizeKey', ref: 'native-binding', passwordLength: 13 }])
  const after = await core.registry.get('owner-macbook')
  assert.equal(after.keyAuthorizationPending, false)
  assert.deepEqual([after.keyAuthorization.requestId, after.keyAuthorization.outcome], [secretRequest.id, 'AUTHORIZED'])
  assert.equal(JSON.stringify(after).includes('correct horse'), false)

  // Wrong password: Aiterm's code becomes the outcome; a target change before submit drops the card unconsumed.
  native.authorizeKey = async () => { throw Object.assign(new Error('x'), { code: 'PASSWORD_REJECTED' }) }
  const second = await core.keys.authorize('owner-macbook')
  credentials.emit({ terminalId: 'owner-macbook', purpose: 'terminal.login', handle: 'h2', revision: 1, available: true, requestId: second.secretRequest.id })
  await until(async () => !(await core.registry.get('owner-macbook')).keyAuthorizationPending)
  assert.equal((await core.registry.get('owner-macbook')).keyAuthorization.outcome, 'PASSWORD_REJECTED')

  const third = await core.keys.authorize('owner-macbook')
  await core.registry.put({ terminalId: 'owner-macbook', user: 'kite2' })
  credentials.emit({ terminalId: 'owner-macbook', purpose: 'terminal.login', handle: 'h3', revision: 1, available: true, requestId: third.secretRequest.id })
  await until(async () => !(await core.registry.get('owner-macbook')).keyAuthorizationPending)
  assert.equal((await core.registry.get('owner-macbook')).keyAuthorization.outcome, 'TERMINAL_CHANGED')
  assert.equal(credentials.calls.some(c => c.op === 'consume' && c.ref === 'h3'), false)
  assert.ok(credentials.calls.some(c => c.op === 'unbind' && c.ref === 'h3'))
})

test('folders: picker lists subfolders from home, opens one, and reports missing, permission and availability as reasons', async t => {
  const { core, native } = await setup(t)
  await core.registry.put({ ...mac, sshKeyRef: nativeHandle })
  assert.throws(() => core.folders({ terminalId: 'owner-macbook', path: 'Developer' }), { code: 'INVALID_PATH' })

  const home = await core.folders({ terminalId: 'owner-macbook' })
  assert.deepEqual([home.reason, home.home, home.path, home.parent, home.truncated], [null, '/Users/kite', '/Users/kite', '/Users', false])
  assert.deepEqual(home.entries, [{ name: 'BellTeam', path: '/Users/kite/BellTeam' }, { name: 'Developer', path: '/Users/kite/Developer' }])
  assert.deepEqual(native.calls.filter(c => c.command === 'list_dirs').map(c => c.args), [{}], 'home = no path')

  native.listResult = ({ path }) => ({ op: 'list_dirs', home: '/Users/kite', path, entries: [{ name: '.git' }, { name: 'a/b' }, { name: 'app' }], truncated: false })
  const sub = await core.folders({ terminalId: 'owner-macbook', path: '/Users/kite/Developer' })
  assert.deepEqual([sub.path, sub.parent, sub.entries], ['/Users/kite/Developer', '/Users/kite', [{ name: 'app', path: '/Users/kite/Developer/app' }]], 'hidden and malformed names left out')
  native.listResult = () => ({ op: 'list_dirs', home: '/', path: '/', entries: Array.from({ length: 501 }, (_, i) => ({ name: `d${i}` })), truncated: false })
  const root = await core.folders({ terminalId: 'owner-macbook', path: '/' })
  assert.deepEqual([root.parent, root.entries.length, root.entries[0].path, root.truncated], [null, 500, '/d0', true])

  native.listResult = () => ({ op: 'list_dirs', exists: false, directory: false })
  assert.equal((await core.folders({ terminalId: 'owner-macbook', path: '/Users/kite/gone' })).reason, 'FOLDER_MISSING')
  native.listResult = () => { throw Object.assign(new Error('x'), { code: 'FOLDER_NOT_PERMITTED' }) }
  const denied = await core.folders({ terminalId: 'owner-macbook', path: '/Users/kite/Desktop' })
  assert.deepEqual([denied.reason, denied.entries], ['FOLDER_NOT_PERMITTED', []])
  native.listResult = () => { throw Object.assign(new Error('x'), { code: 'COMMAND_FAILED' }) }
  const broken = await core.folders({ terminalId: 'owner-macbook' })
  assert.deepEqual([broken.reason, broken.entries], ['COMMAND_FAILED', []], 'a reached terminal is not reported unreachable')
  assert.match(broken.action, /つながりましたが.*COMMAND_FAILED/)
  assert.ok(denied.action)
  native.connectError = Object.assign(new Error('x'), { code: 'UNREACHABLE' })
  const offline = await core.folders({ terminalId: 'owner-macbook' })
  assert.deepEqual([offline.reason, offline.entries, offline.home], ['UNREACHABLE', [], null], 'offline is a reason, not an empty folder')
  assert.match(offline.action, /Macが起きて/)
  assert.equal((await core.folders({ terminalId: 'nope' })).reason, 'TERMINAL_NOT_FOUND')
})

test('Windows and Linux: native path forms for the picker, the folder check and the launch target', async t => {
  const { isTerminalPath, parentPath } = await import('../src/terminals/paths.mjs')
  for (const [os, path, ok] of [['windows', 'C:\\', true], ['windows', 'C:\\Users\\kite_', true], ['windows', 'C:/Users', false], ['windows', 'C:\\Users\\', false],
    ['windows', 'C:\\a\\..\\b', false], ['windows', '/home/kite', false], ['linux', '/home/kite', true], ['linux', 'C:\\Users', false], ['linux', '/home/', false]])
    assert.equal(isTerminalPath(os, path), ok, `${os} ${path}`)
  assert.deepEqual([parentPath('windows', 'C:\\Users'), parentPath('windows', 'C:\\'), parentPath('linux', '/home')], ['C:\\', null, '/'])

  const { core, native } = await setup(t)
  await core.registry.put({ ...mac, terminalId: 'fox', os: 'windows', user: 'kite_', sshKeyRef: nativeHandle })
  native.listResult = () => ({ op: 'list_dirs', home: 'C:\\Users\\kite_', path: 'C:\\Users\\kite_', entries: [{ name: 'Developer' }, { name: 'a\\b' }, { name: 'c:' }], truncated: false })
  const home = await core.folders({ terminalId: 'fox' })
  assert.deepEqual([home.reason, home.home, home.parent, home.entries], [null, 'C:\\Users\\kite_', 'C:\\Users', [{ name: 'Developer', path: 'C:\\Users\\kite_\\Developer' }]])
  await assert.rejects(core.folders({ terminalId: 'fox', path: '/Users/kite' }), { code: 'INVALID_PATH' }, 'a POSIX path is not a Windows folder')
  native.connectError = Object.assign(new Error('x'), { code: 'CONNECTION_REFUSED' })
  assert.match((await core.folders({ terminalId: 'fox' })).action, /OpenSSH/)
  native.connectError = null
  await assert.rejects(core.connection.target({ terminalId: 'fox', memberId: 'm', projectRoot: '/Users/kite/app', harness: 'claude-code' }), { code: 'TARGET_MISMATCH' })
  native.connectError = Object.assign(new Error('x'), { code: 'TERMINAL_OS_MISMATCH' })
  const wrongOs = await core.reachability.check('fox')
  assert.deepEqual([wrongOs.reachable, wrongOs.reason], [false, 'TERMINAL_OS_MISMATCH'])
  assert.match(wrongOs.action, /OSを直して/)
})

test('HTTP: authorize and folder routes refuse secrets and malformed bodies', async t => {
  const { createTerminalsApi } = await import('../src/http-terminals-api.mjs')
  const { Readable } = await import('node:stream')
  const { core } = await setup(t)
  await core.registry.put({ ...mac, sshKeyRef: nativeHandle })
  const api = createTerminalsApi({ terminals: () => core, internal: false })
  const call = async (method, path, body) => {
    const request = Readable.from(body ? [Buffer.from(body)] : [])
    Object.assign(request, { method, headers: {} })
    let status, payload
    const response = { writeHead(code) { status = code }, setHeader() {}, end(text) { payload = JSON.parse(text) } }
    await api(request, response, new URL(`http://h${path}`))
    return { status, error: payload.error, payload }
  }
  assert.deepEqual((({ status, error }) => ({ status, error }))(await call('POST', '/api/terminals/owner-macbook/keys/ssh/authorize', '{"password":"x"}')), { status: 400, error: 'KEY_IN_REQUEST_REFUSED' })
  assert.equal((await call('POST', '/api/terminals/owner-macbook/keys/sudo/authorize')).error, 'INVALID_KEY_KIND')
  assert.ok((await call('POST', '/api/terminals/owner-macbook/keys/ssh/authorize')).payload.secretRequest.id)
  assert.equal((await call('POST', '/api/terminals/owner-macbook/folder', '{"path":"/Users/kite/x","mode":"x"}')).error, 'INVALID_PATH')
  assert.equal((await call('POST', '/api/terminals/owner-macbook/folder', '{"path":"/Users/kite/x"}')).payload.reason, null)
  assert.equal((await call('GET', '/api/terminals/owner-macbook/folders?path=/Users/kite')).payload.path, '/Users/kite')
  assert.equal((await call('GET', '/api/terminals/owner-macbook/folders')).payload.home, '/Users/kite')
  assert.equal((await call('GET', '/api/terminals/owner-macbook/folders?depth=2')).error, 'INVALID_PATH')
  assert.equal((await call('POST', '/api/terminals/owner-macbook/folders')).status, 405)
})

test('authorize: pending stays true until the outcome is readable', async t => {
  const { core, native, credentials } = await setup(t)
  await core.registry.put({ ...mac, sshKeyRef: nativeHandle })
  let release
  native.authorizeKey = ({ ref }) => new Promise(resolve => { release = () => resolve({ schema: 'aiterm.remote-key-authorization.v1', ref, result: 'ALREADY_AUTHORIZED' }) })
  const { secretRequest } = await core.keys.authorize('owner-macbook')
  credentials.emit({ terminalId: 'owner-macbook', purpose: 'terminal.login', handle: 'h1', revision: 1, available: true, requestId: secretRequest.id })
  credentials.emit({ terminalId: 'owner-macbook', purpose: 'terminal.login', handle: 'h1', revision: 1, available: true, requestId: secretRequest.id })
  await until(() => release)
  await settle()
  const during = await core.registry.get('owner-macbook')
  assert.deepEqual([during.keyAuthorizationPending, during.keyAuthorization], [true, null])
  release()
  await until(async () => !(await core.registry.get('owner-macbook')).keyAuthorizationPending)
  const after = await core.registry.get('owner-macbook')
  assert.deepEqual([after.keyAuthorizationPending, after.keyAuthorization.outcome], [false, 'ALREADY_AUTHORIZED'])
  assert.equal(credentials.calls.filter(c => c.op === 'consume').length, 1, 'a repeated event is not consumed twice')
})

test('authorize: success only from a valid receipt for this binding', async t => {
  const { core, native, credentials } = await setup(t)
  await core.registry.put({ ...mac, sshKeyRef: nativeHandle })
  const receipts = [null, {}, { schema: 'aiterm.remote-key-authorization.v1', ref: 'other-binding', result: 'AUTHORIZED' },
    { schema: 'aiterm.remote-key-authorization.v1', ref: 'native-binding', result: 'MAYBE' }]
  for (const [index, receipt] of receipts.entries()) {
    native.authorizeKey = async () => receipt
    const { secretRequest } = await core.keys.authorize('owner-macbook')
    credentials.emit({ terminalId: 'owner-macbook', purpose: 'terminal.login', handle: `h${index}`, revision: 1, available: true, requestId: secretRequest.id })
    await until(async () => !(await core.registry.get('owner-macbook')).keyAuthorizationPending)
    assert.equal((await core.registry.get('owner-macbook')).keyAuthorization.outcome, 'AUTHORIZATION_UNCONFIRMED', JSON.stringify(receipt))
  }
})

test('rollback: stripping workspaceRoot (the documented step) leaves a store the previous version reads, and the new one reads it back with defaults', async t => {
  const { core, stateRoot } = await setup(t)
  await core.registry.put({ ...mac, workspaceRoot: '/Volumes/Work/BellTeam', sshKeyRef: nativeHandle })
  const path = join(stateRoot, 'terminals.json')
  const saved = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(saved.terminals[0].workspaceRoot, '/Volumes/Work/BellTeam', 'a version without the field would refuse this store (unknown field)')
  // The runbook step, verbatim: node -e "..." over <stateRoot>/terminals.json before swapping the previous version in.
  for (const record of saved.terminals) delete record.workspaceRoot
  await writeFile(path, JSON.stringify(saved))
  assert.equal(saved.terminals.some(record => 'workspaceRoot' in record), false)
  const again = await core.registry.get('owner-macbook')
  assert.deepEqual([again.workspaceRoot, again.host, again.revision], ['/Users/kite/BellTeam', mac.host, saved.terminals[0].revision], 'default root, nothing else lost')
})
