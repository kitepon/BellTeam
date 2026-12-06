import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { callBellTeamTool } from '../src/mcp-tools.mjs'

// Synthetic fixtures only.
const fixture = async bots => {
  const dir = await mkdtemp(join(tmpdir(), 'sec173-'))
  const registry = new Map(bots.map(bot => [bot.id, { project: dir, harness: 'codex', name: bot.id, ...bot }]))
  registry.refresh = async () => registry
  registry.readMember = async id => registry.get(id)
  registry.update = async (id, changes) => { const next = { ...registry.get(id), ...changes }; registry.set(id, next); return next }
  registry.stored = []
  registry.setSchedule = async (id, schedule) => { registry.stored.push({ id, ...schedule }); return schedule }
  registry.removeSchedule = async (id, scheduleId) => { registry.stored.push({ removed: scheduleId, id }) }
  return { registry, dir }
}
const command = { kind: 'cron', expression: '* * * * *', command: 'true' }

test('a container Bot sets its own command schedule and its avatar from its project', async () => {
  const { registry, dir } = await fixture([{ id: 'bot-a' }])
  await callBellTeamTool({ name: 'set_schedule', arguments: command, from: 'bot-a', registry })
  assert.equal(registry.stored[0].id, 'bot-a')
  await writeFile(join(dir, 'a.png'), Buffer.from('iVBORw0KGgo=', 'base64'))
  await callBellTeamTool({ name: 'set_avatar', arguments: { path: 'a.png' }, from: 'bot-a', registry })
  assert.match(registry.get('bot-a').avatar, /^data:image\/png;base64,/u)
})

test('a remote seat acts on its own Bot only for schedules', async () => {
  const { registry } = await fixture([{ id: 'bot-r', terminalId: 'mac', projectRoot: '/Users/x/p' }, { id: 'bot-b' }])
  await assert.rejects(callBellTeamTool({ name: 'set_schedule', arguments: { ...command, botId: 'bot-b' }, from: 'bot-r', registry }), { code: 'SCHEDULE_FOREIGN_BOT_FORBIDDEN' })
  await assert.rejects(callBellTeamTool({ name: 'remove_schedule', arguments: { id: 's', botId: 'bot-b' }, from: 'bot-r', registry }), { code: 'SCHEDULE_FOREIGN_BOT_FORBIDDEN' })
  await callBellTeamTool({ name: 'set_schedule', arguments: command, from: 'bot-r', registry })
  assert.deepEqual(registry.stored.map(item => item.id), ['bot-r'])
})

test('a fork never stores a command schedule and never touches another Bot', async () => {
  const { registry } = await fixture([{ id: 'bot-a' }, { id: 'bot-b' }])
  const fork = { botId: 'bot-a' }
  await assert.rejects(callBellTeamTool({ name: 'set_schedule', arguments: command, from: 'bot-a', registry, fork }), { code: 'SCHEDULE_COMMAND_FORK_FORBIDDEN' })
  await assert.rejects(callBellTeamTool({ name: 'set_schedule', arguments: { kind: 'once', at: '2030-01-01T00:00:00Z', prompt: 'x', botId: 'bot-b' }, from: 'bot-a', registry, fork }), { code: 'SCHEDULE_FOREIGN_BOT_FORBIDDEN' })
  await callBellTeamTool({ name: 'set_schedule', arguments: { kind: 'once', at: '2030-01-01T00:00:00Z', prompt: 'x' }, from: 'bot-a', registry, fork })
  assert.equal(registry.stored.length, 1)
})

test('a remote seat reads no body file outside its project for set_avatar', async () => {
  const { registry, dir } = await fixture([{ id: 'bot-r', terminalId: 'mac', projectRoot: '/Users/x/p' }])
  const outside = await mkdtemp(join(tmpdir(), 'sec173-out-'))
  await writeFile(join(outside, 'hostname.png'), Buffer.from('iVBORw0KGgo=', 'base64'))
  await assert.rejects(callBellTeamTool({ name: 'set_avatar', arguments: { path: join(outside, 'hostname.png') }, from: 'bot-r', registry }), { message: 'IMAGE_PATH_INVALID' })
  await assert.rejects(callBellTeamTool({ name: 'set_avatar', arguments: { path: '/etc/hostname.png' }, from: 'bot-r', registry }), /IMAGE_PATH_INVALID|ENOENT/u)
  assert.equal(registry.get('bot-r').avatar, undefined)
  await writeFile(join(dir, 'in.png'), Buffer.from('iVBORw0KGgo=', 'base64'))
  await callBellTeamTool({ name: 'set_avatar', arguments: { path: join(dir, 'in.png') }, from: 'bot-r', registry })
  assert.ok(registry.get('bot-r').avatar)
})
