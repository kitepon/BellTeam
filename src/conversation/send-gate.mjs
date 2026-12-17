import { posix, win32 } from 'node:path'
// send-gate.md: the first sendmessage from a sender to a Bot is refused, the next one for the same pair is delivered.
// shortcut: memory only, so a body restart arms every pair again; two parallel first calls to one pair let the second pass (the Owner's design has no token).
export const OWNER_SKILL = 'assign-owner'
export const OWNER_SKILL_PATH = '/srv/bellteam/shared/tools/assign-owner/SKILL.md'

// The skill path as the seat reads it: a remote seat's project root is <workspaceRoot>/bots/<bot-id> (bot-registry remoteProjectRoot, set from the terminals workspaceRoot), and the mirror puts shared tools at <workspaceRoot>/shared/tools.
// shortcut: the root comes from the registry's project root, not a live terminals call (the envelope is built synchronously in three places); a root changed on the terminal is followed when members rewrites the profile.
export function ownerSkillPath(bot) {
  const project = bot?.projectRoot
  if (!bot?.terminalId || bot.terminalId === 'container' || typeof project !== 'string') return OWNER_SKILL_PATH
  const path = /^[A-Za-z]:\\/u.test(project) ? win32 : posix
  const bots = path.dirname(project)
  if (path.basename(project) !== bot.id || path.basename(bots) !== 'bots') return OWNER_SKILL_PATH
  return path.join(path.dirname(bots), 'shared', 'tools', OWNER_SKILL, 'SKILL.md')
}
export const OWNER_CHECK_CODE = 'SENDMESSAGE_OWNER_CHECK_REQUIRED'

// One line for the receiver of a Bot-sent direct message, between the preface and the body.
// Gemini Web seats cannot open a container path or run a skill: they get plain words only (Owner 2026-12-17 14:20 JST).
const isGeminiWeb = bot => bot?.harness === 'gemini-web'
// Option B: a gemini-web receiver gets no line; common-agents-gemini-web.md already carries the scope check, and the stacked imperative block trips Gemini Web's outer refusal filter.
export const receiverLine = bot => isGeminiWeb(bot)
  ? ''
  : `この依頼を受けるべきか、取りかかる前にスキル ${OWNER_SKILL}（${ownerSkillPath(bot)}）で確かめてください。`
export const RECEIVER_LINE = receiverLine(null)

// bot: the target named in the text; sender: the seat that reads the text, so the path is valid on its host.
export function ownerCheckRefusal(bot, sender = null) {
  const who = [bot.position, bot.role].filter(Boolean).join(' / ')
  const error = new Error(`${OWNER_CHECK_CODE}: まだ送っていません。宛先は「${bot.name}」（${who ? `${who}、` : ''}${bot.id}）です。送る前に、${isGeminiWeb(sender) ? '' : `スキル ${OWNER_SKILL}（${ownerSkillPath(sender)}）で、`}この依頼を渡す相手が、その役割と担当範囲から見て正しいか判定してください。正しければ、同じ宛先でもう一度 sendmessage を呼ぶと送られます。違えば、正しい宛先で呼び直してください（その宛先も、最初の一回はこの確認になります）。`)
  error.code = OWNER_CHECK_CODE
  return error
}

// admit(from, bot) throws the refusal on the first call of a pair and arms it; on the next call it returns settle(), to run once the delivery is accepted.
export function createSendGate() {
  const armed = new Set()
  return {
    admit(from, bot, sender = null) {
      const key = `${from}|${bot.id}`
      if (!armed.has(key)) { armed.add(key); throw ownerCheckRefusal(bot, sender) }
      return () => armed.delete(key)
    },
  }
}

export const sendGate = createSendGate()
export const openSendGate = Object.freeze({ admit: () => () => {} })
