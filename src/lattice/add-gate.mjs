// lattice/README.md (two-step draft lanes): the first `plan backchain` publish naming a Bot lane for a (caller Bot, lane Bot) pair is refused, the next one runs.
// `todo add` is retired in Lattice 0.119.0 (Owner 2026-12-05); a task is added only as a step of a plan draft, whose `steps[].task.lane` names the owner.
// shortcut: memory only, so a body restart arms every pair again; two parallel first calls to one pair let the second pass (same limit as send-gate.mjs).
// shortcut: the skill name and path are copied from conversation/send-gate.mjs (no cross-module import), change both together.
const OWNER_SKILL = 'assign-owner'
const OWNER_SKILL_PATH = '/srv/bellteam/shared/tools/assign-owner/SKILL.md'

export const ADD_CHECK_CODE = 'TODO_ADD_OWNER_CHECK_REQUIRED'

export function addCheckRefusal(bots) {
  const names = bots.map(bot => {
    const who = [bot.position, bot.role].filter(Boolean).join(' / ')
    return `「${bot.name}」（${who ? `${who}、` : ''}${bot.id}）`
  }).join('、')
  const error = new Error(`${ADD_CHECK_CODE}: まだ工程を足していません。下書きの担当は ${names} です。足す前に、スキル ${OWNER_SKILL}（${OWNER_SKILL_PATH}）の who-owns.mjs で、各工程が直すファイルや入口を持っているのが、その担当か判定してください。あなたが統括なら、スキル coordinator-guidance も読んでください。正しければ、同じ下書きでもう一度 plan backchain を呼ぶと足されます。違えば、正しい担当の lane に直して呼び直してください（その担当も、最初の一回はこの確認になります）。`)
  error.code = ADD_CHECK_CODE
  return error
}

// The Bot lanes of a publishing `plan backchain` call (not --template, not --dry-run), in the draft's step order; [] for any other command or a lane that is no Bot (approval-box, ...).
export function draftLaneBots(args, input, registry) {
  if (args[0] !== 'plan' || args[1] !== 'backchain' || args.includes('--template') || args.includes('--dry-run') || !Array.isArray(input?.steps)) return []
  const lanes = new Set(input.steps.map(step => step?.task?.lane).filter(lane => typeof lane === 'string'))
  return [...lanes].map(lane => registry?.get(lane)).filter(Boolean)
}

// admit(from, bots) throws the refusal naming every unarmed Bot of a draft and arms them; when all are armed it returns settle(), to run once the draft is accepted.
export function createAddGate() {
  const armed = new Set()
  return {
    admit(from, bots) {
      const keys = bots.map(bot => `${from}|${bot.id}`), fresh = bots.filter((bot, i) => !armed.has(keys[i]))
      if (fresh.length) { keys.forEach(key => armed.add(key)); throw addCheckRefusal(fresh) }
      return () => keys.forEach(key => armed.delete(key))
    },
  }
}

export const addGate = createAddGate()
export const openAddGate = Object.freeze({ admit: () => () => {} })
