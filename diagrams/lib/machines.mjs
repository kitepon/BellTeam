// Rules for *.machine.json that the runner does not need at run time: every state can be reached and has a way out.
import { createMachine } from 'xstate'
import { inspectDefinition } from '../../src/diagrams/definition.mjs'
import { GUIDE } from './guide.mjs'

const exitsOf = node => [...[...node.transitions.values()].flat(), ...(node.always ?? [])]
const upFrom = node => node ? [node, ...upFrom(node.parent)] : []

function reachable(root) {
  const seen = new Set(), work = []
  const mark = node => { if (!seen.has(node)) { seen.add(node); work.push(node) } }
  const descend = node => {
    mark(node)
    if (node.type === 'parallel') Object.values(node.states).forEach(descend)
    else if (node.type === 'compound') node.initial.target.forEach(descend)
  }
  const enter = target => {
    const path = upFrom(target)
    for (const node of path.slice(1)) { mark(node); if (node.type === 'parallel') for (const region of Object.values(node.states)) if (!path.includes(region)) descend(region) }
    descend(target)
  }
  descend(root)
  while (work.length) for (const { target } of exitsOf(work.pop())) (target ?? []).forEach(enter)
  return seen
}

// Programs in a language without a runner read only states[state].on[event].target, so nothing else may be there to pass over.
function notFlat(definition) {
  const problems = []
  const bad = (state, detail, write) => problems.push({ code: 'machine_not_flat', state, detail: `${detail}, and a program without a runner loads this file, which does not read that`, write })
  const only = (value, allowed, state, where) => { for (const key of Object.keys(value)) if (!allowed.includes(key)) bad(state, `${where} has "${key}"`, 'let the program do it and send an event, or load the machine with a runner') }
  only(definition, ['id', 'version', 'initial', 'states', 'tags', 'description'], '', 'the machine')
  for (const [name, state] of Object.entries(definition.states)) {
    only(state, ['on', 'type', 'tags', 'description'], name, `state "${name}"`)
    if (state.type === 'parallel') bad(name, `state "${name}" is parallel`, 'write one machine for each part')
    for (const [event, way] of Object.entries(state.on ?? {})) {
      const where = `"${event}" in state "${name}"`
      if (event.includes('*')) bad(name, `${where} stands for several events`, 'write each event by its name')
      if (Array.isArray(way)) { bad(name, `${where} is a list`, 'write one transition; two results are two events'); continue }
      only(way, ['target', 'description'], name, where)
      if (!Object.hasOwn(definition.states, way.target)) bad(name, `${where} has no state of this file as its target`, 'write the plain name of a state as target')
    }
  }
  return problems
}

/** @returns {{id: string|null, machine: object|null, problems: {code: string, state: string, detail: string, write: string}[]}} */
export function readMachine(text, withoutRunner = false) {
  let definition
  try { definition = JSON.parse(text) } catch (error) { return { id: null, machine: null, problems: [{ code: 'machine_invalid', state: '', detail: `not JSON: ${error.message}`, write: 'correct the JSON' }] } }
  const id = typeof definition?.id === 'string' ? definition.id : null
  const { problems: found } = inspectDefinition(definition)
  if (found.length) return { id, machine: null, problems: found.map(({ at, text }) => ({ code: 'machine_invalid', state: at, detail: text, write: `use only the keys listed in ${GUIDE}` })) }
  let machine
  try { machine = createMachine(definition) } catch (error) { return { id, machine: null, problems: [{ code: 'machine_invalid', state: '', detail: error.message, write: 'correct the state or target it names' }] } }

  const seen = reachable(machine.root), problems = []
  const visit = node => {
    const state = node.path.join('.')
    if (!seen.has(node)) return problems.push({ code: 'machine_unreachable', state, detail: `no event leads to state "${state}"`, write: 'add the transition that enters it, or delete the state' })
    const children = Object.values(node.states)
    if (children.length) return children.forEach(visit)
    if (node.type === 'final') return
    const path = upFrom(node)
    if (!path.some(one => exitsOf(one).some(({ target }) => target))) problems.push({ code: 'machine_no_exit', state, detail: `nothing leaves state "${state}"`, write: 'add a transition, or "type": "final" when the machine ends here' })
    else if (!path.some(one => one.after.length || (one.always ?? []).some(({ guard }) => !guard) || (one.tags.includes('open-ended') && one.description))) problems.push({
      code: 'machine_no_exit', state, detail: `state "${state}" can last for ever`, write: 'add "after" to it or a parent, or the tag "open-ended" with a "description" that says what ends it' })
  }
  visit(machine.root)
  if (withoutRunner) problems.push(...notFlat(definition))
  return { id, machine, problems }
}
