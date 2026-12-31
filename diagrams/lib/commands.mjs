// The commands. Contract: docs/architecture/modules/diagrams/README.md, "Public contract".
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { withCheckout } from './compare.mjs'
import { commitOf, git, renamesBetween, workingCommit } from './git.mjs'
import { readModel } from './model.mjs'

// Between two modules the parts do not count: an owner who divides a module into parts has not added its old mismatches.
const keyOf = ({ code, key }) => {
  const ends = key.slice(0, 2).map(id => id.split('.')[0])
  return JSON.stringify([code, ...code === 'connection_not_drawn' && ends[0] !== ends[1] ? [...ends, ...key.slice(2)] : key])
}
/** Findings of `after` that `before` did not have. A finding about a file that only moved is the same finding. */
export function addedTo(before, after, renames) {
  const known = new Set(before.flatMap(one => [keyOf(one), keyOf({ code: one.code, key: one.key.map(part => renames.get(part) ?? part) })]))
  return after.filter(one => !known.has(keyOf(one)))
}

async function findingsOf(read, checkout) {
  checkout.moveTo(read.commit)
  const { findings, unjudged } = checkout.compare(read.model), ids = new Set(read.modules.map(one => one.id))
  const withEnds = findings.map(one => ({ ...one, modules: [...new Set([one.module, ...one.key.map(part => part.split('.')[0])])].filter(id => ids.has(id)) }))
  return { findings: [...read.findings, ...withEnds], unjudged }
}

const place = one => one.path ? `  ${one.path}${one.line ? `:${one.line}` : ''}${one.symbol ? ` ${one.symbol}` : ''}\n` : ''
const show = one => `${one.code}  ${one.connection || one.key.join(' ')}\n${place(one)}  ${one.detail}\n  -> ${one.write}\n`
const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : noun.endsWith('mismatch') ? 'es' : 's'}`

export async function check(repo, { base = 'origin/main', all = false, module } = {}, print = console.log) {
  const head = workingCommit(repo), read = await readModel(repo, head)
  if (!read) { print('diagrams: there is no .c4 file under docs/architecture'); return 2 }
  if (all) {
    if (!read.valid) { read.findings.forEach(one => print(show(one))); return 1 }
    const { findings, unjudged } = await withCheckout(repo, checkout => findingsOf(read, checkout))
    for (const one of read.modules) if (!module || one.id === module) {
      const own = findings.filter(({ module }) => module === one.id)
      print(`== ${one.id}: ${one.moved ? 'moved' : `not moved, missing: ${one.missing.join(', ')}`}; ${count(own.length, 'mismatch')}`)
      own.forEach(item => print(show(item)))
    }
    const rest = findings.filter(one => !read.modules.some(({ id }) => id === one.module))
    if (!module && rest.length) { print('== no module'); rest.forEach(item => print(show(item))) }
    if (!module && read.ownerless.length) print(`== old diagrams in pages that no module owns: ${read.ownerless.join(', ')}\n`)
    print(`diagrams: ${read.modules.filter(one => one.moved).length} of ${count(read.modules.length, 'module')} moved, ${count(findings.length, 'mismatch')}, ${unjudged.reduce((sum, one) => sum + one.count, 0)} not judged`)
    return 0
  }

  const start = git(repo, ['merge-base', commitOf(repo, base), commitOf(repo, 'HEAD')]).trim(), old = await readModel(repo, start)
  const refuse = (added, before) => {
    print(added.length ? `diagrams check: ${count(added.length, 'mismatch')} added by this change\n` : `diagrams check: nothing added (${before})`)
    added.forEach(one => print(show(one)))
    return added.length ? 1 : 0
  }
  // An invalid model cannot be compared. If main is already invalid, that must not stop the change that repairs it, or any other.
  if (!read.valid) return refuse(old && !old.valid ? addedTo(old.findings, read.findings, renamesBetween(repo, start, head)) : read.findings, 'the diagrams on main are invalid and stay so; no comparison was made')
  if (old && !old.valid) return refuse([], 'the diagrams on main are invalid and this change repairs them; no comparison was made')
  return withCheckout(repo, async checkout => {
    const before = old && await findingsOf(old, checkout), after = await findingsOf(read, checkout)
    const result = refuse(before ? addedTo(before.findings, after.findings, renamesBetween(repo, start, head)) : [], before ? `${count(after.findings.length, 'known mismatch')}` : 'main has no diagrams in this system yet')
    const changed = new Set(git(repo, ['diff', '--name-only', '-z', start, head]).split('\0'))
    const near = read.modules.flatMap(one => one.flows).filter(flow => flow.anchors.some(anchor => changed.has(anchor.split('#')[0])))
    // An anchor without a function is a file whose top-level code does the work: any change of it counts.
    const touched = new Set(near.length ? [...changed, ...checkout.touched(start, head)] : []), again = near.filter(flow => flow.anchors.some(anchor => touched.has(anchor)))
    if (again.length) print(`read again, this change edits their code: ${again.map(flow => `${flow.view} (${flow.anchors.filter(anchor => touched.has(anchor)).join(', ')})`).join('; ')}`)
    const reasons = {}
    for (const { reason, count } of after.unjudged) reasons[reason] = (reasons[reason] ?? 0) + count
    if (after.unjudged.length) print(`not judged: ${Object.entries(reasons).map(([reason, sum]) => `${sum} ${reason}`).join(', ')}`)
    return result
  })
}

export async function showView(repo, id, print = console.log) {
  const read = await readModel(repo, workingCommit(repo))
  if (!read?.valid) { read?.findings.forEach(one => print(show(one))); return 1 }
  if (!id) { for (const [name, title] of Object.entries(read.titles)) print(`${name}\t${title}`); return 0 }
  if (!Object.hasOwn(read.mermaid, id)) { print(`diagrams: no view or machine "${id}"; run diagrams show for the list`); return 1 }
  print(read.mermaid[id]); return 0
}

export async function printModel(repo, ref, print = console.log) {
  const read = await readModel(repo, ref ? commitOf(repo, ref) : workingCommit(repo))
  if (!read?.valid) { (read?.findings ?? []).forEach(one => console.error(show(one))); if (!read) console.error('diagrams: there is no .c4 file under docs/architecture'); return 1 }
  print(JSON.stringify(read.model)); return 0
}

export async function snapshot(repo, out, print = console.log) {
  const commit = commitOf(repo, 'HEAD'), read = await readModel(repo, commit)
  if (!read?.valid) { read?.findings.forEach(one => print(show(one))); return 1 }
  const repository = /[/:]([^/:]+\/[^/]+?)(?:\.git)?\/?$/u.exec(git(repo, ['remote', 'get-url', 'origin']).trim())?.[1]
  if (!repository) throw new Error('the remote origin names no owner/repo')
  let previous = null
  try { previous = JSON.parse(readFileSync(out, 'utf8')) } catch {} // the first snapshot, or an unreadable file: nothing counts as new
  if (previous?.schema !== 'diagrams.snapshot.v1') previous = null
  const { findings } = await withCheckout(repo, checkout => findingsOf(read, checkout))
  const moved = new Set(read.modules.filter(one => one.moved).map(one => one.id))
  let renames = new Map()
  try { if (previous) renames = renamesBetween(repo, previous.commit, commit) } catch {} // that commit is no longer here; without it a moved file counts as new
  const added = previous ? new Set(addedTo(previous.findings, findings, renames).filter(one => one.modules.some(id => moved.has(id)))) : new Set()
  const temporary = `${out}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify({ schema: 'diagrams.snapshot.v1', repository, commit, previous_commit: previous?.commit ?? null, model: read.model, modules: read.modules.map(({ missing, ...one }) => one), mermaid: read.mermaid, findings, new_findings: findings.flatMap((one, index) => added.has(one) ? [index] : []) }))
    renameSync(temporary, out)
  } finally { rmSync(temporary, { force: true }) }
  print(`diagrams snapshot: ${commit.slice(0, 12)}, ${count(findings.length, 'mismatch')}, ${added.size} new`)
  return 0
}
