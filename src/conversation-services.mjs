import { join } from 'node:path'
import { ConversationStore } from './conversation-store.mjs'
import { BellTeamMessenger } from './messenger.mjs'
import { MessageAssets } from './message-assets.mjs'
import { RoomMessenger } from './room-messenger.mjs'
import { RoomRegistry } from './room-registry.mjs'
import { SeatTurns } from './seat-turns.mjs'
import { seatImageReader } from './bot-image-path.mjs'
import { SelfTurns, readObserverTurns, resyncLogAppender } from './self-turns.mjs'
import { checkObserverProjects } from './observer-check.mjs'
import { chooseRoomMember } from './room-routing.mjs'
import { ConversationRouting } from './conversation/routing.mjs'

// Body親が唯一の経路所有者を作るための入口。
export const createConversationRouting = options => new ConversationRouting(options)

// 最初に直接会話を接続し、初期案内の初期化後に観測と部屋を初期化する。
export function createConversationServices({ root, bots, transport, notifications, aiControl, settings, seatRuntime = null, seatObservation = true, onLogCorruption, routing: sharedRouting = null,
  readRemovalStates = () => bots.readRemovalStates() }) {
  const logPath = join(root, 'logs/direct-messages.jsonl')
  const store = new ConversationStore({ logPath, onCorruption: onLogCorruption })
  const assets = new MessageAssets({ root, readRemovalStates, ...(seatRuntime ? {
    botsAssetsRoot: join(root, 'state/bots'),
    readImage: seatImageReader({ bots, transport, local: (image, maxBytes) => seatRuntime.readImage(image, maxBytes) }),
  } : {}) })
  let sourceRooms = null
  const forwardSource = ({ kind, id, messageId }) => kind === 'bot' ? store.forwardSource(id, messageId) : sourceRooms?.forwardSource(id, messageId)
  const messenger = new BellTeamMessenger({
    bots, transport, logPath, store, assets, forwardSource,
    admitWork: () => aiControl.admit(),
    requireAccess: () => aiControl.assertEnabled(),
    onMessage: record => notifications.direct(record),
  })
  const initialize = async () => {
    await assets.initialize()
    // ハーネスが自分から始めたターンは配送を通らないので、Throughlineの記録から拾って会話画面へ出す。
    const selfTurns = new SelfTurns({
      bots, statePath: join(root, 'logs/self-turns.json'), log: resyncLogAppender(join(root, 'logs/self-turns-resync.jsonl')),
      appendAnswer: (botId, groupId, text) => messenger.appendInterimWords(botId, groupId, [{ text, kind: 'answer' }]),
      shown: botId => transport.shownInSelfTurn(botId),
      read: (request, options) => readObserverTurns(request, { ...options, root, seatCommands: Boolean(seatRuntime) }),
      check: (request, options) => checkObserverProjects(request, { ...options, root, seatCommands: Boolean(seatRuntime) }),
    })
    await selfTurns.initialize()
    // BellTeamが始めていないターンも、Aitermに席の今のターンを聞いて「処理中」と合間の言葉に出す。
    const seatTurns = seatObservation ? new SeatTurns({
      bots, transport,
      appendInterimWords: (botId, groupId, words) => messenger.appendInterimWords(botId, groupId, words),
    }) : null
    const rooms = new RoomRegistry({ roomsRoot: join(root, 'rooms'), bots, onCorruption: onLogCorruption })
    await rooms.initialize()
    sourceRooms = rooms
    const routing = sharedRouting ?? new ConversationRouting({ read: () => {
      const config = settings.configuration('routing')
      if (config && Object.hasOwn(config, 'providers')) return config
      const enabled = Boolean(config?.enabled)
      return { enabled, epoch: Number.isSafeInteger(config?.epoch) ? config.epoch : 0, apiKey: enabled && config?.apiKey ? config.apiKey : null }
    } })
    const roomMessenger = new RoomMessenger({
      rooms, bots,
      requireAccess: () => aiControl.assertEnabled(),
      send: ({ from, ...input }) => from === 'scheduler' ? messenger.sendmessage({ from, ...input }) : messenger.userTurn(input).accepted,
      automaticRouting: () => routing.roomEnabled(null),
      chooseMember: value => chooseRoomMember({ ...value, decide: request => routing.decide(null, request) }),
    })
    return { selfTurns, seatTurns, rooms, roomMessenger, routing }
  }
  return { store, assets, messenger, initialize }
}
