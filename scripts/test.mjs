// `npm test`: the tests testgate relates to the change against TESTGATE_BASE (default origin/main); the whole suite only with TESTGATE_FULL=1
// or when testgate is not installed. A full run takes about 9 minutes on 4 vCPUs.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const runner = ['node', '--test', '--experimental-test-module-mocks', '--test-timeout=120000', 'test/**/*.test.mjs']
const gate = process.env.TESTGATE_BIN ?? '/srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs'
const full = process.env.TESTGATE_FULL === '1' || !existsSync(gate)
const args = full ? runner.slice(1) : [gate, 'run', '--base', process.env.TESTGATE_BASE ?? 'origin/main', '--', ...runner]
process.exit(spawnSync('node', args, { stdio: 'inherit' }).status ?? 1)
