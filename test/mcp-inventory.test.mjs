import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpInventory } from '../src/mcp-inventory.mjs'
import { SeatRuntime } from '../src/seat-runtime.mjs'
import { createPersonalMcpStore } from '../src/personal-mcp-store.mjs'

const stdio = { id: 'my-tool', name: 'My tool', transport: 'stdio', command: 'my-mcp', env: { TOKEN: 'secret-canary' } }
async function rig(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mcp-inventory-'))
  const store = createPersonalMcpStore({ root })
  const applied = []
  const inventory = createMcpInventory({ store, overlayPath: join(root, 'absent-overlay.json'), apply: async () => { applied.push(store.list().map(record => record.id)); if (options.fail?.()) throw new Error('boom') },
    userToolNames: async () => options.cli ?? [], restartIdleSeats: async () => { applied.push('restart') }, now: () => 'T', ...options.extra })
  return { root, store, inventory, applied }
}
const code = promise => promise.then(() => null, error => error.code)

test('list: commercial standard items are read-only, nothing personal when empty, sync starts synced', async () => {
  const { inventory } = await rig()
  const list = await inventory.list()
  assert.equal(list.schema, 'bellteam.mcp-inventory.v1')
  assert.deepEqual(list.items.map(item => item.id), ['bellteam', 'aiterm', 'call-bridge', 'lattice-code-graph', 'approval-box'])
  assert.ok(list.items.every(item => item.origin === 'commercial' && item.editable === false))
  assert.deepEqual(list.sync, { state: 'synced', lastAppliedAt: null, error: null })
})

test('a pass started elsewhere (boot, members, feature switch) sets apply_failed and a later clean one clears it', async () => {
  const runtime = new SeatRuntime({ root: '/nonexistent', run: async () => ({}), stream: async () => ({}) })
  let failures = ['codex my-tool']
  runtime.call = async action => { if (failures === null) throw new Error('child died'); return action === 'configure-harnesses' ? { personalFailures: failures } : undefined }
  await runtime.configureHarnesses(new Map(), null, { enabled: false }) // boot: before the inventory exists
  const { inventory } = await rig({ extra: { watchRegistration: listener => runtime.watchRegistration(listener) } })
  assert.deepEqual(inventory.sync(), { state: 'apply_failed', lastAppliedAt: null, error: 'codex my-tool' })
  await runtime.writeHarnessConfig(new Map(), null, { enabled: false }) // applies no personal MCP, so it clears nothing
  assert.equal(inventory.sync().state, 'apply_failed')
  failures = []
  await runtime.configureMembersHarnesses(async () => [], null, () => ({ enabled: false }))
  assert.equal(inventory.sync().state, 'synced')
  failures = null
  await assert.rejects(runtime.configureHarnesses(new Map(), null, { enabled: false }))
  assert.equal(inventory.sync().state, 'apply_failed')
})

test('add: stores, applies once, restarts idle seats, never returns env or header values; remove undoes it', async () => {
  const { inventory, applied, store } = await rig()
  const added = await inventory.add({ ...stdio, headers: undefined })
  assert.equal(added.item.editable, true)
  assert.deepEqual(added.item.envKeys, ['TOKEN'])
  assert.equal(added.sync.state, 'synced')
  assert.doesNotMatch(JSON.stringify(await inventory.list()), /secret-canary/u)
  assert.deepEqual(store.list().map(record => record.id), ['my-tool'])
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(applied, [['my-tool'], 'restart'])
  assert.equal((await inventory.remove('my-tool')).removed, 'my-tool')
  assert.deepEqual(store.list(), [])
})

test('add/remove guards: reserved 409, conflict 409, cli and unknown ids, nothing written on a rejection', async () => {
  const { inventory, store } = await rig({ cli: [{ harness: 'claude', name: 'hand-made', kind: 'stdio' }, { harness: 'codex', name: 'hand-made', kind: 'stdio' }] })
  assert.equal(await code(inventory.add({ ...stdio, id: 'bellteam' })), 'MCP_ID_RESERVED')
  assert.equal(await code(inventory.add({ ...stdio, id: 'hand-made' })), 'MCP_ID_CONFLICT')
  assert.equal(await code(inventory.add({ ...stdio, command: '' })), 'MCP_INPUT_INVALID')
  await inventory.add(stdio)
  assert.equal(await code(inventory.add(stdio)), 'MCP_ID_CONFLICT')
  assert.equal(await code(inventory.remove('bellteam')), 'MCP_NOT_EDITABLE')
  assert.equal(await code(inventory.remove('hand-made')), 'MCP_NOT_EDITABLE')
  assert.equal(await code(inventory.remove('nothing')), 'MCP_NOT_FOUND')
  assert.deepEqual(store.list().map(record => record.id), ['my-tool'])
  const cli = (await inventory.list()).items.find(item => item.id === 'hand-made')
  assert.deepEqual([cli.origin, cli.editable, cli.managedBy, cli.harnesses], ['personal', false, 'cli_config', ['claude', 'codex']])
})

test('host overlay servers are listed read-only as host_file', async () => {
  const { inventory, root } = await rig()
  const e1 = join(root, 'e1.json'), overlay = join(root, 'overlay.json')
  await writeFile(e1, JSON.stringify({ mcpServers: { xarticle: { claude: { type: 'http', url: 'https://x' }, codex: { url: 'https://x' } } } }))
  await writeFile(overlay, JSON.stringify([{ product: 'xarticle', file: e1 }, { product: 'cmd', command: ['x'] }]))
  const hosted = createMcpInventory({ store: createPersonalMcpStore({ root }), overlayPath: overlay, apply: async () => {} })
  const item = (await hosted.list()).items.find(entry => entry.id === 'xarticle')
  assert.deepEqual([item.managedBy, item.editable, item.transport, item.harnesses], ['host_file', false, 'http', ['claude', 'codex']])
})

test('apply failure: the record stays, sync is apply_failed with a safe message, resync recovers; calls never interleave', async () => {
  let failing = true
  const { inventory, store } = await rig({ fail: () => failing })
  const result = await inventory.add(stdio)
  assert.deepEqual([result.sync.state, result.sync.error], ['apply_failed', 'boom'])
  assert.deepEqual(store.list().map(record => record.id), ['my-tool'])
  failing = false
  assert.equal((await inventory.resync()).sync.state, 'synced')
  const order = []
  const slow = createMcpInventory({ store, overlayPath: '/nonexistent', apply: async () => { order.push('start'); await new Promise(resolve => setTimeout(resolve, 5)); order.push('end') } })
  await Promise.all([slow.resync(), slow.resync(), slow.resync()])
  assert.deepEqual(order, ['start', 'end', 'start', 'end', 'start', 'end'])
})

test('an unwritten Approval Box registration shows as inactive and apply_failed until a resync writes it', async () => {
  let failed = 'write_failed'
  const { inventory } = await rig({ extra: { approvalBoxFailure: () => failed, apply: async () => { failed = null } } })
  const list = await inventory.list()
  assert.equal(list.items.find(item => item.id === 'approval-box').status, 'inactive')
  assert.equal(list.sync.state, 'apply_failed')
  assert.equal(inventory.sync().error, 'Approval Boxの登録を保存できませんでした。再同期してください。')
  assert.equal((await inventory.resync()).sync.state, 'synced')
  assert.equal((await inventory.list()).items.find(item => item.id === 'approval-box').status, 'active')
})

test('a harness that fails to write is reported as apply_failed, not synced, and resync clears it', async () => {
  let failures = ['grok の my-tool を適用できませんでした（boom）']
  const { inventory } = await rig({ extra: { apply: async () => ({ personalFailures: failures }) } })
  const added = await inventory.add(stdio)
  assert.equal(added.sync.state, 'apply_failed')
  assert.match(added.sync.error, /grok の my-tool/u)
  failures = []
  assert.equal((await inventory.resync()).sync.state, 'synced')
})
