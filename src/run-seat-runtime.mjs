// Executed by the fixed seat entry, after all UID/GID slots have changed.
import { basename, dirname, isAbsolute, join } from 'node:path'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { ProjectFiles } from './project-files.mjs'
import { SEAT_PROJECT_METHODS } from './seat-runtime.mjs'
import { configureHarnesses, writeHarnessConfig } from './harness-config.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'
import { installBundledSkills } from './bundled-skills.mjs'
import { ensureSharedGitConfig } from './bot-environment.mjs'
import { removeSeatClaudeCopies, removeSeatThroughlineCopies } from './bot-environment.mjs'
import { readImageBytes } from './message-assets.mjs'
import { aitermExecutionRegistration } from './aiterm-hooks.mjs'
import { CharacterSheets } from './character-sheets.mjs'
import { operateMembersProject } from './members-project-files.mjs'
import { migrateThroughlineStorage } from './runtime-home.mjs'
import { listUserTools } from './user-tools.mjs'

function temporaryImagePath(path) {
  if (typeof path !== 'string' || !isAbsolute(path)
    || !/^bellteam-(?:image-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|gif)|file-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.[a-z0-9]{1,10})?)$/u.test(basename(path)))
    throw new Error('SEAT_IMAGE_PATH_INVALID')
  return path
}

async function operate(request) {
  const bots = new Map((request.profiles ?? []).map(bot => [bot.id, bot]))
  switch (request.action) {
    case 'members-project':
      return operateMembersProject({ root: request.root, home: request.home }, request.operation, request.params)
    case 'aiterm-registration':
      return aitermExecutionRegistration()
    case 'project': {
      // The body resolves the job title (the master is 0600 for the body's UID, unreadable here); this child never reads it.
      const projects = new ProjectFiles()
      if (!SEAT_PROJECT_METHODS.includes(request.method))
        throw new Error('SEAT_PROJECT_OPERATION_INVALID')
      return projects[request.method](...request.args)
    }
    case 'configure-harnesses':
      await installBundledSkills(request.root)
      await ensureSharedGitConfig(request.root, { home: request.home })
      return configureHarnesses(bots, request.home, { aiterm: async () => request.aiterm, callBridge: request.callBridge, personalMcps: request.personalMcps ?? [], ...(request.codemode === 'off' ? { codemodeActive: [] } : {}) })
    case 'list-user-tools':
      return Object.keys(HARNESS_TABLE).filter(id => HARNESS_TABLE[id].runsCli).flatMap(harness => { try { return listUserTools(harness, request.home).map(tool => ({ harness, ...tool })) } catch { return [] } })
    case 'write-harness-config':
      await ensureSharedGitConfig(request.root, { home: request.home })
      return writeHarnessConfig(bots, request.home, { aiterm: async () => request.aiterm, callBridge: request.callBridge, ...(request.codemode === 'off' ? { codemodeActive: [] } : {}) })
    case 'throughline-storage':
      return migrateThroughlineStorage(process.env)
    case 'remove-claude-copies':
      return { claude: await removeSeatClaudeCopies(bots), throughline: await removeSeatThroughlineCopies(bots) }
    case 'read-image':
      return { data: (await readImageBytes(request.image, request.maxBytes)).toString('base64') }
    case 'write-image': {
      const path = temporaryImagePath(request.path)
      const bytes = await readImageBytes({ data: request.data })
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
      return null
    }
    case 'remove-image':
      await rm(temporaryImagePath(request.path), { force: true })
      return null
    case 'character-sheet-list':
      if (!isAbsolute(request.project)) throw new Error('SEAT_RUNTIME_ARGUMENTS')
      return new CharacterSheets({ projectPath: () => request.project }).list(null)
    default: throw new Error('SEAT_RUNTIME_OPERATION_INVALID')
  }
}

try {
  if (process.getuid() !== 1000 || process.geteuid() !== 1000 || process.getgid() !== 1000)
    throw new Error('SEAT_RUNTIME_IDENTITY')
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const request = JSON.parse(Buffer.concat(chunks).toString())
  if (!isAbsolute(request.root) || !isAbsolute(request.home) || request.root !== process.cwd())
    throw new Error('SEAT_RUNTIME_ARGUMENTS')
  let response
  try { response = { result: await operate(request) ?? null } }
  catch (error) {
    response = { error: Object.fromEntries(['name', 'message', 'code', 'status'].filter(key => error[key] !== undefined).map(key => [key, error[key]])) }
  }
  process.stdout.write(JSON.stringify(response))
} catch {
  process.stderr.write('BELLTEAM_SEAT_RUNTIME_FAILED\n')
  process.exitCode = 1
}
