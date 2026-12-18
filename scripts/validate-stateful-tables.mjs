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
const TERMINAL_STATES = new Set(['Idle', 'Done', 'Failed', 'Stopped'])
const BOUNDED_NEXT = new Set(['Stopped', 'Idle', 'Failed', 'AwaitingLogin', 'Done'])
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

export function globToRegExp(glob) {
  const body = glob.replace(/[.+^$(){}|[\]\\]/gu, '\\$&').replace(/\*\*/gu, '\u0000').replace(/\*/gu, '[^/]*').replace(/\?/gu, '[^/]').replace(/\u0000/gu, '.*')
  return new RegExp(`^${body}$`, 'u')
}

export function validateTable({ module, markdown, testTitles }) {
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
  for (const state of new Set(parsed.rows.map(row => row.state))) {
    if (TERMINAL_STATES.has(state)) continue
    const bounded = parsed.rows.some(row => row.state === state && ABORT_WORDS.test(`${row.event} ${row.exit}`) && (BOUNDED_NEXT.has(row.next) || ERROR_CODE.test(row.exit)))
    if (!bounded) errors.push(`${module}: state ${state} has no abort/stop/timeout/failure row with a bounded exit (Next State Stopped/Idle/Failed/AwaitingLogin/Done or a named ERROR_CODE)`)
  }
  for (const row of parsed.rows) {
    const ids = row.testId.split(',').map(part => part.trim()).filter(Boolean)
    if (!ids.length || ids.includes('-')) errors.push(`${module}: row ${row.id} has no Test ID`)
    for (const id of ids.filter(part => part !== '-')) if (!testTitles.some(title => title.includes(id))) errors.push(`${module}: row ${row.id} Test ID ${id} is in no test()/it() title of the declared tests`)
  }
  return errors
}

const tablePathOf = (module, stateful) => `docs/architecture/modules/${module}/${stateful.table ?? 'README.md'}`
const trackedFilesOf = repoRoot => execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' }).split('\n').filter(Boolean)

export async function validateStateful(repoRoot, { manifests, trackedFiles } = {}) {
  manifests ??= await loadModuleManifests(repoRoot)
  trackedFiles ??= trackedFilesOf(repoRoot)
  const errors = []
  for (const [module, manifest] of Object.entries(manifests)) {
    const stateful = manifest.stateful
    if (!stateful) continue
    let markdown
    try { markdown = await readFile(join(repoRoot, tablePathOf(module, stateful)), 'utf8') } catch { errors.push(`${module}: table file ${tablePathOf(module, stateful)} is missing`); continue }
    const testTitles = []
    for (const glob of stateful.tests ?? []) {
      const files = trackedFiles.filter(file => globToRegExp(glob).test(file))
      if (!files.length) errors.push(`${module}: declared tests glob ${glob} matches no tracked file`)
      for (const file of files) testTitles.push(...extractTestTitles(await readFile(join(repoRoot, file), 'utf8')))
    }
    errors.push(...validateTable({ module, markdown, testTitles }))
  }
  return errors
}

const blockOf = markdown => (markdown == null ? null : extractBlock(markdown).block?.trim() ?? null)

export function evaluateDiff({ manifests, changedFiles, readBase, readHead, prBody = '' }) {
  const errors = []
  const claimed = new Set([...prBody.matchAll(/^Stateful-Contract-Rows:[ \t]*(.+)$/gimu)].flatMap(match => match[1].split(',').map(id => id.trim()).filter(Boolean)))
  const rowSets = []
  for (const [module, manifest] of Object.entries(manifests)) {
    if (!manifest.stateful) continue
    const table = tablePathOf(module, manifest.stateful)
    const sources = changedFiles.filter(file => !file.startsWith('docs/') && !file.startsWith('test/') && resolveFileOwners(file, manifests).some(owner => owner.module === module && owner.via === 'source'))
    if (!sources.length) continue
    if (blockOf(readBase(table)) !== blockOf(readHead(table))) continue
    const ids = new Set(parseRows(extractBlock(readHead(table) ?? '').block ?? '').rows.map(row => row.id))
    rowSets.push(ids)
    const mine = [...claimed].filter(id => ids.has(id))
    const testGlobs = (manifest.stateful.tests ?? []).map(globToRegExp)
    if (!mine.length) errors.push(`${module}: source ${sources.join(', ')} changed without a change inside the stateful-table block of ${table}; change the block or put Stateful-Contract-Rows: <row-id>[, ...] naming an existing ${module} row in the PR body`)
    else if (!changedFiles.some(file => testGlobs.some(glob => glob.test(file)))) errors.push(`${module}: Stateful-Contract-Rows names ${mine.join(', ')} but no file matching its declared tests (${(manifest.stateful.tests ?? []).join(', ')}) changed in this PR`)
  }
  for (const id of claimed) if (rowSets.length && !rowSets.some(ids => ids.has(id))) errors.push(`Stateful-Contract-Rows lists ${id}, which is no Row ID of a changed stateful module`)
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
    errors = evaluateDiff({
      manifests: await loadModuleManifests(repoRoot),
      changedFiles: git('diff', '--name-only', `${base}...HEAD`).split('\n').filter(Boolean),
      readBase: show(base),
      readHead: show('HEAD'),
      prBody: process.env.PR_BODY ?? '',
    })
  }
  for (const error of errors) process.stderr.write(`stateful: ${error}\n`)
  process.exitCode = errors.length ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2))
