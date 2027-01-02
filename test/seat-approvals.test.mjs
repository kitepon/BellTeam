import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeatApprovals, DEFAULT_APPROVAL_TIMEOUT_MS, maskSecrets, TIMEOUT_DENY_MESSAGE } from '../src/seat-approvals.mjs'
import { createSeatApprovalsApi } from '../src/http-seat-approvals-api.mjs'

// The tick's one list: every watched seat is there unless a test says otherwise.
const listed = async bots => new Set(bots.map(bot => bot.id))

const digest = char => `sha256:${char.repeat(64)}`
async function fixture(t, { harness = 'claude', fileFails = false, hasViewer = () => true, timeoutMs } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'seat-approvals-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bot = { id: 'bot-aaaa1111', name: 'テスト', harness }
  const bots = new Map([[bot.id, bot]])
  const clock = { now: 1_700_000_000_000 }
  const seat = { inspect: { status: 'none' }, working: true, responses: [], streamAnswers: [], respondError: null, viewer: hasViewer }
  const transport = {
    runningBots: listed, currentWork: () => ({ state: seat.state ?? (seat.working ? 'working' : 'idle') }),
    screenApproval: async (_bot, request) => {
      if (request.action === 'inspect') { if (seat.inspectError) throw seat.inspectError; return seat.inspect }
      if (seat.respondError) throw seat.respondError
      seat.responses.push(request)
      return { status: 'submitted', decision: request.decision }
    },
  }
  const cards = { filed: [], cancelled: [], answers: new Map() }
  const decisions = {
    file: async params => { if (fileFails) throw new Error('down'); cards.filed.push(params); return { decisionId: 'card-1', existing: false } },
    read: async decisionId => cards.answers.get(decisionId) ?? { status: 'pending' },
    cancel: async (decisionId, reason) => { cards.cancelled.push({ decisionId, reason }); return { status: 'cancelled' } },
  }
  const pushes = []
  const make = () => createSeatApprovals({ path: join(dir, 'seat-approvals.json'), bots, transport, decisions,
    push: { seatApproval: item => pushes.push(item) },
    hasViewer: () => (typeof seat.viewer === 'function' ? seat.viewer() : seat.viewer),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    machineStream: { answer: async (id, body) => { seat.streamAnswers.push({ id, body }); return { id, status: 'answered' } }, pendingApprovals: () => seat.pending !== true ? [] : [{ id: 'r1', tool: 'Bash', command: 'rm -rf /tmp/x TOKEN=abc123456789', reason: 'Dangerous rm operation on working directory or its ancestor: /tmp/x' }] }, now: () => clock.now })
  return { seatApprovals: make(), make, seat, cards, pushes, bot, clock }
}
const prompt = (char = 'a') => ({ status: 'approval_required', promptDigest: digest(char), choices: [{ decision: 'approve_once', label: 'Yes' }, { decision: 'deny', label: 'No' }] })

test('secrets in the command are masked before anything is stored or filed', () => {
  assert.equal(maskSecrets('curl -H "Authorization: Bearer abcdefgh12345678" x'), 'curl -H "Authorization: Bearer ***" x')
  assert.equal(maskSecrets('API_TOKEN=abc123 ls'), 'API_TOKEN=*** ls')
  assert.equal(maskSecrets('git push https://x --password hunter2'), 'git push https://x --password ***')
  assert.equal(maskSecrets('echo ghp_abcdefghijklmnop1234'), 'echo ***')
  assert.equal(maskSecrets('rm -rf ./build'), 'rm -rf ./build')
})

test('a blocked claude-machine seat (a pending stream row) opens one entry and one card; the same prompt again is the same entry; no push when a card was filed', async t => {
  const { seatApprovals, seat, cards, pushes } = await fixture(t)
  seat.pending = true
  await seatApprovals.tick(); await seatApprovals.tick()
  const [entry, ...rest] = (await seatApprovals.list())
  assert.equal(rest.length, 0)
  assert.deepEqual({ botName: entry.botName, tool: entry.tool, card: entry.card, choices: entry.choices.map(c => c.decision) },
    { botName: 'テスト', tool: 'Bash', card: 'filed', choices: ['approve_once', 'deny'] })
  assert.ok(entry.command.includes('TOKEN=***') && !entry.command.includes('abc123456789'))
  assert.match(entry.reason, /Claude Code の理由: Dangerous rm operation on working directory or its ancestor: \/tmp\/x/u)
  assert.match(cards.filed[0].context, /Dangerous rm operation/u)
  assert.equal(cards.filed.length, 1)
  assert.match(cards.filed[0].session_label, /^Seat bot-aaaa1111 r1 \d+$/u)
  assert.deepEqual(cards.filed[0].options.map(o => o.id), ['approve_once', 'deny'])
  assert.equal(pushes.length, 0)
})

test('a failed file() (no connector secret yet, or the server down) leaves the in-app entry and sends one push', async t => {
  for (const options of [{ fileFails: true }]) {
    const { seatApprovals, seat, cards, pushes } = await fixture(t, options)
    seat.inspect = prompt()
    await seatApprovals.tick(); await seatApprovals.tick()
    assert.equal((await seatApprovals.list())[0].card, 'none')
    assert.equal(cards.filed.length, 0)
    assert.equal(pushes.length, 1)
  }
})

test('without Approval Box and with no connected screen viewer, a prompt auto-denies immediately without stalling the seat', async t => {
  const { seatApprovals, seat, cards, pushes } = await fixture(t, { fileFails: true, hasViewer: () => false })
  seat.inspect = prompt()
  await seatApprovals.tick()
  assert.deepEqual(seat.responses, [{ action: 'respond', decision: 'deny', promptDigest: digest('a') }])
  assert.deepEqual(await seatApprovals.list(), [])
  assert.equal(cards.filed.length, 0)
  assert.equal(pushes.length, 0)
  await seatApprovals.tick()
  assert.equal(seat.responses.length, 1)
})

test('unanswered prompts time out after timeoutMs (60 s default), auto-deny the seat, and withdraw any open Approval Box card', async t => {
  const { seatApprovals, seat, cards, clock } = await fixture(t, { hasViewer: () => false })
  seat.inspect = prompt()
  await seatApprovals.tick()
  assert.equal((await seatApprovals.list()).length, 1)
  clock.now += DEFAULT_APPROVAL_TIMEOUT_MS - 1
  await seatApprovals.tick()
  assert.equal((await seatApprovals.list()).length, 1)
  assert.equal(seat.responses.length, 0)
  clock.now += 1
  await seatApprovals.tick()
  assert.deepEqual(seat.responses, [{ action: 'respond', decision: 'deny', promptDigest: digest('a') }])
  assert.deepEqual(cards.cancelled, [{ decisionId: 'card-1', reason: '時間切れのため自動で拒否しました。' }])
  assert.deepEqual(await seatApprovals.list(), [])
})

test('an Approval Box card answer that arrived before the timeout tick wins over timeout auto-deny', async t => {
  const { seatApprovals, seat, cards, clock } = await fixture(t, { hasViewer: () => false })
  seat.inspect = prompt()
  await seatApprovals.tick()
  cards.answers.set('card-1', { status: 'answered', answer: { optionId: 'approve_once' } })
  clock.now += DEFAULT_APPROVAL_TIMEOUT_MS + 5_000
  await seatApprovals.tick()
  assert.deepEqual(seat.responses.map(r => r.decision), ['approve_once'])
  assert.deepEqual(cards.cancelled, [])
  assert.deepEqual(await seatApprovals.list(), [])
})

test('timeout auto-deny routes Claude machine seats through machineStream.answer with actionable guidance message', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seat-approvals-claude-timeout-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bot = { id: 'bot-claude01', name: 'トロニー', harness: 'claude' }
  const answered = []
  let screenResponds = 0
  const approvals = createSeatApprovals({
    path: join(dir, 'a.json'),
    bots: new Map([[bot.id, bot]]),
    hasViewer: () => false,
    transport: {
      runningBots: listed, currentWork: () => ({ state: 'working' }),
      screenApproval: async (_bot, req) => req.action === 'inspect' ? prompt() : (screenResponds++, { status: 'submitted', decision: req.decision }),
    },
    machineStream: {
      pendingApprovals: () => [{ id: 'req-claude-1', tool: 'Bash', command: 'rm -rf ./tmp', reason: 'Dangerous rm' }],
      answer: async (id, body) => { answered.push({ id, body }); return { id, status: 'answered' } },
    },
    now: () => 1_700_000_000_000,
  })
  await approvals.tick()
  assert.equal(answered.length, 1)
  assert.equal(answered[0].id, 'req-claude-1')
  assert.equal(answered[0].body.decision, 'deny')
  assert.equal(answered[0].body.message, TIMEOUT_DENY_MESSAGE)
  assert.equal(screenResponds, 0)
  assert.deepEqual(await approvals.list(), [])
})

test('the first answer wins: respond carries the stored digest, the card is withdrawn, a second answer is closed', async t => {
  const { seatApprovals, seat, cards } = await fixture(t)
  seat.inspect = prompt()
  await seatApprovals.tick()
  const [{ id }] = await seatApprovals.list()
  assert.deepEqual(await seatApprovals.answer(id, 'approve_once'), { id, status: 'answered', decision: 'approve_once' })
  assert.deepEqual(seat.responses, [{ action: 'respond', decision: 'approve_once', promptDigest: digest('a') }])
  assert.deepEqual(cards.cancelled, [{ decisionId: 'card-1', reason: 'BellTeamの画面で答えられました。' }])
  await assert.rejects(seatApprovals.answer(id, 'deny'), { code: 'SEAT_APPROVAL_CLOSED', status: 409 })
  await assert.rejects(seatApprovals.answer('sa-nope', 'deny'), { code: 'SEAT_APPROVAL_NOT_FOUND', status: 404 })
  assert.deepEqual(await seatApprovals.list(), [])
})

test('the card answer is applied to the same prompt; free text counts as deny; a stale prompt receives nothing more', async t => {
  const { seatApprovals, seat, cards } = await fixture(t)
  seat.inspect = prompt()
  await seatApprovals.tick()
  cards.answers.set('card-1', { status: 'answered', answer: { optionId: 'approve_once' } })
  await seatApprovals.tick()
  assert.deepEqual(seat.responses.map(r => r.decision), ['approve_once'])
  assert.deepEqual(cards.cancelled, []) // answered on the card: nothing to withdraw
  seat.inspect = prompt('b')
  await seatApprovals.tick()
  cards.answers.set('card-1', { status: 'answered', answer: { text: 'maybe' } })
  seat.respondError = Object.assign(new Error('changed'), { code: 'SCREEN_APPROVAL_CHANGED', status: 409 })
  await seatApprovals.tick()
  assert.deepEqual(seat.responses.map(r => r.decision), ['approve_once']) // the stale respond reached Aiterm's refusal only
  assert.deepEqual(await seatApprovals.list(), [])
})

test('a prompt that is gone, or another digest, closes the entry and withdraws the card; a stopped seat too', async t => {
  const { seatApprovals, seat, cards } = await fixture(t)
  seat.inspect = prompt()
  await seatApprovals.tick()
  seat.inspect = { status: 'none' }
  await seatApprovals.tick()
  assert.deepEqual(await seatApprovals.list(), [])
  assert.equal(cards.cancelled.length, 1)
  seat.inspect = prompt('c')
  await seatApprovals.tick()
  seat.working = false; seat.pending = false
  await seatApprovals.tick()
  assert.deepEqual(await seatApprovals.list(), [])
  assert.equal(cards.cancelled.length, 2)
})

test('a closed seat (inspect: SCREEN_SEAT_ABSENT) closes the entry and withdraws the card even while the stream still lists the request; another failure keeps it', async t => {
  const { seatApprovals, seat, cards } = await fixture(t)
  seat.inspect = prompt()
  await seatApprovals.tick()
  seat.inspectError = new Error('x')
  await seatApprovals.tick()
  assert.equal((await seatApprovals.list()).length, 1, 'Aiterm not answering changes nothing')
  seat.inspectError = Object.assign(new Error('SCREEN_SEAT_ABSENT'), { code: 'SCREEN_SEAT_ABSENT', status: 409 })
  await seatApprovals.tick()
  assert.deepEqual(await seatApprovals.list(), [])
  assert.equal(cards.cancelled.length, 1)
})

test('a restart keeps the record and files nothing twice; a Codex prompt carries its own text', async t => {
  const { seatApprovals, make, seat, cards } = await fixture(t, { harness: 'codex' })
  seat.inspect = { ...prompt(), prompt: 'Run: npm test', kind: 'command_approval' }
  await seatApprovals.tick()
  const [before] = await seatApprovals.list()
  assert.equal(before.command, 'Run: npm test')
  assert.equal(before.tool, 'command_approval')
  const again = make()
  assert.deepEqual((await again.list()).map(e => e.id), [before.id])
  await again.tick()
  assert.equal(cards.filed.length, 1)
})

test('the API is Owner only and maps the closed and invalid answers', async t => {
  const { seatApprovals, seat } = await fixture(t)
  seat.inspect = prompt()
  await seatApprovals.tick()
  const [{ id }] = await seatApprovals.list()
  const call = async (internal, method, path, body) => {
    const response = { statusCode: 0, body: '', writeHead(code) { this.statusCode = code }, end(text) { this.body = text } }
    const request = { method, headers: {}, on() {}, async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)) } }
    const handled = await createSeatApprovalsApi({ seatApprovals, internal })(request, response, new URL(`http://x${path}`))
    return { handled, status: response.statusCode, json: response.body ? JSON.parse(response.body) : null }
  }
  assert.equal((await call(true, 'GET', '/api/seat-approvals')).status, 403)
  assert.equal((await call(false, 'GET', '/api/other')).handled, false)
  assert.equal((await call(false, 'GET', '/api/seat-approvals')).json.approvals[0].id, id)
  assert.equal((await call(false, 'POST', `/api/seat-approvals/${id}/answer`, { decision: 'maybe' })).status, 400)
  assert.equal((await call(false, 'POST', `/api/seat-approvals/${id}/answer`, { decision: 'deny' })).json.status, 'answered')
  assert.equal((await call(false, 'POST', `/api/seat-approvals/${id}/answer`, { decision: 'deny' })).status, 409)
})

test('a slow Aiterm never piles ticks up: five tick() calls join one run, and an answer is not queued behind a backlog', async t => {
  let release, inspects = 0
  const gate = new Promise(resolve => { release = resolve })
  const bot = { id: 'bot-aaaa1111', name: 'テスト', harness: 'claude' }
  const slow = createSeatApprovals({ path: '/dev/null', bots: new Map([[bot.id, bot]]),
    transport: { runningBots: listed, currentWork: () => ({ state: 'working' }), screenApproval: async () => { inspects++; await gate; return { status: 'none' } } } })
  const ticks = Array.from({ length: 5 }, () => slow.tick())
  release()
  await Promise.all(ticks)
  assert.equal(inspects, 1)
  await slow.tick() // the next tick after the run is a new run
  assert.equal(inspects, 2)
})

test('a machine seat stopped at the approval reads unknown, and is still watched (Centi\'s lab): unknown with a pending row opens the entry; unknown with none is not inspected', async t => {
  const { seatApprovals, seat } = await fixture(t)
  let inspects = 0
  seat.state = 'unknown'; seat.pending = false
  Object.defineProperty(seat, 'inspect', { get() { inspects++; return prompt() } })
  await seatApprovals.tick()
  assert.equal(inspects, 0)
  assert.equal((await seatApprovals.list()).length, 0)
  seat.pending = true
  await seatApprovals.tick()
  assert.equal((await seatApprovals.list()).length, 1)
})

test('an idle seat without a pending row is not inspected at all', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seat-approvals-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let inspects = 0
  const bot = { id: 'bot-aaaa1111', name: 'テスト', harness: 'claude' }
  const approvals = createSeatApprovals({ path: join(dir, 'a.json'), bots: new Map([[bot.id, bot]]), machineStream: { pendingApprovals: () => [] },
    transport: { runningBots: listed, currentWork: () => ({ state: 'idle' }), screenApproval: async () => { inspects++; return { status: 'none' } } } })
  await approvals.tick()
  assert.equal(inspects, 0)
})

test('all 5 harnesses (cursor, grok, antigravity, codex-machine) route bound stream approvals through machineStream without screenApproval', async t => {
  for (const harness of ['codex', 'cursor', 'grok', 'antigravity', 'opencode']) {
    const dir = await mkdtemp(join(tmpdir(), `seat-approvals-${harness}-`))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const bot = { id: `bot-${harness}01`, name: harness, harness }
    let screenCalls = 0
    const answered = []
    const approvals = createSeatApprovals({
      path: join(dir, 'a.json'),
      bots: new Map([[bot.id, bot]]),
      transport: { runningBots: listed, currentWork: () => ({ state: 'working' }), screenApproval: async () => { screenCalls++; return { status: 'none' } } },
      machineStream: {
        pendingApprovals: () => [{ id: `req-${harness}-1`, tool: 'shell', command: 'echo ok', reason: null, bound: true }],
        answer: async (id, body) => { answered.push({ id, body }); return { id, status: 'answered' } },
      },
      now: () => 1_700_000_000_000,
    })
    await approvals.tick()
    const [entry] = await approvals.list()
    assert.ok(entry, `${harness} bound approval should open an entry`)
    assert.equal(entry.harness, harness)
    assert.match(entry.reason, /^(Codex|Cursor|Grok|Antigravity|OpenCode) が、この操作の許可を求めています。$/u)
    assert.equal(entry.tool, 'shell')
    assert.equal(screenCalls, 0, `${harness} bound approval must not call screenApproval`)
    await approvals.answer(entry.id, 'approve_once')
    assert.deepEqual(answered, [{ id: `req-${harness}-1`, body: { decision: 'allow' } }])
    assert.equal(screenCalls, 0)
  }
})

// Owner ruling 2026-12-14 (seat-approvals-symmetry): the profile harness never decides the path. Epinel's profile is antigravity, her active
// session a 1st-fallback claude-machine; its safetyCheck can_use_tool sat unanswered for 34.5 min because the Claude path was gated on the profile.
async function fallbackFixture(t, { hasViewer = () => true, fileFails = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'seat-approvals-fallback-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bot = { id: 'bot-epinel01', name: 'エピネル', harness: 'antigravity' }
  const calls = { screen: 0, answers: [], cancelled: [], filed: [] }
  const row = { id: '77cf218b', tool: 'Bash', command: "sh -c 'rm -rf /tmp/x'", reason: 'This shell -c script runs rm and could not be checked' } // unbound: the legacy claude-machine line
  const approvals = createSeatApprovals({ path: join(dir, 'a.json'), bots: new Map([[bot.id, bot]]), hasViewer,
    transport: { runningBots: listed, currentWork: () => ({ state: 'unknown' }), screenApproval: async () => { calls.screen++; return { status: 'none' } } },
    decisions: { file: async params => { if (fileFails) throw new Error('down'); calls.filed.push(params); return { decisionId: 'card-9', existing: false } }, read: async () => ({ status: 'pending' }),
      cancel: async (id, reason) => { calls.cancelled.push({ id, reason }); return { status: 'cancelled' } } },
    machineStream: { pendingApprovals: () => calls.rows ?? [row], answer: async (id, body) => { calls.answers.push({ id, body }); return { id, status: 'answered' } } },
    now: () => 1_700_000_000_000 })
  return { approvals, calls, bot }
}

test('a claude-machine fallback session of an antigravity profile opens an entry and an Approval Box card, and the answer goes through the stream', async t => {
  const { approvals, calls } = await fallbackFixture(t)
  await approvals.tick()
  const [entry] = await approvals.list()
  assert.ok(entry, 'the fallback seat is not outside SeatApprovals')
  assert.deepEqual({ harness: entry.harness, tool: entry.tool, card: entry.card }, { harness: 'claude', tool: 'Bash', card: 'filed' })
  assert.match(entry.reason, /Claude Code の理由: This shell -c script runs rm and could not be checked/u)
  assert.equal(calls.filed.length, 1)
  await approvals.answer(entry.id, 'approve_once')
  assert.deepEqual(calls.answers, [{ id: '77cf218b', body: { decision: 'allow' } }])
  assert.equal(calls.screen, 0, 'no screen path for a machine seat, whatever the profile says')
  assert.deepEqual(await approvals.list(), [])
})

test('the fallback session auto-denies at once with no card and no viewer (0 s), and after 60 s with a card, withdrawing the card', async t => {
  const none = await fallbackFixture(t, { hasViewer: () => false, fileFails: true })
  await none.approvals.tick()
  assert.deepEqual(none.calls.answers, [{ id: '77cf218b', body: { decision: 'deny', message: TIMEOUT_DENY_MESSAGE } }])
  assert.deepEqual(await none.approvals.list(), [])
  const carded = await fallbackFixture(t, { hasViewer: () => false })
  let now = 1_700_000_000_000
  const dir = await mkdtemp(join(tmpdir(), 'seat-approvals-fallback-60-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const approvals = createSeatApprovals({ path: join(dir, 'a.json'), bots: new Map([[carded.bot.id, carded.bot]]), hasViewer: () => false,
    transport: { runningBots: listed, currentWork: () => ({ state: 'unknown' }), screenApproval: async () => ({ status: 'none' }) },
    decisions: { file: async () => ({ decisionId: 'card-9', existing: false }), read: async () => ({ status: 'pending' }), cancel: async (id, reason) => { carded.calls.cancelled.push({ id, reason }); return {} } },
    machineStream: { pendingApprovals: () => [{ id: '77cf218b', tool: 'Bash', command: 'x', reason: null }], answer: async (id, body) => { carded.calls.answers.push({ id, body }); return {} } }, now: () => now })
  await approvals.tick()
  assert.equal((await approvals.list()).length, 1)
  assert.equal(carded.calls.answers.length, 0)
  now += DEFAULT_APPROVAL_TIMEOUT_MS
  await approvals.tick()
  assert.equal(carded.calls.answers.at(-1).body.decision, 'deny')
  assert.deepEqual(carded.calls.cancelled, [{ id: 'card-9', reason: '時間切れのため自動で拒否しました。' }])
})

test('a fallback request that closed under the answer closes the entry (409), and a gone row closes it on the next tick', async t => {
  const { approvals, calls } = await fallbackFixture(t)
  await approvals.tick()
  const [{ id }] = await approvals.list()
  calls.rows = []
  await approvals.tick()
  assert.deepEqual(await approvals.list(), [])
  await assert.rejects(approvals.answer(id, 'deny'), { code: 'SEAT_APPROVAL_CLOSED' })
})

test('one tick reads the seat list once for all watched screen seats, and a seat that is not listed is not inspected', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'seat-approvals-one-list-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bots = new Map(['a', 'b', 'c'].map(key => [`bot-${key}`, { id: `bot-${key}`, name: key, harness: key === 'c' ? 'codex' : 'claude' }]))
  const calls = { lists: [], inspects: [] }
  let answer = async asked => new Set(asked.map(bot => bot.id).filter(id => id !== 'bot-b'))
  const approvals = createSeatApprovals({ path: join(dir, 'a.json'), bots, machineStream: { pendingApprovals: () => [] },
    transport: { currentWork: () => ({ state: 'working' }), runningBots: async (asked, options) => { calls.lists.push([asked.map(bot => bot.id), options]); return answer(asked) },
      screenApproval: async (bot, request) => { calls.inspects.push([bot.id, request]); return { status: 'none' } } } })
  await approvals.tick()
  assert.deepEqual(calls.lists, [[['bot-a', 'bot-b', 'bot-c'], { refreshRemote: true }]])
  assert.deepEqual(calls.inspects, [['bot-a', { action: 'inspect', running: true }], ['bot-c', { action: 'inspect', running: true }]])
  // Aiterm did not answer the list: nobody is inspected, the next tick looks again.
  calls.inspects.length = 0
  answer = async () => { throw new Error('down') }
  await approvals.tick()
  assert.deepEqual(calls.inspects, [])
})
