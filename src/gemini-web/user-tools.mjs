// User-tool backends (README §5): each user-global MCP server (GitHub MCP etc.) is run as the seat user through the runtime seat-process entry.
// The registration source is the claude config (HARNESS_ALIASES['gemini-web'] = 'claude' once runtime adds it; until then this passes 'claude').
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import { seatCommandSpec } from '../seat-command.mjs'
import { createMcpBackend } from './mcp-backend.mjs'

const CLI = fileURLToPath(new URL('../user-tools.mjs', import.meta.url))
const RUNNER = fileURLToPath(new URL('../run-user-tool.mjs', import.meta.url))

// run = the seat's run(command, args) (seat-process). -> backends named `<server>.<tool>`; a server that cannot start is skipped by the caller.
export async function createUserToolBackends({ run, project, harness = 'claude', spec = seatCommandSpec, transportFor = null }) {
  const { stdout } = await run(process.execPath, [CLI, 'list', harness])
  const listed = JSON.parse(stdout)
  if (listed?.schema !== 'bellteam.user-tools.v1' || !Array.isArray(listed.tools)) throw new Error('USER_TOOL_LIST_FAILED')
  return listed.tools.filter(tool => /^[A-Za-z0-9_-]{1,64}$/u.test(tool?.name ?? '')).map(({ name }) => createMcpBackend({ prefix: name + '.', connect: async () => {
    const client = new Client({ name: 'gemini-web', version: '1' })
    // The server process is started by the privileged seat entry as the seat user; stdio stays attached for the MCP session.
    const s = spec(process.execPath, [RUNNER, harness, name], { project })
    await client.connect(transportFor ? transportFor(name) : new StdioClientTransport({ command: s.command, args: s.args, env: s.env }))
    return client
  } }))
}
