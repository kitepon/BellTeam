# Owner ↔ clone chat (feat-owner-clone-chat-interface-20261229, design; Eternity audit pending)

Owner, 2026-12-29 10:36 JST: show clone turns inline in the Bot's 1-on-1 chat and in rooms with the group-room speaker header, labelled `<BotName>（分身<N>）`; pick main or a clone with the room's target picker.

## Today (code on main e91a21cf1)

- A clone turn reaches only `onCloneTurn` (execution -> `seat-clones`, final answer, all harnesses). Conversation stores no clone answer, and a clone session has no machine-stream reader. An Owner message to `<botId>#<cloneId>` gets delivery status and nothing back.
- Messages a clone sends or receives are saved already (`from_seat` / `to_seat`, [clone-route.md](clone-route.md)).
- The receipt port already takes `cloneId` or a `<botId>#<cloneId>` target and falls back to main when the clone is gone.

## Function and data flow

```mermaid
flowchart LR
  Exec["execution CloneSeats"] -->|"final answer; words of the turn"| SC["seat-clones: number, state, retry"]
  SC -->|"recordCloneTurn"| Conv["conversation: one row in direct-messages.jsonl"]
  Conv --> Chat["Bot 1-on-1 page"]
  Conv --> Room["RoomFanIn: rooms of that Bot"]
  SC -->|"active clones"| Bots["GET /api/bots: clones[]"]
  Bots --> Picker["apps: target picker"]
  Picker -->|"clone_id (1-on-1) / targetBotId bot#clone (room)"| Receipt["durable receipt (existing)"]
  Receipt -->|"SC4 route"| Exec
  Receipt -->|"clone folded"| Main["main seat (existing banner)"]
```

## Ports

| Port | Shape | Owner / failure |
| --- | --- | --- |
| provides `recordCloneTurn(botId, input)` | `{cloneId, number, turnId, kind:'interim'\|'answer', seq, text, at}` -> `{accepted:true, id}` once fsynced. `id` = `clone-<cloneId>-<turnId>-<kind>-<seq>`; an existing id is returned without writing. `number` is an optional positive safe integer everywhere (without it the label is `（分身）`) | conversation (N102). Bad input `MESSAGE_INPUT_INVALID`, unknown Bot `BOT_NOT_FOUND` (both permanent); anything else is retried |
| caller of it | `seat-clones` keeps unrecorded answers in its saved state and retries on `tick`; interim words are sent once | Blue |
| clone words | `CloneSeats` follows the words of a clone turn and reports them beside `onCloneTurn`. A harness that yields none shows answers only | Kiro. To confirm: what `followInterim` yields for machine harnesses in a clone session |
| `number` | stable display number per Bot, from `feat-clone-sender-display-name-20261229` b1 | Blue |
| `GET /api/bots` item | `clones: [{cloneId, number, working}]`, absent when none; a change uses the existing `queue` topic. Extends the unmerged SC6 `activeCounts` design (`work-graph/clone-ui-design`), so there is one cache, not two | Blue (cache), members (field), integration (event) |
| direct post | body gains optional `clone_id` -> `enqueueUserTurn({cloneId})`; only the Owner route | conversation |
| room post | `mode:'member'`, `targetBotId` may be `<botId>#<cloneId>`; membership is checked on `botId`; the response `id` is built from `botId` (room rows are `<botId>:<delivery_id>`). `default`/`all`/`auto` choose main seats as today | conversation |
| web gateway | no new route or topic | nothing to change (its owner to confirm) |

## Rows

- A clone turn row is the existing interim record (`bellteam.interim-word.v1`, `kind:'answer'` for the answer) with `from_seat:{kind:'clone', clone_id, number}` and `group_id` = `turnId`. No new record schema. The validator accepts `number` before any writer emits it.
- When a row is drawn, `from_seat.kind === 'clone'` gives `sender:{id:<botId>, name:'<BotName>（分身<N>）'}`. `id` stays the Bot so avatars resolve. Without `number` (older rows): `<BotName>（分身）`.
- An Owner row to a clone keeps `to_seat`; `number` is added from `listActive` when it answers. Apps label it "→ 分身N".
- Rooms get the rows through `RoomFanIn` like any row of the member. No room schema change.
- No push notification and no turn report for clone turn rows.

## Apps (Apple / Windows / Linux / Android, each app owner)

1. 1-on-1 chat: a row with `from_seat.kind === 'clone'` is drawn with the room's speaker header (`sender`).
2. While `clones` is non-empty, the 1-on-1 composer shows the room's target picker: main (default), 分身1, 分身2… In rooms the same entries appear under the member.
3. A selected clone that disappears from `clones` resets the picker to main before the next send.

Old apps: ignore the new fields, show clone rows under the Bot's name.

## State (Owner message to a picked clone)

| State | Event | Next |
| --- | --- | --- |
| picker = clone | clone leaves `clones` | picker = main |
| sent, clone alive | SC4 route = clone | delivered to the clone; its words and answer appear as clone rows |
| sent, clone folded meanwhile | SC4 route = main | delivered to main with the existing banner; main answers |
| sent | route = wait | queued (existing clone lane) |
| answer finished | `recordCloneTurn` fails | kept by `seat-clones`, retried; same id, so no double row |
| Body restart during a turn | - | that turn raises no `onCloneTurn`: no row (existing limit of execution) |

No new guard: nothing here refuses an operation that was allowed before; the only refusals are input validation.

## Limits (v1)

Clone tool lines, question and approval cards are not shown (a clone has no stream reader). The member list's latest line can be a clone's words.

## Split

| Work | Owner |
| --- | --- |
| `recordCloneTurn`, row label, `clone_id` / room address | N102 |
| number, record call with retry, clone list | Blue |
| clone words | Kiro |
| `/api/bots` field | members owner |
| wiring of the ports | Molly |
| picker and header | Rapi, Anis, Neon |

Ship order: validator and port (Body) first, then `seat-clones`, then apps.
