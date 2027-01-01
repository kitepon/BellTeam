# Conversation: state machines (design of c-conversation, batch 1)

Status: design. No public contract changes, so it has no audit (user rule `specialists.design-audit`). Rules: [writing.md](../diagrams/writing.md) "Write a state machine". The first version of each machine does what the code does today, mistakes included. A machine has no `invoke` or context: data and timers whose delay is not a constant stay in today's code, which sends the event.

Batch 1 covers every state **drawing** of this module. States that exist only in code are decided in batch 2, below.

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

## Batch 2: states that exist only in code

Read on 2027-01-01. The rules of batch 1 apply. Counters, slot accounting (`released`), byte budgets and promise chains beside these states stay as data in the code. Every pair not in a table changes nothing or is refused exactly as today.

### M6 `src/conversation-call.machine.json` (one per outgoing call, memory)

| From | Event | To |
| --- | --- | --- |
| sent | ACCEPTED | accepted |
| accepted | ADMITTED (`user.turn`, once) | admitted |
| accepted, admitted | RESULT (result announced) | replying |
| accepted | CONTROL_RESULT | done |
| accepted, admitted | TIMEOUT with a native continuation (parent root: `fork.ask`, or admitted `user.turn`) | native (no timer) |
| native | NATIVE_SETTLED | accepted or admitted, as before |
| native | RESULT | replying |
| sent, accepted, admitted, replying | TIMEOUT otherwise | abandoned: the caller's promise is rejected, the slot stays |
| abandoned | ACCEPTED, RESULT | abandoned |
| replying, abandoned | BODY | done |
| any but done | ERROR, FAILED (channel dead) | done |

A callback call of a dead channel is done only after its effects ended (`childClosed`), as today.

### M7 `src/conversation-call-entry.machine.json` (one per incoming call, memory)

| From | Event | To |
| --- | --- | --- |
| received (capacity and `accept` passed) | BODY_OPEN (streamed params) | receiving |
| received (inline params), receiving | RUN | executing |
| received, receiving | BUSY (byte budget), FAILED | finished |
| executing | ANSWER (not `control`) | replying, waits `result-ready` |
| executing | ANSWER (`control`), ERROR | finished |
| replying | SENT, ERROR | finished |
| executing | FAILED | executing (it ends with its own work) |
| replying | FAILED | finished (the wait is rejected) |

### M8 `src/conversation-background-parent.machine.json` (one per background job, parent, memory)

| From | Event | To |
| --- | --- | --- |
| working | END_REQUESTED | ending |
| ending | COMPLETE | completing (waits the direct effects) |
| completing | ACKED | closed |
| any but closed | FAILED | unconfirmed (every job of this parent; `reaped` still settles each one) |

### M9 `src/conversation-background-child.machine.json` (one per background job, child, memory)

| From | Event | To |
| --- | --- | --- |
| issued | END_ACKED | issuedEnded |
| issued / issuedEnded | TRACK | working / workingEnded |
| working | END_ACKED | workingEnded |
| workingEnded | COMPLETE_SENT | sent |
| sent | ACK | closed |
| any but closed | FAILED | unconfirmed |

### M10 `src/conversation-delivery-release.machine.json` (one per delivery binding, parent, memory)

| From | Event | To |
| --- | --- | --- |
| registered | TERMINAL (the delivery ended) | sent |
| sent | ACK (same binding) | released |
| registered, sent | FAILED (send error, bad frame, `reaped`) | unconfirmed (every pending binding) |

The child's `closing` set only refuses a second frame while the first one runs: not a state.

### M11 `src/conversation-native-delivery.machine.json` (one per delivery, child, memory)

| From | Event | To |
| --- | --- | --- |
| open | USER_COMPLETE (a turn whose own row is saved) | replied |
| open, replied | RELEASE (no callback running) | released |

A second USER_COMPLETE and a RELEASE with a callback running are refused, as today (`active` is a counter).

### M12 `src/receipt-wait.machine.json` (one per delivery ID or clone lane, memory)

| From | Event | To |
| --- | --- | --- |
| any | DELAY | delayed (1 s doubling to 60 s) |
| any | RATE_LIMITED | limited (until `resetAt`, at most 6 h) |
| delayed / limited | TIMER | due / limitDue |
| delayed, due | LANE_RELEASED | none |
| limited, limitDue | LIMIT_RELEASED | none |
| any | SETTLED (accepted or terminal) | none |
| delayed, due, limited, limitDue | HANDED_OFF (something else asks next: a hold refusal with its own release event, the row moved to the main lane, a release during the attempt) | none |

### M13 `src/receipt-route.machine.json` (one per row sent to a clone, memory)

| From | Event | To |
| --- | --- | --- |
| clone | ROUTED_MAIN | main (the main lane sends it) |
| main | SETTLED | gone |
| clone | SETTLED | gone |

### M14 `src/room-schedule.machine.json` (one per room schedule, saved as `enabled` in `schedule.json`)

| From | Event | To |
| --- | --- | --- |
| enabled | CONSUMED (`once`: claim, skip or mark) | disabled |
| enabled | CLAIMED (repeating) | enabled |
| disabled | MARKED (run by hand) | disabled |
| enabled, disabled | SAVED_ON / SAVED_OFF | enabled / disabled |
| enabled, disabled | REMOVE | removed |

The Bot schedule machine of `members` is not reused: it is that module's file and has states a room schedule has not.

### M15 `src/self-turns-follow.machine.json` (one per Bot, memory; the cursor stays in `self-turns.json`)

| From | Event | To |
| --- | --- | --- |
| settled, pending | READ_STARTED, CHECK_FAILED | pending |
| pending | READ_COMPLETE | settled |
| pending | READ_DEFERRED (`projection_pending`, `ambiguous_parent`, error) | pending |
| pending | BOT_GONE (left the set during the read) | settled |

A pending Bot is read on the next poll without a check. Whether the Bot has a cursor is data.

### M16 `src/fork-notice.machine.json` (one per inquiry, memory; rebuilt from the log)

| From | Event | To |
| --- | --- | --- |
| live | ANSWERED to a seat asker, RELAYED, NOT_ACCEPTED, REFUSAL_SAVED | done |
| live | RELAY_FAILED | owed |
| live | REFUSAL_WRITE_FAILED | refused |
| (start) | found owed by the first scan | owed |
| owed, refused | SWEEP | relaying / settling (claimed) |
| relaying | RELAYED, GONE (Bot deleted) | done |
| relaying | RELAY_FAILED | owed |
| settling | REFUSAL_SAVED / REFUSAL_WRITE_FAILED | done / refused |

### M17 `src/fork-sweep.machine.json` (one per process, memory)

| From | Event | To |
| --- | --- | --- |
| unscanned | SCANNED (the whole first scan ended) | scanned |

A failed scan stays `unscanned` and the next sweep repeats it.

### Not states of this module

| Code | Why |
| --- | --- |
| image-save lease, asset removal (`conversation-assets.mjs`) | the file belongs to `runtime` |
| native continuation, operation and delivery lifetimes (`conversation-lifetimes.mjs`) | the file belongs to `execution` |
| self-turns timer and `stopped`, message watch on/off | start and quiesce, which the `runtime` module controller owns |
| notification batching of `http-events.mjs` and `room-registry.watch` | a batch buffer: changes are joined, no decision depends on the past |
| log reader retire (`conversation-store.mjs`) | a cached descriptor of one file generation |
| stream subscribers | whether a response is open is held by Node |
| watermarks, caches, promise chains, fold state of one pass | counters and caches |
