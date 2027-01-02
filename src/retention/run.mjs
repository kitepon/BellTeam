// docs/architecture/modules/runtime/data-retention.md "The run", "Data owners".
//
// Owner port (only the owner touches its files):
//   kind                                       a key of policy.days
//   moveOnly                                   true: delete mode never touches it
//   noCopy                                     true: deleted without a copy in both modes; no export
//   prepare(policy)                            optional; called by every run, before the destination is asked
//   list({ before, mode, failed })             [{ item_id }] past the period and safe to remove; failed(item, error) reports a part it could not list
//   export(item_id)                            { name, stream, proof }; proof is whatever remove() needs to see that the source is unchanged
//   remove(item_id, { mode, before, days, proof, stored })   'removed' | 'gone' | 'changed'; 'changed' removes nothing
//   close()                                    optional; the Body is stopping, end a call still running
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
import runMachine from './run.machine.json' with { type: 'json' }

const DAY_MS = 86_400_000
const SEGMENT = /^(?!\.\.?$)[A-Za-z0-9._#-]{1,200}$/u

// The closed list of reasons a run or a destination can give (design "Settings screen and HTTP"); anything else is "failed".
export const REASONS = Object.freeze({
  not_configured: '保存先が設定されていません',
  unreachable: '保存先につながりません',
  auth_failed: '保存先のサインインに失敗しました',
  share_not_found: '共有フォルダが見つかりません',
  marker_missing: '設定した時の保存先と違います',
  sign_in_pending: 'サインインの完了を待っています',
  sign_in_denied: 'サインインが拒否されました',
  sign_in_expired: 'サインインの期限が切れました',
  destination_full: '保存先の空きがありません',
  write_refused: '保存先へ書き込めません',
  copy_mismatch: 'コピーの確認が合いませんでした',
  policy_unreadable: '保存期間の設定を読めません',
  failed: '保存先でエラーが起きました',
})
const CODES = { ENOSPC: 'destination_full', EACCES: 'write_refused', EPERM: 'write_refused', EROFS: 'write_refused' }
const reasonOf = value => Object.hasOwn(REASONS, value) ? value : CODES[value] ?? 'failed'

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
  if (read !== bytes || back.digest('hex') !== digest) throw new DestinationError('copy_mismatch')
  // The digest in the name keeps an earlier part of the same item from being overwritten.
  const stored = `${folder}/${digest.slice(0, 16)}-${source.name}`
  await atDestination(destination.rename(partial, stored))
  // The destination may have changed while copying (an unmounted or swapped share).
  const state = await atDestination(destination.state())
  if (!state.ready) throw new DestinationError(state.reason)
  return { stored, digest, bytes, proof: source.proof }
}

export function createRetention({ root, owners = [], destinations = {}, notify = async () => {}, now = Date.now, report = message => process.stderr.write(`${message}\n`) }) {
  const statusPath = join(root, 'state/retention/status.json')
  const readStatus = async () => { try { return JSON.parse(await readFile(statusPath, 'utf8')) } catch { return null } }
  let running = null, timer = null, state = runMachine.initial
  const advance = event => { state = runMachine.states[state].on?.[event]?.target ?? state }
  const closed = () => state === 'closing' || state === 'closed'

  async function once() {
    const startedAt = now()
    const previous = await readStatus()
    const result = { lastRunAt: new Date(startedAt).toISOString(), blocked: null, removed: 0, moved: 0, failed: [] }
    try {
      const policy = await readPolicy(root).catch(() => { throw new DestinationError('policy_unreadable') })
      // Also when the destination is down or the kind is "never": an owner may have to keep its own tool from deleting.
      for (const owner of owners) {
        if (closed()) break
        try { await owner.prepare?.(policy) }
        catch (error) { result.failed.push({ kind: owner.kind, error: error.code ?? error.message }) }
      }
      let destination = null
      if (policy.mode === 'move') {
        destination = destinations[policy.destination]
        if (!destination) throw new DestinationError('not_configured')
        const state = await atDestination(destination.state())
        if (!state.ready) throw new DestinationError(state.reason)
      }
      for (const owner of owners) {
        if (closed()) break
        // Read again for each kind: a "never" saved during a long run counts. A new method or destination waits for the next run.
        const current = await readPolicy(root).catch(() => { throw new DestinationError('policy_unreadable') })
        if (current.mode !== policy.mode || current.destination !== policy.destination) break
        const days = current.days[owner.kind]
        if (days === 'never' || owner.moveOnly && !destination) continue
        let items
        const before = new Date(startedAt - days * DAY_MS)
        const failed = (item, error) => result.failed.push({ kind: owner.kind, item, error })
        try { items = await owner.list({ before, mode: policy.mode, failed }) }
        catch (error) { result.failed.push({ kind: owner.kind, error: error.code ?? error.message }); continue }
        for (const { item_id: itemId } of items) {
          if (closed()) break
          try {
            if (!SEGMENT.test(itemId)) throw new Error('RETENTION_ITEM_INVALID')
            const copy = destination && !owner.noCopy ? { ...await copyAndCheck(owner, destination, itemId), destination: policy.destination } : {}
            if (closed()) break
            const outcome = await owner.remove(itemId, { mode: policy.mode, before, days, ...copy })
            if (outcome === 'removed') result[copy.stored ? 'moved' : 'removed'] += 1
          } catch (error) {
            if (error instanceof DestinationError) throw error
            result.failed.push({ kind: owner.kind, item: itemId, error: error.code ?? error.message })
          }
        }
      }
    } catch (error) {
      if (!(error instanceof DestinationError)) throw error
      result.blocked = reasonOf(error.message)
    }
    // Stopped by close(): nothing is written and lastRunAt stays, so the next start runs again.
    if (closed()) return result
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

  const run = async () => {
    if (closed()) return null
    if (running) return running
    advance('RUN')
    return running = once().finally(() => { running = null; advance('DONE') })
  }
  const runIfDue = async () => {
    const last = Date.parse((await readStatus())?.lastRunAt ?? '')
    if (!(now() - last < DAY_MS)) await run()
  }
  return {
    run, runIfDue,
    kinds: Object.freeze(owners.map(owner => owner.kind)),
    status: readStatus,
    start() {
      const tick = () => { runIfDue().catch(error => report(`RETENTION_RUN_FAILED ${error.code ?? error.message}`)) }
      tick()
      timer = setInterval(tick, 3_600_000)
      timer.unref?.()
    },
    async close() {
      advance('CLOSE')
      clearInterval(timer)
      for (const owner of owners) owner.close?.()
      if (!running) return
      // shortcut: a step stuck at a destination is left after 5 s so the Body stop goes on (it removes and writes nothing afterwards); abort the stream itself if that ever matters.
      let bound
      await Promise.race([running.catch(() => {}), new Promise(resolve => { bound = setTimeout(resolve, 5000) })])
      clearTimeout(bound)
    },
  }
}
