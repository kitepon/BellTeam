import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { aitermConnectionRegistration } from './aiterm-hooks.mjs'
import { captureRuntime } from './runtime-selection.mjs'
import { loadBotEnvironment } from './bot-environment.mjs'
import { requireSeatProject, cloneLaunchCwd, seatCommandSpec } from './seat-command.mjs'
import { createSeatProcessRunner } from './seat-process.mjs'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { runtimeEnvironment, runtimeEnvironmentKeys, runtimeHome } from './runtime-home.mjs'
import { OPENCODE_KEY_NAMES } from './opencode-fuel.mjs'
import { returnedExecutionError, ERROR_META } from './execution-error.mjs'
import { ERROR_CODE_META, errorCode, LAUNCH_ERROR_META, authenticationPreflightFailure, launchRefusal, resumeUnavailable, startupScreenExcerpt, isMachineHarness } from './agent-launch-error.mjs'
import { captureMcpDisconnect, captureMcpRequest } from './mcp-request-context.mjs'
import { captureMcpError } from './returned-mcp-error.mjs'
import { configurationConnection, configurationError, markConfigurationNotIssued, CONFIGURATION_SCHEMA } from './configuration-request.mjs'

// pty_send wakes a hibernated machine seat inside the call (Aiterm resume: ready wait 30 s, then input), so the SDK's default 60 s
// can expire after the input was consumed and fail an accepted delivery (BugHub 7681ba25, 13:08 JST: failed at exactly 60.0 s, turn ended normally).
const SEND_TIMEOUT_MS = 180_000
// An Aiterm before 0.70.168 holds a resume launch open up to 600 s while Claude refuses to resume (BugHub d23c7c27); the SDK default is 60 s.
// Aiterm 0.70.168 returns a pending result at once instead (settlePendingResume).
const RESUME_LAUNCH_TIMEOUT_MS = 660_000
// restart-resume.md "Resume pending": Aiterm finishes a pending resume by itself and checks every 5 s; the cap only covers an Aiterm that never answers.
const PENDING_RESUME_POLL_MS = 5_000
const PENDING_RESUME_CAP_MS = 30 * 60_000

// pty_list `include` support per connection (a532b2 stage 3).
const INCLUDE_SUPPORT = new WeakMap()
// seat_role (Aiterm >= 0.70.134): an Aiterm without it gets the same launch without it (the seat stays delegated, as before).
const SEAT_ROLE_SUPPORT = new WeakMap()

// Client.listTools() makes the SDK validate every later callTool result against the tool's output schema; Aiterm's typed
// refusals (structuredContent on isError) then throw -32602 and the answer is lost (delivery-details.md 2026-11-13).
const listTools = (sdk, params) => sdk.request({ method: 'tools/list', ...(params ? { params } : {}) }, ListToolsResultSchema)

// The seat-command path does not carry this.env; the parent's Aiterm needs the account roots here too (harness-accounts.md E1).
// harness-accounts.md (one login per slot): a Claude seat gets only its slot's login, CLAUDE_CODE_OAUTH_TOKEN, read as the seat
// user from <BELLTEAM_HOME>/.bellteam-accounts/claude/<slot>/oauth-token (0600). Missing or malformed: the launch fails, except
// a legacy 1st without its file, which adds nothing (the root's or the host's own login, until the Owner's first 1st login).
export const ACCOUNT_LOGINS = ['1st', '2nd']
export async function accountLoginEnvironment(slot, environment = process.env) {
  if (!ACCOUNT_LOGINS.includes(slot)) throw Object.assign(new Error('ACCOUNT_LOGIN_UNAVAILABLE'), { code: 'ACCOUNT_LOGIN_UNAVAILABLE' })
  let token
  try { token = (await readFile(join(runtimeHome(environment), '.bellteam-accounts', 'claude', slot, 'oauth-token'), 'utf8')).trim() }
  catch (error) { if (slot === '1st' && error?.code === 'ENOENT') return {}; token = '' }
  if (!/^sk-ant-oat01-[A-Za-z0-9_-]{20,}$/u.test(token)) throw Object.assign(new Error('ACCOUNT_LOGIN_UNAVAILABLE'), { code: 'ACCOUNT_LOGIN_UNAVAILABLE', effect: 'not_started' })
  return { CLAUDE_CODE_OAUTH_TOKEN: token }
}

export function seatConnectionEnvironment(generation, claudeConfigRoots) {
  return [`BELLTEAM_RUNTIME_GENERATION=${generation}`, ...(claudeConfigRoots ? [`AITERM_CLAUDE_CONFIG_ROOTS=${claudeConfigRoots}`] : [])]
}

// Per connection: how the child process ended (7b37d734: SDK close errors carried no cause).
const childEnds = new WeakMap()

// How often BellTeam calls each Aiterm tool: one stderr line a minute while there were calls. Nobody counted them, so which
// caller loads Aiterm was a guess (load survey 2027-01-01). Aiterm's own stall lines show only the calls open during a stall.
const CALL_COUNT_INTERVAL_MS = 60_000

// Who asked: the first frame of the stack that is not this client or one of the wrappers a call passes through on its way here.
// The count per tool showed plain pty_list 72 times a minute and not which of its dozen call sites (production, 2027-01-01).
const PASS_THROUGH = /(?:^|[/\\])(?:aiterm-client|aiterm-generation-client|application-services|execution-dispatcher)\.mjs$/u
export function aitermCallSite(stack) {
  for (const line of String(stack).split('\n').slice(1)) {
    const at = /(?:\(|at (?:async )?)((?:file:\/\/)?[^()\s]+):(\d+):\d+\)?$/u.exec(line)
    if (at && !at[1].startsWith('node:') && !PASS_THROUGH.test(at[1])) return `${at[1].slice(at[1].lastIndexOf('/') + 1)}:${at[2]}`
  }
  return 'unknown'
}

export function createAitermCallCounts({ intervalMs = CALL_COUNT_INTERVAL_MS, write = line => process.stderr.write(line) } = {}) {
  const counts = new Map(), sites = new Map()
  let timer = null
  const list = map => [...map].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, count]) => `${key}=${count}`).join(' ')
  const flush = () => {
    timer = null
    const line = `BellTeam aiterm calls ${Math.round(intervalMs / 1000)}s pid=${process.pid}: ${list(counts)}${sites.size ? ` | ${list(sites)}` : ''}\n`
    counts.clear(); sites.clear()
    write(line)
  }
  return {
    // pty_list with `include` is the heavy variant (Aiterm reads each seat's turn and own work), so it is counted apart.
    note(name, args, site) {
      // A pty_list that waits for changes (seat-changes.md) is no timed read: its own name.
      const heavy = name === 'pty_list' && Array.isArray(args?.include) && args.include.length ? `pty_list+${[...args.include].sort().join('+')}` : name
      const key = name === 'pty_list' && args?.cursor !== undefined ? `${heavy}+wait` : heavy
      counts.set(key, (counts.get(key) ?? 0) + 1)
      if (site) sites.set(`${key}@${site}`, (sites.get(`${key}@${site}`) ?? 0) + 1)
      if (!timer) { timer = setTimeout(flush, intervalMs); timer.unref?.() }
    },
  }
}

const aitermCallCounts = createAitermCallCounts()

export class AitermClient {
  constructor(options = {}) {
    const { command = 'aiterm-mcp', args = [], env = runtimeEnvironment() } = options
    const seatProject = Object.hasOwn(options, 'seatProject') ? options.seatProject : null
    if (seatProject !== null) requireSeatProject(seatProject)
    this.seatProject = seatProject
    this.environmentReady = options.environmentReady ?? null
    this.callCounts = options.callCounts ?? aitermCallCounts
    this.command = command
    this.args = [...args]
    // harness-accounts.md E1: the parent's own Aiterm learns which account roots it may use; never a seat's env.
    // Parent clients (seatProject set) get the default; a seat launcher receives it explicitly per launch.
    this.claudeConfigRoots = options.claudeConfigRoots ?? (seatProject !== null ? join(runtimeHome(), '.bellteam-accounts', 'claude') : null)
    this.env = this.claudeConfigRoots ? { ...env, AITERM_CLAUDE_CONFIG_ROOTS: this.claudeConfigRoots } : env
    this.runtimeCapture = options.runtimeCapture ?? null
    this.client = null
    this.transport = null
    this.connecting = null
    this.pendingResumePollMs = options.pendingResumePollMs ?? PENDING_RESUME_POLL_MS
  }

  // Aiterm 0.70.168 answers a resume whose claude-machine host still retries Claude's org-policy refusal with startup.status "pending".
  // No close, no fresh launch, no send: read the seat until Aiterm has settled it, then hand every caller an ordinary ready resume.
  async settlePendingResume(callClient, args, result) {
    const launch = result.structuredContent
    if (result.isError || launch?.schema !== 'aiterm.agent-launch-result.v1' || launch.startup?.status !== 'pending'
      || launch.startup.reason !== 'policy_refusal_retrying') return result
    const began = Date.now()
    while (Date.now() - began < PENDING_RESUME_CAP_MS) {
      await new Promise(resolve => setTimeout(resolve, this.pendingResumePollMs))
      let observed = null
      try { observed = (await callClient.callTool({ name: 'pty_observe', arguments: { session_id: args.session_name } })).structuredContent } catch { continue }
      if (observed?.schema !== 'aiterm.pty-observe-result.v1') continue
      if (observed.exists === false || observed.reason === 'agent_failed' || ['dead', 'missing'].includes(observed.state))
        throw Object.assign(new Error('aiterm: AGENT_RESUME_FAILED: 保留していた復帰が終わりませんでした。本文は送信していません。'), { aitermResponseReturned: true, aitermErrorCode: 'AGENT_RESUME_FAILED' })
      if (['idle', 'busy', 'blocked'].includes(observed.state))
        return { ...result, structuredContent: { ...launch, startup: { ...launch.startup, status: 'ready' }, initial_prompt: { status: 'not_requested' } } }
    }
    throw Object.assign(new Error('aiterm: AGENT_RESUME_UNCONFIRMED: 保留した復帰の結果を確認できません。本文は送信していません。'),
      { aitermResponseReturned: true, aitermErrorCode: 'AGENT_RESUME_UNCONFIRMED', effect: 'possible' })
  }

  runtime() {
    const inherited = this.env?.BELLTEAM_RUNTIME_GENERATION ?? process.env.BELLTEAM_RUNTIME_GENERATION
    return this.runtimeCapture ??= captureRuntime({ generation: inherited === undefined ? undefined : inherited || null })
  }

  async connect() {
    if (this.connecting) return this.connecting
    if (this.client) return
    // clientを作っただけでは初期化は終わっていない。同時の呼出しも同じ接続完了を待つ。
    this.connecting = (async () => {
      const runtime = await this.runtime()
      const registration = aitermConnectionRegistration({ command: this.command, args: this.args }, runtime)
      const generation = runtime.generation ?? ''
      const spec = this.seatProject !== null ? seatCommandSpec('/usr/bin/env',
        ['BELLTEAM_OOM_BIAS=0', ...seatConnectionEnvironment(generation, this.claudeConfigRoots), registration.command, ...registration.args], { project: this.seatProject })
        : { ...registration, env: { ...this.env, BELLTEAM_RUNTIME_GENERATION: generation } }
      const client = this.client = new Client({ name: 'bellteam', version: '0.1.0' }, { capabilities: {} })
      const transport = this.transport = new StdioClientTransport({ ...spec, stderr: 'inherit' })
      client.onclose = () => {
        if (this.client === client) { this.client = null; this.transport = null }
      }
      const end = {}
      childEnds.set(client, end)
      try {
        await client.connect(transport)
        // shortcut: the SDK keeps the child private and drops its exit code; read it via _process, upgrade when the SDK exposes it.
        transport._process?.once('exit', (code, signal) => Object.assign(end, { exit_code: code, signal }))
      } catch (error) {
        // 失敗した接続を次の要求へ持ち越さない。この要求そのものを自動再送はしない。
        await transport.close().catch(() => {})
        this.client = null
        this.transport = null
        throw error
      }
    })()
    try {
      await this.connecting
    } finally {
      this.connecting = null
    }
  }

  async readToolSchemas() {
    await this.connect()
    const sdk = this.client
    const tools = new Map()
    const cursors = new Set()
    let cursor
    for (let page = 0; page < 16; page++) {
      const result = await listTools(sdk, cursor ? { cursor } : null)
      if (this.client !== sdk) return null
      for (const tool of result.tools) {
        if (tools.has(tool.name)) return null
        tools.set(tool.name, tool)
      }
      cursor = result.nextCursor
      if (!cursor) return [...tools.values()]
      if (cursors.has(cursor)) return null
      cursors.add(cursor)
    }
    return null
  }

  async launchOptions(project, runtime = null) {
    // 席の起動は全てここを通る。そのBotのsetup.shが終わるまで待つ（終了は成功も失敗も）。
    await this.environmentReady?.(project)
    if (this.seatProject !== null) return { launchProject: requireSeatProject(project), ...(runtime ? { runtime } : {}) }
    const env = await loadBotEnvironment(project)
    return runtime ? { env: { ...env, ...runtimeLaunchEnv(runtime, env.PATH) }, runtime } : { env }
  }

  authOptions() {
    return this.seatProject !== null ? {} : { env: runtimeEnvironment() }
  }

  prepareAuthConnection() { return authCapability(this) }

  async call(name, args = {}, options = {}) {
    // Before the first await, while the asker's frames are on the stack. A wrapper that awaits before it calls (the remote route)
    // has lost them by now and hands down the stack it saw.
    const site = aitermCallSite(options.callStack ?? new Error().stack)
    const { signal, timeoutMs, env, meta, launchProject, expectedAuthConnection, expectedConfiguration, admissionCheck, runtime, claudeLogin, privateEnv, resumeSavedEnv, cloneEnv } = options
    // seat-clones s2: only a local agent_launch into the clone folder, with exactly the three names.
    if (Object.hasOwn(options, 'cloneEnv') && (name !== 'agent_launch' || args.terminal || args.remote || !(env || launchProject)
      || args.cwd !== (cloneLaunchCwd(launchProject ?? cloneEnv?.THROUGHLINE_PROJECT_PATH, cloneEnv) ?? false)))
      throw Object.assign(new Error('SEAT_LAUNCH_ARGUMENTS'), { code: 'SEAT_LAUNCH_ARGUMENTS', effect: 'not_started' })
    // remote-seat.md: a terminal launch names only its private env; values are read here, at the launch, and go to the
    // seat launcher's stdin (never argv, log or disk).
    // opencode-seat.md "Key port": a local OpenCode launch or model-list read carries its key the same way; a launch passes no other key name.
    const openCode = ['agent_launch', 'agent_models'].includes(name) && args.harness === 'opencode-machine' && !args.terminal && !args.remote
    if (privateEnv && (!(openCode || name === 'agent_launch' && (args.terminal || args.remote)) || !Array.isArray(privateEnv.names) || typeof privateEnv.resolve !== 'function'))
      throw Object.assign(new Error('SEAT_LAUNCH_ARGUMENTS'), { code: 'SEAT_LAUNCH_ARGUMENTS', effect: 'not_started' })
    if (Object.hasOwn(options, 'admissionCheck') && (name !== 'pty_send' || typeof admissionCheck !== 'function'
      || ['env', 'launchProject', 'expectedAuthConnection', 'expectedAuthServerVersion', 'expectedConfiguration'].some(key => Object.hasOwn(options, key))))
      throw Object.assign(new Error('AITERM_SEND_GUARD_INVALID'), { code: 'AITERM_SEND_GUARD_INVALID', effect: 'not_issued' })
    const boundConfiguration = Object.hasOwn(options, 'expectedConfiguration')
    if (boundConfiguration && (!expectedConfiguration || name !== 'agent_configure' || Object.hasOwn(options, 'env')
      || Object.hasOwn(options, 'launchProject') || Object.hasOwn(options, 'expectedAuthConnection') || Object.hasOwn(options, 'expectedAuthServerVersion')))
      throw markConfigurationNotIssued(configurationError('CONFIGURATION_CONNECTION_ARGUMENTS'))
    const boundAuth = Object.hasOwn(options, 'expectedAuthConnection') || Object.hasOwn(options, 'expectedAuthServerVersion')
    if (boundAuth && (name !== 'agent_auth' || !expectedAuthConnection
      || Object.hasOwn(options, 'expectedAuthServerVersion')
      || Object.hasOwn(options, 'env') || Object.hasOwn(options, 'launchProject')))
      throw Object.assign(new Error('AITERM_AUTH_CONNECTION_ARGUMENTS'), { code: 'AITERM_AUTH_CONNECTION_ARGUMENTS', effect: 'not_issued' })
    // boundary-details.md (a04): the Claude list is read with the seat's slot login; only the slot name crosses, never the token.
    if (name === 'agent_models' && ACCOUNT_LOGINS.includes(claudeLogin)) args = { ...args, claude_login: claudeLogin }
    if (this.seatProject !== null) requireSeatProject(this.seatProject)
    if (Object.hasOwn(options, 'launchProject')) {
      requireSeatProject(launchProject)
      // A terminal launch runs its launcher in the server member project; its cwd is the folder on the terminal.
      if (this.seatProject === null || name !== 'agent_launch' && !openCode || (!(args.terminal || args.remote) && !cloneEnv && args.cwd !== launchProject)
        || Object.hasOwn(options, 'env') || Object.hasOwn(args, 'env_vars'))
        throw Object.assign(new Error('SEAT_LAUNCH_ARGUMENTS'), { code: 'SEAT_LAUNCH_ARGUMENTS' })
      const { stdout } = await createSeatProcessRunner(launchProject)(process.execPath,
        [fileURLToPath(new URL('./run-seat-aiterm-launch.mjs', import.meta.url))], {
          input: JSON.stringify({ command: this.command, args: this.args, launch: args, meta, ...(name === 'agent_models' ? { tool: name } : {}), ...(runtime ? { runtime } : {}), ...(cloneEnv ? { cloneEnv } : {}),
            ...(this.claudeConfigRoots && args.configuration_root ? { claudeConfigRoots: this.claudeConfigRoots } : {}),
            // Which login the seat-side launcher puts in the CLI env (harness-accounts.md); the token never passes here.
            ...(name === 'agent_launch' && ACCOUNT_LOGINS.includes(claudeLogin) ? { claudeLogin } : {}),
            ...(privateEnv ? { privateEnvNames: privateEnv.names, privateEnv: await privateEnv.resolve() } : {}) }),
        })
      const response = JSON.parse(stdout)
      if (response.error) throw Object.assign(new Error(response.error.message), response.error)
      if (!response.result || !Array.isArray(response.result.content)) throw new Error('SEAT_LAUNCH_RESULT_INVALID')
      return response.result
    }
    if (env) {
      // Per-target launch environment needs the seat-side loading contract too.
      // Do not silently serialize a server-evaluated environment across this boundary.
      if (this.seatProject !== null) throw new Error('SEAT_DYNAMIC_ENV_UNWIRED')
      // Aitermは値ではなくMCPプロセスの変数名を受け取る。起動ごとに専用の短命接続を使う。
      const login = name === 'agent_launch' && ACCOUNT_LOGINS.includes(claudeLogin) ? await accountLoginEnvironment(claudeLogin, env) : {}
      const secret = privateEnv ? await privateEnv.resolve() : {}
      const own = openCode ? Object.fromEntries(Object.entries(env).filter(([key]) => !OPENCODE_KEY_NAMES.includes(key))) : env
      const launcher = new AitermClient({ command: this.command, args: this.args, env: { ...own, ...login, ...secret, ...cloneEnv }, claudeConfigRoots: this.claudeConfigRoots, ...(runtime ? { runtimeCapture: runtime } : {}) })
      try {
        // A terminal gets only its named private env and login, never this server's environment.
        if (name === 'agent_models' && openCode) return await launcher.call(name, { ...args, ...(privateEnv ? { env_vars: privateEnv.names } : {}) }, { meta })
        const env_vars = privateEnv && !openCode ? [...new Set([...privateEnv.names, ...Object.keys(login)])]
          : [...Object.keys(own).filter(key => runtimeEnvironmentKeys.includes(key) || own[key] !== process.env[key]), ...Object.keys(login), ...Object.keys(cloneEnv ?? {}), ...(privateEnv?.names ?? [])]
        // A resume of a hibernated record keeps the record's saved env names: Aiterm refuses any other name set (AGENT_RESUME_CONFLICT); secret values still come from this launcher's env.
        if (resumeSavedEnv === true && !privateEnv && !openCode) return await launcher.call(name, args, { meta })
        // The env names are one of the inputs Aiterm compares with the saved recipe on a resume (AGENT_RESUME_CONFLICT); the caller logs them.
        return await launcher.call(name, { ...args, env_vars }, { meta }).catch(error => { throw Object.assign(error, { launchEnvNames: env_vars }) })
      } finally {
        await launcher.close()
      }
    }
    if (!boundAuth && !boundConfiguration) {
      try { await this.connect() } catch (error) {
        throw captureMcpRequest(error, 'connect', name)
      }
    }
    const callClient = this.client
    if (boundConfiguration) configurationConnection(this, expectedConfiguration.sdk, expectedConfiguration.transport)
    if (boundAuth) authConnection(this, expectedAuthConnection)
    // An Aiterm without the account inputs would drop them silently and run on the wrong account.
    // execution/fork.md: an Aiterm without fork_from would drop it and start a writable seat in the project folder.
    const accountInput = name === 'agent_launch' && Object.hasOwn(args, 'configuration_root') ? ['agent_launch', 'configuration_root', 'string']
      : name === 'agent_launch' && Object.hasOwn(args, 'fork_from') ? ['agent_launch', 'fork_from', 'object']
      : name === 'pty_close' && args.hibernate === true ? ['pty_close', 'hibernate', 'boolean'] : null
    if (accountInput) {
      let supported = false
      try {
        const tools = await listTools(callClient)
        supported = tools.tools.some(tool => tool.name === accountInput[0] && tool.inputSchema?.properties?.[accountInput[1]]?.type === accountInput[2])
      } catch { /* Nothing was issued by the capability read. */ }
      if (!supported && accountInput[1] === 'fork_from')
        throw Object.assign(new Error('FORK_UNAVAILABLE: readonly_unenforceable'), { code: 'FORK_UNAVAILABLE', reason: 'readonly_unenforceable', effect: 'not_started', status: 409 })
      if (!supported) throw Object.assign(new Error('ACCOUNT_CAPABILITY_UNAVAILABLE'), { code: 'ACCOUNT_CAPABILITY_UNAVAILABLE', effect: 'not_started' })
    }
    if (name === 'agent_models' && Object.hasOwn(args, 'claude_login')) {
      let supported = false
      try {
        supported = (await listTools(callClient)).tools.some(tool => tool.name === 'agent_models' && tool.inputSchema?.properties?.claude_login?.type === 'string')
      } catch { /* Nothing was issued by the capability read. */ }
      // shortcut: an Aiterm without claude_login reads the list with its own login (the behaviour before a04); require it once every body carries it.
      if (!supported) { const { claude_login: _login, ...rest } = args; args = rest }
    }
    // a532b2 stage 3 (seat-view-shadow.md): `include` (Aiterm >= 0.70.108) adds the generic turn / own_work to pty_list rows; an Aiterm
    // without it gets the same call without it. Read once per connection (the poll runs every few seconds).
    if (name === 'pty_list' && Object.hasOwn(args, 'include')) {
      let supported = INCLUDE_SUPPORT.get(callClient)
      if (supported === undefined) {
        try {
          supported = (await listTools(callClient)).tools.some(tool => tool.name === 'pty_list' && tool.inputSchema?.properties?.include?.type === 'array')
          INCLUDE_SUPPORT.set(callClient, supported)
        } catch { supported = false } // a failed schema read is not cached: the next poll asks again
      }
      if (!supported) { const { include: _include, ...rest } = args; args = rest }
    }
    if (name === 'agent_launch' && Object.hasOwn(args, 'seat_role')) {
      let supported = SEAT_ROLE_SUPPORT.get(callClient)
      if (supported === undefined) {
        try {
          supported = (await listTools(callClient)).tools.some(tool => tool.name === 'agent_launch' && Array.isArray(tool.inputSchema?.properties?.seat_role?.enum))
          SEAT_ROLE_SUPPORT.set(callClient, supported)
        } catch { supported = false }
      }
      if (!supported) { const { seat_role: _role, ...rest } = args; args = rest }
    }
    // a471-switch-harness: an Aiterm that does not list the machine harness fails the call with a plain validation error; read its schema instead.
    if (name === 'agent_launch' && isMachineHarness(args.harness)) {
      let supported = false
      try {
        const tools = await listTools(callClient)
        const schema = tools.tools.find(tool => tool.name === 'agent_launch')?.inputSchema
        supported = schema?.properties?.harness?.enum?.includes(args.harness) === true
        if (args.auto_approve === true && schema?.properties?.auto_approve?.type !== 'boolean') {
          const { auto_approve: _autoApprove, ...compatible } = args
          args = compatible
        }
      } catch { /* No launch was issued by the capability read. */ }
      if (!supported) throw Object.assign(new Error(`AGENT_HARNESS_UNAVAILABLE: ${args.harness}`), { code: 'AGENT_HARNESS_UNAVAILABLE', effect: 'not_started' })
    }
    if (name === 'agent_launch' && args.require_existing_resume === true) {
      let supported = false
      try {
        const tools = await listTools(callClient)
        supported = tools.tools.some(tool => tool.name === 'agent_launch' && tool.inputSchema?.properties?.require_existing_resume?.type === 'boolean')
      } catch { /* No launch was issued by the capability read. */ }
      if (!supported) throw Object.assign(new Error('RESUME_CAPABILITY_UNAVAILABLE'), { code: 'RESUME_CAPABILITY_UNAVAILABLE', effect: 'not_started' })
    }
    const fencedStreamSend = name === 'stream_send' && args.expected_launch_id !== undefined
    if (fencedStreamSend) {
      const version = /^(\d+)\.(\d+)\.(\d+)(?:\+[a-zA-Z0-9.-]+)?$/u.exec(callClient.getServerVersion?.()?.version ?? '')
      const modern = version && (+version[1] > 0 || +version[2] > 70 || (+version[2] === 70 && +version[3] >= 125))
      let tools = null
      if (modern) {
        try { tools = await this.readToolSchemas() } catch { /* No write has been issued. */ }
      }
      if (this.client !== callClient || !tools?.some(tool => tool.name === 'stream_send' && tool.inputSchema?.properties?.expected_launch_id?.type === 'string'))
        throw Object.assign(new Error('STREAM_LAUNCH_FENCE_UNAVAILABLE'), { code: 'STREAM_LAUNCH_FENCE_UNAVAILABLE', effect: 'not_started', status: 503 })
    }
    admissionCheck?.()
    const issue = async () => {
      this.callCounts.note(name, args, site)
      try { return await callClient.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }, undefined, name === 'pty_send' ? { timeout: SEND_TIMEOUT_MS }
        : name === 'agent_launch' && args.require_existing_resume === true ? { timeout: RESUME_LAUNCH_TIMEOUT_MS }
        // A cold launch on a loaded remote machine passed the SDK's 60 s default (fork.ask -> CONVERSATION_IPC_TIMEOUT, bug-95bbb8b629ab): same budget as the send that follows it.
        : name === 'agent_launch' ? { timeout: SEND_TIMEOUT_MS }
        // agent_wait holds the request for wait_ms (up to 600 s), far past the SDK's 60 s default.
        // signal cancels the request in Aiterm, so a stopped watch leaves no 600 s call behind (quiesce waits for it).
        // A waiting pty_list ends with its signal (stop, engine exchange), like agent_wait.
        // Only a list with a cursor waits; one without is a read of every seat and keeps the SDK's limit (current-work.md "read hold").
        : name === 'pty_list' && args.wait_ms !== undefined ? { ...(typeof args.cursor === 'string' ? { timeout: timeoutMs ?? args.wait_ms + 30_000 } : {}), ...(signal ? { signal } : {}) }
        : name === 'agent_wait' ? { timeout: (Number.isInteger(args.wait_ms) ? args.wait_ms : 30_000) + 60_000, ...(signal ? { signal } : {}) }
        : timeoutMs ? { timeout: timeoutMs } : undefined) }
      catch (error) {
        const end = childEnds.get(callClient)
        const captured = captureMcpRequest(error, 'call', name)
        return Promise.reject(end && 'exit_code' in end ? captureMcpDisconnect(captured, end) : captured)
      }
    }
    let result = await issue()
    // boundary-details.md (a04): a slot with no login (fresh install) lists as before a04; exactly one retry, this error only.
    if (name === 'agent_models' && result.isError && Object.hasOwn(args, 'claude_login') && /\bCLAUDE_LOGIN_UNAVAILABLE\b/u.test(textResult(result))) {
      const { claude_login: _login, ...rest } = args
      args = rest
      result = await issue()
    }
    if (name === 'agent_launch' && args.require_existing_resume === true) result = await this.settlePendingResume(callClient, args, result)
    if (result.isError) {
      if (name === 'agent_configure' && expectedConfiguration && result.structuredContent?.schema === CONFIGURATION_SCHEMA) return result
      if (name === 'agent_auth'
        && ['aiterm.auth-response-error.v1', 'aiterm.auth-operation-error.v1'].includes(result.structuredContent?.schema)) return result
      const message = textResult(result) || `AITERM_TOOL_FAILED: ${name}`
      const detail = captureMcpError(name, message, args)
      const error = new Error(detail?.message ?? message)
      if (detail) { error.mcp_error = detail; error.publicMessage = detail.message }
      // tool handlerがエラー結果を返し終えた事と、RPC timeout/通信断で結果が不明な事を区別する。
      error.aitermResponseReturned = true
      const reason = errorCode(result._meta?.[ERROR_CODE_META])
      if (reason) error.aitermErrorCode = reason
      if (fencedStreamSend) {
        const refusal = result._meta?.['aiterm/stream_error']
        if (refusal?.schema === 'aiterm.stream-error.v1' && refusal.code === 'STREAM_LAUNCH_MISMATCH'
          && refusal.effect === 'not_started' && refusal.session_id === args.session_id && refusal.expected_launch_id === args.expected_launch_id)
          Object.assign(error, { code: refusal.code, effect: refusal.effect, status: 409 })
        if (reason === 'REMOTE_AITERM_TOO_OLD')
          Object.assign(error, { code: 'STREAM_LAUNCH_FENCE_UNAVAILABLE', effect: 'not_started', status: 503 })
      }
      // configuration-requests.md (a78): Aiterm's picker refusal; a running-turn refusal has none.
      const configure = result._meta?.['aiterm/configure_error']
      if (name === 'agent_configure' && typeof configure?.code === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/u.test(configure.code))
        error.configureRefusal = { code: configure.code, relaunch: configure.relaunch === true }
      if (name === 'agent_configure' && result.structuredContent?.schema === 'aiterm.agent-configure-error.v1') {
        const failure = result.structuredContent
        const valid = Object.keys(failure).sort().join(',') === 'effect,outcome,schema,session_id'
          && failure.session_id === args.session_id
          && (failure.outcome === 'not_applied' && failure.effect === 'not_started'
            || failure.outcome === 'outcome_unknown' && failure.effect === 'possible')
        error.agentConfigureResult = valid ? structuredClone(failure) : null
      }
      if (name === 'agent_goal' && ['aiterm.agent-goal-result.v1', 'aiterm.agent-goal-result.v2'].includes(result.structuredContent?.schema))
        error.agentGoalResult = result.structuredContent
      const unavailableResume = name === 'agent_launch' && args.require_existing_resume === true
        ? resumeUnavailable(result._meta?.['aiterm/resume_unavailable'], args.session_name) : null
      if (unavailableResume) Object.assign(error, { code: unavailableResume.code, effect: unavailableResume.effect, resumeUnavailable: unavailableResume })
      if (['agent_launch', 'claude_agent'].includes(name)) {
        const refusal = launchRefusal(result._meta?.[LAUNCH_ERROR_META])
        if (refusal) Object.assign(error, { code: refusal.code, launchRefusal: refusal })
        const excerpt = startupScreenExcerpt(result._meta?.[LAUNCH_ERROR_META]?.startup_screen_excerpt)
        if (excerpt) error.startupScreenExcerpt = excerpt
        // Aiterm < 0.70.0 put the auth refusal in structuredContent; >= 0.70.0 puts it in _meta.
        const preflight = authenticationPreflightFailure(result.structuredContent) ?? authenticationPreflightFailure(refusal)
        if (preflight) {
          error.agentLaunchError = preflight
          error.code = preflight.code
        }
      }
      // Aiterm >= 0.70.161 answers AGENT_RESUME_FAILED with the phase and the vendor's startup result (BugHub d23c7c27): keep only the closed tokens for the diagnostic.
      const resumeFailed = name === 'agent_launch' ? result._meta?.['aiterm/resume_error'] : null
      // BugHub d23c7c27 (14:52Z): the row had no resume_failure although Aiterm 0.70.161 always sends it; the next row says which _meta keys arrived.
      // BugHub 3beb1932 (r13): a logged-out seat's launch error arrived with no valid launchRefusal (error.code unset); the rows cannot say whether _meta was absent or not closed-valid.
      // Closed tokens only, so the next stderr line names which: keys of _meta, and the phase/code of aiterm/launch_error.
      const rawLaunch = result._meta?.[LAUNCH_ERROR_META]
      const token = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/u.test(value) ? value : null
      if (name === 'agent_launch' && !error.launchRefusal && rawLaunch && typeof rawLaunch === 'object')
        error.launchMeta = { code: token(rawLaunch.code), phase: token(rawLaunch.phase), effect: token(rawLaunch.effect), action: typeof rawLaunch.action === 'string',
          // Aiterm's vendor launcher cause (fork.md "Kept reason"), present only on that phase.
          ...Object.fromEntries(['launch_stage', 'error_name', 'cause_code', 'probe', 'probe_code', 'leading_code']
            .map(key => [key, token(rawLaunch[key])]).filter(([, value]) => value)) }
      if (name === 'agent_launch' && (args.require_existing_resume === true || !error.launchRefusal)) error.metaKeys = Object.keys(result._meta ?? {}).filter(key => /^aiterm\/[a-z_]{1,40}$/u.test(key)).slice(0, 12)
      if (resumeFailed?.schema === 'aiterm.agent-resume-error.v1' && resumeFailed.code === 'AGENT_RESUME_FAILED') {
        const token = value => typeof value === 'string' && /^[a-z0-9_.-]{1,64}$/u.test(value) ? value : null
        const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
        const vendor = resumeFailed.vendor_reason
        error.resumeFailure = { phase: token(resumeFailed.phase), readiness: token(resumeFailed.readiness?.reason),
          ...(vendor ? { subtype: token(vendor.result?.subtype), turns: count(vendor.result?.num_turns), terminal: token(vendor.result?.terminal_reason),
            startup_errors: count(vendor.startup_error_results), exited: vendor.machine_exited === true } : {}) }
      }
      const executionError = returnedExecutionError(result._meta?.[ERROR_META])
      if (executionError) error.executionError = executionError
      // Aiterm >= 0.70.43 carries pty_send's typed refusals in _meta; earlier releases in structuredContent.
      const resume = result._meta?.['aiterm/resume_error'] ?? result.structuredContent
      const pending = result._meta?.['aiterm/resume_pending']
      // Aiterm 0.70.169+ (native-identity-typed, Elegg 2026-12-12): input is 'not_sent' (before the first input effect) or 'unknown' (after it); reason names what was proven.
      // Keys: the six always sent, plus what AgentResumeError carries (phase, readiness, vendor_reason; Aiterm >= 0.70.161) and the optional reason. Any other key = untyped.
      const RESUME_KEYS = ['code', 'input', 'launch_id', 'recovery', 'schema', 'session_id']
      const RESUME_OPTIONAL = ['phase', 'readiness', 'vendor_reason', 'reason']
      const resumeKeysOk = resume && typeof resume === 'object' && RESUME_KEYS.every(key => Object.hasOwn(resume, key))
        && Object.keys(resume).every(key => RESUME_KEYS.includes(key) || RESUME_OPTIONAL.includes(key))
      if (name === 'pty_send' && !executionError && resume?.schema === 'aiterm.agent-resume-error.v1'
        && resumeKeysOk
        && ['AGENT_RESUME_UNCONFIRMED', 'AGENT_RESUME_FAILED'].includes(resume.code)
        && /^[A-Za-z0-9_-]{1,64}$/u.test(resume.session_id ?? '') && resume.session_id === args.session_id
        && typeof resume.launch_id === 'string' && /^[a-f0-9]{32}$/u.test(resume.launch_id)
        && ['not_sent', 'unknown'].includes(resume.input) && resume.recovery === 'inspect_session'
        && (resume.reason === undefined || ['native_replaced', 'identity_unknown'].includes(resume.reason))) {
        error.agentResumeResult = structuredClone(resume)
        if (resume.input === 'unknown') {
          // The words may already be in the CLI: never replay, never close a seat that may be healthy.
          error.code = 'BOT_SEND_OUTCOME_UNKNOWN'
          error.effect = 'possible'
          error.publicMessage = 'メッセージを受け付けたか確認できません。重複送信を避けるため、会話を確認してから再送してください。'
        } else {
          error.code = 'BOT_INPUT_NOT_READY'
          error.status = 409
          error.publicMessage = 'このBotの復帰状態を確認できないため、今回のメッセージは送信されませんでした。再送せず、席の状態を確認してください。'
        }
      }
      // A resume still pending (Aiterm 0.70.168): nothing typed; the seat finishes it by itself, so it is neither closed nor relaunched.
      if (name === 'pty_send' && pending?.schema === 'aiterm.agent-resume-pending.v1' && pending.code === 'AGENT_RESUME_PENDING'
        && pending.input === 'not_sent' && pending.session_id === args.session_id) {
        Object.assign(error, { code: 'AGENT_RESUME_PENDING', status: 409, effect: 'not_started' })
        error.publicMessage = 'このBotは会話の復帰を待っていて、メッセージは送信されませんでした。復帰が終わってから届けます。'
      }
      // 起動の準備が終わらなかった時、Aitermは作った端末の名前と止まった理由を構造で返す（aiterm.agent-launch-result.v1）。
      if (name === 'agent_launch' && result.structuredContent?.schema === 'aiterm.agent-launch-result.v1') {
        error.launch = result.structuredContent
      }
      if (name === 'pty_send') classifySendRefusal(error, result._meta?.['aiterm/send_effect'], args.session_id)
      throw error
    }
    return result
  }

  async close() {
    const end = childEnds.get(this.client)
    if (end) end.initiator = 'self'
    await this.transport?.close()
    this.client = null
    this.transport = null
  }
}

const OUTCOME_UNKNOWN_MESSAGE = 'メッセージを受け付けたか確認できません。重複送信を避けるため、会話を確認してから再送してください。'
const NOT_READY = { code: 'BOT_INPUT_NOT_READY', status: 409,
  publicMessage: 'このBotは現在入力を受け付けられず、メッセージは送信されませんでした。Botの画面を確認してください。' }
const imageRefused = publicMessage => ({ code: 'BOT_IMAGE_UNSUPPORTED', status: 409, publicMessage,
  executionError: { schema: 'aiterm.execution-error.v1', code: 'EXECUTION_UNSUPPORTED', effect: 'not_started', follow_up: 'none' } })
// Pre-input refusals by aiterm/error_code (delivery-details.md "Typed pty_send refusals"). Other codes keep no BellTeam code.
const SEND_REFUSALS = {
  AGENT_INPUT_NOT_READY: NOT_READY,
  AGENT_INPUT_TARGET_UNAVAILABLE: NOT_READY,
  // Another send to the same seat is still being taken; the seat is alive.
  AGENT_SEND_BUSY: { code: 'BOT_SEND_BUSY', status: 409,
    publicMessage: 'このBotは先に届いた送信を受け付けている途中で、メッセージは送信されませんでした。少し待ってから送り直してください。' },
  AGENT_SESSION_REQUIRED: { code: 'AGENT_SESSION_REQUIRED' },
  // a413: a Claude question dialog is open. The seat waits on its user; it is not dead.
  CLAUDE_SELECT_MENU_OPEN: { code: 'BOT_AWAITING_USER', status: 409, effect: 'not_started',
    publicMessage: 'このBotは質問の画面で答えを待っていて、メッセージは送信されませんでした。答えが済んだ後に届けます。' },
  // a463 / i02: the refusal is about the image, the seat is fine; the typed not-started frame keeps the receipt `failed`.
  REMOTE_IMAGE_UNSUPPORTED: imageRefused('送り先の席は別の端末にあるため、画像を添付できません。メッセージは送信されませんでした。画像を外して送り直してください。'),
  IMAGE_TOO_LARGE: { ...imageRefused('画像が大きさの上限を超えているため、メッセージは送信されませんでした。画像を小さくして送り直してください。'), imageRefusal: 'too-large' }
}

// No error prose is read. A refusal that does not prove "nothing typed" for this session is unknown: never replayed, never relaunched.
function classifySendRefusal(error, meta, session) {
  const sent = meta?.schema === 'aiterm.send-effect.v1' && Object.keys(meta).sort().join() === 'effect,schema,session_id'
    && meta.session_id === session && ['not_started', 'possible'].includes(meta.effect) ? meta.effect : null
  if (sent) error.sendEffect = sent
  const unsent = sent === 'not_started' || error.effect === 'not_started' || error.executionError?.effect === 'not_started'
    || error.agentResumeResult?.input === 'not_sent'
  if (sent === 'possible' || error.executionError?.effect === 'possible' || error.agentResumeResult?.input === 'unknown' || !unsent)
    Object.assign(error, { code: 'BOT_SEND_OUTCOME_UNKNOWN', effect: 'possible', publicMessage: OUTCOME_UNKNOWN_MESSAGE })
  else if (sent && !error.code && Object.hasOwn(SEND_REFUSALS, error.aitermErrorCode ?? ''))
    Object.assign(error, structuredClone(SEND_REFUSALS[error.aitermErrorCode]))
}

export function textResult(result) {
  return result?.content?.find(item => item.type === 'text')?.text ?? ''
}

const prepared = new WeakMap()
const authConnectionError = code => Object.assign(new Error(code), { code, effect: 'not_issued' })
const unavailable = () => authConnectionError('AITERM_AUTH_CAPABILITY_UNCONFIRMED')
const variants = schema => {
  const values = schema?.anyOf ?? schema?.oneOf ?? [schema]
  return Array.isArray(values) ? values : []
}
const type = (schema, name) => variants(schema).some(value => value?.type === name || Array.isArray(value?.type) && value.type.includes(name))
const literal = (schema, value) => schema?.const === value || Array.isArray(schema?.enum) && schema.enum.includes(value)
const includes = (schema, values) => Array.isArray(schema?.enum) && values.every(value => schema.enum.includes(value))
const fields = (schema, names) => schema?.type === 'object' && schema.additionalProperties === false
  && Object.keys(schema.properties ?? {}).sort().join(',') === [...names].sort().join(',')
  && Array.isArray(schema.required) && names.every(name => schema.required.includes(name))
const strings = ['session_id', 'metadata_identity', 'native_id', 'pane_id', 'server_started', 'pane_started']
function binding(schema) {
  const p = schema?.properties
  return fields(schema, [...strings, 'launch_id', 'server_pid', 'pane_pid'])
    && strings.every(name => p[name]?.type === 'string')
    && type(p.launch_id, 'string') && type(p.launch_id, 'null')
    && ['server_pid', 'pane_pid'].every(name => p[name]?.type === 'integer'
      && (p[name].exclusiveMinimum === 0 || p[name].minimum >= 1))
}
function compatible(tool) {
  const p = tool?.inputSchema?.properties, out = tool?.outputSchema?.properties, ui = out?.auth_ui?.properties
  const response = variants(p?.response)
  return includes(p?.action, ['start', 'status', 'cancel', 'respond'])
    && includes(p?.harness, ['claude-code']) && p.session_id?.type === 'string' && p.relogin?.type === 'boolean'
    && binding(p.expected_binding) && p.expected_prompt_digest?.type === 'string'
    && ['^[a-f0-9]{64}$', '^[0-9a-f]{64}$'].includes(p.expected_prompt_digest.pattern)
    && response.some(s => fields(s, ['kind', 'value']) && literal(s.properties.kind, 'authorization_code')
      && s.properties.value?.type === 'string' && s.properties.value.minLength >= 1
      && s.properties.value.maxLength <= 8192 && s.properties.value.pattern === '^[!-~]+$')
    && response.some(s => fields(s, ['kind', 'id']) && literal(s.properties.kind, 'choice')
      && s.properties.id?.type === 'string' && s.properties.id.pattern === '^option-[1-9]$')
    && literal(out?.schema, 'aiterm.agent-auth-result.v1')
    && ['schema', 'harness', 'status', 'session_id', 'url', 'user_code', 'input_required', 'message'].every(name => tool.outputSchema.required?.includes(name))
    && out?.input_required?.type === 'boolean'
    && ['session_id', 'url', 'user_code', 'message'].every(name => type(out?.[name], 'string') && type(out?.[name], 'null'))
    && includes(out?.status, ['waiting', 'authenticated', 'blocked', 'failed'])
    && literal(ui?.schema, 'aiterm.auth-ui.v1')
    && ['schema', 'stage', 'title', 'message', 'binding', 'url', 'user_code', 'input', 'prompt_digest', 'choices'].every(name => out.auth_ui.required?.includes(name))
    && includes(ui?.stage, ['open_url', 'device_code', 'paste_code', 'select', 'waiting', 'complete', 'failed', 'unavailable'])
    && variants(ui?.binding).some(binding) && type(ui?.binding, 'null')
    && ['authorization_code', 'choice', null].every(value => variants(ui?.input).some(s => literal(s, value) || value === null && s?.type === 'null'))
    && type(ui?.prompt_digest, 'string') && type(ui?.prompt_digest, 'null')
    && ui?.choices?.type === 'array' && fields(ui.choices.items, ['id', 'label'])
    && ['id', 'label'].every(name => ui.choices.items.properties[name]?.type === 'string')
}
function sameConnection(client, sdk, transport, pid) {
  if (!sdk || client.client !== sdk || client.transport !== transport || client.connecting || !transport
    || sdk.transport !== transport || !Number.isSafeInteger(pid) || pid <= 0 || transport.pid !== pid
    || sdk.getServerVersion?.()?.name !== 'aiterm')
    throw authConnectionError('AITERM_AUTH_CONNECTION_UNCONFIRMED')
}
function authConnection(client, sdk) {
  const evidence = prepared.get(sdk)
  if (!evidence) {
    sameConnection(client, sdk, client.transport, client.transport?.pid)
    throw unavailable()
  }
  if (evidence.owner !== client) throw authConnectionError('AITERM_AUTH_CONNECTION_UNCONFIRMED')
  sameConnection(client, sdk, evidence.transport, evidence.pid)
}
async function authCapability(client) {
  await client.connect()
  const sdk = client.client, transport = client.transport, pid = transport?.pid
  sameConnection(client, sdk, transport, pid)
  let cursor, found
  const cursors = new Set()
  for (let page = 0; page < 16; page++) {
    let result
    try { result = await listTools(sdk, cursor ? { cursor } : null) } catch { throw unavailable() }
    sameConnection(client, sdk, transport, pid)
    if (!Array.isArray(result?.tools)) throw unavailable()
    for (const tool of result.tools) if (tool?.name === 'agent_auth') {
      if (found) throw unavailable()
      found = tool
    }
    if (!result.nextCursor) { cursor = null; break }
    if (typeof result.nextCursor !== 'string' || cursors.has(result.nextCursor)) throw unavailable()
    cursor = result.nextCursor; cursors.add(cursor)
  }
  if (cursor || !compatible(found)) throw unavailable()
  prepared.set(sdk, { owner: client, transport, pid })
  return sdk
}

// Z-b2 C3: Aiterm resolves CODEX_BIN/CLAUDE_BIN and PATH from the launcher MCP's own process.env,
// so these are set before that short-lived process starts. Only release components change tool resolution:
// a builtin capture leaves the Bot's own PATH order (.local/bin, node_modules/.bin, env.sh) untouched.
export function runtimeLaunchEnv(runtime, path = '') {
  const { components } = runtime
  const release = id => components[id].origin === 'release' ? components[id] : null
  // Release prefixes hold only their own package's bins, so prepending them shadows nothing else.
  const dirs = [...new Set(Object.keys(components).filter(release).flatMap(id => Object.values(components[id].bin).map(bin => dirname(bin))))]
  return {
    ...(release('runtime-codex') ? { CODEX_BIN: components['runtime-codex'].bin.codex } : {}),
    ...(release('runtime-claude-code') ? { CLAUDE_BIN: components['runtime-claude-code'].bin.claude } : {}),
    ...(dirs.length ? { PATH: [...dirs, ...(path ? [path] : [])].join(':') } : {}),
    // '' = builtin; unset would let later hooks/lazy MCP follow a newer selection mid-session (runtime-exec.mjs).
    BELLTEAM_RUNTIME_GENERATION: runtime.generation ?? '',
  }
}
