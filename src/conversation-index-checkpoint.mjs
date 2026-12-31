import { createHash } from 'node:crypto'
import { open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

// A checkpoint of the direct-message index (history-store.md "Checkpoint"): the Ref fields of every record up to `offset`, so a process that starts
// does not parse the whole log again. It is a cache of the log, never the truth: any doubt (other inode, shorter file, other bytes before
// the offset, unreadable or unknown shape) means "no checkpoint" and the log is read in full, as before.
export const CHECKPOINT_SCHEMA = 'bellteam.direct-index.v2'
export const ROOM_CHECKPOINT_SCHEMA = 'bellteam.room-index.v1'
export const CHECKPOINT_MIN_BYTES = 32 << 20 // a smaller log is read in full: the cache would save nothing
export const CHECKPOINT_STEP_BYTES = 64 << 20 // a new checkpoint after this much new log
const TAIL = 64 << 10, SLICE = 20000
const yieldTurn = () => new Promise(resolve => setImmediate(resolve))

// sha256 of the (up to 64 KiB) bytes just before `offset`: the log is append-only, so these bytes must still be there.
export async function tailHashOf(readBytes, offset) {
  const start = Math.max(0, offset - TAIL), buffer = Buffer.alloc(offset - start)
  if (buffer.length && await readBytes(buffer, start) !== buffer.length) return null
  return createHash('sha256').update(buffer).digest('hex')
}

// A process killed during a save leaves <path>.<pid>.tmp behind. Removing another process's running save costs it only that save.
async function removeLeftovers(path) {
  const prefix = `${basename(path)}.`
  for (const name of await readdir(dirname(path)).catch(() => [])) if (name.startsWith(prefix) && name.endsWith('.tmp')) await rm(join(dirname(path), name), { force: true })
}

// Header, then one row per ref, then the string table the rows point into. Written in slices with a turn between them, so a log of millions
// of records does not stop the loop; the file appears only when complete.
async function writeRows(path, head, refs, encode, stillCurrent) {
  const table = new Map(), strings = []
  const index = value => {
    if (value === undefined) return -1
    let found = table.get(value)
    if (found === undefined) { found = strings.length; strings.push(value); table.set(value, found) }
    return found
  }
  await removeLeftovers(path)
  const temporary = `${path}.${process.pid}.tmp`
  const file = await open(temporary, 'w', 0o600)
  try {
    await file.write(JSON.stringify(head).slice(0, -1) + ',"refs":[')
    // One slice of rows at a time (nothing kept), so the write does not hold a second copy of the index; the string table comes last.
    for (let from = 0; from < refs.length; from += SLICE) {
      const rows = refs.slice(from, from + SLICE).map(ref => encode(ref, index))
      await file.write((from ? ',' : '') + JSON.stringify(rows).slice(1, -1))
      await yieldTurn()
      if (!stillCurrent()) { await file.close(); await rm(temporary, { force: true }); return false }
    }
    await file.write(']' + ',"strings":' + JSON.stringify(strings) + '}')
    await file.sync()
  } finally { await file.close().catch(() => {}) }
  if (!stillCurrent()) { await rm(temporary, { force: true }); return false }
  await rename(temporary, path)
  return true
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch { return null }
}

// snapshot: { ino, offset, lines, tailHash, corrupt, statuses: [[id, value]], summaries: [[id, text]], refs: Ref[] (the first n of the live list) }.
export function saveCheckpoint(path, snapshot, { stillCurrent = () => true } = {}) {
  const head = { schema: CHECKPOINT_SCHEMA, ino: snapshot.ino, offset: snapshot.offset, lines: snapshot.lines, tailHash: snapshot.tailHash,
    corrupt: snapshot.corrupt, statuses: snapshot.statuses, summaries: snapshot.summaries }
  return writeRows(path, head, snapshot.refs, (ref, index) => [index(ref.schema), ref.id, ref.at, index(ref.from), index(ref.target), index(ref.bot), index(ref.delivery),
    (ref.stream ? 1 : 0) | (ref.durable ? 2 : 0) | (ref.interest ? 4 : 0), ref.off, ref.len, index(ref.fromClone), index(ref.toClone)], stillCurrent)
}

// -> { offset, lines, corrupt, statuses, summaries, refs: row-decoded fields[] } or null for anything but a well-formed checkpoint.
export async function loadCheckpoint(path) {
  const value = await readJson(path)
  const { strings, refs } = value ?? {}
  if (value?.schema !== CHECKPOINT_SCHEMA || !Number.isSafeInteger(value.offset) || !Number.isSafeInteger(value.lines) || typeof value.ino !== 'string'
    || typeof value.tailHash !== 'string' || !Array.isArray(strings) || !Array.isArray(refs) || !Array.isArray(value.corrupt)
    || !Array.isArray(value.statuses) || !Array.isArray(value.summaries)) return null
  return value
}

// The room log's checkpoint (rooms.md "Room log index checkpoint"): refs are { id, at, off, len, peer } in first-appearance order.
export function saveRoomCheckpoint(path, { ino, offset, tailHash, refs }, { stillCurrent = () => true } = {}) {
  return writeRows(path, { schema: ROOM_CHECKPOINT_SCHEMA, ino, offset, tailHash }, refs,
    (ref, index) => [ref.id, ref.at ?? null, ref.off, ref.len, index(ref.peer), ...(ref.send ? [ref.send] : [])], stillCurrent)
}

export async function loadRoomCheckpoint(path) {
  const value = await readJson(path)
  const { strings, refs } = value ?? {}
  if (value?.schema !== ROOM_CHECKPOINT_SCHEMA || !Number.isSafeInteger(value.offset) || typeof value.ino !== 'string'
    || typeof value.tailHash !== 'string' || !Array.isArray(strings) || !Array.isArray(refs)) return null
  const decoded = []
  for (const row of refs) {
    const [id, at, off, len, peer, send] = Array.isArray(row) ? row : []
    if (typeof id !== 'string' || at !== null && typeof at !== 'string' || !Number.isSafeInteger(off) || off < 0
      || !Number.isSafeInteger(len) || len <= 0 || !Number.isSafeInteger(peer) || peer < -1 || peer >= strings.length) return null
    decoded.push({ id, off, len, peer: peer < 0 ? undefined : strings[peer], at: at ?? undefined, ...(typeof send === 'string' ? { send } : {}) })
  }
  return { ino: value.ino, offset: value.offset, tailHash: value.tailHash, refs: decoded }
}
