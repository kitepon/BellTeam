// docs/architecture/modules/runtime/data-retention.md "The run", "Data owners".
//
// Owner port (only the owner touches its files):
//   kind                                       a key of policy.days
//   moveOnly                                   true: delete mode never touches it
//   list({ before, mode })                     [{ item_id }] past the period and safe to remove
//   export(item_id)                            { name, stream, proof }; proof is whatever remove() needs to see that the source is unchanged
//   remove(item_id, { mode, proof, stored })   'removed' | 'gone' | 'changed'; 'changed' removes nothing
//
// Destination port; a failure in any of these is a destination error and stops the run:
//   state()                                    { ready: true } | { ready: false, reason }
//   put(path, readable), read(path), rename(from, to)
import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough, pipeline } from 'node:stream'
import { writeAtomic } from '../json-file.mjs'
import { readPolicy } from './policy.mjs'

const DAY_MS = 86_400_000
const SEGMENT = /^(?!\.\.?$)[A-Za-z0-9._#-]{1,200}$/u

class DestinationError extends Error {}
const atDestination = promise => promise.catch(error => { throw new DestinationError(error.code ?? error.message) })

async function copyAndCheck(owner, destination, itemId) {
  const source = await owner.export(itemId)
  if (!SEGMENT.test(source.name)) throw new Error('RETENTION_NAME_INVALID')
  const folder = `${owner.kind}/${itemId}`, partial = `${folder}/${source.name}.part`
  const hash = createHash('sha256'), sent = new PassThrough()
  let bytes = 0, sourceError = null
  source.stream.once('error', error => { sourceError = error })
  const counted = new PassThrough()
  counted.on('data', chunk => { hash.update(chunk); bytes += chunk.length })
  pipeline(source.stream, counted, sent, () => {})
  try { await destination.put(partial, sent) }
  catch (error) {
    source.stream.destroy()
    if (sourceError) throw sourceError
    throw new DestinationError(error.code ?? error.message)
  }
  if (sourceError) throw sourceError
  const digest = hash.digest('hex')
  // Read back in the same run, directly before removing: an earlier copy is never proof.
  const back = createHash('sha256')
  let read = 0
  await atDestination((async () => { for await (const chunk of await destination.read(partial)) { back.update(chunk); read += chunk.length } })())
  if (read !== bytes || back.digest('hex') !== digest) throw new DestinationError('COPY_MISMATCH')
  // The digest in the name keeps an earlier part of the same item from being overwritten.
  const stored = `${folder}/${digest.slice(0, 16)}-${source.name}`
  await atDestination(destination.rename(partial, stored))
  // The destination may have changed while copying (an unmounted or swapped share).
  const state = await atDestination(destination.state())
  if (!state.ready) throw new DestinationError(state.reason)
  return { stored, proof: source.proof }
}

export function createRetention({ root, owners = [], destinations = {}, notify = async () => {}, now = Date.now, report = message => process.stderr.write(`${message}\n`) }) {
  const statusPath = join(root, 'state/retention/status.json')
  const readStatus = async () => { try { return JSON.parse(await readFile(statusPath, 'utf8')) } catch { return null } }
  let running = null, timer = null

  async function once() {
    const startedAt = now()
    const previous = await readStatus()
    const result = { lastRunAt: new Date(startedAt).toISOString(), blocked: null, removed: 0, moved: 0, failed: [] }
    try {
      const policy = await readPolicy(root).catch(() => { throw new DestinationError('policy_unreadable') })
      let destination = null
      if (policy.mode === 'move') {
        destination = destinations[policy.destination]
        if (!destination) throw new DestinationError('destination_not_set')
        const state = await atDestination(destination.state())
        if (!state.ready) throw new DestinationError(state.reason)
      }
      for (const owner of owners) {
        const days = policy.days[owner.kind]
        if (days === 'never' || owner.moveOnly && !destination) continue
        let items
        try { items = await owner.list({ before: new Date(startedAt - days * DAY_MS), mode: policy.mode }) }
        catch (error) { result.failed.push({ kind: owner.kind, error: error.code ?? error.message }); continue }
        for (const { item_id: itemId } of items) {
          try {
            if (!SEGMENT.test(itemId)) throw new Error('RETENTION_ITEM_INVALID')
            const copy = destination ? await copyAndCheck(owner, destination, itemId) : {}
            const outcome = await owner.remove(itemId, { mode: policy.mode, ...copy })
            if (outcome === 'removed') result[destination ? 'moved' : 'removed'] += 1
          } catch (error) {
            if (error instanceof DestinationError) throw error
            result.failed.push({ kind: owner.kind, item: itemId, error: error.code ?? error.message })
          }
        }
      }
    } catch (error) {
      if (!(error instanceof DestinationError)) throw error
      result.blocked = error.message
    }
    // Told once per reason, also across restarts; a failed notice is tried again by the next run.
    let told = result.blocked && previous?.blocked === result.blocked ? previous.told : null
    if (result.blocked && told !== result.blocked) {
      try { await notify(result.blocked); told = result.blocked }
      catch (error) { report(`RETENTION_NOTIFY_FAILED ${error.code ?? error.message}`) }
    }
    await mkdir(join(root, 'state/retention'), { recursive: true, mode: 0o700 })
    await writeAtomic(statusPath, { ...result, told })
    return result
  }

  const run = () => running ??= once().finally(() => { running = null })
  const runIfDue = async () => {
    const last = Date.parse((await readStatus())?.lastRunAt ?? '')
    if (!(now() - last < DAY_MS)) await run()
  }
  return {
    run, runIfDue,
    status: readStatus,
    // Switched on by the release where Web Settings can choose the destination (design "Build order").
    start() {
      const tick = () => { runIfDue().catch(error => report(`RETENTION_RUN_FAILED ${error.code ?? error.message}`)) }
      tick()
      timer = setInterval(tick, 3_600_000)
      timer.unref?.()
    },
    close() { clearInterval(timer) },
  }
}
