// a505b (docs/architecture/modules/execution/memory-budget.md): how full the container's memory is, read from the cgroup (anon, not the cache).
import { readFile } from 'node:fs/promises'

// Share of the cgroup limit: seats whose turn ended sleep at once above SOFT; cold launches wait above HOLD.
export const SOFT = 0.55
export const HOLD = 0.70
// About what one live seat costs (claude + host + MCP helpers; measured 2026-11-22). shortcut: a constant, not read per seat; re-measure when seat tooling changes.
export const SEAT_BYTES = 0.75 * 2 ** 30

export function memoryPressure({ root = '/sys/fs/cgroup', read = file => readFile(file, 'utf8'), now = Date.now, ttlMs = 2000, limitBytes = null } = {}) {
  let cached = null
  const resolveLimit = () => {
    const value = typeof limitBytes === 'function' ? limitBytes() : limitBytes
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
  }
  return async () => {
    let raw
    if (cached && now() - cached.at < ttlMs) {
      raw = cached.raw
    } else {
      raw = null
      try {
        const maxText = (await read(`${root}/memory.max`)).trim()
        const anon = Number(/^anon (\d+)$/m.exec(await read(`${root}/memory.stat`))?.[1])
        const cgroupMax = /^\d+$/u.test(maxText) && Number(maxText) > 0 ? Number(maxText) : null
        if (Number.isFinite(anon)) raw = { anon, cgroupMax }
      } catch { /* no reading */ }
      cached = { at: now(), raw }
    }
    if (!raw) return null
    const configured = resolveLimit()
    // When both a configured soft budget and a cgroup hard limit exist, the smaller ceiling protects the container from OOM.
    const max = configured !== null && raw.cgroupMax !== null ? Math.min(configured, raw.cgroupMax) : (configured ?? raw.cgroupMax)
    // "max" (no limit) with no configured budget, or an unreadable file, is no reading: unknown is not danger.
    if (max === null) return null
    return { anon: raw.anon, max, ratio: raw.anon / max }
  }
}
