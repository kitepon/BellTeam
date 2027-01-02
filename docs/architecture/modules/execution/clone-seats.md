# Clone seats (SC2 `clone-seats`, SC2 delivery)

Owner: Kiro (execution). Cross-module contract: [seat-clones](../seat-clones/README.md) §3 and §7, audited; this page is execution's side only. Consumers: `seat-clones` (Blue), `conversation` (N102). Neighbors used: runtime clone launch ([s2](../seat-clones/README.md) §9), gemini-web clone mode (SC2b, Freesia), Aiterm `agent_launch` / `pty_send` / `pty_close` / `pty_observe`.

## Data flow

Data flow: views `execution_clone_launch`, `execution_clone_input`, `execution_clone_stop` and `execution_clone_load`.

Separation: a clone is never in `sessions`, `jobs`, `active`, `watches`, the runtime launch record of a main seat, or the main stop maps, so main `isIdle`, `runningState`, queue items, idle close, restart and account moves do not see it. `AitermTransport` only forwards; `CloneSeats` owns the registry, the per-clone input lane and the turn following.

## Ports

| Call | Contract |
| --- | --- |
| `runClone({bot, cloneId, sessionName, project, cwd, resume, origin, envOverrides, addendumPrompt, initialPrompt})` | `{accepted:true, sessionName}` once the seat is launched and `initialPrompt` is sent. `cwd` must be `<bot.project>/work/.clones/<cloneId>` and `sessionName` must end in `-clone-<cloneId>` within 64 characters (`seat-clones` shortens long Bot ids; else `CLONE_LAUNCH_FAILED`, permanent). `addendumPrompt` is `append_system_prompt`. Execution builds the three `THROUGHLINE_*` values itself; `envOverrides` is not forwarded. `prepareStartup` is never called. `resume:true` adds `require_existing_resume`; an answered, definitive resume refusal (the session cannot be resumed) is `CLONE_RESUME_UNAVAILABLE`. A sweep-origin wake of a hibernated clone passes the same memory gate. A resume that meets a live seat of this name sends nothing and is accepted |
| Launch arguments | The harness, machine mode, model, effort, account login and seat MCP config of a first wake of this Bot, with the clone's name and folder; approval modes are applied before the first input |
| `sendClone(sessionName, message, {origin})` | Wakes a hibernated clone from its record, then sends. `CLONE_GONE` when positively absent |
| `notify(bot, envelope, {clone:{cloneId, sessionName}, queue, images, files, durableReceipt, onStatus, conversationDelivery, membersLease, admissionCheck})` | Routed to `CloneSeats` before any main-seat logic. Delivery claim and lifetime as for `forkInquiry`. One input at a time per clone; a working clone takes it as a steer. Only `onStatus` is reported. Absent: `CLONE_GONE` (`not_started`). Held, `AI_STOPPED`, `CLONE_STATUS_UNKNOWN`, `BOT_UPDATE_HOLD`, `BOT_RATE_LIMIT_WAIT`: `not_started`, so the receipt stays queued (same for `sendClone`). A limit hit during a turn answers later input `BOT_RATE_LIMIT_WAIT` until the reset read from it (one hour when none) and is recorded on the account the clone ran on ([Usage limit](#usage-limit)). Never a fresh launch |
| `cloneStatus({bot, cloneId, sessionName})` | `{state, turn}` from the row and one `pty_observe` of the name, also when there is no row (a lost registry never proves absence). Process alive: `live`. Resumable record (hibernated): `hibernated`. Missing, dead, `agent_failed` or vanished without a resumable record, or a row marked not resumable: `absent`. Stopping, resuming, unreadable, or a launch request that has not ended: `unknown` |
| `stopClone({bot, cloneId, sessionName}, {force})` | Cancels an in-flight launch, then `pty_close` of the name without hibernate, also with no row; "no such seat" counts as closed. `absent` (row removed) / `busy` (working and not `force`) / `unknown` (close not answered; record kept) |
| `onCloneTurn(listener)` | `{sessionName, cloneId, turnId, outcome, answer, at}` once per finished turn; `turnId` is the identity of the input that opened it, also when inputs were steered in |
| `onCloneWords(listener)` | `{sessionName, cloneId, turnId, seq, text, at}`: what the clone says before its answer ([clone-chat](../conversation/clone-chat.md)). The same `followInterim` read as a main turn, so `kind` `answer` and `error` words are left out. `seq` from 1 within a turn; the last read ends before `onCloneTurn` of that turn; at most once, not kept across restarts. Read only while a listener is registered. A gemini-web clone and a harness without interim words yield none |
| `cloneLoad()` | `[{sessionName, botId, harness, turn}]` from the registry, no I/O |
| `mainState(botId)` | `{running: runningState === 'working', lastTurnEndAt: lastTurnEndedAt}`; `'unknown'` when `runningState` is `'unknown'`. Not `isIdle`, which only says there is no BellTeam job |

A harness or Aiterm that cannot launch in the clone folder answers `CLONE_UNSUPPORTED`.

### Terminal members ([seat-clones](../seat-clones/README.md) §10)

`project` is the member's `projectRoot` and `cwd` is `<projectRoot>/work/.clones/<cloneId>` in the terminal's path form. Gemini-web members with a `terminalId` answer `CLONE_UNSUPPORTED`.

| Point | What execution does |
| --- | --- |
| Launch | `RemoteSeats.prepare({kind:'clone'})`: the main seat's terminal target, login, seat MCP, private env and route under the clone's name and folder, `addendumPrompt` composed into the launch context, a `clone` seat credential. No CLI check, server launch options, local MCP or memory gate; no main-seat rules file, queue or notice |
| Resume | Aiterm cannot require an existing record on another machine: a plain launch with the saved settings, only after `hibernated` was observed. `absent` answers `CLONE_RESUME_UNAVAILABLE`, `unknown` `CLONE_LAUNCH_UNKNOWN` |
| Lookups | `clone-seats.json` rows keep terminal, folder, route, launch id and MCP names; seat and route lookups and the warm-up after a restart read them |
| Hibernate | Keeps the route and the credential |
| Transcript | After each turn and before `stopClone`: `throughline remote-ingest --clone`. The main seat's forward skips clone sessions |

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
## OpenCode clones

A harness whose [table](../members/harness-table.md) row has a `launchSet` (OpenCode) runs on a [fuel](../../opencode-seat.md). `AitermTransport.launchSet` builds the machine harness, `auto_approve`, seat MCP and `allowed_providers` for the main seat and the clone alike.

| When | What happens |
| --- | --- |
| First wake | The fuel of the running step's model (a fallback step too) is checked before anything is prepared. A terminal member gets the seat's private values and the key on one private line |
| Resume | The whole set again, from the row's model. The row keeps `fuelModel` and `keyRevision` of what actually went out |
| Input while a turn runs or waits at an approval | Steered into the turn; no fuel check, no close |
| Input to an idle clone on a switched-off or replaced key | Hibernated; with the switch off nothing is sent (`CLONE_LAUNCH_HELD_SEAT`), with a replaced key it resumes with the new one first |
| Switch or key changed (`openCodeCreditChanged`), and every idle sweep | A stale clone is hibernated as soon as it is quiet, without the idle time. A busy one finishes its turn first; an unreachable one is tried again |
| Switch off, no key, refused key or sign-in needed, before or at a launch | `CLONE_LAUNCH_HELD_SEAT`: the task is kept and queued receipts stay queued |
| A turn ends with `OPENCODE_API_KEY_PROBLEM` | The row's key revision is dropped, so the clone counts as stale |

## Registry and restart

One row per clone: `{botId, cloneId, sessionName, project, cwd, harness, model, reasoningEffort, slot, launched, fuelModel, keyRevision, phase:'launching'|'open', resumable, receipt}`. Written before `agent_launch`, removed only on a confirmed stop or a first launch that was refused without creating a seat. `launching` is the first launch only; a wake of an existing row is an in-memory `waking` and never deletes the row. The file survives a Body restart; `activity.clones` shares it with a successor engine, and a followed turn is a tracked operation, so the old engine retires after it. After a restart no old turn is re-followed: `turn` comes from the next observation and that turn raises no `onCloneTurn`.

## Life of a clone seat

The registry row runs from [`clone-seat.machine.json`](../../../../src/clone-seat.machine.json) and its turn from [`clone-turn.machine.json`](../../../../src/clone-turn.machine.json), both loaded by `CloneSeats`. Hibernated is not kept: each status read asks Aiterm.

| When | What happens |
| --- | --- |
| `runClone` of sweep origin while memory is tight, AI stopped, or no usable account step | No row: `CLONE_LAUNCH_HELD_MEMORY`, `AI_STOPPED`, `BOT_RATE_LIMIT_WAIT` with `resetAt` |
| The launch or the first send is refused | No seat: no row, `not_started`; a refused launch is taken back from the LaunchGate count. A seat created before the refused send is closed; an unanswered close keeps the row, `unknown` |
| The launch answers an error without proof that no seat was made (`aiterm/launch_error`, or effect `not_started` / `not_issued`), for example `CONNECTION_LOST` | The name is closed. Closed or not there: as a refusal. Otherwise the row and credential stay, `unknown`; while `launching`, a later observation of a seat without its CLI closes it before the row is dropped. A wake that fails this way is `not_started` only when the seat is still seen `hibernated` |
| The launch request gets no answer and has not ended | `cloneStatus` `unknown`, error `effect: unknown` |
| Input while a turn runs | Steered into the turn. Its temporary images and files are not removed with the delivery: they stay until the clone's next new turn, hibernation or removal (as for the main seat's untracked steer, [delivery-details](../../delivery-details.md)) |
| Idle sweep, quiet by the main seats' full rule (`quietSession`: idle time, no background process, child delivery or task, no pending decision) | `pty_close {hibernate:true}`. A refusal leaves the seat open; no plain close, since a clone has nothing to restore context from |
| Input, `sendClone` or `runClone(resume:true)` on a hibernated seat | Resume with the row's harness and model. `harness`, `model`, `reasoning_effort`, `fast`, `auto_approve` are the row's `launched` values, not the Bot's current settings, with no machine-to-plain fallback (Aiterm compares them). `env_vars` names are still set by the seat launcher from the current Bot environment |
| That resume is held (memory, account limit, AI stopped, update) or gets no answer | Held: stays hibernated, `not_started`. No answer: `unknown` |
| That resume is definitively refused | Input answers `CLONE_GONE`, `runClone(resume:true)` `CLONE_RESUME_UNAVAILABLE`; `runClone(resume:false)` launches fresh. `AGENT_RESUME_UNAVAILABLE` covers both a lost conversation and differing arguments: definitive only for a row with `launched` |
| `stopClone` or a Bot or global stop during a launch or resume | It is cancelled and the seat closed |
| A close is not answered | The row stays, `unknown`; a Bot or global stop lists the Bot in `unconfirmedBotIds` |
| Aiterm reports an open seat missing | The row is kept, `absent`; `runClone(resume:false)` relaunches the same name |

## Usage limit

A clone turn that ends on a limit (`transport.recordCloneLimit`) is recorded on the account the clone ran on, under the evidence a main turn needs ([harness-accounts.md](harness-accounts.md)), so `accountFallback` and `knownLimit` of the next launch see it. Claude: the slot of the clone's last launch (`row.slot`); a fallback step of another home only with a named reset time. A shared provider: only with bound quota evidence on the same session, and no input steered into the turn. A row saved without a slot records nothing. The clone itself is held until the read reset time, one hour when none was read; `seat-clones` gives its task back on that refusal.

## Guards

| Guard | Protects | Self-exit |
| --- | --- | --- |
| LaunchGate hold on sweep launches | host out-of-memory (data loss) | `seat-clones` offers the task again next sweep |
| Folder check (from `bot.project`) and name suffix check in `runClone` | wrong target connection (a clone writing in the main folder) | a correct call passes |
