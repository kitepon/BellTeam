export { createConversationAssembly } from './conversation-assembly.mjs'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BotRegistry } from './bot-registry.mjs'
import { restoreBotEnvironmentsInBackground } from './bot-environment.mjs'
import { OwnerProfile } from './owner-profile.mjs'
import { UserRules } from './user-rules.mjs'
import { runtimeHome } from './runtime-home.mjs'
import { createUsageAssembly } from './usage-assembly.mjs'
import { createModuleChildExitReporter } from './module-child-exit-reporter.mjs'
import { createModuleExchangeMutex } from './module-exchange-mutex.mjs'
import { createUsageParentEffects } from './usage-parent-effects.mjs'
import { defaultCallBridgeMcpUrl } from './distribution-profile.mjs'
import { SeatRuntime } from './seat-runtime.mjs'
import { createPersonalMcpStore } from './personal-mcp-store.mjs'
import { LiveModelCatalog } from './model-catalog.mjs'
import { AitermClient } from './aiterm-client.mjs'
import { MEMBER_HARNESSES } from './members/harnesses.mjs'
export { createExecutionAssembly } from './execution-assembly.mjs'
export { createDiagnosticsProcess } from './diagnostics-process.mjs'
export { createWorkGraphProcess } from './work-graph-process.mjs'
export { createDiagramViewProcess } from './diagram-view-process.mjs'
export { createLatticeProcess } from './lattice-process.mjs'
export { createApprovalBoxExtensionProcess } from './approval-box-parent-process.mjs'
export { createAuthMediationProcess } from './auth-mediation-process.mjs'
export { createSeatClonesProcess } from './seat-clones-process.mjs'
export { createTerminalsCore } from './terminals/core.mjs'

const appRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const home = runtimeHome()
const root = process.env.BELLTEAM_ROOT ?? '/srv/bellteam'
const configPath = process.env.BELLTEAM_BOTS_CONFIG ?? join(appRoot, 'config/bots.json')
// Supervisorと5CLIは同じnative入口を使う。通常18ツールの入口では停止を提供できない。
// 登録の読取失敗を通常入口へのfallbackで隠さず、起動時に返す。
export const moduleChildExitReporter = createModuleChildExitReporter()
export const personalMcpStore = createPersonalMcpStore({ root })
export const seatRuntime = new SeatRuntime({ root, home, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, personalMcps: () => personalMcpStore.list() })
// Before anything runs Throughline. A failure keeps the old files, boots on, and retries next boot.
for (const result of await seatRuntime.migrateThroughlineStorage().catch(error => [{ status: 'failed', code: error.code ?? error.message }]))
  if (result.status !== 'nothing' && result.status !== 'kept') console.error('THROUGHLINE_STORAGE_MIGRATION', JSON.stringify(result))
// Scope resolution belongs to the seat too: resolving under UID1001 would
// select a different native state root/socket from the UID1000 CLI hooks.
export const aiterm = await seatRuntime.aitermRegistration()
export const callBridgeHeaders = join(root, 'state/call-bridge/headers')
let usageServices = {}
export const attachUsageServices = services => { usageServices = services }
const usageEffects = createUsageParentEffects({ getServices: () => usageServices,
  getFeatures: () => ({ onChange: usageServices.settings?.onChange }), seatRuntime })
export const exchangeMutex = createModuleExchangeMutex()
export const usageAssembly = createUsageAssembly({ root, seatRuntime, exchangeMutex, onModuleChildExit: moduleChildExitReporter.observe, onModuleRestartLimit: moduleChildExitReporter.observeRestartLimit, getServices: () => usageServices,
  onEffect: (method, params, context) => {
    const conversation = usageServices.conversationAssembly
    const actor = method === 'onboarding.startConversation' ? { kind: 'onboarding', botId: params.botId }
      : ['secret.completed', 'question.answered'].includes(method) ? { kind: 'usage', botId: params.botId, source: method === 'secret.completed' ? 'secret' : 'question' } : null
    return conversation && actor ? conversation.run(actor, () => usageEffects(method, params, context), context) : usageEffects(method, params, context)
  }, onState: () => usageServices.updateCenter?.notify(), environment: {
    ...process.env, BELLTEAM_CALL_BRIDGE_MCP_URL: process.env.BELLTEAM_CALL_BRIDGE_MCP_URL || defaultCallBridgeMcpUrl || '',
  } })
await usageAssembly.initializeSettings()
export const models = new LiveModelCatalog({
  cwd: root,
  client: () => new AitermClient({ ...aiterm, seatProject: root }),
  harnessCli: () => usageAssembly.harnessCli,
  harnesses: MEMBER_HARNESSES,
})
export const settings = usageAssembly.facade.settings
const configure = bots => seatRuntime.configureHarnesses(bots, aiterm, settings.configuration('callBridge'))

export const ownerProfile = new OwnerProfile({ root })
await ownerProfile.initialize()
export const userRules = new UserRules({ root })
await userRules.initialize()

export const bots = new BotRegistry({
  seedPath: configPath,
  botsRoot: join(root, 'bots'),
  stateRoot: join(root, 'state/bots'),
  projectCall: (method, params) => seatRuntime.membersProject(method, params),
  jobTitleDirectory: userRules.directory,
  models,
  onChange: configure,
  migrateV8: false,
})
await bots.initialize()
await Promise.all([
  mkdir(join(root, 'state'), { recursive: true }),
  mkdir(join(root, 'logs'), { recursive: true }),
  mkdir(join(root, 'shared', 'tools'), { recursive: true }),
])
await seatRuntime.removeClaudeCopies(bots)
// setup.shは背景で走らせ、listenと/healthzを待たせない。席の起動だけがAitermClient.launchOptionsで待つ。
export const botEnvironments = restoreBotEnvironmentsInBackground(bots, { seatCommands: true })
await configure(bots)

