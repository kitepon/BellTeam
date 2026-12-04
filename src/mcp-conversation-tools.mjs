import { objectSchema } from './mcp-schema.mjs'
import { resolveBotImagePath } from './bot-image-path.mjs'
import { requireRoom, requireRoomMember, requireRepresentative } from './room-access.mjs'
import { sendGate as defaultSendGate } from './conversation/send-gate.mjs'

export const conversationTools = Object.freeze([
  {
    name: 'sendmessage',
    description: '指定したBellTeam Botまたはuserへ直接メッセージを送る。user宛てで画像を提示する時は、回答全文と画像ファイルパスを一度に渡す。Bot宛てはAitermへ直ちに渡し、Aitermが実行中なら現在のターンへ差し込む。runningまたはsteeredは受付済みなので再送しない。Bot宛ては二段構えで、各宛先への最初の呼び出しは送らず、スキル assign-owner で宛先が正しいか判定する案内（SENDMESSAGE_OWNER_CHECK_REQUIRED）を返す。判定のあと同じ宛先でもう一度呼ぶと送る（一通ごとに二回）。user宛ては一度で送る。',
    inputSchema: objectSchema({
      target: { type: 'string', minLength: 1, description: '宛先Botの名前、Bot ID、またはuser' },
      message: { type: 'string', minLength: 1, description: '送るメッセージ' },
      image: { type: 'string', minLength: 1, description: '任意の画像ファイルパス。絶対パスか、自分のprojectからの相対パス。画像生成ツールが返した絶対パスはそのまま渡す' },
    }, ['target', 'message']),
  },
  {
    name: 'ask_readonly',
    description: '宛先Botへ読み取り専用の質問を送る。宛先の本体は中断されず、作業の待ち行列にも入らない。本体の最新状態から作った分身が、本体の作業を待たずにすぐ答える。分身は宛先Botのプロジェクトフォルダ内へ一切書き込めない（ファイル・git・そこにあるDBの更新を含む）。それ以外の道具・コマンド・調べもの・他Botへの連絡は使える。作業が必要ならsendmessageを使う。受付をすぐ返し、回答はメッセージで届く。runningは受付済みなので再送しない。',
    inputSchema: objectSchema({
      target: { type: 'string', minLength: 1, description: '宛先Botの名前またはBot ID' },
      message: { type: 'string', minLength: 1, description: '読み取り専用の質問' },
    }, ['target', 'message']),
  },
  {
    name: 'list_messages',
    annotations: { readOnlyHint: true },
    description: '指定したBotのユーザー会話とBot間連絡の履歴を取得する。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 } }, ['botId']),
  },
  {
    name: 'list_rooms',
    annotations: { readOnlyHint: true },
    description: '自分が所属するBellTeamルームを一覧する。',
    inputSchema: objectSchema({}),
  },
  {
    name: 'get_room',
    annotations: { readOnlyHint: true },
    description: 'ルーム名、目的、代表、メンバーを取得する。',
    inputSchema: objectSchema({ roomId: { type: 'string', minLength: 1 } }, ['roomId']),
  },
  {
    name: 'create_room',
    description: '自分を代表としてBellTeamルームを作る。',
    inputSchema: objectSchema({
      name: { type: 'string', minLength: 1, maxLength: 100 },
      purpose: { type: 'string', maxLength: 8000 },
      memberIds: { type: 'array', items: { type: 'string', minLength: 1 } },
      defaultBotId: { type: ['string', 'null'], description: 'オーナーの部屋からの送信の既定の宛先（窓口）。省略時は最初のメンバー' },
    }, ['name', 'memberIds']),
  },
  {
    name: 'update_room',
    description: '代表としてルーム名、目的、代表、既定の宛先、メンバーを変更する。',
    inputSchema: objectSchema({
      roomId: { type: 'string', minLength: 1 },
      name: { type: 'string', minLength: 1, maxLength: 100 },
      purpose: { type: 'string', maxLength: 8000 },
      representativeId: { type: ['string', 'null'] },
      defaultBotId: { type: ['string', 'null'], description: 'オーナーの部屋からの送信の既定の宛先（窓口）。null で最初のメンバーへ戻す' },
      memberIds: { type: 'array', items: { type: 'string', minLength: 1 } },
    }, ['roomId']),
  },
  {
    name: 'delete_room',
    description: '代表としてルームの設定、会話履歴、予定を削除する。',
    inputSchema: objectSchema({ roomId: { type: 'string', minLength: 1 } }, ['roomId']),
  },
  {
    name: 'invite_to_room',
    description: '既存Botをルームへ招待する。botId省略時は自分。',
    inputSchema: objectSchema({
      roomId: { type: 'string', minLength: 1 },
      botId: { type: 'string', minLength: 1 },
    }, ['roomId']),
  },
  {
    name: 'leave_room',
    description: '指定したBotをルームから退出させる。botId省略時は自分。',
    inputSchema: objectSchema({
      roomId: { type: 'string', minLength: 1 },
      botId: { type: 'string', minLength: 1 },
    }, ['roomId']),
  },
  {
    name: 'list_queued_messages',
    annotations: { readOnlyHint: true },
    description: 'BellTeamがAitermへ渡して処理中のメッセージを一覧する。botId指定時はそのBot宛てだけを返す。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 } }),
  },
  {
    name: 'list_room_messages',
    annotations: { readOnlyHint: true },
    description: '所属ルームの会話履歴を取得する。',
    inputSchema: objectSchema({ roomId: { type: 'string', minLength: 1 } }, ['roomId']),
  },
])

// a521: a remote seat's path is in its terminal's own form (a Windows 'C:\\x.png' is not absolute on the body), so it skips the body-side resolver; the terminal read judges it.
// Only these tools: set_avatar reads the body's disk and keeps resolveBotImagePath's guard.
const imagePath = (bot, image) => bot?.terminalId && bot?.projectRoot ? image : resolveBotImagePath(bot, image)

// 呼出元のidentity・引数キー・台帳refreshは共通MCP入口で確認する。
export async function callConversationTool({ name, args, from, registry, messenger, store, rooms, deliverMessage, deliverForkInquiry, listQueued, sendGate = defaultSendGate }) {
  if (name === 'sendmessage') {
    const { image, ...message } = args
    const target = args.target === 'user' ? 'user' : resolveBotTarget(registry, args.target)
    // send-gate.md: the first call to a Bot is not sent; the pair is settled only after the delivery is accepted.
    const settle = target === 'user' ? null : sendGate.admit(from, registry.get(target))
    const receipt = await (deliverMessage ?? (value => messenger.sendmessage(value)))({
      from, ...message, target,
      image: image ? { path: await imagePath(registry.get(from), image) } : null,
    })
    settle?.()
    return receipt
  }
  if (name === 'ask_readonly') {
    if (args.target === 'user') throw new Error('FORK_TARGET_USER')
    return (deliverForkInquiry ?? (value => messenger.askReadonly(value)))({ from, message: args.message, target: resolveBotTarget(registry, args.target) })
  }
  if (name === 'list_messages') {
    requireBot(registry, args.botId)
    return { items: await store.timeline(args.botId) }
  }
  if (name === 'list_rooms') {
    await rooms.refresh()
    return { rooms: [...rooms.values()].filter(room => room.memberIds.includes(from)) }
  }
  if (name === 'get_room') return { room: requireRoomMember(rooms, args.roomId, from) }
  if (name === 'create_room') {
    const memberIds = [...new Set([...args.memberIds, from])]
    return { room: await rooms.create({ name: args.name, purpose: args.purpose ?? '', memberIds, representativeId: from, ...(args.defaultBotId ? { defaultBotId: args.defaultBotId } : {}) }) }
  }
  if (name === 'update_room') {
    const { roomId, ...changes } = args
    requireRepresentative(rooms, roomId, from)
    return { room: await rooms.update(roomId, changes) }
  }
  if (name === 'delete_room') {
    requireRepresentative(rooms, args.roomId, from)
    await rooms.remove(args.roomId)
    return { removed: args.roomId }
  }
  if (name === 'invite_to_room') {
    const botId = args.botId ?? from
    requireBot(registry, botId)
    if (typeof rooms.invite === 'function') return { room: await rooms.invite(args.roomId, botId) }
    const room = requireRoom(rooms, args.roomId)
    return { room: await rooms.update(args.roomId, { memberIds: [...new Set([...room.memberIds, botId])] }) }
  }
  if (name === 'leave_room') {
    const botId = args.botId ?? from
    requireBot(registry, botId)
    if (typeof rooms.leave === 'function') return { room: await rooms.leave(args.roomId, botId) }
    const room = requireRoom(rooms, args.roomId)
    return { room: await rooms.update(args.roomId, {
      memberIds: room.memberIds.filter(id => id !== botId),
      representativeId: room.representativeId === botId ? null : room.representativeId,
    }) }
  }
  if (name === 'list_queued_messages') return listQueued(args.botId)
  if (name === 'list_room_messages') {
    requireRoomMember(rooms, args.roomId, from)
    return { items: await rooms.messages(args.roomId) }
  }
  throw new Error(`TOOL_NOT_FOUND: ${name}`)
}

function requireBot(registry, id) {
  const bot = registry.get(id)
  if (!bot) throw new Error(`BOT_NOT_FOUND: ${id}`)
  return bot
}

function resolveBotTarget(registry, target) {
  if (registry.has(target)) return target
  const matches = [...registry.values()].filter(bot => bot.name === target || bot.displayName === target)
  if (matches.length === 1) return matches[0].id
  if (matches.length > 1) throw new Error(`BOT_TARGET_AMBIGUOUS: ${target}`)
  throw new Error(`BOT_NOT_FOUND: ${target}`)
}
