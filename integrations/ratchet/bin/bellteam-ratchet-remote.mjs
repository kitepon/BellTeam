// bellteam.ratchet-remote.v1: the Owner's custom Prohibition Rules on remote terminal seats (ratchet README "別の端末の席の追加ルール").
// remoteHooks(harness): native hooks whose command is a node -e one-liner (no file is shipped to the terminal); it posts the hook stdin to the server.
// evaluateRemote(...): the server side; the diagram gate, then the pinned upstream on custom-rules.md. Nothing is stored.
// The diagram gate (ratchet README "Diagram gate") lives here so the wrapper and the server share it.
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import reminder from './restriction-reminder.machine.json' with { type: 'json' }

const here = dirname(fileURLToPath(import.meta.url))
// Upstream exits 0 with no output (the call passes unjudged) 100 ms into PreToolUse; a loaded host exceeds that. Stretched past our own
// kill timeout, an overrun is a visible 500 instead.
const DEADLINE_SCALE = '100'
export const MAX_BODY = 4 * 1024 * 1024
export const HARNESSES = ['claude', 'codex', 'cursor', 'grok', 'antigravity']
// Upstream also passes in silence a shell command over 64 KiB (nothing is lexed) or a stdin over MAX_BODY, so both evaluation paths deny them.
const MAX_COMMAND = 64 * 1024
export const TOO_LARGE = 'bellteam: [custom-rules-too-large] この呼び出しは大きすぎて禁止ルールを判定できないため止めました。小さく分けて実行してください。'
const UNAVAILABLE = ['bellteam: [custom-rules-unavailable] 禁止ルールを確認できませんでした（', '）。この呼び出しは止めていません。']
export const unavailableText = why => UNAVAILABLE.join(why)
export const hasRules = text => /^```rule\s*$/m.test(text)
export function shellTooLarge(i) {
  if (['apply_patch', 'ApplyPatch'].includes(i.tool_name ?? i.toolName ?? i.toolCall?.name)) return false // upstream judges a patch of any size
  const cmd = i.tool_input?.command ?? i.toolInput?.command ?? i.command ?? i.toolCall?.args?.CommandLine
  return typeof cmd === 'string' && Buffer.byteLength(cmd, 'utf8') >= MAX_COMMAND
}

export const denyJson = (harness, reason) => JSON.stringify(
  harness === 'antigravity' ? { decision: 'deny', reason }
    : harness === 'cursor' ? { permission: 'deny', user_message: reason, agent_message: reason }
      : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } },
)
export const isDeny = out => { try { const o = JSON.parse(out); return (o.hookSpecificOutput?.permissionDecision ?? o.permission ?? o.decision) === 'deny' } catch { return false } }
// a warning the model sees, added to whatever the call already answers; it never grants a permission
export function addWarning(harness, out, reason) {
  let o = {}; try { o = JSON.parse(out) } catch {}
  const join = (a) => [a, reason].filter(Boolean).join('\n')
  if (harness === 'antigravity') return JSON.stringify({ ...o, decision: o.decision ?? 'allow', reason: join(o.reason) })
  if (harness === 'cursor') return JSON.stringify({ ...o, permission: o.permission ?? 'allow', user_message: join(o.user_message), agent_message: join(o.agent_message) })
  return JSON.stringify({ ...o, systemMessage: join(o.systemMessage), hookSpecificOutput: { ...o.hookSpecificOutput, hookEventName: 'PreToolUse', additionalContext: join(o.hookSpecificOutput?.additionalContext) } })
}

export const CODE = /\.(mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|swift|sh|cs|c|h|cpp|rb|php|dart|sql)$/

// The per-session ledger in the OS temp dir: module READMEs read, gh pr list run, restriction rule shown.
export const LEDGER = join(tmpdir(), 'bellteam-ratchet-reads')
const ledgerFile = (sid, dir) => join(dir, String(sid).replace(/[^\w.-]/g, '_').slice(0, 100))
export const ledgerAdd = (sid, ids, dir = LEDGER) => { if (!sid || !ids.length) return false; try { mkdirSync(dir, { recursive: true }); appendFileSync(ledgerFile(sid, dir), ids.join('\n') + '\n'); return true } catch { return false } }
export const ledgerHas = (sid, id, dir = LEDGER) => { try { return readFileSync(ledgerFile(sid, dir), 'utf8').split('\n').includes(id) } catch { return false } }

// The rule on restrictions, shown once per session the first time code is written or the diagram check answers (ratchet README "Restriction rule reminder").
export const RESTRICTION_RULE = 'bellteam: [restriction-rule] Before you add or keep a stop, refusal, limit, lock, timer or check: (1) stopping or refusing never makes software safe, it only troubles the user; (2) add one only when you can name what it protects: data loss, wrong connection target, secret exposure, privilege escalation, or overwriting existing state; (3) failing or refusing while the work could still go on counts as one; (4) one whose protection nobody can name is removed, not repaired, tuned or given a time limit.'
const SHOWN = 'restriction rule shown' // a space: no module id or other ledger entry has one
const writesCode = input => gateWrites(input, path, null, editTargets).some(w => (w.kind === 'path' || w.kind === 'mcp') && w.files.some(f => CODE.test(f)))
// out: what the call already answers ('' = silent). It never refuses; a refusal carries the text in its own reason. Any failure returns out unchanged.
export function withRestrictionRule(harness, out, input, ledger = LEDGER) {
  try {
    const sid = input.session_id ?? input.sessionId ?? input.conversation_id ?? input.conversationId
    if (!sid || !(/\[diagram-(gate|first)\]/.test(out) || writesCode(input))) return out
    // the SHOWN line in the ledger is the machine's state "shown"; writing it is the move
    const state = ledgerHas(sid, SHOWN, ledger) ? 'shown' : reminder.initial
    if (!reminder.states[state].on?.SHOW || !ledgerAdd(sid, [SHOWN], ledger)) return out
    if (!isDeny(out)) return addWarning(harness, out, RESTRICTION_RULE)
    const o = JSON.parse(out), more = text => text + '\n' + RESTRICTION_RULE
    if (o.hookSpecificOutput) o.hookSpecificOutput.permissionDecisionReason = more(o.hookSpecificOutput.permissionDecisionReason)
    else for (const key of ['user_message', 'agent_message', 'reason']) if (o[key]) o[key] = more(o[key])
    return JSON.stringify(o)
  } catch { return out }
}

// every file an edit call touches: a file_path-like arg, or the headers of a Codex apply_patch. Self-contained (serialised to terminals).
export function editTargets(tool, args) {
  if (tool === 'apply_patch') return [...String(args.command ?? '').matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1].trim())
  const p = args.file_path ?? args.target_file ?? args.path ?? args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.FilePath
  return typeof p === 'string' ? [p] : []
}

// What one tool call writes, diagram files (Markdown, .c4) left out: [{kind: 'path'|'commit'|'pr'|'mcp', dir, files, repo}].
// git(dir, args) -> stdout or null; without git (the server judging a terminal) commit and pr carry files: null.
// Self-contained (serialised to terminals with toString): it must use nothing outside its arguments.
export function gateWrites(input, path, git, editTargets) {
  const cwd = input.cwd || (input.workspace_roots || input.workspacePaths || [])[0] || ''
  const isWin = (p) => /^[A-Za-z]:[\\/]/.test(p)
  const abs = (from, p) => (isWin(p) || p.startsWith('/') || !from ? p : (isWin(from) ? path.win32 : path.posix).join(from, p))
  const tool = String(input.tool_name ?? input.toolName ?? input.toolCall?.name ?? '')
  const args = input.tool_input ?? input.toolInput ?? input.toolCall?.args ?? {}
  const writes = []
  const add = (kind, dir, files, repo) => { if (files) files = files.filter((f) => !/(\.(md|markdown|c4)|\.machine\.json)$/i.test(f)); if (!files || files.length) writes.push({ kind, dir, files, repo }) }
  const names = (dir, a) => (git(dir, a) || '').split('\0').filter(Boolean)
  const branch = (dir, base, head) => {
    if (!git) return null
    const to = head ? String(head).replace(/^[^:]*:/, '') : 'HEAD'
    for (const from of base ? ['origin/' + base, base] : ['origin/HEAD', 'origin/main', 'origin/master']) for (const h of to === 'HEAD' ? [to] : [to, 'origin/' + to]) {
      const out = git(dir, ['diff', '--name-only', '-z', from + '...' + h, '--'])
      if (out !== null) return out.split('\0').filter(Boolean)
    }
    return [] // unreadable: not judged
  }
  const mcp = /(?:^|[_.:\/-])(patch_files|push_files|create_or_update_file|delete_file|create_pull_request)$/i.exec(tool)?.[1].toLowerCase()
  const slug = args.owner && args.repo ? args.owner + '/' + args.repo : args.repo
  if (mcp === 'create_pull_request') { add('pr', cwd, branch(cwd, args.base, args.head), typeof slug === 'string' ? slug : undefined); return writes }
  if (mcp && typeof slug === 'string') {
    const paths = [args.path, ...[...(args.files ?? []), ...(args.changes ?? [])].map((f) => f?.path ?? f)].filter((p) => typeof p === 'string')
    add('mcp', cwd, paths.length ? paths : ['(files not named)'], slug)
    return writes
  }
  if (/^(Edit|Write|MultiEdit|NotebookEdit|StrReplace|Delete|write|search_replace|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|sed_file|apply_patch|delete_file)$/.test(tool)) {
    for (const f of editTargets(tool, args)) add('path', cwd, [abs(cwd, f)])
    if (args.notebook_path) add('path', cwd, [abs(cwd, args.notebook_path)])
    return writes
  }
  const command = args.command ?? args.CommandLine ?? input.command
  if (typeof command !== 'string') return writes
  const unquote = (w, win) => w.replace(/"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|\\([\s\S])/g, (m, d, s, e) => (d !== undefined ? d.replace(/\\(["\\$`])/g, '$1') : s !== undefined ? s : win ? m : e))
  const scan = (text, start) => {
    const win = isWin(start)
    const segments = [{ words: [], out: [] }]
    const bare = text.replace(/<<-?[ \t]*(["']?)([A-Za-z_]\w*)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\s|\)|$)/g, '$3')
    let redirect = false
    for (const m of bare.matchAll(/[ \t\r]*(?:(\d*&?>>?\|?)(&\d+|&-)?|(\|\||&&|[;&|\n()`])|((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^\s"';&|()<>\\`])+)|[\s\S])/g)) {
      const s = segments[segments.length - 1]
      if (m[1]) redirect = !m[2]
      else if (m[3]) { segments.push({ words: [], out: [] }); redirect = false }
      else if (m[4]) { (redirect ? s.out : s.words).push(unquote(m[4], win)); redirect = false }
    }
    let where = start
    const added = []
    for (const { words: w, out } of segments) {
      while (w.length && /^(\w+=[\s\S]*|sudo|nohup|time|command|exec|env|rtk|do|then|if|while|until|elif|else|!|\{)$/.test(w[0])) w.shift()
      const exe = (w[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '')
      const targets = [...out]
      if (exe === 'tee') targets.push(...w.slice(1).filter((a) => !a.startsWith('-')))
      if ((exe === 'sed' || exe === 'perl') && w.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a))) {
        let script = exe === 'sed' && !w.some((a) => /^-[a-zA-Z]*[ef]$/.test(a))
        for (let k = 1; k < w.length; k++) {
          if (/^-[a-zA-Z]*[ef]$/.test(w[k])) k++
          else if (w[k].startsWith('-') || w[k] === '') continue
          else if (script) script = false
          else targets.push(w[k])
        }
      }
      for (const t of targets) if (!/[$*?]|^\/dev\//.test(t)) add('path', where, [abs(where, t)])
      if (exe === 'cd' && w[1]) where = abs(where, w[1])
      else if (/^(ba|z|da)?sh$/.test(exe) && w.indexOf('-c') > 0) scan(w[w.indexOf('-c') + 1] ?? '', where)
      else if (exe === 'git') {
        let j = 1, dir = where
        while (w[j]?.startsWith('-')) { if (w[j] === '-C' && w[j + 1]) dir = abs(dir, w[j + 1]); j += w[j] === '-C' || w[j] === '-c' ? 2 : 1 }
        const rest = w.slice(j + 1)
        if (w[j] === 'add') added.push({ dir, update: rest.some((a) => a === '-u' || a === '--update'), paths: rest.filter((a) => !a.startsWith('-')) })
        if (w[j] !== 'commit') continue
        if (!git) { add('commit', dir, null); continue }
        let all = false
        const named = []
        for (let k = 0; k < rest.length; k++) {
          if (rest[k] === '--') { named.push(...rest.slice(k + 1)); break }
          if (rest[k] === '--all' || /^-[a-zA-Z]*a/.test(rest[k])) all = true
          if (/^(-[a-zA-Z]*[mFCct]|--(message|file|author|date|template|reuse-message|reedit-message|fixup|squash|trailer))$/.test(rest[k])) k++
          else if (!rest[k].startsWith('-')) named.push(rest[k])
        }
        const list = (...a) => names(dir, a)
        const files = named.length ? list('diff', 'HEAD', '--name-only', '-z', '--', ...named) : [...list('diff', '--cached', '--name-only', '-z'), ...(all ? list('diff', '--name-only', '-z') : [])]
        for (const a of added) if (a.dir === dir) files.push(...list('ls-files', '-z', '--full-name', '-m', ...(a.update ? [] : ['-o', '--exclude-standard']), '--', ...(a.paths.length ? a.paths : [':/'])))
        add('commit', dir, files)
      } else if (exe === 'gh') {
        let repo, base, head
        const rest = []
        for (let k = 1; k < w.length; k++) {
          const [flag, inline] = w[k].split(/=(.*)/s)
          const value = () => inline ?? w[++k]
          if (flag === '-R' || flag === '--repo') repo = value()
          else if (flag === '-B' || flag === '--base') base = value()
          else if (flag === '-H' || flag === '--head') head = value()
          else if (/^(-[tbFalmprT]|--(title|body|body-file|assignee|label|milestone|project|reviewer|template))$/.test(flag)) value()
          else if (!flag.startsWith('-')) rest.push(flag)
        }
        if (rest[0] === 'pr' && rest[1] === 'create') add('pr', where, branch(where, base, head), repo)
      }
    }
  }
  scan(command, cwd)
  return writes
}

const gitRun = (dir, args) => { try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return null } }
// the repository a folder belongs to (worktrees included), or null. Self-contained (serialised to terminals).
export function probeRepo(dir, fs, path, git) {
  const P = /^[A-Za-z]:[\\/]/.test(dir) ? path.win32 : path.posix
  let d = P.resolve(dir || '.')
  while (!fs.existsSync(d) && P.dirname(d) !== d) d = P.dirname(d)
  const cdup = git(d, ['rev-parse', '--show-cdup'])
  const url = cdup === null ? null : git(d, ['config', '--get', 'remote.origin.url'])
  return url ? { root: P.resolve(d, cdup.trim() || '.'), url: url.trim().replace(/\/\/[^@/]*@/, '//') } : null
}
const repoSlug = url => /github\.com(?::\d+)?[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(String(url ?? ''))?.[1]

const readJson = (file, ok) => {
  let text
  try { text = readFileSync(file, 'utf8') } catch (error) { return error.code === 'ENOENT' ? {} : { broken: error.code } }
  if (!text.trim()) return {}
  try { const value = JSON.parse(text); return ok(value) ? { value } : { broken: 'wrong schema or seat' } } catch { return { broken: 'not JSON' } }
}
// owner module of a repository-relative path, from the local module.json files
function ownerModule(root, rel) {
  const mods = path.join(root, 'docs/architecture/modules')
  let ids = []; try { ids = fs.readdirSync(mods) } catch {}
  for (const id of ids) {
    let m; try { m = JSON.parse(readFileSync(path.join(mods, id, 'module.json'), 'utf8')) } catch { continue }
    if ([...(m.source ?? []), ...(m.parentSource ?? [])].some(s => rel === s || rel.startsWith(s.replace(/\/$/, '') + '/'))) return { id, botId: m.botId }
  }
  return null
}
// the Lattice command texts live here only, so a rename is one line
const DIAGRAM_REFS = '--function <ref> --data-flow <ref> --state <ref>'
const COMMANDS = {
  start: () => 'todo start --plan <plan> --task <task> (then todo diagrams set, or start with ' + DIAGRAM_REFS + ')',
  set: t => `todo diagrams set --plan ${t.plan} --task ${t.task} ${DIAGRAM_REFS}`,
  need: (t, lane) => `todo diagrams need --plan ${t.plan} --task ${t.task} --lane ${lane || '<drawer bot id>'} [--also <parallel tasks of the same goal>]`,
}
function nextStep({ botId, sessionName, tasks, owner }) {
  if (!new RegExp(`^${botId}(-(1st|2nd)-[a-z0-9]+)?(-clone-[0-9a-f]{12})?$`).test(sessionName)) return 'This side/helper session cannot hold a Lattice task; write code from the main or clone seat session that holds the task.'
  const via = command => `Run via the bellteam MCP lattice tool: ${command}.`
  if (!tasks.length) return 'No task is held. ' + via(COMMANDS.start())
  const branched = tasks.find(t => t.branched), task = branched ?? tasks[0]
  const other = owner?.botId && owner.botId !== botId
  if (branched) return `Task ${task.plan}/${task.task} is branched, so the diagrams are drawn once before the branches. ` + via(COMMANDS.need(task, owner?.botId))
  if (other) return via(COMMANDS.need(task, owner.botId)) + ` If the goal's audited diagrams are already on origin, ${COMMANDS.set(task)} works instead.`
  return via(COMMANDS.set(task))
}

// -> null (nothing to say) | {deny} | {warn}. remote: undefined on the server (the repository is read here), else the parsed header of the terminal or null.
export function diagramGate(input, { dir, botId, sessionName, remote }) {
  if (!botId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionName ?? '')) return null // not a seat
  const config = readJson(join(dir, 'config.json'), c => c?.schema === 'bellteam.diagram-gate-config.v1' && Array.isArray(c.listedRepos))
  if (!config.value && !config.broken) return null
  const listed = (config.value?.listedRepos ?? []).map(r => String(r).toLowerCase())
  if (config.value && !listed.length) return null
  const entry = readJson(join(dir, 'sessions', sessionName + '.json'), e => e?.schema === 'bellteam.diagram-gate-session.v1' && e.botId === botId && e.sessionName === sessionName && Array.isArray(e.tasks))
  const tasks = entry.value?.tasks ?? []
  const broken = config.broken ?? entry.broken
  if (!broken && tasks.some(t => t?.recorded === true)) return null // open: no git process runs
  const local = remote === undefined
  const writes = gateWrites(input, path, local ? gitRun : null, editTargets)
  const slash = p => p.replaceAll('\\', '/').replace(/^[a-z]:/, d => d.toUpperCase())
  for (const w of writes) {
    let slug = w.repo, root = null, files = w.files
    if (w.kind === 'path') {
      const file = w.files[0]
      if (local) {
        const P = /^[A-Za-z]:[\\/]/.test(file) ? path.win32 : path.posix
        const repo = probeRepo(P.dirname(file), fs, path, gitRun)
        if (repo) { slug = repoSlug(repo.url); root = repo.root; files = [slash(P.relative(repo.root, file))] }
      } else if (remote?.root) {
        const full = posix.normalize(slash(file)), top = slash(String(remote.root)).replace(/\/+$/, '') + '/'
        if (full.startsWith(top)) { slug = repoSlug(remote.origin); files = [full.slice(top.length)] }
      }
    } else if (w.kind !== 'mcp') {
      if (local) { const repo = probeRepo(w.dir, fs, path, gitRun); root = repo?.root ?? null; slug ??= repoSlug(repo?.url) }
      else {
        slug ??= repoSlug(remote?.origin)
        files = remote?.[w.kind === 'commit' ? 'stagedCode' : 'branchCode'] === true ? [w.kind === 'commit' ? 'a staged file' : 'a file of the branch'] : []
      }
    }
    if (!files?.length) continue
    const file = files[0]
    if (broken) return { warn: `bellteam: [diagram-gate] the diagram gate state cannot be read (${broken}), so ${file} is not checked. The write goes through.` }
    if (!slug || !listed.includes(slug.toLowerCase())) continue
    const owner = root ? ownerModule(root, file) : null
    const text = `${file} in ${slug} is code, and no task of this session has a recorded set of diagrams (function, data flow, state).` +
      (owner ? ` Module ${owner.id} owns it${owner.botId ? ` (owner ${owner.botId})` : ''}.` : '') + ' ' + nextStep({ botId, sessionName, tasks, owner })
    return config.value.warnOnly === true ? { warn: 'bellteam: [diagram-gate] warning only, the write goes through: ' + text } : { deny: 'bellteam: [diagram-gate] ' + text }
  }
  return null
}

// Runs on the terminal (CommonJS, serialised with toString: it must use nothing outside itself).
function terminalHook(tooLarge, unavailableParts, gateWrites, probeRepo, editTargets) {
  const git = (dir, args) => { try { return require('child_process').execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return null } }
  // what the Body cannot see of this terminal's repository (diagram gate)
  const gitFacts = input => {
    const path = require('path')
    let facts
    for (const w of gateWrites(input, path, git, editTargets)) {
      const repo = w.kind !== 'mcp' && probeRepo(w.kind === 'path' ? path.dirname(w.files[0]) : w.dir, require('fs'), path, git)
      if (!repo) continue
      if (!facts) facts = { origin: repo.url, root: repo.root, stagedCode: false, branchCode: false }
      if (repo.root === facts.root && w.kind === 'commit') facts.stagedCode = true
      if (repo.root === facts.root && w.kind === 'pr') facts.branchCode = true
    }
    return facts
  }
  const fs = require('fs'), path = require('path'), harness = process.argv[1], env = process.env
  if (!env.BELLTEAM_RATCHET_URL && !env.AITERM_SESSION_ID) return // the user's own CLI, not a BellTeam seat
  const chunks = []
  process.stdin.on('data', c => chunks.push(c))
  process.stdin.on('end', () => {
    let finished = false
    const finish = text => { if (!finished) { finished = true; process.stdout.write(text, () => process.exit(0)) } }
    const answer = (deny, reason) => finish(JSON.stringify(
      harness === 'antigravity' ? { decision: deny ? 'deny' : 'allow', reason }
        : harness === 'cursor' ? (deny ? { permission: 'deny', user_message: reason, agent_message: reason } : { permission: 'allow', user_message: reason })
          : deny ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
            : { systemMessage: reason }))
    const unavailable = why => answer(false, unavailableParts.join(why))
    try {
      if (!env.BELLTEAM_RATCHET_URL) return unavailable('接続先がありません')
      let body = Buffer.concat(chunks), facts
      try { facts = gitFacts(JSON.parse(body.toString())) } catch {}
      try {
        const i = JSON.parse(body.toString())
        const cwd = i.cwd || (i.workspace_roots || i.workspacePaths || [])[0] || process.cwd()
        let root = cwd
        while (!fs.existsSync(path.join(root, '.git')) && path.dirname(root) !== root) root = path.dirname(root)
        i.bellteam_git_root = fs.existsSync(path.join(root, '.git')) ? root : cwd
        body = Buffer.from(JSON.stringify(i))
      } catch {}
      const url = new URL(env.BELLTEAM_RATCHET_URL)
      url.searchParams.set('harness', harness)
      const req = require(url.protocol === 'https:' ? 'https' : 'http').request(url, { method: 'POST', headers: {
        'content-type': 'application/json', 'content-length': body.length, authorization: 'Bearer ' + env.BELLTEAM_MCP_TOKEN,
        'x-bellteam-launch-id': env.AITERM_AGENT_LAUNCH_ID || '',
        ...(facts ? { 'x-bellteam-ratchet-git': JSON.stringify(facts).replace(/[^\x20-\x7e]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) } : {}) } }, res => {
        const out = []
        res.on('data', c => out.push(c))
        res.on('end', () => {
          if (res.statusCode === 200) return finish(Buffer.concat(out).toString())
          if (res.statusCode === 413) return answer(true, tooLarge)
          unavailable('HTTP ' + res.statusCode)
        })
        res.on('error', () => unavailable('応答が切れました'))
      })
      setTimeout(() => { unavailable('8秒で応答がありません'); req.destroy() }, 8000).unref()
      req.on('error', e => unavailable(e.code || '接続できません'))
      req.end(body)
    } catch (e) { unavailable(e.code || '接続できません') }
  })
}

// The same bytes work in sh, cmd and PowerShell: the script travels base64 (as terminals' own node -e transport does).
// gzip keeps the line under the 8191 characters of Windows cmd.
export const remoteHookCommand = harness =>
  `node -e "eval(require('zlib').gunzipSync(Buffer.from('${gzipSync(`(${terminalHook})(${JSON.stringify(TOO_LARGE)}, ${JSON.stringify(UNAVAILABLE)}, ${gateWrites}, ${probeRepo}, ${editTargets})`).toString('base64')}','base64')).toString())" ${harness}`

export function remoteHooks(harness) {
  if (!HARNESSES.includes(harness)) throw new Error('unknown harness ' + harness)
  const entries = JSON.parse(readFileSync(join(here, '..', 'harness-entries.json'), 'utf8')).hooks
  const native = structuredClone(entries[harness === 'grok' ? 'claude' : harness]) // same matchers as the container seats
  const command = remoteHookCommand(harness)
  const visit = node => { if (node && typeof node === 'object') { if (typeof node.command === 'string') { node.command = command; node.timeout = 10 } Object.values(node).forEach(visit) } }
  visit(native)
  return native
}

// paths under the terminal's Git root become relative to it, as they are for a container seat
const PATH_KEYS = ['file_path', 'target_file', 'path', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath']
const slash = p => p.replaceAll('\\', '/').replace(/^[a-z]:/, d => d.toUpperCase())
const absolute = p => /^([A-Z]:)?\//.test(p)
export function relativize(input) {
  const cwd = slash(String(input.cwd || (input.workspace_roots || input.workspacePaths || [])[0] || ''))
  const root = slash(String(input.bellteam_git_root || cwd)).replace(/\/+$/, '')
  const rel = value => {
    const p = slash(value), full = posix.normalize(absolute(p) || !cwd ? p : cwd + '/' + p)
    return root && full.startsWith(root + '/') ? full.slice(root.length + 1) : p
  }
  const args = input.tool_input ?? input.toolInput ?? input.toolCall?.args
  if (args && typeof args === 'object') {
    for (const key of PATH_KEYS) if (typeof args[key] === 'string') args[key] = rel(args[key])
    if (input.tool_name === 'apply_patch' && typeof args.command === 'string') args.command = args.command.replace(/^(\*\*\* (?:Add File|Update File|Delete File|Move to): )(.+)$/gm, (_, head, file) => head + rel(file.trim()))
  }
  return input
}

const markers = new Map() // rules path -> a stand-in Git work tree (upstream is silent outside one) holding the one-line rule list
function markerDir(rules) {
  let dir = markers.get(rules)
  if (!dir) { // written once: rewriting it while another call's upstream reads it would let that call pass unjudged
    dir = mkdtempSync(join(tmpdir(), 'bellteam-ratchet-remote-'))
    writeFileSync(join(dir, '.git'), 'gitdir: x\n')
    writeFileSync(join(dir, 'user-guidance'), rules + '\n')
    markers.set(rules, dir)
  }
  return dir
}

// The restriction rule is BellTeam's own: only on the in-house host (the same file remote-seats.mjs takes as "in-house"), never in the public profile.
const inHouse = () => process.env.BELLTEAM_RATCHET_PROFILE !== 'public' && fs.existsSync(join(process.env.BELLTEAM_ROOT || '/srv/bellteam', 'shared/tools/ratchet/current/harness-entries.json'))

// The server runs under another user than the seats, so it keeps its own ledger folder.
export async function evaluateRemote({ remind = inHouse(), ledger = LEDGER + '-body', ...call }) {
  const result = await evaluateCall(call)
  if (!remind || result.status !== 200 || Buffer.byteLength(call.body) > MAX_BODY) return result
  let input; try { input = JSON.parse(call.body.toString()) } catch { return result }
  return { status: 200, output: withRestrictionRule(call.harness === 'grok' ? 'claude' : call.harness, result.output, input, ledger) }
}

async function evaluateCall({ harness, body, botId, sessionName, git, gateDir = join(process.env.BELLTEAM_ROOT || '/srv/bellteam', 'state', 'diagram-gate'), ...options }) {
  const form = harness === 'grok' ? 'claude' : harness
  let gate = null
  if (Buffer.byteLength(body) <= MAX_BODY) try {
    let header = null; try { header = JSON.parse(git) } catch {}
    gate = diagramGate(JSON.parse(body.toString()), { dir: gateDir, botId, sessionName, remote: header })
  } catch {} // an unreadable body is answered by the rules path below
  const rules = await judgeRules({ harness, body, ...options })
  if (!gate) return rules
  if (rules.status === 413 || isDeny(rules.output)) return rules // a refusal of the rules stays
  return { status: 200, output: gate.deny ? denyJson(form, gate.deny) : addWarning(form, rules.output, rules.status === 200 ? gate.warn : [unavailableText('HTTP ' + rules.status), gate.warn].join('\n')) }
}

async function judgeRules({ harness, body, rules = process.env.BELLTEAM_RATCHET_CUSTOM_RULES || '/srv/bellteam/state/ratchet-rules/custom-rules.md', bin = process.env.BELLTEAM_RATCHET_BIN || join(here, 'ratchet'), timeoutMs = 4000 }) {
  const answer = (status, output = '') => ({ status, output })
  let text = ''
  try { text = readFileSync(rules, 'utf8') } catch (error) { if (error.code !== 'ENOENT') return answer(500) }
  if (!hasRules(text)) return answer(200) // no rules: nothing to judge, whatever the size
  if (Buffer.byteLength(body) > MAX_BODY) return answer(413)
  let input
  try { input = JSON.parse(body.toString()) } catch { return answer(400) }
  if (shellTooLarge(input)) return answer(413)
  const dir = markerDir(rules)
  relativize(input)
  delete input.bellteam_git_root
  if (input.tool_name === 'run_terminal_command') input.tool_name = 'Bash' // Grok's shell tool, as the wrapper does
  input.cwd = dir
  for (const key of ['workspace_roots', 'workspacePaths']) if (input[key]) input[key] = [dir]
  const serialized = Buffer.from(JSON.stringify(input))
  if (serialized.length > MAX_BODY) return answer(413) // the rewritten paths can grow it past upstream's limit
  return new Promise(resolve => {
    const child = spawn(bin, ['hook', 'PreToolUse', '--harness', harness === 'grok' ? 'claude' : harness], { cwd: dir, timeout: timeoutMs, killSignal: 'SIGKILL',
      env: { ...process.env, RATCHET_CONFIG_DIR: dir, XDG_STATE_HOME: '/dev/null', RATCHET_DEADLINE_SCALE: DEADLINE_SCALE }, stdio: ['pipe', 'pipe', 'ignore'] })
    const out = []
    child.stdout.on('data', c => out.push(c))
    child.on('error', () => resolve(answer(500)))
    child.on('close', code => resolve(code === 0 ? answer(200, Buffer.concat(out).toString().trim()) : answer(500)))
    child.stdin.on('error', () => {})
    child.stdin.end(serialized)
  })
}
