import { MEMBERS_EXCHANGE_HOLD_MS } from '../../src/members-admission.mjs'

// A fresh caller of a closed admission is held for MEMBERS_EXCHANGE_HOLD_MS before the refusal: pass that hold on a mock clock.
export async function expireExchangeHold(t, operation) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    let settled = false
    const result = operation()
    const done = () => { settled = true }
    result.then(done, done)
    // The hold starts only once the caller reaches the admission, possibly after socket I/O.
    while (!settled) { await new Promise(setImmediate); t.mock.timers.tick(MEMBERS_EXCHANGE_HOLD_MS) }
    return await result
  } finally { t.mock.timers.reset() }
}
