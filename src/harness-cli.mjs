// a451: the one fact "which AI CLI is installed, which version" (docs/architecture/modules/usage/harness-cli.md).
// The box answers through two parent effects (probe / install); this class holds the answers, queues presses and says it in plain words.
// Nothing here is written to disk: the facts are on the box and a probe re-reads them.
import { CLI_IDS, INSTALL_IDS, cliNotice } from './usage/harness-cli-notice.mjs'
import { message } from './usage/messages.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'
import { createRunner } from './diagrams/runner.mjs'
import installMachine from './cli-install.machine.json' with { type: 'json' }
export { CLI_IDS, cliNotice }
const REASON = {
  CLI_INSTALL_NETWORK: message('cli.reason.network'),
  CLI_INSTALL_TIMEOUT: message('cli.reason.timeout'),
  CLI_INSTALL_UNSUPPORTED: message('onboarding.installUnsupported'),
  CLI_INSTALL_FAILED: message('cli.reason.failed'),
}
// A body that does not know the effects refuses them in one of these ways (Molly: ship order body first, then usage).
const UNSUPPORTED = new Set(['USAGE_IPC_INVALID', 'USAGE_EFFECT_UNSUPPORTED', 'USAGE_EFFECT_RESULT_INVALID', 'USAGE_EFFECT_INVALID'])
export const LABEL = message('cli.label.install')
const PARENT_ASKED = INSTALL_IDS.filter(id => HARNESS_TABLE[id].probedByParent)

const factValid = fact => fact && typeof fact === 'object' && typeof fact.installed === 'boolean'
  && (fact.version === null || typeof fact.version === 'string') && ['user', 'image', null].includes(fact.source)
const errorCode = error => UNSUPPORTED.has(error?.code) ? 'CLI_INSTALL_UNSUPPORTED' : Object.hasOwn(REASON, error?.code) ? error.code : 'CLI_INSTALL_FAILED'

export class HarnessCli {
  #facts = new Map()
  #machines = new Map()
  #errors = new Map()
  #listeners = new Set()
  #running = new Map()
  #last = new Map()
  #queue = Promise.resolve()
  #supported = true
  #probe
  #install
  #onChange

  constructor({ probe, install, onChange = () => {} }) { this.#probe = probe; this.#install = install; this.#onChange = onChange }

  // false once the body proved it cannot probe or install: usage then says nothing new (the window and the install objects are absent).
  get supported() { return this.#supported }

  #machine(id) {
    let machine = this.#machines.get(id)
    if (!machine) this.#machines.set(id, machine = createRunner(installMachine))
    return machine
  }

  #busy(id) { return this.#machine(id).value.press === 'running' }

  state(id) {
    const { presence, press } = this.#machine(id).value
    if (presence !== 'absent') return presence
    return { idle: 'not_installed', running: 'installing', failed: 'failed' }[press]
  }

  get(id) {
    const fact = this.#facts.get(id)
    return { harness: id, state: this.state(id), version: fact?.version ?? null, source: fact?.source ?? null, busy: this.#busy(id) }
  }

  list() { return Object.fromEntries(INSTALL_IDS.filter(id => !PARENT_ASKED.includes(id) || this.#facts.has(id)).map(id => [id, this.get(id)])) }
  notice(id) { return cliNotice(id, this.state(id)) }
  // Readiness for refusals: only a known absent CLI refuses; checking and a body that cannot tell let the old path run.
  absent(id) { return this.#supported && ['not_installed', 'installing', 'failed'].includes(this.state(id)) }

  // The `install` object of the app contract (every sentence is fixed here so the four apps say the same words).
  view(id) { return (!this.#supported || PARENT_ASKED.includes(id)) && !this.#facts.has(id) ? null : this.#build(id) }

  #build(id) {
    const now = this.get(id), error = this.#errors.get(id) ?? null
    const reason = error ? REASON[error] : ''
    const text = now.state === 'checking' ? message('cli.state.checking')
      : now.state === 'not_installed' ? message('cli.state.notInstalled')
        : now.state === 'installing' ? message('cli.state.installing')
          : now.state === 'failed' ? message('cli.state.failed', { reason })
            : now.busy ? message('cli.state.busy')
              : error ? message('cli.state.previousFailed', { reason })
                : now.source === 'image' ? message('cli.state.installedImage', { version: now.version })
                  : message('cli.state.installed', { version: now.version })
    const action = now.busy || now.state === 'checking' ? null : 'install'
    return { state: now.state, version: now.version, source: now.source, busy: now.busy,
      lastError: error ? { code: error, message: reason } : null, message: text, action, label: action ? LABEL : null }
  }

  watch(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener) }

  #emit(id) {
    const value = this.get(id), key = JSON.stringify([value, this.#errors.get(id) ?? null])
    if (this.#last.get(id) === key) return
    this.#last.set(id, key)
    try { this.#onChange(value) } catch {}
    for (const listener of this.#listeners) { try { listener(value) } catch {} }
  }

  // Asks the box. A probe that cannot be answered leaves the fact as it was; one that proves the body cannot answer ends the feature.
  async recheck(id, { quiet = false } = {}) {
    try {
      const fact = await this.#probe(id)
      if (!factValid(fact)) throw Object.assign(new Error('CLI_PROBE_INVALID'), { code: 'USAGE_EFFECT_RESULT_INVALID' })
      this.#facts.set(id, { version: fact.version, source: fact.source })
      this.#machine(id).send({ type: fact.installed ? 'FOUND' : 'MISSING' })
    } catch (error) {
      if (UNSUPPORTED.has(error?.code)) this.#supported = false
    }
    if (!quiet) this.#emit(id)
    return this.get(id)
  }

  // Older bodies cannot dispatch an Antigravity or OpenCode probe. The capable parent asks for it from Settings.
  probeAll() { return Promise.all(CLI_IDS.filter(id => !PARENT_ASKED.includes(id)).map(id => this.recheck(id))) }

  // The press: queued one at a time; the same press on the same AI while it runs returns the same work.
  install(id) {
    if (this.#running.has(id)) return this.#running.get(id)
    this.#machine(id).send({ type: 'PRESS' })
    this.#errors.delete(id)
    this.#emit(id)
    const work = this.#queue.then(async () => {
      try { await this.#install(id) }
      catch (error) {
        const code = errorCode(error)
        if (code === 'CLI_INSTALL_UNSUPPORTED') this.#supported = this.#facts.has(id)
        this.#errors.set(id, code)
      }
      await this.recheck(id, { quiet: true })
      this.#machine(id).send({ type: this.#errors.has(id) ? 'FAILED' : 'SUCCEEDED' })
      this.#emit(id)
      return this.#build(id)
    })
    this.#queue = work.catch(() => {})
    this.#running.set(id, work)
    void work.finally(() => this.#running.delete(id))
    return work
  }
}
