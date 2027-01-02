// Apple Lattice工程表 screens (docs/architecture/modules/apple/lattice-chart.md) against fixture charts in the
// lattice module's app contract shape (docs/architecture/modules/lattice/README.md "Public contract (apps)"):
//   GET /api/lattice/charts -> bellteam.lattice-charts.v1, GET /api/lattice/charts/:id -> bellteam.lattice-chart.v1,
//   GET /api/lattice/charts/:id/events -> SSE `snapshot` on connect, `: hb` every 15 s.
// Prints {"url"} on start. /test/reset, /test/mode?state=verified|unverified|last_verified|unavailable &list=ok|old|empty
//   &stream=ok|drop (drop answers 503 to every stream) &unknown=1 (a producer that is not in the roster) &degraded=lattice-read,members
//   &owner=1 (t07 is owned by the Owner: the reserved producer "owner")
//   &lanes=1 (production today: some unstarted cards carry only an authored lane text such as root / kiro, no producer)
//   &paged=1 (a457: 120 closed-tree cards only behind GET .../history, 50 per page, the snapshot says history.closed; /test/history-requests lists the asks)
//   &history=1 (32 more finished, archived cards: 過去ログ 35, a two-digit count on the iPhone switch)
//   &many=1 (30 more charts after the five: the switcher list runs past the screen edge, Owner iPad 2026-11-14)
//   &zero=1 (one more chart counting 0/0: the apps leave it out of 一覧 and the switcher, task a107)
//   &reminders=ok|old|missing|uncertain (the chart settings endpoint and its write/readback cases)
// GET /api/lattice/blockers answers two ブロック (the ブロック一覧). /test/complete?card=p1/t04 pushes a snapshot where that card is done (the completion bloom). Times are relative to now.
import { createServer } from 'node:http'

const MEMBERS = [
  { botId: 'bot-trony', name: 'トロニー', color: 'indigo', avatarVersion: '' },
  { botId: 'bot-molly', name: 'モリー', color: 'mint', avatarVersion: '' },
  { botId: 'bot-kiro', name: 'キロ', color: 'sky', avatarVersion: '' },
  { botId: 'bot-admi', name: 'アドミ', color: 'amber', avatarVersion: '' },
  { botId: 'bot-rapi', name: 'ラピ', color: 'rose', avatarVersion: '' },
  { botId: 'bot-flora', name: 'フローラ', color: 'violet', avatarVersion: '' },
]
const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString()

let state, subscribers = new Set()
function reset() {
  state = { mode: { state: 'verified', list: 'ok', stream: 'ok', unknown: false, lanes: false, owner: false, many: false, zero: false, history: false, paged: false, degraded: [] }, version: 1, done: new Set(), asks: [] }
  state.reminders = new Map()
  state.reminderWrites = []
}
reset()

// lanes=1: authored lane texts that name no member (the server resolves only a member's Bot id or name into producer).
const LANES = { t08: 'root', t10: 'web', t11: 'kiro' }
// Process tree: three phases (one untitled), nested cards (parent) and t11 without a phase (hangs from the chart).
const PHASES = [{ id: 'p1/ph1', title: '調べる' }, { id: 'p1/ph2', title: '部品とCLI' }, { id: 'p1/ph3', title: null }]
const PLACE = { t01: ['ph1'], t02: ['ph1'], t03: ['ph1'], t04: ['ph2'], t05: ['ph2', 't04'], t06: ['ph2', 't04'], t07: ['ph2'], t08: ['ph2'], t09: ['ph3'], t10: ['ph3', 't09'] }
function cards() {
  const authored = id => state.mode.lanes && LANES[id]
  const owned = id => state.mode.owner && id === 't07'
  const card = (id, title, cardState, producer, depth, extra = {}) => ({ id: `p1/${id}`, plan: 'p1', taskId: id, title, state: state.done.has(`p1/${id}`) ? 'done' : cardState, lane: owned(id) ? 'owner' : authored(id) || producer, producer: owned(id) ? 'owner' : authored(id) ? null : producer, depth, doneAt: null, archived: false, phase: PLACE[id] ? `p1/${PLACE[id][0]}` : null, parent: PLACE[id]?.[1] ? `p1/${PLACE[id][1]}` : null, doneCondition: '', designMemo: '', startedAt: null, changedAt: ago(60), blockedReason: null, ...extra })
  // long=1: 詳細 overflow (screen-spec 「詳細: layout and order」, Check on each platform): t08 has a long title and memo and 20 more predecessors.
  const long = state.mode.long
  return [
    ...(long ? Array.from({ length: 20 }, (_, index) => card(`q${String(index + 1).padStart(2, '0')}`, `先に済ませる工程 ${index + 1}`, 'pending', 'bot-kiro', 1)) : []),
    card('t01', '決定済み仕様の確認', 'done', 'bot-flora', 0, { doneCondition: '仕様の要点を一覧にする', doneAt: ago(60 * 30), archived: true }),
    card('t02', 'Latticeの読取口の確認', 'done', 'bot-flora', 0, { doneCondition: '読取の2つの入口を確かめる', doneAt: ago(90), archived: true }),
    card('t03', '旧・組込案の比較', 'retired', 'bot-admi', 0, { doneAt: ago(60 * 5) }),
    card('t04', '部品の配置と保存場所', 'in-progress', 'bot-molly', 1, { diagram: true, doneCondition: '配置先と保存先を決定', startedAt: ago(12), designMemo: '部品の置き場と、工程表の保存先を決める。保存先は夜間の控えに入る場所にする。' }),
    card('t05', '席へのCLI配布', 'in-progress', 'bot-kiro', 1, { doneCondition: '全席でCLIが使える', startedAt: ago(4) }),
    card('t06', 'Web画面の組込口', 'blocked', 'bot-admi', 1, { doneCondition: 'Webから工程表を開ける', blockedReason: '組込の登録点が未定' }),
    card('t07', '公開契約の裁定', 'ready', 'bot-trony', 1, { doneCondition: '公開契約が確定する' }),
    card('t08', long ? '部品の実装。公開の入口は裁定済みの契約だけに限り、保存はモリーの配置先を使い、席からの読み取りと Web の表示を同じ契約で確かめて、夜間の控えにも入る形にする' : '部品の実装', 'pending', 'bot-flora', 2, { doneCondition: '契約どおりに動き、席から工程表を読める', designMemo: long ? Array.from({ length: 200 }, (_, index) => `設計メモの${index + 1}行目`).join('\n') : 'Lattice部品の本体をつくる。公開の入口は裁定済みの契約だけに限り、保存はモリーの配置先を使う。' }),
    card('t09', 'iPhone/Mac画面', 'pending', state.mode.unknown ? 'bot-ghost' : 'bot-rapi', 3, { doneCondition: '実画面で承認される' }),
    card('t10', 'Web画面', 'pending', 'bot-flora', 3, { doneCondition: 'Webで工程表が開く' }),
    card('t11', '受け取り確認', 'pending', null, 4, { doneCondition: '3画面を実画面で承認' }),
    ...(state.mode.history ? Array.from({ length: 32 }, (_, index) => card(`h${String(index + 1).padStart(2, '0')}`, `終わった工程 ${index + 1}`, 'done', 'bot-rapi', 0, { doneAt: ago(60 * (index + 2)), archived: true })) : []),
  ]
}
const EDGES = [['t01', 't07'], ['t02', 't04'], ['t04', 't08'], ['t05', 't08'], ['t07', 't08'], ['t08', 't09'], ['t06', 't10'], ['t09', 't11'], ['t10', 't11']]
const SINCE = { t06: 52, t04: 41, t07: 36, t05: 24, t08: 18, t09: 6, t10: 3 }

function snapshot(projectId) {
  const list = cards(), byId = new Map(list.map(card => [card.taskId, card]))
  const finished = card => card.state === 'done' || card.state === 'retired'
  const edges = [...EDGES, ...(state.mode.long ? Array.from({ length: 20 }, (_, index) => [`q${String(index + 1).padStart(2, '0')}`, 't08']) : [])].map(([from, to]) => ({ from: `p1/${from}`, to: `p1/${to}`, waiting: !finished(byId.get(from)) && !finished(byId.get(to)) }))
  // 接続 (a161): never edges. t08 waits on another chart's task (its producer is blocked) and asked Trony to be told at once, t09 waits on a
  // BellTeam schedule, t11 on a task of another chart that the externals[] do not describe (読めていません).
  const connections = {
    t08: [{ kind: 'task', ref: 'call-bridge:p1/t03', state: 'open', reason: '通話側の契約が先', since: ago(52) }, { kind: 'priority', agent: 'bot-trony', state: 'open', reason: '着手できたら教えて', since: ago(41) }],
    t09: [{ kind: 'schedule', ref: 'nightly-sweep', state: 'open', reason: '夜の確認の結果を待つ', since: ago(24) }],
    t11: [{ kind: 'task', ref: 'web-polish:p1/t09', state: 'open', since: ago(6) }],
  }
  const withConnections = list.map(card => connections[card.taskId] && !finished(card) ? { ...card, connections: connections[card.taskId] } : card)
  const externals = [{ id: 'call-bridge:p1/t03', projectId: 'call-bridge', cardId: 'p1/t03', chartName: '通話ブリッジの刷新', title: '通話の公開契約', state: 'blocked', finished: false, producer: 'bot-kiro' }]
  const referenced = new Set([...list.map(card => card.producer), 'bot-trony', 'bot-kiro'])
  return {
    schema: 'bellteam.lattice-chart.v1', diagrams: true, epoch: 'fixture', version: state.version, at: new Date().toISOString(), projectId, ...NAMES[projectId], coordinator: projectId === 'lattice',
    state: state.mode.state, verifiedAt: ago(state.mode.state === 'last_verified' ? 46 : 0), degraded: state.mode.degraded,
    members: MEMBERS.filter(member => referenced.has(member.botId)), phases: PHASES, cards: withConnections, edges, externals,
    ...(state.mode.paged ? { history: { closed: CLOSED } } : {}),
  }
}

// a457 paged=1: closed-tree cards c001 (newest) .. c120; the cursor is opaque to the apps ("h" + the next index).
const CLOSED = 120
function historyPage(url) {
  const limit = Number(url.searchParams.get('limit') ?? 50), before = url.searchParams.get('before')
  const start = before === null ? 0 : Number(before.slice(1))
  const rows = Array.from({ length: Math.max(0, Math.min(limit, CLOSED - start)) }, (_, offset) => {
    const number = start + offset + 1, id = `c${String(number).padStart(3, '0')}`
    return { id: `p1/${id}`, plan: 'p1', taskId: id, title: `閉じたツリーの工程 ${number}`, state: 'done', lane: 'bot-rapi', producer: 'bot-rapi', depth: 0, phase: null, parent: null,
      doneAt: ago(60 * (number + 2)), archived: true, counted: false, connections: [], doneCondition: '', designMemo: '', startedAt: null, changedAt: ago(60 * (number + 2)), blockedReason: null }
  })
  const next = start + rows.length < CLOSED ? `h${start + rows.length}` : null
  return { schema: 'bellteam.lattice-history.v1', projectId: 'lattice', at: new Date().toISOString(), state: 'verified', closed: CLOSED, members: MEMBERS.filter(member => member.botId === 'bot-rapi'), cards: rows, next }
}

// Display names: two named, one falling back to the creator's roster name, one with an unknown creator (名前のない工程表).
const NAMES = {
  lattice: { name: 'Lattice組込', createdBy: 'bot-trony' },
  'nightly-care': { name: '夜間の整備', createdBy: 'bot-molly' },
  'call-bridge': { name: '通話ブリッジの刷新', createdBy: 'bot-kiro' },
  'web-polish': { name: null, createdBy: 'bot-admi' },
  guide: { name: null, createdBy: 'bot-ghost' },
}
const MANY = Array.from({ length: 30 }, (_, index) => `extra-${String(index + 1).padStart(2, '0')}`)
for (const [index, id] of MANY.entries()) NAMES[id] = { name: `追加の工程表 ${String(index + 1).padStart(2, '0')}`, createdBy: 'bot-rapi' }

function charts() {
  if (state.mode.list === 'empty') return []
  const main = snapshot('lattice'), done = main.cards.filter(card => card.state === 'done' || card.state === 'retired').length
  return [
    { projectId: 'lattice', ...NAMES.lattice, coordinator: true, counts: { total: main.cards.length, done, working: 2, waiting: 4, connections: 4, blocked: 1 }, activeMembers: ['bot-trony', 'bot-molly', 'bot-kiro', 'bot-admi', 'bot-rapi', 'bot-flora'], updatedAt: ago(1), state: state.mode.state, reminders: true },
    { projectId: 'nightly-care', ...NAMES['nightly-care'], coordinator: false, counts: { total: 12, done: 7, working: 2, waiting: 1, connections: 1, blocked: 0 }, activeMembers: ['bot-molly', 'bot-kiro', 'bot-admi'], updatedAt: ago(12), state: 'verified' },
    { projectId: 'call-bridge', ...NAMES['call-bridge'], coordinator: false, counts: { total: 8, done: 3, working: 1, waiting: 2, connections: 2, blocked: 0 }, activeMembers: ['bot-kiro', 'bot-molly', 'bot-trony', 'bot-rapi'], updatedAt: ago(34), state: 'verified' },
    { projectId: 'web-polish', ...NAMES['web-polish'], coordinator: false, counts: { total: 11, done: 9, working: 1, waiting: 0, connections: 0, blocked: 0 }, activeMembers: ['bot-admi', 'bot-flora'], updatedAt: ago(63), state: 'verified' },
    { projectId: 'guide', ...NAMES.guide, coordinator: false, counts: { total: 9, done: 4, working: 1, waiting: 2, connections: 2, blocked: 0 }, activeMembers: ['bot-flora', 'bot-rapi', 'bot-trony'], updatedAt: ago(14 * 60), state: 'verified', reminders: false },
    ...(state.mode.many ? MANY.map((projectId, index) => ({ projectId, ...NAMES[projectId], coordinator: false, counts: { total: 6, done: index % 6, working: 1, waiting: 0, connections: 0, blocked: 0 }, activeMembers: ['bot-rapi'], updatedAt: ago(20 * (index + 1)), state: 'verified' })) : []),
    ...(state.mode.zero ? [{ projectId: 'empty', name: '空の工程表', createdBy: 'bot-rapi', coordinator: false, counts: { total: 0, done: 0, working: 0, waiting: 0, connections: 0, blocked: 0 }, activeMembers: [], updatedAt: ago(2), state: 'verified' }] : []),
  ]
}

// 図面: the top diagram and one module (docs/architecture/modules/diagram-view/app-contract.md).
function diagram(url) {
  const id = url.searchParams.get('diagram'), task = url.searchParams.get('task')
  const node = (id, kind, title, x, y, extra = {}) => ({ id, kind, title, note: null, x, y, w: 220, h: 96, parent: null, opens: null, related: [], working: false, marks: [], ...extra })
  const edge = (from, to, points, label = null) => ({ id: `${from}>${to}`, from, to, label, points, working: false, marks: [] })
  const inside = id === 'm-store' || (!id && task)
  const body = inside ? { id: 'm-store', kind: 'module', title: '保存の部品', width: 640, height: 220,
    nodes: [node('p-read', 'part', '読み取り', 40, 60, { working: true, focus: !!task, tasks: [{ id: 'p1/t04', title: '部品の配置と保存場所', producer: 'bot-molly', lane: 'bot-molly', state: 'in-progress' }] }),
      node('p-write', 'part', '書き込み', 380, 60, { marks: ['planned'], related: [{ id: 'f-save', title: '保存の流れ', kind: 'flow', working: false, marks: ['changed'] }] })],
    edges: [edge('p-read', 'p-write', [[260, 108], [380, 108]], '保存')] }
    : { id: 'top', kind: 'index', title: '全体図', width: 960, height: 420,
      nodes: [node('m-app', 'module', '画面', 40, 160, { marks: ['changed'] }), node('m-store', 'module', '保存の部品', 370, 160, { opens: 'm-store', working: true }),
        node('s-db', 'store', '控え', 700, 40, { marks: ['removed'] }), node('x-out', 'external', '外のサービス', 700, 280, { marks: ['planned'] })],
      edges: [edge('m-app', 'm-store', [[260, 208], [370, 208]], '読む'), edge('m-store', 's-db', [[590, 190], [645, 190], [645, 88], [700, 88]]), edge('m-store', 'x-out', [[590, 226], [645, 226], [645, 328], [700, 328]])] }
  return { schema: 'bellteam.diagram-view.v1', epoch: 'fixture', version: 1, at: new Date().toISOString(), status: 'ready', degraded: [], path: inside && task ? [{ id: 'top', title: '全体図' }] : [], diagram: body }
}

const push = () => { state.version++; for (const [response, id] of subscribers) response.write(`event: snapshot\ndata: ${JSON.stringify(snapshot(id))}\n\n`) }

const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost'), path = url.pathname
  const send = (status, value) => { response.statusCode = status; response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(value)) }
  if (path === '/test/reset') { reset(); return send(200, { ok: true }) }
  if (path === '/test/mode') {
    for (const key of ['state', 'list', 'stream', 'reminders']) if (url.searchParams.has(key)) state.mode[key] = url.searchParams.get(key)
    if (url.searchParams.has('unknown')) state.mode.unknown = url.searchParams.get('unknown') === '1'
    if (url.searchParams.has('lanes')) state.mode.lanes = url.searchParams.get('lanes') === '1'
    if (url.searchParams.has('owner')) state.mode.owner = url.searchParams.get('owner') === '1'
    if (url.searchParams.has('many')) state.mode.many = url.searchParams.get('many') === '1'
    if (url.searchParams.has('zero')) state.mode.zero = url.searchParams.get('zero') === '1'
    if (url.searchParams.has('history')) state.mode.history = url.searchParams.get('history') === '1'
    if (url.searchParams.has('long')) state.mode.long = url.searchParams.get('long') === '1'
    if (url.searchParams.has('paged')) state.mode.paged = url.searchParams.get('paged') === '1'
    if (url.searchParams.has('degraded')) state.mode.degraded = url.searchParams.get('degraded').split(',').filter(Boolean)
    if (state.mode.stream === 'drop') { for (const [subscriber] of subscribers) subscriber.end(); subscribers.clear() } else push()
    return send(200, state.mode)
  }
  if (path === '/test/history-requests') return send(200, { asks: state.asks })
  if (path === '/test/reminder-writes') return send(200, { writes: state.reminderWrites })
  if (path === '/test/complete') { state.done.add(url.searchParams.get('card')); push(); return send(200, { ok: true }) }
  if (path === '/api/events') { response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); response.write('event: ready\ndata: {}\n\n'); return }
  if (path === '/api/bots') return send(200, { bots: [] })
  if (path === '/api/rooms') return send(200, { rooms: [] })
  if (path.endsWith('/messages') || path.endsWith('/timeline')) return send(200, { messages: [], items: [], hasMore: false })
  if (path === '/api/lattice/blockers') {
    return send(200, { schema: 'bellteam.lattice-blockers.v1', at: new Date().toISOString(), unreadCharts: [], blockers: [
      { stopId: '000000000000000000000001', projectId: 'lattice', chartName: NAMES.lattice.name, chartCreatedBy: 'bot-trony', plan: 'p1', taskId: 't06', cardId: 'p1/t06', title: 'Web画面の組込口', lane: 'bot-admi', reason: '組込の登録点が未定', blockedAt: ago(52), blockedBy: 'owner' },
      { stopId: '000000000000000000000002', projectId: 'nightly-care', chartName: NAMES['nightly-care'].name, chartCreatedBy: 'bot-molly', plan: 'p1', taskId: 't03', cardId: 'p1/t03', title: '夜間の控えの場所', lane: 'bot-molly', reason: '保存先の容量を確認する', blockedAt: ago(60 * 26), blockedBy: 'bot-trony' }] })
  }
  if (/^\/api\/lattice\/charts\/[^/]+\/diagram\/events$/u.test(path)) {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    response.write(`event: snapshot\ndata: ${JSON.stringify(diagram(url))}\n\n`)
    const heartbeat = setInterval(() => response.write(': hb\n\n'), 15000)
    response.on('close', () => clearInterval(heartbeat))
    return
  }
  const historyRoute = /^\/api\/lattice\/charts\/([^/]+)\/history$/u.exec(path)
  if (historyRoute && state.mode.paged) { state.asks.push(url.search); return send(200, historyPage(url)) }
  if (path === '/api/lattice/reminders/default' && state.mode.reminders !== 'old') {
    const setting = () => ({ schema: 'bellteam.lattice-reminders-default.v1', enabled: state.reminderDefault ?? true })
    if (request.method === 'GET') return send(200, setting())
    let body = ''
    request.setEncoding('utf8')
    request.on('data', chunk => { body += chunk })
    request.on('end', () => { state.reminderDefault = JSON.parse(body).enabled; send(200, setting()) })
    return
  }
  const reminderRoute = /^\/api\/lattice\/charts\/([^/]+)\/reminders$/u.exec(path)
  if (reminderRoute && state.mode.reminders !== 'old') {
    const [, projectId] = reminderRoute
    if (state.mode.reminders === 'missing' || !charts().some(chart => chart.projectId === projectId)) {
      return send(404, { error: 'LATTICE_CHART_NOT_FOUND' })
    }
    const setting = () => ({ schema: 'bellteam.lattice-reminders.v1', projectId, enabled: state.reminders.get(projectId) ?? false })
    if (request.method === 'GET') return send(200, setting())
    if (request.method !== 'PUT') return send(405, { error: 'METHOD_NOT_ALLOWED' })
    if (request.headers['content-type'] !== 'application/json') return send(415, { error: 'LATTICE_JSON_REQUIRED' })
    let body = ''
    request.setEncoding('utf8')
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      let enabled
      try {
        const value = JSON.parse(body)
        if (Object.keys(value).length === 1) enabled = value.enabled
      } catch {}
      if (typeof enabled !== 'boolean') return send(400, { error: 'LATTICE_INVALID' })
      state.reminderWrites.push({ projectId, enabled })
      state.reminders.set(projectId, enabled)
      if (state.mode.reminders === 'uncertain') return send(503, { error: 'LATTICE_UNAVAILABLE' })
      return send(200, setting())
    })
    return
  }
  const route = /^\/api\/lattice\/charts(?:\/([^/]+?)(\/events)?)?$/u.exec(path)
  if (!route) return send(404, { error: 'NOT_FOUND' })
  if (state.mode.list === 'old') return send(404, { error: 'NOT_FOUND' })
  const [, id, events] = route
  if (id === undefined) return send(200, { schema: 'bellteam.lattice-charts.v1', at: new Date().toISOString(), charts: charts() })
  if (!charts().some(chart => chart.projectId === id)) return send(404, { error: 'LATTICE_CHART_NOT_FOUND' })
  if (!events) return send(200, snapshot(id))
  if (state.mode.stream === 'drop') return send(503, { error: 'LATTICE_UNAVAILABLE' })
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' })
  response.write(`event: snapshot\ndata: ${JSON.stringify(snapshot(id))}\n\n`)
  const entry = [response, id]
  subscribers.add(entry)
  const heartbeat = setInterval(() => response.write(': hb\n\n'), 15000)
  request.on('close', () => { clearInterval(heartbeat); subscribers.delete(entry) })
})
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}` })))
