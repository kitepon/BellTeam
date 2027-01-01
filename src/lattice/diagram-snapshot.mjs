// lattice/README.md "Diagram snapshot": one diagrams.snapshot.v1 per main commit. The seat user builds it (LikeC4 lives in a
// seat-writable directory, so the server uid never executes it); this child validates the JSON, places it for Lattice and tells the owners.
import { spawn } from 'node:child_process'
import { constants, existsSync, readFileSync } from 'node:fs'
import { mkdir, open, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createRunner } from '../diagrams/runner.mjs'
import { CODE_CHARTS } from './code-chart.mjs'
import machine from './diagram-snapshot.machine.json' with { type: 'json' }

export const SNAPSHOT_SCHEMA = 'diagrams.snapshot.v1'
const DUE_MS = 120000, RUN_MS = 600000, MAX_BYTES = 16 * 1024 * 1024, MESSAGE_MAX = 4000
const SEAT_EXEC = '/usr/local/libexec/bellteam-seat-exec'
// $1 = diagrams command, $2 = work directory, $3 = repository URL, $4 = branch. A snapshot of an unchanged commit is not rebuilt.
const SCRIPT = `set -eu
umask 022
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
mkdir -p "$2"
[ -f "$2/README.md" ] || echo 'Work directory of the BellTeam diagram snapshot (module lattice, owner Flora). A cache: safe to delete.' > "$2/README.md"
[ -d "$2/repo/.git" ] || git clone -q --branch "$4" "$3" "$2/repo"
cd "$2/repo"
git fetch -q origin "$4"
git checkout -q -f --detach FETCH_HEAD
git clean -q -f -d -x
grep -q "\\"commit\\": *\\"$(git rev-parse HEAD)\\"" "$2/snapshot.json" 2>/dev/null || node "$1" snapshot --out "$2/snapshot.json"
`

// Resolves the exit code; null = it could not start or was stopped at the limit (sudo forwards SIGTERM to the seat wrapper).
function runAsSeat(args, { spawnImpl = spawn, limitMs = RUN_MS } = {}) {
  return new Promise(resolve => {
    const child = spawnImpl('sudo', ['-n', '--', SEAT_EXEC, '--', '/bin/sh', '-c', SCRIPT, 'diagram-snapshot', ...args],
      { env: { PATH: '/usr/local/bin:/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-500) })
    const timer = setTimeout(() => child.kill('SIGTERM'), limitMs)
    child.once('error', () => { clearTimeout(timer); resolve({ code: null, stderr }) })
    child.once('close', code => { clearTimeout(timer); resolve({ code, stderr }) })
  })
}

const text = value => typeof value === 'string'
// The seat can write this file: no link, a size cap and the shape that is used here and by Lattice. null = not usable.
export async function readSnapshot(path, repository) {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > MAX_BYTES) return null
    const raw = await handle.readFile('utf8')
    const value = JSON.parse(raw)
    const ok = value?.schema === SNAPSHOT_SCHEMA && text(value.repository) && value.repository.toLowerCase() === repository.toLowerCase()
      && /^[0-9a-f]{40}$/u.test(value.commit) && Array.isArray(value.modules) && value.modules.every(item => text(item?.id))
      && Array.isArray(value.findings) && value.findings.every(item => text(item?.code) && Array.isArray(item.modules))
      && Array.isArray(value.new_findings) && value.new_findings.every(index => Number.isInteger(index) && index >= 0 && index < value.findings.length)
    return ok ? { raw, value } : null
  } catch { return null } finally { await handle?.close() }
}

// Bot id -> the message about the new findings that touch a module it owns (an end without botId gets none).
export function messagesOf(snapshot) {
  const owners = new Map(snapshot.modules.map(item => [item.id, item.botId]))
  const rows = new Map()
  for (const finding of snapshot.new_findings.map(index => snapshot.findings[index])) {
    const row = [`- ${finding.code} [${finding.modules.join(', ')}] ${finding.path ?? ''}:${finding.line ?? ''}`,
      finding.detail && `  ${finding.detail}`, finding.write && `  write: ${finding.write}`].filter(Boolean).join('\n')
    for (const botId of new Set(finding.modules.map(id => owners.get(id)))) if (botId) rows.set(botId, [...rows.get(botId) ?? [], row])
  }
  return new Map([...rows].map(([botId, list]) => {
    const head = `Diagram and code disagree on main (${snapshot.repository}@${snapshot.commit.slice(0, 9)}), in a module you own. Fix it as a kind:"bug" task. Full list: diagrams check --all.`
    const body = [head, ...list].join('\n')
    return [botId, body.length > MESSAGE_MAX ? body.slice(0, MESSAGE_MAX - 4) + '\n...' : body]
  }))
}

// One event of the delivery (diagram-snapshot.machine.json): the two files say where it stands; work runs only where the state has the event.
async function on(value, type, work) {
  let done
  const act = () => { done = work() }
  createRunner(machine, { actions: { build: act, place: act, deliver: act, record: act }, saved: { id: machine.id, version: machine.version, value, timers: [] } }).send({ type })
  await done
}

export function createDiagramSnapshots({ cli, diagramGate, root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam', chart = CODE_CHARTS.bellteam,
  stateDir = join(root, 'state', 'lattice-module'), run = runAsSeat, now = () => Date.now(), log = () => {} }) {
  const tool = join(root, 'shared', 'tools', 'diagrams', 'bin', 'diagrams.mjs')
  const work = join(root, 'shared', 'tools', 'diagrams-snapshot'), built = join(work, 'snapshot.json')
  const repository = chart.url.replace(/^https:\/\/github\.com\/|\.git$/gu, '')
  const placed = join(stateDir, 'diagram-snapshot.json'), record = join(stateDir, 'diagram-snapshot-delivered.json')
  const readRecord = () => { try { return JSON.parse(readFileSync(record, 'utf8')) } catch { return {} } }
  const stateOf = current => current && readRecord().commit !== current.value.commit ? 'waiting' : 'idle'
  async function replace(path, content) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(`${path}.tmp`, content, { mode: 0o644 })
    await rename(`${path}.tmp`, path)
  }
  // Placed only when the bare store already holds its commit, or Lattice refuses todo start's diagrams as commit_not_found.
  // true = the built file is newer than the placed one, whether or not it could be placed now.
  async function place(current) {
    const next = await readSnapshot(built, repository)
    if (!next || next.value.commit === current?.value.commit) return false
    const { state, repos } = diagramGate.config()
    if (state === 'on' && repos.some(item => item.toLowerCase() === repository.toLowerCase())) {
      const { exitCode } = await cli.fetchDiagrams(repository, 120)
      if (exitCode !== 0) { log(`lattice-diagram-snapshot fetch ${exitCode}`); return true }
    }
    await on('idle', 'PLACED', () => replace(placed, next.raw))
    return true
  }
  async function build() {
    const current = await readSnapshot(placed, repository)
    // A snapshot whose findings are not told yet is not replaced (no REFRESH while waiting): the next one would no longer call them new.
    await on(stateOf(current), 'REFRESH', async () => {
      if (await place(current)) return
      const { code, stderr } = await run([tool, work, chart.url, chart.branch])
      if (code !== 0) log(`lattice-diagram-snapshot run ${code} ${stderr.trim().split('\n').at(-1) ?? ''}`)
      else await place(current)
    })
  }
  let last = -Infinity, running = null
  return {
    env: () => existsSync(placed) ? { LATTICE_DIAGRAM_SNAPSHOT: placed } : {},
    // Never awaited by a seat: one run at a time, at most once per two minutes. An install without the diagrams tool does nothing.
    refresh() {
      if (running || now() - last < DUE_MS || !existsSync(tool)) return running
      last = now()
      return running = build().catch(error => log(`lattice-diagram-snapshot ${error?.code ?? 'FAILED'}`)).finally(() => { running = null })
    },
    // Inside a sweep (effects need a root call). A stop between a send and its record repeats that message once.
    async deliver(effect) {
      const current = await readSnapshot(placed, repository)
      if (!current) return
      await on(stateOf(current), 'SWEEP', async () => {
        const { commit } = current.value, saved = readRecord()
        const sent = new Set(saved.sending === commit ? saved.sent : [])
        for (const [botId, message] of messagesOf(current.value)) {
          if (sent.has(botId)) continue
          const { delivery } = await effect('messages.send', { from: 'scheduler', target: botId, message })
          if (['failed', 'stopped'].includes(delivery)) return
          sent.add(botId)
          await replace(record, JSON.stringify({ sending: commit, sent: [...sent] }) + '\n')
        }
        await on('waiting', 'TOLD', () => replace(record, JSON.stringify({ commit }) + '\n'))
      })
    },
  }
}
