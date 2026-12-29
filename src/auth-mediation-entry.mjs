import { existsSync } from 'node:fs'
import { createAuthMediationService } from './auth-mediation/service.mjs'
import { readLabEnrollment } from './auth-mediation/policy.mjs'
import { stopAllRuns, stopRuns, sweepStaleRuns } from './auth-mediation/run.mjs'
import { createAuthMediationDispatcher } from './auth-mediation-dispatcher.mjs'
import { createAuthMediationChildChannel } from './auth-mediation-ipc.mjs'

const SHARED_OP = '/srv/bellteam/shared/tools/onepassword/bin/op'

try {
  if (process.argv.length !== 3 || process.argv[2] !== 'builtin' && !/^[a-f0-9]{64}$/u.test(process.argv[2]))
    throw new Error('AUTH_MEDIATION_ENTRY_INVALID')
  const { AUTH_MEDIATION_STATE, AUTH_MEDIATION_OP, AUTH_MEDIATION_LAB_ENROLLMENT } = process.env
  if (!AUTH_MEDIATION_STATE?.startsWith('/')) throw new Error('AUTH_MEDIATION_ENTRY_INVALID')
  await sweepStaleRuns() // a child killed hard leaves commands and secret files behind: they go first
  // The child's end is the end of its runs (and of their secrets): IPC lost, SIGTERM, SIGINT, or exit as the last, synchronous kill.
  const leave = () => void stopAllRuns().finally(() => process.exit(process.exitCode ?? 0))
  process.on('SIGTERM', leave); process.on('SIGINT', leave); process.on('disconnect', () => void stopAllRuns()); process.on('exit', () => stopRuns())
  const service = createAuthMediationService({ policyPath: `${AUTH_MEDIATION_STATE}/policy.json`, auditPath: `${AUTH_MEDIATION_STATE}/audit.jsonl`,
    lab: await readLabEnrollment(AUTH_MEDIATION_LAB_ENROLLMENT), // set only by tests: the start binary clears the environment
    // The shared wrapper where this host has one, else the image's own CLI (a public install has only that).
    opExe: AUTH_MEDIATION_OP ?? (existsSync(SHARED_OP) ? SHARED_OP : '/usr/local/bin/op') })
  createAuthMediationChildChannel({ dispatcher: createAuthMediationDispatcher({ core: service }) })
  process.on('disconnect', () => service.stopAudit()) // the parent kills a child that lingers: the split and prune stop at once and redo later
  void service.maintainAudit()
} catch {
  process.stderr.write('AUTH_MEDIATION_START_FAILED\n')
  process.exitCode = 1
  if (process.connected) process.disconnect()
}
