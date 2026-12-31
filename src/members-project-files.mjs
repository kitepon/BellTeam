import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { purgeSeatClaudeAutoMemory } from './bot-environment.mjs'
import { composeProjectInstructions } from './project-instructions.mjs'
import { listMemberDocs, readMemberDoc, writeMemberDoc } from './project-docs.mjs'

const exec = promisify(execFile)
const maximum = 16 * 1024 * 1024
const fail = () => { throw Object.assign(new Error('MEMBERS_PROJECT_INVALID'), { code: 'MEMBERS_PROJECT_INVALID' }) }
const exact = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === names.split(',').filter(Boolean).sort().join(',')
const text = value => typeof value === 'string' && Buffer.byteLength(value) <= maximum
const bot = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(value)

export function validateMembersProjectRequest(operation, params) {
  const fields = {
    'project.ensureRoot': '', 'project.claim': 'botId', 'project.initialize': 'botId',
    'project.remove': 'botId', 'project.readPreviousSession': 'botId',
    'project.writeInstructions': 'botId,body',
    'project.prepareStartupContext': 'botId,body,previousSession',
    'project.appendInstructions': 'botId,text', 'global.writeInstructions': 'body',
    'project.composeInstructions': 'botId,body',
    'project.docs.list': 'botId', 'project.docs.read': 'botId,path', 'project.docs.write': 'botId,content,path',
  }
  // `split: 'antigravity'` (optional, project body only) asks for the 24,000 B part split; runtime cuts it after the local compose.
  const splitting = ['project.writeInstructions', 'project.prepareStartupContext'].includes(operation) && params && Object.hasOwn(params, 'split')
  if (!Object.hasOwn(fields, operation) || !exact(params, fields[operation] + (splitting ? ',split' : ''))) fail()
  if (splitting && params.split !== 'antigravity') fail()
  if (Object.hasOwn(params, 'botId') && !bot(params.botId)) fail()
  for (const name of ['body', 'previousSession', 'text', 'path', 'content'])
    if (Object.hasOwn(params, name) && !text(params[name])) fail()
}

// CLAUDE.md only imports AGENTS.md; no Claude-only rule text exists (Owner 2026-12-10).
const CLAUDE_INSTRUCTIONS = '@AGENTS.md'

async function directory(path, create = false) {
  if (create) await mkdir(path, { recursive: true })
  const info = await lstat(path)
  if (!info.isDirectory() || info.uid !== process.getuid() || await realpath(path) !== path) fail()
}

async function file(path, body, mode, append = false) {
  const fd = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW
    | (append ? constants.O_APPEND : 0), mode)
  try {
    const info = await fd.stat()
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1) fail()
    if (!append) await fd.truncate(0)
    await fd.writeFile(body)
    await fd.chmod(mode)
  } finally { await fd.close() }
}

// Antigravity truncates one rule file at 24,000 B (antigravity.google/docs/rules.md, a147): part 1 is ~/.gemini/AGENTS.md,
// later parts are always_on rule files. Parts are whole lines (preferably cut before a SECTION line) and rejoin to the body.
const ANTIGRAVITY_FILE_LIMIT = 24000
const antigravityFrontmatter = (n, scope = 'global') => `---\ntrigger: always_on\ndescription: BellTeam ${scope} instructions (part ${n})\n---\n`
function splitAntigravityInstructions(body, scope = 'global') {
  const parts = []
  let rest = Buffer.from(body)
  for (;;) {
    const limit = ANTIGRAVITY_FILE_LIMIT - (parts.length ? Buffer.byteLength(antigravityFrontmatter(parts.length + 1, scope)) : 0)
    if (rest.length <= limit) { parts.push(rest.toString()); return parts }
    const window = rest.subarray(0, limit)
    let cut = window.lastIndexOf('\nSECTION ') + 1
    if (cut <= limit / 2) cut = window.lastIndexOf(0x0a) + 1
    // A single line longer than the limit: cut at the last whole UTF-8 character instead.
    if (cut <= 0) for (cut = limit; (rest[cut] & 0xc0) === 0x80; cut--);
    parts.push(rest.subarray(0, cut).toString()); rest = rest.subarray(cut)
  }
}

async function writeAntigravityInstructions(target, body) {
  const parts = splitAntigravityInstructions(body), rules = join(target, 'config/rules')
  await directory(target, true)
  await file(join(target, 'AGENTS.md'), parts[0], 0o600)
  if (parts.length > 1) { await directory(join(target, 'config'), true); await directory(rules, true) }
  let names = []
  try { await directory(rules); names = await readdir(rules) } catch (error) { if (error.code !== 'ENOENT') throw error }
  for (let n = 2; n <= parts.length; n++) await file(join(rules, `bellteam-global-${n}.md`), antigravityFrontmatter(n) + parts[n - 1], 0o600)
  for (const name of names) {
    const n = Number(name.match(/^bellteam-global-([1-9][0-9]*)\.md$/u)?.[1])
    if (n > parts.length) await rm(join(rules, name))
  }
}

// Antigravity project parts: part 1 stays in the project AGENTS.md, later parts are always_on workspace rules
// <project>/.agents/rules/bellteam-project-N.md (antigravity.google/docs/rules.md). Surplus N>=2 files are removed on shrink and when the harness is not Antigravity.
async function writeProjectInstructions(project, body, split) {
  const parts = split ? splitAntigravityInstructions(body, 'project') : [body], rules = join(project, '.agents/rules')
  await file(join(project, 'AGENTS.md'), parts[0], 0o644)
  if (parts.length > 1) { await directory(join(project, '.agents'), true); await directory(rules, true) }
  let names = []
  // An odd .agents never blocks an ordinary write; only a split write needs the folder to be ours.
  try { await directory(rules); names = await readdir(rules) } catch (error) { if (error.code !== 'ENOENT' && (split || error.code !== 'MEMBERS_PROJECT_INVALID')) throw error }
  for (let n = 2; n <= parts.length; n++) await file(join(rules, `bellteam-project-${n}.md`), antigravityFrontmatter(n, 'project') + parts[n - 1], 0o600)
  for (const name of names) {
    const n = Number(name.match(/^bellteam-project-([2-9]|[1-9][0-9]+)\.md$/u)?.[1])
    if (n > parts.length) await rm(join(rules, name))
  }
}

// The parent supplies root/home from its fixed SeatRuntime, never from the members DTO.
export async function operateMembersProject({ root, home }, operation, params) {
  validateMembersProjectRequest(operation, params)
  const botsRoot = join(root, 'bots')
  if (operation === 'global.writeInstructions') {
    await directory(home)
    for (const cli of ['.claude', '.codex', '.grok', '.cursor']) {
      const target = join(home, cli)
      await directory(target)
      await file(join(target, 'AGENTS.md'), params.body, 0o600)
      if (cli === '.claude') await file(join(target, 'CLAUDE.md'), CLAUDE_INSTRUCTIONS, 0o600)
    }
    await writeAntigravityInstructions(join(home, '.gemini'), params.body)
    // OpenCode does not expand CLAUDE.md's @AGENTS.md import, so it gets the full body in its own config folder.
    for (const target of ['.config', '.config/opencode']) await directory(join(home, target), true)
    await file(join(home, '.config/opencode/AGENTS.md'), params.body, 0o600)
    const entries = await readdir(botsRoot, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    for (const entry of entries) {
      if (entry.isDirectory() && bot(entry.name))
        await purgeSeatClaudeAutoMemory(join(botsRoot, entry.name), { home, botsRoot }).catch(() => {})
    }
    return null
  }
  if (operation === 'project.ensureRoot') { await directory(botsRoot, true); return null }
  await directory(botsRoot)
  const project = join(botsRoot, params.botId)
  if (operation === 'project.claim') {
    try { await mkdir(project) } catch (error) {
      if (error.code === 'EEXIST') throw Object.assign(new Error('BOT_PROJECT_EXISTS'), { code: 'BOT_PROJECT_EXISTS' })
      throw error
    }
    return null
  }
  try { await directory(project) } catch (error) {
    if (operation === 'project.remove' && error.code === 'ENOENT') {
      await purgeSeatClaudeAutoMemory(project, { home, botsRoot })
      return null
    }
    if (operation !== 'project.initialize' || error.code !== 'ENOENT') throw error
    await directory(project, true)
  }
  if (['project.remove', 'project.prepareStartupContext', 'project.writeInstructions'].includes(operation))
    await purgeSeatClaudeAutoMemory(project, { home, botsRoot })
  if (operation === 'project.remove') { await rm(project, { recursive: true, force: true }); return null }
  if (operation === 'project.initialize') {
    for (const target of ['docs', 'environment', 'assets', 'assets/character-sheet']) await directory(join(project, target), true)
    try {
      if ((await lstat(join(project, '.git'))).isSymbolicLink()) fail()
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      await exec('git', ['init', '-q'], { cwd: project })
    }
    return null
  }
  if (operation === 'project.readPreviousSession') {
    let fd
    try {
      await directory(join(project, 'memory'))
      fd = await open(join(project, 'memory/previous-session.md'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const info = await fd.stat()
      if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || info.size > maximum) fail()
      const buffer = Buffer.alloc(info.size + 1)
      let size = 0
      while (size < buffer.length) {
        const result = await fd.read(buffer, size, buffer.length - size, size)
        if (!result.bytesRead) break
        size += result.bytesRead
      }
      const after = await fd.stat()
      if (size !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) fail()
      return buffer.subarray(0, size).toString('utf8')
    } catch (error) { if (error.code === 'ENOENT') return ''; throw error }
    finally { await fd?.close() }
  }
  // Remote seat C1/C6 (modules/members/remote-seat.md): read-only compose and own-project docs.
  if (operation === 'project.composeInstructions') return composeProjectInstructions(project, params.body)
  if (operation === 'project.docs.list') return listMemberDocs(project)
  if (operation === 'project.docs.read') return readMemberDoc(project, params.path)
  if (operation === 'project.docs.write') return writeMemberDoc(project, params.path, params.content)
  if (operation === 'project.prepareStartupContext') {
    await directory(join(project, 'memory'), true)
    await file(join(project, 'memory/previous-session.md'), `${params.previousSession.trim()}\n`, 0o600)
  }
  if (operation === 'project.appendInstructions') await file(join(project, 'AGENTS.md'), params.text, 0o644, true)
  else {
    const body = await composeProjectInstructions(project, params.body)
    await writeProjectInstructions(project, body, params.split === 'antigravity')
    await file(join(project, 'CLAUDE.md'), CLAUDE_INSTRUCTIONS, 0o644)
  }
  return null
}
