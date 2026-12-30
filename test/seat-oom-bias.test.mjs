import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { OOM_BIAS_SCRIPT, SeatOomBias } from '../src/seat-oom-bias.mjs'
import { SeatActivity } from '../src/seat-activity.mjs'

// A fake /proc: the script must never touch the seats of the host the test runs on.
const fakeProc = (t, rows) => {
  const root = mkdtempSync(join(tmpdir(), 'oom-proc-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [pid, comm, ppid, sid, tty, adj, session] of rows) {
    mkdirSync(join(root, String(pid)))
    writeFileSync(join(root, String(pid), 'stat'), pid + ' (' + comm + ') S ' + ppid + ' ' + sid + ' ' + sid + ' ' + tty + ' -1')
    writeFileSync(join(root, String(pid), 'oom_score_adj'), adj + '\n')
    writeFileSync(join(root, String(pid), 'environ'), session ? 'A=1\0AITERM_SESSION_ID=' + session + '\0' : 'A=1\0')
  }
  return async (...names) => {
    await promisify(execFile)(process.execPath, ['-e', OOM_BIAS_SCRIPT, root, ...names])
    return Object.fromEntries(rows.map(([pid]) => [pid, readFileSync(join(root, String(pid), 'oom_score_adj'), 'utf8').trim()]))
  }
}

test('a working pane session is 500, its commands and every other pane 1000, its tmux server 500', async t => {
  const run = fakeProc(t, [
    [10, 'tmux: server', 1, 10, 0, 1000],
    [20, 'bash', 10, 20, 5, 500, 'seat-a'], [21, 'node', 20, 20, 5, 1000], [22, 'mcp (x) y', 21, 20, 5, 1000],
    [23, 'bash', 21, 23, 0, 500], [24, 'render', 23, 23, 0, 500], // a command in its own session
    [30, 'bash', 10, 30, 6, 500, 'seat-b'], [31, 'claude', 30, 30, 6, 500], // quiet seat, fork or new pane
    [40, 'node', 1, 40, 0, 0], [41, 'sh', 1, 41, 0, 500], // body and a process outside every pane
  ])
  assert.deepEqual(await run('seat-a'), { 10: '500', 20: '500', 21: '500', 22: '500', 23: '1000', 24: '1000', 30: '1000', 31: '1000', 40: '0', 41: '500' })
  const quiet = await run()
  assert.deepEqual([20, 21, 22, 10].map(pid => quiet[pid]), ['1000', '1000', '1000', '500'])
})

test('a pass runs while a main or clone seat works and once after the last one stops', async () => {
  const activity = new SeatActivity(), calls = [], bot = { id: 'bot-a' }, state = { fail: false }
  const bias = new SeatOomBias({ activity, bots: new Map([[bot.id, bot]]), session: item => 's-' + item.id,
    run: async ({ args }) => { if (state.fail) throw Object.assign(new Error('x'), { code: 'SEAT_PROCESS_FAILED' }); calls.push(args.slice(3).join(' ')) } })
  await bias.tick(); await bias.tick()
  assert.deepEqual(calls, [''], 'one pass at start, then nothing while all are quiet')
  const job = { id: 'j1', bot, info: {}, completion: Promise.resolve() }
  activity.admit(job)
  activity.clones = { live: new Map([['c-1', { turn: 't' }], ['c-2', { turn: null }]]) }
  await bias.tick()
  assert.equal(calls.at(-1), 's-bot-a c-1')
  activity.release(job); activity.clones.live.clear()
  state.fail = true; await bias.tick()
  state.fail = false; await bias.tick(); await bias.tick()
  assert.deepEqual(calls.slice(2), [''], 'the failed quiet pass is retried once')
})
