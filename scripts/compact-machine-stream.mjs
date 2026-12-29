#!/usr/bin/env node
// Slim the lines already stored in state/machine-stream/<botId>.jsonl (conversation/machine-stream.md, "Stored lines are slimmed").
//   node compact-machine-stream.mjs <liveDir> [--apply] [--only bot-a,bot-b]
// Without --apply nothing is written (a report only). Run it only after the body that slims at ingest is live: the removed bytes do not come back.
// A record is never removed or renumbered; a background line becomes a cursor record with the same seq and cursor.
import { chown, open, readdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { forward, parseRecord, slimLine, withMachineStreamWriteLock } from '../src/machine-stream-file.mjs'

const BLOCK = 1 << 20

// The stored bytes of one line: unchanged ones are the very bytes that were read.
export function compactLine(bytes) {
  const record = parseRecord(bytes)
  if (record?.type !== 'line') return bytes
  const line = slimLine(record.line, record.harness)
  if (line === record.line) return bytes
  if (line !== null) return Buffer.from(JSON.stringify({ ...record, line }))
  const { seq, at, session, launch_id, cursor_after, harness } = record
  return Buffer.from(JSON.stringify({ seq, type: 'cursor', at, session, launch_id, cursor_after, ...(harness === undefined ? {} : { harness }) }))
}

// What must not change: the number of records, their seq order and the stored cursor.
const tally = () => ({ count: 0, seqs: 0, cursor: null })
function count(sum, bytes) {
  const record = parseRecord(bytes)
  sum.count++
  if (!record) return
  sum.seqs = (Math.imul(sum.seqs, 31) + record.seq) | 0
  if (typeof record.cursor_after === 'string') sum.cursor = JSON.stringify([record.session, record.launch_id, record.cursor_after])
}

// The complete lines of path between start and end, rewritten into output (null = report only). Returns where the next line starts.
async function pass(path, start, end, output, before, rewrite, size) {
  let next = start, chunks = [], held = 0
  const flush = async () => { if (held) await output.writeFile(Buffer.concat(chunks)); chunks = []; held = 0 }
  for await (const { offset, line } of forward(path, start, end)) {
    next = offset + line.length + 1
    count(before, line)
    const bytes = rewrite(line)
    size.after += bytes.length + 1
    if (!output) continue
    chunks.push(bytes, Buffer.from('\n')); held += bytes.length + 1
    if (held >= BLOCK) await flush()
  }
  await flush()
  return next
}

async function recount(path, start, end, sum) {
  for await (const { line } of forward(path, start, end)) count(sum, line)
}

export async function compactFile(path, { apply = false, rewrite = compactLine } = {}) {
  const temp = `${path}.compact-tmp` // never *.jsonl: the body loads every one of those as a Bot
  const info = await stat(path), before = tally(), after = tally(), size = { before: info.size, after: 0 }
  if (!apply) { await pass(path, 0, info.size, null, before, rewrite, size); return size }
  await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error })
  const output = await open(temp, 'wx', info.mode & 0o777)
  try {
    // The long part runs without the lock (the file is append-only): the body keeps writing.
    const done = await pass(path, 0, info.size, output, before, rewrite, size)
    const written = size.after
    await recount(temp, 0, written, after)
    await output.sync()
    await withMachineStreamWriteLock(path, async () => {
      await chown(`${path}.write-lock`, info.uid, info.gid) // the body must still be able to open a lock this run created
      const end = (await stat(path)).size
      const tail = await pass(path, done, end, output, before, rewrite, size)
      if (tail < end) { // a last line cut by a crash is copied as it is
        const source = await open(path, 'r'), rest = Buffer.alloc(end - tail)
        try { await source.read(rest, 0, rest.length, tail) } finally { await source.close() }
        await output.writeFile(rest)
      }
      await output.chown(info.uid, info.gid)
      await output.chmod(info.mode & 0o777)
      await output.sync()
      await recount(temp, written, size.after, after)
      if (after.count !== before.count || after.seqs !== before.seqs || after.cursor !== before.cursor) throw new Error('the rewritten file does not match the original: kept the original')
      size.before = end
      size.after += end - tail
      await rename(temp, path)
    })
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  } finally { await output.close() }
  return size
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [liveDir, ...flags] = process.argv.slice(2)
  if (!liveDir || liveDir.startsWith('--')) { process.stderr.write('usage: compact-machine-stream.mjs <liveDir> [--apply] [--only bot-a,bot-b]\n'); process.exit(2) }
  const apply = flags.includes('--apply')
  const only = flags.includes('--only') ? new Set(flags[flags.indexOf('--only') + 1].split(',')) : null
  const names = (await readdir(liveDir)).filter(name => name.endsWith('.jsonl') && (!only || only.has(name.slice(0, -6)))).sort()
  let failed = 0, before = 0, after = 0
  for (const name of names) {
    try {
      const size = await compactFile(join(liveDir, name), { apply })
      before += size.before; after += size.after
      process.stdout.write(`${apply ? '' : 'plan '}OK ${name}: ${size.before} -> ${size.after} bytes\n`)
    } catch (error) {
      failed++
      process.stdout.write(`FAIL ${name}: ${error.message}\n`)
    }
  }
  process.stdout.write(`${names.length - failed}/${names.length} ${apply ? 'compacted' : 'can be compacted'}, ${before} -> ${after} bytes\n`)
  process.exit(failed ? 1 : 0)
}
