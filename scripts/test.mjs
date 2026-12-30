// `npm test`: the tests testgate relates to the change against TESTGATE_BASE (default origin/main); the whole suite only with TESTGATE_FULL=1
// or when testgate is not installed. A full run takes about 9 minutes on 4 vCPUs.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { freemem, loadavg, totalmem } from 'node:os'

// --test-force-exit: a failed test that leaves a server or a child open must not keep its file alive, or the run never ends and never prints the name.
const runner = ['node', '--test', '--test-force-exit', '--experimental-test-module-mocks', '--test-timeout=120000', 'test/**/*.test.mjs']
const gate = process.env.TESTGATE_BIN ?? '/srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs'
const full = process.env.TESTGATE_FULL === '1' || !existsSync(gate)
const args = full ? runner.slice(1) : [gate, 'run', '--base', process.env.TESTGATE_BASE ?? 'origin/main', '--', ...runner]
const run = spawn('node', args, { stdio: 'inherit' })

// Node reports files in order, so one stuck file silences every file after it. Past the limit, name the processes still running (their arguments hold the file) and end the run.
const limit = Number(process.env.TEST_HANG_LIMIT_SEC ?? 900)
const watchdog = setTimeout(() => {
  const rows = (spawnSync('ps', ['-A', '-o', 'pid=,ppid=,etime=,rss=,args='], { encoding: 'utf8' }).stdout ?? '').split('\n')
    .map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/u)).filter(Boolean)
  const tree = new Set([String(run.pid)])
  for (let grew = true; grew;) { grew = false; for (const [, pid, parent] of rows) if (tree.has(parent) && !tree.has(pid)) { tree.add(pid); grew = true } }
  console.error(`TEST_HANG: not finished after ${limit} s; load ${loadavg().map(n => n.toFixed(1)).join(' ')}, free ${freemem() >> 20} of ${totalmem() / 1048576 | 0} MB`)
  for (const [, pid, , elapsed, rss, command] of rows) if (tree.has(pid)) console.error(`TEST_HANG: pid ${pid} elapsed ${elapsed} rss ${rss >> 10} MB ${command.length > 300 ? '…' + command.slice(-300) : command}`)
  for (const pid of [...tree].reverse()) { try { process.kill(Number(pid), 'SIGKILL') } catch {} }
  run.kill('SIGKILL')
}, limit * 1000)
run.on('exit', code => { clearTimeout(watchdog); process.exitCode = code ?? 1 })
