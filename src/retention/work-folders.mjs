// docs/architecture/modules/runtime/data-retention.md "workdirs". The server side of the work folder owner: it never touches a
// Bot's files itself (work-folders-seat.mjs does, as the seat user) and keeps the record a restore reads.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { PassThrough, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { writeAtomic } from '../json-file.mjs'
import { seatCommandSpec } from '../seat-command.mjs'
import { createSeatProcessRunner } from '../seat-process.mjs'
import { FOLDER_NAME, folderPath } from './work-folders-seat.mjs'

const WORKER = fileURLToPath(new URL('./work-folders-seat.mjs', import.meta.url))
const failure = code => Object.assign(new Error(code), { code })

export const seatAccess = {
  call: async (project, request) => JSON.parse((await createSeatProcessRunner(project, { environment: 'base' })(process.execPath, [WORKER], { input: JSON.stringify(request) })).stdout),
  spawn(project, command, args) {
    const spec = seatCommandSpec(command, args, { project, environment: 'base' })
    return spawn(spec.command, spec.args, { env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] })
  },
}

const exit = child => new Promise((resolve, reject) => {
  child.once('error', reject)
  child.once('close', resolve)
})

// A tar.zst of `paths` under `folder`, read as the seat user.
export function tarStream(seat, project, folder, paths) {
  const child = seat.spawn(project, 'tar', ['--zstd', '-C', folder, '-cf', '-', '--', ...paths])
  const out = new PassThrough()
  child.stdout.pipe(out, { end: false })
  child.stderr.resume()
  child.stdin.end()
  // A tar that failed ("file changed as we read it" too) must never pass for a whole archive.
  exit(child).then(code => code === 0 ? out.end() : out.destroy(failure('RETENTION_PACK_FAILED')), error => out.destroy(error))
  out.once('close', () => { if (child.exitCode === null) child.kill('SIGTERM') })
  return out
}

// `bots()` answers the local Bots [{ id, project }]; `commands()` answers { botId: [active command schedule] }.
export function createWorkFolders({ root, bots, commands = async () => ({}), seat = seatAccess, now = Date.now }) {
  const movedPath = join(root, 'state/retention/moved.json')
  const readMoved = async () => { try { return JSON.parse(await readFile(movedPath, 'utf8')) } catch (error) { if (error.code === 'ENOENT') return {}; throw error } }
  // Listing (which clears leftovers) and restoring never overlap; record writes are one at a time.
  let queue = Promise.resolve()
  const serial = work => { const next = queue.then(work); queue = next.catch(() => {}); return next }
  const record = (id, value) => serial(async () => {
    const moved = await readMoved(), previous = moved[id]
    if (value) moved[id] = value; else delete moved[id]
    await mkdir(join(root, 'state/retention'), { recursive: true, mode: 0o700 })
    await writeAtomic(movedPath, moved)
    return previous
  })
  const context = async () => ({ bots: await bots(), commands: await commands(), shared: join(root, 'shared') })
  const find = async itemId => {
    const [botId, ...rest] = itemId.split('#'), name = rest.join('#')
    const bot = (await bots()).find(item => item.id === botId)
    if (!bot || !FOLDER_NAME.test(name)) throw failure('RETENTION_ITEM_INVALID')
    return { bot, name }
  }

  const owner = {
    kind: 'workdirs', moveOnly: true,
    list: ({ before }) => serial(async () => {
      const request = await context()
      if (!request.bots.length) return []
      const { items } = await seat.call(request.bots[0].project, { ...request, op: 'list', before: before.getTime() })
      return items.map(item => ({ item_id: `${item.botId}#${item.name}` }))
    }),
    async export(itemId) {
      const { bot, name } = await find(itemId)
      const proof = await seat.call(bot.project, { op: 'describe', bot, name })
      const path = folderPath(name)
      return { name: `${name}.tar.zst`, stream: tarStream(seat, bot.project, join(bot.project, 'work', dirname(path)), [basename(path)]), proof }
    },
    async remove(itemId, { proof, stored, digest, bytes, destination }) {
      const { bot, name } = await find(itemId)
      const at = new Date(now()).toISOString()
      const note = [`# ${name} was moved to storage`, '', `- When: ${at}`, `- Where: ${destination}, ${stored}`,
        `- Size: ${proof.bytes} bytes (archive ${bytes} bytes)`, `- Unpushed branches: ${proof.branches.join(', ') || 'none'}`,
        `- To bring it back: BellTeam MCP \`restore_work_folder\` with name "${name}".`, ''].join('\n')
      // Recorded before anything is deleted, so a restart never leaves a moved folder that cannot be called back.
      const previous = await record(itemId, { stored, digest, bytes, destination, at })
      const { outcome } = await seat.call(bot.project, { ...await context(), op: 'remove', bot, name, proof: proof.proof, note })
      if (outcome !== 'removed') await record(itemId, previous)
      return outcome
    },
  }

  const restore = (botId, name, destinations) => serial(async () => {
    if (typeof name !== 'string' || !FOLDER_NAME.test(name)) throw failure('RETENTION_NAME_INVALID')
    const { bot } = await find(`${botId}#${name}`)
    const entry = (await readMoved())[`${botId}#${name}`]
    if (!entry) throw failure('RETENTION_RESTORE_UNKNOWN')
    const destination = destinations[entry.destination]
    if (!destination || !(await destination.state()).ready) throw failure('RETENTION_DESTINATION_UNREACHABLE')
    const begun = await seat.call(bot.project, { op: 'restoreBegin', bot, name })
    if (begun.exists) throw failure('RETENTION_RESTORE_EXISTS')
    const { temporary } = begun
    let committed = false
    try {
      const child = seat.spawn(bot.project, 'tar', ['--zstd', '-C', temporary, '-xf', '-'])
      child.stdout.resume()
      child.stderr.resume()
      const done = exit(child), hash = createHash('sha256')
      const counted = new Transform({ transform(chunk, _encoding, next) { hash.update(chunk); next(null, chunk) } })
      const [, code] = await Promise.all([pipeline(await destination.read(entry.stored), counted, child.stdin), done])
      // Digest first: a damaged copy also fails tar, and the cause is the copy.
      if (hash.digest('hex') !== entry.digest) throw failure('RETENTION_COPY_MISMATCH')
      if (code !== 0) throw failure('RETENTION_UNPACK_FAILED')
      const result = await seat.call(bot.project, { op: 'restoreCommit', bot, name, temporary })
      if (result.exists) throw failure('RETENTION_RESTORE_EXISTS')
      committed = true
      return { restored: result.folder }
    } finally {
      if (!committed) await seat.call(bot.project, { op: 'restoreDiscard', temporary })
    }
  })

  return { owner, restore }
}
