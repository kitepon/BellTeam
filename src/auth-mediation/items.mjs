import { execFile } from 'node:child_process'

// One cache per child. A miss costs one `op item get` (the account limit is shared by every Bot).
export function createItemCache({ runOp, now = Date.now }) {
  const cache = new Map(), inflight = new Map()
  let epoch = 0
  // Requests for one item that arrive while its first read is running wait for that read (one `op item get`, not one per request).
  const read = async (name, vault, ttlSeconds) => {
    const mine = epoch
    let out
    try { out = await runOp(['item', 'get', name, '--vault', vault, '--reveal', '--format', 'json']) } catch { return null }
    const fields = Object.fromEntries((JSON.parse(out).fields ?? []).filter(f => f.value && f.purpose !== 'NOTES').flatMap(f => f.type === 'OTP' ? [[f.label, f.value], ['totp_secret', f.value]] : [[f.label, f.value]])) // a native 1Password One-Time Password field (any label) is also the item's totp_secret; its own label stays readable
    // Per key: an item field `cache_seconds` (whole seconds, 0 = never kept) decided by what the key protects; else the policy's. The lower-case label never leaves the module.
    const own = /^\d{1,5}$/u.test(fields.cache_seconds ?? '') && Number(fields.cache_seconds) <= 86400 ? Number(fields.cache_seconds) : undefined
    if (mine === epoch && own !== 0) cache.set(name, { fields, at: now(), ttl: own }) // a flush during the read drops its result
    return fields
  }
  return {
    async get(name, vault, ttlSeconds) {
      const hit = cache.get(name)
      if (hit && now() < hit.at + (hit.ttl ?? ttlSeconds) * 1000) return { fields: hit.fields, hit: true }
      const waiting = inflight.get(name)
      if (waiting) { const fields = await waiting; return fields && { fields, hit: true } }
      const task = read(name, vault, ttlSeconds).finally(() => { if (inflight.get(name) === task) inflight.delete(name) }) // a flushed read must not delete a newer read's entry
      inflight.set(name, task)
      const fields = await task
      return fields && { fields, hit: false }
    },
    flush: name => { epoch++; if (name) { inflight.delete(name); cache.delete(name) } else { inflight.clear(); cache.clear() } },
  }
}

// Fixed executable, argument array, no shell; stderr is never forwarded. The token is in this one process's environment only.
export const opRunner = ({ exe, withToken }) => args => withToken(token => new Promise((resolve, reject) =>
  execFile(exe, args, { env: { ...process.env, OP_SERVICE_ACCOUNT_TOKEN: token }, timeout: 30000, maxBuffer: 1 << 20 },
    (error, stdout) => error ? reject(new Error('AUTH_OP_FAILED')) : resolve(stdout))))
