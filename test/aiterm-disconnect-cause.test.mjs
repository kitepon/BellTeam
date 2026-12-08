import assert from 'node:assert/strict'
import test from 'node:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AitermClient } from '../src/aiterm-client.mjs'
import { captureMcpDisconnect, mcpDisconnectContext } from '../src/mcp-request-context.mjs'
import { diagnosticRequestContext } from '../src/diagnostic-request-context.mjs'

// A fake aiterm-mcp: answers initialize, then dies on the first tools/call.
const server = [
  '#!/usr/bin/env node',
  "let buffer = ''",
  "process.stdin.on('data', chunk => {",
  '  buffer += chunk',
  "  for (const line of buffer.split('\\n').slice(0, -1)) {",
  '    const message = JSON.parse(line)',
  "    if (message.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: {}, serverInfo: { name: 'fake', version: '0' } } }) + '\\n')",
  "    if (message.method === 'tools/call') process.kill(process.pid, process.env.FAKE_SIGNAL)",
  '  }',
  "  buffer = buffer.slice(buffer.lastIndexOf('\\n') + 1)",
  '})',
].join('\n')

async function fixture(signal) {
  const dir = await mkdtemp(join(tmpdir(), 'bellteam-disconnect-'))
  await writeFile(join(dir, 'aiterm-mcp'), server)
  await chmod(join(dir, 'aiterm-mcp'), 0o755)
  const client = new AitermClient({ env: { PATH: dir + ':' + process.env.PATH, FAKE_SIGNAL: signal },
    runtimeCapture: { generation: 'g', components: { 'runtime-aiterm-mcp': { origin: 'builtin' } } } })
  return { dir, client }
}

test('child killed mid pty_send: the close error names signal and initiator, and the 500 text carries it', async () => {
  const { dir, client } = await fixture('SIGKILL')
  try {
    const error = await client.call('pty_send', { text: 'private-canary' }).catch(e => e)
    assert.deepEqual(mcpDisconnectContext(error), { exit_code: null, signal: 'SIGKILL', initiator: 'child' })
    const text = JSON.stringify(diagnosticRequestContext({ method: 'GET', url: '/api/bots' }, [], error))
    assert.match(text, /mcp_disconnect=\{[^}]*SIGKILL/u)
    assert.doesNotMatch(text, /private-canary/u)
  } finally { await client.close().catch(() => {}); await rm(dir, { recursive: true, force: true }) }
})

test('disconnect context is sanitized and absent on unrelated errors', () => {
  assert.equal(mcpDisconnectContext(new Error('x')), null)
  assert.equal(mcpDisconnectContext(null), null)
  const error = captureMcpDisconnect(new Error('x'), { exit_code: 3.5, signal: 'secret text', initiator: 'self' })
  assert.deepEqual(mcpDisconnectContext(error), { exit_code: null, signal: null, initiator: 'self' })
})
