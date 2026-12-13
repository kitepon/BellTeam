#!/usr/bin/env node
// BellTeam wrapper on the existing single hook: node bellteam-ratchet.mjs hook <claude|codex|cursor|antigravity>
// Stock Ratchet gets the original stdin bytes and cwd; any native response is forwarded unchanged. When upstream is silent, broken shell
// syntax (bash -n) or unescaped backtick (`) command substitution is denied before an interactive permission dialog can stall an unattended seat,
// and otherwise one BellTeam warning is returned for a loop (for/while/until) that repeats a clearly external lookup with sleep of 10 s or more.
// Edit/Write/MultiEdit (Claude, Grok) of a code file is denied unless its owner module's README was Read in this session's transcript or the file has no owner.
// Exit 0 always; nothing is stored. See docs/architecture/modules/ratchet/README.md.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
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

// Diagram first: Edit/Write of a code file needs its owner module's README Read (or edited) in this session's transcript, and an owner at all.
const MODS = 'docs/architecture/modules'
const CODE = /\.(mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|swift|sh|cs|c|h|cpp|rb|php|dart|sql)$/
export function diagramIssue(file, transcript, io = { existsSync, readdirSync, readFileSync }) { // io: injectable so tests can fake a Windows tree on Linux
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
  let text; try { text = readFileSync(transcript, 'utf8') } catch { return null } // no readable transcript: cannot judge, let it through
  const norm = (s) => (win ? s.toLowerCase() : s).replace(/\\\\|\\/g, '/') // JSON transcripts double the backslashes
  const missing = owners.map((id) => join(root, MODS, id, 'README.md')).filter((r) => !text.split('\n').some((l) => norm(l).includes(norm(r)) && /"name":"(Read|Edit|Write|MultiEdit)"/.test(l)))
  return missing.length ? `read ${missing.join(' and ')} first` : null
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
  try { // diagram first: decided here alone, upstream knows nothing about it
    const i = JSON.parse(raw.toString())
    if (/^(Edit|Write|MultiEdit)$/.test(i.tool_name ?? '')) {
      const why = diagramIssue(i.tool_input?.file_path, i.transcript_path)
      if (why) process.stdout.write(denyJson(harness, `bellteam: [diagram-first] ${why}. Read the owner module's docs/architecture/modules/<id>/README.md (or list the file in a module.json source) before editing code.`))
      return
    }
  } catch {}
  let native = ''
  try {
    const r = spawnSync(bin, ['hook', 'PreToolUse', '--harness', harness], { input: raw, encoding: 'utf8', timeout: 4000,
      env: { ...process.env, RATCHET_CONFIG_DIR: process.env.BELLTEAM_RATCHET_CONFIG || join(here, '..', 'config'), XDG_STATE_HOME: '/dev/null' } })
    if (r.status === 0) native = r.stdout || ''
  } catch {}
  let out = native.trim() // any native response (warning or decision) is forwarded unchanged
  const bareAllow = (s) => { try { const o = JSON.parse(s); return Object.keys(o).join() === 'permission' && o.permission === 'allow' } catch { return false } } // Cursor's silent allow
  if (!out || bareAllow(out)) { // silent allow: deny broken shell / unescaped backtick first, else add the one BellTeam warning
    let cmd = null, tool = ''
    try { const i = JSON.parse(raw.toString()); cmd = i.tool_input?.command ?? i.command ?? i.toolCall?.args?.CommandLine; tool = i.tool_name ?? i.toolCall?.name ?? '' } catch {}
    if (shellSyntaxIssue(cmd, tool)) out = denyJson(harness, SYNTAX_DENY)
    else if (pollLoop(cmd)) out = JSON.stringify(harness === 'cursor' ? { permission: 'allow', user_message: WARNING } : { systemMessage: WARNING })
  }
  if (out) process.stdout.write(out)
}
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) try { main() } catch {} // realpath: the registered path goes through the current symlink
