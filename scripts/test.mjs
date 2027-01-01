// `npm test`: the tests testgate relates to the change against TESTGATE_BASE (default origin/main), or the whole suite with TESTGATE_FULL=1; both go
// through testgate so the run leaves evidence. Without testgate the whole suite runs directly. A full run takes about 9 minutes on 4 vCPUs, and
// testgate cuts a TESTGATE_FULL=1 run after TESTGATE_FULL_LIMIT_SEC (default 180).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { availableParallelism, freemem, loadavg, totalmem } from 'node:os'

// --test-force-exit: a failed test that leaves a server or a child open must not keep its file alive, or the run never ends and never prints the name.
// In CI each job has its own few CPUs and the test files mostly wait, so Node's default (CPUs - 1 files at once) leaves them idle. NODE_OPTIONS refuses this flag.
const concurrency = process.env.CI ? [`--test-concurrency=${2 * availableParallelism()}`] : []
const runner = ['node', '--test', '--test-force-exit', '--experimental-test-module-mocks', '--test-timeout=120000', ...concurrency, 'test/**/*.test.mjs']
const gate = process.env.TESTGATE_BIN ?? '/srv/bellteam/shared/tools/testgate/current/bin/testgate.mjs'
const args = existsSync(gate) ? [gate, 'run', '--base', process.env.TESTGATE_BASE ?? 'origin/main', '--', ...runner] : runner.slice(1)
// Its own process group: a test that SIGKILLs a parent leaves that parent's children behind (a fake Chromium per sidecar test), and they piled up on the
// runner until it ran out of memory. A test's scrubbed environment also hides them from the Actions runner's orphan cleanup. The group is ended with the run.
const grouped = process.platform !== 'win32'
const run = spawn('node', args, { stdio: 'inherit', detached: grouped })
const endGroup = () => { if (grouped) try { process.kill(-run.pid, 'SIGKILL') } catch {} }
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => { endGroup(); process.kill(process.pid, signal) })

// The Linux runner stalls and loses test processes, and only the run itself can say why (no root there). TEST_HOST lines carry the host's facts.
const read = path => { try { return readFileSync(path, 'utf8') } catch { return '' } }
const meminfo = name => Number(read('/proc/meminfo').match(new RegExp(`^${name}:\\s+(\\d+)`, 'mu'))?.[1] ?? 0) >> 10
const stalledSec = name => Math.round(Number(read(`/proc/pressure/${name}`).match(/^full .*total=(\d+)/mu)?.[1] ?? 0) / 1e6)
const facts = () => `load ${loadavg().map(n => n.toFixed(1)).join(' ')}, available ${meminfo('MemAvailable')} of ${meminfo('MemTotal')} MB, swap free ${meminfo('SwapFree')} of ${meminfo('SwapTotal')} MB, oom_kill ${read('/proc/vmstat').match(/^oom_kill (\d+)/mu)?.[1] ?? '?'}, full stall since boot: memory ${stalledSec('memory')} s, io ${stalledSec('io')} s`
function largest(count) {
  const rows = (spawnSync('ps', ['-A', '-o', 'rss=,etime=,args='], { encoding: 'utf8' }).stdout ?? '').split('\n')
    .map(line => line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/u)).filter(Boolean).sort((a, b) => b[1] - a[1])
  // Other jobs' processes show too, so only a test file or the program name is printed, never whole arguments (CI logs are readable by others).
  return rows.slice(0, count).map(([, rss, elapsed, command]) => `rss ${rss >> 10} MB elapsed ${elapsed} ${command.match(/[\w.-]+\.test\.mjs/u)?.[0] ?? command.split(' ')[0].split('/').pop()}`)
}
const note = (why, count = 0) => { for (const line of [`${why}; ${facts()}`, ...(count ? largest(count) : [])]) console.error(`TEST_HOST: ${line}`) }
const linux = process.platform === 'linux'
let ticked = Date.now(), warned = 0
if (linux) note('start')
const sampler = linux && setInterval(() => {
  const now = Date.now(), gap = Math.round((now - ticked) / 1000)
  ticked = now
  if (gap > 20) note(`no timer for ${gap} s`, 8)
  else if (meminfo('MemAvailable') < 1024 && now - warned > 30_000) { warned = now; note('low memory', 8) }
}, 5000)

// Node reports files in order, so one stuck file silences every file after it. Past the limit, name the processes still running (their arguments hold the file) and end the run.
// Never shorter than testgate's own limit on a full run, so that run is not cut here first.
const limit = Number(process.env.TEST_HANG_LIMIT_SEC ?? Math.max(900, (Number(process.env.TESTGATE_FULL_LIMIT_SEC) || 0) + 60))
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
run.on('exit', code => { clearTimeout(watchdog); endGroup(); if (linux) { clearInterval(sampler); note('end') } process.exitCode = code ?? 1 })
