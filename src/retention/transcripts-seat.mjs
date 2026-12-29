// docs/architecture/modules/runtime/data-retention.md "transcripts". Seat side (UID 1000): the only code that reads or removes the
// AI run records under HOME. Run as a script it takes one JSON request on stdin and writes one JSON reply.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { writeAtomic } from '../json-file.mjs'

const run = promisify(execFile)
const ID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const UUID = new RegExp(`^${ID}$`, 'u'), ROLLOUT = new RegExp(`^rollout-.*-(${ID})[.]jsonl$`, 'u')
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
  const stream = createReadStream(path)
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      const folder = read(JSON.parse(line))
      if (typeof folder === 'string') return folder
    }
    return null
  } finally { stream.destroy() }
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

async function codex(home) {
  const items = new Map()
  for (const top of CODEX) {
    for (const entry of await readdir(join(home, top), { recursive: true, withFileTypes: true }).catch(absent) ?? []) {
      const id = entry.isFile() && ROLLOUT.exec(entry.name)?.[1]
      if (!id) continue
      const item = items.get(id) ?? { harness: 'codex', id, ids: [id], paths: [] }
      item.paths.push(relative(home, join(entry.parentPath, entry.name)))
      items.set(id, item)
    }
  }
  return [...items.values()].map(item => ({ ...item, folder: () => recordedFolder(join(home, item.paths[0]), line => line.payload?.cwd) }))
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

const operations = {
  async list({ home, root, before, held }) {
    const used = new Set(held), items = []
    for (const source of [claude, codex, antigravity]) {
      for (const { folder, ...item } of await source(home)) {
        if (used.has(item.id) || item.ids.some(id => used.has(id))) continue
        try {
          const { latest } = await inspect(home, item.paths)
          if (!latest || latest >= before) continue
          // Only what BellTeam started: a recorded working folder inside its root.
          const cwd = await folder()
          if (cwd === root || cwd?.startsWith(root + sep)) items.push(item)
        } catch { /* a record that cannot be read completely is kept */ }
      }
    }
    return { items }
  },
  async describe({ home, item }) {
    const { files, proof } = await inspect(home, item.paths)
    return { files, proof }
  },
  // `proof`: the copy must still match (move). Without one (delete) the record must still be past its period.
  async remove({ home, item, proof }) {
    const now = await inspect(home, item.paths)
    if (!now.files.length) return { outcome: 'gone' }
    if (proof ? now.proof !== proof : now.latest >= item.before) return { outcome: 'changed' }
    const options = { env: { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex') }, timeout: 120_000 }
    if (item.harness === 'codex') await run('codex', ['delete', '--force', item.id], options)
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
