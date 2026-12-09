# Remote seat member contracts (C1, C6)

[Members owner document](README.md). Request: Trony, 2026-11-09 (F-SEAT-HOST). Cross contracts: [terminals C1/C6](../terminals/README.md#cross-contracts-adopted-by-trony), [execution remote seat](../execution/remote-seat.md) (Kiro, PR #765). P1 scope: Owner's Mac + Claude Code, configured by API/MCP; Windows and Linux terminals add only the folder form and default (OS rule below).

Members owns the member binding fields, launch-time instruction text, and server-side member document tools. Execution decides when to launch and how to carry the text; terminals owns the target; Molly's ingress resolves the calling seat to `from`. Remote seats read and write their own docs on their terminal. The Members launch request only describes that location and does not write to the terminal.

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
  Launch -->|text, revision; terminal-local docs path and composed rules| Exec
  Exec -->|launch instructions, cwd = projectRoot| Seat[remote seat]
  Seat <-->|normal terminal filesystem reads and writes| RemoteDocs["projectRoot/.bellteam/bot-id/docs/"]
  Mcp[member-scoped MCP, from = resolved botId] -->|list/read/write_member_doc| Docs[members docs requests]
  Docs -->|project.docs.list/read/write| Runtime
  Runtime --> Project[(BellTeam project bots/id: docs/, AGENTS.local.md)]
```

## C1 member binding

| Field | Value and validation | Owner and use |
| --- | --- | --- |
| `terminalId` | `''` (local seat) or terminals registry key: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` | Saved by members; on a binding change the folder is checked through terminals before the save (S5 below); target is checked again by terminals at `connection.open` (missing binding is reported there, no silent substitute) |
| `projectRoot` | `''` or an absolute path in the bound terminal's native form, at most 4096 bytes, no NUL, no `.`/`..`/empty segments, no trailing separator except the root. POSIX (`macos`, `linux`, and any terminal whose `os` is unknown): starts with `/`. `windows`: drive-absolute `X:\...` with `\` separators (`X:\` is the root; `/` is refused). A stored profile is read if it has either form; a save checks the form against the terminal's `os` (OS rule below) | The remote process starts with `cwd = projectRoot`. Members never reads or writes it |
| pair rule | both empty or both set (`BOT_REMOTE_BINDING_INVALID`) | A member is either local or bound to one terminal folder |
| `bindingRevision` (derived, not stored) | first 16 hex of sha256 of `JSON.stringify([terminalId, projectRoot])` | Returned by launchContext as `revision`; execution relaunches fresh at the next idle boundary when it changes |

### Folder check on save (S5, terminals self-service step 4)

Request: Crust, design #854, terminals contract PR #858 (`terminals.folder({terminalId, path, create})`, flow S5 / RT21). The check runs inside the members child's own `profile.create` / `profile.update` request, so it is under the same accepted lease, after every input check of that request and before any write. A save refused for input or authority (lease, protocol, field validation, effort/fast mode, duplicate, pending deletion) never reaches the terminal, so `createFolder` cannot create a folder for a rejected save. HTTP `POST /api/bots`, `PATCH /api/bots/:id` (through execution's administration) and MCP `create_bot` / `update_bot` / `update_self` all reach these requests.

| Step | Rule |
| --- | --- |
| Flag | `createFolder` (boolean, optional) in `profile.create` input / `profile.update` / `profile.preview` changes (protocol). Never saved |
| Terminal read | `terminalId` set (valid form) and either `projectRoot` empty/omitted, a create, or an update that changes `terminalId` or `projectRoot` -> effect `terminals.read {terminalId}` -> `{user, os?}` or null. Null -> `TERMINAL_NOT_FOUND` 404. `os` is sent by the body only when it is not `macos`; absent -> `macos`. Rollout: a members child older than this rule has a closed `terminals.read` result and refuses `os` (`MEMBERS_RESULT_INVALID`), so macOS terminals keep working with it but a Windows/Linux save fails. The members module containing this rule must be LIVE before a body serves Windows/Linux terminals |
| OS rule | Windows terminals (Crust, 2026-11-10, terminals README "Windows and Linux terminals"): a `projectRoot` whose form (POSIX / `X:\`) does not match the terminal's `os` -> `BOT_PROJECT_ROOT_INVALID` 400. Read not offered (body older than S5) -> POSIX only, as before. Members keeps this form rule itself (no import from terminals) so each module releases alone; terminals checks its own full rule again at `terminals.folder` / launch |
| Default folder | Empty `projectRoot` after the read -> `<home>/BellTeam/<slug>`: `macos` `/Users/<user>`, `linux` `/home/<user>`, `windows` `C:\Users\<user>` joined with `\`. Slug = trimmed member name with `/`, `\`, `:` and NUL replaced by `-` (`member` if empty, `.` or `..`). Preview applies the same default; screens prefill by the same rule |
| When | After validation: create with a `terminalId`; update whose validated candidate has a `terminalId` that differs in terminal or folder from the current profile, or `createFolder: true`. Unrelated edits and local members make no terminal call |
| Check | Effect `terminals.folder {terminalId, path: projectRoot, create: createFolder}` -> parent `core.folder`. `INVALID_PATH` -> `BOT_PROJECT_ROOT_INVALID` 400 |
| Refuse | `FOLDER_MISSING` / `FOLDER_NOT_DIRECTORY` / `FOLDER_NOT_WRITABLE` / `FOLDER_NOT_PERMITTED` -> that code, status 409, `not_accepted`; `TERMINAL_NOT_FOUND` -> 404. Nothing is written. The screen offers 「このフォルダを作って保存」 = the same save with `createFolder: true` (the code is the contract; module IPC carries no message, the screen words it) |
| Save unchecked | Any other reason (availability: `UNREACHABLE`, `CONNECTION_REFUSED`, `TERMINAL_UNAVAILABLE`, ...) saves. The request result is `{bot, folderCheck}` and the facade returns the bot with `folderCheck: {checked: false, reason, observedAt, action?}`; a usable folder gives `{checked: true, reason: null, observedAt}`. Response-only, not stored; launch keeps `CWD_UNAVAILABLE` as the final guard |
| No terminals core | (body without terminals, or a core without `folder`) -> the effect answers null: no check, save as before |
| Body older than S5 | (a parent whose effect validator does not know `terminals.read` / `terminals.folder`, e.g. body c1c1e4a1, or has no handler) -> after the child's own params check, `MEMBERS_INPUT_INVALID` / `MEMBERS_EFFECT_UNSUPPORTED` from that effect means "not offered" (`members/dispatcher.mjs` `offered`): folder -> null (no check, save, no `folderCheck` in the result, which such a parent would reject); read -> no default, so an empty folder is refused by the pair rule `BOT_REMOTE_BINDING_INVALID` as before S5. Other effect failures still fail the save |

Guard: the refusals protect against a wrong folder (a seat that cannot start, or one started in an unintended path). Exit: a created or changed folder on the next save; `createFolder: true` creates it in the same save. No stored state. Limit: a later failure of the same save (a concurrent `BOT_UPDATE_CONFLICT`, a write error) can leave a created empty folder; the next save reuses it.

The fields are additive optional keys in `bellteam.bot.v8`, so a v8 reader that predates them still restores the file. Create/update/preview use the existing per-Bot serialized `#mutateProfile` path and the existing projection snapshot plus `watch` change notice (`topics: ['bots']`, the Bot ID). No new event channel. Local members (`terminalId: ''`) keep the existing launch path and file writes unchanged. The three binding rejections are input errors: `src/members/errors.mjs` maps them to status 400 / `not_accepted` (only code, outcome and status cross the module wire).

Limit: a pre-C1 members child writes `bot.json` without the two fields, so a rollback to such a version drops a saved binding on the next profile save. The Owner re-enters it after rollforward; no member data other than the binding is affected.

## Launch context (execution -> members)

`bots.launchContext(botId, {sessionName, shortTermMemory}, context)` in the facade -> request `profile.launchContext` -> `{launchContext: {text, revision}}`.

| Part of `text`, in order | Source |
| --- | --- |
| Remote access note | `# Remote seat` opens every fresh remote launch context, including fallback launches. References to the member's own `docs/` resolve to `<projectRoot>/.bellteam/<bot-id>/docs/`, read and written directly with terminal filesystem tools. The terminal migration excludes the seat's `.bellteam/<bot-id>/` directory through the repository's `.git/info/exclude`. Launch composition does not list or read either docs directory. The note explains that `AGENTS.local.md`, memory, and Lattice still use BellTeam. Execution owns Codex handoff budgeting. |
| Owner info, user rules, BellTeam common rules | `renderGlobalInstructions(owner, rules, config/common-agents.md)`: the same text the local seat reads from its home `AGENTS.md` |
| Member instructions with `AGENTS.local.md` and the previous-session block | `renderBotInstructions(profile, shortTermMemory)` merged by runtime `project.composeInstructions` (the same `composeProjectInstructions` the local `AGENTS.md` uses) |
| Claude-only instructions | `config/common-claude.md` for Claude members |

The note maps both “this project's docs/” and the seat's old server path `/srv/bellteam/bots/<bot-id>/docs/` to the same terminal-local directory. If an expected file is missing, such as after changing terminals or working folders, the seat checks `list_member_docs` and `read_member_doc` for a legacy copy before recreating it. Launch composition does not call those tools.

It is read-only: no `previous-session.md`, `AGENTS.md` or `CLAUDE.md` write for this call. Errors are the existing members errors (`BOT_NOT_FOUND`, `MEMBERS_UNAVAILABLE`, `MEMBERS_PROJECT_INVALID`, ...); execution maps them to `effect: 'not_started'` and the message stays queued. A member without a binding returns `BOT_REMOTE_BINDING_MISSING` so a local member is never launched with remote instructions by mistake.

## C6 member-scoped docs

The existing MCP tools address the caller's BellTeam server project. They continue to serve local seats and the server-backed `AGENTS.local.md`. Previously stored remote docs remain reachable through the server interface during migration. Remote seats use terminal filesystem tools for their current docs.

| MCP tool (members) | Request -> runtime effect | Result |
| --- | --- | --- |
| `list_member_docs` {} | `docs.list` -> `project.docs.list` | `{files: [{path, size, modifiedAt}]}`: `AGENTS.local.md` if present and every regular file under `docs/` |
| `read_member_doc` {path} | `docs.read` -> `project.docs.read` | `{path, content, modifiedAt}` |
| `write_member_doc` {path, content} | `docs.write` -> `project.docs.write` | `{path, size, modifiedAt}` after an atomic same-directory rename |

The target is always the caller's own project: the botId is `from`, resolved by the MCP ingress (loopback today, Molly's LAN seat credential in C4), never a tool argument or header. `path` is `AGENTS.local.md` or `docs/<relative>`; absolute paths, `..`, empty segments, NUL, symlink components and non-regular targets are rejected (`MEMBERS_DOC_PATH_INVALID`). Listing uses the same boundary: a symlinked or foreign-owned `docs/` (or descended subdirectory) is `MEMBERS_DOC_PATH_INVALID`, and nested symlink entries are skipped, never followed. Content is UTF-8 up to 1 MiB (`MEMBERS_DOC_TOO_LARGE`). Writes create missing `docs/` subfolders. Saving `AGENTS.local.md` does not rewrite the local `AGENTS.md`; the next launch context or the existing regeneration (`update_self({})`) reads it.

Protections named: wrong target (another member's project, the user's repository or home) and data loss (atomic write, real errors returned). Both exit automatically: a valid path in the caller's own project succeeds on the next call. There is no lock or retained denial state.

## Verification scope

Focused members tests only: folder check order and results (`test/members-folder.test.mjs`, fake terminals effects), field validation/persistence/projection, pair rule, revision, launchContext composition order and no-write, docs path rejection and round-trip. Execution launch, terminals connection, ingress identity and native carrier are their owners' tests.
