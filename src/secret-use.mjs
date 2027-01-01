import { createSeatProcessRunner } from './seat-process.mjs'

const failure = (code, status) => Object.assign(new Error(code), { code, status })
const MAX_OUTPUT = 1024 * 1024
const TIMEOUT_MS = 10 * 60 * 1000

// A Bot uses a value it requested: the value goes from this process's memory only to the stdin of a
// command in that Bot's own seat (seat UID, own project). It never enters MCP arguments or the reply.
// botId is the seat the HTTP ingress resolved, never a body field. With the usage facade, reading the
// request and resolving the value each take a fresh method-limited system capability.
// A Bot whose members profile has a terminalId (remote seat, Owner Option A 2026-12-03) runs on that terminal through terminals :: connection.runOnTerminalStdin;
// the value is that call's stdin only. Without the port such a Bot is refused (SECRET_USE_UNAVAILABLE), never run inside the container.
export function createSecretUse({ secretRequests, systemContext = null, projectPath, runner = createSeatProcessRunner, terminals = null, memberTerminal = null }) {
  const read = id => systemContext ? secretRequests.read(id, systemContext('secrets.get')) : secretRequests.get(id)
  const resolveValue = id => secretRequests.resolveValue(id, systemContext?.('secrets.resolveRequest'))
  // cwd is a clone seat's own folder (seat-clones.md SC8b): env still comes from the Bot project, only the command's directory moves.
  // terminalId is the terminal that folder is on, set only for a terminal member's clone (seat-clones README 10.6).
  return async (id, { botId, command, args = [], cwd, terminalId } = {}) => {
    if (typeof command !== 'string' || !command || command.includes('\0') || !Array.isArray(args) || args.length > 256
      || !args.every(value => typeof value === 'string' && !value.includes('\0'))) throw failure('SECRET_USE_COMMAND_INVALID', 400)
    const item = await read(id)
    if (typeof botId !== 'string' || item?.botId !== botId) throw failure('SECRET_REQUEST_NOT_FOUND', 404)
    if (item.status === 'pending') throw failure('SECRET_REQUEST_PENDING', 409) // the Owner has not answered yet: wait, do not re-request
    if (item.status !== 'submitted') throw failure('SECRET_REQUEST_CLOSED', 409)
    const own = memberTerminal ? await memberTerminal(botId) : null
    // Wrong connection target: two terminals can share one folder path, so the folder alone cannot tell that the member moved.
    if (terminalId && terminalId !== own?.terminalId) throw failure('TERMINAL_NOT_REGISTERED', 409)
    if (own?.terminalId && typeof terminals?.runOnTerminalStdin !== 'function') throw failure('SECRET_USE_UNAVAILABLE', 503)
    const run = own?.terminalId ? null : runner(projectPath(botId))
    let value = await resolveValue(id)
    try {
      const result = run
        ? await run(...(cwd ? ['/bin/sh', ['-c', 'cd -- "$1" && shift && exec "$@"', 'sh', cwd, command, ...args]] : [command, args]), { input: value, acceptNonzero: true, maxBuffer: MAX_OUTPUT, signal: AbortSignal.timeout(TIMEOUT_MS) })
        : await terminals.runOnTerminalStdin({ botId, terminalId: own.terminalId, cwd: cwd ?? own.projectRoot, command, args, stdin: value, timeoutMs: TIMEOUT_MS })
      const secret = value.trim()
      const mask = text => secret ? text.split(secret).join('[secret]') : text
      return { exitCode: result.code ?? result.exitCode, signal: result.signal ?? null, stdout: mask(result.stdout), stderr: mask(result.stderr), oneTime: Boolean(item.oneTime) }
    } finally { value = null }
  }
}
