import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { writeAtomic } from '../json-file.mjs'

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const exact = (value, names) => object(value) && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key))
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value)

// Defaults match the existing hardcoded constants in memory-pressure.mjs (SOFT 55%, HOLD 70%) and idle-sessions.mjs (10 min).
export const DEFAULT_MEMORY_BUDGET = Object.freeze({
  limitGb: null,
  softPercent: 55,
  holdPercent: 70,
  idleMinutes: 10,
})

const schemaName = 'bellteam.memory-budget-settings.v1'
const messages = {
  MEMORY_BUDGET_INPUT_INVALID: 'メモリ設定の入力形式を確認してください。',
  MEMORY_BUDGET_THRESHOLDS_INVALID: '早期休止のしきい値は催促保留のしきい値より小さくしてください。',
  MEMORY_BUDGET_REVISION_CONFLICT: 'メモリ設定が変更されています。読み直してから保存してください。',
  MEMORY_BUDGET_OWNER_REQUIRED: 'オーナーの設定画面から操作してください。',
  MEMORY_BUDGET_UNAVAILABLE: 'この版ではメモリ設定を取得できません。',
  MEMORY_BUDGET_STATE_INVALID: '保存済みのメモリ設定を読み取れません。',
  MEMORY_BUDGET_STATE_FAILED: 'メモリ設定の読み書きに失敗しました。',
  MEMORY_BUDGET_APPLY_FAILED: 'メモリ設定は保存しましたが、反映を確認できません。',
}
export const memoryBudgetError = (code, status = 400) => Object.assign(new Error(messages[code] ?? code), { code, status })

const limitGbValid = value => value === null || typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 1024
const softPercentValid = value => Number.isInteger(value) && value >= 10 && value <= 95
const holdPercentValid = value => Number.isInteger(value) && value >= 15 && value <= 99
const idleMinutesValid = value => Number.isInteger(value) && value >= 1 && value <= 1440

export function memoryBudgetValuesValid(value) {
  return exact(value, ['limitGb', 'softPercent', 'holdPercent', 'idleMinutes'])
    && limitGbValid(value.limitGb)
    && softPercentValid(value.softPercent)
    && holdPercentValid(value.holdPercent)
    && idleMinutesValid(value.idleMinutes)
    && value.softPercent < value.holdPercent
}

export function memoryBudgetRecordValid(value) {
  return exact(value, ['revision', 'budget'])
    && (value.revision === null || uuid(value.revision))
    && memoryBudgetValuesValid(value.budget)
}

export function memoryBudgetInputValid(value) {
  return exact(value, ['expectedRevision', 'limitGb', 'softPercent', 'holdPercent', 'idleMinutes'])
    && (value.expectedRevision === null || uuid(value.expectedRevision))
    && limitGbValid(value.limitGb)
    && softPercentValid(value.softPercent)
    && holdPercentValid(value.holdPercent)
    && idleMinutesValid(value.idleMinutes)
}

export class MemoryBudgetSettings {
  constructor({ root, onChange = async () => {} }) {
    this.path = join(root, 'shared/tools/bellteam-settings/memory-budget.json')
    this.onChange = onChange
    this.record = { revision: null, budget: { ...DEFAULT_MEMORY_BUDGET } }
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
    if (schema !== schemaName || !memoryBudgetRecordValid(record) || record.revision === null) {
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
      if (input.softPercent >= input.holdPercent) throw memoryBudgetError('MEMORY_BUDGET_THRESHOLDS_INVALID')
      const current = this.configuration()
      if (input.expectedRevision !== current.revision) throw memoryBudgetError('MEMORY_BUDGET_REVISION_CONFLICT', 409)
      const budget = {
        limitGb: input.limitGb,
        softPercent: input.softPercent,
        holdPercent: input.holdPercent,
        idleMinutes: input.idleMinutes,
      }
      if (isDeepStrictEqual(budget, current.budget)) return current
      const record = { revision: randomUUID(), budget }
      try {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
        await writeAtomic(this.path, { schema: schemaName, ...record })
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
