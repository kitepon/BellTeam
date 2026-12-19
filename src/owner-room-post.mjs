// Owner room posts go through the parent durable receipt (message-receipt.md "Owner room posts through the parent durable receipt").
// route = the child's recipients decision (saves and sends nothing); each recipient is saved by directMessages.messenger.enqueueUserTurn, in order.
import { postResult } from './room-messenger.mjs'

export function createOwnerRoomPost({ roomMessenger, messenger }) {
  return {
    ...roomMessenger,
    async sendroommessage(input, options) {
      // The scheduler's room posts are not the Owner's words: they stay on the child's room.post.
      if (input.from !== 'user') return roomMessenger.sendroommessage(input, options)
      const route = await roomMessenger.route(input, options)
      const { message, images = input.image ? [input.image] : [], replyTo, replyQuote, forward, share, files } = input
      const results = []
      for (const target of route.recipients) {
        try {
          results.push({ status: 'fulfilled', value: await messenger.enqueueUserTurn({ target, message, images, replyTo, replyQuote, forward, share, files }) })
        } catch (reason) { results.push({ status: 'rejected', reason }) }
      }
      return postResult(route, results)
    },
  }
}
