import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { SEL, createForegroundLock, modelOf, chatUrlOf, createDriver as createFrozenDriver, createGeminiPage, createGeminiWebSeat, createGeminiWebSeatPort, MAX_PASTE_CHARS, splitMessage, createSeatFs, createSessionStore, createToolHub, createMcpBackend, fsBackend, parseMcpCalls, seatFsToolNames } from '../src/gemini-web/index.mjs'
import { bindRatchet } from '../src/gemini-web/assemble.mjs'
import { GEMINI_REFUSAL_NOTICE, STEER_NOTE } from '../src/gemini-web/driver.mjs'
import { inspectDefinition } from '../src/diagrams/definition.mjs'
import turnMachine from '../src/gemini-web/turn.machine.json' with { type: 'json' }
import cloneEntryMachine from '../src/gemini-web/clone-entry.machine.json' with { type: 'json' }
import sendMachine from '../src/gemini-web/send.machine.json' with { type: 'json' }
import loginMachine from '../src/gemini-web/login.machine.json' with { type: 'json' }
import replyMachine from '../src/gemini-web/reply.machine.json' with { type: 'json' }
import { resetIso } from '../src/gemini-web/gemini-page.mjs'
import { createMemory } from '../src/gemini-web/memory.mjs'
import { createCloneStore } from '../src/gemini-web/session-store.mjs'
import { geminiLaunchText } from '../src/gemini-web-mount.mjs'

// The tool-loop tests below run the old loop on purpose (pseudoMcp: true); the frozen default is tested at the end.
const createDriver = options => createFrozenDriver({ pseudoMcp: true, connectorMention: '', ...options })

// A stand-in for the seat runner: runs the command locally (the real one is runtime seat-process, as the seat user).
const localRun = (command, args = [], { input } = {}) => new Promise(resolve => {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', c => { stdout += c }); child.stderr.on('data', c => { stderr += c })
  child.on('error', e => resolve({ stdout, stderr: e.message, code: -1 }))
  child.on('close', code => resolve({ stdout, stderr, code }))
  child.stdin.on('error', () => {}); child.stdin.end(input)
})
const fakePage = (replies, { login = false } = {}) => {
  const sent = []
  return { sent, stopped: false, open: async url => url ?? 'https://gemini.google.com/app/new', url: () => 'https://gemini.google.com/app/abc',
    loginRequired: async () => login, send: async (text, images, onReady) => { onReady?.(); sent.push({ text, images }) }, awaitReply: async () => replies.shift(), stop: async function () { this.stopped = true } }
}
const mk = async (page, backend) => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const store = createSessionStore(() => dir, () => localRun)
  const hub = createToolHub([backend ?? { names: () => ['echo'], call: async (_, a) => 'got ' + a.x }])
  return { dir, store, driver: createDriver({ acquire: async () => page, store, hubFor: async () => ({ hub }) }) }
}

test('parseMcpCalls reads blocks, flags bare json and invalid blocks', () => {
  assert.deepEqual(parseMcpCalls('a <mcp_call>{"tool":"x","arguments":{"y":1}}</mcp_call>').calls, [{ tool: 'x', arguments: { y: 1 } }])
  assert.equal(parseMcpCalls('```json\n{"tool":"x"}\n```').bare, true)
  assert.equal(parseMcpCalls('<mcp_call>nope</mcp_call>').invalid, 1)
  assert.deepEqual(parseMcpCalls('plain'), { calls: [], bare: false, invalid: 0 })
})

test('turn loops tool results back until a final answer and saves the chat URL (gw50-turn-loop)', async () => {
  const page = fakePage(['<mcp_call>{"tool":"echo","arguments":{"x":"1"}}</mcp_call>', 'final'])
  const { driver, store } = await mk(page)
  const r = await driver.run({ botId: 'b', text: 'hi', launchContext: 'CTX' })
  assert.deepEqual(r, { state: 'done', text: 'final' })
  assert.match(page.sent[0].text, /CTX/u); assert.match(page.sent[1].text, /got 1/u)
  assert.equal((await store.load('b')).chatUrl, 'https://gemini.google.com/app/abc')
})

test('login page ends the turn as awaiting_login without sending (gw50-open-login)', async () => {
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
    if (e.includes('const input')) return { result: { value: seq.send ?? { x: 5, y: 5, inputLenBefore: 1, sendAria: 'Send', sendClass: 'b' } } }
    if (e.includes('querySelectorAll') && e.trim().endsWith('.length')) return { result: { value: seq.base ?? 0 } }
    if (e.includes('querySelectorAll')) { const n = seq.shift(); return { result: { value: n } } }
    return { result: { value: 'complete' } }
  } }
  let done = 0
  const page = createGeminiPage({ cdp, onLoginDone: () => done++, pollMs: 1, settleMs: 5 })
  seq.send = 'send'
  await assert.rejects(page.send('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' })
  seq.send = undefined; await page.send('x', ['aGk='])
  seq.push({ count: 1, text: 'a', busy: true }, { count: 1, text: 'ab', busy: true }, { count: 1, text: 'ab', busy: false })
  seq.push(...Array(20).fill({ count: 1, text: 'ab', busy: false }))
  assert.equal(await page.awaitReply(), 'ab')
  assert.equal(await page.loginRequired(), false); assert.equal(done, 1)
  seq.host = 'accounts.google.com'; assert.equal(await page.loginRequired(), true)
})

test('seat fs bash: command-denial check runs before exec, noteCommand after, reads are noted', async () => {
  const ran = [], noted = [], reads = []
  const fs = createSeatFs({ cwd: '/tmp', run: async (_c, a) => { ran.push(a[1]); return { code: 0, stdout: 'ok', stderr: '' } },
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
  assert.deepEqual(bindRatchet({}, 'x', '/p'), { bugLockIssue: undefined, diagramIssue: undefined, commandIssue: undefined, noteCommand: undefined, noteRead: undefined })
  // gw10p: the gh pr create / merge gates (prCommandIssue) are chained after commandIssue, and work alone
  const both = bindRatchet({ commandIssue: () => null, prCommandIssue: (c, cwd) => (/pr create/u.test(c) ? 'bellteam: [pr-create-test-evidence] ' + cwd : null) }, 'bot-a')
  assert.match(both.commandIssue('gh pr create --fill', '/w'), /pr-create-test-evidence\] \/w/u); assert.equal(both.commandIssue('ls', '/w'), null)
  const first = bindRatchet({ commandIssue: () => 'bellteam: [no-direct-push-main] x', prCommandIssue: () => 'bellteam: [pr] y' }, 'bot-a')
  assert.match(first.commandIssue('git push origin main', '/w'), /no-direct-push-main/u)
  assert.match(bindRatchet({ prCommandIssue: () => 'bellteam: [pr-only] z' }, 'bot-a').commandIssue('gh pr merge 1', '/w'), /pr-only/u)
})

test('onSent fires once, before the first text goes in, and never for a signed-out page', async () => {
  const page = fakePage(['final'])
  const { driver } = await mk(page)
  let sent = 0
  await driver.run({ botId: 'b', text: 'hi', onSent: () => { sent++; assert.equal(page.sent?.length ?? 0, 0) } })
  assert.equal(sent, 1)
})
test('onSent fires once for a two-iteration turn (a tool round does not re-fire it)', async () => {
  const page = fakePage(['<mcp_call>{"tool":"echo","arguments":{"x":"1"}}</mcp_call>', 'final'])
  const { driver } = await mk(page)
  let sent = 0
  await driver.run({ botId: 'b', text: 'hi', onSent: () => { sent++ } })
  assert.equal(sent, 1)
})
test('emit keys match execution: tool_use {id,name,input} and tool_result {id,output}, one unique id per call', async () => {
  const page = fakePage(['<mcp_call>{"tool":"echo","arguments":{"x":"1"}}</mcp_call><mcp_call>{"tool":"echo","arguments":{"x":"2"}}</mcp_call>', 'final'])
  const { driver } = await mk(page)
  const events = []
  await driver.run({ botId: 'b', text: 'hi', emit: e => events.push(e) })
  const uses = events.filter(e => e.kind === 'tool_use'), results = events.filter(e => e.kind === 'tool_result')
  assert.deepEqual(uses.map(e => Object.keys(e).sort()), [['id', 'input', 'kind', 'name'], ['id', 'input', 'kind', 'name']])
  assert.deepEqual(results.map(e => Object.keys(e).sort()), [['id', 'kind', 'output'], ['id', 'kind', 'output']])
  assert.equal(new Set(uses.map(e => e.id)).size, 2)
  assert.deepEqual(results.map(e => e.id).sort(), uses.map(e => e.id).sort())
  assert.equal(uses[0].name, 'echo'); assert.deepEqual(uses[0].input, { x: '1' }); assert.equal(results[0].output, 'got 1')
})

test('first prompt carries the mcp_call format and expand_tools; expand_tools returns description and schema from backends and SeatFs', async () => {
  const fs = createSeatFs({ cwd: '/tmp', run: localRun })
  const mcp = { names: () => ['sendmessage'], describe: () => [{ name: 'sendmessage', description: 'send', inputSchema: { type: 'object' } }], call: async () => 'x' }
  const hub = createToolHub([mcp, fsBackend(fs)])
  const page = fakePage(['<mcp_call>{"tool":"expand_tools","arguments":{"names":["sendmessage","read_file","nope"]}}</mcp_call>', 'final'])
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const driver = createDriver({ acquire: async () => page, store: createSessionStore(() => dir, () => localRun), hubFor: async () => ({ hub }) })
  await driver.run({ botId: 'b', text: 'hi', launchContext: 'CTX' })
  assert.match(page.sent[0].text, /<mcp_call>\{"tool":"名前","arguments":\{\.\.\.\}\}<\/mcp_call>/u)
  assert.match(page.sent[0].text, /expand_tools/u); assert.match(page.sent[0].text, /sendmessage, .*expand_tools, new_chat/u)
  const out = await hub.call('expand_tools', { names: ['sendmessage', 'read_file', 'nope'] })
  assert.deepEqual(out[0], { name: 'sendmessage', description: 'send', inputSchema: { type: 'object' } })
  assert.equal(out[1].name, 'read_file'); assert.equal(out[1].inputSchema.required[0], 'path'); assert.match(out[1].description, /行番号/u)
  assert.equal(out[2].error, 'unknown tool')
  assert.match(page.sent[1].text, /read_file/u)
})

test('an image from read_image is pasted on the next send only, not on later iterations', async () => {
  const page = fakePage(['<mcp_call>{"tool":"pic","arguments":{}}</mcp_call>', '<mcp_call>{"tool":"echo","arguments":{"x":"2"}}</mcp_call>', '<mcp_call>{"tool":"echo","arguments":{"x":"3"}}</mcp_call>', 'final'])
  const { driver } = await mk(page, { names: () => ['pic', 'echo'], call: async (tool, a) => (tool === 'pic' ? { image: 'IMG1', path: '/p.png' } : 'got ' + a.x) })
  await driver.run({ botId: 'b', text: 'hi', images: ['USER'] })
  assert.deepEqual(page.sent.map(s => s.images), [['USER'], ['IMG1'], [], []])
})

test('new_chat tool and a leading /new clear the chat URL and continue in a blank chat', async () => {
  const opened = []
  const page = fakePage(['<mcp_call>{"tool":"new_chat","arguments":{}}</mcp_call>', 'final'])
  const open = page.open; page.open = async url => { opened.push(url); return open(url) }
  const { driver, store } = await mk(page)
  await store.save('b', { chatUrl: 'https://gemini.google.com/app/old', chars: 5, turns: 1 })
  await driver.run({ botId: 'b', text: 'follow up' })
  assert.deepEqual(opened, ['https://gemini.google.com/app/old', null])
  assert.match(page.sent[1].text, /Tools: /u) // the blank chat starts with the preamble again
  assert.equal((await store.load('b')).chatUrl, 'https://gemini.google.com/app/abc')
  const page2 = fakePage(['ok']); const opened2 = []; const o2 = page2.open; page2.open = async url => { opened2.push(url); return o2(url) }
  const m = await mk(page2)
  await m.store.save('b', { chatUrl: 'https://gemini.google.com/app/old', chars: 5, turns: 1 })
  await m.driver.run({ botId: 'b', text: '/new audit everything' })
  assert.deepEqual(opened2, [null]); assert.match(page2.sent[0].text, /audit everything$/u); assert.doesNotMatch(page2.sent[0].text, /\/new/u)
})

test('P2: awaitReply ignores the previous reply (marked seen at send) and waits for an unmarked node', async () => {
  const seq = []
  const cdp = { send: async (method, p) => {
    if (method !== 'Runtime.evaluate') return {}
    const e = p.expression
    if (e.includes('const input')) return { result: { value: { x: 5, y: 5, inputLenBefore: 1, sendAria: 'Send', sendClass: 'b' } } }
    if (e.includes('querySelectorAll')) return { result: { value: seq.shift() ?? { count: 1, text: 'NEW', busy: false } } }
    return { result: { value: 'complete' } }
  } }
  const page = createGeminiPage({ cdp, pollMs: 1, settleMs: 5 })
  await page.send('x')
  // the old reply is marked seen: no unmarked node (count 0) for many polls, even with its stop button gone, before the new node appears
  seq.push(...Array(30).fill({ count: 0, text: '<mcp_call>{"tool":"old","arguments":{}}</mcp_call>', busy: false }))
  assert.equal(await page.awaitReply(), 'NEW')
})

test('P4: a /new on its own line works under a Bot DM envelope', async () => {
  const opened = []
  const page = fakePage(['ok']); const o = page.open; page.open = async url => { opened.push(url); return o(url) }
  const { driver, store } = await mk(page)
  await store.save('b', { chatUrl: 'https://gemini.google.com/app/old', chars: 9, turns: 1 })
  await driver.run({ botId: 'b', text: '「トロニー」からあなたへ次のメッセージが届いています。\n\n/new 監査をやり直して' })
  assert.deepEqual(opened, [null]); assert.doesNotMatch(page.sent[0].text, /\/new/u); assert.match(page.sent[0].text, /監査をやり直して/u)
})

test('gw11: bug-cause lock is read from the seat project and gates bash write targets and commands', async () => {
  const seen = []
  const r = { bugLockIssue: (file, io) => { seen.push([file, io.env.BELLTEAM_PROJECT]); return file.endsWith('.mjs') ? 'bellteam: [bug-cause-lock] p/t' : null }, bugLockCommandIssue: (c, io) => (/sed -i/u.test(c) ? 'bellteam: [bug-cause-lock] cmd ' + io.env.BELLTEAM_PROJECT : null), commandIssue: () => 'bellteam: [other]' }
  const a = bindRatchet(r, 'bot-a', '/srv/p/bot-a')
  assert.match(a.bugLockIssue('/srv/p/bot-a/src/x.mjs'), /bug-cause-lock/u); assert.equal(a.bugLockIssue('/srv/p/bot-a/README.md'), null)
  assert.deepEqual(seen[0], ['/srv/p/bot-a/src/x.mjs', '/srv/p/bot-a'])
  assert.match(a.commandIssue('sed -i s/a/b/ x.mjs', '/w'), /cmd \/srv\/p\/bot-a/u); assert.match(a.commandIssue('ls', '/w'), /\[other\]/u)
  assert.equal(bindRatchet({ bugLockIssue: () => 'x' }, 'bot-a').bugLockIssue, undefined) // no project -> no lock read
  assert.equal(bindRatchet({ bugLockCommandIssue: () => 'x' }, 'bot-a', '/p').commandIssue('echo > a.mjs', '/w'), 'x')
  const ran = []
  const fs = createSeatFs({ cwd: '/seat/proj', bugLockIssue: file => (file === '/seat/proj/src/a.mjs' ? 'bellteam: [bug-cause-lock] p/t' : null), run: async (_c, args) => { ran.push(args[1]); return { code: 0, stdout: 'ran', stderr: '' } } })
  assert.match(await fs.call('bash', { command: 'echo x > src/a.mjs' }), /bug-cause-lock/u)
  assert.equal(await fs.call('bash', { command: 'echo x > docs/a.md' }), 'ran'); assert.deepEqual(ran, ['echo x > docs/a.md'])
})

test('P5: a relative redirect target is resolved against the seat cwd before diagram-first', async () => {
  const seen = []
  const fs = createSeatFs({ cwd: '/seat/proj', diagramIssue: file => { seen.push(file); return file === '/seat/proj/src/a.mjs' ? 'read the README first' : null }, run: async () => ({ code: 0, stdout: 'ran', stderr: '' }) })
  assert.match(await fs.call('bash', { command: 'echo x > src/a.mjs' }), /diagram-first.*README/u)
  assert.equal(await fs.call('bash', { command: 'ls > /dev/null' }), 'ran')
  assert.deepEqual(seen, ['/seat/proj/src/a.mjs'])
})

test('Q1: stop during a bash that never ends aborts the runner and ends the turn, freeing the slot', async () => {
  let aborted = false, started
  const began = new Promise(resolve => { started = resolve })
  const seatRunner = () => (command, args, { signal } = {}) => new Promise((resolve, reject) => {
    started()
    signal?.addEventListener('abort', () => { aborted = true; reject(Object.assign(new Error('ABORT_ERR'), { code: 'ABORT_ERR' })) }, { once: true })
  })
  const page = fakePage(['<mcp_call>{"tool":"bash","arguments":{"command":"tail -f /dev/null"}}</mcp_call>'])
  const tab = { acquire: async () => ({ cdp: {} }) }
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const seat = createGeminiWebSeat({ pseudoMcp: true, geminiTab: tab, launchContext: async () => '', projectRoot: () => dir, internalPort: 1, mcpBackend: () => ({ init: async () => {}, names: () => [], call: async () => '', close: async () => {} }),
    userTools: () => [], ratchet: async () => ({}), seatRunner: () => (command, args, o = {}) => (command === 'bash' ? seatRunner()(command, args, o) : localRun(command, args, o)) })
  // drive through the real assembly but with our page: acquire returns a CDP-less page, so use the driver directly with the assembly's hub
  const store = createSessionStore(() => dir, () => localRun)
  const mkDriver = createDriver
  const driver = mkDriver({ acquire: async () => page, store, hubFor: async (botId, mode, signal) => ({ hub: createToolHub([fsBackend(createSeatFs({ cwd: dir, run: (c, a, o) => seatRunner()(c, a, { ...o, signal }) }))]) }) })
  const run = driver.run({ botId: 'b', text: 'hi' })
  await began
  await driver.stop('b')
  assert.deepEqual(await run, { state: 'stopped' }); assert.equal(aborted, true)
  const next = fakePage(['done']); const d2 = mkDriver({ acquire: async () => next, store, hubFor: async () => ({ hub: createToolHub([]) }) })
  assert.equal((await d2.run({ botId: 'c', text: 'x' })).state, 'done')
  assert.ok(seat)
})

test('fork mode has no bash; normal bash is refused when Ratchet names a missing diagram', async () => {
  assert.ok(!seatFsToolNames('fork').includes('bash'))
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  await writeFile(join(dir, 'a.txt'), 'l1\nl2\n')
  const fs = createSeatFs({ cwd: dir, mode: 'fork', run: localRun })
  assert.equal(await fs.call('read_file', { path: 'a.txt' }), '1\tl1\n2\tl2\n3\t')
  await assert.rejects(fs.call('bash', { command: 'ls' }), /SEATFS_TOOL_UNAVAILABLE/u)
  const guarded = createSeatFs({ cwd: dir, diagramIssue: file => (file === '/x/src/a.mjs' ? 'read the README first' : null), run: async () => ({ code: 0, stdout: 'ran', stderr: '' }) })
  assert.match(await guarded.call('bash', { command: 'echo 1 > /x/src/a.mjs' }), /diagram-first.*README/u)
  assert.equal(await guarded.call('bash', { command: 'ls' }), 'ran')
  assert.deepEqual(await createToolHub([fsBackend(fs)]).call('nope', {}), { error: 'unknown tool nope' })
})

test('assembly: seat-mcp gets the seat header, login wait ends by itself when the Owner logs in', async () => {
  const made = []
  const mcpBackend = opts => { made.push(opts); return { init: async () => {}, names: () => ['sendmessage'], call: async (t, a) => 'sent ' + JSON.stringify(a), close: async () => { opts.closed = true } } }
  let host = 'accounts.google.com'
  const probe = () => ({ off: host === 'accounts.google.com', input: host !== 'accounts.google.com', n: 0, href: 'https://' + host + '/app' }) // the open() readiness probe answers an object
  const cdp = { send: async (method, p) => ({ result: { value: p?.expression === 'location.hostname' ? host : p?.expression?.includes('input:') ? probe() : 'complete' } }) }
  const tab = { acquire: async () => ({ cdp }), requestOwnerLogin: async () => ({ ok: true }) }
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const userTools = () => [{ init: async () => { throw new Error('start failed') }, names: () => [] }, { init: async () => {}, names: () => ['github.get_pr'], call: async () => 'pr', close: async () => {} }]
  const seat = createGeminiWebSeat({ pseudoMcp: true, userTools, geminiTab: tab, launchContext: async () => 'CTX', projectRoot: () => dir, internalPort: 4181, callBridgeEnabled: true, mcpBackend, loginPollMs: 5, seatRunner: () => localRun })
  const events = []
  seat.watch(e => events.push(e.state))
  await assert.rejects(seat.run({ botId: 'b', text: 'hi' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.equal(seat.ready('b').state, 'login_required')
  assert.deepEqual(made.map(m => m.url), ['http://127.0.0.1:4181/mcp', 'http://127.0.0.1:4181/mcp/call-bridge'])
  assert.deepEqual(made.map(m => m.headers), [{ 'X-Bellteam-Seat': 'b' }, { 'X-Call-Bridge-Caller-Id': 'b', 'X-Bellteam-Seat': 'b' }]) // seat-mcp refuses /mcp/call-bridge without the seat header (BELLTEAM_SEAT_UNRESOLVED)
  assert.ok(made.every(m => m.closed))
  host = 'gemini.google.com'
  while (events.at(-1) !== 'ready') await new Promise(resolve => setTimeout(resolve, 5)) // a wait that never ends is left to the suite's own limit
  assert.deepEqual(events, ['login_required', 'ready'])
})

test('assembly: a clone gets the call-bridge backend as the Bot, with its own seat header (seat-clones §3)', async () => {
  const made = []
  const mcpBackend = opts => { made.push(opts); return { init: async () => {}, names: () => [], call: async () => '', close: async () => {} } }
  const cdp = { send: async () => { throw new Error('tab gone') } }
  const tab = { acquire: async () => ({ cdp }), acquireFork: async () => ({ cdp, close: async () => {} }), requestOwnerLogin: async () => ({ ok: true }) }
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const cwd = join(dir, 'work', '.clones', '0123456789ab')
  const seat = createGeminiWebSeat({ pseudoMcp: true, userTools: () => [], geminiTab: tab, launchContext: async () => 'CTX', projectRoot: () => dir, internalPort: 4181, callBridgeEnabled: true, mcpBackend, seatRunner: () => localRun })
  await assert.rejects(seat.run({ mode: 'clone', botId: 'b', sessionName: 'b-clone-0123456789ab', cwd, text: 'task', addendumPrompt: 'a' }), /tab gone/u)
  assert.deepEqual(made.map(m => m.headers), [{ 'X-Bellteam-Seat': 'b-clone-0123456789ab' }, { 'X-Call-Bridge-Caller-Id': 'b', 'X-Bellteam-Seat': 'b-clone-0123456789ab' }])
})

test('gw04f: chatUrlOf keeps only /app/<chatId>; awaitReply re-reads the SPA url so the root /app is never saved', async () => {
  assert.equal(chatUrlOf('https://gemini.google.com/app'), null)
  assert.equal(chatUrlOf('https://gemini.google.com/app?hl=ja'), null)
  assert.equal(chatUrlOf('https://gemini.google.com/app/abc123'), 'https://gemini.google.com/app/abc123')
  const st = { href: 'https://gemini.google.com/app' }
  const cdp = { send: async (m, p) => {
    if (m !== 'Runtime.evaluate') return {}
    const e = p.expression
    if (e.includes('const input')) { st.href = 'https://gemini.google.com/app/abc123'; return { result: { value: { x: 5, y: 5, inputLenBefore: 1, sendAria: 'Send', sendClass: 'b' } } } } // send() pushes the chat URL
    if (e.includes('busy:')) return { result: { value: { count: 1, text: 'hi', busy: false, href: st.href } } }
    if (e.includes('querySelectorAll') && e.trim().endsWith('.length')) return { result: { value: 0 } }
    return { result: { value: 'complete' } }
  } }
  const page = createGeminiPage({ cdp, pollMs: 1, settleMs: 5 })
  assert.equal(page.url(), null)
  await page.send('x'); assert.equal(await page.awaitReply(), 'hi')
  assert.equal(page.url(), 'https://gemini.google.com/app/abc123')
})

test('gw04f: loginRequired also detects the signed-out gemini.google.com landing page', async () => {
  const st = { signin: true }
  const cdp = { send: async (_m, p) => {
    if (p.expression === 'location.hostname') return { result: { value: 'gemini.google.com' } }
    return { result: { value: st.signin } }
  } }
  let done = 0
  const page = createGeminiPage({ cdp, onLoginDone: () => done++ })
  assert.equal(await page.loginRequired(), true); assert.equal(done, 0)
  st.signin = false; assert.equal(await page.loginRequired(), false); assert.equal(done, 1)
})

test('gw19: signed-out /app that still renders the composer and the Task switch is signed out, not SELECTOR_BROKEN', async () => {
  const dom = { out: true }
  const cdp = { send: async (_m, p) => ({ result: { value: p.expression === 'location.hostname' ? 'gemini.google.com' : /Sign in/u.test(p.expression) ? dom.out : false } }) }
  const page = createGeminiPage({ cdp })
  assert.equal(await page.loginRequired(), true)
  dom.out = false; assert.equal(await page.loginRequired(), false)
})

test('gw19: the driver answers awaiting_login when configure fails because Task was pressed while signed out (gw50-configure-login)', async () => {
  let login = false
  const broken = async () => { login = true; throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }) }
  const page = { open: async () => 'https://gemini.google.com/app', loginRequired: async () => login, configure: broken, listModels: broken }
  const driver = createDriver({ acquire: async () => page, store: { load: async () => ({ chatUrl: null, chars: 0, turns: 0 }), save: async () => {} }, hubFor: async () => ({ hub: {} }) })
  assert.deepEqual(await driver.run({ botId: 'b', text: 'hi' }), { state: 'awaiting_login' })
  login = false
  assert.deepEqual(await driver.listModels(), { state: 'awaiting_login' })
})

test('gw04f: open() of a saved chat waits for the input and for the old replies to stop appearing before returning', async () => {
  const href = 'https://gemini.google.com/app/abc123'
  const states = [{ input: false, n: 0 }, { input: true, n: 0 }, { input: true, n: 1 }, { input: true, n: 3 }]
  let polls = 0
  const cdp = { send: async (_m, p) => {
    const e = p.expression ?? ''
    if (e.includes('input:')) { polls++; return { result: { value: { off: false, ...(states.shift() ?? { input: true, n: 3 }), href } } } }
    if (e === 'location.href') return { result: { value: href } }
    return { result: { value: 'complete' } }
  } }
  const page = createGeminiPage({ cdp, pollMs: 1, settleMs: 10 })
  assert.equal(await page.open(href), href)
  assert.ok(polls >= 5, 'open waited past the first rendered input until the reply count settled at 3: ' + polls)
  assert.ok(SEL.reply.includes('model-thoughts'), 'the reply selector excludes Thinking-model thoughts')
})

test('gw10h: open() keeps the live chat when the tab is already on it, and navigates when it is not', async () => {
  const href = 'https://gemini.google.com/app/abc123'
  const nav = []
  const mkCdp = here => ({ send: async (m, p) => {
    if (m === 'Page.navigate') { nav.push(p.url); return {} }
    const e = p.expression ?? ''
    if (e.includes('has:')) return { result: { value: { href: here, has: true } } }
    if (e.includes('input:')) return { result: { value: { off: false, input: true, n: 1, href } } }
    if (e === 'location.href') return { result: { value: href } }
    return { result: { value: 'complete' } }
  } })
  assert.equal(await createGeminiPage({ cdp: mkCdp(href + '?hl=ja'), pollMs: 1, settleMs: 5 }).open(href), href)
  assert.deepEqual(nav, [], 'same chat id: no reload')
  await createGeminiPage({ cdp: mkCdp('https://gemini.google.com/app'), pollMs: 1, settleMs: 5 }).open(href)
  assert.deepEqual(nav, [href], 'blank /app: navigate to the saved chat')
})

test('gw10h: a saved chat that opens as a blank /app is started like a new chat, with the preamble (gw10h-resume-saved-chat)', async () => {
  const page = fakePage(['final', 'final'])
  const { driver, store, dir } = await mk(page)
  await store.save('b', { chatUrl: 'https://gemini.google.com/app/old', chars: 5, turns: 1 })
  page.open = async () => null // Gemini fell back to the blank chat
  await driver.run({ botId: 'b', text: 'hi', launchContext: 'CTX' })
  assert.match(page.sent[0].text, /CTX/u)
  page.open = async url => url
  await store.save('b', { chatUrl: 'https://gemini.google.com/app/old', chars: 5, turns: 1 })
  await driver.run({ botId: 'b', text: 'again', launchContext: 'CTX' })
  assert.equal(page.sent[1].text, 'again', 'the saved chat itself is resumed without the preamble')
})

test('gw10k/gw10n/gw10p: send() pastes once, submits with Enter in the composer (live-proven), falls back to the send button, and fails with a diagnostic when nothing submits', async () => {
  const { runInNewContext } = await import('node:vm')
  const run = ({ renamed = false, inputAfter = 0, sendAfter = 0, paste = true, enterSubmits = true, buttonSubmits = false, inputThrows = false, buttons, spinning = 0, chips = Infinity, cdpCut = false } = {}) => {
    const log = { spinLooks: 0, reloads: 0, inputLooks: 0, pastes: 0, typed: [], polls: 0, mouse: [], keys: [], front: 0, synthClicks: 0, order: [] }
    const state = { focus: null }
    const input = { innerText: '', focus() {}, getBoundingClientRect: () => ({ left: 10, top: 200, width: 200, height: 40 }), dispatchEvent(ev) { log.pastes++; state.files = ev.clipboardData.files; if (paste) input.innerText += ev.clipboardData.text; return true } }
    const mk = (over = {}) => ({ disabled: false, className: 'send-button', offsetParent: {}, getAttribute: k => (k === 'aria-label' ? 'Send message' : null), getBoundingClientRect: () => ({ left: 90, top: 40, width: 20, height: 20 }), click() { log.synthClicks++ }, ...over })
    const list = buttons ?? [mk()]
    const sandbox = { document: { execCommand: (c, _u, v) => { if (c !== 'insertText') return true; log.typed.push(v); input.innerText = v; return true }, elementFromPoint: () => ({ outerHTML: '<div class="overlay">covering</div>' }), body: { innerText: 'page text tail' },
      querySelectorAll: s => (s === SEL.send ? (++log.polls > sendAfter && input.innerText ? list : []) : s === '[aria-label]' ? (state.files ?? []).slice(0, chips).map(f => ({ getAttribute: () => (renamed ? f.name.replace('.png', '.jpg') : f.name) })) : []),
      querySelector: s => (s === SEL.uploading ? (++log.spinLooks > spinning ? null : {}) : s.includes('ql-editor') ? (++log.inputLooks > inputAfter ? input : null) : s === SEL.send ? (log.polls > sendAfter && input.innerText ? list[0] : null) : null) },
      atob, setTimeout: f => f(), DataTransfer: class { constructor() { this.files = []; this.items = { add: f => this.files.push(f) } } setData(_, v) { this.text = v } },
      File: class { constructor(_, name) { this.name = name } }, ClipboardEvent: class { constructor(type, o) { this.type = type; this.clipboardData = o.clipboardData } } }
    const cdp = { send: async (m, p) => {
      if (m === 'Runtime.evaluate' && cdpCut && p.expression.includes('__btBefore?.has')) throw new Error('Chromium did not answer Runtime.evaluate within 20s')
      if (m === 'Runtime.evaluate') return { result: { value: await runInNewContext(p.expression, sandbox) } }
      if (inputThrows) throw new Error('no Input domain')
      if (m === 'Page.bringToFront') { log.front++; log.order.push('front') }
      if (m === 'Page.reload') log.reloads++
      if (m === 'Input.dispatchMouseEvent') {
        log.mouse.push([p.type, p.x, p.y]); log.order.push('mouse')
        if (p.type === 'mousePressed') state.focus = p.x === 110 && p.y === 220 ? 'editor' : 'button'
        // the live probe: a real click on the send button does not submit; only the optional test switch lets it
        if (p.type === 'mouseReleased' && buttonSubmits && state.focus === 'button') input.innerText = ''
      }
      if (m === 'Input.dispatchKeyEvent') {
        log.keys.push([p.type, p.key, p.text, p.windowsVirtualKeyCode, p.nativeVirtualKeyCode]); log.order.push('key')
        // the live probe: Enter submits only when the composer was clicked first and the key carries text and the native code
        if (p.type === 'keyDown' && enterSubmits && state.focus === 'editor' && p.text === '\r' && p.nativeVirtualKeyCode === 13) input.innerText = ''
      }
      return {}
    } }
    return { log, send: (text, images) => createGeminiPage({ cdp, pollMs: 1 }).send(text, images) }
  }
  const late = run({ sendAfter: 3 }); await late.send('hello')
  assert.equal(late.log.pastes, 1); assert.deepEqual(late.log.typed, [], 'a paste that landed is not typed again')
  assert.ok(late.log.polls > 3, 'the send button appeared after a few polls: ' + late.log.polls)
  assert.deepEqual(late.log.order, ['front', 'mouse', 'mouse', 'mouse', 'key', 'key'], 'front, a real click on the composer, then Enter keyDown + keyUp')
  assert.deepEqual(late.log.mouse, [['mouseMoved', 110, 220], ['mousePressed', 110, 220], ['mouseReleased', 110, 220]], 'the composer centre, not the button')
  assert.deepEqual(late.log.keys, [['keyDown', 'Enter', '\r', 13, 13], ['keyUp', 'Enter', undefined, 13, 13]])
  assert.equal(late.log.synthClicks, 0, 'the synthetic click() is not used (isTrusted false)')
  // Send is enabled while pictures upload: nothing is submitted until each has its chip and no tile spins.
  const pics = [{ data: 'QQ==', mime: 'image/png' }, { data: 'QQ==', mime: 'image/png' }]
  const slow = run({ spinning: 4 }); await slow.send('hello', pics)
  assert.ok(slow.log.spinLooks > 4 && slow.log.keys.length === 2, 'Enter only after the uploads: ' + slow.log.spinLooks)
  await assert.rejects(run({ spinning: 1e9 }).send('hello', pics), { code: 'GEMINI_WEB_SELECTOR_BROKEN', failedStep: 'pictures_not_uploaded' })
  await assert.rejects(run({ chips: 1 }).send('hello', pics), { failedStep: 'pictures_not_uploaded' })
  // A CDP call is cut at 20 s, so the wait is made of short calls; any way out of a send with pictures empties the composer.
  const jpg = run({ renamed: true }); await jpg.send('hello', pics); assert.equal(jpg.log.keys.length, 2, 'a picture Gemini renamed to .jpg still counts')
  const waiting = run({ spinning: 100 }); await waiting.send('hello', Array(10).fill(pics[0]))
  assert.ok(waiting.log.spinLooks > 100 && waiting.log.reloads === 0, 'many short looks, no reload after a good send')
  const stuck = run({ spinning: 1e9 }); await assert.rejects(stuck.send('hello', pics)); assert.equal(stuck.log.reloads, 1)
  const thrown = run({ cdpCut: true }); await assert.rejects(thrown.send('hello', pics), /did not answer/u); assert.equal(thrown.log.reloads, 1)
  // Enter does nothing: a hidden, disabled or disabled-class match is skipped and the visible enabled button is clicked at its centre
  const bad = [{ disabled: false, className: 'send-button', offsetParent: null, getAttribute: () => null, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }), click() {} }, { disabled: true, className: 'send-button', offsetParent: {}, getAttribute: () => null, getBoundingClientRect: () => ({ left: 1, top: 1, width: 9, height: 9 }), click() {} }, { disabled: false, className: 'send-button mat-mdc-button-disabled', offsetParent: {}, getAttribute: () => null, getBoundingClientRect: () => ({ left: 2, top: 2, width: 9, height: 9 }), click() {} }, { disabled: false, className: 'send-button', offsetParent: {}, getAttribute: () => null, getBoundingClientRect: () => ({ left: 300, top: 100, width: 40, height: 20 }), click() {} }]
  const second = run({ enterSubmits: false, buttonSubmits: true, buttons: bad }); await second.send('hello')
  assert.deepEqual(second.log.mouse.slice(3), [['mouseMoved', 110, 220], ['mousePressed', 110, 220], ['mouseReleased', 110, 220], ['mouseMoved', 320, 110], ['mousePressed', 320, 110], ['mouseReleased', 320, 110]], 'the second try is Enter in the composer again, then the visible enabled button at its centre')
  assert.equal(second.log.keys.length, 4)
  // no Input domain on the handle: the page click is all that is left, and here it does nothing, so it fails with the diagnostic
  const noInput = run({ inputThrows: true }), w0 = [], realWarn = console.warn; console.warn = (...a) => w0.push(a.join(' '))
  try { await assert.rejects(noInput.send('hello'), /send not submitted/u) } finally { console.warn = realWarn }
  // gw16: the composer re-rendering right after open() (first turn after a restart) is waited for, not reported broken; one that never comes back is.
  const rerender = run({ inputAfter: 5 }); await rerender.send('hello'); assert.ok(rerender.log.inputLooks > 5 && rerender.log.pastes === 1)
  await assert.rejects(run({ inputAfter: 1e9 }).send('hello'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' })
  const never = run({ sendAfter: 1e9 })
  await assert.rejects(never.send('hello'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' })
  assert.equal(never.log.polls, 50)
  const empty = run({ paste: false }); await empty.send('hello again')
  assert.deepEqual(empty.log.typed, ['hello again'], 'an empty composer after the paste is filled by insertText')
  const dead = run({ enterSubmits: false })
  const warns = [], real2 = console.warn; console.warn = (...a) => warns.push(a.join(' '))
  try { await assert.rejects(dead.send('hello'), err => err.code === 'GEMINI_WEB_SELECTOR_BROKEN' && /send not submitted \{"inputLenBefore":5,"inputLenAfter":5,"sendAria":"Send message","sendClass":"send-button"\}/u.test(err.message)) } finally { console.warn = real2 }
  assert.equal(warns.length, 1, 'one warn line for docker logs')
  assert.match(warns[0], /gemini-web: send not submitted .*"prep":\{"x":100,"y":50,"ex":110,"ey":220.*"topEl":"<div class=\\"overlay\\">covering<\/div>".*"inputText":"hello".*"bodyTail":"page text tail"/u)
  assert.match(w0[0], /"keyErr":"no Input domain"/u, 'the CDP error is in the warn line')
})

test('a sign-out while a part waits for its OK ends as awaiting_login, and nothing more is sent (gw-part-login)', async () => {
  const page = fakePage([''])
  page.awaitReply = async () => { page.loginRequired = async () => true; return '' }
  const send = page.send
  page.send = async (...a) => { if (await page.loginRequired()) throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }); return send(...a) }
  const { driver } = await mk(page)
  assert.deepEqual(await driver.run({ botId: 'b', text: 'a'.repeat(MAX_PASTE_CHARS * 2) }), { state: 'awaiting_login' })
  assert.equal(page.sent.length, 1)
})

test('a size rollover that lands signed out ends as awaiting_login without sending (gw-rollover-login)', async () => {
  const page = fakePage([])
  let out = false
  page.open = async url => { out = !url; return url ?? 'https://gemini.google.com/app/new' }
  page.loginRequired = async () => out
  page.send = async () => { throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }) }
  const { store } = await mk(page)
  await store.save('b', { chatUrl: 'https://gemini.google.com/app/abc', chars: 100, turns: 1, chatTurns: 1 })
  const driver = createDriver({ acquire: async () => page, store, hubFor: async () => ({ hub: createToolHub([]) }), maxChars: 5 })
  assert.deepEqual(await driver.run({ botId: 'b', text: 'hi' }), { state: 'awaiting_login' })
})

test('gw10l: splitMessage cuts at line breaks within the limit and loses nothing', () => {
  const text = Array.from({ length: 50 }, (_, i) => 'line ' + i + ' ' + 'x'.repeat(90)).join('\n')
  const parts = splitMessage(text, 1000)
  assert.ok(parts.length > 4 && parts.every(p => p.length <= 1000))
  assert.ok(parts.slice(0, -1).every(p => p.endsWith('\n')), 'cut at a line break')
  assert.equal(parts.join(''), text)
  assert.deepEqual(splitMessage('short', 1000), ['short'])
  assert.deepEqual(splitMessage('a'.repeat(2500), 1000).map(p => p.length), [1000, 1000, 500], 'no line break: cut at the limit')
  assert.deepEqual(splitMessage(''), [])
})

test('gw10l: a prompt longer than one paste goes in parts on the same chat, only the last reply is the answer', async () => {
  const page = fakePage([])
  page.awaitReply = async () => (/^This is the last part, part \d+ of \d+\./u.test(page.sent.at(-1).text) ? 'final' : 'OK')
  const { driver } = await mk(page)
  const big = ('A line of the rule text.\n').repeat(1800) + 'THE USER PROMPT AZX-7741'
  assert.ok(big.length > 2 * MAX_PASTE_CHARS)
  const r = await driver.run({ botId: 'b', text: big })
  assert.deepEqual(r, { state: 'done', text: 'final' })
  const n = page.sent.length
  assert.ok(n >= 3)
  assert.match(page.sent[0].text, new RegExp('^This is part 1 of ' + n + ' .*just say OK\\.', 'u')); assert.match(page.sent[n - 1].text, new RegExp('^This is the last part, part ' + n + ' of ' + n + '\\.', 'u'))
  assert.ok(page.sent.every(s => s.text.length < MAX_PASTE_CHARS + 200), 'every send fits one paste')
  assert.ok(page.sent[n - 1].text.endsWith('AZX-7741'), 'the user prompt at the end is delivered')
  const body = page.sent.map(s => s.text.replace(/^This is [^\n]*\n/u, '')).join('')
  assert.ok(body.endsWith(big), 'nothing was lost: the parts rejoin to the whole prompt')
})

test('gw10l: a stop between parts sends no more parts', async () => {
  const page = fakePage(['OK', 'OK', 'final'])
  const { driver } = await mk(page)
  const awaited = page.awaitReply
  page.awaitReply = async () => { await driver.stop('b'); return awaited() }
  const r = await driver.run({ botId: 'b', text: 'x'.repeat(2.5 * MAX_PASTE_CHARS) })
  assert.deepEqual(r, { state: 'stopped' }); assert.equal(page.sent.length, 1)
})

test('gw10i: bash has a 180s default timeout, timeout_sec up to 1800, and a timeout returns text instead of throwing', async () => {
  const seen = []
  const mkFs = (hang = true) => createSeatFs({ cwd: '/w', run: (_c, _a, o = {}) => new Promise((resolve, reject) => {
    seen.push(o.signal)
    o.signal.addEventListener('abort', () => reject(Object.assign(new Error('ABORT_ERR'), { code: 'ABORT_ERR' })), { once: true })
    if (!hang) resolve({ code: 0, stdout: 'ok', stderr: '' })
  }) })
  const fast = mkFs(false)
  assert.equal(await fast.call('bash', { command: 'ls' }), 'ok')
  assert.ok(seen[0] instanceof AbortSignal && !seen[0].aborted, 'every bash carries a timeout signal')
  assert.match(JSON.stringify(createSeatFs({ cwd: '/w', run: async () => ({}) }).describe().find(t => t.name === 'bash').inputSchema), /timeout_sec/u)
  // the timeout is taken from timeout_sec: 0.05 s here, so a hanging command ends with the recovery text
  const t = await mkFs().call('bash', { command: 'sleep 999', timeout_sec: 0.05 })
  assert.equal(t, 'timed out after 0.05s (pass timeout_sec up to 1800 for long builds)')
  // default, clamp and validation: read the requested milliseconds off AbortSignal.timeout
  const real = AbortSignal.timeout, ms = []
  AbortSignal.timeout = n => { ms.push(n); return real.call(AbortSignal, n) }
  try {
    for (const timeout_sec of [undefined, 600, 99999, 'abc', 0, -5]) await fast.call('bash', { command: 'x', timeout_sec })
  } finally { AbortSignal.timeout = real }
  assert.deepEqual(ms, [180_000, 600_000, 1_800_000, 180_000, 180_000, 180_000])
})

test('gw10i: a stop of the turn still aborts bash and is not reported as a timeout', async () => {
  const stop = new AbortController()
  const fs = createSeatFs({ cwd: '/w', run: (_c, _a, o) => new Promise((_, reject) => { stop.abort(); reject(Object.assign(new Error('ABORT_ERR'), { code: 'ABORT_ERR' })) }) })
  await assert.rejects(fs.call('bash', { command: 'sleep 9' }), { code: 'ABORT_ERR' })
})

test('gw10m: awaitReply sees a new reply by the stop button when no unmarked node shows yet, and traces a silent wait', async t => {
  const mk = (frames, opts = {}) => {
    const { tick, ...pageOpts } = opts
    const cdp = { send: async (m, p) => {
      if (m !== 'Runtime.evaluate') return {}
      const e = p.expression
      if (e.includes('const input')) return { result: { value: { x: 5, y: 5, inputLenBefore: 1, sendAria: 'Send', sendClass: 'b' } } }
      if (e.includes('querySelectorAll')) { tick?.(5); return { result: { value: frames.length > 1 ? frames.shift() : frames[0] } } }
      return { result: { value: 'complete' } }
    } }
    return createGeminiPage({ cdp, pollMs: 1, settleMs: 5, ...pageOpts })
  }
  // no unmarked node yet, then generation starts and the new node's text becomes the reply
  const frames = [{ count: 0, text: '', busy: false, href: 'h' }, { count: 0, text: '', busy: true, href: 'h' }, { count: 1, text: 'new reply', busy: true, href: 'h' }, { count: 1, text: 'new reply', busy: false, href: 'h' }]
  const page = mk(frames); await page.send('x')
  assert.equal(await page.awaitReply(), 'new reply')
  // nothing ever changes: one console.warn with the state, then the timeout error carries it too
  const warns = [], realWarn = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    const silent = mk([{ count: 0, text: 'old', busy: false, href: 'https://gemini.google.com/app/abc' }], { replyTimeoutMs: 60, warnAfterMs: 20, tick: fakeClock(t) }); await silent.send('x')
    await assert.rejects(silent.awaitReply(), err => err.code === 'GEMINI_WEB_REPLY_TIMEOUT' && /reply timeout .*"count":0,"busy":false.*"lastTextLen":3/u.test(err.message))
  } finally { console.warn = realWarn }
  assert.equal(warns.length, 1); assert.match(warns[0], /no new reply yet .*"count":0/u)
})

// Time limits of the page are counted on a clock only the fake page moves, so a slow host cannot spend them.
const fakeClock = t => { let now = Date.now(); t.mock.method(Date, 'now', () => now); return (ms = 1) => { now += ms } }

// gw20: reply settle (E1-E4) and mcp_call parsing (D1-D2)
const awaitPage = (frames, opts = {}, seen = []) => {
  let clicks = 0
  const cdp = { send: async (m, p) => {
    if (m !== 'Runtime.evaluate') return {}
    const e = p.expression
    seen.push(e)
    if (e.includes('const input')) return { result: { value: { x: 5, y: 5, inputLenBefore: 1, sendAria: 'Send', sendClass: 'b' } } }
    // gw68: one consent button that never goes away, with its click count kept on the element
    if (e.includes("getAttribute('data-bt-allow-clicks')")) return { result: { value: clicks } }
    const stamp = e.match(/setAttribute\('data-bt-allow-clicks', '(\d+)'\)/u); if (stamp) { clicks = Number(stamp[1]); return { result: { value: null } } }
    if (e.includes('isConnected')) return { result: { value: false } }
    if (e.includes('return r.width > 0 && r.height > 0 ? {')) return { result: { value: { x: 1, y: 1 } } }
    if (e.includes('querySelectorAll')) { opts.onRead?.(); return { result: { value: frames.length > 1 ? frames.shift() : frames[0] } } }
    return { result: { value: 'complete' } }
  } }
  return createGeminiPage({ cdp, pollMs: 1, settleMs: 5, ...opts })
}
test('gw20 E1: an empty reply never settles, however long the stop button is gone; the text that follows is returned (gw20-wait-done)', async () => {
  const empty = { count: 1, text: '  \n', busy: false, href: 'h' }
  const page = awaitPage([{ count: 1, text: '', busy: true, href: 'h' }, ...Array(30).fill(empty), { count: 1, text: 'answer', busy: false, href: 'h' }])
  await page.send('x'); assert.equal(await page.awaitReply(), 'answer')
})
test('gw21: an empty reply with no stop button is waited on until replyTimeoutMs, never cut short as "empty after generation"', async () => {
  const page = awaitPage([{ count: 1, text: '', busy: true, href: 'h' }, { count: 1, text: '', busy: false, href: 'h' }], { replyTimeoutMs: 80 })
  await page.send('x')
  await assert.rejects(page.awaitReply(), err => err.code === 'GEMINI_WEB_REPLY_TIMEOUT' && /reply timeout/u.test(err.message) && !/empty after/u.test(err.message))
})
test('gw30/gw49: a reply still generating past replyTimeoutMs is waited on; the limit counts from the last progress (text or thoughts growing), not from a visible Stop (gw49-progress-limit)', async t => {
  const tick = fakeClock(t)
  const grow = i => ({ count: 1, text: 'part' + '.'.repeat(i), thoughts: i, busy: true, href: 'h' })
  const page = awaitPage([...Array.from({ length: 60 }, (_, i) => grow(i)), { count: 1, text: 'part' + '.'.repeat(59), thoughts: 59, busy: false, href: 'h' }], { replyTimeoutMs: 20, pollMs: 2, onRead: () => tick(2) })
  await page.send('x'); assert.equal(await page.awaitReply(), 'part' + '.'.repeat(59))
})
test('gw49: send presses a ghost Stop on a finished reply once the page is quiet for settleMs, then pastes; a reply that is still changing is never pressed (gw49-send-ghost-stop)', async t => {
  const tick = fakeClock(t), warn = console.warn; console.warn = () => {}
  try {
    const a = consentPage(['許可しない', '今回のみ許可', '常に許可'], { settleMs: 20, replyTimeoutMs: 400, tick })
    a.state.cards = []; a.state.ghostNode = true; a.state.stopAt = () => true
    await a.page.send('hello').catch(err => assert.notEqual(err.code, 'GEMINI_WEB_SELECTOR_BROKEN'))
    assert.equal(a.state.clicks, 1); assert.equal(a.state.pasted, 1); assert.equal(a.state.pastedBusy, false)
    const b = consentPage(['許可しない', '今回のみ許可', '常に許可'], { settleMs: 20, replyTimeoutMs: 400, tick })
    const until = Date.now() + 100; b.state.cards = []; b.state.ghostNode = true; b.state.grow = true; b.state.stopAt = t => t < until
    await b.page.send('hello').catch(err => assert.notEqual(err.code, 'GEMINI_WEB_SELECTOR_BROKEN'))
    assert.equal(b.state.clicks ?? 0, 0, 'a changing reply is not a ghost'); assert.equal(b.state.pasted, 1)
  } finally { console.warn = warn }
})
test('gw49: a Stop button alone does not prove the send: the composer must have emptied (gw49-verify-emptied)', async () => {
  const warn = console.warn; console.warn = () => {}
  try {
    const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'])
    state.cards = []; state.keepText = true; state.stopAt = () => state.pasted > 0
    await assert.rejects(page.send('hello'), err => err.code === 'GEMINI_WEB_SELECTOR_BROKEN' && /not submitted/u.test(err.message))
  } finally { console.warn = warn }
})
test('gw49: driver.run passes its stop signal to the page and a GEMINI_WEB_STOPPED from a wait ends the turn as stopped (gw49-driver-stopped)', async () => {
  const page = fakePage(['x'])
  let got = null
  page.useSignal = s => { got ??= s }
  const { driver } = await mk(page)
  page.awaitReply = async () => { await driver.stop('b'); throw Object.assign(new Error('GEMINI_WEB_STOPPED: stopped'), { code: 'GEMINI_WEB_STOPPED' }) }
  assert.deepEqual(await driver.run({ botId: 'b', text: 'hi' }), { state: 'stopped' })
  assert.ok(got instanceof AbortSignal && got.aborted)
})
test('gw49: a Stop button on a frozen page (no progress) ends awaitReply at replyTimeoutMs; it never resets the limit by itself (gw49-frozen-stop-timeout)', async () => {
  const page = awaitPage([{ count: 1, text: 'part', busy: true, href: 'h' }], { replyTimeoutMs: 40, pollMs: 2 })
  await page.send('x'); await assert.rejects(page.awaitReply(), err => err.code === 'GEMINI_WEB_REPLY_TIMEOUT' && /reply timeout/u.test(err.message))
})
test('gw49: a finished reply with a ghost Stop settles: Stop is pressed once and the text is returned (gw49-await-ghost-stop)', async () => {
  const seen = []
  const page = awaitPage([{ count: 1, text: 'done text', busy: true, ghost: true, href: 'h' }], { replyTimeoutMs: 5_000 }, seen)
  await page.send('x'); assert.equal(await page.awaitReply(), 'done text')
  assert.equal(seen.filter(e => e.includes('?.click()') && e.includes('stop')).length, 1)
})
test('gw49: generation ended and no reply node ever appeared fails after noReplyMs, not replyTimeoutMs (gw49-no-reply)', async t => {
  const tick = fakeClock(t)
  const page = awaitPage([{ count: 0, text: '', busy: true, href: 'h' }, { count: 0, text: '', busy: false, href: 'h' }], { replyTimeoutMs: 5_000, noReplyMs: 30, pollMs: 2, onRead: () => tick(2) })
  await page.send('x')
  const from = Date.now(); await assert.rejects(page.awaitReply(), err => err.code === 'GEMINI_WEB_SELECTOR_BROKEN' && /no reply after generation ended/u.test(err.message))
  assert.ok(Date.now() - from < 1000)
})
test('gw49: the stop signal ends awaitReply at once with GEMINI_WEB_STOPPED, and the driver reports { state: stopped } (gw49-stop-signal)', async t => {
  const ac = new AbortController()
  const tick = fakeClock(t)
  const page = awaitPage([{ count: 1, text: 'part', busy: true, thoughts: 1, href: 'h' }], { replyTimeoutMs: 600_000, pollMs: 50, onRead: () => tick(50) })
  page.useSignal(ac.signal)
  await page.send('x'); setTimeout(() => ac.abort(), 30)
  const from = Date.now(); await assert.rejects(page.awaitReply(), err => err.code === 'GEMINI_WEB_STOPPED')
  assert.ok(Date.now() - from < 500)
  await page.stop() // still works after the signal fired
  page.useSignal(null)
})
test('gw30: a connector consent card ends the wait at once with GEMINI_WEB_CONNECTOR_CONSENT, never a hang; send clears the composer first', async () => {
  const seen = []
  const page = awaitPage([{ count: 1, text: 'x', busy: true, consent: 'Gemini に lattice の使用を許可しますか？', href: 'h' }], { replyTimeoutMs: 5_000 }, seen)
  await page.send('x')
  await assert.rejects(page.awaitReply(), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT' && /lattice/u.test(err.message))
  assert.ok(seen.find(e => e.includes('const input')).includes("execCommand('selectAll')"))
})
test('gw43: send fails fast with GEMINI_WEB_CONNECTOR_CONSENT, pasting nothing, while the thread still has a visible enabled consent card; a hidden/disabled one or none lets it through (gw43-self-recover)', async () => {
  const { runInNewContext } = await import('node:vm')
  const { CONSENT_OF } = await import('../src/gemini-web/gemini-page.mjs')
  const btn = (text, { width = 50, disabled = false } = {}) => ({ innerText: text, disabled, parentElement: { parentElement: { innerText: 'Gemini に sendmessage の使用を許可しますか？' } }, getAttribute: () => null, getBoundingClientRect: () => ({ width, height: 10 }) })
  const buttons = [btn('許可しない'), btn('今回のみ許可')] // gw47: no 常に許可 here, so nothing can be auto-allowed and the card is the failure
  let pasted = 0
  const input = { innerText: '', focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), dispatchEvent() { pasted++; input.innerText = 'x'; return true } }
  const sandbox = { document: { execCommand: () => true, elementFromPoint: () => null, body: { innerText: '' },
    querySelectorAll: s => (s === 'button' ? buttons : s === SEL.send ? [{ disabled: false, className: 'send-button', offsetParent: {}, getAttribute: () => 'Send', getBoundingClientRect: () => ({ left: 1, top: 1, width: 5, height: 5 }) }] : []),
    querySelector: s => (s.includes('ql-editor') ? input : null) }, atob, getComputedStyle: () => ({ visibility: 'visible' }), setTimeout: f => f(), DataTransfer: class { setData() {} constructor() { this.items = { add() {} } } }, File: class {}, ClipboardEvent: class {} }
  const cdp = { send: async (m, p) => (m === 'Runtime.evaluate' ? { result: { value: await runInNewContext(p.expression, sandbox) } } : {}) }
  const page = createGeminiPage({ cdp })
  assert.match(runInNewContext(CONSENT_OF, sandbox), /sendmessage/u)
  await assert.rejects(page.send('hello'), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT' && /sendmessage/u.test(err.message) && /nothing sent/u.test(err.message))
  assert.equal(pasted, 0, 'nothing was pasted into the poisoned thread')
  await assert.rejects(page.send('again'), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT', 'the card is not hidden by an earlier send: every send fails until it is answered')
  buttons.splice(0, buttons.length, btn('今回のみ許可', { width: 0 }), btn('常に許可', { disabled: true }))
  assert.equal(runInNewContext(CONSENT_OF, sandbox), '', 'a hidden or disabled button is no card')
  await page.send('hello').catch(err => assert.notEqual(err.code, 'GEMINI_WEB_CONNECTOR_CONSENT')) // the fake composer never empties: the submit check may fail, which is not the consent guard
  assert.equal(pasted, 1, 'with no actionable card the text is pasted')
  buttons.splice(0)
  await page.send('hello').catch(err => assert.notEqual(err.code, 'GEMINI_WEB_CONNECTOR_CONSENT'))
  assert.equal(pasted, 2, 'the Owner answered the card: sending works again')
})
test('gw46: English connector consent cards (Allow once) are caught like the Japanese ones, in send and in awaitReply, and nothing is pressed', async () => {
  const { runInNewContext } = await import('node:vm')
  const btn = text => ({ innerText: text, disabled: false, parentElement: { parentElement: { innerText: 'Let Gemini use sendmessage?' } }, getAttribute: () => null, getBoundingClientRect: () => ({ width: 50, height: 10 }), click() { throw new Error('must not press') } })
  const buttons = [btn("Don't allow"), btn('Allow once')] // gw47: no Always allow, so nothing can be auto-allowed
  let pasted = 0
  const input = { innerText: '', focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), dispatchEvent() { pasted++; return true } }
  const sandbox = { location: { hostname: 'gemini.google.com', href: 'h' }, document: { execCommand: () => true, elementFromPoint: () => null, body: { innerText: '' },
    querySelectorAll: s => (s === 'button' ? buttons : []), querySelector: s => (s.includes('ql-editor') ? input : null) }, atob, getComputedStyle: () => ({ visibility: 'visible' }), setTimeout: f => f(), DataTransfer: class { setData() {} constructor() { this.items = { add() {} } } }, File: class {}, ClipboardEvent: class {} }
  const cdp = { send: async (m, p) => (m === 'Runtime.evaluate' ? { result: { value: await runInNewContext(p.expression, sandbox) } } : {}) }
  const page = createGeminiPage({ cdp, pollMs: 1, settleMs: 5 })
  await assert.rejects(page.send('hello'), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT' && /sendmessage/u.test(err.message) && /nothing sent/u.test(err.message))
  assert.equal(pasted, 0)
  await assert.rejects(page.awaitReply(), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT' && /sendmessage/u.test(err.message))
  buttons.splice(0, buttons.length, btn("Don't allow"), btn('ALLOW ONCE '))
  await assert.rejects(page.send('hello'), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT', 'case and surrounding spaces do not matter')
  buttons.splice(0, buttons.length, btn("Don't allow"), btn('Allowed'))
  await page.send('hello').catch(err => assert.notEqual(err.code, 'GEMINI_WEB_CONNECTOR_CONSENT'))
  assert.equal(pasted, 1, 'a deny-only or look-alike label is no card')
})

// gw47: fake page where a card has 許可しない / 今回のみ許可 / 常に許可 (or EN); a real mouse press on a button runs its onPress.
const consentPage = (labels, { onAlways = () => {}, settleMs = 5, replyTimeoutMs, foreground, tick } = {}) => {
  
  const state = { cards: [labels], pressed: [], calls: [], pasted: 0, reply: null }
  // gw68: a live button keeps its attributes across Runtime.evaluate calls (one element per card array and position, as in the real DOM); a replaced card is a new array.
  const els = new Map()
  const mk = (text, i, card, k) => { const e = (els.get(card) ?? els.set(card, []).get(card))[k] ??= { innerText: text, disabled: false, isConnected: true, attrs: {}, parentElement: { parentElement: { innerText: 'Let Gemini use sendmessage?' } }, getAttribute(n) { return this.attrs[n] ?? (n === 'data-test-id' ? state.testIds?.[text] ?? null : null) }, setAttribute(n, v) { this.attrs[n] = String(v) }, closest: () => (state.connector ? { querySelector: () => ({ innerText: state.connector, closest: () => null }) } : null), scrollIntoView() { state.scrolled = true }, click() { state.clicked = (state.clicked ?? 0) + 1 }, getBoundingClientRect() { return { left: 100 * this.i, top: 10, width: 50, height: Date.now() < (state.flatUntil ?? 0) ? 0 : 20 } } }; e.i = i; return e }
  const buttons = () => { let n = 0; return [...state.cards, ...(state.late && !state.late.done && Date.now() >= state.late.at ? [state.late.card ??= [...labels]] : [])].flatMap(card => card.map((l, k) => mk(l, n++, card, k))) }
  const stopEl = { getBoundingClientRect: () => ({ width: 5, height: 5 }) }
  let grown = 0
  const ghostNode = { get innerText() { return 'finished answer' + 'x'.repeat(state.grow ? grown++ : 0) }, setAttribute() {}, querySelectorAll: () => (state.noThumb ? [] : [{ textContent: 'thumb_up' }]), querySelector: () => null, closest: () => null }
  const input = { innerText: '', focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), dispatchEvent() { state.pasted++; if (state.keepText) input.innerText = 'hello'; state.pastedAt = Date.now(); state.pastedBusy = !!state.stopAt?.(Date.now()); return true } }
  const node = { cloneNode: () => ({ querySelectorAll: () => [], innerText: 'the real reply' }), querySelectorAll: () => [], querySelector: () => null, closest: () => null }
  const sandbox = { location: { hostname: 'gemini.google.com', href: 'h' }, getComputedStyle: () => ({ visibility: 'visible' }), document: { execCommand: () => true, elementFromPoint: () => null, body: { innerText: '', appendChild() {} }, createElement: () => ({ style: {}, appendChild() {}, remove() {} }),
    querySelectorAll: s => (s === SEL.reply && state.ghostNode ? [ghostNode] : s === SEL.stop ? (state.stopAt?.(Date.now()) ? [stopEl] : []) : s === 'button' ? buttons() : s.includes('model-response') && state.reply ? [node] : s === SEL.send ? [{ disabled: false, className: 'b', offsetParent: {}, getAttribute: () => 'Send', getBoundingClientRect: () => ({ left: 1, top: 1, width: 5, height: 5 }) }] : []),
    querySelector: s => (s.includes('ql-editor') ? input : /^button\[data-bt-allow-press=/u.test(s) ? buttons().find(e => s === `button[data-bt-allow-press="${e.attrs['data-bt-allow-press']}"]`) ?? null : s === SEL.stop && state.stopAt?.(Date.now()) ? { click() { state.clicks = (state.clicks ?? 0) + 1; state.stopAt = () => false } } : null) }, atob, getComputedStyle: () => ({ visibility: 'visible' }), setTimeout: f => f(), DataTransfer: class { setData() {} constructor() { this.items = { add() {} } } }, File: class { constructor(_b, name, o) { (state.files ??= []).push({ name, type: o.type }) } }, ClipboardEvent: class {} }
  const cdp = { send: async (m, p) => {
    tick?.()
    state.calls.push(m + (m === 'Runtime.evaluate' && /behavior: 'instant'/u.test(p.expression) ? ':rect' : ''))
    if (state.throwFront && m === 'Page.bringToFront') throw new Error('no front')
    if (state.onSendClick && m === 'Runtime.evaluate' && p.expression.endsWith('?.click()') && p.expression.includes('.send-button:not(.stop)')) state.onSendClick()
    if (m === 'Input.dispatchMouseEvent' && p.type === 'mousePressed') { const b = buttons().find(e => e.i * 100 + 25 === p.x); state.pressed.push(b?.innerText); if (/^(?:常に許可|Always allow|許可する)$/iu.test(b?.innerText)) onAlways(state); if (state.late && Date.now() >= state.late.at) state.late.done = true }
    return m === 'Runtime.evaluate' ? { result: { value: await runInNewContext(p.expression, sandbox) } } : {} } }
  return { state, page: createGeminiPage({ cdp, pollMs: 1, settleMs, ...(replyTimeoutMs ? { replyTimeoutMs } : {}), ...(foreground ? { foreground } : {}) }) }
}
for (const labels of [['許可しない', '今回のみ許可', '常に許可'], ["Don't allow", 'Allow once', 'Always allow']]) {
  test(`gw47: ${labels[2]}: awaitReply presses only the always-allow button, logs once, and keeps waiting for the real reply (gw47-await-allow)`, async () => {
    const { state, page } = consentPage(labels, { onAlways: s => { s.cards = []; s.reply = true } })
    const warn = console.warn, logged = []; console.warn = (...a) => logged.push(a.join(' '))
    try { assert.equal(await page.awaitReply(), 'the real reply') } finally { console.warn = warn }
    assert.deepEqual(state.pressed, [labels[2]], 'neither the deny button nor the allow-once button was pressed')
    assert.ok(state.scrolled)
    assert.deepEqual(logged.filter(l => l.includes('connector consent auto-allow')), ['[gemini-web] connector consent auto-allow'])
  })
  test(`gw47: ${labels[2]}: send allows a card already sitting in the thread, then pastes (gw47-send-auto-allow)`, async () => {
    const { state, page } = consentPage(labels, { onAlways: s => { s.cards = [] } })
    const warn = console.warn; console.warn = () => {}
    try { await page.send('hello').catch(err => assert.notEqual(err.code, 'GEMINI_WEB_CONNECTOR_CONSENT')) } finally { console.warn = warn } // the fake composer never empties: the submit check may fail, which is not the consent guard
    assert.deepEqual(state.pressed.slice(0, 1), [labels[2]])
    assert.equal(state.pasted, 1, 'the text went into the cleared thread')
  })
  test(`gw47: ${labels[2]}: a card that stays after two presses fails in send and awaitReply, never an endless press loop (gw47-stuck-card)`, async () => {
    const warn = console.warn; console.warn = () => {}
    try {
      const a = consentPage(labels)
      await assert.rejects(a.page.send('hello'), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT' && /nothing sent/u.test(err.message))
      assert.equal(a.state.pasted, 0); assert.equal(a.state.pressed.filter(p => p === labels[2]).length, 2)
      const b = consentPage(labels)
      await assert.rejects(b.page.awaitReply(), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT' && /sendmessage/u.test(err.message))
      assert.equal(b.state.pressed.filter(p => p === labels[2]).length, 2)
      assert.ok(!b.state.pressed.includes(labels[0]) && !b.state.pressed.includes(labels[1]))
    } finally { console.warn = warn }
  })
}
test('draftApproval card (許可する, no 常に許可): the card of another connector makes awaitReply and send fail with CONNECTOR_CONSENT, press nothing, and never return the card text as the reply (gw47-draft-approval)', async () => {
  const card = () => { const c = consentPage(['許可しない', '許可する']); c.state.connector = 'X Article Mcp'; c.state.reply = true; c.state.testIds = { 許可する: 'confirmation-primary-button-0' }; return c }
  const a = card()
  await assert.rejects(a.page.awaitReply(), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT' && /has no button that may be pressed/u.test(err.message))
  const b = card()
  await assert.rejects(b.page.send('hello'), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT' && /nothing sent/u.test(err.message))
  assert.deepEqual([a.state.pressed, b.state.pressed, b.state.pasted], [[], [], 0])
})
test('draftApproval card of Bellteam Mcp: only 許可する is pressed, once, and awaitReply goes on to the real reply (gw47-bellteam-approval)', async () => {
  const { state, page } = consentPage(['許可しない', '許可する'], { onAlways: s => { s.cards = []; s.reply = true } })
  state.connector = 'Bellteam Mcp'; state.testIds = { 許可する: 'confirmation-primary-button-0' }
  const warn = console.warn; console.warn = () => {}
  try { assert.equal(await page.awaitReply(), 'the real reply') } finally { console.warn = warn }
  assert.deepEqual(state.pressed, ['許可する'])
})
test('gw68: more than 10 distinct consent cards in one turn are each allowed once; only a card that stays is a failure (gw68-many-cards)', async () => {
  const labels = ['許可しない', '今回のみ許可', '常に許可'], warn = console.warn; console.warn = () => {}
  const { state, page } = consentPage(labels, { onAlways: s => { s.n = (s.n ?? 0) + 1; if (s.n < 12) s.cards = [[...labels]]; else { s.cards = []; s.reply = true } } })
  try { assert.equal(await page.awaitReply(), 'the real reply'); assert.equal(page.consentPresses(), 12) } finally { console.warn = warn }
  assert.deepEqual([...new Set(state.pressed)], ['常に許可'])
})
test('gw68: the click count is on the live button: a card that stays fails at the 2nd click even when each press sits in its own awaitReply tick (gw68-stuck-element)', async () => {
  const warn = console.warn; console.warn = () => {}
  try {
    const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'])
    await assert.rejects(page.awaitReply(), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT' && /stays after auto-allow/u.test(err.message) && /sendmessage/u.test(err.message))
    assert.equal(state.pressed.length, 2); assert.equal(page.consentPresses(), 2)
  } finally { console.warn = warn }
})
test('gw68: a page that swaps the card element on every press cannot keep awaitReply alive: the repeated card stops counting as progress and replyTimeoutMs ends the wait (gw68-replaced-card)', async t => {
  const labels = ['許可しない', '今回のみ許可', '常に許可'], warn = console.warn; console.warn = () => {}
  try {
    const { state, page } = consentPage(labels, { tick: fakeClock(t), replyTimeoutMs: 150, onAlways: s => { s.cards = [[...labels]] } })
    await assert.rejects(page.awaitReply(), err => err.code === 'GEMINI_WEB_REPLY_TIMEOUT')
    assert.ok(state.pressed.length >= 2)
  } finally { console.warn = warn }
})
test('gw68: CONSENT_OF is never empty while an allow button is visible: it walks up to the prompt sentence, and falls back to the button label (gw68-consent-text)', async () => {
  const { runInNewContext } = await import('node:vm')
  const { CONSENT_OF } = await import('../src/gemini-web/gemini-page.mjs')
  const btn = (parentElement, text = '常に許可') => ({ innerText: text, disabled: false, parentElement, getAttribute: () => null, getBoundingClientRect: () => ({ width: 5, height: 5 }) })
  const run = b => runInNewContext(CONSENT_OF, { document: { querySelectorAll: () => [b] }, getComputedStyle: () => ({ visibility: 'visible' }) })
  const card = { innerText: 'Gemini に lattice の使用を許可しますか？\n常に許可', tagName: 'DIV', parentElement: { innerText: 'x'.repeat(700), tagName: 'DIV', parentElement: null } }
  assert.match(run(btn({ innerText: '', tagName: 'SPAN', parentElement: card })), /許可しますか？/u, 'an empty wrapper is skipped, the sentence is found')
  assert.equal(run(btn({ innerText: '常に許可 and a long list', tagName: 'DIV', parentElement: { innerText: 'z'.repeat(700), tagName: 'DIV', parentElement: null } })), '常に許可 and a long list', 'a too long ancestor stops the walk')
  assert.equal(run(btn({ innerText: 'whole page', tagName: 'MAIN', parentElement: null })), '常に許可', 'MAIN is never read')
  assert.equal(run(btn(null)), '常に許可')
})
test('gw69: press reads the button rect inside the foreground window, after bringToFront and a scroll, right before the real mouse press (gw69-press-rect)', async () => {
  const warn = console.warn; console.warn = () => {}
  try {
    const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'], { onAlways: s => { s.cards = []; s.reply = true } })
    assert.equal(await page.awaitReply(), 'the real reply')
    const i = state.calls.indexOf('Input.dispatchMouseEvent')
    assert.deepEqual(state.calls.slice(i - 2, i), ['Page.bringToFront', 'Runtime.evaluate:rect'])
  } finally { console.warn = warn }
})
test('gw69: a resumed chat whose first send finds a dead card or a stuck thread is abandoned in place: Stop, blank chat, start context, one clean send; onSent fires only once the paste is next (gw69-orphan-rollover)', async () => {
  const stuckUrl = 'https://gemini.google.com/app/stuck'
  for (const code of ['GEMINI_WEB_CONNECTOR_CONSENT', 'GEMINI_WEB_REPLY_TIMEOUT']) {
    const dir = await mkdtemp(join(tmpdir(), 'gw-')); const store = createSessionStore(() => dir, () => localRun)
    await store.save('b', { chatUrl: stuckUrl, chars: 9, turns: 4 })
    const page = fakePage(['ok']), opened = [], open = page.open, send = page.send
    let tries = 0, early = null, fired = 0
    page.open = async u => { opened.push(u); return open(u) }
    page.send = async (t, i, onReady) => { if (!tries++) { early = fired; throw Object.assign(new Error('dead card'), { code }) } return send(t, i, onReady) }
    const driver = createDriver({ acquire: async () => page, store, hubFor: async () => ({ hub: createToolHub([]) }) })
    assert.deepEqual(await driver.run({ botId: 'b', text: 'hello', launchContext: 'CTX', onSent: () => { fired++ } }), { state: 'done', text: 'ok' })
    assert.deepEqual(opened, [stuckUrl, null]); assert.equal(page.stopped, true); assert.equal(early, 0, 'onSent has not fired for the failed first send'); assert.equal(fired, 1)
    assert.equal(page.sent.length, 1); assert.match(page.sent[0].text, /CTX[\s\S]*hello/u)
  }
  // a blank chat that fails the same way is not retried: nothing there to abandon
  const dir = await mkdtemp(join(tmpdir(), 'gw-')); const page = fakePage(['ok']); let tries = 0
  page.send = async () => { tries++; throw Object.assign(new Error('dead card'), { code: 'GEMINI_WEB_CONNECTOR_CONSENT' }) }
  await assert.rejects(createDriver({ acquire: async () => page, store: createSessionStore(() => dir, () => localRun), hubFor: async () => ({ hub: createToolHub([]) }) }).run({ botId: 'b', text: 'x' }), err => err.code === 'GEMINI_WEB_CONNECTOR_CONSENT')
  assert.equal(tries, 1)
})
test('gw69: a consent card that kills a turn mid-way abandons the chat like a reply timeout: Stop, saved chat URL dropped (gw69-stuck-exit-consent)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-')); const store = createSessionStore(() => dir, () => localRun)
  await store.save('b', { chatUrl: 'https://gemini.google.com/app/keep', chars: 1, turns: 1 })
  const page = { ...fakePage([]), awaitReply: async () => { throw Object.assign(new Error('card stays'), { code: 'GEMINI_WEB_CONNECTOR_CONSENT' }) } }
  await assert.rejects(createDriver({ acquire: async () => page, store, hubFor: async () => ({ hub: createToolHub([]) }) }).run({ botId: 'b', text: 'x' }), /card stays/u)
  assert.equal(page.stopped, true); assert.deepEqual(await store.load('b'), { chatUrl: null, chars: 0, turns: 1, chatTurns: 0, rules: null })
})

const capDriver = async (replies, usedPerRound) => {
  const page = fakePage(replies); const dir = await mkdtemp(join(tmpdir(), 'gw-')); let n = 0, round = 0; const lines = []
  const send = page.send; page.send = async (t, i) => { await send(t, i); n += usedPerRound[round++] ?? 0 } // the seat's calls land while the reply is generated
  const driver = createFrozenDriver({ acquire: async () => page, store: createSessionStore(() => dir, () => localRun), hubFor: async () => ({}), callCount: () => n, log: (...a) => lines.push(a.join(' ')) })
  return { page, driver, lines }
}
test('gw54: a round with >= 10 calls gets a same-chat follow-up until a round stays below it; the last substantive reply is delivered, one turn-end line is logged (gw54-cap-followup)', async () => {
  const { page, driver, lines } = await capDriver(['cut at the cap', 'did more work', 'finished'], [11, 12, 0])
  assert.deepEqual(await driver.run({ botId: 'b', text: 'task' }), { state: 'done', text: 'did more work' })
  assert.equal(page.sent.length, 3); assert.match(page.sent[1].text, /continue it from where you stopped/u); assert.match(page.sent[2].text, /continue it from where you stopped/u)
  assert.equal(lines.length, 1); assert.deepEqual(JSON.parse(lines[0].split('turn end ')[1]), { botId: 'b', replyLen: 13, trimmedLen: 13, calls: 0, followUps: 2, consentPresses: 0 })
})
test('gw65: a follow-up that worked is delivered together with the held round-1 answer (gw65-held-kept)', async () => {
  const { driver } = await capDriver(['the real answer', 'closing line'], [11, 5])
  assert.deepEqual(await driver.run({ botId: 'b', text: 'task' }), { state: 'done', text: 'the real answer\n\nclosing line' })
})
test('gw65: Gemini\'s canned refusal with no seat call is delivered as a notice (state done), logged, sent once, never retried (gw65-refusal)', async () => {
  const { page, driver, lines } = await capDriver(['私は大規模言語モデルとしてまだ学習中です。そのため、そのご質問にはお答えできません。'], [0])
  const out = await driver.run({ botId: 'b', text: 'task' })
  assert.deepEqual(out, { state: 'done', text: GEMINI_REFUSAL_NOTICE }); assert.match(out.text, /メンバーの返答ではありません/u)
  assert.equal(page.sent.length, 1); assert.equal(lines.length, 1); assert.match(JSON.parse(lines[0].split('turn end ')[1]).refused, /学習中/u)
})
test('gw65: the same words after seat calls, or inside a long answer, are the member\'s answer (gw65-refusal-not)', async () => {
  const a = await capDriver(['私は大規模言語モデルとしてまだ学習中です'], [3])
  assert.equal((await a.driver.run({ botId: 'b', text: 't' })).state, 'done')
  const b = await capDriver(['x'.repeat(300) + '私は大規模言語モデルとしてまだ学習中です'], [0])
  assert.equal((await b.driver.run({ botId: 'b', text: 't' })).state, 'done')
})
const sleep = ms => new Promise(r => setTimeout(r, ms))
test('gw57: a tool that runs longer than the keep-alive interval pings the tab meanwhile, and stops pinging after (gw57-keepalive)', async () => {
  const page = fakePage(['<mcp_call>{"tool":"echo","arguments":{"x":1}}</mcp_call>', 'done']); let pings = 0; page.ping = () => { pings++ }
  const dir = await mkdtemp(join(tmpdir(), 'gw-')); const hub = createToolHub([{ names: () => ['echo'], call: async () => { while (pings < 3) await sleep(5); return 'x' } }])
  const driver = createDriver({ acquire: async () => page, store: createSessionStore(() => dir, () => localRun), hubFor: async () => ({ hub }), keepAliveMs: 10 })
  assert.deepEqual(await driver.run({ botId: 'b', text: 't' }), { state: 'done', text: 'done' })
  assert.ok(pings >= 3, 'pinged during the tool'); const n = pings; await sleep(40); assert.equal(pings, n)
})
test('gw54: below the threshold or without callCount no follow-up is sent; there is no count limit while rounds stay at the threshold (gw54-cap-followup-end)', async () => {
  const a = await capDriver(['plain'], [9]); assert.deepEqual(await a.driver.run({ botId: 'b', text: 't' }), { state: 'done', text: 'plain' }); assert.equal(a.page.sent.length, 1)
  const b = await capDriver(['1', '2', '3', '4', '5', '6', '7'], [10, 10, 10, 10, 10, 10, 3]); assert.deepEqual(await b.driver.run({ botId: 'b', text: 't' }), { state: 'done', text: '6\n\n7' }); assert.equal(b.page.sent.length, 7) // 6 follow-ups, past the old limit of 4
  const page = fakePage(['x']); const { store } = await mk(page); assert.deepEqual(await createFrozenDriver({ acquire: async () => page, store, hubFor: async () => ({}) }).run({ botId: 'b', text: 't' }), { state: 'done', text: 'x' }); assert.equal(page.sent.length, 1)
})
test('gw-wait-noreply: a tool-cap cut with no reply node and seat calls this round enters CAP_CONTINUE; used 0 stays SELECTOR_BROKEN; a held answer survives an empty round (gw-noreply-cap)', async () => {
  const run = async (rounds, used) => { // rounds: frames per Gemini round, real createGeminiPage().awaitReply; used: seat calls per round
    const sent = []; let n = 0, round = 0; const dir = await mkdtemp(join(tmpdir(), 'gw-')); let cur
    const page = { ...fakePage([]), send: async text => { sent.push(text); cur = awaitPage(rounds[round], { noReplyMs: 10, replyTimeoutMs: 5_000 }); await cur.send('x'); n += used[round++] ?? 0 }, awaitReply: () => cur.awaitReply() }
    const driver = createFrozenDriver({ acquire: async () => page, store: createSessionStore(() => dir, () => localRun), hubFor: async () => ({}), callCount: () => n, log: () => {} })
    return { sent, driver }
  }
  const cut = () => [{ count: 0, text: '', busy: true, thoughts: 1, href: 'h' }, { count: 0, text: '', busy: false, thoughts: 1, href: 'h' }] // fresh per round: awaitPage consumes it
  const ok = txt => [{ count: 1, text: txt, busy: false, href: 'h' }]
  const a = await run([cut(), ok('finished')], [14, 0])
  assert.deepEqual(await a.driver.run({ botId: 'b', text: 't' }), { state: 'done', text: 'finished' }); assert.match(a.sent[1], /continue it from where you stopped/u)
  const b = await run([cut(), ok('done')], [3, 0]) // RepoPeek + seat-mcp calls below CAP_SUSPECT_CALLS
  assert.deepEqual(await b.driver.run({ botId: 'b', text: 't' }), { state: 'done', text: 'done' }); assert.equal(b.sent.length, 2)
  const c = await run([cut()], [0])
  await assert.rejects(c.driver.run({ botId: 'b', text: 't' }), err => err.code === 'GEMINI_WEB_SELECTOR_BROKEN' && /"thoughts":1/u.test(err.message)); assert.equal(c.sent.length, 1)
  const d = await run([ok('real answer'), cut(), ok('finished')], [11, 12, 0]) // an empty capped round must not erase the held answer
  assert.deepEqual(await d.driver.run({ botId: 'b', text: 't' }), { state: 'done', text: 'real answer' }); assert.equal(d.sent.length, 3)
})
test('gw-wait-noreply: a sign-out seen at the noReply cut ends as awaiting_login, not SELECTOR_BROKEN (gw-noreply-login)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-')); let out = false, cur
  const page = { ...fakePage([]), loginRequired: async () => out, send: async () => { cur = awaitPage([{ count: 0, text: '', busy: true, href: 'h' }, { count: 0, text: '', busy: false, href: 'h' }], { noReplyMs: 10 }); await cur.send('x'); out = true }, awaitReply: () => cur.awaitReply() }
  const driver = createFrozenDriver({ acquire: async () => page, store: createSessionStore(() => dir, () => localRun), hubFor: async () => ({}), callCount: () => 5, log: () => {} })
  assert.deepEqual(await driver.run({ botId: 'b', text: 't' }), { state: 'awaiting_login' })
})
test('gw48: send enters a generating thread: nothing is pasted while Stop is visible, the paste follows once it is idle (gw48-send-busy-entry)', async () => {
  const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'])
  const until = Date.now() + 60; state.cards = []; state.stopAt = t => t < until
  await page.send('hello').catch(err => assert.notEqual(err.code, 'GEMINI_WEB_SELECTOR_BROKEN'))
  assert.equal(state.pasted, 1); assert.equal(state.pastedBusy, false); assert.ok(state.pastedAt >= until)
})
test('gw48: after an auto-allow Stop renders late: the gap is not idle, and the paste waits for the resumed generation and settleMs (gw48-post-allow-gap)', async t => {
  const warn = console.warn; console.warn = () => {}
  const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'], { tick: fakeClock(t), settleMs: 60, onAlways: s => { s.cards = []; const t = Date.now(); s.from = t + 30; s.until = t + 90; s.stopAt = n => n >= s.from && n < s.until } })
  try { await page.send('hello').catch(err => assert.notEqual(err.code, 'GEMINI_WEB_SELECTOR_BROKEN')) } finally { console.warn = warn }
  assert.equal(state.pasted, 1); assert.equal(state.pastedBusy, false)
  assert.ok(state.pastedAt >= state.until + 40, 'pasted only after the generation ended and the idle lasted settleMs, not in the startup gap')
})
test('gw48: a Stop button that never goes away ends the wait at replyTimeoutMs with a coded error and pastes nothing (gw48-send-timeout)', async () => {
  const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'], { replyTimeoutMs: 60 })
  state.cards = []; state.stopAt = () => true
  await assert.rejects(page.send('hello'), err => err.code === 'GEMINI_WEB_REPLY_TIMEOUT' && /still busy/u.test(err.message))
  assert.equal(state.pasted, 0)
})
test('gw48: a follow-up consent card in the resumed generation is allowed too before the paste (gw48-followup-card)', async () => {
  const warn = console.warn; console.warn = () => {}
  const labels = ["Don't allow", 'Allow once', 'Always allow']
  const { state, page } = consentPage(labels, { settleMs: 40, onAlways: s => { if (s.late) return; s.cards = []; const t = Date.now(); s.stopAt = n => n < t + 120; s.late = { at: t + 50, done: false } } })
  try { await page.send('hello').catch(err => assert.notEqual(err.code, 'GEMINI_WEB_SELECTOR_BROKEN')) } finally { console.warn = warn }
  assert.equal(state.pressed.filter(p => p === 'Always allow').length, 2)
  assert.ok(!state.pressed.includes("Don't allow") && !state.pressed.includes('Allow once'))
  assert.equal(state.pasted, 1); assert.equal(state.pastedBusy, false)
})
test('gw49: a stop signal during the pre-paste wait ends send at once with GEMINI_WEB_STOPPED and pastes nothing (gw49-send-stop-signal)', async t => {
  const ac = new AbortController()
  const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'], { replyTimeoutMs: 600_000, tick: fakeClock(t) })
  page.useSignal(ac.signal); state.cards = []; state.stopAt = () => true; setTimeout(() => ac.abort(), 30)
  const from = Date.now(); await assert.rejects(page.send('hello'), err => err.code === 'GEMINI_WEB_STOPPED')
  assert.ok(Date.now() - from < 500); assert.equal(state.pasted, 0)
})
test('gw49: a stop signal during the post-allow wait ends send at once with GEMINI_WEB_STOPPED (gw49-allow-stop-signal)', async t => {
  const warn = console.warn; console.warn = () => {}
  const ac = new AbortController()
  const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'], { tick: fakeClock(t), settleMs: 5_000, onAlways: s => { s.cards = []; setTimeout(() => ac.abort(), 30) } })
  page.useSignal(ac.signal)
  try { const from = Date.now(); await assert.rejects(page.send('hello'), err => err.code === 'GEMINI_WEB_STOPPED'); assert.ok(Date.now() - from < 1000); assert.equal(state.pasted, 0) } finally { console.warn = warn }
})
test('gw48: a generation that starts at the paste instant is waited out, then sent once, within the one send deadline (gw48-paste-race)', async () => {
  const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'])
  let calls = 0, ready = 0; state.cards = []; state.stopAt = () => ++calls === 2 // the dry look sees no Stop, the pasting look does
  await page.send('hello', [], () => { ready++; assert.equal(state.pasted, 1, 'onReady fires after the paste') })
  assert.equal(state.pasted, 1); assert.equal(ready, 1)
  const b = consentPage(['許可しない', '今回のみ許可', '常に許可'], { replyTimeoutMs: 60 })
  let looks = 0; b.state.cards = []; b.state.stopAt = () => ++looks % 2 === 0 // idle on every dry look, busy on every pasting look
  await assert.rejects(b.page.send('hello', [], () => assert.fail('onReady')), { code: 'GEMINI_WEB_REPLY_TIMEOUT' })
  assert.equal(b.state.pasted, 0)
})
test('r50: a stop while send waits for the foreground lock fires no onReady and sends nothing (gw50-lock-stop)', async () => {
  const ac = new AbortController()
  const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'], { foreground: async fn => { ac.abort(); return fn() } })
  page.useSignal(ac.signal); state.cards = []
  await assert.rejects(page.send('hello', [], () => assert.fail('onReady')), { code: 'GEMINI_WEB_STOPPED' })
  assert.ok(!state.calls.some(m => m.startsWith('Input.') || m === 'Page.bringToFront')); assert.ok(!state.clicked)
})
test('r50: onReady has fired exactly once before the fallback click when bringToFront throws (gw50-ready-fallback)', async () => {
  let ready = 0, atClick = null
  const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'], { foreground: fn => { state.throwFront = true; return fn() } })
  state.cards = []; state.onSendClick = () => { atClick = ready }
  await page.send('hello', [], () => ready++)
  assert.equal(ready, 1); assert.equal(atClick, 1)
})
test('g0e: seat-port passes { data, mime } images through without reading a file and still reads path strings as png (g0e-seat-port-images)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  await writeFile(join(dir, 'p.png'), 'ABC')
  let got
  const port = createGeminiWebSeatPort({ driver: { run: async o => { got = o.images; return { state: 'done', text: 'T' } }, stop: async () => {} }, instructions: async () => 'CTX' })
  await port.run({ botId: 'b', text: 'x', images: [{ data: 'QUJD', mime: 'image/jpeg' }, join(dir, 'p.png')] })
  assert.deepEqual(got, [{ data: 'QUJD', mime: 'image/jpeg' }, { data: 'QUJD', mime: 'image/png' }])
  await assert.rejects(port.run({ botId: 'b', text: 'x', images: [join(dir, 'missing.png')] }), { code: 'ENOENT' })
})
test('g0e: send pastes { data, mime } images with their real type and extension, and a legacy base64 string as png (g0e-page-image-mime)', async () => {
  const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'])
  state.cards = []
  await page.send('hello', [{ data: 'QUJD', mime: 'image/jpeg' }, 'QUJD', { data: 'UVJT', mime: 'image/webp' }, { data: 'QUJD', mime: 'text/html' }]).catch(() => {}) // the fake composer never empties: the submit check may fail, which is not under test
  assert.deepEqual(state.files, [{ name: 'image-1.jpg', type: 'image/jpeg' }, { name: 'image-2.png', type: 'image/png' }, { name: 'image-3.webp', type: 'image/webp' }, { name: 'image-4.png', type: 'image/png' }])
})
test('gw50: a stop signal during open ends the turn as stopped and sends nothing (gw50-open-stop)', async () => {
  const page = fakePage(['x']); const { driver } = await mk(page)
  page.open = async () => { await driver.stop('b'); throw Object.assign(new Error('GEMINI_WEB_STOPPED: stopped'), { code: 'GEMINI_WEB_STOPPED' }) }
  assert.deepEqual(await driver.run({ botId: 'b', text: 'hi' }), { state: 'stopped' }); assert.equal(page.sent.length, 0)
})
test('gw50: an open failure fails the turn with its code and sends nothing (gw50-open-fail)', async () => {
  const page = fakePage(['x']); const { driver } = await mk(page)
  page.open = async () => { throw Object.assign(new Error('GEMINI_WEB_SELECTOR_BROKEN: input'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }) }
  await assert.rejects(driver.run({ botId: 'b', text: 'hi' }), err => err.code === 'GEMINI_WEB_SELECTOR_BROKEN'); assert.equal(page.sent.length, 0)
})
test('gw41: auto re-login runs at most once per logout event: success continues the turn, failure or absence falls back to the Owner login, no loop', async () => {
  const mk = (results, ensure) => { const calls = { run: 0, ensure: 0, login: [], args: [] }
    const port = createGeminiWebSeatPort({ driver: { run: async () => { calls.run++; return results.length > 1 ? results.shift() : results[0] }, listModels: async () => ({ state: 'done', models: [] }), stop: async () => {} }, instructions: async () => 'CTX', requestLogin: async o => { calls.login.push(o) },
      ...(ensure ? { ensureGoogleLogin: async arg => { calls.ensure++; calls.args.push(arg); return ensure } } : {}) })
    return { port, calls } }
  const out = { state: 'awaiting_login' }, done = { state: 'done', text: 'T' }
  const ok = mk([out, done], { ok: true, reason: 'logged_in' })
  assert.deepEqual(await ok.port.run({ botId: 'b', text: 'x' }), { text: 'T' })
  assert.deepEqual([ok.calls.ensure, ok.calls.run, ok.calls.login.length], [1, 2, 0], 'one try, the turn re-run, the Owner never asked')
  assert.deepEqual(ok.calls.args, [{ botId: 'b' }], "the seat's own botId goes to ensureGoogleLogin (browser-gemini-tab checks it first)")
  const bad = mk([out], { ok: false, reason: 'totp_required' })
  await assert.rejects(bad.port.run({ botId: 'b', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.deepEqual([bad.calls.ensure, bad.calls.run, bad.calls.login.length], [1, 1, 1], 'a failed try goes to the Owner login')
  await assert.rejects(bad.port.run({ botId: 'b', text: 'y' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.equal(bad.calls.ensure, 1, 'the next turn of the same logout event does not try again')
  bad.port.loginDone('b'); await assert.rejects(bad.port.run({ botId: 'b', text: 'z' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.equal(bad.calls.ensure, 2, 'a new logout event (after a login) may try once more')
  const loop = mk([out], { ok: true, reason: 'x' })
  await assert.rejects(loop.port.run({ botId: 'b', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.deepEqual([loop.calls.ensure, loop.calls.run], [1, 2], 'ok but still signed out: no second try')
  const none = mk([out], null)
  await assert.rejects(none.port.run({ botId: 'b', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.deepEqual([none.calls.run, none.calls.login.length], [1, 1], 'no ensureGoogleLogin: the old path')
  const throws = createGeminiWebSeatPort({ driver: { run: async () => out, stop: async () => {} }, instructions: async () => '', ensureGoogleLogin: async () => { throw new Error('boom') } })
  await assert.rejects(throws.run({ botId: 'b', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
})
test('gw45/gw64: a failed listModels auto-login never blocks a seat turn; a failed turn auto-login is not repeated inside the cooldown; the mark self-exits on waitLogin settling or after the cooldown; the failure reason is logged as an enum only', async () => {
  const out = { state: 'awaiting_login' }
  let clock = 0, ensureCalls = []
  const warns = []; const warn = console.warn; console.warn = (...a) => warns.push(a)
  try {
    const mk = (waitLogin, ensure) => createGeminiWebSeatPort({ driver: { run: async () => out, listModels: async () => out, stop: async () => {} }, instructions: async () => '', ...(waitLogin ? { waitLogin } : {}), now: () => clock,
      ensureGoogleLogin: async arg => { ensureCalls.push(arg.botId); return ensure ?? { ok: false, reason: 'captcha_or_human_required', url: 'https://secret.example/x' } } })
    const p = mk()
    await assert.rejects(p.listModels(), { code: 'GEMINI_WEB_AUTH_REQUIRED' }); await new Promise(r => setImmediate(r))
    await assert.rejects(p.run({ botId: 'b', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.deepEqual(ensureCalls, ['gemini-web-models', 'b'], 'a failed listModels try does not skip the later turn auto-login')
    await assert.rejects(p.run({ botId: 'b', text: 'y' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.equal(ensureCalls.length, 2, 'inside the cooldown a second turn does not hammer Google')
    clock += 60_001
    await assert.rejects(p.run({ botId: 'b', text: 'z' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.equal(ensureCalls.length, 3, 'the cooldown passed: the mark is gone')
    assert.deepEqual(warns[0], ['[gemini-web] google auto-login:', 'captcha_or_human_required'], 'enum reason only, no url or text')
    // waitLogin rejecting (the tab is gone) clears the mark at once
    ensureCalls = []; let rejectWait; const w = mk(() => new Promise((_, rej) => { rejectWait = rej }))
    await assert.rejects(w.run({ botId: 'b', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    await assert.rejects(w.run({ botId: 'b', text: 'y' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.equal(ensureCalls.length, 1)
    rejectWait(new Error('tab gone')); await new Promise(r => setImmediate(r))
    await assert.rejects(w.run({ botId: 'b', text: 'z' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.equal(ensureCalls.length, 2, 'waitLogin settled: the next turn may try again')
    // no reason and a thrown error still log an enum
    warns.length = 0
    const n = createGeminiWebSeatPort({ driver: { run: async () => out, stop: async () => {} }, instructions: async () => '', ensureGoogleLogin: async () => ({ ok: false }), now: () => clock })
    await assert.rejects(n.run({ botId: 'b', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    const th = createGeminiWebSeatPort({ driver: { run: async () => out, stop: async () => {} }, instructions: async () => '', ensureGoogleLogin: async () => { throw new Error('boom secret') }, now: () => clock })
    await assert.rejects(th.run({ botId: 'b', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.deepEqual(warns.map(x => x[1]), ['failed', 'threw'])
  } finally { console.warn = warn }
})
test('gw22: busy counts aria-busy of a slow model, not only the stop button, and never the permanent .processing-state-visible class', async () => {
  const seen = []
  await awaitPage([{ count: 1, text: 'ok', busy: false, href: 'h' }], {}, seen).awaitReply()
  const read = seen.find(e => e.includes('busy:'))
  assert.ok(read.includes('[aria-busy="true"]') && read.includes('button.stop') && !read.includes('processing-state-visible'))
})
test('gw25: busy is a visible stop button or aria-busy on/around the unmarked reply; a finished reply (thumb_up) ends the wait', async () => {
  const { runInNewContext } = await import('node:vm')
  const seen = []
  await awaitPage([{ count: 1, text: 'ok', busy: false, href: 'h' }], {}, seen).awaitReply()
  const expr = seen.find(e => e.includes('busy:'))
  const busyOf = ({ stops = [], ancestorBusy = false, innerBusy = false, buttons = [] }) => {
    const rect = visible => ({ width: visible ? 20 : 0, height: visible ? 20 : 0 })
    const last = { cloneNode: () => ({ querySelectorAll: () => [], innerText: 'ok' }), closest: () => (ancestorBusy ? {} : null), querySelector: () => (innerBusy ? {} : null), querySelectorAll: () => buttons.map(textContent => ({ textContent })) }
    const document = { querySelectorAll: s => (s.includes('data-bt-seen') ? [last] : s.includes('button.stop') ? stops.map(visible => ({ getBoundingClientRect: () => rect(visible) })) : []), createElement: () => ({ style: {}, appendChild() {}, remove() {} }), body: { appendChild() {} }, querySelector: () => null }
    return runInNewContext(expr, { document, location: { hostname: 'gemini.google.com', href: 'h' }, getComputedStyle: () => ({ visibility: 'visible' }) }).busy
  }
  assert.equal(busyOf({ stops: [false] }), false, 'a hidden stop button is not generation')
  assert.equal(busyOf({ stops: [true] }), true)
  assert.equal(busyOf({}), false, 'an unrelated aria-busy elsewhere on the page does not count')
  assert.equal(busyOf({ ancestorBusy: true }), true); assert.equal(busyOf({ innerBusy: true }), true)
  assert.equal(busyOf({ ancestorBusy: true, buttons: ['content_copy', 'thumb_up'] }), false, 'the finished reply shows thumb_up')
  assert.equal(busyOf({ stops: [true], buttons: ['thumb_up'] }), true, 'a visible stop button is still generation')
})
test('gw20 E2: a mid-turn sign-out (the same signed-out check as loginRequired) ends the wait at once (gw20-wait-login)', async () => {
  const seen = []
  const page = awaitPage([{ count: 0, text: '', busy: true, login: true, href: 'h' }], { replyTimeoutMs: 5_000 }, seen)
  await page.send('x'); assert.equal(await page.awaitReply(), '')
  assert.ok(seen.some(e => e.includes('busy:') && e.includes('Sign in') && e.includes('accounts.google.com')))
})
test('gw20 E4: send marks the replies on the page and awaitReply reads only unmarked ones', async () => {
  const seen = []
  const page = awaitPage([{ count: 1, text: 'fresh', busy: false, href: 'h' }], {}, seen)
  await page.send('x'); assert.equal(await page.awaitReply(), 'fresh')
  assert.ok(seen.some(e => e.includes('const input') && e.includes("setAttribute('data-bt-seen'")))
  const read = seen.find(e => e.includes('login:'))
  assert.ok(read.includes('section[data-test-id=\\"model-response\\"]:not([data-bt-seen])') && read.includes("querySelectorAll('button, [role=button], mat-icon')"), 'new reply section is read, action buttons are removed from the copy')
  assert.ok(read.includes(':not([data-bt-seen])') && read.includes("createTextNode('`'"), 'reads only unmarked nodes and keeps inline code as backticks')
})
test('gw20 D1: an <mcp_call> shown as an inline-code example is prose, a fenced one is a call (backticks inside its JSON stay)', () => {
  const call = '<mcp_call>{"tool":"x","arguments":{}}</mcp_call>'
  assert.deepEqual(parseMcpCalls('例: `' + call + '` のように書きます'), { calls: [], bare: false, invalid: 0 })
  assert.deepEqual(parseMcpCalls('```\n' + call + '\n```').calls, [{ tool: 'x', arguments: {} }])
  const shell = '<mcp_call>{"tool":"bash","arguments":{"command":"echo `date` `id`"}}</mcp_call>'
  assert.equal(parseMcpCalls('```\n' + shell + '\n```').calls[0].arguments.command, 'echo `date` `id`')
})
test('gw20 D2: markdown escapes the renderer added to an unfenced call are removed on the retry; real JSON is untouched', () => {
  assert.deepEqual(parseMcpCalls('<mcp_call>{"tool":"a\\_b","arguments":{"k":"x\\*y"}}</mcp_call>').calls, [{ tool: 'a_b', arguments: { k: 'x*y' } }])
  assert.deepEqual(parseMcpCalls('<mcp_call>{"tool":"a","arguments":{"k":"p\\\\q"}}</mcp_call>').calls, [{ tool: 'a', arguments: { k: 'p\\q' } }])
  assert.equal(parseMcpCalls('<mcp_call>{"tool":</mcp_call>').invalid, 1)
})

// gw12: a fake Gemini page for the Chat/Task switch and the mode picker, shaped like the live signed-in Task-mode dump.
const PICKER = [['56fdd199312815e2', '日々の暮らしをサポート | 4 | Hydrogen'], ['797f3d0293f288ad', '詳細な分析 | 4 | Neon'], ['95a4c0abcba24364', 'コードと複雑な作業 | 4 | Carbon']]
const NEW_TEXT = { '56fdd199312815e2': '日々の暮らしをサポート\n4 Hydrogen', '797f3d0293f288ad': '詳細な分析\n4 Neon', '95a4c0abcba24364': 'コードと複雑な作業\n4 Carbon' }
const LIVE = [['1d44b34bcaa1c04d', '自動モード\nユーザーのニーズに適応'], ['56fdd199312815e2', '日々の暮らしをサポート\nHelium'], ['797f3d0293f288ad', '詳細な分析\nNeon'], ['95a4c0abcba24364', 'コードと複雑な作業\nCarbon']] // read live 2026-12-19 02:14 JST: no version number, no Chat/Task segment
const pickerPage = async ({ live = false, newDom = false, task = false, noSegment = false, mouseWorks = true, clickWorks = true, join = ' | ', late = 0, href = 'https://gemini.google.com/app', tab = null, onCdp = null, foreground, rows: given = null, selected = null, disabled = null, onPick = null } = {}) => {
  const { runInNewContext } = await import('node:vm')
  const st = { task, open: false, selected: '95a4c0abcba24364', mouse: [], keys: [], clicks: 0 }
  if (selected) st.selected = selected
  const rect = (x, y) => ({ left: x - 10, top: y - 10, width: 20, height: 20 })
  const el = (x, y, extra) => ({ at: [x, y], getBoundingClientRect: () => rect(x, y), click() { st.clicks++; if (clickWorks) this.act() }, ...extra })
  const chat = el(10, 10, { innerText: 'Chat', getAttribute: k => (k === 'aria-pressed' ? String(!st.task) : null), act() { st.task = false } })
  const taskBtn = el(40, 10, { innerText: 'Task', getAttribute: k => (k === 'aria-pressed' ? String(st.task) : null), act() { st.task = true } })
  const pickerBtn = el(300, 10, { act() { st.open = !st.open } })
  const rows = given ?? (live ? LIVE : newDom ? [['1d44b34bcaa1c04d', '自動モード\nユーザーのニーズに適応'], ...PICKER.map(([id]) => [id, NEW_TEXT[id]])] : PICKER)
  const items = () => (st.open ? rows.map(([id, text], i) => el(300, 60 + i * 30, { innerText: (newDom && st.selected === id ? 'check_small\n' : '') + text.replaceAll(' | ', join), getAttribute: k => (k === 'data-mode-id' ? (newDom ? null : id) : k === 'data-test-id' ? (newDom ? 'bard-mode-option-' + id : null) : k === 'aria-checked' ? String(st.selected === id) : k === 'aria-disabled' ? String(disabled === id) : null), act() { if (onPick) onPick(id); else st.selected = id; st.open = false } })) : [])
  const idOf = i => i.getAttribute('data-mode-id') || i.getAttribute('data-test-id').replace('bard-mode-option-', '')
  const all = () => [...(noSegment ? [] : [chat, taskBtn]), pickerBtn, ...items()]
  // late: the segment and the picker are not mounted for the first N look-ups (Angular hydration after the input).
  let looks = 0; const mounted = () => ++looks > late
  const document = { querySelectorAll: s => (s.includes('gem-segmented') ? (noSegment || !mounted() ? [] : [chat, taskBtn]) : s.includes('gem-menu-item') ? items() : []),
    querySelector: s => (s.includes('bard-mode-menu-button') ? (mounted() ? pickerBtn : null) : (items().find(i => s.includes('bard-mode-option-' + idOf(i))) ?? null)) }
  const cdp = { send: async (m, p) => {
    if (onCdp && m !== 'Runtime.evaluate') { onCdp(tab, m); await new Promise(r => setTimeout(r, 1)) } // a pause where another tab could slip in
    if (m === 'Runtime.evaluate') { const v = await runInNewContext(p.expression, { document, location: { href } }); return { result: { value: v === undefined ? v : JSON.parse(JSON.stringify(v)) } } } // as CDP returns it: plain JSON
    if (m === 'Input.dispatchMouseEvent') { st.mouse.push(p.type); if (p.type === 'mouseReleased' && mouseWorks) all().find(e => e.at[0] === p.x && e.at[1] === p.y)?.act() }
    if (m === 'Input.dispatchKeyEvent') { st.keys.push([p.type, p.key]); if (p.type === 'keyDown' && p.key === 'Escape') st.open = false }
    return {}
  } }
  return { st, page: createGeminiPage({ cdp, pollMs: 1, foreground }) }
}

test('gw12: modelOf reads the picker text split by | or by lines into id/label, efforts always []', () => {
  assert.deepEqual(modelOf({ modeId: 'x', text: '日々の暮らしをサポート | 4 | Hydrogen', checked: false }), { id: '4-hydrogen', label: '4 Hydrogen', efforts: [], modeId: 'x', checked: false })
  assert.equal(modelOf({ text: '詳細な分析\n4\nNeon' }).id, '4-neon')
  assert.equal(modelOf({ text: 'Auto' }).id, 'auto')
  // gw13: the live innerText is two lines 'description\n4 Hydrogen'; the localized description never reaches id or label, and a New badge is dropped
  assert.deepEqual(['日々の暮らしをサポート\n4 Hydrogen', '詳細な分析\n4 Neon\nNew', 'コードと複雑な作業\n4 Carbon\n新機能', 'Daily help\n4 Neon New', '4 Carbon'].map(text => { const m = modelOf({ text }); return [m.id, m.label] }),
    [['4-hydrogen', '4 Hydrogen'], ['4-neon', '4 Neon'], ['4-carbon', '4 Carbon'], ['4-neon', '4 Neon'], ['4-carbon', '4 Carbon']])
})

test('gw23: the new picker DOM (no Chat/Task switch, role=menuitemradio items, check_small on the selected one, Auto first) lists the three models and selects one', async () => {
  assert.equal(modelOf({ modeId: 'x', text: 'check_small\nコードと複雑な作業\n4 Carbon', checked: true }).id, '4-carbon')
  assert.equal(modelOf({ text: '自動モード\nユーザーのニーズに適応' }).label, '自動モード')
  const { st, page } = await pickerPage({ newDom: true, noSegment: true })
  assert.deepEqual(await page.listModels(), [{ id: '4-hydrogen', label: '4 Hydrogen', efforts: [] }, { id: '4-neon', label: '4 Neon', efforts: [] }, { id: '4-carbon', label: '4 Carbon', efforts: [] }])
  assert.equal(st.open, false)
  await page.configure({ model: '4-hydrogen' })
  assert.equal(st.selected, '56fdd199312815e2'); assert.equal(st.open, false)
  await assert.rejects(page.configure({ model: '自動モード' }), { code: 'GEMINI_WEB_MODEL_UNAVAILABLE' }); assert.equal(st.selected, '56fdd199312815e2'); assert.equal(st.open, false) // Auto is no model
})

test('gw24: waitLogin sends a Google interstitial back to /app, leaves sign-in and SSO pages alone, reloads a stale signed-out Gemini tab, and ends once signed in', async () => {
  const run = async (hosts, outPolls = 0) => {
    const calls = [], seq = [...hosts]; let host = seq[0], polls = 0
    const cdp = { send: async (m, p) => {
      if (m === 'Page.navigate' || m === 'Page.reload') { calls.push(m === 'Page.navigate' ? p.url : m); return {} }
      if (p.expression === 'location.hostname') { host = seq.length > 1 ? seq.shift() : seq[0]; return { result: { value: host } } }
      return { result: { value: ++polls <= outPolls } } // the signed-out check: true for outPolls looks, then signed in
    } }
    await createGeminiPage({ cdp, pollMs: 1 }).waitLogin({ pollMs: 1, reloadMs: 5 })
    return calls
  }
  assert.deepEqual(await run(['accounts.google.com', 'accounts.google.com', 'sso.corp.example', 'gemini.google.com']), [], 'sign-in, 2FA and a company SSO are not touched')
  assert.deepEqual(await run(['myaccount.google.com', 'gemini.google.com']), ['https://gemini.google.com/app'])
  const stale = await run(['gemini.google.com'], 30)
  assert.ok(stale.length > 0 && stale.every(c => c === 'Page.reload'), 'a signed-out Gemini tab is reloaded')
})

test('gw12: listModels switches to Task, reads the three live models and closes the picker', async () => {
  const { st, page } = await pickerPage()
  assert.deepEqual(await page.listModels(), [{ id: '4-hydrogen', label: '4 Hydrogen', efforts: [] }, { id: '4-neon', label: '4 Neon', efforts: [] }, { id: '4-carbon', label: '4 Carbon', efforts: [] }])
  assert.equal(st.task, true); assert.equal(st.open, false); assert.equal(st.clicks, 0, 'real CDP mouse input, no page click needed')
})

test('gw12: configure selects Task and the model with real mouse input and reads it back', async () => {
  const { st, page } = await pickerPage()
  await page.configure({ model: '4-neon' })
  assert.equal(st.task, true); assert.equal(st.selected, '797f3d0293f288ad'); assert.equal(st.open, false); assert.equal(st.clicks, 0)
  const lines = await pickerPage({ join: '\n' }); await lines.page.configure({ model: '4-hydrogen' }); assert.equal(lines.st.selected, '56fdd199312815e2')
})

test('gw12: configure leaves the picker alone without a model, skips a missing Task switch, and takes the selected one as is', async () => {
  const a = await pickerPage({ noSegment: true }); await a.page.configure({}); assert.deepEqual(a.st.mouse, []); assert.equal(a.st.open, false)
  const b = await pickerPage(); await b.page.configure({ model: '4-carbon' }); assert.equal(b.st.selected, '95a4c0abcba24364'); assert.equal(b.st.open, false)
  const c = await pickerPage(); await c.page.configure({}); assert.equal(c.st.task, true); assert.deepEqual(c.st.mouse.length, 3, 'only the Task press')
})

test('gw60: the live picker without version numbers lists Helium/Neon/Carbon (Auto left out), a seat id 4-carbon still selects Carbon, and the missing Task segment is a no-op (gw60-no-version)', async () => {
  assert.equal(modelOf({ text: '日々の暮らしをサポート\nHelium' }).id, 'helium')
  assert.equal(modelOf({ modeId: 'x', text: 'check_small\nコードと複雑な作業\nCarbon', checked: true }).id, 'carbon')
  assert.equal(modelOf({ text: '詳細な分析\nNeon\nNew' }).id, 'neon')
  const a = await pickerPage({ live: true, newDom: true, noSegment: true })
  assert.deepEqual(await a.page.listModels(), [{ id: 'helium', label: 'Helium', efforts: [] }, { id: 'neon', label: 'Neon', efforts: [] }, { id: 'carbon', label: 'Carbon', efforts: [] }])
  await a.page.configure({ model: '4-neon' }); assert.equal(a.st.selected, '797f3d0293f288ad'); assert.equal(a.st.open, false)
  await a.page.configure({ model: 'carbon' }); assert.equal(a.st.selected, '95a4c0abcba24364')
})
test('gw61: a seat in login_required reports ready again after the retry window, so the next delivery reaches run and retries auto-login; inside the window it stays refused (gw61-login-retry)', async () => {
  let clock = 1000, tries = 0, ok = false, signedIn = false; const warn = console.warn; console.warn = () => {}
  try {
    const port = createGeminiWebSeatPort({ driver: { run: async () => (signedIn ? { state: 'done', text: 'hi' } : { state: 'awaiting_login' }), stop: async () => {} }, instructions: async () => '', now: () => clock,
      ensureGoogleLogin: async () => { tries++; signedIn = ok; return { ok, reason: 'totp_required' } } })
    await assert.rejects(port.run({ botId: 'b', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.equal(port.ready('b').state, 'login_required'); assert.equal(tries, 1)
    clock += 59_000; assert.equal(port.ready('b').state, 'login_required', 'inside the window the delivery is still refused')
    clock += 2_000; assert.equal(port.ready('b').state, 'ready', 'the window passed: the delivery may reach run')
    ok = true; assert.deepEqual(await port.run({ botId: 'b', text: 'x' }), { text: 'hi' }); assert.equal(tries, 2)
    assert.equal(port.ready('b').state, 'ready'); assert.equal(port.ready('other').state, 'ready')
    const bare = createGeminiWebSeatPort({ driver: { run: async () => ({ state: 'awaiting_login' }), stop: async () => {} }, instructions: async () => '', now: () => clock })
    await assert.rejects(bare.run({ botId: 'c', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' }); clock += 999_999
    assert.equal(bare.ready('c').state, 'login_required', 'without auto-login only the Owner login clears it')
  } finally { console.warn = warn }
})
test('gw67: the auto-login mark is per seat: a second cold seat inside the window still gets its own ensureGoogleLogin, and one seat success does not clear another seat login state (gw67-per-seat-mark)', async () => {
  let clock = 1000; const tried = [], signed = new Set(); const warn = console.warn; console.warn = () => {}
  try {
    const port = createGeminiWebSeatPort({ driver: { run: async ({ botId }) => (signed.has(botId) ? { state: 'done', text: 'hi ' + botId } : { state: 'awaiting_login' }), stop: async () => {} }, instructions: async () => '', now: () => clock,
      ensureGoogleLogin: async ({ botId }) => { tried.push(botId); if (botId !== 'miranda') signed.add(botId); return { ok: signed.has(botId) } } })
    assert.deepEqual(await port.run({ botId: 'ingrid', text: 'x' }), { text: 'hi ingrid' })
    clock += 16_000 // Miranda's cold slot arrives 16 s later, inside Ingrid's 60 s window
    await assert.rejects(port.run({ botId: 'miranda', text: 'x' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.deepEqual(tried, ['ingrid', 'miranda'], 'Miranda got her own attempt')
    assert.equal(port.ready('miranda').state, 'login_required', 'inside her own window she stays refused')
    clock += 5_000; assert.deepEqual(await port.run({ botId: 'ingrid', text: 'again' }), { text: 'hi ingrid' }) // Ingrid's success ...
    assert.equal(port.ready('miranda').state, 'login_required', '... does not clear Miranda\'s mark or login state')
    port.loginDone('ingrid'); assert.equal(port.ready('miranda').state, 'login_required')
    clock += 61_000; assert.equal(port.ready('miranda').state, 'ready', 'only her own window ends it')
  } finally { console.warn = warn }
})
test('gw56: an effort Task mode does not offer only warns (gw73-unknown-model: an unknown model is refused and the menu closed)', async () => {
  const a = await pickerPage()
  await assert.rejects(a.page.configure({ model: '4-argon' }), { code: 'GEMINI_WEB_MODEL_UNAVAILABLE', model: '4-argon' })
  assert.equal(a.st.selected, '95a4c0abcba24364'); assert.equal(a.st.open, false)
  await a.page.configure({ reasoningEffort: 'low' })
  await a.page.configure({ model: '4-neon', reasoningEffort: 'high' })
  assert.equal(a.st.selected, '797f3d0293f288ad'); assert.equal(a.st.open, false)
})

const limitedRows = (description, extra = '上限は 12月20日 8:31にリセットされます') => [['h', '日々の暮らしをサポート\nHelium'], ['c', `${description}\n${extra}`]]
test('gw73-quota-notice: a model showing the quota notice is refused with resetAt, even when it is the selected one, and nothing is pressed', async () => {
  for (const selected of ['h', 'c']) {
    const a = await pickerPage({ rows: limitedRows('コードと複雑な作業', '上限は 12月31日 23:59にリセットされます'), selected })
    const error = await a.page.configure({ model: '4-carbon' }).then(() => assert.fail(), e => e)
    assert.equal(error.code, 'GEMINI_WEB_RATE_LIMITED'); assert.equal(error.model, '4-carbon'); assert.equal(error.notice, '上限は 12月31日 23:59にリセットされます')
    assert.ok(Date.parse(error.resetAt) > Date.now()); assert.equal(a.st.selected, selected); assert.equal(a.st.open, false)
  }
  const en = await pickerPage({ rows: limitedRows('Code\nCarbon', 'Usage limit reached, resets at 8:31') })
  await assert.rejects(en.page.configure({ model: 'carbon' }), { code: 'GEMINI_WEB_RATE_LIMITED', resetAt: null })
})

test('gw73-disabled: a disabled item is refused as a limit, without resetAt', async () => {
  const a = await pickerPage({ rows: [['h', '日々の暮らしをサポート\nHelium'], ['c', 'コードと複雑な作業\nCarbon']], selected: 'h', disabled: 'c' })
  await assert.rejects(a.page.configure({ model: 'carbon' }), { code: 'GEMINI_WEB_RATE_LIMITED', resetAt: null, notice: null })
})

test('gw73-quota-unmapped: a limited item with no readable name may be the requested model', async () => {
  const a = await pickerPage({ rows: limitedRows('知らない説明'), selected: 'h' })
  await assert.rejects(a.page.configure({ model: 'carbon' }), { code: 'GEMINI_WEB_RATE_LIMITED' })
  await a.page.configure({ model: 'helium' }) // the model that is not limited still runs
})

test('gw73-readback: a press that never selects is SELECTOR_BROKEN (not a limit); a quota notice that appears after the press is a limit', async () => {
  const a = await pickerPage({ mouseWorks: false, clickWorks: false, noSegment: true })
  await assert.rejects(a.page.configure({ model: '4-neon' }), { code: 'GEMINI_WEB_SELECTOR_BROKEN' })
  assert.equal(a.st.open, false)
  const rows = [['h', '日々の暮らしをサポート\nHelium'], ['c', 'コードと複雑な作業\nCarbon']]
  const b = await pickerPage({ rows, selected: 'h', noSegment: true, onPick: () => { rows[1][1] = 'コードと複雑な作業\n上限は 12月20日 8:31にリセットされます' } })
  await assert.rejects(b.page.configure({ model: 'carbon' }), { code: 'GEMINI_WEB_RATE_LIMITED' })
})

test('gw73-resetat: the notice time is read forward only; a dateless time under a minute past is not tomorrow', () => {
  const now = new Date(2026, 11, 31, 8, 30, 20)
  assert.equal(resetIso(12, 31, 9, 0, now), new Date(2026, 11, 31, 9, 0).toISOString())
  assert.equal(resetIso(1, 1, 0, 5, now), new Date(2027, 0, 1, 0, 5).toISOString())
  assert.equal(resetIso(12, 31, 8, 0, now), null)
  assert.equal(resetIso(0, 0, 8, 30, now), null)
  assert.equal(resetIso(0, 0, 8, 0, now), new Date(2027, 0, 1, 8, 0).toISOString())
})

const capRun = async (replies, failAt) => {
  let configured = 0
  const page = Object.assign(fakePage(replies), { configure: async () => { if (++configured === failAt) throw Object.assign(new Error('limit'), { code: 'GEMINI_WEB_RATE_LIMITED' }) } })
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const counts = [0, 11, 11, 22, 22, 22] // callCount before and after each round
  const driver = createFrozenDriver({ acquire: async () => page, store: createSessionStore(() => dir, () => localRun), hubFor: async () => ({}), callCount: () => counts.shift() ?? 22 })
  return { page, result: driver.run({ botId: 'b', text: 'hi', model: 'carbon' }) }
}
test('gw73-cap-held: a limit before a later follow-up delivers every round so far, and nothing more is sent', async () => {
  const { page, result } = await capRun(['one', 'two'], 3)
  const { text } = await result
  assert.match(text, /^one\n\ntwo\n\n（/u); assert.equal(page.sent.length, 2)
})
test('gw74-never-started: a submit that starts no generation fails fast as a reply timeout; a visible Stop button without a reply node does not', async t => {
  const at = state => ({ send: async () => ({ result: { value: state } }) })
  const idle = { count: 0, busy: false, text: '', thoughts: 0, consent: '', login: false, href: 'https://gemini.google.com/app/x' }
  const page = createGeminiPage({ cdp: at(idle), pollMs: 1, replyTimeoutMs: 10_000, neverStartedMs: 20 })
  await assert.rejects(page.awaitReply(), e => e.code === 'GEMINI_WEB_REPLY_TIMEOUT' && /never started/u.test(e.message))
  const tick = fakeClock(t), stop = new AbortController(), from = Date.now(), look = at({ ...idle, busy: true })
  const busy = createGeminiPage({ cdp: { send: async () => { tick(); if (Date.now() - from >= 80) stop.abort(); return look.send() } }, pollMs: 1, replyTimeoutMs: 40, neverStartedMs: 5, settleMs: 1 })
  busy.useSignal(stop.signal)
  await assert.rejects(busy.awaitReply(), { code: 'GEMINI_WEB_STOPPED' })
})

test('gw73-cap-empty: a limit before a follow-up with no earlier answer is the failure itself', async () => {
  const { result } = await capRun([''], 2)
  await assert.rejects(result, { code: 'GEMINI_WEB_RATE_LIMITED' })
})

test('gw12: when real mouse input does not act, one page click is tried; when neither acts the Task switch is SELECTOR_BROKEN (unchanged by gw56)', async () => {
  const a = await pickerPage({ mouseWorks: false }); await a.page.configure({ model: '4-neon' })
  assert.equal(a.st.selected, '797f3d0293f288ad'); assert.ok(a.st.clicks >= 1)
  const b = await pickerPage({ mouseWorks: false, clickWorks: false })
  await assert.rejects(b.page.configure({ model: '4-neon' }), { code: 'GEMINI_WEB_SELECTOR_BROKEN' })
})

test('gw12: the driver configures every chat it opens, and a configure failure sends nothing', async () => {
  const configured = []
  const page = Object.assign(fakePage(['<mcp_call>{"tool":"new_chat","arguments":{}}</mcp_call>', 'done']), { configure: async o => { configured.push(o) } })
  const a = await mk(page)
  await a.driver.run({ botId: 'b', text: 'hi', model: '4-neon', reasoningEffort: null })
  assert.deepEqual(configured, [{ model: '4-neon', reasoningEffort: null }, { model: '4-neon', reasoningEffort: null }]) // the first chat and the one new_chat opens
  const bad = Object.assign(fakePage(['x']), { configure: async () => { throw Object.assign(new Error('GEMINI_WEB_SELECTOR_BROKEN'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }) } })
  await assert.rejects((await mk(bad)).driver.run({ botId: 'b', text: 'hi', model: '4-argon' }), { code: 'GEMINI_WEB_SELECTOR_BROKEN' })
  assert.deepEqual(bad.sent, [])
})

test('gw12: supervised without an approve function runs no change (bash, MCP without readOnlyHint) and still runs reads; turbo runs all', async () => {
  const ran = []
  const backend = { names: () => ['read_file', 'bash', 'echo'], call: async (tool) => { ran.push(tool); return 'ok' }, readOnly: tool => tool === 'read_file' }
  const reply = tool => '<mcp_call>{"tool":"' + tool + '","arguments":{}}</mcp_call>'
  const go = (replies, runtimeMode) => mk(fakePage(replies), backend).then(({ driver }) => driver.run({ botId: 'b', text: 'hi', runtimeMode }))
  assert.equal((await go([reply('read_file'), 'fin'], 'supervised')).text, 'fin'); assert.deepEqual(ran.splice(0), ['read_file'])
  await assert.rejects(go([reply('bash')], 'supervised'), { code: 'GEMINI_WEB_APPROVAL_UNAVAILABLE' })
  await assert.rejects(go([reply('echo')], 'supervised'), { code: 'GEMINI_WEB_APPROVAL_UNAVAILABLE' })
  await assert.rejects(go([reply('read_file') + reply('bash')], 'supervised'), { code: 'GEMINI_WEB_APPROVAL_UNAVAILABLE' })
  assert.deepEqual(ran, [], 'nothing of a refused reply ran, not even its read')
  assert.equal((await go([reply('bash'), 'fin'], 'turbo')).text, 'fin'); assert.deepEqual(ran.splice(0), ['bash'])
  assert.equal((await go([reply('bash'), 'fin'], undefined)).text, 'fin')
})

test('gw12: the hub classifies tools; MCP readOnlyHint and fs bash decide it', async () => {
  const mcp = createMcpBackend({ prefix: 'u.', connect: async () => ({ listTools: async () => ({ tools: [{ name: 'get', annotations: { readOnlyHint: true } }, { name: 'set' }, { name: 'del', annotations: { readOnlyHint: false } }] }) }) })
  await mcp.init()
  const fs = createSeatFs({ cwd: '/tmp', run: async () => ({ code: 0, stdout: '', stderr: '' }) })
  const hub = createToolHub([mcp, fsBackend(fs), { names: () => ['plain'], call: async () => '' }])
  assert.deepEqual(['u.get', 'u.set', 'u.del', 'bash', 'read_file', 'plain', 'expand_tools', 'new_chat', 'nope'].map(t => hub.isMutating(t)), [false, true, true, true, false, true, false, false, false])
})

test('gw12: the port forwards model / effort / runtimeMode and serves listModels; signed out asks for the login', async () => {
  const seen = [], logins = []
  const driver = { run: async o => { seen.push(o); return { state: 'done', text: 'T' } }, stop: async () => {}, listModels: async () => driver.answer }
  const port = createGeminiWebSeatPort({ driver, instructions: async () => 'CTX', requestLogin: async o => { logins.push(o) } })
  await port.run({ botId: 'b', text: 'x', model: '4-neon', reasoningEffort: null, runtimeMode: 'supervised' })
  assert.deepEqual([seen[0].model, seen[0].reasoningEffort, seen[0].runtimeMode], ['4-neon', null, 'supervised'])
  await port.run({ botId: 'b', text: 'x' }); assert.deepEqual([seen[1].model, seen[1].runtimeMode], [null, 'turbo'])
  driver.answer = { state: 'done', models: [{ id: '4-neon', label: '4 Neon', efforts: [], modeId: 'secret', checked: true }] }
  assert.deepEqual(await port.listModels(), { models: [{ id: '4-neon', label: '4 Neon', efforts: [] }] })
  assert.deepEqual(await port.listModels({ botId: 'b' }), await port.listModels())
  driver.answer = { state: 'awaiting_login' }
  await assert.rejects(port.listModels(), { code: 'GEMINI_WEB_AUTH_REQUIRED' }); assert.deepEqual(logins, [{ botId: 'gemini-web-models' }])
})

test('gw12: the driver reads the models in the reserved tab, never a Bot tab', async () => {
  const keys = []
  const page = Object.assign(fakePage([]), { listModels: async () => [{ id: '4-neon', label: '4 Neon', efforts: [] }] })
  const store = createSessionStore(() => '/tmp', () => localRun)
  const driver = createDriver({ acquire: async key => { keys.push(key); return page }, store, hubFor: async () => ({}) })
  assert.deepEqual(await driver.listModels(), { state: 'done', models: [{ id: '4-neon', label: '4 Neon', efforts: [] }] }); assert.deepEqual(keys, ['gemini-web-models'])
  const out = Object.assign(fakePage([], { login: true }), { listModels: async () => assert.fail('signed out') })
  assert.deepEqual(await createDriver({ acquire: async () => out, store, hubFor: async () => ({}) }).listModels(), { state: 'awaiting_login' })
})

test('gw16: the model list is a request path: a composer that never renders and a hung tab both end in a bounded error, not a minute of silence', async () => {
  const cdp = { send: async (m, p) => ({ result: { value: m !== 'Runtime.evaluate' ? undefined : p.expression === 'document.readyState' ? 'complete' : p.expression.includes('off:') ? { off: false, input: false, picker: false, n: 0, href: 'https://gemini.google.com/app' } : 'x' } }) }
  const t0 = Date.now()
  await assert.rejects(createGeminiPage({ cdp, pollMs: 5 }).open(null, { maxMs: 50 }), err => err.code === 'GEMINI_WEB_SELECTOR_BROKEN' && /composer never rendered.*"href":"https:\/\/gemini.google.com\/app"/u.test(err.message))
  assert.ok(Date.now() - t0 < 3000, 'bounded by maxMs, not the 60 s a turn waits')
  const store = createSessionStore(() => '/tmp', () => localRun)
  const hung = createDriver({ acquire: () => new Promise(() => {}), store, hubFor: async () => ({}) })
  await assert.rejects(hung.listModels({ deadlineMs: 30 }), { code: 'GEMINI_WEB_MODELS_TIMEOUT' })
})

test('gw13: the picker and the Task switch mount after the input, so listModels and configure wait for them instead of staying in Chat or failing', async () => {
  const a = await pickerPage({ late: 6 })
  assert.deepEqual((await a.page.listModels()).map(m => m.id), ['4-hydrogen', '4-neon', '4-carbon']); assert.equal(a.st.task, true, 'Task was switched, not skipped')
  const b = await pickerPage({ late: 6 }); await b.page.configure({ model: '4-neon' }); assert.equal(b.st.task, true); assert.equal(b.st.selected, '797f3d0293f288ad')
  // an opened chat (/app/<id>) has no switch: it is not waited for, and the picker is still waited for
  const c = await pickerPage({ late: 3, noSegment: true, href: 'https://gemini.google.com/app/abc' }); await c.page.configure({}); assert.deepEqual(c.st.mouse, [])
})

test('gw13: open() on a blank /app waits for the mode picker after the input, but not forever', async () => {
  const { runInNewContext } = await import('node:vm')
  const run = async ({ pickerAfter }) => {
    let looks = 0; const calls = []
    const document = { readyState: 'complete', querySelectorAll: () => [], querySelector: s => (s.includes('ql-editor') ? {} : s.includes('bard-mode-menu-button') ? (++looks > pickerAfter ? {} : null) : null) }
    const cdp = { send: async (m, p) => (m === 'Runtime.evaluate' ? { result: { value: JSON.parse(JSON.stringify(await runInNewContext(p.expression, { document, location: { hostname: 'gemini.google.com', href: 'https://gemini.google.com/app' } }))) } } : (calls.push(m), {})) }
    await createGeminiPage({ cdp, pollMs: 1 }).open(null)
    return looks
  }
  assert.ok(await run({ pickerAfter: 5 }) >= 6, 'returned only once the picker was there')
  assert.ok(await run({ pickerAfter: 1e9 }) <= 25, 'an account without a picker is held up for a bounded time only')
})

test('gw14: write_file creates (with parents) and overwrites as the seat runner, edit_file replaces exactly one place', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw14-'))
  const reads = []
  const fs = createSeatFs({ cwd: dir, run: localRun, noteRead: t => reads.push(t) })
  assert.match(await fs.call('write_file', { path: 'a/b/c.txt', content: 'one\ntwo\n' }), /wrote .*a\/b\/c\.txt \(8 chars\)/u)
  assert.equal(await fs.call('read_file', { path: 'a/b/c.txt', start: 1, end: 1 }), '1\tone')
  await fs.call('write_file', { path: join(dir, 'a/b/c.txt'), content: 'x' }); assert.equal(await fs.call('read_file', { path: 'a/b/c.txt' }), '1\tx')
  await fs.call('write_file', { path: 'm.txt', content: 'alpha beta\ngamma\n' })
  assert.match(await fs.call('edit_file', { path: 'm.txt', old_text: 'beta', new_text: 'BETA' }), /edited/u)
  assert.equal(await fs.call('read_file', { path: 'm.txt' }), '1\talpha BETA\n2\tgamma\n3\t')
  assert.match(await fs.call('edit_file', { path: 'm.txt', old_text: 'nope', new_text: 'x' }), /matches 0 places.*nothing was written/u)
  await fs.call('write_file', { path: 'd.txt', content: 'x x' })
  assert.match(await fs.call('edit_file', { path: 'd.txt', old_text: 'x', new_text: 'y' }), /matches 2 places.*nothing was written/u)
  assert.equal(await fs.call('read_file', { path: 'd.txt' }), '1\tx x')
  await assert.rejects(fs.call('edit_file', { path: 'd.txt', old_text: '', new_text: 'y' }), /SEATFS_EDIT_ARGS_REQUIRED/u)
  await assert.rejects(fs.call('write_file', { path: 'd.txt' }), /SEATFS_CONTENT_REQUIRED/u)
  assert.ok(reads.every(t => !t.includes('alpha')), 'the written text is not noted as a read')
})

test('gw14: write_file and edit_file run diagramIssue and bugLockIssue first and write nothing when either answers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw14-'))
  const seen = []
  const mkfs = over => createSeatFs({ cwd: dir, run: localRun, ...over })
  await mkfs({}).call('write_file', { path: 'src.mjs', content: 'old' })
  const diagram = mkfs({ diagramIssue: f => { seen.push(['diagram', f]); return 'read the README first' } })
  assert.match(await diagram.call('write_file', { path: 'src.mjs', content: 'new' }), /^bellteam: \[diagram-first\] read the README first/u)
  assert.match(await diagram.call('edit_file', { path: 'src.mjs', old_text: 'old', new_text: 'new' }), /diagram-first/u)
  const locked = mkfs({ bugLockIssue: f => { seen.push(['lock', f]); return 'bellteam: [bug-cause-lock] p/t' } })
  assert.equal(await locked.call('write_file', { path: 'src.mjs', content: 'new' }), 'bellteam: [bug-cause-lock] p/t')
  assert.equal(await locked.call('edit_file', { path: 'src.mjs', old_text: 'old', new_text: 'new' }), 'bellteam: [bug-cause-lock] p/t')
  assert.equal(await mkfs({}).call('read_file', { path: 'src.mjs' }), '1\told')
  assert.deepEqual(seen.map(([, f]) => f), Array(4).fill(join(dir, 'src.mjs')))
})

test('gw14: the write tools are listed, absent for a fork seat, and held back by supervised', async () => {
  assert.deepEqual(seatFsToolNames('main').slice(-3), ['bash', 'write_file', 'edit_file']); assert.deepEqual(seatFsToolNames('fork'), ['list_dir', 'find_files', 'grep', 'read_file', 'read_image'])
  const fs = createSeatFs({ cwd: '/tmp', run: async () => ({ code: 0, stdout: '', stderr: '' }) })
  assert.deepEqual(fs.describe().filter(t => ['write_file', 'edit_file'].includes(t.name)).map(t => t.inputSchema.required), [['path', 'content'], ['path', 'old_text', 'new_text']])
  await assert.rejects(createSeatFs({ cwd: '/tmp', mode: 'fork', run: async () => ({ code: 0 }) }).call('write_file', { path: 'x', content: 'y' }), /SEATFS_TOOL_UNAVAILABLE/u)
  const hub = createToolHub([fsBackend(fs)])
  assert.deepEqual(['write_file', 'edit_file', 'bash', 'read_file'].map(t => hub.isMutating(t)), [true, true, true, false])
})

test('gw14: an MCP image block is kept next to the text and goes into the next send only', async () => {
  const shot = createMcpBackend({ connect: async () => ({ listTools: async () => ({ tools: [{ name: 'browser_screenshot' }, { name: 'plain' }] }),
    callTool: async ({ name }) => ({ content: name === 'plain' ? [{ type: 'text', text: 'just text' }] : [{ type: 'text', text: '[MCP_IMAGE]' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }] }) }) })
  await shot.init()
  assert.equal(await shot.call('plain', {}), 'just text')
  assert.deepEqual(await shot.call('browser_screenshot', {}), { text: '[MCP_IMAGE]', images: ['QUJD'] })
  const page = fakePage(['<mcp_call>{"tool":"browser_screenshot","arguments":{}}</mcp_call>', '<mcp_call>{"tool":"plain","arguments":{}}</mcp_call>', 'done'])
  const events = []
  const { driver } = await mk(page, shot)
  await driver.run({ botId: 'b', text: 'look', emit: e => events.push(e) })
  assert.deepEqual(page.sent.map(s => s.images), [[], ['QUJD'], []])
  assert.match(events.find(e => e.kind === 'tool_result').output, /\[MCP_IMAGE\]\n\(1 image\(s\) attached\)/u)
})

// gw15: no turn-wide cap; only the short foreground input windows are one at a time.
// Wait for a state with a bounded poll, never a fixed sleep (a slow CI runner reaches it later, not at a guessed time).
const eventually = async (cond, ms = 10_000) => { for (const end = Date.now() + ms; !cond(); await new Promise(r => setTimeout(r, 5))) if (Date.now() > end) throw new Error('eventually: timed out waiting for ' + cond) }
test('gw15: three or more turns overlap in awaitReply and in tool runs, nothing is queued', async () => {
  const waits = [], inTool = { now: 0, max: 0 }, gates = []
  const slow = { names: () => ['slow'], call: async () => { inTool.now++; inTool.max = Math.max(inTool.max, inTool.now); await new Promise(r => gates.push(r)); inTool.now--; return 'ok' } }
  const dir = await mkdtemp(join(tmpdir(), 'gw15-'))
  const mkPage = () => ({ ...fakePage(['<mcp_call>{"tool":"slow","arguments":{}}</mcp_call>', 'done']), awaitReply: () => new Promise(resolve => waits.push(resolve)) })
  const driver = createDriver({ acquire: async () => mkPage(), store: createSessionStore(botId => join(dir, botId), () => localRun), hubFor: async () => ({ hub: createToolHub([slow]) }) })
  const runs = ['a', 'b', 'c', 'd'].map(botId => driver.run({ botId, text: 'x' }))
  await eventually(() => waits.length === 4); assert.equal(waits.length, 4, 'all four are waiting for a reply at the same time')
  waits.splice(0).forEach(r => r('<mcp_call>{"tool":"slow","arguments":{}}</mcp_call>'))
  await eventually(() => inTool.now === 4); assert.equal(inTool.max, 4, 'and all four run a tool at the same time')
  gates.splice(0).forEach(r => r()); await eventually(() => waits.length === 4); waits.splice(0).forEach(r => r('done'))
  assert.deepEqual((await Promise.all(runs)).map(r => r.state), ['done', 'done', 'done', 'done'])
})

test('gw15: send, configure and listModels of different tabs never interleave their bringToFront + input windows', async () => {
  const log = [], depth = { now: 0, max: 0 }; let win = null
  const lock = createForegroundLock()
  const foreground = fn => lock(async () => { depth.now++; depth.max = Math.max(depth.max, depth.now); win = { tab: null }; try { return await fn() } finally { depth.now--; win = null } })
  const bad = [] // collected, not thrown: the page code would swallow an assertion raised inside its CDP call
  const seen = (tab, m) => { log.push([tab, m]); if (!win) bad.push(tab + ' ' + m + ' ran outside a foreground window'); else { win.tab ??= tab; if (win.tab !== tab) bad.push(tab + ' ' + m + ' ran inside the window of ' + win.tab) } }
  const sendPage = tab => createGeminiPage({ foreground, pollMs: 1, cdp: { send: async (m, p) => {
    if (m === 'Runtime.evaluate') return { result: { value: p.expression.includes('const input') ? { x: 1, y: 1, ex: 2, ey: 2, inputLenBefore: 0, sendAria: '', sendClass: '' } : 0 } }
    seen(tab, m); await new Promise(r => setTimeout(r, 1)); return {}
  } } })
  const a = await pickerPage({ tab: 'cfg', foreground, late: 2, onCdp: seen }), b = await pickerPage({ tab: 'models', foreground, onCdp: seen })
  await Promise.all([sendPage('s1').send('one'), sendPage('s2').send('two'), sendPage('s3').send('three'), a.page.configure({ model: '4-neon' }), b.page.listModels()])
  assert.equal(a.st.selected, '797f3d0293f288ad'); assert.equal(b.st.open, false)
  assert.equal(depth.max, 1, 'only one foreground window at a time'); assert.deepEqual(bad, [])
  assert.deepEqual([...new Set(log.map(([tab]) => tab))].sort(), ['cfg', 'models', 's1', 's2', 's3'])
  for (const tab of ['s1', 's2', 's3']) assert.deepEqual(log.filter(([x]) => x === tab).map(([, m]) => m).slice(0, 2), ['Page.bringToFront', 'Input.dispatchMouseEvent'])
})

test('gw15: stop() does not wait for the foreground lock another tab holds', async () => {
  const lock = createForegroundLock()
  let free; const held = lock(() => new Promise(r => { free = r })) // another tab sits in its window
  const clicks = []
  const pageB = createGeminiPage({ foreground: lock, cdp: { send: async (m, p) => { if (m === 'Runtime.evaluate' && p.expression.includes('.click()')) clicks.push(p.expression); return { result: { value: 0 } } } } })
  const dir = await mkdtemp(join(tmpdir(), 'gw15-'))
  let release; const replied = new Promise(r => { release = r })
  let waiting = false
  const page = { ...fakePage([]), awaitReply: () => { waiting = true; return replied.then(() => 'late') }, stop: async () => { await pageB.stop(); release() } }
  const driver = createDriver({ acquire: async () => page, store: createSessionStore(botId => join(dir, botId), () => localRun), hubFor: async () => ({ hub: createToolHub([]) }) })
  const run = driver.run({ botId: 'b', text: 'x' })
  await eventually(() => waiting)
  const done = await Promise.race([driver.stop('b').then(() => 'stopped'), new Promise(r => setTimeout(() => r('blocked'), 500))])
  assert.equal(done, 'stopped'); assert.equal(clicks.length, 1); assert.deepEqual(await run, { state: 'stopped' })
  free(); await held
})

test('gw15b: every way of starting a new thread carries summary(botId): first, /new, new_chat and Rollover (gw15b-new-thread)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw15b-'))
  const mkd = (page, extra = {}) => createDriver({ acquire: async () => page, store: createSessionStore(botId => join(dir, botId), () => localRun), hubFor: async () => ({ hub: createToolHub([]) }), summary: async botId => 'SUMMARY-' + botId, ...extra })
  const first = fakePage(['ok']); await mkd(first).run({ botId: 'a', text: 'hi' }); assert.match(first.sent[0].text, /SUMMARY-a/u)
  const slash = fakePage(['ok']); await mkd(slash).run({ botId: 'b', text: '/new again' }); assert.match(slash.sent[0].text, /SUMMARY-b/u)
  const tool = fakePage(['<mcp_call>{"tool":"new_chat","arguments":{}}</mcp_call>', 'ok']); await mkd(tool).run({ botId: 'c', text: 'hi' })
  assert.equal(tool.sent.filter(s => s.text.includes('SUMMARY-c')).length, 2, 'the first prompt and the one after new_chat')
  const roll = fakePage(['ok']); const d = mkd(roll, { maxChars: 5 })
  await createSessionStore(botId => join(dir, botId), () => localRun).save('d', { chatUrl: 'https://gemini.google.com/app/abc', chars: 99, turns: 1 })
  await d.run({ botId: 'd', text: 'hi' }); assert.match(roll.sent[0].text, /SUMMARY-d/u)
})

test('gw15b: reset stops the running turn, waits for it, and clears the saved chat so the next turn starts a fresh thread (gw15b-reset)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw15b-'))
  const store = createSessionStore(botId => join(dir, botId), () => localRun)
  await store.save('b', { chatUrl: 'https://gemini.google.com/app/abc', chars: 7, turns: 3 })
  let free; const replied = new Promise(r => { free = r })
  let waiting = false
  const page = { ...fakePage([]), awaitReply: () => { waiting = true; return replied.then(() => 'late') }, stop: async function () { this.stopped = true; free() } }
  const driver = createDriver({ acquire: async () => page, store, hubFor: async () => ({ hub: createToolHub([]) }), summary: async () => 'SUM' })
  const run = driver.run({ botId: 'b', text: 'x' })
  await eventually(() => waiting)
  await driver.reset('b')
  assert.equal(page.stopped, true); assert.deepEqual(await run, { state: 'stopped' })
  assert.deepEqual(await store.load('b'), { chatUrl: null, chars: 0, turns: 3, chatTurns: 0, rules: null })
  const next = fakePage(['ok']); await createDriver({ acquire: async () => next, store, hubFor: async () => ({ hub: createToolHub([]) }), summary: async () => 'SUM' }).run({ botId: 'b', text: 'again' })
  assert.match(next.sent[0].text, /SUM/u, 'the cleared seat opens a new thread with the summary')
  await driver.reset('idle'); assert.deepEqual(await store.load('idle'), { chatUrl: null, chars: 0, turns: 0, chatTurns: 0, rules: null }) // nothing running: it only clears
  const port = createGeminiWebSeatPort({ driver: { reset: async botId => botId + ' cleared', stop: async () => {} }, instructions: async () => '' })
  assert.equal(await port.reset('z'), 'z cleared')
})

test('frozen (default): no tool preamble, an <mcp_call> in a reply is returned as text, never executed, pasted back or looped, and the hub is never built', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const store = createSessionStore(() => dir, () => localRun)
  const called = []; let hubs = 0
  const page = fakePage(['<mcp_call>{"tool":"echo","arguments":{"x":"1"}}</mcp_call>', 'second'])
  const driver = createFrozenDriver({ connectorMention: '', acquire: async () => page, store, hubFor: async () => { hubs++; return { hub: createToolHub([{ names: () => ['echo'], call: async () => { called.push(1) } }]) } }, summary: async () => 'SUM' })
  assert.deepEqual(await driver.run({ botId: 'b', text: 'hi', launchContext: 'CTX' }), { state: 'done', text: '<mcp_call>{"tool":"echo","arguments":{"x":"1"}}</mcp_call>' })
  assert.equal(page.sent.length, 1, 'one send: no paste-back loop')
  assert.equal(page.sent[0].text, 'CTX\n\nSUM\n\nhi')
  assert.doesNotMatch(page.sent[0].text, /mcp_call|mcp_result|expand_tools|Tools:/u)
  assert.deepEqual(called, []); assert.equal(hubs, 0)
  // a bare tool block gets no REPAIR_HINT either; /new still starts a blank chat
  const bare = fakePage(['```json\n{"tool":"echo","arguments":{}}\n```'])
  const r = await createFrozenDriver({ connectorMention: '', acquire: async () => bare, store, hubFor: async () => { hubs++; return {} } }).run({ botId: 'b', text: '/new again' })
  assert.equal(r.state, 'done'); assert.equal(bare.sent.length, 1); assert.equal(bare.sent[0].text.includes('again'), true); assert.equal(hubs, 0)
})

test('connector mention: the answered message starts with @Bellteam Mcp (default), also the last part of a long one; the OK parts and an empty option carry none', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  const store = createSessionStore(() => dir, () => localRun)
  const page = fakePage(['a']); await createFrozenDriver({ acquire: async () => page, store }).run({ botId: 'b', text: 'hi' })
  assert.equal(page.sent.length, 1); assert.match(page.sent[0].text, /^@Bellteam Mcp \(seatId: b\) \s*hi$/u)
  const long = fakePage(['OK', 'done']); await createFrozenDriver({ acquire: async () => long, store: createSessionStore(() => dir + 'x', () => localRun) }).run({ botId: 'c', text: 'x'.repeat(MAX_PASTE_CHARS + 10) })
  assert.equal(long.sent.length, 2); assert.doesNotMatch(long.sent[0].text, /@Bellteam Mcp/u); assert.match(long.sent[1].text, /^@Bellteam Mcp \(seatId: c\) This is the last part, part 2 of 2/u)
  const off = fakePage(['a']); await createFrozenDriver({ acquire: async () => off, store: createSessionStore(() => dir + 'y', () => localRun), connectorMention: '' }).run({ botId: 'd', text: 'hi' })
  assert.match(off.sent[0].text, /^\s*hi$/u)
})

test('gw52: configure closes the model menu with the tab in front, so a hidden seat tab gets the Escape (gw52-menu-front)', async () => {
  const seq = []; const a = await pickerPage({ onCdp: (_t, m) => seq.push(m) }); await a.page.configure({ model: '4-neon' })
  const i = seq.indexOf('Input.dispatchKeyEvent'); assert.ok(i > 0); assert.equal(seq[i - 1], 'Page.bringToFront')
  assert.equal(a.st.open, false)
})
test('gw52: busy with no reply node yet keeps resetting the limit past replyTimeoutMs; the late answer is returned (gw52-busy-no-node)', async t => {
  const tick = fakeClock(t)
  const busy = { count: 0, text: '', busy: true, href: 'h' }
  const page = awaitPage([...Array(60).fill(busy), { count: 1, text: 'late answer', busy: false, href: 'h' }], { replyTimeoutMs: 40, pollMs: 2, onRead: () => tick(2) })
  await page.send('x'); assert.equal(await page.awaitReply(), 'late answer')
})

test('gw62: a stuck thread (reply timeout / thread still busy) is abandoned: Stop is pressed, the saved chat is dropped, and the next turn starts a blank chat with the preamble (gw62-stuck-thread-exit)', async () => {
  for (const message of ['reply timeout {"count":1,"busy":true}', 'thread still busy after 600000ms, nothing sent']) {
    const dir = await mkdtemp(join(tmpdir(), 'gw-'))
    const store = createSessionStore(() => dir, () => localRun)
    await store.save('b', { chatUrl: 'https://gemini.google.com/app/stuck', chars: 9, turns: 4 })
    const page = { ...fakePage([]), awaitReply: async () => { throw Object.assign(new Error(message), { code: 'GEMINI_WEB_REPLY_TIMEOUT' }) } }
    const driver = createDriver({ acquire: async () => page, store, hubFor: async () => ({ hub: createToolHub([]) }) })
    await assert.rejects(driver.run({ botId: 'b', text: 'x' }), /reply timeout|thread still busy/u)
    assert.equal(page.stopped, true, 'Stop is pressed on the stuck thread')
    assert.equal((await store.load('b')).chatUrl, null, 'the stuck chat is not reopened')
    const next = fakePage(['ok'])
    await createDriver({ acquire: async () => next, store, hubFor: async () => ({ hub: createToolHub([]) }) }).run({ botId: 'b', text: 'again', launchContext: 'CTX' })
    assert.match(next.sent[0].text, /CTX/u, 'a blank chat carries the start context')
  }
  // other selector failures keep the saved chat
  const dir = await mkdtemp(join(tmpdir(), 'gw-')); const store = createSessionStore(() => dir, () => localRun)
  await store.save('c', { chatUrl: 'https://gemini.google.com/app/keep', chars: 1, turns: 1 })
  const page = { ...fakePage([]), awaitReply: async () => { throw Object.assign(new Error('GEMINI_WEB_SELECTOR_BROKEN: send not submitted'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }) } }
  await assert.rejects(createDriver({ acquire: async () => page, store, hubFor: async () => ({ hub: createToolHub([]) }) }).run({ botId: 'c', text: 'x' }), /not submitted/u)
  assert.equal((await store.load('c')).chatUrl, 'https://gemini.google.com/app/keep')
})

test('gw64: signed out, listModels signs the models tab in within one budget and returns the models on the first call; a call during a running login never touches the tab; the Owner pane opens only when the login failed or is off (gw64-models-background-login)', async () => {
  let clock = 0, signedOut = true, listCalls = 0; const logins = []
  const mk = (ensure, extra = {}) => createGeminiWebSeatPort({ driver: { run: async () => ({ state: 'done', text: 'T' }), stop: async () => {}, listModels: async ({ deadlineMs } = {}) => { listCalls++; assert.ok(deadlineMs > 0 && deadlineMs <= 30_000, 'the one budget is passed down'); return signedOut ? { state: 'awaiting_login' } : { state: 'done', models: [{ id: 'carbon', label: 'Carbon', efforts: [] }] } } },
    instructions: async () => '', now: () => clock, requestLogin: async arg => { logins.push(arg.botId) }, ...(ensure ? { ensureGoogleLogin: ensure } : {}), ...extra })
  // the login works inside the budget: the FIRST call returns the models, no Owner pane
  const ok = mk(async () => { await new Promise(r => setTimeout(r, 5)); signedOut = false; return { ok: true } })
  assert.deepEqual(await ok.listModels(), { models: [{ id: 'carbon', label: 'Carbon', efforts: [] }] }); assert.deepEqual(logins, [])
  // a login that outlasts the budget: the call answers AUTH_REQUIRED at the budget; a second call during it waits, never lists (never navigates the tab), then lists once it worked
  signedOut = true; listCalls = 0; let release, started = 0
  const gate = new Promise(r => { release = r })
  const slow = mk(async () => { started++; await gate; signedOut = false; return { ok: true } }, { listBudgetMs: 40 })
  await assert.rejects(slow.listModels(), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  await assert.rejects(slow.listModels(), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.equal(started, 1, 'one login at a time'); assert.equal(listCalls, 1, 'the second call did not read the tab while the login ran'); assert.deepEqual(logins, [])
  release(); await new Promise(r => setTimeout(r, 5))
  assert.deepEqual((await slow.listModels()).models.map(m => m.id), ['carbon'])
  // a failed login opens the Owner pane, and is not repeated inside the cooldown
  signedOut = true; let tries = 0
  const f = mk(async () => { tries++; return { ok: false, reason: 'captcha_or_human_required' } })
  const warn = console.warn; console.warn = () => {}
  try {
    await assert.rejects(f.listModels(), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.equal(tries, 1); assert.deepEqual(logins, ['gemini-web-models'])
    await assert.rejects(f.listModels(), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.equal(tries, 1, 'inside the cooldown'); clock += 60_001
    await assert.rejects(f.listModels(), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
    assert.equal(tries, 2, 'the cooldown passed')
  } finally { console.warn = warn }
  // no ensureGoogleLogin: the Owner pane opens at once (old path)
  logins.length = 0
  await assert.rejects(mk(null).listModels(), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.deepEqual(logins, ['gemini-web-models'])
})

test('GF-02: a fork runs in its own tab, never reads or writes SessionStore, keys count/cue/stop by sessionName and closes the tab (gw-fork-run)', async () => {
  const forkPage = fakePage(['fork answer']), saves = [], loads = [], counted = []
  let closed = 0, acquired = null
  const store = { load: async id => { loads.push(id); return { chatUrl: null, chars: 0, turns: 0 } }, save: async id => { saves.push(id) } }
  const driver = createFrozenDriver({ store, hubFor: async () => ({}), connectorMention: '@Bellteam Mcp', callCount: id => { counted.push(id); return 0 }, acquire: async () => { throw new Error('the main tab must not be acquired') },
    acquireFork: async args => { acquired = args; return { page: forkPage, close: async () => { closed++ } } } })
  const r = await driver.run({ botId: 'bot-p', sessionName: 'fork-1', mode: 'fork', text: 'q', launchContext: 'CTX bot-p' })
  assert.deepEqual(r, { state: 'done', text: 'fork answer' })
  assert.deepEqual(acquired, { botId: 'bot-p', forkId: 'fork-1' })
  assert.deepEqual([loads, saves], [[], []])
  assert.deepEqual([...new Set(counted)], ['fork-1'])
  assert.match(forkPage.sent[0].text, /^@Bellteam Mcp \(seatId: fork-1\) This is a read-only side session/u)
  assert.match(forkPage.sent[0].text, /CTX bot-p/u)
  assert.equal(closed, 1)
})

test('GF-02: stopping a fork stops only that fork; the parent turn keeps running (gw-fork-stop)', async () => {
  const slow = name => { let release; const gate = new Promise(resolve => { release = resolve }); return { ...fakePage(['x']), awaitReply: async () => { await gate; return name }, stop: async function () { this.stopped = true; release() } } }
  const parent = slow('p'), forkPage = slow('f')
  const store = { load: async () => ({ chatUrl: null, chars: 0, turns: 0 }), save: async () => {} }
  const driver = createFrozenDriver({ store, hubFor: async () => ({}), connectorMention: '', acquire: async () => parent, acquireFork: async () => ({ page: forkPage }) })
  const p1 = driver.run({ botId: 'b', text: 'a' }), p2 = driver.run({ botId: 'b', sessionName: 'f1', mode: 'fork', text: 'a' })
  await new Promise(resolve => setTimeout(resolve, 20))
  await driver.stop('f1')
  assert.deepEqual(await p2, { state: 'stopped' }); assert.equal(parent.stopped, false)
  await driver.stop('b'); assert.deepEqual(await p1, { state: 'stopped' })
})

test('GF-02: a fork that finds the login page throws GEMINI_WEB_AUTH_REQUIRED and never touches the main tab login state (gw-fork-login)', async () => {
  const touched = []
  const driver = { run: async () => ({ state: 'awaiting_login' }), stop: async () => {} }
  const port = createGeminiWebSeatPort({ driver, instructions: async () => '', ensureGoogleLogin: async () => { touched.push('ensure'); return { ok: true } }, requestLogin: async () => { touched.push('request') }, waitLogin: async () => { touched.push('wait') } })
  await assert.rejects(port.run({ botId: 'b', sessionName: 'f1', mode: 'fork', text: 'q' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.deepEqual(touched, []); assert.deepEqual(port.ready('b'), { state: 'ready', notice: null })
  await assert.rejects(port.run({ botId: 'b', mode: 'fork', text: 'q' }), { code: 'GEMINI_WEB_FORK_NAME_REQUIRED' })
})

test('GF-02: the port aborts a fork by sessionName, not botId (gw-fork-stop-key)', async () => {
  const stops = [], ac = new AbortController()
  const driver = { run: async () => { ac.abort(); return { state: 'done', text: 't' } }, stop: async key => { stops.push(key) } }
  const port = createGeminiWebSeatPort({ driver, instructions: async () => '' })
  await port.run({ botId: 'b', sessionName: 'f1', mode: 'fork', text: 'q', signal: ac.signal })
  assert.deepEqual(stops, ['f1'])
})

test('an abort whose driver.stop rejects (CDP gone) is not an uncaught exception (gw-stop-reject)', async () => {
  const ac = new AbortController()
  const driver = { run: async () => { ac.abort(); await new Promise(resolve => setTimeout(resolve, 10)); return { state: 'stopped' } }, stop: async () => { throw new Error('BROWSER_CDP_CLOSED') } }
  const port = createGeminiWebSeatPort({ driver, instructions: async () => '' })
  await assert.rejects(port.run({ botId: 'b', sessionName: 'f1', mode: 'fork', text: 'q', signal: ac.signal }), { code: 'ABORT_ERR' })
})

test('a stop outside driver.run is not lost: context read and auto-login, main and fork (gw-stop-early)', async () => {
  for (const [mode, at] of [['main', 'context'], ['fork', 'context'], ['main', 'returned'], ['main', 'login-ok'], ['main', 'login-failed']]) {
    const ac = new AbortController(), calls = []
    const driver = { run: async () => { calls.push('run'); if (at === 'returned') ac.abort(); return { state: 'awaiting_login' } }, stop: async () => {} }
    const port = createGeminiWebSeatPort({ driver, instructions: async () => { if (at === 'context') ac.abort(); return '' }, requestLogin: async () => { calls.push('pane') },
      ensureGoogleLogin: async () => { calls.push('login'); ac.abort(); return { ok: at === 'login-ok' } } })
    await assert.rejects(port.run({ botId: 'b', sessionName: 's', mode, text: 'q', signal: ac.signal }), { code: 'ABORT_ERR' })
    assert.deepEqual(calls, { context: [], returned: ['run'], 'login-ok': ['run', 'login'], 'login-failed': ['run', 'login'] }[at], mode + ' ' + at)
  }
})

test('gw70-ja-model-names: localized Japanese Task model names map to the English ids; unknown names stay as shown', () => {
  assert.deepEqual(['説明文\nヘリウム', '説明文\n4 カーボン', '説明文\nネオン\n新機能', 'コード向け\n4 | ハイドロジェン'].map(text => modelOf({ text }).id), ['helium', '4-carbon', 'neon', '4-hydrogen'])
  assert.equal(modelOf({ text: '説明文\nXenon' }).id, 'xenon')
})

test('gw70-ja-model-names: the live ja picker items (2026-12-20 17:01 JST) read as helium (selected) and, with the quota used up, neon / carbon by their description', () => {
  const live = ['check_small\n日々の暮らしをサポート\nNew\nヘリウム', '詳細な分析\n上限は 12月20日 8:31にリセットされます', 'コードと複雑な作業\n上限は 12月20日 8:31にリセットされます']
  assert.deepEqual(live.map(text => modelOf({ text }).id), ['helium', 'neon', 'carbon'])
  assert.equal(modelOf({ text: '未知の説明\n上限は 12月20日 8:31にリセットされます' }).label, '未知の説明') // not guessed: it is no model, so the picker list drops it
})

test('gw71-multi-image-paste: every pasted image has its own name, the base64 is decoded into a pre-sized array, and the Send poll grows with the image count', async () => {
  const exprs = []
  const cdp = { send: async (m, p) => { if (m === 'Runtime.evaluate') exprs.push(p.expression); return { result: { value: p?.expression?.includes('__btBefore?.has') ? 'send' : {} } } } }
  const page = createGeminiPage({ cdp, pollMs: 1, replyTimeoutMs: 1, settleMs: 1 })
  const ten = Array.from({ length: 10 }, () => ({ data: 'QUJD', mime: 'image/png' }))
  const looks = () => exprs.filter(e => e.includes('__btBefore?.has')).length
  await page.send('t', ten).catch(() => {}); assert.equal(looks(), 300)
  await page.send('t', [ten[0]]).catch(() => {}); assert.equal(looks(), 350)
  const paste = exprs.filter(e => e.includes('ClipboardEvent'))
  assert.match(paste[0], /"name":"image-10\.png"/u)
  assert.match(paste[0], /new Uint8Array\(raw\.length\)/u); assert.doesNotMatch(paste[0], /Uint8Array\.from\(atob/u)
})

test('gw72-consent-box: a card that is still animating (width > 0, height 0) is not pressed and spends no click credit; once it has a box it is pressed once and the reply is read', async () => {
  const warn = console.warn; console.warn = () => {}
  try {
    const { state, page } = consentPage(['許可しない', '今回のみ許可', '常に許可'], { onAlways: s => { s.cards = []; s.reply = true } })
    state.flatUntil = Date.now() + 60
    assert.equal(await page.awaitReply(), 'the real reply')
    assert.equal(state.pressed.length, 1); assert.equal(page.consentPresses(), 1)
  } finally { console.warn = warn }
})

const memSeat = async ({ handoff = { sessionId: 'cli-1', context: 'CLI WORK', at: 'T1' }, ingest = () => ({ code: 0, stdout: '{"status":"ready"}' }), session = null } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'gw75-'))
  const store = createSessionStore(() => dir, () => localRun)
  if (session) await store.save('b', session)
  const ingested = [], warnings = []
  const run = async (args, { input, acceptNonzero }) => {
    assert.equal(acceptNonzero, true)
    if (args[0] === 'turn-ingest') { ingested.push(JSON.parse(input)); return ingest() }
    if (!handoff) throw Object.assign(new Error('timeout'), { code: 'ABORT_ERR' })
    return { code: 0, stdout: JSON.stringify({ schema: 'throughline.handoff_context.v1', status: 'ready', sessionId: handoff.sessionId, context: handoff.context, sessions: [{ lastTurnAt: handoff.at }] }) }
  }
  const memory = createMemory({ run, projectRoot: () => '/p', warn: (...a) => warnings.push(a.join(' ')) })
  const turn = async (text, reply = 'answer') => {
    const page = fakePage([reply])
    await createFrozenDriver({ acquire: async () => page, store, hubFor: async () => ({}), memory, summary: async () => 'ROWS' }).run({ botId: 'b', text })
    return page.sent[0].text
  }
  return { store, ingested, warnings, turn }
}
const saved = { chatUrl: 'https://gemini.google.com/app/abc', chars: 1, turns: 1, ingested: 'abc' }

test('gw75-handoff-new: a new chat carries the Throughline context instead of the BellTeam rows', async () => {
  const seat = await memSeat()
  const sent = await seat.turn('hi')
  assert.match(sent, /CLI WORK/u); assert.doesNotMatch(sent, /ROWS/u)
})
test('gw75-ingest: the finished turn is recorded with the raw request only and a growing turn number', async () => {
  const seat = await memSeat()
  await seat.turn('hi'); await seat.turn('/new')
  assert.deepEqual(seat.ingested.map(b => [b.projectPath, b.threadId, b.turns[0].turnNumber, b.turns[0].user, b.turns[0].assistant]), [['/p', 'abc', 1, 'hi', 'answer'], ['/p', 'abc', 2, '/new', 'answer']])
  assert.deepEqual((await seat.store.load('b')).outbox, [])
})
test('gw75-handoff-return: another session worked since, so its memory goes into the saved chat once, even if that turn is not recorded', async () => {
  const seat = await memSeat({ session: saved, ingest: () => ({ code: 1, stderr: 'unknown command' }) })
  assert.match(await seat.turn('back'), /CLI WORK\n\nback/u)
  await seat.store.save('b', { ...(await seat.store.load('b')), outbox: [] })
  assert.doesNotMatch(await seat.turn('again'), /CLI WORK/u)
  const own = await memSeat({ session: saved, handoff: { sessionId: 'gemini-web:abc', context: 'OWN', at: 'T' } })
  assert.doesNotMatch(await own.turn('next'), /OWN/u)
})
test('gw75-handoff-fallback: an unreadable Throughline never fails the turn; a new chat gets the BellTeam rows', async () => {
  const seat = await memSeat({ handoff: null })
  assert.match(await seat.turn('hi'), /ROWS/u)
  assert.doesNotMatch(await seat.turn('more'), /ROWS/u)
})
test('gw75-ingest-keep: a transient failure keeps the turns in order and resends them at the next turn', async () => {
  let up = false
  const seat = await memSeat({ ingest: () => (up ? { code: 0, stdout: '{"status":"ready"}' } : { code: 1, stderr: 'error: unknown command turn-ingest' }) })
  await seat.turn('one'); await seat.turn('two')
  assert.deepEqual((await seat.store.load('b')).outbox.map(t => t.user), ['one', 'two'])
  up = true; seat.ingested.length = 0
  await seat.turn('three')
  assert.deepEqual(seat.ingested.map(b => b.turns[0].user), ['one', 'two', 'three'])
})
test('gw75-ingest-drop: a turn Throughline can never take is dropped with a warning', async () => {
  const seat = await memSeat({ ingest: () => ({ code: 1, stderr: '{"schema":"throughline.turn_ingest.v1","status":"error","code":"E_TURN_CONFLICT","turnNumber":1}' }) })
  await seat.turn('hi')
  assert.deepEqual((await seat.store.load('b')).outbox, [])
  assert.ok(seat.warnings.some(w => w.includes('dropped')))
})

test('gw76: a chat that reached 20 rounds is left at the head of the next delivery, never between its rounds (gw76-turn-rollover)', async () => {
  const URL0 = 'https://gemini.google.com/app/abc'
  const dir = await mkdtemp(join(tmpdir(), 'gw76-'))
  const store = createSessionStore(botId => join(dir, botId), () => localRun)
  const go = async (botId, replies, { extra = {}, text = 'hi', used = null } = {}) => {
    const page = fakePage(replies), opened = []
    page.open = async url => { opened.push(url); return url ?? URL0 }
    let calls = 0
    const awaitReply = page.awaitReply
    if (used) page.awaitReply = async () => { calls += used.shift() ?? 0; return awaitReply() }
    const driver = createFrozenDriver({ acquire: async () => page, store, hubFor: async () => ({}), summary: async () => 'SUM', ...(used && { callCount: () => calls }), ...extra })
    await driver.run({ botId, text })
    return { opened, sent: page.sent.map(s => s.text), state: await store.load(botId) }
  }
  // a file written before chatTurns existed counts from 0
  await store.save('a', { chatUrl: URL0, chars: 0, turns: 40 })
  const first = await go('a', ['ok'])
  assert.deepEqual([first.opened, first.state.chatTurns, first.state.turns], [[URL0], 1, 41])
  await store.save('a', { ...first.state, chatTurns: 19 })
  const twentieth = await go('a', ['ok'])
  assert.deepEqual([twentieth.opened, twentieth.state.chatTurns], [[URL0], 20])
  const next = await go('a', ['ok'])
  assert.deepEqual([next.opened, next.state.chatTurns, next.state.turns], [[null], 1, 43])
  assert.equal(next.sent[0].match(/SUM/gu).length, 1)
  // cap-continuation rounds of one delivery pass 20 without a switch
  await store.save('b', { chatUrl: URL0, chars: 0, turns: 19, chatTurns: 19 })
  const capped = await go('b', ['one', 'two'], { used: [10, 0] })
  assert.deepEqual([capped.opened, capped.sent.length, capped.state.chatTurns], [[URL0], 2, 21])
  // a delivery that fails after the switch leaves the saved state; the next one switches once
  await store.save('c', { chatUrl: URL0, chars: 0, turns: 20, chatTurns: 20 })
  await assert.rejects(go('c', [], { extra: { acquire: async () => ({ ...fakePage([]), send: async () => { throw new Error('boom') } }) } }), /boom/u)
  assert.equal((await store.load('c')).chatTurns, 20)
  const retried = await go('c', ['ok'])
  assert.deepEqual([retried.opened, retried.state.chatTurns], [[null], 1])
  // the other ways into a blank chat restart the count too
  await store.save('d', { chatUrl: URL0, chars: 0, turns: 5, chatTurns: 5 })
  assert.equal((await go('d', ['ok'], { text: '/new x' })).state.chatTurns, 1)
  await store.save('e', { chatUrl: URL0, chars: 99, turns: 5, chatTurns: 5 })
  assert.equal((await go('e', ['ok'], { extra: { maxChars: 5 } })).state.chatTurns, 1)
})

// Steer rows (gemini-web README "返信の途中の差し込み").
const tick = () => new Promise(r => setImmediate(r))
// A page whose first reply waits until the test releases it; interrupting = the page saw flowing text and pressed Stop.
const steerPage = (replies, { flowing = true, onSend } = {}) => {
  const page = fakePage(replies), events = []
  let release
  const gate = new Promise(r => { release = r })
  let waiting
  const started = new Promise(r => { waiting = r })
  const send = page.send
  page.send = async (text, images, onReady, opts) => { await onSend?.(text, onReady); await send(text, images, onReady); page.sent.at(-1).opts = opts }
  const next = page.awaitReply
  let first = true
  page.awaitReply = async steer => {
    if (first) { first = false; waiting(); await gate; if (flowing && steer.interrupt()) { events.push('stop'); steer.onInterrupt() } }
    return next()
  }
  return { page, events, release, started }
}
const steerDriver = async page => {
  const dir = await mkdtemp(join(tmpdir(), 'gw-'))
  return createFrozenDriver({ acquire: async () => page, store: createSessionStore(() => dir, () => localRun), connectorMention: '', log: () => {} })
}

test('a steer while text flows stops the reply, is sent into the same chat and both answers are delivered (gw80-steer-interrupt) (gw80-steer-sent)', async () => {
  const s = steerPage(['half', 'second'])
  const driver = await steerDriver(s.page)
  const turn = driver.run({ botId: 'b', text: 'first' })
  await s.started
  const readied = []
  const a = driver.steer('b', { text: 'more', images: [{ data: 'A', mime: 'image/png' }], onReady: () => readied.push('a') })
  const b = driver.steer('b', { text: 'and more', images: [{ data: 'B', mime: 'image/png' }] })
  s.release()
  assert.deepEqual(await a, { delivery: 'steered' }); assert.deepEqual(await b, { delivery: 'steered' })
  assert.deepEqual(await turn, { state: 'done', text: 'half\n\nsecond' })
  assert.deepEqual([s.events, readied, s.page.sent.length], [['stop'], ['a'], 2])
  assert.equal(s.page.sent[1].text, STEER_NOTE + '\n\nmore\n\nand more')
  assert.deepEqual(s.page.sent[1].images.map(i => i.data), ['A', 'B'])
  assert.deepEqual(s.page.sent[1].opts, { afterStop: true })
})

test('a steer whose reply ends by itself becomes the next round without the stop note (gw80-steer-natural-end)', async () => {
  const s = steerPage(['one', 'two'], { flowing: false })
  const driver = await steerDriver(s.page)
  const turn = driver.run({ botId: 'b', text: 'first' })
  await s.started
  const a = driver.steer('b', { text: 'more' })
  s.release()
  await a
  assert.equal((await turn).text, 'one\n\ntwo')
  assert.deepEqual([s.events, s.page.sent[1].text], [[], 'more'])
})

test('a turn that is stopped, has ended or cannot take the text refuses with GEMINI_WEB_NOT_STEERABLE, nothing typed (gw80-steer-unsent)', async () => {
  const s = steerPage(['x'])
  const driver = await steerDriver(s.page)
  const refused = { code: 'GEMINI_WEB_NOT_STEERABLE' }
  await assert.rejects(driver.steer('b', { text: 'early' }), refused)
  const turn = driver.run({ botId: 'b', text: 'first' })
  await s.started
  await assert.rejects(driver.steer('b', { text: '/new other' }), refused)
  const a = assert.rejects(driver.steer('b', { text: 'more' }), refused)
  await driver.stop('b'); s.release()
  assert.deepEqual(await turn, { state: 'stopped' })
  await a
  assert.equal(s.page.sent.length, 1)
  await assert.rejects(driver.steer('b', { text: 'late' }), refused)
})

test('a send failure after onReady rejects the steer with the turn error (gw80-steer-send-fail)', async () => {
  const boom = Object.assign(new Error('boom'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' })
  const s = steerPage(['one'], { onSend: (text, onReady) => { if (text.endsWith('more')) { onReady(); throw boom } } })
  const driver = await steerDriver(s.page)
  const turn = driver.run({ botId: 'b', text: 'first' })
  await s.started
  const a = assert.rejects(driver.steer('b', { text: 'more' }), boom)
  s.release()
  await a
  assert.deepEqual(await turn, { state: 'done', text: 'one' }, 'the answered turn stays successful: only the steered message fails')
})

test('a steer that fails before anything is typed stays queued and the answered turn is delivered', async () => {
  const s = steerPage(['one'], { onSend: text => { if (text.endsWith('more')) throw Object.assign(new Error('x'), { code: 'GEMINI_WEB_SELECTOR_BROKEN' }) } })
  const driver = await steerDriver(s.page)
  const turn = driver.run({ botId: 'b', text: 'first' })
  await s.started
  const a = assert.rejects(driver.steer('b', { text: 'more' }), { code: 'GEMINI_WEB_NOT_STEERABLE' })
  s.release()
  await a
  assert.deepEqual(await turn, { state: 'done', text: 'one' })
})

test('steered messages never put more than 10 pictures into one send: the rest goes in the next round', async () => {
  const s = steerPage(['one', 'two', 'three', 'four'], { flowing: false })
  const driver = await steerDriver(s.page)
  const turn = driver.run({ botId: 'b', text: 'first' })
  await s.started
  const pictures = n => Array.from({ length: n }, () => ({ data: 'A', mime: 'image/png' }))
  const sent = [10, 10, 4].map((n, i) => driver.steer('b', { text: 'batch ' + i, images: pictures(n) }))
  s.release()
  await Promise.all(sent)
  assert.equal((await turn).state, 'done')
  assert.deepEqual(s.page.sent.slice(1).map(m => m.images.length), [10, 10, 4])
})

// The real awaitReply over a scripted page state: what decides the Stop press.
const scripted = states => {
  let clicks = 0
  const cdp = { send: async (m, p) => {
    if (p?.expression?.endsWith('?.click()')) { clicks++; return { result: {} } }
    return { result: { value: states.length > 1 ? states.shift() : states[0] } }
  } }
  return { page: createGeminiPage({ cdp, pollMs: 1, settleMs: 5 }), clicks: () => clicks }
}
const state = extra => ({ count: 1, text: 'abc', busy: true, ghost: false, thoughts: 0, consent: '', login: false, href: '', ...extra })

test('awaitReply presses Stop for a waiting steer only while reply text flows (gw80-steer-defer)', async () => {
  const quiet = scripted([state({ count: 0, text: '' }), state({ text: '' }), state({ busy: false, text: 'done' })])
  let cut = 0
  assert.equal(await quiet.page.awaitReply({ interrupt: () => true, onInterrupt: () => cut++ }), 'done')
  assert.deepEqual([quiet.clicks(), cut], [0, 0])
  const flowing = scripted([state(), state({ busy: false, text: 'abcd' })])
  assert.equal(await flowing.page.awaitReply({ interrupt: () => true, onInterrupt: () => cut++ }), 'abcd')
  assert.deepEqual([flowing.clicks(), cut], [1, 1])
})

test('a Stop left by our own interrupt is pressed again before the paste although the cut reply has no thumb_up (gw80-steer-ghost)', async () => {
  const warn = console.warn; console.warn = () => {}
  try {
    const cut = () => { const c = consentPage(['許可しない', '今回のみ許可', '常に許可'], { settleMs: 20, replyTimeoutMs: 200 }); Object.assign(c.state, { cards: [], ghostNode: true, noThumb: true, stopAt: () => true }); return c }
    const after = cut()
    await after.page.send('hello', [], undefined, { afterStop: true }).catch(err => assert.notEqual(err.code, 'GEMINI_WEB_REPLY_TIMEOUT'))
    assert.deepEqual([after.state.clicks, after.state.pasted], [1, 1])
    const usual = cut() // without that flag a silent generation is never stopped
    await assert.rejects(usual.page.send('hello'), { code: 'GEMINI_WEB_REPLY_TIMEOUT' })
    assert.equal(usual.state.clicks ?? 0, 0)
  } finally { console.warn = warn }
})

test('the notice Gemini puts in a reply we stopped is not part of the reply (gw80-steer-interrupt)', async () => {
  for (const [shown, kept] of [['stop_circle\n停止しました', ''], ['half\n\nstop_circle\n停止しました', 'half'], ['stop_circle\n\n停止しました\n\nhalf', 'half'], ['half\nYou stopped this response', 'half']]) {
    const cut = scripted([state(), state({ busy: false, text: shown })])
    assert.equal(await cut.page.awaitReply({ interrupt: () => true, onInterrupt: () => {} }), kept)
  }
})

// seat-clones SC2b: clone mode. A real clone store under a temp work/.clones/<12hex>, fake pages.
const cloneRig = async ({ reply = () => 'ok', login = () => false, instructions = async () => 'CTX', ensureGoogleLogin = null, stopBoundMs, gate = null } = {}) => {
  const cwd = join(await mkdtemp(join(tmpdir(), 'gw-')), 'work', '.clones', '0123456789ab')
  const cloneStoreFor = () => createCloneStore(cwd, localRun)
  const log = { sent: [], closed: 0, tabs: 0, events: [], atReply: null }
  const newPage = () => ({ open: async url => url ?? 'https://gemini.google.com/app', url: () => 'https://gemini.google.com/app/c1', loginRequired: async () => login(), stop: async () => {},
    send: async (text, images, onReady) => { onReady?.(); log.sent.push(text) },
    awaitReply: async opts => { opts?.onUrl?.('https://gemini.google.com/app/c1'); for (let i = 0; i < 500 && !(log.atReply = await cloneStoreFor().load())?.chatUrl; i++) await new Promise(r => setTimeout(r, 10)); await gate; return reply() } })
  const driver = createFrozenDriver({ cloneStoreFor, acquire: async () => newPage(), acquireFork: async () => { log.tabs++; return { page: newPage(), close: async () => { log.closed++ } } }, store: { load: async () => assert.fail('a clone never reads the member session'), save: async () => assert.fail('nor writes it') }, hubFor: async () => ({}), memory: { read: async () => assert.fail('no Throughline'), queue: () => assert.fail('no Throughline') }, summary: async () => assert.fail('no member summary') })
  const port = createGeminiWebSeatPort({ driver, instructions, cloneStoreFor, ensureGoogleLogin, openMainTab: async () => log.events.push('openMain'), requestLogin: async () => log.events.push('ownerLogin'), ...(stopBoundMs ? { stopBoundMs } : {}) })
  const run = (extra = {}) => port.run({ mode: 'clone', botId: 'b', sessionName: 'b-clone-0123456789ab', cwd, text: 'do the task', emit: e => log.events.push(e.kind), ...extra })
  const stop = () => port.stop({ sessionName: 'b-clone-0123456789ab', botId: 'b', cwd })
  return { cwd, log, driver, port, run, stop, record: () => cloneStoreFor().load(), store: cloneStoreFor() }
}

test('a clone launch saves its record and chat URL before the reply, speaks as its sessionName and closes its tab; the next delivery resumes the chat (gw-clone-run)', async () => {
  const c = await cloneRig()
  assert.deepEqual(await c.run({ addendumPrompt: 'ADD' }), { text: 'ok' })
  assert.match(c.log.sent[0], /\(seatId: b-clone-0123456789ab\) You are a clone seat[\s\S]*CTX[\s\S]*ADD[\s\S]*do the task/u)
  assert.equal(c.log.atReply.chatUrl, 'https://gemini.google.com/app/c1', 'saved while the reply was still being written')
  await c.run({ text: 'nudge' })
  assert.doesNotMatch(c.log.sent[1], /CTX/u); assert.equal(c.log.closed, 2); assert.equal((await c.record()).turns, 2)
})
test('a blank chat of a clone gets the start context, addendum, task and newest exchanges (gw-clone-memory)', async () => {
  const c = await cloneRig({ reply: () => 'did step one' })
  await c.run({ addendumPrompt: 'ADD' })
  await c.store.save({ ...(await c.record()), chatTurns: 20 })
  await c.run({ text: 'nudge' })
  assert.match(c.log.sent[1], /CTX[\s\S]*ADD[\s\S]*Your task:\ndo the task[\s\S]*did step one[\s\S]*nudge/u)
})
test('a chat started on other rules is left at the head of the next delivery, and kept on the same ones (gw-turn-rules)', async () => {
  let text = 'RULES-1', rulesRevision = '1'.repeat(16)
  const c = await cloneRig({ instructions: geminiLaunchText({ launchContext: async () => ({ text, rulesRevision }) }) })
  await c.run({ addendumPrompt: 'ADD' })
  assert.equal(c.log.atReply.rules, rulesRevision, 'the mid-turn save carries the revision')
  await c.run({ text: 'same' })
  assert.doesNotMatch(c.log.sent[1], /RULES/u)
  text = 'RULES-2'; rulesRevision = '2'.repeat(16)
  await c.run({ text: 'changed' })
  assert.match(c.log.sent[2], /RULES-2[\s\S]*ADD[\s\S]*changed/u)
  assert.equal((await c.record()).rules, rulesRevision)
  const { rules, ...old } = await c.record() // a record from before the field: moved once
  await c.store.save(old)
  await c.run({ text: 'old record' }); await c.run({ text: 'after' })
  assert.match(c.log.sent[3], /RULES-2/u); assert.doesNotMatch(c.log.sent[4], /RULES/u)
})

test('no record and no addendum, or an unreadable record, starts nothing (gw-clone-gone)', async () => {
  const c = await cloneRig()
  await assert.rejects(c.run(), { code: 'GEMINI_WEB_CLONE_GONE', status: 409, effect: 'not_started' })
  await mkdir(join(c.cwd, '.gemini-web', 'session.json'), { recursive: true })
  await assert.rejects(c.run({ addendumPrompt: 'ADD' }), { code: 'GEMINI_WEB_CLONE_RECORD_UNREADABLE', effect: 'not_started' })
  assert.equal(c.log.tabs, 0)
  await assert.rejects(c.port.stop({ sessionName: 's', botId: 'b', cwd: '/srv/bellteam/bots/b' }), { code: 'GEMINI_WEB_CLONE_CWD_INVALID' })
})
test('a second run of a running clone is refused; stop ends it and deletes the record, a signal keeps it (gw-clone-busy, gw-clone-stop)', async () => {
  let release; const gate = new Promise(r => { release = r })
  const c = await cloneRig({ gate })
  const first = c.run({ addendumPrompt: 'ADD' })
  await assert.rejects(c.run(), { code: 'GEMINI_WEB_CLONE_BUSY', status: 409, effect: 'not_started' })
  await new Promise(r => setTimeout(r, 60))
  const stopping = c.stop(); release()
  await assert.rejects(first, { code: 'ABORT_ERR' }); await stopping
  assert.equal(await c.record(), null); await c.stop() // idempotent
  const d = await cloneRig(), ac = new AbortController(); ac.abort()
  await d.run({ addendumPrompt: 'ADD' })
  await assert.rejects(d.run({ signal: ac.signal }), { code: 'ABORT_ERR' }); assert.ok(await d.record())
})
test('a stop during the start-context read sends nothing and leaves no record (gw-clone-stop-early)', async () => {
  let release; const held = new Promise(r => { release = r })
  const c = await cloneRig({ instructions: () => held })
  const run = c.run({ addendumPrompt: 'ADD' }), stopping = c.stop(); release('CTX')
  await assert.rejects(run, { code: 'ABORT_ERR' }); await stopping
  assert.equal(c.log.sent.length, 0); assert.equal(await c.record(), null)
})
test('a turn that does not end within the bound rejects the stop and keeps the record (gw-clone-stop-timeout)', async () => {
  let release; const gate = new Promise(r => { release = r })
  const c = await cloneRig({ gate, stopBoundMs: 20 })
  const run = c.run({ addendumPrompt: 'ADD' }).catch(() => {})
  while (!c.log.atReply?.chatUrl) await new Promise(r => setTimeout(r, 10)) // the turn must be held at the gate before the stop
  await assert.rejects(c.stop(), { code: 'GEMINI_WEB_CLONE_STOP_TIMEOUT' }); assert.ok(await c.record())
  await assert.rejects(c.run(), { code: 'GEMINI_WEB_CLONE_BUSY' })
  const [one, two] = [c.stop(), c.stop()] // overlapping stops: neither reports success while the turn still runs
  await assert.rejects(one, { code: 'GEMINI_WEB_CLONE_STOP_TIMEOUT' }); await assert.rejects(two, { code: 'GEMINI_WEB_CLONE_STOP_TIMEOUT' }); assert.ok(await c.record())
  release(); await run; await c.stop(); assert.equal(await c.record(), null)
})
test('a signed-out clone logs in on the main tab, and leaves it alone while the main turn runs (gw-clone-login)', async () => {
  let out = true
  const c = await cloneRig({ login: () => out, ensureGoogleLogin: async () => { out = false; return { ok: true } } })
  assert.deepEqual(await c.run({ addendumPrompt: 'ADD' }), { text: 'ok' })
  assert.equal(c.log.events.filter(e => e === 'openMain').length, 1)
  const d = await cloneRig({ login: () => true })
  d.driver.busy = () => true
  await assert.rejects(d.run({ addendumPrompt: 'ADD' }), { code: 'GEMINI_WEB_AUTH_REQUIRED' })
  assert.ok(!d.log.events.includes('openMain') && !d.log.events.includes('ownerLogin'))
})

test('send uploads files before the paste, closes a leftover menu and says which file the model cannot read (gw-send-attach-fallback)', async () => {
  const order = []; let pasted = null
  const cdp = { send: async (m, p) => {
    if (m === 'Input.dispatchKeyEvent' && p.key === 'Escape') order.push('escape')
    if (m !== 'Runtime.evaluate') return {}
    const e = p.expression
    if (e.includes('async function attachInPage')) { order.push('attach'); return { result: { value: { failed: ['a.txt'], menuOpen: true, why: 'no upload menu item' } } } }
    if (e.includes('const input')) { if (e.includes('if (false) return {}')) { order.push('paste'); pasted = e } return { result: { value: e.includes('if (true) return {}') ? {} : { x: 1, y: 1, ex: 1, ey: 1, inputLenBefore: 0 } } } }
    return { result: { value: 0 } }
  } }
  const warn = console.warn; console.warn = () => {}
  try { await createGeminiPage({ cdp, pollMs: 1 }).send('read it', [], undefined, { files: [{ name: 'a.txt', mime: 'text/plain', data: 'aGk=' }] }) } finally { console.warn = warn }
  assert.deepEqual(order, ['attach', 'escape', 'escape', 'paste'])
  assert.match(pasted, /read it\\n（添付ファイル「a\.txt」は、この画面に添付できませんでした。中身は読めていません）/u)
})
test('files go once, with the send that is answered: not with the split parts or a later round (gw-send-attach)', async () => {
  const page = fakePage(['OK', '<mcp_call>{"tool":"echo","arguments":{"x":"1"}}</mcp_call>', 'done']), sends = []
  page.send = async (text, images, onReady, opts) => { onReady?.(); sends.push(opts.files ?? []) }
  const { driver } = await mk(page)
  const files = [{ name: 'a.txt', data: 'aGk=' }]
  await driver.run({ botId: 'b', text: 'x'.repeat(MAX_PASTE_CHARS + 10), files })
  assert.deepEqual(sends, [[], files, []])
})
test('seat port hands files to a clone turn as it does to the seat (gw-send-attach)', async () => {
  const got = []
  const port = createGeminiWebSeatPort({ driver: { run: async o => { got.push(o.files); return { state: 'done', text: 'T' } }, stop: async () => {}, busy: () => false }, instructions: async () => 'CTX' })
  const files = [{ name: 'a.txt', data: 'aGk=' }]
  await port.run({ mode: 'clone', botId: 'b', sessionName: 's', cwd: '/p/work/.clones/0123456789ab', text: 'x', files })
  await port.run({ botId: 'b', text: 'x', files })
  assert.deepEqual(got, [files, files])
})

test('the send machine the page runs is a portable definition with no findings', () => {
  assert.deepEqual(inspectDefinition(sendMachine).problems, [])
})

test('the reply machine the page runs is a portable definition with no findings', () => {
  assert.deepEqual(inspectDefinition(replyMachine).problems, [])
})

test('the clone-entry machine the seat port runs is a portable definition with no findings', () => {
  assert.deepEqual(inspectDefinition(cloneEntryMachine).problems, [])
})

test('the login machine the seat port runs is a portable definition with no findings', () => {
  assert.deepEqual(inspectDefinition(loginMachine).problems, [])
})

test('the turn machine the driver runs is a portable definition with no findings', () => {
  assert.deepEqual(inspectDefinition(turnMachine).problems, [])
})
