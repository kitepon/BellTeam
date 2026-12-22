import { posix, win32 } from 'node:path'
// send-gate.md: the first sendmessage from a sender to a Bot is refused unless a read armed the pair; the next one for the same pair is delivered.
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
// OptB-fix: a gemini-web receiver gets a short non-imperative reminder after the body instead of a line before it; CLI seats get nothing here.
export const GEMINI_WEB_TAIL = '（この依頼が自分の担当範囲に入るかを確かめてから取りかかってください。）'
export const receiverTail = bot => isGeminiWeb(bot) ? GEMINI_WEB_TAIL : ''

const describeTarget = bot => {
  const who = [bot.assignment ?? bot.position, bot.role].filter(Boolean).join(' / ')
  return `「${bot.name}」（${who ? `${who}、` : ''}${bot.id}）`
}
// bot: the target (or an array of targets) named in the text; sender: the seat that reads the text, so the path is valid on its host.
export function ownerCheckRefusal(bot, sender = null) {
  const list = Array.isArray(bot) ? bot : [bot]
  const error = new Error(`${OWNER_CHECK_CODE}: まだ送っていません。宛先は${list.map(describeTarget).join('、')}です。送る前に、${isGeminiWeb(sender) ? '' : `スキル ${OWNER_SKILL}（${ownerSkillPath(sender)}）で、`}この依頼を渡す相手が、その役割と担当範囲から見て正しいか判定してください。正しければ、同じ宛先でもう一度 sendmessage を呼ぶと送られます。違えば、正しい宛先で呼び直してください（その宛先も、最初の一回はこの確認になります）。`)
  error.code = OWNER_CHECK_CODE
  return error
}

// admit(from, bot) throws the refusal on the first call of a pair and arms it; on the next call it returns settle(), to run once the delivery is accepted.
export const READ_ARM_MS = 30 * 60 * 1000
export function createSendGate({ now = Date.now } = {}) {
  // key -> expiresAt: Infinity after a refusal, a time after a read (send-gate.md Read-to-Arm).
  const armed = new Map()
  return {
    // Integration calls this after a successful get_bot / list_bots by a Bot seat; a read never shortens a refusal's pass.
    armRead(from, botIds) {
      const at = now()
      for (const [key, expiresAt] of armed) if (expiresAt <= at) armed.delete(key)
      for (const id of botIds) {
        const key = `${from}|${id}`
        if (armed.get(key) !== Infinity) armed.set(key, at + READ_ARM_MS)
      }
    },
    // replyOwed: the target's newest DM to the sender is newer than the sender's last send to it (one exempt reply per inbound DM); the pair is then delivered at once, unarmed.
    admit(from, bot, sender = null, { replyOwed = false } = {}) {
      const key = `${from}|${bot.id}`
      if (!(armed.get(key) > now())) {
        if (replyOwed) return Object.assign(() => {}, { exempt: true })
        armed.set(key, Infinity); throw ownerCheckRefusal(bot, sender)
      }
      return () => armed.delete(key)
    },
    // B3: arms every unarmed pair of a list and throws one refusal naming them all; returns the settle functions when none was unarmed.
    admitAll(from, bots, sender = null, owed = () => false) {
      const unarmed = [], settles = []
      for (const bot of bots) {
        try { settles.push(this.admit(from, bot, sender, { replyOwed: owed(bot) })) } catch (error) { if (error.code !== OWNER_CHECK_CODE) throw error; unarmed.push(bot) }
      }
      if (unarmed.length) throw ownerCheckRefusal(unarmed, sender)
      return settles
    },
  }
}

export const sendGate = createSendGate()
export const openSendGate = Object.freeze({ armRead: () => {}, admit: () => () => {}, admitAll: (_from, bots) => bots.map(() => () => {}) })

// A2: the one reply exempt from the first-call check. Scans the caller's rows newest first; the first one between the caller and the target decides (received: owed; sent: not).
export function replyOwed(index, caller, target) {
  for (let i = index.length - 1; i >= 0; i--) {
    const node = index.nodes[i], key = node.key
    let peer, direction
    if (key && typeof key === 'object' && key.schema) {
      if (key.schema.includes('interim')) continue
      direction = key.from === caller ? 'sent' : 'received'; peer = direction === 'sent' ? key.target : key.from
      if (direction === 'sent' && key.delivery === 'failed') continue
    } else {
      const item = index.value(node)
      if (item?.kind !== 'peer') continue
      ;({ direction, peer } = item)
    }
    if (peer === target) return direction === 'received'
  }
  return false
}

export const REPLY_REMINDER = sender => `返信として確認なしで送りました。この宛先が、依頼を渡す相手として役割と担当範囲に合っているかは、${isGeminiWeb(sender) ? 'あなたの判断で' : `スキル ${OWNER_SKILL}（${ownerSkillPath(sender)}）で`}確かめてください。`
