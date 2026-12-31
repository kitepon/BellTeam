// lattice/README.md "Diagram gate": the repository list, the diagram stores and one permission entry per session.
// Ratchet reads the entries and judges; nothing here refuses anything.
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLONE_SESSION } from '../lattice-protocol.mjs'

export const CONFIG_SCHEMA = 'bellteam.diagram-gate-config.v1'
export const SESSION_SCHEMA = 'bellteam.diagram-gate-session.v1'
const BOT_ID = /^bot-[0-9a-f]{8}$/u
// Ratchet's own rule for a session name; CLONE_SESSION alone lets "/" and ".." through.
const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u
const TRIGGERS = { todo: ['start', 'done', 'retract', 'retire'], plan: ['create', 'revise', 'backchain'] }

// Does an accepted seat command change what a session may write?
export function changesPermission(args) {
  if (args[0] === 'session-context') return true
  if (args.some(arg => ['--help', '-h', '--dry-run', '--template'].includes(arg))) return false
  if (args[0] === 'todo' && args[1] === 'diagrams') return args[2] === 'set' || args[2] === 'need'
  return Boolean(TRIGGERS[args[0]]?.includes(args[1]))
}

// The listed repositories a fetch needs: those the references name; a reference naming none means the chart's bound
// repository (`bound`), which is what Lattice resolves it to. Never the whole list.
export function reposOfRefs(refs, listed, bound = null) {
  const own = listed.find(repo => repo.toLowerCase() === bound?.toLowerCase())
  const wanted = new Set()
  for (const ref of refs) {
    const head = ref.split('#')[0].toLowerCase()
    const named = listed.filter(repo => head.includes(`${repo.toLowerCase()}@`) || head.includes(`${repo.toLowerCase()}.git@`))
    for (const repo of named.length ? named : own ? [own] : []) wanted.add(repo)
  }
  return [...wanted]
}

// The token of one fetch, as git config in that process's environment only (never argv, a URL or the store).
export function gitAuthEnv(repo, token) {
  const config = [
    [`http.https://github.com/${repo}.git.extraheader`, `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`],
    ['credential.helper', ''],
    ['http.followRedirects', 'false'],
  ]
  return Object.fromEntries([['GIT_CONFIG_COUNT', String(config.length)], ...config.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])])
}

// The entry rows of one chart, or null when the chart cannot be judged (its rows are then carried over).
// sessionOf(botId) = the current main session name of a Bot; undefined (an older body) writes no main-seat row.
export function chartRows(project, content, projection, sessionOf) {
  if (!content || content.state !== 'verified' || content.degraded?.includes('lattice-read')) return null
  const rows = []
  for (const card of content.cards) {
    if (card.state !== 'in-progress') continue
    const botId = projection.holders?.get(card.id), started = projection.sessions?.get(card.id)
    if (!BOT_ID.test(botId ?? '')) continue
    const sessionName = CLONE_SESSION.test(started ?? '') ? started : sessionOf(botId)
    if (!SESSION_NAME.test(sessionName ?? '')) continue
    const diagrams = projection.diagrams?.get(card.id)
    rows.push({ botId, sessionName, project, plan: card.plan, task: card.taskId, recorded: diagrams?.recorded === true, branched: diagrams?.branched === true })
  }
  return rows
}

export function createDiagramGate({ root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam', log = line => process.stderr.write(line + '\n') } = {}) {
  const dir = join(root, 'state', 'diagram-gate'), sessions = join(dir, 'sessions')
  const stores = join(root, 'state', 'lattice-module', 'diagram-stores')
  // {state: 'off' | 'on' | 'broken', repos}. Missing or empty = off; there but unreadable = broken.
  function config() {
    try {
      const value = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
      if (value?.schema !== CONFIG_SCHEMA || !Array.isArray(value.listedRepos) || !value.listedRepos.every(repo => REPO.test(repo))) return { state: 'broken', repos: [] }
      return { state: value.listedRepos.length ? 'on' : 'off', repos: value.listedRepos }
    } catch (error) { return { state: ['ENOENT', 'ENOTDIR'].includes(error?.code) ? 'off' : 'broken', repos: [] } }
  }

  // project id -> its rows; seeded from the files on disk, so a restarted child keeps what it cannot read yet.
  let byChart, shown, writes = 0 // shown: "project/plan/task" -> module ids its todo start answer showed in full
  const taskKey = task => `${task.project}/${task.plan}/${task.task}`
  const files = () => { try { return readdirSync(sessions).filter(name => name.endsWith('.json')) } catch (error) { if (error?.code === 'ENOENT') return []; throw error } }
  const readEntry = file => { try { return JSON.parse(readFileSync(join(sessions, file), 'utf8')) } catch { return null } }
  function seed() {
    const seeded = new Map()
    for (const file of files()) {
      const entry = readEntry(file)
      if (entry?.schema !== SESSION_SCHEMA || !Array.isArray(entry.tasks)) continue
      for (const task of entry.tasks) seeded.set(task.project, [...seeded.get(task.project) ?? [], { botId: entry.botId, sessionName: entry.sessionName, ...task }])
    }
    return seeded
  }
  function load() {
    if (byChart) return
    byChart = seed()
    shown = new Map([...byChart.values()].flat().filter(row => Array.isArray(row.shownModules)).map(row => [taskKey(row), row.shownModules]))
  }
  function directory(path) {
    mkdirSync(path, { recursive: true })
    chmodSync(path, 0o711) // the seat (another uid) reads a file by name; umask and an older mode must not decide it
  }
  // Synchronous throughout: callers on different charts cannot interleave.
  function apply(charts, { complete = false } = {}) {
    load()
    for (const [project, rows] of charts) if (rows) byChart.set(project, rows)
    if (complete) for (const project of byChart.keys()) if (!charts.has(project)) byChart.delete(project)
    const held = new Set([...byChart.values()].flat().map(taskKey))
    for (const key of shown.keys()) {
      const project = key.slice(0, key.indexOf('/'))
      if ((charts.get(project) || complete && !charts.has(project)) && !held.has(key)) shown.delete(key)
    }
    const wanted = new Map()
    for (const rows of byChart.values()) for (const { botId, sessionName, ...task } of rows) {
      const file = `${sessionName}.json`
      if (!wanted.has(file)) wanted.set(file, { schema: SESSION_SCHEMA, botId, sessionName, tasks: [] })
      const { shownModules, ...row } = task, ids = shown.get(taskKey(row))
      wanted.get(file).tasks.push(ids ? { ...row, shownModules: ids } : row)
    }
    directory(dir); directory(sessions)
    for (const [file, entry] of wanted) {
      entry.tasks.sort((a, b) => `${a.project}/${a.plan}/${a.task}`.localeCompare(`${b.project}/${b.plan}/${b.task}`))
      const text = JSON.stringify(entry) + '\n'
      try { if (readFileSync(join(sessions, file), 'utf8') === text) continue } catch {}
      const temp = join(sessions, `${file}.${process.pid}.${++writes}.tmp`)
      writeFileSync(temp, text)
      chmodSync(temp, 0o644)
      renameSync(temp, join(sessions, file))
    }
    for (const file of files()) if (!wanted.has(file)) unlinkSync(join(sessions, file))
  }

  return {
    config,
    // Entries are kept while the gate is on, and for as long as a held task has shown modules (Ratchet reads them whatever the repository list says).
    active() {
      try { load() } catch { return config().state !== 'off' }
      return config().state !== 'off' || shown.size > 0
    },
    // From one accepted todo start; an answer that showed none forgets the earlier list.
    noteShown(task, ids) {
      try { load() } catch (error) { log(`lattice-diagram-gate ${error?.code ?? 'READ_FAILED'}`); return }
      if (ids.length) shown.set(taskKey(task), ids)
      else shown.delete(taskKey(task))
    },
    // The environment of every Lattice run (standalone Lattice when off).
    env() {
      const { state, repos } = config()
      return state === 'off' ? {} : { LATTICE_DIAGRAM_STORES: stores, LATTICE_DIAGRAM_REPOS: repos.join(',') }
    },
    store: repo => join(stores, `${repo.toLowerCase()}.git`), // Lattice's own spelling on disk
    apply(charts, options) {
      try { apply(charts, options) } catch (error) { log(`lattice-diagram-gate ${error?.code ?? 'WRITE_FAILED'}`) }
    },
  }
}
