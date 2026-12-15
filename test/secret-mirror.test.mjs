import assert from 'node:assert/strict'
import test from 'node:test'
import { createUsageFacade } from '../src/usage/facade.mjs'

// secret-mirror.md: the facade turns projected status changes into lifecycle events, without a value or a path.
const row = (id, status, extra = {}) => ({ type: 'secret', revision: 1, value: { id, botId: 'bot-a', roomId: null, toolId: 'tool', label: 'L', message: 'm', at: 't', status, ...extra } })
function fixture() {
  const secrets = new Map()
  const projection = {
    get: (_kind, id) => { const item = secrets.get(id); if (!item) throw new Error('SECRET_REQUEST_NOT_FOUND'); return structuredClone(item) },
    accept: ({ value }) => { secrets.set(value.id, structuredClone(value)) },
    pendingSecrets: () => [...secrets.values()].filter(item => item.status === 'pending').map(item => structuredClone(item)),
  }
  const facade = createUsageFacade({ projection, request: async () => null })
  const seen = []
  facade.secretRequests.watchLifecycle(event => seen.push(event))
  return { facade, seen }
}

test('created, submitted and cancelled are raised once per status change; the path never leaves', () => {
  const { facade, seen } = fixture()
  facade.accept(row('a', 'pending'), 1)
  facade.accept(row('a', 'pending', { notification: 'sent' }), 1)
  facade.accept(row('a', 'submitted', { path: '/secret/file', notification: 'sent' }), 1)
  facade.accept(row('b', 'pending', { botId: null, terminalId: 't1', purpose: 'terminal.ssh' }), 1)
  facade.accept(row('b', 'cancelled', { botId: null }), 1)
  assert.deepEqual(seen.map(({ event, item }) => [event, item.id]), [['created', 'a'], ['submitted', 'a'], ['created', 'b'], ['cancelled', 'b']])
  assert.ok(seen.every(({ item }) => !('path' in item) && !('value' in item)))
})

test('pending lists open requests only, without the path, and a throwing listener does not break accept', () => {
  const { facade } = fixture()
  facade.secretRequests.watchLifecycle(() => { throw new Error('listener') })
  facade.accept(row('a', 'pending'), 1)
  facade.accept(row('b', 'submitted', { path: '/p' }), 1)
  assert.deepEqual(facade.secretRequests.pending().map(item => item.id), ['a'])
})
