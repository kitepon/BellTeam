// New sessions start in video. Tests of the auto (DOM first) contract opt in through the public message, as a client would.
export function optInAuto(browser, sessionId, calls = {}) {
  const handlers = {}
  browser.attachLiveSubscriber(sessionId, { send() {}, close() {}, on(ev, fn) { handlers[ev] = fn } }, { visible: false })
  handlers.message(JSON.stringify({ type: 'setRenderMode', pinned: 'auto' }))
  handlers.close()
  for (const key of Object.keys(calls)) if (typeof calls[key] === 'number') calls[key] = 0
}
