// Gemini page adapter over browser-gemini-tab's tab-scoped CDP handle (README §3).
// shortcut: the selectors below are unverified against the live service (needs a logged-in owner profile); each is one constant, GEMINI_WEB_SELECTOR_BROKEN names the one that missed. Verify at gw10.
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

export function createGeminiPage({ cdp, onLoginDone = () => {}, pollMs = 500, replyTimeoutMs = 600_000, settleMs = 1500 }) {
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
      const ok = await evaluate(`(async () => {
        const input = document.querySelector(${q(SEL.input)}); if (!input) return 'input'
        input.focus()
        const data = new DataTransfer(); data.setData('text/plain', ${q(text)})
        for (const b64 of ${q(images)}) { const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); data.items.add(new File([bin], 'image.png', { type: 'image/png' })) }
        const paste = d => input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }))
        paste(data)
        await new Promise(r => setTimeout(r, 800))
        // A long paste can lose its end (the composer limit): if the tail is missing, send the whole text as an attached file instead.
        // File and note are separate steps: one DataTransfer with both made Quill drop the text, so no send button appeared.
        const squash = s => s.replace(/\\s+/g, '')
        const tail = squash(${q(text)}).slice(-30)
        if (tail && !squash(input.innerText || '').includes(tail)) {
          input.focus(); document.execCommand('selectAll'); document.execCommand('delete') // Quill clears its own model, a bare textContent = '' leaves it stale
          const file = new DataTransfer(); file.items.add(new File([${q(text)}], 'message.txt', { type: 'text/plain' }))
          for (const b64 of ${q(images)}) { const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); file.items.add(new File([bin], 'image.png', { type: 'image/png' })) }
          paste(file)
          await new Promise(r => setTimeout(r, 800))
          input.focus()
          const note = 'My full message is the attached message.txt. Read all of it, especially the end, and answer it.'
          if (!document.execCommand('insertText', false, note)) { const typed = new DataTransfer(); typed.setData('text/plain', note); paste(typed) }
        }
        // The send button appears (and enables) after Angular has seen the input: poll for it instead of one fixed wait.
        for (let i = 0; i < 50; i++) {
          const send = document.querySelector(${q(SEL.send)})
          if (send && !send.disabled && send.getAttribute('aria-disabled') !== 'true') { send.click(); return 'ok' }
          await new Promise(r => setTimeout(r, 200))
        }
        return 'send' })()`)
      if (ok !== 'ok') throw fail('GEMINI_WEB_SELECTOR_BROKEN', SEL[ok])
    },
    // Done when the stop button is gone and the last reply text has not changed for settleMs.
    async awaitReply() {
      const read = () => evaluate(`(() => { const n = document.querySelectorAll(${q(SEL.reply)}); return { count: n.length, text: n.length ? n[n.length - 1].innerText : '', busy: !!document.querySelector(${q(SEL.stop)}), login: location.hostname === 'accounts.google.com', href: location.href } })()`)
      const start = Date.now()
      let last = null, since = Date.now(), seenBusy = false
      while (Date.now() - start < replyTimeoutMs) {
        const state = await read()
        if (state.login) return ''
        lastUrl = chatUrlOf(state.href) // send() moves the SPA to /app/<chatId>: remember it so the next turn reopens this chat
        if (state.count <= baseline) { await sleep(pollMs); continue } // the new reply has not appeared yet
        seenBusy ||= state.busy
        if (state.text !== last || state.busy) { last = state.text; since = Date.now() }
        else if (seenBusy || state.text) { if (Date.now() - since >= settleMs) return state.text }
        await sleep(pollMs)
      }
      throw fail('GEMINI_WEB_SELECTOR_BROKEN', 'reply timeout')
    },
    async stop() { await evaluate(`document.querySelector(${q(SEL.stop)})?.click()`) },
  }
  return page
}
