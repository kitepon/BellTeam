# Seat Clones (`seat-clones`) — Architecture & Public Contracts (Design v4)

- **Status**: **Design v4** = audited v3 plus the Owner ruling of `2026-12-28 22:45 JST` (relayed by Trony): clones are spawned only while the main seat runs, at most one per Bot per sweep tick, unbound, and take N tasks by `todo start`. Eternity audited the v4 delta at `9b77550c` (conditional pass); R1–R9 and P1 are folded in as written, so no re-audit is needed. Owner: **Ark Ranger Blue (`bot-debf0bcb`, BellTeam席分身)**. Neighbor ports are hosted as in §1 "Child hosting".
- **Author**: Trony (`bot-7b140b27`, BellTeam Coordinator), `2026-12-28 JST`.
- **Owner Rulings Locked In (`2026-12-28 JST`)**:
  1. **Lattice-triggered parallelism**: Parallel clone spawning is driven exclusively by Lattice's own readiness, conflict-avoidance (`owns`/`reads`), and refactor-splitting facts — never by ad-hoc user spawn buttons or AI-initiated split tools.
  2. **Harness-agnostic**: Works across all harnesses (`claude-machine`, `codex-machine`, `codex-cli`, `antigravity-machine`, `grok-machine`, `cursor-machine`, `gemini-web`) without relying on CLI-specific `fork_from` or `write_ban`.
  3. **No per-Bot clone cap**: Do NOT add a per-Bot concurrency cap (`SECTION guards`). Existing global host safety controls — `LaunchGate` memory budget (Owner 2026-11-22) and global Claude working limit (Owner 2026-11-28, default 5, unless Owner explicitly lifts it for clones) — remain in force (`H2`).
  4. **Zero-confusion external identity**: `list_bots` and member rosters show only the single canonical Bot (`<botId>`). Clone sessions use Aiterm-legal names `<botId>-clone-<12hex>` resolved via a live registry (`B1`); `<botId>#<cloneId>` is the message reply address only, falling back to `<botId>` after fold.
  5. **2-phase fold with zero artifact/context loss**: A clone's workspace is never deleted at task completion; the lease stays with the workspace until `folded`, surviving Body restarts via `resuming` in the same folder (`B4`, `B5`).
  6. **Approval Box compatibility**: Clones can file/read Lattice-linked Approval Box cards (`request_decision`, `ask_owner`, `request_secret`); answers and callbacks never get lost when a clone folds or retracts.

---

## 1. Purpose, Process Placement & Ownership

`seat-clones` runs as its own **hot-swappable child module** (same process placement as `work-graph`, `lattice`, and `approval-box-extension`), owning all clone lifecycle state, `taskKey -> cloneId` leases (one clone holds 0..N), workspace isolation, and 2-phase folding.

Module metadata is registered in [`module.json`](module.json) (`H8`); before any implementation slice is coded, the feature map (`scripts/render-feature-map.mjs`), `data-flow.md`, `module-ownership.md`, and the neighbor module READMEs (`lattice`, `execution`, `gemini-web`, `conversation`, `integration`, `throughline`) will be updated with their new ports in the same contract rollout.

| Responsibility | Owner | Notes |
| --- | --- | --- |
| `seat-clones` child (`CloneManager`, `FoldCoordinator`, atomic `state/seat-clones/state.json`), `WorkspaceIsolator` (run by the Body as the seat user), Body facade, MCP `clone_fold_ack` | Ark Ranger Blue (`bot-debf0bcb`, BellTeam席分身) | Single state owner for clone lifecycles, leases, and fold manifests |
| `SC1` task-level startable candidates + Lattice conflict verdict (`H7`) + skip clone-held `in-progress` cards in `nudge.mjs` (`C1`) + `SC1b` `tasks.state` read with wait kind (`B2`, `C3`) + `started.session` (`LATTICE_TODO_ACTOR_SESSION`) projection (`B3`, `C1`) | Flora (`lattice`) + Snow White (Lattice CLI contract for conflict verdict & actor session) | `lattice` remains sole authority on readiness and conflict verdicts |
| `SC2` `clone-seats` (`project` + `cwd`, separate clone registry, `LaunchGate`, hibernation) (`H1`, `H2`, `H3`, `H4`) | Kilo (`execution`) | Clones never pollute main seat `isIdle`/`runningState`/stop maps |
| `SC2b` `gemini-web` clone mode (own tab per turn, own identity, record, `cwd`) (`H1`) | Freesia (`gemini-web`) | Parallel to `acquireFork` but writable in `<cloneDir>` |
| `SC4` `<botId>#<cloneId>` reply routing + post-fold fallback + `deliverFoldHandoff` + final-answer capture for handoff (`H5`) | N102 (`conversation`) | Zero body-text heuristics; messages to `<botId>` always go to main seat |
| `SC3` `seat-mcp` `<botId>-clone-<12hex>` live registry lookup (503 on unavailable), clone tool allowlist (`H6`), `seat-clones` child wiring & packaging (`SC7`) | Molly (`integration` / `runtime`) | `X-Bellteam-Seat` uses Aiterm-legal session name (`B1`) |
| `SC5` Throughline `THROUGHLINE_SESSION_KIND=clone` filing under `<botId>` (`H5`) | Liveryn (`throughline`) | Keeps Claude/Codex clone turns under `<botId>` without mixing into main `SelfTurns` |
| `SC8a` Approval Box decision cards (`request_decision`) via separate `approval-box` MCP (`C4`) | Delta (`approval-box-extension`) / Nayuta (`approval-box`) | Uses existing `session_label` dedup (`Lattice <project> <plan>/<task>`); decision answers relay to `requester.botId` (main seat), which is right because the clone retracts and folds |
| `SC8b` `ask_owner` / `request_secret` / `cancel_secret_request` clone-origin routing (`C4`) | Mika (`usage`) | Stores asking `cloneId` on question/secret items and delivers Owner answers through `SC4a` (clone if active, main seat if folded) |
| Clone identity in process waits, schedule check, deletion order | Velota (`members`) | See §3 Members |
| `SC6` Read-only active-clone projection (optional Phase 2) | Arc Ranger Black (`work-graph`) | Observability only |

---

### Child hosting (SC7)

The child is hosted like the other module children: fixed C entry `bellteam-seat-clones-start` (UID 1001, state folder `state/seat-clones`, `SEAT_CLONES_STATE`), private IPC P1 (`src/seat-clones-{protocol,ipc,dispatcher,entry,process}.mjs`), signed release `seat-clones` (stateCompatibility `{state:'seat-clones-v1'}`). The Body side is `src/seat-clones-parent.mjs` (facade, effects, workspace port).

| Fact | Contract |
| --- | --- |
| Neighbor ports | The child holds no neighbor: every port of `createCloneManager` is an effect answered by the Body (`member.*`, `lattice.taskStates`, `execution.*`, `conversation.*`, `workspace.*`). Effects may run outside a root call. |
| Workspace | The child (UID 1001) cannot write a Bot project, so workspace operations run in the Body as the seat user (`src/seat-clones/workspace-cli.mjs`). Only `<registered bot project>/work/.clones/<12hex>` is accepted. A compromised child can still create, capture or delete a clone folder of any registered Bot: inherent in the child owning clone state. |
| Workspace calls | The Body port runs one operation per clone folder at a time; a repeated identical call joins the running one, a different one waits. A failed operation returns `{ok:false, code, message}` and the port rethrows it. |
| IPC contract | The Body's copy of `workspace.mjs` writes the fold manifest and the child's copy reads it (`hasArtifacts`), and the two ship apart: the manifest shape is part of the IPC contract. A manifest over 16 MiB (runner and IPC limit) ends as `capture_failed` → `failed_preserved` → ack; nothing is lost. |
| Start | `initialize` carries AiControl's `paused`. |
| Clock | The facade calls `tick` every 60 s, registers `onCloneTurn`, and retries an owed `resumeAll`. Quiesce drains calls and `manager.settled()`. |
| Availability | Module not configured = facade `null` (nothing held, no clone route). A starting or restarting child rejects (`SEAT_CLONES_UNAVAILABLE`), never reads as absent. |
| Rollout | The host updater's `MODULES` and the image's fixed entry ship in a body image before the first `seat-clones` catalog row. An execution generation without `supportsSeatClones` gets no clone port; while it is selected the Body offers, dispatches, sweeps and watches no clone (leases stay), and `claude.load` counts no clone seats. A swapped engine generation is watched again. |

## 2. Function Diagram

```mermaid
flowchart LR
  subgraph Lattice["lattice child (Flora)"]
    Sweep["nudge.mjs (60s sweep)<br/>K9 next_ready + conflict verdict (H7)"]
    TaskState["tasks.state({taskKeys}) (B2)<br/>independent of reminder switch"]
  end

  subgraph Body["BellTeam Body (stable parent, Molly)"]
    SCFacade["seat-clones facade<br/>IPC + Body effects"]
    SeatMCP["seat-mcp<br/>resolves X-Bellteam-Seat<br/>botId or botId-clone-12hex (B1)<br/>clone tool allowlist (H6)"]
    AiCtrl["AiControl / BotAdministration<br/>global stop, bot stop, bot delete"]
  end

  subgraph Clones["seat-clones child (single state owner)"]
    Mgr["CloneManager<br/>taskKey -> cloneId leases, 0..N per clone (until folded, B4)<br/>state machine + restart reconciliation"]
    Fold["FoldCoordinator<br/>Phase 1 stopClone + capture<br/>Phase 2 main adopt + clone_fold_ack"]
    Store["/srv/bellteam/state/seat-clones/state.json<br/>(atomic rename)"]
  end

  subgraph SeatUser["seat user (Body-run)"]
    WS["workspace-cli -> WorkspaceIsolator<br/>on-demand git worktree (dir or file .git, M1)<br/>full cloneDir manifest + --no-verify (B5)"]
    CloneDir["clone folder + project repository"]
  end

  subgraph Exec["execution (Kilo) + gemini-web (Freesia)"]
    RunClone["clone-seats: runClone / sendClone / stopClone / onCloneTurn<br/>cloneStatus -> live|hibernated|absent|unknown (H4)<br/>separate clone registry + LaunchGate (H1, H2)"]
    GWClone["gemini-web clone mode (H1)<br/>own tab, identity, cwd"]
  end

  subgraph Conv["conversation (N102)"]
    Msg["Messenger<br/>botId#cloneId reply route + fallback<br/>deliverFoldHandoff + finalAnswer capture"]
  end

  subgraph ABox["Approval Box MCP (separate server, Delta / Nayuta) & Usage (Mika)"]
    ABoxMCP["approval-box MCP (C4)<br/>request_decision -> answer relays to main botId"]
    UsageQ["usage (Mika, C4)<br/>ask_owner / request_secret -> SC4a"]
  end

  subgraph Mem["memory / Throughline (Liveryn)"]
    TL["Throughline (THROUGHLINE_SESSION_KIND=clone, H5)<br/>filed under botId, tagged cloneId"]
    MemStore["Memory / RAG (read & append under botId)"]
  end

  Sweep -->|"SC1: clones.held(ready keys), then clones.dispatch(demand tasks + nudge prompt)"| SCFacade --> Mgr
  Sweep -->|"SC3 lease: leaseOf / bind / confirm / unbind (inside the chart lock)"| SCFacade
  Mgr -->|"SC1b: tasks.state({taskKeys}) (B2)"| TaskState
  Mgr <-->|"atomic read/write"| Store
  Mgr -->|"workspace.* effect"| SCFacade
  SCFacade -->|"one operation per cloneDir (seat uid)"| WS
  WS --> CloneDir
  Mgr -->|"SC2: runClone / stopClone / cloneStatus"| RunClone
  RunClone -->|"gemini-web harness"| GWClone
  RunClone -->|"MCP calls (X-Bellteam-Seat: botId-clone-12hex)"| SeatMCP
  SeatMCP -->|"SC3: live clone registry (503 if unavailable)"| SCFacade
  SeatMCP -->|"SC4: sendmessage(target=botId#cloneId)"| Msg
  RunClone -->|"SC8a: separate approval-box MCP (request_decision)"| ABoxMCP
  ABoxMCP -->|"decision answer -> main botId"| Msg
  SeatMCP -->|"SC8b: ask_owner / request_secret"| UsageQ
  UsageQ -->|"SC4a: Owner answer"| Msg
  Msg -->|"SC4a: active clone lookup"| SCFacade
  Msg -->|"SC4b: active -> clone session; folded/gone -> main seat"| RunClone
  Mgr --> Fold
  Fold -->|"observation: main running state + last turn end"| RunClone
  Fold -->|"SC4b: deliverFoldHandoff(botId, handoff)"| Msg
  RunClone -->|"SC5: Throughline clone-labeled turns"| TL
  SeatMCP -->|"SC5: remember / recall"| MemStore
  AiCtrl -->|"SC7: stopAll / resumeAll / stopBot / releaseBot / removeBot"| SCFacade
```

---

## 3. Data-Flow & Public Port Contracts

`sessionName` = any name of at most 64 characters ending in `-clone-<cloneId>` (normally `<botId>-clone-<12hex>`; a long `botId` is shortened with a hash, and `execution` requires nothing more), `taskKey` = `<project>/<plan>/<task>`, reply address = `<botId>#<cloneId>`.

| Port (module.json) | Caller -> Provider | Contract |
| --- | --- | --- |
| **SC1** `clone-dispatch` (a) `held` | `lattice` -> `seat-clones` | Once per Bot per sweep, **before** the nudge skips (working/cooldown/cap), for charts whose reminder switch is ON: `held({botId, readyKeys, inProgressCloneTasks:[{taskKey,sessionName}]}) -> {available, heldTaskKeys, leasedTaskKeys, openKeys}`. `readyKeys` = all ready keys of all those charts. `heldTaskKeys` = keys bound to a clone in `spawning\|running\|resuming\|folding_prepare`, never nudged to main. `leasedTaskKeys` = every key leased before `folded`. `openKeys` = ready keys a clone could be spawned for now (`[]` while pacing, an unbound clone, a stop, or a remote Bot prevents it). No CLI call, and it never waits for a sweep. `{available:false}` or a throw means **temporarily unreachable** only (`lattice` then skips by chart `started.session`, C1); an absent or disabled module answers available with nothing held. |
| **SC1** `clone-dispatch` (b) `dispatch` | `lattice` -> `seat-clones` | **After** the main nudges are sent, for each Bot that now reads working, with `openKeys` left and a free Claude place: `lattice` reads `todo independence --plan P --json` plan by plan in the shared order, stops at the first plan that gives a demand task, builds `nudgePrompt` and `readyTasks` from the demand tasks found only, and calls `dispatch({botId, mainRunning, allowSpawn, nudgePrompt, readyTasks:[{taskKey,projectId,planKey,taskId,title,conflict}]}) -> {spawnedCloneId\|null}`. An unreadable or timed-out independence read = `unjudged`. `seat-clones` re-checks under its own lock and spawns or returns `null`; no task is claimed at spawn (the new clone is **unbound**). `nudgePrompt` is the standard nudge for those tasks: no in-progress, wait, audit, reassign or news lines. No ready task is held back for main. Returns once state is persisted; `runClone` runs afterwards. |
| **SC1b** `lattice-clone-tasks` | `seat-clones` -> `lattice` | `tasks.state({taskKeys}) -> {states:{[k]: {status:"ready"\|"in-progress"\|"pending"\|"blocked"\|"done"\|"retired", openWait:"none"\|"process_wait_own"\|"other_wait", holderSession, evidence} \| "unknown"}}`. A key missing from the `--open` read is re-read with `todo show`. Independent of reminder switches. `unknown` = no transition. `tasks.state` is in `LATTICE_READ_METHODS`, so this call-back never queues behind the sweep. `openWait`: `other_wait` = any unmet predecessor or open connection other than the clone's own process wait; status `blocked` is treated the same. `holderSession` null on a `ready` task means not held; on an `in-progress` task it means holder unknown (no transition). `holderSession` needs `@quolu/lattice` to expose `started_session` (`todo status` `active_set[]`, `todo show`); BellTeam classifies `openWait`. |
| **SC2** `clone-seats` | `seat-clones` -> `execution` | `runClone({bot,cloneId,sessionName,project,cwd,resume,origin:"sweep"\|"delivery",envOverrides,addendumPrompt,initialPrompt}) -> {accepted:true,sessionName}` (= launched and `initialPrompt` submitted). Errors `{code,effect:"not_started"\|"unknown",permanent,resetAt?}`: `CLONE_LAUNCH_HELD_MEMORY` (sweep origin only, never a reply wake), `CLONE_LAUNCH_HELD_SEAT` (gemini-web auth/browser/rate), `CLONE_LAUNCH_FAILED`, `CLONE_UNSUPPORTED` (permanent), `CLONE_RESUME_UNAVAILABLE` (retry with `resume:false`), `BOT_RATE_LIMIT_WAIT`, `AI_STOPPED`, `BOT_NOT_FOUND`. `sendClone(sessionName,message,{origin}) -> {accepted:true}` (idle nudge; wakes hibernated; `CLONE_GONE`). `cloneStatus({bot,cloneId,sessionName}) -> {state:"live"\|"hibernated"\|"absent"\|"unknown", turn:"working"\|"idle"\|"unknown"}` (an idle clone closed by execution stays `hibernated`; `unknown` never collapses into `absent`). `stopClone({bot,cloneId,sessionName},{force}) -> {result:"absent"\|"busy"\|"unknown"}` (`busy` only without force; cancels an in-flight launch). `onCloneTurn(listener)`: `{sessionName,cloneId,turnId,outcome,answer\|null,at}` for every finished turn; not guaranteed across restarts. `cloneLoad() -> [{sessionName,botId,harness,turn}]`. Separate clone registry; `LaunchGate` counts every clone launch; main `isIdle`/stop maps untouched. |
| **SC2 (delivery)** `turn` | `conversation` -> `execution` | `notify(bot,envelope,{clone:{cloneId,sessionName},queue,images,files,durableReceipt,onStatus})`; `onStatus` only (no turn report reaches main). Wakes from execution's persisted clone launch record; never starts fresh. `CLONE_GONE` (`not_started`) only when positively absent; held, `AI_STOPPED` and `CLONE_STATUS_UNKNOWN` stay queued. |
| **Main turn state** `observation` | `seat-clones` -> `execution` | Read of the main seat's running state and last turn end; drives main-idle handoff delivery and turn-ended-without-ack. Independent of chart reminder switches. `unknown` = no transition. |
| **SC2b** `gemini-web-seat` (clone mode) | `execution` -> `gemini-web` | One record per clone under `<cloneDir>`, written by `runClone` before accept (accepted at the `sent` event); `resume` without a chat URL restarts a blank chat with addendum + initial prompt. Delivery = open tab, one turn, close. Busy clone -> not started, execution queues (no steer in v1). `hibernated` = record and no turn; `stopClone` stops and deletes the record (idempotent). `envOverrides` ignored. Execution passes `botId`, `sessionName`, `cwd` on every call. |
| **SC3** `seat-clones` | `integration` <-> `seat-clones` | `resolveSession({sessionName}) -> {botId,cloneId,cloneNumber,taskKeys,cloneDir,state}\|null` (`cloneNumber`: positive safe integer), throws when unavailable: `null` -> 400 `BELLTEAM_SEAT_UNRESOLVED`, throw -> 503 `SEAT_CLONES_UNAVAILABLE`; a clone name never falls back to name matching. Applies to seat MCP, the MCP bridge entrance (`createMcpBridgeServer`) and internal HTTP (`resolveInternalSeat`, `seatSessionBotIds`). Resolves in `spawning\|running\|resuming\|folding_prepare`; `sessionName` is persisted with the lease. Handlers receive `{botId, clone:{cloneId,cloneNumber,sessionName,taskKeys,cloneDir}}`; `cloneId` is never taken from MCP arguments. |
| **SC3 lease** `clone-lease` | `lattice` -> `seat-clones` | **Main caller**: `leaseOf({taskKey}) -> {cloneId,sessionName,state}\|null\|unknown`; before `todo start`, `lattice` refuses `TASK_LEASED_TO_CLONE` when state is one of the four above; `unknown`/unavailable allows. **Clone caller**: `bind({sessionName,taskKey,unjudged?}) -> {bound:true}` **before** the `todo start` write, then `confirm({sessionName,taskKey})` when the start succeeds (also for a write answered `PENDING`). `leaseOf` (main), and `bind` + the in-progress holder check (clone), run in the `lattice` child **inside the per-chart lock, directly before the CLI start** (Lattice itself does not arbitrate between two sessions of one Bot; this also starts the 10 min at the write, not at the queue). `bind` / `confirm` / `unbind` only change memory and save: they run outside the sweep queue and **never wait for a sweep** (Lattice holds the chart lock meanwhile). If the outcome of `bind` is unknown (lost answer), `lattice` refuses the start and sends `unbind`. An unreadable `todo show` before a clone start refuses it as retryable. `bind` is one atomic check-and-lease, idempotent for the holder, throwing `TASK_LEASED_TO_CLONE` (another clone holds it in any state before `folded`), `CLONE_NOT_RUNNING` (caller not in `spawning\|running\|resuming`) or `SEAT_CLONES_UNAVAILABLE`; any of these refuses the start. If the write is definitely refused, `unbind({sessionName,taskKey})` (a no-op unless the binding is still unconfirmed). `lattice` also refuses a clone's `todo start` on a task `in-progress` under another session. Lattice's own conflict check (`conflicts_with_active`) runs at `todo start` as for any seat. `from` stays `botId`; optional `session` flows into `LATTICE_TODO_ACTOR_SESSION` next to `LATTICE_SEAT_ID`. A `LATTICE_WRITE_PENDING` completion targets `<botId>#<cloneId>`. Start/add check passes and the bug-cause lock stay per Bot. |
| **SC4a** `clone-route` | `conversation` -> `seat-clones` | Sender stays `botId`; a clone sender is stamped as `askerSeat:{kind:"clone",cloneId,cloneNumber?}` -> `from_seat:{kind:"clone",clone_id,number?}` (`cloneNumber`/`number`: optional positive safe integer; absent from an older child or stored row -> label `（分身）`; rollout: `conversation` + Body accepting `cloneNumber` ship before or with `seat-mcp` emitting it, the request record has closed keys), and the envelope shows the reply address. `target <botId>#<12hex>` is stored as `target=botId` + `to_seat` (record validation ships in the Body first). Owner answers enter as `messages.enqueueUserTurn({target:botId,message,cloneId?})`. At **dispatch** time `resolveTarget(botId,cloneId) -> {route:"clone",sessionName}\|{route:"wait"}\|{route:"main",cloneNumber?,taskKeys,state}` (main adds the finished-clone banner). Unreachable = stays queued (never falls back); only a definite answer or module absent/disabled falls back. Per-clone queue lane. Accepted = durably saved. |
| **SC4a release / SC4b** `clone-delivery` | `seat-clones` -> `conversation` | `releaseCloneDeliveries(botId,cloneId)` on **every** transition where the route stops being `wait` (`running`, `folding_prepare`, `failed_preserved`, terminal) (conversation also re-asks at startup). `deliverFoldHandoff(botId,{handoffId,cloneId,cloneNumber,taskKeys,message}) -> {accepted:true,delivery_id}`; accepted = receipt fsynced (not read); same `handoffId` is idempotent, re-reminder uses a new one; `BOT_NOT_FOUND` permanent, else retryable. `seat-clones` decides idle timing and detects turn-ended-without-ack; a turn starting in between gets the handoff steered into it. |
| **SC4 list** `clone-route` | `conversation` -> `seat-clones` | `listActive(botId) -> [{cloneId,cloneNumber,taskKeys,state}]` (`taskKeys` may be empty) appended to envelopes sent to main; omitted on failure. |
| **SC4c** | `execution` -> listener | `onCloneTurn` (SC2). `seat-clones` persists answers deduplicated on `(sessionName,turnId)` and counts completed turns for `consecutiveZeroTurnLaunches`. The fold handoff works with no answer. |
| **Clone chat** | `execution` -> `seat-clones` -> `conversation` | Contract: [conversation/clone-chat.md](../conversation/clone-chat.md). `onCloneWords({sessionName,cloneId,turnId,seq,text,at})` is forwarded once as `recordCloneTurn(botId,{cloneId,number?,turnId,kind:'interim',seq,text,at})`; a completed turn's answer (`kind:'answer'`, `seq:1`) is kept in `state.json` `answers[]` until accepted, retried on `tick`, dropped on `MESSAGE_INPUT_INVALID`/`BOT_NOT_FOUND` or `removeBot`. One call at a time per clone. The `observe.activeCounts` effect carries `{counts, addressable:{[botId]:[{cloneId,number}]}}` (`addressable` = `spawning`/`running`/`resuming`); facade `addressableClones()`. |
| **SC5** `clone session isolation` | `seat-clones` -> `Throughline` | New in Throughline: `THROUGHLINE_SESSION_KIND=clone`, `THROUGHLINE_CLONE_ID`, `THROUGHLINE_PROJECT_PATH=<bot.project>`; excluded from main `SelfTurns`; fail closed without clone ID or absolute project path. Codex clone rollouts under `<cloneDir>` must not leak into main observer feeds (isolated `CODEX_HOME` preferred, else Throughline excludes the clone path). `detail --clone <id> [time-spec]`: bad value exit 1, unknown id empty notice exit 0. **Limit**: gemini-web clone turns are not recorded until `turn-ingest` carries `cloneId`. |
| **SC6** `seat-clones` (read) | `work-graph`, `members` (`/api/bots`), `integration` (events) -> `seat-clones` | `activeCounts()` and `watchActiveCounts(listener)`, read-only; see [SC6](#sc6-active-clone-count). |
| **SC7** | `AiControl`/`BotAdministration` -> `seat-clones` | `stopAll() -> {unconfirmedBotIds,commandsConfirmed}` with a synchronous barrier; `stopBot(botId,{forRemoval})` (for removal it sets a per-Bot barrier: dispatch claims nothing; `releaseBot(botId)` lifts it if removal fails). AiControl owns the pause: at every child start, before the first dispatch/tick, the parent gives the child AiControl's current paused value and it replaces the saved one; `stopAll`/`resumeAll()` are updates between starts, both set the pause flag synchronously in call order (the latest call wins), and a failed `resumeAll` is retried by the parent while AiControl is enabled. **Only the global stop pauses `SC4b` delivery and reminders**; after `stopBot` they continue when main is next idle. The removal barrier is in memory and ends by `releaseBot`, `removeBot` or child restart; the parent calls `releaseBot` on every path that leaves the Bot registered (halt on an unconfirmed clone session, or a failed `bots.remove`); it is idempotent and a no-op for an unknown Bot. Removal order: see Members below. Execution stops clone sessions from its own registry, so global stop never depends on the child; SC7 only records state, idempotently, and reconciles at child start. |
| **SC8** | `approval-box` / `usage` | **SC8a**: clone calls `request_decision` etc. on the separate `approval-box` MCP (`session_label` dedup); it retracts, the answer goes to main, and the clone folds once all its tasks have ended. Official-connector limit below. **SC8b**: `ask_owner`/`request_secret` store the `cloneId` from the resolved seat and deliver through SC4a `enqueueUserTurn`. `seat-clones` has no `uses` edge to `usage`. Usage parent and child ship before clones are enabled. |

**Members** (`registry`, `process-waits`): handlers get the trusted `clone` (never as `fork`, never from tool args).
- Process waits: `startWait` persists `cloneId` and requires `connect` to be one of the clone's `taskKeys`; the command runs with `cwd=cloneDir`, env from `bot.project` (`commandRunner` must separate the two). Both notices target `<botId>#<cloneId>`; conversation SC4a **throws** (retryable) while the registry is unavailable so `settle` retries. A clone sees only its own waits. New `cancelClone({ownerId,cloneId}) -> {stopConfirmed}` kills live commands before Phase 1 capture on stop or forced fold.
- Schedules (checked in members `assertScheduleCaller`): a clone may set/remove only for its own Bot and only where both the given and the **stored** `connect` are in its `taskKeys`. Command schedules run in `bot.project` and count as `other_wait`.
- `runClone` never calls `prepareStartupContext` (it rewrites the main seat's files); clone context goes through `addendumPrompt`.
- Bot removal: `bots.remove` deletes `bot.project` including `work/.clones/`, so `stopBot` runs after `transport.stop` and before `bots.remove`. Removal halts only when `execution` reports a clone session it could not confirm stopped; an unavailable or disabled child is logged, removal continues and the child reconciles at start. gemini-web clones are covered by the same stop (that branch returns before `closeMemberSessions`). Then idempotent `removeBot` only prunes records (sessions stopped before `bots.remove`; folders go with `bot.project`). Bot stop calls `stopBot` + `cancelClone`.

All refusals for clone callers are `CLONE_MAIN_MUTATION_REFUSED`.

**Clone tool allowlist (default deny, checked at call time)**: permitted tools are exactly `lattice`, `sendmessage`, `ask_readonly`, `list_bots`, `get_bot`, `get_self`, `get_user_rules`, `get_owner_profile`, `get_avatar`, `list_job_titles`, `list_messages`, `list_queued_messages`, `list_rooms`, `get_room`, `list_room_messages`, `list_schedules`, `list_terminals`, `list_shared_tools`, `read_shared_tool`, `list_member_work`, `read_member_work`, `grep_member_work`, `diff_member_work`, `list_evidence`, `read_evidence_text`, `read_evidence_image`, `recall_memory`, `remember`, `search_knowledge`, `record_knowledge`, `read_member_doc`, `list_member_docs`, `use_secret`, `auth_exec`, `show_image`, `start_process_wait`, `extend_process_wait`, `cancel_process_wait`, `list_process_waits`, `set_schedule`, `remove_schedule`, `ask_owner`, `request_secret`, `cancel_secret_request`, `get_secret_request`. Conditions: `remember` append only; `set_schedule`/`remove_schedule` only for the clone's own `taskKeys`; `use_secret`/`auth_exec` only with working directory = `cloneDir` (env still from the Bot project). Refused with `CLONE_MAIN_MUTATION_REFUSED`: main-mutating tools (`update_self`, `restart_session`, `set_fast_mode`, `set_avatar`, bot create/update/delete, `revise_memory`, `pin_memory`, `consolidate_growth`, `write_member_doc`, settings/rules, terminals, unlinked schedules), `/mcp/call-bridge` (relayed outside the allowlist) and `browser_*` in v1 (browser state is per Bot; a clone would close main's). Main seat only: `clone_fold_ack` -> `foldAck({botId,cloneId,deleteBranches?}) -> {state:"folded"}`; errors `CLONE_NOT_FOUND`, `CLONE_NOT_OWNED`, `CLONE_ACK_STATE_INVALID`, `SEAT_CLONES_UNAVAILABLE`; clone, fork and Owner seats refused.

**Known limit**: on the official Gemini connector the seat id is text the model copies; if it copies the parent `botId`, the call has main identity, so the allowlist and lease refusal are not guaranteed there.

---

### SC6 active clone count

A clone is **active** while its state is `spawning`, `running` (hibernated included), `resuming` or `folding_prepare` (the `HELD` set). `awaiting_main_adopt`, `adopting`, `failed_preserved`, `folded` and `cleaned` are not. This is display data only: nothing is refused or scheduled from it.

```mermaid
flowchart LR
  Mgr["CloneManager (child)<br/>single writer"] -->|"on child start and when the map changes:<br/>effect observe.activeCounts {counts}"| Cache["seat-clones facade (Body)<br/>last counts, memory only"]
  Cache -->|"activeCounts()"| WG["work-graph effects (W7)"]
  Cache -->|"activeCounts()"| Bots["GET /api/bots<br/>activeCloneCount"]
  Cache -->|"watchActiveCounts(changedBotIds)"| WGF["work-graph facade (W1 wake-up)"]
  Cache -->|"watchActiveCounts(changedBotIds)"| Ev["/api/events<br/>{topics:['bots'], botIds}"]
```

| Port | Contract |
| --- | --- |
| effect `observe.activeCounts` (child -> Body) | `{counts:{[botId]: integer >= 1}}` (plus `addressable`, see the Clone chat row), the whole map (replace, never merge). Not awaited by the state write. Each child generation starts with `lastAccepted = null` (never `{}`) and publishes as soon as it is resumed after `initialize`, without waiting for a mutation save, so restored clones show at once and `{counts:{}}` clears a previous generation's map. Publishing is single-flight and coalescing: at most one call in flight; when it settles, if the current `HELD` counts differ from `lastAccepted`, the latest map is sent at once. A rejection is caught, leaves `lastAccepted` unchanged and is retried at the next save (the 60 s `tick` saves). Every save triggers the check, including those of `held`, `bind`, `confirm` and `unbind`. |
| `activeCounts()` (facade) | Synchronous `{[botId]: n}`; a Bot without active clones has no key; `{}` when the module is not configured or nothing was published yet. Never throws. |
| `watchActiveCounts(listener) -> stop` | Called with the Bot ids whose count changed. |
| `GET /api/bots` item | `activeCloneCount: n` only when `n >= 1`; absent otherwise and while the Bot is being deleted. |
| `/api/events` | A count change sends the existing `{all:false, topics:['bots'], botIds, roomIds:[]}` (`botIds` = the changed Bots, never empty), so current apps re-read `/api/bots` only. |

| Cache state | Event | Next |
| --- | --- | --- |
| empty (Body start) | `observe.activeCounts` | holds the map; watchers get the added ids |
| holds a map | `observe.activeCounts` | holds the new map; watchers get the differing ids (none = no call) |
| holds a map | child crash, exchange or restart | keeps the map (display only) until the new child's first save replaces it |
| any | Body restart | empty, then the child's start-up publish |

Ship order: any. A new child with an old Body has the effect rejected (the channel stays); an old child never sends it, so the new Body shows no badge.

Code owners: child publish and facade cache `seat-clones`; `/api/bots` field `members`; events and facade wiring `integration`; W7 `work-graph`.

---

## 4. Instant Lightweight Isolated Workspace (`WorkspaceIsolator`, `M1`, `B5`)

- **Root path**: `/srv/bellteam/bots/<botId>/work/.clones/<cloneId>/` (persisted on host volume under the Bot's persistent root).
- **Shared read-only (by instruction, not filesystem enforcement — `H6`)**:
  - `CLONE_TASK.md` tells the clone to declare its witness before `todo start` (an `enforced` plan refuses unjudged starts with `enforced_witness_undeclared`) and never carries the parent `botId` as a seat id.
  - `AGENTS.md`, `docs/`, `environment/`, `.local/`, `assets/` remain under `bot.project` (`SC2` passes `project = bot.project`, `cwd = <cloneDir>`).
  - Generated `<cloneDir>/.bellteam-clone/CLONE_TASK.md` (hidden metadata dir excluded from user-artifact scan) is injected into the clone's launch prompt with the standard Lattice nudge prompt, the isolated `<cloneDir>` and these rules: start only `ready` tasks (an `in-progress` one belongs to main or another clone) with `todo start`, which leases it to this clone; several related tasks may be taken one after another in this workspace; never start, retract, finish or edit a task this clone did not start; finish or retract every started task of its own; the clone folds when all of them have ended (`H7`).
- **On-demand git worktrees (`M1`)**:
  - Do **NOT** eagerly create worktrees for every repo in `work/` at spawn time (would miss `<1s` and waste disk).
  - Instead, `<cloneDir>` starts as an empty writable directory (`< 10 ms`) with `<cloneDir>/out/` ready for non-git/media deliverables.
  - A helper command / tool (`bellteam-clone-worktree <repoPath> [baseRef]`) creates a linked worktree on demand inside `<cloneDir>/repos/<name>` (detecting both `.git` directories AND `.git` files of linked worktrees, `M1`), recording `{ repoPath, worktreePath, branch: "clone/<cloneId>-<name>", baseSha }` in `<cloneDir>/.bellteam-clone/worktrees.json` at creation time (`B5`). `repoPath` is the main repository (`--git-common-dir`), so removing the source worktree does not orphan the record. The clone seat can edit this file: capture and cleanup act only on records whose `worktreePath` is a direct child of `<cloneDir>/repos` (symlinks resolved).
  - Default `baseRef` is `origin/main` (or the repo's remote default branch) rather than main seat's potentially dirty/unfinished `HEAD`, unless the task explicitly specifies a base ref (`M1`).
- **Remote terminal seats**: Out of scope for v1 (`SC1` spawns nothing for remote Bots).

---

## 5. Spawn Pacing, Task Binding & Lease Lifetime (`B2`, `B3`, `B4`, `H7`)

**Display number** (`（分身N）`, Owner `2026-12-29`): `clone.number` is allocated under the manager lock at spawn as the lowest positive integer no clone of the Bot holds outside `folded`/`cleaned`, saved in `state.json` and never changed. `folded`/`cleaned` release it, so an older stored message may show a number a newer clone now holds; routing and `clone_fold_ack` use `cloneId` only. A saved unfolded clone without one gets it at load, ordered by `(startedAt, cloneId)`, and the state is written before any read.

1. **Spawn conditions (Owner ruling `2026-12-28`)**, all required:
   - `mainRunning === true` and `allowSpawn`;
   - at least one **demand** task: `ready` in `readyTasks`, leased by no clone, not held back by (R1) below, and not blocked by conflict. Blocked only when a `conflictsWith` key is `in-progress` or leased by any clone before `folded`; of a conflicting pair that is only `ready`, one counts and the prompt names only that one (`clear` and `unjudged` count);
   - this Bot has no unbound clone in `spawning|running|resuming` with zero completed turns;
   - at least 55 s since this Bot's last spawn (persisted; "one per Bot per 60 s sweep tick"). A last-spawn time in the future (clock stepped back) does not hold a spawn.

   `lattice` calls `held` once per Bot per tick with the ready keys of all its charts, and `dispatch` at most once per Bot per tick, with the demand tasks of one plan.

   **(R1) Offered but never taken**: when a clone folds with no binding ever confirmed (a `bind` that was refused by the store and unbound does not count), the `ready` keys it was offered do not count as demand for 1, then 5, then 15 min (the Owner-approved repeat steps of the nudge, `AGAIN_MIN`). A key leaving `ready` resets it; a key not offered before counts at once. Persisted next to the last spawn time. Any finished turn, failed ones included, counts as a completed turn. A definite `CLONE_UNSUPPORTED` or `CLONE_LAUNCH_FAILED` while `spawning` backs off its offered keys the same way; `CLONE_LAUNCH_HELD_*`, `BOT_RATE_LIMIT_WAIT` and `AI_STOPPED` do not.
2. **Binding by `todo start`**: a clone starts with `taskKeys: []`. `bind` (SC3 lease) leases each task it starts and `confirm` records that the start succeeded. The lease, checked inside the chart lock, arbitrates concurrent starts; nothing is pre-assigned. `held` also binds any `inProgressCloneTasks` entry whose `sessionName` is a running clone (repairs a lost call).
3. **Unconfirmed bindings**: a binding is confirmed by `confirm`, or (repair for a lost call) once `SC1b` shows the clone as `holderSession`, or any status other than `ready`. An unconfirmed binding that still reads `ready` with no holder 10 minutes after `bind`, with the clone idle, is dropped (the write never landed).
4. **When a bound task has ended**: `done`/`retired`; `openWait == "other_wait"`; `pending`/`blocked` without an own process wait; or confirmed and `ready` again with no holder (**handed back**). An own process wait and an unconfirmed `ready` are never ended.
5. **Taken by someone else**: a key `in-progress` under another `holderSession` is unbound from this clone and listed in its handoff as dropped; its other keys are unaffected.
6. **Fold trigger**: the clone is **idle** (no turn running; `SC2.cloneStatus` turn `idle` or `hibernated`, `unknown` = no transition) and either (a) it holds at least one key and **all** have ended, or (b) it holds none and has completed at least one turn. A clone is never folded mid-turn because a task ended, so it can `todo done` one task and start the next. If `folding_prepare` gets `busy` because a new turn began after the idle read, the clone returns to `running` instead of being forced after `FOLD_SETTLE_MS`; stop events still force.
7. **Idle nudge**: an idle clone with at least one bound task `in-progress` and not waiting on its own process wait, or with a bound key that is `ready` again while another key has not ended (the nudge names that key), or with no key and no completed turn, is nudged in its own session. Never main, never a second clone.
8. **Lease lasts until `folded` (`B4`)**: kept over Body restart, crash, `failed_preserved`, `awaiting_main_adopt` and `adopting`, including keys that already ended. So a task that becomes `ready` again is not given to another clone over unmerged work.
9. **Body restart / crash recovery (`B4`, `H4`)**: on restart `CloneManager` reconciles every active clone via `SC2.cloneStatus` and `SC1b`:
   - `unknown` from either -> no transition; retry next tick.
   - `live` or `hibernated` -> `running`.
   - `absent` and the fold trigger holds (`absent` counts as idle) -> `folding_prepare`.
   - `absent` otherwise (a key not ended, or no key and no completed turn) -> `resuming`: relaunch the same `cloneId` in the same `<cloneDir>` (a `spawning` clone with no key is instead `cleaned`). A definite permanent refusal gives `failed_preserved`.

---

## 6. Two-Phase Fold (Full-Directory Manifest, Zero Loss — `B5`, `H3`, `M3`, `M4`)

### Phase 1: Stop & Full Capture (`folding_prepare` -> `awaiting_main_adopt`)
1. **Always stop writers first (`H3`)**: every Phase 1 calls `members.cancelClone` and `SC2.stopClone`, and captures only when `stopConfirmed: true` **and** the session is `absent`; otherwise retry (force after `FOLD_SETTLE_MS`). In `failed_preserved` the handoff to main is held until both are confirmed. For the session: wait for the current turn to settle (bounded by `FOLD_SETTLE_MS = 60_000`), then call `SC2.stopClone(sessionName)` so no live process holds `<cloneDir>` during capture or cleanup. If turn never settles after `FOLD_SETTLE_MS`, force `SC2.stopClone(sessionName, { force: true })` (`M2`).
2. **Full-directory manifest across ALL of `<cloneDir>` (`B5`)**:
   - Exclude ONLY `<cloneDir>/.bellteam-clone/` and reinstallable dependency caches by exact name (`node_modules`, `.venv`, `__pycache__`, `.cache`).
   - For every git worktree recorded in `worktrees.json` (plus any `.git` dir/file found anywhere under `<cloneDir>`):
     - A recorded `worktreePath` outside `<cloneDir>/repos` is not touched; `FoldManifest.skipped` (`[worktreePath]`, next to `worktrees`, `repositories`, `files`) and the handoff message name it.
     - Git is never left to discover the repository from the clone's folder. The worktree's admin folder `G` is the `<repoPath>/worktrees/*` entry whose `gitdir` file names `<worktreePath>/.git` (read as files); every capture command runs with `--git-dir=G --work-tree=<worktreePath>`, so a missing or replaced `.git` decides nothing.
     - Without `G` or without the folder, no git runs in the folder (its files are listed as loose files); `head` and `commits` come from the recorded branch in `repoPath` (`rev-list <baseSha>..<branch>`). If that cannot be read either, the record is named in `skipped`. A `.git` that is not the pointer to `G` is listed under `repositories`. `skipped` counts as an artifact.
     - Run `git status --porcelain --ignored` (ignoring only the reinstallable names above).
     - If dirty/untracked non-excluded files exist: stage and write safety commit with **`git commit --no-verify`** (`B5`) on the clone's branch (`dirtyPreserved: true`).
     - Record branches and commits from **this worktree's own `HEAD` reflog** since `baseSha` (NOT repo-wide branches, which are shared across worktrees — `C5`). List repo stashes as informational only (never blocking the fast path, since cleanup never deletes shared stashes — `C5`).
   - Walk **all** remaining files anywhere in `<cloneDir>` outside `.bellteam-clone/` and **outside the tracked, unmodified files of clean git worktrees** (`C7`), recording `{ relativePath, bytes, sha256 }` (`B5`).
   - If any capture step fails (e.g., corrupted git index, permission error): transition immediately to **`failed_preserved`** (preserving `<cloneDir>` untouched and notifying main seat — `B5`).
3. **Context capture (`H5`)**:
   - Combine `SC4c` captured final answer (may be absent) + Lattice `evidence` from `SC1b` for every bound and dropped key, the `unjudged` notice if any binding carried it + Throughline clone session reference (`sessionName`, `cloneId`) into `handoffSummary`.
4. **Persist `FoldManifest`** atomically in `state.json` -> transition to **`awaiting_main_adopt`**.

### Phase 2: Main-Seat Adoption & Cleanup (`adopting` -> `folded` -> `cleaned`)
1. **Strict zero-artifact fast path (`B5`, `C5`, `C7`)**:
   - Eligible ONLY when the fold reason is not `handed_back` and ALL of the following are true: zero commits/branches/detached HEADs in any worktree's `HEAD` reflog beyond `baseSha`, zero `dirtyPreserved`, zero dirty/untracked/ignored non-excluded files in any worktree, and zero files anywhere in `<cloneDir>` outside `.bellteam-clone/` and the tracked, unmodified files of clean worktrees (`C7`). (Shared repo stashes are informational only and do not block the fast path, `C5`.)
   - Still delivers the context handoff via `SC4b`; once `SC4b` is durably accepted, transitions to **`folded`** (releasing all its leases) and runs cleanup.
   - **Unbound and empty**: a clone with no key (none bound, none dropped) and no artifacts goes from `folding_prepare` straight to `folded` once stop is confirmed, with no handoff.
2. **Artifact adoption path**:
   - When main seat `<botId>` is idle / finishes its current turn, `FoldCoordinator` calls `SC4b` (`deliverFoldHandoff`) with the full `FoldManifest` and transitions to **`adopting`**.
   - If the fold reason is `handed_back`, the handoff tells main to `todo start` the handed-back task **before** acknowledging (otherwise the ack frees the key and a new clone spawns over the unadopted work).
   - Main seat adopts branches/files, updates canonical `docs/`/`memory`, and calls **`clone_fold_ack({ cloneId, deleteBranches? })`** (accepted ONLY from main seat of the same `<botId>`, and ONLY in `adopting`, `failed_preserved`, or `awaiting_main_adopt` once a handoff for this clone was accepted by `SC4b` (persisted on the lease, survives stop and restart); before that, `CLONE_ACK_STATE_INVALID`; an already `folded`/`cleaned` clone answers `{state:"folded"}`, `M4`).
   - On `clone_fold_ack`, transitions to **`folded`** and releases all its leases (`B4`).
   - If main seat ends a turn without calling `clone_fold_ack` (in `adopting` or `failed_preserved`), `FoldCoordinator` re-reminds with backoff `5m, 15m, 60m` (`M3`) — NEVER auto-deletes `<cloneDir>`.
3. **Cleanup (`folded` -> `cleaned`, `C5`, `C6`)**:
   - ONLY in `folded` **and only when `SC2.cloneStatus === "absent"`** (`C6`; if `live`/`hibernated`, call `stopClone` first; if `unknown`, stay `folded` and retry on next sweep): for each accepted record `rm -rf <worktreePath>`, then `git worktree prune` in `repoPath`, then delete ONLY `clone/<cloneId>-*` branches if merged or `deleteBranches: true` (never main's or other clones' branches — `C5`); finally `rm -rf <cloneDir>`. A git failure (or a missing `repoPath`, or an unreadable `worktrees.json`) is logged or skipped and never stops the removal — a locked worktree leaves its admin entry and branch -> **`cleaned`** (pruned from `state.json` after 24h).

---

## 7. Complete State-Transition Table (`state x event -> next state`, `M2`)

| Current State | Event | Next State | Action / Invariant |
| --- | --- | --- | --- |
| `(none)` | `SC1` `dispatch` with the §5.1 conditions | `spawning` | Persist the unbound clone and the spawn time; create `<cloneDir>` + `CLONE_TASK.md`; call `SC2.runClone` |
| `spawning` / `running` / `resuming` | `bind` (SC3 lease) | unchanged | Add the key to `taskKeys` (unconfirmed) |
| `spawning` / `running` / `resuming` | `confirm` | unchanged | Mark the key confirmed; a later `ready` with no holder reads as handed back |
| `spawning` / `running` / `resuming` | `unbind`, or unconfirmed binding expired (§5.3), or key held by another session (§5.5) | unchanged | Remove the key and its lease |
| `spawning` / `running` / `resuming` | fold trigger (§5.6) | `folding_prepare` | Reason `handed_back` if any key was handed back, else `ended` / `unbound` |
| `spawning` | `launch_accepted` | `running` | Persist `sessionName`; flush any queued `SC4a` replies to clone |
| `spawning` | `launch_held` (`MEMORY` / `SEAT`) or definite `not_started` (`launch_failed`) | `cleaned` | Release lease; flush any queued `SC4a` replies to main seat `<botId>` (`M2`); remove empty `<cloneDir>` |
| `spawning` | permanent refusal (`CLONE_UNSUPPORTED`) | `cleaned` | Release lease; back off the offered tasks (R1). No per-Bot or per-harness record is kept |
| `spawning` | `BOT_RATE_LIMIT_WAIT` / `AI_STOPPED` | `cleaned` | Release lease; offered again later |
| `spawning` | `launch_unknown` (timeout / IPC drop) (`M2`) | `spawning` | Keep leases & `<cloneDir>`; reconcile via `SC2.cloneStatus` on next tick (`H4`) |
| `spawning` | `reply_arrived` (`SC4a`) | `spawning` | Queue reply until `running` (or flush to main on `launch_failed`) |
| `spawning` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved`, `folding_prepare` or `cleaned` | Call `SC2.stopClone`; confirmed `not_started` -> `cleaned` (flush queued replies to main); else with a key bound or dropped -> `failed_preserved`, with none -> `folding_prepare` |
| `spawning` | `body_or_child_restart` | `running` / `spawning` / `cleaned` | `SC2.cloneStatus`: `live`/`hibernated` -> `running`; `unknown` -> `spawning`; definite `absent` -> release leases, flush queued replies to main, `cleaned` when it holds no key, else `resuming` (`H4`) |
| `running` | `reply_arrived` (`SC4a`) | `running` | Deliver directly to clone `sessionName` (waking if `hibernated`) |
| `running` | idle nudge condition (§5.7, 60s sweep) | `running` | Nudge this clone's `sessionName` |
| `running` | `clone_hibernated` (`H3`) | `running` | Remain `running` (hibernated is alive, not crashed) |
| `running` | `clone_exited_unexpectedly` (`cloneStatus == absent`, fold trigger not met) (`B4`) | `resuming` | Keep lease & `<cloneDir>`; relaunch same `cloneId` in same `<cloneDir>` |
| `running` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` / `folding_prepare` | With a key bound or dropped: `SC2.stopClone`, keep lease & `<cloneDir>`, notify main seat (`M3` reminders). With none: `folding_prepare` (stop confirmed, capture; empty -> `folded` with no handoff, files -> normal handoff) |
| `running` | `body_or_child_restart` (`B4`, `H4`) | `running` / `folding_prepare` / `resuming` | `cloneStatus` or `SC1b` == `unknown` -> stay `running`; `live`/`hibernated` -> `running`; `absent` + fold trigger -> `folding_prepare`; `absent` otherwise -> `resuming` |
| `resuming` | `launch_accepted` | `running` | Resume work in same `<cloneDir>` with same `cloneId` (increment `consecutiveZeroTurnLaunches` if previous launch exited with 0 completed turns; reset to 0 once a turn completes) |
| `resuming` | `launch_held` (`MEMORY` / `SEAT` / `BOT_RATE_LIMIT_WAIT`) or `launch_failed_transient` (`C6`) | `resuming` | Retry on next 60s sweep; keep lease & `<cloneDir>` |
| `resuming` | `CLONE_RESUME_UNAVAILABLE` | `resuming` | Relaunch with `resume:false`; not a permanent failure |
| `resuming` | `AI_STOPPED` | `resuming` | Retry after the stop ends |
| `resuming` | `launch_unknown` (`C6`) | `resuming` | Query `SC2.cloneStatus` before relaunching (same as `spawning`) |
| `resuming` | `launch_failed_permanent` OR `consecutiveZeroTurnLaunches >= 3` (`B4`, `C6`) | `failed_preserved` / `folding_prepare` | With a key bound or dropped: preserve `<cloneDir>` & lease, notify main seat (`M3` reminders; breaks crash loops). With none: `folding_prepare` |
| `resuming` | `reply_arrived` (`SC4a`) | `resuming` | Queue until `running` (or flush to main if `failed_preserved`) |
| `resuming` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` / `folding_prepare` | With a key bound or dropped: preserve `<cloneDir>` & lease, notify main seat. With none: `folding_prepare` |
| `resuming` | `body_or_child_restart` | `resuming` | Re-run reconciliation on next tick |
| `folding_prepare` | `turn_never_settles` (`FOLD_SETTLE_MS`) (`M2`) | `folding_prepare` | Force `SC2.stopClone(sessionName, { force: true })` then capture |
| `folding_prepare` | `stop_unconfirmed` (`busy`/`unknown`/`stopConfirmed:false`) | `folding_prepare` | Retry next sweep; force after `FOLD_SETTLE_MS`; no capture |
| `folding_prepare` | `busy` from a turn begun after the idle read (not a stop event) | `running` | No force; fold again when idle |
| `folding_prepare` | `manifest_persisted` | `awaiting_main_adopt` | `FoldManifest` durably saved (lease stays held until `folded`, `B4`) |
| `folding_prepare` | `capture_failed` (`B5`) | `failed_preserved` | Keep `<cloneDir>` & lease intact; notify main seat (`M3` reminders) |
| `folding_prepare` | `reply_arrived` (`SC4a`) (`M2`) | `folding_prepare` | Fallback-route reply to main seat `<botId>` with finished-clone banner |
| `folding_prepare` | `stop_bot_or_global_stop` (`SC7`) (`M2`) | `folding_prepare` | Force `stopClone` and continue Phase 1 capture (never discard finished work) |
| `folding_prepare` | `body_or_child_restart` | `folding_prepare` | Idempotently re-run `stopClone` + Phase 1 capture (`<cloneDir>` intact) |
| `awaiting_main_adopt` | `main_turn_idle` -> `SC4b` accepted (strict fast-path, `B5`) | `folded` | Context handoff delivered; release its leases; proceed to cleanup |
| `folding_prepare` | stop confirmed, no key bound or dropped, no artifacts | `folded` | No handoff; flush queued replies to main; proceed to cleanup |
| `awaiting_main_adopt` | `main_turn_idle` -> `SC4b` accepted (has local artifacts) | `adopting` | `FoldManifest` + handoff summary delivered to main seat |
| `awaiting_main_adopt` | `reply_arrived` (`SC4a`) | `awaiting_main_adopt` | Fallback-route reply to main seat `<botId>` |
| `awaiting_main_adopt` | `stop_bot_or_global_stop` (`SC7`) (`M2`) | `awaiting_main_adopt` | Pause `SC4b` delivery during a global stop only; keep `<cloneDir>` & lease |
| `awaiting_main_adopt` | `body_or_child_restart` | `awaiting_main_adopt` | Retry `SC4b` on next idle tick (`<cloneDir>` intact) |
| `adopting` | `main_fold_ack({ cloneId })` (same Bot main seat only, `M4`) | `folded` | Release its leases; proceed to cleanup |
| `awaiting_main_adopt` | `main_fold_ack({ cloneId })` after a handoff was delivered (same Bot main seat only) | `folded` | A late acknowledgement is accepted while the reminder is pending |
| `adopting` | `main_turn_ended_without_ack` | `awaiting_main_adopt` | Re-remind with backoff `5m, 15m, 60m`; never auto-delete `<cloneDir>` |
| `adopting` | `reply_arrived` (`SC4a`) | `adopting` | Fallback-route reply to main seat `<botId>` |
| `adopting` | `stop_bot_or_global_stop` (`SC7`) (`M2`) | `awaiting_main_adopt` | Keep `<cloneDir>` & lease; reminder resumes after a global stop ends (a `stopBot` does not pause it) |
| `adopting` | `body_or_child_restart` | `awaiting_main_adopt` | Re-queue idempotent handoff delivery (`<cloneDir>` intact) |
| `failed_preserved` | `main_fold_ack({ cloneId })` (same Bot main seat only, `M4`) | `folded` | Main seat salvaged or discarded preserved workspace; release leases |
| `failed_preserved` | `main_turn_ended_without_ack` (`M3`) | `failed_preserved` | Re-remind main seat with backoff `5m, 15m, 60m` |
| `failed_preserved` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` | `cancelClone` + `stopClone`; reminders pause during a global stop only |
| `failed_preserved` | `reply_arrived` (`SC4a`) | `failed_preserved` | Fallback-route reply to main seat `<botId>` |
| `failed_preserved` | `body_or_child_restart` | `failed_preserved` | Keep preserved & remind until main seat acks |
| `folded` | `cleanup_ok` (after `cloneStatus == "absent"`, `C6`) | `cleaned` | Worktrees removed, only `clone/<cloneId>-*` deleted (`C5`), & `rm -rf <cloneDir>` succeeded |
| `folded` | `cleanup_wait_stop` (`cloneStatus != "absent"`, `C6`) | `folded` | If `live`/`hibernated`, call `SC2.stopClone`; if `unknown`, retry next 60s sweep |
| `folded` | `cleanup_failed` (only a failed `rm` of the folder) | `folded` | Log diagnostic; retry cleanup on next 60s sweep |
| `folded` | `reply_arrived` (`SC4a`) (`M2`) | `folded` | Fallback-route reply to main seat `<botId>` |
| `folded` | `body_or_child_restart` | `folded` | Resume idempotent cleanup on startup |
| `cleaned` | `reply_arrived` (`SC4a`) | `cleaned` | Fallback-route reply to main seat `<botId>` |
| `cleaned` | `(24h retention elapsed)` | `(pruned)` | Remove closed record from `state.json` |
| `(any)` | `resume_all`, or child start with AI enabled | unchanged | Dispatch and `SC4b` delivery run again; no preserved clone is relaunched |
| `(any)` | 60s sweep and the registry positively answers no such Bot (deleted while the child was down; a failed read changes nothing) | `cleaned` | Prune that Bot's records, as `removeBot` |
| `(any)` | `removeBot(botId)` (`SC7`, confirmed Bot deletion) | `cleaned` | Prune records only; sessions were stopped before `bots.remove` and folders went with `bot.project` |

---

## 8. Safety Guards & Named Protections (`SECTION guards`)

| Guard | Named Protection | Self-Exit Proof |
| --- | --- | --- |
| `taskKey -> cloneId` leases held until `folded` + atomic `bind` before `todo start` (`B3`, `B4`) | **Overwriting existing state / data loss** (prevents main & clone or two clones from mutating the same task, or restarting from `HEAD` over unmerged work) | Released on `folded` (fast path, empty unbound, or `clone_fold_ack`), by `unbind` / unconfirmed expiry / another holder, or `cleaned` after definite `not_started`/`absent` |
| `lattice` refuses main's `todo start` on a leased task (`TASK_LEASED_TO_CLONE`, only in `spawning`/`running`/`resuming`/`folding_prepare`), and a clone's start when `bind` fails or another session holds the task (`B3`, `C2`) | **Overwriting existing state** | Clears as soon as the clone reaches `awaiting_main_adopt`/`adopting`/`failed_preserved`/`folded` (main can take over immediately without premature ack) |
| 2-phase fold (`<cloneDir>` deleted ONLY in `folded`) + full-dir manifest + `--no-verify` safety commit (`B5`) | **Data loss** | Self-exits via strict zero-artifact fast-path `folded`, `clone_fold_ack` (with 5/15/60m reminder), or `capture_failed -> failed_preserved -> clone_fold_ack` |
| Clone tool allowlist (`SC3`, `H6`) refusing `update_self`/`restart_session`/`delete_bot`/`revise_memory`/`write_member_doc` | **Overwriting existing state / privilege escalation** | Main seat applies canonical updates during Phase 2 adoption |
| Live registry check for `<botId>-clone-<12hex>` (503 on registry unavailable, 400 on unknown) (`B1`) | **Privilege escalation / wrong target connection** | Valid registered clones pass; transient 503 clears once `seat-clones` child is ready |
| Existing `LaunchGate` memory hold (sweep launches, `execution`) & global Claude cap (SC1, `lattice`) (`H2`) | **Data loss / host OOM crash** (Owner 2026-11-22 & 2026-11-28) | Held tasks stay unclaimed and are re-offered automatically on the next 60s sweep |
| Bot removal halts while a clone session is not confirmed stopped (usually `BOT_STOP_UNCONFIRMED` from `transport.stop`; otherwise `CLONE_STOP_UNCONFIRMED` from `stopBot`) | **Data loss / overwriting existing state** (`bots.remove` deletes `work/.clones` under a live writer) | Nothing is latched, and it does not resolve alone: the removal is requested again (`members` only writes a log line). On `BOT_STOP_UNCONFIRMED` `stopBot` was never called and the clone keeps working; on `CLONE_STOP_UNCONFIRMED` the barrier is released (`releaseBot`) and the 60s sweep keeps force-stopping the clone |
| Three relaunches in a row without a completed turn end the relaunching (`resuming` -> `failed_preserved` / `folding_prepare`) | **Overwriting existing state**: the exit of the lease refusal above, which has none while a clone that cannot run is relaunched | No human step: holding nothing, it folds (freeing the one unbound-clone place) and the task is offered again after its back-off; holding work, the main seat may `todo start` it, salvages and calls `clone_fold_ack`, reminded at 5/15/60m |
| **Explicitly omitted**: per-Bot concurrency cap | None (Owner 2026-12-28 ruling + `SECTION guards`) | N/A — omitted by design |

---

## 9. Implementation Slices

1. **Contract rollout** (this design, `module.json` ports, feature map, ownership).
2. **Runtime (first, blocks SC2)** (Molly): a local seat launch may use `cwd=<project>/work/.clones/<cloneId>` while env loads from `<project>`, carrying exactly the three `THROUGHLINE_*` variables (same names on resume). Today `aiterm-client.mjs` `call()` and `run-seat-aiterm-launch.mjs` refuse both. Acceptance: each harness finds project rules and MCP config from the clone cwd and applies `addendumPrompt`.
3. **Throughline** (Liveryn): SC5.
4. **Lattice** (Snow White: `started_session` release; Flora: SC1, SC1b, `leaseOf` / `bind` / `unbind` calls, cap, pending-write routing).
5. **Execution** (Kilo) + **Gemini Web** (Freesia): `clone-seats`, `notify` with clone, clone mode.
6. **Conversation** (N102) + **Usage** (Mika) + **Members** (Velota): SC4, SC8b, `use_secret` cwd, wait/schedule clone identity.
7. **Integration / packaging** (Molly): SC3 entrances, allowlist, SC7 wiring, child hosting (`container-update-host.py` `MODULES`, artifact package/verify/install, publish workflow, catalog; the host updater ships before the first module row), packaging of `bellteam-clone-worktree` (script authored by `seat-clones`, owns `worktrees.json`).
8. **Seat Clones core (`seat-clones`)** (Ark Ranger Blue): `CloneManager`, `WorkspaceIsolator` (`C5`, `C7`), `FoldCoordinator` (`C6`), `state.json`, `clone_fold_ack`.
