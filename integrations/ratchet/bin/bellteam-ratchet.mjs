#!/usr/bin/env node
// BellTeam wrapper on the existing single hook: node bellteam-ratchet.mjs hook <claude|codex|cursor|antigravity>
// Stock Ratchet gets the original stdin bytes and cwd; any native response is forwarded unchanged. When upstream is silent, broken shell
// syntax (bash -n) or unescaped backtick (`) command substitution is denied before an interactive permission dialog can stall an unattended seat,
// and a foreground CI/release wait (watch, a polling loop with sleep >= 10 s, sleep >= 5 s then a gh lookup) is denied with the start_process_wait route.
// gh pr create / gh pr merge (and the GitHub MCP create_pull_request / merge_pull_request) are gated on testgate verify-tree and green CI (see PR gates below).
// An edit of a code file (Claude, Grok, Codex, Cursor, Antigravity) is denied unless the file has an owner module whose README was read in this session (per-session ledger in the OS temp dir);
// for a module that has moved to the diagram system, its module.c4 read, or shown by todo start (diagram-gate session entry), counts too.
// BELLTEAM_RATCHET_PROFILE=public (the public server image's entries): no in-house gate (diagram-first, bug lock, push/CI/PR/release, syntax); the
// oversized-call deny and the unreadable/failed-rules warning still apply to upstream's evaluation of the listed rules.
// Exit 0 always; the only thing stored is the tiny per-session read ledger above. See docs/architecture/modules/ratchet/README.md.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, posix, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CODE, MAX_BODY, TOO_LARGE, addWarning, denyJson, diagramGate, editTargets, hasRules, ledgerAdd, ledgerHas, isDeny, shellTooLarge, unavailableText, withRestrictionRule } from './bellteam-ratchet-remote.mjs'
export { editTargets }

const here = dirname(fileURLToPath(import.meta.url))
const bin = process.env.BELLTEAM_RATCHET_BIN || join(here, 'ratchet')
const SYNTAX_DENY = 'bellteam: [shell-syntax-or-backtick] Broken shell syntax or unescaped backtick (`) command substitution stalls unattended seats on permission prompts or runs unintended commands: fix quotes/parentheses, single-quote or escape literal backticks, or use dedicated search/file tools or xargs instead.'

const REGISTRY = /^(npm\s+(view|info|show)|pnpm\s+(view|info)|yarn\s+info|pip\s+index|docker\s+(manifest|pull)|gh\s+(run|pr|release|api|workflow))\b/
const PRIVATE = /(^|\.)(local|internal|lan|corp|localdomain|svc|home|test|localhost)$|^(127|10)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^169\.254\.|^0\.0\.0\.0$/
// an ambiguous destination (no URL, a variable, a dotless host, a private name or address) is not external
const externalUrl = (s) => [...s.matchAll(/https?:\/\/([^\s\/:'"$?#]+)/g)].some(([, h]) => h.includes('.') && !PRIVATE.test(h))
const isExternalLookup = (s) => { s = s.trim().replace(/^(?:(?:do|then|while|until|if|elif|else|!)\s+)+/, ''); return REGISTRY.test(s) || (/^(curl|wget)\b/.test(s) && externalUrl(s)) }
const unwrap = (c) => { const m = c.match(/^\s*(?:ba|z|da)?sh\s+-c\s+(['"])([\s\S]*)\1\s*$/); return m ? unwrap(m[2]) : c }
const prose = (c) => c.replace(/\b(echo|printf)\b[^;&|\n]*/g, '').replace(/\bgrep\b[^;&|\n]*/g, '').replace(/(-m|--message|--body)\s+("[^"]*"|'[^']*')/g, '')

export function hasUnescapedBacktick(command) {
  if (typeof command !== 'string' || !command.includes('`')) return false
  const lines = command.split('\n')
  let quote = null, heredoc = null
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]
    if (heredoc) {
      const check = heredoc.stripTabs ? line.replace(/^\t+/, '') : line
      if (check === heredoc.end) heredoc = null
      else if (!heredoc.quoted && hasUnescapedBacktick(line)) return true
      continue
    }
    let wordStart = quote === null
    const pendingHeredocs = []
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (quote === "'") {
        if (ch === "'") quote = null
        continue
      }
      if (quote === '"') {
        if (ch === '\\') { i++; continue }
        if (ch === '`') return true
        if (ch === '"') quote = null
        continue
      }
      if (ch === '#' && wordStart) break
      if (ch === '\\') { i++; wordStart = false; continue }
      if (ch === "'") { quote = "'"; wordStart = false; continue }
      if (ch === '"') { quote = '"'; wordStart = false; continue }
      if (ch === '`') return true
      if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
        const rest = line.slice(i + 2)
        const hm = rest.match(/^(-?)\s*(?:'([^']*)'|"([^"]*)"|\\([A-Za-z0-9_.-]+)|([A-Za-z0-9_.-]+))/)
        if (hm) {
          pendingHeredocs.push({ stripTabs: hm[1] === '-', quoted: hm[2] !== undefined || hm[3] !== undefined || hm[4] !== undefined, end: hm[2] ?? hm[3] ?? hm[4] ?? hm[5] })
          i += 1 + hm[0].length
          wordStart = false
          continue
        }
      }
      wordStart = /[\s;&|()]/.test(ch)
    }
    if (pendingHeredocs.length && quote === null) heredoc = pendingHeredocs[0]
  }
  return false
}

export function shellSyntaxIssue(command, toolName = '') {
  if (typeof command !== 'string' || !command.trim() || /^(?:powershell|pwsh|cmd)$/i.test(String(toolName ?? ''))) return null
  if (hasUnescapedBacktick(command)) return 'backtick'
  try {
    const r = spawnSync('bash', ['-n', '-c', command], { encoding: 'utf8', timeout: 1000 })
    if (!r.error && r.status === 2) return 'syntax'
  } catch {}
  return null
}

// Diagram first: an edit of a code file needs its owner module's diagram read (or edited) in this session, and an owner at all. The diagram is the README,
// or module.c4 once the module has moved. "Read" is a tiny per-session ledger in the OS temp dir (any hook call that names the file adds it), so it works the same for every harness and OS.
const MODS = 'docs/architecture/modules'
const EDIT = /^(Edit|Write|MultiEdit|NotebookEdit|StrReplace|Delete|write|search_replace|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|sed_file|apply_patch)$/
const DIAGRAM = /docs\/architecture\/modules\/([^\/\s"']+)\/(README\.md|module\.c4)/gi
// ledger keys: <id> for a README, c4:<id> for a module.c4
const diagramIds = (text) => [...String(text).replace(/\\+/g, '/').matchAll(DIAGRAM)].map((m) => (/c4$/i.test(m[2]) ? 'c4:' : '') + m[1].toLowerCase())
export function noteReads(sid, text) { ledgerAdd(sid, diagramIds(text)) }
export const readNoted = (sid, id) => ledgerHas(sid, id.toLowerCase())
// Moved (diagrams README "State transitions"): module.c4 is the module's only drawing. Judged without the diagram tools: no unclassified connection,
// no state table left (module.json "stateful") and no drawing left in the README.
function moved(dir, module, io, join) {
  const text = (file) => { try { return io.readFileSync(join(dir, file), 'utf8') } catch { return null } }
  const c4 = text('module.c4')
  return c4 !== null && !/\[unclassified\]/.test(c4) && !module.stateful && !/^\s*```\s*mermaid/m.test(text('README.md') ?? '')
}
// Same test-file set as diagrams/lib/model.mjs TESTS (pure regex, no matchesGlob, so ratchet-hook/ stays portable on older Node).
const TEST_FILE = /(^|\/)(tests?|__tests__|[^/]*Tests)\/|\.(test|spec)\.[^/]+$|_test\.[^/]+$|(^|\/)(test_[^/]*\.py|conftest\.py)$/
// readCheck(id, path) says whether that module's diagram was read in this session; id is c4:<id> for its module.c4
export function diagramIssue(file, readCheck, io = { existsSync, readdirSync, readFileSync }) { // io: injectable so tests can fake a Windows tree on Linux
  const { existsSync, readdirSync, readFileSync } = io
  const win = typeof file === 'string' && /^[A-Za-z]:[\\/]/.test(file) // remote Windows seats send C:\... paths
  if (typeof file !== 'string' || !(win || file.startsWith('/'))) return null
  const { dirname, join, relative, resolve } = win ? win32 : posix
  let root = dirname(file)
  while (!existsSync(join(root, MODS))) { const up = dirname(root); if (up === root) return null; root = up } // not a BellTeam-style repo: no diagrams to demand
  const rel = relative(root, resolve(file)).replaceAll('\\', '/')
  if (rel.startsWith(MODS + '/') || rel.startsWith('rag/') || !CODE.test(rel) || TEST_FILE.test(rel)) return null
  const owners = [], manifests = {}
  for (const id of readdirSync(join(root, MODS))) {
    let m; try { m = JSON.parse(readFileSync(join(root, MODS, id, 'module.json'), 'utf8')) } catch { continue }
    if ([...(m.source ?? []), ...(m.parentSource ?? [])].some((s) => rel === s || rel.startsWith(s.replace(/\/$/, '') + '/'))) { owners.push(id); manifests[id] = m }
  }
  if (!owners.length) return `${rel} is listed in no module.json source`
  const missing = owners.flatMap((id) => {
    const dir = join(root, MODS, id), readme = join(dir, 'README.md'), c4 = join(dir, 'module.c4')
    if (readCheck(id, readme)) return []
    if (!moved(dir, manifests[id], io, join)) return [readme]
    return readCheck('c4:' + id, c4) ? [] : [c4]
  })
  return missing.length ? `read ${missing.join(' and ')} first` : null
}

// Modules whose diagrams a held task's todo start showed: written into the diagram-gate session entry by BellTeam's lattice module.
export function shownModules(dir, botId, sessionName, io = { readFileSync }) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionName ?? '')) return new Set()
  try {
    const e = JSON.parse(io.readFileSync(join(dir, 'sessions', sessionName + '.json'), 'utf8'))
    if (e.schema !== 'bellteam.diagram-gate-session.v1' || e.botId !== botId || e.sessionName !== sessionName) return new Set()
    return new Set(e.tasks.flatMap((t) => t.shownModules ?? []).map((id) => String(id).toLowerCase()))
  } catch { return new Set() } // no entry: judged by the read ledger alone
}

// Claude's transcript names its tool calls; other harnesses rely on the ledger alone.
const transcriptHas = (transcript, readme) => {
  let text; try { text = readFileSync(transcript, 'utf8') } catch { return false }
  const norm = (s) => s.toLowerCase().replace(/\\+/g, '/')
  return text.split('\n').some((l) => norm(l).includes(norm(readme)) && /"name":"(Read|Edit|Write|MultiEdit)"/.test(l))
}

// Mechanical command gates (no network, no AI; a deny is a decision on the command text and local files only).
// commandIssue(command, cwd, prListSeen, io) -> the full deny message, or null. prListSeen(): whether this session already ran gh pr list.
const MAIN = /^(main|master)$/
const RELEASE_TAG = /^(?:refs\/tags\/)?v\d+(?:\.\d+)*/
const words = (s) => (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, '$2'))
const segments = (command) => prose(unwrap(command)).split(/[;&|\n()`]+/).map((s) => s.trim()).filter(Boolean)
const LEAD = /^(?:(?:do|then|while|until|if|elif|else|!)\s+)+/
const GH = String.raw`^gh\s+(?:(?:-R|--repo)\s+\S+\s+)?`
const CI_WATCH = new RegExp(GH + String.raw`(?:(?:run|workflow)\s+watch\b|(?:run|pr|release|workflow)\s+.*--watch(?:=(?:true|1))?(?:\s|$))`)
const GH_LOOKUP = new RegExp(GH + String.raw`(?:pr|run|workflow|release)\s+(?:checks|view|list|status|diff)\b`)
const sleepSeconds = (t) => { const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(t ?? ''); return m ? Number(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]] : 0 }
const PREFIX = /^(?:(?:\w+=\S*|sudo|nohup|time|command|exec|env)\s+)+/
export function noteCommand(sid, command) { // a gh pr list run counts as the open-PR sweep for this session
  if (typeof command === 'string' && segments(command).some((s) => /^gh\s+(?:(?:-R|--repo)\s+\S+\s+)?pr\s+list(?=\s|$)/.test(s.replace(PREFIX, '')))) ledgerAdd(sid, ['gh-pr-list'])
}
// current branch from local .git/HEAD (worktree .git files followed); null when detached or not a repo
function currentBranch(dir, io) {
  const { existsSync, readFileSync } = io
  const win = /^[A-Za-z]:[\\/]/.test(dir), { dirname, join, resolve } = win ? win32 : posix
  for (let d = resolve(dir); ; d = dirname(d)) {
    const g = join(d, '.git')
    if (existsSync(g)) {
      try {
        let t = null; try { t = readFileSync(g, 'utf8') } catch {} // a worktree's .git is a file naming the real git dir; otherwise .git is a directory
        const m = t?.match(/^gitdir:\s*(.+)\s*$/m)
        t = readFileSync(join(m ? resolve(d, m[1].trim()) : g, 'HEAD'), 'utf8')
        return t.match(/^ref:\s*refs\/heads\/(\S+)/)?.[1] ?? null
      } catch { return null }
    }
    if (dirname(d) === d) return null
  }
}
export function commandIssue(command, cwd, prListSeen = () => false, io = { existsSync, readFileSync }) {
  if (typeof command !== 'string' || !command.trim()) return null
  const deny = (id, why) => `bellteam: [${id}] ${why}`
  const PUSH = (why) => deny('no-direct-push-main', `${why}. Push to a work branch and open a PR with gh pr create instead (no force push, no push to main/master).`)
  const SWEEP = deny('release-pr-sweep', 'No gh pr list was run in this session before a release. Run gh pr list --state open to check open PRs and CI status, then retry (it passes once the list has been run, even if intentional WIP PRs remain).')
  const WAIT = deny('ci-wait-in-seat', 'Waiting on CI or a release in the foreground (watch, a sleep-and-poll loop, or sleep then a gh lookup) holds this seat until the external event ends. Hand the wait to start_process_wait (command="gh run watch <id> --exit-status", checkAfterMinutes, connect {project, plan, task}; todo retract if the task is started) and end the turn; it wakes you at once when the command exits. Use set_schedule only for a multi-hour or multi-day restart-surviving check or a fixed wall-clock time, never kind="once" with a guessed delay. A single gh pr checks 123, gh run view or gh run list stays allowed.')
  if (pollLoop(command)) return WAIT
  const win = typeof cwd === 'string' && /^[A-Za-z]:[\\/]/.test(cwd), pth = win ? win32 : posix
  let where = cwd || '.', slept = false
  for (const seg of segments(command)) {
    const bare = seg.replace(PREFIX, '').replace(LEAD, '')
    const w = words(bare), exe = (w[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '')
    if (exe === 'cd' && w[1]) { where = pth.resolve(where, w[1]); continue }
    if (CI_WATCH.test(bare) || (exe === 'watch' && /\b(gh|curl)\b/.test(bare))) return WAIT
    if (exe === 'sleep' && sleepSeconds(w[1]) >= 5) slept = true
    else if (slept && GH_LOOKUP.test(bare)) return WAIT // shortcut: any later read-only gh lookup after a sleep counts, even if unrelated to CI; upgrade if it blocks real work
    if (exe === 'gh' && /^gh\s+(?:(?:-R|--repo)\s+\S+\s+)?release\s+create(?=\s|$)/.test(seg.replace(PREFIX, '')) && !prListSeen()) return SWEEP
    if (exe === 'npm' && /^npm\s+publish(?=\s|$)/.test(seg.replace(PREFIX, '')) && !prListSeen()) return SWEEP
    if (exe !== 'git') continue
    let j = 1, repo = where
    while (w[j]?.startsWith('-')) { if (w[j] === '-C' && w[j + 1]) repo = pth.resolve(repo, w[j + 1]); j += (w[j] === '-C' || w[j] === '-c') ? 2 : 1 }
    if (w[j] !== 'push') continue
    let force = false, tags = false; let pos = []
    for (let k = j + 1; k < w.length; k++) {
      const t = w[k]
      if (t === '--') { pos = pos.concat(w.slice(k + 1)); break }
      if (/^--force(-with-lease|-if-includes)?(=|$)/.test(t) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(t)) force = true
      else if (t === '--tags') tags = true
      else if (['--repo', '-o', '--push-option', '--receive-pack', '--exec'].includes(t)) k++
      else if (!t.startsWith('-')) pos.push(t)
    }
    if (force) return PUSH('Force push')
    let refs = pos.slice(1); if (refs[0] === 'tag' && refs[1]) refs = ['refs/tags/' + refs[1]]
    let release = tags
    for (const r of refs) {
      if (r.startsWith('+')) return PUSH('Force push (+refspec)')
      const dst = r.includes(':') ? r.slice(r.indexOf(':') + 1) : r
      if (RELEASE_TAG.test(dst)) release = true
      else if (dst === 'HEAD' ? MAIN.test(currentBranch(repo, io) ?? '') : MAIN.test(dst.replace(/^refs\/heads\//, ''))) return PUSH(`Push to ${dst === 'HEAD' ? 'the current branch' : dst}`)
    }
    if (!refs.length && !tags && MAIN.test(currentBranch(repo, io) ?? '')) return PUSH('git push from main/master')
    if (release && !prListSeen()) return SWEEP
  }
  return null
}

// PR gates. Only these two checks leave the machine: testgate verify-tree is local, and the merge check runs one gh pr view (3 s, fail-closed; a second gh api graphql read only when a check is not green) right before an explicit
// external gh pr merge / gh api .../merge / merge_pull_request; every other gate stays offline. Active only where testgate is installed (a BellTeam seat), so other machines are untouched.
const testgatePath = (io) => [process.env.BELLTEAM_TESTGATE, '/srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs', join(here, '..', '..', 'testgate', 'current', 'bin', 'testgate.mjs'), join(here, '..', '..', '..', 'testgate', 'current', 'bin', 'testgate.mjs')].find((p) => p && io.existsSync(p))
const defaultRun = (file, args, opts) => { const r = spawnSync(file, args, { encoding: 'utf8', ...opts }); return { status: r.status, stdout: r.stdout ?? '', error: r.error } }
const prIo = { existsSync, run: defaultRun, now: () => Date.now() }
const GREEN = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
// a draft cannot be merged (mergeIssue denies it), so creating one skips the local test evidence that cross-OS CI still has to produce
const CREATE_VALUE = new Set(['-t', '--title', '-b', '--body', '-F', '--body-file', '-B', '--base', '-H', '--head', '-a', '--assignee', '-l', '--label', '-m', '--milestone', '-p', '--project', '-r', '--reviewer', '-T', '--template', '-R', '--repo'])
const isDraftCreate = (rest) => { for (let k = 0; k < rest.length; k++) { if (CREATE_VALUE.has(rest[k])) k++; else if (rest[k] === '--draft' || rest[k] === '-d' || /^--draft=(true|1)$/.test(rest[k])) return true } return false }
const VALUE_FLAGS = new Set(['-R', '--repo', '-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email', '--match-head-commit'])
function verifyTree(dir, io) {
  const tg = testgatePath(io)
  if (!tg) return null // not a BellTeam seat
  const r = io.run('node', [tg, 'verify-tree', '--cwd', dir], { timeout: 8000 })
  if (r.status === 0 || r.status !== 1) return null // timeouts and crashes cannot judge the tree: let it through
  let j = null; try { j = JSON.parse(r.stdout) } catch {}
  if (!j || j.ok !== false || j.reason === 'tree_id_unresolvable') return null // not a git tree: gh itself will fail
  return 'bellteam: [pr-create-test-evidence] testgate verify-tree rejects this tree (' + (j.reason ?? 'no reason') + '). Run the project tests on this exact tree through testgate (testgate run -- <test command>), commit nothing after them, then retry the PR create. Or open it as a draft (gh pr create --draft), which skips this local check: the PR\'s CI runs on it, and gh pr ready follows once the checks are green.'
}
// Local-CI exit (Owner 2026-12-26): when every non-green check is a job GitHub never started (billing), a testgate pass on the PR head's tree stands in for it. Anything unreadable denies.
const NOT_STARTED = 'The job was not started because'
const HEAD_QUERY = 'query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){headRefOid commits(last:1){nodes{commit{oid tree{oid} statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{status conclusion annotations(first:50){pageInfo{hasNextPage} nodes{annotationLevel message}}} ... on StatusContext{state}}}}}}}}}}'
const isGreen = (c) => (c.__typename === 'StatusContext' ? c.state === 'SUCCESS' : c.status === 'COMPLETED' && GREEN.has(c.conclusion))
// only FAILURE annotations judge: GitHub adds NOTICE/WARNING (e.g. macOS capacity) to jobs it never started
function neverStarted(c) {
  if (c.__typename !== 'CheckRun' || c.status !== 'COMPLETED' || c.annotations?.pageInfo?.hasNextPage !== false) return false
  const failures = (c.annotations.nodes ?? []).filter((a) => a?.annotationLevel === 'FAILURE')
  return failures.length > 0 && failures.every((a) => typeof a.message === 'string' && a.message.startsWith(NOT_STARTED))
}
// -> null when GitHub could not be read or some check really ran or is still running; else { oid, tree, passed }
function localCi(view, dir, io) {
  const at = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(view.url ?? '')
  if (!at) return null
  const q = io.run('gh', ['api', 'graphql', '-f', 'query=' + HEAD_QUERY, '-f', 'owner=' + at[1], '-f', 'repo=' + at[2], '-F', 'number=' + at[3]], { cwd: dir, timeout: 3000 })
  if (q.error || q.status !== 0) return null
  let pr = null; try { pr = JSON.parse(q.stdout).data.repository.pullRequest } catch {}
  const commit = pr?.commits?.nodes?.[0]?.commit, contexts = commit?.statusCheckRollup?.contexts
  if (!commit || pr.headRefOid !== commit.oid || pr.headRefOid !== view.headRefOid || !/^[0-9a-f]{40,64}$/.test(commit.tree?.oid ?? '')) return null
  if (!contexts?.nodes?.length || contexts.pageInfo?.hasNextPage !== false || !contexts.nodes.every((c) => isGreen(c) || neverStarted(c))) return null
  const v = io.run('node', [testgatePath(io), 'verify-tree', '--tree', commit.tree.oid], { timeout: 3000 })
  let j = null; try { j = JSON.parse(v.stdout) } catch {}
  return { oid: commit.oid, tree: commit.tree.oid, passed: !v.error && v.status === 0 && j?.ok === true }
}
function mergeIssue(repo, num, dir, io) {
  if (!testgatePath(io)) return null
  const fail = (why) => 'bellteam: [pr-merge-green-ci] ' + why + ' Wait for green CI with start_process_wait (command="gh run watch <id> --exit-status", checkAfterMinutes, connect) and end the turn; gh pr merge --auto also waits for checks. set_schedule is only for multi-hour or multi-day restart-surviving checks and fixed wall-clock times.'
  const r = io.run('gh', ['pr', 'view', ...(num ? [String(num)] : []), ...(repo ? ['-R', repo] : []), '--json', 'statusCheckRollup,createdAt,commits,isDraft,url,headRefOid'], { cwd: dir, timeout: 3000 })
  let j = null; try { j = JSON.parse(r.stdout) } catch {}
  if (r.error || r.status !== 0 || !j) return fail('The CI state could not be read in 3 s (' + (r.error?.code ?? 'gh exit ' + r.status) + '), so the merge is held.')
  if (j.isDraft === true) return 'bellteam: [pr-merge-draft] This PR is a draft, and a draft is not merged. Mark it ready with gh pr ready once the cross-OS CI is green, then retry the merge.'
  const checks = j.statusCheckRollup ?? []
  const head = Math.max(Date.parse(j.createdAt) || 0, ...(j.commits ?? []).map((c) => Date.parse(c.committedDate) || 0))
  if (!checks.length && io.now() - head < 15000) return fail('This PR or its head is under 15 s old and shows no checks yet (they may not have registered).')
  const bad = checks.filter((c) => !isGreen(c))
  const local = bad.length ? localCi(j, dir, io) : null
  if (local?.passed) return null
  if (local) return 'bellteam: [pr-merge-green-ci] GitHub did not start the failed jobs, so local CI decides, and this machine has no testgate pass for the PR head ' + local.oid + ' (tree ' + local.tree + '). On a clean checkout of that commit run the project tests so that testgate records them, then retry the merge. Where the project test script calls testgate itself (BellTeam): npm test, and if testgate refuses it, TESTGATE_FULL=1 TESTGATE_FULL_LIMIT_SEC=1500 npm test. Otherwise: TESTGATE_FULL=1 TESTGATE_FULL_LIMIT_SEC=1500 testgate run -- <single test runner command>.'
  return bad.length ? fail(bad.length + ' of ' + checks.length + ' checks are not green: ' + bad.slice(0, 5).map((c) => (c.name ?? c.context) + '=' + (c.conclusion || c.state || c.status)).join(', ') + '.') : null
}
// prCommandIssue(command, cwd, io) -> deny message or null; callable from other seats (gemini-web SeatFs.bash) next to commandIssue
export function prCommandIssue(command, cwd, io = prIo) {
  if (typeof command !== 'string' || !/\b(pr\s+(create|merge)|merge)\b/.test(command)) return null
  const win = typeof cwd === 'string' && /^[A-Za-z]:[\\/]/.test(cwd), pth = win ? win32 : posix
  let where = cwd || '.'
  for (const seg of segments(command)) {
    const bare = seg.replace(PREFIX, '').replace(LEAD, ''), w = words(bare)
    if (w[0] === 'cd' && w[1]) { where = pth.resolve(where, w[1]); continue }
    if (w[0] !== 'gh') continue
    let j = 1, repo; while (w[j]?.startsWith('-')) { if ((w[j] === '-R' || w[j] === '--repo') && w[j + 1]) repo = w[j + 1]; j += 2 }
    if (w[j] === 'pr' && w[j + 1] === 'create') { if (isDraftCreate(w.slice(j + 2))) continue; const why = verifyTree(where, io); if (why) return why }
    else if (w[j] === 'pr' && w[j + 1] === 'merge') {
      let num; const rest = w.slice(j + 2)
      for (let k = 0; k < rest.length; k++) {
        if (rest[k] === '--auto' || rest[k] === '--disable-auto') { num = null; break }
        if (VALUE_FLAGS.has(rest[k])) { if (rest[k] === '-R' || rest[k] === '--repo') repo = rest[k + 1]; k++ } else if (!rest[k].startsWith('-') && num === undefined) num = rest[k]
        else if (/^--repo=/.test(rest[k])) repo = rest[k].slice(7)
      }
      if (num === null) continue
      const why = mergeIssue(repo, num, where, io); if (why) return why
    } else if (w[j] === 'api') {
      const m = bare.match(/repos\/([^\/\s'"]+)\/([^\/\s'"]+)\/pulls\/(\d+)\/merge\b/); if (!m) continue
      const method = (bare.match(/(?:-X|--method)[=\s]+(\w+)/i)?.[1] ?? (/\s(-f|-F|--field|--raw-field|--input)\b/.test(bare) ? 'POST' : 'GET')).toUpperCase()
      if (method === 'GET') continue
      const why = mergeIssue(m[1] + '/' + m[2], m[3], where, io); if (why) return why
    }
  }
  return null
}
// the GitHub MCP tools (tool name ends in create_pull_request / merge_pull_request)
export function mcpPrIssue(tool, args, cwd, io = prIo) {
  const kind = /(?:^|[_.:\/-])(create|merge)_pull_request$/i.exec(String(tool ?? ''))?.[1]?.toLowerCase()
  if (!kind) return null
  // shortcut: create verifies the hook's cwd tree, not the MCP call's owner/repo; upgrade if an MCP create is ever aimed at a different clone
  if (kind === 'create') return args?.draft === true ? null : verifyTree(cwd || '.', io)
  const num = args?.pullNumber ?? args?.pull_number ?? args?.number
  return mergeIssue(args?.owner && args?.repo ? args.owner + '/' + args.repo : undefined, num, cwd || '.', io)
}

// Bug cause lock: Lattice (src/lattice) writes <BELLTEAM_PROJECT>/../../state/bug-cause-locks/<botId>.json (the server UID cannot write under bots/<botId>); Ratchet only reads it (no network). Absent, corrupt or foreign means no lock.
const lockIo = { readFileSync, env: process.env }
export function activeBugLocks(io = lockIo) {
  const proj = io.env.BELLTEAM_PROJECT; if (!proj) return []
  const botId = proj.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
  try {
    const j = JSON.parse(io.readFileSync(join(dirname(dirname(proj)), 'state', 'bug-cause-locks', botId + '.json'), 'utf8'))
    if (j.schema !== 'bellteam.bug-cause-lock.v1' || j.botId !== botId || !Array.isArray(j.locks)) return []
    return j.locks.filter((l) => typeof l?.plan === 'string' && typeof l?.task === 'string')
  } catch { return [] }
}
const OPEN_FILE = new RegExp('(^|\\/)docs\\/|' + TEST_FILE.source) // docs, tests and probes stay editable
const isOpenFile = (file) => OPEN_FILE.test(file.replaceAll('\\', '/'))
const lockDeny = (locks) => 'bellteam: [bug-cause-lock] ' + locks.map((l) => l.plan + '/' + l.task).join(', ') + ' is a kind:"bug" task with no recorded cause, so product code is locked (reads, probes, tests and docs stay open). Record the upstream mechanism with primary evidence, then edit: lattice todo cause --plan ' + locks[0].plan + ' --task ' + locks[0].task + ' --cause "<upstream mechanism & primary evidence>" (emergency: --mitigation "<stopgap>" --followup "<plan/task>"), via the bellteam MCP lattice tool; repeat for each locked task.'
// every currently failing gate in one deny (none weakened): one reason keeps its exact text; several are listed one per line, duplicates once
export const denyAll = (reasons) => [...new Set(reasons.filter(Boolean))].join('\n') || null
export function bugLockIssue(file, io = lockIo) {
  if (typeof file !== 'string' || !CODE.test(file) || isOpenFile(file)) return null
  const locks = activeBugLocks(io)
  return locks.length ? lockDeny(locks) : null
}
// shell writes: > / >> targets, tee, sed -i, perl -pi. shortcut: git apply, patch and script-made writes are not seen; upgrade if a locked seat is seen writing code that way.
export function bugLockCommandIssue(command, io = lockIo) {
  if (typeof command !== 'string' || !/>|\btee\b|\b(sed|perl)\b/.test(command)) return null
  const locks = activeBugLocks(io); if (!locks.length) return null
  for (const seg of unwrap(command).split(/[;&|\n]+/)) {
    const w = words(seg.trim()), t = []
    for (let k = 0; k < w.length; k++) {
      const m = /\s/.test(w[k]) ? null : /^[^>]*>>?(?!&)(.*)$/.exec(w[k]) // a quoted word with spaces is text; 2>&1 is not a file
      if (m) { const x = m[1] || w[k + 1]; if (x) t.push(x) }
      else if (w[k] === 'tee' || ((w[k] === 'sed' || w[k] === 'perl') && w.slice(k + 1).some((a) => /^-[a-zA-Z]*i/.test(a)))) t.push(...w.slice(k + 1).filter((a) => !a.startsWith('-')))
    }
    if (t.some((f) => CODE.test(f) && !isOpenFile(f))) return lockDeny(locks)
  }
  return null
}

export function pollLoop(command) {
  if (typeof command !== 'string') return false
  const m = prose(unwrap(command)).match(/(?:^|[;&|(\n]|\bdo\b|\bthen\b)\s*(for|while|until)\b([\s\S]*?)\bdone\b/)
  if (!m || !/\bsleep\s+(?:[1-9]\d+|\d{3,}|\d+[mh])\b/.test(m[0])) return false
  return m[0].split(/[;&|\n$()`]/).some(isExternalLookup)
}

// the files upstream reads (config/user-guidance): do they hold any rule? A missing one holds none; any other read error is reported.
function ruleState(config) {
  const state = { found: false, error: null }
  const read = file => { try { return readFileSync(file, 'utf8') } catch (error) { if (error.code !== 'ENOENT') state.error = 'ルールを読めません: ' + error.code; return '' } }
  for (const line of read(join(config, 'user-guidance')).split('\n')) {
    const file = line.trim()
    if (file && !file.startsWith('#') && hasRules(read(resolve(config, file)))) state.found = true
  }
  return state
}
// same shapes as the remote hook's warning
const warnJson = (harness, reason) => JSON.stringify(harness === 'antigravity' ? { decision: 'allow', reason }
  : harness === 'cursor' ? { permission: 'allow', user_message: reason } : { systemMessage: reason })

function main() {
  const harness = process.argv[3] || 'claude'
  let raw = readFileSync(0)
  // Grok runs ~/.claude/settings.json hooks but names its shell tool run_terminal_command, which upstream's claude adapter ignores: say Bash.
  try { const i = JSON.parse(raw.toString()); if (i.tool_name === 'run_terminal_command') raw = Buffer.from(JSON.stringify({ ...i, tool_name: 'Bash' })) } catch {}
  const publicProfile = process.env.BELLTEAM_RATCHET_PROFILE === 'public' // end users' own repos: in-house conventions must not apply
  // A remote seat that also posts to the Body (BELLTEAM_RATCHET_URL) gets the restriction rule from there, so this copy stays silent.
  const remind = (out) => { if (publicProfile || process.env.BELLTEAM_RATCHET_URL) return out; try { return withRestrictionRule(harness, out, JSON.parse(raw.toString())) } catch { return out } }
  let diagram = null // both profiles; silent until the host lists a repository
  const project = process.env.BELLTEAM_PROJECT?.replace(/[\\/]+$/, '')
  const seat = project ? { dir: join(process.env.BELLTEAM_ROOT || dirname(dirname(project)), 'state', 'diagram-gate'), botId: project.split(/[\\/]/).pop(), sessionName: process.env.AITERM_SESSION_ID } : null
  try {
    const i = JSON.parse(raw.toString())
    if (seat) diagram = diagramGate({ ...i, cwd: i.cwd ?? i.workspace_roots?.[0] ?? i.workspacePaths?.[0] ?? process.cwd() }, seat)
  } catch {}
  if (!publicProfile) try { // diagram first: decided here alone, upstream knows nothing about it; every call also feeds the read ledger
    const i = JSON.parse(raw.toString())
    const tool = i.tool_name ?? i.toolName ?? i.toolCall?.name ?? ''
    const args = i.tool_input ?? i.toolInput ?? i.toolCall?.args ?? {}
    const sid = i.session_id ?? i.sessionId ?? i.conversation_id ?? i.conversationId
    const transcript = i.transcript_path ?? i.transcriptPath
    if (EDIT.test(tool)) {
      const files = editTargets(tool, args).map((f) => (/^([A-Za-z]:[\\/]|\/)/.test(f) || !i.cwd ? f : (/^[A-Za-z]:[\\/]/.test(i.cwd) ? win32 : posix).join(i.cwd, f)))
      noteReads(sid, files.join('\n')) // editing a README counts as reading it
      let readable = false; try { readable = !!transcript && readFileSync(transcript, 'utf8') !== null } catch {}
      const shown = seat ? shownModules(seat.dir, seat.botId, seat.sessionName) : new Set()
      const readCheck = (id, path) => (!sid && !readable) || readNoted(sid, id) || (!!transcript && transcriptHas(transcript, path)) || (id.startsWith('c4:') && shown.has(id.slice(3).toLowerCase())) // nothing to judge by: let it through
      const why = denyAll([diagram?.deny, ...files.map((f) => bugLockIssue(f)), ...files.map((f) => { const w = diagramIssue(f, readCheck); return w && `bellteam: [diagram-first] ${w}. Read the named diagram of the owner module (or list the file in a module.json source) before editing code.` })])
      const answer = remind(why ? denyJson(harness, why) : diagram?.warn ? addWarning(harness, '', diagram.warn) : '')
      if (answer) process.stdout.write(answer)
      return
    }
    noteReads(sid, JSON.stringify(args)) // a read tool or a shell command that names a module README or module.c4
    noteCommand(sid, args.command ?? args.CommandLine) // gh pr list feeds the release-pr-sweep gate
    if (/^(Read|read_file|View|view_file|view_file_outline|view_code_item)$/.test(tool)) return // reads write nothing
  } catch {}
  const config = process.env.BELLTEAM_RATCHET_CONFIG || join(here, '..', 'config')
  const rules = existsSync(bin) ? ruleState(config) : {} // no binary (the ratchet-hook mirror): the server judges the rules
  let tooLarge = false
  if (rules.found) try { tooLarge = raw.length > MAX_BODY || shellTooLarge(JSON.parse(raw.toString())) } catch {}
  let native = '', failed = rules.error
  if (!tooLarge) try {
    const r = spawnSync(bin, ['hook', 'PreToolUse', '--harness', harness], { input: raw, encoding: 'utf8', timeout: 4000,
      env: { ...process.env, RATCHET_CONFIG_DIR: config, XDG_STATE_HOME: '/dev/null', RATCHET_DEADLINE_SCALE: '100' } }) // upstream passes a call silently after 100 ms; our 4 s timeout is the bound
    if (r.status === 0) native = r.stdout || '' // EPIPE with exit 0 is a finished child, not a failure
    else if (r.error?.code !== 'ENOENT') failed = r.error?.code === 'ETIMEDOUT' ? '4秒で応答がありません' : r.error?.code || r.signal || '終了値 ' + r.status
  } catch (error) { failed = error.code || '起動できません' }
  let out = native.trim() // any native response (warning or decision) is forwarded unchanged
  const bareAllow = (s) => { try { const o = JSON.parse(s); return Object.keys(o).join() === 'permission' && o.permission === 'allow' } catch { return false } } // Cursor's silent allow
  let cmd = null, tool = '', sid, cwd, margs
  try { const i = JSON.parse(raw.toString()); cmd = i.tool_input?.command ?? i.command ?? i.toolCall?.args?.CommandLine; tool = i.tool_name ?? i.toolCall?.name ?? ''; margs = i.tool_input ?? i.toolInput ?? i.toolCall?.args; sid = i.session_id ?? i.sessionId ?? i.conversation_id ?? i.conversationId; cwd = i.cwd ?? i.workspace_roots?.[0] ?? i.workspacePaths?.[0] } catch {}
  const nativeDeny = isDeny(out)
  const here0 = cwd ?? process.cwd()
  const gate = publicProfile || nativeDeny ? null : denyAll([commandIssue(cmd, here0, () => !sid || readNoted(sid, 'gh-pr-list')), // no session id: nothing to judge the sweep by
    ...(cmd ? [bugLockCommandIssue(cmd), prCommandIssue(cmd, here0)] : [mcpPrIssue(tool, margs, here0)])])
  const deny = denyAll([tooLarge && TOO_LARGE, gate, !nativeDeny && diagram?.deny])
  if (deny) out = denyJson(harness, deny) // a gate denial beats a native warning; a native denial is kept
  else if (!publicProfile && (!out || bareAllow(out))) { // silent allow: deny broken shell / unescaped backtick first, else add the one BellTeam warning
    if (shellSyntaxIssue(cmd, tool)) out = denyJson(harness, SYNTAX_DENY)
  }
  if (failed && (!out || bareAllow(out))) out = warnJson(harness, unavailableText(failed))
  if (diagram?.warn && !isDeny(out)) out = addWarning(harness, out, diagram.warn)
  out = remind(out)
  if (out) process.stdout.write(out)
}
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) try { main() } catch {} // realpath: the registered path goes through the current symlink
