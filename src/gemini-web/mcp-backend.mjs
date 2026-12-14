// MCP backends for SeatToolHub (README §5): seat-mcp, call-bridge and user tools are all MCP servers reached over streamable HTTP.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const textOf = result => (result.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n')

// -> backend { names(), call(), init() }. `headers` carry the seat name (X-Bellteam-Seat) or caller id (X-Call-Bridge-Caller-Id).
export function createMcpBackend({ url, headers, prefix = '', connect = async () => {
  const client = new Client({ name: 'gemini-web', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  return client
} }) {
  let client = null
  let tools = []
  return {
    async init() { client = await connect(); tools = (await client.listTools()).tools },
    names: () => tools.map(tool => prefix + tool.name),
    describe: () => tools.map(({ name, description = '', inputSchema = {} }) => ({ name: prefix + name, description, inputSchema })),
    readOnly: name => tools.find(tool => prefix + tool.name === name)?.annotations?.readOnlyHint === true,
    close: async () => { await client?.close() },
    async call(name, args) {
      const result = await client.callTool({ name: name.slice(prefix.length), arguments: args })
      if (result.isError) throw new Error(textOf(result) || 'MCP_TOOL_ERROR')
      // An MCP image block (browser_screenshot ...) is kept, so the driver can paste it into the next send like read_image does.
      const images = (result.content ?? []).filter(part => part.type === 'image' && typeof part.data === 'string' && part.data).map(part => part.data)
      return images.length ? { text: textOf(result), images } : textOf(result)
    },
  }
}
