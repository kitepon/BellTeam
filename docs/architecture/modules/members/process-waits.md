# Process waits (lease-based background command wait)

[Owner of record](README.md). Canonical spec: `bot-7b140b27/docs/process-wait-design-draft.md` v2 (Owner direction 2026-12-16 20:05 JST; Endless review R1-R7, A1-A6). Diagrams and ports only; no code is written before this page and the runtime/lattice pages agree (R7). Stored apart from `bellteam.schedule.v1`, so released clients reading `GET /api/schedules` never see a process wait.

Hosting (pinned with [runtime/process-wait-hosting.md](../runtime/process-wait-hosting.md)): the service and its record file live in the Body parent beside `BotScheduler` (sources `src/members/process-waits.mjs` and `process-waits-mcp.mjs` are in the parent-loaded set like `src/scheduler.mjs`), so a members module exchange never ends a wait. The tool handlers call it through the fixed parent port `processWaits.*`.

Scope: a Bot starts one shell command in its own project on main-server (Body container) and is told when it ends; if it is still alive at the lease `checkAfter` the Bot decides `extend` or `cancel`. The command is never killed on expiry, never re-run, and never inspected for "hung" signs.

## Function diagram

```mermaid
flowchart TD
  Seat["Bot seat (container, not fork)"] -->|"start / list / extend / cancel (4 tools, no botId arg)"| Mcp["members.process-waits-mcp<br/>validate, ownerId = from, SEC-173(a) fork refusal"]
  Mcp --> Svc["members.process-waits (service)<br/>state machine + tick"]
  Svc --> Store["process-waits.json<br/>(members-owned, outside schedule.v1)"]
  Svc -->|"connect add / resolve / remove as ownerId"| Lat["lattice-schedule-connect (facade.run)"]
  Svc -->|"spawn sh -c in owner.project, pgid, cancel by signal"| Run["runtime.runShellCommand"]
  Svc -->|"exit, lease, settle notices (told flag)"| Msg["conversation.messages (sendmessage)"]
  Pause["AiControl pause"] -->|"scheduler.interruptCommands() also awaits service.interruptAll()"| Svc
  LatticeEff["lattice child effect processWaits.taskEnded {ids}"] -->|"cancel group, reason task_ended"| Svc
  Del["BotRegistry.remove"] -->|"cancel all waits of ownerId"| Svc
  Boot["Body start"] -->|"reconcile bootId mismatch"| Svc
  Svc -->|"read model: active + settling waits"| Read["schedules.read effect (runtime to lattice)"]
  Fix["scheduler notify=result failure"] -->|"target bot.id only"| Msg
```

## State transitions

```mermaid
stateDiagram-v2
  [*] --> connecting: start_process_wait (record + pw-uuid persisted)
  connecting --> running: condition add ok (spawn, pgid persisted)
  connecting --> [*]: condition add not_accepted (record removed, PROCESS_WAIT_CONNECT_FAILED)
  connecting --> settling: condition add unknown (no spawn, settleAction=remove, reason connect_unknown)
  running --> needs_decision: now >= checkAfter and process alive (connection kept open)
  needs_decision --> running: extend_process_wait (leaseCount+1, new checkAfter)
  running --> settling: exit 0 (resolve) / non-0, signal, spawn error (remove)
  needs_decision --> settling: exit, cancel, task ended, bot deleted, AI pause, boot mismatch
  running --> settling: cancel, task ended at lease check, bot deleted, AI pause, boot mismatch
  settling --> settling: tick retry while Lattice not settled or told=false
  settling --> closed: Lattice ok / unchanged / target never added AND told=true
  closed --> [*]: pruned 03:00 JST after 24h, only when settled and told
```

| Transition | Rule |
| --- | --- |
| connecting → running | `condition add` ok, then spawn; `pgid` and `status` persisted together. Add is made BEFORE the spawn so a refused wait never runs a command (R4). |
| connecting → settling | `unknown` (timeout, `LATTICE_WRITE_PENDING`, IPC error): no spawn, `terminalOutcome=failed`, `settleAction=remove`, `told=false`; the error names the wait ID. A remove answered "target never added" counts as settled (R4). |
| running → needs_decision | Only at lease expiry, never a 60 s poll. First check whether the connected task is done/retired/gone; if so cancel and settle with `reason=task_ended`, `told=true` (R6). Otherwise persist `decisionRequestedAt`, send one notice to `ownerId`, keep the `schedule:pw-<uuid>` 接続 OPEN (A2). The process is never signalled. |
| needs_decision → running | `extend_process_wait`: `ownerId` match, status running/needs_decision, child alive; `checkAfter = now + min(minutes,1440)`, `leaseCount+1`, `revision+1`, atomic write. |
| → settling (exit) | exit 0: `completed`, `settleAction=resolve`. Anything else: `failed`/`interrupted`/`cancelled`, `settleAction=remove`. `told=false` except cancel by the owner and `task_ended` (`told=true`, nothing to tell). |
| → settling (boot) | Boot reconciliation: every wait in connecting/running/needs_decision whose `bootId` differs from the current boot first kills `-pgid` (SIGTERM, 250 ms, SIGKILL, ESRCH ignored; A1), then `interrupted`/`body_restarted`/remove. Never re-run. |
| → settling (pause) | AiControl calls `scheduler.interruptCommands()`; the service kills every live process group, reports stopConfirmed, then `interrupted`/`global_pause`/remove. No `ai-control.mjs` change. Settling and the notice resume after the pause ends. |
| → settling (Body stop) | Body close calls `scheduler.shutdownCommands()`, which calls the service's `shutdown()`: stopping flag first, then kill every live group and save `interrupted`/`body_restarted`/remove with no Lattice call and no notice (the next boot's `tick()` settles and notifies). A wait still connecting is saved the same way after its add answers and is never spawned. Design: `../runtime/body-shutdown.md` A1. |
| settling, first untold attempt | Before any notice: `todo show` on the connected task, only when `told=false`, `reason!=connect_unknown` and the owner exists (never on cancel/task_ended/bot_deleted, which are `told=true`, and never on a later retry once told). `NOTE_TASK_NOT_FOUND`: `told=true`, `latticeDone=true`, `lastLatticeOutcome=NOTE_TASK_NOT_FOUND`, no condition call on the missing task. `done`/`retired`: `told=true` (no notice); the resolve/remove still runs and the real Lattice answers exit 0 on an ended task (resolve records, remove is `unchanged`), so `latticeDone` becomes true with no new refusal rule. Pending, in-progress, any other or failed show: fail open, notice as before. `connect_unknown` always notifies. |
| settling → closed | Both: Lattice settled (ok, `unchanged:true`, or target never added on remove; "never added" is read from the refusal code AND its message/`detail.reason`, e.g. `CONNECTION_INVALID` + `connection_not_found`, so a vanished connection closes instead of retrying every tick) AND `told===true`. `told` is set only on an ACCEPTED delivery to `ownerId` (R1). Each tick increments `settleAttempts` and records `lastLatticeOutcome`. Removing a connection frees only this condition; another open 前工程/接続 still holds the task, so the told retry is the guaranteed signal (R2). |

## Data flow and state ownership

| flow | from → to / data | owner and failure |
| --- | --- | --- |
| PW1 | seat → members MCP / `start {name, command, checkAfterMinutes>=1 (clamped 1440, A4), connect {project,plan,task} REQUIRED (A3)}` | members validates (`validConnect`); `AI_GLOBAL_PAUSED` 423; fork 403. Tool text says: runs in the Body on main-server; remote seats keep seat-CLI waits for local builds (A6b); `todo retract` an in-progress connected task (A1). |
| PW2 | members → store / record `{id pw-uuid, name, ownerId, bootId, startedAt, checkAfter, leaseCount, revision, connect, pgid, status, terminalOutcome, settleAction, reason, told, settleAttempts, lastLatticeOutcome, decisionRequestedAt, exitCode, signal, tail}` | members is the only writer; one atomic file write per transition; tail capped at 20 lines / 4 KiB, memory buffer 64 KiB rolling. |
| PW3 | members → lattice-schedule-connect / `todo connect condition add|resolve|remove --to schedule:pw-<id>` as `ownerId` | Parent runs the Lattice call (same path as SC10/L21); result is one of ok / not_accepted / unknown. Resolve message is metadata only: `process wait <id>: exit 0 (elapsed Ns, leases K)`; the command's output never reaches the chart journal (R5). |
| PW4 | members → runtime.runShellCommand / command, cwd=`owner.project`, signal | Runtime owns the process, UID, environment and output capture; members persists `pgid` and owns the cancel sequence. |
| PW5 | members → conversation.messages / notice to `ownerId` only (completion with tail, needs_decision, interrupted, connect_unknown); a completion notice with a `connect` ends with one line, identical for CLI and gemini-web, telling the owner to `todo start` that task before any other operation; a gemini-web owner otherwise gets plain sentences without the `[BellTeam process wait]` tag, exit code or reason code ([README](README.md)) | `from:scheduler,target:ownerId`. `told` becomes true only when delivery is accepted; failure leaves `told=false` and settling retries (R1). The tail goes to the owner only (R5). |
| PW6 | members → runtime→lattice `schedules.read` / entries for waits in connecting, running, needs_decision, settling | Extended read contract is pinned in runtime's page. Members provides the read model; `source=process_wait`, `waitState`, `ownerId`, `leaseCount`, `startedAt`, `connect`, `enabled=true`, `nextRunAt=checkAfter`. Nudge target is `ownerId` (R3), keyed by id + leaseCount. |
| PW7 | BotRegistry.remove → members / ownerId | Cancel every live wait of that owner: kill `-pgid`, settle remove, `told=true`. |
| PW8 | members → stderr / one structured line per transition: waitId, ownerId, fromState, toState, pgid, leaseCount, settleAttempts, told, latticeOutcome, elapsedSec, reason | A6a; diagnostic only, no consumer state. |
| PW10 | lattice child → members service / effect `processWaits.taskEnded {ids:[pw-uuid]}` → `{accepted:[ids]}` | Flora L30 (200da172) tells the parent which connected tasks ended. For each id of a wait still in connecting/running/needs_decision: kill the process group, save `settling` (`remove`, `reason=task_ended`, `told=true`) and answer without waiting for any Lattice write (the effect runs inside a lattice root call, whose writes a module exchange holds); the next `tick()` does the remove. `accepted` lists exactly those ids. Unknown, already settling or closed ids are not accepted and cause no error. This replaces a per-wait `todo show` loop (R6). |
| PW9 | scheduler (`notify=result` non-zero or exception, except exit 75 on repeating) → conversation.messages / failure text | Companion fix: target `bot.id` only, never `{from: bot.id, target: user}`. `notify=failure` keeps Bot + Owner (SC4); connected schedules keep SC12. Changes `scheduler.mjs` lines for the failure fan-out only. |

## Ports (module.json)

| Port | Direction | Contract |
| --- | --- | --- |
| `process-waits` (new, provided) | seat → members; runtime → members | MCP tools `start_process_wait`, `list_process_waits {includeClosed?}`, `extend_process_wait {id, checkAfterMinutes}`, `cancel_process_wait {id, reason?}`; no `botId` on any tool; fixed parent methods: `start/list/extend/cancel` (ownerId from the authenticated caller), `cancelOwner(botId)`, `taskEnded(ids)` → accepted ids, `interruptAll()` (pause, called from `scheduler.interruptCommands()`; no `ai-control.mjs` change), `reconcileBoot()` at start, `readSchedules()` for `schedules.read`. Order of release: Body, then lattice, then members (R7). |
| `lattice::lattice-schedule-connect` (new use) | members → lattice | Fixed verbs add / resolve / remove as `ownerId`; no new verb. |
| `runtime::seat-process` | existing | Command process start and cancel. |
| `conversation::messages` | existing | PW5, PW9. |

Not changed: `bellteam.schedule.v1`, `ai-control.mjs`, `set_schedule` templates (kind `ci` stays, A5), `GET /api/schedules` shape.

## Gaps owned elsewhere

Parent wiring, the `schedules.read` extension, interruptCommands wiring and MCP registration: [runtime](../runtime/README.md) (Molly). Nudge for needs_decision, wait-alerts and chart screen rendering of `schedule:pw-<id>`: [lattice](../lattice/README.md) (Flora). Wording of `SECTION waiting`: Behemoth. One integration PR and CI: Epinel.

## Seat-clone waits

Contract: [seat-clones §3 Members](../seat-clones/README.md). Handlers get the trusted `clone {cloneId, sessionName, taskKeys[], cloneDir}` (a clone holds one or more tasks; Owner ruling 2026-12-28) from the integration entrance, never from tool arguments. No `clone` = the main seat, unchanged.

```mermaid
flowchart LR
  Clone["clone seat + trusted clone"] -->|"start: any connect"| Svc["ProcessWaitHost"]
  Svc -->|"own task: cloneId, cwd = cloneDir; else saved as a main-seat wait; project = bot.project"| Store["process-waits.json"]
  Svc -->|"runCommand {command, cwd, project}"| Run["runtime command runner"]
  Svc -->|"both notices: botId#cloneId (own-task waits), else botId"| Msg["conversation"]
  SC["seat-clones"] -->|"cancelClone {ownerId, cloneId} -> {stopConfirmed}"| Svc
  Svc -->|"readSchedules row: cloneId (clone waits only)"| Read["lattice SC1b openWait"]
```

| Caller / event | Rule |
| --- | --- |
| clone start with `connect` in its `taskKeys` | the clone's wait: `cloneId`, `cwd=cloneDir` |
| clone start on any other task | saved exactly as a main-seat wait (no `cloneId`, `cwd=bot.project`, notices to the main seat); survives the clone. A command that needs the clone's files is connected to the clone's own task |
| clone list / extend / cancel | every wait of the Bot, as the main seat |
| notice while the conversation registry is unavailable | send throws; the existing settle / decision retry sends it later |
| `cancelClone` | kills every live wait of that clone, settles `remove`, reason `clone_stopped`, no notice |
| stop while the 接続 add is still in flight (`cancelClone`, `cancelOwner`, `taskEnded`, pause) | waits for the add, then stops; the command never runs after the stop returned |

Release order: the parent (command runner keeps `project` for env and `cwd` for the directory) and the lattice child that reads `cloneId` go with or before the first clone.
