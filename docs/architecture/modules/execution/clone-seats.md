# Clone seats (SC2 `clone-seats`, SC2 delivery)

Owner: Kiro (execution). Cross-module contract: [seat-clones](../seat-clones/README.md) §3 and §7, audited; this page is execution's side only. Consumers: `seat-clones` (Blue), `conversation` (N102). Neighbors used: runtime clone launch ([s2](../seat-clones/README.md) §9), gemini-web clone mode (SC2b, Freesia), Aiterm `agent_launch` / `pty_send` / `pty_close` / `pty_observe`.

## Function and data flow

```mermaid
flowchart LR
  SC[seat-clones] -->|"runClone / sendClone / stopClone / cloneStatus / mainState"| T[AitermTransport facade]
  CV[conversation] -->|"notify(bot, envelope, {clone, ...})"| T
  Stop[Bot stop / global stop: interruptMany; Bot removal: stop allSessions] --> T
  Hold[Body or browser update stop] --> T
  Idle[existing idle sweep: closeIdle] --> T
  T -->|clone calls only| CS["CloneSeats (src/clone-seats.mjs)"]
  CS <--> R[(clone registry: persisted file + activity.clones)]
  CS -->|memory gate, sweep only| LG[LaunchGate]
  CS -->|home or usable fallback step| AC[accounts / fallback, read only]
  CS -->|"agent_launch(cwd=cloneDir, cloneEnv), pty_send, pty_close, pty_observe"| A[Aiterm]
  CS -->|gemini-web Bot| GW[gemini-web clone mode]
  CS -->|"onCloneTurn; onCloneWords"| SC
  CS -->|cloneLoad| L[lattice claude.load]
```

Separation: a clone is never in `sessions`, `jobs`, `active`, `watches`, the runtime launch record of a main seat, or the main stop maps, so main `isIdle`, `runningState`, queue items, idle close, restart and account moves do not see it. `AitermTransport` only forwards; `CloneSeats` owns the registry, the per-clone input lane and the turn following.

## Ports

| Call | Contract |
| --- | --- |
| `runClone({bot, cloneId, sessionName, project, cwd, resume, origin, envOverrides, addendumPrompt, initialPrompt})` | `{accepted:true, sessionName}` once the seat is launched and `initialPrompt` is sent. `cwd` must be `<bot.project>/work/.clones/<cloneId>` and `sessionName` must end in `-clone-<cloneId>` within 64 characters (`seat-clones` shortens long Bot ids; else `CLONE_LAUNCH_FAILED`, permanent). `addendumPrompt` is `append_system_prompt`. Execution builds the three `THROUGHLINE_*` values itself; `envOverrides` is not forwarded. `prepareStartup` is never called. `resume:true` adds `require_existing_resume`; an answered, definitive resume refusal (the session cannot be resumed) is `CLONE_RESUME_UNAVAILABLE`. A sweep-origin wake of a hibernated clone passes the same memory gate. A resume that meets a live seat of this name sends nothing and is accepted |
| Launch arguments | The harness, machine mode, model, effort, account login and seat MCP config of a first wake of this Bot, with the clone's name and folder; approval modes are applied before the first input |
| `sendClone(sessionName, message, {origin})` | Wakes a hibernated clone from its record, then sends. `CLONE_GONE` when positively absent |
| `notify(bot, envelope, {clone:{cloneId, sessionName}, queue, images, files, durableReceipt, onStatus, conversationDelivery, membersLease, admissionCheck})` | Routed to `CloneSeats` before any main-seat logic. Delivery claim and lifetime as for `forkInquiry`. One input at a time per clone; a working clone takes it as a steer. Only `onStatus` is reported. Absent: `CLONE_GONE` (`not_started`). Held, `AI_STOPPED`, `CLONE_STATUS_UNKNOWN`, `BOT_UPDATE_HOLD`, `BOT_RATE_LIMIT_WAIT`: `not_started`, so the receipt stays queued (same for `sendClone`). A limit hit during a turn answers later input `BOT_RATE_LIMIT_WAIT` for one hour. Never a fresh launch |
| `cloneStatus({bot, cloneId, sessionName})` | `{state, turn}` from the row and one `pty_observe` of the name, also when there is no row (a lost registry never proves absence). Process alive: `live`. Resumable record (hibernated): `hibernated`. Missing, dead, `agent_failed` or vanished without a resumable record, or a row marked not resumable: `absent`. Stopping, resuming, unreadable, or a launch request that has not ended: `unknown` |
| `stopClone({bot, cloneId, sessionName}, {force})` | Cancels an in-flight launch, then `pty_close` of the name without hibernate, also with no row; "no such seat" counts as closed. `absent` (row removed) / `busy` (working and not `force`) / `unknown` (close not answered; record kept) |
| `onCloneTurn(listener)` | `{sessionName, cloneId, turnId, outcome, answer, at}` once per finished turn; `turnId` is the identity of the input that opened it, also when inputs were steered in |
| `onCloneWords(listener)` | `{sessionName, cloneId, turnId, seq, text, at}`: what the clone says before its answer ([clone-chat](../conversation/clone-chat.md)). The same `followInterim` read as a main turn, so `kind` `answer` and `error` words are left out. `seq` from 1 within a turn; the last read ends before `onCloneTurn` of that turn; at most once, not kept across restarts. Read only while a listener is registered. A gemini-web clone and a harness without interim words yield none |
| `cloneLoad()` | `[{sessionName, botId, harness, turn}]` from the registry, no I/O |
| `mainState(botId)` | `{running: runningState === 'working', lastTurnEndAt: lastTurnEndedAt}`; `'unknown'` when `runningState` is `'unknown'`. Not `isIdle`, which only says there is no BellTeam job |

A terminal-bound Bot answers `CLONE_UNSUPPORTED` (the clone folder is on the server). A harness or Aiterm that cannot launch in the clone folder answers the same.

The facade lists `runClone`, `sendClone`, `stopClone`, `cloneStatus`, `onCloneTurn` and `onCloneWords` as dispatch methods, `cloneLoad` and `mainState` as projections. `transport.runClone` and `transport.sendClone` join `INPUT_METHODS` (update hold); stop and status stay open.

Registry writes are synchronous on the rows shared through the activity object, since two engines can write during an exchange.

Known limit: an interactive question a clone opens has no screen (`ask_owner` is its route); such a turn stays `working` until a Bot stop.

Bot removal (`stop(bot, {allSessions:true})`): `CloneSeats` closes this Bot's rows from its own registry (Aiterm and gemini-web) before `bots.remove`, for a gemini-web main too; any unanswered close rejects the stop. An ordinary stop, restart or reconfigure of main leaves clones alone. In `interruptMany` clone closes run and are reported even if the main's stop rejects.

### gemini-web Bot (SC2b, Freesia's port)

No Aiterm session and no new port key ([gemini-web](../gemini-web/README.md), clone mode). `CloneSeats` keeps its own row and derives status and turn reports:

| Clone call | Port call |
| --- | --- |
| `runClone` | `port.run({mode:'clone', botId, sessionName, cwd, text, images, files, addendumPrompt, signal, emit, model, reasoningEffort})`, `text` = `initialPrompt`; accepted at `emit({kind:'sent'})`. No resume flag: the port reads its record under `cwd` |
| later input | the same call without `addendumPrompt`; `GEMINI_WEB_CLONE_BUSY` (409, `not_started`) keeps the receipt queued. No steer |
| `notify` images and files | `images` = `{data, mime}` for an image with bytes (in memory: the port's uid cannot read execution's 0600 copy), the path string for a path-only image. A non-image file goes in `files` = `{name, mime, size, data}` as for the main seat ([gemini-web-seat](gemini-web-seat.md)) and is listed in `text` without a path; no temporary copy is written |
| gates before any run | those of `forkInquiry`: `assertBrowserInput`, login (without touching the main's wait display), account limits (a hit is recorded). On `runClone`, login or browser refusals are `CLONE_LAUNCH_HELD_SEAT`; a limit is `BOT_RATE_LIMIT_WAIT` |
| Body or browser update stop | abort clone runs through `signal` and wait for cleanup, as for forks. `port.stop` is only for `stopClone` and Owner stops, because it deletes the chat record |
| routing | by the clone row's harness, not the Bot's current one |
| `cloneStatus` | row and no run in flight: `hibernated`; run in flight: `live`, `working`; no row: `absent` |
| no record | `GEMINI_WEB_CLONE_GONE` -> `CLONE_GONE`, row marked not resumable (`absent`). `GEMINI_WEB_CLONE_RECORD_UNREADABLE` (503, `not_started`) passes through and stays queued |
| turn end | the run settling: `answer` = `text`, `outcome` from resolve or reject code, `turnId` is execution's |
| `stopClone` / Bot or global stop | `port.stop({sessionName, botId, cwd})` (one object; a plain string stays the main seat's `stop(botId)`): stops, waits, deletes the port's record, idempotent -> `absent`; a rejection (stop timeout, delete failure) is `unknown` and is called again. An abort through `signal` keeps the record |
## Registry and restart

One row per clone: `{botId, cloneId, sessionName, project, cwd, harness, model, reasoningEffort, slot, launched, phase:'launching'|'open', resumable, receipt}`. Written before `agent_launch`, removed only on a confirmed stop or a first launch that was refused without creating a seat. `launching` is the first launch only; a wake of an existing row is an in-memory `waking` and never deletes the row. The file survives a Body restart; `activity.clones` shares it with a successor engine, and a followed turn is a tracked operation, so the old engine retires after it. After a restart no old turn is re-followed: `turn` comes from the next observation and that turn raises no `onCloneTurn`.

## State (per clone)

| State | Event | Next / effect |
| --- | --- | --- |
| none | `runClone`, sweep origin and memory tight | none; `CLONE_LAUNCH_HELD_MEMORY` |
| none | `runClone`, AI stopped | none; `AI_STOPPED` |
| none | `runClone`, no usable account step | none; `BOT_RATE_LIMIT_WAIT` with `resetAt` |
| none | `runClone` | launching (row written, launch counted in LaunchGate) |
| launching | launch or first send refused, no seat | none; count taken back; `not_started` |
| launching | seat created, first send refused | close it; closed -> none, `not_started`; unanswered -> open, `unknown` |
| launching | no answer, launch request not ended | stays; `cloneStatus` `unknown`; error `effect: unknown` |
| launching | the launch request has ended (launcher exited, or Body restart) | seat observed alive -> open; observed missing -> row removed, `absent` |
| launching | input accepted | open, working; followed in the background |
| launching | `stopClone` / Bot or global stop | launch cancelled, seat closed -> none |
| open, working | the clone says something | open, working; `onCloneWords` |
| open, working | turn ends | open, idle; last words, then `onCloneTurn` |
| open, working | input | steered into the turn. Its temporary images and files are not removed with the delivery: they stay until the clone's next new turn, hibernation or removal (as for the main seat's untracked steer, [delivery-details](../../delivery-details.md)) |
| open, idle | input | working |
| open, idle | idle sweep, quiet by the main seats' full rule (`quietSession`: idle time, no background process, child delivery or task, no pending decision) | `pty_close {hibernate:true}` -> hibernated. Refused -> stays open and idle; no plain close, since a clone has nothing to restore context from |
| hibernated | input / `sendClone` / `runClone(resume:true)` | waking: resume with the row's harness and model -> working |
| waking | hold (memory, account limit, AI stopped, update) | hibernated; `not_started` |
| waking | no answer | stays; `unknown` |
| waking | a resume call | `harness`, `model`, `reasoning_effort`, `fast`, `auto_approve` are the row's `launched` values, not the Bot's current settings, with no machine-to-plain fallback (Aiterm compares them). `AGENT_RESUME_UNAVAILABLE` covers both a lost conversation and differing arguments: definitive only for a row with `launched`. `env_vars` names are still set by the seat launcher from the current Bot environment |
| waking | answered, definitive resume refusal | row marked not resumable: `cloneStatus` `absent`, input `CLONE_GONE`, `runClone(resume:true)` `CLONE_RESUME_UNAVAILABLE`; `runClone(resume:false)` launches fresh |
| waking | `stopClone` / Bot or global stop | closed -> none |
| open or hibernated | `stopClone(force)` / Bot or global stop, close answered | none |
| any | close not answered | stays; `unknown`; a Bot or global stop lists the Bot in `unconfirmedBotIds` |
| open | Aiterm reports the seat missing | row kept, `absent`; `runClone(resume:false)` relaunches the same name |

## Guards

| Guard | Protects | Self-exit |
| --- | --- | --- |
| LaunchGate hold on sweep launches | host out-of-memory (data loss) | `seat-clones` offers the task again next sweep |
| Folder check (from `bot.project`) and name suffix check in `runClone` | wrong target connection (a clone writing in the main folder) | a correct call passes |
