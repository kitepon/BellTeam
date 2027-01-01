// The `chat` data owner of the retention run (conversation/chat-retention.md). One item: one Bot, one UTC day of machine-stream records
// with the room log rows drawn from them.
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
async function rewrite(path, drop) {
  const temp = `${path}.retention-tmp` // never *.jsonl: the body loads every one of those as a Bot
  await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error })
  const info = await stat(path), output = await open(temp, 'wx', info.mode & 0o777)
  const copy = async (start, end) => {
    let next = start, chunks = [], held = 0
    for await (const { offset, line } of forward(path, start, end)) {
      next = offset + line.length + 1
      if (drop(line)) continue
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
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  } finally { await output.close() }
}

// A turn's saved answer and its words row are written seconds to minutes apart, in either order (measured: 845 s at most).
const ANSWER_NEAR = 15 * 60 * 1000

// The saved answers of the Bot that no words row will draw once `seqs` are gone. The answer carries no row id, so its row is the
// words row near it in time that holds its text, or a part of it. An answer with no such row goes with its own day.
async function orphaned(logPath, streamPath, botId, day, seqs) {
  const start = Date.parse(`${day}T00:00:00.000Z`), end = start + 86400000, answers = []
  // shortcut: the direct log and the Bot's stream are read once per item, as the room logs are
  const logSize = await sizeOf(logPath)
  for await (const { line } of logSize ? forward(logPath, 0, logSize) : []) {
    if (!line.includes('"stream":true')) continue
    let record
    try { record = JSON.parse(unzeroed(line)) } catch { continue } // the store reports a bad line of this log
    const at = Date.parse(record.at)
    if (record?.stream === true && record.from === botId && at >= start - ANSWER_NEAR && at < end + ANSWER_NEAR)
      answers.push({ record, at, text: record.message.trim(), removed: false, kept: false })
  }
  if (!answers.length) return []
  for await (const { line } of forward(streamPath, 0, await sizeOf(streamPath))) {
    const found = head(line), at = Date.parse(found?.at)
    if (!(at >= start - 2 * ANSWER_NEAR && at < end + 2 * ANSWER_NEAR)) continue
    const record = parseRecord(line)
    if (record?.type !== 'line') continue
    for (const part of project(record.line, record.harness, record)) {
      const text = part.view === 'words' && part.title !== 'input' ? part.text.trim() : ''
      if (!text) continue
      for (const answer of answers) if (Math.abs(answer.at - at) <= ANSWER_NEAR && (answer.text.includes(text) || text.includes(answer.text)))
        answer[seqs.has(record.seq) ? 'removed' : 'kept'] = true
    }
  }
  return answers.filter(({ record, removed, kept }) => !kept && (removed || record.at.startsWith(day))).map(answer => answer.record)
}

export function createChatRetention({ root, machineStream }) {
  const roomsRoot = join(root, 'rooms'), logPath = join(root, 'logs/direct-messages.jsonl')
  const parse = itemId => { const at = itemId.lastIndexOf('.'); return { botId: itemId.slice(0, at), day: itemId.slice(at + 1) } }

  async function roomPaths() {
    let entries
    try { entries = await readdir(roomsRoot, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort().map(id => ({ id, path: join(roomsRoot, id, 'timeline.jsonl') }))
  }
  // Is this room log line a row drawn from one of these records of the Bot?
  const rowOf = (botId, seqs) => {
    const prefix = `${botId}:me-`
    return line => {
      if (!line.includes(prefix)) return false
      const id = roomLine(line).record?.item.id
      return typeof id === 'string' && id.startsWith(prefix) && seqs.has(Number(id.slice(prefix.length).split('-')[0]))
    }
  }

  // The bytes of one item, piece by piece; what it found is left in `found`.
  async function* content(botId, day, found) {
    for await (const { seq, line } of removable(machineStream, botId, machineStream.path(botId), day)) {
      found.seqs.add(seq)
      yield Buffer.concat([line, Buffer.from('\n')])
    }
    if (!found.seqs.size) return
    const matches = rowOf(botId, found.seqs)
    // shortcut: every room log is read for every item; index the rows per run when a run takes too long
    for (const { id, path } of await roomPaths()) {
      for await (const { line } of forward(path, 0, await sizeOf(path))) if (matches(line)) {
        found.rooms.set(id, path)
        yield Buffer.from(`{"room":${JSON.stringify(id)},"row":${line.subarray(roomLine(line).start)}}\n`)
      }
    }
  }
  async function read(botId, day, sink) {
    const found = { seqs: new Set(), rooms: new Map() }, hash = createHash('sha256')
    for await (const piece of content(botId, day, found)) { hash.update(piece); sink?.(piece) }
    return { ...found, hash: hash.digest('hex') }
  }

  return {
    kind: 'chat',
    async list({ before }) {
      const cutoff = before.toISOString().slice(0, 10), items = []
      for (const botId of [...machineStream.state.keys()].sort()) {
        const path = machineStream.path(botId), size = await sizeOf(path)
        if (!size) continue
        const keeps = await keeper(machineStream, botId, path, size), days = new Set()
        for await (const { line } of forward(path, 0, size)) {
          const found = head(line)
          if (!found) continue
          const day = found.at.slice(0, 10)
          if (day >= cutoff) break
          if (!days.has(day) && !keeps(found, line)) days.add(day)
        }
        items.push(...[...days].map(day => ({ item_id: `${botId}.${day}` })))
      }
      return items
    },
    async export(itemId) {
      const { botId, day } = parse(itemId), proof = {}
      const stream = Readable.from((async function* () {
        const hash = createHash('sha256')
        for await (const piece of content(botId, day, { seqs: new Set(), rooms: new Map() })) { hash.update(piece); yield piece }
        proof.hash = hash.digest('hex')
      })(), { objectMode: false })
      return { name: `${day}.jsonl`, stream, proof }
    },
    async remove(itemId, { proof } = {}) {
      const { botId, day } = parse(itemId), found = await read(botId, day)
      if (!found.seqs.size) return 'gone'
      if (proof && proof.hash !== found.hash) return 'changed'
      // The saved answers first, then rooms, then the log: once the records are gone neither they nor their rows could be found again.
      const answers = await orphaned(logPath, machineStream.path(botId), botId, day, found.seqs)
      if (answers.length) {
        await markMovedAnswers(logPath, answers.map(record => record.delivery_id))
        const bot = { id: botId, name: machineStream.bots.get(botId)?.name ?? botId }
        for (const path of found.rooms.values()) await appendRoomEntries(path, answers.map(record => roomEntry(bot, answerItem(record))))
      }
      const matches = rowOf(botId, found.seqs)
      for (const path of found.rooms.values()) await rewrite(path, matches)
      await rewrite(machineStream.path(botId), line => found.seqs.has(head(line)?.seq))
      await machineStream.forget(botId, found.seqs, [...found.rooms.keys()])
      return 'removed'
    },
  }
}
