import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { mkdir, rm } from 'node:fs/promises'
import { OwnerProfile } from '../src/owner-profile.mjs'
import { UserRules } from '../src/user-rules.mjs'
import { createMembersDispatcher } from '../src/members/dispatcher.mjs'
import { BotRegistry } from '../src/bot-registry.mjs'
import { normalizeSchedule } from '../src/schedule-definition.mjs'
import { scheduleToolHandlers } from '../src/members/schedules-mcp.mjs'
import { normalizeMembersError } from '../src/members/errors.mjs'
import { validateMembersEffect, validateMembersRequest, validateMembersResult } from '../src/members/protocol.mjs'
import { expandTemplate } from '../src/schedule-templates.mjs'

const connect = { project: 'bellteam', plan: 'p1', task: 't1' }
const check = { kind: 'interval_hours', intervalHours: 1, startHour: 0, endHour: 23, command: 'check-it', name: 'ci' }
const until = '2099-01-01T00:00:00.000Z'
const context = { generation: 'g', leaseId: 'l', rootId: 'r', ownerWrite: false, continuation: false }

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-connect-'))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [{ id: 'bot-a', displayName: 'a', harness: 'grok', color: 'rose', session: 'bot-a', project: '/old' }] }))
  const registry = new BotRegistry({ seedPath, botsRoot: join(root, 'bots'), now: () => new Date('2026-11-15T00:00:00.000Z'), id: () => 's-1' })
  await registry.initialize()
  return { root, registry }
}

test('connect needs a command, not after_turn, not notify=result, and a valid target', () => {
  const now = new Date('2026-11-15T00:00:00.000Z')
  assert.deepEqual(normalizeSchedule({ ...check, id: 'x', connect }, now).connect, connect)
  for (const bad of [{ prompt: 'p', command: undefined }, { notify: 'result' }, { connect: { ...connect, extra: 1 } }, { connect: { ...connect, project: 'Bad Id' } }, { kind: 'after_turn', command: undefined, prompt: 'p' }])
    assert.throws(() => normalizeSchedule({ ...check, id: 'x', connect, ...bad }, now), /SCHEDULE_(CONNECT|NOTIFY|AFTER_TURN)_INVALID/u)
})

test('repeating connect requires a deadline; once timed connect and legacy disable/rename stay allowed, while raw command edits without until are refused', async () => {
  const { registry } = await fixture()
  await assert.rejects(registry.setSchedule('bot-a', { ...check, connect }), /SCHEDULE_UNTIL_REQUIRED/u)
  await assert.rejects(scheduleToolHandlers.set_schedule({ registry, from: 'bot-a', args: { ...check, connect } }), /SCHEDULE_UNTIL_REQUIRED/u)
  const timed = await registry.setSchedule('bot-a', { kind: 'once', at: '2026-11-15T01:00:00.000Z', command: 'true', name: 'timed', connect })
  assert.deepEqual([timed.kind, timed.connect], ['once', connect])

  const template = { kind: 'pr-merged', params: { repo: 'o/r', number: '5' }, until }
  registry.id = () => 's-2'
  const created = await registry.setSchedule('bot-a', { ...check, command: expandTemplate(template), template, connect })
  assert.deepEqual(created.connect, connect)
  const renamed = await registry.setSchedule('bot-a', { ...check, id: created.id, command: created.command, name: 'edited' })
  assert.deepEqual([renamed.connect, renamed.template], [connect, template])
  await assert.rejects(registry.setSchedule('bot-a', { ...check, id: created.id, command: 'by-hand' }), /SCHEDULE_UNTIL_REQUIRED/u)
  await assert.rejects(registry.setSchedule('bot-a', { ...check, id: created.id, connect: { ...connect, task: 't2' } }), /SCHEDULE_CONNECT_CHANGE_REFUSED/u)
  await assert.rejects(registry.setSchedule('bot-a', { id: created.id, kind: 'after_turn', prompt: 'p' }), /SCHEDULE_CONNECT_CHANGE_REFUSED/u)

  // Pre-existing legacy connected schedule without template can still be listed, disabled, or renamed, but cannot change its command/kind without template.
  const legacy = normalizeSchedule({ ...check, id: 's-legacy', connect, revision: 1 }, new Date('2026-11-15T00:00:00.000Z'))
  await registry.writeScheduleDocument('bot-a', [...await registry.listSchedules('bot-a'), legacy])
  validateMembersResult('schedules.list', { schedules: await registry.listSchedules('bot-a') })
  const disabledLegacy = await registry.setSchedule('bot-a', { ...check, id: 's-legacy', enabled: false })
  assert.equal(disabledLegacy.enabled, false)
  await assert.rejects(registry.setSchedule('bot-a', { ...check, id: 's-legacy', command: 'other-raw' }), /SCHEDULE_UNTIL_REQUIRED/u)

  // A hand-written check is accepted with until; released editors (no connect, explicit notify=failure) can still disable it through IPC and writer.
  registry.id = () => 's-3'
  const bounded = await scheduleToolHandlers.set_schedule({ registry, from: 'bot-a', args: { ...check, connect, until } })
  assert.deepEqual([bounded.schedule.until, bounded.schedule.connect], [until, connect])
  const edit = { ...check, id: 's-3', notify: 'failure', until, enabled: false }
  validateMembersRequest('schedules.set', { ownerKind: 'bot', ownerId: 'bot-a', input: edit }, context)
  const off = await registry.setSchedule('bot-a', edit)
  assert.deepEqual([off.enabled, off.until, off.connect], [false, until, connect])

  // The legacy exemption never adds a connection without a deadline to a legacy result watch.
  const watch = normalizeSchedule({ ...check, id: 's-watch', notify: 'result', revision: 1 }, new Date('2026-11-15T00:00:00.000Z'))
  await registry.writeScheduleDocument('bot-a', [...await registry.listSchedules('bot-a'), watch])
  await assert.rejects(registry.setSchedule('bot-a', { ...check, id: 's-watch', notify: 'failure', connect }), /SCHEDULE_UNTIL_REQUIRED/u)
  assert.equal(normalizeMembersError(new Error('SCHEDULE_CONNECT_TEMPLATE_REQUIRED')).status, 400)
  assert.equal(normalizeMembersError(new Error('SCHEDULE_UNTIL_REQUIRED')).status, 400)
  assert.equal(normalizeMembersError(new Error('SCHEDULE_UNTIL_INVALID')).status, 400)
  assert.equal(normalizeMembersError(new Error('SCHEDULE_CONNECT_CHANGE_REFUSED')).status, 409)
})

test('set_schedule expands a template once and refuses template plus command', async () => {
  const { registry } = await fixture()
  const template = { kind: 'url', params: { url: 'https://example.com/x' }, until }
  const saved = (await scheduleToolHandlers.set_schedule({ registry, from: 'bot-a', args: { ...check, command: undefined, template, connect } })).schedule
  assert.equal(saved.command, expandTemplate(template))
  await assert.rejects(scheduleToolHandlers.set_schedule({ registry, from: 'bot-a', args: { ...check, template } }), /SCHEDULE_ACTION_INVALID/u)
})

test('a template rejects params that are not exact or not safe, and an unknown kind', () => {
  for (const bad of [
    { kind: 'ci', params: { repo: "o/r'; rm -rf /", run: '1' }, until }, { kind: 'ci', params: { repo: 'o/r', run: '1; id' }, until },
    { kind: 'ci', params: { repo: 'o/r', run: '1', extra: 'x' }, until }, { kind: 'npm', params: { package: '$(id)', version: '1' }, until },
    { kind: 'url', params: { url: 'file:///etc/passwd' }, until }, { kind: 'url', params: { url: 'https://a b' }, until },
    { kind: 'ci', params: { repo: 'o/r', run: '1' }, until: 'soon' }, { kind: 'constructor', params: {}, until }, { kind: 'ci', params: { repo: 'o/r', run: '1' } },
  ]) assert.throws(() => expandTemplate(bad), /SCHEDULE_TEMPLATE_INVALID/u)
})

// Run the expanded command with a stub `gh`/`npm`/`curl` in front of PATH: exit 0 done, 75 not yet, 1 failed.
async function run(template, stubs) {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-stub-'))
  for (const [name, body] of Object.entries(stubs)) { await writeFile(join(dir, name), `#!/bin/sh\n${body}\n`); await chmod(join(dir, name), 0o755) }
  return spawnSync('sh', ['-c', expandTemplate(template)], { env: { PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' }).status
}

test('expanded templates exit 0 / 75 / 1 as designed, and the deadline fails first', async () => {
  const ci = { kind: 'ci', params: { repo: 'o/r', run: '9' }, until }
  assert.equal(await run(ci, { gh: 'echo "completed success"' }), 0)
  assert.equal(await run(ci, { gh: 'echo "in_progress "' }), 75)
  assert.equal(await run(ci, { gh: 'echo "completed failure"' }), 1)
  assert.equal(await run(ci, { gh: 'exit 4' }), 1)
  assert.equal(await run({ ...ci, until: '2000-01-01T00:00:00.000Z' }, { gh: 'echo "completed success"' }), 1)
  const pr = { kind: 'pr-merged', params: { repo: 'o/r', number: '5' }, until }
  const prStub = (view, push) => `case "$*" in *"pr view"*) echo "${view}";; *"api repos/o/r"*) echo ${push};; esac`
  assert.deepEqual(await Promise.all([
    run(pr, { gh: prStub('MERGED false', 'true') }),
    run(pr, { gh: prStub('OPEN true', 'false') }),
    run(pr, { gh: prStub('OPEN false', 'true') }),
    run(pr, { gh: prStub('OPEN true', 'true') }),
    run(pr, { gh: prStub('CLOSED true', 'true') }),
  ]), [0, 75, 75, 1, 1])
  const npm = { kind: 'npm', params: { package: '@a/b', version: '1.0.0' }, until }
  const npmReadyStub = 'case "$*" in *"dist.tarball"*) echo "https://registry.npmjs.org/@a/b/-/b-1.0.0.tgz";; *"dist-tags.latest"*) echo "1.0.0";; esac'
  const npmLagTagStub = 'case "$*" in *"dist.tarball"*) echo "https://registry.npmjs.org/@a/b/-/b-1.0.0.tgz";; *"dist-tags.latest"*) echo "0.9.9";; esac'
  assert.deepEqual(await Promise.all([
    run(npm, { npm: npmReadyStub, curl: 'echo 200' }),
    run(npm, { npm: 'echo "npm ERR! code E404" >&2; exit 1', curl: 'echo 200' }),
    run(npm, { npm: npmReadyStub, curl: 'echo 404' }),
    run(npm, { npm: npmLagTagStub, curl: 'echo 200' }),
    run({ kind: 'npm', params: { package: '@a/b', version: '1.0.0-rc.1' }, until }, { npm: 'echo "https://registry.npmjs.org/@a/b/-/b-1.0.0-rc.1.tgz"', curl: 'echo 200' }),
    run(npm, { npm: 'echo boom >&2; exit 1', curl: 'echo 200' }),
    run(npm, { npm: npmReadyStub, curl: 'echo 500' }),
  ]), [0, 75, 75, 75, 0, 1, 1])
  const url = { kind: 'url', params: { url: 'https://example.com/x' }, until }
  assert.deepEqual(await Promise.all([200, 404, 500].map(code => run(url, { curl: `echo ${code}` }))), [0, 75, 1])
})

test('the protocol carries connect/template and the connectionRemoved effect', () => {
  validateMembersRequest('schedules.set', { ownerKind: 'bot', ownerId: 'bot-a', input: { ...check, connect } }, context)
  validateMembersEffect('schedules.connectionRemoved', { botId: 'bot-a', schedule: { id: 's-1', name: '', command: 'c', connect } }, context)
  assert.throws(() => validateMembersEffect('schedules.connectionRemoved', { botId: 'bot-a', schedule: { id: 's-1', connect: { project: 'x' } } }, context))
  validateMembersEffect('schedules.connectionRemoved', { botId: 'bot-a', schedule: { id: 's-1', name: '', command: 'c', connect }, removedBy: 'bot-a' }, context)
  assert.throws(() => validateMembersRequest('schedules.set', { ownerKind: 'bot', ownerId: 'bot-a', input: { ...check, connect, notify: 'result' } }, context))
})

test('common writer and protocol enforce template-to-command invariant, strict ISO until, and until-only edits', async () => {
  const { registry } = await fixture()
  const template = { kind: 'pr-merged', params: { repo: 'o/r', number: '5' }, until }
  const ctx = { generation: 'g1', leaseId: 'l1', rootId: 'r1', ownerWrite: false, continuation: false }

  // HTTP/common-writer bypass attempt: arbitrary command with template metadata is rejected at both protocol and registry.
  assert.throws(() => validateMembersRequest('schedules.set', { ownerKind: 'bot', ownerId: 'bot-a', input: { ...check, command: 'echo bypass', template, connect } }, ctx), /SCHEDULE_TEMPLATE_INVALID/u)
  await assert.rejects(registry.setSchedule('bot-a', { ...check, command: 'echo bypass', template, connect }), /SCHEDULE_TEMPLATE_INVALID/u)

  // HTTP/common-writer template-only creation expands to the exact template command.
  const templateOnly = { ...check, template, connect }; delete templateOnly.command
  validateMembersRequest('schedules.set', { ownerKind: 'bot', ownerId: 'bot-a', input: templateOnly }, ctx)
  const saved = await registry.setSchedule('bot-a', templateOnly)
  assert.equal(saved.command, expandTemplate(template))

  // Strict ISO validation rejects non-ISO strings and impossible calendar dates on both until and template.until.
  for (const bad of ['2026/12/31', 'Dec 31 2026', '2026-02-30T00:00:00Z', '2026-12-31T12:00:00']) {
    await assert.rejects(registry.setSchedule('bot-a', { ...check, notify: 'result', until: bad }), /SCHEDULE_UNTIL_INVALID/u)
    await assert.rejects(registry.setSchedule('bot-a', { ...check, command: undefined, template: { ...template, until: bad }, connect }), /SCHEDULE_TEMPLATE_INVALID/u)
  }

  // until-only edit on an existing notify=result schedule passes IPC validation and merges saved notify in the writer.
  const { registry: regWait } = await fixture()
  const waited = await regWait.setSchedule('bot-a', { ...check, notify: 'result', until: '2026-11-16T00:00:00Z' })
  const newUntil = '2026-11-17T00:00:00.000Z'
  const untilOnly = { ...check, id: waited.id, until: newUntil }
  validateMembersRequest('schedules.set', { ownerKind: 'bot', ownerId: 'bot-a', input: untilOnly }, ctx)
  const updated = await regWait.setSchedule('bot-a', untilOnly)
  assert.deepEqual([updated.notify, updated.until], ['result', newUntil])

  // until-only edit on a non-waiting schedule is still rejected by the writer after merge.
  const { registry: reg2 } = await fixture()
  const plain = await reg2.setSchedule('bot-a', { ...check, notify: 'failure' })
  await assert.rejects(reg2.setSchedule('bot-a', { ...check, id: plain.id, until: newUntil }), /SCHEDULE_UNTIL_INVALID/u)
})

test('persisted legacy non-ISO template.until loads through restore/protocol and allows rename/disable, while rejecting changed non-ISO deadlines', async () => {
  const { registry } = await fixture()
  const legacyTemplate = { kind: 'pr-merged', params: { repo: 'o/r', number: '5' }, until: '2026-12-10' }
  const legacyCommand = expandTemplate(legacyTemplate, { strictUntil: false })
  const legacySchedule = {
    id: 's-legacy-until',
    name: 'legacy-pr',
    kind: 'interval_hours',
    intervalHours: 1,
    startHour: 0,
    endHour: 23,
    minute: 0,
    timezone: 'Asia/Tokyo',
    command: legacyCommand,
    connect,
    template: legacyTemplate,
    enabled: true,
    lastRunAt: null,
    nextRunAt: '2026-11-15T01:00:00.000Z',
    revision: 1,
  }
  await writeFile(join(registry.statePath('bot-a'), 'schedule.json'), JSON.stringify({ schema: 'bellteam.schedule.v1', schedules: [legacySchedule] }))

  // Persisted restore and schedules.list IPC result validation succeed without MEMBERS_RESULT_INVALID.
  await registry.restore()
  const listed = await registry.listSchedules('bot-a')
  validateMembersResult('schedules.list', { schedules: listed }, context)

  // Rename without template and disable with unchanged template both pass IPC and writer.
  const renameInput = { ...check, id: 's-legacy-until', command: legacyCommand, name: 'legacy-renamed', enabled: true }
  validateMembersRequest('schedules.set', { ownerKind: 'bot', ownerId: 'bot-a', input: renameInput }, context)
  const renamed = await registry.setSchedule('bot-a', renameInput)
  assert.deepEqual([renamed.name, renamed.template.until], ['legacy-renamed', '2026-12-10'])

  const disableInput = { ...renameInput, template: legacyTemplate, enabled: false }
  validateMembersRequest('schedules.set', { ownerKind: 'bot', ownerId: 'bot-a', input: disableInput }, context)
  const disabled = await registry.setSchedule('bot-a', disableInput)
  assert.equal(disabled.enabled, false)

  // Changing template.until to another non-ISO date is still rejected.
  await assert.rejects(
    registry.setSchedule('bot-a', { ...check, id: 's-legacy-until', command: undefined, template: { ...legacyTemplate, until: '2026-12-15' }, connect }),
    /SCHEDULE_TEMPLATE_INVALID/u,
  )
})

// The container path: parent facade -> schedules.remove request -> child dispatcher -> connectionRemoved effect.
test('schedules.remove carries removedBy to the connectionRemoved effect; absent stays absent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'schedule-removedby-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const seedPath = join(root, 'seed.json')
  await writeFile(seedPath, JSON.stringify({ schema: 'bellteam.bots.v1', bots: [{ id: 'bot-a', displayName: 'Synthetic', harness: 'grok', session: 'bot-a', project: '/unused' }] }))
  await mkdir(join(root, 'state'))
  await new BotRegistry({ seedPath, botsRoot: join(root, 'bots'), stateRoot: join(root, 'state/bots') }).initialize()
  await new OwnerProfile({ root }).initialize(); await new UserRules({ root }).initialize()
  const effects = []
  const context = { generation: 'test', leaseId: 'lease', rootId: 'root', ownerWrite: false, continuation: false }
  const child = createMembersDispatcher({ root, effect: async (method, params) => { effects.push([method, params]) }, projection: async () => {} })
  await child.control('initialize', { generation: 'test' }, { ...context, leaseId: null })
  await child.control('resume', {})
  const owner = { ownerKind: 'bot', ownerId: 'bot-a' }
  const ids = {}
  for (const name of ['self', 'other', 'unknown']) ids[name] = (await child.dispatch('schedules.set', { ...owner, input: { kind: 'once', at: '2999-01-01T00:00:00.000Z', command: 'true', connect } }, context)).schedule.id
  for (const [name, removedBy] of [['self', 'bot-a'], ['other', 'bot-b'], ['unknown', undefined]]) {
    const id = ids[name]
    const params = { ...owner, scheduleId: id, ...(removedBy && { removedBy }) }
    validateMembersRequest('schedules.remove', params, context)
    await child.dispatch('schedules.remove', params, context)
  }
  assert.deepEqual(effects.filter(([method]) => method === 'schedules.connectionRemoved').map(([, p]) => [p.schedule.id, p.removedBy]),
    [[ids.self, 'bot-a'], [ids.other, 'bot-b'], [ids.unknown, undefined]])
})
