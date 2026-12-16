// Owner-task port (README L20; Approval Box extension, R3, Owner 2026-11-15): the Owner actor may write only decision tasks.
// Named protection (README L17: privilege escalation, an Owner-named write): a refused call runs nothing; the caller fixes its args and calls again.
import { latticeError } from '../lattice-protocol.mjs'

export const DECISION_PLAN = 'approval-box'
// The Owner-wait lane (a189, a192): the extension writes only `approval-box` since Delta's a188; the retired `owner` is refused here (cards already in it still resolve, projection.mjs).
const OWNER_LANE = 'approval-box'
// Since Lattice 0.119.0 a new decision is its own goal-declared plan `approval-k-<id>` with the one task `decide` (Snow White 2026-12-05); `approval-box/dec-*` are the older ones.
export const decisionTask = (plan, task) => typeof task === 'string' && (plan === DECISION_PLAN ? /^dec-[a-z0-9-]{1,100}$/u.test(task) : task === 'decide' && typeof plan === 'string' && /^approval-k-[a-z0-9-]{1,100}$/u.test(plan))
const refuse = reason => Object.assign(latticeError('LATTICE_OWNER_TASK_REFUSED', 403), { detail: reason })
// The flags each command may carry (value = takes one value, bool = none), read from the bundled Lattice's `todo --help`. Anything else is refused,
// so a file flag (`--evidence`, `--input`, `--test-result`, ...) now or in a later Lattice never reaches the CLI as the server uid (Epinel gate, #1573).
const DRAFT_KEYS = ['schema', 'project_id', 'plan_key', 'goal', 'final', 'steps', 'observations']
const PLAN_REF = ['--plan', '--task']
const FLAGS = {
  'plan create': { '--json': 'bool', '--serialization-reviewed': 'bool' },
  'plan backchain': { '--json': 'bool', '--dry-run': 'bool' },
  add: Object.fromEntries([...PLAN_REF, '--title', '--phase', '--lane', '--done-condition', '--design-memo', '--after', '--before', '--reason'].map(name => [name, 'value'])),
  start: { '--plan': 'value', '--task': 'value', '--override-reason': 'value', '--parallel-frontier': 'bool' },
  done: { '--plan': 'value', '--task': 'value', '--message': 'value' },
  note: { '--plan': 'value', '--task': 'value', '--message': 'value' },
  retire: { '--plan': 'value', '--task': 'value', '--reason': 'value' },
  'phase close-unaudited': { '--plan': 'value', '--phase': 'value', '--reason': 'value' },
  retract: { '--plan': 'value', '--task': 'value', '--reason': 'value' },
  predecessor: Object.fromEntries([...PLAN_REF, '--after', '--reason'].map(name => [name, 'value'])),
}

// Reads args[from..] against the allowed flags -> Map name -> value (true for a bool flag). An unknown flag, `--flag=value`, a repeated flag,
// a missing value or a stray word is refused.
// shortcut: a value that itself starts with `--` is read as a missing value; upgrade if a caller needs one.
function readFlags(args, from, allowed) {
  const found = new Map()
  for (let i = from; i < args.length; i++) {
    const name = args[i], kind = Object.hasOwn(allowed, name) ? allowed[name] : null
    if (!kind || found.has(name)) throw refuse(name.slice(0, 40))
    if (kind === 'bool') { found.set(name, true); continue }
    if (i + 1 >= args.length || args[i + 1].startsWith('--')) throw refuse(name)
    found.set(name, args[++i])
  }
  return found
}

// linked(plan, task) -> the card was registered with `link` (decision-driven, lane owner). Throws LATTICE_OWNER_TASK_REFUSED.
export function ownerTaskCheck(args, input, linked) {
  const own = (plan, task) => decisionTask(plan, task) || (typeof plan === 'string' && typeof task === 'string' && linked(plan, task))
  if (args[0] === 'plan' && args[1] === 'create') {
    readFlags(args, 2, FLAGS['plan create'])
    const tasks = input?.tasks
    if (input?.plan_key !== DECISION_PLAN || !Array.isArray(tasks) || !tasks.every(task => task?.lane === OWNER_LANE && decisionTask(DECISION_PLAN, task.task_id))) throw refuse('plan create input')
    return
  }
  // A final-only plan draft that creates one decision plan: no steps, no observations, nothing but the keys below, the one task `decide` in lane approval-box.
  if (args[0] === 'plan' && args[1] === 'backchain') {
    readFlags(args, 2, FLAGS['plan backchain'])
    const final = input?.final?.task
    if (!input || Object.keys(input).some(key => !DRAFT_KEYS.includes(key)) || !decisionTask(input.plan_key, 'decide') || typeof input.goal !== 'object' || !final
      || final.task_id !== 'decide' || final.lane !== OWNER_LANE || input.steps?.length || input.observations?.length) throw refuse('plan backchain input')
    return
  }
  if (args[0] !== 'todo' || input !== null) throw refuse('command')
  // Lattice 0.104.0 (a161): `predecessor add|remove` replaced `dependency connect|disconnect` (same chart only); Delta switched (#1627), the old verbs are refused.
  if (args[1] === 'predecessor' && (args[2] === 'add' || args[2] === 'remove')) {
    const flags = readFlags(args, 3, FLAGS.predecessor), after = String(flags.get('--after') ?? '').split('/')
    if (after.length !== 2 || !own(flags.get('--plan'), flags.get('--task')) && !own(after[0], after[1])) throw refuse('predecessor ends')
    return
  }
  // F10c: the one phase `main` of an own decision plan `approval-k-<id>` may be closed once its task is done or retired (README L12 of the extension); no other phase or verb.
  if (args[1] === 'phase') {
    if (args[2] !== 'close-unaudited') throw refuse('verb')
    const flags = readFlags(args, 3, FLAGS['phase close-unaudited'])
    if (!decisionTask(flags.get('--plan'), 'decide') || flags.get('--phase') !== 'main') throw refuse('phase')
    return
  }
  if (!Object.hasOwn(FLAGS, args[1]) || args[1] === 'predecessor' || args[1] === 'plan create') throw refuse('verb')
  const flags = readFlags(args, 2, FLAGS[args[1]]), plan = flags.get('--plan'), task = flags.get('--task')
  // A task is made only as a decision task of the Owner-wait lane; the others are driven only if they are decision tasks or were linked.
  if (args[1] === 'add' ? !decisionTask(plan, task) || flags.get('--lane') !== OWNER_LANE : !own(plan, task)) throw refuse('task')
}
