import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createAuthCore } from './core.mjs'
import { createRunHostClient } from './runhost-client.mjs'
import { createVendorHostClient } from './vendor-client.mjs'
import { createTokenState, forgetTokens } from './http.mjs'
import { createItemCache, itemNotFound, itemUnreadable, opRunner } from './items.mjs'
import { botForCwd } from './identity.mjs'
import { createAuditLog } from './audit-log.mjs'
import { createPolicyStore } from './policy.mjs'
import { redact } from './redact.mjs'

const CAP = 65536
const clip = text => text.length > CAP ? { text: text.slice(0, CAP), cut: true } : { text, cut: false }

// Requests run side by side; each call's effect travels with it (AsyncLocalStorage), so a long run never blocks or mixes up another request.
export function createAuthMediationService({ policyPath, auditPath, opExe, lab, ownerPath, ownerUid, runOp = null, realpath = undefined, runHost = createRunHostClient(), vendorHost = createVendorHostClient() }) {
  const calls = new AsyncLocalStorage(), current = (method, params) => calls.getStore()(method, params)
  let adminTail = Promise.resolve()
  const providers = new Map() // the parent's handle -> {session, ended, tail}; frames of one handle run in order
  const withToken = async consume => {
    let got
    try { got = await current('secret.get', {}) } catch (error) { // the call failed: that is not "no token"
      process.stderr.write(`auth-mediation TOKEN_READ_FAILED code ${error?.code ?? 'unknown'}\n`) // no quotes: the module log masks quoted text
      throw itemUnreadable('token_unreachable')
    }
    if (got.unavailable) throw itemUnreadable('no_token')
    return consume(got.value)
  }
  // Lab: the single secret of the existing custody slot (token.set on stdin, token.clear) is the one approved key item; no op, no other item.
  const labOp = async args => {
    if (args[0] !== 'item' || args[1] !== 'get' || args[2] !== lab.item) throw itemNotFound() // the lab serves one item: any other does not exist here
    return withToken(value => JSON.stringify({ fields: [{ label: 'ssh_key', value }] }))
  }
  const items = createItemCache({ runOp: args => (runOp ?? (lab ? labOp : opRunner({ exe: opExe, withToken })))(args) })
  // The key the provider extension pins (F26): made once, kept 0600 next to the policy.
  const keyPath = policyPath.replace(/[^/]*$/u, 'direct-entry-server.pem')
  if (!existsSync(keyPath)) writeFileSync(keyPath, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' })
  const store = createPolicyStore(policyPath, { lab, ownerPath, ownerUid })
  const auditLog = createAuditLog({ legacyPath: auditPath })
  const core = createAuthCore({ directEntry: { serverKey: createPrivateKey(readFileSync(keyPath)), serial: work => serial(work), within: (effect, work) => calls.run(effect, work) }, realpath, runHost, vendorHost, store, items, tokenState: createTokenState(policyPath.replace(/[^/]*$/u, 'http-tokens.json')), roots: async () => (await current('members.roots', {})).roots,
    audit: line => auditLog.append(line) })
  const within = (effect, work) => calls.run(effect, work)
  // Admin verbs read, change and rewrite policy.json, so they run one after another.
  const serial = work => { const next = adminTail.then(work, work); adminTail = next.catch(() => {}); return next }
  return {
    resolve: (params, effect) => within(effect, async () => {
      const result = await core.resolve(params)
      if (result.outcome !== 'granted' || params.via !== 'mcp') return result
      // Run path: the Bot's own seat runs the one fixed command; secrets go in through the runner and come back redacted.
      const run = await effect('seat.run', { botId: params.botId, cwd: params.cwd, argv: [...params.command, ...(params.args ?? [])],
        env: result.env, timeoutMs: (params.timeoutSec ?? 600) * 1000 })
      const out = clip(redact(run.stdout, result.env)), err = clip(redact(run.stderr, result.env))
      return { outcome: 'granted', exit_code: run.exitCode, stdout: out.text, stderr: err.text, truncated: run.truncated || out.cut || err.cut || run.timedOut, cache: result.cache }
    }),
    admin: (input, effect) => within(effect, async () => {
      // The container socket sends the peer cwd; the Bot is the registered root that contains it (same rule as a script caller).
      const params = { ...input, botId: input.botId ?? botForCwd((await effect('members.roots', {})).roots, input.cwd) }
      if (!params.botId) return { outcome: 'denied', error: 'The caller is not registered.' }
      // Reading the log writes no policy, so it stays out of the admin queue: a long read never holds up a stop or a revoke.
      if (params.verb === 'audit') {
        // The audit files are readable only by the body, so operators read them through this verb (admins only, last N lines, no values are in them).
        if ((await core.admin(params.botId, 'show')).outcome !== 'ok') return { outcome: 'denied', error: 'Not an administrator.' }
        const last = Math.min(Math.max(Number.isInteger(params.args?.last) ? params.args.last : 50, 1), 500)
        // Optional filters, applied before the last-N cut so an old event is reachable: since = ISO time (lines at or after it), match = text the line must contain (a caller, an item, an outcome).
        const older_than = params.args?.older_than // continues a search that answered searched_back_to
        if (older_than !== undefined && !(/^\d{4}-\d{2}-\d{2}$/u.test(older_than) && !Number.isNaN(Date.parse(older_than)) && new Date(older_than).toISOString().slice(0, 10) === older_than))
          return { outcome: 'error', error: 'older_than needs a date: YYYY-MM-DD.' }
        const { lines, unreadable, searched_back_to } = await auditLog.read({ last, since: params.args?.since, match: params.args?.match, older_than })
        return { outcome: 'ok', lines, ...(searched_back_to ? { searched_back_to } : {}), ...(unreadable.length ? { error: `Unreadable audit files: ${unreadable.join(', ')}` } : {}) }
      }
      return serial(async () => {
      if (params.verb === 'token.set' || params.verb === 'token.clear') {
        if (!(await core.admin(params.botId, 'show')).policy) return { outcome: 'denied', error: 'Not an administrator.' }
        const value = params.args?.value
        // Flushed before and after: a failing or slow store must not leave the old token's items usable.
        items.flush(); forgetTokens()
        try {
          if (params.verb === 'token.set') await effect('secret.put', { value })
          else await effect('secret.erase', {})
        } finally { items.flush(); forgetTokens() }
        return core.admin(params.botId, params.verb) // the audit line of the change; the value never goes further
      }
      return core.admin(params.botId, params.verb, params.args ?? {}, input.program)
      })
    }),
    keyuse: (params, effect) => within(effect, () => core.keyuse(params)),
    vendor: (params, effect) => within(effect, () => core.vendor(params)),
    'browserLogin.acquire': (params, effect) => within(effect, () => core.browserLogin(params)),
    'browserLogin.acquireForBot': (params, effect) => within(effect, () => core.browserLoginForBot(params)),
    'repoRead.acquire': (params, effect) => within(effect, () => core.repoRead(params)),
    'geminiKey.acquire': (params, effect) => within(effect, () => core.geminiKey()),
    http: (params, effect) => within(effect, () => core.http(params)),
    mail: (params, effect) => within(effect, () => core.mail(params)),
    gmail: (params, effect) => within(effect, () => core.gmail(params)),
    run: (params, effect) => within(effect, () => core.run(params)),
    'direct-entry': (params, effect) => within(effect, () => core['direct-entry'](params, effect)),
    // Provider ingress (F26, Molly's WSS): provider-open stays pending for the life of the session, so its effect context carries every frame out (provider.frame);
    // provider-data delivers one inbound frame; provider-close and F26's own close end provider-open with {closed: true}.
    'provider-open': ({ handle }, effect) => new Promise((resolve, reject) => {
      if (providers.has(handle)) return reject(new Error('AUTH_MEDIATION_INVALID'))
      let out = Promise.resolve()
      const entry = { tail: Promise.resolve(), session: null }
      const end = () => { if (providers.get(handle) === entry) providers.delete(handle); resolve({ closed: true }) }
      providers.set(handle, entry)
      const send = bytes => { out = out.then(() => effect('provider.frame', { handle, bytes: bytes.toString('base64') })).catch(() => entry.session?.close()); return out }
      entry.session = core.openProviderSession(send, end)
      if (!entry.session) { providers.delete(handle); reject(new Error('AUTH_MEDIATION_UNAVAILABLE')) }
    }),
    'provider-data': async ({ handle, bytes }) => {
      const entry = providers.get(handle)
      if (!entry) return { accepted: false }
      const frame = Buffer.from(bytes, 'base64')
      let taken = true // accepted = F26 took the frame; the session may close right after it (the claim ends it)
      entry.tail = entry.tail.then(() => entry.session.receive(frame)).catch(() => { taken = false; entry.session.close() })
      await entry.tail
      return { accepted: taken }
    },
    'provider-close': async ({ handle }) => { providers.get(handle)?.session.close(); return { closed: true } },
    // Retention archive port (parent only; no audit line).
    'retention.list': () => auditLog.retentionList(),
    'retention.read': params => auditLog.retentionRead(params),
    'retention.archived': params => auditLog.retentionArchived(params),
    maintainAudit: () => auditLog.maintain(),
    stopAudit: () => { core.flushVendor(); return auditLog.stop() },
    closeProviders: () => { core.flushVendor(); for (const entry of [...providers.values()]) entry.session.close() }, // also the quiesce point: the hourly vendor counts are written
    status: (params, effect) => within(effect, async () => ({ state: (await effect('secret.get', {}).catch(() => ({ unavailable: true }))).unavailable ? 'no-token' : 'ready' })), // also the ready probe of a module exchange: a failing parent must not fail it
  }
}
