import assert from 'node:assert/strict'
import { copyFile, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { MachineStream, WINDOW_RECORDS } from '../src/machine-stream.mjs'
import { TimelineIndex, timelinePage } from '../src/timeline-index.mjs'
import { createMessageViews, webMessage } from '../src/http-messages.mjs'

// heap-oom-n102-machine-stream-window: a window of a few records must give the very pages a Bot that holds its whole log gives.
const bots = new Map([['bot-d', { id: 'bot-d', name: 'ドリリー' }]])
const J = value => JSON.stringify(value)
const defaults = (await import('../src/machine-display-rules.json', { with: { type: 'json' } })).default
const keepAll = { ...defaults, omit: [] }
const Q = [{ header: 'H', question: 'Which?', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }]
const ask = id => J({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: Q } } })
const tool = id => J({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: `echo ${id}` } } })
const call = (id, name = 'Bash') => J({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: { command: `run ${id}` } }] } })
const back = id => J({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: `out ${id}` }] } })
const words = text => J({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
const thinking = text => J({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: text }] } })
const hook = subtype => J({ type: 'system', subtype, hook_name: 'Stop' })
const pending = (...ids) => ({ state: 'blocked', reason: null, pending: ids.map(request_id => ({ request_id, subtype: 'can_use_tool', tool_name: 'x' })) })
const idle = { state: 'busy', reason: null, pending: [] }

// The same 40 turns for every instance: tool runs of every length (one of 30 calls with no words between), cards answered / expired / answered by the seat.
// `part` repeats the story after the first one (the same instance): later cursors and card ids.
async function story(ms, part = 0, from = null) {
  let cursor = from, n = part * 1000
  const k = part ? `x${part}-` : ''
  const send = async (lines, state = idle) => { const after = `L1:${++n}`; await ms.ingest({ botId: 'bot-d', session: 's', launch_id: 'L1', cursor_from: cursor, cursor_after: after, lines, state }); cursor = after }
  for (let turn = 0; turn < 40; turn++) {
    await send([J({ type: 'system', subtype: 'init', model: 'm' }), hook('hook_started'), thinking(`think ${turn}`), words(`turn ${turn}`)])
    const calls = turn === 13 ? 30 : 1 + (turn % 4)
    for (let c = 0; c < calls; c++) await send([call(`${k}t${turn}-${c}`), hook('hook_response'), back(`${k}t${turn}-${c}`), J({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } })])
    if (turn % 7 === 3) { await send([ask(`${k}q${turn}`)], pending(`${k}q${turn}`)); await ms.answer(`${k}q${turn}`, { answers: [{ indexes: [1], other: null }] }) }
    if (turn % 11 === 5) { await send([tool(`${k}a${turn}`)], pending(`${k}a${turn}`)); await send([hook('hook_started')]) } // the seat took it away: expired
    if (turn % 5 === 2) await send([tool(`${k}p${turn}`)]) // not listed by state: answered by the seat itself, a folded line
    await send([J({ type: 'result', subtype: 'success', duration_ms: 1000 })])
  }
  return cursor
}

async function open(t, { window, rules, thinking = true, root = null, load = false }) {
  root ??= await mkdtemp(join(tmpdir(), 'bellteam-machine-window-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  let tick = 0
  const ms = new MachineStream({ root, bots, rules, window, showThinking: () => thinking, streamSend: async () => ({ accepted: true }), now: () => new Date(Date.UTC(2026, 10, 20, 0, 0, tick++)).toISOString() })
  await ms.initialize({ readOnly: load })
  return { ms, root }
}

// What the child does with the rows of the machine source (the other sources are empty here).
async function walk(ms, limit) {
  const ids = [], pages = []
  let url = new URL(`http://x/?limit=${limit}`)
  for (;;) {
    const query = Object.fromEntries(['limit', 'before'].map(key => [key, url.searchParams.get(key)]))
    const { rows, skipped } = await ms.page('bot-d', { ...query, hint: url.searchParams.get('before_at') })
    const page = timelinePage([new TimelineIndex(rows)], url, skipped)
    pages.push(page.items.map(item => item.id)) // an empty last page is allowed: skipped counts stored records, an upper bound of rows
    ids.unshift(...page.items)
    if (!page.has_more || !page.items.length) break
    url = new URL(`http://x/?limit=${limit}&before=${page.items[0].id}&before_at=${encodeURIComponent(page.items[0].at)}`)
  }
  return { ids, pages: pages.filter(page => page.length) }
}

for (const [name, rules] of [['default table (omits background rows)', defaults], ['a table that omits nothing', keepAll]]) {
  for (const hidden of [false, true]) {
    test(`a window of 6 records gives the pages of the whole log: ${name}${hidden ? ', thinking hidden' : ''}`, async t => {
      const whole = await open(t, { window: 1e9, rules, thinking: !hidden })
      await story(whole.ms)
      const bot = whole.ms.state.get('bot-d')
      assert.equal(bot.floor, 0)
      const loaded = await open(t, { window: 6, rules, thinking: !hidden, root: whole.root, load: true }) // read from the file end
      const live = await open(t, { window: 6, rules, thinking: !hidden }) // trims while it ingests
      await story(live.ms)
      const reference = (await walk(whole.ms, 7)).ids
      assert.ok(reference.length > 100, `${reference.length} rows`)
      for (const [label, other] of [['loaded', loaded.ms], ['live', live.ms]]) {
        assert.ok(other.state.get('bot-d').floor > 0, `${label} holds a window`)
        for (const limit of [1, 7, 50, 1000]) {
          const got = await walk(other, limit), expected = await walk(whole.ms, limit)
          const at = expected.ids.findIndex((row, i) => J(row) !== J(got.ids[i]))
          assert.ok(at < 0 && got.ids.length === expected.ids.length, `${label} limit ${limit}: differs at ${at} of ${expected.ids.length}/${got.ids.length}: expected ${J(expected.ids[at])} got ${J(got.ids[at])}`)
          const bad = expected.pages.findIndex((page, i) => J(page) !== J(got.pages[i]))
          assert.ok(bad < 0 && got.pages.length === expected.pages.length, `${label} limit ${limit}: pages differ at ${bad} of ${expected.pages.length}/${got.pages.length}: expected ${J(expected.pages[bad])} got ${J(got.pages[bad])}`)
        }
      }
      // memory is bounded: the window, not the log
      for (const ms of [loaded.ms, live.ms]) {
        const held = ms.state.get('bot-d')
        assert.ok(held.seq - held.floor <= 200, `records in memory ${held.seq - held.floor} of ${held.seq}`) // the window, or the run of lines up to the reset record that starts it
        assert.ok(held.rows.length <= reference.length / 2, `${held.rows.length} rows of ${reference.length}`)
        assert.ok([...held.requests.values()].every(request => request.seq > held.floor || request.status !== 'auto'), 'no auto request below the window')
        assert.ok(held.folds.size <= 24, `${held.folds.size} folds`)
      }
      // the rows after a known row (a refresh) and the newest rows come from the window
      const newest = (await walk(live.ms, 3)).ids.at(-1)
      const refresh = await live.ms.page('bot-d', { limit: 10, after: reference.at(-4).id, hint: reference.at(-4).at })
      assert.deepEqual(refresh.rows.map(r => r.id).slice(-3), reference.slice(-3).map(r => r.id))
      assert.equal(newest.id, reference.at(-1).id)
    })
  }
}

test('line and rowSource read below the window from the file; the answer to an old card keeps its answers and a card pending then reads expired', async t => {
  const whole = await open(t, { window: 1e9, rules: keepAll })
  await story(whole.ms)
  const loaded = await open(t, { window: 6, rules: keepAll, root: whole.root, load: true })
  const bot = loaded.ms.state.get('bot-d')
  const rows = whole.ms.timeline({ botId: 'bot-d' })
  for (const row of rows.filter((_row, i) => i % 9 === 0)) {
    assert.deepEqual(await loaded.ms.line('bot-d', row.machine_event.seq), await whole.ms.line('bot-d', row.machine_event.seq))
    assert.deepEqual(await loaded.ms.rowSource('bot-d', row.id), await whole.ms.rowSource('bot-d', row.id), row.id)
  }
  await assert.rejects(loaded.ms.line('bot-d', 99999), { code: 'MACHINE_EVENT_NOT_FOUND' })
  assert.equal(await loaded.ms.rowSource('bot-d', 'me-999999-0'), null)
  const cards = rows.filter(r => r.machine_event.request && r.machine_event.seq <= bot.floor)
  assert.ok(cards.length >= 3)
  const old = (await walk(loaded.ms, 1000)).ids.filter(r => r.machine_event.request)
  assert.deepEqual(old.map(r => [r.id, r.machine_event.request.status, r.machine_event.request.answers]), rows.filter(r => r.machine_event.request).map(r => [r.id, r.machine_event.request.status, r.machine_event.request.answers]))
  assert.ok(old.some(r => r.machine_event.request.status === 'answered' && r.machine_event.request.answers))
  assert.ok(old.some(r => r.machine_event.request.status === 'expired'))
  // a closed card below the window cannot be answered again
  await assert.rejects(loaded.ms.answer('q3', { answers: [{ indexes: [1], other: null }] }), { code: 'SEAT_REQUEST_CLOSED' })
})

test('a page with a cursor that is not a machine row reads the file by the hint time', async t => {
  const whole = await open(t, { window: 1e9, rules: keepAll })
  await story(whole.ms)
  const loaded = await open(t, { window: 6, rules: keepAll, root: whole.root, load: true })
  const rows = whole.ms.timeline({ botId: 'bot-d' }), middle = rows[Math.floor(rows.length / 2)]
  const ask = ms => ms.page('bot-d', { limit: 20, before: 'some-saved-message', hint: middle.at })
  const [a, b] = [await ask(whole.ms), await ask(loaded.ms)]
  const page = rs => timelinePage([new TimelineIndex([{ id: 'some-saved-message', at: middle.at }]), new TimelineIndex(rs.rows)], new URL('http://x/?limit=20&before=some-saved-message'), rs.skipped)
  assert.deepEqual(page(b).items.map(i => i.id), page(a).items.map(i => i.id))
  assert.equal(page(b).has_more, page(a).has_more)
})

// What the conversation child does with the cards of a page.
const childStore = () => ({ messagePage: async ({ query, cards, skipped }) => {
  const sources = [new TimelineIndex([]), ...cards.map(rows => new TimelineIndex(rows))]
  const url = new URL(`http://x/?${new URLSearchParams(Object.entries(query).filter(([, v]) => v !== null))}`)
  const page = timelinePage(sources, url, skipped.reduce((a, b) => a + b, 0))
  const seen = new Map(); cards.forEach((rows, i) => rows.forEach((row, index) => seen.set(row.id, { source: i + 1, index })))
  return { ...page, items: page.items.map(item => seen.get(item.id) ?? { source: 0, item }) }
} })

test('the Bot page (createMessageViews) serves a machine seat below its window through messagePage', async t => {
  const whole = await open(t, { window: 1e9, rules: defaults })
  await story(whole.ms)
  const loaded = await open(t, { window: 6, rules: defaults, root: whole.root, load: true })
  const pageOf = async ms => {
    const store = childStore()
    const { messagePage } = createMessageViews({ rooms: null, store, secretRequests: null, ownerQuestions: null, machineStream: ms })
    const out = []
    let before = null
    for (;;) {
      const page = await messagePage('bots', 'bot-d', new URL(`http://x/?limit=40${before ? `&before=${before.id}&before_at=${encodeURIComponent(before.at)}` : ''}`))
      out.unshift(...page.items.map(i => i.id))
      if (!page.has_more) return out
      before = page.items[0]
    }
  }
  const expected = await pageOf(whole.ms)
  assert.ok(expected.length > 40)
  assert.deepEqual(await pageOf(loaded.ms), expected)
})

test('the file is read from its end: a log far larger than the window loads only the window', async t => {
  const whole = await open(t, { window: 1e9, rules: defaults })
  await story(whole.ms)
  const total = whole.ms.state.get('bot-d').seq
  const loaded = await open(t, { window: 50, rules: defaults, root: whole.root, load: true })
  const bot = loaded.ms.state.get('bot-d')
  assert.equal(bot.seq, total)
  assert.ok(bot.seq - bot.floor >= 50 && bot.seq - bot.floor < total / 2, `${bot.seq - bot.floor} of ${total} records in memory`)
  assert.deepEqual(loaded.ms.cursor('bot-d'), whole.ms.cursor('bot-d'))
  assert.equal(WINDOW_RECORDS, 2000)
})

test('a torn end of the file (a batch without its cursor, then half a line) is cut as before, with a small window too', async t => {
  const whole = await open(t, { window: 1e9, rules: keepAll })
  await story(whole.ms)
  const bot = whole.ms.state.get('bot-d'), good = { seq: bot.seq, cursor: whole.ms.cursor('bot-d') }
  const { appendFile } = await import('node:fs/promises')
  const path = join(whole.root, 'state/machine-stream/bot-d.jsonl')
  await appendFile(path, [1, 2].map(i => J({ seq: good.seq + i, type: 'line', at: '2026-11-20T01:00:00.000Z', session: 's', launch_id: 'L1', cursor_after: null, line: words('torn') })).join('\n') + '\n{"seq":9999,"type":"line","at":"2026')
  for (const window of [1e9, 6]) {
    const loaded = await open(t, { window, rules: keepAll, root: whole.root, load: true })
    const held = loaded.ms.state.get('bot-d')
    assert.equal(held.seq, good.seq, `window ${window}`)
    assert.deepEqual(loaded.ms.cursor('bot-d'), good.cursor)
    assert.equal(held.rows.at(-1).id, bot.rows.at(-1).id)
  }
})

test('an empty log file and a Bot with no file load without a window', async t => {
  const { root } = await open(t, { window: 6, rules: keepAll })
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(root, 'state/machine-stream/bot-d.jsonl'), '')
  const { ms } = await open(t, { window: 6, rules: keepAll, root, load: true })
  assert.equal(ms.state.get('bot-d').seq, 0)
  assert.deepEqual(await ms.page('bot-d', { limit: 10 }), { rows: [], skipped: 0 })
  assert.deepEqual(await ms.page('bot-x', { limit: 10 }), { rows: [], skipped: 0 })
})

test('the export of a conversation longer than the window holds every row, from the first', async t => {
  const whole = await open(t, { window: 1e9, rules: defaults })
  let cursor = null
  for (let part = 0; part < 6; part++) cursor = await story(whole.ms, part, cursor)
  const loaded = await open(t, { window: 6, rules: defaults, root: whole.root, load: true })
  const { timeline } = createMessageViews({ rooms: null, store: childStore(), secretRequests: null, ownerQuestions: null, machineStream: loaded.ms })
  const out = []
  for await (const item of timeline.rows('bots', 'bot-d')) out.push(item.id)
  const all = whole.ms.timeline({ botId: 'bot-d' }).map(row => row.id)
  assert.ok(all.length > 1000, `${all.length} rows, more than two pages`)
  assert.deepEqual(out, all)
})

const collect = async rows => { const out = []; for await (const item of rows) out.push(item); return out }

test('the one-pass export gives the rows a Bot that holds its whole log draws: folds, cards, thinking, chat rows by time', async t => {
  const whole = await open(t, { window: 1e9, rules: defaults })
  await story(whole.ms)
  const all = whole.ms.timeline({ botId: 'bot-d' })
  // A chat row at the time of a machine row comes first; the others fall between or after.
  const chat = [{ id: 'c1', at: all[0].at, message: 'same time' }, { id: 'c2', at: all[50].at.replace('Z', '1Z'), message: 'between' }, { id: 'c3', at: '2027-01-01T00:00:00.000Z', message: 'last' }]
  const store = { messagePage: async () => ({ items: chat.map(item => ({ source: 0, item })), has_more: false }) }
  for (const thinkingOn of [true, false]) {
    const loaded = await open(t, { window: 6, rules: defaults, root: whole.root, load: true, thinking: thinkingOn })
    const full = await open(t, { window: 1e9, rules: defaults, root: whole.root, load: true, thinking: thinkingOn })
    const { timeline } = createMessageViews({ rooms: null, store, secretRequests: null, ownerQuestions: null, machineStream: loaded.ms })
    const out = await collect(timeline.rows('bots', 'bot-d'))
    const machine = full.ms.timeline({ botId: 'bot-d' }).map(webMessage)
    assert.equal(out[0].id, 'c1')
    assert.equal(out.at(-1).id, 'c3')
    assert.deepEqual(out.filter(row => row.id.startsWith('me-')), machine)
    assert.deepEqual(out.map(row => row.id), [...chat, ...machine].sort((a, b) => a.at.localeCompare(b.at)).map(row => row.id))
  }
})

test('a batch a Body stop cut and its resend under the same seq are exported once; a trailing one not at all', async t => {
  const whole = await open(t, { window: 1e9, rules: keepAll })
  await story(whole.ms)
  const { appendFile } = await import('node:fs/promises')
  const path = join(whole.root, 'state/machine-stream/bot-d.jsonl')
  const seq = whole.ms.state.get('bot-d').seq
  const line = (n, cursor_after, text) => J({ seq: seq + n, type: 'line', at: '2027-01-01T00:00:00.000Z', session: 's', launch_id: 'L1', cursor_after, line: words(text) }) + '\n'
  await appendFile(path, line(1, null, 'torn') + line(2, null, 'torn') + line(1, null, 'again') + line(2, 'L1:9000', 'again') + line(3, null, 'torn tail'))
  const loaded = await open(t, { window: 6, rules: keepAll, root: whole.root, load: true })
  const rows = await collect(loaded.ms.exportRows('bot-d'))
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length)
  assert.deepEqual(rows.slice(-2).map(row => [row.id, row.machine_event.text]), [[`me-${seq + 1}-0`, 'again'], [`me-${seq + 2}-0`, 'again']])
})

test('a member with no seat record, or whose record file is gone, has no machine rows', async t => {
  const { ms, root } = await open(t, { window: 6, rules: keepAll })
  assert.deepEqual(await collect(ms.exportRows('bot-d')), [])
  await story(ms)
  await rm(join(root, 'state/machine-stream/bot-d.jsonl'))
  assert.deepEqual(await collect(ms.exportRows('bot-d')), [])
})

// bug-6c872f8d486f: a page never waits for the file index (machine-stream.md "A page never waits for the file index").
const view = page => J([page.rows, page.skipped])
async function loaded(t, root, window = 6) { return (await open(t, { window, root, load: true })).ms }
const pagesOf = async ms => {
  const newest = await ms.page('bot-d', { limit: 40 }), edge = newest.rows[0]
  return [newest, await ms.page('bot-d', { limit: 40, before: edge.id }), await ms.page('bot-d', { limit: 40, before: 'msg-1', hint: edge.at })].map(view)
}

test('first page: read from the end of the file, the same rows with and without the index', async t => {
  const { ms: writer, root } = await open(t, { window: 6 })
  await story(writer)
  const cold = await loaded(t, root)
  await cold.page('bot-d', { limit: 40 })
  assert.equal(cold.state.get('bot-d').history, null, 'the newest page starts no index')
  const without = []
  for (let n = 0; n < 3; n++) { const ms = await loaded(t, root); ms.build = () => {}; without.push((await pagesOf(ms))[n]) }
  const built = await loaded(t, root), bot = built.state.get('bot-d')
  await built.history(bot, 'bot-d')
  assert.deepEqual(await pagesOf(built), without)
  assert.equal(JSON.parse(without[0])[0].length >= 40, true)

  // A file replaced by a rename (retention) or grown behind a built index: the page does not wait for the next pass.
  built.extend = () => new Promise(() => {})
  await copyFile(built.path('bot-d'), `${built.path('bot-d')}.next`)
  await rename(`${built.path('bot-d')}.next`, built.path('bot-d'))
  assert.deepEqual(await pagesOf(built), without)

  // A pass that fails behind a page is reported; the page is answered and the process lives.
  const failing = await loaded(t, root), reported = t.mock.method(process.stderr, 'write', () => true)
  failing.extend = () => Promise.reject(Object.assign(new Error('read'), { code: 'EIO' }))
  assert.deepEqual(await pagesOf(failing), without)
  await new Promise(resolve => setImmediate(resolve))
  assert.match(String(reported.mock.calls.at(-1).arguments[0]), /file index failed \(EIO\)/u)
})

test('first page: a torn batch and its resend across the window edge give every row once', async t => {
  const { ms: writer, root } = await open(t, { window: 6 })
  await story(writer)
  const path = writer.path('bot-d'), lines = (await readFile(path, 'utf8')).trimEnd().split('\n')
  const clean = await pagesOf(await loaded(t, root))
  const at = lines.length - 12
  await writeFile(path, [...lines.slice(0, at + 8), ...lines.slice(at)].join('\n') + '\n')
  const torn = await loaded(t, root)
  torn.build = () => {}
  const ids = (await torn.page('bot-d', { limit: 40 })).rows.map(row => row.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.deepEqual(ids, JSON.parse(clean[0])[0].map(row => row.id))
})

test('first page: a cut more than 20000 records from the end folds as through the index', async t => {
  const { ms: writer, root } = await open(t, { window: 6 })
  let cursor = null, n = 0
  const send = async lines => { const after = `L1:${++n}`; await writer.ingest({ botId: 'bot-d', session: 's', launch_id: 'L1', cursor_from: cursor, cursor_after: after, lines, state: idle }); cursor = after }
  for (let turn = 0; turn < 30; turn++) await send([words(`w${turn}`), call(`c${turn}`), back(`c${turn}`)])
  const probe = await loaded(t, root)
  const edge = (await probe.page('bot-d', { limit: 20 })).rows[0]
  for (let k = 0; k < 21; k++) await send(Array.from({ length: 1000 }, (_, i) => words(`later ${k}-${i}`)))
  const cold = await loaded(t, root), warm = await loaded(t, root)
  cold.build = () => {}
  await warm.history(warm.state.get('bot-d'), 'bot-d')
  assert.equal(view(await cold.page('bot-d', { limit: 20, before: edge.id })), view(await warm.page('bot-d', { limit: 20, before: edge.id })))
})

test('first page: closings read from the end are applied in file order', async t => {
  const { ms } = await open(t, { window: 6 }), bot = ms.bot('bot-d')
  ms.trackOlder = (_bot, _botId, requests) => requests.set('r', { id: 'r', botId: 'bot-d', seq: 1, status: 'pending', binding: { permission: true } })
  ms.cards(bot, 'bot-d', [{ seq: 1 }], [{ request_id: 'r', local: 'rejected', at: 't2' }, { request_id: 'r', local: 'answered', at: 't1', decision: 'allow' }]) // newest first, as read
  assert.equal(bot.requests.get('r').status, 'expired')
})
