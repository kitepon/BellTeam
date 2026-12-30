import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApplicationRuntime } from '../src/application-runtime.mjs'
import { createConversationAssembly } from '../src/conversation-assembly.mjs'
import { FeatureSettings } from '../src/feature-settings.mjs'
import { BotRegistry } from '../src/bot-registry.mjs'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'
import { createSyntheticNotificationsProcess } from './helpers/notifications-process.mjs'

// Acceptance 2026-12-30: the "cleanup is blocked" notice went out without a context and as 'scheduler', so the Owner never got it and told stayed null.
test('the blocked-cleanup notice reaches a Bot conversation the Owner can open, and is recorded as told', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'retention-notice-')), children = []
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'state/retention'), { recursive: true })
  // move mode with a NAS nobody set up: the start-up run is blocked and must say so.
  await writeFile(join(root, 'state/retention/policy.json'), JSON.stringify({ version: 1, mode: 'move', destination: 'nas', days: {} }))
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
  const status = async () => { try { return JSON.parse(await readFile(join(root, 'state/retention/status.json'), 'utf8')) } catch { return null } }
  let seen = null
  for (let i = 0; i < 100 && !(seen = await status()); i++) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(seen?.blocked, 'not_configured')
  assert.equal(seen.told, 'not_configured')
  const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())
  const rows = (await Promise.all(files.map(entry => readFile(join(entry.parentPath, entry.name), 'utf8')))).join('\n').split('\n')
  const notices = rows.filter(line => line.includes('古いデータの整理が止まっています'))
  assert.equal(notices.length, 1)
  assert.match(notices[0], /"from":"bot-fixture".*"target":"user"/u)
  // Told once per reason: the next start is not due, and a forced day later is covered by retention.test.mjs.
  await runtime.close()
})
