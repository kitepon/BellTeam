// One line when this thread's event loop stands still for half a second or more: when, how long, whether it ran or waited for a CPU,
// GC time, and the calls started just before. A stall that costs the Body its 5 s acknowledgement is then read, not replayed.
import { readFileSync } from 'node:fs'
import { PerformanceObserver } from 'node:perf_hooks'

const operations = []
export function noteOperation(method, params = {}) {
  operations.push([method, params.botId ?? params.roomId ?? params.id].filter(Boolean).join(':'))
  if (operations.length > 8) operations.shift()
}

// On CPU and waiting for a CPU, in ms (Linux only; absent elsewhere).
function scheduled() {
  try { return readFileSync('/proc/thread-self/schedstat', 'utf8').split(' ').slice(0, 2).map(ns => Number(ns) / 1e6) } catch { return null }
}

export function watchLoopStalls({ processName, thresholdMs = 500, intervalMs = 100, write = line => process.stderr.write(line) }) {
  // Entries reach this callback after the pause that made them, so a stall is written one tick after it is seen.
  let gcSum = 0, stall = null
  const gc = new PerformanceObserver(list => { for (const entry of list.getEntries()) gcSum += entry.duration })
  gc.observe({ entryTypes: ['gc'] })
  let last = performance.now(), before = scheduled()
  const timer = setInterval(() => {
    const now = performance.now(), after = scheduled(), stalled = now - last - intervalMs
    // history-store.md "Line format": no quotes (the module stderr mask blanks them), newest call first (the 300-character cut drops the oldest).
    if (stall) write(`BellTeam loop stall: process=${stall.process} start=${stall.start} ms=${stall.ms} cpuMs=${stall.cpuMs ?? '-'} runqueueMs=${stall.runqueueMs ?? '-'} gcMs=${Math.round(gcSum)} ops=${stall.operations.reverse().join(',')}\n`)
    if (stall || stalled < thresholdMs) gcSum = 0
    const read = before && after
    stall = stalled < thresholdMs ? null : { process: processName, start: new Date(Date.now() - (now - last)).toISOString(),
      ms: Math.round(stalled), cpuMs: read && Math.round(after[0] - before[0]), runqueueMs: read && Math.round(after[1] - before[1]), operations: [...operations] }
    last = now; before = after
  }, intervalMs)
  timer.unref()
  return () => { clearInterval(timer); gc.disconnect() }
}
