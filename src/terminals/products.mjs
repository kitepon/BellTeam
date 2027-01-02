// KiteTab / agent-desktop / Code Mode gateway upkeep of a registered terminal (README "Terminal products"). The terminal's program is products-remote.cjs; this side
// starts it (never awaited), keeps the last result and says what to hand to a launch. Nothing here refuses or delays a launch.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRunner } from '../diagrams/runner.mjs'
import machine from './products.machine.json' with { type: 'json' }
import { message } from './messages.mjs'
import { HARNESS_TABLE } from '../members/harness-table.mjs'

const PROGRAM = readFileSync(new URL('./products-remote.cjs', import.meta.url), 'utf8')
const KITETAB_MINIMUM = '1.0.2'
const AGENT_DESKTOP = '1.4.1'
const CODEMODE = '0.1.0' // mcp-lazy-codemode, Leona's release
const RUN_MS = 10 * 60_000
const PRODUCTS = ['kitetab', 'agentDesktop', 'codemode', 'kiterecall']
// Raised when a stored result of an earlier program must no longer be handed to a launch.
const RESULT_FORM = 3
const ACTIONS = { NODE_TOO_OLD: 'products.node', NPM_INSTALL_FAILED: 'products.install', 
  KITETAB_ADDON: 'products.addon', ACCESSIBILITY: 'products.access', NO_DESKTOP_SESSION: 'products.desktop',
  UV_MISSING: 'products.uv', KITERECALL_INSTALL_FAILED: 'products.install', KITERECALL_REMOVED: 'products.recallRun', KITERECALL_OLD: 'products.recallRun', KITERECALL_PATH: 'products.recallRun',
  TYPESAFE_KEY: 'products.typesafeKey', CHROME_HISTORY: 'products.history', SELF_CHECK_FAILED: 'products.retry', TERMINAL_UNAVAILABLE: 'products.retry', BUSY: 'products.retry' }

const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false }
// Whether the caller mcp_config of this launch name takes a stdio server: 'any' only under the seat's own launch name, else from that Aiterm
// version on the container and the terminal (an older one refuses the whole launch).
const takesStdio = (harness, { container, terminal }) => {
  const row = Object.values(HARNESS_TABLE).find(({ aiterm }) => harness && Object.values(aiterm).includes(harness))
  if (row?.stdioMcpSince === 'any') return harness === row.aiterm.launch
  return Boolean(row?.stdioMcpSince) && [container, terminal].every(version => /^\d+\.\d+\.\d+$/.test(version ?? '') && !newer(row.stdioMcpSince, version))
}
export const kitetabPin = value => /^\d+\.\d+\.\d+$/.test(value ?? '') && newer(value, KITETAB_MINIMUM) ? value : KITETAB_MINIMUM
const identity = record => JSON.stringify([record.host, record.user, record.port, record.os, RESULT_FORM])

export function createProductUpkeep({ native, registry, remoteFor, file = null, pin = process.env.KITETAB_VERSION, now = () => new Date(), stopped = () => false }) {
  let stored = {}
  if (file) try { stored = JSON.parse(readFileSync(file, 'utf8')) } catch {} // missing or broken: the next run rebuilds it
  // products.machine.json, one runner per terminal: a second start while one runs joins it. `running` holds the runs for settled().
  const runners = new Map(), running = new Map()
  function runnerOf(terminalId) {
    let runner = runners.get(terminalId)
    if (runner) return runner
    runner = createRunner(machine, { actions: { run: ({ record }) => {
      running.set(terminalId, run(record).catch(() => {}).finally(() => { running.delete(terminalId); runner.send({ type: 'FINISHED' }) }))
    } } })
    runners.set(terminalId, runner)
    return runner
  }
  const save = () => {
    if (!file) return
    try { writeFileSync(`${file}.tmp`, JSON.stringify(stored), { mode: 0o600 }); renameSync(`${file}.tmp`, file) } catch {} // kept in memory; the next run writes again
  }
  const current = record => Object.hasOwn(stored, record.terminalId) && stored[record.terminalId].identity === identity(record) ? stored[record.terminalId] : null

  async function run(record) {
    const { terminalId } = record
    let answer = null, reason = 'TERMINAL_UNAVAILABLE', state = 'failed'
    try {
      const built = await remoteFor(terminalId)
      if (!built.remote) { reason = built.reason; state = 'unknown' }
      else {
        const result = await native.runRemote({ remote: built.remote, os: record.os, cwd: '/', command: 'node', args: ['-', kitetabPin(pin), AGENT_DESKTOP, CODEMODE], input: PROGRAM, timeoutMs: RUN_MS, maxBuffer: 65536 })
        const parsed = result.exitCode === 0 ? JSON.parse(String(result.stdout).trim().split('\n').at(-1)) : null
        if (parsed?.busy) { reason = 'BUSY'; state = 'unknown' }
        else if (PRODUCTS.every(name => typeof parsed?.[name]?.state === 'string')) answer = parsed
      }
    } catch {}
    const latest = await registry.target(terminalId).catch(() => null)
    if (stopped() || !latest || identity(latest) !== identity(record)) return
    const before = current(record)
    // A run that could not answer keeps the previous states and shows why.
    const failed = Object.fromEntries(PRODUCTS.map(name => [name, before?.[name].state && before[name].state !== 'unknown' ? { ...before[name], lastRunReason: reason } : { state, reason }]))
    const products = answer ? Object.fromEntries(PRODUCTS.map(name => [name, answer[name]])) : failed
    stored[terminalId] = { identity: identity(record), observedAt: now().toISOString(), ...products }
    save()
  }

  return {
    start(record) {
      if (stopped() || typeof native.runRemote !== 'function') return
      runnerOf(record.terminalId).send({ type: 'START', record })
    },
    settled: () => Promise.all(running.values()),
    view(record) {
      const entry = current(record), busy = runners.get(record.terminalId)?.value === 'running'
      if (!entry && !busy) return null
      const show = name => {
        const { state = 'unknown', reason, lastRunReason, note, version, installer } = entry?.[name] ?? {}
        const why = lastRunReason ?? reason
        return { state, ...(why ? { reason: why } : {}), ...(Object.hasOwn(ACTIONS, why ?? '') ? { action: message(ACTIONS[why], { command: installer ?? '', version: name === 'codemode' ? 24 : 22 }) } : {}),
          ...(note ? { note: message(note === 'TYPESAFE' ? 'products.typesafe' : 'products.openChrome') } : {}), ...(version ? { version } : {}) }
      }
      return { observedAt: entry?.observedAt ?? null, running: busy, kitetab: show('kitetab'), agentDesktop: show('agentDesktop'), codemode: show('codemode'), kiterecall: show('kiterecall') }
    },
    // `aiterm`: the versions this launch saw, {container, terminal}; read only for a gated harness.
    mcpServers(record, harness, aiterm = {}) {
      const entry = current(record)
      if (!takesStdio(harness, aiterm) || !entry) return null
      const { kitetab, agentDesktop, kiterecall } = entry, servers = {}
      if (kitetab.command && kitetab.state === 'ready') servers.kitetab = { command: kitetab.command, args: kitetab.args }
      if (agentDesktop.command && agentDesktop.state === 'ready') servers['agent-desktop'] = { command: agentDesktop.command, args: agentDesktop.args }
      if (kiterecall?.command && kiterecall.state === 'ready') servers.kiterecall = { command: kiterecall.command, args: kiterecall.args }
      return Object.keys(servers).length ? servers : null
    },
    // The Code Mode gateway's start command, under the same stdio gate as mcpServers.
    codeMode(record, harness, aiterm = {}) {
      const gateway = current(record)?.codemode
      if (!takesStdio(harness, aiterm) || !gateway?.command || gateway.state !== 'ready') return null
      return { command: gateway.command, args: gateway.args }
    },
    drop(terminalId) { if (delete stored[terminalId]) save() }
  }
}
