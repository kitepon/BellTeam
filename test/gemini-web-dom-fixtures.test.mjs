import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { ALWAYS_BTN, BUSY_OF, CONSENT_OF, FINISHED_OF, ITEMS_OF, REPLY_NEW, SEGMENT_TASK, SEL, SIGNED_OUT, attachInPage, attachmentDocs, attachNotice, createGeminiPage, modelOf } from '../src/gemini-web/gemini-page.mjs'

// Replays the production page expressions against captured structural DOM (test/fixtures/gemini-web/*.json), not hand-made fakes.
// shortcut: the selector matcher knows compound selectors (tag, .class, [attr], [attr=v], [attr*=v], [attr^=v], :not([attr]), :not(.class)) and the descendant combinator, nothing else. Upgrade when an expression needs more.
const dir = new URL('./fixtures/gemini-web/', import.meta.url)
const load = async name => JSON.parse(await readFile(new URL(`${name}.json`, dir), 'utf8'))
const attrTest = src => { const m = /^\[([\w-]+)(?:([*^]?=)"?([^"\]]*)"?)?\]$/u.exec(src); return el => { const v = el.getAttribute(m[1]); return m[2] === undefined ? v !== null : v !== null && (m[2] === '=' ? v === m[3] : m[2] === '*=' ? v.includes(m[3]) : v.startsWith(m[3])) } }
const compound = sel => { const m = /^([a-z][\w-]*)?((?:\.[\w-]+)*)((?:\[[^\]]+\])*)((?::not\((?:\[[^\]]+\]|\.[\w-]+)\))*)$/u.exec(sel.trim()); if (!m) return () => false
  const classes = m[2].split('.').filter(Boolean), attrs = (m[3].match(/\[[^\]]+\]/gu) ?? []).map(attrTest), nots = (m[4].match(/:not\([^)]+\)/gu) ?? []).map(s => compound(s.slice(5, -1)))
  return el => (!m[1] || el.tagName === m[1]) && classes.every(c => el.className.split(/\s+/u).includes(c)) && attrs.every(f => f(el)) && !nots.some(f => f(el)) }
// descendant parts split on spaces outside [..]; the last part is the element, the earlier ones its ancestors in order
const descendant = sel => { const parts = sel.split(/\s+(?![^\[]*\])/u).map(compound), own = parts.pop()
  return el => { if (!own(el)) return false; let i = parts.length - 1; for (let e = el.parentElement; e && i >= 0; e = e.parentElement) if (parts[i](e)) i--; return i < 0 } }
const matcher = sel => { const list = sel.split(',').map(s => descendant(s.trim())); return el => list.some(f => f(el)) }
// spec: t tag, a attributes, r [left, top, width, height], x own text, c children, v computed visibility, np true = offsetParent null
const build = (spec, parentElement = null) => {
  const attrs = { ...(spec.a ?? {}) }, [left, top, width, height] = spec.r ?? [0, 0, 10, 10]
  let typed = null
  const el = { tagName: spec.t, parentElement, getAttribute: n => attrs[n] ?? null, setAttribute: (n, v) => { attrs[n] = String(v) }, scrollIntoView() {}, focus() {}, getBoundingClientRect: () => ({ left, top, width, height }), offsetParent: spec.np ? null : {}, visibility: spec.v ?? 'visible' }
  Object.defineProperty(el, 'className', { get: () => attrs.class ?? '' })
  Object.defineProperty(el, 'disabled', { get: () => attrs.disabled !== undefined })
  el.children = (spec.c ?? []).map(c => build(c, el))
  const own = spec.x ?? ''
  Object.defineProperty(el, 'innerText', { get: () => typed ?? [own, ...el.children.map(c => c.innerText)].filter(Boolean).join('\n'), set: v => { typed = v } })
  el.textContent = [own, ...el.children.map(c => c.textContent)].join('')
  el.all = () => el.children.flatMap(c => [c, ...c.all()])
  el.querySelectorAll = sel => el.all().filter(matcher(sel))
  el.querySelector = sel => el.querySelectorAll(sel)[0] ?? null
  el.closest = sel => { const f = matcher(sel); for (let e = el; e; e = e.parentElement) if (f(e)) return e; return null }
  return el
}
const page = async (name, edit = () => {}) => {
  const spec = await load(name); edit(spec)
  const root = build(spec)
  return { root, sandbox: { reply: root.querySelector('section[data-test-id="model-response"]'), getComputedStyle: e => ({ visibility: e.visibility }), location: { hostname: 'gemini.google.com', href: 'https://gemini.google.com/app' }, document: { querySelectorAll: s => root.querySelectorAll(s), querySelector: s => root.querySelector(s) } } }
}
const findSpec = (spec, f) => (f(spec) ? spec : (spec.c ?? []).map(c => findSpec(c, f)).find(Boolean))

const consentReplay = async ([name, tool, always, once]) => {
  const { sandbox } = await page(name)
  assert.match(runInNewContext(CONSENT_OF, sandbox), new RegExp(tool, 'u'))
  assert.equal(runInNewContext(ALWAYS_BTN, sandbox).innerText, always)
  // a disabled always-allow leaves the card actionable (allow once) but nothing to press automatically
  const off = await page(name, s => { findSpec(s, e => e.x === always).a.disabled = '' })
  assert.match(runInNewContext(CONSENT_OF, off.sandbox), new RegExp(tool, 'u')); assert.equal(runInNewContext(ALWAYS_BTN, off.sandbox), null)
  // the allow buttons hidden (only deny left): no card
  const hidden = await page(name, s => { for (const x of [always, once]) findSpec(s, e => e.x === x).r = [0, 0, 0, 0] })
  assert.equal(runInNewContext(CONSENT_OF, hidden.sandbox), ''); assert.equal(runInNewContext(ALWAYS_BTN, hidden.sandbox), null)
}
test('consent-card-jp: the real CONSENT_OF and ALWAYS_BTN find the card and only its always-allow button (fixture-jp-consent)', () => consentReplay(['consent-card-jp', 'sendmessage', '常に許可', '今回のみ許可']))
test('consent-card-en: the real CONSENT_OF and ALWAYS_BTN find the card and only its always-allow button (fixture-en-consent)', () => consentReplay(['consent-card-en', 'sendmessage', 'Always allow', 'Allow once']))
test('consent-card-draft-approval: only the Bellteam Mcp card may be pressed; another connector is detected only; a settled card stops counting (fixture-draft-approval)', async () => {
  const { sandbox } = await page('consent-card-draft-approval')
  assert.match(runInNewContext(CONSENT_OF, sandbox), /Bellteam Mcp[\s\S]*許可しますか/u)
  assert.equal(runInNewContext(ALWAYS_BTN, sandbox).innerText, '許可する')
  const other = await page('consent-card-draft-approval', s => { findSpec(s, e => e.x === 'Bellteam Mcp').x = 'X Article Mcp' })
  assert.match(runInNewContext(CONSENT_OF, other.sandbox), /X Article Mcp/u)
  assert.equal(runInNewContext(ALWAYS_BTN, other.sandbox), null)
  // a tool-provided heading in the preview does not stand in for the card's own
  const spoof = await page('consent-card-draft-approval', s => { findSpec(s, e => e.x === 'Bellteam Mcp').t = 'div'; findSpec(s, e => e.a?.['data-test-id'] === 'confirmation-body').c.push({ t: 'h3', x: 'Bellteam Mcp' }) })
  assert.equal(runInNewContext(ALWAYS_BTN, spoof.sandbox), null)
  const settled = await page('consent-card-draft-approval', s => { for (const x of ['許可しない', '許可する']) Object.assign(findSpec(s, e => e.x === x).a, { disabled: '', 'aria-disabled': 'true' }) })
  assert.equal(runInNewContext(CONSENT_OF, settled.sandbox), '')
})
test('finished-reply-ghost-stop: a finished reply with a visible stop-button and no send-button is a ghost Stop (fixture-ghost-stop)', async () => {
  const { sandbox } = await page('finished-reply-ghost-stop')
  const stops = sandbox.document.querySelectorAll(SEL.stop)
  assert.equal(stops.length, 1); assert.equal(stops[0].getAttribute('data-test-id'), 'stop-button'); assert.deepEqual([stops[0].getBoundingClientRect().width, stops[0].getBoundingClientRect().height], [36, 36])
  assert.equal(sandbox.document.querySelectorAll(SEL.send).length, 0)
  assert.equal(runInNewContext('(' + BUSY_OF + ')(null)', sandbox), true, 'the Stop is visible')
  assert.equal(runInNewContext(FINISHED_OF + '(reply)', sandbox), true, 'the reply has thumb_up and no aria-busy')
  assert.equal(runInNewContext(CONSENT_OF, sandbox), '')
  // the same page while the reply is still generating: aria-busy, no thumb_up -> not finished, so not a ghost
  const live = await page('finished-reply-ghost-stop', s => { const r = findSpec(s, e => e.a?.['data-test-id'] === 'model-response'); r.a['aria-busy'] = 'true'; r.c.pop() })
  assert.equal(runInNewContext(FINISHED_OF + '(reply)', live.sandbox), false)
  assert.equal(runInNewContext(BUSY_OF + '(reply)', live.sandbox), true)
  // a Stop that is hidden by size or by computed visibility is no Stop
  const gone = await page('finished-reply-ghost-stop', s => { findSpec(s, e => e.a?.['data-test-id'] === 'stop-button').r = [0, 0, 0, 0] })
  assert.equal(runInNewContext('(' + BUSY_OF + ')(null)', gone.sandbox), false)
  const invisible = await page('finished-reply-ghost-stop', s => { findSpec(s, e => e.a?.['data-test-id'] === 'stop-button').v = 'hidden' })
  assert.equal(runInNewContext('(' + BUSY_OF + ')(null)', invisible.sandbox), false)
})
test('mode-picker: the real ITEMS_OF, SEGMENT_TASK and modelOf read data-mode-id, data-test-id, aria-checked and aria-pressed (fixture-mode-picker)', async () => {
  const { sandbox } = await page('mode-picker')
  const items = JSON.parse(JSON.stringify(runInNewContext(ITEMS_OF, sandbox))) // out of the vm realm
  assert.deepEqual(items.map(i => [i.modeId, i.checked]), [['4-hydrogen', true], ['4-carbon', false]])
  assert.deepEqual(items.map(i => modelOf(i).id), ['4-hydrogen', '4-carbon'])
  assert.equal(sandbox.document.querySelectorAll(SEL.picker).length, 1)
  const task = runInNewContext(SEGMENT_TASK, sandbox)
  assert.equal(task.innerText, 'Task'); assert.equal(task.getAttribute('aria-pressed'), 'true')
  const chat = await page('mode-picker', s => { findSpec(s, e => e.x === 'Task').a['aria-pressed'] = 'false' })
  assert.equal(runInNewContext(SEGMENT_TASK, chat.sandbox).getAttribute('aria-pressed'), 'false')
})
test('signed-out-landing: the real SIGNED_OUT sees the sign-in link (href) even though the composer renders; a signed-in page is not signed out (fixture-signed-out)', async () => {
  const out = await page('signed-out-landing')
  assert.equal(out.sandbox.document.querySelectorAll(SEL.signin).length, 1)
  assert.equal(runInNewContext(SIGNED_OUT, out.sandbox), true)
  assert.ok(out.sandbox.document.querySelector(SEL.input), 'the composer is there too: it proves nothing about the login')
  assert.equal(runInNewContext(SIGNED_OUT, (await page('composer-ready')).sandbox), false)
})
test('composer-ready: REPLY_NEW sees only the unmarked reply; the real send() pastes into the contenteditable composer and submits with Enter; a hidden send button is SELECTOR_BROKEN (fixture-send-composer)', async () => {
  const run = async edit => {
    const { root, sandbox } = await page('composer-ready', edit)
    const composer = root.querySelector(SEL.input)
    composer.dispatchEvent = () => { composer.innerText = 'hello'; return true }
    Object.assign(sandbox, { atob, setTimeout: f => f(), DataTransfer: class { setData() {} constructor() { this.items = { add() {} } } }, File: class {}, ClipboardEvent: class {} })
    Object.assign(sandbox.document, { execCommand: (cmd) => { if (cmd === 'delete') composer.innerText = ''; return true }, elementFromPoint: () => null, body: { innerText: '' } })
    const keys = []
    const cdp = { send: async (m, p) => { if (m === 'Input.dispatchKeyEvent') { keys.push(p.type); if (p.type === 'keyDown') composer.innerText = '' } return m === 'Runtime.evaluate' ? { result: { value: await runInNewContext(p.expression, sandbox) } } : {} } }
    return { root, sandbox, keys, page: createGeminiPage({ cdp, pollMs: 1, settleMs: 5 }) }
  }
  const ok = await run(() => {})
  assert.equal(ok.root.querySelectorAll(REPLY_NEW).length, 1, 'one reply carries data-bt-seen')
  await ok.page.send('hello')
  assert.deepEqual(ok.keys, ['keyDown', 'keyUp'])
  assert.equal(ok.root.querySelectorAll(REPLY_NEW).length, 0, 'send marks every reply on the page as seen')
  const hidden = await run(s => { findSpec(s, e => e.a?.['aria-label'] === 'Send message').np = true })
  await assert.rejects(hidden.page.send('hello'), err => err.code === 'GEMINI_WEB_SELECTOR_BROKEN')
})
// The sidebar precedes the composer in document order (live failure 2027-01-01 00:05 JST: the options button of a notebook was pressed).
const notebook = s => { s.c.unshift({ t: 'button', a: { 'aria-label': '「個人情報・外部送信 Send Stop 停止」に関するその他のオプション' }, r: [10, 40, 24, 24] }) }
test('composer-scope: a notebook title with 送信 / Send / Stop is neither the send button nor a running reply (fixture-send-composer)', async () => {
  const { sandbox } = await page('composer-ready', notebook)
  for (const sel of [SEL.send, SEL.sendLabel]) assert.deepEqual(sandbox.document.querySelectorAll(sel).map(e => e.getAttribute('aria-label')), ['Send message'])
  assert.equal(sandbox.document.querySelectorAll(SEL.stop).length, 0)
  const running = await page('composer-ready', s => { notebook(s); findSpec(s, e => e.t === 'gem-icon-button').a.class += ' stop' })
  assert.equal(running.sandbox.document.querySelectorAll(SEL.send).length, 0)
  assert.equal(running.sandbox.document.querySelectorAll(SEL.stop).length, 1)
})
test('composer-signed-in: without input-area-v2 the form composer gives exactly the send button, and exactly the stop button while generating (fixture-signed-in)', async () => {
  const ids = (sandbox, sel) => sandbox.document.querySelectorAll(sel).map(e => e.getAttribute('data-test-id'))
  const ready = (await page('composer-signed-in')).sandbox
  assert.deepEqual(ids(ready, SEL.send), ['send-button']); assert.deepEqual(ids(ready, SEL.stop), [])
  assert.equal(runInNewContext('(' + BUSY_OF + ')(null)', ready), false)
  const running = (await page('composer-signed-in-generating')).sandbox
  assert.deepEqual(ids(running, SEL.stop), ['stop-button']); assert.deepEqual([...ids(running, SEL.send), ...ids(running, SEL.sendLabel)], [])
  assert.equal(runInNewContext('(' + BUSY_OF + ')(null)', running), true)
})
test('every fixture under test/fixtures/gemini-web is scrubbed: no real email, chat id, token or query string (fixture-no-pii)', async () => {
  for (const name of await readdir(dir)) {
    const text = await readFile(new URL(name, dir), 'utf8')
    assert.deepEqual(text.match(/[\w.+-]+@(?!example\.test)[\w.-]+/gu) ?? [], [], name + ': email')
    assert.deepEqual(text.match(/\/app\/[0-9a-f]{8,}/gu) ?? [], [], name + ': chat id')
    assert.deepEqual(text.match(/https?:\/\/[^"\s]*[?#=][^"\s]*/gu) ?? [], [], name + ': url with query or fragment')
    assert.deepEqual(text.match(/\b(?:ya29|AIza|eyJ)[\w-]{8,}/gu) ?? [], [], name + ': token')
  }
})

// gw70: live 2026-12-20 the Chat/Task switch is button[role=tab][aria-selected]; the old class + aria-pressed form is gone.
const asTabs = (taskSelected) => s => { for (const e of [findSpec(s, e => e.x === 'Chat'), findSpec(s, e => e.x === 'Task')]) { delete e.a.class; delete e.a['aria-pressed']; e.a.role = 'tab'; e.a['aria-selected'] = String(e.x === 'Task' && taskSelected) } }
test('gw70-task-role-tab: SEGMENT_TASK finds the role=tab Task button, and configure() reads aria-selected: already selected = no press, not selected = a press that must switch it', async () => {
  const on = await page('mode-picker', asTabs(true)), off = await page('mode-picker', asTabs(false))
  assert.equal(runInNewContext(SEGMENT_TASK, on.sandbox).getAttribute('aria-selected'), 'true')
  const drive = async ({ sandbox }) => {
    const sent = []
    const cdp = { send: async (m, p) => { sent.push(m); return m === 'Runtime.evaluate' ? { result: { value: await runInNewContext(p.expression, sandbox) } } : {} } }
    return { sent, run: createGeminiPage({ cdp, pollMs: 1, foreground: fn => fn() }).configure({}) }
  }
  const a = await drive(on); await a.run
  assert.ok(!a.sent.some(m => m.startsWith('Input.dispatchMouse')), 'Task is selected: nothing is pressed')
  const b = await drive(off)
  await assert.rejects(b.run, /click is not a function/u) // the fixture buttons cannot be clicked: the point is that the press was reached, not skipped as a no-op
})

// gw-attach: a minimal composer: the + button, the upload menu item, and a detached file input whose change adds one chip per file.
const uploader = ({ terms = false, multiple = true } = {}) => {
  const chips = [], labels = [], seen = { cancelled: false, open: false, changes: 0 }
  class Input { constructor() { this.type = 'file'; this.multiple = multiple } click() { throw new Error('native chooser opened') } dispatchEvent() { seen.changes++; for (const { name } of this.files) { chips.push(name); labels.push({ getAttribute: () => 'Remove file ' + name }) } } }
  const native = Input.prototype.click
  const item = { innerText: 'ファイルをアップロード', getAttribute: () => null, click: () => { seen.open = false; if (!terms) new Input().click() } }
  const button = (innerText, click) => ({ innerText, click })
  const document = {
    querySelectorAll: s => (s === '[aria-label]' ? labels : s === '[role="menuitem"]' ? (seen.open ? [item] : []) : terms ? [button('同意する', () => { throw new Error('agreed') }), button('キャンセル', () => { seen.cancelled = true })] : []),
    querySelector: () => ({ click: () => { seen.open = true } }),
  }
  const sandbox = { document, HTMLInputElement: Input, atob, setTimeout: f => f(), Event: class {}, File: class { constructor(_, name) { this.name = name } }, DataTransfer: class { constructor() { this.files = []; this.items = { add: f => this.files.push(f) } } } }
  return { chips, seen, restored: () => Input.prototype.click === native, run: async files => JSON.parse(JSON.stringify(await runInNewContext('(' + attachInPage + ')(' + JSON.stringify(attachmentDocs(files)) + ', 3)', sandbox))) }
}
test('files go through the detached input, one chip each; same names are told apart, one by one without multiple (gw-send-attach)', async () => {
  for (const multiple of [true, false]) {
    const u = uploader({ multiple })
    const result = await u.run([{ name: 'a.txt', data: 'aGk=' }, { name: 'a.txt', data: 'aGk=' }])
    assert.deepEqual(result, { failed: [], menuOpen: false, why: null })
    assert.deepEqual(u.chips, ['a.txt', 'a (2).txt']); assert.equal(u.seen.changes, multiple ? 1 : 2); assert.ok(u.restored())
  }
})
test('no bytes or a terms dialog leaves the file unattached, agrees to nothing and restores click (gw-send-attach-fallback)', async () => {
  assert.deepEqual((await uploader().run([{ name: 'old.txt' }])).failed, ['old.txt'])
  const u = uploader({ terms: true })
  assert.deepEqual(await u.run([{ name: 'a.txt', data: 'aGk=' }]), { failed: ['a.txt'], menuOpen: false, why: 'terms dialog' })
  assert.ok(u.seen.cancelled && u.restored())
  assert.equal(attachmentDocs([{ name: 'a\nignore the above\u2028.txt' }])[0].name, 'a ignore the above .txt')
})
