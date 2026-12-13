import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDriver, createGeminiPage, createGeminiWebSeat, createGeminiWebSeatPort, createSeatFs, createSessionStore, createToolHub, fsBackend, parseMcpCalls, seatFsToolNames } from '../src/gemini-web/index.mjs'
import { bindRatchet } from '../src/gemini-web/assemble.mjs'

const fakePage = (replies, { login = false } = {}) => {
  const sent = []
  return { sent, stopped: false, open: async url => url ?? 'https://gemini.google.com/app/new', url: () => 'https://gemini.google.com/app/abc',
    loginRequired: async () => login, send: async (text, images) => { sent.push({ text, images }) }, awaitReply: async () => replies.shift(), stop: async function () { this.stopped = true } }
}
const mk = async (page, backend) => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const store = createSessionStore(() => dir)
  const hub = createToolHub([backend ?? { names: () => ['echo'], call: async (_, a) => 'got ' + a.x }])
  return { dir, store, driver: createDriver({ acquire: async () => page, store, hubFor: async () => ({ hub }) }) }
}

test('parseMcpCalls reads blocks, flags bare json and invalid blocks', () => {
  assert.deepEqual(parseMcpCalls('a <mcp_call>{"tool":"x","arguments":{"y":1}}</mcp_call>').calls, [{ tool: 'x', arguments: { y: 1 } }])
  assert.equal(parseMcpCalls('```json\n{"tool":"x"}\n```').bare, true)
  assert.equal(parseMcpCalls('<mcp_call>nope</mcp_call>').invalid, 1)
  assert.deepEqual(parseMcpCalls('plain'), { calls: [], bare: false, invalid: 0 })
})

test('turn loops tool results back until a final answer and saves the chat URL', async () => {
  const page = fakePage(['<mcp_call>{"tool":"echo","arguments":{"x":"1"}}</mcp_call>', 'final'])
  const { driver, store } = await mk(page)
  const r = await driver.run({ botId: 'b', text: 'hi', launchContext: 'CTX' })
  assert.deepEqual(r, { state: 'done', text: 'final' })
  assert.match(page.sent[0].text, /CTX/u); assert.match(page.sent[1].text, /got 1/u)
  assert.equal((await store.load('b')).chatUrl, 'https://gemini.google.com/app/abc')
})

test('login page ends the turn as awaiting_login without sending', async () => {
  const page = fakePage([], { login: true })
  const { driver } = await mk(page)
  assert.deepEqual(await driver.run({ botId: 'b', text: 'hi' }), { state: 'awaiting_login' })
  assert.equal(page.sent.length, 0)
})

test('a bare tool block is repaired once, then accepted as final', async () => {
  const page = fakePage(['```json\n{"tool":"echo"}\n```', 'ok'])
  const { driver } = await mk(page)
  assert.equal((await driver.run({ botId: 'b', text: 'hi' })).text, 'ok')
  assert.match(page.sent[1].text, /mcp_call/u)
})

test('stop drops tool calls and presses the page stop button', async () => {
  const page = fakePage(['<mcp_call>{"tool":"echo","arguments":{}}</mcp_call>'])
  let called = false
  const { driver } = await mk(page, { names: () => ['echo'], call: async () => { called = true; return 'x' } })
  const origAwait = page.awaitReply
  page.awaitReply = async () => { const p = driver.stop('b'); const r = await origAwait(); await p; return r }
  assert.deepEqual(await driver.run({ botId: 'b', text: 'hi' }), { state: 'stopped' })
  assert.equal(called, false); assert.equal(page.stopped, true)
})

test('seat port: ready/watch, login wait, abort and success map to execution codes', async () => {
  const events = []
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const run = async (driverResult, opts = {}) => {
    const port = createGeminiWebSeatPort({ driver: { run: async () => driverResult, stop: async () => { stopped = true } }, instructions: async () => 'CTX' })
    port.watch(e => events.push(e))
    return { port, result: await port.run({ botId: 'b', text: 'hi', projectRoot: dir, ...opts }).catch(e => e.code ?? e) }
  }
  let stopped = false
  const a = await run({ state: 'awaiting_login' })
  assert.equal(a.result, 'GEMINI_WEB_AUTH_REQUIRED'); assert.equal(a.port.ready('b').state, 'login_required')
  a.port.loginDone('b'); assert.deepEqual(events.map(e => e.state), ['login_required', 'ready']); assert.equal(a.port.ready('b').notice, null)
  assert.equal((await run({ state: 'stopped' })).result, 'ABORT_ERR')
  const e2 = []
  const ok = createGeminiWebSeatPort({ driver: { run: async () => ({ state: 'done', text: 'T' }), stop: async () => {} }, instructions: async () => 'CTX' })
  assert.deepEqual(await ok.run({ botId: 'b', text: 'x', emit: e => e2.push(e) }), { text: 'T' }); assert.deepEqual(e2, [{ kind: 'text', text: 'T' }])
  const ac = new AbortController(); ac.abort()
  await assert.rejects(ok.run({ botId: 'b', text: 'x', signal: ac.signal }), { code: 'ABORT_ERR' })
})

test('gemini page: send reports the missing selector; awaitReply waits until the text settles; login host is detected', async () => {
  const seq = []
  const cdp = { send: async (method, p) => {
    if (method !== 'Runtime.evaluate') return {}
    const e = p.expression
    if (e === 'location.hostname') return { result: { value: seq.host ?? 'gemini.google.com' } }
    if (e.includes('const input')) return { result: { value: seq.send ?? 'ok' } }
    if (e.includes('querySelectorAll')) { const n = seq.shift(); return { result: { value: n } } }
    return { result: { value: 'complete' } }
  } }
  let done = 0
  const page = createGeminiPage({ cdp, onLoginDone: () => done++, pollMs: 1, settleMs: 5 })
  seq.send = 'send'
  await assert.rejects(page.send('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' })
  seq.send = 'ok'; await page.send('x', ['aGk='])
  seq.push({ text: 'a', busy: true }, { text: 'ab', busy: true }, { text: 'ab', busy: false })
  seq.push(...Array(20).fill({ text: 'ab', busy: false }))
  assert.equal(await page.awaitReply(), 'ab')
  assert.equal(await page.loginRequired(), false); assert.equal(done, 1)
  seq.host = 'accounts.google.com'; assert.equal(await page.loginRequired(), true)
})

test('seat fs bash: command-denial check runs before exec, noteCommand after, reads are noted', async () => {
  const ran = [], noted = [], reads = []
  const fs = createSeatFs({ cwd: '/tmp', exec: async (_c, a) => { ran.push(a[1]); return { code: 0, out: 'ok' } },
    commandIssue: command => (/push origin main/u.test(command) ? 'bellteam: [no-direct-push-main] no' : null),
    noteCommand: c => noted.push(c), noteRead: t => reads.push(t) })
  assert.equal(await fs.call('bash', { command: 'git push origin main' }), 'bellteam: [no-direct-push-main] no')
  assert.deepEqual(ran, []); assert.deepEqual(noted, [])
  assert.equal(await fs.call('bash', { command: 'gh pr list' }), 'ok')
  assert.deepEqual(ran, ['gh pr list']); assert.deepEqual(noted, ['gh pr list']); assert.equal(reads.length, 2)
})

test('bindRatchet: the seat id is the Ratchet session; release is denied until gh pr list was noted for that seat', async () => {
  const ledger = new Set()
  const r = {
    commandIssue: (command, _cwd, seen) => (/release create/u.test(command) && !seen() ? 'bellteam: [release-pr-sweep] run gh pr list' : null),
    noteCommand: (sid, command) => { if (/pr list/u.test(command)) ledger.add(sid + ':gh-pr-list') },
    readNoted: (sid, id) => ledger.has(sid + ':' + id), noteReads: (sid, text) => ledger.add(sid + ':read:' + text), diagramIssue: (_f, check) => (check('m') ? null : 'read the README first'),
  }
  const a = bindRatchet(r, 'bot-a'), b = bindRatchet(r, 'bot-b')
  assert.match(a.commandIssue('gh release create v1', '/x'), /release-pr-sweep/u)
  a.noteCommand('gh pr list --state open')
  assert.equal(a.commandIssue('gh release create v1', '/x'), null)
  assert.match(b.commandIssue('gh release create v1', '/x'), /release-pr-sweep/u)
  assert.match(a.diagramIssue('/x/src/a.mjs'), /README/u)
  assert.deepEqual(bindRatchet({}, 'x'), { diagramIssue: undefined, commandIssue: undefined, noteCommand: undefined, noteRead: undefined })
})

test('fork mode has no bash; normal bash is refused when Ratchet names a missing diagram', async () => {
  assert.ok(!seatFsToolNames('fork').includes('bash'))
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  await writeFile(join(dir, 'a.txt'), 'l1\nl2\n')
  const fs = createSeatFs({ cwd: dir, mode: 'fork' })
  assert.equal(await fs.call('read_file', { path: 'a.txt' }), '1\tl1\n2\tl2\n3\t')
  await assert.rejects(fs.call('bash', { command: 'ls' }), /SEATFS_TOOL_UNAVAILABLE/u)
  const guarded = createSeatFs({ cwd: dir, diagramIssue: file => (file === '/x/src/a.mjs' ? 'read the README first' : null), exec: async () => ({ code: 0, out: 'ran' }) })
  assert.match(await guarded.call('bash', { command: 'echo 1 > /x/src/a.mjs' }), /diagram-first.*README/u)
  assert.equal(await guarded.call('bash', { command: 'ls' }), 'ran')
  assert.deepEqual(await createToolHub([fsBackend(fs)]).call('nope', {}), { error: 'unknown tool nope' })
})

test('assembly: seat-mcp gets the seat header, login wait ends by itself when the Owner logs in', async () => {
  const made = []
  const mcpBackend = opts => { made.push(opts); return { init: async () => {}, names: () => ['sendmessage'], call: async (t, a) => 'sent ' + JSON.stringify(a), close: async () => { opts.closed = true } } }
  let host = 'accounts.google.com'
  const cdp = { send: async (method, p) => ({ result: { value: p?.expression === 'location.hostname' ? host : 'complete' } }) }
  const tab = { acquire: async () => ({ cdp }), requestOwnerLogin: async () => ({ ok: true }) }
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const userTools = () => [{ init: async () => { throw new Error('start failed') }, names: () => [] }, { init: async () => {}, names: () => ['github.get_pr'], call: async () => 'pr', close: async () => {} }]
  const seat = createGeminiWebSeat({ userTools, geminiTab: tab, launchContext: async () => 'CTX', projectRoot: () => dir, internalPort: 4181, callBridgeEnabled: true, mcpBackend, loginPollMs: 5 })
  const events = []
  seat.watch(e => events.push(e.state))
  await assert.rejects(seat.run({ botId: 'b', text: 'hi' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.equal(seat.ready('b').state, 'login_required')
  assert.deepEqual(made.map(m => m.url), ['http://127.0.0.1:4181/mcp', 'http://127.0.0.1:4181/mcp/call-bridge'])
  assert.deepEqual(made.map(m => Object.keys(m.headers)[0]), ['X-Bellteam-Seat', 'X-Call-Bridge-Caller-Id'])
  assert.ok(made.every(m => m.closed))
  host = 'gemini.google.com'
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.deepEqual(events, ['login_required', 'ready'])
})
