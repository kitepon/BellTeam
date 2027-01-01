import { execFile } from 'node:child_process'
import machine from './held-item.machine.json' with { type: 'json' }

// A failed re-read of these classes leaves a key that was readable usable for one more period (Sakura, 2027-01-01).
const HELD_CLASSES = new Set(['no_token', 'token_unreachable', 'op_timeout', 'op_failed'])

// The two fixed failures of an item read. Neither carries stderr, an argument or a value.
export const itemNotFound = () => Object.assign(new Error('AUTH_ITEM_NOT_FOUND'), { code: 'AUTH_ITEM_NOT_FOUND' })
export const itemUnreadable = opClass => Object.assign(new Error('AUTH_ITEM_UNREADABLE'), { code: 'AUTH_ITEM_UNREADABLE', opClass }) // op_failed | op_timeout | no_token | token_unreachable

// One cache per child. A miss costs one `op item get` (the account limit is shared by every Bot).
export function createItemCache({ runOp, now = Date.now, heldWaitMs = 2000 }) {
  const cache = new Map(), inflight = new Map()
  let epoch = 0
  // The state of one item's copy is held-item.machine.json; an event with no transition changes nothing.
  const step = (name, event, data) => {
    const entry = cache.get(name), to = machine.states[entry?.state ?? machine.initial].on?.[event]?.target
    if (to === 'empty') cache.delete(name)
    else if (to) cache.set(name, { ...entry, ...data, state: to })
  }
  // Requests for one item that arrive while its first read is running wait for that read (one `op item get`, not one per request).
  const read = async (name, vault, ttlSeconds) => {
    const mine = epoch
    let out, fields
    try { out = await runOp(['item', 'get', name, '--vault', vault, '--reveal', '--format', 'json']) } catch (error) {
      if (error?.code === 'AUTH_ITEM_NOT_FOUND') { step(name, 'NOT_FOUND'); return null } // "no such item" is an answer: the held copy goes, whatever was flushed meanwhile
      throw itemUnreadable(error?.opClass ?? 'op_failed')
    }
    try {
      const item = JSON.parse(out)
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw itemUnreadable('op_failed')
      fields = Object.fromEntries((item.fields ?? []).filter(f => f.value && f.purpose !== 'NOTES').flatMap(f => f.type === 'OTP' ? [[f.label, f.value], ['totp_secret', f.value]] : [[f.label, f.value]])) // a native 1Password One-Time Password field (any label) is also the item's totp_secret; its own label stays readable
    } catch { throw itemUnreadable('op_failed') } // a parse error can quote the revealed output: never pass it on
    // Per key: an item field `cache_seconds` (whole seconds, 0 = never kept) decided by what the key protects; else the policy's. The lower-case label never leaves the module.
    const own = /^\d{1,5}$/u.test(fields.cache_seconds ?? '') && Number(fields.cache_seconds) <= 86400 ? Number(fields.cache_seconds) : undefined
    if (own === 0) step(name, 'READ_UNKEPT')
    else if (mine === epoch) step(name, 'READ_OK', { fields, at: now(), ttl: own, stale: undefined }) // a flush during the read drops its result
    return fields
  }
  return {
    // {fields, hit} or, from an expired entry whose re-read is slow or failing, {fields, hit: true, stale: op_class | 'read_running'}.
    async get(name, vault, ttlSeconds) {
      const asked = epoch // taken right after the caller's grant check: any flush from here on ends a held answer for this request
      const hit = cache.get(name)
      if (hit && now() < hit.at + (hit.ttl ?? ttlSeconds) * 1000) return { fields: hit.fields, hit: true }
      let running = inflight.get(name)
      const joined = Boolean(running)
      if (!running) {
        const started = running = { since: performance.now() }
        // Settled even when nobody waits any more: a held answer may leave before the read ends.
        running.done = read(name, vault, ttlSeconds)
          .then(fields => ({ fields }), error => { step(name, 'READ_FAILED', { stale: error.opClass }); return { error } })
          .finally(() => { if (inflight.get(name) === started) inflight.delete(name) }) // a flushed read must not delete a newer read's entry
        inflight.set(name, running)
      }
      // Judged when the answer is given, not when the read starts.
      const held = () => {
        const entry = cache.get(name)
        return asked === epoch && entry && now() < entry.at + 2 * (entry.ttl ?? ttlSeconds) * 1000 ? entry : null
      }
      const stale = entry => { step(name, 'READ_SLOW', { stale: 'read_running' }); return { fields: entry.fields, hit: true, stale: cache.get(name).stale } }
      const before = held()
      if (before?.state === 'held') return stale(before) // already answering from the held copy: no wait while the read goes on
      let result
      if (before) {
        let timer
        result = await Promise.race([running.done, new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, heldWaitMs - (performance.now() - running.since))) })])
        clearTimeout(timer)
        const entry = !result && held()
        if (entry) return stale(entry)
      }
      const { fields, error } = result ?? await running.done
      if (error) {
        const entry = held()
        if (entry && HELD_CLASSES.has(error.opClass)) return stale(entry)
        throw error
      }
      return fields && { fields, hit: joined }
    },
    flush: name => { epoch++; if (name) inflight.delete(name); else inflight.clear(); for (const item of name ? [name] : [...cache.keys()]) step(item, 'FLUSH') },
  }
}

// Fixed executable, argument array, no shell; stderr is read for one thing only (no such item) and never forwarded. The token is in this one process's environment only.
export const opRunner = ({ exe, withToken, timeoutMs = 30000 }) => args => withToken(token => new Promise((resolve, reject) =>
  execFile(exe, args, { env: { ...process.env, OP_SERVICE_ACCOUNT_TOKEN: token }, timeout: timeoutMs, maxBuffer: 1 << 20 },
    (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      if ((error.killed && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') || error.code === 'ETIMEDOUT') return reject(itemUnreadable('op_timeout'))
      // 1Password's own words after the quoted name: `"<name>" isn't an item`. A name that holds the phrase arrives with its quotes escaped.
      reject(!error.killed && /(?<!\\)" isn't an item\b/u.test(stderr) ? itemNotFound() : itemUnreadable('op_failed'))
    })))
