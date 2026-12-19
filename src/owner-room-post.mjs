// Owner room posts go through the parent durable receipt (message-receipt.md "Owner room posts through the parent durable receipt").
// route = the child's recipients decision (saves and sends nothing); each recipient is saved by directMessages.messenger.enqueueUserTurn, in order.
import { postResult } from './room-messenger.mjs'

export function createOwnerRoomPost({ roomMessenger, messenger }) {
  return {
    ...roomMessenger,
    async sendroommessage(input, options) {
      // The scheduler's room posts are not the Owner's words: they stay on the child's room.post.
      if (input.from !== 'user') return roomMessenger.sendroommessage(input, options)
      // Mixed version: a Body swapped before its conversation row still talks to a child that does not know room.route (403); that window keeps the old child path.
      const route = await roomMessenger.route(input, options).catch(error => error?.code === 'CONVERSATION_METHOD_FORBIDDEN' ? null : Promise.reject(error))
      if (!route) return roomMessenger.sendroommessage(input, options)
      const { message, images = input.image ? [input.image] : [] } = input
      // The conversation request validator rejects a key present with value undefined: pass only the keys the post carries.
      const optional = Object.fromEntries(['replyTo', 'replyQuote', 'forward', 'share', 'files'].filter(key => input[key] !== undefined).map(key => [key, input[key]]))
      const results = []
      for (const target of route.recipients) {
        try {
          results.push({ status: 'fulfilled', value: await messenger.enqueueUserTurn({ target, message, images, ...optional }) })
        } catch (reason) { results.push({ status: 'rejected', reason }) }
      }
      return postResult(route, results)
    },
  }
}
