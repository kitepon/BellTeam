// Assembly: the one place the real backends meet the driver (README §2). execution (Kilo) receives the port this returns.
import { readFileSync } from 'node:fs'
import { createDriver, MODELS_TAB } from './driver.mjs'
import { createMemory } from './memory.mjs'
export { MODELS_TAB }
import { createForegroundLock, createGeminiPage } from './gemini-page.mjs'
import { createMcpBackend } from './mcp-backend.mjs'
import { createSeatFs } from './seat-fs.mjs'
import { createGeminiWebSeatPort } from './seat-port.mjs'
import { createCloneStore, createSessionStore } from './session-store.mjs'
import { createToolHub, fsBackend } from './tool-hub.mjs'
import { createSeatProcessRunner } from '../seat-process.mjs'
import { createThroughlineRunner } from '../throughline-runner.mjs'
import { createUserToolBackends } from './user-tools.mjs'

// geminiTab = browser-gemini-tab facade; launchContext(botId) = members' 4-layer start text; projectRoot(botId) = /srv/bellteam/bots/<id>.
// The installed Ratchet hook module; missing or older than the gates -> the matching check is simply absent (not a guard that stops the seat).
const RATCHET = '/srv/bellteam/shared/tools/ratchet/current/bin/bellteam-ratchet.mjs'
const loadRatchet = () => import(RATCHET).catch(() => ({}))

// Binds the Ratchet hook functions to one seat: its session id is the botId, so the read and `gh pr list` ledger is per seat.
// project = the seat's project root: the kind:"bug" cause lock (<project>/.bellteam/bug-cause-lock.json) is read from there, not from this process's own env.
export function bindRatchet(r, botId, project) {
  const lockIo = project ? { readFileSync, env: { BELLTEAM_PROJECT: project } } : undefined
  return {
    bugLockIssue: r.bugLockIssue && lockIo ? file => r.bugLockIssue(file, lockIo) : undefined,
    diagramIssue: r.diagramIssue ? file => r.diagramIssue(file, id => (r.readNoted ? r.readNoted(botId, id) : true)) : undefined,
    commandIssue: r.commandIssue || r.prCommandIssue || (r.bugLockCommandIssue && lockIo) ? (command, cwd) => (lockIo ? r.bugLockCommandIssue?.(command, lockIo) : null) ?? r.commandIssue?.(command, cwd, () => r.readNoted?.(botId, 'gh-pr-list') ?? false) ?? r.prCommandIssue?.(command, cwd) ?? null : undefined,
    noteCommand: r.noteCommand ? command => r.noteCommand(botId, command) : undefined,
    noteRead: r.noteReads ? text => r.noteReads(botId, text) : undefined,
  }
}

// geminiTab.acquireFork({ botId, forkId }) -> { cdp, close() }: a fresh tab of the seat's browser for one fork (browser-gemini-tab, Ink).
export function createGeminiWebSeat({ callCount = null, pseudoMcp = false, connectorMention, geminiTab, launchContext, projectRoot, internalPort, callBridgeEnabled = false, diagramIssue, summary, mcpBackend = createMcpBackend, loginPollMs = 3000, ensureGoogleLogin = geminiTab?.ensureGoogleLogin?.bind(geminiTab), userTools = createUserToolBackends, ratchet = loadRatchet, seatRunner = project => createSeatProcessRunner(project), root, throughline = createThroughlineRunner({ root, seatCommands: true }) }) {
  let port
  // Every file read and command of a seat runs as the seat user (runtime seat-process); a failed command is a result, not a throw.
  const runners = new Map()
  const runFor = botId => {
    if (!runners.has(botId)) { const run = seatRunner(projectRoot(botId)); runners.set(botId, (command, args = [], options = {}) => run(command, args, { ...options, acceptNonzero: true }).then(r => ({ stdout: r.stdout, stderr: r.stderr, code: r.code ?? 0 }))) }
    return runners.get(botId)
  }
  const foreground = createForegroundLock() // one for all tabs: only the short bringToFront + real-input windows are serialized, never a turn
  const store = createSessionStore(projectRoot, runFor)
  const cloneStoreFor = (botId, cwd) => createCloneStore(cwd, runFor(botId))
  const hubFor = async (botId, mode, signal, clone) => {
    const seat = clone?.seat ?? botId, cwd = clone?.cwd ?? projectRoot(botId)
    // a clone's commands run in its own folder, with the member's environment
    const run = clone ? (command, args = [], options) => runFor(botId)('sh', ['-c', 'cd -- "$0" && exec "$@"', cwd, command, ...args], options) : runFor(botId)
    const base = `http://127.0.0.1:${internalPort}`
    const mcps = [mcpBackend({ url: `${base}/mcp`, headers: { 'X-Bellteam-Seat': seat } }),
      ...(callBridgeEnabled && !clone ? [mcpBackend({ url: `${base}/mcp/call-bridge`, headers: { 'X-Call-Bridge-Caller-Id': botId, 'X-Bellteam-Seat': botId } })] : [])]
    await Promise.all(mcps.map(backend => backend.init()))
    // A user tool that cannot start is left out; the seat keeps every other tool.
    const users = (await Promise.all((await Promise.resolve().then(() => userTools({ run: runFor(botId), project: projectRoot(botId) })).catch(() => [])).map(backend => backend.init().then(() => backend, () => null)))).filter(Boolean)
    const fs = createSeatFs({ cwd, mode, run: (command, args, options) => run(command, args, { ...options, signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal }), ...bindRatchet({ ...(await ratchet()), ...(diagramIssue ? { diagramIssue: (file, check) => diagramIssue(file, check) } : {}) }, botId, projectRoot(botId)) })
    return { hub: createToolHub([...mcps, ...users, fsBackend(fs)]), close: async () => { await Promise.all([...mcps, ...users].map(backend => backend.close?.())) } }
  }
  const driver = createDriver({
    store, hubFor, cloneStoreFor, pseudoMcp, connectorMention, summary, callCount, memory: createMemory({ run: throughline, projectRoot }),
    acquireFork: async ({ botId, forkId }) => { const { cdp, close } = await geminiTab.acquireFork({ botId, forkId }); return { page: createGeminiPage({ cdp, foreground, tag: `${botId}/${forkId}` }), close } }, // no onLoginDone: a fork's login never reaches the parent port
    acquire: async botId => { const { cdp } = await geminiTab.acquire({ botId }); return createGeminiPage({ cdp, foreground, onLoginDone: () => port.loginDone(botId), tag: botId }) },
  })
  port = createGeminiWebSeatPort({ driver, cloneStoreFor, openMainTab: botId => geminiTab.acquire({ botId }), instructions: launchContext, requestLogin: ({ botId }) => geminiTab.requestOwnerLogin({ botId }), ensureGoogleLogin,
    waitLogin: async botId => {
      const { cdp } = await geminiTab.acquire({ botId })
      const page = createGeminiPage({ cdp, foreground })
      await page.waitLogin({ pollMs: loginPollMs })
    } })
  return port
}
