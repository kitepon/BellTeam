// Audit files (F28): the only owner of state/auth-mediation/audit/. One file per retention class and written day; expiry unlinks or skips whole files.
import { createReadStream, createWriteStream } from 'node:fs'
import { appendFile, mkdir, open, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream'
import { pipeline as copy } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import archiveItem from './audit-archive-item.machine.json' with { type: 'json' }

const DAY = 86400000, KEEP = { poll: 7, request: 90 }, GZIP_AFTER = 7
const PERMANENT_VIA = ['admin', 'direct-entry'], PERMANENT_OUTCOME = ['rotated', 'rotation-failed']
const FILE = /^(?:permanent|(request|poll)-(\d{4}-\d{2}-\d{2}))(?:\.import-(\d+))?\.jsonl(\.gz)?$/u
const SOURCE = /^import-(\d+)\.source$/u
// An item of the retention archive port: a request file without its .jsonl[.gz]. Its marker is ITEM.archived.
export const AUDIT_ITEM = /^request-(\d{4}-\d{2}-\d{2})(?:\.import-\d+)?$/u
const MARKER = '.archived', CHUNK = 256 << 10
const dayOf = ms => new Date(ms).toISOString().slice(0, 10)
const age = (today, day) => (Date.parse(today) - Date.parse(day)) / DAY

export function auditClass(line) {
  if (PERMANENT_VIA.includes(line?.via) || PERMANENT_OUTCOME.includes(line?.outcome)) return 'permanent'
  const poll = String(line?.caller).startsWith('unit:/home/kite/.grokbot-bridge/forwarder-') && String(line.item).startsWith('http call-bridge-mcp-')
    && line.method === 'GET' && /^\/v0\/sessions\/[^/?]+\/poll$/u.test(line.path)
    && (line.outcome === 'stream-ended' || line.outcome === 'granted' && line.status === 200)
  return poll ? 'poll' : 'request'
}

const parse = text => { try { return JSON.parse(text) } catch { return null } }
// Every record starts with its time; the full parse is only for a line that does not.
const timeOf = text => { const t = /^\{"time":"([^"\\]+)"/u.exec(text)?.[1] ?? parse(text)?.time; return typeof t === 'string' && !Number.isNaN(Date.parse(t)) ? t : null }

// A power loss leaves a run of NUL where an append was in flight, and the next record follows it on the same line. The file is not rewritten.
const unpad = line => line.replace(/^\0+/u, '')
// Non-empty lines, split on \n only (a JSON string may hold U+2028, which readline would split), one array per chunk.
async function* lineChunks(path) {
  const file = createReadStream(path)
  const stream = path.endsWith('.gz') ? pipeline(file, createGunzip(), () => {}) : file
  stream.setEncoding('utf8')
  let parts = []
  for await (const chunk of stream) {
    const out = []
    let start = 0, end
    while ((end = chunk.indexOf('\n', start)) >= 0) {
      parts.push(chunk.slice(start, end))
      const line = unpad(parts.join(''))
      if (line) out.push(line)
      parts = []; start = end + 1
    }
    parts.push(chunk.slice(start))
    yield out
  }
  const rest = unpad(parts.join(''))
  if (rest) yield [rest]
}

async function sync(path) {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}
const gone = error => { if (error.code !== 'ENOENT') throw error }
const list = dir => readdir(dir).catch(error => { gone(error); return [] })

export function createAuditLog({ legacyPath, budgetMs = 20000, now = () => new Date(), report = line => process.stderr.write(line + '\n') }) {
  const dir = join(dirname(legacyPath), 'audit'), at = name => join(dir, name), stop = new AbortController()
  let day = dayOf(now()), failing = false, running = null, again = false, written = Promise.resolve() // appends run in order, so a read sees every line asked for before it
  const code = error => error?.code ?? error?.message ?? 'unknown'
  const halt = () => { if (stop.signal.aborted) throw Object.assign(new Error('stopped'), { code: 'STOPPED' }) }

  const append = line => {
    const next = written.then(() => write(line))
    written = next.catch(() => {})
    return next
  }
  async function write(line) {
    const today = dayOf(now()), cls = auditClass(line)
    if (today !== day) { day = today; void maintain() }
    try {
      const path = at(cls === 'permanent' ? 'permanent.jsonl' : `${cls}-${today}.jsonl`), text = JSON.stringify(line) + '\n'
      await appendFile(path, text, { mode: 0o600 }).catch(async error => { // the first line of a new install makes the folder
        gone(error); await mkdir(dir, { recursive: true, mode: 0o700 }); await appendFile(path, text, { mode: 0o600 })
      })
      failing = false
    } catch (error) {
      if (!failing) report(`AUTH_MEDIATION_AUDIT_APPEND_FAILED code=${code(error)}`)
      failing = true
      throw error
    }
  }

  async function removeOutputs(stamp) {
    for (const name of await list(dir)) if (name.includes(`.import-${stamp}.`)) await unlink(at(name)).catch(gone)
  }

  // Splits one renamed old log into class files. The source goes only after the final files are on disk and count up.
  async function split(stamp) {
    const source = at(`import-${stamp}.source`), today = dayOf(now())
    const counts = { source: 0, kept: 0, expired: 0 }, outputs = new Map() // final name -> {handle, buffer, lines}
    const flush = async out => { if (out.buffer) await out.handle.write(out.buffer); out.buffer = '' }
    try {
      await removeOutputs(stamp)
      const fallback = dayOf((await stat(source)).mtimeMs)
      for await (const lines of lineChunks(source)) {
        halt()
        for (const text of lines) {
          counts.source++
          const time = timeOf(text), written = time ? dayOf(Date.parse(time)) : fallback, cls = auditClass(parse(text))
          if (cls !== 'permanent' && age(today, written) > KEEP[cls]) { counts.expired++; continue }
          const name = cls === 'permanent' ? `permanent.import-${stamp}.jsonl` : `${cls}-${written}.import-${stamp}.jsonl`
          let out = outputs.get(name)
          if (!out) outputs.set(name, out = { handle: await open(at(name + '.tmp'), 'w', 0o600), buffer: '', lines: 0 })
          out.buffer += text + '\n'; out.lines++
          if (out.buffer.length > 1 << 20) await flush(out)
        }
      }
      for (const [name, out] of outputs) {
        await flush(out); await out.handle.sync(); await out.handle.close()
        await rename(at(name + '.tmp'), at(name))
      }
      await sync(dir)
      for (const [name, out] of outputs) {
        let read = 0
        for await (const lines of lineChunks(at(name))) { halt(); read += lines.length }
        if (read !== out.lines) throw Object.assign(new Error('count'), { code: 'COUNT_MISMATCH' })
        counts.kept += read
      }
      if (counts.kept + counts.expired !== counts.source) throw Object.assign(new Error('count'), { code: 'COUNT_MISMATCH' })
      await unlink(source)
      await sync(dir)
      report(`AUTH_MEDIATION_AUDIT_SPLIT_DONE stamp=${stamp} source=${counts.source} kept=${counts.kept} expired=${counts.expired}`)
    } catch (error) {
      for (const out of outputs.values()) await out.handle.close().catch(() => {})
      if (stop.signal.aborted) return // the next start deletes this stamp's outputs and begins again
      report(`AUTH_MEDIATION_AUDIT_SPLIT_KEPT stamp=${stamp} reason=${code(error)} source=${counts.source} kept=${counts.kept} expired=${counts.expired}`)
      await removeOutputs(stamp)
    }
  }

  async function prune() {
    const names = new Set(await list(dir)), today = dayOf(now())
    const busy = new Set([...names].map(name => SOURCE.exec(name)?.[1]).filter(Boolean))
    for (const name of names) {
      halt()
      try {
        if (name.endsWith(MARKER)) { // by the day in its own name, so no crash or rollback leaves one behind
          const item = AUDIT_ITEM.exec(name.slice(0, -MARKER.length))
          if (item && age(today, item[1]) > KEEP.request) await unlink(at(name))
          continue
        }
        const temp = name.endsWith('.tmp'), match = FILE.exec(temp ? name.replace(/(\.gz)?\.tmp$/u, '') : name)
        if (!match) continue
        const [, cls, written, stamp, gz] = match
        if (stamp && busy.has(stamp)) continue // these belong to the split alone
        if (temp) { await unlink(at(name)); continue }
        if (!cls) continue // permanent
        if (age(today, written) > KEEP[cls]) await unlink(at(name))
        else if (cls === 'request' && !gz && names.has(name + '.gz')) await unlink(at(name)) // the .gz was renamed complete
        else if (cls === 'request' && !gz && age(today, written) > GZIP_AFTER) {
          const tmp = at(name + '.gz.tmp')
          await copy(createReadStream(at(name)), createGzip(), createWriteStream(tmp, { mode: 0o600 }), { signal: stop.signal })
          await sync(tmp); await rename(tmp, at(name + '.gz')); await sync(dir)
          await unlink(at(name))
        }
      } catch (error) {
        if (stop.signal.aborted) return
        if (error.code !== 'ENOENT') report(`AUTH_MEDIATION_AUDIT_PRUNE_FAILED file=${name} code=${code(error)}`)
      }
    }
  }

  // One pass: take over an old audit.jsonl, split every pending source (a kept one is tried again), then expire and compress.
  async function pass() {
    try {
      if (await stat(legacyPath).then(() => true, error => { gone(error); return false })) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await rename(legacyPath, at(`import-${now().getTime()}.source`))
        await sync(dir); await sync(dirname(legacyPath))
      }
      for (const name of (await list(dir)).sort()) {
        halt()
        const stamp = SOURCE.exec(name)?.[1]
        if (stamp) await split(stamp)
      }
      await prune()
    } catch (error) {
      if (!stop.signal.aborted) report(`AUTH_MEDIATION_AUDIT_MAINTENANCE_FAILED code=${code(error)}`)
    }
  }
  function maintain() {
    if (running) { again = true; return running }
    return running = (async () => { do { again = false; await pass() } while (again && !stop.signal.aborted) })().finally(() => { running = null })
  }

  // The last `last` matching lines by time, from every class. An unreadable file is named, never silently skipped.
  // One call stops between days once budgetMs has passed and says where to go on (searched_back_to -> older_than).
  async function read({ last, since, match, older_than } = {}) {
    await written
    const started = performance.now()
    for (let attempt = 1; ; attempt++) {
      const names = await list(dir), bad = []
      const sources = new Set(names.map(name => SOURCE.exec(name)?.[1]).filter(Boolean))
      const byDay = new Map(), first = [] // first: permanent lines and old logs not split yet (they can hold any day)
      // A continuation reads the permanent files again (only their older days) and skips the unsplit sources, which the first call read whole.
      if (!older_than && await stat(legacyPath).then(() => true, () => false)) first.push(legacyPath)
      for (const name of names) {
        if (SOURCE.test(name)) { if (!older_than) first.push(at(name)); continue }
        const file = FILE.exec(name)
        if (!file || file[3] && sources.has(file[3])) continue
        const [, cls, written, , gz] = file
        if (!cls) { first.push(at(name)); continue }
        if (older_than && written >= older_than) continue
        if (!gz && names.includes(name + '.gz')) continue
        if (typeof since === 'string' && since && written < since.slice(0, 10)) continue
        byDay.set(written, [...byDay.get(written) ?? [], at(name)])
      }
      let held = [], order = 0, vanished = false, searched
      const newest = () => { held.sort((a, b) => a.time < b.time ? -1 : a.time > b.time ? 1 : a.order - b.order); if (held.length > last) held = held.slice(-last) }
      const take = async path => {
        let previous = '' // a line without a readable time sorts after the line before it
        const permanent = basename(path).startsWith('permanent')
        try {
          for await (const lines of lineChunks(path)) {
            for (const line of lines) {
              const matches = typeof match !== 'string' || !match || line.includes(match)
              const time = timeOf(line)
              if (time) previous = time
              if (!matches || typeof since === 'string' && since && !(time >= since)) continue
              // The day of a permanent line, which decides the call of a continued search that returns it.
              const permanentDay = permanent ? previous ? dayOf(Date.parse(previous)) : '0000-01-01' : undefined
              if (older_than && permanentDay >= older_than) continue
              held.push({ line, time: previous, order: order++, permanentDay })
              if (held.length >= last * 2 + 1000) newest()
            }
          }
        } catch (error) {
          if (error.code === 'ENOENT' && attempt < 3) vanished = true // renamed or expired after the listing: list again
          else if (error.code !== 'ENOENT') bad.push(path.slice(dirname(dir).length + 1))
        }
      }
      for (const path of first) await take(path)
      const days = [...byDay.keys()].sort().reverse()
      for (const [index, written] of days.entries()) {
        for (const path of byDay.get(written)) await take(path)
        newest()
        if (held.filter(h => h.time >= written).length >= last) break
        if (index < days.length - 1 && performance.now() - started >= budgetMs) { searched = written; break }
      }
      if (vanished) continue
      if (searched) held = held.filter(h => !(h.permanentDay < searched)) // the next call returns these
      newest()
      return { lines: held.map(h => h.line), unreadable: bad, ...(searched ? { searched_back_to: searched } : {}) }
    }
  }

  // Retention archive port (README): offers closed request files and remembers which were copied; it removes nothing.
  async function offered() {
    await written
    const names = new Set(await list(dir)), today = dayOf(now()), files = new Map() // item_id -> file name
    for (const name of names) {
      const [, cls, day, stamp, gz] = FILE.exec(name) ?? []
      if (cls !== 'request' || stamp && names.has(`import-${stamp}.source`) || !gz && names.has(name + '.gz')) continue
      // Past GZIP_AFTER so the compressed file is what gets copied; age, not the name, so a file that fails to compress is still offered.
      if (age(today, day) > GZIP_AFTER && age(today, day) <= KEEP.request) files.set(name.replace(/\.jsonl(\.gz)?$/u, ''), name)
    }
    return { names, files }
  }
  // The state of one offered day is audit-archive-item.machine.json; the marker file is the saved 'copied'.
  const stateOf = (names, item) => names.has(item + MARKER) ? 'copied' : archiveItem.initial
  async function retentionList() {
    const { names, files } = await offered()
    return { items: [...files.keys()].filter(item => stateOf(names, item) === archiveItem.initial).sort().map(item_id => ({ item_id })) }
  }
  async function retentionRead({ item_id, offset, name }) {
    const file = (await offered()).files.get(item_id)
    // A later chunk of another file (gzip finished in between) would mix two encodings in one copy.
    if (!file || offset > 0 && file !== name) throw Object.assign(new Error('item changed'), { code: 'AUDIT_ITEM_CHANGED' })
    const handle = await open(at(file), 'r')
    try {
      const { size } = await handle.stat(), buffer = Buffer.alloc(Math.max(0, Math.min(CHUNK, size - offset)))
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
      return { name: file, bytes: size, data: buffer.subarray(0, bytesRead).toString('base64'), eof: offset + bytesRead >= size }
    } finally { await handle.close() }
  }
  async function retentionArchived({ item_id, name, bytes }) {
    const { names, files } = await offered(), file = files.get(item_id)
    if (!file) return { outcome: 'gone' }
    if (file !== name || (await stat(at(file))).size !== bytes) return { outcome: 'changed' }
    if (archiveItem.states[stateOf(names, item_id)].on.COPIED.target === 'copied') await writeFile(at(item_id + MARKER), '', { mode: 0o600 })
    return { outcome: 'archived' }
  }

  return { append, read, maintain, retentionList, retentionRead, retentionArchived, stop: () => stop.abort() }
}
