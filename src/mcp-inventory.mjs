// MCP inventory projection and the McpInventorySync state machine (docs/architecture/modules/runtime/mcp-inventory.md).
// Commercial standard MCPs are fixed and read-only; personal ones come from the registry (editable), the host overlay and the seat user's own CLI configs (read-only).
import { readFile } from 'node:fs/promises'
import { HARNESS_TABLE } from './members/harness-table.mjs'
import syncMachine from './mcp-inventory-sync.machine.json' with { type: 'json' }
import { RESERVED_MCP_IDS, validatePersonalMcp } from './personal-mcp-store.mjs'
import { safeMessage } from './harness-entries.mjs'

const HARNESSES = Object.keys(HARNESS_TABLE).filter(id => HARNESS_TABLE[id].runsCli)
const COMMERCIAL = [
  { id: 'bellteam', name: 'BellTeam', managedBy: 'builtin', transport: 'http', summary: 'BellTeam core seat tools', configPreview: { endpoint: 'internal' } },
  { id: 'aiterm', name: 'Aiterm', managedBy: 'builtin', transport: 'stdio', summary: 'Terminal and agent tools', configPreview: { endpoint: 'builtin' } },
  { id: 'call-bridge', name: 'Call Bridge', managedBy: 'feature_setting', transport: 'http', summary: 'External connection MCP (controlled by the External Connection setting)', configPreview: { endpoint: 'internal' } },
  { id: 'lattice-code-graph', name: 'Lattice Code Graph', managedBy: 'builtin', transport: 'stdio', summary: 'Lattice code graph and impact analysis', configPreview: { endpoint: 'builtin' } },
  { id: 'approval-box', name: 'Approval Box', managedBy: 'builtin', transport: 'stdio', summary: 'Approval Box decisions', configPreview: { endpoint: 'builtin' } },
]
const failure = (code, status) => Object.assign(new Error(code), { code, status })
const unique = list => [...new Set(list)]
// The state after the event, or undefined when the machine has no such transition.
const syncState = (state, event) => syncMachine.states[state].on?.[event]?.target

export function createMcpInventory({ store, userToolNames = async () => [], overlayPath = '/srv/bellteam/shared/tools/harness-products.local.json', apply, restartIdleSeats = async () => {}, callBridgeEnabled = () => true, approvalBoxFailure = () => null, watchRegistration = () => {}, now = () => new Date().toISOString() }) {
  let sync = { state: syncMachine.initial, lastAppliedAt: null, error: null }
  // Passes this inventory did not start (boot, members, feature switch); during its own apply, the apply decides.
  watchRegistration(failures => {
    const state = syncState(sync.state, failures.length ? 'PASS_FAILED' : 'PASS_OK')
    if (!state) return
    sync = { state, lastAppliedAt: sync.lastAppliedAt, error: failures.length ? failures.join(' / ') : null }
  })
  let chain = Promise.resolve()
  const serialize = job => { const run = chain.then(job); chain = run.catch(() => {}); return run }

  // Host overlay: the MCP server names its E1 files declare (command items cannot be read without running them, so they are not listed).
  async function hostItems() {
    let overlay
    try { overlay = JSON.parse(await readFile(overlayPath, 'utf8')) } catch { return [] }
    const items = []
    for (const { file } of Array.isArray(overlay) ? overlay : []) {
      if (typeof file !== 'string') continue
      try {
        for (const [id, byHarness] of Object.entries(JSON.parse(await readFile(file, 'utf8')).mcpServers ?? {})) {
          const entry = Object.values(byHarness ?? {})[0] ?? {}
          items.push({ id, name: id, origin: 'personal', editable: false, managedBy: 'host_file', transport: entry.url || entry.serverUrl ? 'http' : 'stdio', harnesses: Object.keys(byHarness ?? {}).filter(name => name !== 'gemini'), status: 'active', summary: '', configPreview: { endpoint: 'host' } })
        }
      } catch { /* an unreadable E1 file is simply not listed */ }
    }
    return items
  }
  const commercialItems = () => COMMERCIAL.map(item => ({ ...item, origin: 'commercial', editable: false, harnesses: HARNESSES, status: (item.id === 'call-bridge' && !callBridgeEnabled()) || (item.id === 'approval-box' && approvalBoxFailure()) ? 'inactive' : 'active' }))
  // An unwritten Approval Box registration file is reported as apply_failed (the only state the clients show an error and 再同期 for) until a later pass writes it.
  const syncView = () => {
    if (!approvalBoxFailure() || sync.state === 'applying') return { ...sync }
    const message = 'Approval Boxの登録を保存できませんでした。再同期してください。'
    return { state: 'apply_failed', lastAppliedAt: sync.lastAppliedAt, error: sync.error ? `${sync.error} / ${message}` : message }
  }
  const personalItem = record => ({
    id: record.id, name: record.name, origin: 'personal', editable: true, managedBy: 'personal_registry', transport: record.transport, harnesses: HARNESSES, status: 'active', summary: record.name,
    // Values never leave: a URL shows origin and path only (a query string can carry a token), env and headers show key names.
    configPreview: record.transport === 'stdio' ? { command: record.command } : { endpoint: (({ origin, pathname }) => origin + pathname)(new URL(record.url)) },
    ...(record.env ? { envKeys: Object.keys(record.env) } : {}), ...(record.headers ? { headerKeys: Object.keys(record.headers) } : {}),
  })
  async function cliItems(known) {
    let tools
    try { tools = await userToolNames() } catch { return [] }
    const byName = new Map()
    for (const { harness, name, kind } of tools) {
      if (known.has(name)) continue
      const item = byName.get(name) ?? { id: name, name, origin: 'personal', editable: false, managedBy: 'cli_config', transport: kind === 'http' ? 'http' : 'stdio', harnesses: [], status: 'active', summary: '', configPreview: { endpoint: 'cli' } }
      item.harnesses = unique([...item.harnesses, harness])
      byName.set(name, item)
    }
    return [...byName.values()]
  }
  async function list() {
    const [host, personal] = [await hostItems(), store.list().map(personalItem)]
    const known = new Set([...RESERVED_MCP_IDS, ...host.map(item => item.id), ...personal.map(item => item.id)])
    return { schema: 'bellteam.mcp-inventory.v1', items: [...commercialItems(), ...personal, ...host, ...await cliItems(known)], sync: syncView() }
  }
  const knownIds = async () => new Set([...RESERVED_MCP_IDS, ...(await hostItems()).map(item => item.id), ...store.list().map(record => record.id), ...(await cliItems(new Set())).map(item => item.id)])

  // The one writer path: the store is already saved; configureHarnesses applies it to every harness, then idle seats restart on their own (not awaited).
  async function applyNow() {
    sync = { ...sync, state: syncState(sync.state, 'APPLY') }
    try {
      const failures = (await apply())?.personalFailures ?? []
      sync = failures.length
        ? { state: syncState(sync.state, 'FAILED'), lastAppliedAt: sync.lastAppliedAt, error: failures.join(' / ') }
        : { state: syncState(sync.state, 'APPLIED'), lastAppliedAt: now(), error: null }
      void Promise.resolve().then(restartIdleSeats).catch(() => {})
    } catch (error) {
      sync = { state: syncState(sync.state, 'FAILED'), lastAppliedAt: sync.lastAppliedAt, error: safeMessage(error) }
    }
  }

  return {
    list,
    sync: syncView,
    async add(input) {
      const record = validatePersonalMcp(input)
      return serialize(async () => {
        if ((await knownIds()).has(record.id)) throw failure('MCP_ID_CONFLICT', 409)
        await store.replace([...store.list(), record])
        await applyNow()
        return { item: personalItem(record), sync: syncView() }
      })
    },
    remove(id) {
      return serialize(async () => {
        const records = store.list()
        if (!records.some(record => record.id === id)) throw (await knownIds()).has(id) ? failure('MCP_NOT_EDITABLE', 403) : failure('MCP_NOT_FOUND', 404)
        await store.replace(records.filter(record => record.id !== id))
        await applyNow()
        return { removed: id, sync: syncView() }
      })
    },
    resync: () => serialize(async () => { await applyNow(); return { sync: syncView() } }),
  }
}

// mcp-inventory.md "Registration after a CLI is installed": the pass that registers products cannot write for a CLI that is not there,
// so it runs again when one appears. `installed` is the install button's path (awaited, before usage reports the CLI ready);
// the watch covers a CLI installed by hand and found by a recheck.
export function createCliRegistration({ harnessCli, resync, stopped = () => false }) {
  const last = new Map(Object.values(harnessCli.installed() ?? {}).filter(({ state }) => state !== 'checking').map(({ harness, state }) => [harness, state]))
  const run = async () => { if (!stopped()) await Promise.resolve(resync()).catch(() => process.stderr.write('BellTeam: CLI導入後のMCP登録を実行できませんでした\n')) }
  const close = harnessCli.watch(({ harness, state }) => {
    if (state === 'checking') return
    const before = last.get(harness)
    last.set(harness, state)
    if (state === 'installed' && before !== undefined && before !== 'installed') void run()
  })
  return {
    async installed(harness) {
      if (last.get(harness) === 'installed') return
      last.set(harness, 'installed')
      await run()
    },
    close,
  }
}
