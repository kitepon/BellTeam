// One line when this thread's event loop stands still for half a second or more: when, how long, whether it ran or waited for a CPU,
// GC time, and the calls started just before. A stall that costs the Body its 5 s acknowledgement is then read, not replayed.
import { readFileSync } from 'node:fs'
import { PerformanceObserver } from 'node:perf_hooks'

const operations = []
export function noteOperation(method, params = {}) {
  operations.push([method, params.botId ?? params.roomId ?? params.id].filter(Boolean).join(' '))
  if (operations.length > 8) operations.shift()
}

// On CPU and waiting for a CPU, in ms (Linux only; absent elsewhere).
function scheduled() {
  try { return readFileSync('/proc/thread-self/schedstat', 'utf8').split(' ').slice(0, 2).map(ns => Number(ns) / 1e6) } catch { return null }
}

export function watchLoopStalls({ processName, thresholdMs = 500, intervalMs = 100, write = line => process.stderr.write(line) }) {
  const gc = new PerformanceObserver(() => {})
  gc.observe({ entryTypes: ['gc'] })
  let last = performance.now(), before = scheduled()
  const timer = setInterval(() => {
    const now = performance.now(), after = scheduled(), stalled = now - last - intervalMs
    const gcMs = gc.takeRecords().reduce((sum, entry) => sum + entry.duration, 0)
    if (stalled >= thresholdMs) write(`BellTeam loop stall: ${JSON.stringify({ process: processName, start: new Date(Date.now() - (now - last)).toISOString(), end: new Date().toISOString(),
      ms: Math.round(stalled), cpuMs: before && Math.round(after[0] - before[0]), runqueueMs: before && Math.round(after[1] - before[1]), gcMs: Math.round(gcMs), operations })}\n`)
    last = now; before = after
  }, intervalMs)
  timer.unref()
  return () => { clearInterval(timer); gc.disconnect() }
}
