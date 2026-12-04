import assert from 'node:assert/strict'
import test from 'node:test'
import { botScheduleTools, scheduleToolHandlers } from '../src/members/schedules-mcp.mjs'
import { createScheduleApi as compatibleApi } from '../src/http-schedule-api.mjs'
import { createScheduleApi } from '../src/members/schedules-http.mjs'
import { bellTeamTools, callBellTeamTool } from '../src/mcp-tools.mjs'

test('予定専用MCPはBot指定/省略とRegistry失敗を共通入口の編集なしで扱える', async () => {
  const calls = [], schedule = { id: 's-1', kind: 'interval_hours', intervalHours: 2, startHour: 9, endHour: 17, command: 'synthetic' }
  const registry = {
    async setSchedule(id, value) { calls.push(['set', id, value]); return value },
    async listSchedules(id) { calls.push(['list', id]); return [schedule] },
    async removeSchedule(id, scheduleId) { calls.push(['remove', id, scheduleId]) },
  }
  assert.deepEqual(await scheduleToolHandlers.set_schedule({ registry, from: 'bot-a', args: schedule }), { schedule })
  assert.deepEqual(await scheduleToolHandlers.list_schedules({ registry, from: 'bot-a', args: { botId: 'bot-b' } }), { schedules: [schedule] })
  assert.deepEqual(await scheduleToolHandlers.remove_schedule({ registry, from: 'bot-a', args: { id: 's-1' } }), { removed: 's-1' })
  assert.deepEqual(calls, [['set', 'bot-a', schedule], ['list', 'bot-b'], ['remove', 'bot-a', 's-1']])
  const failure = new Error('SCHEDULE_NOT_FOUND: s-1')
  registry.removeSchedule = async () => { throw failure }
  await assert.rejects(scheduleToolHandlers.remove_schedule({ registry, from: 'bot-a', args: { id: 's-1' } }), error => error === failure)
  for (const tool of botScheduleTools) {
    assert.equal(bellTeamTools.filter(item => item.name === tool.name).length, 1)
    assert.equal(bellTeamTools.find(item => item.name === tool.name), tool)
  }
  assert.equal(compatibleApi, createScheduleApi)
  // room v2: the room-only schedule tools are retired.
  assert.deepEqual(bellTeamTools.filter(tool => /room_schedule/u.test(tool.name)), [])
  assert.equal(Object.keys(scheduleToolHandlers).some(name => /room_schedule/u.test(name)), false)
})
