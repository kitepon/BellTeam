# Clone reply routing (SC4)

Owner: N102 (`conversation`). Contract source: [seat-clones](../seat-clones/README.md) rows SC4a, SC4a release, SC4 list. This file shows only the conversation side. Folding a clone writes no conversation row and starts no turn on any seat (Owner 2026-12-29).

View `conversation_e_clone_route` in [module.c4](module.c4). `DurableMessageReceipts` saves the row (target = Bot id, `to_seat` when a clone is named) with fsync, then queues it on the lane of the target, or of `target#cloneId`.

## Ports

| Port | Shape | Failure |
| --- | --- | --- |
| uses `cloneRoute` (injected into `createDirectReceiptAssembly`, wired by integration) | `resolveTarget(botId,cloneId) -> {route:'clone',sessionName} \| {route:'wait'} \| {route:'main',taskKeys,state}`; `listActive(botId) -> [{cloneId,cloneNumber,taskKeys,state,reason?,branch?,target?}]` (`taskKeys` is an array, may be empty) | port absent (module absent/disabled) = main. `resolveTarget` throwing = stays queued. `listActive` throwing = list omitted |
| provides `releaseCloneDeliveries(botId,cloneId)` | clears the backoff of queued rows for that clone and drains; no record change | unknown clone = no-op |

## Records

- `to_seat:{kind:'clone',clone_id}`: only when the input named a clone. `target` stays the Bot id.
- `from_seat`: `{kind:'fork',fork_id}` (existing) or `{kind:'clone',clone_id}`. `from` stays the Bot id.
- Validator (`direct-log-record.mjs`) accepts both before any writer emits them; the Body ships it first. Rows without these fields are unchanged.
- Rows a v4 fold left unsent (`delivery_id` `handoff-*`): the first drain after Body start marks them `stopped` without a turn; the v5 fold records the same facts on the task note. No new one is written.
- `cloneId` must match `[a-f0-9]{12}`; anything else after `#` is `BOT_NOT_FOUND`. `ask_readonly` does not accept a clone address.

## Dispatch of one queued row with `to_seat`

The route is resolved before the row is marked `dispatching`, so waiting writes no status rows. Both `cloneRoute` calls have a 2 s deadline. "Port absent" is decided by configuration only: a child that is starting or restarting must throw.

The wait belongs to the lane `target#cloneId`, not to a row: the lane stops at its first row that stays queued, so saved order holds, with one 1s..60s timer per lane (`BOT_RATE_LIMIT_WAIT` keeps its `resetAt` wait instead).

The states of the row are [conversation-receipt.machine.json](../../../../src/conversation-receipt.machine.json), its route [receipt-route.machine.json](../../../../src/receipt-route.machine.json) and its wait [receipt-wait.machine.json](../../../../src/receipt-wait.machine.json). What the files do not say:

- `resolveTarget` answers wait, throws or exceeds the deadline: the row stays queued and the lane backs off. A release for this clone or a process start clears the backoff; a release that arrives during an attempt makes the row resolve again at once (release counter per lane).
- The answer is the clone: dispatch with `{clone:{cloneId,sessionName}}`; the status comes from `onStatus` only (no Owner turn, no reply row).
- A refusal proven `not_started` (includes `CLONE_GONE`, held, `AI_STOPPED`, `CLONE_STATUS_UNKNOWN`, `BOT_AWAITING_USER`, `BOT_UPDATE_HOLD`, stale generation, remote proof) puts the row back in the queue and resolves again next time (a gone clone then answers main). A clone never sets the main seat's awaiting-user hold. A failure without that proof is `unknown` and never replayed.
- The answer is main, or the port is absent: the row moves to the main lane (in-memory mark with the banner; a restart resolves again), which dispatches it in saved order under the main rules (awaiting-user hold, Owner row = `turn`, else `notify`).
- A deleted target Bot fails the row (`BOT_NOT_FOUND`).

- Self-exit of the wait: a release, the next backoff tick, or a definite `main`/module-absent answer. A clone that stays unreachable keeps its rows queued by contract (never falls back on an unknown).
- The main seat's holds apply only to the main lane, so a waiting main never delays clone rows, and a waiting clone never delays main rows.
- Restart: queued rows are re-asked by the startup drain; a row left `dispatching` follows the existing unknown rule.

## Envelope

- Clone sender: heading marked 「（分身N）」 (`from_seat.number`, set from `askerSeat.cloneNumber`; the received peer row's `peerName` and a clone's row to the Owner carry the same name) plus one line telling the receiver to reply with `target` = `<botId>#<cloneId>`.
- Main fallback: one banner line naming the clone id, its task keys (if any) and state, saying the clone has finished and the message came to the main seat.
- Main-seat envelopes (every conversation-built one): `listActive` entries with their reply address; `kept` entries (folding is over, the workspace remains) in a second block with task keys, `reason`, `branch`/`target` and no reply address. A block is omitted when empty; both when the port is absent or failing. It never causes a send.
- No routing decision reads message text.

## Clone as asker of `ask_readonly`

A clone waits inline like a fork asker: the answer is the tool result and no relay row is written. The inquiry row keeps the clone `from_seat`, so the restart scan's existing `from_seat` skip stays correct (a restart ends the waiting tool call with an error at the caller; nothing is left pending).

## Final answer

Conversation stores no clone answer: `onCloneTurn` (SC4c) goes from `execution` to `seat-clones`, and clone turns write no reply row.

## Other edges

- A usage Owner answer enters through `enqueueUserTurn(target, message, cloneId?)`.
- `requests.mjs`: `direct.post` target accepts the clone address, `askerSeat` accepts `{kind:'clone',cloneId,cloneNumber?}`, `user.post` accepts `cloneId`. The facade forwards `cloneId`.
- MCP `sendmessage` resolves the Bot part for target resolution and the send gate, and passes the full address on.
- History projections copy `to_seat` like `from_seat`.
