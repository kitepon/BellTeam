import { randomUUID } from 'node:crypto'
import { realpath as fsRealpath } from 'node:fs/promises'
import { posix } from 'node:path'
import { authorize, importV1 } from './policy.mjs'
import { envReturn, runEnv } from './env.mjs'
import { botForCwd, callerKey } from './identity.mjs'
import { useKey, signData, signDigest } from './keyuse.mjs'
import { callHttp, forgetTokens } from './http.mjs'
import { callGmail } from './gmail.mjs'
import { planRun, startRun, stopRuns } from './run.mjs'
import { HTTP_STREAM_MAX_SECONDS, pipeHttpStream } from './httpstream.mjs'
import { sshIdentity, sshSign } from './sshkey.mjs'
import { sendMail } from './mail.mjs'
import { createPublicKey } from 'node:crypto'
import { createDirectEntry, entryKey, validEntry } from './direct-entry.mjs'
import { DIAGRAMS_CALLER } from './repo-read.mjs'
import { BROWSER_CALLER, BROWSER_ITEM, BROWSER_ORIGIN, BROWSER_SCOPE, SEAT_LOGIN_SCOPE, totpCode } from './browser-login.mjs'
import { LIMITS, listFolders, openImap, readFolder, sortMessage } from './imap.mjs'
import { createVendor } from './vendor.mjs'

const NOT_REGISTERED = 'This command is not registered.'
const refuse = message => Object.assign(new Error(message), { code: 'RUN_REFUSED' })
// A reason the caller may see (a server's status code or one of our fixed words): never a value from the item or the request.
const SAFE_DETAIL = /^(?:unknown|smtp [2-5]\d\d|imap (?:NO|BAD|BYE)|token \d{3}|token request|no AUTH PLAIN|no archive folder|no trash folder|no MOVE|no such message|keywords do not persist|uidvalidity|connect|timeout|connection|io|item|request|keywords|nothing|date|control|q|id|labels|max_results|page_token|format|action)$/u
const ENTRY_ONLY = ['grant', 'revoke', 'import', 'entry.register', 'entry.remove'], DECISION_KEYS = ['id', 'role', 'record', 'need', 'reason']
const REFUSALS = { stopped: 'This command is stopped by the operator.', denied: 'This command is not permitted.' }

// store: {read, write}; items: createItemCache; audit: line => Promise; roots: () => {botId: absoluteRoot}.
export function createAuthCore({ directEntry: entryDeps = null, store, items: itemCache, tokenState = null, runner = startRun, runHost = null, audit, roots, now = () => new Date(), realpath = fsRealpath, fetchImpl = fetch, httpIdleMs, mailConnect, imapConnect, vendorHost = () => Promise.reject(Object.assign(new Error('VENDOR_HOST'), { sent: false })) }) {
  // A flush (stop, flush) and every policy change also drop the OAuth tokens the http op keeps in memory: the key is a hash of the item, so all of them go (cost: one new token).
  const items = { ...itemCache, get: (...a) => itemCache.get(...a), drop: name => { itemCache.flush(name); forgetTokens() }, flush: name => { items.drop(name); stopRuns(name); void stopHosted(name).catch(() => {}) } }
  // A flush of everything names no item, and the run host takes one item per stop: ask it what lives.
  const stopHosted = async name => { if (!runHost) return; for (const item of name ? [name] : (await runHost.list()).map(live => live.item)) await runHost.stop(item) }
  // Does the caller who started a run still hold the grant? The one judgement of a revoke and of the run-host reconcile.
  const holds = (policy, holder, item, at) => { let h = null; try { h = JSON.parse(holder) } catch {} return !!h?.caller && authorize(policy, h.caller, item, h.cwd, at) === 'granted' }
  // An audit failure never refuses a request (the diagnostic is the caller's); it is swallowed here by design.
  // A held item is marked in the audit only (the answer keeps cache 'hit'); op_class says why it was held.
  const record = ({ held, ...rec }, outcome, extra = {}) => { void Promise.resolve(audit({ ...rec, outcome, ...extra, ...(held ? { cache: 'stale', op_class: held } : {}) })).catch(() => {}) }

  // null = 1Password has no such item; {opClass} = the read failed; else {fields, hit}.
  const readItem = async (rec, ...args) => { try { const found = await items.get(...args); if (found?.stale) rec.held = found.stale; return found } catch (error) { return { opClass: error?.opClass ?? 'op_failed' } } }
  // The answer when no fields came. A failed read is not a missing registration; `failed` replaces the text where a caller reads codes (mail, gmail).
  const unread = (rec, found, failed) => {
    if (!found) { record(rec, 'not-registered'); return { outcome: 'not-registered', error: NOT_REGISTERED } }
    record(rec, 'error', { op_class: found.opClass })
    return { outcome: 'error', ...(failed ?? { error: `The secret could not be read (${found.opClass}).` }) }
  }

  const insideProject = async (cwd, root, real) => {
    if (!root || cwd !== posix.normalize(cwd) || (cwd.length > 1 && cwd.endsWith('/'))) return false
    try { const [c, r] = await Promise.all([real(cwd), real(root)]); return c === r || c.startsWith(r + '/') } catch { return false }
  }

  // The caller: the Bot the transport named, the unit (host folder or caller socket), or the registered Bot root that contains the peer's cwd.
  const identify = async request => request.botId ? { kind: 'bot', id: request.botId }
    : request.unit ? { kind: 'unit', folder: request.unit }
      : (id => id && { kind: 'bot', id })(botForCwd(await roots(), request.cwd))

  // request: {command: string[], cwd, via: 'mcp'|'container-socket'|'host-socket', botId?, unit?}
  async function resolve(request) {
    const at = now()
    const policy = await store.read()
    const name = request.command.join(' ')
    const caller = await identify(request)
    const rec = { time: at.toISOString(), request_id: randomUUID(), caller: caller ? callerKey(caller) : null, item: name, via: request.via, cwd: request.cwd }
    if (!caller || request.command.length === 0) { record(rec, 'unknown-caller'); return { outcome: 'unknown-caller', error: 'The caller is not registered.' } }
    // The run path starts a process in cwd, so cwd must be a clean path inside the Bot's own project (symlinks resolved).
    if (request.via === 'mcp' && !(await insideProject(request.cwd, (await roots())[request.botId], realpath))) {
      record(rec, 'denied'); return { outcome: 'denied', error: 'The working folder is outside your project.' }
    }
    // A browser-login grant opens the browser methods only (F29): through exec it would hand out upper-case, file: or ssh-key fields of the login item.
    if (BROWSER_ITEM.test(name)) { record(rec, 'denied'); return { outcome: 'denied', error: REFUSALS.denied } }
    const verdict = authorize(policy, caller, name, request.cwd, at.getTime())
    if (verdict !== 'granted') {
      if (verdict === 'stopped') items.flush(name)
      record(rec, verdict); return { outcome: verdict, error: REFUSALS[verdict] }
    }
    const found = await readItem(rec, name, policy.vault, policy.cache_seconds)
    if (!found?.fields) return unread(rec, found)
    const env = (request.via === 'mcp' ? runEnv : envReturn)(found.fields, request.command[0])
    if (!env || Object.keys(env).length === 0) { record(rec, 'error'); return { outcome: 'error', error: NOT_REGISTERED } }
    record(rec, 'granted', { cache: found.hit ? 'hit' : 'miss' })
    return { outcome: 'granted', env, cache: found.hit ? 'hit' : 'miss' }
  }

  // Admin verbs run only for a Bot listed in policy.admins; the change is audited and the item cache is dropped.
  // Once an entry program is registered (entry.set), grant, revoke and import also need the peer program to be exactly that program, and carry the decision record.
  // program: {path, sha256, sealed} read by the relay from the peer process. The module judges nothing about the decision; it only requires and keeps it.
  async function admin(botId, verb, args = {}, program = null) {
    const policy = await store.read()
    const base = () => ({ time: now().toISOString(), request_id: randomUUID(), caller: `bot:${botId}`, item: args.command ?? null, via: 'admin' })
    if (!policy.admins.includes(botId)) { record(base(), 'denied'); return { outcome: 'denied', error: 'Not an administrator.' } }
    const decision = args.decision && typeof args.decision === 'object' ? Object.fromEntries(DECISION_KEYS.filter(k => typeof args.decision[k] === 'string').map(k => [k, args.decision[k].slice(0, 500)])) : undefined
    if (policy.entry && ENTRY_ONLY.includes(verb)) {
      const fromEntry = program?.sealed && program.path === policy.entry.path && program.sha256 === policy.entry.sha256
      if (!fromEntry || (verb !== 'import' && !(decision?.id && decision.reason))) {
        record(base(), 'denied', { refused: fromEntry ? 'no-decision' : 'not-entry', target: args.bot ?? args.unit, decision })
        return { outcome: 'denied', error: fromEntry ? 'A grant or revoke needs its decision record (id and reason).' : 'Grants change only through the registered grant entry program.' }
      }
    }
    const entry = args.unit ? (policy.units[args.unit] ??= { grants: [] }) : args.bot ? (policy.bots[args.bot] ??= { grants: [] }) : null
    let result = {}
    if (verb === 'grant') entry.grants.push({ command: args.command, ...(args.cwd ? { cwd: args.cwd } : {}), ...(args.expires ? { expires: args.expires } : {}) })
    else if (verb === 'revoke') entry.grants = entry.grants.filter(g => g.command !== args.command || (args.cwd && g.cwd !== args.cwd))
    else if (verb === 'stop') { if (!policy.stopped.includes(args.command)) policy.stopped.push(args.command) }
    else if (verb === 'resume') policy.stopped = policy.stopped.filter(c => c !== args.command)
    else if (verb === 'entry.set') { if (!/^\/[^\0]{1,4095}$/u.test(args.path) || !/^[a-f0-9]{64}$/u.test(args.sha256)) return { outcome: 'error', error: 'entry.set needs an absolute path and a sha256.' }; policy.entry = { path: args.path, sha256: args.sha256 } }
    else if (verb === 'entry.pubkey') { // the key the provider extension pins; public, so any administrator may read it
      if (!entryDeps?.serverKey) return { outcome: 'error', error: 'Direct entry is not configured.' }
      const der = createPublicKey(entryDeps.serverKey).export({ type: 'spki', format: 'der' })
      return { outcome: 'ok', lines: ['spki ' + der.toString('base64'), 'raw ' + der.subarray(-32).toString('base64')] }
    } else if (verb === 'entry.register' || verb === 'entry.remove') {
      const registration = verb === 'entry.register' ? validEntry(args) : args.device && args.account && args.field ? { key: entryKey(args) } : null
      if (!registration?.key) return { outcome: 'error', error: 'entry needs device, account, field' + (verb === 'entry.register' ? ', an https origin, user, label and an Ed25519 device_key.' : '.') }
      policy.direct_entries ??= {}
      if (verb === 'entry.register') policy.direct_entries[registration.key] = registration.value
      else delete policy.direct_entries[registration.key]    } else if (verb === 'flush') { items.flush(args.command); record(base(), verb); return { outcome: 'ok' } }
    else if (verb === 'token.set' || verb === 'token.clear') { record(base(), verb); return { outcome: 'ok' } } // the service already changed the token
    else if (verb === 'show') return { outcome: 'ok', policy }
    else if (verb === 'import') { const out = importV1(policy, args.policy, args.host); Object.assign(policy, out.policy); result = { count: out.count } }
    else return { outcome: 'error', error: 'Unknown verb.' }
    await store.write(policy)
    // Live runs end by the verb (README F9): stop ends all of the command's, revoke only those whose caller lost the grant, grant and resume none.
    if (verb === 'stop') items.flush(args.command)
    else if (verb === 'import') { items.drop(); endRevoked(policy) } // an import can stop commands and narrow grants of any item
    else if (args.command) { items.drop(args.command); if (verb === 'revoke') endRevoked(policy, args.command) }
    record(base(), verb, { target: args.bot ?? args.unit ?? (args.device && entryKey(args)), expires: args.expires, grant_cwd: args.cwd, decision, entry: verb === 'entry.set' ? policy.entry : undefined })
    return { outcome: 'ok', ...result }
  }
  // Key use: the module uses the key inside itself and returns only the result (wrap or unwrap). Caller = the unit of the caller socket the relay named.
  // Same authorize and audit as resolve; the grant command is "wrapkey <name> wrap" or "wrapkey <name> unwrap"; the item is "wrapkey <name>" (field wrap_key).
  async function keyuse(request) {
    const at = now(), policy = await store.read(), request_id = randomUUID() // returned with every answer so a client log line matches one audit line
    // wrap / unwrap use the item "wrapkey <name>", sign the item "signkey <name>"; the grant command adds the action. The caller is named by the transport (caller socket unit, host folder, container peer folder).
    const caller = await identify(request), key = `${{ sign: 'signkey', 'sign-digest': 'signkey', 'ssh-identity': 'sshkey', 'ssh-sign': 'sshkey' }[request.action] ?? 'wrapkey'} ${request.name}`, name = `${key} ${request.action.startsWith('ssh-') || request.action === 'sign-digest' ? 'sign' : request.action}`
    const where = request.cwd ?? request.unit
    const rec = { time: at.toISOString(), request_id, caller: caller ? callerKey(caller) : null, item: name, action: request.action, via: request.via ?? 'caller-socket', cwd: where, aad: request.aad }
    if (!caller) { record(rec, 'unknown-caller'); return { request_id, outcome: 'unknown-caller', error: 'The caller is not registered.' } }
    const verdict = authorize(policy, caller, name, where, at.getTime())
    if (verdict !== 'granted') { if (verdict === 'stopped') items.flush(key); record(rec, verdict); return { request_id, outcome: verdict, error: REFUSALS[verdict] } }
    const found = await readItem(rec, key, policy.vault, policy.cache_seconds)
    if (!found?.fields) return { request_id, ...unread(rec, found) }
    const cache = found.hit ? 'hit' : 'miss'
    try { const data = request.action === 'sign' ? signData(found.fields, request.data) : request.action === 'sign-digest' ? signDigest(found.fields, request.data) : request.action === 'ssh-identity' ? sshIdentity(found.fields) : request.action === 'ssh-sign' ? sshSign(found.fields, request.data, request.flags) : useKey(request.action, found.fields, request.data, request.aad ?? ''); record(rec, 'granted', { cache }); return { request_id, outcome: 'granted', data } }
    catch { record(rec, 'error', { cache }); return { request_id, outcome: 'error', error: `Cannot ${request.action}.` } }
  }
  // Browser login: the credential of one fixed origin for the built-in browser. The child's IPC is private to the body and no seat transport maps to these methods.
  // F27 (Google auto-login): the caller is fixed to "internal:bellteam-browser" (Sakura's unit grant). F29: the Bot the body authenticated, with that Bot's own grant, and a different account_scope.
  // Fails closed on any mismatch; only username, password and a computed TOTP code leave, never totp_secret.
  const browserLogin = request => signIn(request, { kind: 'unit', folder: BROWSER_CALLER }, BROWSER_CALLER, BROWSER_SCOPE, 'internal')
  const browserLoginForBot = request => signIn(request, { kind: 'bot', id: request.botId }, `bot:${request.botId}`, SEAT_LOGIN_SCOPE, 'seat-browser')
  async function signIn(request, caller, callerName, scope, via) {
    const at = now(), policy = await store.read(), item = request.item
    const rec = { time: at.toISOString(), request_id: randomUUID(), caller: callerName, item, via, origin: request.origin }
    const refuse = (outcome, extra = {}) => { record(rec, outcome, extra); return { ok: false, outcome } }
    if (!BROWSER_ITEM.test(item) || !BROWSER_ORIGIN.test(request.origin)) return refuse('denied')
    const verdict = authorize(policy, caller, item, undefined, at.getTime())
    if (verdict !== 'granted') { if (verdict === 'stopped') items.flush(item); return refuse(verdict) }
    const found = await readItem(rec, item, policy.vault, policy.cache_seconds)
    if (!found?.fields) return found ? refuse('error', { op_class: found.opClass }) : refuse('not-registered')
    const { username, password, allowed_origin, account_scope, totp_secret } = found.fields, hasTotp = Boolean(totp_secret), cache = found.hit ? 'hit' : 'miss'
    if (account_scope !== scope) return refuse('denied', { cache, hasTotp })
    if (allowed_origin !== request.origin) return refuse('origin-mismatch', { cache, hasTotp })
    if (!username || !password) return refuse('error', { cache, hasTotp })
    let code = null
    try { if (hasTotp) code = totpCode(totp_secret, at.getTime()) } catch { return refuse('error', { cache, hasTotp }) }
    record(rec, 'granted', { cache, hasTotp })
    return { ok: true, username, password, totpCode: code }
  }
  // Repo read (F30): the raw read-only GitHub token of one account, for the body's diagram fetch. Child IPC only.
  async function repoRead({ repository }) {
    const at = now(), policy = await store.read(), owner = repository.split('/')[0].toLowerCase(), item = `http github-${owner}`
    const rec = { time: at.toISOString(), request_id: randomUUID(), caller: DIAGRAMS_CALLER, item, via: 'internal', repository }
    const refuse = (outcome, extra = {}) => { record(rec, outcome, extra); return { ok: false, outcome } }
    let verdict = authorize(policy, { kind: 'unit', folder: DIAGRAMS_CALLER }, `repo-read ${owner}`, undefined, at.getTime())
    if (verdict === 'granted' && policy.stopped.includes(item)) verdict = 'stopped' // a stop on the item itself holds the raw value back too
    if (verdict !== 'granted') { if (verdict === 'stopped') items.flush(item); return refuse(verdict) }
    const found = await readItem(rec, item, policy.vault, policy.cache_seconds)
    if (!found?.fields) return found ? refuse('error', { op_class: found.opClass }) : refuse('not-registered')
    const { http_auth, http_base, http_secret } = found.fields, cache = found.hit ? 'hit' : 'miss'
    // Only this account's bearer token for the GitHub API leaves, never a wrong or repurposed item's value.
    if (http_auth !== 'bearer' || String(http_base).toLowerCase().replace(/\/$/u, '') !== `https://api.github.com/repos/${owner}` || !/^[\x21-\x7e]{1,512}$/u.test(http_secret ?? '')) return refuse('error', { cache })
    record(rec, 'granted', { cache })
    return { ok: true, token: http_secret }
  }
  // Http (F14): the module makes the request with the credential added and returns the response. Grant command "http <name>"; item "http <name>".
  async function http(request) {
    const at = now(), policy = await store.read(), caller = await identify(request), item = `http ${request.name}`
    const rec = { time: at.toISOString(), request_id: randomUUID(), caller: caller ? callerKey(caller) : null, item, via: request.via, cwd: request.cwd ?? request.unit, method: request.method, path: request.path.split('?')[0] }
    if (!caller) { record(rec, 'unknown-caller'); return { outcome: 'unknown-caller', error: 'The caller is not registered.' } }
    let verdict = authorize(policy, caller, item, request.cwd ?? request.unit, at.getTime()), readOnly = false
    if (verdict === 'denied') { verdict = authorize(policy, caller, `${item} GET`, request.cwd ?? request.unit, at.getTime()); readOnly = verdict === 'granted' }
    if (verdict !== 'granted') { if (verdict === 'stopped') items.flush(item); record(rec, verdict); return { outcome: verdict, error: REFUSALS[verdict] } }
    if (readOnly) rec.grant = 'get'
    request = { ...request, readOnly } // always set here, never the caller's value
    const found = await readItem(rec, item, policy.vault, policy.cache_seconds)
    if (!found?.fields) return unread(rec, found)
    if (request.stream) { // streaming mode (README F23): same checks, the body is piped on the relay's stream socket
      const controller = new AbortController(), seconds = Math.min(Number(found.fields.http_stream_max_seconds) || HTTP_STREAM_MAX_SECONDS, 86400), timer = setTimeout(() => controller.abort(), seconds * 1000)
      try {
        const result = await callHttp(found.fields, request, fetchImpl, tokenState && { state: tokenState, item, audit: () => {} }, {}, { signal: controller.signal, headerMs: request.via === 'caller-socket' ? 70000 : undefined }) // body caller sockets answer within 75 s, the others 45 s
        record(rec, 'granted', { cache: found.hit ? 'hit' : 'miss', status: result.status, stream: true })
        void pipeHttpStream(result, { stream: request.stream, controller }).catch(() => {}).finally(() => { clearTimeout(timer); controller.abort(); record({ ...rec, request_id: randomUUID() }, 'stream-ended') })
        return { outcome: 'granted' }
      } catch (error) { clearTimeout(timer); record(rec, 'error', { cache: found.hit ? 'hit' : 'miss' }); return { outcome: 'error', error: error?.code?.startsWith?.('HTTP_') ? error.message : 'The request failed.' } }
    }
    try {
      const result = await callHttp(found.fields, request, fetchImpl, tokenState && { state: tokenState, item, audit: extra => record({ ...rec, request_id: randomUUID(), method: undefined, path: undefined }, extra.rotated ? 'rotated' : 'rotation-failed') }, {}, null, httpIdleMs)
      record(rec, 'granted', { cache: found.hit ? 'hit' : 'miss', status: result.status })
      return { outcome: 'granted', ...result }
    } catch (error) { record(rec, 'error', { cache: found.hit ? 'hit' : 'miss' }); return { outcome: 'error', error: error?.code?.startsWith?.('HTTP_') ? error.message : 'The request failed.' } }
  }
  // Run (F22): the item fixes the command and holds the secrets; the relay named a per-run stream socket, the caller's bytes go in and the output comes back on it.
  async function run(request) {
    const at = now(), policy = await store.read(), caller = await identify(request), item = `run ${request.name}`
    const rec = { time: at.toISOString(), request_id: randomUUID(), caller: caller ? callerKey(caller) : null, item, via: request.via, cwd: request.cwd ?? request.unit }
    if (!caller) { record(rec, 'unknown-caller'); return { outcome: 'unknown-caller', error: 'The caller is not registered.' } }
    const verdict = authorize(policy, caller, item, request.cwd ?? request.unit, at.getTime())
    if (verdict !== 'granted') { if (verdict === 'stopped') items.flush(item); record(rec, verdict); return { outcome: verdict, error: REFUSALS[verdict] } }
    const found = await readItem(rec, item, policy.vault, policy.cache_seconds)
    if (!found?.fields) return unread(rec, found)
    try {
      const plan = planRun(found.fields), holder = JSON.stringify({ caller, cwd: request.cwd ?? request.unit })
      if (plan.survive) { // README F25: the run lives in the run host, outside the Body's lifecycle; no fallback into the child (that would put it back into the Body's lifecycle silently)
        if (!runHost) throw refuse('The run host is not configured.')
        await reconcileRuns()
        const fields = Object.fromEntries(Object.entries(found.fields).filter(([label]) => label.startsWith('run_')))
        const out = await runHost.run({ item, fields, stream: request.stream, holder })
        record(rec, 'granted', { cache: found.hit ? 'hit' : 'miss', run: out.outcome })
        return { outcome: 'granted' }
      }
      await runner(plan, { item, stream: request.stream, holder, onEnd: end => record({ ...rec, request_id: randomUUID() }, 'run-ended', end) })
      record(rec, 'granted', { cache: found.hit ? 'hit' : 'miss' })
      return { outcome: 'granted' }
    } catch (error) { record(rec, 'error', { cache: found.hit ? 'hit' : 'miss' }); return { outcome: 'error', error: error?.code === 'RUN_REFUSED' ? error.message : 'The run failed.' } }
  }
  // Ends the live runs (of one item, or of all) whose caller no longer holds the grant. The host holds one caller's survive run per item (attachRun), so its stop by item is exact.
  function endRevoked(policy, item) {
    const at = now().getTime()
    stopRuns(item, (holder, ran) => !holds(policy, holder, ran, at))
    if (runHost) void (async () => {
      try { for (const live of await runHost.list()) if ((!item || live.item === item) && !holds(policy, live.holder, live.item, at)) await runHost.stop(live.item) }
      catch { for (const name of item ? [item] : policy.stopped) await runHost.stop(name) } // a host that cannot be listed (RUN_HOST_VERSION) still takes a stop: a revoke is never lost
    })().catch(() => {})
  }
  // Survive runs (F25) live on without the child. Each time the child serves a run, and once at its start: write the host's end records into the audit, and stop every live run whose
  // holder no longer holds a grant (a revoke or stop made while the child was away takes effect at the first moment the child can decide).
  async function reconcileRuns() {
    if (!runHost) return
    try {
      for (const ended of await runHost.drain()) { let h = {}; try { h = JSON.parse(ended.holder) } catch {} record({ time: ended.at, request_id: randomUUID(), caller: h.caller ? callerKey(h.caller) : null, item: ended.item, via: 'run-host', cwd: h.cwd }, 'run-ended', ended.summary) }
      const policy = await store.read(), at = now().getTime()
      for (const live of await runHost.list()) {
        if (!holds(policy, live.holder, live.item, at)) await runHost.stop(live.item)
      }
    } catch {}
  }
  // Mail read (F17): the module logs in to the item's IMAP server, opens mailboxes read-only (EXAMINE, BODY.PEEK: nothing is ever marked seen) and answers with folders or messages.
  async function readMail(fields, request) {
    const client = await openImap(fields, imapConnect ? { connect: imapConnect } : {})
    try {
      const folders = await listFolders(client)
      if (request.folders) return { folders }
      const which = request.mailbox === '*' ? folders.map(f => f.name) : [request.mailbox ?? 'INBOX'], budget = { left: LIMITS.total }, limit = Math.min(request.limit ?? 20, LIMITS.messages), messages = []
      for (const folder of which) {
        if (budget.left <= 0) break
        messages.push(...await readFolder(client, folder, { search: request.search, order: request.order, limit, fetch: request.fetch ?? 'none', uid: request.uid, budget }))
      }
      const by = (a, b) => (Date.parse(b.internaldate) || 0) - (Date.parse(a.internaldate) || 0)
      if (which.length > 1) messages.sort(request.order === 'oldest' ? (a, b) => by(b, a) : by)
      return { messages: messages.slice(0, limit), ...(budget.left <= 0 ? { truncated: true } : {}) }
    } finally { client.close() }
  }

  // Mail sort (F19): keywords from the item's list and a move to the Archive (or, when the item says so, Trash) folder, one message, the item's mailbox only.
  async function sortMail(fields, request) {
    const client = await openImap(fields, imapConnect ? { connect: imapConnect } : {})
    try {
      return await sortMessage(client, { folder: fields.mail_sort_mailbox ?? 'INBOX', uid: request.uid, uidvalidity: request.uidvalidity, add: request.add, archive: request.archive === true,
        moveTo: fields.mail_sort_move_to, allowed: (fields.mail_sort_keywords ?? '').split(',').map(k => k.trim()).filter(Boolean) })
    } finally { client.close() }
  }

  // Mail login check (F20): log in on one public port with normal verification and stop; nothing is sent or read.
  async function checkMail(fields, request) {
    if (request.protocol === 'imap993') { (await openImap({ ...fields, mail_imap_port: 993 }, imapConnect ? { connect: imapConnect } : {})).close(); return { tls_verified: !imapConnect } }
    const mode = { smtp465: { mail_port: 465, mail_tls: 'implicit' }, 'smtp587-starttls': { mail_port: 587, mail_tls: 'starttls' } }[request.protocol]
    if (!mode) throw Object.assign(new Error('MAIL_REJECTED'), { code: 'MAIL_REJECTED' })
    const r = await sendMail({ ...fields, ...mode }, {}, { checkOnly: true, ...(mailConnect ? { connect: mailConnect } : {}) })
    return { tls_verified: !mailConnect && r.tls_verified }
  }

  // Mail send (F17): the module logs in to the item's SMTP server and sends. Grant command "mail <name> send"; item "mail <name>". The audit keeps counts and the message id, never addresses or text.
  async function mail(request) {
    const at = now(), policy = await store.read(), caller = await identify(request), item = `mail ${request.name}`, name = `${item} ${request.action}`
    const rec = { time: at.toISOString(), request_id: randomUUID(), caller: caller ? callerKey(caller) : null, item: name, action: request.action, via: request.via, cwd: request.cwd ?? request.unit, recipients: request.to?.length }
    if (!caller) { record(rec, 'unknown-caller'); return { outcome: 'unknown-caller', error: 'The caller is not registered.' } }
    const verdict = authorize(policy, caller, name, request.cwd ?? request.unit, at.getTime())
    if (verdict !== 'granted') { if (verdict === 'stopped') items.flush(item); record(rec, verdict); return { outcome: verdict, error: REFUSALS[verdict] } }
    const found = await readItem(rec, item, policy.vault, policy.cache_seconds)
    if (!found?.fields) return unread(rec, found, { error: 'MAIL_NOT_SUBMITTED', detail: 'item' })
    try {
      const result = request.action === 'read' ? await readMail(found.fields, request) : request.action === 'sort' ? await sortMail(found.fields, request) : request.action === 'check' ? await checkMail(found.fields, request) : await sendMail(found.fields, request, { now, ...(mailConnect ? { connect: mailConnect } : {}) })
      record(rec, 'granted', { cache: found.hit ? 'hit' : 'miss', message_id: result.message_id, folders: result.folders?.length, messages: result.messages?.length, flagged: result.flagged?.length, moved: result.moved, protocol: request.protocol })
      return { outcome: 'granted', ...result }
    } catch (error) { const code = error?.code?.startsWith?.('MAIL_') ? error.code : 'MAIL_NOT_SUBMITTED'; record(rec, 'error', { cache: found.hit ? 'hit' : 'miss', class: code, why: error?.why }); return { outcome: 'error', error: code, ...(SAFE_DETAIL.test(error?.why ?? '') ? { detail: error.why } : {}) } }
  }
  // Gmail (F21): fixed Gmail API calls with the item's OAuth secrets. Grants "gmail <name> read" (list, get, message), "gmail <name> sort" (modify) and "gmail <name> send" (send). The audit has the action and the status only.
  const gmailTokens = new Map()
  async function gmail(request) {
    const at = now(), policy = await store.read(), caller = await identify(request), item = `gmail ${request.name}`, name = `${item} ${request.action === 'modify' ? 'sort' : request.action === 'send' ? 'send' : 'read'}`
    const rec = { time: at.toISOString(), request_id: randomUUID(), caller: caller ? callerKey(caller) : null, item: name, action: request.action, via: request.via, cwd: request.cwd ?? request.unit }
    if (!caller) { record(rec, 'unknown-caller'); return { outcome: 'unknown-caller', error: 'The caller is not registered.' } }
    const verdict = authorize(policy, caller, name, request.cwd ?? request.unit, at.getTime())
    if (verdict !== 'granted') { if (verdict === 'stopped') { items.flush(item); gmailTokens.delete(request.name) } record(rec, verdict); return { outcome: verdict, error: REFUSALS[verdict] } }
    const found = await readItem(rec, item, policy.vault, policy.cache_seconds)
    if (!found?.fields) return unread(rec, found, { error: 'GMAIL_FAILED', detail: 'item' })
    try {
      const result = await callGmail(found.fields, request, { tokens: gmailTokens, name: request.name, fetchImpl, now: () => now().getTime() })
      record(rec, 'granted', { cache: found.hit ? 'hit' : 'miss', status: result.status })
      return { outcome: 'granted', ...result }
    } catch (error) { const code = error?.code?.startsWith?.('GMAIL_') ? error.code : 'GMAIL_FAILED'; record(rec, 'error', { cache: found.hit ? 'hit' : 'miss', class: code, why: error?.why }); return { outcome: 'error', error: code, ...(SAFE_DETAIL.test(error?.why ?? '') ? { detail: error.why } : {}) } }
  }
  // Direct entry (F26): the seat request waits for the provider's claim; only {status} leaves. Not configured (no server key) = unavailable.
  const entry = entryDeps && createDirectEntry({ store, items, authorize, now, record: (caller, item, status) => record({ time: now().toISOString(), request_id: randomUUID(), caller: callerKey(caller), item, via: 'direct-entry' }, status), ...entryDeps })
  const directEntry = async (request, effect, options) => {
    if (!entry) return { status: 'unavailable' }
    try { return await entry.request({ device: request.device, account: request.account, field: request.field }, { kind: 'bot', id: request.botId }, (await roots())[request.botId], effect, options) } catch { return { status: 'unavailable' } }
  }
  // Vendor (yui-vendor-keys.md): the grant "vendor <name>", then the item that holds the master key. A missing or unreadable key item is a fault on our side.
  async function vendorGate(request, item) {
    const policy = await store.read(), caller = await identify(request)
    if (!caller) return { outcome: 'unknown-caller', caller: null }
    const verdict = authorize(policy, caller, item, request.unit, now().getTime())
    if (verdict !== 'granted') { if (verdict === 'stopped') items.flush(item); return { outcome: verdict, caller: callerKey(caller) } }
    const rec = {}, found = await readItem(rec, item, policy.vault, policy.cache_seconds)
    return found?.fields ? { outcome: 'granted', caller: callerKey(caller), fields: found.fields, held: rec.held } : { outcome: 'error', caller: callerKey(caller), opClass: found?.opClass ?? 'not-registered' }
  }
  const vendorPort = createVendor({ host: vendorHost, open: vendorGate, record, now })
  void reconcileRuns()
  return { vendor: vendorPort.vendor, flushVendor: vendorPort.flush, resolve, admin, keyuse, http, mail, gmail, run, browserLogin, browserLoginForBot, repoRead, reconcileRuns, 'direct-entry': directEntry, openProviderSession: (send, onClose) => entry?.openSession(send, onClose) ?? null }
}
