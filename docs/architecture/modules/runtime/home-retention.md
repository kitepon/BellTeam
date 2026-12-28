# /home/bell retention (phase 1 implemented; phase 2 not approved)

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

## Needed from other owners before phase 2

- throughline (Liveryn): a public read that answers, per Codex session, "captured to the end of the current rollout". The Body must not read the Throughline database.
- aiterm (Liveryn): whether a public read already lists the harness session ids held by hibernated records.

## Unverified

- `codex delete --force` (exists in 0.177.3, not run): effect on `thread_history_1.sqlite`, forked sessions and several account slots needs a test on a scratch `CODEX_HOME`.
