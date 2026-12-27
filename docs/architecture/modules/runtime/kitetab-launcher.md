# KiteTab launcher `bellteam-kitetab` (P-LAUNCH, slice I3)

Contract: [isabel-commercial-integration.md](../../isabel-commercial-integration.md) sections 3, 3.4 and 6. Source: `src/kitetab-launcher.mjs`, on every seat's PATH as `/usr/local/bin/bellteam-kitetab` (server image only). KiteTab itself is unchanged: only its CLI and environment ports are used.

```mermaid
flowchart LR
  MCP["seat CLI -> mcp-lazy (idleStop 10m)"] --> L["bellteam-kitetab mcp|ab (seat user)"]
  L -->|"flock per Bot, then start or reuse"| R["kitetab relay --port 0 (detached, one per Bot)"]
  L -->|"kitetab mcp|ab --scope botId"| C["kitetab client"] --> R
  R -->|"ws /api/browser/cdp + X-Bellteam-Seat: botId"| B["Body P-CDP (browser-cdp)"]
  DEL["Body: Bot deleted"] -->|"bellteam-kitetab remove botId (user place runner)"| L
```

| Port | Input | Output / failure |
| --- | --- | --- |
| `mcp`, `ab <args>` | `AITERM_SESSION_ID` (account and fork suffixes are dropped to get the Bot id) | KiteTab's own exit code. Not in a Bot seat, or the relay does not answer in 10 s: exit 1 with the reason on stderr. A failed `ab` call also prints the relay's reason line for the refused upstream (both pinned clients drop the close reason) |
| `remove <botId>` | a deleted Bot | relay shut down if it answers, state folder removed |

State folder `$BELLTEAM_HOME/.cache/bellteam-kitetab/<botId>/` (0700): `endpoint` (written by the relay), `relay.log` (the current relay's output, rewritten at each start), `lock`. The seats of one install run as one user, so this is not a boundary between Bots (same limit as P-CDP's seat header).

## Relay state (per Bot)

| State | Event | Next |
| --- | --- | --- |
| Absent | launcher call | Starting (stale `endpoint` removed) |
| Starting | `/close` probe answers with the right `X-KiteTab-Proof` | Up |
| Starting | process exits, or no answer in 10 s | Absent (relay stopped, reason to the caller; the next call retries) |
| Starting | second launcher call (MCP and `ab` together) | waits on the flock; one relay |
| Up | launcher call, probe answers (never opens upstream, re-arms the idle timer) | Up |
| Up | relay ends or the probe fails | Absent; the same call starts a new one |
| Up | P-CDP closes or refuses (idle, eviction, restart, `owner` profile, `external` engine) | Up, no upstream |
| Up | no client for 30 min (`KITETAB_IDLE_EXIT_MS`; longer than mcp-lazy's idleStop) | Absent |
| Up | Bot deleted | Absent, folder removed |
| Up | Body restart | Absent; a leftover `endpoint` fails the probe |

The flock is a kernel lock held by `flock -o`, released when that process ends for any reason; the detached relay never inherits it. A launcher that cannot get it within 30 s exits 1; the next call retries.

Tests: `test/kitetab-launcher.test.mjs` (a stand-in `kitetab` on PATH).
