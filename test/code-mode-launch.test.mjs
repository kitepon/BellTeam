// docs/architecture/modules/execution/code-mode.md: which launches carry the gateway, and what stays direct.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteSeats } from '../src/remote-seats.mjs'
import { AitermTransport } from '../src/aiterm-transport.mjs'

const bot = { id: 'bot-aaaa1111', terminalId: 'mac-1', projectRoot: '/Users/quo/work/app', fastMode: false }

function fixture({ gateway = { command: '/opt/codemode/bin', args: [] }, written = { reason: null, path: '/Users/quo/.bellteam/codemode/m.json' } } = {}) {
  const manifests = []
  const terminals = { watch: () => () => {}, connection: {
    async target({ projectRoot }) {
      return { terminal: { ref: 't', target: {} }, cwd: projectRoot, accountOwner: 'owner', aitermVersion: '0.70.221',
        mcpServers: { kitetab: { command: 'kitetab', args: ['mcp'] } }, ...(gateway ? { codeMode: gateway } : {}) }
    },
    async writeCodeModeManifest(request) { manifests.push(request); return written },
  } }
  const ingress = { seatCredential: {
    async issue() { return { url: 'http://127.0.0.1:4183/api/seat-mcp', credentialRef: {} } }, async revoke() {}, async reveal() { return 'secret-token' },
  }, userTools: { callerReplace: true, list: async () => [{ name: 'notes' }, { name: 'private', codemode: false }] } }
  const seats = new RemoteSeats({ terminals, ingress, launchContext: async () => ({ text: 'RULES' }), throughlineBinary: async () => '/bin/throughline' })
  return { seats, manifests, terminals }
}

const prepare = (seats, { harness = 'codex-cli', member = bot, kind } = {}) =>
  seats.prepare(member, { harness, session_name: bot.id }, { harness, ...(kind ? { kind } : {}) })

test('a remote seat without native code mode gets one gateway; call-bridge and opted-out servers stay direct', async () => {
  for (const harness of ['codex-cli', 'codex-machine', 'cursor-machine', 'grok-machine', 'antigravity-machine']) {
    const { seats, manifests } = fixture()
    const prepared = await prepare(seats, { harness })
    const servers = prepared.args.mcp_config.mcpServers
    assert.deepEqual(Object.keys(servers).sort(), ['call-bridge', 'codemode', 'private'], harness)
    assert.deepEqual(servers.codemode.args, ['--config', '/Users/quo/.bellteam/codemode/m.json'])
    assert.equal(servers.codemode.env.BELLTEAM_MCP_TOKEN, '${BELLTEAM_MCP_TOKEN}')
    const { manifest } = manifests[0]
    assert.deepEqual(Object.keys(manifest.mcpServers).sort(), ['bellteam', 'kitetab', 'notes'])
    assert.deepEqual(Object.keys(manifest.mcpServers.bellteam).sort(), ['headers', 'url'])
    assert.deepEqual(manifest.mcpServers.kitetab, { command: 'kitetab', args: ['mcp'] })
    assert.equal(manifest.limits.maxTimeoutMs, 2147483647)
    assert.equal(JSON.stringify([servers, manifest]).includes('secret-token'), false)
    assert.equal(servers.codemode.approve, harness.startsWith('codex') ? true : undefined)
  }
})

test('native, fork, supervised, no terminal gateway and a failed manifest keep every server direct', async () => {
  const all = ['bellteam', 'call-bridge', 'kitetab', 'notes', 'private']
  for (const [name, setup, options] of [
    ['claude', {}, { harness: 'claude-code' }],
    ['fork', {}, { kind: 'fork' }],
    ['supervised', {}, { member: { ...bot, runtimeMode: 'supervised' } }],
    ['no gateway', { gateway: null }, {}],
    ['manifest refused', { written: { reason: 'TERMINAL_TIMEOUT' } }, {}],
  ]) {
    const prepared = await prepare(fixture(setup).seats, options)
    assert.deepEqual(Object.keys(prepared.args.mcp_config.mcpServers).sort(), all, name)
  }
})

test('the container launch names the runtime gateway only where runtime and the harness row say so', () => {
  const codeMode = (_bot, harness) => harness === 'antigravity' ? { command: 'mcp-lazy-codemode', args: ['--config', '/m.json'] } : null
  const transport = new AitermTransport({ client: {}, localSeatMcp: { internalPort: 4181, callBridgeEnabled: () => true, codeMode } })
  const servers = (harness, member = { id: 'bot-x' }) => Object.keys(transport.localSeatMcpArgs(member, harness).mcp_config?.mcpServers ?? {})
  assert.deepEqual(servers('antigravity-machine'), ['codemode'])
  assert.deepEqual(servers('grok-machine'), ['bellteam', 'call-bridge'])
  assert.deepEqual(servers('opencode-machine'), ['bellteam', 'call-bridge'])
  assert.deepEqual(servers('antigravity-machine', { id: 'bot-x', runtimeMode: 'supervised' }), ['bellteam', 'call-bridge'])
})

test('a codex seat recorded direct is resumed direct; one recorded with a gateway no longer offered starts fresh', async t => {
  for (const [name, record, gateway, expected] of [
    ['recorded direct', {}, undefined, [['call-bridge', 'codemode', 'private'], ['bellteam', 'call-bridge', 'kitetab', 'notes', 'private']]],
    ['gateway gone', { codeMode: true }, null, [['bellteam', 'call-bridge', 'kitetab', 'notes', 'private'], ['bellteam', 'call-bridge', 'kitetab', 'notes', 'private']]],
  ]) {
    const root = await mkdtemp(join(tmpdir(), 'codemode-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const { seats } = fixture(gateway === null ? { gateway } : {})
    seats.handoffContext = async () => ''
    const launches = []
    const client = { call: async (tool, args) => {
      if (tool === 'agent_launch') {
        launches.push(Object.keys(args.mcp_config.mcpServers).sort())
        if (launches.length === 1) throw Object.assign(new Error('aiterm: AGENT_RESUME_CONFLICT: x'), { aitermResponseReturned: true })
      }
      return { content: [], structuredContent: { schema: 'aiterm.agent-launch-result.v1', session_id: args.session_name ?? args.session_id, launch_id: 'd'.repeat(32), startup: { status: 'ready' } } }
    } }
    const path = join(root, 'launches.json')
    await writeFile(path, JSON.stringify({ launches: { [bot.id]: { harness: 'codex-cli', terminalMcp: { kitetab: { command: 'kitetab', args: ['mcp'] } }, userMcp: ['notes', 'private'], userDirect: ['private'], ...record } } }))
    const membersAdmission = { assertLease() {}, withLease: fn => fn('L'), capture() {}, assertOpen() {} }
    const transport = new AitermTransport({ client, membersAdmission, remoteSeats: seats, runtimeLaunchesPath: path })
    transport.captureLaunchRuntime = async () => ({ generation: 'g1' })
    await transport.wakeNow({ ...bot, harness: 'codex', project: join(root, 'bot'), session: bot.id }, { membersLease: 'L' })
    assert.deepEqual(launches, expected, name)
    const saved = JSON.parse(await readFile(path, 'utf8')).launches[bot.id]
    assert.equal(saved.codeMode, undefined, name)
    assert.deepEqual(saved.userDirect, ['private'], name)
  }
})
