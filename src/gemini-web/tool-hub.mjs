// SeatToolHub (README §5): one catalog over the seat's tool backends. A backend is { names(), call(tool, args) }.
export function createToolHub(backends) {
  const route = new Map()
  for (const backend of backends) for (const name of backend.names()) if (!route.has(name)) route.set(name, backend)
  return {
    names: () => [...route.keys()],
    // Compact catalog for the first prompt: names only; expand_tools gives one tool's detail on demand.
    catalog: () => [...route.keys()].join(', '),
    async call(tool, args) {
      const backend = route.get(tool)
      if (!backend) return { error: `unknown tool ${tool}` }
      try { return await backend.call(tool, args) } catch (error) { return { error: String(error.message ?? error) } }
    },
  }
}

export const fsBackend = fs => ({ names: () => fs.names, call: (tool, args) => fs.call(tool, args) })
