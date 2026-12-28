# Seat Clones (`seat-clones`) — Architecture & Public Contracts (Design v2)

- **Status**: Revised design v2 for Eternity delta audit (`bellteam / feat-seat-clones-design-20261228 / a2-eternity-audit-v2`), resolving all v1 audit findings (`B1`–`B5`, `H1`–`H8`, `M1`–`M4`) and adding explicit Approval Box (`request_decision` / `ask_owner` / `request_secret`) rules. No implementation yet; Owner will assign the dedicated module owner after audit.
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
| `seat-clones` child (`CloneManager`, `WorkspaceIsolator`, `FoldCoordinator`, atomic `state/seat-clones/state.json`), Body facade, MCP `clone_fold_ack` | Dedicated `seat-clones` module owner (to be assigned by Owner after audit) | Single state owner for clone lifecycles, leases, and fold manifests |
| `SC1` task-level startable candidates + Lattice conflict verdict (`H7`) + `SC1b` `tasks.state` read (`B2`) + `LATTICE_TODO_ACTOR_SESSION` holder (`B3`) | Flora (`lattice`) + Snow White (Lattice CLI contract for conflict verdict & actor session) | `lattice` remains sole authority on readiness and conflict verdicts |
| `SC2` `runClone` / `stopClone` / `cloneStatus` (`project` + `cwd`, separate clone registry, `LaunchGate`, `claude.load`, hibernation) (`H1`, `H2`, `H3`, `H4`) | Kilo (`execution`) | Clones never pollute main seat `isIdle`/`runningState`/stop maps |
| `SC2b` `gemini-web` clone mode (own tab, own identity, own `cwd`) (`H1`) | Freesia (`gemini-web`) | Parallel to `acquireFork` but writable in `<cloneDir>` |
| `SC4` `<botId>#<cloneId>` reply routing + post-fold fallback + `deliverFoldHandoff` + final-answer capture for handoff (`H5`) | N102 (`conversation`) | Zero body-text heuristics; messages to `<botId>` always go to main seat |
| `SC3` `seat-mcp` `<botId>-clone-<12hex>` live registry lookup (503 on unavailable), clone tool allowlist (`H6`), `seat-clones` child wiring & packaging (`SC7`) | Molly (`integration` / `runtime`) | `X-Bellteam-Seat` uses Aiterm-legal session name (`B1`) |
| `SC5` Throughline `THROUGHLINE_SESSION_KIND=clone` filing under `<botId>` (`H5`) | Liveryn (`throughline`) | Keeps Claude/Codex clone turns under `<botId>` without mixing into main `SelfTurns` |
| `SC8` Approval Box card routing & post-fold callback fallback | Delta (`approval-box-extension`) / Nayuta (`approval-box`) | Uses existing `session_label` dedup (`Lattice <project> <plan>/<task>`) + `SC4a` fallback |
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
    RunClone["transport.runClone(project, cwd) / stopClone<br/>cloneStatus -> live|hibernated|absent|unknown (H4)<br/>separate clone registry + LaunchGate + claude.load (H1, H2)"]
    GWClone["gemini-web clone mode (H1)<br/>own tab, identity, cwd"]
  end

  subgraph Conv["conversation (N102)"]
    Msg["Messenger<br/>botId#cloneId reply route + fallback<br/>deliverFoldHandoff + finalAnswer capture"]
  end

  subgraph ABox["Approval Box (Delta / Nayuta)"]
    ABoxExt["request_decision / ask_owner / request_secret<br/>session_label dedup + SC4a answer routing"]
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
  SeatMCP -->|"SC8: request_decision / ask_owner / request_secret"| ABoxExt
  ABoxExt -->|"SC4a: answer / callback"| Msg
  Msg -->|"SC4a: active clone lookup"| SCFacade
  Msg -->|"SC4b: active -> clone session; folded/gone -> main seat"| RunClone
  Mgr --> Fold
  Fold -->|"SC4c: deliverFoldHandoff(botId, manifest, summary)"| Msg
  RunClone -->|"SC5: Throughline clone-labeled turns"| TL
  SeatMCP -->|"SC5: remember / recall"| MemStore
  AiCtrl -->|"SC7: stopAll / stopBot / removeBot"| SCFacade
```

---

## 3. Data-Flow & Public Port Contracts

| Port | Caller -> Provider | Input | Output / Effect | Failure / Fallback Contract |
| --- | --- | --- | --- | --- |
| **SC1** | `lattice` (`nudge.mjs`) -> `seat-clones` (`clones.dispatch`) | `{ botId, mainRunning: boolean, readyTasks: [{ taskKey, projectId, planKey, taskId, title, prompt, conflict: "clear" \| "unjudged" \| { conflictsWith: string[] } }] }` (**ONLY `ready` tasks** — `in-progress` tasks with no lease belong to main seat, `B3`). | `{ claimedTaskKeys: string[] }`. Tasks with `conflict.conflictsWith` intersecting any active task (main or clone) are NOT spawned and are left unclaimed (`H7`). Tasks held by `LaunchGate` or global `claude.load` are NOT claimed and are offered again on the next sweep (`H2`). | If `seat-clones` is unavailable/disabled, returns `{ claimedTaskKeys: [] }` and `lattice` falls back to existing single-seat nudging. |
| **SC1b** | `seat-clones` -> `lattice` (`tasks.state`) (`B2`) | `{ taskKeys: string[] }` | `{ states: { [taskKey]: { status: "ready" \| "in-progress" \| "pending" \| "done" \| "retired", openWait: boolean, holderSession: string \| null, evidence: string \| null } \| "unknown" } }` | Independent of chart reminder switches. Called on each 60s sweep and at restart for all leased tasks. `"unknown"` causes **zero state transition** (never folds or drops a clone on transient read error). |
| **SC2** | `seat-clones` -> `execution` (`runClone`, `stopClone`, `cloneStatus`) (`H1`–`H4`) | `runClone({ bot, cloneId, sessionName, project: bot.project, cwd: cloneDir, resume: boolean, envOverrides, addendumPrompt, initialPrompt })` | `runClone` -> `{ accepted: true, sessionName }` or typed error (`CLONE_LAUNCH_HELD_MEMORY`, `CLONE_LAUNCH_HELD_CLAUDE_LOAD`, `CLONE_LAUNCH_FAILED`, `AI_STOPPED`, `BOT_NOT_FOUND`).<br>`cloneStatus(sessionName)` -> **`"live" \| "hibernated" \| "absent" \| "unknown"`** (`H4`). | `project` = `bot.project` (env/rules/auth); `cwd` = `<cloneDir>` (isolated work dir) (`H1`). Clones live in a separate transport registry so they never affect main seat `isIdle`/`runningState`/stop (`H1`). `runClone` passes through `LaunchGate` and counts toward global `claude.load` (`H2`). Idle clones with open tasks hibernate like main seats (`H3`). `gemini-web` uses dedicated clone mode (own tab, identity, `cwd`) (`H1`). |
| **SC3** | `integration` (`seat-mcp`) <-> `seat-clones` (`B1`, `B3`, `H6`) | `X-Bellteam-Seat: <sessionName>` where clone session name is `<botId>-clone-<12hex>` (Aiterm-legal `^[A-Za-z0-9_-]{1,64}$`; compact prefix rule matches `forkInquiry` when `botId` is long). | Live lookup in `seat-clones` registry -> `{ botId, cloneId, taskKey, cloneDir }`.<br>- `lattice` MCP: sets `LATTICE_SEAT_ID=<botId>` AND `LATTICE_TODO_ACTOR_SESSION=<sessionName>` (`B3`). If main seat calls `todo start` on a `taskKey` leased to an active clone, `lattice` refuses with `TASK_LEASED_TO_CLONE` naming `<botId>#<cloneId>` (`B3`).<br>- `sendmessage`: stamps `from: "<botId>#<cloneId>"`.<br>- `list_bots`: never lists clones.<br>- Tool allowlist (`H6`): starts from existing fork/restricted sets (`src/mcp-tools.mjs:133-134`) and explicitly permits only clone-safe tools: `lattice`, `sendmessage`, `ask_readonly`, `list_bots`, `get_bot`, `list_messages`, `list_rooms`, `get_room`, `list_room_messages`, `recall_memory`, `remember` (append only), `search_knowledge`, `record_knowledge`, `read_member_doc`, `list_member_docs`, `use_secret`, `browser_*` (`browser_download` scoped to `<cloneDir>`), and Approval Box tools (`SC8`). Explicitly **refuses** main-mutating tools (`update_self`, `restart_session`, `set_fast_mode`, `set_avatar`, `delete_bot`, `create_bot`, `update_bot`, `revise_memory`, `pin_memory`, `consolidate_growth`, `write_member_doc`, `update_settings`, `update_user_rules`, `set_schedule`, `remove_schedule`) with `CLONE_MAIN_MUTATION_REFUSED`.<br>- Main seat (never a clone) gets `clone_fold_ack({ cloneId, deleteBranches? })` (`M4`). | If `seat-clones` registry is temporarily unreachable (e.g. during child exchange), `seat-mcp` answers **503 `SEAT_CLONES_UNAVAILABLE`**, never 400 (`B1`). Unknown/unregistered session name answers `400 BELLTEAM_SEAT_UNRESOLVED`. |
| **SC4** | `conversation` (`Messenger`) <-> `seat-clones` | **SC4a**: `sendmessage(from, target: "<botId>#<cloneId>", message)` -> `seat-clones.resolveTarget(botId, cloneId)`<br>**SC4b**: `deliverFoldHandoff(botId, payload)`<br>**SC4c**: `onCloneTurnAnswer(sessionName, finalAnswer)` (`H5`) | **SC4a**: If clone is `running` or `resuming` (or `hibernated` -> wakes clone), delivers to clone's `sessionName`. If `spawning`, queues until `running` (on `launch_failed`, flushes queued replies to main seat `<botId>`, `M2`). If `folding_prepare` / `awaiting_main_adopt` / `adopting` / `folded` / `cleaned` / `failed_preserved` or unknown, **never drops**: delivers to main seat `<botId>` with banner `"[Reply to finished clone <cloneId> for <taskKey>]"`.<br>**SC4b**: Delivers ONE structured fold handoff message to main seat `<botId>` when idle / after current turn.<br>**SC4c**: Captures clone's actual final assistant answer text automatically for the fold handoff so handoff never depends on the clone remembering to write one (`H5`). | Messages addressed to `<botId>` (without `#cloneId`) ALWAYS go to main seat `<botId>` (zero body-text heuristics). Main seat's turn context includes a compact list of its active clones (`cloneId`, `taskKey`, `state`). |
| **SC5** | `seat-clones` -> `Throughline` / `memory` (`H5`) | `THROUGHLINE_SESSION_KIND=clone`, `THROUGHLINE_CLONE_ID=<cloneId>`, `THROUGHLINE_PROJECT_PATH=<bot.project>` | Throughline files clone turns under `<bot.project>` tagged `cloneId` (excluded from main seat's `SelfTurns` projection so Codex/Claude feeds never mix, while inspectable by main seat via `throughline detail --clone <cloneId>`). | Requires Throughline owner (Liveryn) contract alignment before implementation. |
| **SC8** | `seat-clones` <-> `approval-box` / `approval-box-extension` | Clone calls `request_decision` (with `session_label: Lattice <project> <plan>/<task>`), `ask_owner`, `request_secret`, `get_decision`, `list_my_decisions` | - `request_decision`: deduplicated by `session_label`; clone adds `approval-box` predecessor & retracts its task -> `SC1b` sees `openWait: true` -> clone enters `folding_prepare` cleanly (preserving any partial work in `<cloneDir>` with lease held until `folded` or resumed). When Owner decides, `approval-box-extension` closes the `approval-box` predecessor on Lattice -> original task becomes `ready` again.<br>- `ask_owner` / `request_secret` / decision answer callbacks: addressed to `<botId>#<cloneId>`; if clone already folded, `SC4a` automatically routes the Owner's answer to main seat `<botId>` with the task & clone context so zero Owner answers are ever lost.<br>- `amend_decision` / `cancel_decision` / `cancel_secret_request`: permitted only for requests created by that same `<cloneId>` (preventing a clone from cancelling main seat's cards). | Zero duplicate Owner cards; zero lost Owner answers even if the clone folds before the Owner replies. |
| **SC6** | `work-graph` -> `seat-clones` | `listActiveClones()` | Read-only snapshot `[{ cloneId, botId, taskKey, state, startedAt }]` | No-op if `seat-clones` is absent. |
| **SC7** | `AiControl` / `BotAdministration` -> `seat-clones` | `stopAll()`, `stopBot(botId)`, `removeBot(botId)` | `stopAll`/`stopBot` stops active clone sessions via `SC2.stopClone` and transitions `running`/`spawning` to `failed_preserved` (preserving `<cloneDir>` and lease until main seat acknowledges). `removeBot` stops clones and removes `.clones/` only after confirmed Bot deletion. | Global OFF blocks new clone spawns synchronously before `SC2.runClone`. |

---

## 4. Instant Lightweight Isolated Workspace (`WorkspaceIsolator`, `M1`, `B5`)

- **Root path**: `/srv/bellteam/bots/<botId>/work/.clones/<cloneId>/` (persisted on host volume under the Bot's persistent root).
- **Shared read-only (by instruction, not filesystem enforcement — `H6`)**:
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
   - If main seat is idle and `N >= 1` `ready` tasks exist: task #1 goes to main seat; tasks `2..N` are offered to `seat-clones`.
   - If main seat is running: all `ready` tasks not leased to any clone are offered to `seat-clones`.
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
     - `cloneStatus === "absent"` and `taskState` is `done` / `retired` / `openWait` -> enter `folding_prepare`.
     - `cloneStatus === "absent"` and `taskState` is still `ready` / `in-progress` -> enter **`resuming`**: relaunch the **same `cloneId`** in the **same `<cloneDir>`** (resuming harness session if supported, else fresh launch with `CLONE_TASK.md` + existing `<cloneDir>` intact). Only if relaunch receives a definite permanent refusal (`CLONE_LAUNCH_FAILED` permanent) does it transition to `failed_preserved` and hand the workspace + task to main seat (`B4`).

---

## 6. Two-Phase Fold (Full-Directory Manifest, Zero Loss — `B5`, `H3`, `M3`, `M4`)

### Phase 1: Stop & Full Capture (`folding_prepare` -> `awaiting_main_adopt`)
1. **Always stop clone session first (`H3`)**: wait for the current turn to settle (bounded by `FOLD_SETTLE_MS = 60_000`), then call `SC2.stopClone(sessionName)` so no live process holds `<cloneDir>` during capture or cleanup. If turn never settles after `FOLD_SETTLE_MS`, force `SC2.stopClone(sessionName, { force: true })` (`M2`).
2. **Full-directory manifest across ALL of `<cloneDir>` (`B5`)**:
   - Exclude ONLY `<cloneDir>/.bellteam-clone/` and reinstallable dependency caches by exact name (`node_modules`, `.venv`, `__pycache__`, `.cache`).
   - For every git worktree recorded in `worktrees.json` (plus any `.git` dir/file found anywhere under `<cloneDir>`):
     - Run `git status --porcelain --ignored` (ignoring only the reinstallable names above).
     - If dirty/untracked non-excluded files exist: stage and write safety commit with **`git commit --no-verify`** (`B5`) on the clone's branch (`dirtyPreserved: true`).
     - Record **every** branch, detached `HEAD`, commit ahead of `baseSha`, and stash created since `baseSha` (`B5`).
   - Walk **all** remaining files anywhere in `<cloneDir>` (not only `out/`!) and record `{ relativePath, bytes, sha256 }` (`B5`).
   - If any capture step fails (e.g., corrupted git index, permission error): transition immediately to **`failed_preserved`** (preserving `<cloneDir>` untouched and notifying main seat — `B5`).
3. **Context capture (`H5`)**:
   - Combine `SC4c` captured final answer + Lattice `evidence` from `SC1b` + Throughline clone session reference (`sessionName`, `cloneId`) into `handoffSummary`.
4. **Persist `FoldManifest`** atomically in `state.json` -> transition to **`awaiting_main_adopt`**.

### Phase 2: Main-Seat Adoption & Cleanup (`adopting` -> `folded` -> `cleaned`)
1. **Strict zero-artifact fast path (`B5`)**:
   - Eligible ONLY when ALL of the following are true: zero commits/branches/detached HEADs/stashes beyond `baseSha` in any worktree, zero `dirtyPreserved`, zero ignored/untracked non-excluded files in any worktree, and zero files anywhere outside `.bellteam-clone/` in `<cloneDir>`.
   - Still delivers the context handoff via `SC4b`; once `SC4b` is durably accepted, transitions to **`folded`** (releasing the `taskKey` lease) and runs cleanup.
2. **Artifact adoption path**:
   - When main seat `<botId>` is idle / finishes its current turn, `FoldCoordinator` calls `SC4b` (`deliverFoldHandoff`) with the full `FoldManifest` and transitions to **`adopting`**.
   - Main seat adopts branches/files, updates canonical `docs/`/`memory`, and calls **`clone_fold_ack({ cloneId, deleteBranches? })`** (accepted ONLY from main seat of the same `<botId>`, and ONLY in `adopting` or `failed_preserved`, `M4`).
   - On `clone_fold_ack`, transitions to **`folded`** and releases the `taskKey` lease (`B4`).
   - If main seat ends a turn without calling `clone_fold_ack` (in `adopting` or `failed_preserved`), `FoldCoordinator` re-reminds with backoff `5m, 15m, 60m` (`M3`) — NEVER auto-deletes `<cloneDir>`.
3. **Cleanup (`folded` -> `cleaned`)**:
   - ONLY in `folded`: remove git worktrees (`git worktree remove --force`), delete clone branches only if merged or `deleteBranches: true`, and `rm -rf <cloneDir>` -> **`cleaned`** (pruned from `state.json` after 24h).

---

## 7. Complete State-Transition Table (`state x event -> next state`, `M2`)

| Current State | Event | Next State | Action / Invariant |
| --- | --- | --- | --- |
| `(none)` | `SC1` `ready` `taskKey`, no lease, `conflict != conflictsWith`, `SC1b` confirms `ready` & `holderSession == null` | `spawning` | Persist `taskKey -> cloneId` lease; create `<cloneDir>` + `CLONE_TASK.md`; call `SC2.runClone` |
| `spawning` | `launch_accepted` | `running` | Persist `sessionName`; flush any queued `SC4a` replies to clone |
| `spawning` | `launch_held` (`MEMORY` / `CLAUDE_LOAD`) or definite `not_started` (`launch_failed`) | `cleaned` | Release lease; flush any queued `SC4a` replies to main seat `<botId>` (`M2`); remove empty `<cloneDir>` |
| `spawning` | `launch_unknown` (timeout / IPC drop) (`M2`) | `spawning` | Keep lease & `<cloneDir>`; reconcile via `SC2.cloneStatus` on next tick (`H4`) |
| `spawning` | `task_ended` (`SC1b` `done`/`retired`/`openWait`) (`M2`) | `folding_prepare` | Stop clone if started; run Phase 1 capture |
| `spawning` | `reply_arrived` (`SC4a`) | `spawning` | Queue reply until `running` (or flush to main on `launch_failed`) |
| `spawning` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` or `cleaned` | Call `SC2.stopClone`; if confirmed `not_started` -> `cleaned` (flush queued replies to main), else `failed_preserved` |
| `spawning` | `body_or_child_restart` | `running` / `spawning` / `cleaned` | `SC2.cloneStatus`: `live`/`hibernated` -> `running`; `unknown` -> `spawning`; definite `absent` -> release lease, flush queued replies to main, `cleaned` (`H4`) |
| `running` | `SC1b` `done` / `retired` / `openWait` (`B2`) | `folding_prepare` | Begin Phase 1 (settle + `stopClone` + full capture) |
| `running` | `reply_arrived` (`SC4a`) | `running` | Deliver directly to clone `sessionName` (waking if `hibernated`) |
| `running` | `clone_idle_with_task_still_open` (60s sweep) | `running` | Nudge this clone's `sessionName` (never spawn a second clone) |
| `running` | `clone_hibernated` (`H3`) | `running` | Remain `running` (hibernated is alive, not crashed) |
| `running` | `clone_exited_unexpectedly` (`cloneStatus == absent`, task still open) (`B4`) | `resuming` | Keep lease & `<cloneDir>`; relaunch same `cloneId` in same `<cloneDir>` |
| `running` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` | Call `SC2.stopClone`; keep lease & `<cloneDir>`; notify main seat (`M3` reminders) |
| `running` | `body_or_child_restart` (`B4`, `H4`) | `running` / `folding_prepare` / `resuming` | `cloneStatus` or `SC1b` == `unknown` -> stay `running`; `live`/`hibernated` -> `running`; `absent` + task ended -> `folding_prepare`; `absent` + task open -> `resuming` |
| `resuming` | `launch_accepted` | `running` | Resume work in same `<cloneDir>` with same `cloneId` |
| `resuming` | `launch_held` (`MEMORY` / `CLAUDE_LOAD`) or `launch_unknown` | `resuming` | Retry on next 60s sweep; keep lease & `<cloneDir>` |
| `resuming` | `launch_failed_permanent` (`B4`) | `failed_preserved` | Preserve `<cloneDir>` & lease; notify main seat to adopt/salvage (`M3` reminders) |
| `resuming` | `SC1b` `done` / `retired` / `openWait` | `folding_prepare` | Enter Phase 1 capture |
| `resuming` | `reply_arrived` (`SC4a`) | `resuming` | Queue until `running` (or flush to main if `failed_preserved`) |
| `resuming` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` | Preserve `<cloneDir>` & lease; notify main seat |
| `resuming` | `body_or_child_restart` | `resuming` | Re-run reconciliation on next tick |
| `folding_prepare` | `turn_never_settles` (`FOLD_SETTLE_MS`) (`M2`) | `folding_prepare` | Force `SC2.stopClone(sessionName, { force: true })` then capture |
| `folding_prepare` | `manifest_persisted` | `awaiting_main_adopt` | `FoldManifest` durably saved (lease stays held until `folded`, `B4`) |
| `folding_prepare` | `capture_failed` (`B5`) | `failed_preserved` | Keep `<cloneDir>` & lease intact; notify main seat (`M3` reminders) |
| `folding_prepare` | `reply_arrived` (`SC4a`) (`M2`) | `folding_prepare` | Fallback-route reply to main seat `<botId>` with finished-clone banner |
| `folding_prepare` | `stop_bot_or_global_stop` (`SC7`) (`M2`) | `folding_prepare` | Force `stopClone` and continue Phase 1 capture (never discard finished work) |
| `folding_prepare` | `body_or_child_restart` | `folding_prepare` | Idempotently re-run `stopClone` + Phase 1 capture (`<cloneDir>` intact) |
| `awaiting_main_adopt` | `main_turn_idle` -> `SC4b` accepted (strict fast-path, `B5`) | `folded` | Context handoff delivered; release `taskKey` lease; proceed to cleanup |
| `awaiting_main_adopt` | `main_turn_idle` -> `SC4b` accepted (has local artifacts) | `adopting` | `FoldManifest` + handoff summary delivered to main seat |
| `awaiting_main_adopt` | `reply_arrived` (`SC4a`) | `awaiting_main_adopt` | Fallback-route reply to main seat `<botId>` |
| `awaiting_main_adopt` | `stop_bot_or_global_stop` (`SC7`) (`M2`) | `awaiting_main_adopt` | Pause `SC4b` delivery while stopped; keep `<cloneDir>` & lease |
| `awaiting_main_adopt` | `body_or_child_restart` | `awaiting_main_adopt` | Retry `SC4b` on next idle tick (`<cloneDir>` intact) |
| `adopting` | `main_fold_ack({ cloneId })` (same Bot main seat only, `M4`) | `folded` | Release `taskKey` lease; proceed to cleanup |
| `adopting` | `main_turn_ended_without_ack` | `awaiting_main_adopt` | Re-remind with backoff `5m, 15m, 60m`; never auto-delete `<cloneDir>` |
| `adopting` | `reply_arrived` (`SC4a`) | `adopting` | Fallback-route reply to main seat `<botId>` |
| `adopting` | `stop_bot_or_global_stop` (`SC7`) (`M2`) | `awaiting_main_adopt` | Keep `<cloneDir>` & lease; resume reminder once AI resumes |
| `adopting` | `body_or_child_restart` | `awaiting_main_adopt` | Re-queue idempotent handoff delivery (`<cloneDir>` intact) |
| `failed_preserved` | `main_fold_ack({ cloneId })` (same Bot main seat only, `M4`) | `folded` | Main seat salvaged or discarded preserved workspace; release lease |
| `failed_preserved` | `main_turn_ended_without_ack` (`M3`) | `failed_preserved` | Re-remind main seat with backoff `5m, 15m, 60m` |
| `failed_preserved` | `reply_arrived` (`SC4a`) | `failed_preserved` | Fallback-route reply to main seat `<botId>` |
| `failed_preserved` | `body_or_child_restart` | `failed_preserved` | Keep preserved & remind until main seat acks |
| `folded` | `cleanup_ok` | `cleaned` | Worktrees removed & `rm -rf <cloneDir>` succeeded |
| `folded` | `cleanup_failed` | `folded` | Log diagnostic; retry cleanup on next 60s sweep |
| `folded` | `reply_arrived` (`SC4a`) (`M2`) | `folded` | Fallback-route reply to main seat `<botId>` |
| `folded` | `body_or_child_restart` | `folded` | Resume idempotent cleanup on startup |
| `cleaned` | `reply_arrived` (`SC4a`) | `cleaned` | Fallback-route reply to main seat `<botId>` |
| `cleaned` | `(24h retention elapsed)` | `(pruned)` | Remove closed record from `state.json` |
| `(any)` | `removeBot(botId)` (`SC7`, confirmed Bot deletion) | `cleaned` | Stop active clone sessions, remove worktrees & `<cloneDir>`, prune records |

---

## 8. Safety Guards & Named Protections (`SECTION guards`)

| Guard | Named Protection | Self-Exit Proof |
| --- | --- | --- |
| `taskKey -> cloneId` lease held until `folded` + ready-only spawn + pre-spawn `SC1b` re-read (`B3`, `B4`) | **Overwriting existing state / data loss** (prevents main & clone or two clones from mutating the same task simultaneously or restarting from `HEAD` over unmerged work) | Released on `folded` (via fast-path or `clone_fold_ack`), or `cleaned` from `spawning` after definite `not_started`/`absent` |
| `lattice` refuses main's `todo start` on a leased task (`TASK_LEASED_TO_CLONE`) (`B3`) | **Overwriting existing state** | Clears as soon as the clone's lease ends (`folded`) |
| 2-phase fold (`<cloneDir>` deleted ONLY in `folded`) + full-dir manifest + `--no-verify` safety commit (`B5`) | **Data loss** | Self-exits via strict zero-artifact fast-path `folded`, `clone_fold_ack` (with 5/15/60m reminder), or `capture_failed -> failed_preserved -> clone_fold_ack` |
| Clone tool allowlist (`SC3`, `H6`) refusing `update_self`/`restart_session`/`delete_bot`/`revise_memory`/`write_member_doc` | **Overwriting existing state / privilege escalation** | Main seat applies canonical updates during Phase 2 adoption |
| Live registry check for `<botId>-clone-<12hex>` (503 on registry unavailable, 400 on unknown) (`B1`) | **Privilege escalation / wrong target connection** | Valid registered clones pass; transient 503 clears once `seat-clones` child is ready |
| Existing global `LaunchGate` memory budget & global `claude.load` (`H2`) | **Data loss / host OOM crash** (Owner 2026-11-22 & 2026-11-28) | Held tasks stay unclaimed and are re-offered automatically on the next 60s sweep |
| **Explicitly omitted**: per-Bot concurrency cap | None (Owner 2026-12-28 ruling + `SECTION guards`) | N/A — omitted by design |

---

## 9. Implementation Slices (After Eternity v2 Audit PASS & Owner Assigns Module Owner)

1. **Contract rollout**: update `docs/architecture/feature-map.md`, `data-flow.md`, `module-ownership.md`, and neighbor READMEs (`lattice`, `execution`, `gemini-web`, `conversation`, `integration`, `throughline`).
2. **Throughline (`H5`)** (Liveryn): `THROUGHLINE_SESSION_KIND=clone` filing under `<bot.project>` tagged `cloneId`.
3. **Lattice (`B2`, `B3`, `H7`)** (Snow White + Flora): `tasks.state` read port, `LATTICE_TODO_ACTOR_SESSION` holder, `SC1` conflict verdict + `ready`-only candidate handoff.
4. **Execution (`H1`–`H4`)** (Kilo) + **Gemini Web (`H1`)** (Freesia): `runClone(project, cwd)` / `stopClone` / `cloneStatus` (`live|hibernated|absent|unknown`), separate clone registry, `LaunchGate`/`claude.load` wiring, `gemini-web` clone mode.
5. **Conversation (`SC4`, `H5`)** (N102) + **Approval Box (`SC8`)** (Delta): `<botId>#<cloneId>` reply routing + post-fold fallback + `deliverFoldHandoff` + final-answer capture.
6. **Integration / Runtime (`B1`, `H6`, `SC3`, `SC7`)** (Molly): `seat-mcp` `<botId>-clone-<12hex>` lookup (503 on unavailable), clone tool allowlist, `seat-clones` child wiring & packaging.
7. **Seat Clones core (`seat-clones`)** (new Owner-assigned module owner): `CloneManager`, `WorkspaceIsolator`, `FoldCoordinator`, `state.json`, `clone_fold_ack`.
