# Job titles (役職) and the 4-layer instructions

[Members owner document](README.md). Owner: Belota. Requirement: Owner 2026-12-10 (accepted v1 09:08 JST via his local proxy). Coordinator ruling and live counts: `/srv/bellteam/bots/bot-7b140b27/docs/job-title-4layer-design-20261210.md` (stays until this page is adopted). Plan: Lattice `bellteam/job-title-4layer-20261210`; this page is task d01 and is the contract every implementation row builds against (i02 server, i03 runtime, i04 remote, i05 conversation, c07/c08/c09 clients).

Status: members server side implemented by i02 (`src/members/job-titles.mjs`, presets in `src/members/job-title-presets.mjs`, parent port `src/members/job-titles-port.mjs`); see "Implementation notes (i02)" for the seams other owners still wire. Wire shapes marked *(client-agreed pending)* are Members' proposal; Rapi, Anis and Neon confirm or amend them before their rows start.

## Fixed requirements (Owner; this page never changes them)

1. Instructions are composed fully static in 4 layers: common rules → user rules (owner info + user-rules) → job-title rules (only when set) → bot rules (bot info + `AGENTS.local.md`). Dynamic text (short-term memory) only at the very end. No artificial length limit on job-title rules.
2. A master of job titles (役職), at most 10, each with a rules text. A bot has 0 or 1 title. The title is structured data exposed in list_bots/get_bot/get_self and the call directory. The old free-text field `position` ("役職") is renamed **担当 (assignment)**, losslessly.
3. Bots can only **request** changes to the master or to a bot's title. Only a human approving on a client screen (Apple, Windows, Linux, Android; no Web) applies them. No bot path (MCP update_self/update_bot/create_bot, internal port, owner MCP) can write them; tests prove refusal.
4. Presets "統括" and "一般" exist in new and existing environments (texts supplied by the Owner, installed by i02, not copied into this page). A new bot defaults to "一般"; "なし" is allowed.

## Function diagram

```mermaid
flowchart LR
  BotMcp["bot MCP (profiles-mcp)<br/>list_job_titles / request_job_title_change"] --> Titles
  Client["4 clients, authenticated Owner HTTP session"] --> OwnerHttp["members/owner-http<br/>job-title routes"]
  OwnerHttp --> Titles["members job-titles (new)<br/>master, requests, history, migration"]
  Titles --> Master[("owner/job-titles.json<br/>job-titles-history.jsonl<br/>job-title-requests/")]
  Titles -->|"assign / delete: per-bot profile write"| Registry["BotRegistry<br/>bot.v9 jobTitleId, assignment"]
  Titles -->|"result message"| Messages["conversation.messages<br/>requester → user record, requester notice"]
  Registry --> Render["renderBotInstructions(profile, jobTitle, memory)"]
  Titles --> Render
  Render --> Project["project.composeInstructions → bots/id/AGENTS.md<br/>(runtime project-files)"]
  Render --> Launch["profile.launchContext (remote seats)"]
  Global["renderGlobalInstructions<br/>common → owner → user rules"] --> Homes["global.writeInstructions → 5 CLI homes"]
  Global --> Launch
  Registry --> Dir["list_bots/get_bot/get_self, HTTP DTO,<br/>call directory, room routing, memberIdentity"]
```

No approval route exists on the internal port or in the owner MCP. The only writers of the master are (a) approval of a request and (b) the human direct-edit routes, both reachable only through the authenticated Owner HTTP session; the only writer of `jobTitleId` in a profile is the same two paths plus the one-time migration and the new-bot default.

## Data

| Data | Shape and owner |
| --- | --- |
| Master | `owner/job-titles.json` (BellTeam root, next to `owner/user-rules.md`): `{schema:'bellteam.job-titles.v1', version:n, titles:[{id,name,rules,updatedAt}]}`, at most 10 titles; `id` is stable (`^[a-z0-9][a-z0-9-]{0,31}$`, preset ids `coordinator` and `general`), `name` 1–40 chars and unique, `rules` any UTF-8 text (only the existing HTTP body cap applies). `version` increases by 1 per applied change. Atomic temp-file rename, owner-only mode, same writer rules as `user-rules.md`. Owned by members. |
| History | `owner/job-titles-history.jsonl`, one line per applied change: `{at, actor:{kind:'owner'}|{kind:'migration'}, requestId?, requester?, before, after}`. Appended before the master is replaced (same order as user rules). |
| Requests | `owner/job-title-requests/<requestId>.json`: `{schema:'bellteam.job-title-request.v1', id, requester:botId, reason, baseVersion, changes, state, createdAt, decidedAt?, result?}`. |
| Profile | `bellteam.bot.v9`: key `position` becomes `assignment` (same 100-char limit and trim); new `jobTitleId` (`''` = none, else a master id). `normalizeProfile` reads a legacy `position` as `assignment` when `assignment` is absent. The key `title` stays unused (removed in v8). A `jobTitleId` that no longer exists in the master is read as none and cleared by the reconcile step below. |
| State compatibility | `MEMBERS_STATE_COMPATIBILITY` gains `botProfileSchema:'bellteam.bot.v9'` and `jobTitlesSchema`. A v8 reader refuses a v9 file (`BOT_PROFILE_INVALID`), so conversion is forward-only: before the first v9 write of a bot, members copies `bot.json` once to `bot.json.v8` in the same directory (named protection: data loss on rollback). x14 deletes these copies after the release is verified (expiry). |

## Public contract

### MCP (AI-facing, profiles-mcp)

| Tool | Contract |
| --- | --- |
| list_bots / get_bot / get_self / get_avatar results | `list_bots` is lean by default (id, name, assignment, jobTitle, cli, fastMode, role; terminalId/projectRoot on a remote seat); `query` filters, `detail:"full"` adds profileText/personality/speechStyle. `assignment` (string) and `jobTitle: {id, name} | null`. The key `position` is gone from MCP results. Rules text is **not** in these results. |
| update_self / update_bot / create_bot input | `assignment` only. `position` is refused with a message naming `assignment`. `jobTitleId` / `jobTitle` are refused (`TOOL_ARGUMENT_INVALID`-style rejection by the shared schema check, or `BOT_JOB_TITLE_REQUEST_ONLY` where the schema allows the key through). The free-text assignment stays directly writable as `position` was. |
| list_job_titles {} | `{version, titles:[{id,name,rules,updatedAt}], pending:[{id,requester,state,reason}]}`. Read-only. |
| request_job_title_change {reason, baseVersion, changes} | `changes` is a non-empty list of `{op:'create', name, rules}`, `{op:'update', id, name?, rules?}`, `{op:'delete', id}`, `{op:'assign', botIds:[...], jobTitleId: id|null}` (many changes and many bots in one request). Validation at filing: ids/names unique, at most 10 titles after applying all changes in order, unknown ids and bots rejected, `baseVersion` a number. Result `{requestId, state:'pending', version}`; nothing is applied. Filing records a message from the requester to the user (same mechanism as `update_user_rules`: who, JST time, reason, server-computed diff lines). Failure of that message does not cancel the request (`ownerNotice.delivered=false`). |

### HTTP (authenticated Owner session only) *(client-agreed pending)*

| Route | Contract |
| --- | --- |
| GET /api/job-titles | `{version, titles:[...with rules]}` |
| GET /api/job-title-requests[?state=pending] | `{requests:[{id, requester:{id,name}, reason, baseVersion, state, changes, diff, affectedBots:[{id,name,from,to}], createdAt, decidedAt?}]}`. The server computes `diff` (the existing `userRulesDiff` line format per changed title) and `affectedBots`; clients never diff. |
| POST /api/job-title-requests/:id/approve, /reject | Approve applies every change atomically (below). `baseVersion` ≠ current → 409 `JOB_TITLES_STALE`, request becomes `stale`, requester told. A request already decided → 409 `JOB_TITLE_REQUEST_DECIDED`. |
| POST /api/job-title-requests/decision {ids, decision:'approve'|'reject'} | Bulk form; returns one result per id, each applied or refused independently, in the order given. |
| POST /api/job-titles {name,rules,baseVersion}, PUT /api/job-titles/:id {name?,rules?,baseVersion}, DELETE /api/job-titles/:id?baseVersion=n | Human direct edit; `baseVersion` mismatch → 409 `JOB_TITLES_CHANGED` (overwriting existing state is the named protection). History actor `owner`. |
| PUT /api/bots/:id/job-title {jobTitleId: id|''} | Human direct assignment; same history and regeneration. |
| Bot DTO (GET /api/bots, GET/PATCH /api/bots/:id, list items) | Adds `jobTitleId` and `jobTitle:{id,name}|null`; keeps `position` **and** adds `assignment` with the same value (**position alias boundary**). Requests (POST create / PATCH) accept either; `assignment` wins when both are present. `jobTitleId` in POST/PATCH is refused (`BOT_UPDATE_FIELD_INVALID`); a created bot takes the default preset. The alias is dropped in a later release once the new client minimums are out. |
| Shown preset names | A preset the Owner has not renamed (stored `id`/`name` = `coordinator`/`統括` or `general`/`一般`) is shown in the caller's `Accept-Language` (the 43 locales, table in `src/members/job-title-presets.mjs`; English `Coordinator` / `Member`) in every HTTP response that carries the title name: `jobTitle.name` of all four Bot DTO exits (GET /api/bots, POST /api/bots, GET and PATCH /api/bots/:id; the list's `Vary` includes `accept-language`), `titles` of every `jobTitles.read` / `jobTitles.edit` answer (including PUT /api/bots/:id/job-title), and `diff[].name` and `affectedBots` of the request views. The stored master, `version`, `diff[].lines`, `changes`, MCP results and Bot instructions keep the stored name; a renamed title is shown as written. On PUT /api/job-titles/:id, a `name` equal to the shown default for that caller keeps the stored name **only while the stored preset is untouched**. No DTO field, error code or stored data changes. These handlers run in the Body, so activation needs a Body (server) update, not only the members part. Clients identify the default preset by `id === 'general'`, never by the shown name. |

Deleting an assigned title: the approval card lists the affected bots; on approval they become none (`jobTitleId:''`). Approval order inside one request is the list order of `changes`; `delete` then `assign` to the deleted id fails validation at filing.

Change notice: a master or request change emits the existing members `watch` change notice with a new topic `job-titles` *(client-agreed pending: if a client library rejects unknown topics, clients poll GET /api/job-title-requests instead; no other channel is added)*. Profile changes keep the existing `bots` topic. Old Windows builds treat an unknown topic as "everything changed" and do a full refresh (safe, costly); Windows adds `job-titles` to its allowlist in its own row. Neon and Rapi use the poll fallback until their watch decoders are confirmed. Error codes every client maps to a user message: `JOB_TITLES_STALE` (409), `JOB_TITLE_REQUEST_DECIDED` (409), `JOB_TITLES_CHANGED` (409), `BOT_UPDATE_FIELD_INVALID` (400, e.g. `jobTitleId` in POST/PATCH of a bot). Clients send `assignment` (not `position`) on writes. Neon confirmed the poll fallback; the position alias is dropped only after the new client minimum versions are announced and shipped (Linux/Android release first).

### Request state diagram

```mermaid
stateDiagram-v2
  [*] --> pending: request_job_title_change (validated, requester message recorded)
  pending --> approved: human approve, baseVersion = version, all changes applied
  pending --> rejected: human reject
  pending --> stale: approve attempted with baseVersion ≠ version (409)
  approved --> [*]: one result message to requester
  rejected --> [*]: one result message to requester
  stale --> [*]: one result message; requester re-reads list_job_titles and files again
```

Self-exit: nothing waits on a pending request; a requester that is told `stale` or `rejected` files a new request with the current `version`. Pending requests do not expire and do not block other requests or direct edits; deleting a requester bot leaves its requests readable and decidable (the result message is dropped as `BOT_NOT_FOUND`).

### Apply order (approve and direct edit share it)

```mermaid
flowchart TD
  A["check baseVersion = version, validate changes on a copy<br/>(≤10 titles, unique names, known ids/bots)"] -->|fail| X["409/400, nothing written"]
  A --> H["append history line"]
  H --> M["replace job-titles.json (version+1)"]
  M --> R["request state := approved (or direct edit done)"]
  R --> P["per affected bot (8 at a time): write profile jobTitleId, regenerate AGENTS.md (existing per-bot serialization)"]
  P -->|"bot write or regeneration fails"| F["reported in result.failures; master stays applied;<br/>reader treats unknown/stale id as none; reconcile retries"]
  P -->|"not all done within 30 s (one budget per request)"| C["answer now: unfinished bots listed in result.failures as JOB_TITLE_APPLY_CONTINUING;<br/>the writes keep running in members; a late failure goes to diagnostic MEMBERS_JOB_TITLE_APPLY_FAILED"]
  P --> N["one result message to requester"]
```

The master and the request are one atomic decision (history, master rename, request state in that order; a crash between them is repaired by replay at the next start because `approved` is derived from the history line's `requestId`). Per-bot writes are not part of that atomicity: a failure never rolls the master back and never reports success for the failed bot. The caller's wait is bounded: the per-bot stage is serial work over every holder of a title (a coordinator/general edit touches nearly every Bot, each with profile read/write, an effect read of previous-session, an effect write of AGENTS.md), so it can outlast the 60 s members IPC deadline (2026-12-10 20:14 JST, v18: 503 MEMBERS_IPC_TIMEOUT although applied). The decision is answered by the 30 s budget at the latest. A bot whose title changed, or whose title text changed, gets its `AGENTS.md` regenerated; running CLIs read it at their next instruction load, the same contract as profile and user-rules edits.

### Shown preset name

```mermaid
stateDiagram-v2
  [*] --> untouched: preset installed
  untouched --> untouched: read, shown in the caller's language
  untouched --> untouched: save sends the shown default back, stored name kept
  untouched --> renamed: save or approved request with another name
  renamed --> renamed: read, shown as written
  renamed --> untouched: name set to the stored preset name again
  untouched --> [*]: deleted
  renamed --> [*]: deleted
```

### Shown preset name data flow

```mermaid
flowchart LR
  Store[(job-titles.json: stored name)] --> Read["members HTTP handlers in the Body<br/>profiles-http, owner-http"]
  Lang[Accept-Language] --> Read
  Read -->|shown name| App[apps]
  App -->|PUT name| Write["owner-http: shown default → stored name, untouched preset only"]
  Write --> Edit[JobTitles.edit] --> Store
```

Nothing else reads the shown name, and no state is added: a restart shows the same result.

## Composition (all harnesses)

Final order: `[common] → [owner info → user rules] → [job-title rules] → [bot info → AGENTS.local.md] → [remote-seat note] → [short-term memory, last]`.

```mermaid
flowchart LR
  subgraph Home["Global (home AGENTS.md of each CLI)"]
    C["1 common-agents.md"] --> O["2 owner info → user rules"]
  end
  subgraph Proj["Project bots/id/AGENTS.md"]
    J["3 job-title rules (only if set)"] --> B["4 bot info + 担当 → AGENTS.local.md"] --> Mem["short-term memory (last)"]
  end
  Home --> Proj
```

- `renderGlobalInstructions(owner, rules, common)` changes to **common → owner info → user rules**, so a user-rules edit no longer invalidates the ~22 KB common prefix. Same function writes all five CLI homes and the remote `launchContext`.
- `renderBotInstructions(profile, shortTermMemory, jobTitle)` renders, when `jobTitle` is set, a first block `# 役職（<name>）` carrying the rules text verbatim, before `# 自分のBot情報`. The free-text section heading `## 役職` becomes `## 担当` (value `assignment`). `composeProjectInstructions` is unchanged: `AGENTS.local.md` still goes before the memory marker, so it stays in layer 4 and memory stays last. One renderer (r12s): `BotRegistry.writeInstructions` / `prepareStartupContext` (the body registry and the members child registry alike) and `launchContext` render; each resolves the title from the members `JobTitles` reader (nothing outside members reads `owner/job-titles.json`) and hands runtime only `{botId, body}` (plus `previousSession`, `split?`) through `members/project-port.mjs` → runtime `project.writeInstructions` / `project.prepareStartupContext`. `ProjectFiles` (runtime) renders nothing and imports nothing from `members/`; it composes the local source and writes the body it is given.
- **Precedence lines**: each layer carries one fixed line stating the order *user rules > common rules > job-title rules > bot rules; a lower layer never overrides a higher one*. Wording is the rules owner's (Behemoth); members places the line as the first line of the layer: in the user-rules block, the job-title block and the bot-info block (the common template keeps its own `PRECEDENCE`/header lines under Behemoth's text).
- `config/common-claude.md` is retired (Owner ruling 2026-12-10): i02 removes the last members reader (the remote `launchContext` Claude append) and runtime #3895 made `CLAUDE.md` the constant `@AGENTS.md`; the file itself is deleted by runtime's #3908 together with the packaging lines (package-server, module_artifact_package, publish workflow, server-distribution test) so main never packages a missing file. Its former reader (`claudeInstructions()` in `members-project-files.mjs`): global `~/.claude/CLAUDE.md` and each project `CLAUDE.md` become exactly `@AGENTS.md`; `launchContext` stops appending Claude-only text. Removed from module.json source and from the members artifact file list.
- Cursor: the sessionStart hook passes only the static `~/.cursor/AGENTS.md`; the project `AGENTS.md` is read natively, so the job-title layer reaches Cursor through the project file (runtime owns the hook, no change).
- **Antigravity project split**: the global body already splits at 24,000 B (`AGENTS.md` + `config/rules/bellteam-global-N.md`). The project instructions (layers 3–4 + memory) use the same `splitAntigravityInstructions`: part 1 stays in the project `AGENTS.md`, later parts are `always_on` workspace rules `<project>/.agents/rules/bellteam-project-N.md` (N from 2; folder per antigravity.google/docs/rules.md, only immediate `.md` children are read; runtime verifies on a real seat); the memory sits in the last part; surplus `bellteam-project-N.md` (N≥2) are removed on shrink and on a harness change. Each file is at most 24,000 B **including** its header; members sends the whole raw body; **runtime cuts once**, after it composes `AGENTS.local.md`, with the global writer's function (24,000 B including the frontmatter it adds). Request shape (runtime-confirmed, Molly 2026-12-10): `project.writeInstructions` and `project.prepareStartupContext` accept the optional marker `split:'antigravity'` and **no** `parts` (parts cut by members would not match the final body). Members sends the marker only when `profile.harness === 'antigravity'`; without it nothing changes. Part 1 goes to the project `AGENTS.md` and parts i≥1 to `bellteam-project-(i+1).md`. File writes belong to runtime (see lines below). This must be proven on a real Antigravity seat launch, not only unit tests (Owner guard).
- **Remote seats**: `append_system_prompt` carries the same order after the remote note: global text, then the project text. Codex remote limit 64 KiB (argv, `CODEX_CONTEXT_REFUSAL`): execution extends `contextAfterRefusal` to write the static layers (1–4) into the terminal project `AGENTS.md` and send only the note plus memory in append. Members supplies the static and dynamic parts separately in `launchContext` (see lines below).
- Re-render: on approval, regenerate the project `AGENTS.md` of every bot holding the changed title (or the reassigned bot). The global files are unaffected by job-title edits.

## One-time migration

```mermaid
flowchart TD
  S["first lease-bearing owner.read of the new members generation<br/>(same slot as the generation global refresh)"] --> Q{"job-titles.json exists?"}
  Q -->|no| Preset["write presets 統括 + 一般 (Owner-supplied texts), history actor migration"]
  Q -->|yes| Keep["keep (Owner edits never overwritten)"]
  Preset --> Each
  Keep --> Each["for each bot.json still v8 (no jobTitleId key)"]
  Each --> Bk["copy bot.json → bot.json.v8 once"]
  Bk --> Map{"legacy position"}
  Map -->|"contains 統括"| T["jobTitleId = coordinator"]
  Map -->|"position and role both empty"| Z["jobTitleId = ''"]
  Map -->|otherwise| G["jobTitleId = general"]
  T --> W["write v9: assignment = position (unchanged), no position key"]
  Z --> W
  G --> W
  W --> Re["regenerate AGENTS.md (CLAUDE.md = @AGENTS.md), global refresh"]
```

Counts on 2026-12-10: 45 統括 (including Ingrid's 統括向け指導教官, Owner-accepted), 111 一般 (including the 10 audit seats, Owner-accepted), 4 なし. The Body's own registry (`bootstrap.mjs`) is built with `migrateV8: false`, so a bot.v8 file is migrated only by the members release that declares bot.v9; otherwise the new Body would rewrite the files at boot and the still-installed v8 members child would refuse them (Rabbit .3, 023055Z). The step is idempotent per bot (a v9 file is skipped), failure of one bot is reported by diagnostic `MEMBERS_JOB_TITLE_MIGRATION_FAILED` once per generation and retried at the next `owner.read`; it never stops members. Common rules that conditioned on the free-text 役職 (`roles.coordinator` and the like) switch to "job title is 統括" in the same release (Behemoth's wording), so no coordinator loses its rules at the swap.

## Cross-module lines (each owner confirms by reply; members changes no file outside its scope)

| With | Line |
| --- | --- |
| runtime (Molly) | (1) `project.writeInstructions {botId, body, split?:'antigravity'}` as in the composition section: runtime writes `.agents/rules/bellteam-project-N.md` (0600, same O_NOFOLLOW/owner/nlink checks, surplus N≥2 removal on shrink and harness change) and adds the `always_on` header; `global.writeInstructions` keeps the string form. Release order (runtime): body first (new writer arg, constant CLAUDE.md), then the members row, because an old body still reads the deleted file. Code on main that must change in the same package: members takes `members-project-files.mjs:35`, `members/dispatcher.mjs:116-117`, `project-files.mjs:34` is runtime's, plus bot-registry, members-project-files and project-local-instructions tests; runtime takes package-server, module_artifact_package, the publish workflow, the server-distribution test. (2) The writer's CLAUDE.md content becomes the constant `@AGENTS.md` (reader of `config/common-claude.md` removed). (3) `cursor-instructions.mjs` and `integrations/cursor/instructions-hook.mjs` stay on static `~/.cursor/AGENTS.md`. (4) cli-registration.md and distribution members-artifact.md drop `common-claude.md` (owners edit their pages). |
| execution (Kiro) | `profile.launchContext` returns `{text, revision, staticText?, dynamicText?}`: `staticText` = global + job-title + bot layers without memory, `dynamicText` = remote note + memory; `text` stays the concatenation in the final order for old receivers. Codex over 64 KiB (argv limit, `CODEX_CONTEXT_REFUSAL`): execution writes no terminal file. It asks members through `profile.launchContext {…, writeStatic:true}` (set when the refusal is seen, or up front when `staticText` alone exceeds 64 KiB); members then writes `staticText` to `<workspaceRoot>/bots/<botId>/AGENTS.md` (Clust's port, PR #3899, writes only the bot's own project file, bodies up to 4 MiB, receipt `{terminalId, botId, observedAt, reason, action?, bytes?}` with `reason: null` = written; a fork whose actual cwd differs from the current workspace path is not covered and keeps today's fallback) through the **new terminals port `terminals.project.writeInstructions {terminalId, botId, body}`** (parent effect under the Members lease, same pattern and checks as `terminals.docs.sync`: workspace layout, Git-repo guard, node on the terminal, atomic replace; owner Clust, request filed as a terminals row before i04) and returns `{text: dynamicText, staticWritten:true, revision}`. A write failure fails `launchContext` (existing `TERMINALS_UNAVAILABLE` / `MEMBERS_UNAVAILABLE`), which execution maps to a normal not-started launch with the existing notice: the job-title layer is never silently dropped and no partial context is launched. Execution extends the refusal handling so it also runs when no handoff memory exists (today only `codexWithHandoff`), because unlimited job-title rules can exceed 64 KiB alone. Until the port exists the fallback stays as today. No new error code. Kilo confirmed this row 2026-12-10 and starts i04 after i02 is on main. |
| conversation (N102) | Directory (`call_directory`, `call-bridge-server.mjs`): `title` field becomes the job-title name (`jobTitle.name`) and a separate `assignment`; `room-routing.mjs` member lines show `役職: <jobTitle.name>` and `担当: <assignment>`; `memberIdentity()` (`src/member-identity.mjs`, now members-owned) returns `{id,name,assignment,jobTitle,role}` and `memberLabel` uses the assignment, keeping a `position` key equal to `assignment` for old callers until the alias is dropped; the fixed `user` and `scheduler` identities return `assignment:''`, `jobTitle:''` and `position:''` (keys present, not omitted); room coordinator flag is unchanged (it follows the room default, not the title). `messenger.mjs` (L15, L259, L462) and `durable-message-receipts.mjs` (L132) hand-build call-peer identities whose `position` is the call source system ("grokbot"/"bellteam"), not a member position: they are not job-title consumers, stay as they are until the alias is dropped and then move to `assignment` (conversation scope). The room-routing `members[]` DTO emits `assignment` and `jobTitle` and keeps `position` until the alias drop. N102 confirmed this row 2026-12-10 and implements it after d01 merges. Result messages to requesters use the existing `conversation.messages` port. |
| clients (Rapi, Anis, Neon) | The HTTP routes, DTO fields and the `job-titles` change topic above; approval screens show server `diff` and `affectedBots`; bulk decision route; the 役職 label in bot detail becomes 担当 (`assignment`) and a new 役職 picker writes `PUT /api/bots/:id/job-title`. Old clients keep reading `position`. |
| rules wording (Behemoth) | The precedence line and the switch of conditions from the free-text 役職 to the job title in `config/common-agents.md`; members keeps RULE IDs and conditions' meaning and only places text. |

## Implementation notes (i02)

Contract points the implementation fixed or could not yet reach (members changes no file outside its scope):

- **Paths**: the owner data directory is `owner/` under the BellTeam root (where `user-rules.md` already is), not `state/owner/`.
- **Request views**: `diff` is `[{op:'create'|'update'|'delete', id|null, name, lines}]` with `lines` in the `userRulesDiff` format over `# <name>\n\n<rules>`; `affectedBots[].from/to` are `{id|null, name}|null` (`id` null for a title created by the same request). Decided requests carry an empty `diff`. New error codes: `JOB_TITLES_LIMIT`, `JOB_TITLE_NAME_DUPLICATE`, `JOB_TITLE_NAME_INVALID`, `JOB_TITLE_RULES_INVALID`, `JOB_TITLE_CHANGES_INVALID`, `JOB_TITLE_REASON_INVALID`, `JOB_TITLE_BASE_VERSION_INVALID` (400), `JOB_TITLE_NOT_FOUND`, `JOB_TITLE_REQUEST_NOT_FOUND` (404), `JOB_TITLES_OWNER_REQUIRED` (403, route without the Owner session).
- **Members methods**: `jobTitles.read` and `jobTitles.request` (bot MCP); `jobTitles.requests`, `jobTitles.decide`, `jobTitles.edit` require `ownerWrite` (the authenticated Owner HTTP capture), so the internal port and the owner MCP cannot reach them. `PUT /api/bots/:id/job-title` has no `baseVersion`.
- **Integration seams (integration owner)**: mount `createJobTitlesPort(invoke)` on the members facade (owner-http and `callMemberTool` read it as `jobTitles`, default `userRules.jobTitles`); let `members-owner-authorization` capture `jobTitleOwnerMethod(method, pathname)` routes; pass `deliverMessage` (conversation.messages) to `createOwnerApi` for the requester result message. Until then the routes answer 403/503 and the MCP tools answer `MEMBERS_UNAVAILABLE`.
- **Change notice** (Trony ruling 2026-12-10: poll-only is not the spec): the parent port `createJobTitlesPort(invoke, notify)` calls `notify({all:false, topics:['job-titles'], botIds:[], roomIds:[]})` after every successful request, decision or edit; a failed notice never undoes the change. Integration (Molly, row i07) passes the change emitter that `/api/events` listens to as `notify`, and N102 (row i06-events-topic) adds `job-titles` to `http-events.mjs` knownTopics. Until both land an unknown topic makes subscribers refresh everything, and clients may still poll `GET /api/job-title-requests`.
- **memberIdentity**: keeps `{id,name,position,role}` with `position` = assignment. conversation's `direct-log-record.mjs` validator accepts only those keys, so adding `assignment`/`jobTitle` waits for that validator (conversation row).
- **Antigravity project split**: the dispatcher `writeInstructions` and `prepareStartupContext` send `split:'antigravity'` with the raw body when the profile harness is `antigravity` (protocol schemas allow the optional marker); runtime cuts and writes the parts (runtime #3908).
- **launchContext**: returns `staticText`/`dynamicText`; `writeStatic:true` writes `staticText` through the `terminals.project.writeInstructions` effect (receipt `reason:null` = written, else `TERMINALS_UNAVAILABLE`) and refuses a fork whose cwd differs from the seat project.
- **Reconcile**: an unknown `jobTitleId` reads as none; the generation migration (first leased `owner.read`) also clears unknown ids, and failed per-bot writes after an approval are listed in `failures`.
- **State compatibility**: `MEMBERS_STATE_COMPATIBILITY` is `bot.v9` + `jobTitlesSchema`; the release catalog (`config/update-catalog.json`, distribution) must carry the same declaration for the members release. `assertMembersStateCompatibility` accepts exactly this set **or** `MEMBERS_PREVIOUS_STATE_COMPATIBILITY` (the bot.v8 set, no `jobTitlesSchema`), meaning "this members reads v8 files and migrates them to v9 at start": the new Body's preflight of the still-installed members release needs it, and members-first is impossible because the old Body rejects the v9 row. A mixed or unknown set is refused. The child and the catalog row keep reporting the current set. The previous set is dropped in a later release once no v8 members release can be installed.

## Wire fixtures (clients decode these)

`test/fixtures/job-titles/` holds the real server output, regenerated by `test/members-job-titles.test.mjs` (`JOB_TITLE_FIXTURES=write` rewrites, otherwise the test compares so they cannot drift): `get-job-titles.json`, `get-job-title-requests.json` (create + update + delete diff, `affectedBots` with `from: null` and `to: null`, a new title with `id: null`), `post-decision-results.json` (one approved, one stale with `error.code`), `get-job-titles-after-approval.json`, `events-job-titles.txt` (one `/api/events` line). Request ids, timestamps and generated title ids are normalised (`request-N`, `t-new-N`, a fixed time). These shapes are the contract (Trony ruling 2026-12-10).

## Boundaries and tests (i02)

Refusal tests (all expected to fail the write): MCP update_self/update_bot/create_bot with `jobTitleId`, `jobTitle` or `position`; `request_job_title_change` never changes the master or a profile; internal port and owner MCP have no job-title tool; HTTP routes without the Owner session are refused; stale `baseVersion`; 11th title; duplicate name; unknown bot/id. Positive: migration counts on a fixture of 45/111/4 style profiles, composition order (global and project), Antigravity part split on the project body, remote `launchContext` order, lossless `position`→`assignment`, DTO alias both ways.
