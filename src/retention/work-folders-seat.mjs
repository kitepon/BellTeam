// docs/architecture/modules/runtime/data-retention.md "workdirs". Seat side (UID 1000): the only code that reads, renames or deletes a
// Bot's work folders. Run as a script it takes one JSON request on stdin and writes one JSON reply.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

export const FOLDER_NAME = /^(?!\.)[A-Za-z0-9._#-]{1,150}$/u
const REMOVING = '.retention-removing-', DELETING = '.retention-deleting-', RESTORING = '.retention-restoring-', KEPT = '.retention-kept'
// Finished clones leave their deliverables in work/clone-out/<cloneId>/. The container's time moves with every new clone,
// so it is never an item itself; each folder in it is one, named clone-out#<cloneId>.
const CLONE_OUT = 'clone-out', CLONE = CLONE_OUT + '#'
export function folderPath(name) {
  if (!name.startsWith(CLONE)) return name
  const id = name.slice(CLONE.length)
  if (!FOLDER_NAME.test(id)) throw new Error('RETENTION_NAME_INVALID')
  return join(CLONE_OUT, id)
}
const git = promisify(execFile)
const absent = error => { if (error.code === 'ENOENT') return null; throw error }
const inside = (path, folder) => path === folder || path.startsWith(folder + sep)
const exists = async path => Boolean(await lstat(path).catch(absent))
const textOf = path => readFile(path, 'utf8').catch(error => { if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return ''; throw error })

// One pass over a folder: what was sent (proof), its age, and whether git ties it to something outside.
async function inspect(folder) {
  const manifest = createHash('sha256')
  let latest = 0, bytes = 0, linked = false
  const visit = async (path, relative, parent) => {
    const info = await lstat(path)
    latest = Math.max(latest, info.mtimeMs)
    if (info.isDirectory()) {
      manifest.update(JSON.stringify([relative, 'd', info.mode]))
      for (const name of (await readdir(path)).sort()) await visit(join(path, name), join(relative, name), path)
      return
    }
    const target = info.isSymbolicLink() ? await readlink(path) : null
    bytes += info.size
    manifest.update(JSON.stringify([relative, info.mode, info.size, info.mtimeMs, target]))
    const name = path.slice(parent.length + 1)
    // A linked worktree (".git" file) or a repository that has them ("worktrees/<name>/gitdir").
    if (info.isFile() && (name === '.git' || (name === 'gitdir' && dirname(parent).endsWith(sep + 'worktrees')))) {
      const link = (await readFile(path, 'utf8')).replace(/^gitdir: /u, '').trim()
      if (!inside(resolve(parent, link), folder)) linked = true
    }
  }
  await visit(folder, '', dirname(folder))
  return { proof: manifest.digest('hex'), latest, bytes, linked }
}

export async function processUses(folder) {
  for (const pid of await readdir('/proc').catch(absent) ?? []) {
    if (!/^\d+$/u.test(pid) || Number(pid) === process.pid) continue
    const base = join('/proc', pid)
    // A process of another user, or one that just ended, is not readable; seats all run as this user.
    const link = path => readlink(path).catch(() => null)
    const cwd = await link(join(base, 'cwd'))
    if (cwd && inside(cwd, folder)) return true
    for (const fd of await readdir(join(base, 'fd')).catch(() => [])) {
      const open = await link(join(base, 'fd', fd))
      if (open && inside(open, folder)) return true
    }
    for (const arg of (await readFile(join(base, 'cmdline'), 'utf8').catch(() => '')).split('\0'))
      if (arg && (arg.includes(folder + sep) || inside(resolve(cwd ?? '/', arg), folder))) return true
  }
  return false
}

// Every "objects/info/alternates" line under the Bot projects and the shared folder: [borrowing file, borrowed path].
async function borrowings(tops) {
  const found = []
  const visit = async path => {
    const entries = await readdir(path, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || ['node_modules', '.venv', 'target'].includes(entry.name)) continue
      const child = join(path, entry.name)
      if (entry.name !== 'objects') { await visit(child); continue }
      const file = join(child, 'info/alternates')
      for (const line of (await textOf(file)).split('\n')) if (line.trim()) found.push([file, resolve(child, line.trim())])
    }
  }
  for (const top of tops) await visit(top)
  return found
}

async function mentioned({ bots, commands }, bot, name, folder) {
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const full = new RegExp(`${escape(folder)}(?![A-Za-z0-9._#-])`, 'u')
  const short = new RegExp(`(?<![A-Za-z0-9._#-])work/${escape(name)}(?![A-Za-z0-9._#-])`, 'u')
  for (const other of bots) {
    const texts = [...commands[other.id] ?? [], await textOf(join(other.project, 'environment/env.sh')), await textOf(join(other.project, 'environment/setup.sh'))]
    if (texts.some(text => full.test(text) || (other.id === bot.id && short.test(text)))) return true
  }
  return false
}

const tops = ({ bots, shared }) => [...bots.map(bot => bot.project), shared]

// `at` is where the folder is now (renamed while it is being removed); `folder` is the path others know it by.
async function inUse(request, bot, name, at, state, borrowed) {
  const path = folderPath(name), folder = join(bot.project, 'work', path)
  // The clone that still has its workspace writes there.
  if (name.startsWith(CLONE) && await exists(join(bot.project, 'work/.clones', basename(path)))) return true
  return state.linked || borrowed.some(([from, to]) => inside(to, folder) && !inside(from, at) && !inside(from, folder))
    || await processUses(at) || await mentioned(request, bot, path, folder)
}

async function putBack(work, from, name) {
  if (!await exists(join(work, name))) await rename(from, join(work, name))
  else await rename(from, join(work, name + KEPT))
}

// A restart in the middle: a verified folder finishes being deleted, everything else goes back.
async function recover(work, names) {
  for (const entry of names) {
    if (entry.startsWith(DELETING) || entry.startsWith(RESTORING)) await rm(join(work, entry), { recursive: true, force: true })
    else if (entry.startsWith(REMOVING)) await putBack(work, join(work, entry), entry.slice(REMOVING.length))
  }
}

const operations = {
  async list(request) {
    const borrowed = await borrowings(tops(request))
    const items = []
    for (const bot of request.bots) {
      const work = join(bot.project, 'work')
      for (const [parent, prefix] of [[work, ''], [join(work, CLONE_OUT), CLONE]]) {
        await recover(parent, await readdir(parent).catch(absent) ?? [])
        for (const entry of await readdir(parent, { withFileTypes: true }).catch(absent) ?? []) {
          if (!entry.isDirectory() || !FOLDER_NAME.test(entry.name) || entry.name.endsWith(KEPT) || (!prefix && entry.name === CLONE_OUT)) continue
          const folder = join(parent, entry.name), name = prefix + entry.name
          try {
            const state = await inspect(folder)
            if (state.latest < request.before && !await inUse(request, bot, name, folder, state, borrowed)) items.push({ botId: bot.id, name })
          } catch { /* a folder that cannot be read completely is kept */ }
        }
      }
    }
    return { items }
  },
  async describe({ bot, name }) {
    const folder = join(bot.project, 'work', folderPath(name))
    const { proof, bytes } = await inspect(folder)
    const branches = []
    if (await exists(join(folder, '.git'))) {
      try {
        const run = async args => (await git('git', ['-C', folder, ...args])).stdout.split('\n').filter(Boolean)
        for (const branch of await run(['for-each-ref', '--format=%(refname:short)', 'refs/heads']))
          if ((await run(['rev-list', '--count', branch, '--not', '--remotes']))[0] !== '0') branches.push(branch)
      } catch { branches.push('(could not be read)') }
    }
    return { proof, bytes, branches }
  },
  async remove(request) {
    const { bot, name, proof, note } = request
    const folder = join(bot.project, 'work', folderPath(name)), parent = dirname(folder), base = basename(folder), held = join(parent, REMOVING + base)
    if (!await exists(folder)) return { outcome: 'gone' }
    await rename(folder, held)
    let verified = false
    try {
      const state = await inspect(held)
      verified = state.proof === proof && !await inUse(request, bot, name, held, state, await borrowings(tops(request)))
    } finally { if (!verified) await putBack(parent, held, base) }
    if (!verified) return { outcome: 'changed' }
    const doomed = join(parent, DELETING + base)
    await rename(held, doomed)
    await writeFile(folder + '.moved.md', note)
    await rm(doomed, { recursive: true, force: true })
    return { outcome: 'removed' }
  },
  async restoreBegin({ bot, name }) {
    const work = join(bot.project, 'work')
    if (await exists(join(work, folderPath(name)))) return { exists: true }
    await mkdir(work, { recursive: true })
    return { temporary: await mkdtemp(join(work, RESTORING)) }
  },
  async restoreCommit({ bot, name, temporary }) {
    const folder = join(bot.project, 'work', folderPath(name))
    if (await exists(folder)) { await rm(temporary, { recursive: true, force: true }); return { exists: true } }
    await mkdir(dirname(folder), { recursive: true })
    await rename(join(temporary, basename(folder)), folder)
    const now = new Date()
    await utimes(folder, now, now) // the period starts again
    await rm(temporary, { recursive: true, force: true })
    await rm(folder + '.moved.md', { force: true })
    return { folder }
  },
  async restoreDiscard({ temporary }) {
    await rm(temporary, { recursive: true, force: true })
    return {}
  },
}

export async function handle(request) {
  if (request.name !== undefined && !FOLDER_NAME.test(request.name)) throw new Error('RETENTION_NAME_INVALID')
  return operations[request.op](request)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  process.stdout.write(JSON.stringify(await handle(JSON.parse(input))))
}
