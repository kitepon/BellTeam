import { dirname, join } from 'node:path'
import { createRunner } from '../diagrams/runner.mjs'
import keyMachine from './key.machine.json' with { type: 'json' }
import loginMachine from './login.machine.json' with { type: 'json' }
import selfCheckMachine from './self-check.machine.json' with { type: 'json' }
import { createTerminalRegistry, INTERNAL_FIELDS } from './registry.mjs'
import { trustWrite } from './host-trust.mjs'
import { OS_LABEL, isTerminalPath, workspaceRootOf } from './paths.mjs'
import { message } from './messages.mjs'
import { createTerminalConnection } from './connection.mjs'
import { createRemoteTerminalProcesses } from './remote-process.mjs'

const fingerprintPattern = /^SHA256:[A-Za-z0-9+/]{43}$/

// Molly #767 mount: the parent calls this once; no child, no service.
// native: Elegg's UID1000 remote-terminal processes (credential and trust are Aiterm-held); `adapter` replaces it in tests.
export function createTerminalsCore({ stateRoot, credentials = null, report = null, seatProject = stateRoot && dirname(stateRoot), adapter = null, native: _sharedClient, ...options } = {}) {
  const watchers = new Set()
  const rootWatchers = new Set()
  const publish = event => { for (const listener of watchers) { try { listener(event) } catch {} } }
  const record = dto => Promise.resolve().then(() => report?.({ module: 'terminals', ...dto })).catch(() => {})
  let remote = adapter
  const native = () => (remote ??= createRemoteTerminalProcesses({ project: seatProject }))

  const registry = createTerminalRegistry({ stateRoot, onChange: event => { if (event.removed || event.workspaceRootChanged) for (const listener of rootWatchers) { try { listener({ terminalId: event.terminalId }) } catch {} } connection.onRegistryChange(event); if (!event.removed) recheck(event.terminalId) } })
  const secrets = {
    withResolved(handle, context, consume) {
      if (typeof credentials?.withResolved !== 'function') throw Object.assign(new Error('Credential input unavailable'), { code: 'CREDENTIAL_UNAVAILABLE' })
      return credentials.withResolved(handle, context, consume)
    },
    credential(handle, context) {
      if (typeof credentials?.credential !== 'function') throw Object.assign(new Error('Credential input unavailable'), { code: 'CREDENTIAL_UNAVAILABLE' })
      return credentials.credential(handle, context)
    }
  }
  // Created lazily so a missing Aiterm release only makes targets/checks TERMINAL_UNAVAILABLE.
  const lazyNative = { connect: request => native().connect(request), trust: ref => native().trust(ref), loadCredential: request => native().loadCredential(request),
    provision: request => native().provision(request), authorizeKey: request => native().authorizeKey(request),
    // a532b4 stages 2-3: the host trust copy, the per-terminal agent and the known_hosts file (absent on a native that lacks them: the paths stay off)
    connectRemote: request => native().connectRemote(request), containerAitermVersion: () => native().containerAitermVersion(),
    exportBinding: request => native().exportBinding(request), loadAgent: request => native().loadAgent(request),
    runRemote: request => native().runRemote(request), agentHeld: request => native().agentHeld(request), agentSocket: request => native().agentSocket(request), trustFile: request => native().trustFile(request) }
  const connection = createTerminalConnection({ registry, secrets, native: lazyNative, report: dto => { void record(dto) }, ...(stateRoot ? { productsFile: join(stateRoot, 'terminal-products.json') } : {}), ...options })
  connection.onAvailable(({ terminalId }) => publish({ terminalId, reachable: true, observedAt: new Date().toISOString() }))
  const unwatchCredentials = credentials?.watchCredentials?.(event => {
    if (event?.purpose === 'terminal.login') return void applyLogin(event)
    void applyKey(event).catch(() => {}); connection.onCredentialEvent(event)
  })
  // A cancelled, superseded or unbound card. Queued, login too: authorizeKey records its request id only after the request call.
  const unwatchCancelled = credentials?.watchCancelled?.(event => {
    if (closing) return
    const { terminalId, requestId } = event
    void serial(terminalId, () => event.purpose === 'terminal.login'
      ? loginRunners.get(terminalId)?.send({ type: 'CANCELLED', requestId })
      : cancelKeyNow(event)).catch(() => {})
  })

  const target = connection.target
  connection.target = async request => {
    try { return await target(request) } catch (error) {
      if (error.code === 'TARGET_MISMATCH') await record({ code: 'TERMINAL_TARGET_MISMATCH', terminalId: request?.terminalId, action: error.action })
      throw error
    }
  }

  // Aiterm's binding: the native key's ref (Owner terminals) or the keyless binding terminals registered for a secret key.
  async function withBindingRef(record, use) {
    if (record.keySource === 'secret' || !record.sshKeyRef) return use(record.bindingRef)
    return secrets.withResolved(record.sshKeyRef, { terminalId: record.terminalId, memberId: null, purpose: 'terminal.ssh' }, value => use(value?.nativeKeyRef))
  }

  async function confirm(record, fingerprint) {
    if (typeof fingerprint !== 'string' || !fingerprintPattern.test(fingerprint)) throw Object.assign(new Error('confirmHostKey must be the SHA256: fingerprint the Owner confirmed, for example SHA256: followed by 43 characters'), { code: 'INVALID_TERMINAL', status: 400 })
    try {
      const trust = await withBindingRef(record, ref => native().confirmHostKey(ref, fingerprint))
      if (!trust?.revision) throw new Error()
      return { provider: trust.provider, revision: trust.revision }
    } catch (error) {
      if (error?.code === 'UNREACHABLE' || error?.code === 'REMOTE_AITERM_UNAVAILABLE')
        throw Object.assign(new Error('The host key cannot be checked now; make sure the terminal is awake on the same network and try again'), { code: 'TERMINAL_UNAVAILABLE', status: 503 })
      throw Object.assign(new Error('Host key did not match the confirmed fingerprint'), { code: 'HOST_KEY_FINGERPRINT_MISMATCH', status: 409, ...(error?.action ? { action: error.action } : {}) })
    }
  }

  // First-use trust, like OpenSSH accept-new (Owner ruling 2026-11-11): Aiterm's held trust for the binding wins (a held key is
  // never overwritten, so a changed key still stops); none held -> scan once and let trust-confirm write on Aiterm's equal scan.
  // null = nothing trusted yet (no binding, asleep, Aiterm refused); the next save / key / check tries again.
  async function firstTrust(record) {
    if (!(record.bindingRef || (record.sshKeyRef && record.keySource !== 'secret'))) return null
    const held = await withBindingRef(record, ref => native().trust(ref)).catch(() => undefined)
    if (held?.revision) return { provider: held.provider, revision: held.revision }
    if (held === undefined) return null
    const fingerprint = await Promise.resolve().then(() => native().scanHostKey({ host: record.host, port: record.port ?? 22 })).catch(() => null)
    return fingerprint ? confirm(record, fingerprint).catch(() => null) : null
  }
  const sameTargetAs = record => stored => stored.host === record.host && stored.user === record.user && stored.port === record.port
  async function adoptFirstTrust(terminalId) {
    const record = await registry.target(terminalId)
    if (!record || record.hostTrust) return
    const hostTrust = await firstTrust(record)
    if (hostTrust) await registry.update(terminalId, trustWrite(record, { type: 'FIRST_TRUST', hostTrust }), sameTargetAs(record))
  }

  // Every read-then-write on one terminal (put, remove, key request/apply/remove) runs in this per-terminal order,
  // so no snapshot is applied after a later DELETE, replacement or target change. close() joins what is in flight.
  const queues = new Map()
  const inflight = new Set()
  let closing = false
  let stopWaiting
  const closed = new Promise(resolve => { stopWaiting = resolve })
  function serial(terminalId, run) {
    const operation = (queues.get(terminalId) ?? Promise.resolve()).then(run)
    const settled = operation.catch(() => {})
    queues.set(terminalId, settled)
    inflight.add(settled)
    settled.then(() => { inflight.delete(settled); if (queues.get(terminalId) === settled) queues.delete(terminalId) })
    return operation
  }

  async function put({ confirmHostKey, ...input } = {}) {
    const internal = INTERNAL_FIELDS.filter(field => field in input)
    if (internal.length) throw Object.assign(new Error(`${internal.join(', ')} is set by terminals itself; to trust a changed host key pass confirmHostKey, to set a key use the key setting`), { code: 'INVALID_TERMINAL', status: 400 })
    return serial(input.terminalId, () => save(input, confirmHostKey))
  }

  // Internal writes (key setting) may carry the internal fields. Callers hold the terminal's serial slot.
  async function save(input, confirmHostKey) {
    const existing = input.terminalId ? await registry.target(input.terminalId) : null
    // h01: a changed workspaceRoot on a registered, unchanged-target terminal is checked on the host now; unreachable = saved unchecked.
    if (existing && typeof input.workspaceRoot === 'string' && input.workspaceRoot && input.workspaceRoot !== workspaceRootOf(existing)
      && !['host', 'user', 'port', 'os'].some(field => field in input && input[field] !== existing[field]) && isTerminalPath(existing.os, input.workspaceRoot)) {
      const checked = await connection.checkWorkspaceRoot({ terminalId: input.terminalId, workspaceRoot: input.workspaceRoot })
      if (checked.reason === 'FOLDER_INSIDE_GIT_REPO' || checked.reason === 'FOLDER_NOT_DIRECTORY')
        throw Object.assign(new Error(checked.reason), { code: checked.reason, status: 409, ...(checked.action ? { action: checked.action } : {}) })
    }
    // A new host/user/port is a new target: its Aiterm binding, trust and pending key requests belong to the old one.
    const targetChanged = existing && ['host', 'user', 'port'].some(field => field in input && input[field] !== existing[field])
    if (targetChanged) {
      if (confirmHostKey !== undefined) throw Object.assign(new Error('Change the target first, set its SSH key again, then confirm the host key of the new target'), { code: 'INVALID_TERMINAL', status: 400 })
      Object.assign(input, { bindingRef: null }, trustWrite(existing, { type: 'RETARGET' }))
    }
    for (const kind of existing ? Object.values(KINDS) : []) {
      const given = kind.ref in input
      const events = [...(targetChanged ? [{ type: 'RETARGET' }] : []), ...(given ? [{ type: input[kind.ref] ? 'BOUND' : 'UNBOUND' }] : [])]
      if (!events.length) continue
      const write = keyWrite(existing, kind, ...events)
      // A native key is Aiterm's binding to the old target: not valid for the new one (a card key is, so it stays).
      if (!given && write[kind.ref] === null) await Promise.resolve(credentials?.unbind?.(existing[kind.ref], { terminalId: existing.terminalId, purpose: kind.purpose })).catch(() => {})
      Object.assign(input, write, given ? { [kind.ref]: input[kind.ref] } : {})
    }
    const next = { ...existing, ...input, terminalId: input.terminalId }
    if (confirmHostKey !== undefined) Object.assign(input, trustWrite(next, { type: 'CONFIRMED', hostTrust: await confirm(next, confirmHostKey) }))
    else if (!targetChanged && !input.hostTrust && !next.hostTrust) {
      const trust = await firstTrust(next)
      if (trust) Object.assign(input, trustWrite(next, { type: 'FIRST_TRUST', hostTrust: trust }))
    }
    if (!existing) return registry.register(Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null)))
    const { terminalId, ...patch } = input
    return registry.update(terminalId, patch)
  }

  // S2: the Apple app on that Mac attests its own host-key fingerprint; Aiterm trusts it only when its own scan is equal.
  const attest = (terminalId, fingerprint) => serial(terminalId, () => attestNow(terminalId, fingerprint))
  async function attestNow(terminalId, fingerprint) {
    const record = await registry.target(terminalId)
    if (!record) throw keyError('TERMINAL_NOT_FOUND', 404, 'Terminal not found; list_terminals shows the registered terminalIds')
    const sameTarget = stored => stored.host === record.host && stored.user === record.user && stored.port === record.port
    const changed = () => keyError('TERMINAL_CHANGED', 409, 'The terminal changed while its host key was being checked; check it again')
    let bindingRef = record.bindingRef
    // Right after 保存 there is no key yet: trust needs Aiterm's keyless binding for this target. Saved before the scan,
    // so a failed attempt is retried on the same binding and key setting reuses it.
    if (!bindingRef && !(record.sshKeyRef && record.keySource !== 'secret')) {
      bindingRef = await native().register({ host: record.host, user: record.user, port: record.port })
        .catch(() => { throw keyError('TERMINAL_UNAVAILABLE', 503, 'Aiterm could not create the terminal binding; try again later') })
      if (!await registry.update(terminalId, { bindingRef }, sameTarget)) throw changed()
    }
    const hostTrust = await confirm({ ...record, bindingRef }, fingerprint)
    const saved = await registry.update(terminalId, trustWrite(record, { type: 'CONFIRMED', hostTrust }), sameTarget)
    if (!saved) throw changed()
    return { terminal: saved }
  }

  // Key setting (Trony ruling): Mika's Owner secret card; the value never passes through terminals.
  // label = the secret card heading the Owner reads (Japanese).
  const KINDS = { ssh: { purpose: 'terminal.ssh', ref: 'sshKeyRef', source: 'keySource', request: 'sshKeyRequest', label: 'kind.ssh' },
    sudo: { purpose: 'terminal.sudo', ref: 'sudoKeyRef', source: 'sudoKeySource', request: 'sudoKeyRequest', label: 'kind.sudo' } }
  const PURPOSES = Object.fromEntries(Object.values(KINDS).map(kind => [kind.purpose, kind]))
  const keyError = (code, status, message) => Object.assign(new Error(message), { code, status })

  // key.machine.json, one per terminal and kind. The state is derived from the record and no runner outlives an operation:
  // the actions build the write, and the registry write inside the terminal's serial slot is the commit.
  function keyWrite(record, kind, ...events) {
    const patch = {}
    const value = record[kind.ref] ? (record[kind.request] ? 'replacing' : 'configured') : record[kind.request] ? 'pending' : 'none'
    const set = fields => () => { Object.assign(patch, fields) }
    let current
    const runner = createRunner(keyMachine, {
      saved: { id: keyMachine.id, version: keyMachine.version, value, timers: [] },
      guards: {
        ssh: () => kind === KINDS.ssh,
        matches: event => record[kind.request] === event.requestId,
        native: () => kind === KINDS.ssh && record[kind.source] !== 'secret'
      },
      actions: {
        storeRequest: () => { patch[kind.request] = current.requestId },
        bindCard: () => { Object.assign(patch, { [kind.ref]: current.handle, [kind.source]: 'secret', [kind.request]: null }) },
        takeBound: set({ [kind.source]: null, [kind.request]: null }),
        clear: set({ [kind.ref]: null, [kind.source]: null, [kind.request]: null }),
        dropRequest: set({ [kind.request]: null }),
        dropNative: set({ [kind.ref]: null, [kind.source]: null })
      }
    })
    for (const event of events) { current = event; runner.send(event) }
    return patch
  }

  async function keyTarget(terminalId, kindName) {
    const kind = Object.hasOwn(KINDS, kindName) ? KINDS[kindName] : null
    if (!kind) throw keyError('INVALID_KEY_KIND', 400, 'Key kind must be ssh or sudo')
    if (typeof credentials?.requestTerminalKey !== 'function') throw keyError('CREDENTIAL_UNAVAILABLE', 503, 'The secret input is not available now; try again later')
    const record = await registry.target(terminalId)
    if (!record) throw keyError('TERMINAL_NOT_FOUND', 404, 'Terminal not found; list_terminals shows the registered terminalIds')
    return { kind, record }
  }

  const requestKey = (terminalId, kindName, locale) => serial(terminalId, () => requestKeyNow(terminalId, kindName, locale))
  async function requestKeyNow(terminalId, kindName, locale) {
    const { kind, record } = await keyTarget(terminalId, kindName)
    const patch = {}
    // Aiterm needs a binding for target + trust: reuse the native one, else create a keyless binding.
    if (kindName === 'ssh' && !record.bindingRef) {
      patch.bindingRef = record.sshKeyRef && record.keySource !== 'secret'
        ? await withBindingRef(record, ref => ref)
        : await native().register({ host: record.host, user: record.user, port: record.port })
          .catch(() => { throw keyError('TERMINAL_UNAVAILABLE', 503, 'Aiterm could not create the terminal binding; update Aiterm on BellTeam and try again') })
    }
    const { secretRequest } = await credentials.requestTerminalKey({ terminalId, purpose: kind.purpose, label: message('secret.label', { id: terminalId, kind: message(kind.label, {}, locale) }, locale) })
    // Conditional on the snapshot's target: a target change by another writer (trust rebind) would make this binding wrong.
    const saved = await registry.update(terminalId, { ...patch, ...keyWrite(record, kind, { type: 'REQUESTED', requestId: secretRequest.id }) },
      stored => stored.host === record.host && stored.user === record.user && stored.port === record.port)
    if (!saved) throw keyError('TERMINAL_CHANGED', 409, 'The terminal changed while the key was being requested; request the key again')
    return { secretRequest }
  }

  // Mika's watchCredentials event after the card is submitted; applied only for the request terminals is waiting for.
  const applyKey = (event = {}) => closing ? Promise.resolve() : serial(event.terminalId, () => applyKeyNow(event))
  async function applyKeyNow({ terminalId, purpose, handle, requestId } = {}) {
    const kind = Object.hasOwn(PURPOSES, purpose) ? PURPOSES[purpose] : null
    if (!kind || typeof handle !== 'string' || typeof requestId !== 'string') return
    const record = await registry.target(terminalId)
    if (!record) return
    const write = keyWrite(record, kind, { type: 'ARRIVED', handle, requestId })
    if (!Object.keys(write).length) return
    const saved = await registry.update(terminalId, write, stored => stored[kind.request] === requestId)
      .catch(error => { if (error?.code !== 'TERMINAL_NOT_FOUND') throw error })
    if (saved && kind.purpose === 'terminal.ssh') await adoptFirstTrust(terminalId)
  }

  async function cancelKeyNow({ terminalId, purpose, requestId } = {}) {
    const kind = Object.hasOwn(PURPOSES, purpose) ? PURPOSES[purpose] : null
    if (!kind || typeof requestId !== 'string') return
    const record = await registry.target(terminalId)
    if (!record) return
    const write = keyWrite(record, kind, { type: 'CANCELLED', requestId })
    if (!Object.keys(write).length) return
    await registry.update(terminalId, write, stored => stored[kind.request] === requestId)
      .catch(error => { if (error?.code !== 'TERMINAL_NOT_FOUND') throw error })
  }

  // S4 (Mika #855): one-time Mac login password -> Aiterm authorize-key. Pending requests and outcomes live in memory only:
  // after a restart Mika's login handles are revoked, so the app simply asks again.
  // Its state is login.machine.json, one runner per terminal; `logins` holds the data of the open request. A removal does not
  // stop it: a password that arrives afterwards is still taken and its handle dropped.
  const logins = new Map() // terminalId -> {requestId, generation}
  const loginRunners = new Map() // terminalId -> runner
  const authorizations = new Map() // terminalId -> {requestId, outcome, observedAt}
  const authorizeKey = (terminalId, locale) => serial(terminalId, async () => {
    if (typeof credentials?.requestTerminalKey !== 'function') throw keyError('CREDENTIAL_UNAVAILABLE', 503, 'The secret input is not available now; try again later')
    const record = await registry.target(terminalId)
    if (!record) throw keyError('TERMINAL_NOT_FOUND', 404, 'Terminal not found; list_terminals shows the registered terminalIds')
    // No password is asked before the host is trusted (secret exposure to the wrong target); exit: 「このMacを確かめる」 / 「このPCを確かめる」.
    if (!record.hostTrust) throw Object.assign(keyError('HOST_TRUST_MISSING', 409, 'Confirm this terminal first, then authorize the key'), { action: message('core.confirmFirst', { os: OS_LABEL[record.os] ?? message('os.unknown') }) })
    if (!record.sshKeyRef) throw Object.assign(keyError('SSH_KEY_UNSET', 409, 'Set the SSH key first, then authorize it'), { action: message('core.sshFirst') })
    const generation = connection.generation(terminalId)
    const { secretRequest } = await credentials.requestTerminalKey({ terminalId, purpose: 'terminal.login', label: message('secret.loginLabel', { id: terminalId, os: OS_LABEL[record.os] ?? message('os.unknown') }, locale), os: record.os })
    logins.set(terminalId, { requestId: secretRequest.id, generation })
    loginRunner(terminalId).send({ type: 'REQUESTED' })
    return { secretRequest }
  })
  function loginRunner(terminalId) {
    let runner = loginRunners.get(terminalId)
    if (runner) return runner
    const drop = ({ handle }) => { void Promise.resolve().then(() => credentials?.unbind?.(handle, { terminalId, purpose: 'terminal.login' })).catch(() => {}) }
    runner = createRunner(loginMachine, {
      guards: {
        sameRequest: event => logins.get(terminalId)?.requestId === event.requestId,
        currentRun: event => logins.get(terminalId) === event.pending
      },
      actions: {
        drop,
        forget: () => { logins.delete(terminalId) },
        authorize: ({ handle }) => {
          const pending = logins.get(terminalId)
          const work = connection.authorize({ terminalId, generation: pending.generation, handle })
            .then(outcome => runner.send({ type: 'DONE', pending, handle, outcome }))
          inflight.add(work)
          work.finally(() => inflight.delete(work))
        },
        // Mika revokes the handle on consume; an unconsumed one (stale target) is dropped explicitly.
        dropUnconsumed: event => { if (event.outcome === 'TERMINAL_CHANGED') drop(event) },
        // A newer request (new POST) owns the screen instead: the outcome of a replaced one is not shown.
        storeOutcome: ({ pending, outcome }) => {
          authorizations.set(terminalId, { requestId: pending.requestId, outcome, observedAt: new Date().toISOString() })
          logins.delete(terminalId)
        }
      }
    })
    loginRunners.set(terminalId, runner)
    return runner
  }

  function applyLogin({ terminalId, handle, requestId, available } = {}) {
    if (closing || typeof handle !== 'string' || available !== true) return
    loginRunner(terminalId).send({ type: 'PASSWORD', handle, requestId })
  }

  // Restart: an arrived key or a cancel missed while down is recovered from Mika's current handle and card status.
  async function reconcileKeys() {
    if (typeof credentials?.current !== 'function') return
    for (const item of await registry.list().catch(() => [])) {
      const record = await registry.target(item.terminalId)
      for (const kind of Object.values(KINDS)) {
        const requestId = record?.[kind.request]
        if (!requestId) continue
        // Also the wait for the usage services, so current() is not asked during a slow start. close() ends it.
        let status
        if (credentials.requestStatus) {
          status = await Promise.race([credentials.requestStatus(requestId), closed])
          if (closing) return
        }
        const current = await Promise.resolve(credentials.current({ terminalId: record.terminalId, purpose: kind.purpose })).catch(() => null)
        if (current?.handle) await applyKey({ terminalId: record.terminalId, purpose: kind.purpose, handle: current.handle, requestId: current.requestId })
        // cancelKeyNow reads the record again, so a key applied just above is left alone.
        if (status === 'cancelled') await serial(record.terminalId, () => cancelKeyNow({ terminalId: record.terminalId, purpose: kind.purpose, requestId }))
      }
    }
  }

  const removeKey = (terminalId, kindName) => serial(terminalId, () => removeKeyNow(terminalId, kindName))
  async function removeKeyNow(terminalId, kindName) {
    const { kind, record } = await keyTarget(terminalId, kindName)
    // Mika: null = explicit scope cancel (pending cards and any raced binding), so a first pending request is cancelled too.
    await credentials.unbind(record[kind.ref] ?? null, { terminalId, purpose: kind.purpose })
    return registry.update(terminalId, keyWrite(record, kind, { type: 'REMOVED' }))
  }

  async function check(terminalId) {
    await serial(terminalId, () => adoptFirstTrust(terminalId)).catch(() => {})
    const observation = await connection.check(terminalId)
    publish({ terminalId, reachable: observation.reachable, observedAt: observation.observedAt })
    return observation
  }

  // Server's own check (Trony 11/11 settings redesign): once per terminal at start and after each registry change,
  // so lastCheck shows state without a press. A failed one hands over to connection's non-AI observer (Trony 11/13).
  // The self-check is self-check.machine.json, one runner per terminal: a change while it runs asks for one more.
  const selfChecks = new Map() // terminalId -> runner
  function recheck(terminalId) {
    if (closing) return
    let runner = selfChecks.get(terminalId)
    if (!runner) {
      runner = createRunner(selfCheckMachine, { actions: { check: () => {
        // Observation only: no first-use trust and no watch event, so a save keeps its own trust/key flow.
        const work = connection.check(terminalId).catch(() => {}).finally(() => runner.send({ type: 'DONE' }))
        inflight.add(work)
        work.finally(() => inflight.delete(work))
      } } })
      selfChecks.set(terminalId, runner)
    }
    runner.send({ type: 'CHANGED' })
  }

  // In-memory observations ride on the projection so existing surfaces show them.
  const withMemory = item => ({ ...item, lastCheck: connection.lastCheck(item.terminalId), maintenance: connection.maintenance.last(item.terminalId), products: connection.maintenance.products(item),
    keyAuthorizationPending: (loginRunners.get(item.terminalId)?.value ?? 'idle') !== 'idle', keyAuthorization: structuredClone(authorizations.get(item.terminalId) ?? null) })

  const ready = reconcileKeys().catch(() => {})
  ready.then(() => registry.list()).then(items => { for (const item of items) recheck(item.terminalId) }).catch(() => {})
  return {
    // C8 outcome rides on the projection so existing surfaces show it (Centi's acceptance reads it there).
    registry: {
      list: async () => (await registry.list()).map(withMemory),
      get: async id => { const item = await registry.get(id); return item && withMemory(item) },
      put, remove: terminalId => serial(terminalId, () => registry.remove(terminalId))
    },
    reachability: { check },
    // a532b4 stage 3: which input a terminal's launches use. 'remote' (the default, also when unset) = Aiterm's generic remote input when its conditions hold (else `terminal`); 'terminal' = `terminal`.
    // scope 'maintenance' (a532b4 stage 5): the same for the check, C8 and folder commands (maintainInput).
    launchInput: { set: (terminalId, input, scope = 'launch') => serial(terminalId, () => registry.update(terminalId, scope === 'maintenance' ? { maintainInput: input === 'remote' ? 'remote' : null } : { launchInput: input })) },
    keys: { request: requestKey, remove: removeKey, authorize: authorizeKey },
    folder: request => connection.folder(request),
    workspace: request => connection.workspace(request),
    docs: { sync: request => connection.docsSync(request) },
    tools: { mirror: request => connection.toolsMirror(request) },
    project: { writeInstructions: request => connection.writeInstructions(request), writeClaudeHooks: request => connection.writeClaudeHooks(request), writeHarnessHooks: request => connection.writeHarnessHooks(request), writeCodeModeManifest: request => connection.writeCodeModeManifest(request) },
    folders: request => connection.folders(request),
    trust: { attest },
    connection,
    maintenance: connection.maintenance,
    // After persistence: a terminal's effective workspaceRoot (stored or the OS/user default) changed, or the terminal was registered or removed. Reachability watch is unchanged.
    watchWorkspaceRoot(listener) { rootWatchers.add(listener); return () => rootWatchers.delete(listener) },
    watch(listener) { watchers.add(listener); return () => watchers.delete(listener) },
    ready,
    // Joins startup reconciliation and in-flight key work before the caller closes the credential provider.
    async close() {
      closing = true
      stopWaiting()
      unwatchCancelled?.()
      for (const runner of selfChecks.values()) runner.stop()
      unwatchCredentials?.()
      await ready
      while (inflight.size) await Promise.allSettled([...inflight])
      for (const runner of loginRunners.values()) runner.stop()
      await connection.dispose()
    }
  }
}
