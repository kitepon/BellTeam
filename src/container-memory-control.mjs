import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
const MIN_GB = 4
const MAX_GB = 1024

const messages = {
  CONTAINER_MEMORY_INPUT_INVALID: 'コンテナのメモリ上限の入力形式を確認してください。',
  CONTAINER_MEMORY_RESTART_CONFIRMATION_REQUIRED: 'コンテナのメモリ上限を反映するには、BellTeamの再起動の確認が必要です。',
  CONTAINER_MEMORY_UNAVAILABLE: 'この環境では設定画面からコンテナのメモリ上限を変更できません。',
  CONTAINER_MEMORY_OPERATION_NOT_FOUND: '指定されたメモリ変更の実行記録が見つかりません。',
  HOST_MEMORY_LIMIT_INVALID: '指定されたメモリ上限は、このサーバーで許可される範囲外です。',
  HOST_UPDATE_IN_PROGRESS: '別の更新または再起動が進行中です。完了してから再度お試しください。',
  HOST_UPDATE_RESTART_CONFIRMATION_REQUIRED: 'コンテナのメモリ上限を反映するには、BellTeamの再起動の確認が必要です。',
}

export const containerMemoryError = (code, status = 400) =>
  Object.assign(new Error(messages[code] ?? code), { code, status })

async function readCgroupLimitBytes(cgroupRoot, read) {
  try {
    const raw = (await read(`${cgroupRoot}/memory.max`)).trim()
    return /^\d+$/u.test(raw) && Number(raw) > 0 ? Number(raw) : null
  } catch {
    return null
  }
}

export function createContainerMemoryControl({ client = null, cgroupRoot = '/sys/fs/cgroup', read = file => readFile(file, 'utf8') } = {}) {
  const unavailableInfo = async reason => ({
    supported: false,
    reason,
    hostTotalBytes: null,
    containerLimitBytes: await readCgroupLimitBytes(cgroupRoot, read),
    configuredMemLimit: null,
    minGb: MIN_GB,
    maxGb: null,
    operation: null,
  })

  const normalizeOperation = value => {
    if (!value || typeof value !== 'object') return null
    return {
      requestId: value.requestId,
      phase: value.phase,
      execution: value.execution,
      verification: value.verification,
      rollback: value.rollback,
      error: value.error ?? null,
      limitGb: value.target?.limitGb ?? null,
      limitBytes: value.target?.limitBytes ?? null,
      updatedAt: value.updatedAt ?? null,
    }
  }

  return {
    async info() {
      if (!client?.memoryInfo) return unavailableInfo('CONTAINER_MEMORY_UNAVAILABLE')
      let value
      try {
        value = await client.memoryInfo()
      } catch (error) {
        const code = typeof error?.code === 'string' && /^[A-Z_0-9]{1,100}$/u.test(error.code)
          ? error.code : 'CONTAINER_MEMORY_UNAVAILABLE'
        return unavailableInfo(code)
      }
      if (!value || value.schema !== 'bellteam.container-memory-info.v1' || value.supported !== true) {
        return unavailableInfo('CONTAINER_MEMORY_UNAVAILABLE')
      }
      let operation = null
      if (typeof value.currentRequestId === 'string' && UUID_V4.test(value.currentRequestId) && client.memoryLimitOperation) {
        try { operation = normalizeOperation(await client.memoryLimitOperation(value.currentRequestId)) } catch {}
      }
      return {
        supported: true,
        reason: null,
        hostTotalBytes: value.hostTotalBytes,
        containerLimitBytes: value.containerLimitBytes,
        configuredMemLimit: value.configuredMemLimit ?? null,
        minGb: value.minGb ?? MIN_GB,
        maxGb: value.maxGb ?? null,
        operation,
      }
    },

    async apply(input) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw containerMemoryError('CONTAINER_MEMORY_INPUT_INVALID', 400)
      }
      const allowedKeys = new Set(['limitGb', 'confirmContainerRestart', 'requestId'])
      if (Object.keys(input).some(key => !allowedKeys.has(key))) {
        throw containerMemoryError('CONTAINER_MEMORY_INPUT_INVALID', 400)
      }
      if (typeof input.confirmContainerRestart !== 'boolean') {
        throw containerMemoryError('CONTAINER_MEMORY_INPUT_INVALID', 400)
      }
      if (!input.confirmContainerRestart) {
        throw containerMemoryError('CONTAINER_MEMORY_RESTART_CONFIRMATION_REQUIRED', 409)
      }
      const { limitGb } = input
      if (limitGb !== null && (typeof limitGb !== 'number' || !Number.isFinite(limitGb) || limitGb < MIN_GB || limitGb > MAX_GB)) {
        throw containerMemoryError('CONTAINER_MEMORY_INPUT_INVALID', 400)
      }
      const requestId = input.requestId ?? randomUUID()
      if (typeof requestId !== 'string' || !UUID_V4.test(requestId)) {
        throw containerMemoryError('CONTAINER_MEMORY_INPUT_INVALID', 400)
      }
      if (!client?.applyMemoryLimit) {
        throw containerMemoryError('CONTAINER_MEMORY_UNAVAILABLE', 503)
      }
      try {
        const result = await client.applyMemoryLimit({ requestId, limitGb, confirmContainerRestart: true })
        return normalizeOperation(result)
      } catch (error) {
        if (error?.code === 'HOST_UPDATE_ARGUMENTS') {
          throw containerMemoryError('CONTAINER_MEMORY_UNAVAILABLE', 503)
        }
        if (typeof error?.code === 'string' && Object.hasOwn(messages, error.code)) {
          throw containerMemoryError(error.code, error.status ?? 400)
        }
        throw error
      }
    },

    async operation(requestId) {
      if (typeof requestId !== 'string' || !UUID_V4.test(requestId)) {
        throw containerMemoryError('CONTAINER_MEMORY_INPUT_INVALID', 400)
      }
      if (!client?.memoryLimitOperation) {
        throw containerMemoryError('CONTAINER_MEMORY_UNAVAILABLE', 503)
      }
      try {
        return normalizeOperation(await client.memoryLimitOperation(requestId))
      } catch (error) {
        if (error?.code === 'HOST_UPDATE_NOT_FOUND') {
          throw containerMemoryError('CONTAINER_MEMORY_OPERATION_NOT_FOUND', 404)
        }
        throw error
      }
    },
  }
}
