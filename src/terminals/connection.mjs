import { createRunner } from '../diagrams/runner.mjs'
import observerMachine from './observer.machine.json' with { type: 'json' }
import { createProductUpkeep } from './products.mjs'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import nodePath from 'node:path'
import { message } from './messages.mjs'
import { OS_LABEL, childPath, isEntryName, isTerminalPath, parentPath, workspaceRootOf } from './paths.mjs'
import { parseExport } from './trust-copy.mjs'
import { LIMITS, exportLocal, importLocal, remoteCommand } from './docs-sync.mjs'
import { trustWrite } from './host-trust.mjs'
import { HARNESS_TABLE } from '../members/harness-table.mjs'

export const CONNECTION_CODES = ['TERMINAL_UNAVAILABLE', 'CREDENTIAL_UNAVAILABLE', 'TARGET_MISMATCH', 'TERMINAL_TARGET_CHANGED']
const MESSAGES = {
  TERMINAL_UNAVAILABLE: 'Terminal is not reachable now',
  CREDENTIAL_UNAVAILABLE: 'Terminal credential is not available now',
  TARGET_MISMATCH: 'Terminal target does not match its registration'
}
// Elegg's RemoteTerminalError codes (aiterm-mcp remote-terminal.md) -> execution's three codes.
const NATIVE_CODES = {
  HOST_TRUST_MISSING: 'TARGET_MISMATCH', HOST_TRUST_STALE: 'TARGET_MISMATCH', HOST_KEY_MISMATCH: 'TARGET_MISMATCH', HOST_KEY_FINGERPRINT_MISMATCH: 'TARGET_MISMATCH',
  // Elegg 0.70.7/0.70.8: Aiterm probed a platform other than the registered os; exit = the Owner corrects os (registry change).
  TERMINAL_OS_MISMATCH: 'TARGET_MISMATCH',
  CREDENTIAL_UNUSABLE: 'CREDENTIAL_UNAVAILABLE', CREDENTIAL_REVISION_STALE: 'CREDENTIAL_UNAVAILABLE', AUTH_FAILED: 'CREDENTIAL_UNAVAILABLE',
  // aiterm-mcp 0.67.0: a handle key not yet loaded by Mika's credential-load handoff; her availability event is the exit.
  CREDENTIAL_NOT_LOADED: 'CREDENTIAL_UNAVAILABLE', CREDENTIAL_REQUIRED: 'CREDENTIAL_UNAVAILABLE',
  UNREACHABLE: 'TERMINAL_UNAVAILABLE', CONNECTION_REFUSED: 'TERMINAL_UNAVAILABLE', REMOTE_AITERM_UNAVAILABLE: 'TERMINAL_UNAVAILABLE', REMOTE_AITERM_TOO_OLD: 'TERMINAL_UNAVAILABLE', CONNECTION_LOST: 'TERMINAL_UNAVAILABLE'
}

// Evidence, not diagnosis (Elegg): the action names the likely fix without asserting the cause.
// Shown to the Owner as is (Japanese, user rule); AIs read the same text through MCP.
// The text names the terminal's OS and that OS's own step (README "Windows and Linux terminals").
const label = os => OS_LABEL[os] ?? message('os.unknown')
const REMOTE_LOGIN = { macos: 'remoteLogin.macos', windows: 'remoteLogin.windows', linux: 'remoteLogin.linux' }
const ACTIONS = {
  CONNECTION_REFUSED: os => message('conn.refused', { step: message(REMOTE_LOGIN[os] ?? 'remoteLogin.other') }),
  AUTH_FAILED: os => message('conn.authFailed', { os: label(os) }),
  UNREACHABLE: os => message('conn.unreachable', { os: label(os) })
}
// Opaque: the registry revision and effective root this answer was made for.
// The connection generation counts every registry change including removal, and the target fields tell hosts apart: a terminal removed and registered again under the same ID
// (revision restarts at 1) never accepts the old pin.
const workspacePin = (record, generation) => createHash('sha256').update(JSON.stringify([record.terminalId, record.revision, workspaceRootOf(record), generation, record.host, record.user, record.port, record.os])).digest('hex').slice(0, 16)
const BOT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const CLONE_ID = /^[0-9a-f]{12}$/
const validCloneId = cloneId => cloneId === undefined || (typeof cloneId === 'string' && CLONE_ID.test(cloneId))
const FOLDER_ACTIONS = {
  FOLDER_MISSING: os => message('folder.missing', { os: label(os) }),
  FOLDER_NOT_DIRECTORY: () => message('folder.notDirectory'),
  FOLDER_NOT_WRITABLE: os => message('folder.notWritable', { os: label(os) }),
  FOLDER_INSIDE_GIT_REPO: os => message('folder.insideGit', { os: label(os) }),
  FOLDER_NOT_PERMITTED: os => os === 'macos' ? message('folder.deniedMac') : message('folder.denied', { os: label(os) })
}
// The Mac and Windows apps attest (S2) only an untrusted terminal, so a changed key gets the fingerprint step on every OS (Rapi #1019).
const APP_ATTESTS = new Set(['macos', 'windows'])
const trustAction = (target, reason) => message(APP_ATTESTS.has(target.os) && reason === 'HOST_TRUST_MISSING' ? 'trust.attest' : 'trust.web', { host: target.host, os: label(target.os) })
// resolveBinding's own reasons: the Owner sets the key, a registry change.
const REGISTRY_REASONS = new Set(['SSH_KEY_UNSET', 'BINDING_UNSET'])
// A folder command that failed in transport (README "Folder command failures"): not a statement about the folder.
const TRANSPORT_CODES = new Set(['REMOTE_CALL_TIMEOUT', 'AITERM_FAILED', 'CONNECTION_FAILED', 'CONNECTION_LOST', 'CONNECTION_REFUSED', 'UNREACHABLE'])
const PROVISION_CODES = new Set(['REMOTE_AITERM_UNAVAILABLE', 'REMOTE_AITERM_TOO_OLD'])
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/
const REMOTE_ROUTE_MINIMUM = '0.70.113'
const version = value => /^(\d+)\.(\d+)\.(\d+)/.exec(value ?? '')?.slice(1).map(Number) ?? null
function atLeast(value, minimum) {
  const a = version(value), b = version(minimum)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return true
}
// The container's Aiterm version seen by the open that made an `aiterm` evidence object; not part of the evidence itself.
const containerVersions = new WeakMap()
const parseVersion = value => /^(\d+)\.(\d+)\.(\d+)/.exec(value ?? '')?.slice(1).map(Number)
// Unreadable on either side is not older: an unknown version never starts an install.
const isOlder = (remote, local) => {
  const a = parseVersion(remote), b = parseVersion(local)
  const i = a && b ? a.findIndex((part, k) => part !== b[k]) : -1
  return i >= 0 && a[i] < b[i]
}

// Harness facts come from members' table (harness-table.md).
const ROWS = Object.values(HARNESS_TABLE)
const launchNames = test => ROWS.filter(row => row.aiterm.launch && test(row)).map(row => row.aiterm.launch)
// C8 harnesses (Owner via Root 2026-11-10). codex-cli and grok-cli have no Aiterm launch auth preflight (Kiro, 0.70.9).
const CLI_NAMES = Object.fromEntries(ROWS.filter(row => row.maintenance && row.cliName).map(row => [row.aiterm.launch, row.cliName]))
const NO_LAUNCH_AUTH_CHECK = new Set(launchNames(row => row.authCheckAfterMaintenance))
// Seats with no maintenance (Antigravity, OpenCode) ride the pinned remote input like the C8 harnesses, but run no CLI command on the terminal (no agy or opencode at all):
// the open itself gives the Aiterm version and trust the route needs. loggedIn stays null, so nothing is vetoed.
const ACP_MACHINES = new Set(launchNames(row => !row.maintenance))
const PRIVATE_HOME = new Set(ROWS.filter(row => row.privateHomeOnTerminal).flatMap(row => Object.values(row.aiterm)))
// The Bot-folder hook file of each harness that has one, as path segments.
const hookParts = harness => HARNESS_TABLE[harness].hooks.project.split('/')
const PLUGIN_FILES = ['package.json', 'server.js']
// Same shape as Aiterm's own launch refusal, so execution queues it like the other three harnesses' preflight (no execution change).
function loginRequired(harness, os) {
  const action = message('login.required', { os: label(os), cli: CLI_NAMES[harness] })
  const launchRefusal = { schema: 'aiterm.agent-launch-error.v1', harness, code: 'AGENT_AUTH_REQUIRED', phase: 'input', effect: 'not_started', session_created: false, action }
  return Object.assign(new Error(action), { code: 'AGENT_AUTH_REQUIRED', effect: 'not_started', harness, action, launchRefusal })
}

function failure(code, action, reason) {
  return Object.assign(new Error(MESSAGES[code]), { code, effect: 'not_started', ...(reason ? { reason } : {}), ...(action ? { action } : {}) })
}

// Never echo native/secret-side text: keep only classified codes and Elegg's plain action.
function classify(error, target) {
  const reason = NATIVE_CODES[error?.code] ? error.code : undefined
  const code = CONNECTION_CODES.includes(error?.code) ? error.code : NATIVE_CODES[error?.code] ?? 'TERMINAL_UNAVAILABLE'
  const action = code !== 'TARGET_MISMATCH' ? ACTIONS[reason]?.(target.os)
    : reason === 'TERMINAL_OS_MISMATCH' ? message('os.mismatch', { host: target.host, os: label(target.os) }) : trustAction(target, reason)
  return failure(code, action, reason)
}

// The observer's timers never keep the process alive.
const PROBE_CLOCK = { now: Date.now, setTimer: (run, ms) => { const timer = setTimeout(run, ms); timer.unref?.(); return timer }, clearTimer: handle => clearTimeout(handle) }

// Trony ruling (2026-11-09 16:1x JST): ONE launch path. Execution passes the returned `terminal` + `cwd` to Aiterm's own
// agent_launch; send/wait/transcript go through Aiterm like a local seat. terminals opens a remote process only for
// reachability (open -> close) and C8 upkeep (version/update/install, login for codex/grok), never for a seat.
export function createTerminalConnection({ registry, secrets, native, keyReader = null, memberTerminal = null, botsRoot = '/srv/bellteam/bots', sharedRoot = '/srv/bellteam/shared', report = null, now = () => new Date(), probeClock = PROBE_CLOCK, productsFile = null } = {}) {
  if (!registry?.target || typeof secrets?.withResolved !== 'function' || typeof native?.connect !== 'function') throw new TypeError('Invalid terminal connection configuration')
  const observers = new Map() // terminalId -> observer runner
  const codexHomeFallbacks = new Map() // terminalId -> reason of the codex-home fallback last reported
  const maintenance = new Map()
  const upkeep = new Map() // terminalId\0harness -> {generation, run}: in-flight C8 run shared by concurrent launches
  const listeners = new Set()
  const generations = new Map() // terminalId -> registry-change count; a target read across a change is stale
  const operations = new Set() // in-flight target/check runs, awaited by dispose
  const trustCopies = new Map() // terminalId -> in-flight export, shared so two launches never export one terminal twice
  const provisions = new Map() // terminalId -> in-flight provision, shared so two launches never install on one terminal at once
  const lastChecks = new Map() // terminalId -> last current-revision check {reachable, reason, action?, checkedAt}; in memory
  let disposed = false

  // Newest observation wins: a slow check that started earlier never hides a later open (launch, folder, check).
  function note(terminalId, entry) {
    const last = lastChecks.get(terminalId)
    if (!last || last.checkedAt <= entry.checkedAt) lastChecks.set(terminalId, entry)
  }

  function emitAvailable(terminalId) {
    for (const listener of listeners) { try { listener({ terminalId }) } catch {} }
  }

  // The unreachable-terminal observer is observer.machine.json, one runner per terminal. Each probe takes a token, so the
  // late answer of an abandoned probe never moves a newer one.
  function observer(terminalId) {
    let runner = observers.get(terminalId)
    if (runner) return runner
    let token = 0
    runner = createRunner(observerMachine, {
      clock: probeClock,
      guards: {
        reachable: event => event.token === token && event.reachable === true,
        gone: event => event.token === token && event.reason === 'TERMINAL_NOT_FOUND',
        current: event => event.token === token
      },
      actions: {
        probe: () => { const own = ++token; void check(terminalId).then(({ reachable, reason }) => runner.send({ type: 'RESULT', token: own, reachable, reason })) },
        emitAvailable: () => emitAvailable(terminalId),
        checkNow: () => { void check(terminalId) }
      }
    })
    observers.set(terminalId, runner)
    return runner
  }

  function want(terminalId) {
    if (!disposed) observer(terminalId).send({ type: 'WANT' })
  }

  // Aiterm's held known_hosts changed (Owner-confirmed trust-confirm); bind its new revision so the registry change re-targets.
  async function rebindTrust(target, ref) {
    if (typeof native.trust !== 'function' || typeof registry.update !== 'function' || !ref) return
    try {
      const trust = await native.trust(ref)
      if (trust?.revision && trust.revision !== target.hostTrust.revision) await registry.update(target.terminalId, trustWrite(target, { type: 'REBOUND', hostTrust: { provider: trust.provider, revision: trust.revision } }), stored => stored.revision === target.revision)
    } catch {}
  }

  // keySource 'terminal-native' (default): Mika's callback gives Aiterm's binding ref + native key revision (public metadata).
  // keySource 'secret': the key stays a Mika handle; Aiterm's UID1000 server resolves it, terminals never sees the value.
  async function resolveBinding(target, memberId) {
    if (!target.sshKeyRef) throw failure('CREDENTIAL_UNAVAILABLE', message('key.sshUnset', { id: target.terminalId }), 'SSH_KEY_UNSET')
    if (!target.hostTrust) throw failure('TARGET_MISMATCH', trustAction(target, 'HOST_TRUST_MISSING'), 'HOST_TRUST_MISSING')
    const context = purpose => ({ terminalId: target.terminalId, memberId, purpose })
    let binding
    if (target.keySource === 'secret') {
      if (!target.bindingRef) throw failure('CREDENTIAL_UNAVAILABLE', message('key.sshReset', { id: target.terminalId }), 'BINDING_UNSET')
      const credential = await handleOf(target.sshKeyRef, context('terminal.ssh'))
      if (!credential?.available) throw failure('CREDENTIAL_UNAVAILABLE')
      binding = { ref: target.bindingRef, credential: { handle: credential.handle, revision: credential.revision } }
    } else {
      try {
        binding = await secrets.withResolved(target.sshKeyRef, context('terminal.ssh'),
          value => (typeof value === 'string' ? null : { ref: value?.nativeKeyRef, credentialRevision: value?.revision }))
      } catch { throw failure('CREDENTIAL_UNAVAILABLE') }
      if (typeof binding?.ref !== 'string' || !binding.ref) throw failure('CREDENTIAL_UNAVAILABLE')
    }
    // Optional sudo never gates an ordinary launch: an unavailable sudo key is simply not offered.
    const sudo = target.sudoKeyRef ? await handleOf(target.sudoKeyRef, context('terminal.sudo')) : null
    if (sudo?.available) binding.sudoCredential = { handle: sudo.handle, revision: sudo.revision }
    return binding
  }

  // keyReader (terminals README "Key reader"): an owned secret terminal's key sits in the 認証仲介 module's ssh agent, never in this parent or Aiterm;
  // availability and the agent socket are the reader's answers (no Mika source), the revision only a label.
  const mediated = target => target.keySource === 'secret' && keyReader?.owns?.(target.terminalId) === true
  // A reader with agentSocket serves the module's agent; one without it still loads the key through load() (the loader of 2026-11-27).
  const moduleAgent = target => mediated(target) && typeof keyReader.agentSocket === 'function'

  async function handleOf(handle, context) {
    if (context.purpose === 'terminal.ssh' && keyReader?.owns?.(context.terminalId) === true) {
      try { const state = await keyReader.available(context.terminalId); return { handle, revision: state?.revision, available: state?.available === true } } catch { return null }
    }
    try { return await secrets.credential(handle, context) } catch { return null }
  }

  // A handle key must be in Aiterm before its own open (aiterm-mcp 0.67.0 credential-load); execution loads it the same way
  // before a launch. The value exists only inside Mika's callback and goes to Aiterm's stdin.
  async function loadKey(target, binding, current, extra) {
    if (!binding.credential || moduleAgent(target)) return // the module's agent already holds the key: nothing to load
    if (mediated(target)) {
      try { await keyReader.load({ terminalId: target.terminalId, memberId: null, ref: binding.ref, ...binding.credential }) } catch { throw Object.assign(new Error('x'), { code: 'CREDENTIAL_NOT_LOADED' }) }
      if (!current()) throw failure('TERMINAL_UNAVAILABLE')
      if (extra) extra.agent = { outcome: 'loaded' } // the loader's one run also loaded the per-terminal agent
      return
    }
    // expectedRevision (Mika, as Molly #813 uses it): bytes of a newer revision are never labelled with the target's revision.
    await secrets.withResolved(target.sshKeyRef, { terminalId: target.terminalId, memberId: null, purpose: 'terminal.ssh', expectedRevision: binding.credential.revision },
      async key => {
        if (!current()) throw failure('TERMINAL_UNAVAILABLE') // resolution may have spanned a revision or dispose
        await native.loadCredential({ ref: binding.ref, terminalId: target.terminalId, ...binding.credential, purpose: 'ssh-key', key })
        // a532b4 stage 2: the same bytes to the per-terminal agent, best effort (Aiterm's store stays the live path; the next load retries).
        if (typeof native.loadAgent !== 'function') return
        try { await native.loadAgent({ terminalId: target.terminalId, key }); if (extra) extra.agent = { outcome: 'loaded' } }
        catch (error) { if (extra) extra.agent = { outcome: 'failed', ...(typeof error?.code === 'string' && CODE.test(error.code) ? { reason: error.code } : {}) } }
      })
      .catch(error => { throw error?.code === 'TERMINAL_UNAVAILABLE' ? error : Object.assign(new Error('x'), { code: 'CREDENTIAL_NOT_LOADED' }) })
    if (!current()) throw failure('TERMINAL_UNAVAILABLE')
  }

  function provisionOnce(terminalId, ref, remote = null) {
    let run = provisions.get(terminalId)
    if (!run) {
      run = Promise.resolve().then(() => native.provision(remote ? { ref, remote } : { ref })).finally(() => provisions.delete(terminalId))
      provisions.set(terminalId, run)
    }
    return run
  }

  // a532b4 stage 2: copy Aiterm's public host trust once per terminal and registry generation, in the background of the open that saw a
  // revision the copy does not have. Never vetoes a launch; a failure leaves Aiterm's store live and the next open retries.
  function copyTrustOnce(target, ref, trust) {
    const revision = target.hostTrust?.revision
    if (typeof native.exportBinding !== 'function' || typeof registry.setTrustCopy !== 'function' || !revision) return
    if (target.trustCopy?.ref === ref && target.trustCopy.revision === revision) return void Object.assign(trust, { revision, outcome: 'current' })
    let run = trustCopies.get(target.terminalId)
    if (!run) {
      run = Promise.resolve().then(async () => {
        const copy = parseExport(await native.exportBinding({ ref }), ref, now().toISOString())
        // Aiterm's trust moved between the open and the export: nothing is stored, the next open reads the new revision.
        if (copy.revision !== revision) throw Object.assign(new Error('TRUST_REVISION_CHANGED'), { code: 'TRUST_REVISION_CHANGED' })
        if (!(await registry.setTrustCopy(target.terminalId, copy, target.revision))) throw failure('TERMINAL_UNAVAILABLE')
      }).finally(() => trustCopies.delete(target.terminalId))
      trustCopies.set(target.terminalId, run)
    }
    Object.assign(trust, { revision, outcome: 'copying' })
    run.then(() => Object.assign(trust, { outcome: 'copied' }),
      error => Object.assign(trust, { outcome: 'failed', ...(typeof error?.code === 'string' && CODE.test(error.code) ? { reason: error.code } : {}) }))
    return run // awaited by harness auth and by a launch that has no current copy yet
  }

  // The conditions that do not depend on a launch: the copy, the key in the agent, the known_hosts file. {fields} or {reason}.
  async function assembleRemote(record, binding) {
    if (typeof native.trustFile !== 'function' || typeof native.agentHeld !== 'function' || typeof native.agentSocket !== 'function') return { reason: 'UNSUPPORTED' }
    const copy = record.trustCopy
    if (!copy || copy.ref !== binding.ref || copy.revision !== record.hostTrust?.revision) return { reason: 'TRUST_COPY_MISSING' }
    if (!binding.credential) return { reason: 'KEY_NOT_IN_AGENT' } // a native key file stays in Aiterm; only a handle key reaches the agent
    let file, socket = null
    if (moduleAgent(record)) { // read per call
      try { socket = await keyReader.available(record.terminalId).then(state => state?.available === true ? keyReader.agentSocket(record.terminalId) : null) } catch {}
      if (typeof socket !== 'string' || !socket) return { reason: 'AGENT_EMPTY' }
    }
    try {
      if (!socket && !(await native.agentHeld({ terminalId: record.terminalId }))) return { reason: 'AGENT_EMPTY' }
      file = await native.trustFile({ terminalId: record.terminalId, revision: copy.revision, lines: copy.lines })
    } catch { return { reason: 'TRUST_FILE_FAILED' } }
    return { fields: {
      remote: { host: record.host, user: record.user, port: record.port,
        ssh: { known_hosts_file: file, ...(copy.alias ? { host_key_alias: copy.alias } : {}), identity_agent: socket ?? native.agentSocket({ terminalId: record.terminalId }), strict_host_key: true } },
      // A forward id that is a binding's ref makes Aiterm's keeper use that binding's (empty) agent and ignore `remote`: the module agent needs its own id.
      forward: { id: socket ? `module-${record.terminalId}` : binding.ref, to: { host: '127.0.0.1' } }
    }, revision: `${record.revision}:${copy.revision}` }
  }

  // a532b4 stage 3: the generic remote input of Aiterm (remote.ssh + a forward id) beside `terminal`, unless the terminal was switched back
  // (launchInput 'terminal'); any unmet condition leaves `terminal` alone (the fallback) and says which in the evidence. Returns the extra target fields.
  async function remoteInput(record, binding, aiterm, evidence) {
    if (record.launchInput === 'terminal') return {}
    const stay = reason => { if (evidence) evidence.input = { outcome: 'terminal', reason }; return {} }
    // Execution's route over the remote input (transcript read over the pinned ssh, the wait, the launch) needs 0.70.113 on the terminal's
    // Aiterm and the container's, for every OS (Kiro's #2429, remote-route.md; Epinel). The surface itself began in 0.70.101.
    const minimum = REMOTE_ROUTE_MINIMUM
    if (!atLeast(aiterm?.before, minimum) || !atLeast(containerVersions.get(aiterm), minimum)) return stay(typeof native.trustFile === 'function' ? 'AITERM_TOO_OLD' : 'UNSUPPORTED')
    // A new terminal has no trust copy at its first launch: that launch waits for it (C8's copy is joined), or it would start on `terminal`.
    const latest = async () => await registry.target(record.terminalId).catch(() => null) ?? record
    try { await copyTrustOnce(await latest(), binding.ref, {}) } catch { return stay('TRUST_COPY_MISSING') }
    const built = await assembleRemote(await latest(), binding)
    if (!built.fields) return stay(built.reason)
    if (evidence) evidence.input = { outcome: 'remote' }
    return built.fields
  }

  // a532b4 stage 5: the pinned-ssh input of the check, C8 and folder commands for a terminal whose maintainInput is 'remote': Aiterm's one-shot
  // CLIs (`aiterm-remote probe|command`, R31) instead of the binding and `serve`. Decided before the connection only (no double attempt on an
  // unreachable terminal): when a condition does not hold the binding path opens as before and the evidence says why. Returns `remote` or null.
  async function maintainRemote(target, binding, extra) {
    if (target.maintainInput !== 'remote' || typeof native.connectRemote !== 'function' || typeof native.containerAitermVersion !== 'function') return null
    const stay = reason => { if (extra) extra.maintain = { outcome: 'binding', reason }; return null }
    if (!atLeast(await native.containerAitermVersion().catch(() => null), REMOTE_ROUTE_MINIMUM)) return stay('AITERM_TOO_OLD')
    const built = await assembleRemote(target, binding)
    if (!built.fields) return stay(built.reason)
    if (extra) extra.maintain = { outcome: 'remote' }
    return built.fields.remote
  }

  // A reload is `ssh-add -D` then `ssh-add`: callers that find the agent empty at the same time share one, so none wipes a sibling's key.
  const reloads = new Map()
  const reloadKey = (record, binding, current) => {
    let run = reloads.get(record.terminalId)
    if (!run) { run = loadKey(record, binding, current).finally(() => reloads.delete(record.terminalId)); reloads.set(record.terminalId, run) }
    return run
  }

  // a532b4 stage 3 (Tronie ruling B, 2026-11-23): execution carries `remote` on every later call of a switched seat through one route table, filled
  // at launch and rebuilt from here after a body restart. By terminal id, any time: no launch, no C8, no member. The agent dies with the
  // container, so an empty agent gets the key again first (the same Mika callback as a launch). The Aiterm version gate is not repeated: an
  // existing seat passed it at launch. `revision` changes when the registry or the host trust does (the known_hosts file name carries it).
  // `direct` (terminals' own one-shot pinned-ssh operations and harness sign-in; there is no other route): no launch switch, the missing trust copy
  // is made now, and the binding ref comes back.
  async function remoteForNow(terminalId, { direct = false } = {}) {
    const generation = generations.get(terminalId) ?? 0
    const current = () => !disposed && (generations.get(terminalId) ?? 0) === generation
    let record = await registry.target(terminalId).catch(() => null)
    if (!current()) return { reason: 'TERMINAL_UNAVAILABLE' }
    if (!record) return { reason: 'TERMINAL_NOT_FOUND' }
    if (!direct && record.launchInput === 'terminal') return { reason: 'NOT_SWITCHED' }
    let binding
    try { binding = await resolveBinding(record, null) } catch (error) { return { reason: typeof error?.code === 'string' && CODE.test(error.code) ? error.code : 'TERMINAL_UNAVAILABLE' } }
    if (!current()) return { reason: 'TERMINAL_UNAVAILABLE' }
    if (direct) {
      try { await copyTrustOnce(record, binding.ref, {}) } catch (error) {
        // Aiterm trusts a newer revision than the registry holds: bind it, so the next call copies it.
        if (error?.code === 'TRUST_REVISION_CHANGED') await rebindTrust(record, binding.ref)
        return { reason: 'TRUST_COPY_MISSING' }
      }
      record = await registry.target(terminalId).catch(() => null)
      if (!record || !current()) return { reason: 'TERMINAL_UNAVAILABLE' }
    }
    let built = await assembleRemote(record, binding)
    if (built.reason === 'AGENT_EMPTY') {
      try { await reloadKey(record, binding, current) } catch { return { reason: 'AGENT_EMPTY' } }
      built = await assembleRemote(record, binding)
    }
    return built.fields ? { ...built.fields, revision: built.revision, ...(direct ? { ref: binding.ref } : {}) } : { reason: built.reason }
  }

  // One transient remote process; closed before returning. Classified like a launch would be.
  // `current` is re-checked after every await; a process connected across a registry change or dispose is closed unused.
  // `aiterm` (C8 only): an older terminal Aiterm that opened can launch the seat, so it is brought to the container's version in the
  // background (never awaited: a stalled download must not hold a launch) and this object receives {before, after, outcome, reason?}.
  async function withProcess(target, binding, run, current, aiterm, extra) {
    if (!current()) throw failure('TERMINAL_UNAVAILABLE')
    let session
    try {
      await loadKey(target, binding, current, extra)
      let remote = null
      const open = async () => {
        remote = await maintainRemote(target, binding, extra)
        return remote ? native.connectRemote({ remote }) : native.connect({
          target: { host: target.host, user: target.user, port: target.port, os: target.os },
          hostTrust: target.hostTrust,
          binding
        })
      }
      try { session = await open() } catch (error) {
        // The Mac lacks Aiterm's remote side (or it is too old): provision once over the same trusted, keyed SSH, reopen once.
        if (!PROVISION_CODES.has(error?.code) || typeof native.provision !== 'function') throw error
        if (!current()) throw failure('TERMINAL_UNAVAILABLE')
        try { await provisionOnce(target.terminalId, binding.ref, remote) } catch { throw error }
        if (!current()) throw failure('TERMINAL_UNAVAILABLE')
        session = await open()
      }
      if (aiterm) {
        const before = session.remoteVersion ?? null, local = session.localVersion
        const outcome = !parseVersion(before) || !parseVersion(local) ? 'unknown' : !isOlder(before, local) ? 'current' : typeof native.provision === 'function' ? 'updating' : 'failed'
        Object.assign(aiterm, { before, after: before, outcome })
        containerVersions.set(aiterm, local)
        // A run already going on this terminal is joined, never doubled. The run completes this launch's evidence when it ends.
        if (outcome === 'updating') provisionOnce(target.terminalId, binding.ref, remote).then(
          result => { const after = typeof result?.version === 'string' ? result.version : null; Object.assign(aiterm, { after, outcome: isOlder(after, local) ? 'failed' : 'updated' }) },
          error => { Object.assign(aiterm, { outcome: 'failed', ...(typeof error?.code === 'string' && CODE.test(error.code) ? { reason: error.code } : {}) }) })
      }
      if (aiterm && extra) copyTrustOnce(target, binding.ref, extra.trust ??= {})
      // Any open of the current record is a check: a terminal in use never shows an older failure (Trony 11/13).
      if (current()) note(target.terminalId, { reachable: true, reason: null, checkedAt: now().toISOString() })
    } catch (error) {
      if (error?.code === 'HOST_TRUST_STALE') await rebindTrust(target, binding.ref)
      throw classify(error, target)
    }
    try {
      if (!current()) throw failure('TERMINAL_UNAVAILABLE')
      return await run(session)
    } finally { await session.close().catch(() => {}) }
  }

  // C8: before a fresh launch of any of the five harnesses. A failed update never vetoes the launch; an unreachable terminal
  // is reported as such. claude-code keeps Aiterm's claude_* aliases (any terminal Aiterm); the others need cli_* (>= 0.70.9).
  async function maintain(target, binding, current, harness) {
    const record = { terminalId: target.terminalId, harness, observedAt: now().toISOString(), before: null, after: null, outcome: 'failed', loggedIn: null }
    const aiterm = {}, extra = {}
    try {
      await withProcess(target, binding, async session => {
        // Each command starts only while current; a stale run stops before its next command (outcome unrecorded).
        const command = name => {
          if (!current()) throw failure('TERMINAL_UNAVAILABLE')
          return harness === 'claude-code' ? session.command(`claude_${name}`) : session.command(`cli_${name}`, { harness })
        }
        if (ACP_MACHINES.has(harness)) return
        try {
          record.before = (await command('version')).version ?? null
          const step = await command(record.before ? 'update' : 'install')
          record.after = (await command('version')).version ?? null
          if (step.exit_code === 0 && record.after) record.outcome = record.after === record.before ? 'current' : 'updated'
        } catch {}
        // Aiterm's launch preflight covers the other three; any error or non-boolean stays null and never vetoes.
        if (NO_LAUNCH_AUTH_CHECK.has(harness)) try { const { logged_in } = await command('auth_status'); if (typeof logged_in === 'boolean') record.loggedIn = logged_in } catch {}
      }, current, aiterm, extra)
    } finally { if (Object.keys(aiterm).length) record.aiterm = aiterm; if (extra.trust && Object.keys(extra.trust).length) record.trust = extra.trust; if (extra.agent) record.agent = extra.agent; if (extra.maintain) record.maintain = extra.maintain; if (current()) maintenance.set(`${target.terminalId}\0${harness}`, record) }
    return record
  }

  const products = createProductUpkeep({ native, registry, remoteFor: terminalId => remoteForNow(terminalId, { direct: true }), file: productsFile, now, stopped: () => disposed })

  function track(run) {
    const operation = Promise.resolve().then(run)
    operations.add(operation)
    operation.then(() => operations.delete(operation), () => operations.delete(operation))
    return operation
  }

  const target = request => track(() => targetNow(request ?? {}))

  // Option A (2026-12-03): usage's use_secret for a Bot with a terminal. Which terminal and folder is members' record of that Bot, never the
  // caller's; the value is the stdin of one pinned ssh (README "Run on the Bot's own terminal"). Errors carry fixed codes only.
  const RUN_MAX_MS = 10 * 60 * 1000
  const runError = code => Object.assign(new Error(code), { code, effect: 'not_started' })
  // A clone folder of that Bot, <projectRoot>/work/.clones/<12hex> in the terminal's form.
  const cloneFolder = (root, cwd) => {
    const sep = root.includes('\\') ? '\\' : '/', head = [root, 'work', '.clones', ''].join(sep)
    return cwd.startsWith(head) && CLONE_ID.test(cwd.slice(head.length))
  }
  // The one guard of both run ports: the terminal and folder must be members' record of that Bot, then the pinned remote. `refuse` sees the record first.
  const onBotTerminal = async ({ botId, terminalId, cwd }, run, refuse, allows) => {
    const own = typeof botId === 'string' && typeof memberTerminal === 'function' ? await Promise.resolve(memberTerminal(botId)).catch(() => null) : null
    if (!own?.terminalId || own.terminalId !== terminalId || (own.projectRoot !== cwd && !allows?.(own.projectRoot, cwd))) throw runError('TERMINAL_NOT_REGISTERED')
    if (disposed || typeof native.runRemote !== 'function') throw runError('TERMINAL_UNAVAILABLE')
    const record = await registry.target(terminalId).catch(() => null)
    if (!record) throw runError('TERMINAL_NOT_REGISTERED')
    refuse?.(record)
    const built = await remoteForNow(terminalId, { direct: true })
    if (!built.remote) throw runError('TERMINAL_UNAVAILABLE')
    return run(built.remote, record)
  }
  const runOnTerminalStdin = request => track(async () => {
    const { botId, terminalId, cwd, command, args = [], stdin, timeoutMs = RUN_MAX_MS } = request ?? {}
    if (typeof command !== 'string' || !command || command.includes('\0') || !Array.isArray(args) || args.length > 256 || !args.every(value => typeof value === 'string' && !value.includes('\0'))
      || typeof cwd !== 'string' || cwd.includes('\0') || typeof stdin !== 'string' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw runError('COMMAND_INVALID')
    return onBotTerminal({ botId, terminalId, cwd },
      remote => native.runRemote({ remote, cwd, command, args, input: stdin, timeoutMs: Math.min(timeoutMs, RUN_MAX_MS) }),
      record => { if (record.os === 'windows') throw runError('TERMINAL_OS_UNSUPPORTED') }, cloneFolder)
  })
  // w1: workspace's file operations (README "runNodeOnTerminal"). The program travels on stdin of `node -`, so no shell reads it on any OS.
  const NODE_PROGRAM_MAX = 24 * 1024 * 1024, NODE_ANSWER_MAX = 24 * 1024 * 1024
  const within = (value, max) => Number.isSafeInteger(value) && value >= 1 && value <= max
  const runNodeOnTerminal = request => track(async () => {
    const { botId, terminalId, cwd, program, timeoutMs = 20_000, maxBuffer = 1024 * 1024 } = request ?? {}
    if (typeof cwd !== 'string' || cwd.includes('\0') || typeof program !== 'string' || !program || Buffer.byteLength(program) > NODE_PROGRAM_MAX
      || !within(timeoutMs, RUN_MAX_MS) || !within(maxBuffer, NODE_ANSWER_MAX)) throw runError('COMMAND_INVALID')
    // One function closed on the last line: a program cut by a lost connection is a syntax error and runs nothing.
    const input = `(function () { process.chdir(${JSON.stringify(cwd)});\n${program}\n})()\n`
    return onBotTerminal({ botId, terminalId, cwd }, (remote, record) =>
      native.runRemote({ remote, os: record.os, cwd: '/', command: 'node', args: ['-'], input, timeoutMs, maxBuffer, connectTimeout: 10 })
        // ssh had started: the program may have run, or still be running. The port never repeats it.
        .catch(error => { throw Object.assign(error, { effect: 'unknown' }) }))
  })
  // Owner-approved harness auth on a registered terminal (2026-12-07): the pinned remote, the OS and the receiver's Aiterm version for usage's
  // agent_auth(remote=...), by terminal id only. remoteForNow's conditions (without the launch switch) plus one aiterm-remote probe
  // (reachable, version >= the route minimum). An absent or older remote Aiterm is updated in the background, as C8 does: an unlaunched
  // terminal has no other update. Fixed reasons only; the key never leaves (the agent holds it).
  async function authTargetNow(terminalId) {
    const generation = generations.get(terminalId) ?? 0
    const current = () => !disposed && (generations.get(terminalId) ?? 0) === generation
    const built = await remoteForNow(terminalId, { direct: true })
    if (!built.remote) return { reason: built.reason }
    const record = await registry.target(terminalId).catch(() => null)
    if (!record || !current()) return { reason: 'TERMINAL_UNAVAILABLE' }
    const update = () => { if (typeof native.provision === 'function') provisionOnce(terminalId, built.ref, built.remote).catch(() => {}) }
    let session
    try { session = await native.connectRemote({ remote: built.remote }) } catch (error) {
      if (PROVISION_CODES.has(error?.code) && current()) update()
      return { reason: error?.code === 'REMOTE_AITERM_TOO_OLD' ? 'AITERM_TOO_OLD' : 'TERMINAL_UNAVAILABLE' }
    }
    const aitermVersion = session?.remoteVersion, local = session?.localVersion
    await Promise.resolve(session?.close?.()).catch(() => {})
    if (!current()) return { reason: 'TERMINAL_UNAVAILABLE' }
    const enough = atLeast(aitermVersion, REMOTE_ROUTE_MINIMUM)
    if (!enough || isOlder(aitermVersion, local)) update()
    if (!enough) return { reason: 'AITERM_TOO_OLD' }
    return { remote: built.remote, os: record.os, accountOwner: record.accountOwner, revision: built.revision, aitermVersion }
  }
  // Overlapping calls (Settings asks five harnesses at once) share one run, so one agent reload never wipes a sibling's key.
  const authRuns = new Map()
  const resolveAuthTarget = ({ terminalId } = {}) => {
    if (disposed || typeof terminalId !== 'string' || typeof native.connectRemote !== 'function') return Promise.resolve({ reason: 'TERMINAL_UNAVAILABLE' })
    let run = authRuns.get(terminalId)
    if (!run) { run = track(() => authTargetNow(terminalId)).finally(() => authRuns.delete(terminalId)); authRuns.set(terminalId, run) }
    return run
  }
  // One run per terminal at a time: overlapping callers share the answer, so two reloads of the agent (delete, then add) never race and
  // a caller never sees AGENT_EMPTY for a moment after a body restart (Epinel, #2426).
  const remoteForRuns = new Map()
  const remoteFor = terminalId => {
    let run = remoteForRuns.get(terminalId)
    if (!run) { run = track(() => remoteForNow(terminalId)).finally(() => remoteForRuns.delete(terminalId)); remoteForRuns.set(terminalId, run) }
    return run
  }
  async function targetNow({ terminalId, memberId, projectRoot, harness, workspaceRevision }) {
    if (disposed) throw failure('TERMINAL_UNAVAILABLE')
    // Generation is captured before the read, so a snapshot read across a registry change is never handed out.
    const generation = generations.get(terminalId) ?? 0
    const current = () => !disposed && (generations.get(terminalId) ?? 0) === generation
    const record = await registry.target(terminalId).catch(() => null)
    if (!current()) throw failure('TERMINAL_UNAVAILABLE')
    if (!record) { if (typeof terminalId === 'string') want(terminalId); throw failure('TERMINAL_UNAVAILABLE') }
    // Optional pin from a workspace receipt (Execution launch): a registry state that no longer applies is refused before any new target is returned.
    if (workspaceRevision !== undefined && workspaceRevision !== workspacePin(record, generation)) throw failure('TERMINAL_TARGET_CHANGED')
    if (!isTerminalPath(record.os, projectRoot) || typeof memberId !== 'string') throw failure('TARGET_MISMATCH', record.os === 'windows'
      ? message('path.windows') : message('path.posix', { os: label(record.os) }))
    // TARGET_MISMATCH exits by registry revision (onRegistryChange), so only availability/credential failures are probed.
    try {
      const binding = await resolveBinding(record, memberId)
      if (!current()) throw failure('TERMINAL_UNAVAILABLE')
      let inputFields = {}, aitermVersion = null
      if (Object.hasOwn(CLI_NAMES, harness) || ACP_MACHINES.has(harness)) {
        // Shared only within one registry generation, so a launch never waits on a run against an older target.
        const key = `${terminalId}\0${harness}`
        let shared = upkeep.get(key)
        if (shared?.generation !== generation) {
          const run = maintain(record, binding, current, harness).finally(() => { if (upkeep.get(key) === shared) upkeep.delete(key) })
          shared = { generation, run }
          upkeep.set(key, shared)
        }
        const result = await shared.run, { loggedIn, aiterm } = result
        if (!current()) throw failure('TERMINAL_UNAVAILABLE')
        if (loggedIn === false) throw loginRequired(harness, record.os)
        // The receiver's version seen by this same open (the selected route); unreadable stays absent, never probed again.
        if (parseVersion(aiterm?.before)) aitermVersion = aiterm.before
        inputFields = await remoteInput(record, binding, aiterm, result)
        if (!current()) throw failure('TERMINAL_UNAVAILABLE')
      }
      if (!current()) throw failure('TERMINAL_UNAVAILABLE')
      let codexHome, codexHomeFallback
      if (PRIVATE_HOME.has(harness) && typeof native.runRemote === 'function') {
        const built = inputFields.remote ? inputFields : await remoteForNow(terminalId, { direct: true })
        const remote = built.remote
        if (!current()) throw failure('TERMINAL_UNAVAILABLE')
        if (remote) {
          const root = workspaceRootOf(record)
          const dir = childPath(record.os, root, 'codex-home')
          // No named protection refuses the seat here (guards.named-protection): a failed preparation launches with the host CODEX_HOME (the project AGENTS.md
          // wins on conflict) and the reason travels on the target as codexHomeFallback. The next target() prepares again, so the fallback leaves by itself.
          try {
            const answer = await native.runRemote({ remote, os: record.os, cwd: root, ...remoteCommand('codex-home', dir), input: '', timeoutMs: 30_000, maxBuffer: 65536 })
            let parsed = null
            try { parsed = JSON.parse(String(answer.stdout).trim().split('\n').at(-1)) } catch {}
            if (answer.exitCode === 0 && parsed?.ok?.codexHome) codexHome = parsed.ok.codexHome
            else codexHomeFallback = answer.exitCode === 127 ? 'DOCS_NODE_UNAVAILABLE' : /^DOCS_[A-Z_]+$/.test(parsed?.error ?? '') ? parsed.error : 'DOCS_IO_FAILED'
          } catch { codexHomeFallback = 'TERMINAL_UNAVAILABLE' }
          if (!current()) throw failure('TERMINAL_UNAVAILABLE')
        } else if (built.reason !== 'UNSUPPORTED') codexHomeFallback = built.reason
        // One diagnostic per fallback episode (until it clears or the reason changes), not one per launch.
        if (!codexHomeFallback) codexHomeFallbacks.delete(terminalId)
        else if (codexHomeFallbacks.get(terminalId) !== codexHomeFallback) { codexHomeFallbacks.set(terminalId, codexHomeFallback); report?.({ code: 'TERMINAL_CODEX_HOME_FALLBACK', terminalId, cause_code: codexHomeFallback }) }
      }
      // Beside C8, after it: both may reload the per-terminal agent. Never awaited.
      products.start(record)
      const container = harness === 'claude-code' ? null : await native.containerAitermVersion?.().catch(() => null)
      if (!current()) throw failure('TERMINAL_UNAVAILABLE')
      const mcpServers = products.mcpServers(record, harness, { container, terminal: aitermVersion })
      const codeMode = products.codeMode(record, harness, { container, terminal: aitermVersion })
      return {
        terminal: { ref: binding.ref, target: { host: record.host, user: record.user, port: record.port }, trustRevision: record.hostTrust.revision,
          ...(binding.credential ? { credential: binding.credential } : { credentialRevision: binding.credentialRevision }),
          ...(binding.sudoCredential ? { sudoCredential: binding.sudoCredential } : {}) },
        cwd: projectRoot,
        os: record.os,
        accountOwner: record.accountOwner,
        ...(codexHome ? { codexHome } : {}),
        ...(codexHomeFallback ? { codexHomeFallback } : {}),
        ...(aitermVersion ? { aitermVersion } : {}),
        ...(mcpServers ? { mcpServers } : {}),
        ...(codeMode ? { codeMode } : {}),
        ...inputFields
      }
    } catch (error) { if (error.code !== 'TARGET_MISMATCH' && error.code !== 'AGENT_AUTH_REQUIRED' && current()) want(terminalId); throw error }
  }

  const check = terminalId => track(() => checkNow(terminalId))
  async function checkNow(terminalId) {
    const observation = { terminalId, observedAt: now().toISOString(), reachable: false, reason: null }
    if (disposed) return { ...observation, reason: 'TERMINAL_UNAVAILABLE' }
    const generation = generations.get(terminalId) ?? 0
    const current = () => !disposed && (generations.get(terminalId) ?? 0) === generation
    const record = await registry.target(terminalId).catch(() => null)
    if (!current()) return { ...observation, reason: 'TERMINAL_UNAVAILABLE' }
    if (!record) return { ...observation, reason: 'TERMINAL_NOT_FOUND' }
    let result
    try {
      const binding = await resolveBinding(record, null)
      await withProcess(record, binding, async () => {}, current)
      result = { ...observation, reachable: true }
    } catch (error) {
      result = { ...observation, reason: error.reason ?? error.code, ...(error.action ? { action: error.action } : {}) }
      // A failure the Owner fixes in the registry exits by that change (and its self-check); any other is re-checked by
      // the non-AI observer until it reaches the terminal, so a start-up or sleep failure never stays shown (Trony 11/13).
      if (current() && error.code !== 'TARGET_MISMATCH' && !REGISTRY_REASONS.has(error.reason)) want(terminalId)
    }
    // A check that crossed a registry change describes the old record; only a current one becomes lastCheck.
    if (current()) note(terminalId, { reachable: result.reachable, reason: result.reason, ...(result.action ? { action: result.action } : {}), checkedAt: result.observedAt })
    return result
  }

  // The OS is known only after the registry read: any OS form passes here, onFolder rechecks it against the terminal's os.
  const validPath = path => ['macos', 'windows'].some(os => isTerminalPath(os, path))
  const invalidPath = () => Object.assign(new Error('path must be an absolute folder path on that terminal (/... on Mac/Linux, C:\\... on Windows), without a trailing separator, . or ..'), { code: 'INVALID_PATH', status: 400 })

  // S5: members' folder check on save. Availability is a reason, never a throw, so an unchecked folder can still be saved.
  const folder = request => {
    const { terminalId, path, create = false } = request ?? {}
    if (!validPath(path) || typeof create !== 'boolean') throw invalidPath()
    const observation = { terminalId, path, observedAt: now().toISOString(), exists: null, directory: null, writable: null, reason: null }
    return track(() => onFolder(terminalId, observation, create ? 'make_dir' : 'path_status', { path }, (status, os) => {
      Object.assign(observation, { exists: Boolean(status?.exists), directory: Boolean(status?.directory), writable: Boolean(status?.writable) })
      return !observation.exists ? 'FOLDER_MISSING' : !observation.directory ? 'FOLDER_NOT_DIRECTORY' : !observation.writable ? 'FOLDER_NOT_WRITABLE' : null
    }))
  }

  // One command, re-checking the registry generation before and after it.
  const stepper = (session, current) => async (op, args) => { if (!current()) throw failure('TERMINAL_UNAVAILABLE'); const answer = await session.command(op, args); if (!current()) throw failure('TERMINAL_UNAVAILABLE'); return answer }
  const insideGit = async (run, os, root) => {
    for (let dir = root; dir; dir = parentPath(os, dir)) if ((await run('path_status', { path: childPath(os, dir, '.git') }))?.exists) return true
    return false
  }
  // Save-time check of a candidate workspaceRoot on the terminal as registered (h01): inside a Git work tree, or a file in the way, is refused;
  // anything else (asleep, no key, unreachable) is only a reason and the caller saves unchecked. Creates nothing.
  const checkWorkspaceRoot = ({ terminalId, workspaceRoot } = {}) => track(() => {
    const observation = { terminalId, observedAt: now().toISOString(), workspaceRoot: workspaceRoot ?? null, reason: null }
    return onFolder(terminalId, observation, null, {}, null, async (session, record, current) => {
      if (!isTerminalPath(record.os, workspaceRoot)) throw invalidPath()
      const run = stepper(session, current)
      if (await insideGit(run, record.os, workspaceRoot)) return 'FOLDER_INSIDE_GIT_REPO'
      const status = await run('path_status', { path: workspaceRoot })
      return status?.exists && !status.directory ? 'FOLDER_NOT_DIRECTORY' : null
    })
  })

  // Terminal workspace root (Owner ruling 2026-12-09 19:14 JST): with the existing path_status/make_dir only (no Aiterm op), refuse a root that is or lies
  // inside a Git work tree (a `.git` at or above it), then make <root>/bots/<botId>/{docs,work,environment,assets,assets/character-sheet} and <root>/shared.
  // Idempotent, so launch and startup repeat it. Availability is a reason, never a throw.
  // F61: the workspaceRevision of the last ready receipt per terminal and Bot; only the writers read it (terminals/README.md "One-command folder pass").
  const remembered = new Map()
  const folderKey = (terminalId, botId) => `${terminalId}\n${botId}`
  // The whole folder pass as one command on the pinned ssh: 'ready', 'git', or null = no verdict (no direct remote, any failure or a moved pin).
  // No cwd under the workspace root: it may be gone.
  async function layoutPass(record, botDir, pin, current) {
    if (typeof native.runRemote !== 'function') return null
    try {
      const built = await remoteForNow(record.terminalId, { direct: true })
      if (!built.remote || !current() || !await docsPinned(record.terminalId, { pin })) return null
      const answer = await native.runRemote({ remote: built.remote, os: record.os, cwd: '/', ...remoteCommand('layout', botDir), input: '', timeoutMs: 20_000, maxBuffer: 65536 })
      const ok = answer.exitCode === 0 ? JSON.parse(String(answer.stdout).trim().split('\n').at(-1)).ok : null
      const verdict = ok?.git === true ? 'git' : Number.isInteger(ok?.dirs) ? 'ready' : null
      return current() && await docsPinned(record.terminalId, { pin }) ? verdict : null
    } catch { return null }
  }
  const workspace = request => {
    const { terminalId, botId, workspaceRevision } = request ?? {}
    if (botId !== undefined && !(typeof botId === 'string' && BOT_ID.test(botId))) throw Object.assign(new Error('botId must be a member ID (letters, digits, - and _)'), { code: 'INVALID_BOT_ID', status: 400 })
    const observation = { terminalId, observedAt: now().toISOString(), workspaceRoot: null, workspaceRevision: null, reason: null }
    // The receipt's pin is bound to the registry state this run read; a caller's pin that no longer applies is refused before the terminal is opened.
    const guard = (record, generation) => {
      observation.workspaceRoot = workspaceRootOf(record)
      observation.workspaceRevision = workspacePin(record, generation)
      return workspaceRevision !== undefined && workspaceRevision !== observation.workspaceRevision ? 'TERMINAL_TARGET_CHANGED' : null
    }
    return track(async () => {
      const answer = await onFolder(terminalId, observation, null, {}, null, async (session, record, current) => {
      const os = record.os
      const root = observation.workspaceRoot
      // A registry change in flight (or a sleeping host that answers late) never yields a ready receipt for the old workspace.
      const run = stepper(session, current)
      if (botId === undefined) return await insideGit(run, os, root) ? 'FOLDER_INSIDE_GIT_REPO' : null
      const bot = childPath(os, childPath(os, root, 'bots'), botId)
      const at = (...names) => names.reduce((dir, name) => childPath(os, dir, name), bot)
      const layout = { docs: at('docs'), work: at('work'), environment: at('environment'), assets: at('assets'), characterSheet: at('assets', 'character-sheet') }
      const botDir = { path: bot, ...layout, shared: childPath(os, root, 'shared'), ready: false }
      const usable = made => made?.exists && made.directory && made.writable
      const verdict = await layoutPass(record, bot, observation.workspaceRevision, current)
      if (verdict === 'git') return 'FOLDER_INSIDE_GIT_REPO'
      if (verdict === 'ready') { observation.botDir = { ...botDir, ready: true }; return null }
      // No verdict: the serial pass in this same session, which names the FOLDER_* reason.
      if (await insideGit(run, os, root)) return 'FOLDER_INSIDE_GIT_REPO'
      observation.botDir = botDir
      // Parents first: make_dir is not assumed to create them.
      for (const dir of [root, childPath(os, root, 'bots'), observation.botDir.shared, bot, layout.docs, layout.work, layout.environment, layout.assets, layout.characterSheet]) {
        const made = await run('make_dir', { path: dir })
        if (!usable(made)) return !made?.exists ? 'FOLDER_MISSING' : !made.directory ? 'FOLDER_NOT_DIRECTORY' : 'FOLDER_NOT_WRITABLE'
      }
      observation.botDir.ready = true
      return null
      }, guard)
      if (botId !== undefined) {
        const key = folderKey(terminalId, botId)
        if (answer.reason !== null || !answer.botDir?.ready) remembered.delete(key)
        else remembered.set(key, answer.workspaceRevision)
      }
      return answer
    })
  }

  // docs/ transfer (h01): container <-> terminal and terminal A -> terminal B, by Bot id only. The terminal's docs folder is
  // <workspaceRoot>/bots/<botId>/docs (made first by `workspace`, which also refuses a root inside a Git work tree); the container's is
  // <botsRoot>/<botId>/docs. Export reads, import adds files that are missing and reports (never overwrites) the ones that differ, nothing is
  // deleted, so a failure leaves the source whole. Bounded by LIMITS; a Windows terminal runs the same script through cmd. Reasons, never throws.
  const DOCS_MAX_MS = 5 * 60 * 1000
  // A transfer error keeps its own code (DOCS_TOO_LARGE, DOCS_NOT_DIRECTORY, ...); only an error without one means the terminal was not reachable.
  const thrownReason = error => /^(DOCS_[A-Z_]+|TERMINAL_TIMEOUT|OUTPUT_TOO_LARGE|COMMAND_INVALID)$/.test(error?.code) ? error.code : 'TERMINAL_UNAVAILABLE'
  const docsPlace = async (side, botId) => {
    if (side === 'container') return { dir: nodePath.join(botsRoot, botId, 'docs') }
    const ready = await workspace({ terminalId: side, botId })
    if (ready.reason || !ready.botDir?.ready) return { reason: ready.reason ?? 'TERMINAL_UNAVAILABLE', action: ready.action }
    // The checked workspace and everything run afterwards are one registry state: the pin of the receipt is re-verified against a fresh read here and again
    // right before the ssh (docsRun), so a target resolved separately can never belong to another revision, host or root.
    const place = { dir: ready.botDir.docs, cwd: ready.workspaceRoot, pin: ready.workspaceRevision }
    const record = await docsPinned(side, place)
    return record ? { ...place, record } : { reason: 'TERMINAL_TARGET_CHANGED' }
  }
  const docsPinned = async (terminalId, place) => {
    const record = await registry.target(terminalId).catch(() => null)
    return record && !disposed && workspacePin(record, generations.get(terminalId) ?? 0) === place.pin ? record : null
  }
  const docsRun = async (place, mode, bundle) => {
    if (!place.record) return mode === 'export' ? { ok: await exportLocal(fs, nodePath, { createHash, randomBytes }, place.dir) } : { ok: await importLocal(fs, nodePath, { createHash, randomBytes }, place.dir, bundle) }
    const built = await remoteForNow(place.record.terminalId, { direct: true })
    if (!built.remote) return { reason: built.reason }
    if (!await docsPinned(place.record.terminalId, place)) return { reason: 'TERMINAL_TARGET_CHANGED' }
    const answer = await native.runRemote({ remote: built.remote, os: place.record.os, cwd: place.cwd, ...remoteCommand(mode, place.dir),
      input: mode === 'import' || mode === 'mirror' ? JSON.stringify(bundle) : mode === 'write' || mode === 'remove' || mode === 'hooks' || mode === 'harness-hooks' || mode === 'code-mode' ? bundle : '', timeoutMs: mode === 'remove' ? 20_000 : DOCS_MAX_MS, maxBuffer: Math.ceil(LIMITS.bytes * 1.4) + 65536 })
    if (answer.exitCode !== 0) return { reason: answer.exitCode === 127 ? 'DOCS_NODE_UNAVAILABLE' : 'DOCS_IO_FAILED' } // 127 = the shell found no node
    let parsed = null
    try { parsed = JSON.parse(String(answer.stdout).trim().split('\n').at(-1)) } catch {}
    if (mode === 'export' && !await docsPinned(place.record.terminalId, place)) return { reason: 'TERMINAL_TARGET_CHANGED' } // a stale source is never imported
    return parsed?.ok ? { ok: parsed.ok } : { reason: typeof parsed?.error === 'string' && /^(DOCS_[A-Z_]+|FOLDER_MISSING)$/.test(parsed.error) ? parsed.error : 'DOCS_IO_FAILED' }
  }
  const docsSync = request => track(async () => {
    const { botId, from, to } = request ?? {}
    const bad = side => side !== 'container' && !(typeof side === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(side))
    if (typeof botId !== 'string' || !BOT_ID.test(botId) || bad(from) || bad(to) || from === to) throw Object.assign(new Error('docs sync needs a botId and two different sides: "container" or a terminal id'), { code: 'INVALID_DOCS_SYNC', status: 400 })
    const result = { botId, from, to, observedAt: now().toISOString(), reason: null }
    try {
      const source = await docsPlace(from, botId)
      if (source.reason) return { ...result, reason: source.reason, ...(source.action ? { action: source.action } : {}) }
      const exported = await docsRun(source, 'export')
      if (exported.reason) return { ...result, reason: exported.reason }
      const target = await docsPlace(to, botId)
      if (target.reason) return { ...result, reason: target.reason, ...(target.action ? { action: target.action } : {}) }
      const imported = await docsRun(target, 'import', { files: exported.ok.files })
      if (imported.reason) return { ...result, reason: imported.reason }
      return { ...result, sourceExists: exported.ok.exists, sourceFiles: exported.ok.files.length, skipped: exported.ok.skipped, ...imported.ok }
    } catch (error) {
      return { ...result, reason: thrownReason(error) }
    }
  })

  // Shared tool mirror (remote-assign-owner-skill t01): <sharedRoot>/tools/<toolId> (container, canonical) -> <workspaceRoot>/shared/tools/<toolId> on a terminal,
  // same bundle, bounds, pinned target and node transport as docsSync; import in replace mode (container wins), nothing deleted. Reasons, never throws.
  const toolsMirror = request => track(async () => {
    const { terminalId, toolId } = request ?? {}
    if (typeof terminalId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(terminalId) || typeof toolId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(toolId))
      throw Object.assign(new Error('tools mirror needs a terminal id and a tool id (lowercase letters, digits, -)'), { code: 'INVALID_TOOL_MIRROR', status: 400 })
    const result = { terminalId, toolId, observedAt: now().toISOString(), reason: null }
    try {
      const exported = await docsRun({ dir: nodePath.join(sharedRoot, 'tools', toolId) }, 'export')
      if (exported.reason) return { ...result, reason: exported.reason }
      if (!exported.ok.exists) return { ...result, reason: 'TOOL_MISSING' }
      const ready = await workspace({ terminalId })
      if (ready.reason) return { ...result, reason: ready.reason, ...(ready.action ? { action: ready.action } : {}) }
      const pinned = { cwd: ready.workspaceRoot, pin: ready.workspaceRevision }
      const record = await docsPinned(terminalId, pinned)
      if (!record) return { ...result, reason: 'TERMINAL_TARGET_CHANGED' }
      const dir = [ 'shared', 'tools', toolId ].reduce((at, name) => childPath(record.os, at, name), ready.workspaceRoot)
      const imported = await docsRun({ ...pinned, dir, record }, 'mirror', { files: exported.ok.files, replace: true })
      if (imported.reason) return { ...result, reason: imported.reason }
      return { ...result, sourceExists: true, sourceFiles: exported.ok.files.length, skipped: exported.ok.skipped, ...imported.ok }
    } catch (error) {
      return { ...result, reason: thrownReason(error) }
    }
  })

  // Where a Bot-folder write goes: the remembered pin when it is still the current one (no folder pass), else a full `workspace`.
  // `docsRun` re-verifies the pin right before the ssh either way.
  const NO_REMOTE_IO = new Set(['KEY_NOT_IN_AGENT', 'UNSUPPORTED']) // refused before any ssh: says nothing about the folders
  async function writePlace(terminalId, botId) {
    let pin = remembered.get(folderKey(terminalId, botId)), record = pin ? await docsPinned(terminalId, { pin }) : null
    if (!record) {
      const ready = await workspace({ terminalId, botId })
      if (ready.reason || !ready.botDir?.ready) return { failed: { reason: ready.reason ?? 'TERMINAL_UNAVAILABLE', ...(ready.action ? { action: ready.action } : {}) } }
      pin = ready.workspaceRevision
      record = await docsPinned(terminalId, { pin })
      if (!record) { remembered.delete(folderKey(terminalId, botId)); return { failed: { reason: 'TERMINAL_TARGET_CHANGED' } } }
    }
    const root = workspaceRootOf(record)
    return { record, pin, cwd: root, botPath: childPath(record.os, childPath(record.os, root, 'bots'), botId) }
  }

  // terminals.project.writeInstructions: <workspaceRoot>/bots/<botId>/AGENTS.md on a registered terminal, through the same workspace layout and Git-repo
  // guard, pinned target and node transport as docsSync (Codex remote launches whose static instructions exceed the 64 KiB argv limit). Reasons, never throws.
  const writeInstructions = request => track(async () => {
    const { terminalId, botId, body } = request ?? {}
    if (typeof terminalId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(terminalId) || typeof botId !== 'string' || !BOT_ID.test(botId) || typeof body !== 'string')
      throw Object.assign(new Error('writeInstructions needs a terminal id, a botId and a text body'), { code: 'INVALID_PROJECT_INSTRUCTIONS', status: 400 })
    const result = { terminalId, botId, observedAt: now().toISOString(), reason: null }
    const data = Buffer.from(body)
    if (data.length > LIMITS.file) return { ...result, reason: 'DOCS_TOO_LARGE' }
    try {
      const { botPath, failed, ...at } = await writePlace(terminalId, botId)
      if (failed) return { ...result, ...failed }
      const written = await docsRun({ ...at, dir: childPath(at.record.os, botPath, 'AGENTS.md') }, 'write', data)
      if (written.reason && !NO_REMOTE_IO.has(written.reason)) remembered.delete(folderKey(terminalId, botId))
      return written.reason ? { ...result, reason: written.reason } : { ...result, ...written.ok }
    } catch (error) {
      remembered.delete(folderKey(terminalId, botId))
      return { ...result, reason: thrownReason(error) }
    }
  })

  // terminals.connection.removeInstructions: deletes that same AGENTS.md only when it holds `containing` (the line that marks a BellTeam-written file), through the
  // same guard, pinned target and node transport as writeInstructions. It is awaited before a launch, so the delete is bounded to 20 s. Reasons, never throws.
  const removeInstructions = request => track(async () => {
    const { terminalId, botId, containing } = request ?? {}
    if (typeof terminalId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(terminalId) || typeof botId !== 'string' || !BOT_ID.test(botId) || typeof containing !== 'string' || !containing)
      throw Object.assign(new Error('removeInstructions needs a terminal id, a botId and a non-empty containing text'), { code: 'INVALID_PROJECT_INSTRUCTIONS', status: 400 })
    const result = { terminalId, botId, observedAt: now().toISOString(), reason: null }
    try {
      const { botPath, failed, ...at } = await writePlace(terminalId, botId)
      if (failed) return { ...result, ...failed }
      const removed = await docsRun({ ...at, dir: childPath(at.record.os, botPath, 'AGENTS.md') }, 'remove', Buffer.from(containing))
      if (removed.reason && !NO_REMOTE_IO.has(removed.reason)) remembered.delete(folderKey(terminalId, botId))
      return removed.reason ? { ...result, reason: removed.reason } : { ...result, ...removed.ok }
    } catch (error) {
      remembered.delete(folderKey(terminalId, botId))
      return { ...result, reason: thrownReason(error) }
    }
  })

  // terminals.project.writeClaudeHooks: merges ONLY the `hooks` key into <workspaceRoot>/bots/<botId>/.claude/settings.json (project scope; the host user's ~/.claude is never touched),
  // through the same layout, Git-repo guard, pinned target and node transport as writeInstructions. Reasons, never throws.
  const writeClaudeHooks = request => track(async () => {
    const { terminalId, botId, hooks, cloneId } = request ?? {}
    if (typeof terminalId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(terminalId) || typeof botId !== 'string' || !BOT_ID.test(botId) || hooks === null || typeof hooks !== 'object' || Array.isArray(hooks) || !validCloneId(cloneId))
      throw Object.assign(new Error('writeClaudeHooks needs a terminal id, a botId and a hooks object'), { code: 'INVALID_PROJECT_HOOKS', status: 400 })
    const result = { terminalId, botId, observedAt: now().toISOString(), reason: null }
    const parts = hookParts('claude')
    const data = Buffer.from(JSON.stringify(cloneId === undefined ? hooks : { harness: 'claude', parts, hooks, cloneId }))
    if (data.length > LIMITS.file) return { ...result, reason: 'DOCS_TOO_LARGE' }
    try {
      const { botPath, failed, ...at } = await writePlace(terminalId, botId)
      if (failed) return { ...result, ...failed }
      const written = cloneId === undefined
        ? await docsRun({ ...at, dir: parts.reduce((dir, part) => childPath(at.record.os, dir, part), botPath) }, 'hooks', data)
        : await docsRun({ ...at, dir: botPath }, 'harness-hooks', data)
      if (written.reason && !NO_REMOTE_IO.has(written.reason)) remembered.delete(folderKey(terminalId, botId))
      return written.reason ? { ...result, reason: written.reason } : { ...result, ...written.ok }
    } catch (error) {
      remembered.delete(folderKey(terminalId, botId))
      return { ...result, reason: thrownReason(error) }
    }
  })

  // terminals.project.writeHarnessHooks: the same guard and transport for the other harnesses' hook files; the terminal resolves the file (its home, or the Bot folder). Reasons, never throws.
  // A `via: 'plugin'` harness (OpenCode) takes the plugin's file texts and the names of the seat's MCP servers; its files go into the Bot folder,
  // which a clone below it discovers, so `cloneId` adds nothing there.
  const writeHarnessHooks = request => track(async () => {
    const { terminalId, botId, harness, hooks, cloneId, plugin, servers = [] } = request ?? {}
    const via = harness !== 'claude' && Object.hasOwn(HARNESS_TABLE, harness) ? HARNESS_TABLE[harness].hooks?.via : undefined
    if (typeof terminalId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(terminalId) || typeof botId !== 'string' || !BOT_ID.test(botId) || !via
      || hooks === null || typeof hooks !== 'object' || Array.isArray(hooks) || !validCloneId(cloneId)
      || (via === 'plugin' && !(PLUGIN_FILES.every(name => typeof plugin?.[name] === 'string' && plugin[name]) && Array.isArray(servers) && servers.every(name => typeof name === 'string'))))
      throw Object.assign(new Error('writeHarnessHooks needs a terminal id, a botId, a harness with its own hooks and a hooks object (a plugin harness also the plugin files and server names)'), { code: 'INVALID_PROJECT_HOOKS', status: 400 })
    const result = { terminalId, botId, harness, observedAt: now().toISOString(), reason: null }
    const data = Buffer.from(JSON.stringify(via === 'plugin'
      ? { harness, plugin: Object.fromEntries(PLUGIN_FILES.map(name => [name, plugin[name]])), hooks, servers }
      : { harness, parts: hookParts(harness), hooks, cloneId }))
    if (data.length > LIMITS.file) return { ...result, reason: 'DOCS_TOO_LARGE' }
    try {
      const { botPath, failed, ...at } = await writePlace(terminalId, botId)
      if (failed) return { ...result, ...failed }
      const written = await docsRun({ ...at, dir: botPath }, 'harness-hooks', data)
      if (written.reason && !NO_REMOTE_IO.has(written.reason)) remembered.delete(folderKey(terminalId, botId))
      return written.reason ? { ...result, reason: written.reason } : { ...result, ...written.ok }
    } catch (error) {
      remembered.delete(folderKey(terminalId, botId))
      return { ...result, reason: thrownReason(error) }
    }
  })

  // terminals.project.writeCodeModeManifest: the seat's gateway manifest in the Bot folder, same guard and transport. The text is kept as given
  // and the file name follows it, so a seat never has its manifest changed under it. Answers {path}; reasons, never throws.
  const writeCodeModeManifest = request => track(async () => {
    const { terminalId, botId, manifest } = request ?? {}
    if (typeof terminalId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(terminalId) || typeof botId !== 'string' || !BOT_ID.test(botId) || manifest === null || typeof manifest !== 'object' || Array.isArray(manifest))
      throw Object.assign(new Error('writeCodeModeManifest needs a terminal id, a botId and a manifest object'), { code: 'INVALID_CODE_MODE_MANIFEST', status: 400 })
    const result = { terminalId, botId, observedAt: now().toISOString(), reason: null }
    const data = Buffer.from(JSON.stringify(manifest))
    if (data.length > LIMITS.file) return { ...result, reason: 'DOCS_TOO_LARGE' }
    try {
      const { botPath, failed, ...at } = await writePlace(terminalId, botId)
      if (failed) return { ...result, ...failed }
      const written = await docsRun({ ...at, dir: botPath }, 'code-mode', data)
      if (written.reason && !NO_REMOTE_IO.has(written.reason)) remembered.delete(folderKey(terminalId, botId))
      return written.reason ? { ...result, reason: written.reason } : { ...result, ...written.ok }
    } catch (error) {
      remembered.delete(folderKey(terminalId, botId))
      return { ...result, reason: thrownReason(error) }
    }
  })

  // S6: the member editor's folder picker. Read only; an unreachable terminal is a reason, never an empty list.
  const folders = request => {
    const { terminalId, path = null } = request ?? {}
    if (path !== null && !validPath(path)) throw invalidPath()
    const observation = { terminalId, observedAt: now().toISOString(), home: null, path, parent: null, entries: [], truncated: false, reason: null }
    return track(() => onFolder(terminalId, observation, 'list_dirs', path === null ? {} : { path }, (listing, os) => {
      if (listing?.exists === false) return 'FOLDER_MISSING'
      if (listing?.directory === false) return 'FOLDER_NOT_DIRECTORY'
      const at = isTerminalPath(os, listing?.path) ? listing.path : null
      if (!at || !Array.isArray(listing.entries)) return 'TERMINAL_UNAVAILABLE'
      const names = listing.entries.map(entry => entry?.name).filter(name => isEntryName(os, name) && !name.startsWith('.'))
      Object.assign(observation, {
        home: isTerminalPath(os, listing.home) ? listing.home : null,
        path: at, parent: parentPath(os, at),
        entries: names.slice(0, 500).map(name => ({ name, path: childPath(os, at, name) })),
        truncated: listing.truncated === true || names.length > 500
      })
      return null
    }))
  }

  async function onFolder(terminalId, observation, op, args, read, extra = null, guard = null) {
    let os
    const done = reason => ({ ...observation, reason, ...(FOLDER_ACTIONS[reason] ? { action: FOLDER_ACTIONS[reason](os) } : {}) })
    if (disposed) return done('TERMINAL_UNAVAILABLE')
    const generation = generations.get(terminalId) ?? 0
    const current = () => !disposed && (generations.get(terminalId) ?? 0) === generation
    const record = await registry.target(terminalId).catch(() => null)
    if (!current()) return done('TERMINAL_UNAVAILABLE')
    if (!record) return done('TERMINAL_NOT_FOUND')
    os = record.os
    if (args.path !== undefined && !isTerminalPath(os, args.path)) throw invalidPath()
    const refused = guard?.(record, generation)
    if (refused) return done(refused)
    try {
      const binding = await resolveBinding(record, null)
      const reason = await withProcess(record, binding, async session => {
        if (!current()) throw failure('TERMINAL_UNAVAILABLE')
        try {
          const first = op ? read(await session.command(op, args), os) : null
          return first ?? (extra ? await extra(session, record, current) : null)
        } catch (error) {
          const code = typeof error?.code === 'string' && CODE.test(error.code) ? error.code : null
          if (code && !TRANSPORT_CODES.has(code)) throw error
          if (current()) want(terminalId)
          throw failure('TERMINAL_UNAVAILABLE', code ? message('folder.aitermFailed', { os: label(os), code }) : undefined)
        }
      }, current)
      // withProcess awaits the session close after the work: a change during it makes the whole answer stale, ready included.
      if (!current()) { if (observation.botDir) observation.botDir.ready = false; return done('TERMINAL_UNAVAILABLE') }
      return done(reason)
    } catch (error) {
      if (error?.code === 'FOLDER_NOT_PERMITTED') return done('FOLDER_NOT_PERMITTED')
      // The terminal was reached but its Aiterm failed the folder command (rabbit 2026-11-11: aiterm-remote-terminal missing, exit 127).
      if (!error?.reason && !CONNECTION_CODES.includes(error?.code) && CODE.test(error?.code ?? ''))
        return { ...observation, reason: error.code, action: message('folder.aitermFailed', { os: label(os), code: error.code }) }
      const reason = error?.reason ?? (CONNECTION_CODES.includes(error?.code) ? error.code : 'TERMINAL_UNAVAILABLE')
      return { ...observation, reason, ...(error?.action ? { action: error.action } : {}) }
    }
  }

  // S4: one-time Mac login password -> Aiterm authorize-key. Returns an outcome code; never throws, never keeps the value.
  const authorize = request => track(() => authorizeNow(request ?? {}))
  async function authorizeNow({ terminalId, generation, handle }) {
    const current = () => !disposed && (generations.get(terminalId) ?? 0) === generation
    const record = await registry.target(terminalId).catch(() => null)
    if (!current() || !record) return 'TERMINAL_CHANGED'
    try {
      const binding = await resolveBinding(record, null)
      await loadKey(record, binding, current)
      if (!current()) return 'TERMINAL_CHANGED'
      const result = await secrets.withResolved(handle, { terminalId, memberId: null, purpose: 'terminal.login' }, password => {
        if (!current()) throw failure('TERMINAL_UNAVAILABLE', undefined, 'TERMINAL_CHANGED')
        if (typeof password !== 'string') throw failure('CREDENTIAL_UNAVAILABLE')
        return native.authorizeKey({ ref: binding.ref, password })
      })
      // Success only from Elegg's receipt for this binding; anything else on exit 0 is not claimed as authorized.
      const valid = result?.schema === 'aiterm.remote-key-authorization.v1' && result.ref === binding.ref && ['AUTHORIZED', 'ALREADY_AUTHORIZED'].includes(result.result)
      return valid ? result.result : 'AUTHORIZATION_UNCONFIRMED'
    } catch (error) {
      const code = error?.reason ?? error?.code
      if (typeof code === 'string' && (/^SECRET_/.test(code) || code === 'CREDENTIAL_NOT_LOADED')) return 'CREDENTIAL_UNAVAILABLE'
      return typeof code === 'string' && CODE.test(code) ? code : 'TERMINAL_UNAVAILABLE'
    }
  }

  // Registry change: targets handed out before it are stale; execution re-targets on the available event.
  function onRegistryChange({ terminalId, removed }) {
    generations.set(terminalId, (generations.get(terminalId) ?? 0) + 1)
    lastChecks.delete(terminalId)
    if (removed) products.drop(terminalId)
    for (const key of [...remembered.keys()]) if (key.startsWith(`${terminalId}\n`)) remembered.delete(key)
    if (removed) {
      const runner = observers.get(terminalId)
      runner?.send({ type: 'REMOVED' })
      runner?.stop()
      observers.delete(terminalId)
      return
    }
    observer(terminalId).send({ type: 'REGISTRY_CHANGED' })
  }

  async function onCredentialEvent({ handle, available }) {
    if (!available) return
    for (const [terminalId, runner] of [...observers]) {
      if (runner.value === 'idle') continue
      const record = await registry.target(terminalId).catch(() => null)
      // The probe ends with the event, so the key's arrival is checked once to replace the failure on the list.
      if (record?.sshKeyRef === handle) runner.send({ type: 'KEY_AVAILABLE' })
    }
  }

  return {
    target,
    remoteFor,
    resolveAuthTarget,
    runOnTerminalStdin,
    runNodeOnTerminal,
    check,
    folder,
    workspace,
    checkWorkspaceRoot,
    docsSync,
    toolsMirror,
    writeInstructions,
    removeInstructions,
    writeClaudeHooks,
    writeHarnessHooks,
    writeCodeModeManifest,
    folders,
    authorize,
    generation: terminalId => generations.get(terminalId) ?? 0,
    // Kiro #765: arms the same observer after Aiterm's launch answered a connectivity code; its exit is the available event.
    observe(terminalId) { if (typeof terminalId === 'string') want(terminalId) },
    onAvailable(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    lastCheck: terminalId => structuredClone(lastChecks.get(terminalId) ?? null),
    maintenance: { last: (terminalId, harness = 'claude-code') => structuredClone(maintenance.get(`${terminalId}\0${harness}`) ?? null), products: record => products.view(record), productsSettled: () => products.settled() },
    onRegistryChange,
    onCredentialEvent,
    async dispose() {
      disposed = true
      remembered.clear()
      for (const runner of observers.values()) runner.stop()
      observers.clear()
      while (operations.size) await Promise.allSettled([...operations])
    }
  }
}
