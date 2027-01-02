import { randomUUID } from 'node:crypto'
import { message } from './messages.mjs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { writeAtomic } from '../json-file.mjs'
import { HARNESS_TABLE } from '../members/harness-table.mjs'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value, names) => object(value) && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key))
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value)
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 200 && !value.includes('\0')
// The choices are the table's background rows; a stored selection of any CLI row (Antigravity: host agy acp) stays readable.
export const backgroundHarnesses = Object.keys(HARNESS_TABLE).filter(id => HARNESS_TABLE[id].background)
const messages = {
  BACKGROUND_AGENT_INPUT_INVALID: message('backgroundAgent.inputInvalid'),
  BACKGROUND_AGENT_HARNESS_INVALID: message('backgroundAgent.harnessInvalid'),
  BACKGROUND_AGENT_MODEL_INVALID: message('backgroundAgent.modelInvalid'),
  BACKGROUND_AGENT_MODEL_UNAVAILABLE: message('backgroundAgent.modelUnavailable'),
  BACKGROUND_AGENT_EFFORT_INVALID: message('backgroundAgent.effortInvalid'),
  BACKGROUND_AGENT_REVISION_CONFLICT: message('backgroundAgent.revisionConflict'),
  BACKGROUND_AGENT_MODELS_UNAVAILABLE: message('backgroundAgent.modelsUnavailable'),
  BACKGROUND_AGENT_UNAVAILABLE: message('backgroundAgent.unavailable'),
  BACKGROUND_AGENT_STATE_INVALID: message('backgroundAgent.stateInvalid'),
  BACKGROUND_AGENT_STATE_FAILED: message('backgroundAgent.stateFailed'),
  BACKGROUND_AGENT_APPLY_FAILED: message('backgroundAgent.applyFailed'),
}
export const backgroundAgentError = (code, status = 400) => Object.assign(new Error(messages[code] ?? code), { code, status })
export function backgroundSelectionValid(value) {
  return exact(value, ['harness', 'model', 'reasoningEffort']) && HARNESS_TABLE[value.harness]?.runsCli === true
    && text(value.model) && typeof value.reasoningEffort === 'string' && value.reasoningEffort.length <= 50 && !value.reasoningEffort.includes('\0')
}
export function backgroundRecordValid(value) {
  return exact(value, ['revision', 'selection']) && (value.revision === null && value.selection === null
    || uuid(value.revision) && backgroundSelectionValid(value.selection))
}
export function backgroundInputValid(value) {
  return exact(value, ['expectedRevision', 'harness', 'model', 'reasoningEffort'])
    && (value.expectedRevision === null || uuid(value.expectedRevision))
    && text(value.harness) && text(value.model) && typeof value.reasoningEffort === 'string'
    && value.reasoningEffort.length <= 50 && !value.reasoningEffort.includes('\0')
}
export function backgroundModelsValid(value) {
  return Array.isArray(value) && value.length > 0 && new Set(value.map(model => model?.id)).size === value.length
    && value.every(model => exact(model, ['id', 'efforts']) && text(model.id)
      && Array.isArray(model.efforts) && model.efforts.every(text))
}

export class BackgroundAgentSettings {
  constructor({ root, models, probe = async () => ({ refused: false }), onChange = async () => {} }) {
    this.path = join(root, 'shared/tools/bellteam-settings/background-agent.json')
    this.models = models
    this.probe = probe
    this.onChange = onChange
    this.record = { revision: null, selection: null }
    this.error = null
    this.unknown = false
    this.pending = Promise.resolve()
  }

  async initialize() {
    let value
    try { value = JSON.parse(await readFile(this.path, 'utf8')) }
    catch (error) {
      if (error.code !== 'ENOENT') this.error = backgroundAgentError(error instanceof SyntaxError ? 'BACKGROUND_AGENT_STATE_INVALID' : 'BACKGROUND_AGENT_STATE_FAILED', 500)
      return
    }
    const { schema, ...record } = value ?? {}
    // A newer version's choice, left after a rollback: read as "not chosen", say so, and leave the file until the Owner chooses again.
    if (schema === 'bellteam.background-agent-settings.v1' && uuid(record.revision) && text(record.selection?.harness) && !Object.hasOwn(HARNESS_TABLE, record.selection.harness)) {
      this.unknown = true
      return
    }
    if (schema !== 'bellteam.background-agent-settings.v1' || !backgroundRecordValid(record) || record.selection === null) {
      this.error = backgroundAgentError('BACKGROUND_AGENT_STATE_INVALID', 500)
      return
    }
    this.record = record
  }

  configuration() {
    if (this.error) throw this.error
    return structuredClone(this.record)
  }

  projection() {
    return this.error ? { backgroundAgentError: this.error.code } : { backgroundAgent: this.configuration(), ...(this.unknown ? { backgroundAgentUnknown: true } : {}) }
  }

  update(input) {
    const run = async () => {
      if (!backgroundInputValid(input)) throw backgroundAgentError('BACKGROUND_AGENT_INPUT_INVALID')
      if (!backgroundHarnesses.includes(input.harness)) throw backgroundAgentError('BACKGROUND_AGENT_HARNESS_INVALID')
      const current = this.configuration()
      if (input.expectedRevision !== current.revision) throw backgroundAgentError('BACKGROUND_AGENT_REVISION_CONFLICT', 409)
      let models
      try { models = await this.models(input.harness) }
      catch { throw backgroundAgentError('BACKGROUND_AGENT_MODELS_UNAVAILABLE', 503) }
      if (!backgroundModelsValid(models)) throw backgroundAgentError('BACKGROUND_AGENT_MODELS_UNAVAILABLE', 503)
      const model = models.find(model => model.id === input.model)
      if (!model) throw backgroundAgentError('BACKGROUND_AGENT_MODEL_INVALID')
      if (model.efforts.length ? !model.efforts.includes(input.reasoningEffort) : input.reasoningEffort !== '') throw backgroundAgentError('BACKGROUND_AGENT_EFFORT_INVALID')
      const selection = { harness: input.harness, model: input.model, reasoningEffort: input.reasoningEffort }
      if (current.selection && Object.keys(selection).every(key => selection[key] === current.selection[key])) return current
      // Only an explicit refusal keeps the previous choice; a missing, rejected or failing probe saves as before (older parent).
      let refused = false
      try { refused = (await this.probe(selection))?.refused === true } catch {}
      if (refused) throw backgroundAgentError('BACKGROUND_AGENT_MODEL_UNAVAILABLE')
      const record = { revision: randomUUID(), selection }
      try {
        await mkdir(dirname(this.path), { recursive: true })
        await writeAtomic(this.path, { schema: 'bellteam.background-agent-settings.v1', ...record })
      } catch { throw backgroundAgentError('BACKGROUND_AGENT_STATE_FAILED', 500) }
      this.record = record
      this.unknown = false
      try { await this.onChange(this.configuration()) }
      catch { throw backgroundAgentError('BACKGROUND_AGENT_APPLY_FAILED', 500) }
      return this.configuration()
    }
    const result = this.pending.then(run, run)
    this.pending = result.catch(() => {})
    return result
  }
}
