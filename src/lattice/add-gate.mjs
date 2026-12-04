// lattice/README.md (two-step todo add): the first `todo add` for a (caller Bot, lane Bot) pair is refused, the next one runs.
// shortcut: memory only, so a body restart arms every pair again; two parallel first calls to one pair let the second pass (same limit as send-gate.mjs).
import { OWNER_SKILL, OWNER_SKILL_PATH } from '../conversation/send-gate.mjs'

export const ADD_CHECK_CODE = 'TODO_ADD_OWNER_CHECK_REQUIRED'

export function addCheckRefusal(bot) {
  const who = [bot.position, bot.role].filter(Boolean).join(' / ')
  const error = new Error(`${ADD_CHECK_CODE}: まだ工程を足していません。担当は「${bot.name}」（${who ? `${who}、` : ''}${bot.id}）です。足す前に、スキル ${OWNER_SKILL}（${OWNER_SKILL_PATH}）の who-owns.mjs で、この工程が直すファイルや入口を持っているのが、この担当か判定してください。あなたが統括なら、スキル coordinator-guidance も読んでください。正しければ、同じ担当でもう一度 todo add を呼ぶと足されます。違えば、正しい担当で呼び直してください（その担当も、最初の一回はこの確認になります）。`)
  error.code = ADD_CHECK_CODE
  return error
}

// The lane Bot of a `todo add` call, or null for any other command or a lane that is no Bot (approval-box, ...).
export function addLaneBot(args, registry) {
  if (args[0] !== 'todo' || args[1] !== 'add') return null
  const at = args.indexOf('--lane')
  const lane = at >= 0 ? args[at + 1] : args.find(arg => arg.startsWith('--lane='))?.slice(7)
  return (lane && registry?.get(lane)) || null
}

// admit(from, bot) throws the refusal on the first call of a pair and arms it; on the next call it returns settle(), to run once the add is accepted.
export function createAddGate() {
  const armed = new Set()
  return {
    admit(from, bot) {
      const key = `${from}|${bot.id}`
      if (!armed.has(key)) { armed.add(key); throw addCheckRefusal(bot) }
      return () => armed.delete(key)
    },
  }
}

export const addGate = createAddGate()
export const openAddGate = Object.freeze({ admit: () => () => {} })
