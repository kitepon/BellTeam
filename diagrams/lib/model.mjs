// Reads the diagrams of one commit: LikeC4 files, module.json and state machines -> diagrams.model.v1 and the findings of our own rules.
// Rules and schema: docs/architecture/modules/diagrams/README.md.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, matchesGlob, posix, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fromWorkspace } from '@likec4/language-services/node'
import { filesOf, readFiles } from './git.mjs'
import { readMachine } from './machines.mjs'
import { toMermaid } from './mermaid.mjs'
import { machineData, viewData } from './views.mjs'

const ROOT = 'docs/architecture', MODULES = `${ROOT}/modules`
// Lattice reads these too and knows only *, ** and ?, no braces.
// shortcut: no setting for other test folders; add one when a product keeps its tests where none of these matches.
const TESTS = ['**/test/**', '**/tests/**', '**/__tests__/**', '**/*Tests/**', '**/*.test.*', '**/*.spec.*', '**/*_test.*', '**/test_*.py', '**/conftest.py']
const CODE = /\.(?:mjs|cjs|js|jsx|ts|tsx|py|cs|swift|c|cc|cpp|cxx|h|hh|hpp|m|mm|java|kt|kts|go|rs|rb|php|dart|scala|lua)$/u
// Languages without a runner of ours: such a program reads only a flat machine.
const NO_RUNNER = /\.(?:sh|ps1|py|c|cc|cpp|cxx|h|hh|hpp|m|mm|java|kt|kts|go|rs|rb|php|dart|scala|lua)$/u
const list = value => value === undefined ? [] : [value].flat()
const isIn = (id, parent) => id === parent || id.startsWith(`${parent}.`)
const related = (a, b) => isIn(a, b) || isIn(b, a)
const HINTS = [[/parent-child/u, 'inside one module a connection or step starts at a part, not at the module, and cannot lead back to the same element'], [/resolve|not resolved/u, 'correct the name; `diagrams show` lists the views, and the ports of a module are in its module.c4'], [/Duplicate/u, 'give each element and view its own id; ids of views are unique in the whole house']]
const covers = (entry, file) => file === entry.replace(/\/$/u, '') || file.startsWith(entry.endsWith('/') ? entry : `${entry}/`)

/** The longest matching entry owns a file, as in who-owns. A tie belongs to nobody. */
export function ownerIn(units, file) {
  let best = -1, owners = []
  for (const { id, source } of units) for (const entry of source) if (covers(entry, file)) {
    const weight = entry.replace(/\/$/u, '').length
    if (weight > best) { best = weight; owners = [id] } else if (weight === best && !owners.includes(id)) owners.push(id)
  }
  return owners.length === 1 ? owners[0] : null
}

/** Lines of the tables that are state diagrams: the header names an event, and a state or what comes next. Only the header is read. */
export function stateTables(text) {
  const lines = text.split('\n')
  return lines.flatMap((line, row) => {
    if (!/^\s*\|/u.test(line) || !/^\s*\|[\s:|-]+$/u.test(lines[row + 1] ?? '')) return []
    const has = pattern => line.split('|').some(cell => pattern.test(cell.trim()))
    return has(/\bevents?\b|\btrigger\b|^transition$|出来事|事象|イベント|起きたこと/iu) && has(/\bstate\b|\bnext\b|^from$|^to$|状態|次/iu) ? [row + 1] : []
  })
}

/** Lines where a page draws a Mermaid diagram. */
export const drawings = text => text.split('\n').flatMap((line, row) => /^\s*`{3,}\s*mermaid/u.test(line) ? [row + 1] : [])

async function parse(files) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'diagrams-c4-')))
  try {
    for (const [path, text] of files) { mkdirSync(dirname(join(directory, path)), { recursive: true }); writeFileSync(join(directory, path), text) }
    const likec4 = await fromWorkspace(directory, { printErrors: false, throwIfInvalid: false, logger: false, graphviz: 'wasm', watch: false, mcp: false })
    try {
      const local = path => relative(directory, path).replaceAll('\\', '/')
      const errors = likec4.getErrors().map(({ message, line, sourceFsPath }) => ({ message, path: local(sourceFsPath), line: line + 1 }))
      if (errors.length) return { errors }
      const { elements, relations, views: computed } = (await likec4.computedModel()).$data
      // The computed `dir` follows the layout; only the parsed step knows whether it was written as an answer (<-).
      const parsed = (await likec4.parsedModel()).$data.views, steps = list => list.flatMap(step => step.steps ? steps(step.steps) : [step])
      const views = Object.fromEntries(Object.entries(computed).map(([id, view]) => {
        if (view._type !== 'dynamic') return [id, view]
        const answers = new Set(steps(parsed[id].steps).filter(step => step.isBackward).map(step => step.astPath))
        return [id, { ...view, edges: view.edges.map(edge => ({ ...edge, answer: answers.has(edge.astPath) })) }]
      })), data = { elements, relations, views }
      const locate = target => { const found = likec4.languageServices.locate(target); return found ? { path: local(fileURLToPath(found.uri)), line: found.range.start.line + 1 } : { path: '', line: 0 } }
      return { errors, data, at: {
        element: Object.fromEntries(Object.keys(data.elements).map(id => [id, locate({ element: id })])),
        relation: Object.fromEntries(Object.keys(data.relations).map(id => [id, locate({ relation: id })])),
        view: Object.fromEntries(Object.keys(data.views).map(id => [id, locate({ view: id })])),
      } }
    } finally { await likec4.dispose() }
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

/** null when the commit has no .c4 file at all. */
export async function readModel(repo, commit) {
  const tracked = filesOf(repo, commit)
  const c4 = tracked.filter(path => path.startsWith(`${ROOT}/`) && path.endsWith('.c4'))
  if (!c4.length) return null
  const manifests = tracked.filter(path => path.startsWith(`${MODULES}/`) && path.endsWith('/module.json') && path.split('/').length === 5)
  const machineFiles = tracked.filter(path => path.endsWith('.machine.json'))
  // rag/ keeps copies of outside documents; the README files at the root introduce the product to visitors. Neither is a design diagram of ours.
  const isCopy = path => path.startsWith('rag/')
  const isReadme = name => /^README(?:\.[\w-]+)?\.md$/u.test(name)
  // Text a product publishes to its readers (Astro, Hugo, Nuxt, Zenn). A README in there still speaks to developers.
  const isPublished = path => /(?:^|\/)(?:content|articles)\//u.test(path) && !path.startsWith('docs/') && !isReadme(posix.basename(path))
  const pages = tracked.filter(path => path.endsWith('.md') && !isCopy(path) && !isPublished(path) && !isReadme(path))
  const isTest = path => TESTS.some(glob => matchesGlob(path, glob))
  const isCode = path => CODE.test(path) && !isTest(path) && !isCopy(path)
  const scripts = machineFiles.length ? tracked.filter(path => NO_RUNNER.test(path) && !isTest(path) && !isCopy(path)) : []
  const text = readFiles(repo, commit, [...c4, ...manifests, ...machineFiles, ...pages, ...scripts])

  const findings = []
  const add = (code, key, { module = '', modules = [module], path = '', line = 0, connection = '', symbol = '', detail, write }) =>
    findings.push({ code, key, module, modules: modules.filter(Boolean), connection, path, symbol, line, detail, write })
  const { errors, data, at } = await parse(new Map(c4.map(path => [path, text.get(path)]))), manifestOf = new Map()
  for (const path of manifests) try { manifestOf.set(path, JSON.parse(text.get(path))) } catch (error) { errors.push({ path, line: 0, message: `not JSON: ${error.message}` }) }
  if (errors.length) {
    for (const error of errors) add('model_invalid', [error.path, error.message], { module: error.path.split('/').at(-2), path: error.path, line: error.line, detail: error.message, write: HINTS.find(([pattern]) => pattern.test(error.message))?.[1] ?? 'correct this file' })
    return { commit, valid: false, findings }
  }

  const owners = new Map(manifests.map(path => { const manifest = manifestOf.get(path); return [path.split('/').at(-2), { ...manifest, source: [...manifest.source ?? [], ...manifest.parentSource ?? []] }] }))
  const elements = Object.values(data.elements), childrenOf = (id, kind) => elements.filter(one => one.kind === kind && one.id.startsWith(`${id}.`))
  const isModule = one => one.kind === 'module' || one.kind === 'external'
  const units = [...owners].map(([id, manifest]) => ({ id, source: [...manifest.source, `${MODULES}/${id}/`] }))
  const hasCode = new Set(tracked.filter(isCode).map(path => ownerIn(units, path)))

  // Elements
  for (const one of elements) {
    const where = at.element[one.id], module = one.id.split('.')[0], depth = one.id.split('.').length
    const here = { module, ...where }
    if (isModule(one) ? depth !== 1 : depth !== 2) add('element_misplaced', [one.id], { ...here, detail: `${one.kind} "${one.id}" stands at the wrong level`, write: 'modules stand alone; ports, parts and stores stand directly inside a module' })
    if (one.kind === 'port' && !one.id.split('.').at(-1).startsWith('p_')) add('port_name', [one.id], { ...here, detail: `port "${one.id}" does not start with p_`, write: 'name it p_...; a port named like a module hides that module' })
    if (isModule(one) && depth === 1 && where.path !== `${ROOT}/house.c4`) {
      const manifest = owners.get(one.id)
      if (!manifest) add('module_unknown', [one.id], { ...here, detail: `there is no ${MODULES}/${one.id}/module.json`, write: 'use the directory name of the module as its id' })
      else if (Boolean(manifest.external) !== (one.kind === 'external')) add('module_kind', [one.id], { ...here, detail: `module.json says external: ${Boolean(manifest.external)}, the diagram says ${one.kind}`, write: 'make both the same' })
    }
    if (one.kind === 'port' && hasCode.has(module) && !list(one.metadata?.entry).length) add('port_without_entry', [one.id], { ...here, detail: `port "${one.id}" names no code`, write: "add metadata { entry 'path#symbol' } to the port" })
  }
  for (const id of owners.keys()) if (!elements.some(one => one.id === id)) add('module_not_drawn', [id], { module: id, path: `${MODULES}/${id}/module.json`, detail: `module "${id}" has no element`, write: `add ${MODULES}/${id}/module.c4` })

  // Parts: a module that has parts puts each of its code files in exactly one.
  const modules = elements.filter(one => isModule(one) && !one.id.includes('.')).map(one => ({
    id: one.id, title: one.title, description: one.description?.txt ?? '', external: one.kind === 'external', source: owners.get(one.id)?.source ?? [],
    parts: childrenOf(one.id, 'part').map(part => ({ id: part.id, source: list(part.metadata?.source) })),
    ports: childrenOf(one.id, 'port').map(port => ({ id: port.id, title: port.title, entry: list(port.metadata?.entry) })),
    stores: childrenOf(one.id, 'store').map(store => ({ id: store.id })),
  }))
  for (const { id, parts } of modules) if (parts.length) {
    for (const file of tracked) if (isCode(file) && ownerIn(units, file) === id && !ownerIn(parts, file)) add('file_without_part', [id, file], { module: id, path: file, detail: 'this file belongs to no part, or to two', write: `add it to the source of one part of ${id}` })
    for (const part of parts) for (const entry of part.source) if (!tracked.some(file => covers(entry, file) && ownerIn(units, file) === id)) add('part_source_wrong', [part.id, entry], { module: id, ...at.element[part.id], detail: `"${entry}" is no file of module ${id}`, write: 'name files or directories of this module' })
  }

  // Connections
  const kinds = new Map(elements.map(one => [one.id, one.kind]))
  const connections = Object.values(data.relations).map(one => ({
    from: one.source.model, to: one.target.model, kind: one.kind, label: one.title ?? '', caller: list(one.metadata?.caller), callee: list(one.metadata?.callee), file: at.relation[one.id].path, line: at.relation[one.id].line,
  }))
  const writers = new Map()
  for (const one of connections) {
    const [source, target] = [one.from, one.to].map(id => id.split('.')[0]), name = `${one.from} -> ${one.to}`
    const here = { module: source, modules: [...new Set([source, target])], connection: name, path: one.file, line: one.line }
    const kind = kinds.get(one.to), data = one.kind === 'reads' || one.kind === 'writes'
    if (data ? kind !== 'store' : source === target ? kind !== 'part' : kind !== 'port') add('connection_end', [one.from, one.to, one.kind], { ...here, detail: `"${one.kind}" ends at a ${kind}`, write: data ? 'end it at a store' : 'end it at a port of the other module, or at a part of the same module' })
    if (!['module', 'external', 'part'].includes(kinds.get(one.from))) add('connection_start', [one.from, one.to, one.kind], { ...here, detail: `"${one.kind}" starts at a ${kinds.get(one.from)}`, write: 'start it at the module or at one of its parts' })
    if (one.kind === 'unclassified') add('unclassified', [one.from, one.to], { ...here, detail: 'taken over from the old list; nobody has said how it works', write: 'replace it with calls, injected or wire' })
    if (['injected', 'wire', 'reads', 'writes'].includes(one.kind)) {
      if (!one.caller.length && hasCode.has(source)) add('anchor_missing', [one.from, one.to, one.kind, 'caller'], { ...here, detail: 'no caller', write: "add metadata { caller 'path#symbol' }; only where top-level code does it, name the file alone" })
      if (!data && !one.callee.length && owners.get(target)?.source.length && !owners.get(target).external) add('anchor_missing', [one.from, one.to, one.kind, 'callee'], { ...here, detail: 'no callee', write: "add callee 'path#symbol' to its metadata; only where top-level code does it, name the file alone" })
    }
    if (one.kind === 'writes') writers.set(one.to, (writers.get(one.to) ?? new Map()).set(source, here))
  }
  for (const [store, by] of writers) if (by.size > 1) add('store_two_writers', [store], { ...[...by.values()][0], modules: [...by.keys()], detail: `${[...by.keys()].join(' and ')} write to ${store}`, write: 'let one module write it; the others ask that module through a port' })

  // Flows
  const views = Object.values(data.views)
  const stepLine = (view, index) => {
    const start = at.view[view.id].line, arrows = text.get(view.sourcePath).split('\n').flatMap((line, row) => row >= start && /<-|->/u.test(line) ? [row + 1] : [])
    return arrows[index] ?? start
  }
  for (const view of views) if (view._type === 'dynamic') view.edges.forEach((step, index) => {
    if (connections.some(one => (related(one.from, step.source) && related(one.to, step.target)) || (step.answer && related(one.from, step.target) && related(one.to, step.source)))) return
    add('flow_step_not_drawn', [view.id, step.source, step.target], { module: view.sourcePath.split('/').at(-2), modules: [...new Set([step.source, step.target].map(id => id.split('.')[0]))], path: view.sourcePath, line: stepLine(view, index), connection: `${step.source} -> ${step.target}`,
      detail: `step ${index + 1} of flow "${view.id}" uses a connection that is not drawn`, write: 'draw the connection in model { }, or correct the step; an answer is written with <-' })
  })

  // State machines
  const machines = [], machineViews = [], machineIds = new Map()
  // A program that writes the full path only lists the file, for example for packing; any other naming loads it.
  const loads = (script, path) => text.get(script).replaceAll(path, '').split(/[^\w.-]+/u).includes(posix.basename(path))
  for (const path of machineFiles) {
    const module = ownerIn(units, path) ?? '', withoutRunner = scripts.some(script => loads(script, path) && (ownerIn(units, script) ?? '') === module)
    const { id, machine, problems } = readMachine(text.get(path), withoutRunner)
    if (!module) add('machine_without_owner', [path], { path, detail: 'no module.json lists this file', write: 'add it to the source of its module' })
    for (const { code, state, detail, write } of problems) add(code, [path, state, detail], { module, path, detail, write })
    if (!id) continue
    if (machineIds.has(id)) add('machine_id_twice', [id], { module, path, detail: `"${id}" is also the id of ${machineIds.get(id)}`, write: 'give each machine its own id' })
    machineIds.set(id, path); machines.push({ id, module, file: path })
    if (machine) machineViews.push([id, machineData(machine, { module, file: path })])
  }

  const drawn = Map.groupBy(pages.filter(path => drawings(text.get(path)).length), path => ownerIn(units, path))
  const describe = module => {
    const file = at.element[module.id].path, own = connections.filter(one => one.from.split('.')[0] === module.id), into = connections.filter(one => one.to.split('.')[0] === module.id)
    const functionView = views.find(view => view._type === 'element' && view.viewOf === module.id)?.id ?? ''
    const entries = new Map(modules.flatMap(one => one.ports.map(port => [port.id, port.entry])))
    const flows = views.filter(view => view._type === 'dynamic' && view.sourcePath === posix.normalize(file)).map(view => ({ view: view.id, anchors: [...new Set(view.edges.flatMap(step => [step.source, step.target].flatMap(id => entries.get(id) ?? []).filter(entry => entry.includes('#'))
      .concat(connections.filter(one => (related(one.from, step.source) && related(one.to, step.target)) || (related(one.from, step.target) && related(one.to, step.source))).flatMap(one => [...one.caller, ...one.callee]))))] }))
    const machineIdsHere = machines.filter(one => one.module === module.id).map(one => one.id), stateless = data.elements[module.id].metadata?.stateless
    // A product whose code is elsewhere has only its ports here.
    const old = (drawn.get(module.id) ?? []).map(path => path.replace(`${MODULES}/${module.id}/`, ''))
    const missing = [...hasCode.has(module.id) ? [!functionView && 'function view', !flows.length && 'data-flow view', !machineIdsHere.length && !stateless && 'state machine or "stateless"'] : [], own.some(one => one.kind === 'unclassified') && 'kinds of its connections'].filter(Boolean)
    // On a moved module a drawing is a finding. Were it a reason for "not moved", a change that adds one would be refused by nothing.
    if (missing.length && old.length) missing.push(`removal of the old diagrams in ${old.join(', ')}`)
    const neighbour = (list, side, direction) => [...new Map(list.filter(one => one[side].split('.')[0] !== module.id).map(one => {
      const id = one[side].split('.')[0]
      return [`${id} ${one.to}`, { module: id, direction, port: one.to, botId: owners.get(id)?.botId ?? '' }]
    })).values()]
    return { id: module.id, botId: owners.get(module.id)?.botId ?? '', file, moved: !missing.length, missing, functionView, flows, machines: machineIdsHere, neighbours: [...neighbour(own, 'to', 'out'), ...neighbour(into, 'from', 'in')] }
  }
  const described = modules.filter(one => owners.has(one.id)).map(describe), byHand = new Set(described.filter(one => !one.moved).map(one => one.id))
  for (const path of pages) {
    const module = ownerIn(units, path) ?? ''
    if (byHand.has(module)) continue
    drawings(text.get(path)).forEach((line, index) => add('drawing_in_page', [path, String(index + 1)], { module, path, line, detail: 'a Mermaid diagram in a page is a second picture that nothing compares with the code',
      write: 'draw it in module.c4 or a *.machine.json and delete it here; `diagrams show` prints the picture from those files' }))
    stateTables(text.get(path)).forEach((line, index) => add('state_table', [path, String(index + 1)], { module, path, line, detail: 'a table of states and events is a state diagram that no code runs',
      write: 'if the code keeps this state, make it a *.machine.json that the code loads and delete the table; if not, write the rules without these columns, or delete the table' }))
  }
  const drawnViews = Object.fromEntries([...views.map(view => [view.id, viewData(view, data.relations)]), ...machineViews])
  return {
    commit, valid: true, findings,
    model: { schema: 'diagrams.model.v1', tests: TESTS, modules, connections: connections.map(({ label, ...one }) => one), machines },
    modules: described,
    views: drawnViews,
    mermaid: Object.fromEntries(Object.entries(drawnViews).map(([id, view]) => [id, toMermaid(view)])),
    titles: Object.fromEntries([...views.map(view => [view.id, view.title ?? '']), ...machines.map(one => [one.id, `state machine, ${one.file}`])]),
  }
}
