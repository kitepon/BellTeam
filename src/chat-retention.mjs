// The `chat` data owner of the retention run (conversation/chat-retention.md). One item: one UTC day of every Bot's machine-stream
// records with the room log rows drawn from them. Removing cuts those rows out of whole room logs, so an item is not one Bot's day.
import { createHash } from 'node:crypto'
import { open, readdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { answerItem, markMovedAnswers } from './conversation-store.mjs'
import { backward, forward, head, parseRecord, unzeroed, withMachineStreamWriteLock } from './machine-stream-file.mjs'
import { project } from './machine-stream.mjs'
import { appendRoomEntries, roomEntry, roomLine } from './room-timeline.mjs'

const BLOCK = 1 << 20
const sizeOf = async path => { try { return (await stat(path)).size } catch (error) { if (error.code === 'ENOENT') return 0; throw error } }

// The records that stay whatever their age: a pending request's, the last one and the last one that carries the cursor.
async function keeper(machineStream, botId, path, size) {
  const pending = [...machineStream.state.get(botId)?.requests.values() ?? []].filter(request => request.status === 'pending')
  const seqs = new Set(pending.map(request => request.seq)), ids = new Set(pending.map(request => request.id))
  let last = null, cursor = null
  for await (const lines of backward(path, size)) {
    for (let i = lines.length - 1; i >= 0 && cursor === null; i--) {
      const record = parseRecord(lines[i])
      if (!record) continue
      last ??= record.seq
      if (typeof record.cursor_after === 'string') cursor = record.seq
    }
    if (cursor !== null) break
  }
  seqs.add(last); seqs.add(cursor)
  return (found, line) => seqs.has(found.seq) || (found.type === 'local' && ids.has(parseRecord(line)?.request_id))
}

// The removable records of one day, in file order. Records are appended in time order, so the first later day ends the read.
async function* removable(machineStream, botId, path, day) {
  const size = await sizeOf(path)
  if (!size) return
  const keeps = await keeper(machineStream, botId, path, size)
  for await (const { line } of forward(path, 0, size)) {
    const found = head(line)
    if (!found) continue
    const date = found.at.slice(0, 10)
    if (date > day) return
    if (date === day && !keeps(found, line)) yield { seq: found.seq, line: unzeroed(line) }
  }
}

// Replace path by itself without the dropped lines. The file is append-only: the long copy runs unlocked, only the tail under the lock.
// `kept(offset, line)` is told each line of the new file; its inode is returned.
async function rewrite(path, drop, kept = () => {}) {
  const temp = `${path}.retention-tmp` // never *.jsonl: the body loads every one of those as a Bot
  await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error })
  const info = await stat(path), output = await open(temp, 'wx', info.mode & 0o777)
  let written = 0
  const copy = async (start, end) => {
    let next = start, chunks = [], held = 0
    for await (const { offset, line } of forward(path, start, end)) {
      next = offset + line.length + 1
      if (drop(line)) continue
      kept(written, line); written += line.length + 1
      chunks.push(line, Buffer.from('\n')); held += line.length + 1
      if (held >= BLOCK) { await output.writeFile(Buffer.concat(chunks)); chunks = []; held = 0 }
    }
    await output.writeFile(Buffer.concat(chunks))
    return next
  }
  try {
    const done = await copy(0, info.size)
    await output.sync()
    await withMachineStreamWriteLock(path, async () => {
      const now = await stat(path)
      if (now.ino !== info.ino) throw new Error('RETENTION_FILE_REPLACED')
      const tail = await copy(done, now.size)
      if (tail < now.size) { // a last line cut by a crash stays as it is
        const source = await open(path, 'r'), rest = Buffer.alloc(now.size - tail)
        try { await source.read(rest, 0, rest.length, tail) } finally { await source.close() }
        await output.writeFile(rest)
      }
      await output.sync()
      await rename(temp, path)
    })
    return (await output.stat()).ino
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  } finally { await output.close() }
}

// A turn's saved answer and its words row are written seconds to minutes apart, in either order (measured: 845 s at most).
const ANSWER_NEAR = 15 * 60 * 1000

// The saved answers that no words row will draw once the records in `seqs` (Bot -> seq set) are gone. The answer carries no row id,
// so its row is the words row of its Bot near it in time that holds its text, or a part of it. An answer with no such row goes with its own day.
async function orphaned(logPath, machineStream, day, seqs) {
  const start = Date.parse(`${day}T00:00:00.000Z`), end = start + 86400000, answers = new Map()
  const logSize = await sizeOf(logPath)
  for await (const { line } of logSize ? forward(logPath, 0, logSize) : []) {
    if (!line.includes('"stream":true')) continue
    let record
    try { record = JSON.parse(unzeroed(line)) } catch { continue } // the store reports a bad line of this log
    const at = Date.parse(record.at)
    if (record?.stream === true && seqs.has(record.from) && at >= start - ANSWER_NEAR && at < end + ANSWER_NEAR) {
      if (!answers.has(record.from)) answers.set(record.from, [])
      answers.get(record.from).push({ record, at, text: record.message.trim(), removed: false, kept: false })
    }
  }
  const orphans = []
  for (const [botId, own] of answers) {
    const path = machineStream.path(botId)
    for await (const { line } of forward(path, 0, await sizeOf(path))) {
      const found = head(line), at = Date.parse(found?.at)
      if (at >= end + 2 * ANSWER_NEAR) break // records are appended in time order
      if (!(at >= start - 2 * ANSWER_NEAR)) continue
      const record = parseRecord(line)
      if (record?.type !== 'line') continue
      for (const part of project(record.line, record.harness, record)) {
        const text = part.view === 'words' && part.title !== 'input' ? part.text.trim() : ''
        if (!text) continue
        for (const answer of own) if (Math.abs(answer.at - at) <= ANSWER_NEAR && (answer.text.includes(text) || text.includes(answer.text)))
          answer[seqs.get(botId).has(record.seq) ? 'removed' : 'kept'] = true
      }
    }
    orphans.push(...own.filter(({ record, removed, kept }) => !kept && (removed || record.at.startsWith(day))).map(answer => answer.record))
  }
  return orphans
}

// Where each Bot's rows are in a room log, by 4 MiB block: the logs are gigabytes, so they are read whole once per run,
// not once per item, and an item's export never leaves the copy waiting for such a read.
const SPAN = 4 << 20
function indexLine(index, offset, line) {
  let block = index.blocks.at(-1)
  if (!block || offset - block.start >= SPAN) index.blocks.push(block = { start: offset, end: offset, bots: new Map() })
  block.end = index.size = offset + line.length + 1
  // a superset is enough: the row itself is checked when the block is read
  for (let at = line.indexOf(':me-'); at >= 0; at = line.indexOf(':me-', at + 4)) {
    const botId = line.toString('utf8', line.lastIndexOf(34, at) + 1, at), seq = parseInt(line.toString('latin1', at + 4, at + 24), 10)
    if (!(seq >= 0)) continue
    const range = block.bots.get(botId)
    if (!range) block.bots.set(botId, [seq, seq])
    else { range[0] = Math.min(range[0], seq); range[1] = Math.max(range[1], seq) }
  }
}

export function createChatRetention({ root, machineStream }) {
  const roomsRoot = join(root, 'rooms'), logPath = join(root, 'logs/direct-messages.jsonl')
  const indexes = new Map() // room log path -> { ino, size, blocks }

  async function roomPaths() {
    let entries
    try { entries = await readdir(roomsRoot, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort().map(id => ({ id, path: join(roomsRoot, id, 'timeline.jsonl') }))
  }
  // The index of one room log, with what was appended since it was last asked.
  async function indexed(path) {
    let info
    try { info = await stat(path) } catch (error) { if (error.code !== 'ENOENT') throw error; return null }
    let index = indexes.get(path)
    if (!index || index.ino !== info.ino || info.size < index.size) indexes.set(path, index = { ino: info.ino, size: 0, blocks: [] })
    for await (const { offset, line } of forward(path, index.size, info.size)) indexLine(index, offset, line)
    return index
  }
  // The Bot whose record this room log line is a row of, among `seqs` (Bot -> seq set).
  const rowOf = seqs => line => {
    if (!line.includes(':me-')) return null
    const id = roomLine(line).record?.item.id
    if (typeof id !== 'string') return null
    const at = id.indexOf(':me-'), botId = id.slice(0, at)
    return at > 0 && seqs.get(botId)?.has(Number(id.slice(at + 4).split('-')[0])) ? botId : null
  }

  // The bytes of one item, piece by piece; what it found is left in `found`.
  async function* content(day, found) {
    for (const botId of [...machineStream.state.keys()].sort()) {
      let low = Infinity, high = -Infinity
      for await (const { seq, line } of removable(machineStream, botId, machineStream.path(botId), day)) {
        if (!found.seqs.has(botId)) {
          found.seqs.set(botId, new Set())
          yield Buffer.from(`{"bot":${JSON.stringify(botId)}}\n`)
        }
        found.seqs.get(botId).add(seq)
        low = Math.min(low, seq); high = Math.max(high, seq)
        yield Buffer.concat([line, Buffer.from('\n')])
      }
      if (found.seqs.has(botId)) found.ranges.push([botId, low, high])
    }
    if (!found.seqs.size) return
    const matches = rowOf(found.seqs)
    const holds = block => found.ranges.some(([botId, low, high]) => { const range = block.bots.get(botId); return range && range[0] <= high && range[1] >= low })
    for (const { id, path } of await roomPaths()) {
      for (const block of (await indexed(path))?.blocks.filter(holds) ?? []) {
        for await (const { line } of forward(path, block.start, block.end)) {
          const botId = matches(line)
          if (!botId) continue
          if (!found.rooms.has(id)) found.rooms.set(id, { path, bots: new Set() })
          found.rooms.get(id).bots.add(botId)
          yield Buffer.from(`{"room":${JSON.stringify(id)},"row":${line.subarray(roomLine(line).start)}}\n`)
        }
      }
    }
  }
  const empty = () => ({ seqs: new Map(), ranges: [], rooms: new Map() })

  return {
    kind: 'chat',
    async list({ before }) {
      const cutoff = before.toISOString().slice(0, 10), days = new Set()
      for (const botId of [...machineStream.state.keys()].sort()) {
        const path = machineStream.path(botId), size = await sizeOf(path)
        if (!size) continue
        const keeps = await keeper(machineStream, botId, path, size)
        for await (const { line } of forward(path, 0, size)) {
          const found = head(line)
          if (!found) continue
          const day = found.at.slice(0, 10)
          if (day >= cutoff) break
          if (!days.has(day) && !keeps(found, line)) days.add(day)
        }
      }
      indexes.clear()
      if (days.size) for (const { path } of await roomPaths()) await indexed(path) // here, while no copy is open
      return [...days].sort().map(day => ({ item_id: day }))
    },
    async export(day) {
      const proof = {}
      const stream = Readable.from((async function* () {
        const hash = createHash('sha256')
        for await (const piece of content(day, empty())) { hash.update(piece); yield piece }
        proof.hash = hash.digest('hex')
      })(), { objectMode: false })
      return { name: `${day}.jsonl`, stream, proof }
    },
    async remove(day, { proof } = {}) {
      const found = empty(), hash = createHash('sha256')
      for await (const piece of content(day, found)) hash.update(piece)
      if (!found.seqs.size) return 'gone'
      if (proof && proof.hash !== hash.digest('hex')) return 'changed'
      // The saved answers first, then rooms, then the logs: once the records are gone neither they nor their rows could be found again.
      const answers = await orphaned(logPath, machineStream, day, found.seqs)
      if (answers.length) {
        await markMovedAnswers(logPath, answers.map(record => record.delivery_id))
        for (const { path, bots } of found.rooms.values()) {
          const entries = answers.filter(record => bots.has(record.from))
            .map(record => roomEntry({ id: record.from, name: machineStream.bots.get(record.from)?.name ?? record.from }, answerItem(record)))
          if (entries.length) await appendRoomEntries(path, entries)
        }
      }
      const matches = rowOf(found.seqs)
      for (const { path } of found.rooms.values()) {
        const next = { size: 0, blocks: [] }
        next.ino = await rewrite(path, matches, (offset, line) => indexLine(next, offset, line))
        indexes.set(path, next)
      }
      for (const [botId, seqs] of found.seqs) {
        await rewrite(machineStream.path(botId), line => seqs.has(head(line)?.seq))
        await machineStream.forget(botId, seqs, [...found.rooms].filter(([, room]) => room.bots.has(botId)).map(([id]) => id))
      }
      return 'removed'
    },
  }
}
