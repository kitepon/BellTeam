// execution/seat-oom-bias: under memory pressure the kernel takes quiet seats and every seat command before a working seat.
// seat-exec starts every seat-side process at oom_score_adj 1000. A working seat's own processes (its pane's POSIX session) are
// lowered to 500; commands (their own sessions) stay at 1000. The body stays at 0. See docs/architecture/modules/runtime/execution.md.

export const TICK_MS = 10_000

// Runs as the seat user through the parent's seat runner (`node -e`: the module payload is not readable by seat UID 1000).
// argv: proc root, then the session names of the working seats. Only the values 500/1000 are rewritten. Prints one JSON line.
export const OOM_BIAS_SCRIPT = String.raw`
const fs = require('fs'), [root, ...names] = process.argv.slice(1), working = new Set(names)
const read = (pid, file) => fs.readFileSync(root + '/' + pid + '/' + file, 'latin1')
const all = new Map()
for (const name of fs.readdirSync(root)) {
  if (!/^\d+$/.test(name)) continue
  try {
    const stat = read(name, 'stat'), end = stat.lastIndexOf(')'), after = stat.slice(end + 2).split(' ')
    all.set(Number(name), { comm: stat.slice(stat.indexOf('(') + 1, end), ppid: Number(after[1]), sid: Number(after[3]), tty: Number(after[4]) })
  } catch {}
}
// A seat pane: the leader of a session with a terminal, started by tmux, carrying the name Aiterm gave the session.
const panes = new Map(), servers = new Set()
for (const [pid, item] of all) {
  if (item.sid !== pid || !item.tty || !/^tmux(:|$)/.test(all.get(item.ppid)?.comm ?? '')) continue
  let session
  try { session = read(pid, 'environ').split('\0').find(entry => entry.startsWith('AITERM_SESSION_ID='))?.slice(18) } catch {}
  if (!session) continue
  panes.set(pid, working.has(session) ? '500' : '1000')
  if (working.has(session)) servers.add(item.ppid)
}
const inPane = item => { for (let up = all.get(item.ppid), n = 0; up && n < 64; up = all.get(up.ppid), n++) if (panes.has(up.sid)) return true }
let set = 0
for (const [pid, item] of all) {
  const want = servers.has(pid) ? '500' : panes.get(item.sid) ?? (inPane(item) ? '1000' : undefined)
  if (!want) continue
  try {
    const current = read(pid, 'oom_score_adj').trim()
    if ((current === '500' || current === '1000') && current !== want) { fs.writeFileSync(root + '/' + pid + '/oom_score_adj', want + '\n'); set++ }
  } catch {}
}
console.log(JSON.stringify({ set }))
`

export class SeatOomBias {
  // activity: SeatActivity (idle(botId), clones); run: ({ executable, args }) => Promise, the parent's seat runner.
  constructor({ activity, bots, session, run, tickMs = TICK_MS, report = () => {} }) {
    Object.assign(this, { activity, bots, session, run, tickMs, report })
    this.running = false
    // True while a seat may still be at 500: at start (an earlier engine's values) and after a pass with working seats.
    this.pending = true
  }

  start() {
    const timer = setInterval(() => void this.tick(), this.tickMs)
    timer.unref?.()
    return () => clearInterval(timer)
  }

  working() {
    // The registry is only guaranteed to list its Bots (values()), like IdleSessions and SeatTurns use it.
    const names = [...this.bots.values()].filter(bot => !this.activity.idle(bot.id)).map(bot => this.session(bot))
    for (const [name, entry] of this.activity.clones?.live ?? []) if (entry.turn) names.push(name)
    return names
  }

  async tick() {
    if (this.running) return
    this.running = true
    try {
      const names = this.working()
      if (!names.length && !this.pending) return
      await this.run({ executable: process.execPath, args: ['-e', OOM_BIAS_SCRIPT, '/proc', ...names] }, null)
      this.pending = names.length > 0
    } catch (error) { this.report('BellTeam seat oom bias: ' + (error?.code ?? error?.message ?? 'failed')) } finally { this.running = false }
  }
}
