#!/usr/bin/env node
// who-owns: answers "which module (and owner) does this work belong to" from a product's canonical module manifests
// (<modules-dir>/*/module.json: title, owner, botId, scope, external, provides[], uses[{module,port}], source[]) on origin/main.
// Nothing is copied here; every run reads the product repo.
// Usage: node who-owns.mjs [--repo <clone>] [--modules-dir docs/architecture/modules] [--ref origin/main] --file <path> | --unowned <dir> | --port <text> | --module <id> | --uses <module-id> | --text <word> | --all
// Exit 1 when a --file or --unowned query finds a file with no owner.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const opt = (n, d) => { const i = process.argv.indexOf(n); if (i < 0) return d; const v = process.argv[i + 1]; process.argv.splice(i, 2); return v }
const REPO = opt('--repo', process.env.ASSIGN_OWNER_REPO || process.cwd())
const DIR = opt('--modules-dir', 'docs/architecture/modules')
let REF = opt('--ref', null)
const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] })
try { git('rev-parse', '--git-dir') } catch { console.log(`not a git clone: ${REPO}. Pass --repo <clone of the product>.`); process.exit(2) }
// Local reads only (no fetch): origin/main as last fetched, or HEAD in a clone without it.
if (!REF) try { git('rev-parse', '--verify', '-q', 'origin/main'); REF = 'origin/main' } catch { REF = 'HEAD' }
const paths = (() => { try { return git('ls-tree', '-r', '--name-only', REF, DIR) } catch { return '' } })().split('\n').filter(p => p.endsWith('/module.json'))
const mods = paths.map(p => ({ id: p.split('/').at(-2), ...JSON.parse(git('show', REF + ':' + p)) }))
// A product with module.c4 files keeps title, scope and connections in the model; `diagrams model` reads it. Never answer "none" when it cannot.
let unread = ''
if (git('ls-tree', '-r', '--name-only', REF, DIR).split('\n').some(p => p.endsWith('/module.c4'))) {
  const bin = [resolve(REPO, 'diagrams/bin/diagrams.mjs'), '/usr/local/bin/diagrams'].find(existsSync)
  try {
    if (!bin) throw new Error('no diagrams command in the repo or at /usr/local/bin/diagrams')
    const model = JSON.parse(execFileSync(process.execPath, [bin, 'model', '--ref', REF], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] }))
    // Model ids are "<module>.<port>"; a port's title is the name members use for it.
    const titles = new Map(model.modules.flatMap(x => (x.ports || []).map(p => [p.id, p.title || p.id])))
    const stores = new Set(model.modules.flatMap(x => (x.stores || []).map(s => s.id)))
    for (const m of mods) {
      const found = model.modules.find(x => x.id === m.id)
      const uses = model.connections.flatMap(c => {
        const [from] = c.from.split('.'), [to, port] = c.to.split('.')
        // to outside the modules is an element of house.c4 (an outside program), not a module's port.
        return from === m.id && to !== m.id && !stores.has(c.to) && mods.some(x => x.id === to) ? [{ module: to, port: port ? titles.get(c.to) || port : '' }] : []
      })
      Object.assign(m, { title: found?.title || m.title, scope: found?.description || m.scope, provides: (found?.ports || []).map(p => titles.get(p.id)), uses: [...new Map(uses.map(u => [u.module + ' ' + u.port, u])).values()] })
    }
  } catch (e) { unread = `connections not read: ${String(e.stderr || e.message).trim().split('\n')[0]} (run: npm ci --prefix diagrams)` }
}
const head = m => `${m.id}${m.title ? ' | ' + m.title : ''} | owner ${m.owner}${m.botId ? ' (' + m.botId + ')' : ''}${m.external ? ' | external product' : ''}`
const show = m => [head(m), '  scope: ' + (m.scope || ''), '  provides: ' + (m.provides || []).join(' ; '), '  uses: ' + (m.uses || []).map(u => u.module + ' :: ' + u.port).join(' ; ')].join('\n')
if (!paths.length) { console.log(`no module manifests under ${REPO} ${REF}:${DIR}. This product has no machine-readable owner map: use its owners table/function diagram, and if none exists that is a diagram gap to fix first (common rule diagrams).`); process.exit(2) }
// Longest matching entry owns a file (matches diagrams/lib/model.mjs ownerIn); equal-length ties stay listed.
const listed = p => {
  let best = -1, hit = []
  for (const m of mods) for (const s of [...(m.source || []), ...(m.parentSource || [])]) {
    const entry = s.replace(/\/$/u, '')
    if (p === entry || p.startsWith(entry + '/')) {
      if (entry.length > best) { best = entry.length; hit = [m] }
      else if (entry.length === best && !hit.includes(m)) hit.push(m)
    }
  }
  return hit
}
// A module's own docs folder (<modules-dir>/<id>/**) belongs to that module when no source list claims the file (same rule as BellTeam scripts/who-owns.mjs).
const owners = p => { const hit = listed(p); if (hit.length) return hit; const m = p.startsWith(DIR + '/') && mods.find(m => m.id === p.slice(DIR.length + 1).split('/')[0]); return m ? [m] : [] }
const args = process.argv.slice(2), out = []
let unowned = 0
for (let i = 0; i < args.length; i++) {
  const k = args[i], v = args[i + 1]
  if (unread && ['--port', '--uses', '--check', '--module', '--text'].includes(k)) { out.push(`${k}${k === '--check' ? '' : ' ' + v}: ${unread}`); process.exitCode = 2; if (k !== '--check') i++; continue }
  if (k === '--all') { out.push(mods.map(head).join('\n')); continue }
  if (k === '--check') { const byId = new Map(mods.map(m => [m.id, m])); const bad = mods.flatMap(m => (m.uses || []).filter(u => !byId.has(u.module) || (u.port && !(byId.get(u.module).provides || []).includes(u.port))).map(u => `${m.id} (${m.owner}) uses ${u.module} :: "${u.port}" -> ${byId.has(u.module) ? 'not in ' + u.module + ' provides (owner of the caller fixes the name, or the provider adds the port)' : 'no such module'}`)); out.push(`contract check: ${bad.length} unmatched uses\n  ` + (bad.join('\n  ') || 'none')); continue }
  if (!v) break
  i++
  const q = v.toLowerCase()
  if (k === '--file') {
    const hit = owners(v)
    if (!hit.length) unowned++
    out.push(`file ${v}: ` + (hit.length ? hit.map(head).join(' / ') : 'NO OWNER in any module.json source list (rule it: add it to one module first)'))
  } else if (k === '--unowned') {
    const files = git('ls-tree', '-r', '--name-only', REF, v).split('\n').filter(f => f && !owners(f).length)
    unowned += files.length
    out.push(`unowned under ${v}: ${files.length}\n  ` + (files.join('\n  ') || 'none'))
  } else if (k === '--port') {
    const prov = mods.filter(m => (m.provides || []).some(p => p.toLowerCase().includes(q)))
    const users = mods.flatMap(m => (m.uses || []).filter(u => u.port.toLowerCase().includes(q)).map(u => `${m.id} (${m.owner}) -> ${u.module} :: ${u.port}`))
    out.push(`port "${v}"\n  provided by: ${prov.map(head).join(' / ') || 'none'}\n  used by:\n    ${users.join('\n    ') || 'none'}`)
  } else if (k === '--module') {
    const m = mods.find(m => m.id === v); out.push(m ? show(m) : 'no module ' + v)
  } else if (k === '--uses') {
    const users = mods.flatMap(m => (m.uses || []).filter(u => u.module === v).map(u => `${m.id} (${m.owner}) :: ${u.port}`))
    out.push(`modules that use ${v} (${users.length}):\n  ${users.join('\n  ') || 'none'}${new Set(users.map(u => u.split(' ')[0])).size > 1 ? '\n  NOTE: more than one module reaches this one; check that each goes through its own contracted port and that it is not one outcome split across modules' : ''}`)
  } else if (k === '--text') {
    out.push(`text "${v}":\n  ` + (mods.filter(m => JSON.stringify([m.title, m.scope, m.provides]).toLowerCase().includes(q)).map(head).join('\n  ') || 'none'))
  }
}
console.log(out.join('\n\n') || 'usage: --file <path> | --unowned <dir> | --port <text> | --module <id> | --uses <module-id> | --text <word> | --all')
if (unowned && !process.exitCode) process.exitCode = 1
