import { randomUUID } from 'node:crypto'
import { memberIdentity } from './member-identity.mjs'
import { splitCloneAddress } from './direct-log-record.mjs'
import { chooseRoomMember } from './room-routing.mjs'

// rooms.md "一回の送信は一行": one mark per send, saved on every recipient's row; a single recipient needs none.
export const roomSendMark = ({ recipients }) => recipients.length > 1 ? randomUUID() : undefined

const MODES = ['default', 'member', 'all', 'auto']
const refusal = (code, status = 400) => Object.assign(new Error(code), { code, status })

// room-v2 (rooms.md "Sending from a room"): a room post is only a way to pick recipients. Every recipient gets a normal direct
// message through `send` (the Owner's direct turn, or the direct post of a scheduler); there is no room reply protocol.
export class RoomMessenger {
  constructor({ rooms, bots, send, requireAccess = async () => {}, automaticRouting = () => true, chooseMember = chooseRoomMember }) {
    this.rooms = rooms
    this.bots = bots
    this.send = send
    this.requireAccess = requireAccess
    this.automaticRouting = automaticRouting
    this.chooseMember = chooseMember
  }

  // kind/schedule: fields of the retired room schedule post (scheduler.mjs, room-v2-schedules-cleanup); accepted and ignored.
  async sendroommessage({ from, room: roomId, mode, targetBotId, targets, image = null, images = image ? [image] : [], message, kind: _kind, schedule: _schedule, ...rest }) {
    const route = await this.route({ from, room: roomId, mode, targetBotId, targets, message }, { access: true })
    const results = await Promise.allSettled(route.recipients.map(target => this.send({ from, target, message, images, ...rest })))
    return postResult(route, results)
  }

  // Picks the recipients only; it saves and sends nothing. The Owner's room post sends each recipient through the parent's durable receipt
  // (delivery.md "Ownerの部屋投稿は親の耐久受領へ通す"), so that path skips the AI-global-pause check like a direct post: it queues.
  async route({ from, room: roomId, mode, targetBotId, targets, message }, { access = false } = {}) {
    await Promise.all([this.rooms.refresh?.(), this.bots.refresh?.()])
    const room = this.rooms.get(roomId)
    if (!room) throw refusal('ROOM_NOT_FOUND', 404)
    if (!['user', 'scheduler'].includes(from)) throw refusal('ROOM_SENDER_INVALID')
    if (typeof message !== 'string') throw refusal('MESSAGE_REQUIRED')
    const chosen = targetBotId ? [targetBotId] : targets?.length ? [...new Set(targets)] : null
    const kind = mode ?? (chosen ? 'member' : 'default')
    if (!MODES.includes(kind) || (kind === 'member' && !chosen)) throw refusal('ROOM_MODE_INVALID')
    // A recipient may be one clone (`<botId>#<cloneId>`); membership is the Bot's.
    if (chosen?.some(id => !room.memberIds.includes(splitCloneAddress(id).botId))) throw refusal('ROOM_TARGET_INVALID')
    if (!room.memberIds.length) throw refusal('ROOM_NO_RECIPIENT', 409)
    if (access) await this.requireAccess()
    let recipients, routedBy
    if (kind === 'all') { recipients = [...room.memberIds]; routedBy = 'all' }
    else if (kind === 'member') { recipients = chosen; routedBy = 'member' }
    else if (kind === 'auto') {
      const members = room.memberIds.map(id => memberIdentity(this.bots, id))
      const decision = await this.automaticRouting() ? await this.chooseMember({ room, message, members, defaultBotId: room.defaultBotId })
        : { botId: room.defaultBotId, routedBy: 'jev-fallback' }
      recipients = [decision.botId]; routedBy = decision.routedBy
    } else { recipients = [room.defaultBotId]; routedBy = 'default' }
    return { room: room.id, mode: kind, recipients, routedBy }
  }
}

// `results` is Promise.allSettled over route.recipients (same order). All rejected: the first reason is rethrown intact (code/status),
// so the HTTP edge still answers its 4xx.
export function postResult({ room, mode, recipients, routedBy }, results) {
  const failed = results.flatMap((result, index) => result.status === 'rejected' ? [{ target: recipients[index], code: String(result.reason?.code ?? 'SEND_FAILED') }] : [])
  if (failed.length === recipients.length) throw results[0].reason
  const deliveries = results.flatMap((result, index) => result.status === 'fulfilled' ? [{ target: recipients[index], delivery: result.value?.delivery ?? 'queued', delivery_id: result.value?.delivery_id ?? '' }] : [])
  // The room log row of the first delivery (rows are "<botId>:<delivery_id>", room-timeline.mjs): the id existing clients match in the room history.
  const first = deliveries.find(item => item.delivery_id)
  return { ok: true, room, ...(first ? { id: `${splitCloneAddress(first.target).botId}:${first.delivery_id}` } : {}), mode, recipients, routedBy, deliveries,
    ...(failed.length ? { failed } : {}) }
}
