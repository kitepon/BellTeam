// Remote seats (docs/architecture/modules/execution/remote-seat.md, Owner ruling 2026-11-09: ONE launch path). A Bot whose
// member record names a terminal launches through the same Aiterm agent_launch with the terminal's resolved Bot directory;
// every later call is the same session call as a local seat. This module only adds the launch inputs, the asleep-terminal
// queue edge, the seat credential and C7 (Throughline) for the transcript that stays on the terminal.
import { authenticationPreflightCodes, authenticationPreflightFailure, launchRefusal } from './agent-launch-error.mjs'
import { mcpRequestContext } from './mcp-request-context.mjs'
import { RemoteRoutes } from './remote-route.mjs'
import * as botEnvironment from './bot-environment.mjs'
import { readFile } from 'node:fs/promises'
import { remoteHooks } from '../integrations/ratchet/bin/bellteam-ratchet-remote.mjs'
import { throughlineBinary as resolveThroughlineBinary } from './throughline-runner.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'

// remote-seat.md "Ratchet hooks on a remote seat": the E1 Ratchet publishes on the internal host, and the container path its commands carry.
const RATCHET_E1 = '/srv/bellteam/shared/tools/ratchet/current/harness-entries.json'
const RATCHET_HOOK = '/srv/bellteam/shared/tools/ratchet/current/bin/bellteam-ratchet.mjs'
// aiterm-mcp 0.70.221 (PR #314): Codex mcp_config per-server approve:true; older terminals refuse with REMOTE_AITERM_TOO_OLD.
const CODEX_APPROVE_MINIMUM = '0.70.221'
const versionAtLeast = (value, minimum) => {
  const parse = text => /^(\d+)\.(\d+)\.(\d+)/u.exec(text ?? '')?.slice(1).map(Number) ?? null
  const a = parse(value), b = parse(minimum)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return true
}

// SEC-111: a terminal seat commits as the same noreply identity as a container seat (env beats `git -c user.email`).
// No identity (public distribution, or a body older than #2607) gives no GIT_* variable: the terminal's own git config names the author.
// The terminal's BellTeam workspace root (remote-seat.md "BELLTEAM_ROOT"): the parent of `<root>/shared`, else of `<root>/bots/<botId>`; any OS separator. null when neither shape matches (old body), so nothing is passed.
export const workspaceRootFor = (shared, projectRoot) =>
  (typeof shared === 'string' ? /^(.+?)[\\/]shared[\\/]?$/u.exec(shared)?.[1] : null)
  ?? (typeof projectRoot === 'string' ? /^(.+?)[\\/]bots[\\/][^\\/]+[\\/]?$/u.exec(projectRoot)?.[1] : null) ?? null

export const gitIdentityEnv = (id = botEnvironment.BOT_GIT_IDENTITY) => {
  const memory = botEnvironment.SEAT_HARNESS_MEMORY_ENV ?? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
  return {
    ...(id ? { GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email } : {}),
    ...memory,
  }
}

// Terminal and credential unavailability keeps the saved message queued (Owner 2026-11-09 13:38). Each code has an exit:
// terminals' observer (connectivity) or its registry-change edge (target/trust revision). A missing folder or a too old
// Aiterm on the terminal stays a visible delivery failure unless Aiterm's launch refusal proves nothing started (below).
const REACHABILITY = new Set(['TERMINAL_UNAVAILABLE', 'CREDENTIAL_UNAVAILABLE', 'UNREACHABLE', 'CONNECTION_REFUSED', 'HOST_TRUST_STALE', 'SEAT_FORWARD_UNAVAILABLE',
  'TERMINAL_TARGET_CHANGED', 'TERMINAL_UNRESPONSIVE'])
const NOT_STARTED = new Set([...REACHABILITY, 'TARGET_MISMATCH', 'HOST_KEY_MISMATCH', 'TERMINAL_NOT_FOUND',
  'BOT_REMOTE_BINDING_MISSING', 'MEMBERS_EFFECT_UNSUPPORTED', 'SEAT_CREDENTIAL_INVALID', 'TERMINALS_UNAVAILABLE',
  'FOLDER_INSIDE_GIT_REPO', 'FOLDER_MISSING', 'FOLDER_NOT_DIRECTORY', 'FOLDER_NOT_WRITABLE', 'FOLDER_NOT_PERMITTED'])
export const reachability = code => REACHABILITY.has(code) || typeof code === 'string' && code.startsWith('CREDENTIAL_')
// Trony 2026-11-10: Aiterm's Claude auth preflight on the terminal refused before any session (session_created false).
// No observer sees the login; the exit is the next drain of the member's queue (its next delivery or launch).
const authNotReady = error => {
  const preflight = authenticationPreflightFailure(error?.agentLaunchError)
  return preflight !== null && preflight.code === error.code
}
// Aiterm >= 0.70.0: any other launch it refused before a seat existed (e.g. CWD_UNAVAILABLE, REMOTE_AITERM_TOO_OLD), with its
// fixed plain action. Same exit as auth (common rule guards.give-up-is-a-guard): the member's next drain after the Owner's fix.
const refused = error => { const value = launchRefusal(error?.launchRefusal); return value !== null && value.code === error.code ? value : null }
// configuration-delivery.md "Restart path" (b5159a79 r6): a refused launch whose exit is the launch notice (the Owner's fix, then
// the next launch). Deliberately not every not_started: a refused pty_close leaves the old seat running.
export const designedLaunchWait = error => authNotReady(error) || Boolean(refused(error)) || error?.preLaunch === true
// The Owner's plain next step for a terminal whose claude is not logged in (Trony's wording), named by terminals' target.os.
export const SEAT_MCP_LAUNCH_HEADERS = Object.freeze({
  'X-Bellteam-Seat': '${AITERM_SESSION_ID}',
  'X-Bellteam-Launch-Id': '${AITERM_AGENT_LAUNCH_ID}',
})

const OS_NAMES = { macos: 'Mac', windows: 'Windows', linux: 'Linux' }
export const loginAction = os => `${OS_NAMES[os] ?? 'Mac'}のclaudeにログインが必要`
export const notStarted = error => {
  if (NOT_STARTED.has(error?.code) || reachability(error?.code) || authNotReady(error) || refused(error)) try { error.effect = 'not_started' } catch {}
  return error
}
// remote-seat.md "Remote-seat not-started proof": the durable receipt requeues the same ID only on this delivery-bound field.
export const remoteSeatNotStarted = (bot, deliveryId, error) =>
  isRemoteBot(bot) && typeof deliveryId === 'string' && deliveryId && error?.effect === 'not_started'
    && (NOT_STARTED.has(error.code) || reachability(error.code) || authenticationPreflightCodes.includes(error.code) || refused(error)
      || error.preLaunch === true && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.code))
    ? { schema: 'bellteam.remote-seat-not-started.v1', code: error.code, deliveryId, botId: bot.id, terminalId: bot.terminalId } : null

// Throughline's public CLI runs on the server as the seat user (Rivalin remote-ingest.md, Throughline >= 0.17.0). The seat
// runner passes argv only, so this bridge feeds the JSON pieces to the CLI's stdin and prints its one JSON result.
export const THROUGHLINE_SCRIPT = `const { spawn } = require('node:child_process')
const [bin, args, ...parts] = process.argv.slice(1)
let out = '', done = false
const finish = text => { if (!done) { done = true; process.stdout.write(text) } }
const child = spawn(bin, JSON.parse(args), { stdio: ['pipe', 'pipe', 'pipe'] })
let err = ''
child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
const refusal = () => { try { JSON.parse(err); return err } catch { return null } }
child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
child.on('error', () => finish(JSON.stringify({ status: 'error', code: 'THROUGHLINE_UNAVAILABLE' })))
child.on('close', () => finish(out || refusal() || JSON.stringify({ status: 'error', code: 'THROUGHLINE_EMPTY' })))
child.stdin.on('error', () => {})
child.stdin.end(parts.join(''))`
// One argv string is at most 128 KiB (bytes) on Linux; pieces are cut by UTF-8 bytes between code points, so joined they are
// the exact JSON. Pages stay well under the total argv limit.
const ARG_PIECE = 96 * 1024, PAGE_BYTES = 1024 * 1024, PAGES_PER_TURN = 64
const CODEX_LAUNCH_CONTEXT_MAX = 64 * 1024
const CODEX_CONTEXT_REFUSAL = /^aiterm: AGENT_LAUNCH_NOT_STARTED: append_system_prompt must be non-empty and at most 64 KiB for codex-cli \(it travels in argv\)(?:\r?\n|$)/u
export function pieces(text) {
  const out = []
  let piece = '', bytes = 0
  for (const char of text) {
    const size = Buffer.byteLength(char)
    if (bytes + size > ARG_PIECE) { out.push(piece); piece = ''; bytes = 0 }
    piece += char
    bytes += size
  }
  if (piece) out.push(piece)
  return out
}

export const KEY_RELOAD = new Set(['CREDENTIAL_NOT_LOADED', 'CREDENTIAL_REVISION_STALE'])
// Aiterm >= 0.70.5 returns a session call's refusal code in _meta (error.aitermErrorCode); agent_launch has its own _meta.
// shortcut: the text "aiterm: CODE: ..." is still read because a 0.70.4 container relay drops _meta; drop it once every body runs >= 0.70.5.
const reloadCode = error => error?.code ?? error?.aitermErrorCode
  ?? (error?.aitermResponseReturned === true ? /^(?:aiterm: )?([A-Z][A-Z0-9_]+):/u.exec(String(error.message ?? ''))?.[1] : undefined)

// code-mode.md "Code Mode at launch": the harness row decides (no harness name is compared) and a supervised seat stays direct.
export const codeModeHarness = (bot, harness) => {
  const [id, row] = Object.entries(HARNESS_TABLE).find(([, row]) => Object.values(row.aiterm).includes(harness)) ?? []
  return row?.nativeCodeMode === false && bot?.runtimeMode !== 'supervised' ? id : null
}
export const hasGateway = config => Object.hasOwn(config?.mcpServers ?? {}, 'codemode')
export const gatewayEntry = ({ command, args = [] }, env = {}) => ({ type: 'stdio', command, args,
  env: { AITERM_SESSION_ID: '${AITERM_SESSION_ID}', AITERM_AGENT_LAUNCH_ID: '${AITERM_AGENT_LAUNCH_ID}', ...env } })
// The manifest refuses unknown fields. maxTimeoutMs is Node's timer ceiling, so a long ask_readonly wait is not cut at 600 s.
const MANIFEST_LIMITS = Object.freeze({ timeoutMs: 120000, maxTimeoutMs: 2147483647 })
const pick = (source, keys) => Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, source[key]]))
const manifestEntry = definition => pick(definition, typeof definition.url === 'string' ? ['url', 'headers'] : ['command', 'args', 'env', 'cwd'])

export const isRemoteBot = bot => typeof bot?.terminalId === 'string' && bot.terminalId !== ''
// Compare the current Members projection with the cwd recorded at launch.
export const seatTarget = (bot, cwd = bot?.projectRoot ?? '') => isRemoteBot(bot) ? `${bot.terminalId}\n${cwd}` : ''

// Aiterm ensure_forward: the terminal-side port, or null.
const forwardPort = async (client, args) => {
  const result = await client.call('ensure_forward', args)
  const port = result?.structuredContent?.port ?? result?.port
  return !result?.isError && Number.isInteger(port) ? port : null
}

export class RemoteSeats {
  // recorded(sessionName) reads the transport's launch record (D5), which keeps a remote seat's target, botId and launchId
  // across a body restart.
  constructor({ terminals, ingress, launchContext, emitQueue = () => {}, notify = () => {}, seatCommand = null, recorded = async () => null, ratchetEntries = RATCHET_E1, throughlineBinary = resolveThroughlineBinary, pluginFiles = null }) {
    this.pluginFiles = pluginFiles
    this.throughlineBinary = throughlineBinary
    this.ratchetEntries = ratchetEntries
    this.seatCommand = seatCommand
    this.recorded = recorded
    this.terminals = terminals
    this.ingress = ingress
    this.launchContext = launchContext
    this.emitQueue = emitQueue
    this.seats = new Map() // sessionName -> {sessionName, botId, terminalId, projectRoot, launchId, cursor}; cache of the launch record
    this.waiting = new Map() // terminalId -> Set(botId) whose launch was not started
    this.notices = new Map() // botId -> {code, action, terminalId, at}: the latest not-started launch, shown to the Owner
    this.oses = new Map() // terminalId -> terminals' target.os at the last target (login text only)
    this.notify = notify
    this.routes = new RemoteRoutes({ terminals, recorded }) // a532b2 stage 2: the `remote` route of seats launched on it (remote-route.md)
    this.unwatch = terminals.watch?.(event => this.available(event)) ?? (() => {})
  }

  // The launch inputs for the same agent_launch: terminals' target unchanged, the member's folder, the launch context and the
  // seat MCP config. Values never pass here; the credential stays a reference until the seat launcher's private env.
  // kind 'clone' (seat-clones §10.2): the same launch inputs with the clone's folder, its addendum composed into the context,
  // and none of the main seat's files, queue or notices.
  async prepare(bot, args, { shortTermMemory, context, slot, harness, kind = 'main', deferRoute = false, cloneId, cloneCwd, addendumPrompt = null }) {
    const sessionName = args.session_name, clone = kind === 'clone'
    let issuedRef = null
    try {
      // A fork on the same terminal still needs its parent's actual cwd during a workspace migration.
      const parent = kind === 'fork' && args.fork_from?.session_id ? await this.seatOf(args.fork_from.session_id) : null
      const forkCwd = parent?.botId === bot.id && parent.terminalId === bot.terminalId ? parent.projectRoot : null
      const { projectRoot, workspaceRevision, shared } = forkCwd ? { projectRoot: forkCwd } : await this.startupTarget(bot)
      const launchTarget = { ...bot, projectRoot }
      const { terminal, remote, forward, cwd, accountOwner, codexHome, mcpServers: terminalMcp = {}, aitermVersion, codeMode: terminalGateway } = await this.target(launchTarget, harness, workspaceRevision)
      // job-titles.md: writeStatic asks members to put the static layers into the terminal project AGENTS.md and return only the dynamic part.
      const add = value => `${value}\n\n${addendumPrompt}`
      const compose = async (memory, writeStatic) => {
        const composed = await this.launchContext(bot.id, { sessionName, shortTermMemory: memory, ...(forkCwd ? { forkCwd } : {}), ...(writeStatic ? { writeStatic: true } : {}) }, context)
        return addendumPrompt ? { ...composed, text: add(composed.text), ...(typeof composed.dynamicText === 'string' ? { dynamicText: add(composed.dynamicText) } : {}) } : composed
      }
      const isCodex = ['codex-cli', 'codex-machine'].includes(args.harness)
      const codexWithHandoff = isCodex && shortTermMemory?.trim()
      let context0 = await compose(shortTermMemory)
      // Remote Codex seat launches always get the static layers from the terminal project AGENTS.md, rewritten on every launch so it is never stale (Trony 2026-12-10);
      // append carries note + memory only. A failed write fails the launch (not started). Old members without staticText keep the single text.
      const staticWritten = isCodex && !forkCwd && !clone && typeof context0.staticText === 'string' // a fork in another cwd keeps the single text: members writes only the bot's own project file
      if (staticWritten) context0 = await compose(shortTermMemory, true)
      if (!isCodex && !forkCwd && !clone) await this.removeStaleRules(bot, context0.staticMark)
      const textOf = ctx => staticWritten ? ctx.dynamicText ?? ctx.text : ctx.text
      let text = context0.text
      let base
      if (codexWithHandoff && Buffer.byteLength(text) > CODEX_LAUNCH_CONTEXT_MAX) {
        base = textOf(await compose(''))
        const budget = CODEX_LAUNCH_CONTEXT_MAX - Buffer.byteLength(base)
        if (budget >= 0) {
          const memory = Buffer.from(shortTermMemory.trim())
          let end = Math.min(memory.length, budget)
          while ((memory[end] & 0xc0) === 0x80) end--
          const bounded = end > 0 ? textOf(await compose(memory.subarray(0, end).toString())) : base
          text = Buffer.byteLength(bounded) <= CODEX_LAUNCH_CONTEXT_MAX ? bounded : base
        }
      }
      const { url, credentialRef } = await this.ingress.seatCredential.issue({ botId: bot.id, sessionName, terminalId: bot.terminalId, ...(kind === 'main' ? {} : { kind }) })
      issuedRef = credentialRef
      // remote-route.md: a terminal switched to `remote` gets its forward ensured first; the seat URLs then name P. Any failure here
      // launches this seat on `terminal` as before (same id, same keeper, same P).
      const route = await this.ensureRoute(bot, { remote, forward, url })
      const registerRoute = route ? () => this.routes.add(sessionName, bot.terminalId, route) : null
      if (!deferRoute) registerRoute?.()
      // Without a route the seat is launched on `terminal`, where D is not the Body: its URLs name the forward port of the binding.
      const forwarded = route ? null : await this.terminalUrl(bot, { terminal, url })
      const seatUrl = route?.url ?? forwarded ?? url
      const ratchetUrl = route || forwarded ? `${seatUrl}/ratchet` : null
      const headers = { Authorization: 'Bearer ${BELLTEAM_MCP_TOKEN}', ...SEAT_MCP_LAUNCH_HEADERS }
      // remote-user-tools.md U4: the Bot's user-global MCP servers of this harness, each through the same seat listener.
      // A list failure never stops the launch: the seat starts with bellteam and call-bridge only.
      // Only with the container Aiterm that keeps a terminal's own same-name server (a138, >= 0.70.62): there the managed
      // servers carry replace (every terminal has its own stdio call-bridge) and user tools never do. Older: as before.
      const callerReplace = this.ingress.userTools?.callerReplace === true
      // userDirect: the opted-out names (bellteam.user-tools.v1 `codemode: false`); they stay direct entries beside the gateway.
      let userMcp = [], userDirect = []
      if (callerReplace) {
        try {
          const tools = (await this.ingress.userTools.list(bot.id) ?? []).filter(({ name }) => name !== 'codemode')
          userMcp = tools.map(({ name }) => name)
          userDirect = tools.filter(tool => tool.codemode === false).map(({ name }) => name)
        }
        catch (error) {
          process.stderr.write(`BellTeam remote seat: user tools unavailable: ${bot.id}: ${error?.code ?? 'USER_TOOL_LIST_FAILED'}\n`)
          // A failed list means unknown, not none: keep the names this session's last launch carried.
          const last = await Promise.resolve(this.recorded(sessionName)).catch(() => null)
          userMcp = last?.userMcp ?? []
          userDirect = last?.userDirect ?? []
        }
      }
      const managed = callerReplace ? { replace: true } : {}
      const userServers = names => Object.fromEntries(names.map(name => [name, { type: 'http', url: `${seatUrl}/user/${name}`, headers }]))
      // Owner ruling: the Owner's 1st/2nd login applies only on the Owner's terminals; others use the terminal's own login.
      // One login per slot (harness-accounts.md 2026-11-11): every slot, the 1st too, so no host login is needed.
      const claudeLogin = accountOwner === 'owner' && slot ? slot : null
      const root = workspaceRootFor(shared, projectRoot)
      const codexApprove = isCodex && bot.runtimeMode !== 'supervised' && versionAtLeast(aitermVersion, CODEX_APPROVE_MINIMUM)
      const approveAll = servers => codexApprove
        ? Object.fromEntries(Object.entries(servers).map(([name, definition]) => [name, { ...definition, approve: true }]))
        : servers
      // code-mode.md: a fork's unlimited ask_readonly wait would be cut by one `execute`, so it stays direct.
      const gateway = kind !== 'fork' && codeModeHarness(bot, args.harness) && terminalGateway?.command
        && typeof this.terminals.connection.writeCodeModeManifest === 'function' ? terminalGateway : null
      // remote-seat.md "... across a resume": on a name clash BellTeam's own servers win, then the terminal's product server, then the user tool.
      const configFor = async (products, userNames = userMcp, { direct = userDirect, codeMode = true } = {}) => {
        const all = { ...products, ...userServers(userNames.filter(name => !Object.hasOwn(products, name))), bellteam: { type: 'http', url: seatUrl, headers, ...managed }, 'call-bridge': { type: 'http', url: `${seatUrl}/call-bridge`, headers, ...managed } }
        // `codemode: false` is BellTeam's own marker; Aiterm refuses the unknown key.
        const plain = entries => Object.fromEntries(entries.map(([name, { codemode, ...definition }]) => [name, definition]))
        const directOnly = () => ({ mcpServers: approveAll(plain(Object.entries(all))) })
        if (!gateway || !codeMode) return directOnly()
        // call-bridge keeps its own entry: it replaces the terminal's own one, which would otherwise answer without the seat's identity.
        const stays = ([name, definition]) => name === 'call-bridge' || definition.codemode === false || direct.includes(name)
        const manifest = { version: 1, limits: MANIFEST_LIMITS,
          mcpServers: Object.fromEntries(Object.entries(all).filter(entry => !stays(entry)).map(([name, definition]) => [name, manifestEntry(definition)])) }
        let written
        try { written = await this.terminals.connection.writeCodeModeManifest({ terminalId: bot.terminalId, botId: bot.id, manifest }) }
        catch (error) { written = { reason: error?.code ?? 'CODE_MODE_MANIFEST_FAILED' } }
        if (written?.reason || !written?.path) {
          process.stderr.write(`BellTeam remote seat: Code Mode not used: ${bot.id}: ${written?.reason ?? 'NO_MANIFEST_PATH'}\n`)
          return directOnly()
        }
        const entry = gatewayEntry({ command: gateway.command, args: [...(gateway.args ?? []), '--config', written.path] }, { BELLTEAM_MCP_TOKEN: '${BELLTEAM_MCP_TOKEN}' })
        return { mcpServers: approveAll({ ...plain(Object.entries(all).filter(stays)), codemode: { ...entry, ...managed } }) }
      }
      const launchConfig = await configFor(terminalMcp)
      // After target(): the codex hook trust goes into the codex home that target() prepares. A plugin harness also takes the names of the launch's MCP servers.
      if (!forkCwd) await this.writeRuleHooks(bot, shared, args.harness, clone ? cloneId : null, Object.keys(launchConfig.mcpServers))
      // The terminal's own Throughline hooks record this seat as a clone; the path is compared as text with process.cwd() there.
      const extraEnv = { ...(clone ? { THROUGHLINE_SESSION_KIND: 'clone', THROUGHLINE_CLONE_ID: cloneId, THROUGHLINE_PROJECT_PATH: projectRoot } : {}), ...gitIdentityEnv(), ...(root ? { BELLTEAM_ROOT: root } : {}), ...(typeof codexHome === 'string' && codexHome ? { CODEX_HOME: codexHome } : {}), ...(ratchetUrl ? { BELLTEAM_RATCHET_URL: ratchetUrl } : {}) }
      return {
        args: { ...args, ...(route ? { remote: route.remote } : { terminal }), cwd: clone ? cloneCwd : cwd, append_system_prompt: text,
          mcp_config: launchConfig },
        projectRoot,
        terminalMcp,
        userMcp,
        userDirect,
        gatewayAvailable: Boolean(gateway),
        configFor,
        claudeLogin,
        rules: context0.rulesRevision,
        route,
        ...(deferRoute && registerRoute ? { registerRoute } : {}),
        ...(codexWithHandoff ? { contextAfterRefusal: async error => {
          if (error?.aitermResponseReturned !== true || error.launch || !CODEX_CONTEXT_REFUSAL.test(error.message)) return null
          // The static layers are already in the terminal file when staticWritten; only the dynamic part (or old members' text) is retried without the handoff.
          base ??= textOf(await compose(''))
          return base !== text && base.trim() && Buffer.byteLength(base) <= CODEX_LAUNCH_CONTEXT_MAX ? base : null
        } } : {}),
        // CREDENTIAL_NOT_LOADED / CREDENTIAL_REVISION_STALE on agent_launch: load again and launch once more (R13), only for
        // the same target intent. A changed owner, binding, host or folder would mix the prepared login/options with another
        // target, so it is not started; terminals' observer drains it and the next wake prepares afresh.
        reloadKey: async () => {
          const fresh = await this.target(launchTarget, harness, workspaceRevision)
          if (fresh.accountOwner !== accountOwner || fresh.cwd !== cwd || (fresh.codexHome && codexHome && fresh.codexHome !== codexHome)
            || fresh.terminal?.ref !== terminal.ref
            || JSON.stringify(fresh.terminal?.target) !== JSON.stringify(terminal.target))
            throw Object.assign(new Error('TERMINAL_TARGET_CHANGED'), { code: 'TERMINAL_TARGET_CHANGED', effect: 'not_started' })
          return fresh.terminal
        },
        // The seat launcher forwards exactly these names (Molly #793); the login value still comes only from claudeLogin.
        privateEnv: { names: ['BELLTEAM_MCP_TOKEN', ...(claudeLogin ? ['CLAUDE_CODE_OAUTH_TOKEN'] : []), ...Object.keys(extraEnv)],
          resolve: async () => ({ BELLTEAM_MCP_TOKEN: await this.ingress.seatCredential.reveal(credentialRef), ...extraEnv }) },
        activate: () => this.activate(sessionName, credentialRef),
        revoke: () => this.revoke(sessionName, credentialRef),
      }
    } catch (error) {
      if (issuedRef) await this.revoke(sessionName, issuedRef)
      // terminals' own target() failure already armed its observer.
      // A fork's refusal goes back to its asker; the main seat's queue and launch notice are not touched (execution/fork.md).
      // terminals' C8 auth check (codex/grok) refuses in Aiterm's shape: notice only, no observer (exit = the member's next drain).
      const refusal = refused(error)
      // remote-seat.md "preLaunch": a not_started raised here precedes agent_launch whatever its code (reloadKey's closures never pass here).
      if (error?.effect === 'not_started') error.preLaunch = true
      const listed = NOT_STARTED.has(error?.code) || reachability(error?.code)
      // A clone's refusal goes back to seat-clones, and nothing was launched.
      if (clone) error.effect = 'not_started'
      if (kind === 'main' && refusal) this.notice(bot, refusal)
      else if (kind === 'main' && (listed || error?.preLaunch)) {
        this.wait(bot)
        this.notice(bot, error)
        // An unlisted code has no observer armed by its raiser, so this edge is its exit.
        if (!listed || error.code === 'TERMINAL_TARGET_CHANGED') this.terminals.connection.observe?.(bot.terminalId)
      }
      throw notStarted(error)
    }
  }

  // remote-seat.md "Ratchet hooks on a remote seat": custom Prohibition Rules for every CLI harness (F24), and on the internal
  // host the shared diagram-first hook for those that take Claude's groups. A failure never stops the launch.
  async writeRuleHooks(bot, shared, harness, cloneId = null, servers = []) {
    const [id, row] = Object.entries(HARNESS_TABLE).find(([, row]) => Object.values(row.aiterm).includes(harness)) ?? []
    if (!row?.hooks) return
    // The groups follow the format the harness takes; the writer follows the member's own harness.
    const takes = row.hooks.takes ?? id
    const notWritten = error => process.stderr.write(`BellTeam remote seat: ratchet hook not written: ${bot.id}: ${error?.code ?? 'RATCHET_HOOK_FAILED'}\n`)
    try {
      const writer = id === 'claude' ? 'writeClaudeHooks' : 'writeHarnessHooks'
      if (typeof this.terminals.connection[writer] !== 'function') return
      let plugin
      if (row.hooks.via === 'plugin') {
        // The terminal has no server /app: the plugin's file texts come from the runtime module.
        if (!this.pluginFiles) throw Object.assign(new Error('PLUGIN_FILES_UNAVAILABLE'), { code: 'PLUGIN_FILES_UNAVAILABLE' })
        plugin = await this.pluginFiles()
      }
      const hooks = remoteHooks(takes)
      if (takes === 'claude') {
        try {
          const own = await this.sharedClaudeHooks(shared)
          if (own) Object.assign(hooks, own, { PreToolUse: [...(own.PreToolUse ?? []), ...hooks.PreToolUse] })
        } catch (error) { notWritten(error) }
      }
      const { reason } = await this.terminals.connection[writer]({ terminalId: bot.terminalId, botId: bot.id, ...(id === 'claude' ? {} : { harness: id }), hooks, ...(plugin ? { plugin, servers } : {}), ...(cloneId ? { cloneId } : {}) }) ?? {}
      if (reason) throw Object.assign(new Error(reason), { code: reason })
    } catch (error) { notWritten(error) }
  }

  // A seat that left Codex still has that launch's AGENTS.md in its folder; terminals deletes it only when it holds members' mark.
  async removeStaleRules(bot, containing) {
    if (!containing || typeof this.terminals.connection.removeInstructions !== 'function') return
    const notRemoved = code => process.stderr.write(`BellTeam remote seat: old rules file not removed: ${bot.id}: ${code}\n`)
    try {
      const { reason } = await this.terminals.connection.removeInstructions({ terminalId: bot.terminalId, botId: bot.id, containing }) ?? {}
      if (reason) notRemoved(reason)
    } catch (error) { notRemoved(error?.code ?? 'REMOVE_FAILED') }
  }

  // The internal host's E1 Claude hooks with the terminal's mirrored command; null on a public install.
  async sharedClaudeHooks(shared) {
    if (typeof shared !== 'string' || !shared) return null
    let e1
    try { e1 = JSON.parse(await readFile(this.ratchetEntries, 'utf8')) } catch (error) { if (error?.code === 'ENOENT') return null; throw error }
    const claude = e1?.hooks?.claude
    if (!claude) return null
    const command = `"${shared.replaceAll('\\', '/')}/tools/ratchet-hook/bin/bellteam-ratchet.mjs"`
    return JSON.parse(JSON.stringify(claude, (key, value) => typeof value === 'string' ? value.replaceAll(RATCHET_HOOK, () => command) : value))
  }

  // The terminal-side seat URL of a `terminal` launch (never the container port); null when no forward port is known.
  async terminalUrl(bot, { terminal, url }) {
    const client = this.routes.client
    if (!client || !terminal?.ref) return null
    try {
      const seat = new URL(url)
      const port = await forwardPort(client, { id: terminal.ref, to: { host: '127.0.0.1', port: Number(seat.port) } })
      if (port) return `http://127.0.0.1:${port}${seat.pathname.replace(/\/$/u, '')}`
    } catch {}
    process.stderr.write(`BellTeam remote seat: no forward port, no BellTeam tools or rule hook: ${bot.id}\n`)
    return null
  }

  async startupTarget(bot) {
    const connection = this.terminals.connection
    // An older body still supplies its validated literal cwd through target().
    if (typeof connection.workspace !== 'function') return { projectRoot: bot.projectRoot }
    const { botDir, workspaceRevision, reason, action } = await connection.workspace({ terminalId: bot.terminalId, botId: bot.id }) ?? {}
    if (reason === null && botDir?.ready === true && typeof botDir.path === 'string' && botDir.path
      && typeof workspaceRevision === 'string' && workspaceRevision)
      return { projectRoot: botDir.path, workspaceRevision, shared: botDir.shared }
    const code = reason ?? 'TARGET_MISMATCH'
    if (code !== 'TERMINAL_TARGET_CHANGED' && reachability(code)) connection.observe?.(bot.terminalId)
    throw Object.assign(new Error(code), { code, action, effect: 'not_started' })
  }

  // terminals' target; an app-set key (terminal.credential) is loaded into Aiterm before the target is used (R13).
  async target({ id, terminalId, projectRoot }, harness = 'claude-code', workspaceRevision) {
    const target = await this.terminals.connection.target({ terminalId, memberId: id, projectRoot, harness,
      ...(workspaceRevision !== undefined ? { workspaceRevision } : {}) })
    if (target?.os) this.oses.set(terminalId, target.os)
    if (target?.terminal?.credential) {
      // terminals' target succeeded, so its observer is not armed; arm it so Mika's availability event drains the wait.
      try { await this.loadKey({ id, terminalId }, target.terminal) }
      catch (error) { this.terminals.connection.observe?.(terminalId); throw error }
    }
    return target
  }

  // remote-route.md: `remote` + `forward` beside `terminal` (terminals' target) and a client that can reach Aiterm's ensure_forward.
  // Returns {remote, forward, revision, port: P, url} and records the route for this session, or null (this launch uses `terminal`).
  async ensureRoute(bot, { remote, forward, url }) {
    const client = this.routes.client
    if (!remote || !forward?.id || !client) return null
    try {
      const seat = new URL(url)
      const result = await client.call('ensure_forward', { id: forward.id, remote, to: { host: '127.0.0.1', port: Number(seat.port) } })
      const port = result?.structuredContent?.port ?? result?.port
      if (result?.isError || !Number.isInteger(port)) return null
      seat.port = String(port)
      return { remote, forward, port, readyAt: result?.structuredContent?.ready_at ?? null, revision: forward.revision ?? null, url: `${seat.origin}${seat.pathname.replace(/\/$/u, '')}` }
    } catch (error) {
      process.stderr.write(`BellTeam remote route: ensure_forward failed, launching on terminal: ${bot.id}: ${error?.code ?? 'FAILED'}\n`)
      return null
    }
  }

  // The parent resolves Mika's handle and pipes the key to Aiterm's credential-load (Molly #813); execution never holds the
  // value. Any failure is CREDENTIAL_UNAVAILABLE (not started; Mika's/terminals' events drain it).
  async loadKey({ id, terminalId }, { ref, credential: { handle, revision } }) {
    const unavailable = () => Object.assign(new Error('CREDENTIAL_UNAVAILABLE'), { code: 'CREDENTIAL_UNAVAILABLE', effect: 'not_started' })
    if (typeof this.ingress.seatCredential.loadTerminalKey !== 'function') throw unavailable()
    let receipt
    try { receipt = await this.ingress.seatCredential.loadTerminalKey({ terminalId, memberId: id, ref, handle, revision }) }
    catch { throw unavailable() }
    if (receipt?.accepted !== true || receipt.handle !== handle || receipt.revision !== revision) throw unavailable()
  }

  // Fresh body (remote-seat.md R13 "Body restart"): the key agent died with the container, so load the key once per terminal
  // that has a recorded remote seat; Aiterm's keeper then rebuilds the seat MCP route without waiting for a Mac operation.
  async warm(launches) {
    // remote-route.md: a seat launched on `remote` keeps its forward only while ensure_forward is called again; the table is
    // filled from the launch record so the keeper runs from the first tick. A seat that is gone is dropped by the first seat-view read.
    for (const [session, record] of Object.entries(launches ?? {})) if (record?.route === 'remote' && typeof record.target === 'string') this.routes.sessions.set(session, record.target.split('\n')[0])
    const terminals = new Map()
    for (const { botId, target } of Object.values(launches ?? {})) {
      const [terminalId, projectRoot] = typeof target === 'string' ? target.split('\n') : []
      if (terminalId && projectRoot && typeof botId === 'string' && !terminals.has(terminalId))
        terminals.set(terminalId, { id: botId, terminalId, projectRoot })
    }
    // No harness: terminals runs no C8 (CLI upkeep/login check), so a logged-out CLI cannot keep the key out (Epinel #996).
    await Promise.all([...terminals.values()].map(bot => this.target(bot, null).catch(() => {})))
    return [...terminals.keys()]
  }

  // A session call of a held remote seat refused because Aiterm's key agent is gone: load again for its terminal.
  async reloadKey(sessionName) {
    const seat = await this.seatOf(sessionName)
    if (!seat?.terminalId) return false
    await this.target({ id: seat.botId, terminalId: seat.terminalId, projectRoot: seat.projectRoot })
    return true
  }

  // After a successful launch receipt. Only an entry of the same name is replaced; another seat of this Bot under another name
  // (account-slot move, #750/#756) stays until its explicit pty_close.
  launched(bot, receipt, { route, cwd = bot.projectRoot } = {}) {
    const sessionName = receipt?.session_id
    if (typeof sessionName !== 'string') return
    // A confirmed launch on legacy `terminal` (no `remote` route) ends any older remote route of that name.
    if (route === null) this.routes.remove(sessionName)
    // remote-user-tools.md (a138): the terminal's own same-name server won (dropped) or BellTeam's managed one replaced it.
    for (const kind of ['dropped', 'replaced']) {
      const names = receipt.caller_mcp?.[kind]
      if (Array.isArray(names) && names.length) process.stderr.write(`BellTeam remote seat: caller MCP ${kind} by the terminal's own config: ${bot.id}: ${names.filter(name => typeof name === 'string').join(', ')}\n`)
    }
    const launchId = receipt.launch_id
    this.seats.set(sessionName, { sessionName, botId: bot.id, terminalId: bot.terminalId, projectRoot: cwd,
      launchId: typeof launchId === 'string' ? launchId : null, cursor: null })
    if (this.notices.delete(bot.id)) this.notify()
  }

  // remote-seat.md "Launch notice": the message stays queued with no failed callback, so the Owner sees the code and the
  // plain next step on the member instead. Only the code and terminals'/Aiterm's action text are kept.
  notice(bot, error) {
    const action = typeof error?.action === 'string' && error.action.trim() ? error.action.trim().slice(0, 500) : null
    this.notices.set(bot.id, { code: error.code, action, terminalId: bot.terminalId, at: new Date().toISOString() })
    this.notify()
  }

  launchNotice(bot) {
    const notice = this.notices.get(bot?.id)
    return notice && isRemoteBot(bot) && bot.terminalId === notice.terminalId ? { ...notice } : null
  }

  // A remote seat by session name: this generation's entry, or rebuilt from the launch record after a body restart (the
  // Throughline cursor then starts at null; its replay is idempotent).
  async seatOf(sessionName) {
    const held = this.seats.get(sessionName)
    if (held) return held
    const record = await Promise.resolve(this.recorded(sessionName)).catch(() => null)
    if (!record?.target || typeof record.botId !== 'string') return null
    const [terminalId, projectRoot] = record.target.split('\n')
    const seat = { sessionName, botId: record.botId, terminalId, projectRoot, launchId: typeof record.launchId === 'string' ? record.launchId : null, cursor: null, ...(record.cloneId ? { cloneId: record.cloneId } : {}) }
    this.seats.set(sessionName, seat)
    return seat
  }

  async closed(sessionName) {
    this.routes.remove(sessionName)
    if (!await this.seatOf(sessionName)) return
    this.seats.delete(sessionName)
    await this.revoke(sessionName)
  }

  // agent_launch (after a successful target) answered a terminal code: queue as not started; a connectivity code also arms
  // terminals' non-AI observer, whose reachable event drains the same IDs.
  launchFailed(bot, error) {
    // a443: the terminal's agent_launch outlived BellTeam's 60 s MCP request limit (host too slow to answer). The launch is
    // prompt-free, so nothing was typed: keep the message queued like an unreachable terminal (remote-seat.md).
    if (error?.code === -32001 && mcpRequestContext(error)?.tool === 'agent_launch') error.code = 'TERMINAL_UNRESPONSIVE'
    if (authNotReady(error)) { notStarted(error); this.notice(bot, { code: error.code, action: loginAction(this.oses.get(bot.terminalId)) }); return }
    const refusal = refused(error)
    if (refusal) { notStarted(error); this.notice(bot, refusal); return }
    // Aiterm >= 0.70.1: a logged-out claude stops at its first screen in a created session. Information only: a session
    // exists on the terminal, so this stays today's visible failure; the notice says what the Owner must do.
    const startup = error?.launch?.schema === 'aiterm.agent-launch-result.v1' ? error.launch.startup : null
    if (startup?.status === 'blocked' && startup.reason === 'vendor_onboarding_required') {
      this.notice(bot, { code: 'VENDOR_ONBOARDING_REQUIRED', action: loginAction(this.oses.get(bot.terminalId)) })
      return
    }
    if (!NOT_STARTED.has(error?.code) && !reachability(error?.code)) return
    notStarted(error)
    this.wait(bot)
    this.notice(bot, error)
    if (reachability(error.code)) this.terminals.connection.observe?.(bot.terminalId)
  }

  // a443 live-seat gate (remote-seat.md "TERMINAL_UNRESPONSIVE"): a failed send to a live idle seat while this member holds a
  // reachability notice for its terminal must not close the seat (its host is slow, not the seat gone). Returns the not-started
  // error to throw, or null when no such notice is held. Exit: terminals' reachable event clears the notice (available()).
  holdLiveSeat(bot, refusal) {
    const notice = this.launchNotice(bot)
    if (!notice || !reachability(notice.code)) return null
    const held = Object.assign(new Error(`TERMINAL_UNRESPONSIVE: seat kept, its terminal is not answering (${refusal?.code ?? 'send failed'})`), { code: 'TERMINAL_UNRESPONSIVE', cause: refusal })
    notStarted(held)
    this.wait(bot)
    this.terminals.connection.observe?.(bot.terminalId)
    return held
  }

  // a442b: the launch fell back to no Code Mode (remote-seat.md "Code Mode for every Claude seat"). Information only: it names the
  // machine and the one step; the next launch's `launched()` clears it and that launch tries Code Mode again.
  codeModeSkipped(bot, code) {
    const action = code === 'REMOTE_AITERM_TOO_OLD'
      ? `端末 ${bot.terminalId} のAitermを0.70.76以上に更新するとCode Modeで起動します`
      : `端末 ${bot.terminalId} でClaudeのCode Modeの確認画面に一度答えるとCode Modeで起動します`
    this.notice(bot, { code: 'CODE_MODE_SKIPPED', action })
  }

  activate(sessionName, ref) {
    if (typeof this.ingress.seatCredential.activate !== 'function') return Promise.resolve()
    return Promise.resolve(this.ingress.seatCredential.activate({ sessionName, ref })).catch(() => {})
  }

  // ref: only that issue's token goes (a failed relaunch keeps the running seat's own and its route); none = the seat is closed, all tokens go (RS04).
  revoke(sessionName, ref) {
    if (!ref) this.routes.remove(sessionName)
    return Promise.resolve(this.ingress.seatCredential.revoke({ sessionName, ...(ref ? { ref } : {}) })).catch(() => {})
  }

  wait({ id, terminalId }) {
    const set = this.waiting.get(terminalId) ?? new Set()
    set.add(id)
    this.waiting.set(terminalId, set)
  }

  // terminals' availability observer is the exit of every not-started state: the existing queue edge drains the same IDs.
  available(event) {
    if (event?.reachable !== true) return
    const ids = this.waiting.get(event.terminalId) ?? new Set()
    this.waiting.delete(event.terminalId)
    // a443: the terminal answers again, so a reachability notice for it is over; a drain that fails again sets it again.
    let cleared = false
    for (const [botId, notice] of this.notices) if (notice.terminalId === event.terminalId && reachability(notice.code)) { this.notices.delete(botId); cleared = true }
    if (cleared) this.notify()
    for (const id of ids) this.emitQueue({ bot: { id } })
  }

  // A successful pty_close of a held remote seat revokes its credential; every other call passes unchanged.
  route(base) {
    const remote = this
    this.routes.client = base
    const routed = client => Object.create(client, {
      call: { value: async function routedCall(name, args = {}, options = {}) {
        let result
        // The awaits below drop the asker's frames; the one-minute call count (aiterm-client.mjs) names the asker from this stack.
        if (!options.callStack) { const asked = {}; Error.captureStackTrace(asked, routedCall); options = { ...options, callStack: asked.stack } }
        // remote-route.md: a seat launched on `remote` has no session map in Aiterm; every call that names it carries the route.
        if (name === 'agent_stop' && Array.isArray(args.session_ids)) return remote.routes.stop(next => client.call(name, next, options), args)
        // Aiterm's agent_goal has no `remote` argument (goal-configuration-auth-remote.md): its strict schema refuses it (GOAL_OPERATION_UNCONFIRMED).
        if (name !== 'agent_goal') args = await remote.routes.withRoute(args)
        try { result = await client.call(name, args, options) } catch (error) {
          // Aiterm refuses before contacting the terminal, so the same call is issued once more after the load (R13).
          if (!KEY_RELOAD.has(reloadCode(error)) || typeof args.session_id !== 'string' || !await remote.reloadKey(args.session_id)) throw error
          result = await client.call(name, args, options)
        }
        // A hibernated clone is resumed with the same route and credential, so its close keeps them.
        if (name === 'pty_close' && !result?.isError && typeof args.session_id === 'string'
          && !(args.hibernate && (await remote.seatOf(args.session_id))?.cloneId)) await remote.closed(args.session_id)
        return result
      } },
      ...(typeof client.pin === 'function' ? { pin: { value: () => routed(client.pin()) } } : {}),
    })
    return this.client = routed(base)
  }

  // The same wait as a local seat; a completed remote turn then hands its transcript to Throughline (C7).
  waitProcess(local) {
    return async (process, signal, context) => {
      const result = await local(process, signal)
      const args = Array.isArray(process?.args) ? process.args : []
      const name = typeof context?.session === 'string' ? context.session : args.includes('--session') ? args[args.indexOf('--session') + 1] : null
      const seat = name ? await this.seatOf(name) : null
      // A clone's transcript is forwarded by CloneSeats with --clone, never as a main turn.
      if (seat && !seat.cloneId && ['done', 'error', 'rate_limited'].includes(result?.outcome)) void this.forward(seat)
      return result
    }
  }

  // Throughline short-term memory for a remote member, read on the server. Missing memory never keeps a seat from starting.
  async handoffContext(botId) {
    try {
      const result = await this.throughline(['remote-handoff-context', '--bot', botId, '--json'])
      if (result?.schema === 'throughline.handoff_context.v1' && typeof result.context === 'string')
        return result.status === 'ready' ? result.context.trim() : ''
    } catch {}
    process.stderr.write(`BellTeam remote seat: short-term memory unavailable: ${botId}\n`)
    return ''
  }

  async throughline(args, input = '') {
    if (!this.seatCommand) throw Object.assign(new Error('THROUGHLINE_UNAVAILABLE'), { code: 'THROUGHLINE_UNAVAILABLE' })
    // The server's own binary, never a name looked up on a Bot's PATH; an unreadable runtime selection rejects here.
    const binary = await this.throughlineBinary()
    return this.seatCommand({ executable: globalThis.process.execPath, args: ['-e', THROUGHLINE_SCRIPT, binary, JSON.stringify(args), ...pieces(input)] }, null)
  }

  // Aiterm's transcript read, the same command for local and terminal seats: raw lines of Claude (aiterm.transcript-read.v1),
  // completed turns of every other AI (aiterm.transcript-turns.v1, terminal-memory.md).
  transcript(seat) {
    const cursor = seat.cursor, conversation = cursor?.claudeSessionId ?? cursor?.conversationId
    // A seat on `remote` is read over the pinned ssh of its route (Aiterm >= 0.70.112); any other seat as before.
    return this.routes.transcriptFlags(seat.sessionName).then(flags => this.seatCommand({ executable: 'aiterm-transcript-read', args: ['--session', seat.sessionName,
      ...(typeof conversation === 'string' && conversation && Number.isSafeInteger(cursor.offset) ? ['--cursor-session', conversation, '--offset', String(cursor.offset)] : []), '--max-bytes', String(PAGE_BYTES), ...flags] }, null))
  }

  // C7: after a native completion, hand the completed transcript prefix to Throughline; only its ACK cursor stays here.
  // A gap or conflict moves to Throughline's expected cursor; anything else keeps the cursor for the next completion.
  forward(seat) {
    if (seat.forwarding) { seat.forwardAgain = true; return seat.forwarding }
    if (!this.seatCommand) return Promise.resolve()
    return seat.forwarding = this.forwardPages(seat)
  }

  async forwardPages(seat) {
    try {
      // A remote agent_launch result carries launch_id null (terminal and remote route alike); the seat's own observation names it.
      const launchId = seat.launchId ?? await this.launchIdOf(seat.sessionName)
      if (!launchId) { process.stderr.write(`BellTeam remote seat: transcript not read: ${seat.botId} NO_LAUNCH_ID\n`); return }
      for (let page = 0; page < PAGES_PER_TURN; page++) {
        const read = await this.transcript(seat)
        const turns = Array.isArray(read?.turns), records = turns ? read.turns : read?.entries
        if (!Array.isArray(records) || !records.length || !read.cursor) break
        // remote-seat.md C7: a fork goes as `--fork` (Throughline 0.17.0 refuses that argv and stores nothing).
        const kind = seat.fork ? { sessionKind: 'fork', parentSessionId: seat.fork.parentSessionId, forkId: seat.fork.forkId }
          : seat.cloneId ? { sessionKind: 'clone', cloneId: seat.cloneId } : {}
        const result = await this.throughline(['remote-ingest', ...(seat.fork ? ['--fork'] : seat.cloneId ? ['--clone'] : []), '--json'], JSON.stringify({ botId: seat.botId, sessionName: seat.sessionName,
          launchId, ...(turns ? { conversationId: read.cursor.conversationId, turns: records } : { claudeSessionId: read.cursor.claudeSessionId, entries: records }), cursor: read.cursor, ...kind }))
        if (result?.status === 'ready' && result.ackedCursor) {
          seat.cursor = result.ackedCursor
          if (read.more === false) break
          continue
        }
        if (result?.expectedCursor) seat.cursor = result.expectedCursor
        process.stderr.write(`BellTeam remote seat: transcript not stored: ${seat.botId} ${typeof result?.code === 'string' ? result.code : 'FAILED'}\n`)
        break
      }
    } catch (error) {
      process.stderr.write(`BellTeam remote seat: transcript not stored: ${seat.botId} ${typeof error?.code === 'string' ? error.code : 'FAILED'}\n`)
    } finally {
      seat.forwarding = null
      if (seat.forwardAgain) { seat.forwardAgain = false; await this.forward(seat) }
    }
  }

  // pty_observe through the routed client: a seat on `remote` carries its route, any other seat is found by Aiterm's own map.
  async launchIdOf(sessionName) {
    try {
      const id = (await this.client?.call('pty_observe', { session_id: sessionName }))?.structuredContent?.launch_id
      return typeof id === 'string' && /^[a-f0-9]{32}$/u.test(id) ? id : null
    } catch { return null }
  }

  close() { this.unwatch(); this.routes.stopKeeper() }
}
