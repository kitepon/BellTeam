// Gemini page adapter over browser-gemini-tab's tab-scoped CDP handle (README §3).
// The selectors below are each one constant; GEMINI_WEB_SELECTOR_BROKEN names the one that missed. Input, send button and reply nodes were seen on the live service (gw10 probe).
export const SEL = {
  input: 'rich-textarea .ql-editor, div[contenteditable="true"][role="textbox"]',
  send: 'button.send-button, button[aria-label*="送信"], button[aria-label*="Send"]',
  stop: 'button.stop, button[aria-label*="停止"], button[aria-label*="Stop"]',
  // Thinking models render their reasoning in model-thoughts (also a .markdown): only the final answer counts.
  reply: 'model-response .markdown:not(model-thoughts *), message-content .markdown:not(model-thoughts *)',
  // The signed-out gemini.google.com landing page carries a sign-in link instead of the input.
  signin: 'a[href*="accounts.google.com/ServiceLogin"]',
}
// A saved chat URL must name the chat (/app/<chatId>): the root /app opens a blank chat, so it is never a resumable URL.
export const chatUrlOf = href => (/^https:\/\/gemini\.google\.com\/(?:u\/\d+\/)?app\/[^/?#]+/u.test(href ?? '') ? href : null)
export const chatIdOf = href => /\/app\/([^/?#]+)/u.exec(href ?? '')?.[1] ?? null
const fail = (code, what) => Object.assign(new Error(`${code}: ${what}`), { code })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function createGeminiPage({ cdp, onLoginDone = () => {}, pollMs = 500, replyTimeoutMs = 600_000, settleMs = 1500, warnAfterMs = 60_000 }) {
  let lastUrl = null
  let baseline = 0 // reply nodes present before the last send: awaitReply waits for a node beyond it, so an older reply is never taken for the new one
  const count = () => evaluate(`document.querySelectorAll(${JSON.stringify(SEL.reply)}).length`)
  const evaluate = async expression => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (exceptionDetails) throw fail('GEMINI_WEB_SELECTOR_BROKEN', exceptionDetails.text ?? 'script error')
    return result?.value
  }
  const q = JSON.stringify
  const page = {
    async open(url) {
      // Already on this chat with the input rendered: a reload can drop /app/<id> to a blank /app, so keep the live DOM.
      const here = url && chatIdOf(url) ? await evaluate(`({ href: location.href, has: !!document.querySelector(${q(SEL.input)}) })`) : null
      if (!(here?.has && chatIdOf(here.href) === chatIdOf(url))) {
        await cdp.send('Page.navigate', { url: url ?? 'https://gemini.google.com/app' })
        for (let i = 0; i < 60 && (await evaluate('document.readyState')) !== 'complete'; i++) await sleep(pollMs)
      }
      // readyState is complete before Angular renders: wait for the input and, in a restored chat, for the old replies to stop appearing.
      let seen = -1, since = Date.now()
      for (let i = 0; i < 120; i++) {
        const s = await evaluate(`({ off: location.hostname === 'accounts.google.com' || !!document.querySelector(${q(SEL.signin)}), input: !!document.querySelector(${q(SEL.input)}), n: document.querySelectorAll(${q(SEL.reply)}).length, href: location.href })`)
        if (s.off) break // login page: loginRequired() reports it
        if (s.input) {
          if (!chatUrlOf(s.href)) break
          if (s.n !== seen) { seen = s.n; since = Date.now() } else if (Date.now() - since >= settleMs) break
        }
        await sleep(pollMs)
      }
      baseline = 0 // a freshly opened chat starts from its own nodes (a restored chat is counted at send)
      return (lastUrl = chatUrlOf(await evaluate('location.href')))
    },
    url: () => lastUrl,
    async loginRequired() {
      const host = await evaluate('location.hostname')
      const needed = host === 'accounts.google.com' || (await evaluate(`!document.querySelector(${q(SEL.input)}) && !!document.querySelector(${q(SEL.signin)})`)) === true
      if (!needed) onLoginDone()
      return needed
    },
    async send(text, images = []) {
      baseline = Number(await count()) || 0
      const prep = await evaluate(`(async () => {
        const input = document.querySelector(${q(SEL.input)}); if (!input) return 'input'
        input.focus()
        const data = new DataTransfer(); data.setData('text/plain', ${q(text)})
        for (const b64 of ${q(images)}) { const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); data.items.add(new File([bin], 'image.png', { type: 'image/png' })) }
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
        await new Promise(r => setTimeout(r, 800))
        const len = () => (input.innerText || '').trim().length
        // Turn 2 on a reused tab: the synthetic paste can leave the composer empty (gw10n); type the text in instead.
        if (${q(text)} && !len()) { input.focus(); document.execCommand('insertText', false, ${q(text)}); await new Promise(r => setTimeout(r, 300)) }
        // The send button appears (and enables) after Angular has seen the input: poll for a visible, enabled one (gw10o: a hidden or stale match is not the button).
        for (let i = 0; i < 50; i++) {
          for (const send of document.querySelectorAll(${q(SEL.send)})) {
            const r = send.getBoundingClientRect()
            if (send.offsetParent !== null && r.width > 0 && r.height > 0 && !send.disabled && send.getAttribute('aria-disabled') !== 'true' && !/disabled/u.test(String(send.className)))
              { const e = input.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, ex: e.left + e.width / 2, ey: e.top + e.height / 2, inputLenBefore: len(), sendAria: send.getAttribute('aria-label'), sendClass: String(send.className) } }
          }
          await new Promise(r => setTimeout(r, 200))
        }
        return 'send' })()`)
      if (typeof prep === 'string' || !prep) throw fail('GEMINI_WEB_SELECTOR_BROKEN', SEL[prep] ?? String(prep))
      // Submitted = the composer emptied or generation started; a click on a dead composer must not count as sent. Null when submitted, else the diagnostic.
      const verify = () => prep.inputLenBefore ? evaluate(`(async () => {
        const composer = document.querySelector(${q(SEL.input)}); const len = () => ((composer && composer.innerText) || '').trim().length
        for (let j = 0; j < 25; j++) {
          if (!len() || document.querySelector(${q(SEL.stop)})) return null
          await new Promise(r => setTimeout(r, 200))
        }
        return { inputLenBefore: ${prep.inputLenBefore}, inputLenAfter: len(), sendAria: ${q(prep.sendAria)}, sendClass: ${q(prep.sendClass)} } })()`) : null
      // Live CDP probe on turn 2 (gw10p): the pasted text and the send button are there, but even real CDP mouse input on the button does not submit.
      // Clicking the composer and sending Enter (keyDown with text + keyUp, native code 13) does. So Enter is the main path and the button the second try.
      const errs = {}
      const failed = d => d && typeof d === 'object' // the verify script answers null (or anything non-object) when submitted
      const press = (x, y) => (async () => { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 }) })()
      let diag
      try {
        await cdp.send('Page.bringToFront') // a background tab ignores input
        await press(prep.ex, prep.ey) // focus the composer with a real click
        for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) })
      } catch (e) { errs.keyErr = String(e?.message ?? e); await evaluate(`document.querySelector(${q(SEL.send)})?.click()`) } // shortcut: a handle without Input.* can only click from the page (isTrusted false, ignored on turn 2); no such handle exists today
      if (!failed(diag = await verify())) return
      try { await press(prep.x, prep.y) } catch (e) { errs.mouseErr = String(e?.message ?? e) }
      if (!failed(diag = await verify())) return
      // One untruncated line for docker logs: the CDP errors and what the page shows at the button (gw10p).
      const dom = await evaluate(`(() => { const c = document.querySelector(${q(SEL.input)}); return { topEl: document.elementFromPoint(${prep.x}, ${prep.y})?.outerHTML?.slice(0, 160), inputText: c?.innerText?.slice(0, 100), bodyTail: document.body?.innerText?.slice(-300) } })()`).catch(() => ({}))
      console.warn('gemini-web: send not submitted', JSON.stringify({ ...errs, prep, ...dom }))
      throw fail('GEMINI_WEB_SELECTOR_BROKEN', 'send not submitted ' + JSON.stringify(diag))
    },
    // Done when the stop button is gone and the last reply text has not changed for settleMs.
    async awaitReply() {
      const read = () => evaluate(`(() => { const n = document.querySelectorAll(${q(SEL.reply)}); return { count: n.length, text: n.length ? n[n.length - 1].innerText : '', busy: !!document.querySelector(${q(SEL.stop)}), login: location.hostname === 'accounts.google.com', href: location.href } })()`)
      const start = Date.now()
      let last = null, since = Date.now(), seenBusy = false, warned = false, state = {}
      const trace = () => JSON.stringify({ count: state.count, baseline, busy: state.busy, href: state.href, lastTextLen: state.text?.length })
      while (Date.now() - start < replyTimeoutMs) {
        state = await read()
        if (state.login) return ''
        lastUrl = chatUrlOf(state.href) // send() moves the SPA to /app/<chatId>: remember it so the next turn reopens this chat
        // A running stop button is a new reply too, whatever the node count (live: stop appears right after a submit).
        if (state.count <= baseline && !seenBusy && !state.busy) {
          if (!warned && Date.now() - start >= warnAfterMs) { warned = true; console.warn('gemini-web: no new reply yet ' + trace()) }
          await sleep(pollMs); continue // the new reply has not appeared yet
        }
        seenBusy ||= state.busy
        if (state.text !== last || state.busy) { last = state.text; since = Date.now() }
        else if (seenBusy || state.text) { if (Date.now() - since >= settleMs) return state.text }
        await sleep(pollMs)
      }
      throw fail('GEMINI_WEB_SELECTOR_BROKEN', 'reply timeout ' + trace())
    },
    async stop() { await evaluate(`document.querySelector(${q(SEL.stop)})?.click()`) },
  }
  return page
}
