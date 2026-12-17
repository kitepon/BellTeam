// scope:"both" (Owner-approved 2026-12-17): one read over personal + shared; writes still refuse it; knowledge items carry the section body.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { BellTeamMemory, closeStoreSnapshots } from '../src/memory-service.mjs'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'memory-both-'))
  t.after(async () => { await closeStoreSnapshots(); await rm(root, { recursive: true, force: true }) })
  const a = join(root, 'bots/bot-a')
  await mkdir(a, { recursive: true })
  const memory = new BellTeamMemory({ root, registry: new Map([['bot-a', { id: 'bot-a', project: a }]]) })
  await memory.remember({ botId: 'bot-a', content: 'ペンギン 個人の記憶' })
  await memory.remember({ botId: 'bot-a', content: 'ペンギン 共通の記憶', scope: 'shared' })
  await memory.recordKnowledge({ botId: 'bot-a', title: 'ペンギン手順', content: 'ペンギンの個人手順' })
  await memory.recordKnowledge({ botId: 'bot-a', title: 'ペンギン共通手順', content: 'ペンギンの共通手順', scope: 'shared' })
  return memory
}

for (const readOnly of [false, true]) {
  test(`both reads personal then shared with per-item scope (readOnly=${readOnly})`, async t => {
    const memory = await setup(t)
    const recalled = await memory.recallMemory({ botId: 'bot-a', query: 'ペンギン', scope: 'both', readOnly })
    assert.equal(recalled.scope, 'both')
    assert.deepEqual(recalled.items.map(item => item.scope), ['personal', 'shared'])
    const searched = await memory.searchKnowledge({ botId: 'bot-a', query: 'ペンギン', scope: 'both', readOnly })
    const scopes = searched.items.map(item => item.scope)
    assert.ok(scopes.includes('personal') && scopes.includes('shared'))
    assert.equal(scopes.indexOf('shared') > scopes.lastIndexOf('personal'), true)
    const section = searched.items.find(item => item.path)
    assert.match(section.body, /ペンギン/u)
    assert.ok(section.body.length <= 2000)
  })
}

test('limit applies per store and default scope stays personal and unchanged', async t => {
  const memory = await setup(t)
  const both = await memory.recallMemory({ botId: 'bot-a', query: 'ペンギン', scope: 'both', limit: 1 })
  assert.equal(both.items.length, 2)
  const personal = await memory.recallMemory({ botId: 'bot-a', query: 'ペンギン' })
  assert.equal(personal.scope, 'personal')
  assert.equal(personal.items.length, 1)
  assert.equal('scope' in personal.items[0], false)
})

test('writes still refuse both', async t => {
  const memory = await setup(t)
  await assert.rejects(memory.remember({ botId: 'bot-a', content: 'x', scope: 'both' }), /MEMORY_SCOPE_INVALID/u)
  await assert.rejects(memory.pinMemory({ botId: 'bot-a', id: 'x', scope: 'both' }), /MEMORY_SCOPE_INVALID/u)
})
