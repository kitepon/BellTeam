// The read / settle loop of a scripted sign-in, used by google-login.mjs and site-login.mjs.

// A full-page navigation destroys the old execution context: a throw or an empty value there is "not readable yet", never a failure.
export const readPage = async (cdp, expression) => {
  try {
    const s = (await cdp.send('Runtime.evaluate', { expression, returnByValue: true }))?.result?.value
    return s && typeof s.href === 'string' ? s : null
  } catch { return null }
}

// Polls until accept(state) is true; null when settleMs runs out.
export async function settlePage({ read, accept, sleep, settleMs, pollMs }) {
  for (let i = 0; i < Math.max(1, Math.ceil(settleMs / pollMs)); i++) {
    await sleep(pollMs)
    const s = await read()
    if (s && accept(s)) return s
  }
  return null
}
