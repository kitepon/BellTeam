import { deliveryError } from './conversation-writer.mjs'
import { appendLines } from './machine-stream-file.mjs'
import { cloneMark, cloneName } from './direct-log-record.mjs'
import { deliveryTracking } from './delivery-tracking.mjs'
import { closeSync, fstatSync, openSync, readSync, watch } from 'node:fs'
import { mkdir, readFile as readText, stat } from 'node:fs/promises'
import { read as readFile } from 'node:fs'
import { promisify } from 'node:util'
import { dirname, basename } from 'node:path'
import { TimelineIndex } from './timeline-index.mjs'
import { contentOf } from './origin-reference.mjs'
import { CHECKPOINT_MIN_BYTES, CHECKPOINT_STEP_BYTES, loadCheckpoint, saveCheckpoint, tailHashOf } from './conversation-index-checkpoint.mjs'

const readAt = promisify(readFile)
const DIRECT = 'bellteam.direct-message.v1', INTERIM = 'bellteam.interim-word.v1', STATUS = 'bellteam.delivery-status.v1', SUMMARY = 'bellteam.delivery-summary.v1'
// The log is the store; memory keeps one small Ref per record and reads a body from the file when a row is drawn (history-store.md).
const ACTIVITY = 5, CHUNK = 8 << 20, BODIES = 2048, STRINGS = 10000
const strings = new Map()
// The same few ids, schemas and states repeat in every record; one string each, bounded so a stray value cannot grow the table.
const word = value => {
  if (typeof value !== 'string') return value
  const found = strings.get(value)
  if (found !== undefined) return found
  if (strings.size < STRINGS) strings.set(value, value)
  return value
}

export class ConversationStore {
  // machineRow(botId, rowId) -> {sender, at, text} | null: a machine seat's stream row can be quoted and forwarded (machine-stream.md).
  constructor({ logPath, onCorruption = logCorruption, machineRow = async () => null, machineRecent = async () => [], chunkBytes = CHUNK, indexPath = logPath.replace(/\.jsonl$/u, '') + '.index.json', checkpointMinBytes = CHECKPOINT_MIN_BYTES, checkpointStepBytes = CHECKPOINT_STEP_BYTES }) {
    this.indexPath = indexPath
    this.checkpointMinBytes = checkpointMinBytes; this.checkpointStepBytes = checkpointStepBytes
    this.chunkBytes = chunkBytes
    this.machineRecent = machineRecent
    this.machineRow = machineRow
    this.logPath = logPath
    this.onCorruption = onCorruption
    // Saved answers whose stream row retention moved away (chat-retention.md); ids are only ever added.
    this.movedPath = movedAnswersPath(logPath); this.moved = new Set(); this.movedSize = 0
    this.read = emptyRead(this.moved)
    this.observedSize = null
    this.queue = Promise.resolve()
    this.listeners = new Set()
    this.preview = null
  }
  // The whole-log reads below load every body; the callers that run per message use byId / durableQueued / turnEntries / forkEntries.
  async records() {
    const state = await this.snapshot()
    return state.entries.filter(ref => ref.schema === DIRECT).map(ref => record(state, ref))
  }
  async durableReceipts() {
    const state = await this.durableState()
    return state.entries.filter(ref => ref.schema === DIRECT && ref.durable).map(ref => resolveStatus(load(state, ref), state.statuses))
  }
  // Saved rows still waiting to be dispatched: the state is read from the status map, only these bodies are loaded.
  async durableQueued() {
    const state = await this.durableState()
    // The queued set is kept while records are applied (a drain asks per lane step); a requeued row is re-added, so restore the saved order.
    return [...state.queued].sort((a, b) => a.off - b.off)
      .map(ref => resolveStatus(load(state, ref), state.statuses))
  }
  // The saved rows of one delivery ID (durableReceipts for a single ID).
  async durableOf(deliveryId) {
    const state = await this.durableState()
    return (state.byDelivery.get(deliveryId) ?? []).filter(ref => ref.durable).map(ref => resolveStatus(load(state, ref), state.statuses))
  }
  async durableState() {
    await this.snapshot()
    // Preview rows without LF are display-only, never execution authority.
    return this.read
  }
  // The direct-message rows saved under one delivery ID, with their latest status (empty when there is none).
  async byId(deliveryId) {
    const state = await this.snapshot()
    return (state.byDelivery.get(deliveryId) ?? []).map(ref => record(state, ref))
  }
  // What a turn report reads: the rows of one Bot inside [startedAt, endedAt]. Times come from the index; only these bodies are loaded.
  async turnEntries(botId, startedAt, endedAt) {
    const state = await this.snapshot()
    return (state.byBot.get(botId) ?? []).filter(ref => ref.at >= startedAt && ref.at <= endedAt).map(ref => record(state, ref))
  }
  // Fork inquiries and their relays: the rows owedForkNotices / unsettledForkInquiries read.
  async forkEntries() {
    const state = await this.snapshot()
    return state.entries.filter(ref => ref.interest).map(ref => record(state, ref))
  }
  // Direct rows a process before `at` left running/steered: nothing in this process holds their callbacks (stream rows are the machine seat's own).
  async unsettledBefore(at) {
    const state = await this.snapshot()
    return state.entries.filter(ref => ref.schema === DIRECT && !ref.stream && ref.at < at
      && ['running', 'steered'].includes((state.statuses.get(ref.id) ?? ref).delivery)).map(ref => ref.id)
  }
  async deliveryAnchor({ deliveryId, target, context, contextId }) {
    await this.snapshot()
    const state = this.read
    const refs = state.byDelivery.get(deliveryId), record = refs?.length === 1 ? load(state, refs[0]) : null
    return record?.target === target && typeof record.from === 'string'
      && typeof record.message === 'string' && typeof record.at === 'string'
      ? { deliveryId, target, context, contextId } : null
  }
  async workInput(input) {
    await this.snapshot()
    const state = this.read
    const refs = state.byDelivery.get(input.deliveryId), record = refs?.length === 1 ? load(state, refs[0]) : null
    if (input.context !== 'direct' || input.contextId !== input.botId
      || record?.target !== input.botId || typeof record.from !== 'string' || typeof record.at !== 'string'
      || typeof record.message !== 'string' || !record.message.trim()) return null
    const status = (state.statuses.get(input.deliveryId) ?? record).delivery
    const label = ['running', 'steered', 'delivered', 'failed', 'stopped'].includes(status) ? status : ''
    // live-summary-input: the newest in-turn activity (tool calls, words) of this delivery follows the status; a port failure leaves the status alone.
    const live = (state.byBot.get(input.botId) ?? []).filter(ref => ref.schema === INTERIM && ref.at >= record.at).map(ref => load(state, ref))
      .filter(row => !row.kind && !row.seat).map(row => ({ at: row.at, text: row.text }))
    live.push(...await this.machineRecent(input.botId, record.at, ACTIVITY).catch(() => []))
    const lines = live.sort((a, b) => a.at.localeCompare(b.at)).slice(-ACTIVITY).map(row => '- ' + row.text.replace(/\s+/gu, ' ').trim().slice(0, 200))
    return { ...input, text: [...record.message].slice(0, 4000).join(''),
      progress: [label, ...lines].filter(Boolean).join('\n').slice(0, 1000) }
  }
  // reply.md "What can be quoted": an Owner<->Bot row or the Bot's in-turn words of this one conversation; anything else is null.
  async quoteSource(botId, id) {
    if (/^me-\d+-\d+$/u.test(id)) { const row = await this.machineRow(botId, id); return row ? { ...row, image: false } : null }
    const state = await this.snapshot()
    const rows = state.byDelivery.get(id), row = rows?.length === 1 ? load(state, rows[0]) : null
    if (row && ((row.from === 'user' && row.target === botId) || (row.from === botId && row.target === 'user')))
      return { sender: { id: row.from, ...(row.from_identity?.name ? { name: sourceName(row) } : {}), ...cloneMark(row.from_seat) }, at: row.at, text: row.message, image: row.image === true }
    const ref = state.interims.get(interimKey(botId, id)), words = ref ? load(state, ref) : null
    return words ? { sender: { id: botId, ...cloneMark(words.from_seat) }, at: words.at, text: words.text, image: false } : null
  }
  // forward.md "What can be forwarded": a row of this Bot's conversation (Owner, Bot, peer) or the Bot's in-turn words.
  async forwardSource(botId, id) {
    if (/^me-\d+-\d+$/u.test(id)) { const row = await this.machineRow(botId, id); return row ? { ...row, imageAssets: [] } : null }
    const state = await this.snapshot()
    const rows = state.byDelivery.get(id), row = rows?.length === 1 ? load(state, rows[0]) : null
    if (row && (row.from === botId || row.target === botId))
      return { sender: { id: row.from, ...(row.from_identity?.name ? { name: sourceName(row) } : {}), ...cloneMark(row.from_seat) }, at: row.at,
        text: contentOf(row), imageAssets: row.image_assets ?? (row.image_asset ? [row.image_asset] : []), fileAssets: row.file_assets ?? [], origin: row.origin }
    const ref = state.interims.get(interimKey(botId, id)), words = ref ? load(state, ref) : null
    return words ? { sender: { id: botId, ...cloneMark(words.from_seat) }, at: words.at, text: words.text, imageAssets: [] } : null
  }
  async entries() {
    const state = await this.snapshot()
    return state.entries.map(ref => record(state, ref))
  }
  snapshot() {
    const run = this.queue.then(async () => { await this.readMoved(); return this.readAppended() })
    this.queue = run.catch(() => {})
    return run
  }
  // A checkpoint (conversation-index-checkpoint.mjs) stands in for the records before its offset. Anything that does not match the log
  // exactly is ignored and the log is read in full.
  async restoreCheckpoint(fd, ino, size) {
    const value = await loadCheckpoint(this.indexPath)
    if (!value || value.ino !== ino || value.offset > size || value.offset < 1) return
    const same = await tailHashOf((buffer, position) => readAt(fd, buffer, 0, buffer.length, position).then(result => result.bytesRead), value.offset)
    if (same !== value.tailHash) return
    const state = this.read
    for (const [id, status] of value.statuses) state.statuses.set(id, status)
    for (const row of value.refs) addRef(state, new Ref(null, row, value.strings))
    for (const [id, text] of value.summaries) state.summaries.set(id, text)
    state.offset = value.offset; state.lines = value.lines; state.checkpointOffset = value.offset
    state.corrupt = value.corrupt
    for (const diagnostic of value.corrupt) { try { Promise.resolve(this.onCorruption(Object.freeze({ ...diagnostic }))).catch(() => logCorruption(diagnostic)) } catch { logCorruption(diagnostic) } }
  }

  // After a read that left the index CHECKPOINT_STEP_BYTES past the last checkpoint (and past the minimum size), write a new one in the
  // background. A failed write costs nothing but the next start's time; another process may write the same file (the rename is whole).
  saveCheckpointLater(fd) {
    const read = this.read
    if (!this.indexPath || this.checkpointing || read.offset < this.checkpointMinBytes || read.offset - (read.checkpointOffset ?? 0) < this.checkpointStepBytes) return
    this.checkpointing = true
    const snapshot = { ino: read.ino, offset: read.offset, lines: read.lines, corrupt: [...read.corrupt], statuses: [...read.statuses], summaries: [...read.summaries], refs: read.entries.slice() }
    tailHashOf((buffer, position) => readAt(fd, buffer, 0, buffer.length, position).then(result => result.bytesRead), snapshot.offset)
      .then(tailHash => tailHash && saveCheckpoint(this.indexPath, { ...snapshot, tailHash }, { stillCurrent: () => this.read === read }))
      .then(done => { if (done) read.checkpointOffset = snapshot.offset })
      .catch(() => {})
      .finally(() => { this.checkpointing = false })
  }

  async readMoved() {
    let size
    try { size = (await stat(this.movedPath)).size } catch (error) { if (error.code === 'ENOENT') return; throw error }
    if (size === this.movedSize) return
    const held = this.moved.size
    for (const line of (await readText(this.movedPath, 'utf8')).split('\n')) {
      try { this.moved.add(JSON.parse(line)) } catch { /* an empty line, or one a host stop cut: the next run writes it again */ }
    }
    this.movedSize = size
    if (this.moved.size === held) return
    this.read.views.clear(); this.preview = null
    this.changed({ all: true })
  }

  async readAppended() {
    let info
    try { info = await stat(this.logPath, { bigint: true }) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      if (this.observedSize !== null) this.changed({ all: true })
      this.observedSize = null; this.preview = null
      retire(this.read.reader)
      return this.read = emptyRead(this.moved)
    }
    {
      const size = Number(info.size), ino = `${info.dev}:${info.ino}`, mtimeMs = Number(info.mtimeMs)
      const signature = `${info.mtimeNs}:${info.ctimeNs}`
      const reset = ino !== this.read.ino || (this.observedSize !== null && size < this.observedSize)
        || (size === this.observedSize && signature !== this.read.signature)
      this.observedSize = size
      if (reset) {
        retire(this.read.reader)
        this.read = { ...emptyRead(this.moved), ino, mtimeMs, signature }
        this.preview = null
        this.changed({ all: true })
      }
      const fd = this.read.reader.open(this.logPath)
      if (reset && this.indexPath) await this.restoreCheckpoint(fd, ino, size)
      const onCorruption = diagnostic => {
        this.read.corrupt.push(diagnostic)
        // 診断先の失敗や未終端Promiseで、有効な履歴の読取りを止めない。
        try { Promise.resolve(this.onCorruption(diagnostic)).catch(() => logCorruption(diagnostic)) }
        catch { logCorruption(diagnostic) }
      }
      // The new bytes are read and applied one chunk of whole lines at a time, so a first read of a large log never holds it all.
      let want = this.chunkBytes, previewChanged = false, first = true, changed = false
      const bots = new Set(); let all = false
      while (this.read.offset < size) {
        const buffer = Buffer.alloc(Math.min(want, size - this.read.offset))
        const { bytesRead } = await readAt(fd, buffer, 0, buffer.length, this.read.offset)
        const complete = bytesRead ? buffer.lastIndexOf(0x0a, bytesRead - 1) + 1 : 0
        if (!complete) {
          // A line longer than the chunk: read a larger one. No LF to the end of the file is the tail.
          if (this.read.offset + bytesRead < size && bytesRead === buffer.length) { want *= 2; continue }
          break
        }
        if (first) previewChanged = Boolean(this.preview) && buffer.toString('utf8', 0, buffer.indexOf(0x0a)) !== this.preview.text
        first = false
        const { records, lines } = parseRecords(buffer.subarray(0, complete), this.read, onCorruption)
        // After a reset the whole index was announced (all: true); a first read does not work out who changed.
        const change = applyRecords(records, this.read, !reset)
        this.read.offset += complete
        this.read.lines += lines
        this.preview = null
        if (records.length && !reset) { changed = true; change.botIds.forEach(id => bots.add(id)); all ||= change.all }
      }
      if (changed || previewChanged) this.changed({ botIds: [...bots], all: all || previewChanged })
      this.read.mtimeMs = mtimeMs; this.read.signature = signature
      this.saveCheckpointLater(fd)
      if (this.read.offset === size) return this.read
      const tail = Buffer.alloc(size - this.read.offset)
      const { bytesRead: tailBytes } = await readAt(fd, tail, 0, tail.length, this.read.offset)
      const rest = tail.toString('utf8', 0, tailBytes)
      let value
      try { value = JSON.parse(rest) } catch { return this.read }
      validateRecord(value, this.read.lines + 1)
      // JSONとして完結していても、改行なしの末尾は暫定表示とする。
      // 内容が同じ間は表示を再利用し、確定した行へ二重に追加しない。
      if (this.preview?.text !== rest || this.preview.base !== this.read) {
        const state = cloneRead(this.read)
        applyRecords([{ record: value, off: this.read.offset, len: Buffer.byteLength(rest) }], state)
        this.preview = { text: rest, base: this.read, state }
        this.changed(changeFor([{ record: value }], this.read))
      }
      return this.preview.state
    }
  }
  // seat: 'main' or a cloneId (clone-chat.md "Log filter"); paging counts only the matching rows.
  async timelineView(botId, seat) {
    const state = await this.snapshot()
    if (!seat) return botView(state, botId).index
    // shortcut: built per request over the Bot's whole list; cache it beside botView if a seat page gets slow.
    const shown = (state.byBot.get(botId) ?? []).filter(ref => listed(state, ref) && inSeat(ref, botId, seat))
    return new TimelineIndex(shown, shown, ref => display(load(state, ref), botId, state.statuses, state.summaries))
  }
  // Whether this Bot already has the interim row id (recordCloneTurn saves one row per id).
  async hasInterim(botId, id) {
    return (await this.snapshot()).interims.has(interimKey(botId, id))
  }
  async timeline(botId) {
    const state = await this.snapshot(), view = botView(state, botId)
    // Not kept: each call reads the rows it returns (the old API's whole list) and lets them go.
    return (state.byBot.get(botId) ?? []).filter(ref => listed(state, ref)).map(key => view.index.get(key))
  }
  async timelineViews(botIds) {
    const state = await this.snapshot()
    return new Map(botIds.map(id => [id, botView(state, id).index]))
  }
  // room-v2: the member rows a just-saved record shows or changes (a status record redraws its delivery's rows), drawn as the Bot's own chat draws them.
  async rowsOf(record) {
    const state = await this.snapshot(), out = []
    const refs = record.schema === STATUS || record.schema === SUMMARY ? state.byDelivery.get(record.delivery_id) ?? []
      : record.schema === INTERIM ? [state.interims.get(interimKey(record.bot, record.id))].filter(Boolean)
        : (state.byDelivery.get(record.delivery_id) ?? []).slice(-1)
    for (const ref of refs) if (listed(state, ref)) for (const bot of participants(ref)) out.push({ botId: bot, item: display(load(state, ref), bot, state.statuses, state.summaries) })
    return out
  }
  changed(change) {
    for (const listener of this.listeners) listener({ topics: ['timeline'], botIds: [], roomIds: [], all: false, ...change })
  }
  async watch(onChange) {
    await mkdir(dirname(this.logPath), { recursive: true })
    const filename = basename(this.logPath)
    const watcher = watch(dirname(this.logPath), (_event, changed) => {
      if (changed == null || changed === filename || changed === basename(this.movedPath)) this.snapshot().catch(() => this.changed({ all: true }))
    })
    watcher.on('error', () => this.changed({ all: true }))
    this.listeners.add(onChange)
    // 初回の読取は別の利用箇所が先に行う場合もある。再構築時は全体へ通知し、
    // クライアントも初回・再接続のreadyごとに全体を照合する。
    return () => { this.listeners.delete(onChange); watcher.close() }
  }
}

const sourceName = row => row.from_seat?.kind === 'clone' ? cloneName(row.from_identity.name, row.from_seat.number) : row.from_identity.name

function messageItem(record, direction) {
  return {
    id: record.delivery_id,
    kind: 'message',
    direction,
    at: record.at,
    message: record.message,
    image: record.image === true,
    ...(record.image_count ? { image_count: record.image_count } : {}),
    imageAsset: record.image_asset ?? null,
    imageAssets: record.image_assets ?? [],
    ...(record.seat ? { seat: record.seat } : {}),
    // A clone's row to the Owner names itself; a room draws its header from sender.
    ...(direction === 'incoming' && record.from_seat?.kind === 'clone' && record.from_identity?.name
      ? { sender: { id: record.from, name: cloneName(record.from_identity.name, record.from_seat.number) } } : {}),
    ...(record.from_seat ? { from_seat: record.from_seat } : {}),
    ...(record.to_seat ? { to_seat: record.to_seat } : {}),
    ...(record.room_send ? { room_send: record.room_send } : {}),
    delivery: record.delivery ?? 'delivered',
    ...(deliveryError(record.delivery, record.delivery_error) ? { delivery_error: deliveryError(record.delivery, record.delivery_error) } : {}),
    ...(deliveryTracking(record.delivery, record.delivery_tracking) ? { deliveryTracking: deliveryTracking(record.delivery, record.delivery_tracking) } : {}),
    ...(record.steered === true ? { steered: true } : {}),
    ...(record.reply_to ? { reply_to: record.reply_to } : {}),
    ...(record.origin ? { origin: record.origin } : {}),
    ...(record.file_assets ? { file_assets: record.file_assets, file_count: record.file_assets.length } : {}),
  }
}

// 合間の言葉はBotの発言と同じ吹き出しで出す。ラベルは付けない。
// 通知で始まったターンの最終回答（kind=answer）は、開始元に関係なくOwnerへの返信として出す。
function interimItem(record) {
  return {
    id: record.id,
    kind: record.kind === 'answer' ? 'message' : 'interim',
    direction: 'incoming',
    at: record.at,
    message: record.text,
    image: false,
    imageAsset: null,
    delivery: 'delivered',
    ...(record.code ? { code: record.code } : {}),
    ...(record.seat ? { seat: record.seat } : {}),
    ...(record.from_seat?.kind === 'clone' && record.from_identity?.name
      ? { sender: { id: record.bot, name: cloneName(record.from_identity.name, record.from_seat.number) } } : {}),
    ...(record.from_seat ? { from_seat: record.from_seat } : {}),
    ...(record.to_seat ? { to_seat: record.to_seat } : {}),
  }
}

function peerItem(record, direction, peer, requestSummary) {
  const identity = direction === 'sent' ? record.target_identity : record.from_identity
  const clone = direction === 'received' && record.from_seat?.kind === 'clone' && identity?.name
  return {
    id: record.delivery_id,
    kind: 'peer',
    direction,
    at: record.at,
    peer,
    peerName: clone ? cloneName(identity.name, record.from_seat.number) : identity?.name ?? peer,
    peerPosition: identity?.position ?? '',
    peerRole: identity?.role ?? '',
    message: record.message,
    image: record.image === true,
    ...(record.image_count ? { image_count: record.image_count } : {}),
    imageAsset: record.image_asset ?? null,
    imageAssets: record.image_assets ?? [],
    ...(record.seat ? { seat: record.seat } : {}),
    ...(record.from_seat ? { from_seat: record.from_seat } : {}),
    ...(record.to_seat ? { to_seat: record.to_seat } : {}),
    delivery: record.delivery ?? 'delivered',
    ...(deliveryError(record.delivery, record.delivery_error) ? { delivery_error: deliveryError(record.delivery, record.delivery_error) } : {}),
    ...(deliveryTracking(record.delivery, record.delivery_tracking) ? { deliveryTracking: deliveryTracking(record.delivery, record.delivery_tracking) } : {}),
    ...(record.steered === true ? { steered: true } : {}),
    ...(requestSummary ? { requestSummary } : {}),
  }
}

function emptyRead(moved) {
  return { moved, ino: null, mtimeMs: null, offset: 0, lines: 0, corrupt: [], checkpointOffset: 0, entries: [], statuses: new Map(), summaries: new Map(), byBot: new Map(), byDelivery: new Map(), interims: new Map(), queued: new Set(), views: new Map(), reader: new Reader() }
}
// One small index row per saved record; the body stays in the file at [off, off + len).
class Ref {
  constructor(record, off, len) {
    if (record === null) { restoreRef(this, off, len); return } // restored from a checkpoint (off = the row, len = its string table)
    const direct = record.schema === DIRECT, fork = record.seat?.kind === 'fork'
    this.schema = word(record.schema)
    this.id = record.schema === INTERIM ? record.id : record.delivery_id
    this.at = record.at
    this.from = word(record.from); this.target = word(record.target); this.bot = word(record.bot)
    this.stream = record.stream === true
    this.durable = direct && record.durable_receipt === true
    this.delivery = word(record.delivery)
    this.interest = fork || (direct && typeof record.in_reply_to === 'string')
    this.fromClone = word(record.from_seat?.kind === 'clone' ? record.from_seat.clone_id : undefined)
    this.toClone = word(record.to_seat?.kind === 'clone' ? record.to_seat.clone_id : undefined)
    this.off = off; this.len = len
  }
}
// Same fields in the same order as the constructor above, so restored and parsed Refs share one object shape.
function restoreRef(ref, row, strings) {
  const at = index => index === -1 ? undefined : strings[index], flags = row[7]
  ref.schema = at(row[0]); ref.id = row[1]; ref.at = row[2]
  ref.from = at(row[3]); ref.target = at(row[4]); ref.bot = at(row[5])
  ref.stream = (flags & 1) !== 0; ref.durable = (flags & 2) !== 0
  ref.delivery = at(row[6])
  ref.interest = (flags & 4) !== 0
  ref.off = row[8]; ref.len = row[9]
  ref.fromClone = at(row[10]); ref.toClone = at(row[11])
}
// The file is read through one descriptor per file generation; a replaced file's descriptor closes a minute after its state is dropped.
class Reader {
  constructor() { this.fd = null; this.closed = false; this.bodies = new Map() }
  open(path) { return this.fd ??= openSync(path, 'r') }
}
function retire(reader) {
  if (reader?.fd == null) return
  const fd = reader.fd
  setTimeout(() => { reader.closed = true; try { closeSync(fd) } catch { /* already closed */ } }, 60000).unref()
}
const invalid = reason => Object.assign(new Error(`MESSAGE_LOG_INVALID: ${reason}`), { code: 'MESSAGE_LOG_INVALID' })
// The saved record of a Ref, read from the file (the last BODIES bodies are kept). A body that no longer matches its Ref means the file moved under us.
function load(state, ref) {
  const reader = state.reader, kept = reader.bodies.get(ref.off)
  if (kept) { reader.bodies.delete(ref.off); reader.bodies.set(ref.off, kept); return kept }
  if (reader.fd === null || reader.closed) throw invalid('log closed')
  const buffer = Buffer.alloc(ref.len)
  if (readSync(reader.fd, buffer, 0, ref.len, ref.off) !== ref.len) throw invalid('log moved')
  let value
  try { value = JSON.parse(buffer.toString('utf8')) } catch { throw invalid('log moved') }
  if ((value.schema === INTERIM ? value.id : value.delivery_id) !== ref.id || value.at !== ref.at) throw invalid('log moved')
  reader.bodies.set(ref.off, value)
  if (reader.bodies.size > BODIES) reader.bodies.delete(reader.bodies.keys().next().value)
  return value
}
const record = (state, ref) => {
  const value = load(state, ref)
  return ref.schema === DIRECT && state.statuses.has(ref.id) ? resolveStatus(value, state.statuses) : value
}
const interimKey = (bot, id) => `${bot}\0${id}`
// Directional per viewed Bot: one peer row is listed for both Bots, and the other Bot's clone is this Bot's main.
function inSeat(ref, bot, seat) {
  const clones = (ref.schema === INTERIM ? [ref.bot === bot && ref.fromClone]
    : [ref.from === bot && ref.fromClone, ref.target === bot && ref.toClone]).filter(Boolean)
  return seat === 'main' ? !clones.length : clones.includes(seat)
}
function participants(record) {
  return record.schema === 'bellteam.interim-word.v1' ? [record.bot]
    : [...new Set([record.from, record.target].filter(id => id !== 'user'))]
}
function resolveStatus(record, statuses) {
  const status = statuses.get(record.delivery_id) ?? record
  const { delivery_tracking: _tracking, delivery_error: _error, steered: _steered, ...original } = record
  const tracking = deliveryTracking(status.delivery, status.delivery_tracking)
  const error = deliveryError(status.delivery, status.delivery_error)
  return { ...original, delivery: status.delivery, ...(error ? { delivery_error: error } : {}), ...(tracking ? { delivery_tracking: tracking } : {}),
    ...(status.delivery === 'delivered' && status.steered === true ? { steered: true } : {}) }
}
// A machine seat's final answer is saved for the turn's result, export and push but the stream row is the one drawn (machine-stream.md);
// once retention has moved that row away, the saved answer is drawn (chat-retention.md).
const listed = (state, ref) => ref.stream !== true || state.moved.has(ref.id)
export const movedAnswersPath = logPath => logPath.replace(/\.jsonl$/u, '') + '.moved-answers.jsonl'
export const markMovedAnswers = (logPath, ids) => appendLines(movedAnswersPath(logPath), ids.map(id => JSON.stringify(id)).join('\n') + '\n')
// The same row the Bot page draws for a saved answer, for the room logs.
export const answerItem = record => messageItem(record, 'incoming')
function display(record, bot, statuses, summaries = new Map()) {
  if (record.schema === INTERIM) return interimItem(record)
  const value = resolveStatus(record, statuses)
  if (record.from === 'user' && record.target === bot) return messageItem(value, 'outgoing')
  if (record.from === bot && record.target === 'user') return messageItem(value, 'incoming')
  const summary = summaries.get(record.delivery_id)
  if (record.from === bot && record.target !== 'user') return peerItem(value, 'sent', record.target, summary)
  return peerItem(value, 'received', record.from, summary)
}
// A Bot's rows are listed by Ref; the index draws a row (reads its body) only when a page, a cursor or the newest row asks for it.
function botView(state, bot) {
  if (!state.views.has(bot)) {
    const shown = (state.byBot.get(bot) ?? []).filter(ref => listed(state, ref))
    state.views.set(bot, { index: new TimelineIndex(shown, shown, ref => display(load(state, ref), bot, state.statuses, state.summaries)) })
  }
  return state.views.get(bot)
}
function changeFor(items, state) {
  const bots = new Set(); let all = false
  for (const { record } of items) {
    if (record.schema === STATUS || record.schema === SUMMARY) {
      const originals = state.byDelivery.get(record.delivery_id)
      if (!originals?.length) all = true
      for (const original of originals ?? []) for (const bot of participants(original)) bots.add(bot)
    } else for (const bot of participants(record)) bots.add(bot)
  }
  return { botIds: [...bots], all }
}
// items: { record, off, len } as read from the file; a status record only updates the latest-status map.
function applyRecords(items, state, notify = true) {
  for (const { record: value, off, len } of items) {
    if (value.schema === SUMMARY) {
      // once per delivery: the first summary wins
      if (!state.summaries.has(value.delivery_id)) state.summaries.set(value.delivery_id, value.request_summary)
      for (const original of state.byDelivery.get(value.delivery_id) ?? []) {
        for (const bot of participants(original)) {
          const view = state.views.get(bot)
          if (view && listed(state, original)) view.index.set(original, original)
        }
      }
    } else if (value.schema === STATUS) {
      const { delivery, delivery_error, delivery_tracking, steered } = value
      state.statuses.set(value.delivery_id, { delivery, delivery_error, delivery_tracking, steered })
      for (const original of state.byDelivery.get(value.delivery_id) ?? []) {
        trackQueued(state, original)
        for (const bot of participants(original)) {
          const view = state.views.get(bot)
          if (view && listed(state, original)) view.index.set(original, original)
        }
      }
    } else addRef(state, new Ref(value, off, len))
  }
  return notify ? changeFor(items, state) : { botIds: [], all: false }
}
function addRef(state, ref) {
  state.entries.push(ref)
  if (ref.schema === DIRECT) {
    if (!state.byDelivery.has(ref.id)) state.byDelivery.set(ref.id, [])
    state.byDelivery.get(ref.id).push(ref)
    trackQueued(state, ref)
  } else if (!state.interims.has(interimKey(ref.bot, ref.id))) state.interims.set(interimKey(ref.bot, ref.id), ref)
  // The same Bots as participants(ref), without an array and a Set per record (the first read of a large log calls this for every record).
  if (ref.schema === INTERIM) link(state, ref, ref.bot)
  else {
    if (ref.from !== 'user') link(state, ref, ref.from)
    if (ref.target !== 'user' && ref.target !== ref.from) link(state, ref, ref.target)
  }
}
function trackQueued(state, ref) {
  if (!ref.durable) return
  if ((state.statuses.get(ref.id) ?? ref).delivery === 'queued') state.queued.add(ref)
  else state.queued.delete(ref)
}
function link(state, ref, bot) {
  let list = state.byBot.get(bot)
  if (!list) state.byBot.set(bot, list = [])
  list.push(ref)
  const view = state.views.size ? state.views.get(bot) : undefined
  if (view && listed(state, ref)) view.index.set(ref, ref)
}
function validateRecord(record, line) {
  if (record?.schema === 'bellteam.direct-message.v1' || record?.schema === 'bellteam.interim-word.v1' || record?.schema === 'bellteam.delivery-summary.v1'
    || (record?.schema === 'bellteam.delivery-status.v1' && ['queued', 'dispatching', 'unknown', 'running', 'steered', 'delivered', 'failed', 'stopped'].includes(record.delivery))) return
  throw new Error(`MESSAGE_LOG_INVALID: line ${line}`)
}
function logCorruption(diagnostic) { console.error(JSON.stringify(diagnostic)) }
function parseRecords(buffer, state, onCorruption) {
  const records = []; let lines = 0, start = 0
  for (let end = buffer.indexOf(0x0a); end !== -1; end = buffer.indexOf(0x0a, start)) {
    const bytes = buffer.subarray(start, end), line = state.lines + ++lines
    if (bytes.length) {
      let record, reason
      // A NUL never parses as JSON, so it is looked for only after a parse failure (same reasons as before, one scan less per line).
      try { record = JSON.parse(bytes.toString('utf8')) } catch { reason = bytes.includes(0) ? 'nul' : 'syntax' }
      if (!reason) {
        try { validateRecord(record, line) } catch { reason = 'schema' }
      }
      if (reason) onCorruption(Object.freeze({ code: 'MESSAGE_LOG_INVALID', line, offset: state.offset + start, length: bytes.length, reason }))
      else records.push({ record, off: state.offset + start, len: bytes.length })
    }
    start = end + 1
  }
  return { records, lines }
}
function cloneRead(source) {
  const state = { ...emptyRead(source.moved), ino: source.ino, mtimeMs: source.mtimeMs, offset: source.offset, reader: source.reader }
  state.statuses = new Map(source.statuses); state.summaries = new Map(source.summaries); state.lines = source.lines
  for (const ref of source.entries) addRef(state, ref)
  return state
}
