// docs/architecture/modules/runtime/data-retention.md "projects". Seat side (UID 1000): the only code that lists or deletes a Bot's
// rebuildable folders. Run as a script it takes one JSON request on stdin and writes one JSON reply.
import { execFile } from 'node:child_process'
import { lstat, readdir, rm } from 'node:fs/promises'
import { basename, dirname, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { processUses } from './work-folders-seat.mjs'

const run = promisify(execFile)
// Rebuildable folder name -> the manifests (beside it) its tool rebuilds it from.
const MANIFESTS = new Map([['node_modules', ['package.json']], ['target', ['Cargo.toml', 'pom.xml']],
  ['.venv', ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile']], ['.next', ['package.json']]])
const CACHES = ['npm', 'pip', 'uv', 'go-build', 'nuget', 'puppeteer']
// Top folders of a Bot project that are never entered. integrations/ holds live tools, which cannot be told from retired ones;
// the caches are judged on their own.
const KEPT_TOPS = new Set(['environment', 'integrations', 'docs', 'assets', '.local', '.cache'])

const isFolder = path => lstat(path).then(info => info.isDirectory(), () => false)
const entries = path => readdir(path, { withFileTypes: true })
const rebuildable = (parent, list, entry) => entry.isDirectory() && Boolean(MANIFESTS.get(entry.name)?.some(name => list.some(other => other.name === name)))

// Every rebuildable folder under `path` with the git repository it sits in; outside a repository nothing is "ignored", so nothing is taken.
// Clone workspaces belong to seat-clones and are not entered.
async function* candidates(top, path = top, repo = null) {
  const list = await entries(path).catch(() => [])
  if (list.some(entry => entry.name === '.bellteam-clone')) return
  if (list.some(entry => entry.name === '.git')) repo = path
  for (const entry of list) {
    if (!entry.isDirectory() || entry.name === '.git') continue
    const child = join(path, entry.name)
    if ((path === top && KEPT_TOPS.has(entry.name)) || child === join(top, 'work/.clones')) continue
    if (rebuildable(path, list, entry)) { if (repo) yield { path: child, repo } }
    else if (!MANIFESTS.has(entry.name)) yield* candidates(top, child, repo)
  }
}

// What has to be unchanged and idle. The Bot's own repository changes every day, so there it is the folder holding the
// manifest; the Bot project itself is never idle and keeps its folder.
const owning = (bot, { path, repo }) => repo !== bot.project ? repo : dirname(path) !== bot.project ? dirname(path) : null

// Newest file or link under `path`, the rebuildable folders left out. Folder times are not used: removing one candidate changes its parent's.
async function newest(path) {
  const list = await entries(path)
  let latest = 0
  for (const entry of list) {
    const child = join(path, entry.name)
    if (rebuildable(path, list, entry)) continue
    latest = Math.max(latest, entry.isDirectory() ? await newest(child) : (await lstat(child)).mtimeMs)
  }
  return latest
}

async function ignoredAndUntracked({ path, repo }) {
  const name = relative(repo, path)
  try { await run('git', ['-C', repo, 'check-ignore', '-q', '--', name + sep]) } catch { return false }
  return !(await run('git', ['-C', repo, 'ls-files', '--', name], { maxBuffer: 64 * 1024 * 1024 })).stdout
}

// `project` must be unchanged and without a process inside. A cache is its own project and needs at least one file.
const idle = async (project, before) => { const latest = await newest(project); return latest > 0 && latest < before && !await processUses(project) }

const operations = {
  async list({ bots, before }) {
    const items = []
    for (const bot of bots) {
      const judged = new Map()
      for await (const found of candidates(bot.project)) {
        try {
          const project = owning(bot, found)
          if (!project) continue
          if (!judged.has(project)) judged.set(project, await idle(project, before))
          if (judged.get(project) && await ignoredAndUntracked(found)) items.push({ botId: bot.id, path: found.path })
        } catch { /* a project that cannot be read completely is kept */ }
      }
      for (const name of CACHES) {
        const path = join(bot.project, '.cache', name)
        try { if (await isFolder(join(bot.project, '.cache')) && await isFolder(path) && await idle(path, before)) items.push({ botId: bot.id, path }) }
        catch { /* kept */ }
      }
    }
    return { items }
  },
  // Everything is judged again directly before deleting.
  async remove({ bot, path, before }) {
    if (!await isFolder(path)) return { outcome: 'gone' }
    let project = null
    const cache = join(bot.project, '.cache')
    if (dirname(path) === cache) { if (CACHES.includes(basename(path)) && await isFolder(cache)) project = path }
    else {
      for await (const found of candidates(bot.project))
        if (found.path === path) { if (await ignoredAndUntracked(found)) project = owning(bot, found); break }
    }
    if (!project || !await idle(project, before)) return { outcome: 'changed' }
    await rm(path, { recursive: true, force: true })
    return { outcome: 'removed' }
  },
}

export const handle = request => operations[request.op](request)

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  process.stdout.write(JSON.stringify(await handle(JSON.parse(input))))
}
