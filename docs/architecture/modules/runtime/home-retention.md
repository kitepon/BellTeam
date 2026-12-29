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

Chart `chore-home-bell-retention-p2-20261230`. Measured 2026-12-29 on main-server with agy 1.6.5: `.gemini/antigravity-cli` 22G (conversations 11G in 10539 files, brain 10G); older than 30d: 31 conversations + 6 subagents, 35MB (dry run); older than 14d: 2.4G. So a 30-day rule frees little today and bounds growth; a shorter age is the Owner's choice.

### Official delete, and what it leaves

`agy conversations clean <id...> --yes` deletes a conversation. Probe on a scratch HOME (fabricated files): `conversations/<id>.db` and `annotations/<id>.pbtxt` were removed, **`brain/<id>/` was left**. The product has no command for `brain`, so runtime removes `brain/<id>/` itself, only for an id whose conversation the same run deleted (or that has no `conversations/<id>.db` and is past the age). No symlink is followed.

```mermaid
flowchart LR
  T[configuration write: Body start and settings changes] --> R[runtime: retention, seat-user home]
  A[aiterm pty_list: vendor_session_id of every listed and hibernated seat] --> R
  L[throughline: session captured to the end - new port] --> R
  R -->|agy conversations clean ids| C[conversations/id.db + annotations]
  R -->|after the delete succeeded| B[brain/id]
```

| Condition to delete (all; unknown = keep) | Source |
| --- | --- |
| Owner decision recorded (Antigravity keeps conversations without limit today, so the same rule as Codex) | Approval Box |
| `conversations/<id>.db` not modified for the approved age | runtime, mtime |
| id is not a `vendor_session_id` of any `pty_list` row (running or hibernated); read again immediately before the delete; a failed or partial list deletes nothing | aiterm public `pty_list` (exists; no new port) |
| Captured by Throughline to the end of the conversation | throughline (new public read) |

| State | Event | Next |
| --- | --- | --- |
| Idle | configuration write | Selecting |
| Selecting | no decision, list failed, or no candidate | Idle |
| Selecting | candidates | Deleting (ids passed explicitly; never `--older-than` alone) |
| Deleting | `clean` fails | Idle (logged; `brain` untouched) |
| Deleting | `clean` succeeds | Removing brain -> Idle |
| any | deadline or Body restart | Idle; nothing persisted, an orphaned `brain/<id>` is picked up by age on a later run |

To verify before implementation is accepted: resuming a deleted conversation ends in `AGENT_RESUME_*` (the Body then starts a fresh seat) or in a fresh conversation, never a stuck seat; whether deleting a main conversation also deletes younger subagents.

## Needed from other owners before phase 2

- throughline (Liveryn): a public read that answers, per Codex session, "captured to the end of the current rollout". The Body must not read the Throughline database.
- aiterm: nothing new. `pty_list` already lists hibernated records with `vendor_session_id` (0.70.196 `listSessionsResult`); the Codex rule uses the same read.
- The throughline read covers both harnesses (input: harness and session id).

## Unverified

- `codex delete --force` (exists in 0.177.3, not run): effect on `thread_history_1.sqlite`, forked sessions and several account slots needs a test on a scratch `CODEX_HOME`.
