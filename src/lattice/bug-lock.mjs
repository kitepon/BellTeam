import { mkdirSync, renameSync, writeFileSync, existsSync, readFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'

// Per-seat bug cause lock ledger (README L29): Ratchet blocks edits while locks is non-empty. Ratchet only reads this file.
// It lives in the server-owned state dir (server UID 1001, dir 0711): a seat (UID 1000) can read it but never delete or edit its own lock.
export const BUG_LOCK_SCHEMA = 'bellteam.bug-cause-lock.v1'
const BOT_ID = /^bot-[0-9a-f]{8}$/u
const flag = (args, name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const key = lock => `${lock.project}/${lock.plan}/${lock.task}`

// Pure: the new locks list after one accepted seat call. cli = result.result (Lattice JSON); null means leave unchanged.
export function nextLocks(locks, { project, args, cli }) {
  if (!cli || typeof cli !== 'object') return null
  const [a, b] = args
  const plan = flag(args, '--plan'), task = flag(args, '--task')
  const without = (p, t) => locks.filter(l => !(l.project === project && l.plan === p && l.task === t))
  if (a === 'session-context') {
    const own = cli.turn?.own
    if (!Array.isArray(own)) return null
    const mine = own.filter(e => e?.status === 'in-progress' && e.task_kind === 'bug' && e.has_cause === false && e.plan_key && e.task_id)
      .map(e => ({ project, plan: e.plan_key, task: e.task_id }))
    return [...locks.filter(l => l.project !== project), ...mine]
  }
  if (a !== 'todo' || !plan || !task) return null
  if (b === 'start') return cli.task_kind === 'bug' && cli.has_cause === false ? [...without(plan, task), { project, plan, task }] : without(plan, task)
  if (b === 'cause') return cli.has_cause === true ? without(plan, task) : null
  if (b === 'done' || b === 'retract') return without(plan, task)
  return null
}

// Writes after an accepted call. Never throws: a ledger failure must not fail the seat call (logged as lattice-bug-lock).
export function recordBugLock({ from, project, args, result, root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam', log = console.error }) {
  try {
    if (!BOT_ID.test(from ?? '') || result?.exitCode !== 0) return false
    if (!existsSync(join(root, 'bots', from))) return false // remote seat: no ledger, no lock
    const dir = join(root, 'state', 'bug-cause-locks')
    const file = join(dir, `${from}.json`)
    let locks = []
    try {
      const old = JSON.parse(readFileSync(file, 'utf8'))
      if (old?.schema === BUG_LOCK_SCHEMA && old.botId === from && Array.isArray(old.locks)) locks = old.locks
    } catch {}
    const next = nextLocks(locks, { project, args, cli: result.result })
    if (!next || next.map(key).join('|') === locks.map(key).join('|') && existsSync(file)) return false
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o711)
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ schema: BUG_LOCK_SCHEMA, botId: from, locks: next }) + '\n', { mode: 0o644 })
    chmodSync(tmp, 0o644) // writeFileSync mode is masked by umask
    renameSync(tmp, file)
    return true
  } catch (error) {
    log(`lattice-bug-lock ${error?.code ?? 'WRITE_FAILED'}`)
    return false
  }
}
