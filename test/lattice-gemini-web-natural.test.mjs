import assert from 'node:assert/strict'
import test from 'node:test'
import { nudgeMessage, processWaitEntry } from '../src/lattice/nudge.mjs'
import { brokenWaitMessage, orphanCardMessage, scheduleWaitMessage, waitAlertMessage, waitAlertSweep } from '../src/lattice/wait-alerts.mjs'
import { addCheckRefusal, startCheckRefusal, doneRootCauseRefusal, taskKindRefusal, assertBugFixDone, createAddGate, isGeminiWeb } from '../src/lattice/add-gate.mjs'
import { latticeToolHandlers } from '../src/lattice/mcp.mjs'

// Owner 2026-12-17 14:20 JST: nothing sent to a gemini-web seat may carry a command, a flag, a JSON arg array or a local skill path.
const COMMAND = /\blattice (todo|plan|status)|\blattice tool args|--[a-z]|\["|\{"|SKILL\.md|who-owns|request_decision|todo (start|retract|done|block|retire|waits)|plan (show|revise|backchain)|\bargs\b|\{id,/u
const card = (taskId, state) => ({ plan: 'p1', taskId, title: 'T-' + taskId, state, lane: 'bot-a', id: 'p1/' + taskId })
const phase = status => ({ plan: 'p1', phaseId: 'main', title: 'M', status, auditRequired: status === 'gate_ready' })
const news = { item: { ref: 'beta/p/t9', kind: 'task', state: 'settled', targetTitle: 'X' }, stateChanged: true, contentChanged: false }
const entries = [
  { projectId: 'alpha', card: card('t1', 'ready') }, { projectId: 'alpha', card: card('t2', 'in-progress') }, { projectId: 'alpha', card: card('t3', 'ready'), reassign: true },
  ...['reviewing', 'rejected', 'gate_ready'].map(status => ({ projectId: 'alpha', auditPhase: phase(status) })),
  { projectId: 'alpha', auditPhase: { ...phase('gate_ready'), auditRequired: false } },
  { projectId: 'alpha', card: card('t4', 'ready'), news },
]
const wait = processWaitEntry({ id: 'pw-1', name: 'build', leaseCount: 2, ownerId: 'bot-a', startedAt: '2026-12-16T11:00:00Z', connect: { project: 'p', plan: 'pl', task: 't1' } }, Date.parse('2026-12-16T11:01:00Z'))

test('nudge: every web text is plain words; the standard text keeps its commands', () => {
  const web = nudgeMessage([...entries, wait], true), standard = nudgeMessage([...entries, wait], false)
  assert.doesNotMatch(web, COMMAND)
  assert.match(web, /can start -> start it now/u)
  assert.match(standard, /`lattice todo start --plan p1 --task t1`/u)
  assert.match(standard, /`todo retract`/u)
})

test('nudge: the omission line of a long web message is plain words too', () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ projectId: 'alpha', card: { ...card('t' + i, 'ready'), title: 'x'.repeat(60) } }))
  const web = nudgeMessage(many, true)
  assert.match(web, /more of your tasks/u)
  assert.doesNotMatch(web, COMMAND)
  assert.match(nudgeMessage(many, false), /`lattice status`/u)
})

const edge = { from: 'alpha/p/t1', to: 'beta/p/t2', kind: 'task_connection', reason: 'needs', remove_command: { project_id: 'alpha', argv: ['todo', 'connect', 'condition', 'remove', '--task', 't1'] }, resolve_hint: 'remove one' }
const chain = { id: 'a'.repeat(64), cycle: ['alpha/p/t1', 'beta/p/t2'], charts_involved: ['alpha'], affected_downstream: ['alpha/p/t3'], edges: [edge] }

test('wait alerts: deadlock, broken, dead schedule and missing card messages for a web seat carry no command', () => {
  const texts = [waitAlertMessage(chain, true), brokenWaitMessage({ id: 'b'.repeat(64), task_ref: 'task:alpha/p/t1', target_ref: 'task:beta/p/t2', kind: 'k', remove_command: edge.remove_command }, true),
    scheduleWaitMessage({ project: 'alpha', plan: 'p', task: 't1', schedule_id: 's1', schedule_name: 'n', state: 'missing (deleted)' }, true),
    orphanCardMessage({ project: 'alpha', plan: 'p', task: 't1', added_by: 'bot-a' }, true)]
  for (const text of texts) assert.doesNotMatch(text, COMMAND)
  assert.match(waitAlertMessage(chain), /"args":\["todo"/u)
  assert.match(orphanCardMessage({ project: 'alpha', plan: 'p', task: 't1' }), /session_label/u)
})

test('wait alerts sweep: a gemini-web owner gets the plain text, another owner the exact call', async () => {
  const sent = {}, record = {}
  const effect = async (method, params) => { sent[params.target] = params.message; return { delivery: 'running' } }
  await waitAlertSweep({ deadlocks: [{ id: chain.id, charts_involved: ['alpha', 'beta'], cycle: chain.cycle }], brokenWaits: [] },
    { ownerOf: id => ({ alpha: 'bot-w', beta: 'bot-s' })[id], fetchChain: async () => chain, effect, record, save: async () => {}, log() {}, webSeats: async () => new Set(['bot-w']) })
  assert.doesNotMatch(sent['bot-w'], COMMAND)
  assert.match(sent['bot-s'], /"args":\["todo"/u)
})

test('add-gate: refusals to a gemini-web seat name no skill path, script or command', async () => {
  const web = { id: 'bot-w', name: 'W', harness: 'gemini-web' }, target = { projectId: 'p', plan: 'p1', task: 't1' }
  assert.equal(isGeminiWeb(web), true)
  assert.equal(isGeminiWeb({ id: 'x' }), false)
  const texts = [addCheckRefusal([web], web).message, startCheckRefusal(target, web).message, doneRootCauseRefusal(target, 'x', true).message, taskKindRefusal(['tasks[0]'], true).message]
  const cards = [{ plan: 'p1', taskId: 't1', kind: 'bug', state: 'in-progress' }]
  for (const message of ['', '原因: unknown', '止血: 暫定措置です']) {
    texts.push(await assertBugFixDone({ ...target, message }, async () => cards, true).then(() => '', error => error.message))
  }
  assert.ok(texts.every(text => text.length > 0))
  for (const text of texts) assert.doesNotMatch(text, COMMAND)
  assert.match(addCheckRefusal([web], { id: 'bot-s' }).message, /SKILL\.md/u)
  assert.match(startCheckRefusal(target, null).message, /who-owns\.mjs/u)
})

test('mcp: a gemini-web caller gets the plain first refusal of todo start and of todo block; others keep the old text', async () => {
  const registry = new Map([['bot-w', { id: 'bot-w', name: 'W', harness: 'gemini-web' }], ['bot-s', { id: 'bot-s', name: 'S' }]])
  const call = (from, args) => latticeToolHandlers.lattice({ lattice: { run: async () => ({ exitCode: 0, result: {} }) }, from, args: { project: 'p', args }, registry, addGate: createAddGate() })
  const start = ['todo', 'start', '--plan', 'p1', '--task', 't1']
  await assert.rejects(call('bot-w', start), error => { assert.doesNotMatch(error.message, COMMAND); return /TODO_START_OWNER_CHECK_REQUIRED/u.test(error.message) })
  await assert.rejects(call('bot-s', start), /who-owns\.mjs/u)
  await assert.rejects(call('bot-w', ['todo', 'block']), error => { assert.doesNotMatch(error.message, COMMAND); return true })
  await assert.rejects(call('bot-s', ['todo', 'block']), /todo block is retired/u)
})
