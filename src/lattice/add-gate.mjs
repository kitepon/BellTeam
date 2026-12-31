// lattice/README.md (Two-step owner gates and bug-fix root-cause done gate): in the BellTeam MCP seat wrapper only (standalone Lattice CLI unchanged),
// (1) the first publishing `plan create` / `plan revise` / `plan backchain` naming a Bot lane for a (caller Bot, lane Bot) pair is refused, the next one runs;
// (2) `todo start` always runs; its accepted answer carries a reminder to check `assign-owner`, `SECTION diagrams`, and `RULE completion.root-cause` (Owner 2026-12-30);
// (3) `kind: 'bug'` `todo done` is checked statelessly so symptom-only band-aids cannot close a bug without a proven `原因:` (`cause:`) or an emergency `止血:` (`mitigation:`) linked to an open `kind: 'bug'` root-cause task.
// Read-to-Arm: a seat read that shows what the refusal would tell (armRead) passes the first write; such a pass lasts READ_ARM_TTL_MS.
// shortcut: armed plan keys live in memory only, so a body restart arms every key again; two parallel first calls to one key let the second pass (same limit as send-gate.mjs).
import { createRunner } from '../diagrams/runner.mjs'
import { latticeError } from '../lattice-protocol.mjs'
import { OWNER_SKILL, ownerSkillPath } from '../conversation/send-gate.mjs'
import passMachine from './add-gate-pass.machine.json' with { type: 'json' }

export const ADD_CHECK_CODE = 'TODO_ADD_OWNER_CHECK_REQUIRED'
export const DONE_ROOT_CAUSE_CODE = 'TODO_DONE_ROOT_CAUSE_REQUIRED'
export const TASK_KIND_CODE = 'TASK_KIND_REQUIRED'
// Owner 2026-12-17 14:20 JST: a gemini-web seat is sent no command, flag, JSON arg array or local file path, only plain words (README "Gemini Web: natural language only").
export const isGeminiWeb = bot => bot?.harness === 'gemini-web'

// Tasks of a plan create/revise/backchain call (--dry-run included, not --template/--help) whose `kind` is not "task" | "bug"; [] for any other command.
export function missingTaskKinds(args, input) {
  if (!Array.isArray(args) || args[0] !== 'plan' || !['create', 'revise', 'backchain'].includes(args[1])
    || args.some(arg => ['--template', '--help', '-h'].includes(arg))) return []
  const tasks = [
    ...(Array.isArray(input?.tasks) ? input.tasks.map((task, i) => [`tasks[${i}]`, task]) : []),
    ...(input?.final?.task ? [['final.task', input.final.task]] : []),
    ...(Array.isArray(input?.steps) ? input.steps.map((step, i) => [`steps[${i}].task`, step?.task]).filter(([, task]) => task) : []),
  ]
  return tasks.filter(([, task]) => !['task', 'bug'].includes(task?.kind)).map(([path, task]) => task?.task_id ? `${path} (${task.task_id})` : path)
}

export function taskKindRefusal(paths, web = false) {
  const error = new Error(web ? `${TASK_KIND_CODE}: まだ計画・工程を書き込んでいません。次の工程に種別がありません: ${paths.join('、')}。すべての工程に、通常の工程か、バグ・障害・差し戻し・脆弱性の修正かの種別を明示して、もう一度書き込んでください。省略時の既定値はありません。`
    : `${TASK_KIND_CODE}: まだ計画・工程を書き込んでいません。次の工程に kind がありません: ${paths.join('、')}。すべての工程に kind: "task"（通常）か kind: "bug"（バグ・障害・差し戻し・脆弱性の修正）を明示して呼び直してください。省略時の既定値はありません。`)
  error.code = TASK_KIND_CODE
  return error
}

// sender: the seat that reads the refusal, so the skill path is valid on its host (send-gate.md, Skill path per seat).
export function addCheckRefusal(bots, sender = null) {
  const names = bots.map(bot => {
    const who = [bot.jobTitle?.name, bot.assignment ?? bot.position, bot.role].filter(Boolean).join(' / ')
    return `「${bot.name}」（${who ? `${who}、` : ''}${bot.id}）`
  }).join('、')
  const error = new Error(isGeminiWeb(sender) ? `${ADD_CHECK_CODE}: まだ計画・工程を書き込んでいません。担当に指定されているのは ${names} です。書き込む前に、各工程が触るファイルや入口を持っているのが、その担当の役割と合っているか確かめてください。正しければ、同じ内容でもう一度書き込みを頼むと書き込まれます。違えば、正しい担当の lane に直して頼み直してください（その担当も、最初の一回はこの確認になります）。`
    : `${ADD_CHECK_CODE}: まだ計画・工程を書き込んでいません。担当に指定されているのは ${names} です。書き込む前に、スキル ${OWNER_SKILL}（${ownerSkillPath(sender)}）の who-owns.mjs で、各工程が触るファイルや入口を持っているのが、その担当か判定してください。正しければ、同じ入力でもう一度呼ぶと書き込まれます。違えば、正しい担当の lane に直して呼び直してください（その担当も、最初の一回はこの確認になります）。`)
  error.code = ADD_CHECK_CODE
  return error
}

// sender: the seat that reads it, as for addCheckRefusal. Text only, never a refusal (README "Task-start reminder").
export function startReminder({ projectId, plan, task }, sender = null) {
  const web = isGeminiWeb(sender)
  return `着手しました（${projectId}/${plan}/${task}）。作業の前に、${web ? 'この工程が自分の担当範囲か、担当の役割と照らして確かめ' : `スキル ${OWNER_SKILL}（${ownerSkillPath(sender)}）の who-owns.mjs でこの工程が自分の担当範囲か判定し`}、バグ・障害修正はコードを触る前に上流の発生原因を一次根拠で特定してください（RULE completion.root-cause）。設計図（機能図・データフロー図・状態遷移図）は最初にコードを書く時に確かめられます。担当外の場合は、${web ? 'この工程の着手を取り下げて' : '`todo retract` で着手を取り下げて'}、統括または起票者へ差し戻してください。`
}

export function doneRootCauseRefusal({ projectId, plan, task }, detail = null, web = false) {
  const why = detail ? `（${detail}）` : ''
  const error = new Error(web ? `${DONE_ROOT_CAUSE_CODE}: バグ・障害修正の工程（${projectId}/${plan}/${task}）を原因特定の一次根拠なしで完了することはできません${why}。` +
    '原因不明のまま症状だけ消す絆創膏修正（null/例外の握り潰し、無根拠な fallback・リトライ・timeout 延長、事後掃除のみ）は禁止です（共通規範 RULE completion.root-cause）。' +
    '①根治した場合: どの入力・順序・状態遷移で前提が壊れたかの一次根拠を特定し、完了のメッセージに「原因: <発生メカニズムと一次根拠> / 修正: <PR・検証結果>」を含めて、もう一度完了を頼んでください（「原因: 不明」は不可）。' +
    '②本番停止・データ/金銭毀損・セキュリティ緊急時で止血のみ先行した場合: 先に、未完の根治工程（バグ種別、原因特定と止血コード撤去）を計画へ足した上で、完了のメッセージに「止血: <暫定措置> / 根治工程: <plan/task>」を明記して頼んでください。' :
    `${DONE_ROOT_CAUSE_CODE}: バグ・障害修正工程（${projectId}/${plan}/${task}, kind: "bug"）を原因特定の一次根拠なしで完了することはできません${why}。` +
    '原因不明のまま症状だけ消す絆創膏修正（null/例外の握り潰し、無根拠な fallback・リトライ・timeout 延長、事後掃除のみ）は禁止です（共通規範 RULE completion.root-cause）。' +
    '①根治した場合: どの入力・順序・状態遷移で前提が壊れたかの一次根拠を特定し、--message に「原因: <発生メカニズムと一次根拠> / 修正: <PR・検証結果>」（または cause: ...）を含めて再度 todo done を呼んでください（「原因: 不明」は不可）。' +
    '②本番停止・データ/金銭毀損・セキュリティ緊急時で止血のみ先行した場合: 先に plan backchain で未完の根治工程（kind: "bug"、原因特定＋止血コード撤去）を追加した上で、--message に「止血: <暫定措置> / 根治工程: <plan/task>」（または mitigation: ... / followup: <plan/task>）を明記して呼んでください。'
  )
  error.code = DONE_ROOT_CAUSE_CODE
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

// The target `{projectId, plan, task}` of a `todo <verb>` call (not --help, not --dry-run); null when another command or when --plan/--task is missing so Lattice validates args itself.
function todoTarget(verb, projectId, args) {
  if (!Array.isArray(args) || args[0] !== 'todo' || args[1] !== verb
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
export const todoStartTarget = (projectId, args) => todoTarget('start', projectId, args)
export const todoRetractTarget = (projectId, args) => todoTarget('retract', projectId, args)

// The target `{projectId, plan, task, message}` of a `todo done` call (not --help, not --dry-run); null when another command or incomplete --plan/--task.
export function todoDoneTarget(projectId, args) {
  if (!Array.isArray(args) || args[0] !== 'todo' || args[1] !== 'done'
    || args.some(arg => ['--help', '-h', '--dry-run'].includes(arg))) return null
  let plan = null, task = null, message = ''
  for (let i = 2; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--plan' && i + 1 < args.length && !String(args[i + 1]).startsWith('--')) plan = args[++i]
    else if (typeof arg === 'string' && arg.startsWith('--plan=')) plan = arg.slice('--plan='.length)
    else if (arg === '--task' && i + 1 < args.length && !String(args[i + 1]).startsWith('--')) task = args[++i]
    else if (typeof arg === 'string' && arg.startsWith('--task=')) task = arg.slice('--task='.length)
    else if ((arg === '--message' || arg === '-m') && i + 1 < args.length) message = String(args[++i])
    else if (typeof arg === 'string' && arg.startsWith('--message=')) message = arg.slice('--message='.length)
    else if (typeof arg === 'string' && arg.startsWith('-m=')) message = arg.slice('-m='.length)
  }
  if (!plan || !task || typeof projectId !== 'string' || !projectId) return null
  return { projectId, plan: String(plan), task: String(task), message }
}

export function isBugFixTask(card) {
  return card?.kind === 'bug'
}

const MITIGATION_CLAUSE = /(?:^|[\n;/｜|、。])\s*(?:暫定止血|緊急止血|止血|mitigation|first[\s_-]*aid)\s*[:：]\s*([^\n;|｜]+)/iu
const FOLLOWUP_CLAUSE = /(?:^|[\n;/｜|、。])\s*(?:根治工程|根治タスク|後続工程|後続|followup|follow[\s_-]*up|root[\s_-]*cause[\s_-]*task)\s*[:：]\s*(?:task:)?([a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*){0,2})(?=$|[\s;|｜、。])/iu
const CAUSE_CLAUSE = /(?:^|[\n;/｜|、。])\s*(?:根本原因|発生原因|原因|root[\s_-]*cause|cause)\s*[:：]\s*([^\n;|｜]+)/iu
const TRAILING_FIELD = /\s*(?:\/|、|。)\s*(?:修正|対応|検証|証跡|根治工程|根治タスク|後続工程|後続|fix|pr|commit|verified|evidence|followup|follow[\s_-]*up|root[\s_-]*cause[\s_-]*task)\s*[:：].*$/iu
const PLACEHOLDER_CAUSE = /^(?:不明|未特定|未判明|調査中|未調査|様子見|暫定|止血|対症療法|絆創膏|再現せず|(?:なし|特になし|unknown|unclear|unconfirmed|undetermined|tbd|todo|n\/a|none|first[\s_-]*aid|mitigation|band[\s_-]*aid|workaround)(?:[\s、。.,/;:：)-]|$))/iu
const UNKNOWN_CAUSE_ADMISSION = /(?:原因(?:は|が|も)?(?:不明|未特定|未判明|わから|分から)|cause\s+is\s+(?:unknown|unclear)|root\s+cause\s+(?:is\s+)?(?:unknown|unclear|unconfirmed|not\s+found))/iu

export async function assertBugFixDone(target, readCards, web = false) {
  const refuse = (detail) => doneRootCauseRefusal(target, detail, web)
  const cards = await readCards(target.projectId)
  const card = cards.find(item => item.plan === target.plan && item.taskId === target.task)
  if (!card) throw latticeError('LATTICE_UNAVAILABLE', 503)
  if (!isBugFixTask(card)) return
  const msg = String(target.message ?? '').trim()

  const mitMatch = msg.match(MITIGATION_CLAUSE)
  if (mitMatch) {
    const mitigationText = mitMatch[1].replace(TRAILING_FIELD, '').trim()
    if (mitigationText.length < 4) throw refuse('止血内容の記載が不足しています')
    const followMatch = msg.match(FOLLOWUP_CLAUSE)
    if (!followMatch) throw refuse('止血のみで完了する場合は未完の「根治工程: <plan/task>」（followup: <plan/task>）の指定が必須です')
    const parts = followMatch[1].split('/')
    const ref = parts.length === 1 ? { projectId: target.projectId, plan: target.plan, task: parts[0] }
      : parts.length === 2 ? { projectId: target.projectId, plan: parts[0], task: parts[1] }
        : { projectId: parts[0], plan: parts[1], task: parts[2] }
    if (ref.projectId === target.projectId && ref.plan === target.plan && ref.task === target.task)
      throw refuse(`止血の後続根治工程に自分自身（${target.plan}/${target.task}）は指定できません`)
    const followCards = ref.projectId === target.projectId ? cards : await readCards(ref.projectId)
    const followCard = followCards.find(item => item.plan === ref.plan && item.taskId === ref.task)
    if (!isBugFixTask(followCard) || !['pending', 'ready', 'in-progress', 'blocked'].includes(followCard.state))
      throw refuse(`根治工程 ${ref.projectId}/${ref.plan}/${ref.task} には未完の${web ? 'バグ種別の' : 'kind: "bug" '}工程を指定してください`)
    return
  }

  const causeMatch = msg.match(CAUSE_CLAUSE)
  const causeText = causeMatch ? causeMatch[1].replace(TRAILING_FIELD, '').trim() : ''
  if (!causeMatch) throw refuse(`${web ? '完了のメッセージ' : '--message'} に「原因: <発生メカニズムと一次根拠>」が記載されていません`)
  if (PLACEHOLDER_CAUSE.test(causeText) || UNKNOWN_CAUSE_ADMISSION.test(msg))
    throw refuse('原因未特定・不明のまま根治完了にすることはできません')
  if (causeText.length < 8)
    throw refuse('原因欄にはどの入力・順序・状態遷移で前提が壊れたかを具体的に記載してください')
}

// admit(from, bots, sender) gates plan writes by (caller, laneBot); admitDone(target, readCards) statelessly checks `kind: 'bug'` todo done.
export const READ_ARM_TTL_MS = Number(Object.keys(passMachine.states.readArmed.after)[0])
// One step of one pair's pass (add-gate-pass.machine.json): the saved expiry says where it stands, elapsed time is its `after`.
const NO_TIMERS = { now: Date.now, setTimer: () => null, clearTimer: () => {} }
function passAfter(value, type) {
  const runner = createRunner(passMachine, { clock: NO_TIMERS, saved: { id: passMachine.id, version: passMachine.version, value, timers: [] } })
  runner.send({ type })
  return runner.value
}
export function createAddGate({ clock = Date.now } = {}) {
  const armed = new Map() // key -> expiresAt; Infinity for a pass armed by a refusal; no row = open
  const stateOf = key => { const at = armed.get(key) ?? 0; return at === Infinity ? 'armed' : clock() < at ? 'readArmed' : 'open' }
  const send = (key, type) => {
    const next = passAfter(stateOf(key), type)
    if (next === 'open') armed.delete(key)
    else armed.set(key, next === 'armed' ? Infinity : Math.max(armed.get(key) ?? 0, clock() + READ_ARM_TTL_MS))
  }
  const passes = key => passMachine.states[stateOf(key)].tags.includes('passes')
  return {
    admit(from, bots, sender = null) {
      const keys = bots.map(bot => `plan|${from}|${bot.id}`), fresh = bots.filter((_, i) => !passes(keys[i]))
      if (fresh.length) { keys.forEach(key => send(key, 'REFUSED')); throw addCheckRefusal(fresh, sender) }
      return () => keys.forEach(key => send(key, 'SPENT'))
    },
    // lattice-read-arm port (caller: integration for lane reads); synchronous, never throws.
    armRead(from, botIds) {
      if (!Array.isArray(botIds)) return
      for (const key of armed.keys()) if (stateOf(key) === 'open') armed.delete(key)
      for (const id of botIds) send(`plan|${from}|${id}`, 'READ')
    },
    admitDone: assertBugFixDone,
  }
}

export const addGate = createAddGate()
export const openAddGate = Object.freeze({ admit: () => () => {}, admitDone: () => {} })
