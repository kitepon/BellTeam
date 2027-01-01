import { probeModuleReady } from './module-ready-probe.mjs'
import { createModuleChildRestart, reportModuleChildExit, observeModuleChild } from './module-child-restart.mjs'
import { get } from 'node:http'
import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { writeAtomic } from './json-file.mjs'
import { createRunner } from './diagrams/runner.mjs'
import machine from './http-gateway.machine.json' with { type: 'json' }

export const GATEWAY_DRAIN_TIMEOUT_MS = 5000
export const GATEWAY_START_TIMEOUT_MS = 15000
export const GATEWAY_ASSET_SHARE_TIMEOUT_MS = 5000

export function createHttpGatewayProcess({ socketPath, port, appRoot, prepareRelease, adoptionPath = null, onModuleChildExit, onModuleRestartLimit,
  writeAdoption = writeAtomic }) {
  let child = null, address = null
  // http-gateway.machine.json owns which operation runs, whether a child serves and whether this process is closed.
  let runner, op = null
  const closed = () => runner.value === 'closed'
  const work = () => runner.value.open?.work
  const busy = () => !closed() && !['unread', 'idle'].includes(work())
  const send = (type, error) => runner.send({ type, error })
  const recovery = createModuleChildRestart(async () => {
    if (closed() || child) return
    await start()
  }, 'web-gateway', onModuleRestartLimit)
  let boundPort = port
  // shortcut: older assets live in this parent; persist the list to retain them across parent restarts.
  const assetVersions = new Map()
  const assetCatalog = (entries = assetVersions) => {
    const value = JSON.stringify([...entries])
    if (Buffer.byteLength(value) > 64 * 1024) throw new Error('GATEWAY_ASSET_CATALOG_TOO_LARGE')
    return value
  }
  let currentRoot = appRoot, currentVersion = null
  const versionIdValid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
  const prepare = async (versionId, signal) => {
    signal?.throwIfAborted()
    if (versionId === 'builtin') return { versionId: null, appRoot, protocolVersion: 1 }
    if (!versionIdValid(versionId)) throw new Error('GATEWAY_VERSION_INVALID')
    if (typeof prepareRelease !== 'function') throw new Error('GATEWAY_RELEASES_UNAVAILABLE')
    const release = await prepareRelease(versionId, { signal })
    signal?.throwIfAborted()
    if (release?.versionId !== versionId || typeof release.appRoot !== 'string' || !isAbsolute(release.appRoot)
      || release.protocolVersion !== 1) throw new Error('GATEWAY_RELEASE_INVALID')
    return release
  }
  const readAdoption = async () => {
    if (!adoptionPath) return null
    let file
    try { file = await open(adoptionPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
    catch (error) { if (error.code === 'ENOENT') return null; throw error }
    try {
      const info = await file.stat()
      if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o600 || info.size > 4096)
        throw new Error('GATEWAY_ADOPTION_INVALID')
      let state
      try { state = JSON.parse(await file.readFile('utf8')) }
      catch { throw new Error('GATEWAY_ADOPTION_INVALID') }
      if (Object.keys(state ?? {}).sort().join(',') !== 'currentVersionId,previousVersionId,schema'
        || state.schema !== 'bellteam.web-gateway.adoption.v1'
        || state.currentVersionId !== null && !versionIdValid(state.currentVersionId)
        || state.previousVersionId !== null && !versionIdValid(state.previousVersionId))
        throw new Error('GATEWAY_ADOPTION_INVALID')
      return state
    } finally { await file.close() }
  }
  // Every spawned child until its close; close() ends all of them (an exchange briefly has two).
  const live = new Set()
  // overlap: the new child binds beside the serving one (SO_REUSEPORT) and stays out of `child` until commit().
  // The builtin key is chosen here, not in the child, so an old child can be told it before the new one starts.
  const launch = async (root, versionId, overlap, assetKey = versionId ?? Date.now().toString(36)) => {
    const requestedPort = boundPort
    recovery.restarting()
    const next = spawn(process.execPath, [join(root, 'src/http-gateway-entry.mjs'), socketPath, String(requestedPort), assetKey, assetCatalog()], {
      env: {}, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    // A child bound without SO_REUSEPORT (a release before 95eef79b) on either side makes the new bind fail with EADDRINUSE.
    let addressInUse = false
    const stderrObservation = observeModuleChild(next, line => { if (line.includes('EADDRINUSE')) addressInUse = true })
    if (!overlap) child = next
    // An overlap candidate is not serving until commit(): its crash is reported, but recovery belongs to the serving child.
    next.candidate = overlap
    live.add(next)
    next.ended = new Promise(resolve => next.once('close', (code, signal) => {
      live.delete(next)
      const served = child === next
      if (served) { child = null; address = null }
      const lost = next.wasReady && !next.intentional && !closed()
      if (served && !lost) send('CHILD_STOPPED')
      if (lost) {
        if (!next.candidate) recovery.exited({ code, signal })
        reportModuleChildExit('web-gateway', { code, signal }, stderrObservation(), onModuleChildExit)
        if (!next.candidate) send('CHILD_LOST')
      }
      resolve({ code, signal })
    }))
    let ready
    try {
      ready = await new Promise((resolve, reject) => {
        const deadline = setTimeout(() => {
          next.kill('SIGKILL')
          reject(new Error('GATEWAY_START_TIMEOUT'))
        }, GATEWAY_START_TIMEOUT_MS)
        next.once('close', () => clearTimeout(deadline))
        const earlyExit = () => reject(new Error(overlap && addressInUse ? 'GATEWAY_PORT_NOT_SHARED' : 'GATEWAY_START_FAILED'))
        const failed = error => reject(error)
        next.once('close', earlyExit)
        next.once('error', failed)
        next.once('message', message => {
          const readyPort = message?.address?.port, probePort = message?.probePort
          if (message?.type !== 'ready' || message.protocolVersion !== 1 || !Number.isInteger(readyPort)
            || readyPort < 1 || readyPort > 65535 || requestedPort !== 0 && readyPort !== requestedPort
            || probePort !== undefined && (!Number.isInteger(probePort) || probePort < 1 || probePort > 65535)
            || typeof message.assetVersion !== 'string' || !message.assetVersion
            || message.assetVersion !== assetKey)
            return reject(new Error('GATEWAY_START_FAILED'))
          // Beside a serving child the public port may answer from either; only the child's own probe port proves it serves `/`.
          if (overlap && probePort === undefined) return reject(new Error('GATEWAY_PORT_NOT_SHARED'))
          next.wasReady = true
          next.removeListener('close', earlyExit)
          next.removeListener('error', failed)
          clearTimeout(deadline)
          resolve(message)
        })
      })
      await probeModuleReady(() => new Promise((resolve, reject) => {
        const request = get({ host: '127.0.0.1', port: ready.probePort ?? ready.address.port, path: '/healthz', timeout: 30_000 }, response => {
          response.resume()
          response.once('end', () => response.statusCode === 200 ? resolve() : reject(new Error('HTTP_STATUS')))
          response.once('error', reject)
        })
        request.once('timeout', () => request.destroy(new Error('HTTP_TIMEOUT')))
        request.once('error', reject)
      }))
      return { next, root, address: ready.address, assetVersion: ready.assetVersion }
    } catch (error) {
      // A discarded overlap candidate is an intentional stop: the serving child is untouched, so no recovery.
      if (overlap) next.intentional = true
      next.kill('SIGKILL')
      await next.ended
      throw error
    }
  }
  const commit = candidate => {
    candidate.next.candidate = false
    child = candidate.next
    address = candidate.address
    boundPort = address.port
    assetVersions.set(candidate.assetVersion, candidate.root)
    recovery.running()
    send('CHILD_UP')
    return address
  }
  const startAt = async (root, versionId = null) => {
    if (child) throw new Error('GATEWAY_ALREADY_STARTED')
    return commit(await launch(root, versionId, false))
  }
  const stopChild = next => {
    next.intentional = true
    next.stopping ??= (async () => {
      let timedOut = false
      // The gateway owns connections, never the business work behind them.
      const deadline = setTimeout(() => { timedOut = true; next.kill('SIGKILL') }, GATEWAY_DRAIN_TIMEOUT_MS)
      try {
        if (next.connected) await new Promise((resolve, reject) => next.send({ type: 'close' }, error => error ? reject(error) : resolve()))
        else next.kill('SIGTERM')
      } finally { await next.ended; clearTimeout(deadline) }
      if (timedOut) throw new Error('GATEWAY_DRAIN_TIMEOUT')
    })()
    return next.stopping
  }
  const stop = () => child ? stopChild(child) : Promise.resolve()
  const shareAssetVersion = (next, version, root) => new Promise(resolve => {
    if (!next.connected) return resolve(false)
    const done = value => {
      clearTimeout(timer); next.removeListener('message', answered); next.removeListener('close', gone)
      resolve(value)
    }
    const answered = message => { if (message?.type === 'asset-version-ack' && message.version === version) done(!message.error) }
    const gone = () => done(false)
    const timer = setTimeout(() => done(false), GATEWAY_ASSET_SHARE_TIMEOUT_MS)
    next.on('message', answered); next.once('close', gone)
    next.send({ type: 'asset-version', version, root }, error => { if (error) done(false) })
  })
  // One start() or replace() at a time. A step ends by sending its result; after close() the machine drops it, so the
  // step checks the signal first and rejects its caller.
  const operation = extra => {
    const controller = new AbortController()
    const run = { controller, signal: controller.signal, ...extra }
    run.done = new Promise((resolve, reject) => Object.assign(run, { resolve, reject }))
    return op = run
  }
  const advance = (run, type) => { run.signal.throwIfAborted(); send(type) }
  const fail = (run, type, error) => { send(type, error); run.reject(error) }
  const step = body => () => { const run = op; body(run).catch(run.reject) }
  const record = (currentVersionId, previousVersionId) => ({ schema: 'bellteam.web-gateway.adoption.v1', currentVersionId, previousVersionId })
  const adopted = run => { currentRoot = run.release.appRoot; currentVersion = run.release.versionId }
  const replaced = () => ({ versionId: currentVersion, address })
  const steps = {
    readAdoption: step(async run => {
      try {
        const state = await readAdoption()
        run.signal.throwIfAborted()
        if (state) {
          const release = await prepare(state.currentVersionId ?? 'builtin', run.signal)
          if (state.previousVersionId) {
            const previous = await prepare(state.previousVersionId, run.signal)
            assetVersions.set(previous.versionId, previous.appRoot)
          }
          currentRoot = release.appRoot
          currentVersion = release.versionId
        }
        advance(run, 'ADOPTION_READ')
      } catch (error) { fail(run, 'ADOPTION_FAILED', error) }
    }),
    startChild: step(async run => {
      try {
        run.signal.throwIfAborted()
        await startAt(currentRoot, currentVersion)
        advance(run, 'STARTED')
        run.resolve(address)
      } catch (error) { fail(run, 'START_FAILED', error) }
    }),
    prepareRelease: step(async run => {
      try {
        const release = run.release = await prepare(run.versionId, run.signal)
        assetCatalog(release.versionId === null ? assetVersions : new Map([...assetVersions, [release.versionId, release.appRoot]]))
        if (release.appRoot === currentRoot) {
          currentVersion = release.versionId
          send('SAME_ROOT')
          return run.resolve(replaced())
        }
        advance(run, child ? 'PREPARED' : 'NO_CHILD')
      } catch (error) { fail(run, 'PREPARE_FAILED', error) }
    }),
    // 95eef79b: the new child is listening and ready before the old one stops, so the public port is never unanswered.
    // CANNOT_SHARE = the port or the assets could not be shared (a child before 95eef79b): stop-then-start instead.
    shareAssetVersion: step(async run => {
      run.old = child
      run.assetKey = run.release.versionId ?? Date.now().toString(36)
      // Either child may answer any request while both listen: the old one must resolve the new ?v= assets
      // (the new one gets the old ones through assetCatalog()). No ack = a child that cannot share them.
      advance(run, await shareAssetVersion(run.old, run.assetKey, run.release.appRoot) ? 'SHARED' : 'CANNOT_SHARE')
    }),
    launchCandidate: step(async run => {
      try { run.candidate = await launch(run.release.appRoot, run.release.versionId, true, run.assetKey) }
      catch (error) {
        run.signal.throwIfAborted()
        if (error.message === 'GATEWAY_PORT_NOT_SHARED') return send('CANNOT_SHARE')
        // The old child kept serving throughout: nothing to roll back, adopt or recover.
        return fail(run, 'CANDIDATE_FAILED', ['READY_TIMEOUT', 'READY_PROBE_FAILED'].includes(error?.code)
          ? error : new Error('GATEWAY_REPLACE_ROLLED_BACK', { cause: error }))
      }
      advance(run, 'CANDIDATE_READY')
    }),
    writeAdoption: step(async run => {
      const next = run.candidate.next
      try {
        // The record the old child was serving under, written back if the candidate dies after the new one is written.
        const restore = adoptionPath ? await readAdoption().catch(() => null) ?? record(run.previousVersion, null) : null
        try {
          run.signal.throwIfAborted()
          if (adoptionPath) await writeAdoption(adoptionPath, record(run.release.versionId, run.previousVersion))
          run.signal.throwIfAborted()
        } catch (error) {
          await stopChild(next).catch(() => {})
          run.signal.throwIfAborted()
          throw new Error('GATEWAY_REPLACE_ROLLED_BACK', { cause: error })
        }
        // A candidate that exited during the write must not be committed: the old child would be retired with no listener left.
        // ADOPTED commits and starts closing the old child with no await between, so this one check covers both.
        if (next.exitCode !== null || next.signalCode !== null || !live.has(next)) {
          await stopChild(next).catch(() => {})
          const exited = new Error('GATEWAY_START_FAILED')
          if (adoptionPath) {
            try { await writeAdoption(adoptionPath, restore) }
            catch (restoreError) { throw new AggregateError([exited, restoreError], 'GATEWAY_REPLACE_AND_ROLLBACK_FAILED') }
          }
          run.signal.throwIfAborted()
          throw new Error('GATEWAY_REPLACE_ROLLED_BACK', { cause: exited })
        }
      } catch (error) { return fail(run, 'ADOPT_FAILED', error) }
      send('ADOPTED')
    }),
    commitCandidate: () => commit(op.candidate),
    // The old gateway cannot veto its replacement (Owner 2026-11-08): stopChild always ends it (SIGKILL after the 5 s drain).
    stopOld: step(async run => {
      await stopChild(run.old).catch(() => {})
      adopted(run)
      advance(run, 'OLD_STOPPED')
      run.resolve(replaced())
    }),
    // Fallback when the port cannot be shared: stop the old gateway, then start the new one (a short no-listener gap).
    stopServing: step(async run => {
      await stop().catch(() => {})
      advance(run, 'SERVING_STOPPED')
    }),
    startReplacement: step(async run => {
      try {
        run.signal.throwIfAborted()
        await startAt(run.release.appRoot, run.release.versionId)
        run.signal.throwIfAborted()
        if (adoptionPath) await writeAdoption(adoptionPath, record(run.release.versionId, run.previousVersion))
      } catch (error) {
        if (run.signal.aborted) throw error
        if (['READY_TIMEOUT', 'READY_PROBE_FAILED'].includes(error?.code)) {
          adopted(run)
          let failure = error
          try { if (adoptionPath) await writeAdoption(adoptionPath, record(currentVersion, run.previousVersion)) }
          catch (writeError) { failure = writeError }
          send('READY_FAILED', error)
          return run.reject(failure)
        }
        run.errors = [error]
        try { await stop() } catch (stopError) { run.errors.push(stopError) }
        if (run.signal.aborted) throw new AggregateError([...run.errors, run.signal.reason], 'GATEWAY_REPLACE_AND_ROLLBACK_FAILED')
        return send('REPLACE_FAILED')
      }
      adopted(run)
      advance(run, 'REPLACED')
      run.resolve(replaced())
    }),
    startPrevious: step(async run => {
      try {
        run.signal.throwIfAborted()
        if (run.previousVersion) await prepare(run.previousVersion, run.signal)
        await startAt(run.previousRoot, run.previousVersion)
      } catch (rollbackError) {
        send(['READY_TIMEOUT', 'READY_PROBE_FAILED'].includes(rollbackError?.code) ? 'RESTORE_READY_FAILED' : 'RESTORE_FAILED', rollbackError)
        return run.reject(new AggregateError([...run.errors, rollbackError], 'GATEWAY_REPLACE_AND_ROLLBACK_FAILED'))
      }
      send('RESTORED')
      run.reject(run.errors.length > 1 ? new AggregateError(run.errors, 'GATEWAY_REPLACE_ROLLED_BACK')
        : new Error('GATEWAY_REPLACE_ROLLED_BACK', { cause: run.errors[0] }))
    }),
    recover: event => recovery.lost(event.error),
    closeAll: () => { recovery.close(); op?.controller.abort() },
  }
  runner = createRunner(machine, { actions: steps })
  const start = async () => {
    if (closed()) throw new Error('GATEWAY_CLOSED')
    if (busy()) throw new Error('GATEWAY_UPDATE_IN_PROGRESS')
    const run = operation()
    send('START')
    return run.done
  }
  const close = async () => {
    send('CLOSE')
    const failed = (await Promise.allSettled([...live].map(stopChild))).find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }
  const replace = async versionId => {
    if (closed()) throw new Error('GATEWAY_CLOSED')
    if (busy()) throw new Error('GATEWAY_UPDATE_IN_PROGRESS')
    if (work() === 'unread') throw new Error('GATEWAY_NOT_INITIALIZED')
    const run = operation({ versionId, previousRoot: currentRoot, previousVersion: currentVersion })
    send('REPLACE')
    return run.done
  }
  return { start, close, replace, get versionId() { return currentVersion },
    get address() { return address }, get pid() { return child?.pid ?? null } }
}
