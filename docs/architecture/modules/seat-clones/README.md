# Seat Clones (`seat-clones`) — Architecture & Public Contracts (Design v1)

- **Status**: Proposed design for Eternity design audit (`bellteam / feat-seat-clones-design-20261228 / a1-eternity-audit-seat-clones`). No implementation yet; Owner will assign the dedicated module owner after audit.
- **Author**: Trony (`bot-7b140b27`, BellTeam Coordinator), `2026-12-28 JST`.
- **Owner Rulings Locked In (`2026-12-28 JST`)**:
  1. **Lattice-triggered parallelism**: Parallel clone spawning is driven exclusively by Lattice's own readiness, conflict-avoidance (`owns`/`reads`), and refactor-splitting facts — never by ad-hoc user spawn buttons or AI-initiated split tools (which risk splitting serial work accidentally).
  2. **Harness-agnostic**: Works across all harnesses (`claude-machine`, `codex-machine`, `codex-cli`, `antigravity-machine`, `grok-machine`, `cursor-machine`, `gemini-web`) without relying on CLI-specific `fork_from` or `write_ban`.
  3. **No arbitrary concurrency cap**: Do NOT add an artificial per-Bot clone limit (`SECTION guards`: stopping/capping arbitrarily is not safety).
  4. **Zero-confusion external identity**: `list_bots` and member rosters show only the single canonical Bot (`<botId>`). Clones never appear as extra roster Bots. Replies to clone-originated DMs route via explicit clone address `<botId>#<cloneId>`, falling back to `<botId>` after fold.
  5. **2-phase fold with zero artifact/context loss**: A clone's isolated workspace is never deleted at task completion; artifacts and context fold back to the main seat in two durable phases.

---

## 1. Purpose, Process Placement & Ownership

`seat-clones` runs as its own **hot-swappable child module** (same process placement as `work-graph`, `lattice`, and `approval-box-extension`), so fold logic and workspace isolation can evolve without stopping `execution` or `conversation`.

| Responsibility | Owner | Notes |
| --- | --- | --- |
| `seat-clones` child (`clone-manager`, `workspace-isolator`, `fold-coordinator`, durable state `state/seat-clones/state.json`) & Body facade/MCP `clone_fold_ack` | Dedicated `seat-clones` module owner (to be assigned by Owner after audit) | Single state owner for all clone lifecycles, `taskKey -> cloneId` leases, and fold manifests |
| Task-level startable candidate handoff in `nudge.mjs` (`SC1`) | Flora (`lattice`) | `lattice` remains the sole authority on task readiness & conflict-avoidance; knows nothing about workspaces or folding |
| Harness-agnostic clone launch/stop/status port (`SC2`) | Kilo (`execution`) | Launches an ordinary writable session with explicit `sessionName` and isolated `cwd` (no `fork_from`, no `write_ban`) |
| `<botId>#<cloneId>` reply routing + post-fold fallback + main-seat fold handoff delivery (`SC4`) | N102 (`conversation`) | No text/regex heuristics on message bodies |
| `seat-mcp` `<botId>#<cloneId>` seat resolution, `seat-clones` child wiring & packaging (`SC3`, `SC7`) | Molly (`integration` / `runtime`) | `X-Bellteam-Seat` resolves `{ botId, cloneId }`; `list_bots` stays main-seat-only |
| Read-only active-clone projection (`SC6`, optional Phase 2) | Arc Ranger Black (`work-graph`) | Observability only; no state mutation |

---

## 2. Function Diagram

```mermaid
flowchart LR
  subgraph Lattice["lattice child (Flora)"]
    Sweep["nudge.mjs (60s sweep)<br/>K9 next_ready + in-progress<br/>per lane Bot"]
  end

  subgraph Body["BellTeam Body (stable parent, Molly)"]
    SCFacade["seat-clones facade<br/>IPC + Body effects"]
    SeatMCP["seat-mcp<br/>resolves X-Bellteam-Seat<br/>botId or botId#cloneId"]
    AiCtrl["AiControl / BotAdministration<br/>global stop, bot stop, bot delete"]
  end

  subgraph Clones["seat-clones child (new module, single state owner)"]
    Mgr["CloneManager<br/>taskKey -> cloneId lease<br/>state machine"]
    WS["WorkspaceIsolator<br/>git worktree + isolated out/ dir<br/>read-only shared docs/env"]
    Fold["FoldCoordinator<br/>Phase 1 manifest + Phase 2 main adopt<br/>safe post-ack cleanup"]
    Store["/srv/bellteam/state/seat-clones/state.json<br/>(atomic rename)"]
  end

  subgraph Exec["execution (Kilo)"]
    RunClone["transport.runClone / stopClone / cloneStatus<br/>ordinary agent_launch (all harnesses)"]
  end

  subgraph Conv["conversation (N102)"]
    Msg["Messenger<br/>botId#cloneId reply route + fallback<br/>deliverFoldHandoff -> main seat"]
  end

  subgraph Mem["memory / Throughline"]
    TL["Throughline (server-owned)<br/>records clone turns under botId + cloneId"]
    MemStore["Memory / RAG<br/>read & append under botId"]
  end

  Sweep -->|"SC1: clones.dispatch(candidates)"| SCFacade --> Mgr
  Mgr <-->|"atomic read/write"| Store
  Mgr --> WS
  Mgr -->|"SC2: runClone / stopClone / cloneStatus"| RunClone
  RunClone -->|"clone seat MCP calls (X-Bellteam-Seat: botId#cloneId)"| SeatMCP
  SeatMCP -->|"SC3: lattice as botId, sendmessage from botId#cloneId,<br/>clone_fold_ack, memory read/append"| SCFacade
  SeatMCP -->|"SC4: sendmessage(target=botId#cloneId)"| Msg
  Msg -->|"SC4a: active clone lookup"| SCFacade
  Msg -->|"SC4b: active -> clone session; folded/gone -> main seat fallback"| RunClone
  Mgr --> Fold
  Fold -->|"SC4c: deliverFoldHandoff(botId, manifest, summary)"| Msg
  RunClone -->|"SC5: session logs"| TL
  SeatMCP -->|"SC5: remember / recall"| MemStore
  AiCtrl -->|"SC7: stopAll / stopBot / removeBot"| SCFacade
```

---

## 3. Data-Flow & Public Port Contracts

| Port | Caller -> Provider | Input | Output / Effect | Failure / Fallback Contract |
| --- | --- | --- | --- | --- |
| **SC1** | `lattice` (`nudge.mjs`) -> `seat-clones` (via Body effect `clones.dispatch`) | `{ botId, mainRunning: boolean, tasks: [{ taskKey: "<project>/<plan>/<task>", projectId, planKey, taskId, title, status: "ready" \| "in-progress", prompt }] }` | `{ claimedTaskKeys: string[] }` — every `taskKey` that `seat-clones` owns (already leased to an active clone, or newly spawned). Remaining unclaimed tasks fall through to `nudge.mjs`'s existing single-seat prompt behavior. | If `seat-clones` child is unavailable/disabled, effect returns `{ claimedTaskKeys: [] }` and `lattice` falls back seamlessly to existing single-seat nudging. |
| **SC2** | `seat-clones` -> `execution` (`transport.runClone`, `stopClone`, `cloneStatus`) | `runClone({ bot, cloneId, sessionName, cwd, seatToken, envOverrides, addendumPrompt, initialPrompt })` | `{ accepted: true, sessionName }` or typed error (`CLONE_LAUNCH_FAILED`, `AI_STOPPED`, `BOT_NOT_FOUND`). `cloneStatus(sessionName)` -> `{ exists: boolean, running: boolean, turnState }`. | Ordinary harness launch (NO `fork_from`, NO `write_ban`), so `antigravity-machine`, `grok-machine`, `cursor-machine`, `claude-machine`, `codex-machine`, `codex-cli`, and `gemini-web` all work. `execution` owns process supervision; `seat-clones` owns clone state. |
| **SC3** | `integration` (`seat-mcp`) <-> `seat-clones` | `X-Bellteam-Seat: <botId>#<cloneId>` (parsed strictly: `botId` in roster, `cloneId` matching `^c-[a-f0-9]{12}$`) | Resolves `{ botId, cloneId }`. Tool bindings for a clone seat: `lattice` runs with `LATTICE_SEAT_ID=<botId>` (same chart identity); `sendmessage` sets `from: "<botId>#<cloneId>"`; `list_bots` hides clones; `remember` / `record_knowledge` append under `<botId>` with `originCloneId`; `revise_memory` / `write_member_doc` on canonical main docs are rejected with `CLONE_CANONICAL_WRITE_DEFERRED` (put updates in the fold handoff so main seat merges cleanly). Main seat gets tool `clone_fold_ack({ cloneId })`. | Invalid or forged `#cloneId` not registered in `seat-clones` -> `400 BELLTEAM_SEAT_UNRESOLVED` (same closed refusal as unknown seats). |
| **SC4** | `conversation` (`Messenger`) <-> `seat-clones` | **SC4a**: `sendmessage(from, target: "<botId>#<cloneId>", message)` -> `seat-clones.resolveTarget(botId, cloneId)`<br>**SC4b**: `deliverFoldHandoff(botId, { cloneId, taskKey, manifest, handoffSummary })` | **SC4a**: If clone is `spawning`/`running`, delivers directly to clone's `sessionName` (or queues until `running`). If clone is `folding_prepare`/`awaiting_main_adopt`/`adopting`/`folded`/`cleaned`/`failed_preserved` or unknown, **never drops**: rewrites target to main seat `<botId>` with a structured banner `"[Reply to finished clone <cloneId> for <taskKey>]"` so main seat handles it.<br>**SC4b**: Queues one system-originated fold handoff message to main seat `<botId>` (delivered after main seat's current turn ends, never interrupting mid-turn). | **No body-text heuristics**: messages addressed to `<botId>` (without `#cloneId`) ALWAYS go to main seat `<botId>`. Main seat receives an up-to-date read-only summary of its active clones in its turn context so it can coordinate if needed. |
| **SC5** | `seat-clones` -> `memory` / `Throughline` | Clone turns logged under `<botId>` with `cloneId` metadata; `remember` appends under `<botId>` | Main seat can inspect any clone's full turn log via `throughline detail` and sees new memories immediately. | No separate memory DB per clone; zero orphaned memory after clone cleanup. |
| **SC6** | `work-graph` -> `seat-clones` (read-only) | `listActiveClones()` | `[{ cloneId, botId, taskKey, state, startedAt }]` | Read-only snapshot; `work-graph` works unchanged if `seat-clones` is absent. |
| **SC7** | `AiControl` / `BotAdministration` -> `seat-clones` | `stopAll()`, `stopBot(botId)`, `removeBot(botId)` | `stopAll`/`stopBot` stops active clone sessions via `SC2.stopClone` and transitions them to `failed_preserved` (preserving uncommitted work, never deleting `<cloneDir>`). `removeBot` stops clones and deletes `.clones/` only after Bot deletion is confirmed. | Global OFF (`AiControl`) prevents new clone spawns synchronously before `SC2.runClone`. |

---

## 4. Instant Lightweight Isolated Workspace (`WorkspaceIsolator`)

Goal: clone setup completes in **< 1 second** with minimal disk footprint (no full `cp -r` of `node_modules` or media).

- **Root path**: `/srv/bellteam/bots/<botId>/work/.clones/<cloneId>/` (persisted on host volume, inside the Bot's own persistent root per `RULE storage.persistent-places`).
- **Shared read-only (zero copy)**:
  - `AGENTS.md` (main seat's role/rules) + generated `<cloneDir>/CLONE_TASK.md` injected into the clone's system prompt addendum naming:
    1. Its sole assigned `taskKey` (`<project>/<plan>/<task>`).
    2. Its isolated writable root `<cloneDir>` (and worktree paths).
    3. Fold rule: commit git changes to branch `clone/<cloneId>`, place non-git deliverables in `<cloneDir>/out/`, do NOT edit main seat's `docs/` or call `revise_memory`, and upon finishing `taskKey` emit a concise structured handoff summary (what was done, decisions made, artifact paths/branches, caveats).
  - `environment/`, `.local/`, `docs/`, `assets/` remain shared read-only via existing `BELLTEAM_PROJECT` / `PATH` (`env.sh` sourced as usual).
- **Isolated writable areas**:
  - **Git repositories under `<botProject>/work/`** (detected by `.git` directory): created via `git worktree add -b clone/<cloneId> <cloneDir>/repos/<repoName> HEAD` (instant, shares `.git` object store, zero duplicate `node_modules` copy; if the repo is dirty in main, worktree branches from `HEAD` without touching main's working tree).
  - **Non-git / media / brand tasks**: empty directory `<cloneDir>/out/` as the clone's writable output directory (clone reads shared inputs/docs from `<botProject>` and writes all generated media/scripts/drafts into `<cloneDir>/out/`).
- **Remote terminal seats**: Out of scope for v1 (v1 supports `main-server` container seats; remote terminal seats return `claimedTaskKeys: []` and continue single-seat execution cleanly).

---

## 5. Task Binding & Lattice Sweep Rules (`SC1`)

1. **Eligibility (decided solely by Lattice)**:
   - `nudge.mjs` evaluates `K9 next_ready` (and `in-progress` tasks) per lane Bot.
   - If the main seat `<botId>` is **idle** and has `N >= 1` startable tasks: the **first** task (in Lattice's shared tree order: severity, then oldest goal) goes to the **main seat** as today; tasks `2..N` are offered to `seat-clones` via `SC1`.
   - If the main seat `<botId>` is **running** and has `M >= 1` startable tasks (not currently held by main seat or any active clone): all `M` tasks are offered to `seat-clones` via `SC1`.
2. **Double-spawn prevention (`taskKey -> cloneId` lease)**:
   - Before calling `SC2.runClone`, `CloneManager` atomically persists `{ taskKey -> cloneId, state: 'spawning' }` in `state.json`.
   - Subsequent 60-second sweeps see `taskKey` already in `claimedTaskKeys` and never spawn a second clone for the same `taskKey`.
   - If the clone's session becomes idle while its `taskKey` is still `in-progress` or `ready` (e.g., waiting for a nudge after a turn ended without closing the task), `SC1` nudges **that existing clone's session** (never spawns a new clone).
3. **Strict 1-task-per-clone boundary**:
   - A clone works **only** its bound `taskKey`.
   - As soon as `taskKey` transitions on Lattice to `done`, `retired`, or `pending` with an open wait (`retract` + predecessor/connection/schedule), `seat-clones` transitions the clone into **`folding_prepare`** and never assigns a second task to the same clone.

---

## 6. Two-Phase Fold (Zero Artifact Loss & Zero Context Loss)

Deleting a clone workspace on `todo done` would risk losing unmerged branches, local deliverables, or uncommitted edits. `seat-clones` enforces a strict **two-phase fold**:

### Phase 1: Durable Capture (`folding_prepare` -> `awaiting_main_adopt`)
1. `CloneManager` stops delivering new prompts to the clone session and waits for the clone's final turn to settle (or `SC2.stopClone` if still running after task close).
2. **`WorkspaceIsolator` snapshots all outputs (NEVER deletes `<cloneDir>`)**:
   - For each git worktree in `<cloneDir>/repos/<repo>`:
     - Checks `git status --porcelain`. If uncommitted changes exist, stages and writes a safety commit (`chore(seat-clone): preserve uncommitted work from <cloneId>`) on branch `clone/<cloneId>` and marks `dirtyPreserved: true`. Never runs `git reset --hard`.
     - Records `{ repo, branch: "clone/<cloneId>", headSha, aheadCount, dirtyPreserved }`.
   - For `<cloneDir>/out/`:
     - Walks all files and records `{ relativePath, bytes, sha256 }`.
3. **Context capture**:
   - Records the clone's Throughline session reference (`sessionName`) and extracts the clone's final handoff summary (what was done, decisions made, caveats, and Lattice `done` evidence).
4. **Atomic persistence**:
   - Writes `FoldManifest` into `state.json`, sets state to **`awaiting_main_adopt`**, and **releases the `taskKey -> cloneId` lease** (the task is finished/retracted; artifacts are now safely persisted under `cloneId`).

### Phase 2: Main-Seat Adoption & Cleanup (`adopting` -> `folded` -> `cleaned`)
1. **Fast-path check (zero local artifacts only)**:
   - If `FoldManifest` proves **zero** commits ahead across all worktrees, **zero** `dirtyPreserved`, and **zero** files in `<cloneDir>/out/` (e.g., the clone pushed a remote PR or completed a pure coordination/verification task), `seat-clones` STILL delivers the context handoff summary to main seat `<botId>` via `SC4b`, and once `SC4b` is durably accepted by `conversation`, transitions directly to **`folded`** (no manual file adoption needed).
2. **Artifact adoption path (local commits or files present)**:
   - When main seat `<botId>` is idle (or at the end of its current turn), `FoldCoordinator` calls `SC4b` (`conversation.deliverFoldHandoff`) with the full `FoldManifest` (branches, SHAs, `<cloneDir>/out/` file list, `dirtyPreserved` warning if any, Throughline session ID, and handoff summary) and transitions to **`adopting`**.
   - Main seat `<botId>` merges/cherry-picks branches or copies/merges files from `<cloneDir>/out/` into its own workspace/canonical `docs/` (resolving any conflict with full context), updates its own `memory` if needed, and calls MCP tool **`clone_fold_ack({ cloneId })`**.
   - On `clone_fold_ack`, state transitions to **`folded`**.
3. **Cleanup (`folded` -> `cleaned`)**:
   - **ONLY in state `folded`** does `WorkspaceIsolator` run `git worktree remove --force <worktree>` (branch `clone/<cloneId>` is deleted only if already merged or explicitly dropped by main seat in `clone_fold_ack({ cloneId, deleteBranches: true })`) and `rm -rf <cloneDir>`.
   - Once cleanup succeeds, state transitions to **`cleaned`** (terminal; pruned from `state.json` after 24h retention).

---

## 7. State-Transition Table (`state x event -> next state`)

Every state has a bounded self-exit and deterministic restart recovery.

| Current State | Event | Next State | Action / Invariant |
| --- | --- | --- | --- |
| `(none)` | `SC1` startable `taskKey` with no lease (and main busy or task #2+) | `spawning` | Persist `taskKey -> cloneId` lease atomically; create `<cloneDir>` worktrees/`out/`; call `SC2.runClone` |
| `spawning` | `launch_accepted` (`SC2` ok) | `running` | Persist `sessionName`; deliver any queued `SC4a` replies |
| `spawning` | `launch_failed` (or `AiControl` stop) | `cleaned` | Release `taskKey` lease; remove empty `<cloneDir>` (no work started); log diagnostic |
| `spawning` | `body_or_child_restart` | `running` or `cleaned` | Query `SC2.cloneStatus(sessionName)`: if `exists` -> `running`; else release lease & remove empty `<cloneDir>` -> `cleaned` |
| `running` | `task_done_or_retired` / `task_retracted_with_wait` | `folding_prepare` | Stop routing new task nudges; wait for current turn settle; begin Phase 1 capture |
| `running` | `reply_arrived` (`SC4a` to `<botId>#<cloneId>`) | `running` | Deliver directly to clone's `sessionName` |
| `running` | `clone_idle_with_task_still_open` (60s sweep) | `running` | Nudge this clone's `sessionName` (never spawn a second clone) |
| `running` | `clone_crashed_or_exited` (unexpected exit, task still open) | `failed_preserved` | Release `taskKey` lease (so Lattice can re-dispatch); snapshot dirty worktree into safety commit; notify main seat via `SC4b` with preserved `<cloneDir>` path |
| `running` | `stop_bot_or_global_stop` (`SC7`) | `failed_preserved` | Call `SC2.stopClone`; release `taskKey` lease; preserve `<cloneDir>` & notify main seat |
| `running` | `body_or_child_restart` | `running` or `folding_prepare` or `failed_preserved` | Reconcile via `SC2.cloneStatus` + Lattice task state: if session live -> `running`; if session dead & task done/retired -> `folding_prepare`; if session dead & task still open -> `failed_preserved` |
| `folding_prepare` | `manifest_persisted` (zero local artifacts) | `awaiting_main_adopt` (fast-path flag) | Persist `FoldManifest`; release `taskKey` lease |
| `folding_prepare` | `manifest_persisted` (has local commits/files) | `awaiting_main_adopt` | Persist `FoldManifest` (with safety commit if dirty); release `taskKey` lease |
| `folding_prepare` | `body_or_child_restart` | `folding_prepare` | Idempotently re-run Phase 1 manifest capture (`<cloneDir>` intact) |
| `awaiting_main_adopt` | `main_turn_idle` -> `SC4b` accepted (fast-path) | `folded` | Context handoff durably delivered to main seat; proceed to cleanup |
| `awaiting_main_adopt` | `main_turn_idle` -> `SC4b` accepted (has local artifacts) | `adopting` | FoldManifest + handoff summary delivered to main seat |
| `awaiting_main_adopt` | `reply_arrived` (`SC4a`) | `awaiting_main_adopt` | Fallback-route reply to main seat `<botId>` with finished-clone banner |
| `awaiting_main_adopt` | `body_or_child_restart` | `awaiting_main_adopt` | Retry `SC4b` delivery on next idle tick (`<cloneDir>` intact) |
| `adopting` | `main_fold_ack({ cloneId })` | `folded` | Main seat confirmed artifact adoption |
| `adopting` | `main_turn_ended_without_ack` (main finished turn but did not ack) | `awaiting_main_adopt` | Re-queue reminder on next sweep (backoff 5m, 15m, 60m) until main seat calls `clone_fold_ack`; NEVER auto-delete `<cloneDir>` |
| `adopting` | `reply_arrived` (`SC4a`) | `adopting` | Fallback-route reply to main seat `<botId>` |
| `adopting` | `body_or_child_restart` | `awaiting_main_adopt` | Re-queue idempotent handoff delivery (`<cloneDir>` intact) |
| `failed_preserved` | `main_fold_ack({ cloneId })` | `folded` | Main seat inspected/salvaged or explicitly discarded preserved workspace |
| `failed_preserved` | `reply_arrived` (`SC4a`) | `failed_preserved` | Fallback-route reply to main seat `<botId>` |
| `failed_preserved` | `body_or_child_restart` | `failed_preserved` | Keep preserved until main seat acks |
| `folded` | `cleanup_ok` | `cleaned` | `git worktree remove` + `rm -rf <cloneDir>` succeeded |
| `folded` | `cleanup_failed` (e.g., transient lock) | `folded` | Log diagnostic; retry cleanup on next 60s sweep until `cleanup_ok` |
| `folded` | `body_or_child_restart` | `folded` | Resume idempotent cleanup on startup |
| `cleaned` | `(24h retention elapsed)` | `(pruned)` | Remove closed record from `state.json` |
| `(any)` | `removeBot(botId)` (`SC7`, confirmed Bot deletion) | `cleaned` | Stop active clone sessions, remove worktrees & `<cloneDir>`, remove state records |

---

## 8. Safety Guards & Named Protections (`SECTION guards`)

| Guard | Named Protection | Self-Exit Proof |
| --- | --- | --- |
| `taskKey -> cloneId` lease check before spawn | **Overwriting existing state** (prevents two clones from mutating the same task & branch simultaneously on 60s sweeps) | Released on `launch_failed`, `folding_prepare -> awaiting_main_adopt`, `failed_preserved`, or restart reconciliation |
| 2-phase fold (`<cloneDir>` deleted ONLY in `folded`) | **Data loss** (prevents deleting unmerged worktrees or local deliverables before main seat adopts them) | Self-exits via fast-path `folded` (zero local artifacts) or `clone_fold_ack` from main seat (with backoff reminder if unacked) |
| Safety commit on dirty worktree during Phase 1 | **Data loss** (prevents losing uncommitted edits if clone forgot to commit) | Always succeeds locally or preserves raw `<cloneDir>` in `failed_preserved` |
| Reject `revise_memory` / canonical main `docs/` writes from clone (`CLONE_CANONICAL_WRITE_DEFERRED`) | **Overwriting existing state** (prevents lost-update races between concurrent clones and main seat) | Clone puts proposed updates in its fold handoff; main seat applies them cleanly |
| Strict `X-Bellteam-Seat: <botId>#<cloneId>` validation against `seat-clones` registry | **Privilege escalation / wrong target connection** (prevents forged clone identities) | Valid registered clones pass; invalid headers rejected 400 immediately |
| **Explicitly omitted**: per-Bot concurrency cap | None (would be an unnamed guard violating `SECTION guards` and Owner 2026-12-28 ruling) | N/A — removed by design |

---

## 9. Mixed-Version Compatibility & Rollout

- **Zero breaking changes to existing modules**:
  - `SC1` (`clones.dispatch`), `SC2` (`runClone`), `SC3` (`#cloneId` parsing), and `SC4` (`#cloneId` routing + `deliverFoldHandoff`) are additive ports.
  - When `seat-clones` is absent or stopped, `lattice`, `execution`, and `conversation` behave identically to today's single-seat BellTeam.
- **Suggested implementation slices (after Eternity audit PASS & Owner assigns `seat-clones` module owner)**:
  1. `seat-clones` core module + `WorkspaceIsolator` + `FoldCoordinator` + `state.json` recovery (dedicated `seat-clones` owner).
  2. `execution` `SC2` (`runClone`/`stopClone`/`cloneStatus`) (Kilo).
  3. `conversation` `SC4` (`#cloneId` reply routing + fallback + `deliverFoldHandoff`) (N102).
  4. `lattice` `SC1` (task-level candidate handoff in `nudge.mjs`) (Flora).
  5. `integration` / `runtime` `SC3` + `SC7` (`seat-mcp` `#cloneId`, child wiring, packaging) (Molly).
