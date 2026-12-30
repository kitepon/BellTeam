// seat-clones SC8b (usage): the asking clone comes from the resolved seat, is stored on the card and travels with the answer.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { OwnerQuestions } from '../src/owner-questions.mjs'
import { SecretRequests } from '../src/secret-requests.mjs'
import { createSecretUse } from '../src/secret-use.mjs'
import { createUsageApi } from '../src/usage/http-api.mjs'
import { usageEffectValid } from '../src/usage/channel-protocol.mjs'
import { usageProjectionRecordValid } from '../src/usage/projection.mjs'
import { validateUsageRequest } from '../src/usage/process-schema.mjs'

const clone = { cloneId: '0123456789ab', cloneDir: '/srv/bellteam/bots/bot-a/work/.clones/0123456789ab' }
const bots = new Map([['bot-a', { id: 'bot-a' }]])

async function post(api, path, body) {
  const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', headers: { 'content-type': 'application/json' } })
  await api(request, { writeHead() {}, setHeader() {}, end() {} }, new URL(path, 'http://localhost'))
}

test('internal create takes cloneId from the seat, never from the body; main seat gets none', async () => {
  const created = []
  const store = { create: async input => { created.push(input); return input } }
  let seat = { botId: 'bot-a', fork: null, clone }
  const api = createUsageApi({ internal: true, secretRequests: store, ownerQuestions: store, resolveSeat: async () => seat })
  await post(api, '/api/secret-requests', { botId: 'bot-a', cloneId: 'ffffffffffff' })
  await post(api, '/api/owner-questions', { botId: 'bot-a' })
  seat = { botId: 'bot-a', fork: null }
  await post(api, '/api/owner-questions', { botId: 'bot-a', cloneId: 'ffffffffffff' })
  assert.deepEqual(created, [{ botId: 'bot-a', cloneId: clone.cloneId }, { botId: 'bot-a', cloneId: clone.cloneId }, { botId: 'bot-a' }])
})

test('cards keep the asking clone through answer, child IPC and projection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bellteam-clone-cards-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const notified = []
  const questions = new OwnerQuestions({ root, bots, notify: async item => notified.push(item) })
  await questions.initialize()
  const secrets = new SecretRequests({ root, bots, rooms: new Map(), notify: async item => notified.push(item) })
  await secrets.initialize()
  t.after(() => secrets.close())
  const question = await questions.create({ botId: 'bot-a', question: 'q', options: ['a', 'b'], cloneId: clone.cloneId })
  await questions.answer(question.id, { choice: 'a' })
  const secret = await secrets.create({ botId: 'bot-a', toolId: 'github', label: 'l', message: 'm', cloneId: clone.cloneId })
  await secrets.cancel(secret.id)
  assert.deepEqual(notified.map(item => item.cloneId), [clone.cloneId, clone.cloneId])
  assert.equal(usageProjectionRecordValid({ type: 'question', value: questions.get(question.id), revision: 0 }), true)
  assert.equal(usageProjectionRecordValid({ type: 'secret', value: secrets.get(secret.id), revision: 0 }), true)
  const actor = { kind: 'bot', botId: 'bot-a' }
  validateUsageRequest('questions.create', { question: 'q', options: ['a', 'b'], cloneId: clone.cloneId }, actor)
  validateUsageRequest('secrets.create', { toolId: 'github', label: 'l', message: 'm', cloneId: clone.cloneId }, actor)
  const context = { generation: 'g', rootId: '1', kind: 'root', method: 'questions.answer', mode: null, actor: { kind: 'owner', botId: null }, continuation: false }
  assert.equal(usageEffectValid('question.answered', { botId: 'bot-a', message: 'x', cloneId: clone.cloneId }, context), true)
  assert.equal(usageEffectValid('question.answered', { botId: 'bot-a', message: 'x', other: 1 }, context), false)
})

test('a clone runs use_secret in its own folder while the environment stays the Bot project', async () => {
  const runs = []
  const use = createSecretUse({ secretRequests: { get: () => ({ botId: 'bot-a', status: 'submitted' }), resolveValue: async () => 'v' },
    projectPath: id => '/srv/bots/' + id, runner: project => async (command, args) => { runs.push([project, command, args]); return { stdout: '', stderr: '', code: 0 } } })
  await use('x', { botId: 'bot-a', command: 'gh', args: ['auth'], cwd: clone.cloneDir })
  assert.deepEqual(runs, [['/srv/bots/bot-a', '/bin/sh', ['-c', 'cd -- "$1" && shift && exec "$@"', 'sh', clone.cloneDir, 'gh', 'auth']]])
})
