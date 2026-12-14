// SeatToolHub (README §3, §5): one catalog over the seat's tool backends.
// A backend is { names(), call(tool, args), describe?() -> [{ name, description, inputSchema }] }.
import { SEAT_FS_MUTATING } from './seat-fs.mjs'

export const NEW_CHAT = Symbol.for('gemini-web.new_chat')

export function createToolHub(backends) {
  const route = new Map()
  for (const backend of backends) for (const name of backend.names()) if (!route.has(name)) route.set(name, backend)
  const describe = names => names.map(name => {
    const found = route.get(name)?.describe?.().find(tool => tool.name === name)
    return found ?? { name, error: route.has(name) ? 'no schema available' : 'unknown tool' }
  })
  const META = ['expand_tools', 'new_chat']
  return {
    // A change to the seat's world: anything but the META tools and the backends' read-only tools (a backend without readOnly() is never read-only).
    isMutating: tool => route.has(tool) && !route.get(tool).readOnly?.(tool),
    names: () => [...route.keys(), ...META],
    // Compact catalog for the first prompt: names only; expand_tools gives the detail on demand.
    catalog: () => [...route.keys(), ...META].join(', '),
    async call(tool, args = {}) {
      if (tool === 'expand_tools') return describe(Array.isArray(args.names) ? args.names.filter(name => typeof name === 'string') : [])
      if (tool === 'new_chat') return { [NEW_CHAT]: true, text: '新しいチャットで続けます' }
      const backend = route.get(tool)
      if (!backend) return { error: `unknown tool ${tool}` }
      try { return await backend.call(tool, args) } catch (error) { return { error: String(error.message ?? error) } }
    },
  }
}

export const fsBackend = fs => ({ names: () => fs.names, call: (tool, args) => fs.call(tool, args), describe: () => fs.describe(), readOnly: tool => !SEAT_FS_MUTATING.includes(tool) })
