import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSeatApprovals, DEFAULT_APPROVAL_TIMEOUT_MS, maskSecrets, TIMEOUT_DENY_MESSAGE } from '../src/seat-approvals.mjs'
import { createSeatApprovalsApi } from '../src/http-seat-approvals-api.mjs'

const digest = char => `sha256:${char.repeat(64)}`
async function fixture(t, { harness = 'claude', fileFails = false, hasViewer = () => true, timeoutMs } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'seat-approvals-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bot = { id: 'bot-aaaa1111', name: 'テスト', harness }
  const bots = new Map([[bot.id, bot]])
  const clock = { now: 1_700_000_000_000 }
  const seat = { inspect: { status: 'none' }, working: true, responses: [], respondError: null, viewer: hasViewer }
  const transport = {
    currentWork: () => ({ state: seat.state ?? (seat.working ? 'working' : 'idle') }),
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
    machineStream: { pendingApprovals: () => seat.pending === false ? [] : [{ id: 'r1', tool: 'Bash', command: 'rm -rf /tmp/x TOKEN=abc123456789', reason: 'Dangerous rm operation on working directory or its ancestor: /tmp/x' }] }, now: () => clock.now })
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

test('a blocked seat opens one entry and one card; the same prompt again is the same entry; no push when a card was filed', async t => {
  const { seatApprovals, seat, cards, pushes } = await fixture(t)
  seat.inspect = prompt()
  await seatApprovals.tick(); await seatApprovals.tick()
  const [entry, ...rest] = (await seatApprovals.list())
  assert.equal(rest.length, 0)
  assert.deepEqual({ botName: entry.botName, tool: entry.tool, card: entry.card, choices: entry.choices.map(c => c.decision) },
    { botName: 'テスト', tool: 'Bash', card: 'filed', choices: ['approve_once', 'deny'] })
  assert.ok(entry.command.includes('TOKEN=***') && !entry.command.includes('abc123456789'))
  assert.match(entry.reason, /Claude Code の理由: Dangerous rm operation on working directory or its ancestor: \/tmp\/x/u)
  assert.match(cards.filed[0].context, /Dangerous rm operation/u)
  assert.equal(cards.filed.length, 1)
  assert.match(cards.filed[0].session_label, /^Seat bot-aaaa1111 aaaaaaaaaaaaaaaa \d+$/u)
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
      currentWork: () => ({ state: 'working' }),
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
    transport: { currentWork: () => ({ state: 'working' }), screenApproval: async () => { inspects++; await gate; return { status: 'none' } } } })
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
    transport: { currentWork: () => ({ state: 'idle' }), screenApproval: async () => { inspects++; return { status: 'none' } } } })
  await approvals.tick()
  assert.equal(inspects, 0)
})

test('all 5 harnesses (cursor, grok, antigravity, codex-machine) route bound stream approvals through machineStream without screenApproval', async t => {
  for (const harness of ['codex', 'cursor', 'grok', 'antigravity']) {
    const dir = await mkdtemp(join(tmpdir(), `seat-approvals-${harness}-`))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const bot = { id: `bot-${harness}01`, name: harness, harness }
    let screenCalls = 0
    const answered = []
    const approvals = createSeatApprovals({
      path: join(dir, 'a.json'),
      bots: new Map([[bot.id, bot]]),
      transport: { currentWork: () => ({ state: 'working' }), screenApproval: async () => { screenCalls++; return { status: 'none' } } },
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
    assert.equal(entry.tool, 'shell')
    assert.equal(screenCalls, 0, `${harness} bound approval must not call screenApproval`)
    await approvals.answer(entry.id, 'approve_once')
    assert.deepEqual(answered, [{ id: `req-${harness}-1`, body: { decision: 'allow' } }])
    assert.equal(screenCalls, 0)
  }
})
