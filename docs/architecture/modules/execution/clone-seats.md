# Clone seats (SC2 `clone-seats`, SC2 delivery)

Owner: Kiro (execution). Cross-module contract: [seat-clones](../seat-clones/README.md) §3 and §7, audited; this page is execution's side only. Consumers: `seat-clones` (Blue), `conversation` (N102). Neighbors used: runtime clone launch ([s2](../seat-clones/README.md) §9), gemini-web clone mode (SC2b, Freesia), Aiterm `agent_launch` / `pty_send` / `pty_close` / `pty_observe`.

## Function and data flow

```mermaid
flowchart LR
  SC[seat-clones] -->|"runClone / sendClone / stopClone / cloneStatus / mainState"| T[AitermTransport facade]
  CV[conversation] -->|"notify(bot, envelope, {clone, ...})"| T
  Stop[Bot stop / global stop: interruptMany] --> T
  Idle[existing idle sweep: closeIdle] --> T
  T -->|clone calls only| CS["CloneSeats (src/clone-seats.mjs)"]
  CS <--> R[(clone registry: persisted file + activity.clones)]
  CS -->|memory gate, sweep only| LG[LaunchGate]
  CS -->|home or usable fallback step| AC[accounts / fallback, read only]
  CS -->|"agent_launch(cwd=cloneDir, cloneEnv), pty_send, pty_close, pty_observe"| A[Aiterm]
  CS -->|gemini-web Bot| GW[gemini-web clone mode]
  CS -->|onCloneTurn| SC
  CS -->|cloneLoad| L[lattice claude.load]
```

Separation: a clone is never in `sessions`, `jobs`, `active`, `watches`, the runtime launch record of a main seat, or the main stop maps, so main `isIdle`, `runningState`, queue items, idle close, restart and account moves do not see it. `AitermTransport` only forwards; `CloneSeats` owns the registry, the per-clone input lane and the turn following.

## Ports

| Call | Contract |
| --- | --- |
| `runClone({bot, cloneId, sessionName, project, cwd, resume, origin, envOverrides, addendumPrompt, initialPrompt})` | `{accepted:true, sessionName}` once the seat is launched and `initialPrompt` is sent. `sessionName` must be `<bot.id>-clone-<cloneId>` and `cwd` `<project>/work/.clones/<cloneId>` (else `CLONE_LAUNCH_FAILED`, permanent). `addendumPrompt` is `append_system_prompt`. Execution builds the three `THROUGHLINE_*` values itself; `envOverrides` is not forwarded. `prepareStartup` is never called. `resume:true` adds `require_existing_resume`; a resume refusal is `CLONE_RESUME_UNAVAILABLE`. A resume that meets a live seat of this name sends nothing and is accepted |
| Launch arguments | The harness, machine mode, model, effort, account login and seat MCP config of a first wake of this Bot, with the clone's name and folder; approval modes are applied before the first input |
| `sendClone(sessionName, message, {origin})` | Wakes a hibernated clone from its record, then sends. `CLONE_GONE` when positively absent |
| `notify(bot, envelope, {clone:{cloneId, sessionName}, queue, images, files, durableReceipt, onStatus, conversationDelivery, membersLease, admissionCheck})` | Routed to `CloneSeats` before any main-seat logic. Delivery claim and lifetime as for `forkInquiry`. One input at a time per clone; a working clone takes it as a steer. Only `onStatus` is reported. Absent: `CLONE_GONE` (`not_started`). Held, `AI_STOPPED`, `CLONE_STATUS_UNKNOWN`: `not_started`, so the receipt stays queued. Never a fresh launch |
| `cloneStatus({bot, cloneId, sessionName})` | `{state, turn}` from the record and one `pty_observe` of the name. No record, or Aiterm positively reports no seat and no resumable record: `absent`. Resumable record without a process: `hibernated`. Running: `live`. No answer: `unknown` |
| `stopClone({bot, cloneId, sessionName}, {force})` | Cancels an in-flight launch, then `pty_close` without hibernate. `absent` (record removed) / `busy` (working and not `force`) / `unknown` (close not answered; record kept) |
| `onCloneTurn(listener)` | `{sessionName, cloneId, turnId, outcome, answer, at}` per finished turn; `turnId` is the accepted input's identity |
| `cloneLoad()` | `[{sessionName, botId, harness, turn}]` from the registry, no I/O |
| `mainState(botId)` | `{running, lastTurnEndAt}` from `isIdle` and `lastTurnEndedAt`; `'unknown'` until this Body has observed the main seat |

A terminal-bound Bot answers `CLONE_UNSUPPORTED` (the clone folder is on the server). A harness or Aiterm that cannot launch in the clone folder answers the same.

The facade lists `runClone`, `sendClone`, `stopClone`, `cloneStatus` and `onCloneTurn` as dispatch methods, `cloneLoad` and `mainState` as projections.

### gemini-web Bot (SC2b, Freesia's port)

No Aiterm session and no new port key ([gemini-web](../gemini-web/README.md), clone mode). `CloneSeats` keeps its own row and derives status and turn reports:

| Clone call | Port call |
| --- | --- |
| `runClone` | `port.run({mode:'clone', botId, sessionName, cwd, text, images, addendumPrompt, signal, emit, model, reasoningEffort})`, `text` = `initialPrompt`; accepted at `emit({kind:'sent'})`. No resume flag: the port reads its record under `cwd` |
| later input | the same call without `addendumPrompt`; `GEMINI_WEB_CLONE_BUSY` (409, `not_started`) keeps the receipt queued. No steer |
| `cloneStatus` | row and no run in flight: `hibernated`; run in flight: `live`, `working`; no row: `absent` |
| turn end | the run settling: `answer` = `text`, `outcome` from resolve or reject code, `turnId` is execution's |
| `stopClone` / Bot or global stop | `port.stop(sessionName, {botId, cwd})`: stops, waits, deletes the port's record, idempotent -> `absent`. An abort through `signal` keeps the record |

`src/gemini-web-mount.mjs` `exactPort` (runtime, Molly) forwards only `stop(botId)` today and must forward both arguments before SC2b works.

## Registry and restart

One row per clone: `{botId, cloneId, sessionName, project, cwd, harness, model, reasoningEffort, slot, phase:'launching'|'open', receipt}`. Written before `agent_launch`, removed only on a confirmed stop or a launch that was refused without creating a seat. The file survives a Body restart; `activity.clones` shares it with a successor engine, and a followed turn is a tracked operation, so the old engine retires after it. After a restart no old turn is re-followed: `turn` comes from the next observation and that turn raises no `onCloneTurn`.

## State (per clone)

| State | Event | Next / effect |
| --- | --- | --- |
| none | `runClone`, sweep origin and memory tight | none; `CLONE_LAUNCH_HELD_MEMORY` |
| none | `runClone`, AI stopped | none; `AI_STOPPED` |
| none | `runClone`, no usable account step | none; `BOT_RATE_LIMIT_WAIT` with `resetAt` |
| none | `runClone` | launching (row written, launch counted in LaunchGate) |
| launching | launch or first send refused, no seat | none; count taken back; `not_started` |
| launching | seat created, first send refused | close it; closed -> none, `not_started`; unanswered -> open, `unknown` |
| launching | no answer | open with `turn: unknown`; error `effect: unknown` |
| launching | input accepted | open, working; followed in the background |
| launching | `stopClone` / Bot or global stop | launch cancelled, seat closed -> none |
| open, working | turn ends | open, idle; `onCloneTurn` |
| open, working | input | steered into the turn |
| open, idle | input | working |
| open, idle | idle sweep, past the main seats' idle time | `pty_close {hibernate:true}` -> hibernated (same fallback to plain close as a main seat, then observed `absent`) |
| hibernated | input / `sendClone` | resume with the row's harness and model -> working |
| hibernated | resume refused | stays; input `not_started`; `runClone(resume)` answers `CLONE_RESUME_UNAVAILABLE` |
| open or hibernated | `stopClone(force)` / Bot or global stop, close answered | none |
| any | close not answered | stays; `unknown`; a Bot or global stop lists the Bot in `unconfirmedBotIds` |
| open | Aiterm reports the seat missing | row kept, `absent`; `runClone(resume:false)` relaunches the same name |

## Guards

| Guard | Protects | Self-exit |
| --- | --- | --- |
| LaunchGate hold on sweep launches | host out-of-memory (data loss) | `seat-clones` offers the task again next sweep |
| Name and folder check in `runClone` | wrong target connection (a clone writing in the main folder) | a correct call passes |
