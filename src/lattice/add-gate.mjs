// lattice/README.md (Two-step owner gates): in the BellTeam MCP seat wrapper only (standalone Lattice CLI unchanged),
// (1) the first publishing `plan create` / `plan revise` / `plan backchain` naming a Bot lane for a (caller Bot, lane Bot) pair is refused, the next one runs;
// (2) the first `todo start` for a (caller Bot, project, plan, task) tuple is refused so the receiver checks `assign-owner` and `SECTION diagrams`, the next one runs.
// shortcut: memory only, so a body restart arms every key again; two parallel first calls to one key let the second pass (same limit as send-gate.mjs).
import { OWNER_SKILL, ownerSkillPath } from '../conversation/send-gate.mjs'

export const ADD_CHECK_CODE = 'TODO_ADD_OWNER_CHECK_REQUIRED'
export const START_CHECK_CODE = 'TODO_START_OWNER_CHECK_REQUIRED'

// sender: the seat that reads the refusal, so the skill path is valid on its host (send-gate.md, Skill path per seat).
export function addCheckRefusal(bots, sender = null) {
  const names = bots.map(bot => {
    const who = [bot.jobTitle?.name, bot.assignment ?? bot.position, bot.role].filter(Boolean).join(' / ')
    return `「${bot.name}」（${who ? `${who}、` : ''}${bot.id}）`
  }).join('、')
  const error = new Error(`${ADD_CHECK_CODE}: まだ計画・工程を書き込んでいません。担当に指定されているのは ${names} です。書き込む前に、スキル ${OWNER_SKILL}（${ownerSkillPath(sender)}）の who-owns.mjs で、各工程が触るファイルや入口を持っているのが、その担当か判定してください。正しければ、同じ入力でもう一度呼ぶと書き込まれます。違えば、正しい担当の lane に直して呼び直してください（その担当も、最初の一回はこの確認になります）。`)
  error.code = ADD_CHECK_CODE
  return error
}

export function startCheckRefusal({ projectId, plan, task }, sender = null) {
  const error = new Error(`${START_CHECK_CODE}: まだ着手していません（${projectId}/${plan}/${task}）。取りかかる前に、スキル ${OWNER_SKILL}（${ownerSkillPath(sender)}）の who-owns.mjs でこの工程が自分の担当範囲か判定し、あわせて対象範囲の設計図（機能図・データフロー図・状態遷移図）が存在し前工程の変更まで反映されているか確認してください（共通規範 SECTION diagrams）。自分の担当範囲で設計図も揃っていれば、同じ引数でもう一度 todo start を呼ぶと着手されます。自分の担当外、または設計図の未整備・更新漏れがある場合は、着手せずに統括または起票者へ差し戻してください。`)
  error.code = START_CHECK_CODE
  return error
}

// The Bot lanes of a publishing `plan create` / `plan revise` / `plan backchain` call (not --template, not --dry-run), in encounter order; [] for any other command or non-Bot lane.
export function draftLaneBots(args, input, registry) {
  if (!Array.isArray(args) || args[0] !== 'plan' || !['create', 'revise', 'backchain'].includes(args[1])
    || args.some(arg => ['--template', '--dry-run', '--help', '-h'].includes(arg))) return []
  const raw = [
    ...(Array.isArray(input?.tasks) ? input.tasks.map(task => task?.lane) : []),
    input?.final?.task?.lane,
    ...(Array.isArray(input?.steps) ? input.steps.map(step => step?.task?.lane) : []),
  ]
  const lanes = new Set(raw.filter(lane => typeof lane === 'string' && lane.length > 0))
  return [...lanes].map(lane => registry?.get(lane)).filter(Boolean)
}

const RELEASE_PLAN_SIGNAL = /(?:update-catalog|本番(?:更新|反映|展開|スワップ|配備)|スワップ|rollout|\btrain\b|\bswap\b|\bdeploy\b)/iu
const ACCEPTANCE_ROLE_SIGNAL = /(?:製品試験|事前受入)/u

// Non-blocking 1-line advisory when a full publishing plan (`plan create` / `plan revise`) targets production update/catalog/rollout without an existing product-test/acceptance Bot lane (SECTION guards: never blocks; RULE products.standalone: active only if such a seat exists in registry).
export function releaseAcceptanceAdvisory(args, input, registry) {
  if (!Array.isArray(args) || args[0] !== 'plan' || !['create', 'revise'].includes(args[1])
    || args.some(arg => ['--template', '--dry-run', '--help', '-h'].includes(arg))) return null
  const tester = [...(registry?.values?.() ?? [])].find(bot =>
    bot && !bot.deleting && ACCEPTANCE_ROLE_SIGNAL.test(`${bot.assignment ?? bot.position ?? ''} ${bot.role ?? ''}`))
  if (!tester) return null
  const tasks = Array.isArray(input?.tasks) ? input.tasks : []
  if (tasks.some(task => task?.lane === tester.id)) return null
  const surface = [
    input?.plan_key,
    input?.title,
    input?.goal,
    ...tasks.flatMap(task => [task?.title, ...(Array.isArray(task?.owns) ? task.owns : [task?.owns])]),
  ].filter(value => typeof value === 'string').join('\n')
  if (!RELEASE_PLAN_SIGNAL.test(surface)) return null
  return `本番更新・配布計画に製品試験・受入担当「${tester.name}」（${tester.id}）の工程が含まれていません（緊急障害等の例外を除き事前受入工程を確認してください）。`
}

// The target `{projectId, plan, task}` of a `todo start` call (not --help, not --dry-run); null when another command or when --plan/--task is missing so Lattice validates args itself.
export function todoStartTarget(projectId, args) {
  if (!Array.isArray(args) || args[0] !== 'todo' || args[1] !== 'start'
    || args.some(arg => ['--help', '-h', '--dry-run'].includes(arg))) return null
  let plan = null, task = null
  for (let i = 2; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--plan' && i + 1 < args.length && !String(args[i + 1]).startsWith('--')) plan = args[++i]
    else if (typeof arg === 'string' && arg.startsWith('--plan=')) plan = arg.slice('--plan='.length)
    else if (arg === '--task' && i + 1 < args.length && !String(args[i + 1]).startsWith('--')) task = args[++i]
    else if (typeof arg === 'string' && arg.startsWith('--task=')) task = arg.slice('--task='.length)
  }
  if (!plan || !task || typeof projectId !== 'string' || !projectId) return null
  return { projectId, plan: String(plan), task: String(task) }
}

// admit(from, bots, sender) gates plan writes by (caller, laneBot); admitStart(from, target, sender) gates todo start by (caller, projectId, plan, task); sender = registry.get(from).
export function createAddGate() {
  const armed = new Set()
  return {
    admit(from, bots, sender = null) {
      const keys = bots.map(bot => `plan|${from}|${bot.id}`), fresh = bots.filter((_, i) => !armed.has(keys[i]))
      if (fresh.length) { keys.forEach(key => armed.add(key)); throw addCheckRefusal(fresh, sender) }
      return () => keys.forEach(key => armed.delete(key))
    },
    admitStart(from, target, sender = null) {
      const key = `start|${from}|${target.projectId}|${target.plan}|${target.task}`
      if (!armed.has(key)) { armed.add(key); throw startCheckRefusal(target, sender) }
      return () => armed.delete(key)
    },
  }
}

export const addGate = createAddGate()
export const openAddGate = Object.freeze({ admit: () => () => {}, admitStart: () => () => {} })
