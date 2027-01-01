# Machine seat stream relay (a471-askuser-kiro, contract a471-stream-contract)

Owner: Kiro (execution relay only). Contract and storage: [conversation machine-stream.md](../conversation/machine-stream.md) (N102, PR #2015); Aiterm side: aiterm-mcp `docs/architecture/claude-machine-stream.md` (Elegg, `stream_read` / `stream_send`, 0.70.84). Owner ruling 13: the machine seat's stream-json is passed through as data; execution routes it and interprets nothing.

図: `execution_machine_stream_relay`。

## Function contract

| Function | Input and output | Responsibility |
| --- | --- | --- |
| `MachineStreamReaders.start(bot, session, identity)` | Idempotent per session; identity carries `harness` and `launchId` when available | Starts the main seat reader after the launch receipt confirms machine mode in `structuredContent.harness`. The published ACP `agent_launch` receipt can leave launch identity unbound. In that case use the supplier's returned segment harness and launch from `stream_read`; do not infer a binding from later liveness. On engine resume and on every seat-view read, `resume` binds a live listed row by its `harness` and `launch_id` (see "Readers after a body restart"). Forks do not have readers. Reads `port.cursor(botId)` first (after a restart) and continues from it when its session matches, else from the start of the launch |
| reader loop | `stream_read {session_id, cursor?, max_lines:1000, wait_ms:30000 or 0}` | Waits 30 s only after an answer of the current launch. The first read, the read after a resync or a stale cursor, and every read after an answer of a previous launch use `wait_ms:0`, so a finished launch is drained without waiting. Sends an envelope when it has lines, the returned launch changes, the opted-in current launch changes, or the `state` changes (a state-only envelope has `lines: []`; conversation closes cards from `state.pending`). `stored` -> cursor = `cursor_after`. `resync` -> cursor = the returned one. Aiterm `STREAM_CURSOR_STALE` (the launch's files are gone, seat closed) -> cursor null (start of the current launch). A previous launch stays readable after a wake or restart: its lines come with `launch_id` = the old one and `current_launch_id` = the new one; once `at_end` the next read starts at the current launch. `state: exited` of the current launch after the final envelope -> the reader ends. `STREAM_UNSUPPORTED` (a seat started by a screen-based machine host, aiterm-mcp 0.70.82/0.70.83) -> the reader ends; the seat's next launch starts one |
| engine lifetime | `stopAll()` on quiesce and retire; `start` replaces a stopped reader | A swapped-out engine gives up every reader (its native calls are refused from then on, so a kept reader would only log forever, and a reader still polling must not hand its last lines over). The successor's `initialize` (or the same engine's `resume`) runs `resumeMachineStreams`, and each later seat-view read offers its rows again ("Readers after a body restart"); one reader per machine seat starts from `port.cursor`. A seat that is down (container restart) has no row, and a dormant row (`dormantSeats`: hibernated, vanished, resume states) gets no reader (a478b); its reader starts at its next wake or resume launch, or when a row lists it running again (an in-place resume by `pty_send`) |
| failures | any other error of `stream_read` or `ingest` | Never gives up while the seat lives: wait 2 s, doubling to 30 s, read again from the same cursor. No tight loop. The reader leaves by the seat's exit, `stop(session)` at a seat close or an idle hibernation (`closeIdle`, a478), or when the launch record no longer names this session |
| `AitermTransport.streamSend(bot, { lines, expected_launch_id? })` | 1..20 JSON objects; optional exact launch from the card | With the binding, the resident MCP must advertise the 0.70.125 input; the relay verifies the receiving terminal on its actual write connection. Only the supplied launch and native request can accept the unchanged lines. A typed launch mismatch is a no-effect refusal. The receipt must confirm all input lines in order, with matching types and native response IDs. A lost or inconsistent receipt requires observation and does not trigger another write. Existing callers without the binding keep their original request. Owner-only (conversation route). |
| `EXECUTION_SEAT_STREAM_FENCED_SEND` | Engine capability, independent of history identity | The parent checks the currently active engine before offering a bound answer callback. |
| `transport.streamSendBound(bot, {lines, expected_launch_id})` | The card's exact launch ID is required | The distinct dispatch runs the checked native send. An older engine rejects this method before a write even if rollback occurs after the capability check. A bound answer uses this dispatch only. |
| engine native allowlist | the dispatcher's `nativeMethods` | Includes `stream_read`, `stream_send`, `image_read` and `ensure_forward` (exported as `EXECUTION_NATIVE_METHODS`, also `ensure_forward`, `claude_approval` and `agent_approval`; a test checks the Aiterm tools the route and the seat readers call). A method outside it answers `EXECUTION_REQUEST_INVALID` before Aiterm is called: the reader's first read was refused that way on the live Z135 (a471-card-missing) and nothing was ever stored, so no card and no chat rows. The allowlist must grow with every Aiterm tool the engine calls |
| `EXECUTION_SEAT_STREAM` | engine flag | The parent passes `ports.seatStream {cursor, ingest}` only to an engine that exports `EXECUTION_SEAT_STREAM`; an engine with no port has no reader, so a question stays held as today and nothing breaks |

An engine exporting `EXECUTION_SEAT_STREAM_HARNESS_IDENTITY` accepts `ports.seatStream.harnessIdentity: true` when the parent and conversation receiver support the additive contract. The opted-in envelope includes the returned segment's `claude-machine`, `codex-machine`, `antigravity-machine`, `cursor-machine`, or `grok-machine`. Unknown identity is `null`. `current_launch_id` separately names the current launch. Conversation can retain historical rows and activate a native request only when both launch IDs match. For a confirmed current Codex or ACP launch with a pending native request, an unchanged long-poll result also emits a state-only envelope for unknown-answer reconciliation. The legacy Claude reader keeps deduplication and omits the identity fields. Launch-bound answers reuse the provider contract in [Aiterm machine compatibility](aiterm-machine-compatibility.md).

## Readers after a body restart (bug-remote-seat-machine-events-stop-after-restart-20261229)

A seat launched on `remote` has no row in the body's own `pty_list`: it is listed only by its terminal's `pty_list({remote})`. The body also starts before the terminals connect (2026-12-29: execution up 06:03:13, terminal connections 06:03:40). So one read at engine start cannot cover it. The seat-view read ([remote-route.md](remote-route.md) "What stage 3 reads") already lists every terminal on every `SeatTurns` tick; its rows are the trigger. A terminal that becomes reachable is picked up by its first answered list. No new timer, event, or Aiterm call.

図: `execution_machine_stream_resume`。

The rows are offered as listed, with or without a `turn` field (only `session_id`, `harness`, `launch_id`, `current_command` are read), before the seat view's "no data" return, and a failed offer never breaks the view. Only the Bot's current main session is offered: conversation keeps one cursor per Bot, so a second reader (the old seat of an account move) would make both resync and store lines twice.

| Function | Contract |
| --- | --- |
| `start(bot, session, identity)` | Unchanged input and behaviour; a launch or wake also clears the session's self-end mark |
| `beginRead()` | An order number taken before each list read |
| `resume(bot, session, identity, readAt)` | Offered by a listed row, so it may repeat every tick. Does nothing when the engine's readers are closed, a reader of the session runs, the read began before the last `stop(session)`, or this launch ended by itself. Otherwise `start` |
| `stop(session)` | Stops the reader and orders the stop after every read already begun (a row read before the close must not bring the reader back). A later non-dormant row is newer truth and starts the reader again, on the next tick |
| reader ends by itself | `exited`: marks `read.launch_id`, the launch that actually ended. `STREAM_UNSUPPORTED`: marks the launch bound when that read was issued. A reader that was stopped or replaced marks nothing. `gone` and "the launch record no longer names the session" mark nothing: the row filter covers them, and a live row that disagrees is newer |
| `stopAll()` / `open()` | `stopAll` (quiesce, retire) also closes `resume`: an outgoing engine's late seat read starts nothing. `open` (engine start or resume) accepts again and clears the marks |

The states of one session's reader run from [machine-stream-reader.machine.json](../../../../src/machine-stream-reader.machine.json). A terminal that does not answer lists no row, so nothing changes and the next tick offers it again.

The marks are a guard. They protect against reading a closed or hibernated seat again from a stale row (a478b) and against restarting a reader that cannot read every tick over ssh. Self-exit: the stop mark by the next tick's read; the self-end mark by the session's next launch (a row or `start`), engine resume, or body restart. Nothing is refused.

Verification of the changed contact: `test/machine-stream-reader.test.mjs` (marks and races) and `test/aiterm-transport.test.mjs` (the filter and the rows). A live body restart with a remote seat running must show `machine_event` rows again without a relaunch.

## Display source: the stream only (a471-chat-from-stream)

Owner 2026-11-20 21:1x JST: the chat is drawn from the machine data by conversation, not through Aiterm's tools. Contract: [conversation machine-stream.md](../conversation/machine-stream.md) "Display source for a machine seat" (N102). Execution keeps the mechanics and stops being a display source for a seat whose stream it reads.

図: `execution_machine_stream_display`。

| Function | Rule |
| --- | --- |
| `MachineStreamReaders.displays(session)` | true only when the conversation port says `displayFromStream: true` AND a reader of this session runs. A fork, a seat the old way, a seat whose reader ended (`STREAM_UNSUPPORTED`, exited) is false: its words go on as before. The stream file is durable, so a reader in backoff loses nothing |
| `followInterim` | every seat: words come from `stream_read {session_id, max_lines:1}` with the same `_meta`, which observes no seat. An answer without the words key, `STREAM_UNSUPPORTED` or `REMOTE_AITERM_TOO_OLD` makes that follower read `pty_observe` in the same read and stay on it; any other error ends the follower. When `displays(session)`: only words of kind `error` go to `delivery.words` (the limit recording of a self-started turn depends on them); `interim` and `answer` are read but not relayed |
| `submit` answer step | when `displays(session)` the display answer (`onAnswer` of a turn nobody asked an answer of) is not read or relayed. The `transcript` answer returned to an asking Bot, fork or room is mechanics and stays |
| `user.complete` | gains `stream: true` (same condition) so conversation does not draw its saved copy of the answer |
| turn option `onStreamReply` | the Owner's direct turn (durable receipts -> `transport.turn`, no `conversationDelivery`) has no `user.complete`. `submit` calls `onStreamReply()` once, before the completion value is handed back, when `displays(session)` (same condition). The conversation-delivery route keeps `user.complete {stream: true}` and does not call it. Listed in the dispatcher's callback keys so it gets the alive/track wrapper |
| `execution.shown.read` | gains `stream: true` for the watch of a machine seat's self-started turn; conversation's SelfTurns then skips the answer and consumes |
| unchanged | `delivery.status`, `turn.end`, steer receipts, `stream_send` relay, forks |

Version skew: the flag is a key of the `seatStream` port, which an older engine rejects as an unknown key. The parent therefore passes `displayFromStream` only to an engine that exports `EXECUTION_SEAT_STREAM_DISPLAY` (loader `supportsSeatStreamDisplay`), and only from a body whose conversation understands `stream: true`. Old engine with a new body, or new engine with an old body: no flag, the words path is as it was (the chat shows both, as before). No timer, no refusal: the rule is decided turn by turn from the reader that runs.

## A stored line with nothing to draw

Code owner: conversation (N102), `MachineStream.ingestOne` in `src/machine-stream.mjs`. Nothing in the reader, the stored file or the cursor changes.

**Before** (a1988444d): every envelope that stored a record sent `{topics:["timeline"], botIds:[botId]}`, also when no drawn row changed (a normal hook, system or result line; ACP chunks before a boundary; a cursor-only record), because `changed` also holds the omitted entries, and the apps re-read the member list and the open chat.

**Rule:** `ingestOne` notifies only when at least one is true:

1. an entry of `changed` is in the index the apps read (`rows`, or `quiet` while thinking is hidden);
2. a `local` record was written, or a card's status changed (`control_cancel_request`; a line for an already closed card does not count): a card older than the memory window changes status without an entry in `changed`;
3. the envelope stores a record and its `launch_id` differs from the stored cursor's (first envelope of a launch): the member list is read again as the seat comes up.

`answer`, `expire`, `forget`, the thinking switch and the room fan-in notify as today.

**Seen by apps and other modules:** fewer SSE events. No field, route or contract changes; chat rows, cards and the list preview are the same. The working mark and the other seat facts keep their own `queue` / `bots` notices (iOS/Mac `AppStore.applyTargetedEvent` and the .NET `Workspace` re-read the member list on `queue`). The SSE line is in conversation [machine-stream.md](../conversation/machine-stream.md).

**The configuration notice** (agreed with the apps' owner, Princess, d2a): `configurationApplication` settles after the save has answered, and without its own notice the open member editor (iOS/Mac, Windows, Linux) would lean on a silent line to leave "pending". `BotAdministration` (`src/bot-administration.mjs`, Kilo's part) sends one `{topics:["bots"], botIds:[botId]}` notice through `transport.activity.emitChange` when the application becomes `accepted` or `failed`, or is removed (deferred apply, designed launch wait), after the fast mode restore, and when `reconcile` clears the fence. No app change. Not checked by Princess: the Web client and the seat account slot (rule 3 covers a new launch).

**How late:** what is drawn, not later than today. A member-list value computed at read time that has no notice of its own is no longer re-read by a silent line; it appears at the next notice of any kind, or the app's next own read.

**Figure before** (production, 2027-01-02 00:25 JST, local Bell): 7.8 reads/s; messages 3.1/s at 47 ms, bots 2.0/s at 52 ms, rooms 1.3/s at 80 ms. The share caused by silent lines is not measured.

**Checked by:** in `test/machine-stream.test.mjs`, a hook-only and a normal-result-only envelope of a known launch notify nothing; a card, a card closed by a line and a new launch notify. In `test/bot-administration.test.mjs`, accepted, deferred and failed applies each send that one `bots` notice.

## Data flow and ownership

| Datum | Owner | Lifetime |
| --- | --- | --- |
| stream lines, cursor | Aiterm (the launch's stream file) | the launch |
| stored events and the stored cursor | conversation | the Bot's log |
| reader state (cursor in memory, last sent `state`, `idleSince`/`seenAt` read by `idleFor`) and the stop/self-end marks | execution memory only | the reader; a body restart reads `port.cursor` again |

## Protects, and how it leaves

Protects the chat log from gaps and duplicates: only conversation's answer `stored` moves the cursor. Self-exit: the seat exits (`state: exited`), the seat is closed (`stop`), or the launch record names another session. No timer decides anything; the backoff only spaces retries of one unreachable read. A listed row offered by `resume` is the other way in. A fork has no reader (nobody can answer its question; Aiterm denies it at once).
