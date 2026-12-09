import { randomUUID } from 'node:crypto'
import { message } from './messages.mjs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { writeAtomic } from '../json-file.mjs'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value, names) => object(value) && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key))
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value)

// Defaults match the existing hardcoded values in memory-pressure.mjs and idle-sessions.mjs.
export const MEMORY_BUDGET_DEFAULTS = Object.freeze({
  limitGb: null,
  softPercent: 55,
  holdPercent: 70,
  idleMinutes: 10,
})

const messages = {
  MEMORY_BUDGET_INPUT_INVALID: message('memoryBudget.inputInvalid'),
  MEMORY_BUDGET_THRESHOLD_ORDER_INVALID: message('memoryBudget.thresholdOrder'),
  MEMORY_BUDGET_REVISION_CONFLICT: message('memoryBudget.revisionConflict'),
  MEMORY_BUDGET_OWNER_REQUIRED: message('settings.ownerRequired'),
  MEMORY_BUDGET_UNAVAILABLE: message('memoryBudget.unavailable'),
  MEMORY_BUDGET_STATE_INVALID: message('memoryBudget.stateInvalid'),
  MEMORY_BUDGET_STATE_FAILED: message('memoryBudget.stateFailed'),
  MEMORY_BUDGET_APPLY_FAILED: message('memoryBudget.applyFailed'),
}

export const memoryBudgetError = (code, status = 400) => Object.assign(new Error(messages[code] ?? code), { code, status })

const limitGbValid = value => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 1024)
const percentValid = (value, min, max) => Number.isInteger(value) && value >= min && value <= max
const idleMinutesValid = value => Number.isInteger(value) && value >= 1 && value <= 1440

export function memoryBudgetValuesValid(value) {
  return exact(value, ['limitGb', 'softPercent', 'holdPercent', 'idleMinutes'])
    && limitGbValid(value.limitGb)
    && percentValid(value.softPercent, 10, 95)
    && percentValid(value.holdPercent, 15, 99)
    && value.softPercent < value.holdPercent
    && idleMinutesValid(value.idleMinutes)
}

export function memoryBudgetRecordValid(value) {
  return exact(value, ['revision', 'settings'])
    && (value.revision === null || uuid(value.revision))
    && memoryBudgetValuesValid(value.settings)
}

export function memoryBudgetInputValid(value) {
  return exact(value, ['expectedRevision', 'limitGb', 'softPercent', 'holdPercent', 'idleMinutes'])
    && (value.expectedRevision === null || uuid(value.expectedRevision))
    && limitGbValid(value.limitGb)
    && percentValid(value.softPercent, 10, 95)
    && percentValid(value.holdPercent, 15, 99)
    && idleMinutesValid(value.idleMinutes)
}

export class MemoryBudgetSettings {
  constructor({ root, onChange = async () => {} }) {
    this.path = join(root, 'shared/tools/bellteam-settings/memory-budget.json')
    this.onChange = onChange
    this.record = { revision: null, settings: { ...MEMORY_BUDGET_DEFAULTS } }
    this.error = null
    this.pending = Promise.resolve()
  }

  async initialize() {
    let value
    try { value = JSON.parse(await readFile(this.path, 'utf8')) }
    catch (error) {
      if (error.code !== 'ENOENT') this.error = memoryBudgetError(error instanceof SyntaxError ? 'MEMORY_BUDGET_STATE_INVALID' : 'MEMORY_BUDGET_STATE_FAILED', 500)
      return
    }
    const { schema, ...record } = value ?? {}
    if (schema !== 'bellteam.memory-budget-settings.v1' || !memoryBudgetRecordValid(record) || record.revision === null) {
      this.error = memoryBudgetError('MEMORY_BUDGET_STATE_INVALID', 500)
      return
    }
    this.record = record
  }

  configuration() {
    if (this.error) throw this.error
    return structuredClone(this.record)
  }

  projection() {
    return this.error ? { memoryBudgetError: this.error.code } : { memoryBudget: this.configuration() }
  }

  update(input) {
    const run = async () => {
      if (!memoryBudgetInputValid(input)) throw memoryBudgetError('MEMORY_BUDGET_INPUT_INVALID')
      if (input.softPercent >= input.holdPercent) throw memoryBudgetError('MEMORY_BUDGET_THRESHOLD_ORDER_INVALID')
      const current = this.configuration()
      if (input.expectedRevision !== current.revision) throw memoryBudgetError('MEMORY_BUDGET_REVISION_CONFLICT', 409)
      const settings = {
        limitGb: input.limitGb,
        softPercent: input.softPercent,
        holdPercent: input.holdPercent,
        idleMinutes: input.idleMinutes,
      }
      if (Object.keys(settings).every(key => settings[key] === current.settings[key])) return current
      const record = { revision: randomUUID(), settings }
      try {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
        await writeAtomic(this.path, { schema: 'bellteam.memory-budget-settings.v1', ...record })
      } catch { throw memoryBudgetError('MEMORY_BUDGET_STATE_FAILED', 500) }
      this.record = record
      try { await this.onChange(this.configuration()) }
      catch { throw memoryBudgetError('MEMORY_BUDGET_APPLY_FAILED', 500) }
      return this.configuration()
    }
    const result = this.pending.then(run, run)
    this.pending = result.catch(() => {})
    return result
  }
}
