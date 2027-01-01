// 表示行の索引はプロセス内にだけ持ち、ページは返す行だけを配列へ写す。
// 旧APIが返す全行の配列は、返した後に書き換えない。
// load(key) を渡すと遅延の索引になる: 行は key・時刻・IDだけを持ち、表示する行（item）は読んだ時に作る。
// 作った行は直近 RECENT 件だけ残し、状態が変わった行は touch(key) で捨てる（history-store.md）。
const RECENT = 256
export class TimelineIndex {
  constructor(items = [], keys = items.map(() => Symbol()), load = null) {
    this.load = load
    this.recent = new Set()
    this.nodes = items.map((item, n) => ({ key: keys[n], item: load ? null : item, at: item.at, id: item.id, order: n })).sort(compareTime)
    this.positions = new Map()
    this.ids = new Map()
    this.nextOrder = items.length
    this.revision = 0
    this.cached = null
    this.nodes.forEach((node, index) => {
      this.positions.set(node.key, index)
      if (!this.ids.has(node.id)) this.ids.set(node.id, index)
    })
  }
  get length() { return this.nodes.length }
  value(node) {
    if (node && !node.item && this.load) {
      node.item = this.load(node.key)
      this.remember(node)
    }
    return node?.item
  }
  remember(node) {
    this.recent.add(node)
    if (this.recent.size > RECENT) { const old = this.recent.values().next().value; this.recent.delete(old); old.item = null }
  }
  // A lazy row whose item the caller has just parsed: keep it as drawn, so the next read does not parse it again.
  prime(key, item) {
    const node = this.load && this.nodes[this.positions.get(key)]
    if (!node) return
    this.recent.delete(node); node.item = item; this.remember(node)
  }
  get(key) { const index = this.positions.get(key); return index === undefined ? undefined : this.value(this.nodes[index]) }
  at(index) { return this.value(this.nodes.at(index)) }
  indexOfId(id) { return this.ids.get(id) ?? -1 }
  // A lazy row whose saved status changed: the next read draws it again.
  touch(key) {
    const node = this.nodes[this.positions.get(key)]
    if (!node) return
    node.item = null; this.recent.delete(node)
    this.revision++
    this.cached = null
  }
  set(key, item) {
    const previous = this.positions.get(key)
    if (previous !== undefined) {
      const node = this.nodes[previous]
      if (this.load && node.id === item.id && !compareTime(node, item)) return this.touch(key)
      if (node.item === item) return
      if (node.id === item.id && !compareTime(node, item)) { node.item = item; this.revision++; this.cached = null; return }
    }
    this.setMany([[key, item]])
  }
  // Append, move or replace rows. Rows before the earliest position a change can reach keep their positions, so only that suffix is
  // ordered and numbered again: a late row near the end of a 600k-row room must not rebuild the whole index (conversation child ack timeout).
  setMany(entries) {
    if (!entries.length) return
    let from = this.length
    for (const [key, item] of entries) {
      const previous = this.positions.get(key)
      if (previous !== undefined) from = Math.min(from, previous)
      // 同時刻の行は追記順を保ち、安定ソートする従来のArray.sortと揃える。
      from = Math.min(from, this.insertion(item.at, previous === undefined ? Infinity : this.nodes[previous].order))
    }
    const renamed = []
    for (const [key, item] of entries) {
      const previous = this.positions.get(key)
      const node = previous === undefined ? null : this.nodes[previous]
      if (node) {
        if (node.id !== item.id) renamed.push(node.id)
        Object.assign(node, { item: this.load ? null : item, at: item.at, id: item.id }); this.recent.delete(node)
      } else {
        this.positions.set(key, this.nodes.length)
        this.nodes.push({ key, item: this.load ? null : item, at: item.at, id: item.id, order: this.nextOrder++ })
      }
    }
    const tail = this.nodes.slice(from).sort((a, b) => compareTime(a, b) || a.order - b.order)
    for (const id of renamed) if (this.ids.get(id) >= from) this.ids.delete(id)
    // From the end, so that an id held by several rows ends at its first position; a first position before `from` stays.
    for (let i = this.length - 1; i >= from; i--) {
      const node = this.nodes[i] = tail[i - from]
      this.positions.set(node.key, i)
      if (!(this.ids.get(node.id) < from)) this.ids.set(node.id, i)
    }
    this.revision++
    this.cached = null
  }
  // The first position holding a row that sorts after (at, order).
  insertion(at, order) {
    let low = 0, high = this.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if ((compareTime(this.nodes[mid], { at }) || this.nodes[mid].order - order) <= 0) low = mid + 1
      else high = mid
    }
    return low
  }
  // A lazy index does not keep the list: each call draws every row it returns.
  snapshot() { return this.load ? this.nodes.map(node => this.value(node)) : this.cached ??= this.nodes.map(node => node.item) }
  // Keep only the rows `keep` accepts (a window that moves up: heap-oom-n102-machine-stream-window).
  retain(keep) {
    const nodes = this.nodes.filter(node => keep(this.value(node)))
    if (nodes.length === this.nodes.length) return
    this.nodes = nodes
    this.positions.clear(); this.ids.clear()
    nodes.forEach((node, index) => {
      this.positions.set(node.key, index)
      if (!this.ids.has(node.id)) this.ids.set(node.id, index)
    })
    this.revision++
    this.cached = null
  }
}

// list_messages / list_room_messages: one page from the newest end (moved from the MCP tool so the conversation child can cut a room page).
export const LIST_DEFAULT_LIMIT = 100, LIST_MAX_LIMIT = 500
export const roomPeerOf = item => item?.direction === 'outgoing' ? 'user' : item?.bot?.id ?? item?.botId
// RoomTimeline keeps the peer on its Ref, so a filtered scan reads no row body; a plain index falls back to the row.
export const roomRowPeer = (index, node) => node.key?.peer ?? roomPeerOf(index.value(node))
export function newestPage(index, { limit = LIST_DEFAULT_LIMIT, before, since, peer }, rowPeer) {
  const end = before === undefined ? index.length : Math.max(0, index.indexOfId(before))
  const cap = Math.min(LIST_MAX_LIMIT, limit)
  if (since === undefined && peer === undefined) {
    const start = Math.max(0, end - cap)
    const items = []
    for (let i = start; i < end; i++) items.push(index.at(i))
    return { items, has_more: start > 0 }
  }
  const floor = since === undefined ? -Infinity : Date.parse(since)
  if (Number.isNaN(floor)) throw new Error('TOOL_ARGUMENT_INVALID: since')
  const hits = []
  let has_more = false
  // Rows are in time order, so the scan stops at the first row older than since.
  for (let i = end - 1; i >= 0; i--) {
    const node = index.nodes[i]
    if (Date.parse(node.at) < floor) break
    if (peer !== undefined && rowPeer(index, node) !== peer) continue
    if (hits.length === cap) { has_more = true; break }
    hits.push(i)
  }
  return { items: hits.reverse().map(i => index.at(i)), has_more }
}

export const compareTime = (a, b) => (a.at ?? '').localeCompare(b.at ?? '')
const earlier = (sources, a, b) => compareTime(sources[a.source].at(a.index), sources[b.source].at(b.index)) || a.source - b.source || a.index - b.index

// 時刻順の履歴・秘密入力依頼・質問を結合し、カーソルのIDは各列の索引で探す。
// 同時刻では履歴、秘密入力依頼、質問の順を保つ。
// a471-page-size-scrollback: one page may hold up to 1000 rows (machine seats write many rows; apps read 100 / 500).
export const PAGE_LIMIT_MAX = 1000
export const pageLimit = value => Math.min(PAGE_LIMIT_MAX, Math.max(1, Number(value) || 10))

// skipped: the number of older rows the parent left out of the sources (a471-page-request-bound); they are all older than the page.
export function timelinePage(sources, url, skipped = 0) {
  const limit = pageLimit(url.searchParams.get('limit'))
  const after = url.searchParams.get('after'), before = url.searchParams.get('before')
  const cursor = id => {
    let found = null
    sources.forEach((source, n) => {
      const index = source.indexOfId(id)
      const candidate = { source: n, index }
      if (index >= 0 && (!found || earlier(sources, candidate, found) < 0)) found = candidate
    })
    return found
  }
  const target = after ? cursor(after) : before ? cursor(before) : null
  const starts = sources.map(() => 0), ends = sources.map(source => source.length)
  if (target) sources.forEach((source, n) => {
    let low = 0, high = source.length
    while (low < high) {
      const mid = (low + high) >>> 1
      const order = earlier(sources, { source: n, index: mid }, target)
      if (order < 0 || (after && order === 0)) low = mid + 1
      else high = mid
    }
    if (after) starts[n] = low
    else ends[n] = low
  })
  const allAfter = Boolean(after && target)
  const total = ends.reduce((sum, end, n) => sum + end - starts[n], 0)
  // 従来の未知afterはslice(-limit)を使い、負の添字の端数を0の方向へ丸める。
  // 通常/beforeのslice(end-limit, end)とは、整数化する向きが異なる。
  const take = after && !target ? Math.trunc(limit) : limit
  const count = allAfter ? total : Math.min(take, total)
  const items = mergeItems(sources, starts, ends, allAfter, count)
  const older = after ? 0 : skipped
  // 従来のafterは、未知のカーソルの場合も前ページの有無をfalseで返す。
  return { items, has_more: after ? false : total + older > count, ...(after ? {} : { remaining_before: total + older - items.length }) }
}

// keep: only rows it accepts count (a room preview skips the folded machine rows).
// The room list preview is a chat row, never a folded tool line (the room log carries every machine row).
export const roomPreviewRow = item => item.kind !== 'machine_event' || item.machine_event?.display === 'show'
export function recentTimeline(sources, keep = () => true) {
  let last = null
  sources.forEach(source => {
    for (let i = source.length - 1; i >= 0; i--) {
      const item = source.at(i)
      if (!keep(item)) continue
      if (!last || compareTime(last, item) <= 0) last = item
      break
    }
  })
  return last
}
export function fullTimeline(sources) {
  return mergeItems(sources, sources.map(() => 0), sources.map(source => source.length), true, sources.reduce((sum, source) => sum + source.length, 0))
}
function mergeItems(sources, starts, ends, forward, count) {
  const indexes = forward ? [...starts] : ends.map(end => end - 1)
  const items = []
  for (let i = 0; i < count; i++) {
    let best = null
    sources.forEach((_source, n) => {
      const index = indexes[n]
      if (index < starts[n] || index >= ends[n]) return
      const candidate = { source: n, index }
      if (!best || (forward ? earlier(sources, candidate, best) < 0 : earlier(sources, candidate, best) > 0)) best = candidate
    })
    items.push(sources[best.source].at(best.index))
    indexes[best.source] += forward ? 1 : -1
  }
  if (!forward) items.reverse()
  return items
}

// machine-stream.md "One read by id": one `ids` read names at most this many rows (the apps send more in several reads).
export const PAGE_IDS_MAX = 50
// The saved message rows with these ids, each once and oldest first, one index lookup per id.
// An id the index does not hold is absent; so is a machine row (a room log holds them, and they carry no delivery).
export const rowsByIds = (index, ids) => [...new Set(ids.map(id => index.indexOfId(id)).filter(position => position >= 0))]
  .sort((a, b) => a - b).map(position => index.at(position)).filter(item => item.kind !== 'machine_event')

// Card bodies stay in the parent; source/index refer to its captured card snapshot.
export function conversationHistoryPage(base, { query, cards, skipped = [] }) {
  const references = new Map()
  const sources = [base, ...cards.map((rows, n) => new TimelineIndex(rows.map((row, index) => {
    const item = { ...row }
    references.set(item, { source: n + 1, index })
    return item
  })))]
  const url = { searchParams: new URLSearchParams(Object.entries(query).filter(([, value]) => value !== null)) }
  const page = timelinePage(sources, url, skipped.reduce((sum, count) => sum + count, 0))
  return { ...page, items: page.items.map(item => references.get(item) ?? { source: 0, item }) }
}

// a471-page-request-bound: the cards of one extra source that can fall inside the page, so the request to the child
// does not grow with the stream. rows are time ordered. hint = the `at` of the cursor row (before_at / after_at).
// Without a hint the whole list is returned (old apps, unknown cursor): same as before, the read waits for the large-body slot.
export function cardWindow(rows, { limit, before, after, hint }) {
  const size = Math.ceil(pageLimit(limit))
  const first = at => { let low = 0, high = rows.length; while (low < high) { const mid = (low + high) >>> 1; if ((rows[mid].at ?? '').localeCompare(at) < 0) low = mid + 1; else high = mid } return low }
  const past = at => { let low = 0, high = rows.length; while (low < high) { const mid = (low + high) >>> 1; if ((rows[mid].at ?? '').localeCompare(at) <= 0) low = mid + 1; else high = mid } return low }
  const slice = (start, end) => ({ rows: rows.slice(start, end), skipped: start })
  if (!before && !after) return slice(Math.max(0, rows.length - size), rows.length)
  const own = rows.findIndex(row => row.id === (before ?? after))
  const at = own >= 0 ? rows[own].at : hint
  if (typeof at !== 'string' || !at) return slice(0, rows.length)
  // ties of the cursor time stay in (they sort before or after the cursor by source), so the window starts a full page before the first of them
  if (after) return slice(first(at), rows.length)
  return slice(Math.max(0, first(at) - size), past(at))
}
