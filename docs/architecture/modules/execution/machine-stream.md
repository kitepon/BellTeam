# Machine seat stream relay (a471-askuser-kiro, contract a471-stream-contract)

Owner: Kiro (execution relay only). Contract and storage: [conversation machine-stream.md](../conversation/machine-stream.md) (N102, PR #2015); Aiterm side: aiterm-mcp `docs/architecture/claude-machine-stream.md` (Elegg, `stream_read` / `stream_send`, 0.70.84). Owner ruling 13: the machine seat's stream-json is passed through as data; execution routes it and interprets nothing.

```mermaid
flowchart LR
  Seat["Claude stream-json or Codex JSON-RPC (machine seat)"] --> Read["Aiterm stream_read (long poll)"]
  Read --> Reader["MachineStreamReaders: ONE reader per machine seat"]
  Reader -->|"envelope {botId, session, launch_id, cursor_from, cursor_after, lines, state, harness?, current_launch_id?}"| Port["port seatStream.ingest (conversation)"]
  Port -->|"stored: cursor_after / resync: cursor"| Reader
  Start["seat start: wakeNow confirmed machine, or engine start with machine launch records"] --> Cur["port seatStream.cursor(botId)"] --> Reader
  Owner["Owner answer / approval (conversation)"] -->|"bound callback"| Bound["transport.streamSendBound"] --> AitermSend["Aiterm stream_send"] --> Seat
  Owner -->|"legacy callback"| Send["transport.streamSend"] --> AitermSend
```

## Function contract

| Function | Input and output | Responsibility |
| --- | --- | --- |
| `MachineStreamReaders.start(bot, session, identity)` | Idempotent per session; identity carries `harness` and `launchId` when available | Starts the main seat reader after the launch receipt confirms machine mode in `structuredContent.harness`. The published ACP `agent_launch` receipt can leave launch identity unbound. In that case use the supplier's returned segment harness and launch from `stream_read`; do not infer a binding from later liveness. On engine resume and on every seat-view read, `resume` binds a live listed row by its `harness` and `launch_id` (see "Readers after a body restart"). Forks do not have readers. Reads `port.cursor(botId)` first (after a restart) and continues from it when its session matches, else from the start of the launch |
| reader loop | `stream_read {session_id, cursor?, max_lines:1000, wait_ms:30000}` | Sends an envelope when it has lines, the returned launch changes, the opted-in current launch changes, or the `state` changes (a state-only envelope has `lines: []`; conversation closes cards from `state.pending`). `stored` -> cursor = `cursor_after`. `resync` -> cursor = the returned one. Aiterm `STREAM_CURSOR_STALE` (the launch's files are gone, seat closed) -> cursor null (start of the current launch). A previous launch stays readable after a wake or restart: its lines come with `launch_id` = the old one and `current_launch_id` = the new one; once `at_end` the next read starts at the current launch. `state: exited` of the current launch after the final envelope -> the reader ends. `STREAM_UNSUPPORTED` (a seat started by a screen-based machine host, aiterm-mcp 0.70.82/0.70.83) -> the reader ends; the seat's next launch starts one |
| engine lifetime | `stopAll()` on quiesce and retire; `start` replaces a stopped reader | A swapped-out engine gives up every reader (its native calls are refused from then on, so a kept reader would only log forever, and a reader still polling must not hand its last lines over). The successor's `initialize` (or the same engine's `resume`) runs `resumeMachineStreams`, and each later seat-view read offers its rows again ("Readers after a body restart"); one reader per machine seat starts from `port.cursor`. A seat that is down (container restart) has no row, and a dormant row (`dormantSeats`: hibernated, vanished, resume states) gets no reader (a478b); its reader starts at its next wake or resume launch |
| failures | any other error of `stream_read` or `ingest` | Never gives up while the seat lives: wait 2 s, doubling to 30 s, read again from the same cursor. No tight loop. The reader leaves by the seat's exit, `stop(session)` at a seat close or an idle hibernation (`closeIdle`, a478), or when the launch record no longer names this session |
| `AitermTransport.streamSend(bot, { lines, expected_launch_id? })` | 1..20 JSON objects; optional exact launch from the card | With the binding, the resident MCP must advertise the 0.70.125 input; the relay verifies the receiving terminal on its actual write connection. Only the supplied launch and native request can accept the unchanged lines. A typed launch mismatch is a no-effect refusal. The receipt must confirm all input lines in order, with matching types and native response IDs. A lost or inconsistent receipt requires observation and does not trigger another write. Existing callers without the binding keep their original request. Owner-only (conversation route). |
| `EXECUTION_SEAT_STREAM_FENCED_SEND` | Engine capability, independent of history identity | The parent checks the currently active engine before offering a bound answer callback. |
| `transport.streamSendBound(bot, {lines, expected_launch_id})` | The card's exact launch ID is required | The distinct dispatch runs the checked native send. An older engine rejects this method before a write even if rollback occurs after the capability check. A bound answer uses this dispatch only. |
| engine native allowlist | the dispatcher's `nativeMethods` | Includes `stream_read`, `stream_send`, `image_read` and `ensure_forward` (exported as `EXECUTION_NATIVE_METHODS`, also `ensure_forward`, `claude_approval` and `agent_approval`; a test checks the Aiterm tools the route and the seat readers call). A method outside it answers `EXECUTION_REQUEST_INVALID` before Aiterm is called: the reader's first read was refused that way on the live Z135 (a471-card-missing) and nothing was ever stored, so no card and no chat rows. The allowlist must grow with every Aiterm tool the engine calls |
| `EXECUTION_SEAT_STREAM` | engine flag | The parent passes `ports.seatStream {cursor, ingest}` only to an engine that exports `EXECUTION_SEAT_STREAM`; an engine with no port has no reader, so a question stays held as today and nothing breaks |

An engine exporting `EXECUTION_SEAT_STREAM_HARNESS_IDENTITY` accepts `ports.seatStream.harnessIdentity: true` when the parent and conversation receiver support the additive contract. The opted-in envelope includes the returned segment's `claude-machine`, `codex-machine`, `antigravity-machine`, `cursor-machine`, or `grok-machine`. Unknown identity is `null`. `current_launch_id` separately names the current launch. Conversation can retain historical rows and activate a native request only when both launch IDs match. For a confirmed current Codex or ACP launch with a pending native request, an unchanged long-poll result also emits a state-only envelope for unknown-answer reconciliation. The legacy Claude reader keeps deduplication and omits the identity fields. Launch-bound answers reuse the provider contract in [Aiterm machine compatibility](aiterm-machine-compatibility.md).

## Readers after a body restart (bug-remote-seat-machine-events-stop-after-restart-20261229)

A seat launched on `remote` has no row in the body's own `pty_list`: it is listed only by its terminal's `pty_list({remote})`. The body also starts before the terminals connect (2026-12-29: execution up 06:03:13, terminal connections 06:03:40). So one read at engine start cannot cover it. The seat-view read ([remote-route.md](remote-route.md) "What stage 3 reads") already lists every terminal on every `SeatTurns` tick; its rows are the trigger. A terminal that becomes reachable is picked up by its first answered list. No new timer, event, or Aiterm call.

```mermaid
flowchart LR
  Start["engine start / resume: resumeMachineStreams()"] --> Open["readers.open()"] --> Local["local pty_list rows"]
  Tick["SeatTurns tick -> transport #seatTurns"] --> Rows["local pty_list rows + RemoteRoutes.views() rows (answered terminals only)"]
  Local --> Filter["one filter: launch record machine + botId resolves + row not dormant"]
  Rows --> Filter
  Filter --> Resume["MachineStreamReaders.resume(bot, session, {harness, launchId})"]
  Launch["launch / wake receipt"] --> Begin["MachineStreamReaders.start()"]
  Resume -->|"no running reader, not closed, no end mark for this launch"| Begin
  Begin --> Reader["reader: port.cursor(botId) -> stream_read"]
```

| Function | Contract |
| --- | --- |
| `start(bot, session, identity)` | Unchanged input and behaviour; a launch or wake also clears the session's end mark |
| `resume(bot, session, identity)` | Offered by a listed row, so it may repeat every tick. Does nothing when the engine's readers are closed, a reader of the session runs, or the end mark covers this launch. Otherwise `start` |
| `stop(session)` | Stops the reader and sets the end mark (the seat was closed or hibernated; a row read before the close must not bring the reader back) |
| reader ends by itself | `exited`, `STREAM_UNSUPPORTED`, `gone`, or the launch record no longer names the session: sets the end mark, so a listed row does not restart it every tick |
| `stopAll()` / `open()` | `stopAll` (quiesce, retire) also closes `resume`: an outgoing engine's late seat read starts nothing. `open` (engine start or resume) accepts again and clears the marks |

| State of one session | Event | Next |
| --- | --- | --- |
| no reader, no mark | launch / wake (`start`) | reading |
| no reader, no mark | listed live machine row (`resume`) | reading |
| no reader, no mark | terminal not answering (no row) | unchanged; the next tick offers it again |
| reading | listed row | reading (no-op) |
| reading | stream call fails (terminal asleep, route not ready) | reading, backoff (unchanged rule) |
| reading | `stop(session)` | marked |
| reading | ends by itself | marked |
| reading | `stopAll` | closed, no mark |
| marked | row of the same launch | marked |
| marked | row of another `launch_id`, or `start` | reading |
| marked for an unknown launch (no reader when stopped) | `start` | reading (rows alone do not clear it) |
| any | body restart | no reader, no mark (memory only); rows bring it back |

The end mark is a guard. It protects against reading a closed or hibernated seat again from a stale row (a478b) and against restarting a reader that cannot read every tick over ssh. It leaves at the session's next launch or wake, a row with another launch, engine resume, or body restart. Nothing is refused.

Limit: a remote row exists only when the terminal's Aiterm answers `include: ["turn"]` (>= 0.70.108). An older terminal gets its reader at the seat's next launch, as before. A row left unread for one tick (another reader holds the span) is offered again by the next.

Verification of the changed contact (k1): a remote row that appears only after engine start gets one reader that continues from the stored cursor; repeated rows add none; dormant, non-machine, stopped and self-ended sessions get none until a new launch. A live body restart with a remote seat running shows `machine_event` rows again without a relaunch.

## Display source: the stream only (a471-chat-from-stream)

Owner 2026-11-20 21:1x JST: the chat is drawn from the machine data by conversation, not through Aiterm's tools. Contract: [conversation machine-stream.md](../conversation/machine-stream.md) "Display source for a machine seat" (N102). Execution keeps the mechanics and stops being a display source for a seat whose stream it reads.

```mermaid
flowchart LR
  Seat["machine seat (claude -p)"] --> Read["stream_read"] --> Reader["MachineStreamReaders (reader running)"] --> Conv["conversation: machine_event rows (the display)"]
  Seat --> Words["pty_observe words / transcript"]
  Words --> Follow["followInterim"]
  Follow -->|"reader running: kind error only"| Conv2["delivery.words"]
  Follow -->|"no reader (fork, TUI seat, old conversation): all kinds"| Conv2
  Words --> Mech["turn end wait, answer relay to asking Bots / forks / rooms, limit recording (unchanged)"]
```

| Function | Rule |
| --- | --- |
| `MachineStreamReaders.displays(session)` | true only when the conversation port says `displayFromStream: true` AND a reader of this session runs. A fork, a seat the old way, a seat whose reader ended (`STREAM_UNSUPPORTED`, exited) is false: its words go on as before. The stream file is durable, so a reader in backoff loses nothing |
| `followInterim` | when `displays(session)`: only words of kind `error` go to `delivery.words` (the limit recording of a self-started turn depends on them); `interim` and `answer` are read but not relayed |
| `submit` answer step | when `displays(session)` the display answer (`onAnswer` of a turn nobody asked an answer of) is not read or relayed. The `transcript` answer returned to an asking Bot, fork or room is mechanics and stays |
| `user.complete` | gains `stream: true` (same condition) so conversation does not draw its saved copy of the answer |
| turn option `onStreamReply` | the Owner's direct turn (durable receipts -> `transport.turn`, no `conversationDelivery`) has no `user.complete`. `submit` calls `onStreamReply()` once, before the completion value is handed back, when `displays(session)` (same condition). The conversation-delivery route keeps `user.complete {stream: true}` and does not call it. Listed in the dispatcher's callback keys so it gets the alive/track wrapper |
| `execution.shown.read` | gains `stream: true` for the watch of a machine seat's self-started turn; conversation's SelfTurns then skips the answer and consumes |
| unchanged | `delivery.status`, `turn.end`, steer receipts, `stream_send` relay, forks |

Version skew: the flag is a key of the `seatStream` port, which an older engine rejects as an unknown key. The parent therefore passes `displayFromStream` only to an engine that exports `EXECUTION_SEAT_STREAM_DISPLAY` (loader `supportsSeatStreamDisplay`), and only from a body whose conversation understands `stream: true`. Old engine with a new body, or new engine with an old body: no flag, the words path is as it was (the chat shows both, as before). No timer, no refusal: the rule is decided turn by turn from the reader that runs.

## Data flow and ownership

| Datum | Owner | Lifetime |
| --- | --- | --- |
| stream lines, cursor | Aiterm (the launch's stream file) | the launch |
| stored events and the stored cursor | conversation | the Bot's log |
| reader state (cursor in memory, last sent `state`, `idleSince`/`seenAt` read by `idleFor`) and end marks | execution memory only | the reader; a body restart reads `port.cursor` again |

## Protects, and how it leaves

Protects the chat log from gaps and duplicates: only conversation's answer `stored` moves the cursor. Self-exit: the seat exits (`state: exited`), the seat is closed (`stop`), or the launch record names another session. No timer decides anything; the backoff only spaces retries of one unreachable read. A listed row offered by `resume` is the other way in. A fork has no reader (nobody can answer its question; Aiterm denies it at once).
