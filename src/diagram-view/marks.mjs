// Which boxes a task touches and how they are marked (module README "Marks"). Pure; only data that exists colours anything.
const list = value => value === undefined || value === null ? [] : [].concat(value)
const covers = (source, path) => source === path || source.endsWith('/') && path.startsWith(source)

export function indexModel(snapshot) {
  const modules = new Map((snapshot.model?.modules ?? []).map(module => [module.id, {
    id: module.id, title: module.title ?? module.id, source: list(module.source),
    parts: (module.parts ?? []).map(part => ({ id: part.id, source: list(part.source) })),
  }]))
  const own = new Map((snapshot.modules ?? []).map(module => [module.id, module]))
  return { modules, own, views: snapshot.views }
}

function resolvePath(model, path) {
  for (const module of model.modules.values()) {
    const part = module.parts.find(part => part.source.some(source => covers(source, path)))
    if (part) return { module: module.id, part: part.id }
  }
  for (const module of model.modules.values()) if (module.source.some(source => covers(source, path))) return { module: module.id, part: null }
  return null
}

function moduleOfRef(model, repository, ref) {
  if (ref?.repository && repository && ref.repository.toLowerCase() !== repository.toLowerCase()) return null
  const path = ref?.path
  if (!path) return null
  const id = /^docs\/architecture\/modules\/([^/]+)\//u.exec(path)?.[1] ?? Object.values(model.views).find(view => view.file === path)?.module
  return model.modules.has(id) ? id : null
}

/** The boxes one task touches: { modules, parts, machines } as sets of ids. Declared files win over recorded diagrams. */
export function targetsOf(model, repository, task) {
  const targets = { modules: new Set(), parts: new Set(), machines: new Set() }
  const paths = [...(task.files?.owns ?? []), ...(task.files?.deletes ?? [])].map(path => path.split('#')[0])
  for (const path of paths) {
    const hit = resolvePath(model, path)
    if (hit) { targets.modules.add(hit.module); if (hit.part) targets.parts.add(hit.part) }
    for (const [id, view] of Object.entries(model.views)) if (view.kind === 'machine' && view.file === path) targets.machines.add(id)
  }
  if (!task.files?.owns?.length) for (const ref of task.diagrams ?? []) {
    const id = moduleOfRef(model, repository, ref)
    if (id) targets.modules.add(id)
  }
  return targets
}

const STATE_MARK = { pending: 'planned', ready: 'planned', done: 'changed' }

/** id (module, part or machine view) -> { working, marks:Set } */
export function marksOf(model, tasks, targets) {
  const marked = new Map()
  const entry = id => marked.get(id) ?? marked.set(id, { working: false, marks: new Set() }).get(id)
  for (const task of tasks) {
    const hit = targets.get(task)
    for (const id of [...hit.modules, ...hit.parts, ...hit.machines]) {
      if (task.state === 'in-progress') entry(id).working = true
      else if (STATE_MARK[task.state]) entry(id).marks.add(STATE_MARK[task.state])
    }
  }
  // A box is removed only when the planned deletions cover all of its source.
  const deletes = tasks.flatMap(task => task.files?.deletes ?? [])
  const gone = source => source.length > 0 && source.every(one => deletes.some(path => covers(path, one)))
  if (deletes.length) for (const module of model.modules.values()) {
    for (const part of module.parts) if (gone(part.source)) { entry(part.id).marks.add('removed'); entry(module.id).marks.add('removed') }
    if (gone(module.source)) entry(module.id).marks.add('removed')
  }
  return marked
}

/** The union of several boxes' marks, for a flow or an edge. */
export function union(marked, ids) {
  const out = { working: false, marks: new Set() }
  for (const id of ids) {
    const one = marked.get(id)
    if (!one) continue
    out.working ||= one.working
    for (const mark of one.marks) out.marks.add(mark)
  }
  return out
}
