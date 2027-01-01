import { fuzzyScore } from './fs-worker.mjs'
import { baseName, parentPath } from './path-input.mjs'
export const WORKSPACE_PANEL_JS = `
import { createRunner } from './runner.mjs'
import renderModeMachine from './machines/render-mode.mjs'
import rtcMachine from './machines/rtc.mjs'
import viewMachine from './machines/view.mjs'
import textRowMachine from './machines/text-row.mjs'
import searchMachine from './machines/search.mjs'
import touchMachine from './machines/touch.mjs'
import compositionMachine from './machines/composition.mjs'
import domPatchMachine from './machines/dom-patch.mjs'
${fuzzyScore.toString()}
${parentPath.toString()}
${baseName.toString()}
const boot = JSON.parse(document.body.dataset.boot || '{}')
const I18N = JSON.parse(document.body.dataset.i18n || '{}')
const t = (key, params) => (I18N[key] ?? key).replace(/\\{(\\w+)\\}/g, (m, name) => (params && name in params ? params[name] : m))
const state = {
  bots: [],
  botId: boot.initialBotId || '',
  roomId: boot.initialRoomId || '',
  atMembers: false, // room panel: the tree shows the member list (each member is a folder) instead of a directory
  currentDir: boot.initialPath || '',
  mode: 'editor',
  tabs: [], // { path, content, savedContent, etag, isBinary, imageDataUrl, mime }
  activeTabPath: '',
  dockCollapsed: false,
  pointerMouse: Boolean(globalThis.matchMedia?.('(pointer: fine)').matches), // kind of the last pointer used in the panel
  composingSession: null, // the session the composition on the key sink started in
  special: [], // open non-file tabs: 'browser' | 'diff'
  rail: boot.rail || '',
  dismissedSessions: new Set(), // browser sessions whose tab the user closed: do not surface them again
  lastSessions: [],
  freshCount: null, // non-dismissed scoped browser sessions at the last poll; null before the first one
  activeSpecial: '',
  sideBySide: window.innerWidth >= 900,
  diffData: null, // the changed-files list (counts only)
  diffFile: null, // hunks of selectedDiffFile
  selectedDiffFile: '',
  queryAbort: null, // the one quick-open / search request in flight
  jumpFiles: null, // { root, files } read once per quick open
  browserVisible: true, // what the live socket was last told
  browserWs: null,
  browserPing: null, // heartbeat interval of the current ws
  browserRetry: null, // pending reconnect timer
  browserSessionId: '',
  browserViewport: { width: 1280, height: 800 },
}

// What is on screen is the state of view.machine.json; the tabs, the remembered special tab and the active path stay data.
const panelView = createRunner(viewMachine)
const textRow = createRunner(textRowMachine) // the browser's text-send row
const search = createRunner(searchMachine) // the quick open / full-text search modal
const composition = createRunner(compositionMachine) // an IME composition on the key sink

const $ = id => document.getElementById(id)
function toast(msg) {
  const el = $('toast')
  el.textContent = msg
  el.style.display = 'block'
  clearTimeout(toast._t)
  toast._t = setTimeout(() => { el.style.display = 'none' }, 2800)
}

async function api(path, options = {}) {
  const headers = { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) }
  const res = await fetch(path, { ...options, headers })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.message || data.error || ('HTTP ' + res.status)), { status: res.status, data })
  return data
}

function escapeHtml(str) {
  return String(str).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

const KEYWORDS = new Set(['import','export','from','const','let','var','function','async','await','return','if','else','for','while','switch','case','break','continue','try','catch','finally','throw','new','class','extends','true','false','null','undefined','def','struct','enum','public','private','internal'])

function highlightCode(text) {
  const esc = escapeHtml(text)
  return esc.replace(/(\\/\\/.*$|#.*$)|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(\\d+(?:\\.\\d+)?)\\b|\\b([A-Za-z_][A-Za-z0-9_]*)\\b/gm, (m, com, str, num, ident) => {
    if (com) return '<span class="tok-com">' + com + '</span>'
    if (str) return '<span class="tok-str">' + str.replaceAll('\\n', '</span>\\n<span class="tok-str">') + '</span>' // every line is self-contained, so lines can be repainted alone
    if (num) return '<span class="tok-num">' + num + '</span>'
    if (ident && KEYWORDS.has(ident)) return '<span class="tok-kw">' + ident + '</span>'
    return m
  })
}

function setMode(mode) {
  state.mode = mode
  document.querySelectorAll('.pane').forEach(p => p.classList.toggle('active', p.id === 'pane-' + mode))
  if (mode === 'diff') void loadDiff()
  if (mode === 'preview') void refreshPreview()
  if (mode === 'browser') void refreshBrowserSessions()
}

setInterval(() => { if (state.mode === 'browser') void refreshBrowserSessions() }, 5000) // every panel, not only rooms: a session a Bot opens later must reach the list

// A Bot may already have a browser open: show it as a tab without making the Owner discover it via +.
function scopedBrowserSessions(all) {
  return state.roomId ? roomBrowserSessions(all, state.bots.map(b => b.id)) : all.filter(s => !s.ownerBotId || s.ownerBotId === state.botId)
}

// Focus moves to the Browser tab only on a 0 -> 1 transition of non-dismissed sessions (or ?tab=browser at load), never on 1 -> 2, navigation or a re-poll.
async function surfaceBrowserTab({ atLoad = false } = {}) {
  try {
    const data = await api('/api/browser/sessions')
    state.lastSessions = scopedBrowserSessions(data.sessions || []).map(s => s.sessionId)
    const fresh = state.lastSessions.filter(id => !state.dismissedSessions.has(id)).length
    const was = state.freshCount
    state.freshCount = fresh
    if (!fresh) return
    const first = was === null
    // At load a Bot that already has a live browser lands on it (so Bot A -> Bot B -> Bot A returns to A's browser) unless an explicit ?path was opened.
    const focus = was === 0 || (atLoad && !boot.initialPath && !state.activeSpecial) || (first && !state.tabs.length && !state.activeSpecial)
    const has = state.special.includes('browser')
    if (has && !focus) return
    if (!has) state.special.push('browser')
    if (focus) { state.activeSpecial = 'browser'; show('SHOW_BROWSER') }
    else showActive() // a new chip, same view
  } catch { /* browser module not mounted */ }
}

setInterval(() => void surfaceBrowserTab(), 5000)

function activeTab() {
  return state.tabs.find(t => t.path === state.activeTabPath) || null
}

function isHtmlTab(tab) { return /\\.(html?)$/i.test(tab.path) }
function isPdfTab(tab) { return /\\.pdf$/i.test(tab.path) }
function isPreviewable(tab) { return (!tab.isBinary && /\\.(html?|md|svg|csv|tsv)$/i.test(tab.path)) || isPdfTab(tab) }

// RFC 4180: quoted fields, "" is a quote, newlines inside quotes, CRLF or LF. No backslashes on purpose (this source lives in a template string).
function parseDelimited(text, delim) {
  const NL = String.fromCharCode(10), CR = String.fromCharCode(13)
  const rows = []
  let row = [], field = '', quoted = false, i = text.charCodeAt(0) === 0xFEFF ? 1 : 0
  for (; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++ } else quoted = false }
      else field += c
    } else if (c === '"' && field === '') quoted = true
    else if (c === delim) { row.push(field); field = '' }
    else if (c === NL || c === CR) {
      if (c === CR && text[i + 1] === NL) i++
      row.push(field); rows.push(row); row = []; field = ''
    } else field += c
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row) }
  return rows
}

const TABLE_MAX_ROWS = 2000, TABLE_MAX_COLS = 100

// Runs the first "step" jobs now and the rest in later tasks, so the first rows paint at once and everything still ends up in the DOM
// (find and copy work). A newer render of the same box drops the pending jobs.
function renderInSteps(box, jobs, step) {
  const token = box.btRender = {}
  let i = 0
  const run = () => {
    if (box.btRender !== token) return
    for (const end = Math.min(jobs.length, i + step); i < end; i++) jobs[i]()
    if (i < jobs.length) setTimeout(run)
  }
  run()
}

// With "later", rows past the first screenful are not in the returned HTML: they are pushed there as { step, rows }.
function renderTable(text, delim, later) {
  const all = parseDelimited(text, delim)
  if (!all.length) return '<div class="table-note">' + t('table.empty') + '</div>'
  const rows = all.slice(0, TABLE_MAX_ROWS)
  const cols = Math.min(TABLE_MAX_COLS, Math.max(...rows.map(r => r.length)))
  const cell = (tag, v) => '<' + tag + '>' + escapeHtml(v ?? '') + '</' + tag + '>'
  const line = (r, tag) => '<tr>' + Array.from({ length: cols }, (_, k) => cell(tag, r[k])).join('') + '</tr>'
  // Column widths (in monospace characters, wide ones count double, the CSS cap is about 50) are known up front, so the table can use
  // fixed layout and appending rows never re-measures the rows already there.
  const widths = Array(cols).fill(1)
  for (const r of rows) for (let k = 0; k < cols; k++) {
    const v = r[k] || ''
    if (widths[k] < 50 && v.length * 2 > widths[k]) {
      let w = 0
      for (let i = 0; i < v.length && w < 50; i++) w += v.charCodeAt(i) > 0x2E7F ? 2 : 1
      if (w > widths[k]) widths[k] = w
    }
  }
  const head = '<tr>' + Array.from({ length: cols }, (_, k) => '<th style="width:' + widths[k] + 'ch">' + escapeHtml(rows[0][k] ?? '') + '</th>').join('') + '</tr>'
  const total = 'calc(' + widths.reduce((a, b) => a + b, 0) + 'ch + ' + cols * 25 + 'px)'
  const cut = []
  if (all.length > rows.length) cut.push(t('table.cutRows', { rows: rows.length, total: all.length }))
  if (Math.max(...rows.map(r => r.length)) > cols) cut.push(t('table.cutCols', { cols }))
  let body = rows.slice(1)
  if (later) {
    later.step = Math.max(1, Math.floor(4000 / cols)) // about 4,000 cells per task
    later.rows = body.slice(later.step).map(r => () => line(r, 'td'))
    body = body.slice(0, later.step)
  }
  return (cut.length ? '<div class="table-note">' + t('table.note', { cuts: cut.join(' / ') }) + '</div>' : '') +
    '<div class="table-wrap"><table class="data-table" style="table-layout:fixed;width:' + total + '"><thead>' + head + '</thead><tbody>' + body.map(r => line(r, 'td')).join('') + '</tbody></table></div>'
}

// An <img> never runs script, so an untrusted SVG is shown through a data URL, never inlined into the panel DOM.
function svgDataUrl(text) {
  let bin = ''
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b)
  return 'data:image/svg+xml;base64,' + btoa(bin)
}

// One strip, one active thing: a file, or the Live Browser / Git Diff tab, or nothing (empty state).
// Home hides the active tab without closing anything.
function curSpecial() { return panelView.value === 'browser' || panelView.value === 'diff' ? panelView.value : '' }
function curTab() { return panelView.value === 'file' ? activeTab() : null }

function show(event) {
  panelView.send({ type: event })
  showActive()
}

// After a close: Home stays; otherwise the remembered special tab, else the active file, else nothing.
function showRemaining() {
  if (panelView.value !== 'home') panelView.send({ type: state.activeSpecial ? 'SHOW_' + state.activeSpecial.toUpperCase() : activeTab() ? 'SHOW_FILE' : 'SHOW_EMPTY' })
  showActive()
}

function showActive() {
  const tab = curTab()
  if (curSpecial()) setMode(curSpecial())
  else if (tab) {
    if (!tab.view) tab.view = isPreviewable(tab) ? 'preview' : 'code' // html/htm and md open rendered; a line jump or the pill switches to code
    if (tab.view === 'preview' && isPreviewable(tab)) setMode('preview')
    else { setMode('editor'); renderEditor() }
  } else {
    setMode('empty')
    $('sidebar').classList.add('hidden') // welcome screen first; the tree opens from a card or the toggle
  }
  document.querySelector('.app').classList.toggle('is-empty', !curSpecial() && !tab)
  $('homeBtn').classList.toggle('active', !curSpecial() && !tab)
  // Narrow or rail: the tree is a drawer over the content, so any opened/activated tab (file, browser, diff) closes it; ≡ reopens.
  if ((curSpecial() || tab) && (state.rail || window.innerWidth <= 820)) $('sidebar').classList.add('hidden')
  renderTabs()
  syncPills()
  syncInstructBar()
  renderDock()
  syncKeys()
  syncVisibility() // before syncRtc: a hidden peer is closed by the server, without webrtc_close
  syncRtc() // WebRTC only while the Browser tab is on screen
  if (curSpecial() === 'browser') reportViewport() // the pane just became visible
}

function syncPills() {
  const tab = curTab()
  const show = !curSpecial() && tab && isPreviewable(tab) && !isPdfTab(tab) // a PDF has no text to edit
  document.querySelectorAll('[data-htmlpill]').forEach(p => {
    p.style.display = show ? '' : 'none'
    p.querySelectorAll('button').forEach(b => b.classList.toggle('active', show && b.dataset.view === (tab.view || 'code')))
  })
}

function syncInstructBar() {
  const tab = activeTab()
  const dirty = tab && !tab.isBinary && tab.content !== tab.savedContent
  $('instructBar').style.display = (dirty || getSelectedLines()) ? 'flex' : 'none'
}

function addSpecial(kind) {
  if (!state.special.includes(kind)) state.special.push(kind)
  state.activeSpecial = kind
  show('SHOW_' + kind.toUpperCase())
}

function closeFileTab(path) {
  state.tabs = state.tabs.filter(t => t.path !== path)
  if (state.activeTabPath === path) state.activeTabPath = state.tabs.at(-1)?.path || ''
  showRemaining()
}

function closeSpecial(kind) {
  if (kind === 'browser') state.lastSessions.forEach(id => state.dismissedSessions.add(id))
  state.special = state.special.filter(k => k !== kind)
  if (state.activeSpecial === kind) state.activeSpecial = state.special.at(-1) || ''
  showRemaining()
}

function renderTabs() {
  const box = $('openTabs')
  box.innerHTML = ''
  const chip = (icon, label, active, onPick, onClose) => {
    const el = document.createElement('div')
    el.className = 'tab-chip' + (active ? ' active' : '')
    const ic = document.createElement('span')
    ic.className = 'ic'
    ic.textContent = icon
    const t = document.createElement('span')
    t.className = 't'
    t.textContent = label
    el.title = label
    const x = document.createElement('span')
    x.className = 'x'
    x.textContent = '×'
    x.onclick = e => { e.stopPropagation(); onClose() }
    el.append(ic, t, x)
    el.onclick = onPick
    box.appendChild(el)
  }
  for (const tab of state.tabs) {
    const dirty = !tab.isBinary && tab.content !== tab.savedContent
    const name = baseName(tab.path)
    chip(isHtmlTab(tab) ? '📰' : '📄', (dirty ? '● ' : '') + name, panelView.value === 'file' && tab.path === state.activeTabPath,
      () => { state.activeSpecial = ''; state.activeTabPath = tab.path; show('SHOW_FILE') }, () => closeFileTab(tab.path))
  }
  const SPECIAL = { browser: t('special.browser'), diff: t('special.diff') }
  for (const kind of state.special)
    chip(kind === 'browser' ? '🌐' : '±', SPECIAL[kind], curSpecial() === kind, () => addSpecial(kind), () => closeSpecial(kind))
  box.querySelector('.tab-chip.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
}

// One div per line; only the lines that differ are replaced. The gutter and the height (a forced layout) follow the line count.
function updateEditorHighlight({ resized = false } = {}) {
  const input = $('codeInput'), pre = $('codeHighlight')
  const next = highlightCode(input.value).split('\\n')
  const prev = pre.btLines || []
  const max = Math.min(prev.length, next.length)
  let head = 0, tail = 0
  while (head < max && prev[head] === next[head]) head++
  while (tail < max - head && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]) tail++
  const html = next.slice(head, next.length - tail).map(l => '<div>' + l + '\\n</div>').join('')
  // A change that recolours a long stretch (an opened quote) is cheaper as one rebuild than as thousands of node edits.
  if ((!head && !tail) || next.length - head - tail > 500) pre.innerHTML = next.map(l => '<div>' + l + '\\n</div>').join('')
  else {
    for (let i = prev.length - tail - 1; i >= head; i--) pre.children[i].remove()
    if (pre.children[head]) pre.children[head].insertAdjacentHTML('beforebegin', html)
    else pre.insertAdjacentHTML('beforeend', html)
  }
  pre.btLines = next
  if (next.length === prev.length && !resized) return
  $('lineGutter').textContent = Array.from({ length: next.length }, (_, i) => i + 1).join('\\n')
  input.style.height = Math.max(input.scrollHeight, $('codeStage').clientHeight) + 'px'
}

function renderEditor() {
  $('conflictBanner').classList.add('hidden')
  const tab = activeTab()
  if (!tab) {
    $('activeFilePath').textContent = t('editor.noFile')
    $('codeInput').value = ''
    $('editorWrap').style.display = 'flex'
    $('imagePreviewBox').style.display = 'none'
    updateEditorHighlight({ resized: true })
    return
  }
  $('activeFilePath').textContent = tab.path
  if (tab.isBinary) {
    $('editorWrap').style.display = 'none'
    const box = $('imagePreviewBox')
    box.style.display = 'flex'
    box.innerHTML = tab.imageDataUrl
      ? '<img src="' + tab.imageDataUrl + '" style="max-width:100%;max-height:100%;object-fit:contain;" />'
      : '<div style="color:var(--muted);">' + t('editor.binary', { size: tab.size }) + '</div>'
    return
  }
  $('editorWrap').style.display = 'flex'
  $('imagePreviewBox').style.display = 'none'
  $('codeInput').value = tab.content
  updateEditorHighlight({ resized: true })
}

async function openFile(path, jumpLine = null) {
  // shortcut: a tab is keyed by path only; the same absolute path on two members' remote hosts would share one tab. Upgrade to botId+path if that happens.
  let tab = state.tabs.find(t => t.path === path)
  if (!tab) {
    const data = await api('/api/workspace/content?botId=' + encodeURIComponent(state.botId) + '&path=' + encodeURIComponent(path))
    tab = {
      botId: state.botId,
      path: data.path,
      content: data.content ?? '',
      savedContent: data.content ?? '',
      etag: data.etag,
      isBinary: data.isBinary,
      imageDataUrl: data.imageDataUrl || null,
      mime: data.mime,
      size: data.size,
    }
    state.tabs.push(tab)
  }
  state.activeTabPath = tab.path
  state.activeSpecial = ''
  if (jumpLine) tab.view = 'code'
  show('SHOW_FILE')
  if (jumpLine && !tab.isBinary) {
    const lines = tab.content.split('\\n')
    let offset = 0
    for (let i = 0; i < Math.min(jumpLine - 1, lines.length); i++) offset += lines[i].length + 1
    $('codeInput').focus()
    $('codeInput').setSelectionRange(offset, offset + (lines[jumpLine - 1]?.length || 0))
    $('codeStage').scrollTop = Math.max(0, (jumpLine - 4) * 20)
  }
}

async function saveActiveFile(force = false) {
  const tab = activeTab()
  if (!tab || tab.isBinary) return
  try {
    const res = await api('/api/workspace/content', {
      method: 'PUT',
      body: JSON.stringify({ botId: tab.botId, path: tab.path, content: tab.content, expectedEtag: tab.etag, force }),
    })
    tab.etag = res.etag
    tab.savedContent = tab.content
    $('conflictBanner').classList.add('hidden')
    renderTabs()
    syncInstructBar()
    toast(t('toast.saved'))
    void refreshChanges()
  } catch (err) {
    if (err.status === 409) {
      $('conflictBanner').classList.remove('hidden')
      toast(t('toast.conflict'))
      return
    }
    toast(t('toast.saveFailed', { message: err.message }))
  }
}

const MEMBERS = '@members'

function renderMemberTree() {
  state.atMembers = true
  void refreshChanges()
  $('upDirBtn').style.visibility = 'hidden'
  $('curDirName').textContent = t('tree.members')
  $('curDirName').title = ''
  const tree = $('fileTree')
  tree.innerHTML = ''
  for (const b of state.bots) {
    const row = document.createElement('div')
    row.className = 'tree-row'
    row.textContent = '📁 ' + b.name + (b.position ? ' (' + b.position + ')' : '')
    row.onclick = () => { state.botId = b.id; void loadTree('') }
    tree.appendChild(row)
  }
}

// Mirrors http-api ABOVE_BOT_LIST: the explorer cannot go above /srv/bellteam/bots, so the up button is hidden when the parent would be one of these.
const ABOVE_BOT_LIST = ['/', '/srv', '/srv/bellteam']

async function loadTree(dirPath) {
  if (dirPath === MEMBERS) return renderMemberTree()
  state.atMembers = false
  const q = '/api/workspace/tree?botId=' + encodeURIComponent(state.botId) + (dirPath ? '&path=' + encodeURIComponent(dirPath) : '')
  const data = await api(q)
  state.currentDir = data.path
  state.botRoot = data.quickRoots?.[0]?.path || ''
  const parentDir = parentPath(data.path)
  const atMemberRoot = state.roomId && data.path.replace(/\\/+$/, '') === state.botRoot.replace(/\\/+$/, '') // in a room, up from a member's root returns to the member list
  $('upDirBtn').style.visibility = !atMemberRoot && (ABOVE_BOT_LIST.includes(parentDir) || parentDir === data.path) ? 'hidden' : ''
  $('curDirName').textContent = data.label || baseName(data.path)
  $('curDirName').title = data.path
  const rootsBox = $('quickRoots')
  rootsBox.innerHTML = ''
  for (const r of (data.quickRoots || [])) {
    const btn = document.createElement('button')
    btn.textContent = r.label
    btn.onclick = () => void loadTree(r.path)
    rootsBox.appendChild(btn)
  }
  void refreshChanges()
  const tree = $('fileTree')
  tree.innerHTML = ''
  for (const item of data.items) {
    const row = document.createElement('div')
    row.className = 'tree-row' + (item.path === state.activeTabPath ? ' active' : '')
    row.textContent = (item.type === 'dir' ? '📁 ' : '📄 ') + (item.label || item.name)
    if (item.label) row.title = item.name
    row.onclick = () => item.type === 'dir' ? void loadTree(item.path) : void openFile(item.path)
    tree.appendChild(row)
  }
}

function getSelectedLines() {
  const tab = activeTab()
  if (!tab || tab.isBinary) return null
  const el = $('codeInput')
  const start = el.selectionStart ?? 0, end = el.selectionEnd ?? 0
  if (start === end) return null
  const startLine = tab.content.slice(0, start).split('\\n').length
  const endLine = tab.content.slice(0, end).split('\\n').length
  const allLines = tab.content.split('\\n')
  return { path: tab.path, startLine, endLine, snippet: allLines.slice(startLine - 1, endLine).join('\\n') }
}

function renderMarkdownAndMermaid(md) {
  const blocks = []
  let text = escapeHtml(md)
  text = text.replace(/\`\`\`mermaid\\n([\\s\\S]*?)\`\`\`/g, (_, graph) => {
    const lines = graph.trim().split('\\n').filter(l => !l.startsWith('flowchart') && !l.startsWith('graph'))
    const cards = lines.map(l => '<div style="padding:4px 8px;margin:4px 0;background:var(--panel);border-left:3px solid var(--accent);font-family:var(--font-mono);font-size:12px;">' + l.trim() + '</div>').join('')
    blocks.push('<div style="border:1px solid var(--border);border-radius:8px;padding:12px;margin:12px 0;background:var(--inset);"><div style="color:var(--accent);font-weight:600;margin-bottom:6px;">Mermaid Diagram</div>' + cards + '</div>')
    return '@@BLOCK_' + (blocks.length - 1) + '@@'
  })
  text = text.replace(/\`\`\`([a-zA-Z0-9_-]*)\\n([\\s\\S]*?)\`\`\`/g, (_, _lang, code) => {
    blocks.push('<pre style="background:var(--panel);padding:12px;border-radius:8px;overflow-x:auto;font-family:var(--font-mono);">' + code + '</pre>')
    return '@@BLOCK_' + (blocks.length - 1) + '@@'
  })
  text = text.replace(/^### (.*)$/gm, '<h3>$1</h3>').replace(/^## (.*)$/gm, '<h2>$1</h2>').replace(/^# (.*)$/gm, '<h1>$1</h1>')
  text = text.replace(/\\*\\*(.+?)\\*\\*/g, '<strong>$1</strong>').replace(/\`([^\`]+)\`/g, '<code style="background:var(--panel);padding:1px 5px;border-radius:4px;">$1</code>')
  text = text.replace(/\\n\\n+/g, '</p><p>')
  let html = '<p>' + text + '</p>'
  blocks.forEach((b, idx) => { html = html.replace('@@BLOCK_' + idx + '@@', b) })
  return html
}

function showPreviewKind(kind) {
  const ids = { html: 'htmlSandboxFrame', md: 'markdownPreviewBox', svg: 'svgPreviewBox', table: 'tablePreviewBox', pdf: 'pdfFrame' }
  for (const [k, id] of Object.entries(ids)) $(id).style.display = k === kind ? (k === 'html' || k === 'pdf' ? 'block' : 'flex') : 'none'
  if (kind === 'md') $('markdownPreviewBox').style.display = 'block'
}

async function refreshPreview() {
  const tab = activeTab()
  if (!tab) return
  $('previewTargetLabel').textContent = tab.path
  const lower = tab.path.toLowerCase()
  if (lower.endsWith('.md')) {
    showPreviewKind('md')
    $('markdownPreviewBox').innerHTML = renderMarkdownAndMermaid(tab.content)
    return
  }
  if (lower.endsWith('.svg')) {
    showPreviewKind('svg')
    const box = $('svgPreviewBox')
    box.innerHTML = ''
    const img = document.createElement('img')
    img.alt = tab.path
    img.src = svgDataUrl(tab.content)
    box.appendChild(img)
    return
  }
  if (lower.endsWith('.csv') || lower.endsWith('.tsv')) {
    showPreviewKind('table')
    const box = $('tablePreviewBox'), later = {}
    box.innerHTML = renderTable(tab.content, lower.endsWith('.tsv') ? String.fromCharCode(9) : ',', later)
    const body = box.querySelector('tbody')
    renderInSteps(box, (later.rows || []).map(row => () => body.insertAdjacentHTML('beforeend', row())), later.step || 1)
    return
  }
  if (isPdfTab(tab)) {
    showPreviewKind('pdf')
    $('pdfFrame').src = '/api/workspace/raw?botId=' + encodeURIComponent(tab.botId) + '&path=' + encodeURIComponent(tab.path)
    return
  }
  showPreviewKind('html')
  const frame = $('htmlSandboxFrame')
  try {
    const res = await api('/api/workspace/preview-token', {
      method: 'POST',
      body: JSON.stringify({ botId: tab.botId, entryPath: tab.path }),
    })
    frame.src = res.previewUrl
  } catch (err) {
    toast(t('toast.previewFailed', { message: err.message }))
  }
}

const STATUS_LETTER = { modified: 'M', added: 'A', deleted: 'D', untracked: '?' }

function countBadges(f) {
  if (f.added == null) return ''
  return '<span class="cnt-add">+' + f.added + '</span> <span class="cnt-del">-' + f.deleted + '</span>'
}

function diffUrl(file) {
  return '/api/workspace/diff?botId=' + encodeURIComponent(state.botId) + '&path=' + encodeURIComponent(state.currentDir) + (file ? '&file=' + encodeURIComponent(file) : '')
}

// Hunks come one file at a time; a late answer for a file or list no longer shown is dropped.
async function showDiffFile(relPath, pending) {
  state.selectedDiffFile = relPath
  state.diffFile = null
  renderDiff()
  if (!relPath) return
  const list = state.diffData
  try {
    const data = await (pending || api(diffUrl(relPath)))
    if (state.selectedDiffFile !== relPath || state.diffData !== list) return
    state.diffFile = data.files[0] || null
    renderDiff()
  } catch (err) { if (state.selectedDiffFile === relPath) toast(t('err.openFailed', { message: err.message })) }
}

// The changed-files dock reads the same /diff response as the Diff tab: one fetch feeds both.
async function refreshChanges() {
  if (state.atMembers) { state.diffData = null; renderDock(); return null }
  try { state.diffData = await api(diffUrl()) }
  catch { state.diffData = null }
  renderDock()
  return state.diffData
}

function renderDock() {
  const dock = $('changeDock'), files = state.diffData?.isGitRepo ? state.diffData.files : []
  const show = files.length > 0 && !curSpecial() && !curTab() // the Welcome only: any file or special view hides it
  dock.style.display = show ? 'flex' : 'none'
  if (!show) return
  dock.classList.toggle('collapsed', state.dockCollapsed)
  $('dockTitle').textContent = t('dock.title', { n: files.length })
  $('dockCaret').textContent = state.dockCollapsed ? '▴' : '▾'
  const sum = files.reduce((s, f) => ({ a: s.a + (f.added ?? 0), d: s.d + (f.deleted ?? 0) }), { a: 0, d: 0 })
  $('dockSum').innerHTML = '<span class="cnt-add">+' + sum.a + '</span> <span class="cnt-del">-' + sum.d + '</span>'
  const list = $('dockList')
  list.innerHTML = ''
  for (const f of files) {
    const row = document.createElement('div')
    row.className = 'dock-row'
    const letter = STATUS_LETTER[f.status] || '?'
    row.innerHTML = '<span class="st st-' + letter + '">' + letter + '</span><span class="path"></span><span>' + countBadges(f) + '</span>'
    row.querySelector('.path').textContent = f.relPath
    row.title = f.relPath
    row.onclick = () => { state.selectedDiffFile = f.relPath; addSpecial('diff') }
    list.appendChild(row)
  }
}

async function loadDiff() {
  const wanted = state.selectedDiffFile
  const early = wanted ? api(diffUrl(wanted)) : null // alongside the list, so a dock click does not wait twice
  early?.catch(() => {}) // reported by showDiffFile when it is the one shown
  const data = await refreshChanges()
  if (!data) return
  $('gitBranchLabel').textContent = data.isGitRepo ? ('branch: ' + data.branch + ' (' + data.files.length + ' changed)') : t('git.notRepo')
  const keep = data.files.some(f => f.relPath === wanted)
  await showDiffFile(keep ? wanted : data.files[0]?.relPath || '', keep ? early : null)
}

function renderDiff() {
  const list = $('diffFileList'), view = $('diffContent')
  list.innerHTML = ''; view.innerHTML = ''
  view.btRender = null
  if (!state.diffData?.files?.length) {
    view.innerHTML = '<div style="color:var(--muted);padding:16px;">' + t('diff.none') + '</div>'
    return
  }
  for (const f of state.diffData.files) {
    const row = document.createElement('div')
    row.className = 'tree-row' + (f.relPath === state.selectedDiffFile ? ' active' : '')
    row.innerHTML = '<span class="st st-' + (STATUS_LETTER[f.status] || '?') + '">' + (STATUS_LETTER[f.status] || '?') + '</span> <span class="path"></span> ' + countBadges(f)
    row.querySelector('.path').textContent = f.relPath
    row.onclick = () => void showDiffFile(f.relPath)
    list.appendChild(row)
  }
  const file = state.diffFile
  if (!file || file.relPath !== state.selectedDiffFile) return
  const topActions = document.createElement('div')
  topActions.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:10px;'
  topActions.innerHTML = '<strong style="flex:1;">' + escapeHtml(file.relPath) + '</strong>'
  const openBtn = document.createElement('button')
  openBtn.textContent = t('diff.openEditor')
  openBtn.onclick = () => void openFile(file.path)
  const discardFileBtn = document.createElement('button')
  discardFileBtn.className = 'danger'
  discardFileBtn.textContent = t('diff.discardFile')
  discardFileBtn.onclick = async () => {
    if (!confirm(t('diff.confirmDiscard', { path: file.relPath }))) return
    await api('/api/workspace/git-discard', {
      method: 'POST',
      body: JSON.stringify({ botId: state.botId, root: state.diffData.root, relPath: file.relPath, untracked: file.status === 'untracked' }),
    })
    toast(t('toast.discarded'))
    await loadDiff()
  }
  topActions.append(openBtn, discardFileBtn)
  view.appendChild(topActions)
  const rows = []

  for (const hunk of file.hunks) {
    const card = document.createElement('div')
    card.className = 'hunk-card'
    const head = document.createElement('div')
    head.className = 'hunk-head'
    head.innerHTML = '<span>' + escapeHtml(hunk.header) + '</span>'
    const askHunkBtn = document.createElement('button')
    askHunkBtn.textContent = t('diff.askHunk')
    askHunkBtn.onclick = async () => {
      const note = prompt(t('diff.promptComment'))
      if (!note) return
      await api('/api/workspace/instruct', {
        method: 'POST',
        body: JSON.stringify({ botId: state.botId, path: file.path, startLine: hunk.newStart, endLine: hunk.newStart + hunk.newLines, diffHunk: hunk.rawPatch, instruction: note }),
      })
      toast(t('toast.hunkSent'))
    }
    head.appendChild(askHunkBtn)
    if (file.status !== 'untracked' && hunk.rawPatch) {
      const revBtn = document.createElement('button')
      revBtn.className = 'danger'
      revBtn.textContent = t('diff.revertHunk')
      revBtn.onclick = async () => {
        await api('/api/workspace/git-discard', { method: 'POST', body: JSON.stringify({ botId: state.botId, root: state.diffData.root, patch: hunk.rawPatch }) })
        toast(t('toast.hunkReverted'))
        await loadDiff()
      }
      head.appendChild(revBtn)
    }
    card.appendChild(head)

    const table = document.createElement('table')
    table.className = 'diff-table'
    for (const ln of hunk.lines) rows.push(() => table.appendChild(diffRow(ln)))
    card.appendChild(table)
    view.appendChild(card)
  }
  renderInSteps(view, rows, 200)
}

function diffRow(ln) {
  const tr = document.createElement('tr')
  if (!state.sideBySide) {
    const cls = ln.type === 'add' ? 'diff-add' : ln.type === 'del' ? 'diff-del' : ''
    const prefix = ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' '
    tr.innerHTML = '<td class="diff-ln ' + cls + '">' + (ln.oldLine ?? '') + '</td><td class="diff-ln ' + cls + '">' + (ln.newLine ?? '') + '</td><td class="' + cls + '">' + prefix + ' ' + escapeHtml(ln.text) + '</td>'
  } else if (ln.type === 'context') {
    tr.innerHTML = '<td class="diff-ln">' + ln.oldLine + '</td><td>' + escapeHtml(ln.text) + '</td><td class="diff-ln">' + ln.newLine + '</td><td>' + escapeHtml(ln.text) + '</td>'
  } else if (ln.type === 'del') {
    tr.innerHTML = '<td class="diff-ln diff-del">' + ln.oldLine + '</td><td class="diff-del">- ' + escapeHtml(ln.text) + '</td><td class="diff-ln"></td><td></td>'
  } else {
    tr.innerHTML = '<td class="diff-ln"></td><td></td><td class="diff-ln diff-add">' + ln.newLine + '</td><td class="diff-add">+ ' + escapeHtml(ln.text) + '</td>'
  }
  return tr
}

// Live Browser (Option A: Screencast + custom URL bar + Tab switcher + OAuth popup follow + iPhone text insert)
async function refreshBrowserSessions() {
  try {
    const data = await api('/api/browser/sessions')
    const sel = $('browserSessionSelect')
    sel.innerHTML = '<option value="">' + t('browser.sessionPlaceholder') + '</option>'
    const sessions = scopedBrowserSessions(data.sessions || [])
    state.lastSessions = sessions.map(s => s.sessionId)
    renderBrowserSessionStrip(sessions)
    for (const s of sessions) {
      const opt = document.createElement('option')
      opt.value = s.sessionId
      opt.textContent = '[' + s.profileMode + '] ' + (s.title || s.currentUrl || s.sessionId.slice(0, 8)) + (s.handoffReason ? t('browser.needsAction') : '')
      sel.appendChild(opt)
    }
    if (state.browserSessionId && sessions.some(s => s.sessionId === state.browserSessionId)) {
      sel.value = state.browserSessionId
    } else if (sessions.length || state.browserSessionId) {
      const held = state.browserSessionId
      connectBrowserSession(sessions[0]?.sessionId ?? '') // the connected one is gone (closed): take the next, or none
      if (held) $('browserKeys').blur() // after the new id is set, so an open composition is dropped, not sent to another page
    }
    if (!sessions.length) { $('browserEmptyHint').style.display = ''; $('browserTabStrip').innerHTML = '' }
    $('closeBrowserSessionBtn').disabled = !state.browserSessionId
    $('handoffDoneBtn').style.display = sessions.find(s => s.sessionId === state.browserSessionId)?.handoffReason ? '' : 'none'
  } catch {
    // browser module may not be mounted yet on standalone workspace test
  }
}

// Room panel: members' sessions plus owner/shared ones (no ownerBotId). Outside a room: everything.
function roomBrowserSessions(sessions, memberIds) {
  return memberIds ? sessions.filter(s => !s.ownerBotId || memberIds.includes(s.ownerBotId)) : sessions
}

// Only the selected tab holds a live WS, so only it streams screencast frames.
function renderBrowserSessionStrip(sessions) {
  const strip = $('browserSessionStrip')
  strip.style.display = state.roomId || sessions.length > 1 ? 'flex' : 'none' // an empty strip is hidden by CSS
  strip.innerHTML = ''
  for (const s of sessions) {
    const owner = state.bots.find(b => b.id === s.ownerBotId)?.name ?? t('browser.owner')
    const chip = document.createElement('button')
    chip.textContent = owner + ' · ' + (s.title || s.currentUrl || s.sessionId.slice(0, 8)).slice(0, 24) + (s.handoffReason ? ' ⚠️' : '')
    if (s.sessionId === state.browserSessionId) chip.className = 'primary'
    chip.onclick = () => { connectBrowserSession(s.sessionId); renderBrowserSessionStrip(sessions) }
    strip.appendChild(chip)
    strip.appendChild(closeChipButton(t('browser.closeSession'), () => closeBrowserSession(s.sessionId)))
  }
}

function closeChipButton(title, onClick) {
  const x = document.createElement('button')
  x.className = 'chip-x'; x.textContent = '×'; x.title = title; x.setAttribute('aria-label', title)
  x.onclick = onClick
  return x
}

// Ends the session on the server (DELETE), not just hides it; a closed connected session is replaced by the next one on the refresh.
async function closeBrowserSession(sessionId) {
  if (!sessionId) return
  try {
    await api('/api/browser/sessions/' + encodeURIComponent(sessionId), { method: 'DELETE' })
    document.querySelectorAll('details.more').forEach(d => { d.open = false })
    await refreshBrowserSessions()
    takeKeys()
  } catch (err) { toast(t('toast.browserCloseFailed', { message: err.message })) }
}

function sendBrowserWs(msg) {
  if (state.browserWs?.readyState === WebSocket.OPEN) state.browserWs.send(JSON.stringify(msg))
}

// ---- DOM mirror (docs: browser-dom-webrtc-hybrid-design.md). The server sends sanitised snapshots; they are shown in a
// script-less sandboxed iframe (no allow-scripts, CSP script-src none inside the document), never executed. Two frames
// alternate so a refresh swaps in without a flash and keeps the scroll position. Input is sent back as domInput. ----
const DOM_FALLBACK_REASONS = ['large_canvas_or_webgl', 'active_video', 'large_cross_origin_iframe', 'dom_size_limit', 'asset_error_burst', 'height_mismatch', 'dom_render_error']
// mode is the state of render-mode.machine.json (null while unknown); the rest is data.
const dom = { get mode() { return renderModeState.value === 'unknown' ? null : renderModeState.value }, pinned: 'auto', reason: '', front: 0, key: '', token: 0, scrollUntil: 0, pendingScroll: null, resumed: false, viewport: { width: 1280, height: 800 } }
const domFrames = () => [$('domFrameA'), $('domFrameB')]

function resetDom() {
  rtcPeer.send({ type: 'RESET' }); rtc.available = false
  dom.pinned = 'auto'; dom.reason = ''; dom.key = ''; dom.token++; dom.pendingScroll = null
  for (const f of domFrames()) { f.removeAttribute('srcdoc'); f.classList.remove('front') }
  setRenderUi({ mode: null, pinned: 'auto', reason: '' })
}

// ---- WebRTC video (design doc section 8). Video mode prefers a recvonly RTCPeerConnection; the JPEG canvas is the always-available floor:
// no frame within 3 s, ICE failure, a server webrtc_close, or no RTCPeerConnection -> back to JPEG. Never retried until the mode changes. ----
const rtc = { available: false, iceServers: [], pc: null, peerId: '', restarts: 0, pendingIce: [], autoLabel: '' }
// The state of the peer (rtc.machine.json); rtc above is its data. Actions run after the new state is set.
const rtcPeer = createRunner(rtcMachine, {
  guards: {
    wanted: () => rtcWanted(),
    notWanted: () => !rtcWanted(),
    unsupported: () => Boolean(dom.mode === 'video' && rtc.available && !globalThis.RTCPeerConnection && state.browserWs),
    canRestart: event => event.navigated && rtc.restarts < 3,
  },
  actions: {
    openPeer: () => { void startRtc() },
    showVideo: () => {
      rtc.restarts = 0
      document.querySelector('.browser-stage').classList.add('rtc-on')
      $('browserEmptyHint').style.display = 'none'
      updateVideoLabel()
    },
    dropPeer: () => dropPeer(),
    // webrtc_close tells the server to stop encoding for us at once.
    closePeer: () => { const { pc, peerId } = rtc; dropPeer(); if (pc) sendBrowserWs({ type: 'webrtc_close', peerId }) },
    reportFailure: (event, { reason }) => { if (rtc.peerId) sendBrowserWs({ type: 'webrtc_fallback', peerId: rtc.peerId, reason }) },
    reportUnsupported: () => sendBrowserWs({ type: 'webrtc_fallback', peerId: newPeerId(), reason: 'unsupported' }), // JPEG is already flowing; the server just learns why
    countRestart: () => { rtc.restarts++ },
    clearRestarts: () => { rtc.restarts = 0 },
  },
})

const renderModeState = createRunner(renderModeMachine, {
  guards: { pinnedAuto: () => dom.pinned === 'auto' },
  actions: {
    modeChanged: () => rtcPeer.send({ type: 'MODE_CHANGED' }), // a mode change is a fresh chance for WebRTC
    reportDomFallback: ({ reason }) => { dom.reason = reason; sendBrowserWs({ type: 'domFallback', reason }) },
  },
})

function updateVideoLabel() {
  const btn = $('rmVideoBtn')
  const live = rtcPeer.value === 'live'
  btn.textContent = live ? t('browser.videoWebrtc') : rtc.autoLabel ? t('browser.videoAuto') : t('browser.video')
  btn.title = live ? t('browser.titleWebrtc') : rtc.autoLabel ? t('browser.titleAuto', { label: rtc.autoLabel }) : ''
}

function newPeerId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID()
  return 'p' + Array.from({ length: 16 }, () => Math.floor(Math.random() * 36).toString(36)).join('')
}

// A browser view nobody is looking at must not stream (another panel tab, Home, or the whole page hidden).
function browserVisible() { return !document.hidden && curSpecial() === 'browser' }

function syncVisibility() {
  const visible = browserVisible()
  if (visible === state.browserVisible) return
  state.browserVisible = visible
  sendBrowserWs({ type: 'visibility', visible })
  if (!visible) rtcPeer.send({ type: 'DROP' })
  else { dom.resumed = true; reportViewport() }
}

function rtcWanted() {
  return Boolean(dom.mode === 'video' && rtc.available && globalThis.RTCPeerConnection
    && state.browserWs && state.browserWs.readyState === 1 && browserVisible())
}

// Close the peer; the JPEG canvas takes over again.
function dropPeer() {
  const { pc } = rtc
  rtc.pc = null; rtc.peerId = ''; rtc.pendingIce = []
  if (pc) { pc.onicecandidate = pc.ontrack = pc.onconnectionstatechange = pc.oniceconnectionstatechange = null; try { pc.close() } catch { /* already closed */ } }
  const video = $('rtcVideo')
  video.srcObject = null
  document.querySelector('.browser-stage').classList.remove('rtc-on')
  updateVideoLabel()
}

function syncRtc() { rtcPeer.send({ type: 'SYNC' }) }

async function startRtc() {
  const peerId = newPeerId()
  let pc
  try {
    pc = new RTCPeerConnection({ iceServers: rtc.iceServers })
    rtc.pc = pc; rtc.peerId = peerId; rtc.pendingIce = []
    pc.addTransceiver('video', { direction: 'recvonly' })
    pc.onicecandidate = e => { if (e.candidate) sendBrowserWs({ type: 'webrtc_ice', peerId, candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate }) }
    pc.ontrack = e => {
      const video = $('rtcVideo')
      video.srcObject = e.streams?.[0] || new MediaStream([e.track])
      const first = () => { if (rtc.pc === pc) rtcPeer.send({ type: 'FRAME' }) }
      video.onplaying = first; video.onloadeddata = first
      void video.play?.().catch(() => {})
    }
    pc.onconnectionstatechange = () => { if (rtc.pc === pc && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) rtcPeer.send({ type: 'FAILED' }) }
    pc.oniceconnectionstatechange = () => { if (rtc.pc === pc && pc.iceConnectionState === 'failed') rtcPeer.send({ type: 'FAILED' }) }
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    if (rtc.pc !== pc) return
    sendBrowserWs({ type: 'webrtc_offer', peerId, sdp: pc.localDescription?.sdp ?? offer.sdp })
  } catch {
    if (!pc || rtc.pc === pc) rtcPeer.send({ type: 'FAILED' }) // no pc: the constructor threw. A dropped peer's rejected offer is not a failure
  }
}

async function onWebrtcMessage(msg) {
  if (!rtc.pc || msg.peerId !== rtc.peerId) return
  const pc = rtc.pc
  try {
    if (msg.type === 'webrtc_answer' && typeof msg.sdp === 'string') {
      await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp })
      for (const c of rtc.pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => {})
    } else if (msg.type === 'webrtc_ice' && msg.candidate) {
      if (pc.remoteDescription) await pc.addIceCandidate(msg.candidate).catch(() => {})
      else rtc.pendingIce.push(msg.candidate)
    }
  } catch { if (rtc.pc === pc) rtcPeer.send({ type: 'FAILED' }) }
}

// The server already dropped the peer. 'navigated' means the page changed under the capture: negotiate again (a few times); anything else stays on JPEG.
function onWebrtcClose(msg) {
  if (msg.peerId !== rtc.peerId) return
  rtcPeer.send({ type: 'SERVER_CLOSE', navigated: msg.reason === 'navigated' })
  syncRtc()
}

// ---- Keyboard on the picture (docs: src/workspace/README.md). A transparent textarea takes keys, IME and paste for the canvas / video. ----
function keysLive() {
  return state.pointerMouse && curSpecial() === 'browser' && Boolean(state.browserSessionId) && dom.mode !== 'dom' && search.value === 'closed'
}

function syncKeys() {
  const live = keysLive(), sink = $('browserKeys')
  sink.tabIndex = live ? 0 : -1 // the one tab stop of the picture
  $('browserCanvas').tabIndex = $('rtcVideo').tabIndex = live ? -1 : 0
  if (!live && document.activeElement === sink) sink.blur()
}

// Only for the Owner's own actions: a view change or server message must never pull typing into the remote page.
function takeKeys() {
  syncKeys()
  const el = document.activeElement, sink = $('browserKeys')
  const inField = el && el !== sink && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)
  if (keysLive() && !inField) sink.focus({ preventScroll: true })
}

// The text-send row is hidden until asked for. In video mode a touch device has no other way to type (the picture raises no keyboard), so a one-tap button offers it.
function syncTextBar() {
  syncKeys() // every connect and render-mode change passes here
  const connected = Boolean(state.browserSessionId)
  if (!connected) textRow.send({ type: 'HIDE' })
  const shown = textRow.value === 'shown'
  $('textBar').style.display = shown ? '' : 'none'
  $('textBarToggle').disabled = !connected
  $('textBarBtn').style.display = connected && !shown && dom.mode === 'video' && globalThis.matchMedia?.('(pointer: coarse)').matches ? '' : 'none'
}

function showTextBar(show) {
  textRow.send({ type: show ? 'SHOW' : 'HIDE' })
  syncTextBar()
  document.querySelectorAll('details.more').forEach(d => { d.open = false })
  if (textRow.value === 'shown') $('browserInsertText').focus()
}

const RENDER_EVENTS = new Map([[null, 'RESET'], ['dom', 'SERVER_DOM'], ['video', 'SERVER_VIDEO']])

function setRenderUi(msg) {
  if (!RENDER_EVENTS.has(msg.mode)) return
  if ('webrtcAvailable' in msg) { rtc.available = msg.webrtcAvailable === true; rtc.iceServers = Array.isArray(msg.iceServers) ? msg.iceServers : [] }
  dom.pinned = msg.pinned || 'auto'; dom.reason = msg.reason || ''
  renderModeState.send({ type: RENDER_EVENTS.get(msg.mode) })
  showRenderMode()
}

function showRenderMode() {
  if (dom.mode !== 'dom') dom.token++ // a snapshot still loading must not swap in after a switch to video
  document.querySelector('.browser-stage').classList.toggle('dom-on', dom.mode === 'dom')
  const unsupported = dom.reason === 'dom_unsupported'
  const auto = dom.mode === 'video' && dom.pinned === 'auto' && DOM_FALLBACK_REASONS.includes(dom.reason)
  rtc.autoLabel = auto ? dom.reason : ''
  syncRtc()
  updateVideoLabel()
  syncTextBar()
  document.querySelectorAll('[data-rm]').forEach(b => {
    b.classList.toggle('active', b.dataset.rm === dom.mode)
    if (b.dataset.rm === 'dom') { b.disabled = unsupported; b.title = unsupported ? t('browser.domUnsupported') : '' }
  })
}

function domFallback(reason) {
  if (dom.mode !== 'dom') return
  renderModeState.send({ type: 'CLIENT_FALLBACK', reason })
  if (dom.mode === 'video') showRenderMode()
}

function frameScroll(frame) {
  try { return { x: frame.contentWindow.scrollX || 0, y: frame.contentWindow.scrollY || 0 } } catch { return { x: 0, y: 0 } }
}

function applyDomSnapshot(msg) {
  if (dom.mode !== 'dom' || typeof msg.html !== 'string') return
  const frames = domFrames(), front = frames[dom.front], back = frames[1 - dom.front]
  const key = msg.targetId + ' ' + msg.baseUrl
  const fresh = key !== dom.key
  const token = ++dom.token
  dom.viewport = msg.viewport || dom.viewport
  // After a pause the page may have been scrolled meanwhile: take the server's position, not the frame's.
  const scroll = dom.pendingScroll || (fresh || dom.resumed ? { x: msg.scrollX || 0, y: msg.scrollY || 0 } : frameScroll(front))
  dom.pendingScroll = null; dom.resumed = false
  let focusId = null, sel = null
  try {
    const active = front.contentDocument?.activeElement
    focusId = active?.closest?.('[data-bt-id]')?.getAttribute('data-bt-id') || null
    if (focusId && active.selectionStart != null) sel = [active.selectionStart, active.selectionEnd]
  } catch { /* no document yet */ }
  back.onload = () => {
    back.onload = null // swap exactly once per snapshot
    if (token !== dom.token || dom.mode !== 'dom') return
    try {
      const doc = back.contentDocument, win = back.contentWindow
      dom.scrollUntil = Date.now() + 400
      win.scrollTo(scroll.x, scroll.y)
      attachDomListeners(doc, win)
      front.classList.remove('front'); back.classList.add('front')
      dom.front = 1 - dom.front
      dom.key = key
      $('browserEmptyHint').style.display = 'none'
      if (focusId) {
        const el = doc.querySelector('[data-bt-id="' + focusId + '"]')
        if (el) { el.focus?.(); if (sel && el.setSelectionRange) try { el.setSelectionRange(sel[0], sel[1]) } catch { /* not a text input */ } }
      }
      if (fresh) watchDomHealth(doc, key, msg.docHeight)
    } catch { domFallback('dom_render_error') }
  }
  try { back.srcdoc = msg.html } catch { domFallback('dom_render_error') }
}

// Client fallback signals, checked once per page (not on every refresh): a burst of broken images/stylesheets, or a layout whose height is far off the server's.
function watchDomHealth(doc, key, docHeight) {
  let errors = 0
  doc.addEventListener('error', e => { const tag = e.target?.tagName; if (tag === 'IMG' || tag === 'LINK') errors++ }, true)
  setTimeout(() => {
    if (dom.mode !== 'dom' || dom.key !== key) return
    const broken = [...doc.images].filter(i => i.complete && i.getAttribute('src') && !i.naturalWidth).length
    if (Math.max(errors, broken) >= 5) domFallback('asset_error_burst')
  }, 2000)
  setTimeout(() => {
    if (dom.mode !== 'dom' || dom.key !== key) return
    const height = doc.documentElement.scrollHeight
    if (docHeight > 800 && Math.abs(height - docHeight) / docHeight > 0.4) domFallback('height_mismatch')
  }, 400)
}

function attachDomListeners(doc, win) {
  if (doc.btAttached) return // one set of listeners per mirrored document, whatever fires load
  doc.btAttached = true
  const idOf = target => target?.closest?.('[data-bt-id]')?.getAttribute('data-bt-id') || undefined
  const isField = target => /^(INPUT|TEXTAREA|SELECT|OPTION|LABEL)$/.test(target?.tagName || '')
  doc.addEventListener('click', ev => {
    if (!isField(ev.target)) ev.preventDefault() // links must not navigate inside the mirror
    const ratio = dom.viewport.width / Math.max(1, win.innerWidth)
    sendBrowserWs({ type: 'domInput', action: 'click', btId: idOf(ev.target), x: Math.round(ev.clientX * ratio), y: Math.round(ev.clientY * ratio) })
  })
  let inputTimer = null
  doc.addEventListener('input', ev => {
    const btId = idOf(ev.target)
    if (!btId) return
    clearTimeout(inputTimer)
    inputTimer = setTimeout(() => sendBrowserWs({ type: 'domInput', action: 'input', btId, value: String(ev.target.value ?? '') }), 150)
  })
  doc.addEventListener('keydown', ev => {
    const btId = idOf(ev.target)
    if (!btId || !['Enter', 'Escape', 'Tab'].includes(ev.key)) return
    if (ev.key !== 'Tab') ev.preventDefault()
    sendBrowserWs({ type: 'domInput', action: 'key', btId, key: ev.key })
  })
  let scrollTimer = null
  win.addEventListener('scroll', () => {
    if (Date.now() < dom.scrollUntil) return // our own scrollTo, not the user
    clearTimeout(scrollTimer)
    scrollTimer = setTimeout(() => sendBrowserWs({ type: 'domInput', action: 'scroll', scrollX: Math.round(win.scrollX), scrollY: Math.round(win.scrollY) }), 150)
  })
}

function applyDomScroll(msg) {
  const win = domFrames()[dom.front].contentWindow
  dom.pendingScroll = { x: msg.scrollX || 0, y: msg.scrollY || 0 } // also used by a snapshot that is still loading
  dom.scrollUntil = Date.now() + 400
  try { win.scrollTo(dom.pendingScroll.x, dom.pendingScroll.y) } catch { /* no document yet */ }
}

// ---- Viewport follows the pane: the server renders at the size of .browser-stage so the DOM mirror, JPEG canvas and WebRTC video fill it without distortion,
// and the canvas/video CSS box has the server viewport's aspect ratio (click coordinates map 1:1). Debounced 200 ms, deduped per connection. ----
const view = { sent: '', timer: 0 }

function stageSize() {
  const r = document.querySelector('.browser-stage').getBoundingClientRect()
  return { width: Math.round(r.width), height: Math.round(r.height) }
}

function reportViewport({ force = false } = {}) {
  clearTimeout(view.timer)
  view.timer = setTimeout(() => {
    const { width, height } = stageSize()
    if (width <= 0 || height <= 0 || !state.browserWs || state.browserWs.readyState !== 1) return // hidden pane or no socket: nothing to size
    const key = width + 'x' + height
    if (!force && key === view.sent) return
    view.sent = key
    sendBrowserWs({ type: 'resize', width, height })
  }, 200)
}

// ---- Browser login profile (shared / owner / per_bot). Server: GET/PATCH /api/settings/browser (revision-checked). The selection decides which
// profile the next browser opens with; it is also the default Bots get, so the label says so. ----
const PROFILE_LABELS = { shared: t('profile.shared'), owner: t('profile.owner'), per_bot: t('profile.perBot') }
const PROFILE_NOTES = { shared: t('profile.noteShared'), owner: t('profile.noteOwner'), per_bot: t('profile.notePerBot') }
const profile = { mode: '', revision: null, error: false }

function renderProfile() {
  document.querySelectorAll('.profile-select').forEach(sel => {
    if (!sel.options.length) for (const [value, label] of Object.entries(PROFILE_LABELS)) sel.add(new Option(label, value))
    sel.value = profile.mode || 'shared'
    sel.disabled = profile.error || !profile.mode
  })
  const note = profile.error ? t('profile.noteError') : profile.mode ? t('profile.noteCurrent', { label: PROFILE_LABELS[profile.mode], note: PROFILE_NOTES[profile.mode] }) : t('profile.noteLoading')
  document.querySelectorAll('.profile-note').forEach(el => { el.textContent = note })
}

async function loadProfile() {
  try {
    const data = await api('/api/settings/browser')
    profile.mode = data.browser?.settings?.profileMode || ''
    profile.revision = data.browser?.revision ?? null
    profile.error = !profile.mode
  } catch { profile.error = true }
  renderProfile()
}

async function saveProfile(mode) {
  const send = () => api('/api/settings/browser', { method: 'PATCH', body: JSON.stringify({ expectedRevision: profile.revision, profileMode: mode }) })
  try {
    let data
    try { data = await send() }
    catch (err) { // someone else changed the settings: take the new revision once and retry
      if (err.status !== 409) throw err
      await loadProfile()
      data = await send()
    }
    profile.mode = data.browser.settings.profileMode; profile.revision = data.browser.revision; profile.error = false
    toast(t('toast.profileSaved', { label: PROFILE_LABELS[profile.mode] }))
  } catch (err) { toast(t('toast.profileSaveFailed', { message: err.message })) }
  renderProfile()
}

// Opens a browser with the selected profile. per_bot needs the Bot (the one this panel shows). Without loaded settings nothing is forced: the server decides.
async function openBrowser(kind) {
  const body = {}
  if (kind === 'google') body.url = 'https://accounts.google.com/'
  else if ($('browserUrlInput').value.trim()) body.url = $('browserUrlInput').value.trim()
  if (profile.mode) { body.profileMode = profile.mode; if (profile.mode === 'per_bot') body.botId = state.botId }
  try {
    const res = await api('/api/browser/sessions', { method: 'POST', body: JSON.stringify(body) })
    document.querySelectorAll('details.more').forEach(d => { d.open = false })
    await refreshBrowserSessions()
    connectBrowserSession(res.session.sessionId)
    if (document.hasFocus()) takeKeys() // not while the Owner types in a frame around the panel
  } catch (err) { toast(t('toast.browserStartFailed', { message: err.message })) }
}

// Heartbeat + reconnect contract (docs: browser README "browser-live-ws"): client {type:'ping'} every 20 s, server {type:'pong'}.
// A silent proxy/deploy drop used to leave the pane frozen (input dropped, no notice); now it reconnects the same session.
const WS_PING_MS = 20000
const WS_DEAD_MS = 50000 // no inbound frame (pong included) for this long = dead socket
function clearBrowserWsTimers() { clearInterval(state.browserPing); clearTimeout(state.browserRetry); state.browserPing = state.browserRetry = null }
function setBrowserConn(text) { const el = $('browserConnStatus'); el.textContent = text; el.style.display = text ? '' : 'none' }

function clearBrowserPicture() {
  resetDom()
  const canvas = $('browserCanvas')
  canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height)
}

// ↵ / Enter in the address field: navigate the connected session, or open one at the typed URL.
function commitAddress() {
  const input = $('browserUrlInput'), url = input.value.trim()
  if (!url) return
  input.blur() // the box follows the page again (state messages skip a focused box) and the phone keyboard closes
  if (state.browserSessionId) { sendBrowserWs({ type: 'navigate', url }); takeKeys() }
  else void openBrowser('url')
}

function connectBrowserSession(sessionId, attempt = 0) {
  clearBrowserWsTimers()
  setBrowserConn('')
  if (state.browserWs) { rtcPeer.send({ type: 'STOP' }); state.browserWs.close(); state.browserWs = null } // webrtc_close first, so the server stops encoding
  state.browserSessionId = sessionId
  $('browserSessionSelect').value = sessionId
  syncTextBar()
  if (!sessionId) { clearBrowserPicture(); return } // nothing left to show: the last frame must not stay behind the empty hint
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  state.browserVisible = browserVisible()
  const hidden = !state.browserVisible // said in the URL too, so the server does not start streaming for a hidden view
  const ws = new WebSocket(proto + '//' + location.host + '/api/browser/sessions/' + encodeURIComponent(sessionId) + '/ws' + (hidden ? '?visible=0' : ''))
  state.browserWs = ws
  const mirror = createMirror()
  view.sent = '' // a new connection is told the size again
  let opened = false, lastRx = Date.now()
  const lost = () => { // only the current ws may reconnect: a replaced/closed one has already left state.browserWs
    if (state.browserWs !== ws) return
    state.browserWs = null
    ws.onclose = ws.onmessage = null
    try { ws.close() } catch {}
    rtcPeer.send({ type: 'DROP' }); clearBrowserWsTimers()
    setBrowserConn(t('browser.reconnecting'))
    const next = opened ? 0 : attempt + 1
    state.browserRetry = setTimeout(() => { if (state.browserSessionId === sessionId) connectBrowserSession(sessionId, next) }, Math.min(1000 * 2 ** next, 10000))
  }
  ws.onopen = () => {
    opened = true; lastRx = Date.now(); setBrowserConn('')
    state.browserPing = setInterval(() => { if (Date.now() - lastRx > WS_DEAD_MS) lost(); else sendBrowserWs({ type: 'ping' }) }, WS_PING_MS)
    if (hidden || !state.browserVisible) sendBrowserWs({ type: 'visibility', visible: state.browserVisible })
    reportViewport({ force: true })
  }
  resetDom()
  const canvas = $('browserCanvas')
  const ctx = canvas.getContext('2d')
  ws.onclose = lost
  ws.onmessage = ev => {
    lastRx = Date.now()
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    if (msg.type === 'state') {
      $('browserEmptyHint').style.display = 'none'
      if ('webrtcAvailable' in msg) { rtc.available = msg.webrtcAvailable === true; rtc.iceServers = Array.isArray(msg.iceServers) ? msg.iceServers : []; syncRtc() }
      if (msg.currentUrl && document.activeElement !== $('browserUrlInput')) $('browserUrlInput').value = msg.currentUrl
      if (msg.viewport?.width && msg.viewport?.height) {
        state.browserViewport = msg.viewport
        // assigning a canvas size clears it even when unchanged, and a static page sends no new frame
        if (canvas.width !== msg.viewport.width) canvas.width = msg.viewport.width
        if (canvas.height !== msg.viewport.height) canvas.height = msg.viewport.height
      }
      const strip = $('browserTabStrip')
      strip.innerHTML = ''
      // One page is already named by the address field (it closes through the … menu), so chips show from two pages up.
      for (const tab of (msg.tabs?.length > 1 ? msg.tabs : [])) { // not "t": that is the translator
        const chip = document.createElement('button')
        chip.textContent = (tab.isPopup ? '🔐 ' : '') + (tab.title || tab.url || 'Tab').slice(0, 28)
        if (tab.targetId === msg.activeTargetId) chip.className = 'primary'
        chip.onclick = () => sendBrowserWs({ type: 'activateTab', targetId: tab.targetId })
        strip.appendChild(chip)
        strip.appendChild(closeChipButton(t('browser.closeTab'), () => sendBrowserWs({ type: 'closeTab', targetId: tab.targetId })))
      }
    } else if (msg.type === 'error' && ['BROWSER_URL_INVALID', 'BROWSER_URL_SCHEME_FORBIDDEN', 'BROWSER_SSRF_BLOCKED'].includes(msg.code)) {
      toast(t('err.openFailed', { message: msg.message })) // a refused address; other live errors stay quiet
    } else if (msg.type === 'renderMode') {
      setRenderUi(msg)
    } else if (msg.type === 'webrtc_answer' || msg.type === 'webrtc_ice') {
      void onWebrtcMessage(msg)
    } else if (msg.type === 'webrtc_close') {
      onWebrtcClose(msg)
    } else if (msg.type === 'dom_snapshot' || msg.type === 'dom_patch') {
      receiveDom(mirror, msg)
    } else if (msg.type === 'dom_scroll') {
      applyDomScroll(msg)
    } else if (msg.type === 'frame' && msg.data && dom.mode !== 'dom') {
      $('browserEmptyHint').style.display = 'none'
      const img = new Image()
      img.onload = () => { if (state.browserWs === ws) ctx.drawImage(img, 0, 0, canvas.width, canvas.height) } // a frame still decoding must not outlive its socket
      img.src = 'data:' + (msg.mime || 'image/jpeg') + ';base64,' + msg.data
    }
  }
}

// dom_patch (F70): the last html received on a socket, and what was asked of the server (dom-patch.machine.json).
function createMirror() {
  return { base: null, patches: createRunner(domPatchMachine, { actions: {
    askPatches: event => sendBrowserWs({ type: 'domPatch', baseSeq: event.seq }),
    askFull: () => sendBrowserWs({ type: 'domPatch', baseSeq: null }),
  } }) }
}

// Kept in every render mode, so a patch always has its base. Patches are asked for once a full snapshot is here (no second full send),
// and a patch that does not fit asks for a full one, once.
function receiveDom(mirror, msg) {
  if (msg.type === 'dom_snapshot') {
    if (typeof msg.html !== 'string') return
    mirror.base = { seq: msg.seq, html: msg.html }
    mirror.patches.send({ type: 'SNAPSHOT', seq: msg.seq })
    return applyDomSnapshot(msg)
  }
  const html = patchedHtml(mirror.base, msg)
  if (html === null) {
    mirror.base = null
    mirror.patches.send({ type: 'MISFIT' })
    return
  }
  mirror.base = { seq: msg.seq, html }
  applyDomSnapshot({ ...msg, type: 'dom_snapshot', html })
}

function patchedHtml(base, { baseSeq, prefix, suffix, insert }) {
  if (!base || base.seq !== baseSeq || typeof insert !== 'string') return null
  if (!Number.isInteger(prefix) || !Number.isInteger(suffix) || prefix < 0 || suffix < 0 || prefix + suffix > base.html.length) return null
  return base.html.slice(0, prefix) + insert + base.html.slice(base.html.length - suffix)
}

function wireEvents() {
  $('addTabBtn').onclick = e => { e.stopPropagation(); $('addMenu').classList.toggle('open') }
  document.addEventListener('click', () => $('addMenu').classList.remove('open'))
  $('addMenu').querySelectorAll('button').forEach(b => {
    b.onclick = () => {
      $('addMenu').classList.remove('open')
      if (b.dataset.add === 'pick') $('sidebar').classList.remove('hidden')
      else addSpecial(b.dataset.add)
    }
  })
  document.querySelectorAll('[data-htmlpill] button').forEach(b => {
    b.onclick = () => { const tab = activeTab(); if (tab) { tab.view = b.dataset.view; showActive() } }
  })
  document.querySelectorAll('[data-welcome]').forEach(b => {
    b.onclick = () => {
      if (b.dataset.welcome === 'files') $('sidebar').classList.remove('hidden')
      else addSpecial(b.dataset.welcome === 'diff' ? 'diff' : 'browser')
    }
  })
  document.querySelectorAll('[data-rm]').forEach(b => { b.onclick = () => sendBrowserWs({ type: 'setRenderMode', pinned: b.dataset.rm }) })
  $('homeBtn').onclick = () => show('HOME')
  $('toggleSidebarBtn').onclick = () => $('sidebar').classList.toggle('hidden')
  $('botSelect').onchange = e => { state.botId = e.target.value; void loadTree('') }
  $('sideMore').addEventListener('click', e => { if (e.target.closest('button')) $('sideMore').open = false })
  $('upDirBtn').onclick = () => {
    if (state.atMembers || $('upDirBtn').style.visibility === 'hidden') return
    if (state.roomId && state.currentDir.replace(/\\/+$/, '') === state.botRoot.replace(/\\/+$/, '')) return void loadTree(MEMBERS)
    const parent = parentPath(state.currentDir)
    void loadTree(parent)
  }
  $('refreshTreeBtn').onclick = () => void loadTree(state.atMembers ? MEMBERS : state.currentDir)
  $('newFileBtn').onclick = async () => {
    const name = prompt(t('prompt.newFile'))
    if (!name) return
    const p = (state.currentDir === '/' ? '' : state.currentDir) + '/' + name
    await api('/api/workspace/entry', { method: 'POST', body: JSON.stringify({ botId: state.botId, action: 'touch', path: p }) })
    await loadTree(state.currentDir)
    await openFile(p)
  }
  $('newFolderBtn').onclick = async () => {
    const name = prompt(t('prompt.newFolder'))
    if (!name) return
    const p = (state.currentDir === '/' ? '' : state.currentDir) + '/' + name
    await api('/api/workspace/entry', { method: 'POST', body: JSON.stringify({ botId: state.botId, action: 'mkdir', path: p }) })
    await loadTree(state.currentDir)
  }
  $('codeInput').addEventListener('input', () => {
    const tab = activeTab()
    if (tab && !tab.isBinary) { tab.content = $('codeInput').value; updateEditorHighlight(); renderTabs(); syncInstructBar() }
  })
  $('codeInput').addEventListener('keydown', e => {
    if (e.key === 'Tab') {
      e.preventDefault()
      const el = $('codeInput'), s = el.selectionStart, end = el.selectionEnd
      el.value = el.value.slice(0, s) + '  ' + el.value.slice(end)
      el.selectionStart = el.selectionEnd = s + 2
      el.dispatchEvent(new Event('input'))
    }
  })
  const updateSel = () => {
    const sel = getSelectedLines()
    $('selectionBadge').textContent = sel ? (t('selection.selected', { start: sel.startLine, end: sel.endLine })) : t('selection.none')
    syncInstructBar()
  }
  $('codeInput').addEventListener('select', updateSel)
  $('codeInput').addEventListener('keyup', updateSel)
  $('codeInput').addEventListener('mouseup', updateSel)
  $('codeStage').addEventListener('scroll', () => { $('lineGutter').scrollTop = $('codeStage').scrollTop })
  $('saveFileBtn').onclick = () => void saveActiveFile(false)
  $('conflictReloadBtn').onclick = async () => {
    const tab = activeTab()
    if (!tab) return
    state.tabs = state.tabs.filter(t => t.path !== tab.path)
    await openFile(tab.path)
  }
  $('conflictForceBtn').onclick = () => void saveActiveFile(true)
  $('reloadPreviewBtn').onclick = () => void refreshPreview()
  $('renameFileBtn').onclick = async () => {
    const tab = activeTab()
    if (!tab) return
    const next = prompt(t('prompt.newPath'), tab.path)
    if (!next || next === tab.path) return
    await api('/api/workspace/entry', { method: 'POST', body: JSON.stringify({ botId: tab.botId, action: 'rename', path: tab.path, newPath: next }) })
    tab.path = next
    state.activeTabPath = next
    showActive(); await loadTree(state.currentDir)
  }
  $('deleteFileBtn').onclick = async () => {
    const tab = activeTab()
    if (!tab || !confirm(t('confirm.delete', { path: tab.path }))) return
    await api('/api/workspace/entry', { method: 'DELETE', body: JSON.stringify({ botId: tab.botId, path: tab.path }) })
    state.tabs = state.tabs.filter(t => t.path !== tab.path)
    state.activeTabPath = state.tabs.at(-1)?.path || ''
    showRemaining(); await loadTree(state.currentDir)
  }
  $('sendInstructBtn').onclick = async () => {
    const note = $('instructInput').value.trim()
    const tab = activeTab()
    if (!note || !tab) return toast(t('toast.instructNeedsInput'))
    const sel = getSelectedLines()
    await api('/api/workspace/instruct', {
      method: 'POST',
      body: JSON.stringify({
        botId: tab.botId,
        path: tab.path,
        startLine: sel?.startLine ?? null,
        endLine: sel?.endLine ?? null,
        snippet: sel?.snippet ?? null,
        instruction: note,
      }),
    })
    $('instructInput').value = ''
    toast(t('toast.instructSent'))
  }
  $('diffLayoutBtn').onclick = () => { state.sideBySide = !state.sideBySide; renderDiff() }
  $('refreshDiffBtn').onclick = () => void loadDiff()
  $('dockHead').onclick = () => { state.dockCollapsed = !state.dockCollapsed; renderDock() }

  // One request at a time: opening, closing or typing again drops the one in flight (the server stops its work too).
  const abortQuery = () => { state.queryAbort?.abort(); state.queryAbort = null }
  const closeModal = () => {
    abortQuery()
    if (search.value === 'closed') return
    search.send({ type: 'CLOSE' })
    $('searchModal').classList.remove('open')
    takeKeys()
  }
  const openModal = kind => {
    abortQuery()
    search.send({ type: kind === 'jump' ? 'OPEN_JUMP' : 'OPEN_GREP' })
    state.jumpFiles = null
    $('searchModal').classList.add('open')
    syncKeys()
    $('modalSearchInput').value = ''
    $('modalSearchInput').placeholder = kind === 'jump' ? t('search.placeholderJump') : t('search.placeholderGrep')
    $('modalResults').innerHTML = ''
    $('modalSearchInput').focus()
    if (kind === 'jump') void listJumpFiles()
  }
  $('quickOpenBtn').onclick = () => openModal('jump')
  $('globalSearchBtn').onclick = () => openModal('rg')
  $('closeModalBtn').onclick = closeModal

  // The current request's answer, or null when it was dropped or failed (a failure is shown and clears the box).
  async function queryApi(path) {
    const controller = state.queryAbort = new AbortController()
    try {
      const data = await api(path, { signal: controller.signal })
      return controller.signal.aborted ? null : data
    } catch (err) {
      if (!controller.signal.aborted) { $('modalResults').innerHTML = ''; toast(err.message) }
      return null
    }
  }
  const queryBase = () => 'botId=' + encodeURIComponent(state.botId) + '&root=' + encodeURIComponent(state.currentDir)
  function modalRow(fill, path, line) {
    const div = document.createElement('div')
    div.className = 'modal-item'
    fill(div)
    div.onclick = () => { closeModal(); void openFile(path, line) }
    $('modalResults').appendChild(div)
  }
  async function listJumpFiles() {
    const data = await queryApi('/api/workspace/files?all=1&' + queryBase())
    if (!data) return
    state.jumpFiles = data
    search.send({ type: 'LISTED' })
    renderJump()
  }
  function renderJump() {
    if (search.value !== 'ready') return // still listing: rendered when it arrives
    const q = $('modalSearchInput').value, root = state.jumpFiles.root.replace(/\\/+$/, '')
    // The list is cut at the server's cap: only the server can look through every name.
    if (q && state.jumpFiles.truncated) return void searchJump(q)
    abortQuery()
    const best = state.jumpFiles.files.map(rel => ({ rel, score: fuzzyScore(q, rel) })).filter(f => f.score >= 0)
      .sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel)).slice(0, 150)
    $('modalResults').innerHTML = ''
    for (const { rel } of best) modalRow(div => { div.textContent = rel }, root + '/' + rel)
  }
  async function searchJump(q) {
    abortQuery()
    const data = await queryApi('/api/workspace/files?' + queryBase() + '&query=' + encodeURIComponent(q))
    if (!data) return
    $('modalResults').innerHTML = ''
    for (const f of data.files) modalRow(div => { div.textContent = f.relPath }, f.path)
  }
  async function runSearch(q) {
    abortQuery()
    if (!q.trim()) { $('modalResults').innerHTML = ''; return }
    const data = await queryApi('/api/workspace/search?' + queryBase() + '&q=' + encodeURIComponent(q))
    if (!data) return
    $('modalResults').innerHTML = ''
    for (const m of data.matches) modalRow(div => {
      div.innerHTML = '<div><strong>' + escapeHtml(m.relPath) + ':' + m.line + '</strong></div><div style="color:var(--muted);">' + escapeHtml(m.preview) + '</div>'
    }, m.path, m.line)
  }
  $('modalSearchInput').oninput = e => { if (search.value === 'grep') void runSearch(e.target.value); else renderJump() }

  window.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveActiveFile(false) }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'p') { e.preventDefault(); openModal('jump') }
    if (e.key === 'Escape') closeModal()
  })

  // Live Browser events
  document.querySelectorAll('[data-open]').forEach(b => { b.onclick = () => void openBrowser(b.dataset.open) })
  document.querySelectorAll('.profile-select').forEach(sel => { sel.onchange = () => void saveProfile(sel.value) })
  renderProfile()
  $('browserSessionSelect').onchange = e => connectBrowserSession(e.target.value)
  $('closeBrowserSessionBtn').onclick = () => void closeBrowserSession(state.browserSessionId)
  $('browserGoBtn').onclick = commitAddress
  $('browserUrlInput').onkeydown = ev => {
    if (ev.key !== 'Enter' || ev.isComposing || ev.keyCode === 229 || ev.repeat) return
    ev.preventDefault()
    commitAddress()
  }
  $('navBackBtn').onclick = () => sendBrowserWs({ type: 'history', delta: -1 })
  $('navForwardBtn').onclick = () => sendBrowserWs({ type: 'history', delta: 1 })
  $('navReloadBtn').onclick = () => sendBrowserWs({ type: 'reload' })
  $('handoffDoneBtn').onclick = async () => {
    if (!state.browserSessionId) return
    await api('/api/browser/sessions/' + encodeURIComponent(state.browserSessionId) + '/handoff-complete', { method: 'POST', body: '{}' })
      .then(() => toast(t('toast.handoffDone')), err => toast(t('toast.handoffFailed', { message: err.message })))
  }
  $('browserSendTextBtn').onclick = () => {
    const text = $('browserInsertText').value
    if (!text) return
    sendBrowserWs({ type: 'insertText', text })
    $('browserInsertText').value = ''
  }
  $('browserEnterKeyBtn').onclick = () => sendBrowserWs({ type: 'key', key: 'Enter' })
  $('textBarToggle').onclick = () => showTextBar(textRow.value === 'hidden')
  $('textBarBtn').onclick = () => showTextBar(true)
  $('textBarClose').onclick = () => showTextBar(false)
  $('navReloadBtn').onmousedown = ev => ev.preventDefault() // keep the address field's focus, so a mistaken reload does not lose what is being typed

  const canvas = $('browserCanvas')
  // Pointer, wheel and keys work the same on the JPEG canvas and on the WebRTC <video>: positions are scaled to the server viewport.
  const bindLive = el => {
    const coords = ev => {
      const rect = el.getBoundingClientRect()
      return {
        x: Math.round((ev.clientX - rect.left) * (canvas.width / Math.max(1, rect.width))),
        y: Math.round((ev.clientY - rect.top) * (canvas.height / Math.max(1, rect.height))),
      }
    }
    const mouse = (action, ev) => sendBrowserWs({ type: 'mouse', action, ...coords(ev), button: 'left', clickCount: 1 })
    // A finger is a click only if it stays put; a moving one scrolls (wheel), so nothing is pressed until it lifts.
    const finger = createRunner(touchMachine)
    let touch = null // where that finger was last
    el.addEventListener('pointerdown', ev => {
      if (ev.pointerType === 'touch') {
        if (finger.value === 'idle') { touch = { id: ev.pointerId, x: ev.clientX, y: ev.clientY }; finger.send({ type: 'DOWN' }) }
        return
      }
      if (!keysLive()) { el.focus(); mouse('mousePressed', ev); return }
      if (composition.value === 'composing') $('browserKeys').blur() // the confirmed text goes to the old field, before the press moves it
      mouse('mousePressed', ev)
      $('browserKeys').focus({ preventScroll: true })
    })
    el.addEventListener('mousedown', ev => { if (keysLive()) ev.preventDefault() }) // the picture must not take the focus from the key sink
    el.addEventListener('pointermove', ev => {
      if (touch?.id !== ev.pointerId) return
      const dx = touch.x - ev.clientX, dy = touch.y - ev.clientY
      if (finger.value === 'held' && Math.hypot(dx, dy) < 10) return
      finger.send({ type: 'MOVE' })
      Object.assign(touch, { x: ev.clientX, y: ev.clientY })
      const scale = canvas.width / Math.max(1, el.getBoundingClientRect().width)
      sendBrowserWs({ type: 'wheel', ...coords(ev), deltaX: Math.round(dx * scale), deltaY: Math.round(dy * scale) })
    })
    el.addEventListener('pointerup', ev => {
      if (ev.pointerType !== 'touch') return mouse('mouseReleased', ev)
      if (touch?.id !== ev.pointerId) return
      if (finger.value === 'held') { el.focus(); mouse('mousePressed', ev); mouse('mouseReleased', ev) }
      touch = null
      finger.send({ type: 'END' })
    })
    el.addEventListener('pointercancel', ev => { if (touch?.id === ev.pointerId) { touch = null; finger.send({ type: 'END' }) } })
    el.addEventListener('wheel', ev => { ev.preventDefault(); sendBrowserWs({ type: 'wheel', ...coords(ev), deltaX: ev.deltaX, deltaY: ev.deltaY }) }, { passive: false })
    el.addEventListener('keydown', ev => {
      ev.preventDefault()
      if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey) sendBrowserWs({ type: 'insertText', text: ev.key })
      else sendBrowserWs({ type: 'key', key: ev.key })
    })
  }
  bindLive(canvas)
  bindLive($('rtcVideo'))

  const sink = $('browserKeys')
  const send = text => { if (text) sendBrowserWs({ type: 'insertText', text }) }
  sink.addEventListener('keydown', ev => {
    if (composition.value === 'composing' || ev.isComposing || ev.keyCode === 229 || ev.key === 'Dead') return // the input method's keys
    const mod = ev.ctrlKey || ev.metaKey
    if (mod && ev.key.toLowerCase() === 'v') return // left to the browser, so paste fires
    if (!mod && ev.key.length === 1) return // text has one way in: input / compositionend
    ev.preventDefault()
    sendBrowserWs({ type: 'key', key: ev.key })
  })
  sink.addEventListener('paste', ev => { ev.preventDefault(); send(ev.clipboardData?.getData('text/plain')) })
  sink.addEventListener('input', ev => {
    if (composition.value === 'composing' || ev.isComposing) return
    send(sink.value)
    sink.value = ''
  })
  sink.addEventListener('compositionstart', () => { state.composingSession = state.browserSessionId; composition.send({ type: 'START' }); sink.classList.add('composing') })
  sink.addEventListener('compositionend', ev => {
    if (state.composingSession === state.browserSessionId) send(ev.data)
    state.composingSession = null
    composition.send({ type: 'END' })
    sink.classList.remove('composing')
    sink.value = ''
  })
  document.addEventListener('pointerdown', ev => { state.pointerMouse = ev.pointerType === 'mouse'; syncKeys() }, true)
  // Capture + next task: some buttons stop propagation, and their own handler runs first (it may focus a field). detail 0 = keyboard activation.
  document.addEventListener('click', ev => { if (ev.detail > 0) setTimeout(takeKeys) }, true)
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => reportViewport()).observe(document.querySelector('.browser-stage'))
  window.addEventListener('resize', () => reportViewport())
  document.addEventListener('visibilitychange', () => { syncVisibility(); syncRtc() })
  window.addEventListener('pagehide', () => rtcPeer.send({ type: 'STOP' })) // closing the panel ends the peer on the server too
}

// Why a link target did not open, in words the Owner can act on.
function openFailureMessage(err) {
  const code = err?.data?.error, status = err?.status
  if (code === 'WORKSPACE_PERMISSION_DENIED' || status === 403) return code === 'WORKSPACE_PATH_ABOVE_ROOT' ? t('err.aboveRoot') : t('err.noPermission')
  if (code === 'WORKSPACE_NOT_FOUND' || status === 404) return t('err.notFound')
  if (code === 'FILE_TOO_LARGE' || status === 413) return t('err.tooLarge')
  return t('err.openFailed', { message: err?.message || t('err.unknown') })
}

async function init() {
  wireEvents()
  const { bots } = state.roomId
    ? { bots: (await api('/api/workspace/room-members?roomId=' + encodeURIComponent(state.roomId))).members }
    : await api('/api/workspace/bots')
  state.bots = bots
  const sel = $('botSelect')
  sel.innerHTML = ''
  for (const b of bots) {
    const opt = document.createElement('option')
    opt.value = b.id
    opt.textContent = b.name + (b.position ? ' (' + b.position + ')' : '')
    sel.appendChild(opt)
  }
  if (!state.botId && bots[0]) state.botId = bots[0].id
  sel.value = state.botId
  // The Bot picker is only for a panel opened with no Bot and no room; 1:1 and room panels already know who they are about.
  sel.style.display = state.roomId || boot.initialBotId ? 'none' : ''
  // A chat link may point at a file or a folder. File: open it (and jump to its line) and show its folder. Folder: show it in the explorer.
  // If neither works, say why instead of silently falling back to the Home screen.
  let opened = false, fileErr = null
  if (boot.initialPath) { try { await openFile(boot.initialPath, boot.initialLine || null); opened = true } catch (err) { fileErr = err } }
  const isFolder = fileErr?.data?.error === 'WORKSPACE_IS_DIRECTORY'
  const startDir = opened ? parentPath(activeTab().path) : state.currentDir
  let treeOk = true
  try { await loadTree(state.roomId && !boot.initialPath ? MEMBERS : startDir) }
  catch (treeErr) {
    treeOk = false
    // The tree error describes a folder; when the link was a file that failed to open, the file's error is the real reason.
    if (boot.initialPath && !opened) toast(openFailureMessage(treeErr.data?.error === 'WORKSPACE_NOT_DIRECTORY' && fileErr && !isFolder ? fileErr : treeErr))
    await loadTree('').catch(() => {})
  }
  if (boot.tab === 'browser') addSpecial('browser')
  else if (!opened) showActive()
  // A folder link opens the explorer straight away (showActive hides it on the Home screen).
  if (boot.initialPath && !opened && treeOk) $('sidebar').classList.remove('hidden')
  // A file opened from a link on a wide screen keeps its folder tree beside it (the tree starts hidden to avoid a flash before this script runs).
  if (opened && !state.rail && window.innerWidth > 820) $('sidebar').classList.remove('hidden')
  await surfaceBrowserTab({ atLoad: true })
  if (curSpecial() === 'browser') {
    await refreshBrowserSessions()
    if (document.hasFocus()) takeKeys()
  }
  void loadProfile()
}

void init().catch(err => toast(t('toast.initError', { message: err.message })))
`
