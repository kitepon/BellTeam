# Owner ↔ clone chat (feat-owner-clone-chat-interface-20261229; conversation slice implemented; Eternity CONDITIONAL_PASS at 2e127f5c, conditions folded in)

Owner, 2026-12-29 10:36 JST: show clone turns inline in the Bot's 1-on-1 chat and in rooms with the group-room speaker header, labelled `<BotName>（分身<N>）`.

Owner additions (relayed by Trony, same day):

- The 1-on-1 chat shows main and every clone together by default. A tab bar **All / 本体 / 分身1 / 分身2 …** both filters the log and sets the send target.
- The room layout applies **only to the center chat pane** of the 1-on-1 chat (speaker headers and tabs). **The right pane (Workspace / Bot pane) is unchanged; no client touches it.**
- Rooms: active clones join the existing target picker and message display.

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
| provides `recordCloneTurn(botId, input)` | `{cloneId, number, turnId, kind:'interim'\|'answer', seq, text, at}` -> `{accepted:true, id}` once fsynced. `id` = `clone-<cloneId>-<turnId>-<kind>-<seq>`; an existing id is returned without writing. `number` is an optional positive safe integer everywhere (without it the label is `（分身）`) | conversation (N102), `DurableMessageReceipts.recordCloneTurn`. `turnId`: no whitespace, at most 200 characters; `seq`: a safe integer of 0 or more; `at`: a parsable time. Bad input `MESSAGE_INPUT_INVALID`, unknown Bot `BOT_NOT_FOUND` (both permanent); anything else is retried |
| caller of it | `seat-clones` keeps unrecorded answers of completed turns in `state.json`, apart from the clone record (they outlive fold and prune; `removeBot` drops them), retries on `tick`, and drops one on `MESSAGE_INPUT_INVALID` / `BOT_NOT_FOUND`; interim words are sent once | Blue |
| clone words, `execution` -> `seat-clones` | `onCloneWords(listener)`: `{sessionName, cloneId, turnId, seq, text, at}`, `seq` from 1 within a turn, at most once, not kept across restarts. `seat-clones` forwards each once as `kind:'interim'` and saves none. A harness that yields none shows answers only | Kiro (port), Blue (listener). To confirm: what `followInterim` yields for machine harnesses in a clone session |
| `number` | stable display number per Bot, from `feat-clone-sender-display-name-20261229` b1 | Blue |
| `GET /api/bots` item | `clones: [{cloneId, number?}]`, only **addressable** clones (`spawning`/`running`/`resuming`: SC4 route clone or wait), absent when none. A clone that would route to main (also `folding_prepare`) has no tab. One SC6 publish and cache with `work-graph/clone-ui-design` 83907e77f / `feat-clone-ui-badges-and-graph-20261229`, whose counts also include `folding_prepare`, so the payload carries the two apart (`{counts, addressable}`); `sessionName` never leaves the Body. Published at child start and `resume` with nothing marked accepted, single flight. A change emits `/api/events` topics `['bots']` (not `queue`, which reloads an open chat in the Apple app). `seat-clones` `forget(botId)` drops unrecorded answers, as `removeBot` does | Blue (publish, cache), members (field), integration (event) |
| history page | `seat` (above) | conversation |
| direct post | body gains optional `clone_id` -> `enqueueUserTurn({cloneId})`; only the Owner route | conversation |
| room post | `mode:'member'`, `targetBotId` may be `<botId>#<cloneId>`; membership is checked on `botId`; the response `id` is built from `botId` (room rows are `<botId>:<delivery_id>`). `default`/`all`/`auto` choose main seats as today | conversation |
| web gateway | no new route or topic | nothing to change (its owner to confirm) |

## Rows

- A clone turn row is the existing interim record (`bellteam.interim-word.v1`, `kind:'answer'` for the answer) with `from_seat:{kind:'clone', clone_id, number?}`, `from_identity` (the Bot's identity at write time, for the label), `group_id` = `turnId`, and `at` = the caller's `at` (a retried record keeps its place). No new record schema. The validator accepts `number` before any writer emits it.
- `display()` sets on drawn clone `interimItem` / `messageItem` rows (so the 1-on-1 page and `RoomFanIn` -> `withSender` both keep it) `sender:{id:<botId>, name:'<BotName>（分身<N>）'}`. `id` stays the Bot so avatars resolve. Without `number` (older rows): `<BotName>（分身）`.
- `sender.name` and `peerName` keep the Japanese `（分身N）` form: older apps draw them as they are, and the text a Bot reads is built from them. Current apps do not draw that form; they build the name themselves ([Apps](#apps-apple--windows--linux--android-each-app-owner), "Speaker name").
- Two saved copies of a name carry no seat today, so they gain one optional field, `clone: {number?}`: `reply_to.sender` and `origin.from` (a forward keeps the first author's `from`, `clone` included). Conversation sets it when the reply or forward is saved, from every source row whose `from_seat.kind` is `clone` (`from_seat` always belongs to the named sender: incoming clone row, clone turn row, sent and received peer rows), in the 1-on-1 and room sources alike. `name` stays as it is today. The validator accepts `clone` before any writer emits it, as with `number`.
- Release order for `clone`, as in [reply.md "Compatibility"](reply.md#compatibility): the parent checks every child append with `validateDirectLogRecord`, and an older one refuses the field (`DIRECT_LOG_RECORD_INVALID`, the reply or forward is not sent). The Body with the new validator is live in the same train as, or before, the CONVERSATION module; roll the module back first. Saved rows stay readable after a rollback.
- An Owner row to a clone keeps `to_seat`. `number` is stamped onto `to_seat` once, at receipt write time (`DurableMessageReceipts.receive`, from the Body's active-clone cache; absent if unknown), so "→ 分身N" survives fold and restart with no read-time call.
- One final bubble per turn: `onCloneWords` carries only text before the answer. `seat-clones` calls `recordCloneTurn` one at a time per clone, in order; it drops words that arrive after the turn's answer, and skips the answer when it is identical to the turn's last words (those are then the final bubble).
- Rooms get the rows through `RoomFanIn` like any row of the member. No room schema change.
- No push notification and no turn report for clone turn rows.

## Apps (Apple / Windows / Linux / Android, each app owner)

Scope: the center chat pane only. The right pane (Workspace / Bot pane) stays exactly as it is.

1. 1-on-1 chat: while the Bot has `clones`, or a loaded row has a clone seat **on this Bot's own side** (a received `peer` row from another Bot's clone does not count), every Bot row is drawn with the room's speaker header (`<BotName>` for main, `sender` for a clone row).
2. Tab bar above the log, shown while `clones` is non-empty:

| Tab | Log (history query) | Send target |
| --- | --- | --- |
| All (default) | no `seat` | **main**. There is no implicit broadcast and no guessing from the last speaker; a clone is addressed only by choosing its tab. The composer shows "送信先: 本体" |
| 本体 | `seat=main` | main |
| 分身N | `seat=<cloneId>` | that clone (`clone_id`) |

3. A selected clone that disappears from `clones` returns the tab to All before the next send. A folded clone has no tab; its rows stay in All.
4. Rooms: the existing target picker lists, under each member, its active clones as `<BotName>（分身N）`; no tabs and no filter in rooms.

5. **Speaker name.** Wherever a clone is named, the app builds "member name + its own translated clone label with the number" from the fields below. The member name is the one in the app's member list for that id. If the member is not in the list, a room message or interim row uses its plain `bot.name` with the app's label; every other place draws the server's name as it is (known limit: it stays Japanese). Without a `number`, use the unnumbered label.

| Place | Row is a clone's when | Member id | Number | Server change |
| --- | --- | --- | --- | --- |
| message row (1-on-1, room) | `from_seat.kind === 'clone'`, `direction: 'incoming'` | `sender.id` | `from_seat.number` | none |
| interim row (1-on-1, room) | same | `sender.id` | `from_seat.number` | none |
| peer row from another Bot's clone | `from_seat.kind === 'clone'`, `direction: 'received'` | `peer` | `from_seat.number` | none |
| reply quote | `reply_to.sender.clone` present | `reply_to.sender.id` | `reply_to.sender.clone.number` | add `clone` |
| forward header | `origin.from.clone` present | `origin.from.id` | `origin.from.clone.number` | add `clone` |
| notification the app builds from the room list's newest row (`recent`; rooms only: `GET /api/bots` drops `sender` and `from_seat`, and the 1-on-1 title is the plain member name) | the message row rule, on `recent` | `recent.sender.id` | `recent.from_seat.number` | none (the app reads `from_seat` there too) |

A reply composer and a forward sheet preview that show a clone row use the same built name. Push notifications need nothing: the server titles them with the plain member name. A reply or forward saved before `clone` existed keeps its Japanese name; apps do not parse names.

Old apps: ignore the new fields, show the server's names as before.

## Log filter (`seat`)

`GET /api/bots/:id/messages` gains optional `seat`: `main` or a 12-hex `cloneId`. The filter runs on the server so paging (`limit`/`before`, `has_more`) counts only matching rows. Without `seat` the page is as today. An unknown `cloneId` gives an empty page; a malformed value is 400. An old app never sends `seat`.

Clone matching is per viewed Bot and directional, because one peer row is listed for both Bots. The index keeps `fromClone` and `toClone` separately on the Ref. Seen from `botId`, a row belongs to its clone `C` iff

- an interim row with `bot === botId` and `fromClone === C`, or
- `from === botId` and `fromClone === C`, or
- `target === botId` and `toClone === C`.

Everything else in `botId`'s list belongs to its main (Owner, peers including another Bot's clone, fork and main words, cards). That changes the direct-log checkpoint shape: its schema becomes `bellteam.direct-index.v2`, and an old file is ignored (one full read after deploy, as designed in [history-store.md](history-store.md#checkpoint-f31-jiz-phase-2)).

Edge changes for `seat`:

- `src/http-messages.mjs`: validate `seat` (400 unless `main` or `^[a-f0-9]{12}$`), pass `query.seat` to `history.page`, and for a `cloneId` omit main's `machineStream.page` and the `extras` cards (their bubbles and `has_more` must not leak into a clone tab).
- `src/conversation/requests.mjs` `history.page`: accept `query.seat` (nullable, `main` or a clone id), and `cards: []` when it is a clone id (`kind: 'bots'` otherwise still needs 2 or 3).

## Room address `<botId>#<cloneId>`

| Place | Change |
| --- | --- |
| `src/conversation/requests.mjs` `room.post` / `room.route` | `targetBotId`, and `targets` when `mode === 'member'`, accept an address (today's `id` rejects `#`) |
| `src/conversation/results.mjs` | `recipients`, `deliveries[].target`, `failed[].target` widen to an address |
| `src/room-messenger.mjs` `route` | membership is checked on `splitCloneAddress(t).botId`; `recipients` keep the address (`owner-room-post.mjs` passes each to `enqueueUserTurn`, which reads the clone id from it) |
| `src/room-messenger.mjs` `postResult` | `id` is built from `splitCloneAddress(first.target).botId` |

## State (Owner message to a picked clone)

| State | Event | Next |
| --- | --- | --- |
| tab = 分身N | clone leaves `clones` | tab = All (send target main) |
| tab = All / 本体 / 分身N | Owner selects a tab | log reloads with its `seat`; send target follows |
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
| `recordCloneTurn`, row label, `clone` on reply quote and forward origin, `clone_id` / room address, `seat` filter | N102 |
| number, record call with retry, words forwarding, addressable clone list | Blue |
| clone words | Kiro |
| `/api/bots` field | members owner |
| wiring of the ports | Molly |
| center pane (header, tabs), room picker | Rapi, Anis, Neon |

Ship order: validator and port (Body) first, then `seat-clones`, then apps.
