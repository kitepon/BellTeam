# Clone reply routing and fold handoff (SC4)

Owner: N102 (`conversation`). Contract source: [seat-clones](../seat-clones/README.md) rows SC4a, SC4a release / SC4b, SC4 list. This file shows only the conversation side.

```mermaid
flowchart LR
  MCP["MCP sendmessage / POST deliveries/direct<br/>target botId or botId#12hex<br/>askerSeat fork|clone (bound by seat MCP)"] --> Recv
  Usage["usage Owner answer<br/>enqueueUserTurn(target,message,cloneId?)"] --> Recv
  Fold["seat-clones<br/>deliverFoldHandoff(botId,handoff)"] --> Recv
  Recv["DurableMessageReceipts<br/>target=botId + to_seat?"] --> Log[("direct JSONL (fsync)")]
  Log --> Lane["lane per target, or per target#cloneId"]
  Lane --> Resolve["cloneRoute.resolveTarget (only rows with to_seat)"]
  Resolve -->|clone| CloneNotify["execution notify(bot,envelope,{clone})"]
  Resolve -->|main + banner| Main["execution notify / turn (main seat)"]
  Resolve -->|wait or error| Lane
  Release["seat-clones releaseCloneDeliveries(botId,cloneId)"] --> Lane
  List["cloneRoute.listActive(botId)"] -->|appended to main envelopes| Main
```

## Ports

| Port | Shape | Failure |
| --- | --- | --- |
| uses `cloneRoute` (injected into `createDirectReceiptAssembly`, wired by integration) | `resolveTarget(botId,cloneId) -> {route:'clone',sessionName} \| {route:'wait'} \| {route:'main',taskKeys,state}`; `listActive(botId) -> [{cloneId,taskKeys,state}]` (`taskKeys` is an array, may be empty) | port absent (module absent/disabled) = main. `resolveTarget` throwing = stays queued. `listActive` throwing = list omitted |
| provides `releaseCloneDeliveries(botId,cloneId)` | clears the backoff of queued rows for that clone and drains; no record change | unknown clone = no-op |
| provides `deliverFoldHandoff(botId,{handoffId,cloneId,taskKeys,message})` | `{accepted:true,delivery_id:'handoff-<handoffId>'}` once the row is fsynced | `BOT_NOT_FOUND` permanent; anything else retryable |

## Records

- `to_seat:{kind:'clone',clone_id}`: only when the input named a clone. `target` stays the Bot id.
- `from_seat`: `{kind:'fork',fork_id}` (existing) or `{kind:'clone',clone_id}`. `from` stays the Bot id.
- Validator (`direct-log-record.mjs`) accepts both before any writer emits them; the Body ships it first. Rows without these fields are unchanged.
- Handoff row: sent as the existing `scheduler` sender with `from_identity.name` = `<BotName>（分身N）` of the handed-off clone (`cloneNumber`; without it `（分身）`) (no new identity; a fixed system sender is never `BOT_NOT_FOUND`), no `to_seat` (always main), `delivery_id` derived from `handoffId`. The id is the idempotency key: an existing row of the same target (any delivery status) is returned without writing, a row of another target is refused (`HANDOFF_TARGET_MISMATCH`); concurrent calls share one in-flight promise. `handoffId` must match `[A-Za-z0-9._-]{1,120}`.
- `cloneId` must match `[a-f0-9]{12}`; anything else after `#` is `BOT_NOT_FOUND`. `ask_readonly` does not accept a clone address.

## Dispatch of one queued row with `to_seat`

The route is resolved before the row is marked `dispatching`, so waiting writes no status rows. Both `cloneRoute` calls have a 2 s deadline. "Port absent" is decided by configuration only: a child that is starting or restarting must throw.

The wait belongs to the lane `target#cloneId`, not to a row: the lane stops at its first row that stays queued, so saved order holds, with one 1s..60s timer per lane (`BOT_RATE_LIMIT_WAIT` keeps its `resetAt` wait instead).

| State | Event | Next |
| --- | --- | --- |
| queued | `resolveTarget` = wait, throws or exceeds the deadline | queued; lane backoff |
| queued | release for this clone, or process start | lane backoff cleared, resolved again |
| queued (attempt in flight) | release for this clone, then the attempt leaves the row queued | resolved again at once (release counter per lane) |
| queued | = clone | dispatching -> notify with `{clone:{cloneId,sessionName}}`, status from `onStatus` only (no Owner turn, no reply row, no turn report) |
| dispatching (clone) | accepted | running/steered -> terminal (existing) |
| dispatching (clone) | refusal proven `not_started` (includes `CLONE_GONE`, held, `AI_STOPPED`, `CLONE_STATUS_UNKNOWN`, `BOT_AWAITING_USER`, `BOT_UPDATE_HOLD`, stale generation, remote proof) | queued with lane backoff; next attempt resolves again (gone then answers main). The main seat's awaiting-user hold is never set by a clone |
| dispatching (clone) | failure without that proof | unknown, never replayed (existing rule) |
| queued | = main, or port absent | the row moves to the main lane (in-memory mark with the banner; a restart resolves again); the main lane dispatches it in saved order under the main rules (awaiting-user hold, Owner row = `turn`, else `notify`) |
| queued | target Bot deleted | failed (existing `BOT_NOT_FOUND`) |

- Self-exit of the wait: a release, the next backoff tick, or a definite `main`/module-absent answer. A clone that stays unreachable keeps its rows queued by contract (never falls back on an unknown).
- The main seat's holds apply only to the main lane, so a waiting main never delays clone rows, and a waiting clone never delays main rows.
- Restart: queued rows are re-asked by the startup drain; a row left `dispatching` follows the existing unknown rule.

## Envelope

- Clone sender: heading marked 「（分身N）」 (`from_seat.number`, set from `askerSeat.cloneNumber`; the received peer row's `peerName` and a clone's row to the Owner carry the same name) plus one line telling the receiver to reply with `target` = `<botId>#<cloneId>`.
- Main fallback: one banner line naming the clone id, its task keys (if any) and state, saying the clone has finished and the message came to the main seat.
- Main-seat envelopes (every conversation-built one): one block listing `listActive` entries with their reply address; omitted when empty, absent or failing.
- Handoff: `<BotName>（分身N）` heading, the message as given, and one line saying it needs no reply and is closed with `clone_fold_ack`.
- A failed handoff keeps its `handoff-` delivery id in the failure report.
- No routing decision reads message text.

## Clone as asker of `ask_readonly`

A clone waits inline like a fork asker: the answer is the tool result and no relay row is written. The inquiry row keeps the clone `from_seat`, so the restart scan's existing `from_seat` skip stays correct (a restart ends the waiting tool call with an error at the caller; nothing is left pending).

## Final answer

Conversation stores no clone answer: `onCloneTurn` (SC4c) goes from `execution` to `seat-clones`, and clone turns write no reply row.

## Other edges

- `requests.mjs`: `direct.post` target accepts the clone address, `askerSeat` accepts `{kind:'clone',cloneId,cloneNumber?}`, `user.post` accepts `cloneId`. The facade forwards `cloneId`.
- MCP `sendmessage` resolves the Bot part for target resolution and the send gate, and passes the full address on.
- History projections copy `to_seat` like `from_seat`.
