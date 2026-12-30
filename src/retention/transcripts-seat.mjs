// docs/architecture/modules/runtime/data-retention.md "transcripts". Seat side (UID 1000): the only code that reads or removes the
// AI run records under HOME. Run as a script it takes one JSON request on stdin and writes one JSON reply.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { createZstdDecompress } from 'node:zlib'
import { writeAtomic } from '../json-file.mjs'

const run = promisify(execFile)
const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const UUID = new RegExp(`^${ID}$`, 'u'), ROLLOUT = new RegExp(`^rollout-.*-(${ID})(?:_[0-9a-f-]+)?[.]jsonl(?:[.]zst)?$`, 'u')
const CLAUDE = '.claude/projects', CODEX = ['.codex/sessions', '.codex/archived_sessions'], AGY = '.gemini/antigravity-cli'
const KEEP_DAYS = 36500
const absent = error => { if (error.code === 'ENOENT') return null; throw error }
const entries = async path => await readdir(path, { withFileTypes: true }).catch(absent) ?? []
const json = async path => { const text = await readFile(path, 'utf8').catch(absent); return text === null ? null : JSON.parse(text) }

// Files and links under the item's paths (relative to HOME), with what tells them apart from the copy sent.
async function inspect(home, paths) {
  const files = []
  const visit = async path => {
    const info = await lstat(join(home, path)).catch(absent)
    if (!info) return
    if (!info.isDirectory()) { files.push([path, info.size, info.mtimeMs]); return }
    for (const name of (await readdir(join(home, path))).sort()) await visit(join(path, name))
  }
  for (const path of [...paths].sort()) await visit(path)
  return { files: files.map(file => file[0]), latest: Math.max(0, ...files.map(file => file[2])),
    proof: createHash('sha256').update(JSON.stringify(files)).digest('hex') }
}

// The working folder a JSONL record names first. A line that is not JSON ends the search: the record is then kept.
async function recordedFolder(path, read) {
  const file = createReadStream(path)
  const stream = path.endsWith('.zst') ? file.pipe(createZstdDecompress()) : file
  file.on('error', error => stream.destroy(error))
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      const folder = read(JSON.parse(line))
      if (typeof folder === 'string') return folder
    }
    return null
  } finally { file.destroy(); stream.destroy() }
}

async function claude(home) {
  const items = new Map()
  for (const project of await entries(join(home, CLAUDE))) {
    if (!project.isDirectory()) continue
    for (const entry of await entries(join(home, CLAUDE, project.name))) {
      const id = entry.name.replace(/[.]jsonl$/u, '')
      if (!UUID.test(id)) continue
      const item = items.get(id) ?? { harness: 'claude', id, ids: [id], paths: [] }
      item.paths.push(join(CLAUDE, project.name, entry.name))
      items.set(id, item)
    }
  }
  return [...items.values()].map(item => {
    const record = item.paths.find(path => path.endsWith('.jsonl'))
    return { ...item, folder: async () => record ? recordedFolder(join(home, record), line => line.cwd) : null }
  })
}

// The databases the CLI itself opens: `sqlite_home` (config.toml, then CODEX_SQLITE_HOME), else CODEX_HOME; the highest number.
// One that is there and cannot be read throws: without it the families are unknown.
async function codexRows(home) {
  const base = join(home, '.codex')
  const top = (await readFile(join(base, 'config.toml'), 'utf8').catch(absent) ?? '').split(/^\s*\[/mu)[0]
  const set = /^\s*sqlite_home\s*=\s*(?:"([^"]*)"|'([^']*)')/mu.exec(top)
  const folder = resolve(base, set?.[1] ?? set?.[2] ?? process.env.CODEX_SQLITE_HOME ?? '')
  const names = await readdir(folder).catch(absent) ?? []
  const read = (prefix, queries) => {
    const versions = names.flatMap(name => new RegExp(`^${prefix}_(\\d+)[.]sqlite$`, 'u').exec(name)?.[1] ?? [])
    if (!versions.length) return queries.map(() => [])
    const database = new DatabaseSync(join(folder, `${prefix}_${Math.max(...versions.map(Number))}.sqlite`), { readOnly: true, timeout: 5000 })
    try { return queries.map(query => database.prepare(query).all()) } finally { database.close() }
  }
  const [edges, threads] = read('state', ['SELECT * FROM thread_spawn_edges', 'SELECT * FROM threads'])
  const [turns, items] = read('thread_history', ['SELECT DISTINCT thread_id FROM thread_turns', 'SELECT DISTINCT thread_id FROM thread_items'])
  return { edges, threads, history: new Set([...turns, ...items].map(row => row.thread_id)) }
}

async function sessionMeta(path) {
  let meta
  await recordedFolder(path, line => { meta = line.payload; return '' })
  return meta
}

// Deleting a Codex thread also removes every descendant thread, so one item is a whole family (data-retention.md "Codex family").
async function codex(home) {
  const files = new Map()
  for (const top of CODEX) {
    for (const entry of await readdir(join(home, top), { recursive: true, withFileTypes: true }).catch(absent) ?? []) {
      const id = entry.isFile() && ROLLOUT.exec(entry.name)?.[1]
      if (id) files.set(id, [...files.get(id) ?? [], relative(home, join(entry.parentPath, entry.name))])
    }
  }
  if (!files.size) return []
  const { edges, threads, history } = await codexRows(home)
  // `first.get(x)`: the threads to remove before x (its children, and the forks that still read its history).
  const first = new Map(), linked = new Map(), folders = new Map()
  const add = (map, from, to) => map.set(from, (map.get(from) ?? new Set()).add(to))
  const relate = (kept, gone) => {
    if (!kept || !gone || kept === gone) return
    add(first, kept, gone); add(linked, kept, gone); add(linked, gone, kept)
  }
  for (const edge of edges) relate(edge.parent_thread_id, edge.child_thread_id)
  for (const row of threads) relate(row.attached_thread_parent_id, row.id)
  for (const [id, paths] of files) {
    const recorded = []
    for (const path of paths) {
      try {
        const meta = await sessionMeta(join(home, path))
        relate(meta.parent_thread_id ?? meta.source?.subagent?.thread_spawn?.parent_thread_id, id)
        relate(meta.history_base?.thread_id, id)
        recorded.push(meta.cwd ?? null)
      } catch { recorded.push(null) } // no readable folder keeps the family
    }
    folders.set(id, recorded)
  }
  const updated = new Map(threads.map(row => [row.id, row.updated_at_ms ?? row.updated_at * 1000]))
  const grouped = new Set(), families = []
  for (const start of [...files.keys()].sort()) {
    if (grouped.has(start)) continue
    const ids = [start]
    grouped.add(start)
    for (const id of ids) for (const next of linked.get(id) ?? []) if (!grouped.has(next)) { grouped.add(next); ids.push(next) }
    ids.sort()
    const order = [], seen = new Set()
    const visit = id => {
      if (seen.has(id)) return
      seen.add(id)
      for (const before of first.get(id) ?? []) visit(before)
      if (files.has(id)) order.push(id)
    }
    ids.forEach(visit)
    const children = new Set(ids.flatMap(id => [...first.get(id) ?? []]))
    // Text only the database holds: nothing copies it, and deleting its parent deletes it.
    const only = ids.filter(id => !files.has(id) && history.has(id))
    const cwds = ids.flatMap(id => folders.get(id) ?? [])
    families.push({ harness: 'codex', id: ids.find(id => !children.has(id)) ?? ids[0], ids, order,
      paths: ids.flatMap(id => files.get(id) ?? []).sort(), uncopied: only.length > 0,
      latest: Math.max(0, ...only.map(id => updated.get(id) ?? Infinity)), folder: async () => cwds })
  }
  return families
}

// A family is a conversation with the ones it started as children; it is kept or removed as a whole.
async function antigravity(home) {
  const ids = (await entries(join(home, AGY, 'conversations'))).map(entry => entry.name.replace(/[.]db$/u, '')).filter(id => UUID.test(id))
  if (!ids.length) return []
  const parents = new Map(), folders = new Map()
  const database = new DatabaseSync(join(home, AGY, 'conversation_summaries.db'), { readOnly: true })
  try {
    for (const row of database.prepare('SELECT conversation_id, parent_conversation_id, workspace_uris FROM conversation_summaries').all()) {
      if (row.parent_conversation_id) parents.set(row.conversation_id, row.parent_conversation_id)
      try { folders.set(row.conversation_id, fileURLToPath(JSON.parse(row.workspace_uris)[0])) } catch { /* none recorded */ }
    }
    for (const row of database.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all()) parents.set(row.conversation_id, row.parent_id)
  } finally { database.close() }
  const families = new Map()
  for (const id of ids) {
    let top = id
    for (const seen = new Set(); parents.has(top) && !seen.has(top); top = parents.get(top)) seen.add(top)
    const item = families.get(top) ?? { harness: 'antigravity', id: top, ids: [], paths: [] }
    item.ids.push(id)
    item.paths.push(...['.db', '.db-wal'].map(end => join(AGY, 'conversations', id + end)), join(AGY, 'brain', id, '.system_generated'))
    families.set(top, item)
  }
  return [...families.values()].map(item => ({ ...item, folder: async () => folders.get(item.id) ?? null }))
}

// `thread/delete` on an app server of our own, over stdio: the same code as `codex delete`, but it returns the reason, and it
// never goes through the shared daemon, which would delete a thread it has open. Stops at the first thread that is not removed.
async function deleteThreads(ids, env) {
  const child = spawn('codex', ['app-server', '--stdio'], { env, stdio: ['pipe', 'pipe', 'ignore'] })
  const answers = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  let failure = null, requests = 0
  child.on('error', error => { failure = error.message })
  child.stdin.on('error', () => {}) // an exit shows as the end of the answers
  const send = message => child.stdin.write(`${JSON.stringify(message)}\n`)
  const ask = async (method, params) => {
    const id = ++requests
    send({ id, method, params })
    const timer = setTimeout(() => { failure = 'no answer in time'; child.kill('SIGKILL') }, 120_000)
    try {
      for (let line = await answers.next(); !line.done; line = await answers.next()) {
        const answer = JSON.parse(line.value)
        if (answer.id !== id || answer.method) continue
        if (answer.result) return
        throw new Error(answer.error?.message ?? 'no result')
      }
      throw new Error(failure ?? 'codex app-server exited without an answer')
    } finally { clearTimeout(timer) }
  }
  let thread = ids[0]
  try {
    await ask('initialize', { clientInfo: { name: 'bellteam-retention', version: '1' } })
    send({ method: 'initialized' })
    for (thread of ids) await ask('thread/delete', { threadId: thread })
    return { outcome: 'removed' }
  } catch (error) {
    return { outcome: 'failed', thread, reason: String(error.message).slice(0, 500) }
  } finally { child.kill() }
}

const operations = {
  async list({ home, root, before, held, mode }) {
    const used = new Set(held), items = [], failed = []
    const inside = cwd => cwd === root || cwd?.startsWith(root + sep)
    for (const source of [claude, codex, antigravity]) {
      let found
      try { found = await source(home) } catch (error) {
        if (source !== codex) throw error
        failed.push({ item: 'codex', error: 'RETENTION_CODEX_UNREADABLE' })
        continue
      }
      for (const { folder, ...item } of found) {
        if (used.has(item.id) || item.ids.some(id => used.has(id))) continue
        if (item.uncopied && mode === 'move') continue
        try {
          const { latest } = await inspect(home, item.paths)
          if (!latest || Math.max(latest, item.latest ?? 0) >= before) continue
          // Only what BellTeam started: every recorded working folder inside its root.
          const cwds = [await folder()].flat()
          if (cwds.length && cwds.every(inside)) items.push(item)
        } catch { /* a record that cannot be read completely is kept */ }
      }
    }
    return { items, failed }
  },
  async describe({ home, item }) {
    const { files, proof } = await inspect(home, item.paths)
    return { files, proof }
  },
  // `proof`: the copy must still match (move). Without one (delete) the record must still be past its period.
  async remove({ home, item, proof }) {
    let family
    if (item.harness === 'codex') {
      // The family is built again: a member or file that appeared since the copy keeps all of it.
      family = (await codex(home)).find(found => found.id === item.id)
      if (!family) return { outcome: (await inspect(home, item.paths)).files.length ? 'changed' : 'gone' }
      if (String([family.ids, family.paths]) !== String([item.ids, item.paths])) return { outcome: 'changed' }
      if (proof ? family.uncopied : family.latest >= item.before) return { outcome: 'changed' }
    }
    const now = await inspect(home, item.paths)
    if (!now.files.length) return { outcome: 'gone' }
    if (proof ? now.proof !== proof : now.latest >= item.before) return { outcome: 'changed' }
    const options = { env: { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex') }, timeout: 120_000 }
    // One thread at a time, children and forks first, so no delete reaches a thread that was not judged.
    if (family) return deleteThreads(family.order, options.env)
    else if (item.harness === 'antigravity') {
      for (const id of item.ids) {
        if (await lstat(join(home, AGY, 'conversations', `${id}.db`)).catch(absent)) await run('agy', ['conversations', 'clean', '--yes', id], options)
        await rm(join(home, AGY, 'brain', id, '.system_generated'), { recursive: true, force: true })
      }
    } else for (const path of item.paths) await rm(join(home, path), { recursive: true, force: true })
    return { outcome: 'removed' }
  },
  // While BellTeam keeps sessions longer than Claude does, Claude is told not to delete them; the previous value comes back afterwards.
  async claudeCleanup({ home, keep }) {
    const path = join(home, '.claude/settings.json'), kept = join(home, '.claude/bellteam-cleanup-previous.json')
    const saved = await json(kept)
    if (!keep && !saved) return {}
    const settings = await json(path) ?? {}
    if (keep) {
      if (settings.cleanupPeriodDays === KEEP_DAYS) return {}
      // Recorded first, so a restart between the two writes never loses the previous value.
      if (!saved) await writeAtomic(kept, { previous: settings.cleanupPeriodDays ?? null })
      await writeAtomic(path, { ...settings, cleanupPeriodDays: KEEP_DAYS })
      return {}
    }
    // A value someone else wrote meanwhile stays.
    if (settings.cleanupPeriodDays === KEEP_DAYS) {
      const { cleanupPeriodDays, ...rest } = settings
      await writeAtomic(path, saved.previous === null ? rest : { ...rest, cleanupPeriodDays: saved.previous })
    }
    await rm(kept, { force: true })
    return {}
  },
}

export const handle = request => operations[request.op](request)

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  process.stdout.write(JSON.stringify(await handle(JSON.parse(input))))
}
