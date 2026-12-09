# Remote seat member contracts (C1, C6)

[Members owner document](README.md). Request: Trony, 2026-11-09 (F-SEAT-HOST). Cross contracts: [terminals C1/C6](../terminals/README.md#cross-contracts-adopted-by-trony), [execution remote seat](../execution/remote-seat.md) (Kiro, PR #765). P1 scope: Owner's Mac + Claude Code, configured by API/MCP; Windows and Linux terminals add only the folder form and default (OS rule below).

Members owns the member binding fields, the launch-time instruction text and the member-scoped canonical docs interface. Execution decides when to launch and how to carry the text; terminals owns the target; Molly's ingress resolves the calling seat to `from`. Members never writes into a member's `projectRoot` or the terminal's home.

## Function diagram

```mermaid
flowchart LR
  Admin[HTTP PATCH/POST / MCP create_bot, update_bot] -->|terminalId, projectRoot, createFolder?| Registry[members registry: validate, S5 folder check, save bot.json]
  Registry -->|effects terminals.read terminalId; terminals.folder terminalId, path, create| Terminals[parent: terminals core]
  Registry --> State[(state/bots/id/bot.json v8, additive fields)]
  Registry -->|projection snapshot, watch bots topic| Views[list / get_bot / get_self / execution]
  Exec[execution wakeNow, member.terminalId set] -->|profile.launchContext botId, sessionName, shortTermMemory| Launch[members launchContext]
  Launch -->|owner, user rules, common template| Global[renderGlobalInstructions]
  Launch -->|profile + shortTermMemory| Body[renderBotInstructions]
  Launch -->|project.composeInstructions, read-only| Runtime[runtime members-project: merge AGENTS.local.md]
  Launch -->|project.docs.list, read-only| Runtime
  Runtime -->|document paths| Budget[Include inline paths only if full launch text fits 65,536 UTF-8 bytes]
  Launch -->|access note and composed rules and handoff| Budget
  Budget -->|text, revision; access note always names list_member_docs| Exec
  Seat[remote seat via LAN MCP, from = resolved botId] -->|list/read/write_member_doc| Docs[members docs requests]
  Docs -->|project.docs.list/read/write| Runtime
  Runtime --> Project[(BellTeam project bots/id: docs/, AGENTS.local.md)]
```

## C1 member binding (updated per Owner ruling 2026-12-09 19:14 JST: terminal `workspaceRoot` + derived `bots/<botId>`)

**2026-12-09 19:14 JST Owner ruling:** The BellTeam remote folder (`workspaceRoot`, defaulting to macOS `/Users/<user>/BellTeam`, Linux `/home/<user>/BellTeam`, Windows `C:\Users\<user>\BellTeam`) belongs to the **terminal** registration ([terminals `workspaceRoot`](../terminals/README.md#terminal-workspace-root-and-container-mirrored-bot-layout-owner-ruling-2026-12-09-1914-jst)), not per-member input. A member selects only `terminalId` (`''` = container seat, `<terminalId>` = remote seat), and BellTeam derives `projectRoot = <terminal.workspaceRoot>/bots/<botId>` mirroring `/srv/bellteam/bots/<botId>/`.

| Field | Value and validation | Owner and use |
| --- | --- | --- |
| `terminalId` | `''` (local container seat) or terminals registry key: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` | Saved by members; selecting a terminal binds the Bot to `<terminal.workspaceRoot>/bots/<botId>` on that terminal (`TERMINAL_NOT_FOUND` 404 when unknown; no silent substitute) |
| `projectRoot` (derived projection, legacy input absorbed) | `''` when `terminalId === ''`; otherwise derived in the bound terminal's native path form as `<terminal.workspaceRoot>/bots/<botId>` | Projected on member DTOs (`GET /api/bots*`, `get_bot`, `list_bots`) so released clients, `seatTarget`, `bot-image-path`, conversation path links, and `runOnTerminalStdin` work unchanged. Any legacy `projectRoot` or `createFolder` sent by already-released clients on `POST /api/bots`, `PATCH /api/bots/:id`, `create_bot`, or `update_bot` is ignored/normalized to the derived path instead of failing; updated member editors omit per-Bot folder fields |
| `bindingRevision` (derived, not stored) | first 16 hex of sha256 of `JSON.stringify([terminalId, projectRoot])` (where `projectRoot` reflects the terminal's current `workspaceRoot`) | Returned by `launchContext` as `revision`; execution relaunches fresh at the next idle boundary when `terminalId` or the terminal's `workspaceRoot` changes |

### Bot directory provisioning & migration (replacing per-member S5 `FOLDER_MISSING` loop)

- **Idempotent container-mirrored initialization:** Before or at remote seat launch (and best-effort on terminal assignment when reachable), BellTeam ensures `<workspaceRoot>` is not inside a Git working tree (`FOLDER_INSIDE_GIT_REPO` refusal) and idempotently provisions `<workspaceRoot>/bots/<botId>/` with `docs/`, `work/`, `environment/`, `assets/`, `assets/character-sheet/`, plus a standalone `git init -q` boundary matching container `project.initialize`.
- **Non-destructive `docs/` seeding and migration:** Assigning a container seat to a terminal (or migrating existing remote seats from direct repo `projectRoot` bindings to `<workspaceRoot>/bots/<botId>/`) non-destructively copies existing `/srv/bellteam/bots/<botId>/docs/` files into `<workspaceRoot>/bots/<botId>/docs/` without overwriting existing terminal files (verified by file count and SHA-256 before production cutover, while preserving existing development clones by moving or referencing them under `work/`). Moving a seat between terminals or back to container syncs `docs/` when the source terminal is reachable and retains the source copy when offline.

The fields are additive optional keys in `bellteam.bot.v8`, so a v8 reader that predates them still restores the file. Create/update/preview use the existing per-Bot serialized `#mutateProfile` path and the existing projection snapshot plus `watch` change notice (`topics: ['bots']`, the Bot ID). No new event channel. Local members (`terminalId: ''`) keep the existing launch path and file writes unchanged. The three binding rejections are input errors: `src/members/errors.mjs` maps them to status 400 / `not_accepted` (only code, outcome and status cross the module wire).

Limit: a pre-C1 members child writes `bot.json` without the two fields, so a rollback to such a version drops a saved binding on the next profile save. The Owner re-enters it after rollforward; no member data other than the binding is affected.

## Launch context (execution -> members)

`bots.launchContext(botId, {sessionName, shortTermMemory}, context)` in the facade -> request `profile.launchContext` -> `{launchContext: {text, revision}}`.

| Part of `text`, in order | Source |
| --- | --- |
| Remote access note | `# Remote seat` opens every fresh remote launch context, including fallback launches. The process starts with `cwd = <workspaceRoot>/bots/<botId>`, which has the same layout as a container project (`./docs/`, `./work/`, `./environment/`, `./assets/character-sheet/`, and seat-local skills). The seat reads and writes `./docs/` directly on the terminal filesystem (`launchContext` does not call `project.docs.list` or inject server file listings into the 64 KiB prompt budget); if an expected file is absent after a seat move, it checks `list_member_docs` / `read_member_doc` before recreating from scratch. `AGENTS.local.md` (composed at launch, updated via `write_member_doc`), memory/RAG, Lattice charts (`bellteam` MCP `lattice`), and `command` schedules remain on `main-server`. Execution owns Codex handoff budgeting. |
| Owner info, user rules, BellTeam common rules | `renderGlobalInstructions(owner, rules, config/common-agents.md)`: the same text the local seat reads from its home `AGENTS.md` |
| Member instructions with `AGENTS.local.md` and the previous-session block | `renderBotInstructions(profile, shortTermMemory)` merged by runtime `project.composeInstructions` (the same `composeProjectInstructions` the local `AGENTS.md` uses) |
| Claude-only instructions | `config/common-claude.md` for Claude members |

It is read-only: no `previous-session.md`, `AGENTS.md` or `CLAUDE.md` write for this call. Errors are the existing members errors (`BOT_NOT_FOUND`, `MEMBERS_UNAVAILABLE`, `MEMBERS_PROJECT_INVALID`, ...); execution maps them to `effect: 'not_started'` and the message stays queued. A member without a binding returns `BOT_REMOTE_BINDING_MISSING` so a local member is never launched with remote instructions by mistake.

## C6 member-scoped docs

| MCP tool (members) | Request -> runtime effect | Result |
| --- | --- | --- |
| `list_member_docs` {} | `docs.list` -> `project.docs.list` | `{files: [{path, size, modifiedAt}]}`: `AGENTS.local.md` if present and every regular file under `docs/` |
| `read_member_doc` {path} | `docs.read` -> `project.docs.read` | `{path, content, modifiedAt}` |
| `write_member_doc` {path, content} | `docs.write` -> `project.docs.write` | `{path, size, modifiedAt}` after an atomic same-directory rename |

The target is always the caller's own project: the botId is `from`, resolved by the MCP ingress (loopback today, Molly's LAN seat credential in C4), never a tool argument or header. `path` is `AGENTS.local.md` or `docs/<relative>`; absolute paths, `..`, empty segments, NUL, symlink components and non-regular targets are rejected (`MEMBERS_DOC_PATH_INVALID`). Listing uses the same boundary: a symlinked or foreign-owned `docs/` (or descended subdirectory) is `MEMBERS_DOC_PATH_INVALID`, and nested symlink entries are skipped, never followed. Content is UTF-8 up to 1 MiB (`MEMBERS_DOC_TOO_LARGE`). Writes create missing `docs/` subfolders. Saving `AGENTS.local.md` does not rewrite the local `AGENTS.md`; the next launch context or the existing regeneration (`update_self({})`) reads it.

Protections named: wrong target (another member's project, the user's repository or home) and data loss (atomic write, real errors returned). Both exit automatically: a valid path in the caller's own project succeeds on the next call. There is no lock or retained denial state.

## Verification scope

Focused members tests only: folder check order and results (`test/members-folder.test.mjs`, fake terminals effects), field validation/persistence/projection, pair rule, revision, launchContext composition order and no-write, docs path rejection and round-trip. Execution launch, terminals connection, ingress identity and native carrier are their owners' tests.
