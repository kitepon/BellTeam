#!/usr/bin/env node
// Stateful-table validator and stateful PR diff gate.
// Contract: docs/architecture/modules/integration/README.md ("Stateful diagram gate"). A module opts in with "stateful": {"table", "tests"} in module.json.
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadModuleManifests, resolveFileOwners } from './who-owns.mjs'

export const COLUMNS = ['Row ID', 'State', 'Event', 'Next State', 'Exit/Abort', 'Test ID']
export const START = '<!-- stateful-table:start -->'
export const END = '<!-- stateful-table:end -->'
export const DEFAULT_TERMINALS = ['Idle', 'Done', 'Failed', 'Stopped']
const ABORT_WORDS = /stop|abort|timeout|fail|error|limit|expired|停止|時間切れ|上限|失敗/iu
const ERROR_CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/u
const ROW_ID = /^[a-z0-9][a-z0-9-]*$/u

// shortcut: a cell cannot contain a literal pipe (no escape handling); upgrade if a table row ever needs one.
const cells = line => line.trim().replace(/^\|/u, '').replace(/\|$/u, '').split('|').map(cell => cell.trim())
const isTableLine = line => line.trim().startsWith('|')

export function extractBlock(markdown) {
  const starts = markdown.split(START).length - 1
  const ends = markdown.split(END).length - 1
  if (starts !== 1 || ends !== 1) return { errors: [`expected exactly one stateful-table block, found ${starts} start and ${ends} end marker(s)`] }
  const from = markdown.indexOf(START)
  const to = markdown.indexOf(END)
  if (to < from) return { errors: ['stateful-table end marker comes before the start marker'] }
  return { errors: [], block: markdown.slice(from + START.length, to), outside: markdown.slice(0, from) + markdown.slice(to + END.length) }
}

export function parseRows(block) {
  const errors = []
  const lines = block.split('\n').filter(isTableLine)
  if (lines.length < 2) return { errors: ['the stateful-table block has no header and separator'], rows: [] }
  if (cells(lines[0]).join('|') !== COLUMNS.join('|')) errors.push(`header must be exactly: ${COLUMNS.join(' | ')}`)
  if (!/^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/u.test(lines[1].trim())) errors.push('the second table line must be the --- separator')
  const rows = []
  for (const line of lines.slice(2)) {
    const row = cells(line)
    if (row.length !== COLUMNS.length) { errors.push(`row has ${row.length} cells, expected ${COLUMNS.length}: ${line.trim()}`); continue }
    const record = Object.fromEntries(COLUMNS.map((name, index) => [name, row[index]]))
    for (const name of COLUMNS) if (!record[name]) errors.push(`row ${record['Row ID'] || '?'}: empty ${name} cell (write - when nothing applies)`)
    rows.push({ id: record['Row ID'], state: record.State, event: record.Event, next: record['Next State'], exit: record['Exit/Abort'], testId: record['Test ID'] })
  }
  if (!rows.length) errors.push('the stateful-table has no rows')
  return { errors, rows }
}

export function extractTestTitles(source) {
  const titles = []
  for (const match of source.matchAll(/\b(?:test|it)(?:\.(?:only|skip|todo))?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/gu)) titles.push(match[2])
  return titles
}

// SF-06: a Test ID matches a title only on token boundaries, never as a loose substring.
const testIdRegExp = id => new RegExp(`(?<![A-Za-z0-9-])${id.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}(?![A-Za-z0-9-])`, 'u')

export function globToRegExp(glob) {
  const body = glob.replace(/[.+^$(){}|[\]\\]/gu, '\\$&').replace(/\*\*/gu, '\u0000').replace(/\*/gu, '[^/]*').replace(/\?/gu, '[^/]').replace(/\u0000/gu, '.*')
  return new RegExp(`^${body}$`, 'u')
}

export function validateTable({ module, markdown, testTitles, terminals = DEFAULT_TERMINALS }) {
  const terminal = new Set(terminals)
  const found = extractBlock(markdown)
  if (found.errors.length) return found.errors.map(error => `${module}: ${error}`)
  const errors = []
  for (const line of found.outside.split('\n').filter(isTableLine)) {
    const names = cells(line).map(name => name.toLowerCase())
    if (names.includes('state') && names.includes('event')) errors.push(`${module}: a second State/Event table outside the canonical block: ${line.trim()}`)
  }
  const parsed = parseRows(found.block)
  errors.push(...parsed.errors.map(error => `${module}: ${error}`))
  const seen = new Set()
  for (const row of parsed.rows) {
    if (!ROW_ID.test(row.id)) errors.push(`${module}: Row ID ${row.id} must match ${ROW_ID}`)
    if (seen.has(row.id)) errors.push(`${module}: duplicate Row ID ${row.id}`)
    seen.add(row.id)
  }
  const states = new Set(parsed.rows.map(row => row.state))
  for (const next of new Set(parsed.rows.map(row => row.next))) {
    if (!terminal.has(next) && !states.has(next)) errors.push(`${module}: Next State ${next} is neither a terminal (${[...terminal].join('/')}) nor a State of the table (closed state graph)`)
  }
  for (const state of states) {
    if (terminal.has(state)) continue
    const bounded = parsed.rows.some(row => row.state === state && ABORT_WORDS.test(`${row.event} ${row.exit}`) && (terminal.has(row.next) || row.next === 'AwaitingLogin' || ERROR_CODE.test(row.exit)))
    if (!bounded) errors.push(`${module}: state ${state} has no abort/stop/timeout/failure row with a bounded exit (Next State a terminal state or AwaitingLogin, or a named ERROR_CODE)`)
  }
  for (const row of parsed.rows) {
    const ids = row.testId.split(',').map(part => part.trim()).filter(Boolean)
    if (!ids.length || ids.includes('-')) errors.push(`${module}: row ${row.id} has no Test ID`)
    for (const id of ids.filter(part => part !== '-')) if (!testTitles.some(title => testIdRegExp(id).test(title))) errors.push(`${module}: row ${row.id} Test ID ${id} is in no test()/it() title of the declared tests`)
  }
  return errors
}

const tablePathOf = (module, stateful) => `docs/architecture/modules/${module}/${stateful.table ?? 'README.md'}`
const trackedFilesOf = repoRoot => execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' }).split('\n').filter(Boolean)
const isStringList = value => Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item)

export async function validateStateful(repoRoot, { manifests, trackedFiles } = {}) {
  manifests ??= await loadModuleManifests(repoRoot)
  trackedFiles ??= trackedFilesOf(repoRoot)
  const errors = []
  for (const [module, manifest] of Object.entries(manifests)) {
    const stateful = manifest.stateful
    if (!stateful) continue
    if (!isStringList(stateful.watch)) errors.push(`${module}: stateful.watch must be a non-empty list of code path prefixes`)
    if (stateful.terminals !== undefined && !isStringList(stateful.terminals)) errors.push(`${module}: stateful.terminals must be a non-empty list of state names`)
    let markdown
    try { markdown = await readFile(join(repoRoot, tablePathOf(module, stateful)), 'utf8') } catch { errors.push(`${module}: table file ${tablePathOf(module, stateful)} is missing`); continue }
    const testTitles = []
    for (const glob of stateful.tests ?? []) {
      const files = trackedFiles.filter(file => globToRegExp(glob).test(file))
      if (!files.length) errors.push(`${module}: declared tests glob ${glob} matches no tracked file`)
      for (const file of files) testTitles.push(...extractTestTitles(await readFile(join(repoRoot, file), 'utf8')))
    }
    errors.push(...validateTable({ module, markdown, testTitles, terminals: stateful.terminals }))
  }
  errors.push(...await validateFixtures(repoRoot, { trackedFiles }))
  return errors
}

// SF-01: fixtures live in a public repository, so they may hold structure only. Returns the offending kinds found in one text.
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gu
const CHAT_ID = /\/app\/[a-f0-9]{10,}/gu
const QUERY_SECRET = /[?&][A-Za-z_]*(?:token|key|secret|sig|signature|auth|session|code|password|passwd|sid|cookie)[A-Za-z_]*=[^&\s"'<>]{8,}/giu
export function scanFixtureText(text) {
  const found = []
  for (const email of text.match(EMAIL) ?? []) if (!email.endsWith('@example.test')) found.push(`email ${email} (only @example.test is allowed)`)
  for (const chat of text.match(CHAT_ID) ?? []) found.push(`chat id path ${chat}`)
  for (const query of text.match(QUERY_SECRET) ?? []) found.push(`query secret ${query.slice(0, 24)}...`)
  return found
}

export async function validateFixtures(repoRoot, { trackedFiles } = {}) {
  trackedFiles ??= trackedFilesOf(repoRoot)
  const errors = []
  for (const file of trackedFiles.filter(path => path.startsWith('test/fixtures/'))) {
    for (const finding of scanFixtureText(await readFile(join(repoRoot, file), 'utf8'))) errors.push(`fixtures: ${file} holds ${finding}; scrub it`)
  }
  return errors
}

const blockOf = markdown => (markdown == null ? null : extractBlock(markdown).block?.trim() ?? null)
const startsWithAny = (file, prefixes) => prefixes.some(prefix => file.startsWith(prefix))

// SF-02/SF-03: a PR that changes a watched path of a stateful module must change that module's table block,
// or cite ${module}/${row-id} rows of its table in "Stateful-Contract-Rows:" and change one of its declared tests.
export function evaluateDiff({ manifests, changedFiles, readBase, readHead, prBody = '' }) {
  const errors = []
  const claimed = [...(prBody ?? '').matchAll(/^Stateful-Contract-Rows:[ \t]*(.+)$/gimu)].flatMap(match => match[1].split(',').map(id => id.trim()).filter(Boolean))
  const tables = {}
  for (const [module, manifest] of Object.entries(manifests)) {
    if (manifest.stateful) tables[module] = new Set(parseRows(extractBlock(readHead(tablePathOf(module, manifest.stateful)) ?? '').block ?? '').rows.map(row => row.id))
  }
  for (const claim of claimed) {
    const [module, ...rest] = claim.split('/')
    const row = rest.join('/')
    if (!row || !tables[module]?.has(row)) errors.push(`Stateful-Contract-Rows entry ${claim} must be <module>/<row-id> of an existing stateful table row`)
  }
  for (const [module, manifest] of Object.entries(manifests)) {
    if (!manifest.stateful) continue
    const table = tablePathOf(module, manifest.stateful)
    const watched = changedFiles.filter(file => startsWithAny(file, manifest.stateful.watch ?? []))
    if (!watched.length) continue
    if (blockOf(readBase(table)) !== blockOf(readHead(table))) continue
    const mine = claimed.filter(claim => claim.startsWith(`${module}/`) && tables[module].has(claim.slice(module.length + 1)))
    const testGlobs = (manifest.stateful.tests ?? []).map(globToRegExp)
    const hint = `Stateful-Contract-Rows: ${module}/${[...tables[module]][0] ?? '<row-id>'}`
    if (!mine.length) errors.push(`${module}: ${watched.join(', ')} changed without a change inside the stateful-table block of ${table}. Edit the block, or add this line to the PR body (pick the rows this change covers): ${hint}`)
    else if (!changedFiles.some(file => testGlobs.some(glob => glob.test(file)))) errors.push(`${module}: Stateful-Contract-Rows names ${mine.join(', ')} but no file matching its declared tests (${(manifest.stateful.tests ?? []).join(', ')}) changed in this PR`)
  }
  return errors
}

async function main(argv) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const flag = argv.indexOf('--diff')
  let errors
  if (flag < 0) errors = await validateStateful(repoRoot)
  else {
    const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 26 })
    const base = git('merge-base', argv[flag + 1], 'HEAD').trim()
    const show = ref => file => { try { return git('show', `${ref}:${file}`) } catch { return null } }
    // The body is read from the event payload inside Node, never interpolated into a shell command.
    const prBody = process.env.GITHUB_EVENT_PATH ? JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request?.body ?? '' : ''
    errors = evaluateDiff({
      manifests: await loadModuleManifests(repoRoot),
      changedFiles: git('diff', '--name-only', `${base}...HEAD`).split('\n').filter(Boolean),
      readBase: show(base),
      readHead: show('HEAD'),
      prBody,
    })
  }
  for (const error of errors) process.stderr.write(`stateful: ${error}\n`)
  process.exitCode = errors.length ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2))
