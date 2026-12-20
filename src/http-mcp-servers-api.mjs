// Owner HTTP for the MCP inventory (docs/architecture/modules/runtime/mcp-inventory.md). The internal (Bot) port gets 403.
//   GET    /api/mcp-servers        -> { schema, items, sync }
//   POST   /api/mcp-servers        { id, name, transport, command/args/env | url/headers } -> 201 { item, sync }
//   DELETE /api/mcp-servers/:id    -> 200 { removed, sync }
//   POST   /api/mcp-servers/sync   -> 200 { sync }
import { json, readJson } from './http-response.mjs'
import { MAX_BODY } from './personal-mcp-store.mjs'

export function createMcpServersApi({ inventory, internal }) {
  return async (request, response, url) => {
    const [, root, rest, extra] = url.pathname.split('/')
    if (root !== 'api' || rest !== 'mcp-servers' ) return false
    if (internal) return json(response, 403, { error: 'MCP_INVENTORY_OWNER_REQUIRED' })
    const target = extra === undefined ? 'collection' : extra === 'sync' ? 'sync' : 'item'
    if (url.pathname.split('/').length > 4) return json(response, 404, { error: 'MCP_NOT_FOUND' })
    const methods = { collection: ['GET', 'POST'], sync: ['POST'], item: ['DELETE'] }[target]
    if (!methods.includes(request.method)) return json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    if (!inventory) return json(response, 503, { error: 'MCP_INVENTORY_UNAVAILABLE' })
    try {
      if (request.method === 'GET') return json(response, 200, await inventory.list())
      if (target === 'sync') return json(response, 200, await inventory.resync())
      if (request.method === 'DELETE') return json(response, 200, await inventory.remove(decodeURIComponent(extra)))
      return json(response, 201, await inventory.add(await readJson(request, MAX_BODY)))
    } catch (error) {
      if (error?.message === 'REQUEST_TOO_LARGE') return json(response, 413, { error: 'MCP_INPUT_INVALID' })
      if (error?.message === 'INVALID_JSON') return json(response, 400, { error: 'MCP_INPUT_INVALID' })
      if (error?.status >= 400 && error.status < 500 && /^MCP_/u.test(error.code ?? '')) return json(response, error.status, { error: error.code })
      throw error
    }
  }
}
