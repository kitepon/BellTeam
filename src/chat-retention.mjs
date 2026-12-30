// The `chat` data owner of the retention run (conversation/chat-retention.md). One item: one Bot, one UTC day of machine-stream records
// with the room log rows drawn from them.
import { createHash } from 'node:crypto'
import { open, readdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { backward, forward, head, parseRecord, unzeroed, withMachineStreamWriteLock } from './machine-stream-file.mjs'
import { roomLine } from './room-timeline.mjs'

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

export function createChatRetention({ root, machineStream }) {
  const roomsRoot = join(root, 'rooms')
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
      // Rooms first: once the records are gone their rows could not be found again.
      const matches = rowOf(botId, found.seqs)
      for (const path of found.rooms.values()) await rewrite(path, matches)
      await rewrite(machineStream.path(botId), line => found.seqs.has(head(line)?.seq))
      await machineStream.forget(botId, found.seqs, [...found.rooms.keys()])
      return 'removed'
    },
  }
}
