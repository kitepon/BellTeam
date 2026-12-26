// bellteam.ratchet-remote.v1: the Owner's custom Prohibition Rules on remote terminal seats (ratchet README "別の端末の席の追加ルール").
// remoteHooks(harness): native hooks whose command is a node -e one-liner (no file is shipped to the terminal); it posts the hook stdin to the server.
// evaluateRemote({harness, body}): the server side; the pinned upstream judges the call against custom-rules.md only. Nothing is stored.
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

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

// Runs on the terminal (CommonJS, serialised with toString: it must use nothing outside itself).
function terminalHook(tooLarge, unavailableParts) {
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
      let body = Buffer.concat(chunks)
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
        'x-bellteam-launch-id': env.AITERM_AGENT_LAUNCH_ID || '' } }, res => {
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
export const remoteHookCommand = harness =>
  `node -e "eval(Buffer.from('${Buffer.from(`(${terminalHook})(${JSON.stringify(TOO_LARGE)}, ${JSON.stringify(UNAVAILABLE)})`).toString('base64')}','base64').toString())" ${harness}`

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

export async function evaluateRemote({ harness, body, rules = process.env.BELLTEAM_RATCHET_CUSTOM_RULES || '/srv/bellteam/state/ratchet-rules/custom-rules.md', bin = process.env.BELLTEAM_RATCHET_BIN || join(here, 'ratchet'), timeoutMs = 4000 }) {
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
