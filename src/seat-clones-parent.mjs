// Body side of the seat-clones child (docs/architecture/modules/seat-clones/README.md §1 "Child hosting", SC7).
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SEAT_BYTES } from './memory-pressure.mjs'
import * as workspaces from './seat-clones/workspace.mjs'

const WORKSPACE_CLI = fileURLToPath(new URL('./seat-clones/workspace-cli.mjs', import.meta.url))
const CLONE_DIR = /^(.+)\/work\/\.clones\/[0-9a-f]{12}$/u
export const SWEEP_MS = 60_000
const fail = (code, status = 503) => Object.assign(new Error(code), { code, status })

// A terminal runs the server's own workspace modules, so nothing is installed there and program and manifest always match.
const BIN = ['scripts/bellteam-clone-worktree.mjs', 'src/seat-clones/workspace.mjs', 'src/json-file.mjs']
const dataUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
let shipped = null
const ship = () => shipped ??= Promise.all(BIN.map(name => readFile(new URL(`../${name}`, import.meta.url), 'utf8'))).then(sources => {
  const bin = Object.fromEntries(BIN.map((name, index) => [name, sources[index]]))
  const module = bin['src/seat-clones/workspace.mjs'].replace("'../json-file.mjs'", `'${dataUrl(bin['src/json-file.mjs'])}'`)
  return { bin, url: dataUrl(module) }
})
const answerLine = stdout => { try { return JSON.parse(String(stdout).trim().split('\n').at(-1)) } catch { return null } }
const terminalProgram = (url, op, cloneDir, input) => `;(async () => {
  const { runOperation } = await import(${JSON.stringify(url)})
  process.stdout.write(JSON.stringify(await runOperation(${JSON.stringify(op)}, ${JSON.stringify(cloneDir)}, ${JSON.stringify(input)})) + '\\n')
})()`
// README §10.3: what a clone needs there, and the OS's own reading of its memory (a reading that fails holds nothing).
const PROBE_PROGRAM = `;(() => {
  const { execSync } = require('node:child_process')
  const run = command => { try { return execSync(command, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 }) } catch { return null } }
  const version = text => /(\\d+)\\.(\\d+)/.exec(text || '')?.slice(1).map(Number)
  const below = (found, major, minor) => found[0] < major || found[0] === major && found[1] < minor
  const git = version(run('git --version')), throughline = version(run('throughline --version'))
  let held = false
  try {
    if (process.platform === 'darwin') held = Number(run('sysctl -n kern.memorystatus_vm_pressure_level')) >= 2
    else if (process.platform === 'linux') held = Number(/^MemAvailable:\\s+(\\d+)/m.exec(require('node:fs').readFileSync('/proc/meminfo', 'utf8'))[1]) * 1024 < ${SEAT_BYTES}
    else if (process.platform === 'win32') held = require('node:os').freemem() < ${SEAT_BYTES}
  } catch {}
  const reason = !git || below(git, 2, 38) || throughline && below(throughline, 0, 28) ? 'tools' : held ? 'memory' : null
  process.stdout.write(JSON.stringify(reason ? { ready: false, reason } : { ready: true }) + '\\n')
})()`
// Failures that say the program itself was wrong would repeat on every sweep: every other one is the terminal not being reached.
const NOT_TRANSPORT = new Set(['OUTPUT_TOO_LARGE', 'COMMAND_INVALID'])
const TERMINAL_MAX_MS = 10 * 60_000, TERMINAL_ANSWER_MAX = 24 * 1024 * 1024
const QUICK = new Set(['createWorkspace', 'remove'])

// Workspace operations run as the seat user in the Bot project; without a seat runtime (dev, tests) they run here.
export function createCloneWorkspacePort({ bots, runnerFor = null, connection = null, supportsRemoteClones = null }) {
  // One operation per clone folder at a time: an effect timeout or child restart does not stop the seat command.
  const tails = new Map()
  // The folder's own terminal, never the member's current one; terminals checks it is still the member's.
  const onTerminal = async (op, cloneDir, { at, ...input }) => {
    const { botId, terminalId, projectRoot } = at
    const id = String(cloneDir).slice(-12)
    // Named protection: wrong target. Only a clone folder under that project root is ever written or removed.
    if (!/^[0-9a-f]{12}$/u.test(id) || typeof projectRoot !== 'string' || !projectRoot || cloneDir !== workspaces.terminalJoin(projectRoot, 'work', '.clones', id))
      throw fail('CLONE_WORKSPACE_INVALID', 400)
    if (!connection) throw fail('WORKSPACE_UNREACHABLE')
    const { bin, url } = await ship()
    let result
    try {
      result = await connection().runNodeOnTerminal({ botId, terminalId, cwd: projectRoot, maxBuffer: TERMINAL_ANSWER_MAX,
        ...(!QUICK.has(op) && { timeoutMs: TERMINAL_MAX_MS }),
        program: terminalProgram(url, op, cloneDir, op === 'createWorkspace' ? { ...input, bin } : input) })
    } catch (error) {
      if (NOT_TRANSPORT.has(error?.code)) throw error
      throw fail('WORKSPACE_UNREACHABLE')
    }
    const answer = answerLine(result.stdout)
    if (!answer) throw fail('CLONE_WORKSPACE_FAILED')
    if (!answer.ok) throw Object.assign(new Error(answer.message), { code: answer.code, status: 503 })
    return answer.value
  }
  const probe = async botId => {
    const bot = bots.get(botId)
    if (!bot?.terminalId || !connection || !await supportsRemoteClones?.()) return { ready: false, reason: 'unsupported' }
    try {
      const { stdout } = await connection().runNodeOnTerminal({ botId, terminalId: bot.terminalId, cwd: bot.projectRoot, program: PROBE_PROGRAM })
      return answerLine(stdout) ?? { ready: false, reason: 'tools' }
    } catch { return { ready: false, reason: 'unreachable' } }
  }
  const run = async (op, cloneDir, input = {}) => {
    if (input.at) return onTerminal(op, cloneDir, input)
    const project = CLONE_DIR.exec(cloneDir ?? '')?.[1]
    // Named protection: wrong target. Only a clone folder of a registered Bot is ever written or removed.
    if (!project || ![...bots.values()].some(bot => bot.project === project)) throw fail('CLONE_WORKSPACE_INVALID', 400)
    if (!runnerFor) {
      return op === 'createWorkspace' ? workspaces.createWorkspace(cloneDir, input.taskText)
        : workspaces[op](cloneDir, input.options)
    }
    const { stdout } = await runnerFor(project)(process.execPath, [WORKSPACE_CLI, op, cloneDir], { input: JSON.stringify(input) })
    const answer = JSON.parse(stdout)
    if (!answer.ok) throw Object.assign(new Error(answer.message), { code: answer.code, status: 503 })
    return answer.value
  }
  const port = (op, cloneDir, input = {}) => {
    const folder = `${input.at?.terminalId ?? ''}\0${cloneDir}`
    const key = JSON.stringify([op, input]), last = tails.get(folder)
    if (last?.key === key) return last.done // the same call again joins the running one
    const entry = { key, done: (last?.done.catch(() => {}) ?? Promise.resolve()).then(() => run(op, cloneDir, input)) }
    tails.set(folder, entry)
    const drop = () => { if (tails.get(folder) === entry) tails.delete(folder) }
    entry.done.then(drop, drop)
    return entry.done
  }
  // The clone folders of every local Bot, for the orphan sweep (README §12.4).
  const list = async () => {
    const found = []
    for (const bot of bots.values()) {
      if (bot.terminalId || !bot.project) continue
      try {
        for (const entry of await readdir(join(bot.project, 'work', '.clones'), { withFileTypes: true })) {
          if (entry.isDirectory() && /^[0-9a-f]{12}$/u.test(entry.name)) found.push({ botId: bot.id, cloneId: entry.name })
        }
      } catch (error) {
        // One unreadable project must not stop the sweep of the others.
        if (error.code !== 'ENOENT') process.stderr.write(`seat-clones list ${bot.id}: ${error.message}\n`)
      }
    }
    return found
  }
  return Object.assign(port, { probe, list })
}

// SC6: the last counts the child published, display only. A child restart keeps them until the new child publishes.
export function createActiveCounts({ report = () => {} } = {}) {
  let counts = {}, addressable = {}
  const listeners = new Set()
  return {
    replace({ counts: next = {}, addressable: listed = {} }) {
      const changed = [...new Set([...Object.keys(counts), ...Object.keys(next), ...Object.keys(addressable), ...Object.keys(listed)])]
        .filter(botId => counts[botId] !== next[botId] || JSON.stringify(addressable[botId]) !== JSON.stringify(listed[botId]))
      counts = { ...next }
      addressable = { ...listed }
      if (!changed.length) return
      for (const listener of listeners) {
        try { listener(changed) } catch (error) { report(error) }
      }
    },
    read: () => ({ ...counts }),
    addressable: () => ({ ...addressable }),
    watch(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

export function createSeatClonesEffects({ bots, transport, lattice, processWaits, conversation, workspace, activeCounts = null }) {
  const botOf = async id => {
    await (bots.readCached ?? bots.refresh)?.call(bots)
    return bots.get(id) ?? null
  }
  // The child keeps only a few Bot fields; execution gets the registry's current record.
  const current = async target => ({ ...target, bot: await botOf(target.bot.id) ?? target.bot })
  const need = port => { if (!port) throw fail('SEAT_CLONES_NEIGHBOR_UNAVAILABLE'); return port }
  const effects = {
    'member.bot': ({ botId }) => botOf(botId),
    'observe.activeCounts': published => need(activeCounts).replace(published),
    'conversation.recordCloneTurn': ({ botId, input }) => need(conversation.recordCloneTurn && conversation).recordCloneTurn(botId, input),
    'member.cancelClone': input => need(processWaits()).cancelClone(input),
    'lattice.taskStates': input => need(lattice()).tasksState(input),
    'lattice.taskNote': input => need(lattice()).tasksNote(input),
    'lattice.taskStart': input => need(lattice()).tasksStart(input),
    'lattice.taskRelease': input => need(lattice()).tasksRelease(input),
    'lattice.taskCreateAdhoc': input => need(lattice()).tasksCreateAdhoc(input),
    'lattice.taskArchiveAdhoc': input => need(lattice()).tasksArchiveAdhoc(input),
    'execution.runClone': async ({ input }) => transport.runClone(await current(input)),
    'execution.sendClone': ({ sessionName, message, options }) => transport.sendClone(sessionName, message, options),
    'execution.cloneStatus': async ({ target }) => transport.cloneStatus(await current(target)),
    'execution.stopClone': async ({ target, options }) => transport.stopClone(await current(target), options),
    'conversation.releaseCloneDeliveries': ({ botId, cloneId }) => conversation.releaseCloneDeliveries(botId, cloneId),
    'conversation.deliverCloneReport': input => need(conversation.deliverCloneReport && conversation).deliverCloneReport(input),
    'conversation.returnOffloadedDm': input => need(conversation.returnOffloadedDm && conversation).returnOffloadedDm(input),
    'workspace.createWorkspace': ({ cloneDir, taskText, at }) => workspace('createWorkspace', cloneDir, { taskText, at }),
    'workspace.capture': ({ cloneDir, at }) => workspace('capture', cloneDir, { at }),
    'workspace.integrate': ({ cloneDir, options, at }) => workspace('integrate', cloneDir, { options, at }),
    'workspace.cleanup': ({ cloneDir, options, at }) => workspace('cleanup', cloneDir, { options, at }),
    'workspace.remove': ({ cloneDir, at }) => workspace('remove', cloneDir, { at }),
    'workspace.captureReadOnly': ({ cloneDir, at }) => workspace('captureReadOnly', cloneDir, { at }),
    'workspace.recycle': ({ cloneDir, options, at }) => workspace('recycle', cloneDir, { options, at }),
    'workspace.probe': ({ botId }) => workspace.probe(botId),
    'workspace.reclaim': ({ cloneDir, at }) => workspace('reclaim', cloneDir, { at }),
    'workspace.list': () => workspace.list(),
  }
  return async (method, params) => effects[method](params)
}

// The port every neighbor uses. A child that is starting or restarting rejects; it never reads as absent.
export function createSeatClonesFacade({ controller, transport, engine = () => 'builtin', paused = () => false, report = () => {}, setTimer = setInterval, clearTimer = clearInterval, activeCounts = createActiveCounts({ report }) }) {
  const call = async (method, params = {}) => {
    try { return await controller.request(method, params) }
    catch (error) {
      // Not reached the child: the one code the lattice and seat entrances know.
      if (!/^SEAT_CLONES_(NOT_ACCEPTING|NOT_ACCEPTED|IPC_DISCONNECTED)$/u.test(error?.code)) throw error
      throw fail('SEAT_CLONES_UNAVAILABLE')
    }
  }
  // AiControl owns the pause; a failed resumeAll is retried while it stays enabled.
  let resumeOwed = false, watched = null, heard = null, timer = null, sweeping = false
  const resumeAll = async () => {
    try { await call('resumeAll'); resumeOwed = false }
    catch (error) { resumeOwed = true; throw error }
  }
  const watchTurns = async () => {
    // A listener lives in one engine generation, so a swapped engine is watched again.
    const current = engine()
    if (current === null || current === watched) return
    watched = current
    try { await transport.onCloneTurn(turn => { void call('onCloneTurn', turn).catch(report) }) }
    catch (error) { watched = null; throw error }
  }
  // An engine without clone words yet records answers only.
  const watchWords = async () => {
    const current = engine()
    if (current === null || current === heard) return
    heard = current
    try { await transport.onCloneWords?.(words => { void call('onCloneWords', words).catch(report) }) }
    catch (error) { heard = null; throw error }
  }
  const sweep = async () => {
    if (sweeping) return
    sweeping = true
    try {
      if (engine() === null) return
      await watchTurns().catch(report)
      await watchWords().catch(report)
      if (resumeOwed && !paused()) await resumeAll()
      await call('tick')
    } catch (error) { report(error) }
    finally { sweeping = false }
  }
  const facade = {
    // Without a clone-capable engine the leases still hold; nothing new is offered or started.
    held: async input => { const value = await call('held', input); return engine() === null ? { ...value, openKeys: [] } : value },
    dispatch: async input => engine() === null ? { spawnedCloneId: null } : call('dispatch', input),
    launch: input => engine() === null ? Promise.reject(fail('CLONE_UNSUPPORTED', 400)) : call('launch', input),
    leaseOf: input => call('leaseOf', input),
    bind: input => call('bind', input),
    confirm: input => call('confirm', input),
    unbind: input => call('unbind', input),
    resolveSession: input => call('resolveSession', input),
    resolveTarget: (botId, cloneId) => call('resolveTarget', { botId, cloneId }),
    listActive: botId => call('listActive', { botId }),
    stopAll: () => { resumeOwed = false; return call('stopAll') },
    resumeAll,
    async stopBot(botId, { removal = false } = {}) {
      const { unconfirmedBotIds, commandsConfirmed } = await call('stopBot', { botId, forRemoval: removal })
      return { unconfirmedCloneSessions: unconfirmedBotIds.includes(botId) ? [botId] : [], commandsConfirmed }
    },
    abortBotRemoval: botId => call('releaseBot', { botId }),
    removeBot: botId => call('removeBot', { botId }),
    sweep,
    activeCounts: () => activeCounts.read(),
    addressableClones: () => activeCounts.addressable(),
    watchActiveCounts: listener => activeCounts.watch(listener),
    start() {
      if (timer) return
      void watchTurns().catch(report)
      void watchWords().catch(report)
      timer = setTimer(() => { void sweep() }, SWEEP_MS)
      timer?.unref?.()
    },
    close() { clearTimer(timer); timer = null },
  }
  return facade
}
