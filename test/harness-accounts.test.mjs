import test from 'node:test'
import assert from 'node:assert/strict'
import { lstat, readdir, mkdtemp, mkdir, readFile, readlink, rm, writeFile, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseLimitText, modelScope } from '../src/claude-limit-text.mjs'
import { HarnessAccounts, seatFiles } from '../src/harness-accounts.mjs'

// 2026-11-08 12:00 UTC
const NOW = Date.UTC(2026, 10, 8, 12, 0)

test('limit text: observed Claude Code forms give scope and reset time', () => {
  const at = text => parseLimitText(text, { now: NOW, timeZone: 'Asia/Tokyo' })
  assert.deepEqual(at("You've hit your weekly limit · resets 8am (UTC)").resetAt, '2026-11-09T08:00:00.000Z')
  assert.equal(at("You've hit your weekly limit · resets 8am (UTC)").scope, 'all')
  assert.equal(at("You've hit your weekly limit · resets Nov 10, 8am (UTC)").resetAt, '2026-11-10T08:00:00.000Z')
  assert.equal(at("You've hit your session limit · resets 11pm (Asia/Tokyo)").resetAt, '2026-11-08T14:00:00.000Z')
  // No zone in the line: the seat process's zone applies (here Asia/Tokyo): 8am JST tomorrow.
  assert.equal(at('Usage limit reached · continuing automatically at 8am · esc to cancel').resetAt, '2026-11-08T23:00:00.000Z')
  assert.equal(at('Usage limit reached · continuing automatically at 8am · esc to cancel').scope, 'all')
  const fable = at("You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.")
  assert.deepEqual([fable.scope, fable.resetAt], ['fable', null])
  // The model-limit line (production 2026-11-09, credits off): the model is named after 'keep using'.
  assert.equal(at("You're out of usage credits. Run /usage-credits to keep using Fable 5.1 or /model to switch models.").scope, 'fable')
  assert.equal(at("You've hit your usage limit. Visit … or try again at Nov 9th, 2026 12:35 PM.").resetAt, '2026-11-09T03:35:00.000Z')
  // Far future (a mis-parse) or the past is not trusted.
  assert.equal(at("You've hit your weekly limit · resets Dec 30, 8am (UTC)").resetAt, null)
  assert.equal(at("You've hit your usage limit. try again at Aug 8th, 2026 12:35 PM.").resetAt, null)
  assert.equal(at('something else').scope, null)
  assert.deepEqual(['claude-fable-5-1', 'opus', 'claude-sonnet-5-5', 'gpt-x'].map(modelScope), ['fable', 'opus', 'sonnet', null])
})

// The token probe is the API's verdict; tests answer it (default: the token is rejected, as a real sign-out).
async function setup(t, { usage = async () => [], probe = { answer: 'rejected' } } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'bellteam-accounts-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.claude/projects'), { recursive: true })
  await writeFile(join(home, '.claude/settings.json'), '{}')
  await writeFile(join(home, '.claude/.credentials.json'), '{"claudeAiOauth":{"accessToken":"secret"}}')
  await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: { bellteam: { url: 'x' }, other: { url: 'y' } }, projects: { '/p': { hasTrustDialogAccepted: true } }, oauthAccount: { emailAddress: 'a' }, hasCompletedOnboarding: true, lastOnboardingVersion: '2.1.261', numStartups: 9 }))
  let clock = NOW
  const timers = new Map(); let next = 0
  // The verdict comes with the stamp of the token it read: the file's own, unless a test changes the token during the probe.
  const seat = async (op, ...args) => op === 'probe' ? { verdict: probe.answer, stamp: await (probe.during?.() ?? seatFiles('stamp', args[0])) } : seatFiles(op, ...args)
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'state.json'), readUsage: usage, now: () => clock, seat,
    timeZone: 'Asia/Tokyo', log: () => {}, timers: { set: (fn, ms) => { timers.set(++next, { fn, at: clock + ms }); return next }, clear: id => timers.delete(id) } })
  const advance = async ms => {
    clock += ms
    for (const [id, timer] of [...timers]) if (timer.at <= clock) { timers.delete(id); timer.fn() }
    await accounts.writing; await new Promise(resolve => setImmediate(resolve)); await accounts.writing
  }
  return { home, accounts, advance, timers, probe, seat }
}

test('prepare: every 1st entry and the 1st config are links, only the login is the slot\'s own; own entries moved aside', async t => {
  const { home, accounts } = await setup(t)
  const root = join(home, '.bellteam-accounts/claude/2nd')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, 'settings.json'), '{"own":true}')
  await writeFile(join(root, '.claude.json'), '{"oauthAccount":{"emailAddress":"b"}}')
  await writeFile(join(root, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"second"}}')
  const { configurationRoot, history } = await accounts.prepare('claude', '2nd')
  assert.equal(configurationRoot, root); assert.equal(history, 'shared')
  for (const name of ['projects', 'settings.json']) assert.equal(await readlink(join(root, name)), join(home, '.claude', name))
  assert.equal(await readlink(join(root, '.claude.json')), join(home, '.claude.json'))
  // The slot's login stays its own; what the slot made itself is kept aside, never deleted.
  assert.equal(await readFile(join(root, '.credentials.json'), 'utf8'), '{"claudeAiOauth":{"accessToken":"second"}}')
  const kept = await readdir(join(root, '.bellteam-previous'))
  assert.deepEqual(kept.map(name => name.replace(/\.\d+$/u, '')).sort(), ['.claude.json', '1st.claude.json', 'settings.json'])
  // Idempotent: a second prepare changes nothing.
  await accounts.prepare('claude', '2nd')
  assert.equal((await readdir(join(root, '.bellteam-previous'))).length, 3)
  assert.deepEqual(await accounts.prepare('claude', '1st'), { configurationRoot: join(home, '.claude'), history: 'shared', tokenFile: join(home, '.bellteam-accounts/claude/1st/oauth-token') })
  assert.equal((await accounts.prepare('claude', '2nd')).tokenFile, join(home, '.bellteam-accounts/claude/2nd/oauth-token'))
  await assert.rejects(accounts.prepare('claude', '3rd'), { code: 'ACCOUNT_SLOT_INVALID' })
})

test('limits are per slot and model scope; selection never refuses; the timer clears at the reset time', async t => {
  const { home, accounts, advance } = await setup(t)
  await accounts.prepare('claude', '2nd')
  await writeFile(join(home, '.bellteam-accounts/claude/2nd/oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
  await mkdir(join(home, '.bellteam-accounts/claude/1st'), { recursive: true })
  await writeFile(join(home, '.bellteam-accounts/claude/1st/oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
  // No preference: every model starts on the 1st (Owner ruling 2026-11-09).
  assert.equal((await accounts.selection('claude', 'fable')).slot, '1st')
  assert.equal((await accounts.selection('claude', 'opus')).slot, '1st')
  // A Fable-only limit on the 1st moves only Fable seats (the catalog alias 'fable' included); Opus stays on the 1st.
  const first = await accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'fable', text: "You've reached your Fable limit · resets 9pm (Asia/Tokyo)" })
  assert.equal(first.scope, 'fable')
  assert.equal((await accounts.selection('claude', 'fable')).slot, '2nd')
  assert.equal((await accounts.selection('claude', 'claude-fable-5-1')).slot, '2nd')
  assert.equal((await accounts.selection('claude', 'opus')).slot, '1st')
  await accounts.clear(first)
  assert.equal((await accounts.selection('claude', 'fable')).slot, '1st')
  const entry = await accounts.recordLimit({ harness: 'claude', slot: '2nd', model: 'claude-fable-5-1', text: "You've hit your Fable limit · resets 11pm (Asia/Tokyo)" })
  assert.deepEqual([entry.scope, entry.resetAt, entry.resetSource], ['fable', '2026-11-08T14:00:00.000Z', 'message'])
  assert.equal((await accounts.selection('claude', 'claude-fable-5-1')).slot, '1st')
  await accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'opus', text: "You've hit your weekly limit · resets 8am (UTC)" })
  // Both limited for fable: the earliest known reset wins, never a refusal.
  assert.equal((await accounts.selection('claude', 'claude-fable-5-1')).slot, '2nd')
  await accounts.setSeat('b1', '2nd')
  // The label comes from each slot's own login (profile endpoint); stand in for the network here.
  const seat = accounts.seat
  accounts.seat = (op, ...rest) => op === 'label' ? (rest[0].endsWith('/.claude') ? 'a' : null) : seat(op, ...rest)
  const listed = await accounts.list()
  assert.deepEqual(listed.harnesses[0].allLimited, [{ scope: 'fable', earliestResetAt: '2026-11-08T14:00:00.000Z' }])
  assert.deepEqual(listed.harnesses[0].slots[1].seats, ['b1'])
  assert.equal(listed.harnesses[0].slots[0].label, 'a')
  assert.equal(listed.harnesses[0].slots[1].label, null)
  assert.deepEqual(listed.rules, [])
  // Exactly at the reset time, by the timer.
  await advance(2 * 3_600_000 - 1)
  assert.equal(accounts.limitFor('claude', '2nd', 'claude-fable-5-1').length, 1)
  await advance(1)
  assert.equal(accounts.limitFor('claude', '2nd', 'claude-fable-5-1').length, 0)
  // Re-armed after a restart (or a body exchange) from the registry.
  const again = new HarnessAccounts({ home, statePath: join(home, 'state.json'), now: () => NOW + 2 * 3_600_000, log: () => {},
    timers: { set: () => 1, clear: () => {} } })
  await again.load()
  assert.equal(again.limitFor('claude', '1st', 'opus')[0].resetAt, '2026-11-09T08:00:00.000Z')
})

test('slot reset persists only matching observations and preserves a concurrent same-scope limit', async t => {
  const { home, accounts } = await setup(t)
  const first = await accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'fable', text: "You've hit your weekly limit · resets 8am (UTC)" })
  await accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'fable', text: "You've hit your Fable limit" })
  const second = await accounts.recordLimit({ harness: 'claude', slot: '2nd', model: 'fable', text: first.text })
  const listed = await accounts.list()
  const observed = listed.harnesses[0].slots[0].limits.filter(entry => entry.scope === 'all')
    .map(({ scope, limitId }) => ({ scope, limitId }))
  let notifications = 0
  accounts.watch(() => { notifications++ })
  assert.deepEqual((await accounts.resetLimits('1st', observed)).clearedScopes, ['all'])
  assert.equal(notifications, 1)

  const replacement = accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'fable', text: first.text })
  const retry = accounts.resetLimits('1st', observed)
  const [newLimit, retried] = await Promise.all([replacement, retry])
  assert.equal(newLimit.since, first.since)
  assert.notEqual(newLimit.limitId, first.limitId)
  assert.deepEqual(retried.clearedScopes, [])
  await accounts.clear(first)
  assert.equal(notifications, 2)

  const saved = JSON.parse(await readFile(join(home, 'state.json'), 'utf8'))
  assert.deepEqual(saved.limits.map(({ slot, scope, limitId }) => [slot, scope, limitId]), [
    ['1st', 'fable', retried.limits.find(entry => entry.scope === 'fable').limitId],
    ['2nd', 'all', second.limitId],
    ['1st', 'all', newLimit.limitId],
  ])
})

test('no time in the text: usage fills it; unknown resets exit by re-read or a successful turn only', async t => {
  let rows = [{ scope: 'fable', percent: 100, resetsAt: null }]
  const { accounts, advance } = await setup(t, { usage: async () => rows })
  const entry = await accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'claude-fable-5-1', text: "You've reached your Fable limit. Run /usage-credits" })
  assert.deepEqual([entry.scope, entry.resetAt], ['fable', null])
  await accounts.turnSucceeded('claude', '1st', 'opus')
  assert.equal(accounts.limitFor('claude', '1st', 'claude-fable-5-1').length, 1)
  rows = [{ scope: 'fable', percent: 100, resetsAt: '2026-11-08T20:00:00.000Z' }]
  await advance(600_000)
  assert.equal(accounts.limitFor('claude', '1st', 'claude-fable-5-1')[0].resetAt, '2026-11-08T20:00:00.000Z')
  // Known time now: a successful turn no longer clears it early.
  await accounts.turnSucceeded('claude', '1st', 'claude-fable-5-1')
  assert.equal(accounts.limitFor('claude', '1st', 'claude-fable-5-1').length, 1)
  const unknown = await accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'opus', text: 'Usage limit reached' })
  assert.equal(unknown.resetAt, null)
  await accounts.turnSucceeded('claude', '1st', 'opus')
  // The unknown 'all' entry left; the Fable entry with its known time stays.
  assert.deepEqual(accounts.limitFor('claude', '1st', 'claude-fable-5-1').map(value => value.scope), ['fable'])
})

test('a limit with a known reset clears on early recovery for the same slot and scope', async t => {
  let usage = []
  const { accounts, advance } = await setup(t, { usage: async () => usage })
  const text = "You've hit your weekly limit · resets 8am (UTC)"
  await accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'opus', text })

  usage = [{ scope: 'fable', percent: 50 }, { scope: 'all', percent: 20 }, { scope: 'all', percent: 100 }]
  await advance(600_000)
  assert.equal(accounts.limitFor('claude', '1st', 'opus').length, 1)

  usage = [{ scope: 'all', percent: 20 }]
  await advance(600_000)
  assert.equal(accounts.limitFor('claude', '1st', 'opus').length, 0)
})

test('a failing reset write keeps the entry limited and retries after 60 s, not in a hot loop', async t => {
  const { home, accounts, advance, timers } = await setup(t)
  const lines = []; accounts.log = line => lines.push(line)
  await accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'opus', text: "You've hit your session limit · resets 1pm (UTC)" })
  await chmod(home, 0o500)
  try {
    await advance(3_600_000)
    assert.equal(accounts.limitFor('claude', '1st', 'opus').length, 1)
    // One reset retry timer 60 s ahead, alongside the periodic usage re-read.
    const pending = [...timers.values()]
    assert.equal(pending.length, 2)
    await advance(0)
    assert.equal([...timers.values()].length, 2)
    await advance(59_999)
    assert.equal(accounts.limitFor('claude', '1st', 'opus').length, 1)
    await advance(1)
    assert.equal(lines.filter(line => line.includes('reset write failed')).length, 1, 'logged once, code only')
  } finally { await chmod(home, 0o700) }
  await advance(60_000)
  assert.equal(accounts.limitFor('claude', '1st', 'opus').length, 0)
})

test('seat-user helper: the stringified script runs alone, makes a traversable root, and a failure is ACCOUNT_ROOT_UNAVAILABLE', async t => {
  const { execFile } = await import('node:child_process')
  const { stat } = await import('node:fs/promises')
  const { seatFilesOver } = await import('../src/harness-accounts.mjs')
  // Stand-in for ports.seat.waitProcess: run the executable, parse stdout (the real one adds sudo seat-exec).
  const waitProcess = ({ executable, args }) => new Promise((resolve, reject) =>
    execFile(executable, args, { cwd: tmpdir() }, (error, stdout) => { try { resolve(JSON.parse(stdout)) } catch { reject(error) } }))
  const { home } = await setup(t)
  const logs = []
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'state.json'), seat: seatFilesOver(waitProcess), log: line => logs.push(line) })
  const { configurationRoot, history } = await accounts.prepare('claude', '2nd')
  assert.equal(history, 'shared')
  assert.equal(await readlink(join(configurationRoot, 'projects')), join(home, '.claude/projects'))
  for (const path of [join(home, '.bellteam-accounts'), join(home, '.bellteam-accounts/claude'), configurationRoot])
    assert.equal((await stat(path)).mode & 0o777, 0o711)
  assert.equal(await readlink(join(configurationRoot, '.claude.json')), join(home, '.claude.json'))
  await rm(configurationRoot, { recursive: true, force: true })
  await chmod(join(home, '.bellteam-accounts/claude'), 0o500)
  try { await assert.rejects(accounts.prepare('claude', '2nd'), { code: 'ACCOUNT_ROOT_UNAVAILABLE', status: 503 }) }
  finally { await chmod(join(home, '.bellteam-accounts/claude'), 0o700) }
  assert.match(logs.at(-1), /prepare claude 2nd failed \(EACCES\)/)
})

test('parent Aiterm over the seat command carries the account roots (production 2nd-login rejection)', async () => {
  const { AitermClient, seatConnectionEnvironment } = await import('../src/aiterm-client.mjs')
  const client = new AitermClient({ seatProject: '/srv/bellteam' })
  assert.match(client.claudeConfigRoots, /\/\.bellteam-accounts\/claude$/)
  assert.deepEqual(seatConnectionEnvironment('g', client.claudeConfigRoots), ['BELLTEAM_RUNTIME_GENERATION=g', `AITERM_CLAUDE_CONFIG_ROOTS=${client.claudeConfigRoots}`])
  assert.deepEqual(seatConnectionEnvironment('g', null), ['BELLTEAM_RUNTIME_GENERATION=g'])
})

test('an installed 0700 home: loggedIn asks the seat user, and selection never refuses (lab 2026-11-11 BOT_LAUNCH_FAILED)', async t => {
  const { execFile } = await import('node:child_process')
  const { seatFilesOver } = await import('../src/harness-accounts.mjs')
  const waitProcess = ({ executable, args }) => new Promise((resolve, reject) =>
    execFile(executable, args, { cwd: tmpdir() }, (error, stdout) => { try { resolve(JSON.parse(stdout)) } catch { reject(error) } }))
  const { home } = await setup(t)
  await mkdir(join(home, '.bellteam-accounts/claude/2nd'), { recursive: true })
  await writeFile(join(home, '.bellteam-accounts/claude/2nd/oauth-token'), 'x')
  // The stringified helper knows the op (it runs as the seat user, who can traverse the home).
  assert.equal(typeof await seatFilesOver(waitProcess)('stamp', join(home, '.bellteam-accounts/claude/2nd/oauth-token')), 'number')
  // The engine cannot traverse: the seat user answers; a failing seat user means not logged in, never a thrown launch.
  let seatAnswer = async () => 1
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'state.json'), seat: (...args) => seatAnswer(...args) })
  await chmod(join(home, '.bellteam-accounts'), 0o000)
  try {
    assert.equal(await accounts.loggedIn('claude', '2nd'), true)
    seatAnswer = async () => { throw Object.assign(new Error('ACCOUNT_SEAT_FAILED'), { code: 'ACCOUNT_SEAT_FAILED' }) }
    assert.equal(await accounts.loggedIn('claude', '2nd'), false)
    assert.equal((await accounts.selection('claude', 'sonnet')).slot, '1st')
  } finally { await chmod(join(home, '.bellteam-accounts'), 0o700) }
})

test('one login per slot: a signed-out slot is not usable until its token changes; stale seats renew; legacy 1st', async t => {
  const { home, accounts } = await setup(t)
  const token = slot => join(home, '.bellteam-accounts/claude', slot, 'oauth-token')
  // No 1st token yet: not logged in even with a root .credentials.json (it can be expired); nothing is marked for it.
  await writeFile(join(home, '.claude/.credentials.json'), '{}')
  assert.equal(await accounts.loggedIn('claude', '1st'), false)
  assert.equal((await accounts.list()).harnesses[0].slots[0].loggedIn, false)
  assert.equal(await accounts.recordSignedOut({ harness: 'claude', slot: '1st', botId: 'b1', text: 'x' }), null)
  for (const slot of ['1st', '2nd']) { await mkdir(join(home, '.bellteam-accounts/claude', slot), { recursive: true }); await writeFile(token(slot), 't') }
  const first = (await accounts.selection('claude', 'opus'))
  assert.equal(first.slot, '1st'); assert.equal(typeof first.stamp, 'number')
  await accounts.setSeat('b1', '1st', first.stamp)
  await accounts.setSeat('b2', '1st', first.stamp - 1)
  // b2 ran an older token: only that seat renews, the slot stays usable.
  assert.equal(await accounts.recordSignedOut({ harness: 'claude', slot: '1st', botId: 'b2', text: 'OAuth token revoked' }), 'stale')
  assert.equal(await accounts.loggedIn('claude', '1st'), true)
  assert.equal(await accounts.renewDue('b2', 'claude', 'opus'), true)
  // b1 ran the current token: the 1st is signed out, selection takes the 2nd (a signed-out 1st never holds seats).
  assert.equal(await accounts.recordSignedOut({ harness: 'claude', slot: '1st', botId: 'b1', text: 'Please run /login' }), 'signed_out')
  assert.equal(await accounts.loggedIn('claude', '1st'), false)
  assert.equal((await accounts.effectiveSlot('claude', 'opus')), '2nd')
  const row = (await accounts.list()).harnesses[0].slots[0]
  assert.equal(row.loggedIn, false); assert.equal(typeof row.signedOutAt, 'string')
  await accounts.setSeat('b1', '2nd', (await accounts.selection('claude', 'opus')).stamp)
  assert.equal(await accounts.renewDue('b1', 'claude', 'opus'), false)
  // Both signed out: no renewal loop onto a signed-out slot.
  await accounts.setSeat('b3', '2nd', (await accounts.selection('claude', 'opus')).stamp)
  await accounts.recordSignedOut({ harness: 'claude', slot: '2nd', botId: 'b3', text: 'Invalid API key' })
  assert.equal(await accounts.effectiveSlot('claude', 'opus'), '1st')
  assert.equal(await accounts.renewDue('b3', 'claude', 'opus'), false)
  // A new login (new mtime) is the self-exit: list() clears it and the waiting seat renews.
  await new Promise(resolve => setTimeout(resolve, 20))
  await writeFile(token('1st'), 'new')
  const after = (await accounts.list()).harnesses[0].slots[0]
  assert.equal(after.loggedIn, true); assert.equal(after.signedOutAt, null)
  assert.equal(await accounts.effectiveSlot('claude', 'opus'), '1st')
  assert.equal(await accounts.renewDue('b3', 'claude', 'opus'), true)
  // The registry keeps it across a restart.
  const again = new HarnessAccounts({ home, statePath: join(home, 'state.json'), log: () => {} })
  await again.load(); again.close()
  assert.deepEqual([again.state.signedOut.length, again.state.renew.sort()], [1, ['b2', 'b3']])
})

// harness-accounts.md "Signed-out self-exit by proof" (2026-11-13): a seat that ran the same token finishing a turn after
// the mark clears it; a seat on an older token, or with no recorded login, proves nothing.
test('signed out by one seat, cleared when another seat on the same token finishes a turn', async t => {
  const { home, seat } = await setup(t)
  let now = Date.parse('2026-11-13T09:50:00Z')
  const accounts = new HarnessAccounts({ home, statePath: join(home, 'proof-state.json'), now: () => now, seat, log: () => {} })
  const token = join(home, '.bellteam-accounts/claude/1st/oauth-token')
  await mkdir(join(home, '.bellteam-accounts/claude/1st'), { recursive: true }); await writeFile(token, 't')
  const stamp = (await accounts.selection('claude', 'opus')).stamp
  await accounts.setSeat('mac', '1st', stamp); await accounts.setSeat('box', '1st', stamp); await accounts.setSeat('old', '1st', stamp - 1)
  assert.equal(await accounts.recordSignedOut({ harness: 'claude', slot: '1st', botId: 'mac', text: 'Please run /login' }), 'signed_out')
  assert.equal(await accounts.loggedIn('claude', '1st'), false)
  now += 60_000
  await accounts.turnSucceeded('claude', '1st', 'opus', 'old')
  await accounts.turnSucceeded('claude', '1st', 'opus', 'nobody')
  await accounts.turnSucceeded('claude', '1st', 'opus')
  assert.equal(await accounts.loggedIn('claude', '1st'), false, 'an older token or no recorded login proves nothing')
  await accounts.turnSucceeded('claude', '1st', 'opus', 'box')
  assert.equal(await accounts.loggedIn('claude', '1st'), true)
  assert.equal((await accounts.list()).harnesses[0].slots[0].signedOutAt, null)
})

// 2026-11-14 RE-FAILURE: a seat's E6 marks a slot only when the API rejects the slot's token, and the 10-minute re-read clears a
// mark whose token the API accepts, with no seat on the slot (the 2nd stayed signed out from 11-13 while its token worked).
test('signed out only on the token\'s own rejection; the re-read probe clears a mark with no seat on the slot', async t => {
  const probe = { answer: 'accepted' }
  const { home, accounts, advance } = await setup(t, { probe })
  await mkdir(join(home, '.bellteam-accounts/claude/2nd'), { recursive: true })
  await writeFile(join(home, '.bellteam-accounts/claude/2nd/oauth-token'), 't')
  const stamp = await accounts.stamp('claude', '2nd')
  await accounts.setSeat('b1', '2nd', stamp)
  const text = 'Please run /login · API Error: 403 Attention Required! | Cloudflare'
  // Token accepted or not reached: nothing is marked, only that seat renews.
  for (const answer of ['accepted', 'unknown']) {
    probe.answer = answer
    assert.equal(await accounts.recordSignedOut({ harness: 'claude', slot: '2nd', botId: 'b1', text }), 'stale')
    assert.equal(await accounts.loggedIn('claude', '2nd'), true)
  }
  // Rejected: marked. list() alone (no new mtime) keeps it; the re-read probe clears it once the token is accepted.
  probe.answer = 'rejected'
  assert.equal(await accounts.recordSignedOut({ harness: 'claude', slot: '2nd', botId: 'b1', text }), 'signed_out')
  assert.equal(await accounts.loggedIn('claude', '2nd'), false)
  probe.answer = 'accepted'
  await accounts.list()
  assert.equal(await accounts.loggedIn('claude', '2nd'), false)
  await advance(600_000)
  for (let i = 0; i < 20 && !await accounts.loggedIn('claude', '2nd'); i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(await accounts.loggedIn('claude', '2nd'), true)
  // Epinel #1359: a new login written during the probe gives a 401 for a token other than the recorded one: no mark, only renew.
  const token = join(home, '.bellteam-accounts/claude/2nd/oauth-token')
  probe.answer = 'rejected'
  probe.during = async () => { await new Promise(resolve => setTimeout(resolve, 20)); await writeFile(token, 'new login'); return seatFiles('stamp', token) }
  assert.equal(await accounts.recordSignedOut({ harness: 'claude', slot: '2nd', botId: 'b1', text }), 'stale')
  assert.equal(accounts.state.signedOut.length, 0)
})

test('Antigravity account limit: provider reset time or one hour, expiry by the timer, Owner reset by observation, the Claude rows untouched', async t => {
  const { home, accounts, advance } = await setup(t)
  const reset = new Date(NOW + 7_200_000).toISOString()
  // Provider reset time (an untrusted one, past or far away, falls back to one hour).
  const first = await accounts.recordLimit({ harness: 'antigravity', slot: '1st', resetAt: reset, text: 'individual_quota_reached' })
  assert.deepEqual([first.scope, first.resetAt, first.resetSource], ['all', reset, 'provider'])
  const assumed = await accounts.recordLimit({ harness: 'antigravity', slot: '1st', resetAt: new Date(NOW - 1).toISOString() })
  assert.deepEqual([assumed.resetAt, assumed.resetSource], [new Date(NOW + 3_600_000).toISOString(), 'assumed'])
  assert.equal(accounts.limitFor('antigravity', '1st', null).length, 1, 'one row per account: a new record replaces the old one')
  await assert.rejects(accounts.recordLimit({ harness: 'antigravity', slot: '2nd' }), { code: 'ACCOUNT_SLOT_INVALID' })
  // The list carries an antigravity row next to Claude's, with the limit and its id; allLimited names the account.
  const listed = await accounts.list()
  assert.deepEqual(listed.harnesses.map(item => item.harness), ['claude', 'antigravity', 'codex', 'grok', 'cursor', 'gemini-web', 'opencode'])
  const row = listed.harnesses[1]
  assert.deepEqual(row.slots.map(slot => [slot.slot, slot.loggedIn, slot.limits.map(limit => limit.limitId)]), [['1st', null, [assumed.limitId]]])
  assert.deepEqual(row.allLimited, [{ scope: 'all', earliestResetAt: assumed.resetAt }])
  assert.deepEqual(listed.harnesses[0].slots.map(slot => slot.limits), [[], []])
  // It survives a restart and is cleared by the timer at its reset time.
  await advance(3_600_001)
  assert.deepEqual(accounts.limitFor('antigravity', '1st', null), [])
  // The Owner's reset compares the observed id; a stale one is a successful no-op; the Claude call keeps its default harness.
  const again = await accounts.recordLimit({ harness: 'antigravity', slot: '1st', resetAt: new Date(NOW + 9_000_000).toISOString() })
  assert.deepEqual((await accounts.resetLimits('1st', [{ scope: 'all', limitId: 'stale' }], 'antigravity')).clearedScopes, [])
  assert.equal(accounts.limitFor('antigravity', '1st', null).length, 1)
  await assert.rejects(accounts.resetLimits('1st', [{ scope: 'sonnet', limitId: again.limitId }], 'antigravity'), { code: 'ACCOUNT_LIMIT_RESET_INVALID' })
  await assert.rejects(accounts.resetLimits('2nd', [], 'antigravity'), { code: 'ACCOUNT_SLOT_INVALID' })
  await assert.rejects(accounts.resetLimits('1st', [], 'unknown'), { code: 'ACCOUNT_HARNESS_INVALID' })
  assert.deepEqual((await accounts.resetLimits('1st', [{ scope: 'all', limitId: again.limitId }], 'antigravity')).clearedScopes, ['all'])
  assert.deepEqual(accounts.limitFor('antigravity', '1st', null), [])
  // A Claude limit with the same observation id shape is not touched by an antigravity reset.
  const claude = await accounts.recordLimit({ harness: 'claude', slot: '1st', model: 'fable', text: "You've hit your weekly limit · resets 8am (UTC)" })
  assert.deepEqual((await accounts.resetLimits('1st', [{ scope: 'all', limitId: claude.limitId }], 'antigravity')).clearedScopes, [])
  assert.equal(accounts.limitFor('claude', '1st', 'fable').length, 1)
  assert.deepEqual((await accounts.resetLimits('1st', [{ scope: 'all', limitId: claude.limitId }])).clearedScopes, ['all'])
  void home
})

test('Antigravity third-party and account limits expire and reset independently', async t => {
  const { accounts, advance } = await setup(t)
  const record = (quotaGroup, delay) => accounts.recordLimit({
    harness: 'antigravity', slot: '1st', quotaGroup, resetAt: new Date(NOW + delay).toISOString(),
  })
  const third = await record('third_party', 60_000)
  const individual = await record('individual', 120_000)
  await accounts.load()
  const read = model => accounts.limitFor('antigravity', '1st', model).map(limit => limit.limitId)
  assert.deepEqual(read('claude-sonnet-5-5-medium'), [third.limitId, individual.limitId])
  assert.deepEqual(read('gemini-4-neon-medium'), [individual.limitId])
  await advance(60_001)
  assert.deepEqual(read('claude-sonnet-5-5-medium'), [individual.limitId])
  const renewed = await record('third_party', 100_000)
  const reset = await accounts.resetLimits('1st', [{ scope: 'third_party', limitId: renewed.limitId }], 'antigravity')
  assert.deepEqual(reset.clearedScopes, ['third_party'])
  assert.deepEqual(read('claude-sonnet-5-5-medium'), [individual.limitId])
})

test('re-login without signedOut: renewDue flags seats on an older token stamp and list() notifies watchers once', async t => {
  const { home, accounts } = await setup(t)
  const token = join(home, '.bellteam-accounts/claude/1st/oauth-token')
  await mkdir(join(home, '.bellteam-accounts/claude/1st'), { recursive: true })
  await writeFile(token, 'old-token')
  const oldStamp = await accounts.stamp('claude', '1st')
  await accounts.setSeat('b1', '1st', oldStamp)
  await accounts.setSeat('b2', '1st', null)
  assert.equal(await accounts.renewDue('b1', 'claude', 'sonnet'), false)
  assert.equal(await accounts.renewDue('b2', 'claude', 'sonnet'), false)
  assert.equal(await accounts.renewDue('unlaunched', 'claude', 'sonnet'), false)
  let notifications = 0
  accounts.watch(() => { notifications++ })
  await accounts.list()
  assert.equal(notifications, 0, 'no stale seats on initial list')
  await new Promise(resolve => setTimeout(resolve, 20))
  await writeFile(token, 'new-token')
  const newStamp = await accounts.stamp('claude', '1st')
  assert.notEqual(newStamp, oldStamp)
  assert.equal(accounts.state.signedOut.length, 0)
  assert.equal(await accounts.renewDue('b1', 'claude', 'sonnet'), true)
  assert.equal(await accounts.renewDue('b2', 'claude', 'sonnet'), false)
  assert.equal(await accounts.renewDue('unlaunched', 'claude', 'sonnet'), false)
  await accounts.list()
  assert.equal(notifications, 1, 'list emits once when a new token stamp finds stale seats')
  await accounts.list()
  assert.equal(notifications, 1, 'subsequent list calls do not re-emit for the same stamp')
  await accounts.setSeat('b1', '1st', newStamp)
  assert.equal(await accounts.renewDue('b1', 'claude', 'sonnet'), false)
})

test('removeLogin: deletes the slot token and its .credentials.json, the slot is logged out and leaves the signed-out list; other slot and non-Claude refused', async t => {
  const { home, accounts } = await setup(t)
  const token = join(home, '.bellteam-accounts/claude/2nd/oauth-token')
  await accounts.prepare('claude', '2nd')
  await writeFile(token, 'tok')
  await writeFile(join(home, '.bellteam-accounts/claude/2nd/.credentials.json'), '{}')
  await writeFile(join(home, '.bellteam-accounts/claude/1st/oauth-token'), 'first').catch(() => {})
  assert.equal(await accounts.loggedIn('claude', '2nd'), true)
  assert.deepEqual(await accounts.removeLogin('claude', '2nd'), { harness: 'claude', slot: '2nd', loggedIn: false })
  assert.equal(await accounts.loggedIn('claude', '2nd'), false)
  await assert.rejects(lstat(join(home, '.bellteam-accounts/claude/2nd/.credentials.json')), { code: 'ENOENT' })
  assert.deepEqual(await accounts.removeLogin('claude', '2nd').then(value => value.loggedIn), false, 'a slot without a login is already out')
  await assert.rejects(accounts.removeLogin('claude', '3rd'), { code: 'ACCOUNT_SLOT_INVALID' })
  await assert.rejects(accounts.removeLogin('antigravity', '1st'), { code: 'ACCOUNT_HARNESS_INVALID' })
})

test('F19: slot choice, renewDue and selection read the slot stamps in ONE seat process when the home cannot be traversed', async t => {
  const { home, accounts } = await setup(t)
  for (const slot of ['1st', '2nd']) { await mkdir(join(home, '.bellteam-accounts/claude', slot), { recursive: true }); await writeFile(join(home, '.bellteam-accounts/claude', slot, 'oauth-token'), slot) }
  const parent = join(home, '.bellteam-accounts'), calls = []
  const real = accounts.seat
  // The seat user can traverse; the engine (this process, with the parent closed) cannot.
  accounts.seat = async (op, ...args) => { calls.push(op); await chmod(parent, 0o711); try { return await real(op, ...args) } finally { await chmod(parent, 0o000) } }
  await chmod(parent, 0o000)
  try {
    assert.equal((await accounts.selection('claude', 'sonnet')).slot, '1st')
    assert.deepEqual(calls, ['stamps'], 'selection: one seat process')
    calls.length = 0
    assert.equal(await accounts.renewDue('b1', 'claude', 'sonnet'), false)
    assert.deepEqual(calls, ['stamps'], 'renewDue: one seat process (it was three)')
  } finally { await chmod(parent, 0o711) }
})

test('bothLimited judges only logged-in slots: a signed-out 2nd does not block the fallback', async t => {
  const { home, accounts } = await setup(t)
  const token = async slot => { await mkdir(join(home, `.bellteam-accounts/claude/${slot}`), { recursive: true }); await writeFile(join(home, `.bellteam-accounts/claude/${slot}/oauth-token`), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx') }
  const limit = slot => accounts.recordLimit({ harness: 'claude', slot, model: 'sonnet', text: "You've hit your weekly limit · resets Nov 10, 8am (UTC)" })
  assert.equal(await accounts.bothLimited('sonnet'), false) // no logged-in slot, no limit record
  await token('1st'); await limit('1st')
  assert.equal(await accounts.bothLimited('sonnet'), true) // 1st limited, 2nd logged out
  await token('2nd')
  assert.equal(await accounts.bothLimited('sonnet'), false) // 2nd logged in and free
  await limit('2nd')
  assert.equal(await accounts.bothLimited('sonnet'), true) // both logged in and limited
})

test('F19: knownLimit reads no stamps while no limit is recorded', async t => {
  const { accounts } = await setup(t)
  accounts.stamps = () => { throw new Error('stamps must not be read') }
  assert.equal(await accounts.knownLimit('sonnet'), null)
})

test('knownLimit: earliest freeing usable slot, null when any usable slot is free or none is usable', async t => {
  const { home, accounts, advance } = await setup(t)
  const token = async slot => { await mkdir(join(home, `.bellteam-accounts/claude/${slot}`), { recursive: true }); await writeFile(join(home, `.bellteam-accounts/claude/${slot}/oauth-token`), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx') }
  const limit = (slot, text) => accounts.recordLimit({ harness: 'claude', slot, model: 'sonnet', text })
  assert.equal(await accounts.knownLimit('sonnet'), null)
  await token('1st'); await token('2nd')
  const first = await limit('1st', "You've hit your weekly limit · resets Nov 10, 8am (UTC)")
  assert.equal(await accounts.knownLimit('sonnet'), null) // 2nd free
  await limit('2nd', "You've hit your weekly limit · resets Nov 9, 8am (UTC)")
  assert.equal((await accounts.knownLimit('sonnet')).resetAt, '2026-11-09T08:00:00.000Z') // the 2nd frees first
  assert.equal(first.resetAt, '2026-11-10T08:00:00.000Z')
  await advance(21 * 3600_000) // past the 2nd's reset: the hold self-exits
  assert.equal(await accounts.knownLimit('sonnet'), null)
})

test('Claude knownLimited projects the same confirmed live decision for legacy and explicit slots', async t => {
  const { home, accounts, advance } = await setup(t)
  const projected = async () => (await accounts.list()).harnesses.find(row => row.harness === 'claude').knownLimited
  const limit = (slot, text) => accounts.recordLimit({ harness: 'claude', slot, model: 'sonnet', text })
  await limit('1st', 'Unclassified throttle')
  assert.deepEqual(await projected(), [], 'an unconfirmed limit does not make a model ineligible')
  const accountReset = (await limit('1st', "You've hit your weekly limit · resets Nov 9, 8am (UTC)")).resetAt
  const familyReset = (await limit('1st', "You've hit your Sonnet limit · resets Nov 10, 8am (UTC)")).resetAt
  assert.deepEqual(await projected(), [
    { scope: 'all', resetAt: accountReset },
    { scope: 'fable', resetAt: accountReset },
    { scope: 'opus', resetAt: accountReset },
    { scope: 'sonnet', resetAt: familyReset },
    { scope: 'haiku', resetAt: accountReset },
  ], 'without explicit logins, the first slot counts and a family can clear later')
  const second = join(home, '.bellteam-accounts/claude/2nd')
  await mkdir(second, { recursive: true })
  await writeFile(join(second, 'oauth-token'), 'sk-ant-oat01-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')
  assert.deepEqual(await projected(), [], 'a free, explicitly logged in slot supersedes the legacy first slot')
  await limit('2nd', "You've hit your Sonnet limit")
  assert.deepEqual(await projected(), [{ scope: 'sonnet', resetAt: null }])
  await limit('2nd', "You've hit your Sonnet limit · resets Nov 9, 8am (UTC)")
  assert.deepEqual(await projected(), [{ scope: 'sonnet', resetAt: accountReset }])
  await advance(21 * 3600_000)
  assert.deepEqual(await projected(), [])
})

test('gemini-web: the list carries the model limits and one reset clears more scopes than Claude has', async t => {
  const { accounts } = await setup(t)
  const resetAt = new Date(NOW + 7 * 86_400_000).toISOString()
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) await accounts.recordLimit({ harness: 'gemini-web', slot: '1st', model: '4-' + name, resetAt })
  const row = async () => (await accounts.list()).harnesses.find(item => item.harness === 'gemini-web')
  const { slots: [slot], allLimited } = await row()
  assert.deepEqual([slot.slot, slot.loggedIn, slot.seats], ['1st', null, []])
  assert.deepEqual(allLimited, ['a', 'b', 'c', 'd', 'e', 'f'].map(name => ({ scope: 'model:' + name, earliestResetAt: resetAt })))
  const observed = slot.limits.map(({ scope, limitId }) => ({ scope, limitId }))
  assert.equal((await accounts.resetLimits('1st', observed, 'gemini-web')).clearedScopes.length, 6)
  assert.deepEqual((await row()).allLimited, [])
})
