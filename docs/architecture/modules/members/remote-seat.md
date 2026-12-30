# Remote seat member contracts (C1, C6)

[Members owner document](README.md). Request: Trony, 2026-11-09 (F-SEAT-HOST). Cross contracts: [terminals C1/C6](../terminals/README.md#cross-contracts-adopted-by-trony), [execution remote seat](../execution/remote-seat.md) (Kiro, PR #765). P1 scope: Owner's Mac + Claude Code, configured by API/MCP; Windows and Linux terminals add only the folder form and default (OS rule below).

Members owns the member binding fields, the launch-time instruction text and the member-scoped canonical docs interface. Execution decides when to launch and how to carry the text; terminals owns the target; Molly's ingress resolves the calling seat to `from`. Members never writes into a member's `projectRoot` or the terminal's home.

## Function diagram

```mermaid
flowchart LR
  Admin[HTTP PATCH/POST / MCP create_bot, update_bot] -->|terminalId| Registry[members registry: validate, provision, save terminalId]
  Registry -->|terminals.workspace: terminalId and botId| Terminals[parent: terminals core]
  Registry -->|save binding and pending source endpoints atomically| Profile[(bot.json)]
  Facade[parent members-facade: after startup / launchContext / update succeeds] -.->|own root profile.syncPendingDocs botId, not awaited| Drain[members pending-docs drain: one per Bot]
  Drain -->|snapshot pending sources, target, rebind count| Profile
  Drain -->|effect terminals.docs.sync botId, from, to; 300 s; outside the profile lock| Terminals
  Drain -->|under the profile lock: remove completed sources| Registry
  Terminals -->|copy missing files and return receipt| Registry
  Registry --> State[(bot.json v8: terminalId and rollback-compatible projectRoot)]
  State --> Resolve[Resolve absolute projectRoot from current terminal configuration]
  Terminals -->|read-only terminals.workspaceRoot lookup| Resolve
  Resolve -->|projection snapshot and profile reads| Views[list / get_bot / get_self / execution]
  Resolve -->|projectRoot and binding revision| Launch
  Exec[execution wakeNow, member.terminalId set] -->|profile.launchContext botId, sessionName, shortTermMemory| Launch[members launchContext]
  Launch -->|common template, owner, user rules| Global[renderGlobalInstructions]
  Launch -->|profile + shortTermMemory| Body[renderBotInstructions]
  Launch -->|project.composeInstructions, read-only| Runtime[runtime members-project: merge AGENTS.local.md]
  Launch -->|local docs directions, text and revision| Exec
  Seat[remote seat via LAN MCP, from = resolved botId; list/read may name another botId] -->|list/read/write_member_doc| Docs[members docs requests]
  Docs -->|project.docs.list/read/write| Runtime
  Runtime --> Project[(BellTeam project bots/id: docs/, AGENTS.local.md)]
```

## C1 member binding (updated per Owner ruling 2026-12-09 19:14 JST: terminal `workspaceRoot` + derived `bots/<botId>`)

**2026-12-09 19:14 JST Owner ruling:** The BellTeam remote folder (`workspaceRoot`, defaulting to macOS `/Users/<user>/BellTeam`, Linux `/home/<user>/BellTeam`, Windows `C:\Users\<user>\BellTeam`) belongs to the **terminal** registration ([terminals `workspaceRoot`](../terminals/README.md#terminal-workspace-root-and-container-mirrored-bot-layout-owner-ruling-2026-12-09-1914-jst)), not per-member input. A member selects only `terminalId` (`''` = container seat, `<terminalId>` = remote seat), and BellTeam derives `projectRoot = <terminal.workspaceRoot>/bots/<botId>` mirroring `/srv/bellteam/bots/<botId>/`.

| Field | Value and validation | Owner and use |
| --- | --- | --- |
| `terminalId` | `''` (local container seat) or terminals registry key: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` | Saved by members; selecting a terminal binds the Bot to `<terminal.workspaceRoot>/bots/<botId>` on that terminal (`TERMINAL_NOT_FOUND` 404 when unknown; no silent substitute) |
| `projectRoot` (derived projection, legacy input absorbed) | `''` when `terminalId === ''`; otherwise dynamically derived in the bound terminal's native path form from the terminal's current `workspaceRoot` as `<terminal.workspaceRoot>/bots/<botId>` | The v8 writer keeps a valid `projectRoot` paired with `terminalId` for rollback readers. Current profile/roster reads and launch always resolve from live terminal metadata. A previously saved compatible path is kept if metadata is missing on an edit to the same binding; a new binding needs its own resolved path before it can be saved. Legacy `projectRoot` and `createFolder` inputs remain accepted and ignored. |
| `bindingRevision` (derived, not stored) | first 16 hex of sha256 of `JSON.stringify([terminalId, projectRoot])` (where `projectRoot` reflects the terminal's current `workspaceRoot`) | Returned by `launchContext` as `revision`; execution relaunches fresh at the next idle boundary when `terminalId` or the terminal's `workspaceRoot` changes |

### Bot directory provisioning & migration (replacing per-member S5 `FOLDER_MISSING` loop)

- **Idempotent container-mirrored initialization:** Before or at remote seat launch (and best-effort on terminal assignment when reachable), `terminals.connection` uses existing generic Aiterm primitives (`path_status` walking `parentPath(os, dir)` for `.git` -> `FOLDER_INSIDE_GIT_REPO` refusal, and `make_dir`) to idempotently provision `<workspaceRoot>/bots/<botId>/` with `docs/`, `work/`, `environment/`, `assets/`, `assets/character-sheet/` and `<workspaceRoot>/shared/` (no empty `git init` needed; `aiterm-mcp` stays unchanged per `a532`).
- **Members port:** Create and terminal reassignment call `terminals.workspace {terminalId, botId}` after input validation. An unknown terminal or invalid workspace is reported before saving. Availability failures preserve the binding as unchecked so startup can provision it. Fresh profile reads, roster projections, and launchContext resolve the cwd from `terminals.workspaceRoot {terminalId}`, a read-only registry lookup. A roster snapshot shares a lookup between Bots on the same terminal. A missing terminal has no resolved path; its terminalId still marks the seat as remote.
- **Existing-seat cutover:** The terminal migration steps r09/r10/r11 prepare the dedicated workspaces and non-destructively copy the 21 existing seats' server docs before cutover, with file counts and SHA-256 verification. Owner and shared repositories stay in place. Bot-specific work and skills are copied separately; source copies remain available for rollback and server-side schedules.
- **New seats and later reassignments:** A newly created seat starts with empty `docs/`. When an existing seat changes hosts, Members atomically saves the new binding and the old endpoint in private `bot.json` state. The [pending-docs drain](#pending-docs-drain) then asks Terminals to copy the missing docs from each pending endpoint to the new one. The effect uses `container` for the server and the terminal ID otherwise. If a registered terminal has the literal ID `container`, the transfer intent involving that terminal is retained to avoid addressing the server in its place. Terminals preserves source files and any differing destination file. The latest source is tried first when several moves are pending. Returning to a pending source removes that endpoint from the copy list.
- **First-reachable retry:** A failed or unavailable transfer retains its source endpoint for a later trigger, including after a Members restart. Startup, launch context and update each trigger the drain without waiting for it. A successful receipt clears that source, including when the receipt reports conflicts that Terminals kept in place. Reads and forks (`forkCwd` given) make no transfer. The member-scoped server docs tools remain available for recovery.

The fields are additive optional keys in `bellteam.bot.v8`, so a v8 reader that predates them still restores the file. Create/update/preview use the existing per-Bot serialized `#mutateProfile` path and the existing projection snapshot plus `watch` change notice (`topics: ['bots']`, the Bot ID). No new event channel. Local members (`terminalId: ''`) keep the existing launch path and file writes unchanged. Binding/workspace errors (`TERMINAL_NOT_FOUND` 404, `INVALID_TERMINAL` 400, `FOLDER_INSIDE_GIT_REPO` 400) map through `src/members/errors.mjs` / `src/terminals/` as structured rejections (only code, outcome and status cross the module wire).

Limit: a pre-C1 members child writes `bot.json` without the two fields, so a rollback to such a version drops a saved binding on the next profile save. The Owner re-enters it after rollforward; no member data other than the binding is affected.

## Launch context (execution -> members)

`bots.launchContext(botId, {sessionName, shortTermMemory, forkCwd?}, context)` in the facade -> request `profile.launchContext` -> `{launchContext: {text, revision}}`. Execution supplies `forkCwd` only for a same-terminal fork, using the actual parent cwd recorded in D5. Members compares it with the same fresh workspace path used in the note. A matching path uses local workspace docs. A different path or missing current workspace uses server MCP docs guidance and never names today's workspace as the fork cwd. No server inventory is inlined in either case.

| Part of `text`, in order | Source |
| --- | --- |
| Remote access note | `# Remote seat` opens every fresh remote launch context, including fallback launches. The process starts with `cwd = <workspaceRoot>/bots/<botId>`, which has the same layout as a container project (`./docs/`, `./work/`, `./environment/`, `./assets/character-sheet/`, and seat-local skills). The seat reads and writes `./docs/` directly on the terminal filesystem (`launchContext` does not call `project.docs.list` or inject server file listings into the 64 KiB prompt budget); if an expected file is absent after a seat move, it checks `list_member_docs` / `read_member_doc` before recreating from scratch. `AGENTS.local.md` (composed at launch, updated via `write_member_doc`), memory/RAG, Lattice charts (`bellteam` MCP `lattice`), and `command` schedules (which execute on `main-server` with `/srv/bellteam/bots/<botId>/environment/env.sh`) remain on `main-server`, while remote CLI seats run on the terminal (Windows terminals do not source POSIX `environment/env.sh`). Execution owns Codex handoff budgeting. |
| BellTeam common rules, owner info, user rules | `renderGlobalInstructions(owner, rules, config/common-agents.md)` (common first since 2026-12-10): the same text the local seat reads from its home `AGENTS.md` |
| Job-title rules (only when set) and member instructions with `AGENTS.local.md` and the previous-session block | `renderBotInstructions(profile, shortTermMemory, jobTitle)` merged by runtime `project.composeInstructions` (the same `composeProjectInstructions` the local `AGENTS.md` uses) |
| (removed 2026-12-10) | `config/common-claude.md` is deleted; no Claude-only text is appended. Order and the Codex 64 KiB split: [job-titles.md](job-titles.md#composition-all-harnesses) |

It composes instructions without writing `previous-session.md`, `AGENTS.md` or `CLAUDE.md`. `launchContext` itself makes no docs transfer; the parent triggers the [pending-docs drain](#pending-docs-drain) after it succeeds without `forkCwd`. Errors are the existing members errors (`BOT_NOT_FOUND`, `MEMBERS_UNAVAILABLE`, `MEMBERS_PROJECT_INVALID`, ...); execution maps them to `effect: 'not_started'` and the message stays queued. A member without a binding returns `BOT_REMOTE_BINDING_MISSING` so a local member is never launched with remote instructions by mistake.

## Pending-docs drain

Copying `pendingDocsSources` is best-effort and never part of a launch or save: `profile.startup`, `profile.launchContext` (remote and local `gemini-web`) and `profile.update` answer without calling `terminals.docs.sync`. Reason (BugHub 3beb1932 r17): one cold terminal made the copy outlast the 60 s deadline of `profile.startup` and of the effect, so the seat did not start.

### Why the parent starts it

A members effect is valid only while the root request that issued it is live and holds its lease (`members-ipc.mjs`). A promise detached inside the child cannot call Terminals after its request has answered. The drain is therefore its own root request.

| Port | Contract |
| --- | --- |
| Trigger (`src/members-facade.mjs`) | After `prepareStartupContext`, `launchContext` without `forkCwd`, or `update` (unless `folderCheck.checked` is false) succeeds, send `profile.syncPendingDocs {botId}` without awaiting it, with a fresh lease and none of the caller's context. Its failure or deadline never changes the caller's result. |
| Root request `profile.syncPendingDocs {botId}` (`src/members/protocol.mjs`, `dispatcher.mjs`) | Result `{done: true}`. No projection change. An unknown Bot or no pending source returns at once with no effect. |
| Effect deadline (`src/members-ipc.mjs`, child half) | `terminals.docs.sync` only: 300 000 ms (the value of terminals `DOCS_MAX_MS`, per command). Other effects keep 60 000 ms. |

The root keeps the default deadline; its expiry only rejects the unused answer, and the request stays pending, so later effects and the lease stay valid until the child answers.

### State x event (per Bot, in the members child)

| State | Event | Next state and action |
| --- | --- | --- |
| idle | trigger, no pending source | idle |
| idle | trigger, pending source | running: under `#mutateProfile(id)` refresh and snapshot sources, target (`terminalId` or `container`) and rebind count; release the lock |
| running | trigger | running: join the same job; no second copy |
| running | `update` rebinds the Bot | running: save the binding and pending sources as today, without waiting; increment the in-memory rebind count |
| running | copies finished, rebind count unchanged | idle: under the lock refresh, then remove from the **latest** `pendingDocsSources` only the sources whose receipt matched with `reason: null` |
| running | copies finished, rebind count changed | running: remove nothing and start again from the latest profile (the finished copy may have gone to a former target, or from a source that was written again) |
| running | copy failed, refused or past 300 s | that source stays pending; continue with the next; no automatic retry |
| running | Bot removed | idle: write nothing |
| running | members quiesce or update | no further source or rerun is started; the copy in progress is drained like any root; new triggers are refused and sources stay pending |
| any | members restart or child exit | idle; `bot.json` still holds every unconfirmed source; the next trigger starts again |

The lock is held only for the snapshot and the removal, never during `terminals.docs.sync`. There is no retained refusal: every exit leaves `idle` or a finished removal.

### Limits

- A seat moved just now can start before its docs arrive. Terminals keeps a destination file the new seat created first; the source copy stays on the source.
- One `docsSync` runs several commands and can exceed 300 s in total. The effect then reports failure, the source stays pending, and a later copy adds only missing files.
- Release order: the release publishes both the Body (trigger) and the members module (drain and the 300 s effect deadline, which the child half of `members-ipc.mjs` sets); the Body goes with or before the members child. A new child under an older Body keeps sources pending and copies nothing; an older child under a new Body refuses the unknown request (ignored) and still copies inline.

## C6 member-scoped docs

Read scope: `list_member_docs` and `read_member_doc` take an optional `botId` (any existing Bot; unknown -> `BOT_NOT_FOUND` from `docs.*`, which runs `currentBot`) so design audits can read a peer's canonical `docs/`; omitted = `from`. Same containment (`docs/` + `AGENTS.local.md`). `write_member_doc` is always `from` only and refuses a `botId` argument with `MEMBER_DOC_ARGS_INVALID`.

| MCP tool (members) | Request -> runtime effect | Result |
| --- | --- | --- |
| `list_member_docs` {botId?} | `docs.list` -> `project.docs.list` | `{files: [{path, size, modifiedAt}]}`: `AGENTS.local.md` if present and every regular file under `docs/` |
| `read_member_doc` {botId?, path} | `docs.read` -> `project.docs.read` | `{path, content, modifiedAt}` |
| `read_member_doc` {botId?, paths[1..20]} (instead of path) | one `docs.read` per path | `{files: [{path, content, modifiedAt} \| {path, error}]}`; one bad path does not lose the others |
| `write_member_doc` {path, edits[1..50] {old,new}} (instead of content) | `docs.read`, exact-match replace, `docs.write` | same as full write; an `old` found 0 or 2+ times in the current text refuses the whole call (`MEMBER_DOC_EDIT_NOT_FOUND` / `MEMBER_DOC_EDIT_AMBIGUOUS`, nothing saved). Writes of one (Bot, path) run one at a time in the Body (main and clone seats share `docs/`), so a second edit applies to the first one's result. |
| `write_member_doc` {path, content} | `docs.write` -> `project.docs.write` | `{path, size, modifiedAt}` after an atomic same-directory rename |

The target is always the caller's own project: the botId is `from`, resolved by the MCP ingress (loopback today, Molly's LAN seat credential in C4), never a tool argument or header. `path` is `AGENTS.local.md` or `docs/<relative>`; absolute paths, `..`, empty segments, NUL, symlink components and non-regular targets are rejected (`MEMBERS_DOC_PATH_INVALID`). Listing uses the same boundary: a symlinked or foreign-owned `docs/` (or descended subdirectory) is `MEMBERS_DOC_PATH_INVALID`, and nested symlink entries are skipped, never followed. Content is UTF-8 up to 1 MiB (`MEMBERS_DOC_TOO_LARGE`). Writes create missing `docs/` subfolders. Saving `AGENTS.local.md` does not rewrite the local `AGENTS.md`; the next launch context or the existing regeneration (`update_self({})`) reads it.

Protections named: wrong target (another member's project, the user's repository or home) and data loss (atomic write, real errors returned). Both exit automatically: a valid path in the caller's own project succeeds on the next call. There is no lock or retained denial state.

## Verification scope

Focused members tests only: folder check order and results (`test/members-folder.test.mjs`, fake terminals effects), field validation/persistence/projection, pair rule, revision, launchContext composition order and no-write, the drain (startup / launchContext / update answer while `syncDocs` is still unresolved; one job per Bot; a rebind during a copy removes no source; local `gemini-web` drains), the facade trigger through the real parent/child channel, the 300 s effect deadline, docs path rejection and round-trip. Execution launch, terminals connection, ingress identity and native carrier are their owners' tests.
