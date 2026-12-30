// browser_sign_in (sign-in.md) on a real Chromium: the engine, the driver and site-login; the site is served by CDP Fetch interception.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createCdpSidecarDriver } from '../src/browser/drivers.mjs'
import { runSiteLogin } from '../src/browser/site-login.mjs'
import { createAuthCore } from '../src/auth-mediation/core.mjs'
import { createItemCache } from '../src/auth-mediation/items.mjs'
import { emptyPolicy } from '../src/auth-mediation/policy.mjs'
import { createAuthMediationSeatBrowserLogin } from '../src/auth-mediation-facade.mjs'
import { validateAuthMediationRequest, validateAuthMediationResult } from '../src/auth-mediation-protocol.mjs'
import { chromiumRelay, findChromium, startChromium, startStack } from './fixtures/browser/cdp-harness.mjs'

const binary = findChromium()
const ORIGIN = 'https://login.example.com'
const CREDS = { ok: true, username: 'seat-user@example.com', password: 'pw SECRET&1', totpCode: '246810' }
const VALUES = [CREDS.username, CREDS.password, CREDS.totpCode, 'SECRET']

const html = body => `<!doctype html><meta charset=utf-8><title>t</title>${body}`
const form = (action, inner, method = 'post') => html(`<form action="${action}" method="${method}">${inner}<button>Sign in</button></form>`)
const EMAIL = '<input type=email name=email>'
const PASS = '<input type=password name=password>'
const HOME = html('<h1>Home</h1>')

async function setup(t, pages, { creds = async () => CREDS, seatLogin } = {}) {
  const posts = []
  const logs = []
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')))
  let driver = null
  const asked = []
  const handoffs = []
  const tabs = []
  const intercept = async cdp => {
    cdp.onEvent(msg => {
      if (msg.method !== 'Fetch.requestPaused') return
      const { requestId, request } = msg.params
      const url = new URL(request.url)
      if (request.method === 'POST') posts.push(request.postData ?? '')
      const page = pages[url.pathname]
      const out = typeof page === 'function' ? page({ url, request }) : page
      if (out === null) return // never answered
      const redirect = out?.startsWith?.('=>')
      void cdp.send('Fetch.fulfillRequest', { requestId, responseCode: redirect ? 303 : 200,
        responseHeaders: redirect ? [{ name: 'location', value: out.slice(2) }] : [{ name: 'content-type', value: 'text/html' }],
        body: redirect ? '' : Buffer.from(out ?? HOME).toString('base64') }).catch(() => {})
    })
    await cdp.send('Fetch.enable', {})
  }
  const chrome = await startChromium(t, binary)
  let endpoint = null
  const stack = await startStack(t, { cdp: chromiumRelay(chrome), serviceOptions: {
    onHandoff: info => handoffs.push(info),
    seatLogin: seatLogin === null ? null : async args => { asked.push(args); return creds(args, asked.length) },
    driverFactory: async ({ profileSlot }) => (driver = await createCdpSidecarDriver({ sidecarEndpoint: endpoint, profileSlot })),
    siteLogin: async options => { await intercept(options.cdp); tabs.push(options.cdp); return runSiteLogin({ ...options, settleMs: 2500, pollMs: 100, stableMs: 500 }) },
  } })
  endpoint = stack.endpoint
  const open = async path => (await stack.browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: ORIGIN + path })).sessionId
  const signIn = sessionId => stack.browser.signIn({ botId: 'bot-a', sessionId, login: 'example' })
  const noLeak = async (result, sessionId) => {
    const seen = JSON.stringify([result, logs, handoffs, stack.browser.listSessions()])
      + (sessionId ? JSON.stringify(await stack.browser.snapshot({ actorKind: 'bot', botId: 'bot-a', sessionId })) : '')
    for (const value of VALUES) assert.ok(!seen.includes(value), `value leaked: ${value}`)
  }
  return { ...stack, intercept, open, signIn, noLeak, posts, asked, handoffs, tabs, driver: () => driver }
}

const run = (name, fn) => test(name, { skip: !binary, timeout: 60_000 }, fn)

run('two-step form passes; the session takes the new tab, with no history and no autofill', async t => {
  const e = await setup(t, { '/sign_in': form('/password', EMAIL), '/password': form('/done', PASS), '/done': '=>/home' })
  const id = await e.open('/sign_in')
  const result = await e.signIn(id)
  assert.deepEqual(result, { sessionId: id, status: 'form_passed' })
  assert.equal(e.posts.length, 2)
  assert.deepEqual(e.asked.map(a => [a.botId, a.item, a.origin]), [['bot-a', 'browser-login example', ORIGIN], ['bot-a', 'browser-login example', ORIGIN]])
  assert.equal(e.browser.listSessions()[0].currentUrl, ORIGIN + '/home')
  await e.noLeak(result, id)
  const history = await e.tabs[0].send('Page.getNavigationHistory')
  assert.equal(history.entries.length, 1)
  const again = await e.driver().cdpForTarget((await e.tabs[0].send('Page.getFrameTree')).frameTree.frame.id)
  await e.intercept(again) // the adopted tab's sign-in handle was disposed: serve the site again
  await e.tabs[0].send('Page.navigate', { url: ORIGIN + '/password' })
  await new Promise(r => setTimeout(r, 1000))
  const value = await e.tabs[0].send('Runtime.evaluate', { expression: 'document.querySelector("input[type=password]")?.value', returnByValue: true })
  assert.ok(!value.result.value, 'the password manager filled the field')
})

run('one page with a one-time code next; seat calls during typing work on the old tab and see no value', async t => {
  let during = null
  let e = null, id = null
  e = await setup(t, { '/sign_in': form('/otp', EMAIL + PASS), '/otp': form('/done', '<input name=otp autocomplete=one-time-code>'), '/done': '=>/home' }, {
    creds: async (_args, n) => {
      if (n === 3) during = [await e.browser.snapshot({ actorKind: 'bot', botId: 'bot-a', sessionId: id }), await e.signIn(id)]
      return CREDS
    },
  })
  id = await e.open('/sign_in')
  const result = await e.signIn(id)
  assert.equal(result.status, 'form_passed')
  assert.equal(during[1].status, 'busy')
  for (const value of VALUES) assert.ok(!JSON.stringify(during).includes(value))
  assert.equal(e.posts.length, 2)
})

run('a single-page site that only hides the form is loaded again before adoption', async t => {
  let signedIn = false
  const spa = form('/x', EMAIL + PASS).replace('<form', '<form onsubmit="event.preventDefault(); this.style.display=\'none\'; fetch(\'/api\')"')
  const e = await setup(t, { '/sign_in': () => (signedIn ? HOME : spa), '/api': () => { signedIn = true; return 'ok' } })
  const id = await e.open('/sign_in')
  assert.equal((await e.signIn(id)).status, 'form_passed')
  const left = await e.tabs[0].send('Runtime.evaluate', { expression: 'document.querySelectorAll("input").length', returnByValue: true })
  assert.equal(left.result.value, 0)
})

for (const [name, pages, reason] of [
  ['a refused password', { '/sign_in': form('/bad', EMAIL + PASS), '/bad': form('/bad', EMAIL + PASS) }, 'rejected'],
  ['a CAPTCHA', { '/sign_in': form('/x', EMAIL + PASS + '<img id=captcha src="/c" width=50 height=50>') }, 'captcha_or_human_required'],
  ['a sign-up form', { '/sign_in': form('/x', EMAIL + '<input type=password autocomplete=new-password>') }, 'unknown_page'],
  ['name and password in two forms', { '/sign_in': form('/x', EMAIL) + form('/y', PASS) }, 'unknown_page'],
  ['a form that puts the values in the URL', { '/sign_in': form('/home', EMAIL + PASS, 'get') }, 'failed'],
]) {
  run(`${name} ends in the Owner handoff (${reason}) with the session tab untouched`, async t => {
    const e = await setup(t, pages)
    const id = await e.open('/sign_in')
    const before = e.browser.listSessions()[0].currentUrl
    const result = await e.signIn(id)
    assert.equal(result.status, 'handoff')
    assert.equal(result.reason, reason)
    assert.equal(e.handoffs.length, 1)
    assert.equal(result.mayBeSignedIn, reason === 'failed' ? true : undefined)
    assert.equal(e.browser.listSessions()[0].currentUrl, before)
    assert.equal((await e.signIn(id)).status, 'waiting_for_owner')
    await e.noLeak(result, id)
  })
}

for (const [name, pages] of [
  ['a navigation', { '/sign_in': form('/slow', EMAIL + PASS), '/slow': ({ request }) => request.method === 'POST' ? null : HOME }],
  ['a script request', { '/sign_in': form('/x', EMAIL + PASS).replace('<form', '<form onsubmit="event.preventDefault(); fetch(\'/api\', { method: \'POST\' })"'), '/api': () => null }],
]) {
  run(`a submit left unanswered (${name}) is a timeout on the clock that says the account may be signed in`, async t => {
    const e = await setup(t, pages)
    const id = await e.open('/sign_in')
    const started = Date.now()
    const result = await e.signIn(id)
    assert.deepEqual([result.status, result.reason, result.mayBeSignedIn], ['handoff', 'timeout', true])
    assert.ok(Date.now() - started < 15_000)
    await e.noLeak(result)
  })
}

run('a page that moves to another origin after the read gets nothing', async t => {
  let e = null
  e = await setup(t, { '/sign_in': form('/x', EMAIL + PASS), '/evil': form('/x', EMAIL + PASS) }, {
    creds: async () => {
      await e.tabs[0].send('Page.navigate', { url: 'https://evil.example.net/evil' })
      await new Promise(r => setTimeout(r, 500))
      return CREDS
    },
  })
  const id = await e.open('/sign_in')
  const result = await e.signIn(id)
  assert.equal(result.reason, 'unknown_page')
  assert.equal(e.posts.length, 0)
})

run('a popup the sign-in tab opens is closed', async t => {
  const popup = form('/done', EMAIL + PASS).replace('<form', '<form onsubmit="window.open(\'/popup\')"')
  const e = await setup(t, { '/sign_in': popup, '/done': '=>/home' })
  const opened = new Set()
  const closed = new Set()
  const id = await e.open('/sign_in')
  e.driver().onTargetEvent(event => {
    if (event.type === 'created' && event.targetInfo?.openerId) opened.add(event.targetInfo.targetId)
    if (event.type === 'destroyed') closed.add(event.targetId)
  })
  assert.equal((await e.signIn(id)).status, 'form_passed')
  await new Promise(r => setTimeout(r, 500))
  assert.equal(opened.size, 1, 'the fixture opened no popup')
  assert.ok([...opened].every(target => closed.has(target)), 'the popup was left open')
})

run('module answers: a refusal is a status without handoff, no module is unavailable with handoff', async t => {
  const refused = await setup(t, { '/sign_in': form('/x', EMAIL) }, { creds: async () => ({ ok: false, outcome: 'origin-mismatch' }) })
  const a = await refused.open('/sign_in')
  assert.deepEqual(await refused.signIn(a), { sessionId: a, status: 'origin_mismatch' })
  assert.equal(refused.handoffs.length, 0)
  const absent = await setup(t, {}, { seatLogin: null })
  const b = await absent.open('/sign_in')
  assert.deepEqual(await absent.signIn(b), { sessionId: b, status: 'unavailable' })
  assert.equal(absent.handoffs.length, 1)
})

run('closing the session during a sign-in types nothing', async t => {
  let e = null, id = null
  e = await setup(t, { '/sign_in': form('/x', EMAIL + PASS) }, {
    creds: async () => { await e.browser.closeSession({ actorKind: 'bot', botId: 'bot-a', sessionId: id }); return CREDS },
  })
  id = await e.open('/sign_in')
  await assert.rejects(e.signIn(id), { code: 'BROWSER_SESSION_NOT_FOUND' })
  assert.equal(e.posts.length, 0)
})

run('only the own per_bot session on an https page is accepted', async t => {
  const e = await setup(t, {})
  const id = await e.open('/sign_in')
  await assert.rejects(e.browser.signIn({ botId: 'bot-b', sessionId: id, login: 'example' }), { code: 'BROWSER_TAB_FORBIDDEN' })
  await assert.rejects(e.browser.signIn({ botId: 'bot-a', sessionId: id, login: 'Bad Name' }), { code: 'BROWSER_SIGN_IN_INVALID' })
  const shared = (await e.browser.openSession({ actorKind: 'bot', botId: 'bot-a', url: ORIGIN, profileMode: 'shared' })).sessionId
  await assert.rejects(e.signIn(shared), { code: 'BROWSER_SIGN_IN_UNSUPPORTED' })
})

// The real chain with a throwaway item: engine -> facade port -> IPC validators -> auth-mediation core -> the item.
const realPort = (lines) => {
  const fields = { username: CREDS.username, password: CREDS.password, allowed_origin: ORIGIN, account_scope: 'seat-browser-login' }
  const policy = { ...emptyPolicy(), vault: 'v', bots: { 'bot-a': { grants: [{ command: 'browser-login example' }] } } }
  const core = createAuthCore({ store: { read: async () => structuredClone(policy), write: async () => {} }, audit: line => lines.push(line), roots: () => ({ 'bot-a': '/srv/bellteam/bots/bot-a' }),
    items: createItemCache({ runOp: async () => ({ code: 0, stderr: '', stdout: JSON.stringify({ fields: Object.entries(fields).map(([label, value]) => ({ id: label, label, value })) }) }) }) })
  return createAuthMediationSeatBrowserLogin({ controller: { request: async (method, params) => {
    assert.equal(method, 'browserLogin.acquireForBot')
    validateAuthMediationRequest(method, params, { generation: 'g' })
    const answer = await core.browserLoginForBot(params)
    validateAuthMediationResult(method, answer)
    return answer
  } } }).seatBrowserLogin
}

run('real chain: the granted Bot passes the form; another login is denied; no value in the result or the audit', async t => {
  const lines = []
  const e = await setup(t, { '/sign_in': form('/done', EMAIL + PASS), '/done': '=>/home' }, { creds: realPort(lines) })
  const id = await e.open('/sign_in')
  const result = await e.signIn(id)
  assert.deepEqual(result, { sessionId: id, status: 'form_passed' })
  assert.match(e.posts[0], /seat-user/u)
  await e.noLeak(result, id)
  for (const value of VALUES) assert.ok(!JSON.stringify(lines).includes(value))
  await e.intercept(e.tabs[0])
  await e.tabs[0].send('Page.navigate', { url: ORIGIN + '/sign_in' })
  await new Promise(r => setTimeout(r, 1000))
  assert.deepEqual(await e.browser.signIn({ botId: 'bot-a', sessionId: id, login: 'other' }), { sessionId: id, status: 'denied' })
})
