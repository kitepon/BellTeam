# Seat Clones (`seat-clones`) — Architecture & Public Contracts (Design v3)

- **Status**: **Design v3** = Eternity-audited v2.1 (`CONDITIONAL_PASS`, C1–C7) plus the neighbor-owner contract changes agreed on `2026-12-28` (Liveryn, Snow White, Flora, Kilo, Freesia, N102, Mika, Molly, Velota). Eternity audited the v3 delta at `70d1e21f` (conditional pass); R1–R9 are folded in as written, so no re-audit is needed. Owner: **Ark Ranger Blue (`bot-debf0bcb`, BellTeam席分身)**. Neighbor ports below are targets, not implemented.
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

`seat-clones` runs as its own **hot-swappable child module** (same process placement as `work-graph`, `lattice`, and `approval-box-extension`), owning all clone lifecycle state, `taskKey -> cloneId` leases, workspace isolation, and 2-phase folding.

Module metadata is registered in [`module.json`](module.json) (`H8`); before any implementation slice is coded, the feature map (`scripts/render-feature-map.mjs`), `data-flow.md`, `module-ownership.md`, and the neighbor module READMEs (`lattice`, `execution`, `gemini-web`, `conversation`, `integration`, `throughline`) will be updated with their new ports in the same contract rollout.

| Responsibility | Owner | Notes |
| --- | --- | --- |
| `seat-clones` child (`CloneManager`, `WorkspaceIsolator`, `FoldCoordinator`, atomic `state/seat-clones/state.json`), Body facade, MCP `clone_fold_ack` | Ark Ranger Blue (`bot-debf0bcb`, BellTeam席分身) | Single state owner for clone lifecycles, leases, and fold manifests |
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
    Mgr["CloneManager<br/>taskKey -> cloneId lease (until folded, B4)<br/>state machine + restart reconciliation"]
    WS["WorkspaceIsolator<br/>on-demand git worktree (dir or file .git, M1)<br/>full cloneDir manifest + --no-verify (B5)"]
    Fold["FoldCoordinator<br/>Phase 1 stopClone + capture<br/>Phase 2 main adopt + clone_fold_ack"]
    Store["/srv/bellteam/state/seat-clones/state.json<br/>(atomic rename)"]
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

  Sweep -->|"SC1: clones.dispatch(candidates + conflict verdicts)"| SCFacade --> Mgr
  Mgr -->|"SC1b: tasks.state({taskKeys}) (B2)"| TaskState
  Mgr <-->|"atomic read/write"| Store
  Mgr --> WS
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
| **SC1** `clone-dispatch` | `lattice` -> `seat-clones` | `dispatch({botId, mainRunning, readyTasks:[{taskKey,projectId,planKey,taskId,title,prompt,conflict}], inProgressCloneTasks: taskKey[]}) -> {claimedTaskKeys, heldTaskKeys}`. Returns as soon as each claimed lease is persisted in `spawning` ("claimed" = lease persisted); `runClone` runs afterwards inside `seat-clones` and its outcome enters through the §7 table (the nudge effect times out at 30 s and holds the `shared` write lane). `prompt` = design memo + done condition. Only `ready` tasks are offered. **New clones spawn only when `mainRunning === true`** (Owner `2026-12-28`); otherwise `claimedTaskKeys: []` and `lattice` nudges main as usual, while `heldTaskKeys` is still returned. **At most 1 new clone per Bot per 60 s sweep tick** (Owner `2026-12-28`): `seat-clones` keeps the last claim time per Bot in `state.json` and claims nothing within 55 s of it, so a second call in the same tick claims nothing and sweep jitter does not skip a tick. Unclaimed tasks are offered again next sweep. This is pacing, not a total cap. `heldTaskKeys` = keys among `readyTasks` + `inProgressCloneTasks` leased in `spawning\|running\|resuming\|folding_prepare`; `lattice` never nudges main for them (it falls back to skipping by chart `started.session` only when `seat-clones` is unavailable, C1). Runs every sweep tick **before** the nudge skips (working/cooldown/cap), only for charts whose reminder switch is ON. `conflict` = `"clear"\|"unjudged"\|{conflictsWith}` per plan from `todo independence --plan P --json` (`conflicts_with_active` + `serialize_pairs`); `conversation`-mode, missing/stale coverage or uncovered active tasks = `unjudged`. **`clear` and `unjudged` spawn; only `conflictsWith` blocks** (Trony ruling `2026-12-28`: non-code plans are unjudged and must get clones; isolation + 2-phase fold protect against overwrite), and `conflictsWith` is also checked against tasks claimed earlier in the same batch. The Claude working cap is applied here: `claude.load` (lattice) counts working clones via `cloneLoad()`; over the cap the task is left unclaimed. Unavailable is distinct from "nothing held" (throw or `available:false`), because the C1 fallback depends on it. |
| **SC1b** `lattice-clone-tasks` | `seat-clones` -> `lattice` | `tasks.state({taskKeys}) -> {states:{[k]: {status:"ready"\|"in-progress"\|"pending"\|"blocked"\|"done"\|"retired", openWait:"none"\|"process_wait_own"\|"other_wait", holderSession, evidence} \| "unknown"}}`. A key missing from the `--open` read is re-read with `todo show`. Independent of reminder switches. `unknown` = no transition. `tasks.state` is in `LATTICE_READ_METHODS`, so this call-back never queues behind the sweep. `openWait`: `other_wait` = any unmet predecessor or open connection other than the clone's own process wait; status `blocked` is treated the same. `holderSession` needs `@quolu/lattice` to expose `started_session` (`todo status` `active_set[]`, `todo show`); BellTeam classifies `openWait`. |
| **SC2** `clone-seats` | `seat-clones` -> `execution` | `runClone({bot,cloneId,sessionName,project,cwd,resume,origin:"sweep"\|"delivery",envOverrides,addendumPrompt,initialPrompt}) -> {accepted:true,sessionName}` (= launched and `initialPrompt` submitted). Errors `{code,effect:"not_started"\|"unknown",permanent,resetAt?}`: `CLONE_LAUNCH_HELD_MEMORY` (sweep origin only, never a reply wake), `CLONE_LAUNCH_HELD_SEAT` (gemini-web auth/browser/rate), `CLONE_LAUNCH_FAILED`, `CLONE_UNSUPPORTED` (permanent), `CLONE_RESUME_UNAVAILABLE` (retry with `resume:false`), `BOT_RATE_LIMIT_WAIT`, `AI_STOPPED`, `BOT_NOT_FOUND`. `sendClone(sessionName,message,{origin}) -> {accepted:true}` (idle nudge; wakes hibernated; `CLONE_GONE`). `cloneStatus({bot,cloneId,sessionName}) -> {state:"live"\|"hibernated"\|"absent"\|"unknown", turn:"working"\|"idle"\|"unknown"}` (an idle clone closed by execution stays `hibernated`; `unknown` never collapses into `absent`). `stopClone({bot,cloneId,sessionName},{force}) -> {result:"absent"\|"busy"\|"unknown"}` (`busy` only without force; cancels an in-flight launch). `onCloneTurn(listener)`: `{sessionName,cloneId,turnId,outcome,answer\|null,at}` for every finished turn; not guaranteed across restarts. `cloneLoad() -> [{sessionName,botId,harness,turn}]`. Separate clone registry; `LaunchGate` counts every clone launch; main `isIdle`/stop maps untouched. |
| **SC2 (delivery)** `turn` | `conversation` -> `execution` | `notify(bot,envelope,{clone:{cloneId,sessionName},queue,images,files,durableReceipt,onStatus})`; `onStatus` only (no turn report reaches main). Wakes from execution's persisted clone launch record; never starts fresh. `CLONE_GONE` (`not_started`) only when positively absent; held, `AI_STOPPED` and `CLONE_STATUS_UNKNOWN` stay queued. |
| **Main turn state** `observation` | `seat-clones` -> `execution` | Read of the main seat's running state and last turn end; drives main-idle handoff delivery and turn-ended-without-ack. Independent of chart reminder switches. `unknown` = no transition. |
| **SC2b** `gemini-web-seat` (clone mode) | `execution` -> `gemini-web` | One record per clone under `<cloneDir>`, written by `runClone` before accept (accepted at the `sent` event); `resume` without a chat URL restarts a blank chat with addendum + initial prompt. Delivery = open tab, one turn, close. Busy clone -> not started, execution queues (no steer in v1). `hibernated` = record and no turn; `stopClone` stops and deletes the record (idempotent). `envOverrides` ignored. Execution passes `botId`, `sessionName`, `cwd` on every call. |
| **SC3** `seat-clones` | `integration` <-> `seat-clones` | `resolveSession({sessionName}) -> {botId,cloneId,taskKey,cloneDir,state}\|null`, throws when unavailable: `null` -> 400 `BELLTEAM_SEAT_UNRESOLVED`, throw -> 503 `SEAT_CLONES_UNAVAILABLE`; a clone name never falls back to name matching. Applies to seat MCP, the MCP bridge entrance (`createMcpBridgeServer`) and internal HTTP (`resolveInternalSeat`, `seatSessionBotIds`). Resolves in `spawning\|running\|resuming\|folding_prepare`; `sessionName` is persisted with the lease. Handlers receive `{botId, clone:{cloneId,sessionName,taskKey,cloneDir}}`; `cloneId` is never taken from MCP arguments. |
| **SC3 lease** `clone-lease` | `lattice` -> `seat-clones` | `leaseOf({taskKey}) -> {cloneId,sessionName,state}\|null\|unknown`. Before `todo start`, `lattice` refuses `TASK_LEASED_TO_CLONE` when state is one of the four above and the caller session is not the holder (main or other clone); `unknown`/unavailable allows. `from` stays `botId`; optional `session` flows into `LATTICE_TODO_ACTOR_SESSION` next to `LATTICE_SEAT_ID`. A `LATTICE_WRITE_PENDING` completion targets `<botId>#<cloneId>`. Start/add check passes and the bug-cause lock stay per Bot. |
| **SC4a** `clone-route` | `conversation` -> `seat-clones` | Sender stays `botId`; a clone sender is stamped as `askerSeat:{kind:"clone",cloneId}` -> `from_seat`, and the envelope shows the reply address. `target <botId>#<12hex>` is stored as `target=botId` + `to_seat` (record validation ships in the Body first). Owner answers enter as `messages.enqueueUserTurn({target:botId,message,cloneId?})`. At **dispatch** time `resolveTarget(botId,cloneId) -> {route:"clone",sessionName}\|{route:"wait"}\|{route:"main",taskKey\|null,state}` (main adds the finished-clone banner). Unreachable = stays queued (never falls back); only a definite answer or module absent/disabled falls back. Per-clone queue lane. Accepted = durably saved. |
| **SC4a release / SC4b** `clone-delivery` | `seat-clones` -> `conversation` | `releaseCloneDeliveries(botId,cloneId)` on **every** transition where the route stops being `wait` (`running`, `folding_prepare`, `failed_preserved`, terminal) (conversation also re-asks at startup). `deliverFoldHandoff(botId,{handoffId,cloneId,taskKey,message}) -> {accepted:true,delivery_id}`; accepted = receipt fsynced (not read); same `handoffId` is idempotent, re-reminder uses a new one; `BOT_NOT_FOUND` permanent, else retryable. `seat-clones` decides idle timing and detects turn-ended-without-ack; a turn starting in between gets the handoff steered into it. |
| **SC4 list** `clone-route` | `conversation` -> `seat-clones` | `listActive(botId) -> [{cloneId,taskKey,state}]` appended to envelopes sent to main; omitted on failure. |
| **SC4c** | `execution` -> listener | `onCloneTurn` (SC2). `seat-clones` persists answers deduplicated on `(sessionName,turnId)` and counts completed turns for `consecutiveZeroTurnLaunches`. The fold handoff works with no answer. |
| **SC5** `clone session isolation` | `seat-clones` -> `Throughline` | New in Throughline: `THROUGHLINE_SESSION_KIND=clone`, `THROUGHLINE_CLONE_ID`, `THROUGHLINE_PROJECT_PATH=<bot.project>`; excluded from main `SelfTurns`; fail closed without clone ID or absolute project path. Codex clone rollouts under `<cloneDir>` must not leak into main observer feeds (isolated `CODEX_HOME` preferred, else Throughline excludes the clone path). `detail --clone <id> [time-spec]`: bad value exit 1, unknown id empty notice exit 0. **Limit**: gemini-web clone turns are not recorded until `turn-ingest` carries `cloneId`. |
| **SC6** | `work-graph` -> `seat-clones` | `listActiveClones()` read-only; optional phase 2. |
| **SC7** | `AiControl`/`BotAdministration` -> `seat-clones` | `stopAll() -> {unconfirmedBotIds,commandsConfirmed}` with a synchronous barrier; `stopBot(botId,{forRemoval})` (for removal it sets a per-Bot barrier: dispatch claims nothing; `releaseBot(botId)` lifts it if removal fails). AiControl owns the pause: at every child start, before the first dispatch/tick, the parent gives the child AiControl's current paused value and it replaces the saved one; `stopAll`/`resumeAll()` are updates between starts, both set the pause flag synchronously in call order (the latest call wins), and a failed `resumeAll` is retried by the parent while AiControl is enabled. **Only the global stop pauses `SC4b` delivery and reminders**; after `stopBot` they continue when main is next idle. The removal barrier is in memory and ends by `releaseBot`, `removeBot` or child restart; the parent calls `releaseBot` on every path that leaves the Bot registered (halt on an unconfirmed clone session, or a failed `bots.remove`); it is idempotent and a no-op for an unknown Bot. Removal order: see Members below. Execution stops clone sessions from its own registry, so global stop never depends on the child; SC7 only records state, idempotently, and reconciles at child start. |
| **SC8** | `approval-box` / `usage` | **SC8a**: clone calls `request_decision` etc. on the separate `approval-box` MCP (`session_label` dedup); it retracts and folds, the answer goes to main. Official-connector limit below. **SC8b**: `ask_owner`/`request_secret` store the `cloneId` from the resolved seat and deliver through SC4a `enqueueUserTurn`. `seat-clones` has no `uses` edge to `usage`. Usage parent and child ship before clones are enabled. |

**Members** (`registry`, `process-waits`): handlers get the trusted `clone` (never as `fork`, never from tool args).
- Process waits: `startWait` persists `cloneId` and requires `connect` = own `taskKey`; the command runs with `cwd=cloneDir`, env from `bot.project` (`commandRunner` must separate the two). Both notices target `<botId>#<cloneId>`; conversation SC4a **throws** (retryable) while the registry is unavailable so `settle` retries. A clone sees only its own waits. New `cancelClone({ownerId,cloneId}) -> {stopConfirmed}` kills live commands before Phase 1 capture on stop or forced fold.
- Schedules (checked in members `assertScheduleCaller`): a clone may set/remove only for its own Bot and only where both the given and the **stored** `connect` equal its `taskKey`. Command schedules run in `bot.project` and count as `other_wait`.
- `runClone` never calls `prepareStartupContext` (it rewrites the main seat's files); clone context goes through `addendumPrompt`.
- Bot removal: `bots.remove` deletes `bot.project` including `work/.clones/`, so `stopBot` runs after `transport.stop` and before `bots.remove`. Removal halts only when `execution` reports a clone session it could not confirm stopped; an unavailable or disabled child is logged, removal continues and the child reconciles at start. gemini-web clones are covered by the same stop (that branch returns before `closeMemberSessions`). Then idempotent `removeBot` only prunes records (sessions stopped before `bots.remove`; folders go with `bot.project`). Bot stop calls `stopBot` + `cancelClone`.

All refusals for clone callers are `CLONE_MAIN_MUTATION_REFUSED`.

**Clone tool allowlist (default deny, checked at call time)**: permitted tools are exactly `lattice`, `sendmessage`, `ask_readonly`, `list_bots`, `get_bot`, `get_self`, `get_user_rules`, `get_owner_profile`, `get_avatar`, `list_job_titles`, `list_messages`, `list_queued_messages`, `list_rooms`, `get_room`, `list_room_messages`, `list_schedules`, `list_terminals`, `list_shared_tools`, `read_shared_tool`, `list_member_work`, `read_member_work`, `grep_member_work`, `diff_member_work`, `list_evidence`, `read_evidence_text`, `read_evidence_image`, `recall_memory`, `remember`, `search_knowledge`, `record_knowledge`, `read_member_doc`, `list_member_docs`, `use_secret`, `auth_exec`, `show_image`, `start_process_wait`, `extend_process_wait`, `cancel_process_wait`, `list_process_waits`, `set_schedule`, `remove_schedule`, `ask_owner`, `request_secret`, `cancel_secret_request`, `get_secret_request`. Conditions: `remember` append only; `set_schedule`/`remove_schedule` only for the clone's own `taskKey`; `use_secret`/`auth_exec` only with working directory = `cloneDir` (env still from the Bot project). Refused with `CLONE_MAIN_MUTATION_REFUSED`: main-mutating tools (`update_self`, `restart_session`, `set_fast_mode`, `set_avatar`, bot create/update/delete, `revise_memory`, `pin_memory`, `consolidate_growth`, `write_member_doc`, settings/rules, terminals, unlinked schedules), `/mcp/call-bridge` (relayed outside the allowlist) and `browser_*` in v1 (browser state is per Bot; a clone would close main's). Main seat only: `clone_fold_ack` -> `foldAck({botId,cloneId,deleteBranches?}) -> {state:"folded"}`; errors `CLONE_NOT_FOUND`, `CLONE_NOT_OWNED`, `CLONE_ACK_STATE_INVALID`, `SEAT_CLONES_UNAVAILABLE`; clone, fork and Owner seats refused.

**Known limit**: on the official Gemini connector the seat id is text the model copies; if it copies the parent `botId`, the call has main identity, so the allowlist and lease refusal are not guaranteed there.

---

## 4. Instant Lightweight Isolated Workspace (`WorkspaceIsolator`, `M1`, `B5`)

- **Root path**: `/srv/bellteam/bots/<botId>/work/.clones/<cloneId>/` (persisted on host volume under the Bot's persistent root).
- **Shared read-only (by instruction, not filesystem enforcement — `H6`)**:
  - `CLONE_TASK.md` tells the clone to declare its witness before `todo start` (an `enforced` plan refuses unjudged starts with `enforced_witness_undeclared`) and never carries the parent `botId` as a seat id.
  - `AGENTS.md`, `docs/`, `environment/`, `.local/`, `assets/` remain under `bot.project` (`SC2` passes `project = bot.project`, `cwd = <cloneDir>`).
  - Generated `<cloneDir>/.bellteam-clone/CLONE_TASK.md` (hidden metadata dir excluded from user-artifact scan) is injected into the clone's launch prompt naming its sole `taskKey`, isolated `<cloneDir>`, `unjudged` conflict notice if applicable (`H7`), and fold rules.
- **On-demand git worktrees (`M1`)**:
  - Do **NOT** eagerly create worktrees for every repo in `work/` at spawn time (would miss `<1s` and waste disk).
  - Instead, `<cloneDir>` starts as an empty writable directory (`< 10 ms`) with `<cloneDir>/out/` ready for non-git/media deliverables.
  - A helper command / tool (`bellteam-clone-worktree <repoPath> [baseRef]`) creates a linked worktree on demand inside `<cloneDir>/repos/<name>` (detecting both `.git` directories AND `.git` files of linked worktrees, `M1`), recording `{ repoPath, worktreePath, branch: "clone/<cloneId>-<name>", baseSha }` in `<cloneDir>/.bellteam-clone/worktrees.json` at creation time (`B5`).
  - Default `baseRef` is `origin/main` (or the repo's remote default branch) rather than main seat's potentially dirty/unfinished `HEAD`, unless the task explicitly specifies a base ref (`M1`).
- **Remote terminal seats**: Out of scope for v1 (`SC1` returns `claimedTaskKeys: []` for remote Bots).

---

## 5. Task Binding, Conflict Safety & Lease Lifetime (`B2`, `B3`, `B4`, `H7`)

1. **Ready-only spawn + pre-spawn re-read (`B3`)**:
   - `SC1` offers **only `ready` tasks** (never `in-progress` tasks with no lease, which belong to main seat).
   - If main seat is idle: **no new clone is spawned**; `lattice` nudges main as usual (leased tasks excluded).
   - If main seat is running: `ready` tasks not leased to any clone are offered to `seat-clones`, which claims **at most one per Bot per sweep tick**, so each new clone's `todo start` settles on the chart before the next pick.
   - Immediately before spawning a clone for `taskKey`, `CloneManager` calls `SC1b` (`tasks.state([taskKey])`) to confirm `status === "ready"` and `holderSession === null` (eliminating race windows where main seat started the task mid-sweep).
2. **Conflict verdict (`H7`)**:
   - `conflict.conflictsWith` intersecting any active task (main or clone): **do not spawn**; leave unclaimed for main seat / next sweep.
   - `conflict === "clear"`: spawn cleanly.
   - `conflict === "unjudged"`: spawn (worktrees isolate edits), and stamp `"CONFLICT_STATUS: unjudged"` in `CLONE_TASK.md` and the fold handoff so main seat reviews carefully on adoption.
3. **Lease stays bound to workspace until `folded` (`B4`)**:
   - `taskKey -> cloneId` is created atomically in `spawning` and is **NOT released** on Body restart, crash, `failed_preserved`, `awaiting_main_adopt`, or `adopting`.
   - It is released **ONLY** when the clone reaches **`folded`** (or `cleaned` from `spawning` after definite `not_started`/`absent`).
   - Result: if a task is retracted with a wait and becomes `ready` again before main adopts Phase 1's workspace, `SC1` sees the workspace awaiting adoption, does **not** spawn a duplicate clone from `HEAD`, and lets main seat (which has the handoff) handle it cleanly (`B4`).
4. **Body restart / crash recovery (`B4`, `H4`)**:
   - On restart, `CloneManager` reconciles every active clone via `SC2.cloneStatus(sessionName)` and `SC1b` (`tasks.state`):
     - `cloneStatus === "unknown"` or `taskState === "unknown"` -> **no transition**; retry on next tick (`H4`, `B2`).
     - `cloneStatus === "live"` or `"hibernated"` -> stay `running` (`H3`).
     - `cloneStatus === "absent"` and `taskState` is `done` / `retired` / `other_wait` -> enter `folding_prepare`; `process_wait_own` -> `resuming`.
     - `cloneStatus === "absent"` and `taskState` is still `ready` / `in-progress` -> enter **`resuming`**: relaunch the **same `cloneId`** in the **same `<cloneDir>`** (resuming harness session if supported, else fresh launch with `CLONE_TASK.md` + existing `<cloneDir>` intact). Only if relaunch receives a definite permanent refusal (`CLONE_LAUNCH_FAILED` permanent) does it transition to `failed_preserved` and hand the workspace + task to main seat (`B4`).

---

## 6. Two-Phase Fold (Full-Directory Manifest, Zero Loss — `B5`, `H3`, `M3`, `M4`)

### Phase 1: Stop & Full Capture (`folding_prepare` -> `awaiting_main_adopt`)
1. **Always stop writers first (`H3`)**: every Phase 1 calls `members.cancelClone` and `SC2.stopClone`, and captures only when `stopConfirmed: true` **and** the session is `absent`; otherwise retry (force after `FOLD_SETTLE_MS`). In `failed_preserved` the handoff to main is held until both are confirmed. For the session: wait for the current turn to settle (bounded by `FOLD_SETTLE_MS = 60_000`), then call `SC2.stopClone(sessionName)` so no live process holds `<cloneDir>` during capture or cleanup. If turn never settles after `FOLD_SETTLE_MS`, force `SC2.stopClone(sessionName, { force: true })` (`M2`).
2. **Full-directory manifest across ALL of `<cloneDir>` (`B5`)**:
   - Exclude ONLY `<cloneDir>/.bellteam-clone/` and reinstallable dependency caches by exact name (`node_modules`, `.venv`, `__pycache__`, `.cache`).
   - For every git worktree recorded in `worktrees.json` (plus any `.git` dir/file found anywhere under `<cloneDir>`):
     - Run `git status --porcelain --ignored` (ignoring only the reinstallable names above).
     - If dirty/untracked non-excluded files exist: stage and write safety commit with **`git commit --no-verify`** (`B5`) on the clone's branch (`dirtyPreserved: true`).
     - Record branches and commits from **this worktree's own `HEAD` reflog** since `baseSha` (NOT repo-wide branches, which are shared across worktrees — `C5`). List repo stashes as informational only (never blocking the fast path, since cleanup never deletes shared stashes — `C5`).
   - Walk **all** remaining files anywhere in `<cloneDir>` outside `.bellteam-clone/` and **outside the tracked, unmodified files of clean git worktrees** (`C7`), recording `{ relativePath, bytes, sha256 }` (`B5`).
   - If any capture step fails (e.g., corrupted git index, permission error): transition immediately to **`failed_preserved`** (preserving `<cloneDir>` untouched and notifying main seat — `B5`).
3. **Context capture (`H5`)**:
   - Combine `SC4c` captured final answer (may be absent) + Lattice `evidence` from `SC1b` + Throughline clone session reference (`sessionName`, `cloneId`) into `handoffSummary`.
4. **Persist `FoldManifest`** atomically in `state.json` -> transition to **`awaiting_main_adopt`**.

### Phase 2: Main-Seat Adoption & Cleanup (`adopting` -> `folded` -> `cleaned`)
1. **Strict zero-artifact fast path (`B5`, `C5`, `C7`)**:
   - Eligible ONLY when the fold reason is not `handed_back` and ALL of the following are true: zero commits/branches/detached HEADs in any worktree's `HEAD` reflog beyond `baseSha`, zero `dirtyPreserved`, zero dirty/untracked/ignored non-excluded files in any worktree, and zero files anywhere in `<cloneDir>` outside `.bellteam-clone/` and the tracked, unmodified files of clean worktrees (`C7`). (Shared repo stashes are informational only and do not block the fast path, `C5`.)
   - Still delivers the context handoff via `SC4b`; once `SC4b` is durably accepted, transitions to **`folded`** (releasing the `taskKey` lease) and runs cleanup.
2. **Artifact adoption path**:
   - When main seat `<botId>` is idle / finishes its current turn, `FoldCoordinator` calls `SC4b` (`deliverFoldHandoff`) with the full `FoldManifest` and transitions to **`adopting`**.
   - Main seat adopts branches/files, updates canonical `docs/`/`memory`, and calls **`clone_fold_ack({ cloneId, deleteBranches? })`** (accepted ONLY from main seat of the same `<botId>`, and ONLY in `adopting`, `failed_preserved`, or `awaiting_main_adopt` once a handoff for this clone was accepted by `SC4b` (persisted on the lease, survives stop and restart); before that, `CLONE_ACK_STATE_INVALID`; an already `folded`/`cleaned` clone answers `{state:"folded"}`, `M4`).
   - On `clone_fold_ack`, transitions to **`folded`** and releases the `taskKey` lease (`B4`).
   - If main seat ends a turn without calling `clone_fold_ack` (in `adopting` or `failed_preserved`), `FoldCoordinator` re-reminds with backoff `5m, 15m, 60m` (`M3`) — NEVER auto-deletes `<cloneDir>`.
3. **Cleanup (`folded` -> `cleaned`, `C5`, `C6`)**:
   - ONLY in `folded` **and only when `SC2.cloneStatus === "absent"`** (`C6`; if `live`/`hibernated`, call `stopClone` first; if `unknown`, stay `folded` and retry on next sweep): remove git worktrees (`git worktree remove --force`), delete ONLY `clone/<cloneId>-*` branches if merged or `deleteBranches: true` (never main's or other clones' branches — `C5`), and `rm -rf <cloneDir>` -> **`cleaned`** (pruned from `state.json` after 24h).

---

## 7. Complete State-Transition Table (`state x event -> next state`, `M2`)

| Current State | Event | Next State | Action / Invariant |
| --- | --- | --- | --- |
| `(none)` | `SC1` `ready` `taskKey`, no lease, `conflict != conflictsWith`, `SC1b` confirms `ready` & `holderSession == null` | `spawning` | Persist `taskKey -> cloneId` lease; create `<cloneDir>` + `CLONE_TASK.md`; call `SC2.runClone` |
| `spawning` | `launch_accepted` | `running` | Persist `sessionName`; flush any queued `SC4a` replies to clone |
| `spawning` | `launch_held` (`MEMORY` / `SEAT`) or definite `not_started` (`launch_failed`) | `cleaned` | Release lease; flush any queued `SC4a` replies to main seat `<botId>` (`M2`); remove empty `<cloneDir>` |
| `spawning` | permanent refusal (`CLONE_UNSUPPORTED`) | `cleaned` | Release lease; record the Bot/harness as unsupported and leave its tasks unclaimed until harness or release changes |
| `spawning` | `BOT_RATE_LIMIT_WAIT` / `AI_STOPPED` | `cleaned` | Release lease; offered again later |
| `spawning` | `launch_unknown` (timeout / IPC drop) (`M2`) | `spawning` | Keep lease & `<cloneDir>`; reconcile via `SC2.cloneStatus` on next tick (`H4`) |
| `spawning` | `task_ended` (`SC1b` `done`/`retired`/`other_wait`; `process_wait_own` keeps `spawning`) (`M2`) | `folding_prepare` | Stop clone if started; run Phase 1 capture |
| `spawning` | `reply_arrived` (`SC4a`) | `spawning` | Queue reply until `running` (or flush to main on `launch_failed`) |
| `spawning` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` or `cleaned` | Call `SC2.stopClone`; if confirmed `not_started` -> `cleaned` (flush queued replies to main), else `failed_preserved` |
| `spawning` | `body_or_child_restart` | `running` / `spawning` / `cleaned` | `SC2.cloneStatus`: `live`/`hibernated` -> `running`; `unknown` -> `spawning`; definite `absent` -> release lease, flush queued replies to main, `cleaned` (`H4`) |
| `running` | `SC1b` `done` / `retired` / `openWait == "other_wait"` (`B2`, `C3`) | `folding_prepare` | Begin Phase 1 (settle + `stopClone` + full capture) |
| `running` | `SC1b` `openWait == "process_wait_own"` (`C3`) | `running` | Stay `running` (hibernated) so live build/CI process writing in `<cloneDir>` settles back into this same clone |
| `running` | `reply_arrived` (`SC4a`) | `running` | Deliver directly to clone `sessionName` (waking if `hibernated`) |
| `running` | `clone_idle_with_task_still_open` (60s sweep, task `in-progress` held by this clone) | `running` | Nudge this clone's `sessionName` (never spawn a second clone) |
| `running` | task `ready` again + clone idle after >= 1 completed turn (handed back) | `folding_prepare` | Reason `handed_back`; never the fast path, so the lease holds until main acks and no new clone respawns; handoff tells main to `todo start` before acking |
| `running` | `in-progress` with non-null `holderSession` other than this clone's | `folding_prepare` | Main started it (possible because `leaseOf` `unknown` allows) |
| `running` | `clone_hibernated` (`H3`) | `running` | Remain `running` (hibernated is alive, not crashed) |
| `running` | `clone_exited_unexpectedly` (`cloneStatus == absent`, task still open) (`B4`) | `resuming` | Keep lease & `<cloneDir>`; relaunch same `cloneId` in same `<cloneDir>` |
| `running` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` | Call `SC2.stopClone`; keep lease & `<cloneDir>`; notify main seat (`M3` reminders) |
| `running` | `body_or_child_restart` (`B4`, `H4`) | `running` / `folding_prepare` / `resuming` | `cloneStatus` or `SC1b` == `unknown` -> stay `running`; `live`/`hibernated` -> `running`; `absent` + task ended -> `folding_prepare`; `absent` + task open -> `resuming` |
| `resuming` | `launch_accepted` | `running` | Resume work in same `<cloneDir>` with same `cloneId` (increment `consecutiveZeroTurnLaunches` if previous launch exited with 0 completed turns; reset to 0 once a turn completes) |
| `resuming` | `launch_held` (`MEMORY` / `SEAT` / `BOT_RATE_LIMIT_WAIT`) or `launch_failed_transient` (`C6`) | `resuming` | Retry on next 60s sweep; keep lease & `<cloneDir>` |
| `resuming` | `CLONE_RESUME_UNAVAILABLE` | `resuming` | Relaunch with `resume:false`; not a permanent failure |
| `resuming` | `AI_STOPPED` | `resuming` | Retry after the stop ends |
| `resuming` | `launch_unknown` (`C6`) | `resuming` | Query `SC2.cloneStatus` before relaunching (same as `spawning`) |
| `resuming` | `launch_failed_permanent` OR `consecutiveZeroTurnLaunches >= 3` (`B4`, `C6`) | `failed_preserved` | Preserve `<cloneDir>` & lease; notify main seat to adopt/salvage (`M3` reminders; breaks crash loops) |
| `resuming` | `SC1b` `done` / `retired` / `other_wait` (`process_wait_own` keeps `resuming`) | `folding_prepare` | Enter Phase 1 capture |
| `resuming` | `reply_arrived` (`SC4a`) | `resuming` | Queue until `running` (or flush to main if `failed_preserved`) |
| `resuming` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` | Preserve `<cloneDir>` & lease; notify main seat |
| `resuming` | `body_or_child_restart` | `resuming` | Re-run reconciliation on next tick |
| `folding_prepare` | `turn_never_settles` (`FOLD_SETTLE_MS`) (`M2`) | `folding_prepare` | Force `SC2.stopClone(sessionName, { force: true })` then capture |
| `folding_prepare` | `stop_unconfirmed` (`busy`/`unknown`/`stopConfirmed:false`) | `folding_prepare` | Retry next sweep; force after `FOLD_SETTLE_MS`; no capture |
| `folding_prepare` | `manifest_persisted` | `awaiting_main_adopt` | `FoldManifest` durably saved (lease stays held until `folded`, `B4`) |
| `folding_prepare` | `capture_failed` (`B5`) | `failed_preserved` | Keep `<cloneDir>` & lease intact; notify main seat (`M3` reminders) |
| `folding_prepare` | `reply_arrived` (`SC4a`) (`M2`) | `folding_prepare` | Fallback-route reply to main seat `<botId>` with finished-clone banner |
| `folding_prepare` | `stop_bot_or_global_stop` (`SC7`) (`M2`) | `folding_prepare` | Force `stopClone` and continue Phase 1 capture (never discard finished work) |
| `folding_prepare` | `body_or_child_restart` | `folding_prepare` | Idempotently re-run `stopClone` + Phase 1 capture (`<cloneDir>` intact) |
| `awaiting_main_adopt` | `main_turn_idle` -> `SC4b` accepted (strict fast-path, `B5`) | `folded` | Context handoff delivered; release `taskKey` lease; proceed to cleanup |
| `awaiting_main_adopt` | `main_turn_idle` -> `SC4b` accepted (has local artifacts) | `adopting` | `FoldManifest` + handoff summary delivered to main seat |
| `awaiting_main_adopt` | `reply_arrived` (`SC4a`) | `awaiting_main_adopt` | Fallback-route reply to main seat `<botId>` |
| `awaiting_main_adopt` | `stop_bot_or_global_stop` (`SC7`) (`M2`) | `awaiting_main_adopt` | Pause `SC4b` delivery during a global stop only; keep `<cloneDir>` & lease |
| `awaiting_main_adopt` | `body_or_child_restart` | `awaiting_main_adopt` | Retry `SC4b` on next idle tick (`<cloneDir>` intact) |
| `adopting` | `main_fold_ack({ cloneId })` (same Bot main seat only, `M4`) | `folded` | Release `taskKey` lease; proceed to cleanup |
| `awaiting_main_adopt` | `main_fold_ack({ cloneId })` after a handoff was delivered (same Bot main seat only) | `folded` | A late acknowledgement is accepted while the reminder is pending |
| `adopting` | `main_turn_ended_without_ack` | `awaiting_main_adopt` | Re-remind with backoff `5m, 15m, 60m`; never auto-delete `<cloneDir>` |
| `adopting` | `reply_arrived` (`SC4a`) | `adopting` | Fallback-route reply to main seat `<botId>` |
| `adopting` | `stop_bot_or_global_stop` (`SC7`) (`M2`) | `awaiting_main_adopt` | Keep `<cloneDir>` & lease; reminder resumes after a global stop ends (a `stopBot` does not pause it) |
| `adopting` | `body_or_child_restart` | `awaiting_main_adopt` | Re-queue idempotent handoff delivery (`<cloneDir>` intact) |
| `failed_preserved` | `main_fold_ack({ cloneId })` (same Bot main seat only, `M4`) | `folded` | Main seat salvaged or discarded preserved workspace; release lease |
| `failed_preserved` | `main_turn_ended_without_ack` (`M3`) | `failed_preserved` | Re-remind main seat with backoff `5m, 15m, 60m` |
| `failed_preserved` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` | `cancelClone` + `stopClone`; reminders pause during a global stop only |
| `failed_preserved` | `reply_arrived` (`SC4a`) | `failed_preserved` | Fallback-route reply to main seat `<botId>` |
| `failed_preserved` | `body_or_child_restart` | `failed_preserved` | Keep preserved & remind until main seat acks |
| `folded` | `cleanup_ok` (after `cloneStatus == "absent"`, `C6`) | `cleaned` | Worktrees removed, only `clone/<cloneId>-*` deleted (`C5`), & `rm -rf <cloneDir>` succeeded |
| `folded` | `cleanup_wait_stop` (`cloneStatus != "absent"`, `C6`) | `folded` | If `live`/`hibernated`, call `SC2.stopClone`; if `unknown`, retry next 60s sweep |
| `folded` | `cleanup_failed` | `folded` | Log diagnostic; retry cleanup on next 60s sweep |
| `folded` | `reply_arrived` (`SC4a`) (`M2`) | `folded` | Fallback-route reply to main seat `<botId>` |
| `folded` | `body_or_child_restart` | `folded` | Resume idempotent cleanup on startup |
| `cleaned` | `reply_arrived` (`SC4a`) | `cleaned` | Fallback-route reply to main seat `<botId>` |
| `cleaned` | `(24h retention elapsed)` | `(pruned)` | Remove closed record from `state.json` |
| `(any)` | `resume_all`, or child start with AI enabled | unchanged | Dispatch and `SC4b` delivery run again; no preserved clone is relaunched |
| `(any)` | `removeBot(botId)` (`SC7`, confirmed Bot deletion) | `cleaned` | Prune records only; sessions were stopped before `bots.remove` and folders went with `bot.project` |

---

## 8. Safety Guards & Named Protections (`SECTION guards`)

| Guard | Named Protection | Self-Exit Proof |
| --- | --- | --- |
| `taskKey -> cloneId` lease held until `folded` + ready-only spawn + pre-spawn `SC1b` re-read (`B3`, `B4`) | **Overwriting existing state / data loss** (prevents main & clone or two clones from mutating the same task simultaneously or restarting from `HEAD` over unmerged work) | Released on `folded` (via fast-path or `clone_fold_ack`), or `cleaned` from `spawning` after definite `not_started`/`absent` |
| `lattice` refuses main's `todo start` on a leased task (`TASK_LEASED_TO_CLONE`, only in `spawning`/`running`/`resuming`/`folding_prepare`) (`B3`, `C2`) | **Overwriting existing state** | Clears as soon as the clone reaches `awaiting_main_adopt`/`adopting`/`failed_preserved`/`folded` (main can take over immediately without premature ack) |
| 2-phase fold (`<cloneDir>` deleted ONLY in `folded`) + full-dir manifest + `--no-verify` safety commit (`B5`) | **Data loss** | Self-exits via strict zero-artifact fast-path `folded`, `clone_fold_ack` (with 5/15/60m reminder), or `capture_failed -> failed_preserved -> clone_fold_ack` |
| Clone tool allowlist (`SC3`, `H6`) refusing `update_self`/`restart_session`/`delete_bot`/`revise_memory`/`write_member_doc` | **Overwriting existing state / privilege escalation** | Main seat applies canonical updates during Phase 2 adoption |
| Live registry check for `<botId>-clone-<12hex>` (503 on registry unavailable, 400 on unknown) (`B1`) | **Privilege escalation / wrong target connection** | Valid registered clones pass; transient 503 clears once `seat-clones` child is ready |
| Existing `LaunchGate` memory hold (sweep launches, `execution`) & global Claude cap (SC1, `lattice`) (`H2`) | **Data loss / host OOM crash** (Owner 2026-11-22 & 2026-11-28) | Held tasks stay unclaimed and are re-offered automatically on the next 60s sweep |
| **Explicitly omitted**: per-Bot concurrency cap | None (Owner 2026-12-28 ruling + `SECTION guards`) | N/A — omitted by design |

---

## 9. Implementation Slices

1. **Contract rollout** (this design, `module.json` ports, feature map, ownership).
2. **Runtime (first, blocks SC2)** (Molly): a local seat launch may use `cwd=<project>/work/.clones/<cloneId>` while env loads from `<project>`, carrying exactly the three `THROUGHLINE_*` variables (same names on resume). Today `aiterm-client.mjs` `call()` and `run-seat-aiterm-launch.mjs` refuse both. Acceptance: each harness finds project rules and MCP config from the clone cwd and applies `addendumPrompt`.
3. **Throughline** (Liveryn): SC5.
4. **Lattice** (Snow White: `started_session` release; Flora: SC1, SC1b, `leaseOf` call, cap, pending-write routing).
5. **Execution** (Kilo) + **Gemini Web** (Freesia): `clone-seats`, `notify` with clone, clone mode.
6. **Conversation** (N102) + **Usage** (Mika) + **Members** (Velota): SC4, SC8b, `use_secret` cwd, wait/schedule clone identity.
7. **Integration / packaging** (Molly): SC3 entrances, allowlist, SC7 wiring, child hosting (`container-update-host.py` `MODULES`, artifact package/verify/install, publish workflow, catalog; the host updater ships before the first module row), packaging of `bellteam-clone-worktree` (script authored by `seat-clones`, owns `worktrees.json`).
8. **Seat Clones core (`seat-clones`)** (Ark Ranger Blue): `CloneManager`, `WorkspaceIsolator` (`C5`, `C7`), `FoldCoordinator` (`C6`), `state.json`, `clone_fold_ack`.
