# Conversation: state machines (design of c-conversation, batch 1)

Status: design for audit; nothing is coded. Rules: [writing.md](../diagrams/writing.md) "Write a state machine". The first version of each machine does what the code does today, mistakes included. A machine has no `invoke` or context: data and timers whose delay is not a constant stay in today's code, which sends the event.

Batch 1 covers every state **drawing** of this module. States that exist only in code are listed in the last section and are designed in batch 2, before c-conversation closes.

## What happens to each drawing

| Drawing | Decision |
| --- | --- |
| [send-gate.md](send-gate.md) (two drawings of one state) | M1 |
| [channel.md](channel.md) channel | M2 |
| [durable-receipt.md](durable-receipt.md) queued | M3 |
| [machine-stream.md](machine-stream.md) "State and exit" (request card) | M4 |
| machine-stream.md file index | M5 |
| machine-stream.md InWindow / OnFile | deleted, not a state: which records the body keeps in memory is a cache. The text stays |
| [README.md](README.md) export | deleted, not a state of ours: the only branch is whether the response already started, which Node holds (`response.headersSent`). The table and text stay |
| [rooms.md](rooms.md) one send (none / noteOnly / shown) | deleted, not a state: `foldRoomSend` computes the row from the log rows each time; nothing else is remembered. The table stays |

## M1 `src/conversation/send-gate.machine.json` (one per sender + target pair, memory)

Store: today's `armed` map. No entry = `open`, `Infinity` = `armed`, a time = `readArmed`. No timer, as today: expiry is judged when the next event comes (`expired` is sent with the event).

| From | Event | To / action |
| --- | --- | --- |
| open | READ | readArmed (expiresAt = now + 30 min) |
| open | SEND, replyOwed | open, delivered without a pass |
| open | SEND | armed, refused |
| readArmed | READ | readArmed, renewed |
| readArmed | SEND, not expired | readArmed, delivered |
| readArmed | SEND, expired and replyOwed | open, delivered without a pass |
| readArmed | SEND, expired | armed, refused |
| armed | READ / SEND | armed (SEND: delivered) |
| readArmed, armed | ACCEPTED | open |

A refused delivery sends no event, so the pass is kept. A body restart empties the map. `armRead` still drops expired entries of other pairs; they are already `open` in effect.

## M2 `src/conversation-channel.machine.json` (one per peer, memory)

Loaded by `createConversationPeer` on both sides.

| From | Event | To / action |
| --- | --- | --- |
| open | FAIL (stream, idle, peer or effect failure, endpoint error, disconnect seen) | dead: reject pending, release running, close streams, disconnect, `onDisconnect` |
| open | CLOSE (`exit` / `exitWriter` / other) | closing: close streams, disconnect |
| closing | FAIL | dead, same actions |
| dead | any | nothing (final) |

Calls are refused outside `open` (today: `dead` or `!endpoint.connected`). Conversation is packaged on its own, so the payload needs `src/diagrams/`, this file and `xstate` (Molly's lists) before the first release that loads it.

## M3 `src/conversation-receipt.machine.json` (one per delivery ID; store = the status rows of the direct log)

States = the eight saved values. The log is last-write-wins and `appendDeliveryStatus` enforces no from → to rule today, so the machine keeps that: the reports of the execution side are accepted from every state.

| From | Event | To |
| --- | --- | --- |
| any (on the root) | RUNNING, STEERED, DELIVERED, FAILED, STOPPED (`onStatus`, messenger paths) | that value |
| queued | DISPATCH | dispatching |
| queued | SETTLE (repeatable row at resume, or `handoff-` ID) | stopped |
| dispatching | RESULT running / steered / delivered | that value |
| any | DISPATCH_ERROR, with the value `runSaved` computes | queued, unknown or failed |

The machine only names the values; which writer may send what is unchanged. The growing-delay and rate-limit waits are not a saved value and are in batch 2.

## M4 `src/machine-request.machine.json` (one per request card; rebuilt from the machine-stream log)

| From | Event | To |
| --- | --- | --- |
| (start) | card opened, line carries `auto` | auto |
| (start) | card opened | pending |
| pending | ANSWERED | answered |
| pending | EXPIRE (cancel, not listed, exit, load below the window) | expired |
| pending | REJECTED | expired |
| pending | AUTO | auto |
| auto | LISTED | pending |
| answered | REJECTED, permission request | expired |

Every other pair changes nothing, as `setRequest` does. `submitted`, `unconfirmed`, `observed` and the in-memory `busy` flag are data of `pending`, not states of this version. The initial state is chosen with an `always` guard. The index pass and the read from the end use `setRequest`, so they use the same machine.

## M5 `src/machine-file-index.machine.json` (one per Bot and process, memory)

| From | Event | To |
| --- | --- | --- |
| none | BUILD | building |
| building | DONE (pass reached the end) | built |
| building | FAILED (read error; offset kept) | none |
| built | REPLACED (other inode or shorter file) | building |

Growth of the file is read inside `built`. `index.built` becomes `value === 'built'`. A waiter is rejected by the promise, as today.

## Delivery order

One pull request each, through Epinel: M1, M5, M4, M3, M2. M2 waits for Molly's payload change; so does any other machine that a packaged module loads (M1 is also in the lattice payload through `add-gate.mjs`).

## Batch 2: states in code with no drawing

Found by reading the code on 2027-01-01; each still needs a decision (machine, or not a state with the reason): channel calls (caller and receiver), native delivery registration, delivery release, background report, image-save lease, fork relay (`askReadonly`), self-turns watcher and per-Bot follow, receipt wait (growing delay, rate limit, clone row moved to main), HTTP timeline watch, room registry watch, room schedule once → disabled, asset removal, conversation reader retire.
Proposed not states: module start / quiesce / exit (they belong to the `runtime` module controller), caches, watermarks, promise serialization chains, fold state of one pass over a log (tool run, ACP text run).
