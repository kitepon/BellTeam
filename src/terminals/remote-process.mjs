// Elegg C3 (aiterm-mcp remote-terminal.md, f7022539): one UID1000 `aiterm-remote-terminal` stdio MCP process (`serve`) per
// reachability check or C8 run, started through the seat command entry like the parent's Aiterm. Process exit = closed.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { seatCommandSpec } from '../seat-command.mjs'
import { createSeatProcessRunner } from '../seat-process.mjs'
import { createCredentialAgent } from './credential-agent.mjs'
import { createTrustFile } from './trust-file.mjs'

const BIN = 'aiterm-remote-terminal'
// The public package metadata of the container's Aiterm (its npm version); BellTeam's setup reads the same place.
const CONTAINER_AITERM = '/usr/local/lib/node_modules/aiterm-mcp/package.json'
const PLATFORMS = new Set(['macos', 'linux', 'windows'])
const CLI_OPS = new Set(['claude_version', 'claude_install', 'claude_update', 'cli_version', 'cli_install', 'cli_update', 'cli_auth_status', 'path_status', 'make_dir', 'list_dirs'])

async function stdioClient(project) {
  const client = new Client({ name: 'bellteam-terminals', version: '0.1.0' }, { capabilities: {} })
  await client.connect(new StdioClientTransport({ ...seatCommandSpec('/usr/bin/env', [BIN, 'serve'], { project }), stderr: 'ignore' }))
  return client
}

// Tool errors arrive as {code, message, action?} JSON; keep only those fields (no raw stderr). An uncoded error (e.g. the
// SDK's input validation) is a call failure, not a missing remote Aiterm, so it never starts a provision run (Elegg).
function parse(result) {
  let value = result?.structuredContent
  if (value === undefined) { try { value = JSON.parse(result?.content?.[0]?.text ?? 'null') } catch { value = null } }
  if (result?.isError) throw Object.assign(new Error(typeof value?.message === 'string' ? value.message : 'Remote terminal failed'), { code: value?.code ?? 'REMOTE_TERMINAL_CALL_FAILED', ...(typeof value?.action === 'string' ? { action: value.action } : {}) })
  return value
}

// One-shot CLI: exit 0 = one JSON result line, exit 2 = one JSON error line; keep only its code, never raw text.
function oneLine(stdout) {
  try { return JSON.parse(String(stdout).trim().split('\n').pop()) } catch { return null }
}

export function createRemoteTerminalProcesses({ project, connectClient = () => stdioClient(project), run = createSeatProcessRunner(project) } = {}) {
  async function start() {
    let client
    try { client = await connectClient() } catch { throw Object.assign(new Error('Remote terminal process unavailable'), { code: 'REMOTE_AITERM_UNAVAILABLE' }) }
    const tool = async (name, args = {}) => parse(await client.callTool({ name, arguments: args }))
    return { client, tool, localVersion: client.getServerVersion?.()?.version ?? null }
  }

  async function status(ref) {
    const { client, tool } = await start()
    try { return await tool('remote_terminal_status', { ref }) } finally { await client.close().catch(() => {}) }
  }

  async function cli(args, input, bin = BIN) {
    const { stdout, code } = await run('/usr/bin/env', [bin, ...args], { acceptNonzero: true, maxBuffer: 65536, ...(input !== undefined ? { input } : {}) })
    const value = oneLine(stdout)
    if (code !== 0) throw Object.assign(new Error('Remote terminal command failed'), { code: typeof value?.code === 'string' ? value.code : 'REMOTE_AITERM_UNAVAILABLE' })
    return value
  }

  // a532b4 stage 5: the pinned flags of `aiterm-remote probe|command` (Elegg R31): the terminals' own known_hosts file and agent socket.
  const pinnedFlags = ({ host, user, port, ssh }) => ['--host', host, '--user', user, '--port', String(port), '--known-hosts', ssh.known_hosts_file,
    ...(ssh.host_key_alias ? ['--host-key-alias', ssh.host_key_alias] : []), '--identity-agent', ssh.identity_agent]
  const containerVersion = async () => { try { const version = JSON.parse(await readFile(CONTAINER_AITERM, 'utf8')).version; return typeof version === 'string' ? version : null } catch { return null } }
  const agent = createCredentialAgent({ run })
  const trustFile = createTrustFile({ run })

  return {
    async trust(ref) { return (await status(ref))?.trust ?? null },

    // Transient process for reachability and C8 only; seats run through Aiterm's own agent_launch (Trony ruling 2026-11-09).
    async connect({ target, hostTrust, binding }) {
      if (typeof binding?.ref !== 'string' || !binding.ref) throw Object.assign(new Error('Unsupported credential'), { code: 'CREDENTIAL_UNUSABLE' })
      const { client, tool, localVersion } = await start()
      let opened
      try {
        const current = await tool('remote_terminal_status', { ref: binding.ref })
        if (current?.trust?.revision !== hostTrust.revision) throw Object.assign(new Error('Host trust revision changed'), { code: 'HOST_TRUST_STALE' })
        // Elegg: with `credential` (Mika handle) credentialRevision is omitted; without it, it is the native key revision.
        const key = binding.credential ? { credential: binding.credential } : { credentialRevision: binding.credentialRevision ?? current.credential?.revision }
        // Aiterm's open target is strict {host, user, port}; any other key fails validation (2026-11-10 macbook, Elegg).
        // Elegg 0.70.7: declared `os` is a sibling of target. Sent only for linux/windows, so an older Aiterm (strict input) keeps serving macOS.
        const os = target.os && target.os !== 'macos' ? { os: target.os } : {}
        opened = await tool('remote_terminal_open', { ref: binding.ref, target: { host: target.host, user: target.user, port: target.port }, ...os, trustRevision: hostTrust.revision, ...key, ...(binding.sudoCredential ? { sudoCredential: binding.sudoCredential } : {}) })
      } catch (error) { await client.close().catch(() => {}); throw error }
      return {
        // aiterm-mcp >= 0.65: the open answers the terminal's Aiterm version; the serve process is the container's own Aiterm.
        remoteVersion: opened?.remoteVersion ?? null,
        localVersion,
        // Elegg: claude_* take no args; path_status / make_dir take an absolute `path`.
        command: (op, args = {}) => tool('remote_terminal_command', { ...args, op }),
        async close() {
          await tool('remote_terminal_close').catch(() => {})
          await client.close().catch(() => {})
          return { closed: true }
        }
      }
    },

    // Elegg 0.67.0 credential-load: key bytes on stdin only (never argv); Aiterm keeps them in its per-terminal agent.
    async loadCredential({ ref, terminalId, handle, revision, purpose, key }) {
      if (typeof key !== 'string' || !key) throw Object.assign(new Error('Unsupported credential'), { code: 'CREDENTIAL_UNUSABLE' })
      await run('/usr/bin/env', [BIN, 'credential-load', '--ref', ref, '--terminal-id', terminalId, '--handle', handle, '--revision', String(revision), '--purpose', purpose], { input: key })
    },

    // Keyless binding for a terminal whose key comes from the secret card (Elegg: Aiterm-owned empty known_hosts.d/<ref>).
    async register({ host, user, port }) {
      const { stdout } = await run('/usr/bin/env', [BIN, 'register', '--host', host, '--user', user, '--port', String(port)])
      const ref = JSON.parse(String(stdout).trim())?.ref
      if (typeof ref !== 'string' || !ref) throw Object.assign(new Error('Remote terminal binding failed'), { code: 'REMOTE_AITERM_UNAVAILABLE' })
      return ref
    },

    // a532b4 stage 5: the same session shape as `connect`, over Aiterm's one-shot CLIs on the pinned ssh (no binding, no open session: each call is
    // its own ssh). The codes and results are the binding path's (Elegg R31), so the classification above is unchanged.
    async connectRemote({ remote }) {
      const flags = pinnedFlags(remote)
      const opened = await cli(['probe', ...flags], undefined, 'aiterm-remote')
      if (typeof opened?.remoteVersion !== 'string' || !PLATFORMS.has(opened?.platform)) throw Object.assign(new Error('Remote terminal probe invalid'), { code: 'REMOTE_AITERM_UNAVAILABLE' })
      return {
        remoteVersion: opened.remoteVersion,
        localVersion: await containerVersion(),
        command: (op, args = {}) => {
          if (!CLI_OPS.has(op)) throw Object.assign(new Error('Unsupported remote command'), { code: 'COMMAND_INVALID' })
          return cli(['command', '--op', op, ...(typeof args.harness === 'string' ? ['--harness', args.harness] : []),
            ...(typeof args.path === 'string' ? ['--path-base64', Buffer.from(args.path, 'utf8').toString('base64')] : []), ...flags], undefined, 'aiterm-remote')
        },
        async close() { return { closed: true } }
      }
    },
    containerAitermVersion: containerVersion,

    // a532b4 stage 2: Aiterm's public host trust of one binding (`aiterm-remote export`, read-only; no key, handle or key path in it).
    async exportBinding({ ref }) { return cli(['export', '--ref', ref], undefined, 'aiterm-remote') },

    // a532b4 stage 2: the same key bytes to the per-terminal ssh-agent (stdin of ssh-add only; the error keeps its code).
    async loadAgent({ terminalId, key }) { await agent.load(terminalId, key) },
    // a532b4 stage 3: the switch decision reads these (the agent holds the key; the known_hosts file of the copied trust).
    agentHeld({ terminalId }) { return agent.held(terminalId) },
    agentSocket({ terminalId }) { return agent.socketPath(terminalId) },
    trustFile(request) { return trustFile.ensure(request) },

    // Pre-MCP bootstrap of the terminal's Aiterm side over the trusted, keyed SSH (Elegg accepted contract, 2026-11-10; stage 5b install-aiterm).
    async provision({ ref, remote = null }) {
      if (remote) return cli(['install-aiterm', ...pinnedFlags(remote)], undefined, 'aiterm-remote')
      return cli(['provision', '--ref', ref])
    },

    // Option A (2026-12-03): one command in the Bot's project folder over the pinned ssh. The value is this process's stdin only; the
    // command line holds the folder, the command and its args (no secret). The error keeps a fixed code, never ssh's text.
    async runRemote({ remote, os, cwd, command, args = [], input, timeoutMs, maxBuffer = 1024 * 1024, connectTimeout }) {
      const quote = word => `'${String(word).replaceAll("'", "'\\''")}'`
      // A Windows terminal's ssh shell is whatever its OpenSSH DefaultShell is (stock cmd; fox: PowerShell 7), so the line uses only what cmd and PowerShell both read the same:
      // plain words bare, any other word inside double quotes (a word either shell would interpret is refused, never escaped), no `cd`, no `&&` and no quoted command name.
      const winQuote = word => {
        if (/^[A-Za-z0-9_.-]+$/.test(word)) return word
        if (/["%^&|<>!$`\r\n\0]/.test(word)) throw Object.assign(new Error('COMMAND_INVALID'), { code: 'COMMAND_INVALID' })
        return `"${word}"`
      }
      // A non-interactive ssh shell has a bare PATH (macOS: no Homebrew), so `node` also looks in the usual install dirs (Homebrew, /usr/local, and the user-local ones Linux terminals use), after the user's own PATH.
      const line = os === 'windows' ? [command, ...args].map(winQuote).join(' ') : `cd ${quote(cwd)} && ${command === 'node' ? 'export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.local/lib/node-v24/bin" && ' : ''}exec ${[command, ...args].map(quote).join(' ')}`
      const { host, user, port, ssh } = remote
      const options = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${ssh.known_hosts_file}`,
        ...(ssh.host_key_alias ? ['-o', `HostKeyAlias=${ssh.host_key_alias}`] : []), '-o', `IdentityAgent=${ssh.identity_agent}`,
        '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', ...(connectTimeout ? ['-o', `ConnectTimeout=${connectTimeout}`] : []), '-p', String(port)]
      let result
      try {
        result = await run('/usr/bin/env', ['ssh', ...options, `${user}@${host}`, '--', line],
          { input, acceptNonzero: true, maxBuffer, signal: AbortSignal.timeout(timeoutMs) })
      } catch (error) {
        const code = error?.code === 'ABORT_ERR' ? 'TERMINAL_TIMEOUT' : error?.code === 'SEAT_BUFFER_EXCEEDED' ? 'OUTPUT_TOO_LARGE' : 'TERMINAL_UNAVAILABLE'
        throw Object.assign(new Error(code), { code })
      }
      if (result.code === 255) throw Object.assign(new Error('TERMINAL_UNAVAILABLE'), { code: 'TERMINAL_UNAVAILABLE' }) // ssh itself failed
      return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
    },

    // S4: one password-only attempt against the trusted host; the password is raw stdin only (never argv/env/logs).
    async authorizeKey({ ref, password }) {
      if (typeof password !== 'string') throw Object.assign(new Error('Unsupported credential'), { code: 'CREDENTIAL_UNUSABLE' })
      return cli(['authorize-key', '--ref', ref], password)
    },

    // First-use trust (accept-new, Owner ruling 2026-11-11): the ed25519 host key the target answers with, as SHA256:<base64>.
    async scanHostKey({ host, port }) {
      const { stdout } = await run('/usr/bin/env', ['ssh-keyscan', '-T', '5', '-t', 'ed25519', '-p', String(port), '--', host], { acceptNonzero: true, maxBuffer: 65536 })
      const blob = String(stdout).split('\n').map(line => line.trim().split(/\s+/)).find(fields => fields[1] === 'ssh-ed25519')?.[2]
      if (!blob) throw Object.assign(new Error('No host key answered'), { code: 'UNREACHABLE' })
      return `SHA256:${createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`
    },

    // The Owner's "confirm the new host key": the UID1000 holder scans once and writes only if the fingerprint matches.
    async confirmHostKey(ref, fingerprint) {
      await cli(['trust-confirm', '--ref', ref, '--fingerprint', fingerprint])
      return (await status(ref))?.trust ?? null
    }
  }
}
