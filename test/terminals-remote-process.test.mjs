import test from 'node:test'
import assert from 'node:assert/strict'
import { createRemoteTerminalProcesses } from '../src/terminals/remote-process.mjs'

const revision = `sha256:${'c'.repeat(64)}`
const json = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

function fakeClient(responses) {
  const calls = []
  const client = {
    calls,
    closed: false,
    async callTool({ name, arguments: args }) { calls.push({ name, args }); return responses[name]?.(args) ?? json({}) },
    async close() { client.closed = true; client.onclose?.() }
  }
  return client
}

const status = () => json({ trust: { provider: 'aiterm.known-hosts.v1', revision }, credential: { revision: 7, available: true } })
const opened = { host: '192.168.1.12', user: 'kite', port: 22 }
const request = { target: { ...opened, os: 'macos' }, hostTrust: { provider: 'aiterm.known-hosts.v1', revision }, binding: { ref: 'owner-macbook', credentialRevision: 7 } }

test('opens a transient process for C8 commands and closes it', async () => {
  const client = fakeClient({ remote_terminal_status: status, remote_terminal_command: ({ op }) => json({ op, exit_code: 0, version: '2.0.0' }) })
  const native = createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => client, run: async () => {} })
  const session = await native.connect(request)
  assert.deepEqual(client.calls[1], { name: 'remote_terminal_open', args: { ref: 'owner-macbook', target: opened, trustRevision: revision, credentialRevision: 7 } })
  assert.equal((await session.command('claude_version')).version, '2.0.0')
  await session.close()
  assert.equal(client.calls.at(-1).name, 'remote_terminal_close')
  // linux/windows declare os as a sibling of the strict target; macOS sends none (older Aiterm keeps working).
  const linux = fakeClient({ remote_terminal_status: status })
  await (await createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => linux, run: async () => {} }).connect({ ...request, target: { ...opened, os: 'linux' } })).close()
  assert.deepEqual(linux.calls[1].args, { ref: 'owner-macbook', target: opened, os: 'linux', trustRevision: revision, credentialRevision: 7 })
  assert.equal(client.closed, true)

  // Versions: the terminal's from the open answer, the container's from the serve process's own server info.
  const versions = fakeClient({ remote_terminal_status: status, remote_terminal_open: () => json({ opened: true, remoteVersion: '0.70.74', platform: 'darwin' }) })
  versions.getServerVersion = () => ({ name: 'aiterm-remote-terminal', version: '0.70.77' })
  const seen = await createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => versions }).connect(request)
  assert.deepEqual([seen.remoteVersion, seen.localVersion], ['0.70.74', '0.70.77'])

  // A secret-key terminal: Mika handle instead of the native revision (Elegg: never both).
  const keyed = fakeClient({ remote_terminal_status: status })
  await createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => keyed }).connect({ ...request, binding: { ref: 'b', credential: { handle: 'h', revision: 2 }, sudoCredential: { handle: 's', revision: 1 } } })
  const runs = []
  await createRemoteTerminalProcesses({ project: '/srv/bellteam', run: async (command, args, options) => { runs.push({ args, options }) } })
    .loadCredential({ ref: 'b', terminalId: 'friend-mac', handle: 'h', revision: 2, purpose: 'ssh-key', key: 'KEYBYTES' })
  assert.deepEqual(runs[0], { args: ['aiterm-remote-terminal', 'credential-load', '--ref', 'b', '--terminal-id', 'friend-mac', '--handle', 'h', '--revision', '2', '--purpose', 'ssh-key'], options: { input: 'KEYBYTES' } }, 'key on stdin only')
  assert.deepEqual(keyed.calls[1].args, { ref: 'b', target: opened, trustRevision: revision, credential: { handle: 'h', revision: 2 }, sudoCredential: { handle: 's', revision: 1 } })
})

test('stale trust and tool errors become classified codes and close the process', async () => {
  const stale = fakeClient({ remote_terminal_status: () => json({ trust: { revision: `sha256:${'d'.repeat(64)}` } }) })
  await assert.rejects(createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => stale }).connect(request), { code: 'HOST_TRUST_STALE' })
  assert.equal(stale.closed, true)
  const mismatch = fakeClient({ remote_terminal_status: status, remote_terminal_open: () => ({ isError: true, ...json({ code: 'HOST_KEY_MISMATCH', message: 'Host key changed', action: 'confirm the new host key', stderr: 'raw' }) }) })
  await assert.rejects(createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => mismatch }).connect(request), error => error.code === 'HOST_KEY_MISMATCH' && error.action === 'confirm the new host key' && !('stderr' in error))
  await assert.rejects(createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => { throw new Error('spawn') } }).connect(request), { code: 'REMOTE_AITERM_UNAVAILABLE' })
  // An uncoded tool error (SDK input validation text) is not a missing remote Aiterm: no provision trigger.
  const invalid = fakeClient({ remote_terminal_status: status, remote_terminal_open: () => ({ isError: true, content: [{ type: 'text', text: 'MCP error -32602: Input validation error' }] }) })
  await assert.rejects(createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => invalid }).connect(request), { code: 'REMOTE_TERMINAL_CALL_FAILED' })
  await assert.rejects(createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => fakeClient({}) }).connect({ ...request, binding: { privateKey: 'k' } }), { code: 'CREDENTIAL_UNUSABLE' })
})

test('trust-confirm exit 2 keeps only the Aiterm error code', async () => {
  const fingerprint = `SHA256:${'A'.repeat(43)}`
  const reply = code => async () => ({ code, stdout: code ? '{"schema":"aiterm.remote-binding-error.v1","code":"UNREACHABLE","message":"raw"}\n' : '' })
  const failing = createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => fakeClient({ remote_terminal_status: status }), run: reply(2) })
  await assert.rejects(failing.confirmHostKey('owner-macbook', fingerprint), error => error.code === 'UNREACHABLE' && error.message === 'Remote terminal command failed')
  const ok = createRemoteTerminalProcesses({ project: '/srv/bellteam', connectClient: async () => fakeClient({ remote_terminal_status: status }), run: reply(0) })
  assert.equal((await ok.confirmHostKey('owner-macbook', fingerprint)).revision, revision)
})

test('scanHostKey: ed25519 line -> OpenSSH SHA256 fingerprint; no line -> UNREACHABLE', async () => {
  // fox's real public host key (2026-11-11) and the fingerprint ssh-keygen -lf printed for it.
  const line = '192.168.1.11 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINikZxuNI2NSpUaC2knl5qz0MgW1Tg56uZJZczvcLElD'
  const calls = []
  const make = stdout => createRemoteTerminalProcesses({ run: async (command, args) => { calls.push(args); return { stdout, code: 0 } } })
  assert.equal(await make(line).scanHostKey({ host: '192.168.1.11', port: 22 }), 'SHA256:qJ0Ez4Y1f/6d/3Xk16yCsal9+1BcNLjSZm8Hv3EJLBk')
  const blob = Buffer.from('test-key-blob').toString('base64')
  const { createHash } = await import('node:crypto')
  const expected = `SHA256:${createHash('sha256').update('test-key-blob').digest('base64').replace(/=+$/, '')}`
  assert.equal(await make(`# comment\n192.168.1.5 ssh-ed25519 ${blob}\n`).scanHostKey({ host: '192.168.1.5', port: 2222 }), expected)
  assert.deepEqual(calls.at(-1), ['ssh-keyscan', '-T', '5', '-t', 'ed25519', '-p', '2222', '--', '192.168.1.5'])
  await assert.rejects(make('').scanHostKey({ host: 'x', port: 22 }), { code: 'UNREACHABLE' })
})

test('runRemote: one pinned ssh, the value only on stdin, every word quoted; failures keep fixed codes', async () => {
  const runs = []
  const remote = { host: 'h', user: 'u', port: 22, ssh: { known_hosts_file: '/k', identity_agent: '/a.sock', strict_host_key: true } }
  const make = result => createRemoteTerminalProcesses({ project: '/srv/bellteam', run: async (command, args, options) => { runs.push({ args, options }); if (result instanceof Error) throw result; return result } })
  const out = await make({ stdout: 'o', stderr: 'e', code: 3 }).runRemote({ remote, cwd: "/p/it's", command: 'adb', args: ['x y'], input: 'SECRET', timeoutMs: 500 })
  assert.deepEqual(out, { exitCode: 3, stdout: 'o', stderr: 'e' })
  assert.equal(runs[0].options.input, 'SECRET')
  assert.equal(JSON.stringify(runs[0].args).includes('SECRET'), false)
  assert.equal(runs[0].args.at(-1), "cd '/p/it'\\''s' && exec 'adb' 'x y'")
  await make({ stdout: '', stderr: '', code: 0 }).runRemote({ remote, cwd: '/p', command: 'node', args: ['-e', 'x'], input: '', timeoutMs: 500 })
  assert.equal(runs.at(-1).args.at(-1), "cd '/p' && export PATH=\"$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.local/lib/node-v24/bin\" && exec 'node' '-e' 'x'", 'node also searches the Homebrew and /usr/local dirs')
  assert.ok(runs[0].args.includes('StrictHostKeyChecking=yes') && runs[0].args.includes('IdentityAgent=/a.sock') && runs[0].args.includes('ForwardAgent=no'))
  // Windows: one line that cmd and PowerShell 7 (fox's DefaultShell) read alike: bare plain words, no cd, no quoted command; a word either would interpret is refused, never escaped.
  await make({ stdout: '', stderr: '', code: 0 }).runRemote({ remote, os: 'windows', cwd: 'C:\\Users\\k b\\BellTeam', command: 'node', args: ['-e', "eval(Buffer.from('QQ==','base64').toString())", 'export', 'C:\\Users\\k b\\BellTeam\\bots\\b\\docs'], input: '', timeoutMs: 500 })
  assert.equal(runs.at(-1).args.at(-1), 'node -e "eval(Buffer.from(\'QQ==\',\'base64\').toString())" export "C:\\Users\\k b\\BellTeam\\bots\\b\\docs"')
  for (const word of ['a"b', '100%', 'a&b', 'a|b', 'a^b', 'a$b', 'a`b'])
    await assert.rejects(make({ stdout: '', stderr: '', code: 0 }).runRemote({ remote, os: 'windows', cwd: 'C:\\x', command: 'node', args: [word], input: '', timeoutMs: 5 }), { code: 'COMMAND_INVALID' })
  await make({ stdout: '', stderr: '', code: 0 }).runRemote({ remote, os: 'windows', cwd: '/', command: 'node', args: ['-'], input: '', timeoutMs: 500, connectTimeout: 10 })
  assert.equal(runs.at(-1).args.at(-1), 'node -')
  assert.ok(runs.at(-1).args.includes('ConnectTimeout=10') && !runs[0].args.some(arg => String(arg).startsWith('ConnectTimeout')))
  for (const [thrown, code] of [['ABORT_ERR', 'TERMINAL_TIMEOUT'], ['SEAT_BUFFER_EXCEEDED', 'OUTPUT_TOO_LARGE'], ['SEAT_PROCESS_START_FAILED', 'TERMINAL_UNAVAILABLE']])
    await assert.rejects(make(Object.assign(new Error('raw SECRET text'), { code: thrown })).runRemote({ remote, cwd: '/p', command: 'c', input: 's', timeoutMs: 5 }), error => error.code === code && !error.message.includes('SECRET'))
  await assert.rejects(make({ stdout: '', stderr: 'ssh: SECRET', code: 255 }).runRemote({ remote, cwd: '/p', command: 'c', input: 's', timeoutMs: 5 }), { code: 'TERMINAL_UNAVAILABLE' })
})
