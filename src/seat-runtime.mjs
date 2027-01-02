import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createSeatProcessRunner } from './seat-process.mjs'
import { readImageBytes } from './message-assets.mjs'
import { createSeatStreamRunner } from './seat-stream.mjs'
import { validateMembersProjectRequest } from './members-project-files.mjs'
import { createMemoryProcess } from './memory-process.mjs'

export const SEAT_PROJECT_METHODS = ['ensureRoot', 'claim', 'initialize', 'remove']
export const SEAT_MEMORY_METHODS = ['initialize', 'ensureScope', 'remember', 'reviseMemory', 'pinMemory', 'consolidateGrowth', 'recallMemory', 'recordKnowledge', 'searchKnowledge', 'rebuildKnowledgeIndex']
const projects = bots => [...bots.values()].map(({ id, project }) => ({ id, project }))
// The Body's Code Mode switch (codemode.md); the seat process has its own environment, so it travels in the request.
const codemodeSwitch = () => process.env.BELLTEAM_CODEMODE === 'off' ? { codemode: 'off' } : {}

// Short-lived seat operations. No server environment or configuration document
// is sent to the child; each request supplies only its operation's inputs.
export class SeatRuntime {
  #harnessConfiguration = Promise.resolve()
  #registration = null // failures of the last completed configure-harnesses pass
  #registrationListener = null

  constructor({ root, home, run = createSeatProcessRunner(root, { environment: 'base' }),
    stream = createSeatStreamRunner(root, { environment: 'base' }), onModuleRestartLimit, personalMcps = () => [] }) {
    this.personalMcps = personalMcps // the Owner's personal MCP records; they cross to uid 1000 only inside the stdin JSON of configure-harnesses
    this.root = root
    this.home = home
    this.run = run
    this.stream = stream
    this.memoryModule = createMemoryProcess({ root, run, onModuleRestartLimit })
    this.projectFiles = Object.fromEntries(SEAT_PROJECT_METHODS.map(method =>
      [method, (...args) => this.call('project', { method, args })]))
  }

  async call(action, input, options = {}) {
    const { stdout, stderr } = await this.run(process.execPath,
      [fileURLToPath(new URL('./run-seat-runtime.mjs', import.meta.url))], {
        input: JSON.stringify({ action, root: this.root, home: this.home, ...input }),
        ...options,
      })
    // The child's report lines (configureHarnesses etc.) go to the body log; stdout carries only the JSON answer (Z8 lab (4)).
    if (stderr) process.stderr.write(stderr)
    const response = JSON.parse(stdout)
    if (response.error) throw Object.assign(new Error(response.error.message), response.error)
    return response.result
  }

  // Every configure-harnesses pass (boot, members, feature switch, resync) is reported here; a late subscriber gets the last one.
  // write-harness-config is not one: it does not apply the personal MCP entries.
  watchRegistration(listener) {
    this.#registrationListener = listener
    if (this.#registration) listener(this.#registration)
  }

  async #register(pass) {
    let failures = ['MCPと hook の登録を適用できませんでした']
    try {
      const result = await pass
      failures = result?.personalFailures ?? []
      return result
    } finally {
      this.#registration = failures
      this.#registrationListener?.(failures)
    }
  }

  configureHarnesses(bots, aiterm, callBridge) {
    return this.#configureHarnesses('configure-harnesses', bots, aiterm, callBridge)
  }

  aitermRegistration() {
    return this.call('aiterm-registration', {})
  }

  writeHarnessConfig(bots, aiterm, callBridge) {
    return this.#configureHarnesses('write-harness-config', bots, aiterm, callBridge)
  }

  #configureHarnesses(action, bots, aiterm, callBridge) {
    // Bootstrap and feature changes share this owner, including all child hook writers.
    const pending = this.#harnessConfiguration.then(() => {
      const pass = this.call(action, { profiles: projects(bots), aiterm, callBridge: { enabled: callBridge.enabled }, personalMcps: this.personalMcps(), ...codemodeSwitch() })
      return action === 'configure-harnesses' ? this.#register(pass) : pass
    })
    this.#harnessConfiguration = pending.catch(() => {})
    return pending
  }

  membersProject(operation, params) {
    validateMembersProjectRequest(operation, params)
    return this.call('members-project', { operation, params }, { maxBuffer: 16 * 1024 * 1024 + 64 * 1024 })
  }

  configureMembersHarnesses(readBotIds, aiterm, callBridge) {
    const pending = this.#harnessConfiguration.then(async () => {
      const botIds = await readBotIds()
      if (!Array.isArray(botIds) || new Set(botIds).size !== botIds.length
        || botIds.some(id => typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(id)))
        throw Object.assign(new Error('MEMBERS_PROJECT_INVALID'), { code: 'MEMBERS_PROJECT_INVALID' })
      return this.#register(this.call('configure-harnesses', { profiles: botIds.map(id => ({ id, project: join(this.root, 'bots', id) })),
        aiterm, callBridge: { enabled: Boolean(callBridge().enabled) }, personalMcps: this.personalMcps(), ...codemodeSwitch() }))
    })
    this.#harnessConfiguration = pending.catch(() => {})
    return pending
  }

  // Names and kinds of the MCP servers the seat user configured by hand, per harness (no command, env, url or header).
  userToolNames() {
    return this.call('list-user-tools', {})
  }

  migrateThroughlineStorage() {
    return this.call('throughline-storage', {})
  }

  removeClaudeCopies(bots) {
    return this.call('remove-claude-copies', { profiles: projects(bots) })
  }

  memory(registry) {
    return this.memoryModule.memory(registry)
  }

  async readImage(image, maxBytes) {
    if (typeof image?.path !== 'string') return readImageBytes(image, maxBytes)
    const value = await this.call('read-image', { image, maxBytes }, { maxBuffer: Math.ceil(maxBytes * 1.5) + 65536 })
    return Buffer.from(value.data, 'base64')
  }

  writeTemporaryImage(path, bytes) {
    return this.call('write-image', { path, data: bytes.toString('base64') })
  }

  removeTemporaryImage(path) {
    return this.call('remove-image', { path })
  }

  characterSheets(projectPath) {
    return {
      list: botId => this.call('character-sheet-list', { project: projectPath(botId) }),
      open: (botId, file, options) => this.stream(process.execPath,
        [fileURLToPath(new URL('./run-seat-character-sheet.mjs', import.meta.url))], { project: projectPath(botId), file }, options),
    }
  }
}
