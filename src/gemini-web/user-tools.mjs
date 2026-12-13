// User-tool backends (README §5): each user-global MCP server (GitHub MCP etc.) is reached through run-user-tool.mjs, as the seat user.
// The registration source is the claude config (HARNESS_ALIASES['gemini-web'] = 'claude' once runtime adds it; until then this passes 'claude').
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import { listUserTools } from '../user-tools.mjs'
import { createMcpBackend } from './mcp-backend.mjs'

const RUNNER = fileURLToPath(new URL('../run-user-tool.mjs', import.meta.url))

// -> backends named `<server>.<tool>`; a broken server is skipped (its names just do not appear).
export function createUserToolBackends({ harness = 'claude', list = listUserTools, connectFor = name => async () => {
  const client = new Client({ name: 'gemini-web', version: '1' })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [RUNNER, harness, name] }))
  return client
} } = {}) {
  return list(harness).map(({ name }) => createMcpBackend({ prefix: name + '.', connect: connectFor(name) }))
}
