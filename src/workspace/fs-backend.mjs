import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runWorkspaceWorkerOp } from './fs-worker.mjs'

const WORKER_PATH = fileURLToPath(new URL('./fs-worker.mjs', import.meta.url))

// A remote seat (macOS / Linux / Windows) runs this same worker with the terminal's Node, sent as source inside the program.
const REMOTE_OPS = new Set(['tree', 'read', 'write'])
let workerUrl
function remoteProgram(op, payload) {
  workerUrl ??= `data:text/javascript;base64,${readFileSync(WORKER_PATH).toString('base64')}`
  // the request stays alone on its own line (terminals README "runNodeOnTerminal")
  return `const request =
${JSON.stringify({ op, payload })}
;
import('${workerUrl}').then(worker => worker.runWorkspaceWorkerOp(request.op, request.payload)).then(
  data => ({ ok: true, data }),
  e => ({ ok: false, error: { code: e.code ?? 'WORKSPACE_FAILED', status: e.status ?? 500, message: e.message, currentEtag: e.currentEtag, currentContent: e.currentContent } }),
).then(answer => process.stdout.write(JSON.stringify(answer) + '\\n'))`
}

function unwrapWorkerOutput(stdout) {
  const line = String(stdout ?? '').trim().split('\n').pop()
  let parsed
  try { parsed = JSON.parse(line) }
  catch { throw Object.assign(new Error('Invalid workspace worker response'), { code: 'WORKSPACE_WORKER_INVALID', status: 502 }) }
  if (parsed?.ok) return parsed.data
  const e = parsed?.error ?? {}
  throw Object.assign(new Error(e.message ?? e.code ?? 'Workspace worker error'), {
    code: e.code ?? 'WORKSPACE_FAILED',
    status: e.status ?? 500,
    ...(e.currentEtag !== undefined ? { currentEtag: e.currentEtag } : {}),
    ...(e.currentContent !== undefined ? { currentContent: e.currentContent } : {}),
  })
}

export function createWorkspaceBackend({ bots, seatRun = null, terminals = () => null } = {}) {
  async function resolveBot(botId) {
    await bots?.refresh?.()
    if (!botId) {
      const first = bots ? [...bots.values()][0] : null
      if (!first) throw Object.assign(new Error('No bot available'), { code: 'BOT_NOT_FOUND', status: 404 })
      return first
    }
    const bot = bots?.get(botId)
    if (!bot) throw Object.assign(new Error(`Bot not found: ${botId}`), { code: 'BOT_NOT_FOUND', status: 404 })
    return bot
  }

  function botDefaultRoot(bot) {
    return bot?.projectRoot || bot?.project || '/srv/bellteam'
  }

  // signal stops a local seat process (its whole group, rg included) or the in-process op; a remote run finishes on its own.
  async function execute(bot, op, payload = {}, { signal } = {}) {
    if (bot?.terminalId) {
      if (!REMOTE_OPS.has(op)) throw Object.assign(new Error(`Operation ${op} is not supported on a remote seat`), { code: 'REMOTE_OP_UNSUPPORTED', status: 501 })
      const termService = typeof terminals === 'function' ? terminals() : terminals
      if (!termService?.connection?.runNodeOnTerminal) {
        throw Object.assign(new Error('Remote terminal service unavailable'), { code: 'TERMINAL_UNAVAILABLE', status: 503 })
      }
      const res = await termService.connection.runNodeOnTerminal({
        botId: bot.id,
        terminalId: bot.terminalId,
        cwd: bot.projectRoot,
        program: remoteProgram(op, payload),
        timeoutMs: 20_000,
        maxBuffer: 24 * 1024 * 1024,
      }).catch(error => {
        // terminals throws a fixed code without an HTTP status
        throw Object.assign(error, { status: { TERMINAL_TIMEOUT: 504, OUTPUT_TOO_LARGE: 413 }[error.code] ?? 503 })
      })
      return unwrapWorkerOutput(res.stdout)
    }
    if (seatRun) {
      const res = await seatRun(process.execPath, [WORKER_PATH, op], {
        input: JSON.stringify(payload),
        acceptNonzero: true,
        signal,
        maxBuffer: 24 * 1024 * 1024,
      })
      return unwrapWorkerOutput(res.stdout)
    }
    return runWorkspaceWorkerOp(op, payload, { signal })
  }

  return {
    resolveBot,
    botDefaultRoot,
    execute,
  }
}
