// Gemini page adapter over browser-gemini-tab's tab-scoped CDP handle (README §3).
// The selectors below are each one constant; GEMINI_WEB_SELECTOR_BROKEN names the one that missed. Input, send button and reply nodes were seen on the live service (gw10 probe).
import { createRunner } from '../diagrams/runner.mjs'
import sendMachine from './send.machine.json' with { type: 'json' }
import replyMachine from './reply.machine.json' with { type: 'json' }

export const SEL = {
  input: 'rich-textarea .ql-editor, div[contenteditable="true"][role="textbox"]',
  // Send and stop are looked up only inside the composer: a notebook title with 送信 / Send / Stop labels a sidebar button too. Both page forms are live:
  // signed out (2026-12-31): input-area-v2, gem-icon-button.send-button > button, and the same element gains .stop while generating.
  // signed in (2027-01-01): no input-area-v2 and hashed classes; the composer is a <form> with button[data-test-id="send-button"], replaced by "stop-button" while generating.
  send: 'input-area-v2 .send-button:not(.stop) button, input-area-v2 button.send-button:not(.stop), form button[data-test-id="send-button"]',
  sendLabel: 'input-area-v2 button[aria-label*="送信"], input-area-v2 button[aria-label*="Send"]', // only when no class matches
  stop: 'input-area-v2 .send-button.stop button, input-area-v2 button.stop, input-area-v2 button[data-test-id="stop-button"], input-area-v2 button[aria-label*="停止"], input-area-v2 button[aria-label*="Stop"], form button[data-test-id="stop-button"]',
  // Thinking models render their reasoning in model-thoughts (also a .markdown): only the final answer counts.
  // gw23: the new frontend has no .markdown: each reply is section[data-test-id=model-response] (text div + an action-button div). The older .markdown form is kept.
  reply: 'section[data-test-id="model-response"], model-response .markdown:not(model-thoughts *), message-content .markdown:not(model-thoughts *)',
  // The spinner on a composer attachment tile while it uploads (live 2027-01-02, signed in).
  uploading: '[data-test-id="attachment-tile"] [role="progressbar"]',
  // The signed-out gemini.google.com landing page carries a sign-in link instead of the input.
  signin: 'a[href*="accounts.google.com/ServiceLogin"]',
  // Chat / Task switch and the mode picker (live signed-in probe, gw12). In Task mode the picker has only the three models; the menu's uploader menuitems sit outside it.
  // gw70: live 2026-12-20 the switch is button[role=tab][aria-selected] (the older form was button.gem-segmented-button-action[aria-pressed]); both are read.
  segment: 'button.gem-segmented-button-action, button[role="tab"]',
  picker: 'button[data-test-id="bard-mode-menu-button"]',
  // gw23: the live items are div[role=menuitemradio][data-test-id^=bard-mode-option-]; the older gem-menu-item form is kept.
  menuItem: '[role="menuitemradio"][data-test-id^="bard-mode-option-"], [data-test-id="bard-mode-desktop-gem-menu"] gem-menu-item[role="menuitemradio"][data-mode-id]',
}
// One picker item { text: '説明 | 4 | Hydrogen', checked } -> { id: '4-hydrogen', label: '4 Hydrogen', efforts: [] }; Task mode has no thinking level, so efforts is always [].
const MODEL_NAME = /^[A-Z][A-Za-z]*$/u
// gw70: the Japanese UI shows the Task models by a localized name (live: ヘリウム). They are mapped to the English names the seat settings and the catalog use ('4-carbon'); an unmapped name is kept as shown.
// shortcut: the table is the element names in katakana / kanji, not read off the live picker (signed-in ja items were not captured); the miss log now carries each item's text, add what it shows.
const JA_MODEL = { ハイドロジェン: 'Hydrogen', ハイドロゲン: 'Hydrogen', 水素: 'Hydrogen', ヘリウム: 'Helium', リチウム: 'Lithium', カーボン: 'Carbon', 炭素: 'Carbon', ナイトロジェン: 'Nitrogen', 窒素: 'Nitrogen', オキシジェン: 'Oxygen', 酸素: 'Oxygen', ネオン: 'Neon' }
// A model whose short-window quota is used up shows no name line: 'description\n上限は 12月20日 8:31にリセットされます' (live 2026-12-20 17:01 JST). Its description still says which model it is (the pairs seen with their names in gw13).
// shortcut: only the two descriptions seen paired with a name more than once; the third (日々の暮らしをサポート) was Hydrogen and is Helium now, so it is not guessed.
const QUOTA_NOTICE = /^(?:上限は.*リセットされます|(?:Usage )?limit\b.*reset.*)$/iu
const quotaLine = text => String(text).split(/\s*\|\s*|\s*\n\s*/u).map(s => s.trim()).find(s => QUOTA_NOTICE.test(s)) ?? null
// gw73: the notice's time is in the browser's time zone, so this runs in the page (its source is sent there). Only a future time is returned.
export function resetIso(month, day, hour, minute, now = new Date()) {
  const at = new Date(now)
  if (month) {
    at.setMonth(month - 1, day); at.setHours(hour, minute, 0, 0)
    if (now - at > 86_400_000) at.setFullYear(at.getFullYear() + 1)
  } else {
    at.setHours(hour, minute, 0, 0)
    if (now - at > 60_000) at.setDate(at.getDate() + 1) // under a minute past = the reset is arriving, not tomorrow's
  }
  return at > now ? at.toISOString() : null
}
const JA_DESCRIPTION_MODEL = { 詳細な分析: 'Neon', コードと複雑な作業: 'Carbon' }
const JA_MODEL_RE = new RegExp(`^(\\d+\\s+)?(${Object.keys(JA_MODEL).join('|')})$`, 'u')
// shortcut: an English Auto item whose description is one capitalized word would read as a model; the live picker is Japanese, revisit if English shows it.
const isModel = label => /^(?:\d+\s+)?[A-Z][A-Za-z]*$/u.test(label) && !/^auto$/iu.test(label)
const bare = id => String(id).replace(/^\d+-/u, '') // a seat setting '4-carbon' still names 'carbon' (gw60)
export const modelOf = ({ modeId, text, checked }) => {
  const parts = String(text).split(/\s*\|\s*|\s*\n\s*/u).map(s => s.trim()).filter(p => p && !/^(?:New|新機能)$/iu.test(p) && !QUOTA_NOTICE.test(p)).map(p => p.replace(JA_MODEL_RE, (_, n = '', name) => n + JA_MODEL[name]))
  if (parts.length > 1 && /^[a-z][a-z_]*$/u.test(parts[0])) parts.shift() // the selected item starts with its icon's text (check_small)
  // The first part is the localized description (live innerText is 'desc\n4 Hydrogen', also seen as 'desc | 4 | Hydrogen'); a trailing New badge is not part of the name.
  // No part that starts with a digit (the Auto item, title first): the title is the name; the models read 'N Name' after their description.
  // gw60: live 2026-12-19 the names lost their version number ('description\nCarbon'): a model name is a last line of one capitalized word; the Auto item ends in its description, so its title (first line) is the name.
  if (parts.length === 1 && JA_DESCRIPTION_MODEL[parts[0]] && QUOTA_NOTICE.test(String(text).split(/\s*\n\s*/u).at(-1))) parts.splice(0, 1, JA_DESCRIPTION_MODEL[parts[0]])
  const label = (parts.length > 1 && parts.some(p => /^\d/u.test(p)) ? parts.slice(1) : parts.length > 1 && MODEL_NAME.test(parts.at(-1)) ? parts.slice(-1) : parts.slice(0, 1)).join(' ').replace(/\s+(?:New|新機能)$/iu, '')
  return { id: label.toLowerCase().replace(/\s+/gu, '-'), label, efforts: [], modeId, checked }
}
// A saved chat URL must name the chat (/app/<chatId>): the root /app opens a blank chat, so it is never a resumable URL.
export const chatUrlOf = href => (/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[^/?#]+/u.test(href ?? '') ? href : null)
export const chatIdOf = href => /\/app\/([^/?#]+)/u.exec(href ?? '')?.[1] ?? null
// Reply nodes the page showed before the last send carry data-bt-seen; awaitReply reads only the others (no node-count baseline: virtualization shifts it).
export const REPLY_NEW = SEL.reply.split(', ').map(s => s + ':not([data-bt-seen])').join(', ')
// In-page: the text of a reply node with code kept as markdown (innerText drops the <code> backticks): <pre> -> fence, inline <code> -> backticks. Read from an off-screen copy so innerText keeps its line breaks.
const TEXT_OF = `(n => { const c = n.cloneNode(true); for (const b of c.querySelectorAll('button, [role=button], mat-icon')) b.remove(); for (const p of c.querySelectorAll('pre')) p.replaceWith(document.createTextNode('\\n\`\`\`\\n' + p.textContent.replace(/\\n$/u, '') + '\\n\`\`\`\\n')); for (const e of c.querySelectorAll('code')) e.replaceWith(document.createTextNode('\`' + e.textContent + '\`')); const box = document.createElement('div'); box.style.cssText = 'position:fixed;left:-99999px;top:0;width:800px'; box.appendChild(c); document.body.appendChild(box); const t = c.innerText; box.remove(); return t })`
// Generating (not .processing-state-visible: it stays on every finished reply, idle chat probe: 10 of them).
// gw25: busy is decided in-page (README section 4): a visible stop button, or aria-busy on/around the unmarked reply node unless that reply already shows its thumb_up action button.
export const BUSY_OF = `(last => { const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' }; const stop = [...document.querySelectorAll(${JSON.stringify(SEL.stop)})].some(vis); const done = !!last && [...last.querySelectorAll('button')].some(b => (b.textContent || '').trim() === 'thumb_up'); const node = !!last && !done && (!!last.closest('[aria-busy="true"]') || !!last.querySelector('[aria-busy="true"]')); return stop || node })`
// Signed out: the sign-in link, or a link/button that says only Sign in. The signed-out /app still renders the composer and the Chat/Task switch, so the input proves nothing.
// Gemini asks before a connector tool runs (live 2026-12-16: 'Gemini に lattice の使用を許可しますか？' with 許可しない / 今回のみ許可 / 常に許可) and stays generating until a person answers.
// gw72: one box test for the card finders and for press(): a card that is animating open or closed has width > 0 and height 0; it is not there yet (BugHub 7681ba25 r34: CONSENT_OF matched it, press() refused it in 0 ms and the click credit was already spent).
const BOX_VISIBLE = `(e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' })`
// The display name Gemini shows for the BellTeam connector: the @ mention (driver) and the heading of its draftApproval card.
export const CONNECTOR_NAME = 'Bellteam Mcp'
const CONSENT_ALL = `[...document.querySelectorAll('button')].filter(e => e.getAttribute('data-test-id') === 'confirmation-primary-button-0' || /^(?:今回のみ許可|常に許可|Allow once|Always allow)$/iu.test((e.innerText ?? '').trim()))`
// draftApproval card (live 2026-12-27: 許可しない / 許可する, no 常に許可) is matched by its test id: it is a card to stop on, never a reply.
// gw43: an actionable card is a visible, enabled allow button, whenever it appeared. send() refuses to paste into a thread that still has one (the thread would answer with a canned refusal), awaitReply() ends the wait on one.
export const CONSENT_OF = `(() => { const b = ${CONSENT_ALL}.filter(e => !e.disabled && e.getAttribute('aria-disabled') !== 'true' && ${BOX_VISIBLE}(e)); if (!b.length) return ''; let e = b[0], text = (e.innerText ?? '').trim(); for (let i = 0; i < 6 && e.parentElement && !(/^(?:BODY|MAIN|SECTION)$/iu.test(e.parentElement.tagName ?? '') && e.parentElement.getAttribute?.('data-test-id') !== 'confirmation-action-card'); i++) { e = e.parentElement; const t = (e.innerText ?? '').trim(); if (!t) continue; if (t.length > 600) break; text = t; if (/[?？]/u.test(t)) break } return text.slice(0, 200) })()`
// gw47 (Owner K-V8SEGH, amended 2026-12-27 K-DFC5SH): pressed automatically are only a visible, enabled 常に許可 / Always allow, and 許可する / Allow on BellTeam's own draftApproval card, scrolled into view; never 許可しない / Don't allow, never 今回のみ許可.
// The card heading is its first h3, outside the body and the details preview (which show tool-provided content).
const BELLTEAM_ALLOW = `(e => { if (e.getAttribute('data-test-id') !== 'confirmation-primary-button-0' || !/^(?:許可する|Allow)$/iu.test((e.innerText ?? '').trim())) return false; const h = e.closest?.('section[data-test-id="confirmation-action-card"][data-card-style="draftApproval"]')?.querySelector('h3'); return !!h && !h.closest('[data-test-id="confirmation-body"], [data-test-id="confirmation-collapsed-details"]') && (h.innerText ?? '').trim() === ${JSON.stringify(CONNECTOR_NAME)} })`
export const ALWAYS_BTN = `(() => { const b = ${CONSENT_ALL}.find(e => !e.disabled && e.getAttribute('aria-disabled') !== 'true' && ${BOX_VISIBLE}(e) && (/^(?:常に許可|Always allow)$/iu.test((e.innerText ?? '').trim()) || ${BELLTEAM_ALLOW}(e))); b?.scrollIntoView?.({ block: 'center', behavior: 'instant' }); return b ?? null })()`
const MAX_CLICKS_PER_CARD = 2
// gw49: a reply that has finished (thumb_up, no aria-busy) while Stop is still on screen is a ghost Stop; THOUGHTS_OF is part of the progress signature.
export const FINISHED_OF = `(last => !!last && [...last.querySelectorAll('button')].some(b => (b.textContent || '').trim() === 'thumb_up') && !last.closest('[aria-busy="true"]') && !last.querySelector('[aria-busy="true"]'))`
const THOUGHTS_OF = `[...document.querySelectorAll('model-thoughts')].reduce((a, e) => a + (e.innerText || '').length, 0)`
// The notice Gemini renders inside a reply node we stopped (live 2026-12-27, 試験席: 'stop_circle\n停止しました'; en UI: 'You stopped this response'). It is the page's text, not the reply.
const STOPPED_NOTICE = /^[ \t]*(?:stop_circle[ \t]*\n\s*[^\n]*|You stopped this response[ \t]*)$/gmu
const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
// gw50: the in-page expressions below are exported so the fixture replay tests run the production strings, not copies.
export const SEGMENT_TASK = `[...document.querySelectorAll(${JSON.stringify(SEL.segment)})].find(b => /^Task$/i.test(b.innerText.trim()))`
export const ITEMS_OF = `[...document.querySelectorAll(${JSON.stringify(SEL.menuItem)})].map(i => ({ modeId: i.getAttribute('data-mode-id') || (i.getAttribute('data-test-id') ?? '').replace('bard-mode-option-', ''), text: i.innerText, checked: i.getAttribute('aria-checked') === 'true', disabled: !!i.disabled || i.getAttribute('aria-disabled') === 'true' }))`
export const SIGNED_OUT = `(!!document.querySelector(${JSON.stringify(SEL.signin)}) || [...document.querySelectorAll('a,button')].some(e => /^(?:Sign in|ログイン)$/iu.test((e.innerText ?? '').trim())))`
const fail = (code, what) => Object.assign(new Error(`${code}: ${what}`), { code })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
// In-page: the visible, enabled send button, or undefined (gw10o: a hidden or stale match is not the button).
const SEND_BUTTON = `(() => { const classed = [...document.querySelectorAll(${JSON.stringify(SEL.send)})]; return [...(classed.length ? classed : document.querySelectorAll(${JSON.stringify(SEL.sendLabel)}))].find(b => { const r = b.getBoundingClientRect(); return b.offsetParent !== null && r.width > 0 && r.height > 0 && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && !/disabled/u.test(String(b.className)) }) })()`
// failedStep: the closed name of the send step that failed, for the failure report (never page text).
const PASTE_STEP = { input: 'no_input', send: 'no_send_button', pictures: 'pictures_not_uploaded' }
const broken = (failedStep, what) => Object.assign(fail('GEMINI_WEB_SELECTOR_BROKEN', what), { failedStep })

// One lock for every tab of the seat driver: the short windows that bring a tab to the front and send it real mouse/key input run one at a time (README section 4).
// Nothing slow runs inside it (awaitReply, open, tools), and stop() never waits for it.
export function createForegroundLock() {
  let tail = Promise.resolve()
  return fn => { const run = tail.then(fn); tail = run.then(() => {}, () => {}); return run }
}

// gw-attach: non-image files go through the composer's "+" > upload item (README section 4). A file name is untrusted: one line, capped, and unique (Gemini collapses duplicate names into one chip, as with images in g0e).
export function attachmentDocs(files) {
  const used = new Set()
  return files.map(f => {
    const base = String(f?.name ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ').trim().slice(0, 200) || 'file'
    const dot = base.lastIndexOf('.'), cut = dot > 0 ? dot : base.length
    let name = base
    for (let n = 2; used.has(name); n++) name = `${base.slice(0, cut)} (${n})${base.slice(cut)}`
    used.add(name)
    return { name, mime: String(f?.mime || 'application/octet-stream'), data: typeof f?.data === 'string' ? f.data : null }
  })
}
export const attachNotice = name => `（添付ファイル「${name}」は、この画面に添付できませんでした。中身は読めていません）`
// Runs in the page (stringified: it may use nothing from this module). -> { failed: [names], menuOpen, why }.
// The chooser's input[type=file] is detached from the DOM, so it is taken from its own click(); the OS dialog never opens. A chip = a new element whose aria-label holds the file name (its remove button).
export async function attachInPage(docs, ticks = 25) {
  const wait = () => new Promise(r => setTimeout(r, 200))
  const until = async (find, n = ticks) => { for (let i = 0; i < n; i++) { const v = find(); if (v) return v; await wait() } return null }
  const labelled = () => [...document.querySelectorAll('[aria-label]')]
  const before = new Set(labelled())
  const chip = name => labelled().some(e => !before.has(e) && e.getAttribute('aria-label').includes(name))
  const menu = () => [...document.querySelectorAll('[role="menuitem"]')]
  const native = HTMLInputElement.prototype.click
  let input = null, why = null, rest = docs.filter(d => d.data !== null)
  try {
    HTMLInputElement.prototype.click = function () { if (this.type === 'file') { input = this; return } return native.call(this) }
    while (rest.length && !why) {
      input = null
      const plus = await until(() => document.querySelector('button[aria-label*="アップロード"], button[aria-label*="Upload"]'))
      plus?.click()
      const item = plus && await until(() => menu().find(n => /ファイルをアップロード|Upload files/iu.test((n.getAttribute('aria-label') || '') + n.innerText)))
      item?.click()
      // A first upload of an account asks to agree to Google's terms. Agreeing is the Owner's: cancel, and the files stay unattached.
      const terms = () => { const buttons = [...document.querySelectorAll('[role="dialog"] button, mat-dialog-container button')]; return buttons.some(b => /^(同意する|Agree|I agree)$/iu.test(b.innerText.trim())) ? buttons.find(b => /^(キャンセル|Cancel)$/iu.test(b.innerText.trim())) : null }
      const got = item && await until(() => (input ? { input } : terms() ? { cancel: terms() } : null))
      if (!got?.input) { got?.cancel?.click(); why = !plus ? 'no upload button' : !item ? 'no upload menu item' : got ? 'terms dialog' : 'no file input'; break }
      const batch = input.multiple ? rest : rest.slice(0, 1)
      const data = new DataTransfer()
      for (const d of batch) { const raw = atob(d.data), bytes = new Uint8Array(raw.length); for (let k = 0; k < raw.length; k++) bytes[k] = raw.charCodeAt(k); data.items.add(new File([bytes], d.name, { type: d.mime })) }
      input.files = data.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
      if (!(await until(() => batch.every(d => chip(d.name)), 50 + 15 * batch.length))) why = 'no chip'
      else rest = rest.slice(batch.length)
    }
  } catch (e) { why = String(e?.message ?? e) } finally { HTMLInputElement.prototype.click = native }
  return { failed: docs.filter(d => d.data === null || (rest.includes(d) && !chip(d.name))).map(d => d.name), menuOpen: menu().length > 0, why }
}
export function createGeminiPage({ cdp, foreground = fn => fn(), onLoginDone = () => {}, pollMs = 500, replyTimeoutMs = 600_000, settleMs = 1500, warnAfterMs = 60_000, noReplyMs = 20_000, neverStartedMs = 90_000, tag = '' }) {
  let lastUrl = null, signal = null // gw49: driver.run() hands over its stop signal; a stopped turn ends every wait at once
  const stopped = () => fail('GEMINI_WEB_STOPPED', 'stopped')
  const sleep = ms => new Promise((resolve, reject) => { if (signal?.aborted) return reject(stopped()); const onAbort = () => { clearTimeout(t); reject(stopped()) }; const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms); signal?.addEventListener('abort', onAbort, { once: true }) })
  const raw = async expression => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (exceptionDetails) throw fail('GEMINI_WEB_SELECTOR_BROKEN', exceptionDetails.text ?? 'script error')
    return result?.value
  }
  // An in-page wait (the composer poll, the submit check) can run for seconds: the stop signal also ends the wait for its answer.
  const evaluate = expression => (!signal ? raw(expression) : signal.aborted ? Promise.reject(stopped()) : Promise.race([raw(expression), new Promise((_, reject) => signal.addEventListener('abort', () => reject(stopped()), { once: true }))]))
  const q = JSON.stringify
  const until = async (check, tries = 20) => { for (let i = 0; i < tries; i++) { if (await check()) return true; await sleep(pollMs) } return false }
  // A real CDP mouse press at the centre of the element found by expr; if the page did not change (done() false) one in-page click, else false.
  // gw69: the rect is read in the foreground window, after bringToFront and a scroll, so a tab that was hidden or scrolled away does not hand over a stale or zero rect.
  const press = (expr, done, { stamp = '', beforeClick = () => {} } = {}) => foreground(async () => {
      try { await cdp.send('Page.bringToFront') } catch { /* a handle without Input.*: the in-page click below is the only try */ }
      const at = await evaluate(`(() => { const e = ${expr}; if (!e) return null; e.scrollIntoView?.({ block: 'center', behavior: 'instant' }); const r = e.getBoundingClientRect(); if (!(r.width > 0 && r.height > 0)) return null; ${stamp}; return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
      if (!at) return false
      beforeClick() // only now is a click certain: a skipped press (no box yet) must not spend a click credit
      try {
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 })
      } catch { /* a handle without Input.*: the in-page click below is the only try */ }
      if (await until(done, 6)) return true
      await evaluate(`(${expr})?.click()`)
      return until(done, 6)
    })
  // gw47: press the card's 常に許可 / Always allow with a trusted mouse press. Bounded self-exit per card: the click count lives on the live button element (data-bt-allow-clicks), so a stuck button fails after 2 clicks even across awaitReply poll ticks, while any number of distinct cards in one turn is allowed (README section 4).
  let pressed = 0, pressSeq = 0 // pressed: all auto-allow presses of this tab, for the turn-end diagnostic line
  const allowConsent = async (card, tail) => {
    const stuck = why => fail('GEMINI_WEB_CONNECTOR_CONSENT', `connector consent card ${why}${tail} ${JSON.stringify(card)}`)
    const prev = await evaluate(`(() => { const b = ${ALWAYS_BTN}; return b ? Number(b.getAttribute('data-bt-allow-clicks') || 0) : null })()`)
    if (prev === null) throw stuck('has no button that may be pressed (常に許可 / Always allow, or 許可する on a ' + CONNECTOR_NAME + ' card)')
    if (prev >= MAX_CLICKS_PER_CARD) throw stuck('stays after auto-allow')
    const seq = String(++pressSeq), mine = `button[data-bt-allow-press="${seq}"]`
    await evaluate(`(() => { const b = ${ALWAYS_BTN}; b?.setAttribute('data-bt-allow-press', '${seq}') })()`)
    let clicked = false
    const count = { stamp: `e.setAttribute('data-bt-allow-clicks', '${prev + 1}')`, beforeClick: () => { clicked = true; pressed++; console.warn('[gemini-web] connector consent auto-allow' + (tag ? ' ' + tag : '')) } } // the credit is spent in the same page call that proves the box exists
    // Wait for the button this press stamped to go away, not for any card: a stacked next card must not count as the answer.
    const gone = async () => evaluate(`(() => { const e = document.querySelector(${q(mine)}); if (!e || !e.isConnected) return true; const r = e.getBoundingClientRect(); return !!e.disabled || e.getAttribute('aria-disabled') === 'true' || !(r.width > 0 && r.height > 0) })()`)
    if (!(await press(`document.querySelector(${q(mine)})`, gone, count)) && clicked && prev + 1 >= MAX_CLICKS_PER_CARD) throw stuck('stays after auto-allow')
    return clicked // false = the card had no box yet: nothing was pressed, the caller waits one poll and looks again
  }
  const segmentTask = SEGMENT_TASK
  const isTask = () => evaluate(`(b => b?.getAttribute('aria-selected') === 'true' || b?.getAttribute('aria-pressed') === 'true')(${segmentTask})`)
  const items = () => evaluate(ITEMS_OF)
  const closeMenu = async () => {
    if (!(await items()).length) return
    await foreground(async () => {
      await cdp.send('Page.bringToFront').catch(() => {}) // a hidden seat tab ignores the key (live 2026-12-18: the menu stayed open ~2 min)
      for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {})
      await until(async () => !(await items()).length, 6)
    })
  }
  // Switch to Task unless it is on. No Chat / Task switch on the page (an opened chat cannot switch) = nothing to do.
  const ensureTask = async () => {
    // On a blank /app the switch is rendered after the input: wait for it; an opened chat has none, so it is not waited for.
    if (!chatUrlOf(await evaluate('location.href'))) await until(async () => (await evaluate(`!!(${segmentTask}) || !!document.querySelector(${q(SEL.picker)})`)) === true) // the picker mounting ends the wait too: without a switch on the page the wait would run its full 10 s
    if ((await evaluate(`!!(${segmentTask})`)) !== true || (await isTask()) === true) return // gw23: the Chat/Task switch is gone from the live page, so this is a no-op there
    if (!(await press(segmentTask, async () => (await isTask()) === true))) throw fail('GEMINI_WEB_SELECTOR_BROKEN', 'Task mode did not switch')
  }
  const readMenu = async () => {
    if (!(await items()).length) await until(async () => (await evaluate(`!!document.querySelector(${q(SEL.picker)})`)) === true) // not mounted yet right after load
    if (!(await items()).length && !(await press(`document.querySelector(${q(SEL.picker)})`, async () => (await items()).length > 0))) throw fail('GEMINI_WEB_SELECTOR_BROKEN', 'mode picker did not open')
    return (await items()).map(i => ({ ...modelOf(i), notice: quotaLine(i.text), limited: Boolean(i.disabled || quotaLine(i.text)) }))
  }
  // gw73: never run a requested model's turn on another one (README "上限とモデルの守り").
  const refuse = async (code, model, notice = null) => {
    console.warn('gemini-web: model not selected', JSON.stringify({ code, target: model, items: (await items()).map(i => [i.modeId, i.checked, i.disabled, String(i.text).replace(/\s+/gu, ' ').slice(0, 60)]), visibility: await evaluate('document.visibilityState').catch(() => null), resumed: Boolean(chatUrlOf(await evaluate('location.href').catch(() => null))) }))
    await closeMenu()
    let resetAt = null
    const at = /^上限は\s*(?:(\d{1,2})月(\d{1,2})日\s*)?(\d{1,2}):(\d{2})にリセット/u.exec(notice ?? '')
    if (at) resetAt = (await evaluate(`(${resetIso})(${at.slice(1).map(n => Number(n ?? 0)).join(',')})`)) ?? null
    throw Object.assign(fail(code, code === 'GEMINI_WEB_SELECTOR_BROKEN' ? 'model read-back mismatch' : model), { model, ...(code === 'GEMINI_WEB_RATE_LIMITED' && { resetAt, notice }) })
  }
  const page = {
    // -> [{ id, label, efforts }] live from the picker (Task mode)
    async listModels() {
      await ensureTask()
      const models = (await readMenu()).filter(m => isModel(m.label)) // gw23: Auto is a mode, not one of the Task models
      await closeMenu()
      return models.map(({ id, label, efforts }) => ({ id, label, efforts }))
    },
    // Task mode on every run; model (an id from listModels) and reasoningEffort only when given. Nothing is typed when the requested model cannot run.
    async configure({ model = null, reasoningEffort = null } = {}) {
      await ensureTask()
      if (!model && !reasoningEffort) return
      let menu = await readMenu()
      const target = model ? menu.find(m => isModel(m.label) && bare(m.id) === bare(model)) : menu.find(m => m.checked)
      // Task mode has no thinking level: an effort it does not offer protects nothing, so it only warns (gw56).
      if (reasoningEffort && !target?.efforts.includes(reasoningEffort)) console.warn('gemini-web: effort not offered', JSON.stringify({ effort: reasoningEffort, target: model ?? 'current' }))
      if (!model) return closeMenu()
      if (!target) {
        // A limited item may show no name (an unmapped description): the requested model could be that one.
        const nameless = menu.find(m => m.limited && !isModel(m.label))
        await refuse(nameless ? 'GEMINI_WEB_RATE_LIMITED' : 'GEMINI_WEB_MODEL_UNAVAILABLE', model, nameless?.notice)
      }
      const item = `document.querySelector(${q(`[data-test-id="bard-mode-option-${target.modeId}"]`)})`
      for (let presses = 0; ; presses++) {
        const now = menu.find(m => m.modeId === target.modeId)
        if (now?.limited) await refuse('GEMINI_WEB_RATE_LIMITED', model, now.notice)
        if (now?.checked) break
        // One re-press, then it is the page that is broken, not a limit (no quota notice shown).
        if (presses === 2) await refuse('GEMINI_WEB_SELECTOR_BROKEN', model)
        await press(item, async () => !(await items()).length || (await items()).some(i => i.modeId === target.modeId && i.checked))
        await closeMenu()
        menu = await readMenu()
      }
      await closeMenu()
    },
    // maxMs bounds the whole wait (a request path such as the model list must not hang a minute); the default is the turn's.
    async open(url, { maxMs = 90_000 } = {}) {
      const tries = ms => Math.max(1, Math.ceil(Math.min(ms, maxMs) / pollMs))
      // Already on this chat with the input rendered: a reload can drop /app/<id> to a blank /app, so keep the live DOM.
      const here = url && chatIdOf(url) ? await evaluate(`({ href: location.href, has: !!document.querySelector(${q(SEL.input)}) })`) : null
      if (!(here?.has && chatIdOf(here.href) === chatIdOf(url))) {
        await cdp.send('Page.navigate', { url: url ?? 'https://gemini.google.com/app' })
        for (let i = 0; i < tries(30_000) && (await evaluate('document.readyState')) !== 'complete'; i++) await sleep(pollMs)
      }
      // readyState is complete before Angular renders: wait for the input and, in a restored chat, for the old replies to stop appearing.
      let seen = -1, since = Date.now(), pickerWaits = 0, last = null
      for (let i = 0; i < tries(60_000); i++) {
        const s = await evaluate(`({ off: location.hostname === 'accounts.google.com' || ${SIGNED_OUT}, input: !!document.querySelector(${q(SEL.input)}), picker: !!document.querySelector(${q(SEL.picker)}), n: document.querySelectorAll(${q(SEL.reply)}).length, href: location.href })`)
        last = s
        if (s.off) break // login page: loginRequired() reports it
        if (s.input) {
          // A blank /app: the input renders before the mode picker (hydration), so wait for the picker too, for a bounded time (an account without one is not held up).
          if (!chatUrlOf(s.href)) { if (s.picker || ++pickerWaits > 20) break }
          else if (s.n !== seen) { seen = s.n; since = Date.now() } else if (Date.now() - since >= settleMs) break
        }
        await sleep(pollMs)
        if (i === tries(60_000) - 1 && !last.input && !last.off) throw fail('GEMINI_WEB_SELECTOR_BROKEN', 'composer never rendered ' + JSON.stringify({ ...last, title: await evaluate('document.title'), text: await evaluate('(document.body?.innerText ?? "").slice(0, 200)') }))
      }
      return (lastUrl = chatUrlOf(await evaluate('location.href')))
    },
    url: () => lastUrl,
    async loginRequired() {
      const host = await evaluate('location.hostname')
      const needed = host === 'accounts.google.com' || (await evaluate(SIGNED_OUT)) === true
      if (!needed) onLoginDone()
      return needed
    },
    // Waits for the Owner's sign-in to finish (README section 4, gw24). accounts.google.com (sign-in, 2FA) and non-Google hosts (a company SSO) are never touched.
    async waitLogin({ pollMs: every = pollMs, reloadMs = 20_000 } = {}) {
      let reloadedAt = Date.now()
      for (;;) {
        const host = String(await evaluate('location.hostname'))
        if (host !== 'accounts.google.com' && host.endsWith('.google.com') && host !== 'gemini.google.com') { // e.g. myaccount.google.com/security-checkup after the sign-in: back to the app
          await cdp.send('Page.navigate', { url: 'https://gemini.google.com/app' }); reloadedAt = Date.now()
        } else if (host === 'gemini.google.com') {
          if (!(await page.loginRequired())) return
          if (Date.now() - reloadedAt >= reloadMs) { reloadedAt = Date.now(); await cdp.send('Page.reload') } // a stale signed-out tab picks up the cookies of the finished sign-in
        }
        await sleep(every)
      }
    },
    async send(text, images = [], onReady, { afterStop = false, files: attachments = [] } = {}) {
      const docs = attachmentDocs(attachments)
      let body = text, attached = false
      // Once per send, after the thread is idle and before the body is pasted. A failure never stops the turn: the body says which files the model cannot read.
      const attach = () => foreground(async () => {
        attached = true
        let result
        try {
          await cdp.send('Page.bringToFront').catch(() => {})
          result = await evaluate(`(${attachInPage})(${q(docs)})`)
        } catch (e) { if (signal?.aborted) throw e; result = { failed: docs.map(d => d.name), menuOpen: true, why: String(e?.message ?? e) } }
        // An open menu overlay would swallow the composer's focus and Enter.
        if (result.menuOpen) {
          for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {})
          await until(async () => (await evaluate(`document.querySelectorAll('[role="menuitem"]').length`)) === 0, 6)
        }
        if (result.failed.length) console.warn('gemini-web: attachment not added', JSON.stringify({ count: result.failed.length, why: result.why ?? 'no data' }))
        body = [text, ...result.failed.map(attachNotice)].filter(Boolean).join('\n')
        body ||= '(attachment)' // an empty composer cannot prove the submit
      })
      const pictures = images.map((i, n) => { const mime = IMAGE_EXT[i?.mime] ? i.mime : 'image/png'; return { data: typeof i === 'string' ? i : i.data, mime, name: `image-${n + 1}.${IMAGE_EXT[mime]}` } }) // g0e: { data, mime } or a legacy base64 string (png)
      // No call here waits on the page for long: drivers.mjs cuts every CDP call at 20 s, so long waits are node-side loops of short looks.
      // dry: only look (card / generating) and paste nothing. gw48: a generating thread has Stop where Send should be, so nothing is pasted until it is idle.
      const prepare = dry => evaluate(`(async () => {
        const card = ${CONSENT_OF}
        if (card) return { consent: card }
        if ((${BUSY_OF})(null)) { const n = [...document.querySelectorAll(${q(SEL.reply)})]; const last = n[n.length - 1]; return { busy: true, ghost: ${FINISHED_OF}(last), sig: n.length + ':' + (last?.innerText || '').length + ':' + ${THOUGHTS_OF} } }
        if (${!!dry}) return {}
        for (const n of document.querySelectorAll(${q(SEL.reply)})) n.setAttribute('data-bt-seen', '1') // awaitReply reads only nodes without this mark
        // The composer can be absent for a moment after open() returned (the page re-renders it while it hydrates and after a mode switch): the caller looks again, bounded.
        const input = document.querySelector(${q(SEL.input)})
        if (!input) return 'input'
        input.focus(); document.execCommand('selectAll'); document.execCommand('delete') // text left by a failed send must not join this message
        globalThis.__btBefore = new Set(document.querySelectorAll('[aria-label]')) // ready() reads only what appeared after this
        const data = new DataTransfer(); data.setData('text/plain', ${q(body)})
        for (const f of ${q(pictures)}) { const bin = Uint8Array.fromBase64?.(f.data) ?? (raw => { const u = new Uint8Array(raw.length); for (let k = 0; k < raw.length; k++) u[k] = raw.charCodeAt(k); return u })(atob(f.data)); data.items.add(new File([bin], f.name, { type: f.mime })) }
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
        await new Promise(r => setTimeout(r, 800))
        const len = () => (input.innerText || '').trim().length
        // Turn 2 on a reused tab: the synthetic paste can leave the composer empty (gw10n); type the text in instead.
        if (${q(body)} && !len()) { input.focus(); document.execCommand('insertText', false, ${q(body)}); await new Promise(r => setTimeout(r, 300)) }
        return {} })()`)
      // Send is enabled while pictures still upload (live 2027-01-02, 10 pictures: enabled at once, spinners for 1.8 s), and Enter does not submit then.
      // Ready = a new element named after every picture (as attachInPage reads its chips), no upload spinner on any tile, and a visible, enabled send button.
      // The name is matched without its extension: Gemini renames some pictures (live 2027-01-02: image-7.png became image-7.jpg). The dot keeps image-1. apart from image-10.
      const ready = () => evaluate(`(() => {
        const input = document.querySelector(${q(SEL.input)})
        const now = [...document.querySelectorAll('[aria-label]')].filter(e => !globalThis.__btBefore?.has(e))
        if (!${q(pictures.map(f => f.name.replace(/[^.]+$/u, '')))}.every(n => now.some(e => e.getAttribute('aria-label').includes(n))) || document.querySelector(${q(SEL.uploading)})) return 'pictures'
        const send = ${SEND_BUTTON}
        if (!send || !input) return 'send'
        const r = send.getBoundingClientRect(), e = input.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, ex: e.left + e.width / 2, ey: e.top + e.height / 2, inputLenBefore: (input.innerText || '').trim().length, sendAria: send.getAttribute('aria-label'), sendClass: String(send.className) } })()`)
      // Looks again while the answer is the name of a missing part; returns the last answer.
      const waitFor = async (look, tries) => {
        let found = await look()
        for (let i = 1; i < tries && typeof found === 'string'; i++) { await sleep(Math.min(pollMs, 200)); found = await look() }
        return found
      }
      // The states and what follows what: send.machine.json. A step below does one state's work and returns the event it ended with.
      const machine = createRunner(sendMachine, { guards: { cardPressed: () => afterClick, filesNotAttached: () => docs.length > 0 && !attached } })
      // gw48: an unanswered card poisons the thread: allow it, then wait out the generation it resumes (follow-up cards are allowed too). Right after a click Stop is not rendered yet, so idle counts only once it has lasted settleMs.
      const giveUpAt = Date.now() + replyTimeoutMs // self-exit: a Stop button that never goes away must not hang the seat turn
      // gw49: Stop can stay on screen after the reply has finished (ghost): when the last reply is finished and the page has not changed for settleMs, press Stop (2 tries).
      let quietSince = Date.now(), afterClick = false, look, ghostSig = null, ghostSince = 0, ghostPresses = 0, prep
      const seen = () => (look?.consent ? 'CARD' : look?.busy ? 'BUSY' : 'IDLE')
      const inTime = () => {
        if (Date.now() < giveUpAt) return
        machine.send({ type: 'TIMEOUT' })
        throw fail('GEMINI_WEB_REPLY_TIMEOUT', 'thread still busy after ' + replyTimeoutMs + 'ms, nothing sent')
      }
      // Takes in the last look, waits one poll and looks again.
      const lookAgain = async () => {
        if (look?.consent || look?.busy) quietSince = Date.now()
        if (!look?.busy) afterStop = false
        // gw-steer-ghost: a reply cut by our own Stop has no thumb_up; only the send right after that Stop treats it as a ghost.
        if (look?.busy && (look.ghost || afterStop)) {
          if (look.sig !== ghostSig) { ghostSig = look.sig; ghostSince = Date.now() }
          else if (Date.now() - ghostSince >= settleMs && ghostPresses < 2) { ghostPresses++; ghostSince = Date.now(); console.warn('[gemini-web] ghost stop button on a finished reply, pressing it'); await page.stop() }
        } else ghostSig = null
        await sleep(pollMs)
        look = await prepare(true)
      }
      // Submitted = the composer emptied; a click on a dead composer must not count as sent. Null when submitted, else the diagnostic.
      const verify = () => prep.inputLenBefore ? evaluate(`(async () => {
        const composer = document.querySelector(${q(SEL.input)}); const len = () => ((composer && composer.innerText) || '').trim().length
        for (let j = 0; j < 25; j++) {
          if (!len()) return null // the composer emptied; a Stop button alone proves nothing (gw49: a ghost Stop made a dead send look submitted)
          await new Promise(r => setTimeout(r, 200))
        }
        return { inputLenBefore: ${prep.inputLenBefore}, inputLenAfter: len(), sendAria: ${q(prep.sendAria)}, sendClass: ${q(prep.sendClass)} } })()`) : null
      // Live CDP probe on turn 2 (gw10p): the pasted text and the send button are there, but even real CDP mouse input on the button does not submit.
      // Clicking the composer and sending Enter (keyDown with text + keyUp, native code 13) does. So Enter is the main path and the button the second try.
      const errs = {}
      const failed = d => d && typeof d === 'object' // the verify script answers null (or anything non-object) when submitted
      const press = (x, y) => (async () => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 }) })()
      // A real click focuses the composer, then Enter.
      const enter = async (x, y) => {
        await press(x, y)
        for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) })
      }
      // Pictures or files left in the composer would leave with the next message: a reload drops them.
      let loaded = false // something may be in the composer
      const dropAttachments = async () => { if (loaded && (pictures.length || docs.length)) await cdp.send('Page.reload').catch(() => {}) }
      let diag
      const steps = {
        async looking() { look = await prepare(true); return seen() },
        async waiting_free() { inTime(); await lookAgain(); return seen() },
        async allowing() {
          inTime()
          if (!(await allowConsent(look.consent, ' in the thread, nothing sent'))) return 'NOT_ALLOWED'
          afterClick = true
          return 'ALLOWED'
        },
        async settling() {
          if (!look?.consent && !look?.busy && Date.now() - quietSince >= settleMs) return 'SETTLED'
          inTime(); await lookAgain()
          return look?.consent ? 'CARD' : look?.busy ? 'BUSY' : null
        },
        async attaching() { loaded = true; await attach(); return 'ATTACHED' },
        async pasting() {
          loaded = true
          prep = await waitFor(() => prepare(false), 50) // looks again in the same page call before pasting; the composer may be re-rendering
          if (prep?.consent || prep?.busy) { look = prep; return seen() } // r50: a card or a generation appeared since the dry look: nothing is pasted, back to the same bounded wait
          if (typeof prep !== 'string' && prep) prep = await waitFor(ready, Math.max(50, pictures.length * 30 + docs.length * 150)) // 10 s, 6 s more per extra picture, 30 s per file
          if (typeof prep !== 'string' && prep) return 'PASTED'
          machine.send({ type: 'BROKEN' })
          throw broken(PASTE_STEP[prep] ?? 'paste', SEL[prep] ?? String(prep))
        },
        // The foreground window: bringToFront + real mouse/key input + the short submit check, one tab at a time (README section 4). Both tries stay in one turn of that lock.
        entering: () => foreground(async () => {
          // r50: the point of no return. Both stay ahead of any await and outside the try: a stop during the lock wait sends nothing, and the fallback click never sends without onReady.
          if (signal?.aborted) throw stopped()
          onReady?.()
          try {
            await cdp.send('Page.bringToFront') // a background tab ignores input
            await enter(prep.ex, prep.ey)
          } catch (e) { errs.keyErr = String(e?.message ?? e); await evaluate(`document.querySelector(${q(SEL.send)})?.click()`) } // shortcut: a handle without Input.* can only click from the page (isTrusted false, ignored on turn 2); no such handle exists today
          if (!failed(diag = await verify())) return 'EMPTIED'
          machine.send({ type: 'NOT_EMPTIED' })
          // Second try: Enter again (the way that submits), then the button, both where they are now (the picture tiles move the composer).
          const now = await evaluate(`(() => { const mid = e => { const r = e?.getBoundingClientRect(); return r && [r.left + r.width / 2, r.top + r.height / 2] }; return { input: mid(document.querySelector(${q(SEL.input)})), send: mid(${SEND_BUTTON}) } })()`)
          try { await enter(...(now?.input ?? [prep.ex, prep.ey])) } catch (e) { errs.keyErr = String(e?.message ?? e) }
          if (!failed(diag = await verify())) return 'EMPTIED'
          try { await press(...(now?.send ?? [prep.x, prep.y])) } catch (e) { errs.mouseErr = String(e?.message ?? e) }
          return failed(diag = await verify()) ? 'NOT_EMPTIED' : 'EMPTIED'
        }),
      }
      try {
        while (machine.value !== 'sent' && machine.value !== 'failed') {
          const ended = await steps[machine.value]()
          if (ended) machine.send({ type: ended })
        }
      } catch (e) {
        machine.send({ type: e?.code === 'GEMINI_WEB_STOPPED' ? 'STOP_SEEN' : e?.code === 'GEMINI_WEB_CONNECTOR_CONSENT' ? 'CARD_STUCK' : 'FAILED' })
        await dropAttachments()
        throw e
      }
      if (machine.value === 'sent') return
      // One untruncated line for docker logs: the CDP errors and what the page shows at the button (gw10p).
      const dom = await evaluate(`(() => { const c = document.querySelector(${q(SEL.input)}); return { topEl: document.elementFromPoint(${prep.x}, ${prep.y})?.outerHTML?.slice(0, 160), inputText: c?.innerText?.slice(0, 100), bodyTail: document.body?.innerText?.slice(-300) } })()`).catch(() => ({}))
      console.warn('gemini-web: send not submitted', JSON.stringify({ ...errs, prep, ...dom }))
      await dropAttachments()
      throw broken('send_not_submitted', 'send not submitted ' + JSON.stringify(diag))
    },
    // Done when the stop button is gone and the text of the new (unmarked) reply node is non-empty and has not changed for settleMs.
    // steer: { interrupt() -> true while a steer waits, onInterrupt() } (gw-steer-interrupt).
    async awaitReply(steer) {
      const read = () => evaluate(`(() => { const n = document.querySelectorAll(${q(REPLY_NEW)}); const last = n[n.length - 1]; return { count: n.length, text: last ? ${TEXT_OF}(last) : '', busy: ${BUSY_OF}(last), ghost: (${BUSY_OF})(null) && ${FINISHED_OF}(last), thoughts: ${THOUGHTS_OF}, consent: ${CONSENT_OF}, login: location.hostname === 'accounts.google.com' || ${SIGNED_OUT}, href: location.href } })()`)
      const start = Date.now()
      let last = null, since = Date.now(), seenBusy = false, appeared = false, warned = false, state = {}, busyAt = start, progress = null, noReplySince = null, cardKey = null, cardRepeats = 0, carded = false, sig = '', text = ''
      const trace = () => JSON.stringify({ count: state.count, busy: state.busy, href: state.href, lastTextLen: state.text?.length, thoughts: state.thoughts })
      // The states and what follows what: reply.machine.json. A step below does one state's work and returns the event it ended with.
      const machine = createRunner(replyMachine, { guards: { generationSeen: () => appeared } })
      const hang = (event, error) => { machine.send({ type: event }); throw error }
      // One look at the page, then a poll's wait when nothing ended the state.
      const look = async () => {
        // gw49: the limit counts from the last progress (reply nodes, reply text, thoughts, a consent press), not from a Stop button merely being visible: a ghost Stop on a frozen page must not hang the turn (live 2026-12-18). Real thinking keeps changing model-thoughts.
        if (Date.now() - busyAt >= replyTimeoutMs) hang('TIMEOUT', fail('GEMINI_WEB_REPLY_TIMEOUT', 'reply timeout ' + trace()))
        state = await read()
        sig = state.count + ':' + String(state.text ?? '').length + ':' + (state.thoughts ?? 0)
        // Busy with no reply node yet (a long tool or thinking phase) is not a frozen page: nothing exists to judge as ghost (live 2026-12-18: 10 min of it, then the answer).
        if (sig !== progress || (state.busy && !state.count && !state.consent)) { progress = sig; busyAt = Date.now() }
        // Named protection: a consent card never ends by itself, so waiting on it would hang the Bot. Allow it (gw47), keep waiting for the real reply; a card that stays throws.
        if (state.consent) return 'CARD'
        cardKey = null
        if (state.login) return 'SIGNED_OUT'
        lastUrl = chatUrlOf(state.href) // send() moves the SPA to /app/<chatId>: remember it so the next turn reopens this chat
        steer?.onUrl?.(lastUrl)
        // A running stop button is a new reply too, whatever the node count (live: stop appears right after a submit).
        if (!state.count && !seenBusy && !state.busy) {
          if (!warned && Date.now() - start >= warnAfterMs) { warned = true; console.warn('gemini-web: no new reply yet ' + trace()) }
          // gw74: the composer emptied but no Stop button and no reply node ever appeared: the submit was swallowed. Same code as a hang, so the chat is dropped (gw-stuck-exit).
          if (!carded && Date.now() - start >= neverStartedMs) hang('NEVER_STARTED', fail('GEMINI_WEB_REPLY_TIMEOUT', 'generation never started within ' + neverStartedMs + 'ms of the submit ' + trace()))
          await sleep(pollMs); return null // the new reply has not appeared yet
        }
        seenBusy ||= state.busy
        appeared = true
        text = String(state.text ?? '')
        // Generation ended and no reply node ever appeared.
        const empty = seenBusy && !state.busy && !state.count && !text.trim()
        machine.send({ type: empty ? 'ENDED_WITHOUT_NODE' : 'STARTED' })
        // Stop only while the reply text is flowing: never during a tool or thinking phase (no text yet) or on a consent card (gw-steer-defer).
        if (steer?.interrupt?.() && state.count && text.trim() && state.busy && !state.ghost) return 'STEER'
        if (text !== last || (state.busy && !state.ghost)) { last = text; since = Date.now() }
        // A finished reply with a ghost Stop still settles: press the Stop once and return the text.
        if (text.trim() && (!state.busy || state.ghost) && Date.now() - since >= settleMs) { if (state.busy) await page.stop(); return 'SETTLED' }
        // No reply node: fail soon, not after replyTimeoutMs.
        if (empty) { noReplySince ??= Date.now(); if (Date.now() - noReplySince >= noReplyMs) hang('NO_REPLY', Object.assign(fail('GEMINI_WEB_SELECTOR_BROKEN', 'no reply after generation ended ' + trace()), { noReply: true })) } else noReplySince = null
        await sleep(pollMs)
        return null
      }
      const steps = {
        unstarted: look,
        generating: look,
        empty: look,
        async allowing() {
          // Self-exit if the page replaced the button each tick: the same card (sig + text) pressed MAX_CLICKS_PER_CARD times in a row no longer counts as progress, so replyTimeoutMs ends the wait.
          const key = sig + '|' + state.consent
          if (!(await allowConsent(state.consent, ''))) { await sleep(pollMs); return 'NOT_PRESSED' }
          cardRepeats = key === cardKey ? cardRepeats + 1 : 1; cardKey = key; carded = true // a card proves the generation started, even if no Stop button was seen yet
          since = Date.now()
          if (cardRepeats < MAX_CLICKS_PER_CARD) busyAt = since
          return 'PRESSED'
        },
        async interrupting() {
          await page.stop(); steer.onInterrupt()
          let after = state
          for (let i = 0; i < Math.ceil(3000 / pollMs) && after.busy; i++) { await sleep(pollMs); after = await read() }
          text = String(after.text || text).replace(STOPPED_NOTICE, '').trim()
          return 'INTERRUPTED'
        },
      }
      try {
        while (!['done', 'signed_out', 'failed'].includes(machine.value)) {
          const ended = await steps[machine.value]()
          if (ended) machine.send({ type: ended })
        }
      } catch (e) {
        machine.send({ type: e?.code === 'GEMINI_WEB_STOPPED' ? 'STOP_SEEN' : e?.code === 'GEMINI_WEB_CONNECTOR_CONSENT' ? 'CARD_STUCK' : 'FAILED' })
        throw e
      }
      return machine.value === 'done' ? text : ''
    },
    useSignal(s) { signal = s },
    ping: () => raw('1').catch(() => {}), // activity for the seat's browser slot (gw57); raw: also after the stop signal
    consentPresses: () => pressed,
    async stop() { await raw(`document.querySelector(${q(SEL.stop)})?.click()`) }, // raw: it must also work after the stop signal fired
  }
  return page
}
