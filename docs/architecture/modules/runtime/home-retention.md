# /home/bell retention (design, not implemented)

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
  T[Body start / once a day] --> R[runtime: home retention, runs as the seat user]
  R -->|phase 1| C[allowlisted caches]
  R -->|phase 2: list candidates| S["CODEX_HOME of each account slot: sessions older than 30d"]
  A[aiterm port: session ids held for resume] --> R
  L[throughline port: sources captured to EOF] --> R
  R -->|codex delete id| S
```

## Contract

| Item | Rule |
| --- | --- |
| Entry | Body start, then every 24h. Never blocks or fails startup. |
| State owner | None. Each run recomputes from files and ports; nothing persisted. |
| Phase 1, caches | npm: `npm cache clean --force`; uv: `uv cache prune`; pnpm: `pnpm store prune`; `.cache/gh`, `.cache/claude-cli-nodejs`: files with mtime older than 30d. Nothing else (installed browsers such as ms-playwright stay). |
| Phase 2, Codex sessions | A session is deleted only if all hold: rollout mtime older than 30d; id not held for resume (aiterm port) and not a member's current session; Throughline reports it captured to EOF. Deletion goes through the official `codex delete`; BellTeam does not edit Codex files or SQLite. |
| Unknown | A port that is absent, errors or does not list the session means keep (protection: data loss). The next run evaluates again. |
| Failure | One entry's failure is logged and the run continues. |
| Claude | Unchanged: the product already bounds it at 30d. BellTeam does not write the user's setting. |
| Antigravity, Grok, Cursor | Unchanged: no verified delete interface, and 30d would free almost nothing. |

## State (one run)

| State | Event | Next |
| --- | --- | --- |
| Idle | start or 24h timer | Scanning |
| Scanning | candidate passes every condition | Deleting |
| Scanning | candidate kept (any condition false or unknown) | Scanning |
| Deleting | success or failure (logged) | Scanning |
| Scanning | no more candidates | Idle |
| any | Body restart | Idle (next run starts over) |

## Needed from other owners before phase 2

- throughline (Liveryn): a public read that answers, per Codex session, "captured to the end of the current rollout". The Body must not read the Throughline database.
- aiterm (Liveryn): whether a public read already lists the harness session ids held by hibernated records.

## Unverified

- `codex delete` in a non-interactive run, and whether it also shrinks `thread_history_1.sqlite`.
- Effect of `codex delete` on Codex installations with several account slots.

## Expected effect

Phase 1 about 2G; phase 2 up to about 11G. Lowering Claude's period to 14 days would free about 11G more; that changes how long a user's history stays resumable and is not part of this design.
