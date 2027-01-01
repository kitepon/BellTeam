// The fixed entry and run-seat-command have already loaded this target's env
// as UID1000. Only the MCP result crosses back; environment values stay here.
import { writeFileSync } from 'node:fs'
import { AitermClient, accountLoginEnvironment, runtimeLaunchEnv } from './aiterm-client.mjs'
import { authenticationPreflightFailure, launchRefusal, startupScreenExcerpt } from './agent-launch-error.mjs'
import { mcpRequestContext } from './mcp-request-context.mjs'
import { returnedMcpError } from './returned-mcp-error.mjs'
import { cloneLaunchCwd } from './seat-command.mjs'
import { isTerminalPath } from './terminals/paths.mjs'
import { OPENCODE_MACHINE, OPENCODE_KEY_NAMES } from './opencode-fuel.mjs'

let client, issued = false
try {
  if (process.getuid() !== 1000 || process.geteuid() !== 1000 || process.getgid() !== 1000)
    throw Error('SEAT_LAUNCH_IDENTITY')
  // execution.md "Which processes of a working seat are protected": the launcher, its one-shot Aiterm and a tmux server it starts go after seat commands.
  try { writeFileSync('/proc/self/oom_score_adj', '500\n') } catch {}
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const request = JSON.parse(Buffer.concat(chunks).toString())
  // A terminal launch (one launch path) runs the CLI on the terminal: cwd is that folder and only named private env crosses.
  // cwd is the terminal's native absolute form (POSIX /... or Windows X:\...); terminals checks it against the real OS.
  // A launch on the `remote` route (a532b2s2) is a terminal launch too: its cwd is the other machine's folder and its private env crosses by name.
  const terminal = request.launch && (Object.hasOwn(request.launch, 'terminal') || Object.hasOwn(request.launch, 'remote'))
  let names = request.privateEnvNames
  const privateEnv = request.privateEnv ?? {}
  const name = key => typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)
  // A clone launch (local only) is the clone's folder together with its three names; neither is accepted alone.
  const clone = Object.hasOwn(request, 'cloneEnv')
  const cwd = clone ? cloneLaunchCwd(process.cwd(), request.cloneEnv) : process.cwd()
  // opencode-seat.md "Key port": a local OpenCode launch or model-list read may carry the one key, on stdin only.
  const openCode = request.launch?.harness === OPENCODE_MACHINE && !terminal
  const tool = request.tool === 'agent_models' && openCode ? 'agent_models' : 'agent_launch'
  const keyed = openCode && Object.hasOwn(request, 'privateEnv')
  if (!request.launch || (request.tool !== undefined && tool !== request.tool) || (clone && (terminal || cwd === null)) || Object.hasOwn(request.launch, 'env_vars')
    || (keyed && (Object.keys(privateEnv ?? {}).join() !== OPENCODE_KEY_NAMES[0] || typeof privateEnv[OPENCODE_KEY_NAMES[0]] !== 'string' || !privateEnv[OPENCODE_KEY_NAMES[0]]))
    || (terminal ? !['macos', 'windows'].some(os => isTerminalPath(os, request.launch.cwd))
      || !Array.isArray(names) || names.length < 1 || names.length > 16 || !names.every(name) || new Set(names).size !== names.length
      || !privateEnv || typeof privateEnv !== 'object' || Array.isArray(privateEnv)
      || !Object.entries(privateEnv).every(([key, value]) => names.includes(key) && key !== 'CLAUDE_CODE_OAUTH_TOKEN' && typeof value === 'string' && value.length > 0)
      : request.launch.cwd !== cwd || !keyed && (Object.hasOwn(request, 'privateEnvNames') || Object.hasOwn(request, 'privateEnv'))))
    throw Error('SEAT_LAUNCH_ARGUMENTS')
  // The launch's captured runtime must be in this MCP process's env before it starts (Aiterm reads its own process.env).
  if (request.runtime) Object.assign(process.env, runtimeLaunchEnv(request.runtime, process.env.PATH))
  // harness-accounts.md: a 2nd seat differs only in its login; read here as the seat user, given only to this CLI's env.
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN
  if (request.claudeLogin !== undefined) Object.assign(process.env, await accountLoginEnvironment(request.claudeLogin, process.env))
  // A legacy 1st (no token file yet) adds no login: the terminal keeps its own, so the name is not forwarded.
  if (terminal && process.env.CLAUDE_CODE_OAUTH_TOKEN === undefined) names = names.filter(key => key !== 'CLAUDE_CODE_OAUTH_TOKEN')
  // stdin only: never argv, disk or log. The login token still comes only from claudeLogin.
  // An OpenCode process gets a Gemini key only from this request, never one the environment already had (a terminal launch too).
  if (request.launch.harness === OPENCODE_MACHINE) for (const key of OPENCODE_KEY_NAMES) delete process.env[key]
  Object.assign(process.env, privateEnv, request.cloneEnv)
  if (terminal && !names.every(key => typeof process.env[key] === 'string' && process.env[key])) throw Error('SEAT_LAUNCH_ARGUMENTS')
  client = new AitermClient({ command: request.command, args: request.args, env: process.env, ...(request.runtime ? { runtimeCapture: request.runtime } : {}) })
  // Aiterm takes names and reads values from its own seat-owned MCP process. A terminal gets only the named ones, never server PATH/HOME.
  const env_vars = terminal ? [...names] : Object.keys(process.env).filter(key => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
  // Only this launcher's Aiterm reads it (account roots, harness-accounts.md E1); it is not forwarded to the seat.
  if (typeof request.claudeConfigRoots === 'string' && request.claudeConfigRoots) process.env.AITERM_CLAUDE_CONFIG_ROOTS = request.claudeConfigRoots
  let response
  try {
    issued = true
    const passed = tool === 'agent_models' ? (keyed ? { env_vars: [OPENCODE_KEY_NAMES[0]] } : {}) : { env_vars }
    response = { result: await client.call(tool, { ...request.launch, ...passed }, { meta: request.meta }) }
  } catch (error) {
    const agentLaunchError = authenticationPreflightFailure(error.agentLaunchError)
    const refusal = launchRefusal(error.launchRefusal)
    const excerpt = startupScreenExcerpt(error.startupScreenExcerpt)
    const mcp_error = returnedMcpError(error)
    const mcp_request = mcpRequestContext(error)
    response = { error: { ...Object.fromEntries(['message', 'code', 'status', 'publicMessage',
      'aitermResponseReturned', 'aitermErrorCode', 'executionError', 'launch', 'resumeUnavailable', 'effect',
      // Closed tokens AitermClient built for the restart-resume row (BugHub d23c7c27); without them the row named neither.
      'resumeFailure', 'metaKeys', 'launchMeta'].filter(key => error[key] !== undefined).map(key => [key, error[key]])),
    ...(mcp_request ? { mcp_request } : {}), ...(agentLaunchError ? { agentLaunchError } : {}), ...(refusal ? { launchRefusal: refusal } : {}), ...(excerpt ? { startupScreenExcerpt: excerpt } : {}), ...(mcp_error ? { mcp_error } : {}) } }
  }
  await client.close()
  client = null
  process.stdout.write(JSON.stringify(response))
} catch (error) {
  // A refusal before agent_launch was issued keeps its own code (remote-seat.md step 5); anything else stays an exit failure.
  const code = /^SEAT_LAUNCH_[A-Z_]{1,40}$/u.test(error?.message) ? error.message : null
  if (!issued && code) process.stdout.write(JSON.stringify({ error: { message: code, code, effect: 'not_started' } }))
  else {
    process.stderr.write('BELLTEAM_SEAT_LAUNCH_FAILED\n')
    process.exitCode = 1
  }
} finally {
  await client?.close().catch(() => {})
}
