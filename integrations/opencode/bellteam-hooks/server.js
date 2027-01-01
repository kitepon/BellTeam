// BellTeam's one OpenCode plugin: it runs the claude-format hooks of bellteam-hooks.json and sends finished turns to Throughline
// (docs/architecture/modules/runtime/opencode-hooks.md). No local import: terminal seats get this file and package.json alone.
// A fault here only logs and lets the turn run; execute.before throws only a hook's own deny.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HOOK_SECONDS = 60
const INGEST_MS = 30_000
// OpenCode tool -> [claude tool, {claude field: OpenCode field}]
const CLAUDE_TOOLS = {
  shell: ['Bash', { command: 'command' }],
  read: ['Read', { file_path: 'path' }],
  write: ['Write', { file_path: 'path', content: 'content' }],
  edit: ['Edit', { file_path: 'path', old_string: 'oldString', new_string: 'newString' }],
}
const beside = fileURLToPath(new URL('./bellteam-hooks.json', import.meta.url))

// Code or name only: a message can quote a command line or a config value.
const log = (what, error) => process.stderr.write(`bellteam-hooks: ${what}: ${error?.code ?? error?.name ?? 'Error'}\n`)

export function claudeCall(tool, input, servers = []) {
  const known = CLAUDE_TOOLS[tool]
  if (known) {
    const [name, fields] = known
    return { name, fields, input: Object.fromEntries(Object.entries(fields).filter(([, from]) => input?.[from] !== undefined).map(([to, from]) => [to, input[from]])) }
  }
  const server = [...servers].sort((a, b) => b.length - a.length).find(name => tool.startsWith(`${name}_`))
  return { name: server ? `mcp__${server}__${tool.slice(server.length + 1)}` : tool, fields: null, input: input ?? {} }
}

// The hook's rewrite, laid over the OpenCode input so that keys it does not name (workdir, timeout) stay.
export function mergeInput(input, updated, fields) {
  const next = { ...input }
  for (const [key, value] of Object.entries(updated)) {
    const to = fields ? fields[key] : key
    if (to !== undefined) next[to] = value
  }
  return next
}

// A turn is the user texts up to the last assistant text before the next user text; one cut without an answer joins the next. The number
// is the completion time, so a resend of the same turn has the same number.
export function finishedTurns(entries) {
  const turns = []
  let turn = null
  for (const entry of entries) {
    if (entry.type === 'user') {
      if (!turn || turn.parts.length) turns.push(turn = { users: [], parts: [], completed: 0 })
      if (entry.text) turn.users.push(entry.text)
    } else if (entry.type === 'assistant' && turn) {
      turn.parts.push(...(entry.content ?? []).filter(part => part.type === 'text' && part.text).map(part => part.text))
      turn.completed = new Date(entry.time?.completed ?? entry.time?.created ?? 0).getTime() || turn.completed
    }
  }
  let previous = 0
  return turns.filter(turn => turn.users.length && turn.parts.length).map(({ users, parts, completed }) => {
    previous = Math.max(previous + 1, completed)
    return { turnNumber: previous, user: users.join('\n'), assistant: parts.join('\n'), completedAt: new Date(previous).toISOString() }
  })
}

function run(file, args, { input, ms, cwd, env, shell = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { shell, cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))
    }, ms)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.stdin.on('error', () => {})
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
    child.stdin.end(input)
  })
}

// Claude hook protocol: exit 2 or a deny decision stops the call; JSON may rewrite the input or add text.
async function runHook(item, payload, options) {
  const result = { deny: null, updated: null, texts: [] }
  try {
    const { code, stdout, stderr } = await run(item.command, [], { ...options, shell: true, input: JSON.stringify(payload), ms: (item.timeout ?? HOOK_SECONDS) * 1000 })
    if (code === 2) return { ...result, deny: stderr.trim() || 'hook denied' }
    if (code !== 0) { log(`${payload.hook_event_name} hook`, { code: `exit ${code}` }); return result }
    const out = stdout.trim()
    if (!out.startsWith('{')) {
      if (out && payload.hook_event_name === 'UserPromptSubmit') result.texts.push(out)
      return result
    }
    const json = JSON.parse(out)
    const specific = json.hookSpecificOutput ?? {}
    if (specific.permissionDecision === 'deny' || json.decision === 'block') result.deny = specific.permissionDecisionReason ?? json.reason ?? 'hook denied'
    result.updated = specific.updatedInput ?? null
    result.texts = [specific.additionalContext, json.systemMessage].filter(text => typeof text === 'string' && text)
  } catch (error) { log(`${payload.hook_event_name} hook`, error) }
  return result
}

const matches = (matcher, name) => !matcher || matcher === '*' || new RegExp(`^(?:${matcher})$`, 'u').test(name)

export async function setup(ctx, { home = homedir(), env = process.env } = {}) {
  if (env.BELLTEAM_OPENCODE_HOOKS === 'off') return
  const configFile = existsSync(beside) ? beside : join(home, '.config/opencode/bellteam-hooks.json')
  // Read at each use: the file is rewritten while a seat runs.
  const readConfig = async () => {
    try { return JSON.parse(await readFile(configFile, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') log('config', error); return {} }
  }
  const serverNames = async config => {
    let own = []
    try { own = Object.keys(JSON.parse(await readFile(join(home, '.config/opencode/opencode.json'), 'utf8')).mcp?.servers ?? {}) } catch (error) { if (error.code !== 'ENOENT') log('opencode.json', error) }
    return [...new Set([...config.servers ?? [], ...own])]
  }
  const sessions = new Map()
  const session = async sessionID => {
    if (!sessions.has(sessionID)) {
      const info = await ctx.session.get({ sessionID })
      sessions.set(sessionID, { parent: info?.parentID ?? null, directory: info?.location?.directory ?? ctx.location?.directory ?? process.cwd() })
    }
    return sessions.get(sessionID)
  }
  const hooks = async (sessionID, event, fields, name) => {
    const config = await readConfig()
    const items = (config.hooks?.[event] ?? [])
      .filter(group => name === undefined || matches(group.matcher, name))
      .flatMap(group => group.hooks ?? [])
      .filter(item => item.type === 'command' && item.command && !item.asyncRewake)
    if (!items.length) return []
    const { directory } = await session(sessionID)
    const payload = { session_id: sessionID, cwd: directory, hook_event_name: event, ...fields }
    return Promise.all(items.map(item => runHook(item, payload, { cwd: directory, env })))
  }

  const prompts = new Map(), warnings = new Map(), later = new Map(), acked = new Map()
  const guard = (what, body) => async event => {
    try { await body(event) } catch (error) { log(what, error) }
  }

  await ctx.session.hook('prompt', guard('prompt', async event => {
    const results = await hooks(event.sessionID, 'UserPromptSubmit', { prompt: event.prompt?.text ?? '' })
    const texts = results.flatMap(result => result.texts)
    if (texts.length) prompts.set(event.sessionID, texts.join('\n\n'))
    else prompts.delete(event.sessionID)
  }))
  await ctx.session.hook('experimental.step', guard('step', async event => {
    const texts = [prompts.get(event.sessionID), ...later.get(event.sessionID) ?? []].filter(Boolean)
    prompts.delete(event.sessionID)
    later.delete(event.sessionID)
    if (texts.length) event.messages.push({ text: texts.join('\n\n') })
  }))

  await ctx.tool.hook('execute.before', async event => {
    let denial = null
    try {
      const call = claudeCall(event.tool, event.input, await serverNames(await readConfig()))
      const workdir = event.input?.workdir
      const results = await hooks(event.sessionID, 'PreToolUse', { tool_name: call.name, tool_input: call.input, ...(workdir ? { cwd: workdir } : {}) }, call.name)
      denial = results.find(result => result.deny)?.deny ?? null
      for (const { updated } of results) if (updated) event.input = mergeInput(event.input, updated, call.fields)
      const texts = results.flatMap(result => result.texts)
      if (texts.length) warnings.set(event.id, texts)
    } catch (error) { log('execute.before', error) }
    if (denial) throw new Error(denial)
  })
  await ctx.tool.hook('execute.after', guard('execute.after', async event => {
    const texts = warnings.get(event.id)
    if (!texts) return
    warnings.delete(event.id)
    // A failed call has no result to add to: the text goes with the next step.
    if (!event.result) { later.set(event.sessionID, [...later.get(event.sessionID) ?? [], ...texts]); return }
    const { content, output } = event.result
    const parts = Array.isArray(content) ? content : content !== undefined ? [{ type: 'text', text: content }]
      : output !== undefined ? [{ type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output) }] : []
    event.result = { ...event.result, content: [...parts, ...texts.map(text => ({ type: 'text', text }))] }
  }))

  await ctx.session.hook('experimental.idle', guard('idle', async event => {
    const { parent, directory } = await session(event.sessionID)
    if (parent) return
    const context = await ctx.session.context({ sessionID: event.sessionID })
    const sent = acked.get(event.sessionID) ?? new Set()
    acked.set(event.sessionID, sent)
    const program = (await readConfig()).throughline ?? 'throughline'
    for (const turn of finishedTurns(Array.isArray(context) ? context : context?.data ?? [])) {
      if (sent.has(turn.turnNumber)) continue
      const request = { schema: 'throughline.turn_ingest.v1', source: 'opencode', projectPath: directory, threadId: event.sessionID, turns: [turn] }
      const { code, stderr } = await run(program, ['turn-ingest', '--json'], { input: JSON.stringify(request), ms: INGEST_MS, env })
      let reason = null
      if (code !== 0) try { reason = JSON.parse(stderr.trim().split('\n').at(-1)).code } catch { /* not the CLI's error line */ }
      // A conflicting turn is already stored in another form: it is not sent again.
      if (code !== 0 && reason !== 'E_TURN_CONFLICT') { log('turn-ingest', { code: reason ?? `exit ${code}` }); return }
      sent.add(turn.turnNumber)
    }
  }))
}

export default {
  id: 'bellteam-hooks',
  setup: async ctx => { try { await setup(ctx) } catch (error) { log('setup', error) } },
}
