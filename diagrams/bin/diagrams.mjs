#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { check, printModel, showView, snapshot } from '../lib/commands.mjs'
import { git } from '../lib/git.mjs'
import { GUIDE } from '../lib/guide.mjs'

const USAGE = `Usage (run inside the clone, or add --repo <clone>):
  diagrams check [--base <ref>]          mismatches between diagrams and code that this change adds (default base: origin/main)
  diagrams check --all [--module <id>]   every mismatch, and what each module still has to move
  diagrams show [<view or machine id>]   the diagram as Mermaid text; without an id, the list
  diagrams model [--ref <ref>]           the drawn model as JSON
  diagrams snapshot --out <file>         model, diagrams and mismatches of HEAD in one file
How to start, and how to write a diagram: ${GUIDE}`

async function main() {
  const { values, positionals: [command, id, ...more] } = parseArgs({ allowPositionals: true, options: { repo: { type: 'string', default: '.' }, base: { type: 'string' }, all: { type: 'boolean' }, module: { type: 'string' }, ref: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help) { console.log(USAGE); return 0 }
  if (more.length || (id && command !== 'show') || (command === 'snapshot' && !values.out)) { console.error(USAGE); return 2 }
  const repo = () => git(values.repo, ['rev-parse', '--show-toplevel']).trim()
  if (command === 'check') return check(repo(), values)
  if (command === 'show') return showView(repo(), id)
  if (command === 'model') return printModel(repo(), values.ref)
  if (command === 'snapshot') return snapshot(repo(), values.out)
  console.error(USAGE); return 2
}
// 1 = an added mismatch, invalid diagrams or an unknown id, 2 = the tool could not do its work.
main().then(code => { process.exitCode = code }, error => { console.error(`diagrams: ${error.stderr || error.message}`); process.exitCode = 2 })
