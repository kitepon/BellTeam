// docs/architecture/modules/runtime/data-retention.md "transcripts". Seat side (UID 1000): the only code that reads or removes the
// AI run records under HOME. Run as a script it takes one JSON request on stdin and writes one JSON reply.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rm } from 'node:fs/promises'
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
const GROK = '.grok/sessions'
const OPENCODE_DB = '.local/share/opencode/opencode.db', OPENCODE_COPY = '.cache/bellteam-retention/opencode'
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
async function codexStore(home) {
  const base = join(home, '.codex')
  const top = (await readFile(join(base, 'config.toml'), 'utf8').catch(absent) ?? '').split(/^\s*\[/mu)[0]
  const set = /^\s*sqlite_home\s*=\s*(?:"([^"]*)"|'([^']*)')/mu.exec(top)
  const folder = resolve(base, set?.[1] ?? set?.[2] ?? process.env.CODEX_SQLITE_HOME ?? '')
  const names = await readdir(folder).catch(absent) ?? []
  return prefix => {
    const versions = names.flatMap(name => new RegExp(`^${prefix}_(\\d+)[.]sqlite$`, 'u').exec(name)?.[1] ?? [])
    return versions.length ? join(folder, `${prefix}_${Math.max(...versions.map(Number))}.sqlite`) : null
  }
}

async function codexRows(home) {
  const newest = await codexStore(home)
  const read = (prefix, queries) => {
    const path = newest(prefix)
    if (!path) return queries.map(() => [])
    const database = new DatabaseSync(path, { readOnly: true, timeout: 5000 })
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

// A Grok session is a folder; the sessions it started stand under its subagents/ and are session folders of their own.
// A family is all of them through every level.
async function grok(home) {
  const sessions = new Map()
  for (const project of await entries(join(home, GROK))) {
    if (!project.isDirectory()) continue
    for (const entry of await entries(join(home, GROK, project.name))) {
      if (!entry.isDirectory() || !UUID.test(entry.name)) continue
      const path = join(GROK, project.name, entry.name)
      const cwd = await json(join(home, path, 'summary.json')).then(summary => summary?.info?.cwd ?? null, () => null)
      const children = (await entries(join(home, path, 'subagents'))).map(child => child.name).filter(name => UUID.test(name))
      sessions.set(entry.name, { path, cwd, children })
    }
  }
  const linked = new Map(), started = new Set()
  const add = (from, to) => linked.set(from, [...linked.get(from) ?? [], to])
  for (const [id, { children }] of sessions) for (const child of children) if (sessions.has(child)) { add(id, child); add(child, id); started.add(child) }
  const grouped = new Set(), families = []
  for (const start of [...sessions.keys()].sort()) {
    if (grouped.has(start)) continue
    const ids = [start]
    grouped.add(start)
    for (const id of ids) for (const next of linked.get(id) ?? []) if (!grouped.has(next)) { grouped.add(next); ids.push(next) }
    ids.sort()
    const order = [], seen = new Set()
    const visit = id => {
      if (seen.has(id) || !sessions.has(id)) return
      seen.add(id)
      order.push(id)
      sessions.get(id).children.forEach(visit)
    }
    ids.filter(id => !started.has(id)).forEach(visit)
    ids.forEach(visit)
    families.push({ harness: 'grok', id: ids.find(id => !started.has(id)) ?? ids[0], ids, order,
      paths: ids.map(id => sessions.get(id).path).sort(), folder: async () => ids.map(id => sessions.get(id).cwd) })
  }
  return families
}

// Parents first, by Grok's own command. Grok (1.0.122) does not manage a subagent's session: deleting its parent leaves the
// folder, and deleting it answers "not found" with exit 0. Only a folder Grok disowns that way is removed here (unofficial). Grok's own files and search index are left to Grok.
async function deleteGrok(home, family) {
  const path = id => join(home, family.paths.find(found => found.endsWith(sep + id)))
  for (const id of family.order) {
    if (!existsSync(path(id))) continue
    try {
      const { stdout, stderr } = await run('grok', ['sessions', 'delete', id], { cwd: home, env: { ...process.env, HOME: home, GROK_HOME: join(home, '.grok') }, timeout: 120_000 })
      if (existsSync(path(id)) && `${stdout}${stderr}`.includes(`'${id}' not found`)) await rm(path(id), { recursive: true, force: true })
    } catch (error) {
      return { outcome: 'failed', thread: id, reason: String(error.stderr || error.message).slice(0, 500) }
    }
  }
  const left = family.order.find(id => existsSync(path(id)))
  return left ? { outcome: 'failed', thread: left, reason: 'the folder is still there after delete' } : { outcome: 'removed' }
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

// OpenCode keeps every session in one database. A family is a session with its children and forks; it is kept or removed as a whole.
function opencode(home) {
  if (!existsSync(join(home, OPENCODE_DB))) return []
  const database = new DatabaseSync(join(home, OPENCODE_DB), { readOnly: true, timeout: 5000 })
  let rows, messages
  try {
    rows = database.prepare('SELECT id, parent_id, fork_session_id, directory, time_updated FROM session_v2 ORDER BY id').all()
    messages = new Map(database.prepare('SELECT session_id, count(*) AS n, max(time_updated) AS latest FROM session_message GROUP BY session_id').all().map(row => [row.session_id, row]))
  } finally { database.close() }
  const byId = new Map(rows.map(row => [row.id, row])), linked = new Map()
  const add = (from, to) => linked.set(from, [...linked.get(from) ?? [], to])
  for (const row of rows) for (const other of [row.parent_id, row.fork_session_id]) if (byId.has(other)) { add(other, row.id); add(row.id, other) }
  const depth = row => { let n = 0; for (const seen = new Set(); byId.has(row?.parent_id) && !seen.has(row.id); row = byId.get(row.parent_id)) { seen.add(row.id); n++ } return n }
  const grouped = new Set(), families = []
  for (const { id: start } of rows) {
    if (grouped.has(start)) continue
    const ids = [start]
    grouped.add(start)
    for (const id of ids) for (const next of linked.get(id) ?? []) if (!grouped.has(next)) { grouped.add(next); ids.push(next) }
    ids.sort()
    const members = ids.map(id => byId.get(id))
    families.push({ harness: 'opencode', id: members.find(row => !byId.has(row.parent_id)).id, ids, paths: [],
      // Deepest first: deleting a session deletes its children.
      order: [...members].sort((a, b) => depth(b) - depth(a)).map(row => row.id),
      latest: Math.max(...ids.map(id => Math.max(byId.get(id).time_updated, messages.get(id)?.latest ?? 0))),
      proof: createHash('sha256').update(JSON.stringify(members.map(row => [row.id, row.time_updated, messages.get(row.id)?.n ?? 0, messages.get(row.id)?.latest ?? 0]))).digest('hex'),
      folder: async () => members.map(row => row.directory) })
  }
  return families
}

// BellTeam's own hooks and project settings stay out of these runs.
const opencodeEnv = home => ({ ...process.env, HOME: home, BELLTEAM_OPENCODE_HOOKS: 'off', OPENCODE_CONFIG_PROJECT_DISABLE: '1' })

// The CLI's own export of each member, as files under HOME for the copy; the database itself is never copied.
async function exportOpencode(home, item) {
  const folder = join(OPENCODE_COPY, item.id)
  await rm(join(home, folder), { recursive: true, force: true })
  await mkdir(join(home, folder), { recursive: true, mode: 0o700 })
  const files = []
  for (const id of item.ids) {
    const path = join(folder, `${id}.json`)
    const out = await open(join(home, path), 'w', 0o600)
    try {
      await new Promise((resolve, reject) => {
        const child = spawn('opencode', ['session', 'export', '--standalone', id], { env: opencodeEnv(home), stdio: ['ignore', out.fd, 'ignore'], timeout: 120_000 })
        child.on('error', reject)
        child.on('close', code => code === 0 ? resolve() : reject(Object.assign(new Error('opencode export failed'), { code: 'RETENTION_OPENCODE_EXPORT_FAILED' })))
      })
    } finally { await out.close() }
    files.push(path)
  }
  return files
}

async function removeOpencode(home, item, proof) {
  await rm(join(home, OPENCODE_COPY, item.id), { recursive: true, force: true })
  const present = () => { const ids = new Set(opencode(home).flatMap(found => found.ids)); return item.ids.filter(id => ids.has(id)) }
  const family = opencode(home).find(found => found.id === item.id)
  if (!family) return { outcome: present().length ? 'changed' : 'gone' }
  if (String(family.ids) !== String(item.ids) || (proof ? family.proof !== proof : family.latest >= item.before)) return { outcome: 'changed' }
  for (const id of family.order) {
    try { await run('opencode', ['session', 'delete', '--standalone', id], { env: opencodeEnv(home), timeout: 120_000 }) } catch (error) {
      return { outcome: 'failed', thread: id, reason: String(error.stderr || error.message).slice(0, 500) }
    }
  }
  const left = present()
  return left.length ? { outcome: 'failed', thread: left[0], reason: 'still in the database after delete' } : { outcome: 'removed' }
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
  async list({ home, root, before, held, mode, holdAllGrok }) {
    const used = new Set(held), items = [], failed = []
    const inside = cwd => cwd === root || cwd?.startsWith(root + sep)
    // Copies an earlier run could not finish.
    await rm(join(home, OPENCODE_COPY), { recursive: true, force: true })
    for (const source of [claude, codex, antigravity, opencode, ...holdAllGrok ? [] : [grok]]) {
      let found
      try { found = await source(home) } catch (error) {
        if (source !== codex && source !== opencode && source !== grok) throw error
        failed.push({ item: source.name, error: `RETENTION_${source.name.toUpperCase()}_UNREADABLE` })
        continue
      }
      for (const { folder, ...item } of found) {
        if (used.has(item.id) || item.ids.some(id => used.has(id))) continue
        if (item.uncopied && mode === 'move') continue
        try {
          // OpenCode's records are rows, not files: their time came with the family.
          const { latest } = item.harness === 'opencode' ? item : await inspect(home, item.paths)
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
    if (item.harness === 'opencode') return { files: await exportOpencode(home, item), proof: item.proof }
    const { files, proof } = await inspect(home, item.paths)
    return { files, proof }
  },
  // `proof`: the copy must still match (move). Without one (delete) the record must still be past its period.
  async remove({ home, item, proof }) {
    if (item.harness === 'opencode') return removeOpencode(home, item, proof)
    let family
    if (item.harness === 'codex' || item.harness === 'grok') {
      // The family is built again: a member or file that appeared since the copy keeps all of it.
      family = (await (item.harness === 'codex' ? codex : grok)(home)).find(found => found.id === item.id)
      if (!family) return { outcome: (await inspect(home, item.paths)).files.length ? 'changed' : 'gone' }
      if (String([family.ids, family.paths]) !== String([item.ids, item.paths])) return { outcome: 'changed' }
      if (proof ? family.uncopied : family.latest >= item.before) return { outcome: 'changed' }
    }
    const now = await inspect(home, item.paths)
    if (!now.files.length) return { outcome: 'gone' }
    if (proof ? now.proof !== proof : now.latest >= item.before) return { outcome: 'changed' }
    const options = { env: { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex') }, timeout: 120_000 }
    // One thread at a time, children and forks first, so no delete reaches a thread that was not judged.
    if (item.harness === 'grok') return deleteGrok(home, family)
    else if (family) return deleteThreads(family.order, options.env)
    else if (item.harness === 'antigravity') {
      for (const id of item.ids) {
        if (await lstat(join(home, AGY, 'conversations', `${id}.db`)).catch(absent)) await run('agy', ['conversations', 'clean', '--yes', id], options)
        await rm(join(home, AGY, 'brain', id, '.system_generated'), { recursive: true, force: true })
      }
    } else for (const path of item.paths) await rm(join(home, path), { recursive: true, force: true })
    return { outcome: 'removed' }
  },
  // Codex has no command for this (an unofficial adapter): the history database the CLI opens gives its free pages back to the
  // file system. No row or schema changes and no full VACUUM; only a database already set to incremental vacuum.
  async compactCodex({ home }) {
    const path = (await codexStore(home))('thread_history')
    if (!path) return {}
    const database = new DatabaseSync(path, { timeout: 1500 })
    const pragma = name => database.prepare(`PRAGMA ${name}`).get()[name]
    try {
      if (pragma('auto_vacuum') !== 2) return {}
      for (let free = pragma('freelist_count'); free;) {
        database.exec('PRAGMA incremental_vacuum(4096)')
        const left = pragma('freelist_count')
        if (left >= free) break
        free = left
      }
      database.exec('PRAGMA wal_checkpoint(PASSIVE)')
      return {}
    } catch (error) {
      // SQLITE_BUSY: Codex is writing. The next run goes on.
      if ((error.errcode & 0xff) === 5) return { busy: true }
      throw error
    } finally { database.close() }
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
