#!/usr/bin/env node
// BellTeam wrapper on the existing single hook: node bellteam-ratchet.mjs hook <claude|codex|cursor|antigravity>
// Stock Ratchet gets the original stdin bytes and cwd; any native response is forwarded unchanged. When upstream is silent, broken shell
// syntax (bash -n) or unescaped backtick (`) command substitution is denied before an interactive permission dialog can stall an unattended seat,
// and otherwise one BellTeam warning is returned for a loop (for/while/until) that repeats a clearly external lookup with sleep of 10 s or more.
// An edit of a code file (Claude, Grok, Codex, Cursor, Antigravity) is denied unless its owner module's README was read in this session (per-session ledger in the OS temp dir) or the file has no owner.
// Exit 0 always; the only thing stored is the tiny per-session read ledger above. See docs/architecture/modules/ratchet/README.md.
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const bin = process.env.BELLTEAM_RATCHET_BIN || join(here, 'ratchet')
const WARNING = 'bellteam: [poll-loop-in-foreground] A foreground loop polling an external release or CI holds this seat: use set_schedule (connect a waiting task, or a repeating command schedule with notify=result); for a script you started, stay in its CLI session. Not blocking.'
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

const denyJson = (harness, reason) => JSON.stringify(
  harness === 'antigravity' ? { decision: 'deny', reason }
    : harness === 'cursor' ? { permission: 'deny', user_message: reason, agent_message: reason }
      : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } },
)

// Diagram first: an edit of a code file needs its owner module's README read (or edited) in this session, and an owner at all.
// "Read" is a tiny per-session ledger in the OS temp dir (any hook call that names a module README adds it), so it works the same for every harness and OS.
const MODS = 'docs/architecture/modules'
const CODE = /\.(mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|swift|sh|cs|c|h|cpp|rb|php|dart|sql)$/
const EDIT = /^(Edit|Write|MultiEdit|NotebookEdit|StrReplace|Delete|write|search_replace|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|sed_file|apply_patch)$/
const README = /docs\/architecture\/modules\/([^\/\s"']+)\/README\.md/gi
const LEDGER = join(tmpdir(), 'bellteam-ratchet-reads')
const ledgerFile = (sid) => join(LEDGER, String(sid).replace(/[^\w.-]/g, '_').slice(0, 100))
const readmeIds = (text) => [...String(text).replace(/\\+/g, '/').matchAll(README)].map((m) => m[1].toLowerCase())
const ledgerAdd = (sid, ids) => { if (sid && ids.length) { try { mkdirSync(LEDGER, { recursive: true }); appendFileSync(ledgerFile(sid), ids.join('\n') + '\n') } catch {} } }
export function noteReads(sid, text) { ledgerAdd(sid, readmeIds(text)) }
export const readNoted = (sid, id) => { try { return readFileSync(ledgerFile(sid), 'utf8').split('\n').includes(id.toLowerCase()) } catch { return false } }
// every file an edit call touches: a file_path-like arg, or the headers of a Codex apply_patch
export function editTargets(tool, args) {
  if (tool === 'apply_patch') return [...String(args.command ?? '').matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map((m) => m[1].trim())
  const p = args.file_path ?? args.target_file ?? args.path ?? args.Path ?? args.TargetFile ?? args.AbsolutePath ?? args.FilePath
  return typeof p === 'string' ? [p] : []
}
// readCheck(id, readmePath) says whether that module's README was read in this session
export function diagramIssue(file, readCheck, io = { existsSync, readdirSync, readFileSync }) { // io: injectable so tests can fake a Windows tree on Linux
  const { existsSync, readdirSync, readFileSync } = io
  const win = typeof file === 'string' && /^[A-Za-z]:[\\/]/.test(file) // remote Windows seats send C:\... paths
  if (typeof file !== 'string' || !(win || file.startsWith('/'))) return null
  const { dirname, join, relative, resolve } = win ? win32 : posix
  let root = dirname(file)
  while (!existsSync(join(root, MODS))) { const up = dirname(root); if (up === root) return null; root = up } // not a BellTeam-style repo: no diagrams to demand
  const rel = relative(root, resolve(file)).replaceAll('\\', '/')
  if (rel.startsWith(MODS + '/') || !CODE.test(rel)) return null
  const owners = []
  for (const id of readdirSync(join(root, MODS))) {
    let m; try { m = JSON.parse(readFileSync(join(root, MODS, id, 'module.json'), 'utf8')) } catch { continue }
    if ([...(m.source ?? []), ...(m.parentSource ?? [])].some((s) => rel === s || rel.startsWith(s.replace(/\/$/, '') + '/'))) owners.push(id)
  }
  if (!owners.length) return `${rel} is listed in no module.json source`
  const missing = owners.filter((id) => !readCheck(id, join(root, MODS, id, 'README.md')))
  return missing.length ? `read ${missing.map((id) => join(root, MODS, id, 'README.md')).join(' and ')} first` : null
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
  const win = typeof cwd === 'string' && /^[A-Za-z]:[\\/]/.test(cwd), pth = win ? win32 : posix
  let where = cwd || '.'
  for (const seg of segments(command)) {
    const w = words(seg.replace(PREFIX, '')), exe = (w[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '')
    if (exe === 'cd' && w[1]) { where = pth.resolve(where, w[1]); continue }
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

export function pollLoop(command) {
  if (typeof command !== 'string') return false
  const m = prose(unwrap(command)).match(/(?:^|[;&|(\n]|\bdo\b|\bthen\b)\s*(for|while|until)\b([\s\S]*?)\bdone\b/)
  if (!m || !/\bsleep\s+(?:[1-9]\d+|\d{3,}|\d+[mh])\b/.test(m[0])) return false
  return m[0].split(/[;&|\n$()`]/).some(isExternalLookup)
}

function main() {
  const harness = process.argv[3] || 'claude'
  let raw = readFileSync(0)
  // Grok runs ~/.claude/settings.json hooks but names its shell tool run_terminal_command, which upstream's claude adapter ignores: say Bash.
  try { const i = JSON.parse(raw.toString()); if (i.tool_name === 'run_terminal_command') raw = Buffer.from(JSON.stringify({ ...i, tool_name: 'Bash' })) } catch {}
  try { // diagram first: decided here alone, upstream knows nothing about it; every call also feeds the read ledger
    const i = JSON.parse(raw.toString())
    const tool = i.tool_name ?? i.toolName ?? i.toolCall?.name ?? ''
    const args = i.tool_input ?? i.toolInput ?? i.toolCall?.args ?? {}
    const sid = i.session_id ?? i.sessionId ?? i.conversation_id ?? i.conversationId
    const transcript = i.transcript_path ?? i.transcriptPath
    if (EDIT.test(tool)) {
      const files = editTargets(tool, args).map((f) => (/^([A-Za-z]:[\\/]|\/)/.test(f) || !i.cwd ? f : (/^[A-Za-z]:[\\/]/.test(i.cwd) ? win32 : posix).join(i.cwd, f)))
      noteReads(sid, files.join('\n')) // editing a README counts as reading it
      let readable = false; try { readable = !!transcript && readFileSync(transcript, 'utf8') !== null } catch {}
      const readCheck = (id, readme) => (!sid && !readable) || readNoted(sid, id) || (!!transcript && transcriptHas(transcript, readme)) // nothing to judge by: let it through
      for (const f of files) {
        const why = diagramIssue(f, readCheck)
        if (why) { process.stdout.write(denyJson(harness, `bellteam: [diagram-first] ${why}. Read the owner module's docs/architecture/modules/<id>/README.md (or list the file in a module.json source) before editing code.`)); break }
      }
      return
    }
    noteReads(sid, JSON.stringify(args)) // a read tool or a shell command that names a module README
    noteCommand(sid, args.command ?? args.CommandLine) // gh pr list feeds the release-pr-sweep gate
    if (/^(Read|read_file|View|view_file|view_file_outline|view_code_item)$/.test(tool)) return
  } catch {}
  let native = ''
  try {
    const r = spawnSync(bin, ['hook', 'PreToolUse', '--harness', harness], { input: raw, encoding: 'utf8', timeout: 4000,
      env: { ...process.env, RATCHET_CONFIG_DIR: process.env.BELLTEAM_RATCHET_CONFIG || join(here, '..', 'config'), XDG_STATE_HOME: '/dev/null' } })
    if (r.status === 0) native = r.stdout || ''
  } catch {}
  let out = native.trim() // any native response (warning or decision) is forwarded unchanged
  const bareAllow = (s) => { try { const o = JSON.parse(s); return Object.keys(o).join() === 'permission' && o.permission === 'allow' } catch { return false } } // Cursor's silent allow
  let cmd = null, tool = '', sid, cwd
  try { const i = JSON.parse(raw.toString()); cmd = i.tool_input?.command ?? i.command ?? i.toolCall?.args?.CommandLine; tool = i.tool_name ?? i.toolCall?.name ?? ''; sid = i.session_id ?? i.sessionId ?? i.conversation_id ?? i.conversationId; cwd = i.cwd ?? i.workspace_roots?.[0] ?? i.workspacePaths?.[0] } catch {}
  const nativeDeny = (() => { try { const o = JSON.parse(out); return (o.hookSpecificOutput?.permissionDecision ?? o.permission ?? o.decision) === 'deny' } catch { return false } })()
  const gate = nativeDeny ? null : commandIssue(cmd, cwd ?? process.cwd(), () => !sid || readNoted(sid, 'gh-pr-list')) // no session id: nothing to judge the sweep by
  if (gate) out = denyJson(harness, gate) // a gate denial beats a native warning; a native denial is kept
  else if (!out || bareAllow(out)) { // silent allow: deny broken shell / unescaped backtick first, else add the one BellTeam warning
    if (shellSyntaxIssue(cmd, tool)) out = denyJson(harness, SYNTAX_DENY)
    else if (pollLoop(cmd)) out = JSON.stringify(harness === 'cursor' ? { permission: 'allow', user_message: WARNING } : { systemMessage: WARNING })
  }
  if (out) process.stdout.write(out)
}
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) try { main() } catch {} // realpath: the registered path goes through the current symlink
