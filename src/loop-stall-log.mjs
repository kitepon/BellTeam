// One line when this thread's event loop stands still for half a second or more: when, how long, whether it ran or waited for a CPU,
// GC time, and the calls started just before. A stall that costs the Body its 5 s acknowledgement is then read, not replayed.
import { readFileSync } from 'node:fs'
import { PerformanceObserver } from 'node:perf_hooks'

const operations = []
export function noteOperation(method, params = {}) {
  operations.push([method, params.botId ?? params.roomId ?? params.id].filter(Boolean).join(':'))
  if (operations.length > 8) operations.shift()
}

// history-store.md "Memory wait or blocking call". Named work is collected only while a watcher runs.
let watchers = 0
const sync = new Map(), open = new Set(), ended = []
// A name is one token of the line (under 40 characters, no separator or quote). Rewritten, never refused: the log adds no failure.
const token = name => String(name).replace(/[\s,:'"`]/g, '_').slice(0, 39)

export function timeOperation(name, fn) {
  if (!watchers) return fn()
  const begun = performance.now()
  try { return fn() } finally {
    const key = token(name)
    sync.set(key, (sync.get(key) ?? 0) + performance.now() - begun)
  }
}

export function beginOperation(name) {
  if (!watchers) return () => {}
  const entry = { name: token(name), begun: performance.now() }
  open.add(entry)
  return () => { if (open.delete(entry)) ended.push({ ...entry, ended: performance.now() }) }
}

const longest = list => list.sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, ms, more = '']) => `${name}:${Math.round(ms)}${more}`).join(',')

// Each kernel file is read on its own: an unreadable one (not Linux, no cgroup v2, permission) empties only its fields.
const read = path => readFileSync(path, 'utf8')
const counters = {
  // ms on CPU and waiting for a CPU
  cpu: () => read('/proc/thread-self/schedstat').split(' ').slice(0, 2).map(ns => Number(ns) / 1e6),
  // field 12 of stat; comm may hold spaces and parentheses, so count from the last ')'
  majflt: () => { const stat = read('/proc/thread-self/stat'); return [Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[9])] },
  io: () => { const io = read('/proc/thread-self/io'); return ['read_bytes', 'write_bytes'].map(key => Number(io.match(new RegExp(`^${key}: (\\d+)`, 'm'))[1]) / 1024) },
  // some and full totals, µs to ms
  mem: () => read('/sys/fs/cgroup/memory.pressure').match(/total=\d+/g).map(total => Number(total.slice(6)) / 1000),
}
const sample = () => Object.fromEntries(Object.entries(counters).map(([key, counter]) => { try { return [key, counter()] } catch { return [key, null] } }))
const delta = (before, after, index) => before && after ? Math.round(after[index] - before[index]) : '-'

export function watchLoopStalls({ processName, thresholdMs = 500, intervalMs = 100, write = line => process.stderr.write(line) }) {
  // Entries reach this callback after the pause that made them, so a stall is written one tick after it is seen.
  let gcSum = 0, stall = null
  const gc = new PerformanceObserver(list => { for (const entry of list.getEntries()) gcSum += entry.duration })
  gc.observe({ entryTypes: ['gc'] })
  watchers++
  let last = performance.now(), before = sample()
  const timer = setInterval(() => {
    const now = performance.now(), after = sample(), stalled = now - last - intervalMs
    // history-store.md "Line format": no quotes (the module stderr mask blanks them), newest call first (the 300-character cut drops the oldest).
    if (stall) write(`BellTeam loop stall: process=${stall.process} start=${stall.start} ms=${stall.ms} cpuMs=${stall.cpuMs} runqueueMs=${stall.runqueueMs} gcMs=${Math.round(gcSum)} majflt=${stall.majflt} ioKb=${stall.ioKb} memMs=${stall.memMs}${stall.sync && ` sync=${stall.sync}`}${stall.running && ` running=${stall.running}`} ops=${stall.operations.reverse().join(',')}\n`)
    if (stall || stalled < thresholdMs) gcSum = 0
    // Everything but gcMs is taken on the stalled tick itself; the sync times and ended entries of this tick are then dropped.
    stall = stalled < thresholdMs ? null : { process: processName, start: new Date(Date.now() - (now - last)).toISOString(),
      ms: Math.round(stalled), cpuMs: delta(before.cpu, after.cpu, 0), runqueueMs: delta(before.cpu, after.cpu, 1),
      majflt: delta(before.majflt, after.majflt, 0), ioKb: `${delta(before.io, after.io, 0)}/${delta(before.io, after.io, 1)}`,
      memMs: `${delta(before.mem, after.mem, 0)}/${delta(before.mem, after.mem, 1)}`,
      sync: longest([...sync]),
      running: longest([...open, ...ended].filter(entry => entry.begun <= last + intervalMs)
        .map(entry => [entry.name, (entry.ended ?? now) - entry.begun, entry.ended ? '' : '+'])),
      operations: [...operations] }
    sync.clear(); ended.length = 0
    last = now; before = after
  }, intervalMs)
  timer.unref()
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true; clearInterval(timer); gc.disconnect()
    if (--watchers === 0) { sync.clear(); open.clear(); ended.length = 0 }
  }
}
