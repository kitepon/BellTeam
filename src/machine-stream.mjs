import { createHash } from 'node:crypto'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { TimelineIndex, cardWindow, pageLimit } from './timeline-index.mjs'
import { appendLines, backward, forward, head, parseRecord, withMachineStreamWriteLock } from './machine-stream-file.mjs'
import displayRules from './machine-display-rules.json' with { type: 'json' }
import { createRunner } from './diagrams/runner.mjs'
import fileIndexMachine from './machine-file-index.machine.json' with { type: 'json' }
import requestMachine from './machine-request.machine.json' with { type: 'json' }

// A machine seat's stream-json as the chat log (conversation/machine-stream.md, a471).
// Every line is stored unchanged; the view and the show/fold display are derived at read time.
const fail = code => Object.assign(new Error(code), { code })
const NO_REQUESTS = new Map()
const ROW_TEXT_MAX = 20000 // the whole text of a result for the try; the raw line stays available by seq
const cut = (value, max) => { const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''; return text.length > max ? [text.slice(0, max), true] : [text, false] }
// a471-auto-approval-noise: the one plain line a tool's input stands for (the command or the file, never the raw JSON) in a tool_use and an approval card.
const SUMMARY_KEYS = ['command', 'file_path', 'notebook_path', 'pattern', 'path', 'url', 'query', 'skill', 'description', 'prompt', 'plan']
export function toolSummary(input, max = 200) {
  if (!plain(input)) return cut(input ?? '', max)[0]
  const first = SUMMARY_KEYS.find(key => str(input[key]))
  if (!first) return cut(input, max)[0]
  // a search names where it looks: "pattern in path"
  const where = first === 'pattern' && str(input.path) ? ` in ${input.path}` : ''
  return cut(`${input[first].trim()}${where}`, max)[0]
}
// chat-live-tool-input: tool.input is the one display-safe line of the input the supplier actually gave the tool (never the title, a tool name, the output or the raw event); absent when it gave none.
const inputOf = value => { const line = value === undefined || value === null ? '' : toolSummary(value); return line && line !== '{}' && line !== '[]' ? { input: line } : {} }
// a t3-tool-details: optional tool.detail, supplier facts only (a verified file edit, a command's exit code); absent when the supplier gives none, the plain row stands.
const DETAIL_MAX = 20000
const limited = value => { const [t, truncated] = cut(value, DETAIL_MAX); return truncated ? { t, truncated } : { t } }
const editFile = (path, fields) => {
  const entry = { path: str(path) }
  if (!entry.path) return null
  for (const [key, value] of Object.entries(fields)) if (typeof value === 'string') { const { t, truncated } = limited(value); entry[key] = t; if (truncated) entry.truncated = true }
  return Object.keys(entry).length > 1 ? entry : null
}
const editDetail = files => { const list = files.filter(Boolean); return list.length ? { kind: 'edit', files: list } : null }
const claudeEdit = (name, input) => !plain(input) ? null
  : name === 'Edit' ? editDetail([editFile(input.file_path, { old_text: input.old_string, new_text: input.new_string })])
    : name === 'MultiEdit' && Array.isArray(input.edits) ? editDetail(input.edits.map(edit => editFile(input.file_path, { old_text: edit?.old_string, new_text: edit?.new_string })))
      : name === 'Write' ? editDetail([editFile(input.file_path, { new_text: input.content })]) : null
const codexEdit = changes => Array.isArray(changes) ? editDetail(changes.map(change => editFile(change?.path, { diff: change?.diff }))) : null
const acpEdit = content => editDetail(content.flatMap(value => value?.type === 'diff' ? [editFile(value.path, { old_text: value.oldText, new_text: value.newText })] : []))
const withDetail = (tool, detail) => detail ? { ...tool, detail } : tool
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const str = value => typeof value === 'string' && value.length > 0 ? value : null
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null

function questionsOf(input, codex = false) {
  const raw = Array.isArray(input?.questions) ? input.questions : []
  if (raw.length < 1 || raw.length > 4) return null
  const questions = raw.map(entry => {
    const options = Array.isArray(entry?.options) ? entry.options.map((option, i) => ({ index: i + 1, label: text(option?.label, 500), description: text(option?.description, 2000) })) : []
    const question = text(entry?.question, 2000)
    const allowOther = !codex || entry?.isOther === true
    const minOptions = codex && allowOther ? 0 : 1
    return question && options.length >= minOptions && options.length <= 12 && options.every(o => o.label)
      ? { header: text(entry?.header, 200), question, multiSelect: entry?.multiSelect === true, allowOther, options } : null
  })
  return questions.every(Boolean) ? questions : null
}

const resultText = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(block => block?.type === 'text' ? block.text : JSON.stringify(block)).join('\n') : JSON.stringify(content) ?? ''

// a471-auto-approval-noise: a request the seat answered itself is one folded line (the tool and its plain summary), not an approval card.
// The request table knows it while the record is in the window; a record read from the file carries it in `auto`.
const isCard = part => part.request_id && (part.view === 'approval' || part.view === 'question')
const autoPart = (requests, record, part) => {
  if (!isCard(part)) return part
  const request = requests.get(part.request_id)
  return (request ? request.status === 'auto' : Boolean(record.auto?.includes(part.request_id)))
    ? { type: part.type, subtype: part.subtype, view: 'control', title: `${part.tool?.name ?? 'tool'} allowed automatically`, text: part.tool?.summary ?? '' } : part
}

// project() of a stored record, once.
const parts = new WeakMap()
const partsOf = record => { if (!parts.has(record)) parts.set(record, project(record.line, record.harness, record)); return parts.get(record) }

// raw line -> list of entry parts. Unknown or unreadable input becomes the 'unknown' view, never nothing.
export function project(line, harness, record) {
  let value
  try { value = JSON.parse(line) } catch { return [{ type: 'not-json', subtype: null, view: 'unknown', title: 'not-json', text: line }] }
  if (!plain(value)) return [{ type: 'not-json', subtype: null, view: 'unknown', title: 'not-json', text: line }]
  if (harness === 'codex-machine') return [projectCodex(value, line, record)]
  if (ACP_HARNESSES.has(harness)) return projectAcp(value, line, record, harness)
  if (harness !== undefined && harness !== 'claude-machine') {
    const type = str(value.method) ?? str(value.type) ?? 'unknown'
    return [{ type, subtype: null, view: 'unknown', title: type, text: line, summary: '' }]
  }
  const { type } = value, subtype = str(value.subtype) ?? str(value.request?.subtype)
  const part = fields => ({ type: str(type) ?? 'unknown', subtype, ...fields })
  // summary: a short plain word for the one-line label, so the label never carries the raw JSON (it stays in text, opened, and by seq)
  const unknown = title => part({ view: 'unknown', title: title ?? str(type) ?? 'unknown', text: line, summary: str(value.state) ?? str(value.phase) ?? subtype ?? '' })
  const blocks = content => typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  switch (type) {
    case 'assistant': {
      const parts = blocks(value.message?.content).map(block => {
        if (block?.type === 'text') return part({ view: 'words', title: null, text: block.text ?? '', shown_elsewhere: true })
        if (block?.type === 'thinking') return part({ view: 'thinking', title: block.thinking?.trim() ? 'thinking' : 'thinking (no text)', text: block.thinking ?? '' })
        if (block?.type === 'tool_use') return part({ view: 'tool_use', title: block.name ?? 'tool', text: '', tool: withDetail({ id: str(block.id), name: str(block.name), summary: toolSummary(block.input), ...inputOf(block.input) }, claudeEdit(block.name, block.input)) })
        return unknown(str(block?.type) ?? 'assistant')
      })
      return parts.length ? parts : [unknown('assistant')]
    }
    case 'user': {
      const parts = blocks(value.message?.content).map(block => block?.type === 'tool_result'
        ? part({ view: 'tool_result', title: 'tool_result', text: resultText(block.content), tool: { id: str(block.tool_use_id), name: null, summary: '' }, is_error: block.is_error === true })
        : block?.type === 'text' ? part({ view: 'words', title: 'input', text: block.text ?? '', shown_elsewhere: true }) : unknown('user'))
      return parts.length ? parts : [unknown('user')]
    }
    case 'system':
      if (/^hook_/u.test(subtype ?? '')) return [part({ view: 'hook', title: subtype, text: str(value.hook_name) ?? '' })]
      if (subtype === 'init') return [part({ view: 'system', title: `start: ${value.model ?? '?'}, ${Array.isArray(value.tools) ? value.tools.length : '?'} tools`, text: '' })]
      return [part({ view: 'system', title: subtype ?? 'system', text: str(value.message) ?? str(value.error) ?? '', is_error: Boolean(value.error) || /error|auth/iu.test(subtype ?? '') })]
    case 'result': {
      const normal = (subtype ?? 'success') === 'success' && value.is_error !== true && !/^aborted/u.test(value.terminal_reason ?? '')
      return [part({ view: 'result', title: normal ? `done: ${Number.isFinite(value.duration_ms) ? `${(value.duration_ms / 1000).toFixed(1)}s` : ''}`.trim() : (subtype ?? 'result'),
        text: `turns=${value.num_turns ?? ''} cost=${value.total_cost_usd ?? ''}${value.terminal_reason ? ` ${value.terminal_reason}` : ''}`, is_error: !normal })]
    }
    case 'rate_limit_event': return [part({ view: 'rate_limit', title: `rate limit: ${value.rate_limit_info?.status ?? '?'}`, status: str(value.rate_limit_info?.status), text: JSON.stringify(value.rate_limit_info ?? {}), summary: '' })]
    case 'control_request': {
      const request = value.request
      if (request?.subtype !== 'can_use_tool' || !str(value.request_id)) return [part({ view: 'control', title: subtype ?? 'control_request', text: '' })]
      const questions = request.tool_name === 'AskUserQuestion' ? questionsOf(request.input) : null
      if (request.tool_name === 'AskUserQuestion' && !questions) return [unknown('AskUserQuestion')]
      return [part({ view: questions ? 'question' : 'approval', title: request.tool_name ?? 'tool', text: questions ? questions[0].question : '',
        tool: { id: null, name: str(request.tool_name), summary: toolSummary(request.input) }, request_id: value.request_id, questions, input: request.input ?? {},
        // seat-approvals.md: Claude Code's own reason for asking (a measured prompt: "Dangerous rm operation on working directory or its ancestor: …").
        decision_reason: str(request.decision_reason) })]
    }
    case 'control_cancel_request': case 'control_response': case 'stream_event':
      return [part({ view: 'control', title: str(type), text: '', request_id: str(value.request_id) ?? str(value.response?.request_id) })]
    default: return [unknown()]
  }
}

const CODEX_TOOLS = { commandExecution: 'Command', fileChange: 'File change', mcpToolCall: 'MCP' }

const nativeIdOf = value => Number.isSafeInteger(value) ? String(value) : str(value)
const scopedRequestId = (protocol, record, nativeId) =>
  protocol + '-' + createHash('sha256').update(JSON.stringify([record.session, record.launch_id, nativeId])).digest('hex')

const ACP_HARNESSES = new Set(['cursor-machine', 'grok-machine', 'antigravity-machine', 'opencode-machine'])
const ACP_TEXT = new Map([['agent_message_chunk', 'words'], ['agent_thought_chunk', 'thinking']])

// Record the projected text once, on a meaningful boundary. Restore rebuilds only the last unfinished run.
function advanceAcp(previous, record, stage = false) {
  const state = previous && previous.session === record.session && previous.launch === record.launch_id
    ? previous : { session: record.session, launch: record.launch_id, view: null, text: '', open: false }
  let event
  try { event = JSON.parse(record.line) } catch { return state }
  if (record.acp_live || event?.aiterm === 'session_opened') state.open = true
  if (!state.open) return state
  if (!stage && (record.acp_text || record.acp_tail)) {
    state.view = record.acp_tail?.view ?? null
    state.text = record.acp_tail?.text ?? ''
    return state
  }
  if (stage) record.acp_live = true
  if (stage && event?.aiterm === 'response_not_pending') record.acp_rejected = nativeIdOf(event.request_id)
  const update = event?.method === 'session/update' ? event.params?.update : null
  const view = ACP_TEXT.get(update?.sessionUpdate)
  const chunk = view && update.content?.type === 'text' ? str(update.content.text) : null
  const emit = (kind, text) => { if (stage) (record.acp_text ??= []).push({ view: kind, text }) }
  const boundary = event?.method === 'session/request_permission' || update?.sessionUpdate === 'tool_call'
    || update?.sessionUpdate === 'tool_call_update' || event?.aiterm === 'prompt_completed' || Boolean(update?._meta?.['opencode/retry'])
  if (state.text && (boundary || (chunk && view !== state.view))) {
    emit(state.view, state.text)
    state.text = ''
  }
  if (chunk) {
    state.view = view
    state.text += chunk
    while (state.text.length > ROW_TEXT_MAX) {
      // Keep surrogate pairs in the same bubble.
      const end = /^[\uDC00-\uDFFF]/u.test(state.text[ROW_TEXT_MAX]) ? ROW_TEXT_MAX - 1 : ROW_TEXT_MAX
      emit(view, state.text.slice(0, end))
      state.text = state.text.slice(end)
    }
  }
  if (stage && (record.acp_text || record.seq % CHECKPOINT_EVERY === 0) && state.text) record.acp_tail = { view: state.view, text: state.text }
  return state
}

function projectAcp(value, line, record, harness) {
  const { method, params, aiterm } = value
  const type = str(method) ?? str(aiterm) ?? 'unknown'
  const update = method === 'session/update' ? params?.update : null
  const subtype = str(update?.sessionUpdate)
  const part = (view, title, text = '', fields = {}) => ({ type, subtype, view, title, text, ...fields })
  const parts = (record?.acp_text ?? []).map(({ view, text }) =>
    part(view, view === 'thinking' ? 'thinking' : null, text, { shown_elsewhere: view === 'words' }))
  const nativeId = nativeIdOf(value.id)
  if (method === 'session/request_permission' && nativeId !== null && (record?.bound_pending ?? record?.codex_pending) === nativeId && record.acp_live) {
    const options = Array.isArray(params?.options) ? params.options : []
    const allow = options.filter(option => option?.kind === 'allow_once' && str(option.optionId))
    const deny = options.filter(option => option?.kind === 'reject_once' && str(option.optionId))
    if (allow.length === 1 && deny.length === 1 && new Set(options.map(option => option?.optionId)).size === options.length) {
      const tool = params?.toolCall, title = str(tool?.title) ?? 'Tool permission'
      parts.push(part('approval', title, '', {
        request_id: scopedRequestId('acp', record, nativeId), nativeId,
        permission: { allow: allow[0].optionId, deny: deny[0].optionId },
        tool: { name: title, id: str(tool?.toolCallId), summary: '' }
      }))
      return parts
    }
  }
  // OpenCode waits out a 429 by itself (_meta null = the retry started): each wait is one shown row with the provider's words and the next try.
  const retry = record?.acp_live ? update?._meta?.['opencode/retry'] : null
  if (retry) {
    const next = Date.parse(retry.nextRetryAt)
    const at = Number.isFinite(next) ? `次の再試行 ${new Date(next).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false })} (JST)` : ''
    parts.push(part('system', 'retry wait', [str(retry.error?.message), at].filter(Boolean).join('\n')))
  } else if (record?.acp_live && (subtype === 'tool_call' || (subtype === 'tool_call_update' && ['completed', 'failed'].includes(update?.status)))) {
    const name = str(update.title) ?? 'Tool'
    const content = Array.isArray(update.content) ? update.content : []
    const tool = withDetail({ name, id: str(update.toolCallId), summary: str(update.kind) ?? '', ...inputOf(update.rawInput) }, acpEdit(content))
    const output = content.flatMap(value => value?.type === 'content' && value.content?.type === 'text' ? [value.content.text] : []).join('\n')
    parts.push(part(subtype === 'tool_call' ? 'tool_use' : 'tool_result', name, output, { tool, is_error: update.status === 'failed' }))
  } else if (aiterm === 'prompt_completed') {
    // opencode-seat.md "Failures": one row per failed turn, and execution writes it for OpenCode.
    const failed = value.is_error === true || value.transport_error === true
    parts.push(part('result', str(value.stop_reason) ?? type, str(value.error?.message) ?? str(value.error) ?? '', { is_error: failed && harness !== 'opencode-machine' }))
  } else if (aiterm === 'session_open_failed') {
    parts.push(part('system', type, str(value.error?.message) ?? str(value.error) ?? '', { is_error: true }))
  } else if (!parts.length) {
    parts.push(part('unknown', type, line, { summary: '' }))
  }
  return parts
}

function projectCodex({ method, params, aiterm, id }, line, record) {
  const item = params?.item
  const type = str(method) ?? str(aiterm) ?? 'unknown'
  const part = (view, title, text = '', extra = {}) => ({
    type, subtype: str(item?.type), view, title, text, ...extra
  })
  const nativeId = nativeIdOf(id)
  if (nativeId !== null && (record?.bound_pending ?? record?.codex_pending) === nativeId) {
    const requestId = scopedRequestId('codex', record, nativeId)
    if (method === 'item/tool/requestUserInput') {
      const supplied = Array.isArray(params?.questions) ? params.questions : []
      const questionIds = supplied.map(q => str(q?.id))
      const questions = questionsOf({ questions: supplied }, true)
      if (questions && questionIds.every(Boolean) && new Set(questionIds).size === questionIds.length) {
        return part('question', 'Question', questions[0].question, {
          request_id: requestId, nativeId, questions, questionIds, tool: { name: 'Question', id: null, summary: '' }
        })
      }
    }
    const decisions = params?.availableDecisions
    const binary = decisions == null || (Array.isArray(decisions) && decisions.includes('accept') && decisions.includes('decline'))
    if (binary && (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval')) {
      const name = method === 'item/commandExecution/requestApproval' ? 'Command' : 'File change'
      return part('approval', name, '', {
        request_id: requestId, nativeId, tool: { name, id: str(params?.itemId), summary: toolSummary(params?.command ?? params?.reason ?? '') },
        decision_reason: str(params?.reason)
      })
    }
  }
  if (method === 'item/completed') {
    switch (item?.type) {
      case 'agentMessage':
      case 'plan':
        if (typeof item.text === 'string') return part('words', null, item.text, {
          shown_elsewhere: true, subtype: str(item.phase) ?? item.type
        })
        break
      case 'reasoning':
        return part('thinking', 'thinking', resultText(item.summary ?? []))
    }
  }
  if (method === 'item/started' || method === 'item/completed') {
    const itemType = str(item?.type)
    const name = Object.hasOwn(CODEX_TOOLS, itemType) ? CODEX_TOOLS[itemType] : null
    if (name) {
      const paths = Array.isArray(item.changes) ? item.changes.map(change => change?.path).join(', ') : ''
      const done = method === 'item/completed'
      const detail = !done ? null : itemType === 'fileChange' ? codexEdit(item.changes)
        : itemType === 'commandExecution' && Number.isSafeInteger(item.exitCode) ? { kind: 'command', exit_code: item.exitCode } : null
      const tool = withDetail({ name, id: str(item.id), summary: toolSummary(item.command ?? item.tool ?? paths), ...inputOf(item.command ?? (itemType === 'mcpToolCall' ? item.arguments : paths)) }, detail)
      return method === 'item/started'
        ? part('tool_use', name, '', { tool })
        : part('tool_result', name, resultText(item.aggregatedOutput ?? item.result ?? item.error ?? ''), {
          tool, is_error: item.status === 'failed'
        })
    }
  }
  // Codex 0.170 hook/completed (HookCompletedNotification): a hook's warning entries are the advisory the Owner must see once, in the original turn.
  // Other hook entries and the other hook notifications stay as before (unknown, omitted).
  if (method === 'hook/completed') {
    const warning = (Array.isArray(params?.run?.entries) ? params.run.entries : [])
      .filter(entry => entry?.kind === 'warning' && typeof entry.text === 'string' && entry.text.trim()).map(entry => entry.text).join('\n')
    if (warning) return part('system', 'hook warning', warning)
  }
  if (method === 'turn/started' || method === 'thread/status/changed') return part('system', type)
  if (method === 'turn/completed') {
    const status = str(params?.turn?.status)
    return part('result', status ?? type, str(params?.turn?.error?.message) ?? '', { is_error: status === 'failed' })
  }
  if (method === 'error' || aiterm === 'thread_open_failed' || aiterm === 'turn_start_failed') {
    return part('system', type, str(params?.error?.message) ?? type, { is_error: true })
  }
  return part('unknown', type, line, { summary: '' })
}

const ruleMatches = (r, part) => r.view === part.view && (r.empty === undefined || r.empty === !part.text.trim())
  && (r.is_error === undefined || r.is_error === (part.is_error === true)) && (r.title === undefined || r.title === part.title)
  && (r.status === undefined || r.status === part.status)

export function displayOf(part, rules = displayRules) {
  if (part.view === 'question' || part.view === 'approval') return 'show'
  const refined = rules.refine?.find(r => ruleMatches(r, part))
  // display is show or fold: anything but 'fold' shows.
  return (refined?.display ?? rules[part.view]) === 'fold' ? 'fold' : 'show'
}

// a481-hide-background-input: a part the table leaves out of the page (stored lines never change).
export const omittedOf = (part, rules = displayRules) => !(part.view === 'question' || part.view === 'approval')
  && Boolean(rules.omit?.some(r => ruleMatches(r, part))) && !rules.omit_except?.some(r => ruleMatches(r, part))

// heap-oom-n102-machine-stream-window: the file is the log; memory holds the newest WINDOW_RECORDS records of a Bot (twice that before a trim).
export const WINDOW_RECORDS = 2000
const CHECKPOINT_EVERY = 512 // one (seq, offset, at) per this many records of the file index
const LOOKBACK_MAX = 20000 // shortcut: a run of tool lines with no shown line or result this long is read as starting at its first record, when a window needs the run state before it
const seqOfId = id => Number(id.split('-')[1])
// A card's status as machine-request.machine.json says. The card is the store, so no runner outlives the call.
const openedStatus = auto => createRunner(requestMachine, { guards: { auto: () => auto, permission: () => false } }).value
function statusAfter(status, type, permission) {
  const runner = createRunner(requestMachine, { saved: { id: requestMachine.id, version: requestMachine.version, value: status, timers: [] }, guards: { auto: () => false, permission: () => permission } })
  runner.send({ type })
  return runner.value
}
const REQUEST_EVENTS = { answered: 'ANSWERED', auto: 'AUTO', listed: 'LISTED', rejected: 'REJECTED' }
// A stored line that can open or close a card (the index pass and a read from the end parse only these).
const closesCards = (top, line) => top.type === 'local' || line.includes('control_') || line.includes('"codex_pending"') || line.includes('"bound_pending"')
const newBot = () => ({ seq: 0, cursor: null, acp: null, requests: new Map(), sources: new Map(), floor: 0, initFloor: 0, history: null, rows: new TimelineIndex(), shown: new TimelineIndex(), quiet: new TimelineIndex(), shownQuiet: new TimelineIndex(), toolRun: false, folds: new Map(), chain: Promise.resolve() })

export class MachineStream {
  static supportsHarnessIdentity = true

  constructor({ root, bots, streamSend, getStreamSendBound, onRequest = () => {}, onRows = null, now = () => new Date().toISOString(), rules = displayRules, showThinking = () => true, window = WINDOW_RECORDS }) { // no setting wired (a test, a lone service) hides nothing; the body wires the Owner's setting
    this.directory = join(root, 'state/machine-stream')
    this.bots = bots; this.streamSend = streamSend; this.onRequest = onRequest; this.onRows = onRows; this.now = now; this.rules = rules; this.showThinking = showThinking; this.window = window
    this.getStreamSendBound = getStreamSendBound
    this.state = new Map() // botId -> { seq, cursor, requests, sources, floor, rows, shown, quiet, shownQuiet, folds, history, chain }
    this.busy = new Set()
    this.settledDuringSend = new Map()
    this.events = new EventEmitter()
  }

  path(botId) { return join(this.directory, `${botId}.jsonl`) }

  async initialize({ readOnly = false } = {}) {
    if (!readOnly) await mkdir(this.directory, { recursive: true, mode: 0o700 })
    for (const file of await readdir(this.directory)) {
      if (!file.endsWith('.jsonl')) continue
      const botId = file.slice(0, -6), path = join(this.directory, file)
      // Only the newest records are read (the file is never read whole); a torn last line is dropped by parseRecord.
      const { records, toolRun, floor, anchor } = await this.back(path, (await stat(path)).size, () => 1, this.window)
      // A trailing batch without its cursor was torn: cut it so the cursor and the events never disagree.
      while (records.length && records.at(-1).type === 'line' && records.at(-1).cursor_after === null) records.pop()
      const bot = this.bot(botId)
      bot.floor = bot.initFloor = floor; bot.seq = floor; bot.toolRun = toolRun
      if (ACP_HARNESSES.has(anchor?.harness)) bot.acp = advanceAcp(null, anchor)
      for (const record of records) this.apply(bot, botId, record)
    }
  }

  // The newest records of a file that end before byte `end`: the fewest that weigh at least `want` (weigh(record) = records, or rows) and are
  // started by a reset record (one that ends a tool run), so the tool run state after it is all a later row's fold needs. `floor` = the seq of
  // that record (the records of the result are the ones after it; 0 = the file start was reached, nothing is older).
  // `tail` (a page read from the end of the file, without the index): records newer than its cut give no row and are not counted.
  async back(path, end, weigh, want, tail = null) {
    const batches = []
    let total = 0
    for await (const lines of backward(path, end)) {
      batches.unshift(tail ? tail.older(lines) : lines.map(parseRecord).filter(Boolean)); total += batches[0].length
      const found = batches.flat()
      let after = 0
      for (let at = found.length - 1; at >= 0; at--) {
        if (after >= want && this.resets(found[at])) return { records: found.slice(at + 1), toolRun: this.toolRunAfter(found[at]), floor: found[at].seq, anchor: found[at] }
        after += weigh(found[at])
      }
      if (total > LOOKBACK_MAX && after >= want) return { records: found, toolRun: false, floor: found[0].seq - 1 }
    }
    return { records: batches.flat(), toolRun: false, floor: 0 }
  }

  // The rows a record gives the index a page reads (quiet = the one without thinking).
  rowsOf(record, quiet) { return record.type === 'line' ? partsOf(record).filter(part => !omittedOf(autoPart(NO_REQUESTS, record, part), this.rules) && !(quiet && part.view === 'thinking')).length : 0 }
  resets(record) { return record.type === 'line' && partsOf(record).some(part => { const own = autoPart(NO_REQUESTS, record, part); return own.view === 'result' || displayOf(own, this.rules) !== 'fold' }) }
  toolRunAfter(record) {
    const run = { requests: NO_REQUESTS, folds: new Map(), toolRun: false }
    partsOf(record).forEach((part, n) => this.openOrCloseToolRun(run, record, n, autoPart(NO_REQUESTS, record, part)))
    return run.toolRun
  }

  bot(botId) {
    if (!this.state.has(botId)) this.state.set(botId, newBot())
    return this.state.get(botId)
  }

  cursor(botId) { return structuredClone(this.state.get(botId)?.cursor ?? null) }

  // One record into memory: cursor, requests and the entries. Used at load and after every write.
  apply(bot, botId, record) {
    bot.seq = Math.max(bot.seq, record.seq)
    if (record.type === 'line' || record.type === 'cursor') {
      if (record.cursor_after !== null) bot.cursor = { session: record.session, launch_id: record.launch_id, cursor: record.cursor_after }
    }
    const changed = []
    if (record.type === 'line') {
      if (ACP_HARNESSES.has(record.harness)) bot.acp = advanceAcp(bot.acp, record)
      partsOf(record).forEach((part, n) => {
        this.track(bot, botId, record, n, part, changed)
        this.render(bot, botId, record, n, part, changed)
      })
    } else if (record.type === 'local') this.setRequest(bot, record.request_id, record.local, record.at, record, changed)
    return changed
  }

  // The requests a part opens or closes.
  track(bot, botId, record, n, part, changed) {
    if (part.request_id && part.view === 'control' && part.type === 'control_cancel_request') this.setRequest(bot, part.request_id, 'expired', record.at, null, changed)
    if (isCard(part) && !bot.requests.has(part.request_id)) {
      bot.requests.set(part.request_id, { id: part.request_id, botId, seq: record.seq, part: n, tool: part.tool.name, input: part.input, reason: part.decision_reason ?? null, questions: part.questions,
        ...(part.nativeId ? { binding: { session: record.session, launch: record.launch_id, nativeId: part.nativeId, questionIds: part.questionIds, permission: part.permission } } : {}),
        status: openedStatus(Boolean(record.auto?.includes(part.request_id))), answers: null, decision: null, at: record.at, answeredAt: null, expiredAt: null })
      bot.sources.set(part.request_id, record) // the line of an open request: its row is drawn again when the status changes
    }
  }

  // The entry of one part (tool run state, then the row).
  render(bot, botId, record, n, part, changed) {
    this.openOrCloseToolRun(bot, record, n, autoPart(bot.requests, record, part))
    changed.push(this.setRow(bot, botId, record, n, part))
  }

  setRequest(bot, id, status, at, record, changed) {
    const request = bot.requests.get(id)
    // a471-auto-approval-noise: 'auto' = the seat answered it itself (the supplier does not list it as waiting); 'listed' = the supplier lists it after all, so it waits for the Owner.
    if (status === 'unconfirmed' || status === 'observed') {
      if (request?.status === 'pending') request.awaitingObservation = status === 'unconfirmed'
      return
    }
    if (status === 'submitted') {
      if (request?.status === 'pending') request.submission = { answers: record.answers, decision: record.decision }
      return
    }
    if (!request) return
    // Every pair the machine does not list leaves the card as it is.
    const next = statusAfter(request.status, REQUEST_EVENTS[status] ?? 'EXPIRE', Boolean(request.binding?.permission))
    if (next === request.status) return
    bot.cardChanges = (bot.cardChanges ?? 0) + 1
    if (next === 'expired' && request.status === 'answered') Object.assign(request, { status: next, decision: null, answeredAt: null, expiredAt: at })
    else Object.assign(request, next === 'answered' ? { status: next, answers: record?.answers ?? null, decision: record?.decision ?? null, answeredAt: at } : next === 'expired' ? { status: next, expiredAt: at } : { status: next })
    const source = bot.sources.get(id)
    if (source && request.seq > bot.floor) changed.push(this.setRow(bot, request.botId, source, request.part, partsOf(source)[request.part]))
    if (request.status === 'answered' || request.status === 'expired') {
      delete request.submission
      delete request.awaitingObservation
      if (request.status === 'expired' || !request.binding?.permission) bot.sources.delete(id)
    }
  }

  row(bot, botId, record, n, original) {
    const part = autoPart(bot.requests, record, original)
    const request = part.request_id ? bot.requests.get(part.request_id) : null
    const shown = part.shown_elsewhere === true
    const display = displayOf(part, this.rules)
    const [body, truncated] = cut(part.text, ROW_TEXT_MAX)
    const sender = { id: botId, name: this.bots.get(botId)?.name ?? botId }
    const entry = { seq: record.seq, part: n, launch_id: record.launch_id, type: part.type, subtype: part.subtype, view: part.view, display,
      title: part.title, text: body, truncated, ...(display === 'fold' ? (bot.folds.get(`me-${record.seq}-${n}`) ?? { fold_group: this.rules.fold_group?.[part.view] ?? part.view }) : {}), ...(shown ? { shown_elsewhere: true } : {}), ...(part.view === 'words' && part.title !== 'input' && part.text.trim() ? { bubble: true } : {}), ...(part.tool ? { tool: part.tool } : {}),
      ...(request && (part.view === 'question' || part.view === 'approval') ? { request: { request_id: request.id, status: request.status,
        ...(request.questions ? { questions: request.questions } : {}), ...(request.answers ? { answers: request.answers } : {}), ...(request.decision ? { decision: request.decision } : {}) } } : {}) }
    // a479-interim-bubble: every words entry of the seat is a bubble from the moment it is stored; nothing is marked later.
    const line = part.summary !== undefined ? part.summary : body.split('\n')[0].slice(0, 120)
    return { id: `me-${record.seq}-${n}`, kind: 'machine_event', direction: 'incoming', at: record.at, sender,
      message: part.title ? `${part.title}${line ? `: ${line}` : ''}` : line, machine_event: entry }
  }

  // a471-tune-tools: a folded tool_use opens a tool run; every folded entry after it joins the run (fold_group tools, fold_count 0)
  // until a shown entry or the turn's result closes it. Only earlier entries decide, so a later entry never changes an earlier one.
  openOrCloseToolRun(bot, record, n, part) {
    const id = `me-${record.seq}-${n}`
    if (bot.folds.has(id)) return
    if (displayOf(part, this.rules) !== 'fold') { bot.toolRun = false; return }
    if (part.view === 'tool_use') bot.toolRun = true
    if (bot.toolRun) bot.folds.set(id, { fold_group: this.rules.fold_group?.tool_use ?? 'tool_use', fold_count: part.view === 'tool_use' ? 1 : 0 })
    if (part.view === 'result') bot.toolRun = false
  }

  setRow(bot, botId, record, n, part) {
    const item = this.row(bot, botId, record, n, part)
    // a481-hide-background-input: an omitted row is in no index. Tool runs and bubbles were decided from every line before this, so nothing else moves.
    if (omittedOf(autoPart(bot.requests, record, part), this.rules)) return item
    // a479-thinking-setting: quiet / shownQuiet are the same rows without thinking, read while the Owner's setting hides it.
    const thinking = item.machine_event.view === 'thinking'
    bot.rows.set(item.id, item)
    if (!thinking) bot.quiet.set(item.id, item)
    if (item.machine_event.display === 'show') { bot.shown.set(item.id, item); if (!thinking) bot.shownQuiet.set(item.id, item) } // the Bot list preview follows what the chat draws open
    return item
  }

  // room-v2: the rows the Bot's chat draws (not omitted, thinking only when it is shown: not here) go to the rooms the Bot is in.
  rowsChanged(bot, botId, changed) {
    if (!this.onRows) return
    const rows = changed.filter(item => item.machine_event.view !== 'thinking' && bot.rows.indexOfId(item.id) >= 0)
    if (rows.length) Promise.resolve().then(() => this.onRows(botId, rows)).catch(() => {})
  }

  notify(botIds) { this.events.emit('change', { all: false, topics: ['timeline'], botIds: [...new Set(botIds)], roomIds: [] }) }
  watch(listener) { this.events.on('change', listener); return () => this.events.off('change', listener) }

  async write(botId, records) {
    const path = this.path(botId)
    await withMachineStreamWriteLock(path, () => appendLines(path, records.map(r => JSON.stringify(r)).join('\n') + '\n'))
  }

  // Every write to one Bot's log goes through this chain: seq and the cursor stay in one order.
  chained(bot, work) {
    const run = bot.chain.then(work)
    bot.chain = run.catch(() => {})
    return run
  }

  // execution -> conversation. Serialised per Bot so the cursor chain never forks.
  ingest(envelope) {
    const { botId } = envelope ?? {}
    const check = typeof botId === 'string' && this.bots.has(botId) && typeof envelope.session === 'string' && typeof envelope.launch_id === 'string'
      && (envelope.cursor_from === null || typeof envelope.cursor_from === 'string') && typeof envelope.cursor_after === 'string'
      && Array.isArray(envelope.lines) && envelope.lines.length <= 1000 && envelope.lines.every(line => typeof line === 'string')
    if (!check) return Promise.reject(fail('MACHINE_STREAM_INVALID'))
    const bot = this.bot(botId)
    return this.chained(bot, () => this.ingestOne(bot, envelope))
  }

  async ingestOne(bot, { botId, session, launch_id, cursor_from, cursor_after, lines, state, harness, current_launch_id }) {
    const stored = bot.cursor
    const next = stored === null ? cursor_from === null
      : cursor_from === null ? stored.launch_id !== launch_id : cursor_from === stored.cursor && launch_id === stored.launch_id
    if (!next) return { status: 'resync', cursor: stored?.cursor ?? null }
    const at = this.now(), records = []
    let seq = bot.seq
    lines.forEach((line, i) => records.push({ seq: ++seq, type: 'line', at, session, launch_id, cursor_after: i === lines.length - 1 ? cursor_after : null, line, ...(harness === undefined ? {} : { harness }) }))
    if (!lines.length && stored?.cursor !== cursor_after) records.push({ seq: ++seq, type: 'cursor', at, session, launch_id, cursor_after })
    if (ACP_HARNESSES.has(harness)) {
      let staged = bot.acp ? { ...bot.acp } : null
      for (const record of records) if (record.type === 'line') staged = advanceAcp(staged, record, true)
    }
    // a471-auto-approval-noise: only a request the supplier lists as waiting reaches the Owner (push and card). A request line of this envelope that
    // state.pending does not list was answered by the seat itself (or the seat is gone): the line record carries `auto`, and it stays a folded line.
    // A later state that does list it (the state file can trail the stream line) turns it back into a waiting request (local `listed`).
    // No state in the envelope: it waits, as before.
    if ((harness === 'codex-machine' || ACP_HARNESSES.has(harness)) && current_launch_id === launch_id && typeof this.getStreamSendBound?.() === 'function') this.bindBoundRequests(records, state)
    const boundLocals = typeof current_launch_id === 'string' ? this.closeBoundRequests(bot, { session, launch_id, current_launch_id, state, harness }, records) : []
    if (harness !== undefined && harness !== 'claude-machine') state = undefined
    const waiting = state && Array.isArray(state.pending) ? new Set(state.pending.map(p => p?.request_id)) : null
    if (waiting && state.state !== 'exited') for (const record of records) if (record.type === 'line') {
      const ids = partsOf(record).filter(p => p.request_id && (p.view === 'question' || p.view === 'approval')).map(p => p.request_id).filter(id => !waiting.has(id))
      if (ids.length) record.auto = ids
    }
    const closing = []
    if (state && Array.isArray(state.pending)) {
      const pending = new Set(state.pending.map(p => p?.request_id))
      // Requests this envelope itself opens are checked after it is applied. One whose answer is in flight is left to answer(): the seat stops listing it once it took the answer.
      for (const request of bot.requests.values()) if (!request.binding && request.status === 'pending' && !this.busy.has(request.id) && (state.state === 'exited' || !pending.has(request.id))) closing.push(request.id)
    }
    const fresh = new Set(records.filter(record => record.type === 'line').flatMap(record => partsOf(record).map(p => p.request_id).filter(Boolean)))
    const locals = closing.filter(id => !fresh.has(id)).map(id => ({ seq: ++seq, type: 'local', at, local: 'expired', request_id: id }))
    locals.push(...boundLocals.map(local => ({ seq: ++seq, type: 'local', at, ...local })))
    if (records.length + locals.length) await this.write(botId, [...records, ...locals])
    const changed = [], cards = bot.cardChanges
    for (const record of [...records, ...locals]) changed.push(...this.apply(bot, botId, record))
    // A stored line with nothing to draw wakes no app (execution machine-stream.md): read before trim drops old entries.
    const index = this.thinkingShown() ? bot.rows : bot.quiet
    const drawn = changed.some(item => index.indexOfId(item.id) >= 0) || locals.length > 0 || bot.cardChanges !== cards
      || records.length > 0 && stored?.launch_id !== launch_id
    this.trim(bot)
    this.rowsChanged(bot, botId, changed)
    if (drawn) this.notify([botId])
    const relist = waiting ? [...bot.requests.keys()].filter(id => bot.requests.get(id).status === 'auto' && waiting.has(id)) : []
    if (state?.state !== 'exited') for (const id of fresh) if (bot.requests.get(id)?.status === 'pending') this.onRequest({ id, botId })
    if (relist.length) { await this.expire(bot, botId, relist, 'listed'); for (const id of relist) this.onRequest({ id, botId }) }
    // A request this envelope opened but state.pending no longer lists (the seat exited) is already over.
    const late = state?.state === 'exited' ? [...fresh].filter(id => bot.requests.get(id)?.status === 'pending') : []
    if (late.length) await this.expire(bot, botId, late)
    return { status: 'stored', cursor: cursor_after }
  }

  bindBoundRequests(records, state) {
    if (state?.state === 'exited' || !Array.isArray(state?.pending) || !state.pending.length) return
    const waiting = new Set(state.pending.map(p => p?.request_id))
    for (const record of records) {
      if (record.type !== 'line' || !/^[a-f0-9]{32}$/u.test(record.launch_id)) continue
      let event
      try { event = JSON.parse(record.line) } catch { continue }
      const id = nativeIdOf(event?.id)
      if (id !== null && waiting.has(id) && event.result === undefined && event.error === undefined) record.bound_pending = id
    }
  }

  closeBoundRequests(bot, { session, launch_id, current_launch_id, state, harness }, records) {
    const rejected = new Set(records.map(record => record.acp_rejected).filter(Boolean))
    const pending = Array.isArray(state?.pending) ? new Set(state.pending.map(p => p?.request_id)) : null
    const locals = []
    for (const request of bot.requests.values()) {
      const binding = request.binding
      if (!binding) continue
      const sameStream = binding.session === session && binding.launch === launch_id
      const refused = sameStream && binding.permission && rejected.has(binding.nativeId)
      if (refused && request.status === 'answered') {
        locals.push({ local: 'rejected', request_id: request.id })
        continue
      }
      if (request.status !== 'pending') continue
      const replaced = binding.session !== session || binding.launch !== current_launch_id
      const supportedStream = (harness === 'codex-machine' || ACP_HARNESSES.has(harness)) && sameStream
      const settled = supportedStream && (state?.state === 'exited' || (pending && !pending.has(binding.nativeId)))
      if (!replaced && !settled && !refused) {
        if (request.awaitingObservation && supportedStream && pending?.has(binding.nativeId)) {
          locals.push({ local: 'observed', request_id: request.id })
        }
        continue
      }
      if (this.busy.has(request.id)) {
        const accepted = !(replaced || refused) && this.settledDuringSend.get(request.id) !== false
        this.settledDuringSend.set(request.id, accepted)
        continue
      }
      locals.push(request.submission && !replaced && !refused
        ? { local: 'answered', request_id: request.id, ...request.submission }
        : { local: 'expired', request_id: request.id })
    }
    return locals
  }

  async expire(bot, botId, ids, local = 'expired') {
    const at = this.now(), locals = ids.map(id => ({ seq: bot.seq + 1 + ids.indexOf(id), type: 'local', at, local, request_id: id }))
    await this.write(botId, locals)
    const changed = locals.flatMap(record => this.apply(bot, botId, record))
    this.trim(bot)
    this.rowsChanged(bot, botId, changed)
    this.notify([botId])
  }

  // a479-thinking-setting: the Owner's switch; a wired setting that is missing or fails to read is hidden (the default).
  thinkingShown() { try { return this.showThinking() === true } catch { return false } }
  displayChanged() { this.notify([...this.state.keys()]) }
  timeline(target) { return target.roomId ? [] : this.timelineView(target).snapshot() }
  timelineView(target, { recent = false } = {}) {
    if (target.roomId) return new TimelineIndex()
    const bot = this.state.get(target.botId), quiet = !this.thinkingShown()
    return bot?.[recent ? (quiet ? 'shownQuiet' : 'shown') : (quiet ? 'quiet' : 'rows')] ?? new TimelineIndex()
  }

  // README.md "メンバーの書き出し": every row of the file up to the end taken here, oldest first, in one forward pass. It keeps one batch
  // (at most 1000 lines) and one tool run state, and changes nothing of the seat's state.
  async *exportRows(botId) {
    const bot = this.state.get(botId)
    if (!bot) return
    let index
    try { index = await this.history(bot, botId) } // cards below the window
    catch (error) { if (error.code === 'ENOENT') return; throw error }
    const end = index.offset, quiet = !this.thinkingShown()
    const run = { requests: bot.requests, folds: new Map(), toolRun: false }
    // A batch is whole once its cursor is read. A seq that does not rise is the resend of a batch a Body stop cut: it replaces the torn lines.
    let batch = []
    for await (const { line } of forward(this.path(botId), 0, end)) {
      const record = parseRecord(line)
      if (!record) continue
      while (batch.length && batch.at(-1).seq >= record.seq) batch.pop()
      if (record.type !== 'line' && record.type !== 'cursor') continue
      if (record.type === 'line') batch.push(record)
      if (record.cursor_after === null) continue
      for (const held of batch) {
        const rows = []
        partsOf(held).forEach((part, n) => {
          this.openOrCloseToolRun(run, held, n, autoPart(run.requests, held, part))
          if (!omittedOf(autoPart(run.requests, held, part), this.rules) && !(quiet && part.view === 'thinking')) rows.push(this.row(run, botId, held, n, part))
        })
        run.folds.clear()
        yield* rows
      }
      batch = []
    }
  }

  // Quote / forward of one drawn row (reply.md, forward.md): the same {sender, at, text} the saved rows give.
  async rowSource(botId, rowId) {
    const bot = this.state.get(botId)
    if (!bot) return null
    let item = bot.rows.indexOfId(rowId) >= 0 ? bot.rows.at(bot.rows.indexOfId(rowId)) : null
    if (!item && /^me-\d+-\d+$/u.test(rowId) && seqOfId(rowId) <= bot.floor) { // below the window: read it from the file
      this.build(bot, botId)
      const { scratch } = await this.older(bot, botId, { seq: seqOfId(rowId) }, 1)
      item = scratch.rows.indexOfId(rowId) >= 0 ? scratch.rows.at(scratch.rows.indexOfId(rowId)) : null
    }
    return item ? { sender: { id: botId, ...(this.bots.get(botId)?.name ? { name: this.bots.get(botId).name } : {}) }, at: item.at, text: item.machine_event.text } : null
  }

  // live-summary-input: the newest tool calls and words at or after `since`, from the window in memory (no file read), oldest first.
  recentRows(botId, since, limit) {
    const rows = this.state.get(botId)?.quiet.snapshot() ?? []
    return rows.filter(row => row.at >= since && ['tool_use', 'words'].includes(row.machine_event.view) && row.message)
      .slice(-limit).map(row => ({ at: row.at, text: row.message }))
  }

  // The stored raw line of one seq, read from the file.
  async line(botId, seq) {
    const bot = this.state.get(botId), wanted = Number(seq)
    if (!bot || !Number.isSafeInteger(wanted)) throw fail('MACHINE_EVENT_NOT_FOUND')
    const record = await this.indexed(bot, botId, { seq: wanted }) ? await this.recordByIndex(bot, botId, wanted) : await this.recordFromEnd(bot, botId, wanted)
    if (record?.seq === wanted && record.type === 'line') return { seq: record.seq, line: record.line }
    throw fail('MACHINE_EVENT_NOT_FOUND')
  }

  async recordByIndex(bot, botId, wanted) {
    const offset = await this.offsetOf(botId, bot.history, wanted)
    for await (const { line } of forward(this.path(botId), offset, bot.history.offset)) return parseRecord(line)
    return null
  }

  async recordFromEnd(bot, botId, wanted) {
    this.build(bot, botId)
    const path = this.path(botId)
    for await (const lines of backward(path, (await stat(path)).size)) {
      for (let at = lines.length - 1; at >= 0; at--) {
        const seq = head(lines[at])?.seq
        if (seq === undefined || seq > wanted) continue
        const record = parseRecord(lines[at])
        if (record) return record // the newest copy: the wanted one, or the file has none
      }
    }
    return null
  }

  // The machine rows of one page and how many stored records lie older than them ({rows, skipped} as cardWindow gives for a list held whole).
  // Memory holds the window; a request that reaches below it is read from the file (conversation/machine-stream.md, "Pages").
  async page(botId, { limit, before, after, hint }) {
    const bot = this.state.get(botId)
    if (!bot) return { rows: [], skipped: 0 }
    const kind = this.thinkingShown() ? 'rows' : 'quiet', size = Math.ceil(pageLimit(limit)), memory = bot[kind].snapshot()
    const slice = cardWindow(memory, { limit, before, after, hint }), floor = bot.floor // taken together: a trim during a read loses nothing
    if (!floor || after) return { rows: slice.rows, skipped: slice.skipped + floor }
    const machine = /^me-\d+-\d+$/u.test(before ?? '')
    // The cursor is older than the window: the page is read from the file, up to the cursor's own record.
    let cut = null
    if (machine && seqOfId(before) <= floor) cut = { seq: seqOfId(before) }
    else if (before && typeof hint === 'string' && hint && (!memory.length || hint < memory[0].at)) cut = { hint, floor }
    // A cursor means the Owner is scrolling back: the index is worth building (or extending) behind.
    if (before && (cut || !slice.skipped)) this.build(bot, botId)
    if (cut) return this.fromFile(bot, botId, cut, size, kind)
    if (slice.skipped > 0) return { rows: slice.rows, skipped: slice.skipped + floor }
    // The slice starts at the window's first row: more rows older than it are filled in.
    const older = await this.fromFile(bot, botId, { seq: floor }, size, kind)
    return { rows: [...older.rows, ...slice.rows], skipped: older.skipped }
  }

  async fromFile(bot, botId, cut, want, kind) {
    const { scratch, floor } = await this.older(bot, botId, cut, want, kind === 'quiet')
    return { rows: scratch[kind].snapshot(), skipped: floor }
  }

  // Rows of the records up to the cut ({seq}, or {hint, floor} for a time cursor), read from the file backwards until `want` rows are in hand.
  // No page waits for the file index: it is used only when it already covers the cut, else the read starts at the end of the file.
  async older(bot, botId, cut, want, quiet = false) {
    const path = this.path(botId)
    let end, seq = cut.seq, tail = null
    if (await this.indexed(bot, botId, cut)) {
      seq ??= Math.min(cut.floor, await this.lastSeqAtOrBefore(botId, bot.history, cut.hint))
      end = await this.offsetOf(botId, bot.history, seq + 1)
    } else {
      end = (await stat(path)).size
      tail = this.tail(cut)
    }
    // `want` rows must lie before the cut record: the cursor's own record does not count, or a page could hold the cursor and nothing older.
    const { records, toolRun, floor } = await this.back(path, end, record => record.seq < (seq ?? tail.first) ? this.rowsOf(record, quiet) : 0, want, tail)
    if (tail) this.cards(bot, botId, records, tail.closings)
    const scratch = { ...newBot(), requests: bot.requests, toolRun }
    for (const record of records) if (record.type === 'line') partsOf(record).forEach((part, n) => this.render(scratch, botId, record, n, part, []))
    return { scratch, floor }
  }

  // A read from the end of the file: `older` gives the records of one block up to the cut, `closings` what the newer ones do to cards
  // (the parsed fact only: a kept line would hold its whole 1 MB block). Read backwards, a record whose seq does not fall is the torn copy
  // of a batch that was sent again (as in exportRows) and is dropped.
  tail(cut) {
    let lowest = Infinity
    const tail = { closings: [], first: undefined, older: lines => {
      const found = []
      for (let at = lines.length - 1; at >= 0; at--) {
        const top = head(lines[at])
        if (!top || top.seq >= lowest) continue
        const newer = tail.first === undefined && (cut.seq === undefined ? top.at > cut.hint || top.seq > cut.floor : top.seq > cut.seq)
        if (newer && !closesCards(top, lines[at])) { lowest = top.seq; continue }
        const record = parseRecord(lines[at])
        if (!record) continue
        lowest = record.seq
        if (!newer) { tail.first ??= record.seq; found.push(record) }
        else if (record.type === 'local') tail.closings.push({ request_id: record.request_id, local: record.local, at: record.at, answers: record.answers, decision: record.decision })
        else for (const part of partsOf(record)) if (part.request_id && part.view === 'control' && part.type === 'control_cancel_request') tail.closings.push({ request_id: part.request_id, local: 'expired', at: record.at })
      }
      return found.reverse()
    } }
    return tail
  }

  // The cards of the records a read from the end gave, by the rules of the index: openings and closings in file order, what is left
  // pending below the window of the load is expired, and only a card memory does not hold is added.
  cards(bot, botId, records, closings) {
    const requests = new Map()
    for (const record of records) this.trackOlder(bot, botId, requests, record)
    const own = { requests, sources: new Map(), floor: 0 }
    for (const fact of closings.toReversed()) this.setRequest(own, fact.request_id, fact.local, fact.at, fact, [])
    this.adopt(bot, requests)
  }

  adopt(bot, requests) {
    // A card still pending below the window was closed by the seat leaving it: the live one is re-listed by state, the rest expire at once.
    for (const [id, request] of requests) {
      if (request.status === 'pending') Object.assign(request, { status: 'expired', expiredAt: null })
      delete request.input
      if (!bot.requests.has(id)) bot.requests.set(id, request)
    }
  }

  // Whether the index as it stands answers for this cut: built, of this file, and reaching past it. Growth behind it does not matter.
  async indexed(bot, botId, cut) {
    const index = bot.history
    if (index?.machine.value !== 'built') return false
    const { size, ino } = await stat(this.path(botId))
    return ino === index.ino && size >= index.offset && (cut.seq === undefined ? cut.hint < index.at : cut.seq <= index.seq)
  }

  // Build or extend the index behind a page. A failure is reported here (nobody waits for it); the next use resumes.
  build(bot, botId) {
    this.history(bot, botId).catch(error => process.stderr.write(`BellTeam machine stream: ${botId} file index failed (${error.code ?? error.message})\n`))
  }

  // The file index, built once per Bot and process and extended to the end of the file at each later use: a checkpoint every
  // CHECKPOINT_EVERY records (seq, offset, at), and the requests (cards) of the records older than the window at load.
  history(bot, botId) {
    const index = bot.history ??= { offset: 0, count: 0, checkpoints: [], prefix: bot.initFloor > 0 ? new Map() : null, work: Promise.resolve(), machine: createRunner(fileIndexMachine), seq: 0, at: '' }
    const run = index.work.then(() => this.extend(bot, botId, index))
    index.work = run.catch(() => {})
    return run.then(() => index)
  }

  async extend(bot, botId, index) {
    const path = this.path(botId), { size: end, ino } = await stat(path), started = Date.now()
    // The file was replaced or cut under us (history put back, retention): the offsets are those of another file, start again.
    if ((index.ino !== undefined && index.ino !== ino) || end < index.offset) {
      Object.assign(index, { offset: 0, count: 0, checkpoints: [], prefix: bot.initFloor > 0 ? new Map() : null, seq: 0, at: '' })
      index.machine.send({ type: 'REPLACED' })
    }
    index.ino = ino
    if (end <= index.offset) return
    index.machine.send({ type: 'BUILD' })
    try { await this.scan(bot, botId, index, path, end) }
    catch (error) { index.machine.send({ type: 'FAILED' }); throw error }
    index.machine.send({ type: 'DONE' })
    const took = Date.now() - started
    if (took > 1000) process.stderr.write(`BellTeam machine stream: ${botId} file index built in ${took} ms (${Math.round(end / 1e6)} MB)\n`)
  }

  // One pass from the offset reached to `end`.
  async scan(bot, botId, index, path, end) {
    for await (const { offset, line } of forward(path, index.offset, end)) {
      index.offset = offset + line.length + 1
      const found = head(line)
      if (!found) continue
      index.seq = found.seq; index.at = found.at
      if (index.count++ % CHECKPOINT_EVERY === 0) index.checkpoints.push({ seq: found.seq, offset, at: found.at })
      if (index.prefix && closesCards(found, line)) this.trackOlder(bot, botId, index.prefix, parseRecord(line))
    }
    if (index.prefix) this.adopt(bot, index.prefix)
    index.prefix = null
  }

  // The cards of a record older than the window (opened there, closed there or after): the request table for the rows read from the file.
  trackOlder(bot, botId, requests, record) {
    if (!record) return
    const own = { requests, sources: new Map(), floor: 0 }
    if (record.type === 'local') return this.setRequest(own, record.request_id, record.local, record.at, record, [])
    if (record.type !== 'line') return
    partsOf(record).forEach((part, n) => {
      if (record.seq <= bot.initFloor && !record.auto?.includes(part.request_id)) this.track(own, botId, record, n, part, [])
      else if (part.request_id && part.view === 'control' && part.type === 'control_cancel_request') this.setRequest(own, part.request_id, 'expired', record.at, null, [])
    })
  }

  // The byte offset of the first record with seq >= target (the end of the scanned file when there is none).
  async offsetOf(botId, index, target) {
    let from = 0
    for (const checkpoint of index.checkpoints) { if (checkpoint.seq >= target) break; from = checkpoint.offset }
    for await (const { offset, line } of forward(this.path(botId), from, index.offset)) if ((head(line)?.seq ?? 0) >= target) return offset
    return index.offset
  }

  // The seq of the last record stored at or before `at` (0 = none).
  async lastSeqAtOrBefore(botId, index, at) {
    let from = 0, seq = 0
    for (const checkpoint of index.checkpoints) { if (checkpoint.at > at) break; from = checkpoint.offset }
    for await (const { line } of forward(this.path(botId), from, index.offset)) {
      const found = head(line)
      if (!found) continue
      if (found.at > at) break
      seq = found.seq
    }
    return seq
  }

  // Records below bot.seq - window leave memory once twice the window is held (the file keeps them; floor says where memory starts).
  trim(bot) {
    if (bot.seq - bot.floor <= 2 * this.window) return
    const floor = bot.seq - this.window, keep = item => item.machine_event.seq > floor
    for (const rows of [bot.rows, bot.shown, bot.quiet, bot.shownQuiet]) rows.retain(keep)
    for (const id of bot.folds.keys()) if (seqOfId(id) <= floor) bot.folds.delete(id)
    for (const [id, request] of bot.requests) {
      if (request.seq > floor) continue
      if (request.status === 'auto') { bot.requests.delete(id); bot.sources.delete(id) } // its row is in no page
      else if (request.status !== 'pending') {
        delete request.input // a closed card keeps what its row shows
        bot.sources.delete(id)
      }
    }
    bot.floor = floor
  }

  // chat-retention.md: these records left the file; their rows leave memory too.
  forget(botId, seqs, roomIds = []) {
    const bot = this.state.get(botId)
    if (!bot) return Promise.resolve()
    return this.chained(bot, () => {
      for (const rows of [bot.rows, bot.shown, bot.quiet, bot.shownQuiet]) rows.retain(item => !seqs.has(item.machine_event.seq))
      for (const id of bot.folds.keys()) if (seqs.has(seqOfId(id))) bot.folds.delete(id)
      for (const [id, request] of bot.requests) if (seqs.has(request.seq) && request.status !== 'pending') { bot.requests.delete(id); bot.sources.delete(id) }
      this.events.emit('change', { all: false, topics: ['timeline'], botIds: [botId], roomIds })
    })
  }

  find(requestId) {
    for (const [botId, bot] of this.state) if (bot.requests.has(requestId)) return { botId, bot, request: bot.requests.get(requestId) }
    throw fail('SEAT_REQUEST_NOT_FOUND')
  }

  get(requestId) {
    const { binding, submission, awaitingObservation, ...request } = this.find(requestId).request
    return structuredClone(request)
  }

  // seat-approvals.md: a machine seat's open tool approvals across all 5 harnesses, oldest first. Read only.
  pendingApprovals(botId) {
    return [...this.state.get(botId)?.requests.values() ?? []].filter(request => request.status === 'pending' && !request.questions && request.tool !== 'AskUserQuestion')
      .sort((a, b) => a.seq - b.seq || a.part - b.part)
      .map(request => ({ id: request.id, tool: request.tool ?? null, command: toolSummary(request.input, 2000), reason: request.reason ?? null, ...(request.binding ? { bound: true } : {}) }))
  }

  // Owner -> conversation -> execution -> Aiterm. 'answered' only after Aiterm took the line.
  async answer(requestId, body = {}) {
    const { botId, bot, request } = this.find(requestId)
    if (request.status !== 'pending' || request.submission || this.busy.has(requestId)) throw fail('SEAT_REQUEST_CLOSED')
    if (request.awaitingObservation) throw fail('STREAM_SEND_OUTCOME_UNKNOWN')
    const line = request.questions ? answerLine(request, body) : decisionLine(request, body)
    this.busy.add(requestId)
    try {
      if (request.binding) return await this.answerBound(bot, request, line)
      let result
      try { result = await this.streamSend(botId, { lines: [line.line] }) }
      catch (error) {
        if (error?.code === 'STREAM_REQUEST_NOT_PENDING') { await this.chained(bot, () => this.expire(bot, botId, [requestId])); throw fail('REQUEST_NOT_PENDING') }
        throw error
      }
      if (result?.accepted === false) throw fail('SEAT_REQUEST_ANSWER_FAILED')
      await this.chained(bot, async () => {
        const record = { seq: bot.seq + 1, type: 'local', at: this.now(), local: 'answered', request_id: requestId, ...(line.answers ? { answers: line.answers } : { decision: line.decision }) }
        await this.write(botId, [record])
        const changed = this.apply(bot, botId, record)
        this.trim(bot)
        this.rowsChanged(bot, botId, changed)
        this.notify([botId])
      })
      return this.get(requestId)
    } finally { this.busy.delete(requestId) }
  }

  async answerBound(bot, request, answer) {
    const { id, botId, binding } = request
    try {
      const send = this.getStreamSendBound?.()
      if (typeof send !== 'function') throw fail('STREAM_LAUNCH_FENCE_UNAVAILABLE')
      const result = await send(botId, { lines: [answer.line], expected_launch_id: binding.launch })
      if (result?.schema !== 'aiterm.stream-send.v1' || result.session_id !== binding.session || result.launch_id !== binding.launch || result.accepted !== 1
          || !Array.isArray(result.items) || result.items.length !== 1 || result.items[0]?.type !== 'response' || result.items[0]?.request_id !== binding.nativeId) {
        throw fail('STREAM_SEND_OUTCOME_UNKNOWN')
      }
      await this.chained(bot, async () => {
        const settled = this.settledDuringSend.get(id)
        if (settled === false) return this.expire(bot, botId, [id])
        const record = { seq: bot.seq + 1, type: 'local', at: this.now(), local: settled ? 'answered' : 'submitted',
          request_id: id, answers: answer.answers, decision: answer.decision }
        await this.write(botId, [record])
        const changed = this.apply(bot, botId, record)
        this.trim(bot)
        this.rowsChanged(bot, botId, changed)
        this.notify([botId])
      })
      return this.get(id)
    } catch (error) {
      const stale = error?.code === 'STREAM_LAUNCH_MISMATCH' || error?.code === 'STREAM_REQUEST_NOT_PENDING'
      await this.chained(bot, async () => {
        if (stale || this.settledDuringSend.has(id)) await this.expire(bot, botId, [id])
        else if (error?.code === 'STREAM_SEND_OUTCOME_UNKNOWN') await this.expire(bot, botId, [id], 'unconfirmed')
      })
      if (stale) throw fail('REQUEST_NOT_PENDING')
      throw error
    } finally { this.settledDuringSend.delete(id) }
  }
}

function envelope(request, response) {
  return { type: 'control_response', response: { subtype: 'success', request_id: request.id, response } }
}

// The answer must fit the request: one entry per question, known indexes, several only for multiSelect, free text as Other.
function answerLine(request, { answers } = {}) {
  if (!Array.isArray(answers) || answers.length !== request.questions.length) throw fail('SEAT_REQUEST_ANSWER_INVALID')
  const checked = answers.map((answer, i) => {
    const q = request.questions[i]
    const indexes = Array.isArray(answer?.indexes) ? answer.indexes : []
    const other = answer?.other == null ? null : text(answer.other, 4000)
    if (answer?.other != null && (!other || !q.allowOther)) throw fail('SEAT_REQUEST_ANSWER_INVALID')
    const total = indexes.length + (other ? 1 : 0)
    if (!indexes.every(n => q.options.some(o => o.index === n)) || new Set(indexes).size !== indexes.length || total < 1 || (!q.multiSelect && total > 1)) throw fail('SEAT_REQUEST_ANSWER_INVALID')
    return { indexes, other }
  })
  const selections = checked.map((a, i) => [...a.indexes.map(n => request.questions[i].options.find(o => o.index === n).label), ...(a.other ? [a.other] : [])])
  if (request.binding) {
    const answers = Object.fromEntries(selections.map((answers, i) => [request.binding.questionIds[i], { answers }]))
    return { answers: checked, line: { type: 'response', request_id: request.binding.nativeId, result: { answers } } }
  }
  const map = Object.fromEntries(selections.map((labels, i) => [request.questions[i].question, labels.join(', ')]))
  return { answers: checked, line: envelope(request, { behavior: 'allow', updatedInput: { ...request.input, answers: map } }) }
}

function decisionLine(request, { decision, message } = {}) {
  if (!['allow', 'deny'].includes(decision)) throw fail('SEAT_REQUEST_ANSWER_INVALID')
  if (request.binding?.permission) {
    const outcome = { outcome: 'selected', optionId: request.binding.permission[decision] }
    return { decision, line: { type: 'response', request_id: request.binding.nativeId, result: { outcome } } }
  }
  if (request.binding) return { decision, line: { type: 'response', request_id: request.binding.nativeId, result: { decision: decision === 'allow' ? 'accept' : 'decline' } } }
  const denyMessage = typeof message === 'string' && message.trim() ? message.trim() : 'Denied by the Owner'
  return { decision, line: envelope(request, decision === 'allow' ? { behavior: 'allow', updatedInput: request.input } : { behavior: 'deny', message: denyMessage }) }
}
