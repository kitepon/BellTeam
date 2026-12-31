// The portable subset of XState that every runner (JavaScript, C#, Swift) understands.
// Rules and reasons: docs/architecture/modules/diagrams/README.md, "State machines".
const STATE_KEYS = new Set(['id', 'initial', 'states', 'type', 'on', 'always', 'after', 'onDone', 'entry', 'exit', 'tags', 'description'])
const TRANSITION_KEYS = new Set(['target', 'guard', 'actions', 'reenter', 'description'])
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const asList = value => value === undefined ? [] : Array.isArray(value) ? value : [value]

/** @returns {{problems: {at: string, text: string}[], guards: string[], actions: string[]}} */
export function inspectDefinition(definition) {
  const problems = [], guards = new Set(), actions = new Set()
  const bad = (at, text) => problems.push({ at: at || '(root)', text })
  const named = (value, at, names) => {
    if (!isObject(value) || typeof value.type !== 'string') return bad(at, 'must be written as { "type": "name", "params": { } }')
    for (const key of Object.keys(value)) if (key !== 'type' && key !== 'params') bad(at, `"${key}" is not allowed; use type and params`)
    if (/^@?xstate\./u.test(value.type)) return bad(at, `the built-in "${value.type}" is not allowed`)
    names.add(value.type)
  }
  const transitions = (value, at) => {
    for (const item of asList(value)) {
      if (!isObject(item)) { bad(at, 'a transition is an object, for example { "target": "idle" }'); continue }
      for (const key of Object.keys(item)) if (!TRANSITION_KEYS.has(key)) bad(at, `"${key}" is not allowed in a transition`)
      if (item.target !== undefined && typeof item.target !== 'string') bad(at, 'target is one state name')
      if (item.guard !== undefined) named(item.guard, `${at} guard`, guards)
      for (const action of asList(item.actions)) named(action, `${at} actions`, actions)
    }
  }
  const state = (node, at) => {
    if (!isObject(node)) return bad(at, 'a state is an object')
    for (const key of Object.keys(node)) if (!STATE_KEYS.has(key) && !(key === 'version' && !at)) bad(at, `"${key}" is not allowed`)
    if (node.type !== undefined && node.type !== 'parallel' && node.type !== 'final') bad(at, 'type is "parallel" or "final"')
    if (node.states && node.type !== 'parallel' && typeof node.initial !== 'string') bad(at, 'a state with states needs "initial"')
    if (node.onDone !== undefined && !node.states) bad(at, 'onDone needs a state with states')
    if (node.tags !== undefined && !(Array.isArray(node.tags) && node.tags.every(tag => typeof tag === 'string'))) bad(at, 'tags is a list of names')
    for (const key of ['entry', 'exit']) for (const action of asList(node[key])) named(action, `${at} ${key}`.trim(), actions)
    for (const [event, value] of Object.entries(node.on ?? {})) transitions(value, `${at} on ${event}`.trim())
    for (const [delay, value] of Object.entries(node.after ?? {})) {
      if (!/^\d+$/u.test(delay)) bad(at, `after "${delay}": the delay is a whole number of milliseconds`)
      transitions(value, `${at} after ${delay}`.trim())
    }
    transitions(node.always, `${at} always`.trim()); transitions(node.onDone, `${at} onDone`.trim())
    for (const [name, child] of Object.entries(node.states ?? {})) state(child, at ? `${at}.${name}` : name)
  }
  if (!isObject(definition)) { bad('', 'the definition is a JSON object'); return { problems, guards: [], actions: [] } }
  for (const key of ['id', 'version']) if (typeof definition[key] !== 'string' || !definition[key]) bad('', `"${key}" is missing`)
  if (!isObject(definition.states)) bad('', '"states" is missing')
  state(definition, '')
  return { problems, guards: [...guards], actions: [...actions] }
}
