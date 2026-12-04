import { AsyncLocalStorage } from 'node:async_hooks'
// The child's channel runs each root call inside this store; every audit line written for the call carries its fields (wait_ms: how long it waited for a free slot).
export const queueStore = new AsyncLocalStorage()
