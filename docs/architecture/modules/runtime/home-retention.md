# /home/bell retention (phase 1 implemented; transcript retention designed, not approved)

Owner module: runtime (Molly). Chart: `chore-home-bell-retention-20261228`. Scope: the Body's seat-user home on the BellTeam host. Remote terminals are out of scope.

## Observed facts (main-server, 2026-12-28)

| Place | Size | Older than 30 days | Who deletes today |
| --- | --- | --- | --- |
| `.claude/projects` | 24G | 0 (11.2G older than 14 days) | Claude Code itself: `cleanupPeriodDays`, default 30 ([docs](https://code.claude.com/docs/en/claude-directory)); not set here |
| `.codex/sessions` | 12G | 11.1G | nobody |
| `.codex/thread_history_1.sqlite` | 4.8G | - | Codex internal |
| `.gemini/antigravity-cli` conversations + brain | 16G | 0.09G | nobody |
| `.cache` | 8.0G | about 2G in npm, gh, node-gyp, pnpm, zig, uv | nobody |

The only Body purge is Claude auto-memory (`src/bot-environment.mjs` `purgeBotsClaudeAutoMemory`), not transcripts.

## Function and data flow

```mermaid
flowchart LR
  T[harness configuration write: Body start and settings changes] --> R[runtime: cache retention, seat-user home]
  R -->|phase 1, mtime only| C[".cache/gh and .cache/claude-cli-nodejs"]
```

Phase 2 (not approved, not built): the same owner would delete Codex sessions, fed by a throughline port and an aiterm port.

## Phase 1 contract (Eternity CONDITIONAL_PASS, 2026-12-28)

| Item | Rule |
| --- | --- |
| Entry | `writeHarnessConfig`. No separate timer: the Body restarts with every release. |
| State owner | None. Nothing persisted. |
| Condition | mtime only: a regular file older than 30 days. No ports. |
| Paths | Explicit seat-user home; `lstat` on the two roots; symlinks are never followed or removed. |
| Deadline | The caller waits at most 60s; a run that does not return is logged and startup continues. |
| Failure | One file's failure is skipped; a failed run is logged and never fails startup. |
| Excluded | `npm cache clean` (breaks running installs), `uv cache prune` (cache shared by several uv versions), `pnpm store prune` (store depends on the working directory), installed browsers, Claude (bounded by the product at 30d), Antigravity, Grok, Cursor. |

| State | Event | Next |
| --- | --- | --- |
| Idle | configuration write | Scanning |
| Scanning | regular file older than 30d | Deleting |
| Scanning | anything else | Scanning |
| Deleting | success or failure | Scanning |
| Scanning | no more entries | Idle |
| Scanning or Deleting | 60s deadline | Idle (logged; startup continues) |
| any | Body restart | Idle |

Expected effect: about 0.5G. `~/.cache/npm` (1.6G) is not covered: seats use `bots/<id>/.cache/npm`, so whatever still writes there is unidentified.

## Phase 2 (not approved)

Send to Eternity again once both ports are defined.

| Condition to delete a Codex session | |
| --- | --- |
| Owner decision | required: Codex keeps sessions without limit today |
| Started by BellTeam | a session the Owner started by hand is kept |
| Older than 30d, not held for resume, not current | checked again immediately before each delete |
| Captured by Throughline to the end of the rollout | unknown = keep |
| Method | official `codex delete --force <UUID>`; no direct file or SQLite edits |

## Antigravity transcripts (designed, not approved)

Chart `chore-home-bell-retention-p2-20261230`; reworked after Eternity's FAIL (a1) on `4d992c17`. Measured 2026-12-29 on main-server with agy 1.6.5: `.gemini/antigravity-cli` 22G (conversations 11G in 10539 files, brain 10G).

| Age (conversation file mtime) | Conversation files | `brain/<id>/.system_generated` | Upper bound freed |
| --- | --- | --- | --- |
| older than 7d | 2863, 3.6G | 3.2G | 6.8G |
| older than 14d | 2003, 2.5G | 2.2G | 4.7G |
| older than 30d | 37, 37M | 56M | 0.1G |

These are upper bounds: held, unrecorded-but-not-proven and uncaptured conversations stay. Most of the store is not a seat conversation (Throughline's measurement: 4172 of its own summary runs, 1425 subagents, 3577 empty).

### What may be removed

- The conversation, with the official command `agy conversations clean --yes <id>` (flags first: `clean <id> --yes` fails in 1.6.5). It also removes `annotations/<id>.pbtxt` and the summary-list entry.
- **It cascades**: cleaning a main conversation also removes its subagent conversations (dry run on a real id: 1 main + 6 subagents). The unit of the decision is therefore the family listed by `agy conversations clean --dry-run <id>`.
- Of `brain`, only `brain/<id>/.system_generated` (the logs; 7.3G in the whole store). The command leaves `brain` alone. Everything else under `brain/<id>` is the seat's work products (about 2.8G of images, video, audio) and is **never removed** by this rule; `brain/<id>` itself only when it is left empty. No symlink is followed.

```mermaid
flowchart LR
  T[configuration write: Body start and settings changes] --> R[runtime: retention, seat-user home, one run at a time]
  A[aiterm: seat list that reports what it could not read - new port] -->|held ids| R
  L[throughline captured --host antigravity --session id - 0.29.0] --> R
  F[agy clean --dry-run id: family] --> R
  R -->|agy conversations clean --yes id| C[conversation + annotations + list entry]
  R -->|after that succeeded| B[brain/id/.system_generated of every family member]
```

| Condition (every member of the family; unknown = keep) | Source |
| --- | --- |
| Owner decision recorded, with the age | Approval Box |
| conversation file not modified for that age | runtime, mtime |
| not a `vendor_session_id` of any seat (running, hibernated, or vanished with the container), from a complete list: any unreadable record deletes nothing | aiterm (new read, below) |
| `captured` = `yes`, or `not_applicable` with `own_summary_run`, `empty` or `subagent`. `partial` (finished turns stored, something else not, e.g. input and tool calls of a turn another message joined) keeps unless the Owner's decision includes it on its own line. `no` and `unknown` keep | throughline `captured` (0.29.0; `partial` carries reason `turns_not_captured`; `yes` means nothing in the log is missing but thinking, image and system rows) |

What this loses, which the Owner decision must say: the deletion cannot be undone; the conversation cannot be resumed; for `partial`, the input and tool calls of unfinished turns (5844 such turns in recorded conversations, Eternity 2026-12-30) are not in Throughline; thinking and image rows may be absent there; subagent logs are not recorded at all; a conversation started by hand in this home is treated like any other (BellTeam cannot tell them apart).

| State | Event | Next |
| --- | --- | --- |
| Idle | configuration write, decision recorded | Selecting (not awaited by startup) |
| Running (any state below) | configuration write | unchanged; no second run |
| Selecting | seat list incomplete or failed | Idle (logged) |
| Selecting | no old candidate left | Idle |
| Selecting | candidate: family, then every member passes | Rechecking |
| Selecting | candidate fails any condition | Selecting next |
| Rechecking | seat list and mtime still pass (immediately before the delete) | Cleaning |
| Cleaning | `clean` exits 0 | Removing logs -> Selecting next |
| Cleaning | non-zero, or 30s without exit (process killed and awaited) | Selecting next; `brain` untouched |
| any | Body restart | Idle; nothing persisted, the next run starts over |

One id per `clean` call: with several ids one missing id fails the whole call (scratch HOME). The first run has a backlog of thousands and takes long; it is in the background, so it delays nothing.

A `brain/<id>` without its conversation file (a restart between the two steps) goes through the same conditions, not age alone. If `captured` can then only answer `no`, its logs stay.

Live check for acceptance: size and oldest file date before and after, the deleted ids absent from `conversation_summaries.db`, files outside `.system_generated` unchanged.

To verify before implementation is accepted: resuming a deleted conversation ends in `AGENT_RESUME_*` (the Body then starts a fresh seat) or in a fresh conversation, never a stuck seat.

## Needed from other owners

- throughline (Liveryn): `captured` for both hosts, designed for 0.29.0, which also removes its own new summary conversations. The Body does not read the Throughline database.
- aiterm: (1) a seat list that says how many records it could not read and includes vanished Antigravity and Codex seats (`pty_list` skips unreadable records silently and lists vanished seats only for Claude, on request); (2) its Antigravity catalog probe removes the empty conversation it creates, or this keeps growing until the rule's age passes.

The Codex rule above uses the same two reads.

## Unverified

- `codex delete --force` (exists in 0.177.3, not run): effect on `thread_history_1.sqlite`, forked sessions and several account slots needs a test on a scratch `CODEX_HOME`.
