import { rm } from 'node:fs/promises'
import { createCallBridgeServer, listenCallBridge } from '../call-bridge-server.mjs'
import { createDiagnosticsAdminServer } from '../diagnostics.mjs'
import { cloudflareAccessAuthorizer } from '../cloudflare-access.mjs'
import { isLocalHostname } from '../server-address.mjs'
import { writeHarnessConfig } from '../harness-config.mjs'
import { createRunner } from '../diagrams/runner.mjs'
import applyRetryMachine from './notifications-apply-retry.machine.json' with { type: 'json' }

// Feature settings own their listeners/configuration. They do not own Bot delivery state.
export function createApplicationFeatures({ recoveryDelayMs = 30_000, services, aiterm, home, callBridgeHeaders, environment = process.env, notify, configureHarnessConfig = writeHarnessConfig, usageContext = () => undefined }) {
  const { bots, messenger, settings, diagnostics, notifications, transport } = services
  const setError = async (id, error, epoch) => {
    if (settings.configurationState) {
      if (!error) return
      try { await settings.setError(id, error, { epoch, usageContext: usageContext('settings.setError') }) }
      catch (failure) { if (failure.code !== 'USAGE_SETTINGS_STALE') throw failure }
    } else settings.setError(id, error)
  }
  let cloudflareAuthorize = null
  const configureCloudflare = config => {
    cloudflareAuthorize = config.enabled ? cloudflareAccessAuthorizer(config) : null
  }
  configureCloudflare(settings.configuration('cloudflare'))
  // SEC-049: the Host header is the client's choice. The web gateway names the TCP peer (x-bellteam-peer); a peer outside
  // the local networks is never the Owner by Host alone. Seats in the container are judged like any local peer (a131: they can sudo).
  // No peer header: a direct caller of the private socket or a gateway older than this contract, judged as before.
  const authMode = request => {
    if (!cloudflareAuthorize) return 'local'
    const host = new URL(`http://${request.headers.host}`).hostname
    if (!isLocalHostname(host)) return 'cloudflare'
    const peer = request.headers['x-bellteam-peer']
    return typeof peer === 'string' && !isLocalHostname(peer) ? 'cloudflare' : 'local'
  }
  let adminServer = null
  const callBridgeSocket = environment.BELLTEAM_CALL_BRIDGE_SOCKET
  let closeCallBridge = null
  const closeServer = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  const configureDiagnostics = async config => {
    if (adminServer) { await closeServer(adminServer); adminServer = null }
    if (!config.enabled) return
    const next = createDiagnosticsAdminServer({ diagnostics, key: config.key })
    await new Promise((resolve, reject) => {
      next.once('error', reject)
      next.listen(Number(environment.BELLTEAM_ADMIN_PORT ?? 4182), '0.0.0.0', resolve)
    })
    adminServer = next
  }
  const configureCalls = async config => {
    await closeCallBridge?.()
    closeCallBridge = null
    // 2026-11-28: no bearer on disk; a file an older version wrote is removed.
    if (callBridgeHeaders) await rm(callBridgeHeaders, { force: true })
    if (config.enabled) {
      if (callBridgeSocket) closeCallBridge = await listenCallBridge(createCallBridgeServer({ bots, messenger }), callBridgeSocket)
    }
    await configureHarnessConfig(bots, home, { aiterm: async () => aiterm, callBridge: config })
  }
  // A relay that answered badly or not at all at start is usually back soon, and the saved setting stays on: reapply it through the ordinary configure
  // (backoff 30 s to 5 min) until it works or the Owner saves a new value (a new epoch ends this). Only a relay answer that may be transient counts.
  const transient = new Set(['PUSH_RELAY_RESPONSE_INVALID', 'PUSH_RELAY_CONNECTION_FAILED'])
  // A retry that meets a module exchange or another save in progress is refused for the moment only.
  const busy = new Set(['PUSH_CONFIGURATION_BUSY', 'PUSH_NOT_ACCEPTING'])
  const recoveries = new Set()
  const retry = createRunner(applyRetryMachine, { guards: { superseded: ({ superseded }) => superseded } })
  const recover = (id, epoch, code, delay = recoveryDelayMs) => {
    const timer = setTimeout(async () => {
      recoveries.delete(timer)
      const state = settings.configurationState?.(id)
      retry.send({ type: 'ELAPSED', superseded: state?.epoch !== epoch })
      if (retry.value !== 'applying') return
      try { await notifications.configure(state?.configuration ?? settings.configuration(id)) } catch (error) {
        retry.send({ type: transient.has(error.code) || busy.has(error.code) ? 'FAILED_TRANSIENT' : 'FAILED_OTHER' })
        if (retry.value === 'waiting') recover(id, epoch, code, Math.min(delay * 2, 5 * 60_000))
        return
      }
      retry.send({ type: 'APPLIED' })
      // Only the initialization error of this saved setting goes (same epoch, same code); a newer error or an edited setting stays.
      // A usage module older than this body refuses the unknown key; the function is already back, so a refusal is only logged and never reaches the process.
      try { await setError(id, { code, recovered: true }, epoch) } catch (failure) { process.stderr.write(`BellTeam: ${id}の復旧を設定へ反映できませんでした (${failure?.code ?? 'UNKNOWN'})\n`) }
      process.stderr.write(`BellTeam: ${id}を自動で再適用しました\n`)
    }, delay)
    timer.unref?.()
    recoveries.add(timer)
  }
  const initialize = async () => {
    const initial = [['diagnostics', configureDiagnostics], ['callBridge', configureCalls], ['notifications', value => notifications.initialStatus ? notifications.initialStatus() : notifications.configure(value)]]
    for (const [id, apply] of initial) {
      const state = settings.configurationState?.(id)
      try { await apply(state?.configuration ?? settings.configuration(id)) }
      catch (error) {
        await setError(id, error, state?.epoch)
        process.stderr.write(`BellTeam: ${id}の設定を反映できませんでした\n`)
        // A relay that is not reachable yet at Body start (BugHub 593f17c0: the first check, 13 s after start, never reached the relay's host) is retried below and reported by the notifications module itself (SERVER_PUSH_UNAVAILABLE on every failed try); a second row for the same try would only count Body starts.
        const retried = id === 'notifications' && transient.has(error.code)
        if (!retried) await diagnostics.record({ code: 'SERVER_FEATURE_CONFIGURATION_FAILED', module: 'server', diagnostic_log: id })
        else {
          retry.send({ type: 'START_FAILED_TRANSIENT' })
          recover(id, state?.epoch, error.code)
        }
      }
    }
    settings.onChange = async (id, config, { epoch } = {}) => {
      await setError(id, null, epoch)
      try {
        if (id === 'cloudflare') configureCloudflare(config)
        if (id === 'diagnostics') await configureDiagnostics(config)
        if (id === 'callBridge') {
          await configureCalls(config)
          // CLIは起動時にMCP登録を読む。現在のターンを終えたら閉じ、次の配送で新しい登録を読む。
          // ターン終了は待たない。保存を流したBot自身のターンは保存の結果が返るまで終わらない。
          // 席の有無はpty_listを1回で読む。Botごとに読むと人数分のtmux起動（140人で約50秒）が保存の返事に乗り、60秒の期限へ近づく。
          const running = await transport.runningBots([...bots.values()], { liveOnly: true })
          for (const bot of bots.values()) {
            if (!running.has(bot.id)) continue
            // 席を閉じられなかったのはその席の状態（ターンの結末が不明など）で、設定の失敗ではない。設定は保存・反映済みで、
            // その席は次のcloseIdle/再起動で新しい登録を読むので、設定のerror（「再度保存してください」）には書かず診断に残す。
            transport.stopForConfiguration(bot).catch(async error => {
              process.stderr.write(`BellTeam: 通話設定をメンバーへ反映できませんでした (${bot.id})\n`)
              await diagnostics.record({ code: 'SERVER_CALL_CONFIGURATION_FAILED', module: 'server', diagnostic_log: error.code ?? 'CALL_CONFIGURATION_FAILED' })
            }).catch(error => process.stderr.write(`BellTeam: 通話設定の失敗を記録できませんでした (${error.code ?? 'UNKNOWN'})\n`))
          }
        }
        if (id === 'notifications') await notifications.configure(config)
        if (id === 'routing' && services.conversationUsageChanged) {
          const state = settings.routingState()
          const result = await services.conversationUsageChanged(state)
          if (result?.applied !== true || result.epoch !== state.epoch) {
            throw Object.assign(new Error('CONVERSATION_ROUTING_APPLY_FAILED'), { code: 'CONVERSATION_ROUTING_APPLY_FAILED' })
          }
        }
        if (id === 'thinkingDisplay') services.machineStream?.displayChanged()
        // opencode-seat.md "switch turned off": execution closes the idle credit seats (busy ones after their turn).
        // Not awaited: the save answers when the files are written, and an unreachable terminal never holds it (F3).
        if (id === 'openCodeCredit') {
          services.releaseRateLimitWait?.()
          Promise.resolve(services.transport?.openCodeCreditChanged?.(config.enabled))
            .catch(() => diagnostics.record({ code: 'SERVER_FEATURE_CONFIGURATION_FAILED', module: 'server', diagnostic_log: id }))
            .catch(() => {})
        }
      } catch (error) {
        await setError(id, error, epoch)
        throw error
      } finally {
        notify({ type: 'settings', featureId: id })
      }
    }
  }
  const close = async () => {
    for (const timer of recoveries) clearTimeout(timer)
    recoveries.clear()
    if (adminServer) await closeServer(adminServer)
    await closeCallBridge?.()
  }
  return { authMode, authorize: request => authMode(request) === 'local' || (cloudflareAuthorize?.(request) ?? false), initialize, close }
}
