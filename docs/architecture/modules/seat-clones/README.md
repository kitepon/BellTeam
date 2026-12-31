# Seat Clones (`seat-clones`) — Architecture & Public Contracts (Design v6)

- **v6 (Owner-approved Option 2, `2026-12-29 22:37-22:46 JST`, design audit CONDITIONAL_PASS with C1-C4 folded in)**: a finished clone is integrated at once, then stays unfolded in a 90 s idle standby that Lattice can reuse (§6.1). Everything marked **v6** is the delta; the rest is v5.
- **Clone authority (Owner ruling `2026-12-30 JST`)**: a clone has the same authority as its main seat; the only clone refusal is `browser_*` (§3).
- **Base status**: **Design v5** (Owner ruling `2026-12-29 19:27-19:30 JST`: a finished clone never wakes the main seat; the runtime folds and merges Lattice-verified work itself). Eternity audit at `53f3be52b`: conditional pass; C1-C10 are folded in as written, so no re-audit is needed. Sections 1-5 keep audited v4 except where they name folding. Owner: **Ark Ranger Blue (`bot-debf0bcb`, BellTeam席分身)**. Neighbor ports are hosted as in §1 "Child hosting".
- **Author**: Trony (`bot-7b140b27`, BellTeam Coordinator), `2026-12-28 JST`.
- **Owner Rulings Locked In (`2026-12-28 JST`)**:
  1. **Lattice-triggered parallelism**: Parallel clone spawning is driven exclusively by Lattice's own readiness, conflict-avoidance (`owns`/`reads`), and refactor-splitting facts — never by ad-hoc user spawn buttons or AI-initiated split tools.
  2. **Harness-agnostic**: Works across all harnesses (`claude-machine`, `codex-machine`, `codex-cli`, `antigravity-machine`, `grok-machine`, `cursor-machine`, `gemini-web`) without relying on CLI-specific `fork_from` or `write_ban`.
  3. **No per-Bot clone cap**: Do NOT add a per-Bot concurrency cap (`SECTION guards`). Existing global host safety controls — `LaunchGate` memory budget (Owner 2026-11-22) and global Claude working limit (Owner 2026-11-28, default 5, unless Owner explicitly lifts it for clones) — remain in force (`H2`).
  4. **Zero-confusion external identity**: `list_bots` and member rosters show only the single canonical Bot (`<botId>`). Clone sessions use Aiterm-legal names `<botId>-clone-<12hex>` resolved via a live registry (`B1`); `<botId>#<cloneId>` is the message reply address only, falling back to `<botId>` after fold.
  5. **Runtime fold with zero artifact loss (`2026-12-29`)**: Lattice already proves clones do not conflict, so a finished clone is merged, recorded and cleaned up by the runtime. No chat message, no main-seat turn, no acknowledgement. Only a real failure (merge conflict, capture failure) keeps the workspace.
  6. **Approval Box compatibility**: Clones can file/read Lattice-linked Approval Box cards (`request_decision`, `ask_owner`, `request_secret`); answers and callbacks never get lost when a clone folds or retracts.

---

## 1. Purpose, Process Placement & Ownership

`seat-clones` runs as its own **hot-swappable child module** (same process placement as `work-graph`, `lattice`, and `approval-box-extension`), owning all clone lifecycle state, `taskKey -> cloneId` leases (one clone holds 0..N), workspace isolation, and runtime folding.

Module metadata is registered in [`module.json`](module.json) (`H8`); before any implementation slice is coded, the feature map (`scripts/render-feature-map.mjs`), `data-flow.md`, `module-ownership.md`, and the neighbor module READMEs (`lattice`, `execution`, `gemini-web`, `conversation`, `integration`, `throughline`) will be updated with their new ports in the same contract rollout.

| Responsibility | Owner | Notes |
| --- | --- | --- |
| `seat-clones` child (`CloneManager`, `FoldCoordinator`, atomic `state/seat-clones/state.json`), `WorkspaceIsolator` (run by the Body as the seat user), Body facade | Ark Ranger Blue (`bot-debf0bcb`, BellTeam席分身) | Single state owner for clone lifecycles, leases, and fold manifests |
| `SC1` task-level startable candidates + Lattice conflict verdict (`H7`) + skip clone-held `in-progress` cards in `nudge.mjs` (`C1`) + `SC1b` `tasks.state` read with wait kind (`B2`, `C3`) + `started.session` (`LATTICE_TODO_ACTOR_SESSION`) projection (`B3`, `C1`) + `SC1c` `tasks.note` | Flora (`lattice`) + Snow White (Lattice CLI contract for conflict verdict & actor session) | `lattice` remains sole authority on readiness and conflict verdicts |
| `SC2` `clone-seats` (`project` + `cwd`, separate clone registry, `LaunchGate`, hibernation) (`H1`, `H2`, `H3`, `H4`) | Kilo (`execution`) | Clones never pollute main seat `isIdle`/`runningState`/stop maps |
| `SC2b` `gemini-web` clone mode (own tab per turn, own identity, record, `cwd`) (`H1`) | Freesia (`gemini-web`) | Parallel to `acquireFork` but writable in `<cloneDir>` |
| `SC4` `<botId>#<cloneId>` reply routing + post-fold fallback + clone chat record (`H5`) | N102 (`conversation`) | Zero body-text heuristics; messages to `<botId>` always go to main seat |
| `SC3` `seat-mcp` `<botId>-clone-<12hex>` live registry lookup (503 on unavailable), clone `browser_*` refusal (`H6`), `seat-clones` child wiring & packaging (`SC7`) | Molly (`integration` / `runtime`) | `X-Bellteam-Seat` uses Aiterm-legal session name (`B1`) |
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
| Workspace integrate | New operation `workspace.integrate({cloneDir, manifest, merge}) -> {worktrees:[{worktreePath,outcome:"merged"\|"left"\|"conflict"\|"refused",target,head}], retained}` (§6 Step 2; `merge:false` when the clone-level conditions fail). `workspace.cleanup` applies the retain rule itself. |
| Workspace calls | The Body port runs one operation per clone folder at a time; a repeated identical call joins the running one, a different one waits. A failed operation returns `{ok:false, code, message}` and the port rethrows it. |
| IPC contract | The Body's copy of `workspace.mjs` writes the fold manifest and the child's copy reads it (`hasArtifacts`), and the two ship apart: the manifest shape is part of the IPC contract. A manifest over 16 MiB (runner and IPC limit) ends as `capture_failed` → `kept`; nothing is lost. |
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
    SeatMCP["seat-mcp<br/>resolves X-Bellteam-Seat<br/>botId or botId-clone-12hex (B1)<br/>clone browser_* refusal (H6)"]
    AiCtrl["AiControl / BotAdministration<br/>global stop, bot stop, bot delete"]
  end

  subgraph Clones["seat-clones child (single state owner)"]
    Mgr["CloneManager<br/>taskKey -> cloneId leases, 0..N per clone (until folded, B4)<br/>state machine + restart reconciliation"]
    Fold["FoldCoordinator<br/>v6 settle: capture + merge + note + recycle (session kept)<br/>fold: stopClone + capture + merge + note + cleanup"]
    Standby["v6 idle standby<br/>90 s timer, reuse by dispatch"]
    Store["/srv/bellteam/state/seat-clones/state.json<br/>(atomic rename)"]
  end

  subgraph SeatUser["seat user (Body-run)"]
    WS["workspace-cli -> WorkspaceIsolator<br/>on-demand git worktree (dir or file .git, M1)<br/>full cloneDir manifest + --no-verify (B5)<br/>integrate: conflict-checked merge"]
    CloneDir["clone folder + project repository"]
  end

  subgraph Exec["execution (Kilo) + gemini-web (Freesia)"]
    RunClone["clone-seats: runClone / sendClone / stopClone / onCloneTurn<br/>cloneStatus -> live|hibernated|absent|unknown (H4)<br/>separate clone registry + LaunchGate (H1, H2)"]
    GWClone["gemini-web clone mode (H1)<br/>own tab, identity, cwd"]
  end

  subgraph Conv["conversation (N102)"]
    Msg["Messenger<br/>botId#cloneId reply route + fallback<br/>clone chat record"]
  end

  subgraph ABox["Approval Box MCP (separate server, Delta / Nayuta) & Usage (Mika)"]
    ABoxMCP["approval-box MCP (C4)<br/>request_decision -> answer relays to main botId"]
    UsageQ["usage (Mika, C4)<br/>ask_owner / request_secret -> SC4a"]
  end

  subgraph Mem["memory / Throughline (Liveryn)"]
    TL["Throughline (THROUGHLINE_SESSION_KIND=clone, H5)<br/>filed under botId, tagged cloneId"]
    MemStore["Memory / RAG (read & append under botId)"]
  end

  Sweep -->|"SC1: clones.held(ready keys, drawing keys), then clones.dispatch(demand tasks + nudge prompt)"| SCFacade --> Mgr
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
  Msg -->|"SC4a: active -> clone session; folded/gone -> main seat"| RunClone
  Mgr --> Fold
  Mgr --> Standby
  Standby -->|"v6 reuse: execution.sendClone(nudgePrompt, origin sweep)"| RunClone
  Fold -->|"SC1c: tasks.note (fold result)"| TaskState
  RunClone -->|"SC5: Throughline clone-labeled turns"| TL
  SeatMCP -->|"SC5: remember / recall"| MemStore
  AiCtrl -->|"SC7: stopAll / resumeAll / stopBot / releaseBot / removeBot"| SCFacade
```

---

## 3. Data-Flow & Public Port Contracts

`sessionName` = any name of at most 64 characters ending in `-clone-<cloneId>` (normally `<botId>-clone-<12hex>`; a long `botId` is shortened with a hash, and `execution` requires nothing more), `taskKey` = `<project>/<plan>/<task>`, reply address = `<botId>#<cloneId>`.

| Port (module.json) | Caller -> Provider | Contract |
| --- | --- | --- |
| **SC1** `clone-dispatch` (a) `held` | `lattice` -> `seat-clones` | Once per Bot per sweep, **before** the nudge skips (working/cooldown/cap), for charts whose reminder switch is ON: `held({botId, readyKeys, drawingKeys?, inProgressCloneTasks:[{taskKey,sessionName}]}) -> {available, heldTaskKeys, leasedTaskKeys, openKeys}`. `readyKeys` = all ready keys of all those charts. `drawingKeys` = the ready keys that are drawing tasks of `todo diagrams need` (the mark of the lattice module's display read; absent = none). They never enter `openKeys`, so no clone is spawned or reused for them: a set needs a commit on origin, and clones commit locally. `heldTaskKeys` = keys bound to a clone in `spawning\|running\|resuming\|settling\|folding_prepare` (`settling`: **v6**), never nudged to main. `leasedTaskKeys` = every key under a lease (`folded`, `kept` and `cleaned` hold none). `openKeys` = ready keys a clone could take now: `[]` while a stop, a remote Bot, a non-standby clone in `spawning\|running\|resuming` without a key, or a `settling` clone prevents it (memory only; the full started check runs in `dispatch`, §5.1). No CLI call, and it never waits for a sweep. `{available:false}` or a throw means **temporarily unreachable** only (`lattice` then skips by chart `started.session`, C1); an absent or disabled module answers available with nothing held. |
| **SC1** `clone-dispatch` (b) `dispatch` | `lattice` -> `seat-clones` | **After** the main nudges are sent, for each Bot that now reads working, with `openKeys` left and a free Claude place: `lattice` reads `todo independence --plan P --json` plan by plan in the shared order, stops at the first plan that gives a demand task, builds `nudgePrompt` and `readyTasks` from the demand tasks found only, and calls `dispatch({botId, mainRunning, allowSpawn, nudgePrompt, readyTasks:[{taskKey,projectId,planKey,taskId,title,conflict}]}) -> {spawnedCloneId\|null}`. An unreadable or timed-out independence read = `unjudged`. `seat-clones` re-checks under its own lock, including that every seat clone has started (§5.1; a failed `tasks.state` read means no dispatch this tick), and, **v6**, first hands the demand to a reusable standby clone (§6.1; its `cloneId` is returned as `spawnedCloneId`, so the return shape and the caller's Claude-place accounting are unchanged), else spawns, else returns `null`; no task is claimed at spawn (the new clone is **unbound**). `nudgePrompt` is the standard nudge for those tasks: no in-progress, wait, audit, reassign or news lines. No ready task is held back for main. Returns once state is persisted; `runClone` runs afterwards. |
| **SC1b** `lattice-clone-tasks` | `seat-clones` -> `lattice` | `tasks.state({taskKeys}) -> {states:{[k]: {status:"ready"\|"in-progress"\|"pending"\|"blocked"\|"done"\|"retired", openWait:"none"\|"process_wait_own"\|"other_wait", holderSession, evidence} \| "unknown"}}`. A key missing from the `--open` read is re-read with `todo show`. Independent of reminder switches. `unknown` = no transition. `tasks.state` is in `LATTICE_READ_METHODS`, so this call-back never queues behind the sweep. `openWait`: `other_wait` = any unmet predecessor or open connection other than the clone's own process wait; status `blocked` is treated the same. `holderSession` null on a `ready` task means not held; on an `in-progress` task it means holder unknown (no transition). `holderSession` needs `@quolu/lattice` to expose `started_session` (`todo status` `active_set[]`, `todo show`); BellTeam classifies `openWait`. |
| **SC1c** `lattice-clone-tasks` | `seat-clones` -> `lattice` | New, provider Flora: `tasks.note({botId, taskKey, text}) -> {ok:true}` appends one plain `todo note` to the task, whatever its status (`done` included). A definite refusal (unknown task or plan) is permanent and dropped with a diagnostic; anything else is retryable. The Body effect is `lattice.taskNote` -> `lattice.tasksNote(input)`; a permanent refusal is an error carrying `permanent:true`. Runs outside the sweep queue. A repeated note after a lost answer is harmless. |
| **SC2** `clone-seats` | `seat-clones` -> `execution` | `runClone({bot,cloneId,sessionName,project,cwd,resume,origin:"sweep"\|"delivery",envOverrides,addendumPrompt,initialPrompt}) -> {accepted:true,sessionName}` (= launched and `initialPrompt` submitted). Errors `{code,effect:"not_started"\|"unknown",permanent,resetAt?}`: `CLONE_LAUNCH_HELD_MEMORY` (sweep origin only, never a reply wake), `CLONE_LAUNCH_HELD_SEAT` (gemini-web auth/browser/rate), `CLONE_LAUNCH_FAILED`, `CLONE_UNSUPPORTED` (permanent), `CLONE_RESUME_UNAVAILABLE` (retry with `resume:false`), `BOT_RATE_LIMIT_WAIT`, `AI_STOPPED`, `BOT_NOT_FOUND`. `sendClone(sessionName,message,{origin}) -> {accepted:true}` (idle nudge; wakes hibernated; `CLONE_GONE`). `cloneStatus({bot,cloneId,sessionName}) -> {state:"live"\|"hibernated"\|"absent"\|"unknown", turn:"working"\|"idle"\|"unknown"}` (an idle clone closed by execution stays `hibernated`; `unknown` never collapses into `absent`). `stopClone({bot,cloneId,sessionName},{force}) -> {result:"absent"\|"busy"\|"unknown"}` (`busy` only without force; cancels an in-flight launch). `onCloneTurn(listener)`: `{sessionName,cloneId,turnId,outcome,answer\|null,at}` for every finished turn; not guaranteed across restarts. `cloneLoad() -> [{sessionName,botId,harness,turn}]`. Separate clone registry; `LaunchGate` counts every clone launch; main `isIdle`/stop maps untouched. |
| **SC2 (delivery)** `turn` | `conversation` -> `execution` | `notify(bot,envelope,{clone:{cloneId,sessionName},queue,images,files,durableReceipt,onStatus})`; `onStatus` only (no turn report reaches main). Wakes from execution's persisted clone launch record; never starts fresh. `CLONE_GONE` (`not_started`) only when positively absent; held, `AI_STOPPED` and `CLONE_STATUS_UNKNOWN` stay queued. |
| **SC2b** `gemini-web-seat` (clone mode) | `execution` -> `gemini-web` | One record per clone under `<cloneDir>`, written by `runClone` before accept (accepted at the `sent` event); `resume` without a chat URL restarts a blank chat with addendum + initial prompt. Delivery = open tab, one turn, close. Busy clone -> not started, execution queues (no steer in v1). `hibernated` = record and no turn; `stopClone` stops and deletes the record (idempotent). `envOverrides` ignored. Execution passes `botId`, `sessionName`, `cwd` on every call. |
| **SC3** `seat-clones` | `integration` <-> `seat-clones` | `resolveSession({sessionName}) -> {botId,cloneId,cloneNumber,taskKeys,cloneDir,state}\|null` (`cloneNumber`: positive safe integer), throws when unavailable: `null` -> 400 `BELLTEAM_SEAT_UNRESOLVED`, throw -> 503 `SEAT_CLONES_UNAVAILABLE`; a clone name never falls back to name matching. Applies to seat MCP, the MCP bridge entrance (`createMcpBridgeServer`) and internal HTTP (`resolveInternalSeat`, `seatSessionBotIds`). Resolves in `spawning\|running\|resuming\|settling\|standby\|folding_prepare` (`settling`, `standby`: **v6**); `sessionName` is persisted with the lease. Handlers receive `{botId, clone:{cloneId,cloneNumber,sessionName,taskKeys,cloneDir}}`; `cloneId` is never taken from MCP arguments. |
| **SC3 lease** `clone-lease` | `lattice` -> `seat-clones` | **Main caller**: `leaseOf({taskKey}) -> {cloneId,sessionName,state}\|null\|unknown` (**v6**: a `settling` lease is reported as `folding_prepare`, so `lattice`'s held-state list is unchanged; `standby` holds no lease); before `todo start`, `lattice` refuses `TASK_LEASED_TO_CLONE` when state is one of the four above; `unknown`/unavailable allows. **Clone caller**: `bind({sessionName,taskKey,unjudged?}) -> {bound:true}` **before** the `todo start` write, then `confirm({sessionName,taskKey,verified?})` when the start succeeds (also for a write answered `PENDING`). `verified:true` is sent only when that `todo start` answer itself says so (`advisory.coverage` = `verified`, `conflicts_with_active` and `uncovered_active_task_ids` empty) and is stored on the binding; missing (the lost-call repair included) means not verified. A write answered `PENDING` is judged by the CLI's real answer when it arrives: it is the same `todo start` answer, so no facade signal is needed. `unjudged` on `bind` only words the record and never decides a merge. The main refusal text no longer promises a result back to main (Flora). `leaseOf` (main), and `bind` + the in-progress holder check (clone), run in the `lattice` child **inside the per-chart lock, directly before the CLI start** (Lattice itself does not arbitrate between two sessions of one Bot; this also starts the 10 min at the write, not at the queue). `bind` / `confirm` / `unbind` only change memory and save: they run outside the sweep queue and **never wait for a sweep** (Lattice holds the chart lock meanwhile). If the outcome of `bind` is unknown (lost answer), `lattice` refuses the start and sends `unbind`. An unreadable `todo show` before a clone start refuses it as retryable. `bind` is one atomic check-and-lease, idempotent for the holder, throwing `TASK_LEASED_TO_CLONE` (another clone holds its lease; `folded`, `kept` and `cleaned` hold none), `CLONE_NOT_RUNNING` (caller not in `spawning\|running\|resuming\|standby`; **v6**: a bind or confirm in `standby` moves the clone to `running`) or `SEAT_CLONES_UNAVAILABLE`; any of these refuses the start. If the write is definitely refused, `unbind({sessionName,taskKey})` (a no-op unless the binding is still unconfirmed). `lattice` also refuses a clone's `todo start` on a task `in-progress` under another session. Lattice's own conflict check (`conflicts_with_active`) runs at `todo start` as for any seat. `from` stays `botId`; optional `session` flows into `LATTICE_TODO_ACTOR_SESSION` next to `LATTICE_SEAT_ID`. A `LATTICE_WRITE_PENDING` completion targets `<botId>#<cloneId>`. Start/add check passes and the bug-cause lock stay per Bot. |
| **SC4a** `clone-route` | `conversation` -> `seat-clones` | Sender stays `botId`; a clone sender is stamped as `askerSeat:{kind:"clone",cloneId,cloneNumber?}` -> `from_seat:{kind:"clone",clone_id,number?}` (`cloneNumber`/`number`: optional positive safe integer; absent from an older child or stored row -> label `（分身）`; rollout: `conversation` + Body accepting `cloneNumber` ship before or with `seat-mcp` emitting it, the request record has closed keys), and the envelope shows the reply address. `target <botId>#<12hex>` is stored as `target=botId` + `to_seat` (record validation ships in the Body first). Owner answers enter as `messages.enqueueUserTurn({target:botId,message,cloneId?})`. At **dispatch** time `resolveTarget(botId,cloneId) -> {route:"clone",sessionName}\|{route:"wait"}\|{route:"main",cloneNumber?,taskKeys,state}` (main adds the finished-clone banner). Unreachable = stays queued (never falls back); only a definite answer or module absent/disabled falls back. Per-clone queue lane. Accepted = durably saved. |
| **SC4a release** `clone-delivery` | `seat-clones` -> `conversation` | `releaseCloneDeliveries(botId,cloneId)` on **every** transition where the route stops being `wait` (`running`, `folding_prepare`, `standby`, terminal; **v6**: `settling` routes `wait`, `standby` routes `clone`) (conversation also re-asks at startup). This is the only call: **`deliverFoldHandoff` is removed** (with its `handoff-` rows, envelope and `clone_fold_ack` line). Folding writes no conversation row and starts no turn on any seat. |
| **SC4 list** `clone-route` | `conversation` -> `seat-clones` | `listActive(botId) -> [{cloneId,cloneNumber,taskKeys,state,reason?,branch?,target?}]` (`reason` on `kept`, `branch`/`target` for a conflict; conversation lists `kept` rows apart from the running ones, without a reply address) (`taskKeys` may be empty; every state but `folded`/`cleaned`, so a `kept` clone stays visible) appended to envelopes already being sent to main; omitted on failure. It never causes a send. |
| **SC4c** | `execution` -> listener | `onCloneTurn` (SC2). `seat-clones` persists answers deduplicated on `(sessionName,turnId)` for the clone chat and counts completed turns for `consecutiveZeroTurnLaunches`. Folding does not need an answer. |
| **Clone chat** | `execution` -> `seat-clones` -> `conversation` | Contract: [conversation/clone-chat.md](../conversation/clone-chat.md). `onCloneWords({sessionName,cloneId,turnId,seq,text,at})` is forwarded once as `recordCloneTurn(botId,{cloneId,number?,turnId,kind:'interim',seq,text,at})`; a completed turn's answer (`kind:'answer'`, `seq:1`) is kept in `state.json` `answers[]` until accepted, retried on `tick`, dropped on `MESSAGE_INPUT_INVALID`/`BOT_NOT_FOUND` or `removeBot`. One call at a time per clone. The `observe.activeCounts` effect carries `{counts, addressable:{[botId]:[{cloneId,number}]}}` (`addressable` = `spawning`/`running`/`resuming`, **v6** also `settling`/`standby`); facade `addressableClones()`. |
| **SC5** `clone session isolation` | `seat-clones` -> `Throughline` | New in Throughline: `THROUGHLINE_SESSION_KIND=clone`, `THROUGHLINE_CLONE_ID`, `THROUGHLINE_PROJECT_PATH=<bot.project>`; excluded from main `SelfTurns`; fail closed without clone ID or absolute project path. Codex clone rollouts under `<cloneDir>` must not leak into main observer feeds (isolated `CODEX_HOME` preferred, else Throughline excludes the clone path). `detail --clone <id> [time-spec]`: bad value exit 1, unknown id empty notice exit 0. **Limit**: gemini-web clone turns are not recorded until `turn-ingest` carries `cloneId`. |
| **SC6** `seat-clones` (read) | `work-graph`, `members` (`/api/bots`), `integration` (events) -> `seat-clones` | `activeCounts()` and `watchActiveCounts(listener)`, read-only; see [SC6](#sc6-active-clone-count). |
| **SC7** | `AiControl`/`BotAdministration` -> `seat-clones` | `stopAll() -> {unconfirmedBotIds,commandsConfirmed}` with a synchronous barrier; `stopBot(botId,{forRemoval})` (for removal it sets a per-Bot barrier: dispatch claims nothing; `releaseBot(botId)` lifts it if removal fails). AiControl owns the pause: at every child start, before the first dispatch/tick, the parent gives the child AiControl's current paused value and it replaces the saved one; `stopAll`/`resumeAll()` are updates between starts, both set the pause flag synchronously in call order (the latest call wins), and a failed `resumeAll` is retried by the parent while AiControl is enabled. A stop does not pause folding: capture, merge and cleanup are local git work and call no AI. The removal barrier is in memory and ends by `releaseBot`, `removeBot` or child restart; the parent calls `releaseBot` on every path that leaves the Bot registered (halt on an unconfirmed clone session, or a failed `bots.remove`); it is idempotent and a no-op for an unknown Bot. While the barrier is set no fold step (capture, merge, note, cleanup) starts for that Bot, so nothing writes into a project being deleted. Removal order: see Members below. Execution stops clone sessions from its own registry, so global stop never depends on the child; SC7 only records state, idempotently, and reconciles at child start. |
| **SC8** | `approval-box` / `usage` | **SC8a**: clone calls `request_decision` etc. on the separate `approval-box` MCP (`session_label` dedup); it retracts, the answer goes to main, and the clone folds once all its tasks have ended. Official-connector limit below. **SC8b**: `ask_owner`/`request_secret` store the `cloneId` from the resolved seat and deliver through SC4a `enqueueUserTurn`. `seat-clones` has no `uses` edge to `usage`. Usage parent and child ship before clones are enabled. |

**Members** (`registry`, `process-waits`): handlers get the trusted `clone` (never as `fork`, never from tool args).
- Process waits: `connect` follows the main seat's rule (any task). Only when `connect` is one of the clone's `taskKeys` does `startWait` persist `cloneId` and run the command with `cwd=cloneDir`, env from `bot.project` (`commandRunner` must separate the two); its notices target `<botId>#<cloneId>`, and conversation SC4a **throws** (retryable) while the registry is unavailable so `settle` retries. Any other wait is saved exactly as the main seat's (no `cloneId`, `cwd` = `bot.project`, notices to the main seat) and survives the clone; `lattice` therefore reads a `cloneId` row as the holder's own wait. A command that needs the clone's files is connected to the clone's own task. A clone lists, extends and cancels every wait of its Bot, as the main seat does. `cancelClone({ownerId,cloneId}) -> {stopConfirmed}` kills the live commands of `cloneId` rows before capture (settling, stop or forced fold).
- Schedules: a clone follows exactly the caller rules of a local main seat (`assertScheduleCaller`); there is no clone check. A clone's schedule is the Bot's schedule and outlives the clone. Command schedules run in `bot.project` and count as `other_wait`. `kind=after_turn` from a clone binds to the **main seat's** turn (at once if it is idle), and prompt and `notify=result` deliveries go to the main seat; for its own long command a clone uses a process wait on its own task.
- `runClone` never calls `prepareStartupContext` (it rewrites the main seat's files); clone context goes through `addendumPrompt`.
- Bot removal: `bots.remove` deletes `bot.project` including `work/.clones/`, so `stopBot` runs after `transport.stop` and before `bots.remove`. Removal halts only when `execution` reports a clone session it could not confirm stopped; an unavailable or disabled child is logged, removal continues and the child reconciles at start. gemini-web clones are covered by the same stop (that branch returns before `closeMemberSessions`). Then idempotent `removeBot` only prunes records (sessions stopped before `bots.remove`; folders go with `bot.project`). Bot stop calls `stopBot` + `cancelClone`.

**Clone authority (Owner ruling `2026-12-30`, `H6`)**: a clone is the same Bot and has the same authority as its main seat. There is no clone tool allowlist and no clone-only refusal except one:

- **`browser_*`** (every tool of that prefix, and the browser WebSocket): refused with `CLONE_MAIN_MUTATION_REFUSED`. A Bot has one browser; a clone would close the main seat's page. A task that needs it is noted and retracted for the main seat.

Not clone refusals, unchanged: task leases between main and clone (`TASK_LEASED_TO_CLONE`, `bind`), clone identity on messages and notices, fork (`ask_readonly`) limits, and every limit that also applies to the main seat.

| Call from a clone | Effect |
|---|---|
| `update_self`, `restart_session`, `set_fast_mode`, `set_avatar` (own Bot) | Acts on the Bot, exactly as when the main seat calls: the profile is saved and applied to the **main seat**; `restart_session` restarts the main seat and ends its running turn. Clone sessions are not restarted and keep the configuration they were launched with. |
| `update_self` model change | No handoff: the entrance uses the plain configure path for a clone caller (the handoff captures the calling turn, and a clone's turn is not the main seat's). |
| `get_bot` / `list_bots` | Arms the Bot's owner-check gates, as a main-seat read does. |
| `use_secret` | Runs with cwd = `cloneDir` (env from the Bot project): a default working directory, not a limit. |
| `auth_exec` | The main seat's rule (inside the Bot project, which contains `cloneDir`); no clone-only condition. `cwd` omitted = the Bot project root, not `cloneDir` (a grant may be bound to an exact `cwd`); name `cwd` to work in the clone folder. |
| `/mcp/call-bridge` | Relayed as the Bot, gemini-web clones included (the gemini-web hub adds that backend for a clone too). The call bridge knows only Bot ids, so what the other side sends back arrives at the main seat. |
| `remember`, `revise_memory`, `write_member_doc`, settings, rooms, terminals, Bot create/update/delete | The same as from the main seat. |
| `write_member_doc` with `edits` | Read, edit and write run one at a time per (Bot, path) in the Body, for every seat, so concurrent edits are not lost. A clone changes an existing doc with `edits`, not full content. |
| `set_avatar`, `sendmessage` with a relative image path | Resolved from `cloneDir` (absolute paths unchanged); the entrance passes the resolved clone to the handlers. |
| `update_user_rules` | Cites only an Owner message addressed to the calling seat; none if there is none. |

There is no fold acknowledgement: the MCP tool `clone_fold_ack` and `foldAck` are removed.

**Known limit**: on the official Gemini connector the seat id is text the model copies; if it copies the parent `botId`, the call has main identity, so the `browser_*` refusal and the lease refusal are not guaranteed there.

---

### SC6 active clone count

A clone is **active** while its state is `spawning`, `running` (hibernated included), `resuming`, `folding_prepare` or (**v6**) `settling`. `standby`, `integrating`, `kept`, `folded` and `cleaned` are not: a standby clone adds no count (no work graph activity, no badge) but stays in `addressable`, so it can be opened in the Owner chat. It uses no Claude working place while idle, because `claude.load` counts only clone turns that are `working`. This is display data only: nothing is refused or scheduled from it.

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
- **Shared Bot folder (`H6`)**:
  - `CLONE_TASK.md` tells the clone to declare its witness before `todo start` (an `enforced` plan refuses unjudged starts with `enforced_witness_undeclared`) and never carries the parent `botId` as a seat id.
  - `AGENTS.md`, `docs/`, `environment/`, `.local/`, `assets/` remain under `bot.project` (`SC2` passes `project = bot.project`, `cwd = <cloneDir>`).
  - Generated `<cloneDir>/.bellteam-clone/CLONE_TASK.md` (hidden metadata dir excluded from user-artifact scan) is injected into the clone's launch prompt with the standard Lattice nudge prompt, the isolated `<cloneDir>` and these rules: start only `ready` tasks (an `in-progress` one belongs to main or another clone) with `todo start`, which leases it to this clone; several related tasks may be taken one after another in this workspace; never start, retract, finish or edit a task this clone did not start; finish or retract every started task of its own; the clone folds when all of them have ended (`H7`). It also says: read a task's notes before starting it (earlier clone work may be on a branch); create the worktree from the working copy whose branch the task belongs to (that branch is the merge target); close each task with `todo done` and evidence; put non-git deliverables in `out/` and cite them as `<bot.project>/work/clone-out/<cloneId>/...`; code evidence on `todo done` names the branch and commit SHA (a successor may start before the merge, or the branch may be left); the Bot's `docs/`, memory and settings are changed directly, as the main seat would (repository work stays in the clone's worktrees, so it is merged); an existing doc is changed with `edits`, not full content; `update_self`, `restart_session` and `set_fast_mode` act on the main seat, never on the clone; a task that needs `browser_*` is noted and retracted; the text no longer says the main seat adopts the work; **never send the main seat (your own `botId`) a message or report**.
- **On-demand git worktrees (`M1`)**:
  - Do **NOT** eagerly create worktrees for every repo in `work/` at spawn time (would miss `<1s` and waste disk).
  - Instead, `<cloneDir>` starts as an empty writable directory (`< 10 ms`). At spawn `<bot.project>/work/clone-out/<cloneId>/` is created and `<cloneDir>/out` is a link to it, so a cited deliverable path is valid at `todo done` and nothing is moved later; capture does not list the link, and cleanup removes the directory only if empty.
  - A helper command / tool (`bellteam-clone-worktree <repoPath> [baseRef]`) creates a linked worktree on demand inside `<cloneDir>/repos/<name>` (detecting both `.git` directories AND `.git` files of linked worktrees, `M1`), recording `{ repoPath, worktreePath, branch: "clone/<cloneId>-<name>", baseSha, target }` (`target` = the branch checked out at `<repoPath>` as given, absent when detached) in `<cloneDir>/.bellteam-clone/worktrees.json` at creation time (`B5`). `repoPath` is the main repository (`--git-common-dir`), so removing the source worktree does not orphan the record. The clone seat can edit this file: capture and cleanup act only on records whose `worktreePath` is a direct child of `<cloneDir>/repos` (symlinks resolved).
  - **v6**: a reused clone creates worktrees again in the same folder. The name suffix is chosen so that neither `refs/heads/clone/<cloneId>-<name>` nor `refs/clone-kept/<cloneId>/<name>-*` exists, so a branch left unmerged or a pinned commit from an earlier assignment is never reused or overwritten.
  - Default `baseRef` is the tip of `target` (committed state only, never the main seat's uncommitted files); with no `target` it is the remote default branch (`M1`).
- **Remote terminal seats**: Out of scope for v1 (`SC1` spawns nothing for remote Bots).

---

## 5. Spawn Pacing, Task Binding & Lease Lifetime (`B2`, `B3`, `B4`, `H7`)

**Display number** (`（分身N）`, Owner `2026-12-29`): `clone.number` is allocated under the manager lock at spawn as the lowest positive integer no clone of the Bot holds outside `folded`/`cleaned`, saved in `state.json` and never changed. `folded`/`cleaned` release it, so an older stored message may show a number a newer clone now holds; routing uses `cloneId` only. A saved unfolded clone without one gets it at load, ordered by `(startedAt, cloneId)`, and the state is written before any read.

A drawing task (SC1 `drawingKeys`) is never demand: it is left out of `openKeys`, which is all `lattice` builds `readyTasks` from.

1. **Spawn conditions (Owner ruling `2026-12-28`)**, all required (**v6**: the standby condition applies only when no standby clone is reusable, §6.1):
   - `mainRunning === true` and `allowSpawn`;
   - at least one **demand** task: `ready` in `readyTasks`, leased by no clone, not held back by (R1) below, and not blocked by conflict. Blocked only when a `conflictsWith` key is `in-progress` or leased by a clone (`folded`, `kept` and `cleaned` hold no lease); of a conflicting pair that is only `ready`, one counts and the prompt names only that one (`clear` and `unjudged` count);
   - **every seat clone has started** (Owner `2026-12-31`; the main seat's half is checked by the Lattice sweep). Seat clones are those in `spawning`, `running`, `resuming`, `settling` or `standby`; a clone being folded, kept or cleaned takes no new task and does not count. A clone has started when at least one of its keys is `in-progress` (not under another holder), or is confirmed and not ended (rule 4). So a clone waiting on its own process wait has started. An unreadable task keeps the last answer. Done, retired, handed-back and unconfirmed `ready` keys do not count, also in the middle of a turn. `settling` never counts as started. No time value decides whether a clone is created: a clone just created has not started, so the next one waits for its `todo start`;
   - no `standby` clone: it is itself a seat without a task and takes the ready task by reuse (§6.1).

   ```mermaid
   flowchart LR
     S[lattice sweep: main seat started] -->|dispatch: ready tasks| M[seat-clones, under its lock]
     L[lattice tasks.state] -->|state of candidate and clone keys| M
     M -->|a clone has not started| N[no dispatch]
     M -->|all started, reusable standby| R[reuse it]
     M -->|all started, standby not reusable| N
     M -->|all started, no standby| C[create one clone]
   ```

   | Clones of the Bot | Next, with a ready task |
   | --- | --- |
   | one without a started task | no clone; ends when it starts, or folds (rules 6, 7), or its launch is refused |
   | all started, a reusable standby | one standby clone takes the task |
   | all started, only standby that cannot be reused (turn working or status unreadable) | no clone; ends 90 s after its turn, or when the status can be read |
   | none, or all started | one clone is created |

   `lattice` calls `held` once per Bot per tick with the ready keys of all its charts, and `dispatch` at most once per Bot per tick, with the demand tasks of one plan.

   **(R1) Offered but never taken**: when a clone folds with no binding ever confirmed (a `bind` that was refused by the store and unbound does not count), the `ready` keys it was offered do not count as demand for 1, then 5, then 15 min (the Owner-approved repeat steps of the nudge, `AGAIN_MIN`). A key leaving `ready` resets it; a key not offered before counts at once. Persisted in `spawns[botId].backoff`. Any finished turn, failed ones included, counts as a completed turn. A definite `CLONE_UNSUPPORTED` or `CLONE_LAUNCH_FAILED` while `spawning` backs off its offered keys the same way; `CLONE_LAUNCH_HELD_*`, `BOT_RATE_LIMIT_WAIT` and `AI_STOPPED` do not.
2. **Binding by `todo start`**: a clone starts with `taskKeys: []`. `bind` (SC3 lease) leases each task it starts and `confirm` records that the start succeeded. The lease, checked inside the chart lock, arbitrates concurrent starts; nothing is pre-assigned. `held` also binds any `inProgressCloneTasks` entry whose `sessionName` is a running clone (repairs a lost call).
3. **Unconfirmed bindings**: a binding is confirmed by `confirm`, or (repair for a lost call) once `SC1b` shows the clone as `holderSession`, or any status other than `ready`. An unconfirmed binding that still reads `ready` with no holder 10 minutes after `bind`, with the clone idle, is dropped (the write never landed).
4. **When a bound task has ended**: `done`/`retired`; `openWait == "other_wait"`; `pending`/`blocked` without an own process wait; or confirmed and `ready` again with no holder (**handed back**). An own process wait and an unconfirmed `ready` are never ended.
5. **Taken by someone else**: a key `in-progress` under another `holderSession` is unbound from this clone and listed in its fold record as dropped; its other keys are unaffected.
6. **Fold trigger**: the clone is **idle** (no turn running; `SC2.cloneStatus` turn `idle` or `hibernated`, `unknown` = no transition) and either (a) it holds at least one key and **all** have ended, or (b) it holds none and has completed at least one turn. **v6**: case (a) enters `settling` instead of `folding_prepare` (§6.1), evaluated at once when the clone's turn ends (`onCloneTurn`, after the same fresh `tasks.state` read as `tick`) and by the 60 s `tick` as a backstop. Case (b) folds as before. A clone is never folded mid-turn because a task ended, so it can `todo done` one task and start the next. If `folding_prepare` gets `busy` because a new turn began after the idle read, the clone returns to `running` instead of being forced after `FOLD_SETTLE_MS`; stop events still force.
7. **Idle nudge**: an idle clone with at least one bound task `in-progress` and not waiting on its own process wait, or with a bound key that is `ready` again while another key has not ended (the nudge names that key), or with no key and no completed turn, is nudged in its own session. Never main, never a second clone.
8. **Lease lasts until the fold is recorded (`B4`)**: kept over Body restart, crash and `integrating`, including keys that already ended. It is released only after the task note names the leftover work (`folded`) or the workspace is `kept`, so the next worker of a task that is `ready` again finds it. Handed-back keys also back off like R1 (1, 5, 15 min), so a task that keeps coming back does not respawn every tick.
9. **Body restart / crash recovery (`B4`, `H4`)**: on restart `CloneManager` reconciles every active clone via `SC2.cloneStatus` and `SC1b`:
   - `unknown` from either -> no transition; retry next tick.
   - `live` or `hibernated` -> `running`.
   - `absent` and the fold trigger holds (`absent` counts as idle) -> `folding_prepare`.
   - `absent` otherwise (a key not ended, or no key and no completed turn) -> `resuming`: relaunch the same `cloneId` in the same `<cloneDir>` (a `spawning` clone with no key is instead `cleaned`). A definite permanent refusal folds it (`folding_prepare`).

---

## 6. Runtime Fold (no chat, no acknowledgement — `B5`, `H3`, `M3`)

```mermaid
flowchart LR
  P["folding_prepare<br/>stop writers, capture"] --> I["integrating<br/>merge, task note"]
  I --> F["folded<br/>remove worktrees and folder"] --> C["cleaned"]
  I -->|"conflict or capture failed"| K["kept<br/>workspace intact, note on the task"]
  K -->|"merge now succeeds, or folder removed"| F
  I --> N["lattice tasks.note (SC1c)"]
  K --> N
```

Nothing in the fold path writes a chat row or starts a turn on any seat; its only `conversation` call is `releaseCloneDeliveries`.

### 6.1 Immediate integration and idle standby (v6)

```mermaid
stateDiagram-v2
  [*] --> spawning
  spawning --> running: launch_accepted
  running --> settling: turn idle, >=1 key, all ended
  settling --> standby: merged or left, notes accepted, worktrees removed
  settling --> running: a turn began
  settling --> folding_prepare: anything not clean, or stop
  standby --> running: dispatch reuse, or bind
  standby --> folding_prepare: idle 90 s, absent, stop, harness changed, send finds CLONE_GONE
  running --> folding_prepare: unbound turn, crash loop, stop
  folding_prepare --> running: turn began (from running)
  folding_prepare --> standby: turn began (from standby)
  folding_prepare --> integrating
  folding_prepare --> kept: capture_failed
  integrating --> folded
  integrating --> kept
  kept --> folded
  folded --> cleaned
```

(`resuming` is unchanged from §7 and omitted here.)

**Settling** keeps the session alive and only tidies the workspace. It is optimistic: **every outcome that is not clean goes to `folding_prepare`**, whose path (stop writers, capture again, integrate, `kept` if it really fails) is unchanged and idempotent over work already merged. Settling never waits on a neighbour across ticks.

| Step | Action | Not clean -> |
| --- | --- | --- |
| 1 | Persist `settling`. Messages to the clone now queue (route `wait`); leases stay held. | |
| 2 | `members.cancelClone`; `execution.cloneStatus` must be `live`/`hibernated` with turn `idle`. | turn `working` -> `running`; `stopConfirmed:false`, `unknown`, `absent` -> `folding_prepare` |
| 3 | `workspace.captureReadOnly`: the capture of §6 Step 1, **read-only** (nothing staged, committed or pinned; a dirty worktree is marked `dirty`). The root `.gemini-web/` (the gemini-web session record) is not listed by any capture, so it never retains a folder and `recycle` leaves it. It is its own operation, not an option of `capture`, so a Body without it rejects the call instead of committing on a live seat. | judged after step 4 |
| 4 | Read `cloneStatus` again. A turn counter incremented synchronously when `onCloneTurn` arrives (before the manager lock) tells whether a turn finished since step 2. | turn `working` or counter moved -> `running` (manifest discarded); then a failed capture, a `dirty` worktree, retained loose files / `repositories` / `skipped`, status not idle, or a stop -> `folding_prepare`, which stops writers before the safety commit |
| 5 | `workspace.integrate` with the `mergeable` rule of §6 Step 2. A branch that is merely not eligible is `left` and is clean. | `conflict` or `refused` -> `folding_prepare`. From here on, falling back clears `recycling`, `result`, `noted` and sets `forced`, so a half-tidied workspace never bounces back to `running` and is noted again accurately. |
| 6 | `tasks.note` per key (§6 Step 2.5; the headline says `integrated` instead of `folded`). | retryable failure -> `folding_prepare`; permanent refusal = accepted |
| 7 | Persist `recycling`, then `workspace.recycle({cloneDir, manifest})`. | any failure -> `folding_prepare` |
| 8 | Release only the keys and dropped keys snapshotted at step 1 (a late `confirm` that added a key keeps it, and the clone goes to `running`). Reset the assignment: `keys={}`, `dropped=[]`, `noted=[]`, manifest, result, `refusedAt`, `reason`, `handedBack`, `offered=[]`, `complete=false`, `everStarted=false`, `turns=0`, `turnsSinceLaunch=0`, `zeroTurnLaunches=0`, `reminders=0`. `idleSince=now()`, `standby`; release queued deliveries. | |

- **`workspace.recycle`** (new effect and workspace operation): two phases. First validate **all** records, removing nothing on any failure: each is in the manifest and a direct child of `<cloneDir>/repos`; each worktree that still exists was inspected, its `.git` points to its admin folder, it is clean (no uncommitted or untracked non-ignored files), `HEAD` equal to the captured `head`. Then, per record, pin its unreferenced commits (`refs/clone-kept/…`), remove the folder, `git worktree prune` and `git branch -d` that record's own branch (merged only; never a wildcard over earlier assignments' branches). `-d` judges against the repository's `HEAD`, so a branch it refuses but `target` contains is removed with `update-ref -d` at its read head; `cleanup` does the same. A folder that cannot be removed leaves the remaining records in `worktrees.json`; success resets it to `[]`. `<cloneDir>` (the live session's `cwd`), `.bellteam-clone/`, the `out` link and `clone-out/<cloneId>/` stay. Already-removed worktrees are success. It is a new operation name, not a flag on `cleanup`: a Body without it rejects the call and the clone folds normally, instead of an old `cleanup` deleting a live folder.
- **Late replies**: step 8 adds the released keys to `pastTaskKeys`, which the SC4a main-seat banner names once the clone is gone.
- **Safety commits across a restart**: a capture marks `dirtyPreserved` for any non-merge commit by `seat-clones@bellteam.invalid` in `baseSha..HEAD`, so a safety commit made before a lost manifest is still never merged.
- **Restart** in `settling`: with `recycling` set, repeat step 7 (the merge and notes are done); otherwise start again at step 2. All steps are idempotent; a repeated note is harmless.
- **Stop** (`stopAll`, `stopBot`, forced) during `settling` -> `folding_prepare`; a `recycling` clone finishes step 7-8 first and is then folded as `standby`. A Bot being removed gets no settling step.

**Standby** = unfolded, warm, holds no key and no lease. A turn that ends `stopped` does not start settling. `idleSince` is reset when any clone turn ends (an Owner message answered in standby), and the clock does not run out while a turn is `working` or its state is `unknown`. `IDLE_STANDBY_MS = 90_000`. There is **no cap on turns or reuses** (Owner, Option 2).

- **Teardown**: when `now() - idleSince >= IDLE_STANDBY_MS` with turn `idle`, or at once on `cloneStatus == absent`, stop or removal -> `folding_prepare` (reason `standby_expired` / `stopped`). It holds no key, so a folder with no artifacts goes straight to `folded` -> `cleaned` without a note; artifacts follow §6 as for any unbound clone. A turn that began just before (`busy`) returns it to `standby`, not `running`.
- **Lock-free calls**: `bind` and `confirm` move a standby clone to `running` outside the manager lock (cancelling its timer and clearing `idleSince`), so teardown and reuse re-check `standby` with no key after every await; the lost-bind repair of `held` also moves a standby clone to `running`; each resets `turns`, `turnsSinceLaunch`, `reminders`. `held` only reads standby clones: teardown happens inside the lock.
- **Timer**: the manager arms its own timer for `idleSince + 90 s` (on entering `standby`, on each `idleSince` reset, and at child load and resume); the 60 s `tick` alone would stretch 90 s to 150 s. No timer is re-armed while the turn is `working`/`unknown` or after a `busy` bounce (the turn end and `tick` bring it back). A saved `idleSince` in the future is set to now. Quiesce and disconnect clear the timers before draining.
- **Reusable** (checked under the manager lock by `dispatch`, and by `held` for `openKeys`): a `standby` clone of the Bot whose `cloneStatus` state is `live` or `hibernated` (gemini-web and hibernated seats) with turn `idle`, whose launch harness equals the Bot's current harness (else it is torn down), with the Bot registered, local, not stopped, not being removed, and every seat clone started (§5.1). The one with the newest `idleSince` is taken. Demand, conflict and R1 rules (§5.1) apply unchanged. A standby clone that cannot be reused blocks a new clone but never the reuse of another standby clone; 90 s is its lifetime, not a wait before a clone.
- **Reuse** (`standby -> running`): persist `running` with `offered` = demand keys, `prompt` = `nudgePrompt`, `reusePrompt` = the reuse text and `everStarted=false`, `turns=0`, `turnsSinceLaunch=0`, `reminders=0` (an Owner turn during standby must not make the reused clone look unbound), rewrite `CLONE_TASK.md`, return the `cloneId`, then outside the lock `execution.sendClone(sessionName, text, {origin:'sweep'})`. The text is `nudgePrompt` preceded by: your earlier worktrees were integrated and removed; start only ready tasks; create new worktrees with `bellteam-clone-worktree`. While that send is in flight the sweep leaves the clone alone. `CLONE_GONE` -> `folding_prepare` (the next sweep spawns); any definite `not_started` (by its `effect`, or `BOT_RATE_LIMIT_WAIT`, `AI_STOPPED`, `BOT_UPDATE_HOLD`, `BOT_BROWSER_WAIT`, `CLONE_LAUNCH_HELD_*`, `CLONE_RESUME_UNAVAILABLE`) with no key -> `standby` with the old `idleSince` and `offered=[]`; an unknown effect stays `running`, and the idle nudge (§5.7: no key, no completed turn) and a resume send `reusePrompt`, not `CLONE_TASK.md` (cleared at step 8). A turn that ends while the send is in flight is evaluated when it returns. A reused clone that takes nothing is folded by §5.6(b) with the R1 back-off, as a new clone is.
- **`bind` in standby** (the Owner asked the standby clone to take a task): accepted, -> `running`, then the same rules. `bind` in `settling` is refused with `CLONE_NOT_RUNNING` (only reachable by a raced turn, which also sends settling back to `running`; the start is retried).

`CLONE_TASK.md` replaces "the clone folds when all of them have ended" with: finished work is integrated at once and its worktrees removed; the seat stays 90 s for more ready tasks; make a new worktree for each new assignment.

### Step 1: Stop & Full Capture (`folding_prepare`)
1. **Always stop writers first (`H3`)**: `members.cancelClone` and `SC2.stopClone`; capture only when `stopConfirmed: true` **and** the session is `absent`; otherwise retry. Wait for the current turn up to `FOLD_SETTLE_MS = 60_000`, then force (`M2`).
2. **Full-directory manifest across ALL of `<cloneDir>` (`B5`)**:
   - Exclude ONLY `<cloneDir>/.bellteam-clone/` and reinstallable dependency caches by exact name (`node_modules`, `.venv`, `__pycache__`, `.cache`).
   - For every git worktree recorded in `worktrees.json` (plus any `.git` dir/file found anywhere under `<cloneDir>`):
     - A recorded `worktreePath` outside `<cloneDir>/repos` is not touched; it is listed in `skipped`.
     - Git is never left to discover the repository from the clone's folder: the admin folder `G` is the `<repoPath>/worktrees/*` entry whose `gitdir` names `<worktreePath>/.git`; capture runs with `--git-dir=G --work-tree=<worktreePath>`. Without `G` or the folder, `head`/`commits` come from the recorded branch in `repoPath`; if that cannot be read, the record is `skipped`. A `.git` that is not the pointer to `G` is listed under `repositories`.
     - Dirty non-excluded files are committed on the clone's branch with `git commit --no-verify` (`dirtyPreserved: true`, `B5`).
     - Commits come from **this worktree's own `HEAD` reflog** since `baseSha` (`C5`). Shared stashes are informational only.
   - All other files outside `.bellteam-clone/`, the `out` link and tracked, unmodified files of clean worktrees are listed as `{relativePath, bytes, sha256}` (`C7`).
   - The manifest is saved in `state.json` -> `integrating`. A capture failure -> `kept` (`capture_failed`), folder untouched.

### Step 2: Integrate (`integrating`, Body as seat user, idempotent)
1. **Merge** each worktree's clone branch into its `target` only when all hold:
   - the clone has at least one key, **every** key is `done` (`retired` is not enough), nothing was dropped or handed back;
   - every binding is `verified:true` (SC3 lease);
   - `target` exists, is not the remote default branch (`main` goes through a PR), and contains `baseSha`;
   - the worktree has no safety commit (`dirtyPreserved` -> `left`) and its `HEAD` is the clone branch (else `left`, and the note names where the work is);
   - `realpath(repoPath)` is inside `<bot.project>` (else `left`). Named protection: wrong target; it blocks nothing, folding completes.
2. **How**: a branch already contained in `target` is done. A `target` named in any worktree's `rebase-merge/head-name`, `rebase-apply/head-name` or `BISECT_START` is "another git operation in progress" (retry). Otherwise **always** run `git merge-tree --write-tree <target> <branch>` first (no tree is touched); conflict -> `kept`, no merge is started. Clean: if `target` is checked out in a worktree, `git merge --no-ff --no-edit --no-verify` there (git refuses to overwrite uncommitted files); else `commit-tree` + `update-ref <ref> <new> <old>` (compare-and-swap). No `merge --abort` on a conflict path. Commit SHAs are preserved, so `todo done` evidence stays valid.
3. **Not eligible is routine, not a failure**: the branch is simply left in the repository (cleanup deletes merged branches only) and named in the task note. The next worker or integrator takes it from the chart.
4. **Failure**: a conflict -> `kept`. A refusal that changes nothing (uncommitted overlap, another git operation in progress) is retried each tick; after 60 min -> `kept`.

5. **Task note (`SC1c`)**, one per bound or dropped key: clone number and `cloneId`, fold reason, per worktree `merged into <target>` / `left on branch <branch> <head>`, the `out/` destination, the retained folder if any, and `throughline detail --clone <cloneId>` (`H5`). With no key there is nothing to note. `noted` is saved per key, so a retry after one failure does not repeat accepted notes. The note owed on entering `kept` (from `folding_prepare` too) follows the same rule and is retried there without holding a lease.
6. -> `folded`, releasing the leases.

### Step 3: Cleanup (`folded` -> `cleaned`, `C5`, `C6`)
- Only when `SC2.cloneStatus === "absent"` (else stop it, or retry if `unknown`).
- **Retain instead of delete**, only for: loose files outside `out/` and outside recorded worktrees, `repositories`, `skipped`. The folder is then left as it is (-> `cleaned`; the note names it); whoever takes the work removes it, bot removal removes it with the project. Files git ignores inside a recorded worktree do not retain; commits reachable from any branch or remote-tracking ref do not retain; any other captured commit is pinned as `refs/clone-kept/<cloneId>/<n>` and neither retains nor blocks the merge. One function decides this and both integrate (the note names the folder) and cleanup use it.
- Otherwise: remove each recorded worktree, `git worktree prune`, `git branch -d` merged `clone/<cloneId>-*` branches only (never `-D`), `rm -rf <cloneDir>`.

### `kept` (real failure only)
- The workspace and branches stay. Leases are released, so the main seat or another worker can take an unfinished task. The task note states the failure; the clone stays in the clone list (SC4 list). No message, reminder or nudge is sent.
- Self-exit without an acknowledgement: Step 2 is retried with backoff `5m, 15m, 60m` (not for `capture_failed`); it leaves `kept` when the merge succeeds, the branch is already contained in `target`, or `<cloneDir>` has been removed by whoever resolved it.

---

## 7. Complete State-Transition Table (`state x event -> next state`, `M2`)

| Current State | Event | Next State | Action / Invariant |
| --- | --- | --- | --- |
| `(none)` | `SC1` `dispatch` with the §5.1 conditions | `spawning` | Persist the unbound clone; create `<cloneDir>` + `CLONE_TASK.md`; call `SC2.runClone` |
| `spawning` / `running` / `resuming` | `bind` (SC3 lease) | unchanged | Add the key to `taskKeys` (unconfirmed) |
| `spawning` / `running` / `resuming` | `confirm` | unchanged | Mark the key confirmed; a later `ready` with no holder reads as handed back |
| `spawning` / `running` / `resuming` | `unbind`, or unconfirmed binding expired (§5.3), or key held by another session (§5.5) | unchanged | Remove the key and its lease |
| `spawning` / `running` / `resuming` | fold trigger (§5.6) with no key | `folding_prepare` | Reason `unbound` |
| `running` | fold trigger (§5.6) with a key (**v6**) | `settling` | Reason `handed_back` if any key was handed back, else `ended`; R1 back-off for handed-back keys as before |
| `spawning` / `resuming` | fold trigger (§5.6) with a key | `folding_prepare` | No live session to keep warm |
| `settling` | steps 2-7 clean (§6.1) | `standby` | Leases released, `idleSince=now()`, queued deliveries released |
| `settling` | a turn began | `running` | No force; settle again when idle |
| `settling` | not clean, stop, or `removeBot` | `folding_prepare` / `cleaned` | §6.1 table; `removeBot` prunes as for any state |
| `settling` | `body_or_child_restart` | `settling` | §6.1 Restart |
| `standby` | dispatch reuse, or `bind` | `running` | §6.1 Reuse |
| `standby` | `reply_arrived` (`SC4a`), turn ends | `standby` | Delivered to the clone session; `idleSince` reset at turn end |
| `standby` | idle 90 s, `absent`, harness changed, stop | `folding_prepare` | §6.1 Teardown; never resumed |
| `standby` | `body_or_child_restart` | `standby` / `folding_prepare` | `live`/`hibernated`/`unknown`: keep and re-arm from the saved `idleSince` (already expired = tear down once `idle`); `absent`: tear down |
| `folding_prepare` | `busy` from a turn begun after standby expiry (not a stop) | `standby` | `idleSince` reset at that turn's end |
| `spawning` | `launch_accepted` | `running` | Persist `sessionName`; flush any queued `SC4a` replies to clone |
| `spawning` | `launch_held` (`MEMORY` / `SEAT`) or definite `not_started` (`launch_failed`) | `cleaned` | Release lease; flush any queued `SC4a` replies to main seat `<botId>` (`M2`); remove empty `<cloneDir>` |
| `spawning` | permanent refusal (`CLONE_UNSUPPORTED`) | `cleaned` | Release lease; back off the offered tasks (R1). No per-Bot or per-harness record is kept |
| `spawning` | `BOT_RATE_LIMIT_WAIT` / `AI_STOPPED` | `cleaned` | Release lease; offered again later |
| `spawning` | `launch_unknown` (timeout / IPC drop) (`M2`) | `spawning` | Keep leases & `<cloneDir>`; reconcile via `SC2.cloneStatus` on next tick (`H4`) |
| `spawning` | `reply_arrived` (`SC4a`) | `spawning` | Queue reply until `running` (or flush to main on `launch_failed`) |
| `spawning` | `stop_bot_or_global_stop` (`SC7`) | `folding_prepare` or `cleaned` | Call `SC2.stopClone`; confirmed `not_started` with no key -> `cleaned` (flush queued replies to main); else `folding_prepare` |
| `spawning` | `body_or_child_restart` | `running` / `spawning` / `cleaned` | `SC2.cloneStatus`: `live`/`hibernated` -> `running`; `unknown` -> `spawning`; definite `absent` -> release leases, flush queued replies to main, `cleaned` when it holds no key, else `resuming` (`H4`) |
| `running` | `reply_arrived` (`SC4a`) | `running` | Deliver directly to clone `sessionName` (waking if `hibernated`) |
| `running` | idle nudge condition (§5.7, 60s sweep) | `running` | Nudge this clone's `sessionName` |
| `running` | `clone_hibernated` (`H3`) | `running` | Remain `running` (hibernated is alive, not crashed) |
| `running` | `clone_exited_unexpectedly` (`cloneStatus == absent`, fold trigger not met) (`B4`) | `resuming` | Keep lease & `<cloneDir>`; relaunch same `cloneId` in same `<cloneDir>` |
| `running` | `stop_bot_or_global_stop` (`SC7`) | `folding_prepare` | Unfinished keys are never merged: branch left, task note, lease released |
| `running` | `body_or_child_restart` (`B4`, `H4`) | `running` / `folding_prepare` / `resuming` | `cloneStatus` or `SC1b` == `unknown` -> stay `running`; `live`/`hibernated` -> `running`; `absent` + fold trigger -> `folding_prepare`; `absent` otherwise -> `resuming` |
| `resuming` | `launch_accepted` | `running` | Resume work in same `<cloneDir>` with same `cloneId` (increment `consecutiveZeroTurnLaunches` if previous launch exited with 0 completed turns; reset to 0 once a turn completes) |
| `resuming` | `launch_held` (`MEMORY` / `SEAT` / `BOT_RATE_LIMIT_WAIT`) or `launch_failed_transient` (`C6`) | `resuming` | Retry on next 60s sweep; keep lease & `<cloneDir>` |
| `resuming` | `CLONE_RESUME_UNAVAILABLE` | `resuming` | Relaunch with `resume:false`; not a permanent failure |
| `resuming` | `AI_STOPPED` | `resuming` | Retry after the stop ends |
| `resuming` | `launch_unknown` (`C6`) | `resuming` | Query `SC2.cloneStatus` before relaunching (same as `spawning`) |
| `resuming` | `launch_failed_permanent` OR `consecutiveZeroTurnLaunches >= 3` (`B4`, `C6`) | `folding_prepare` | Breaks crash loops; unfinished work is left on its branch and noted |
| `resuming` | `reply_arrived` (`SC4a`) | `resuming` | Queue until `running` (or flush to main once it folds) |
| `resuming` | `stop_bot_or_global_stop` (`SC7`) | `folding_prepare` | As for `running` |
| `resuming` | `body_or_child_restart` | `resuming` | Re-run reconciliation on next tick |
| `folding_prepare` | `turn_never_settles` (`FOLD_SETTLE_MS`) (`M2`) | `folding_prepare` | Force `SC2.stopClone(sessionName, { force: true })` then capture |
| `folding_prepare` | `stop_unconfirmed` (`busy`/`unknown`/`stopConfirmed:false`) | `folding_prepare` | Retry next sweep; force after `FOLD_SETTLE_MS`; no capture |
| `folding_prepare` | `busy` from a turn begun after the idle read (not a stop event) | `running` | No force; fold again when idle |
| `folding_prepare` | `manifest_persisted` | `integrating` | `FoldManifest` durably saved (lease stays held, `B4`) |
| `folding_prepare` | `capture_failed` (`B5`) | `kept` | Folder untouched; task note; lease released |
| `folding_prepare` | `reply_arrived` (`SC4a`) (`M2`) | `folding_prepare` | Fallback-route reply to main seat `<botId>` with finished-clone banner |
| `folding_prepare` | `stop_bot_or_global_stop` (`SC7`) (`M2`) | `folding_prepare` | Force `stopClone` and continue capture (never discard finished work) |
| `folding_prepare` | `body_or_child_restart` | `folding_prepare` | Idempotently re-run `stopClone` + capture (`<cloneDir>` intact) |
| `integrating` | merged or not eligible, notes accepted | `folded` | Release leases |
| `integrating` | merge conflict, or refusal older than 60 min | `kept` | Task note; release leases |
| `integrating` | merge refused without change / `tasks.note` retryable failure | `integrating` | Retry next tick (every step is idempotent) |
| `integrating` | `tasks.note` permanent refusal | `folded` | Diagnostic; nothing else is lost |
| `integrating` | `stop_bot_or_global_stop` / `reply_arrived` | `integrating` | Folding continues (no AI involved); replies go to main with the finished-clone banner |
| `integrating` | `body_or_child_restart` | `integrating` | Re-run Step 2 |
| `kept` | retry succeeds, branch already in `target`, or `<cloneDir>` gone | `folded` | No acknowledgement needed |
| `kept` | retry fails / restart / stop / reply | `kept` | Workspace intact; replies go to main |
| `folded` | `cleanup_ok` (after `cloneStatus == "absent"`, `C6`) | `cleaned` | Folder removed, or retained per §6 Step 3 |
| `folded` | `cleanup_wait_stop` (`cloneStatus != "absent"`, `C6`) | `folded` | If `live`/`hibernated`, call `SC2.stopClone`; if `unknown`, retry next 60s sweep |
| `folded` | `cleanup_failed` (only a failed `rm` of the folder) | `folded` | Log diagnostic; retry cleanup on next 60s sweep |
| `folded` | `reply_arrived` (`SC4a`) (`M2`) | `folded` | Fallback-route reply to main seat `<botId>` |
| `folded` | `body_or_child_restart` | `folded` | Resume idempotent cleanup on startup |
| `cleaned` | `reply_arrived` (`SC4a`) | `cleaned` | Fallback-route reply to main seat `<botId>` |
| `cleaned` | `(24h retention elapsed)` | `(pruned)` | Remove closed record from `state.json` |
| `(any)` | `resume_all`, or child start with AI enabled | unchanged | Dispatch runs again; no folded or kept clone is relaunched |
| `(any)` | 60s sweep and the registry positively answers no such Bot (deleted while the child was down; a failed read changes nothing) | `cleaned` | Prune that Bot's records, as `removeBot` |
| `(any)` | `removeBot(botId)` (`SC7`, confirmed Bot deletion) | `cleaned` | Prune records only; sessions were stopped before `bots.remove` and folders went with `bot.project` |
| `awaiting_main_adopt` / `adopting` / `failed_preserved` (saved by v4) | child start | `folding_prepare` | Stop is re-confirmed and capture re-run; records without `target` are left on their branches |

---

## 8. Safety Guards & Named Protections (`SECTION guards`)

| Guard | Named Protection | Self-Exit Proof |
| --- | --- | --- |
| `taskKey -> cloneId` leases held until the fold is recorded + atomic `bind` before `todo start` (`B3`, `B4`) | **Overwriting existing state / data loss** | Released on `folded`/`kept`, by `unbind` / unconfirmed expiry / another holder, or `cleaned` after definite `not_started`/`absent` |
| **v6**: capture without stopping the session, then `workspace.recycle` removes a worktree only if still clean at the captured `head`; every doubt folds | **Data loss** (a live seat could still write) | Settling ends in `standby`, `running` or `folding_prepare` within one pass; only a restart re-runs it |
| `lattice` refuses main's `todo start` on a leased task (`TASK_LEASED_TO_CLONE`, only in `spawning`/`running`/`resuming`/`folding_prepare`, with `settling` reported as `folding_prepare`), and a clone's start when `bind` fails or another session holds the task (`B3`, `C2`) | **Overwriting existing state** | Clears as soon as the clone reaches `standby`/`integrating`/`kept`/`folded` |
| Folder deleted only when nothing in it is unrecorded (§6 Step 3), full-dir manifest, `--no-verify` safety commit (`B5`) | **Data loss** | A retained folder blocks nothing |
| Merge only verified, finished work, never into the default branch, never over uncommitted files (§6 Step 2) | **Overwriting existing state** | Ineligible work stays on its branch and folding completes; `kept` leaves by itself once merged or removed |
| `browser_*` and the browser WebSocket refused to a clone (`SC3`, `H6`) | **Overwriting existing state** (one browser per Bot; a clone would close the main seat's page) | The clone notes and retracts the task; the main seat does it |
| Live registry check for `<botId>-clone-<12hex>` (503 on registry unavailable, 400 on unknown) (`B1`) | **Privilege escalation / wrong target connection** | Valid registered clones pass; transient 503 clears once `seat-clones` child is ready |
| Existing `LaunchGate` memory hold (sweep launches, `execution`) & global Claude cap (SC1, `lattice`) (`H2`) | **Data loss / host OOM crash** (Owner 2026-11-22 & 2026-11-28) | Held tasks stay unclaimed and are re-offered automatically on the next 60s sweep |
| Bot removal halts while a clone session is not confirmed stopped (usually `BOT_STOP_UNCONFIRMED` from `transport.stop`; otherwise `CLONE_STOP_UNCONFIRMED` from `stopBot`) | **Data loss / overwriting existing state** (`bots.remove` deletes `work/.clones` under a live writer) | Nothing is latched, and it does not resolve alone: the removal is requested again (`members` only writes a log line). On `BOT_STOP_UNCONFIRMED` `stopBot` was never called and the clone keeps working; on `CLONE_STOP_UNCONFIRMED` the barrier is released (`releaseBot`) and the 60s sweep keeps force-stopping the clone |
| Three relaunches in a row without a completed turn end the relaunching (`resuming` -> `folding_prepare`) | **Overwriting existing state**: the exit of the lease refusal above | No human step: it folds, and the task is offered again after its back-off |
| **Explicitly omitted**: per-Bot concurrency cap | None (Owner 2026-12-28 ruling + `SECTION guards`) | N/A — omitted by design |

---

## 9. Implementation Slices

1. **Contract rollout** (this design, `module.json` ports, feature map, ownership).
2. **Runtime (first, blocks SC2)** (Molly): a local seat launch may use `cwd=<project>/work/.clones/<cloneId>` while env loads from `<project>`, carrying exactly the three `THROUGHLINE_*` variables (same names on resume). Today `aiterm-client.mjs` `call()` and `run-seat-aiterm-launch.mjs` refuse both. Acceptance: each harness finds project rules and MCP config from the clone cwd and applies `addendumPrompt`.
3. **Throughline** (Liveryn): SC5.
4. **Lattice** (Snow White: `started_session` release; Flora: SC1, SC1b, `leaseOf` / `bind` / `unbind` calls, cap, pending-write routing).
5. **Execution** (Kilo) + **Gemini Web** (Freesia): `clone-seats`, `notify` with clone, clone mode.
6. **Conversation** (N102) + **Usage** (Mika) + **Members** (Velota): SC4, SC8b, `use_secret` cwd, wait/schedule clone identity.
7. **Integration / packaging** (Molly): SC3 entrances, `browser_*` refusal, SC7 wiring, child hosting (`container-update-host.py` `MODULES`, artifact package/verify/install, publish workflow, catalog; the host updater ships before the first module row), packaging of `bellteam-clone-worktree` (script authored by `seat-clones`, owns `worktrees.json`).
8. **Seat Clones core (`seat-clones`)** (Ark Ranger Blue): `CloneManager`, `WorkspaceIsolator` (`C5`, `C7`, integrate), `FoldCoordinator` (`C6`), `state.json`.

**Clone authority rollout (feat-clone-same-authority)**: `integration` (`mcp-tools`: replace `CLONE_TOOLS`/`cloneRefusal` with the `browser_*` prefix, arm role reads for a clone; `seat-mcp`: drop the call-bridge refusal, plain configure for a clone), `members` (`assertCloneSchedule` removed; `startWait` ownership and process waits as above; `profiles-mcp`: serialized doc edits, clone relative paths, user-rules citation; pages `process-waits.md` "Seat-clone waits" and `schedules.md` "Caller limits"), `integration` also passes the clone to the member and conversation tools (relative image paths; test `test/seat-clones-child.test.mjs`), `gemini-web` (`assemble.mjs`: call-bridge backend for a clone, `X-Bellteam-Seat` = the clone seat; its README still names a clone tool allowlist), `seat-clones` (`taskText` in `manager.mjs`). `use_secret` and the browser WebSocket refusal stay as they are.

**v6 rollout (feat-clone-idle-standby-90s)**: all inside `seat-clones`: `manager` (states, settle, standby timer, reuse), `workspace` (`recycle`, worktree naming), `workspace-cli`, `seat-clones-parent` and `seat-clones-protocol` (effects `workspace.captureReadOnly`, `workspace.recycle`). No port shape of `lattice`, `execution`, `conversation`, `members` or `integration` changes: `held`/`dispatch`/`leaseOf` keep their shapes and values, and `claude.load` already counts working turns only. Ship order: any (a child with an old Body folds as in v5). `state.json` rolls forward only (an older child leaves `settling`/`standby` records untouched).

**v5 rollout (fix-clone-fold-no-chat-handoff)**: Flora `tasks.note` (SC1c) -> `seat-clones` (`manager`, `workspace` integrate, parent/protocol) -> conversation (N102: remove `deliverFoldHandoff`) and integration (Molly: remove `clone_fold_ack`, wire `tasks.note`). The Body that answers `tasks.note` ships before or with the child; with an older Body the clone waits in `integrating` and nothing is lost. The Body side of `deliverFoldHandoff` (parent forwarding, effect list, application wiring, conversation facade) is removed **with or after** the new child: an old child still calls it. Undelivered v4 `handoff-` rows are dropped at Body start (N102), because they would start a main turn asking for a removed tool; the v5 fold writes the same facts to the task note. `state.json` rolls forward only (a v4 child would hold the leases of `integrating`/`kept`). Also removed: `foldAck` in protocol, dispatcher, IPC, parent and `mcp-tools`; the `execution.mainState` effect (its only caller was the handoff); the handoff diagram, port, records and envelope in `conversation/clone-route.md` (N102).
