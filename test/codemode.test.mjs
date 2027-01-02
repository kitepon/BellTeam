import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { codemodeHarnesses, codemodeLaunch, keepEnvVars, manifestServer } from '../src/codemode.mjs'
import { configureHarnesses, writeHarnessConfig } from '../src/harness-config.mjs'
import { configureHarnessEntries } from '../src/harness-entries.mjs'
import { codemodeManifestPath, listUserTools } from '../src/user-tools.mjs'

const json = async path => JSON.parse(await readFile(path, 'utf8'))

test('manifest entries are strict, reference-only and refuse what the gateway cannot carry', () => {
  assert.deepEqual(manifestServer({ type: 'stdio', command: '/x', args: ['${env:A}'], env: { B: '1' }, tool_timeout_sec: 5, env_vars: ['A'] }),
    { command: '/x', args: ['${A}'], env: { B: '1' } })
  assert.deepEqual(manifestServer({ url: 'https://h.invalid/mcp', env_http_headers: { 'X-Seat': 'SEAT' }, bearer_token_env_var: 'TOKEN', startup_timeout_sec: 1 }),
    { url: 'https://h.invalid/mcp', headers: { 'X-Seat': '${SEAT}', Authorization: 'Bearer ${TOKEN}' } })
  for (const entry of [{ url: 'https://h.invalid', headersHelper: '/h.sh' }, { url: 'https://h.invalid', headers: { Authorization: 'literal' } }, { command: 'x', args: ['${A:-b}'] }, { command: 'x', enabled: false }])
    assert.equal(manifestServer(entry), null)
})

test('a referenced variable taken by env_vars stays in that stdio server\'s env', () => {
  const kitetab = manifestServer({ command: '/k', env_vars: ['AITERM_SESSION_ID', 'BELLTEAM_HOME'] })
  const servers = { bellteam: { url: 'https://h.invalid', headers: { 'X-Seat': '${AITERM_SESSION_ID}' } }, kitetab }
  assert.deepEqual(keepEnvVars(servers, { kitetab: ['AITERM_SESSION_ID', 'BELLTEAM_HOME'] }).kitetab, { command: '/k', env: { AITERM_SESSION_ID: '${AITERM_SESSION_ID}' } })
})

test('a native or switched-off harness and a missing gateway keep today\'s entries', () => {
  assert.deepEqual(codemodeHarnesses({ PATH: '/nonexistent' }), [])
  assert.deepEqual(codemodeHarnesses({ PATH: '/usr/bin', BELLTEAM_CODEMODE: 'off' }), [])
  assert.equal(codemodeLaunch('/nonexistent', 'antigravity', { PATH: '/nonexistent' }), null)
})

test('servers move behind the gateway, stay there on the next pass, and come back when switched off', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-codemode-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const home = join(dir, 'home')
  await mkdir(home)
  const entry = command => ({ claude: { command }, codex: { command }, cursor: { command } })
  const registry = join(dir, 'registry.json')
  const products = []
  for (const [product, server] of [['lattice', 'lattice-code-graph'], ['approval-box', 'approval-box']]) {
    const file = join(dir, `${product}.json`)
    await writeFile(file, JSON.stringify({ schema: 'bellteam.harness-entries.v1', product, version: '1', mcpServers: { [server]: entry(`/bin/${server}`) } }))
    products.push({ product, file })
  }
  await writeFile(registry, JSON.stringify(products))
  const codex = {}
  const appServer = async (_env, use) => use(async (method, params) => {
    if (method === 'config/read') return { config: { mcp_servers: structuredClone(codex) } }
    const [{ keyPath, value }] = params.edits
    const name = keyPath.split('.')[1]
    if (value === null) delete codex[name]
    else codex[name] = value
  })
  const personalMcps = [{ id: 'secret', name: 's', transport: 'http', url: 'https://s.invalid/mcp', headers: { Authorization: 'literal' } }, { id: 'open', name: 'o', transport: 'http', url: 'https://o.invalid/mcp' }]
  const pass = codemodeActive => configureHarnesses(new Map(), home, {
    codemodeActive, personalMcps, callBridge: { enabled: false }, aiterm: async () => null, relay: async () => null, run: async () => ({ stdout: '[]' }),
    cursorInstructions: async () => {}, aitermHooks: async () => {}, report: () => {},
    productEntries: (seatHome, options) => configureHarnessEntries(seatHome, { ...options, registry, overlay: join(dir, 'none'), appServer, run: async () => ({ stdout: '[]' }), report: () => {} }),
  })
  const cursor = () => json(join(home, '.cursor/mcp.json')).then(value => value.mcpServers)
  const active = ['codex', 'cursor', 'antigravity']

  await pass(active)
  assert.deepEqual(Object.keys(await cursor()).sort(), ['aiterm', 'approval-box', 'codemode', 'secret'])
  assert.deepEqual(Object.keys(codex).sort(), ['approval-box', 'codemode', 'secret'])
  const manifest = await json(codemodeManifestPath(home, 'cursor'))
  assert.deepEqual(Object.keys(manifest.mcpServers).sort(), ['bellteam', 'lattice-code-graph', 'open'])
  assert.equal(manifest.mcpServers.bellteam.headers['X-Aiterm-Session'] ?? Object.values(manifest.mcpServers.bellteam.headers)[0], '${AITERM_SESSION_ID}')
  assert.equal(manifest.limits.maxTimeoutMs, 2147483647)
  assert.ok(codex.codemode.env_vars.includes('AITERM_SESSION_ID'))
  assert.deepEqual((await json(join(home, '.cursor/cli-config.json'))).permissions.allow, ['Mcp(codemode:search)', 'Mcp(codemode:execute)'])
  assert.deepEqual(Object.keys((await json(codemodeManifestPath(home, 'antigravity'))).mcpServers), ['bellteam'])

  // The moved servers are still the seat user's tools; the ones that stay direct say so.
  const tools = Object.fromEntries(listUserTools('cursor', home).map(tool => [tool.name, tool.codemode]))
  assert.deepEqual(tools, { 'lattice-code-graph': undefined, open: undefined, secret: false, 'approval-box': false })

  await pass(active)
  assert.deepEqual(Object.keys(await cursor()).sort(), ['aiterm', 'approval-box', 'codemode', 'secret'])
  const config = join(home, '.codex/config.toml')
  await writeFile(config, `${await readFile(config, 'utf8')}\n[mcp_servers.codemode]\nargs = ["--config", ${JSON.stringify(codemodeManifestPath(home, 'codex'))}]\n`)
  await writeHarnessConfig(new Map(), home, { codemodeActive: active, callBridge: { enabled: false }, aiterm: async () => null, relay: async () => null })
  assert.doesNotMatch(await readFile(config, 'utf8'), /mcp_servers\.bellteam/u)

  await pass([])
  assert.deepEqual(Object.keys(await cursor()).sort(), ['aiterm', 'approval-box', 'bellteam', 'lattice-code-graph', 'open', 'secret'])
  assert.deepEqual(Object.keys(codex).sort(), ['approval-box', 'lattice-code-graph', 'open', 'secret'])
  await assert.rejects(readFile(codemodeManifestPath(home, 'cursor')), { code: 'ENOENT' })
})
