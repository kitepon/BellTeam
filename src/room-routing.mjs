// room-v2 (rooms.md "Auto recipient"): Jev / Gemini Decisions picks the one member whose role owns the Owner's message, assign-owner style.
// Anything unclear (cross-cutting, general or planning talk, low confidence, no key, a provider error) goes to the room's default recipient: a message is never held or dropped.
const CLEAR = 0.6
// F24: the send waits for the decision call before it saves or delivers anything; a hung call must not hold the Owner's message (rooms.md: a message is never held).
export const ROUTING_TIMEOUT_MS = 1500

export async function chooseRoomMember({ room, message, members, defaultBotId, fetcher = fetch, apiKey = process.env.TYPESAFE_API_KEY, decide = null }) {
  const fallback = { botId: defaultBotId, routedBy: 'jev-fallback' }
  if (members.length < 2) return fallback
  const criteria = Object.fromEntries(members.map(member => [member.id,
    `名前: ${member.name}\n役職: ${member.jobTitle?.name || '未設定'}\n担当: ${(member.assignment ?? member.position) || '未設定'}\n役割: ${member.role || '未設定'}${member.id === defaultBotId ? '\n（この部屋の窓口・統括）' : ''}`]))
  const state = {
    room: { name: room.name, purpose: room.purpose },
    members: members.map(({ id, name, position, assignment = position, jobTitle, role }) => ({ id, name, position, assignment, jobTitle: jobTitle?.name ?? '', role, coordinator: id === defaultBotId })),
    message,
  }
  const questions = {
    clear: {
      type: 'noul',
      instructions: 'オーナーのメッセージを、部屋のメンバーの役職・役割の分担に照らして見る。担当が1人に決まるか。',
      criteria: {
        true: '依頼・質問の内容が、特定の1人の役職・役割の範囲にはっきり収まる。',
        false: '複数の担当にまたがる、全体の計画・相談・雑談・挨拶、担当が曖昧、または誰の役割か判断できない。',
      },
    },
    owner: {
      type: 'choice',
      instructions: 'このメッセージの役割・責任を持つ部屋のメンバーは誰か。名前の言及ではなく、役職・役割の分担で選ぶ。',
      criteria,
    },
  }
  try {
    if (typeof decide === 'function') {
      const outcome = await decide({ state, questions, timeoutMs: ROUTING_TIMEOUT_MS, feature: 'roomRouting' })
      if (!outcome || outcome.unavailable || !outcome.answers) return fallback
      const clear = outcome.answers.clear?.noul, owner = outcome.answers.owner?.choice
      if (typeof clear !== 'number' || clear < CLEAR || !members.some(member => member.id === owner)) return fallback
      return { botId: owner, routedBy: 'jev' }
    }
    if (!apiKey) return fallback
    const response = await fetcher('https://api.typesafe.ai/v1/systemone', {
      method: 'POST',
      signal: AbortSignal.timeout(ROUTING_TIMEOUT_MS),
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'jev-latest', state, questions }),
    })
    if (!response.ok) return fallback
    const result = await response.json()
    const clear = result?.answers?.clear?.noul, owner = result?.answers?.owner?.choice
    if (typeof clear !== 'number' || clear < CLEAR || !members.some(member => member.id === owner)) return fallback
    return { botId: owner, routedBy: 'jev' }
  } catch { return fallback }
}
