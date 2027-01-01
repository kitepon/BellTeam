# KiteTab launcher `bellteam-kitetab` (P-LAUNCH, slice I3)

Contract: [isabel-commercial-integration.md](../../isabel-commercial-integration.md) sections 3, 3.4 and 6. Source: `src/kitetab-launcher.mjs`, on every seat's PATH as `/usr/local/bin/bellteam-kitetab` (server image only). KiteTab itself is unchanged: only its CLI and environment ports are used.

Flows: dynamic view `runtime_kitetab` in [module.c4](module.c4).

| Port | Input | Output / failure |
| --- | --- | --- |
| `mcp`, `ab <args>` | `AITERM_SESSION_ID`; the Bot is the first name of [`seat-name.mjs`](../../../../src/seat-name.mjs) (account and fork seats resolve to their Bot, the rule seat-mcp uses) that has a project folder `$BELLTEAM_ROOT/bots/<id>` | KiteTab's own exit code. A session that is no Bot (a child seat, a fork name whose Bot id was cut) gets no folder and no relay: exit 1. Relay not answering in 10 s: exit 1 with the reason |
| `remove <botId>` | the Body, after a Bot's sessions are stopped and the Bot is removed | agent-browser's session for the Bot is closed, the relay shut down, the folder removed. A failure is logged and does not undo the deletion; the relay then ends by its idle exit |

### Harness entry (`config/kitetab-harness-entries.json`, wrapped by mcp-lazy, idleStop 10m)

Codex and Cursor give an MCP process only HOME, PATH, SHELL and TERM, so their entries name every variable the launcher reads: `AITERM_SESSION_ID`, `BELLTEAM_HOME`, `BELLTEAM_ROOT`.

| Harness | Entry |
| --- | --- |
| Codex | `env_vars` with the three names (`mcp-lazy wrap-entry` keeps them) |
| Cursor | `env` with `${env:NAME}`; a value left as that literal text is read as unset |
| Claude, Grok, Antigravity | the process inherits the seat environment |

A browser failure's reason: both pinned clients drop the upstream's close reason. A failed `ab` call prints the lines the relay wrote during that call. An MCP caller sees only the client's error; [bot-environment.md](../../../bot-environment.md) tells the Bot to run `bellteam-kitetab ab get url` once to read the reason.

State folder `$BELLTEAM_HOME/.cache/bellteam-kitetab/<botId>/` (0700): `endpoint` (written by the relay), `relay.pid` (pid and start time of the relay the launcher started), `relay.log` (that relay's output, rewritten at each start), `lock`. The folder is removed only when no caller is left (deletion order above). The seats of one install run as one user, so this is not a boundary between Bots (same limit as P-CDP's seat header).

agent-browser keeps a background session `kitetab-<botId>`. It follows a relay that moved to a new port and token, ends itself after one hour without a command (its default), and `remove` closes it.

## When a relay is started or ends

Nothing is kept as a state: each launcher call probes the recorded endpoint and decides from the answer.

| When | What happens |
| --- | --- |
| a launcher call finds no relay answering | under the flock: the recorded old relay, if that same process (pid and start time) is still alive, is stopped, the stale `endpoint` is removed and a new relay is started |
| the probe answers within 2 s with the right `X-KiteTab-Proof` | that relay is used. The probe is `/devtools/browser/bellteam-probe/close`: a scope no client uses (the clients use `ab-<botId>`), so it closes no tab, never opens upstream and re-arms the idle timer |
| the new relay exits or does not answer in 10 s | it is stopped and the caller gets the reason; the next call tries again |
| a second call (MCP and `ab` together) | waits on the flock; one relay |
| the recorded relay ends while a `mcp` launcher runs | that launcher ends (checked every 2 s, twice in a row); mcp-lazy starts it again at the next tool call, which starts a relay |
| P-CDP closes or refuses (idle, eviction, restart, `owner` profile, `external` engine) | the relay stays up without an upstream |
| no client for 30 min (`KITETAB_IDLE_EXIT_MS`; longer than mcp-lazy's idleStop) | the relay exits |
| the Bot is deleted | the relay is stopped and the folder removed |
| the Body restarts | the relay is gone; a leftover `endpoint` fails the probe |

The flock is a kernel lock held by `flock -o`, released when that process ends for any reason; the detached relay never inherits it. A launcher that cannot get it within 30 s exits 1; the next call retries.

Tests: `test/kitetab-launcher.test.mjs` (a stand-in `kitetab` on PATH). A live check with the pinned package covers what a stand-in cannot: a tab survives a second launcher call, and `ab` works again after a relay restart (from 1.0.x the bound tab is reported as `tab_gone` until `ab open <url>`; 0.2.1 silently showed `about:blank`). KiteTab below 0.2.0 has no upstream or idle-exit variables.
