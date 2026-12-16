import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApplicationRuntime } from '../src/application-runtime.mjs'
import { createConversationAssembly } from '../src/conversation-assembly.mjs'
import { FeatureSettings } from '../src/feature-settings.mjs'
import { BotRegistry } from '../src/bot-registry.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'
import { createSyntheticNotificationsProcess } from './helpers/notifications-process.mjs'

// Live bug 2026-12-16: the host's notices went out without a conversation context (CONVERSATION_CONTEXT_REQUIRED), leaving told:false forever.
test('process-wait notices reach the conversation sender through the scheduler context of the real assembly', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'process-wait-notice-')), children = []
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'state'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [{ id: 'bot-fixture', name: 'Fixture', harness: 'codex', session: 'bot-fixture', project: join(root, 'bots/bot-fixture') }] }))
  const bots = new BotRegistry({ seedPath, botsRoot: join(root, 'bots') }), settings = new FeatureSettings({ root, environment: {} })
  const ownerProfile = new OwnerProfile({ root }), userRules = new UserRules({ root })
  for (const value of [bots, settings, ownerProfile, userRules]) await value.initialize()
  const runtime = await createApplicationRuntime({ root, appRoot: new URL('../', import.meta.url).pathname, home: join(root, 'home'),
    environment: { BELLTEAM_WEB_PORT: '0', BELLTEAM_INTERNAL_PORT: '0', BELLTEAM_REMOTE_SEAT_PORT: '0' },
    client: { async call() { return { content: [{ type: 'text', text: '(セッション無し)' }] } }, async close() {} },
    bootstrap: { bots, settings, ownerProfile, userRules, refreshGlobalInstructions: async () => {}, aiterm: { command: 'synthetic', args: [] },
      createNotificationsProcess: createSyntheticNotificationsProcess,
      createConversationAssembly: options => createConversationAssembly({ ...options,
        prepareRelease: async versionId => ({ versionId, appRoot: `/run/bellteam-maintenance/conversation/releases/${versionId}/payload` }),
        spawnProcess: (_entry, args, options) => {
          const child = spawn(process.execPath, [new URL('./fixtures/conversation-channel-child.mjs', import.meta.url).pathname, root, args[0]], options)
          children.push(child); return child
        } }),
    } })
  t.after(() => runtime.close())
  for (const producer of ['scheduler', 'selfTurns', 'seatTurns', 'idleSessions']) if (runtime.services[producer]) runtime.services[producer].start = () => {}
  await runtime.start()
  await runtime.services.processWaits.messenger.sendmessage({ from: 'scheduler', target: 'bot-fixture', message: 'process wait notice' })
  await runtime.close()
})
