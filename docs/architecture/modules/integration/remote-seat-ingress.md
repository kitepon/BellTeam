# Remote seat ingress and terminals mount (C4, P1)

Owner: Molly (integration). Contract C4 of [terminals](../terminals/README.md#cross-contracts-adopted-by-trony), plan F-SEAT-HOST (Trony). P1 scope: Owner's Mac + Claude, existing key, no sudo, API/MCP configuration.

This document owns three parent pieces: the remote seat MCP endpoint (container loopback, reached only through Aiterm's SSH reverse forward; Root ruling 2026-11-09, Owner agreed), the per-launch seat credential, and the in-parent mount of the terminals core (execution ports, HTTP/MCP surfaces). Terminal registry/reachability/connection internals are Crust's; remote PTY is Elegg's; credential resolution is Mika's; seat lifecycle is Kiro's.

## Function diagram

```mermaid
flowchart LR
  Exec[execution remote path / Kiro]
  Cred[ingress.seatCredential: issue / reveal / revoke]
  Store[(state/seat-credentials.json: sha256 only)]
  Core[terminals core / Crust: registry, reachability, connection]
  Private[existing seat-user launcher / runtime / Elegg]
  Native[Aiterm remote adapter / Elegg]
  Mac[Remote Claude seat, cwd = projectRoot]
  Forward[Aiterm SSH reverse forward / Elegg: terminal 127.0.0.1:P stable per terminal -> container 127.0.0.1:port taken from the launch's seat MCP url, RS14]
  Ingress[remote seat listener 127.0.0.1:port, remote-seat-port.mjs: /api/seat-mcp only, retried by issue while down]
  SeatMcp[seat-mcp: existing tools, bot authority]
  List[Integration: ingress.userTools.list]
  Discover[Runtime U1: seat-user discovery]
  Config[(Seat-user MCP configuration)]
  Relay[Integration U3: authenticated user-tool relay]
  Host[Runtime U2: seat-user tool host]
  Upstream[User-configured MCP server]
  Owner[Owner HTTP /api/terminals]
  Tools[MCP tools: list/register/remove/check_terminal, bind_terminal_key]
  Usage[usage credentials / Mika]
  Status[aiterm-remote-terminal status --ref / Elegg, UID 1000]
  HolderConfig[Ordinary startup: optional single-terminal holder configuration]
  Holder[Existing terminal key holder started in the registered caller project]
  Signer[Auth Mediation: granted key and one-terminal agent]
  HolderConfig --> Holder
  Holder -->|auth ssh from the caller project| Signer
  Signer -->|separate stable agent socket through keyReader| Core
  Exec -->|issue botId, sessionName, terminalId| Cred
  Cred -->|registry.get: terminal exists| Core
  Cred <--> Store
  Cred -->|url, credentialRef| Exec
  Exec -->|connection.target: terminalId, memberId, projectRoot, harness| Core
  Core -->|connection.target: terminal, cwd, accountOwner| Exec
  Exec -->|reveal credentialRef| Cred
  Cred -->|token only as privateEnv in launcher stdin JSON| Private
  Exec -->|agent_launch: terminal, cwd, privateEnvNames| Private
  Private -->|environment names / Aiterm launch| Native
  Native <--> Mac
  Core -->|handles| Usage
  Usage -->|native provider status ref| Status
  Tools -->|bind_terminal_key: registerNative| Usage
  Exec -->|seatCredential.loadTerminalKey: handle, revision| KeyLoad[parent: resolve + credential-load stdin]
  KeyLoad -->|withResolved| Usage
  KeyLoad -->|aiterm-remote-terminal credential-load| Status
  Mac -->|Authorization: Bearer inside the SSH channel| Forward
  Forward --> Ingress
  Ingress -->|verify| Cred
  Ingress -->|seat headers from binding| SeatMcp
  Ingress -->|verified seat and tool name| Relay
  Exec -->|botId| List
  List -->|seat process: list harness| Discover
  Config --> Discover
  Discover -->|name and kind| List
  List -->|name and kind| Exec
  Relay <-->|JSON-RPC over stdio| Host
  Config -->|full tool spec| Host
  Host <--> Upstream
  SeatMcp -->|seatMcp.seen sessionName: last resolved request ms, SM10| Exec
  Owner --> Core
  Tools --> Core
  Core -->|availability events| Exec
```

## Data flow

| ID | From -> to | Payload / persistence |
| --- | --- | --- |
| RS01 | execution -> `ingress.seatCredential.issue({botId, sessionName, terminalId, kind?})` | Called right before the remote launch. `kind` is `'main'` (default) or `'fork'` ([SK03](#seat-kind-read-only-fork-seats-sk01-sk07)); any other value is `SEAT_CREDENTIAL_INVALID`. A main `sessionName` keeps today's forms (`<botId>` or `<botId>-<1st\|2nd>-<base36>`) and must resolve to `botId` by the existing account-seat rule (#759). Forks keep the same check for the prefix of `<mainSession>-fork-<12hex>`. A 64-character fork name may carry a truncated member prefix. If SK01 has that exact name, its `botId` must match the requested Bot and the prefix must match its ordinary seat or the start of its member ID. A truncated prefix alone cannot authorize a credential. The terminal must be registered (`registry.get`). Returns `{url, credentialRef}`: `url = http://127.0.0.1:${BELLTEAM_REMOTE_SEAT_PORT:-4183}/api/seat-mcp` (call-bridge at `url + '/call-bridge'`), the container target; Aiterm rewrites its origin to the terminal's reverse-forward end, so the terminal's `ingressUrl` is no longer read. Before issuing, it ensures the RS05 listener is bound (one bind attempt when it is down). Errors: `SEAT_CREDENTIAL_INVALID` (400, bad input/name), `TERMINAL_NOT_FOUND` (404), `SEAT_FORWARD_UNAVAILABLE` (503, `effect: not_started`: the listener could not bind; nothing is launched; the delivery keeps execution's not-started proof and stays queued), save failure as-is. Exit of that refusal (`createRemoteSeatListener` in `src/remote-seat-port.mjs`): the terminal is recorded as waiting and a non-AI bind retry runs every 30 s only while one waits (the body's shared close path — `close()` and signal `stop()` — ends it: after close no retry, bind, issue or event, and a bind that lands after close is closed again); the first successful bind (that retry or any later RS01) emits `{terminalId, reachable: true, observedAt}` on execution's terminals `watch` port (RS08), which drains the same retained delivery IDs |
| RS02 | seat-credentials store | 256-bit random token; saved as sha256 + `{botId, sessionName, terminalId, kind, issuedAt}` (`kind` absent in older rows = main) by `writeAtomic` (temp + rename, 0600). One current token per sessionName; a new issue keeps the previously active/used token as `prev` (a running seat) until `activate({sessionName, ref})` after `agent_launch` succeeds (or first use of the new token), then `prev` ends and stale user-tool hosts close. The token is never saved, logged or exposed in public MCP/card/history JSON; the launcher-stdin `privateEnv` JSON request in RS03 is the only JSON exception |
| RS03 | `credentialRef` -> `ingress.seatCredential.reveal(credentialRef)` -> seat launcher stdin | Opaque frozen object; `JSON.stringify` and `String` give `"[seat credential]"`. Only `reveal` returns the token. One launch path (Owner ruling 2026-11-09): execution calls `reveal` only inside its Aiterm seat launch call and puts the value into the launcher's stdin request as `privateEnv: {BELLTEAM_MCP_TOKEN}` with `privateEnvNames`; the launcher (`run-seat-aiterm-launch.mjs`, runtime) sets it in its own process env and passes only the names to Aiterm, which moves the mcp_config `Authorization: Bearer ${BELLTEAM_MCP_TOKEN}` header into the seat's environment. The token is never in argv, a file, the PTY, a log, or public MCP/card/history JSON; its launcher-stdin `privateEnv` request is the explicit JSON exception. Terminals no longer reveal |
| RS04 | execution -> `ingress.seatCredential.revoke({sessionName, ref?})` | Without `ref`: seat closed -> every token and user-tool host of the name removed (idempotent). With `ref` (the `credentialRef` of a launch that never started): only that token is removed, `prev` is current again, and live user-tool hosts and `RemoteRoutes` stay intact so a running seat is not locked out |
| RS16 | remote seat hook -> reverse forward -> remote seat listener -> ratchet `evaluateRemote` | `POST /api/seat-mcp/ratchet?harness=<claude\|codex\|cursor\|grok\|antigravity>` with the seat bearer (main and fork, same binding and member check as RS06). The body is one tool call (kept up to `MAX_BODY`+1); `evaluateRemote` gets `{harness, body, botId, sessionName, git}`: `botId` / `sessionName` of the credential binding (a fork: its own session name) and `git` = the raw request header `X-Bellteam-Ratchet-Git` (undefined when absent), passed through unjudged for the diagram gate. The answer's status and body are ratchet's own ([ratchet README](../ratchet/README.md), `bellteam.ratchet-remote.v1`). Nothing is stored. Other method 405, unknown harness 400 |
| RS05 | remote seat -> Aiterm SSH reverse forward -> remote seat listener | `POST/DELETE /api/seat-mcp[/call-bridge]` and `/api/seat-mcp/user/<name>` (MCP Streamable HTTP, HTTP/1.1) with bearer; `GET` is 405 on every path (no standalone stream, integration README SM09: a stream held across a body restart makes the seat CLI drop the server for the rest of its conversation). The parent serves these paths on a dedicated listener bound to `127.0.0.1:${BELLTEAM_REMOTE_SEAT_PORT:-4183}` inside the body container (`src/remote-seat-port.mjs`, the one constant, read only by the listener and RS01's `url`; RS14). Its own port: 4182 is the diagnostics admin server (`0.0.0.0`, host 18892), and sharing it made this bind fail and every remote seat MCP reach the admin server (401, 2026-11-10 Crust); every other path is 404, so no other API is reachable through the forward. One path was added by a516m (2026-11-23): `POST /api/seat-mcp/approval-box/local` (the Approval Box door's line to the hosted daemon, behind the same bearer; contract and diagram in [approval-box-daemon.md](../runtime/approval-box-daemon.md) "The door for seats on other hosts"). Elegg's Aiterm keeper (aiterm-mcp `remote-terminal.js`, R12; UID 1000, same container) holds one reverse forward per terminal (one Aiterm MCP server process, lock in its state root) to the container port carried by RS01's `url` (RS14); reconnecting while that terminal has seats. The terminal-side loopback port P is per terminal and stable: the first forward lets the terminal pick it, Aiterm records it in the binding and requests the same P on every reconnect, because a seat keeps the URL it was launched with while the SSH connection can be replaced. At `agent_launch`, Aiterm rewrites scheme+host:port of every mcp_config server `url` to `http://127.0.0.1:P`, keeping path/query and headers. So the origin of RS01's `url` (the container target) is replaced by Aiterm and never used by the seat. A refused forward fails that launch with `SEAT_FORWARD_UNAVAILABLE` (the next open retries). Launch shape (one launch path, Owner ruling): Kiro calls Aiterm's normal `agent_launch`/`claude_agent` with `terminal: {ref, target, trustRevision, credentialRevision}` and `cwd`; the bearer goes in mcp_config as `Authorization: "Bearer ${NAME}"` with NAME in env_vars (or a literal header), and Aiterm moves header values out of the config file into the seat's environment, so the token is never in a file, argv, PTY or log. The public listener (gateway 4180 / host 18891) no longer serves `/api/seat-mcp`; there it needs the Owner session like any `/api/*`. A failed bind logs `REMOTE_SEAT_LISTEN_FAILED` (stderr + diagnostics row, module integration) and the body keeps serving; while it is down every remote launch first retries the bind in RS01 and, if it still fails, refuses it as not started (`SEAT_FORWARD_UNAVAILABLE`, RS01) instead of launching a seat without MCP. Exit: RS01's bind retry; the first successful bind republishes each waiting terminal as reachable (RS08) |
| RS06 | ingress -> `seatCredentials.verify` | bearer -> binding `{sessionName, botId, terminalId, kind}` or null. Main: the existing `resolveSeatBotId` on `binding.sessionName` must return `binding.botId` (member deleted -> rejected). Fork: `binding.botId` must still be a member (the fork name never resolves by name, SK02); the seat MCP then runs in fork mode (SK04) |
| RS07 | ingress -> seat-mcp | Client `X-Bellteam-Seat` and `Authorization` dropped; `X-Bellteam-Seat = binding.sessionName`; client `X-Bellteam-Launch-Id` kept only as today's runtime launch claim (format-checked, compared by execution, never proof). Path mapped to `/mcp[/call-bridge]`. `executionSource` keeps the same `{sourceSession, source: {launch}}` shape, so configureFromMcp/handoff work unchanged. Same tools and `{kind:'bot', botId}` authority as a local seat; no Owner authority |
| RS08 | core `watch` + RS01 listener -> execution | Availability events pass through unchanged (drain resume belongs to execution). The parent's execution `watch` port also carries the RS01 listener's `{terminalId, reachable: true, observedAt}` for a terminal refused while the listener was down; unsubscribe removes both |
| RS09 | Owner HTTP / bot MCP -> core.registry / reachability / trust / keys / folder | Owner: `GET /api/terminals`, `GET/PUT/DELETE /api/terminals/:id`, `POST /api/terminals/:id/check`, `POST /api/terminals/:id/trust {fingerprint}` -> `core.trust.attest` (Apple app on that Mac; no bot MCP tool), `POST /api/terminals/:id/keys/ssh/authorize` (empty body) -> `core.keys.authorize` (one-time `terminal.login` card; no bot MCP tool), `POST /api/terminals/:id/folder {path, create?}` -> `core.folder` (internal callers 403). Bots: `list_terminals`, `register_terminal`, `remove_terminal`, `check_terminal`. Results are the core's nonsecret projections as-is |

| RS10 | parent refresh helper -> `usageAssembly.credentials.refresh()` | Usage has no timer of its own (Mika C5). The parent watches `usageAssembly.credentials.watch` events `{handle, revision, available}`, and the source-free `{recoveryNeeded}` from each refresh result and the optional `credentials.watchRecovery`. Event reason `unbound` is a removal, not an outage. While any handle is unavailable or `recoveryNeeded` is true (no handle needed, e.g. a pending card's 1Password source), one unref'd 60 s timer calls refresh; `recoveryNeeded: false` and restored handles disarm it; it also refreshes once after listen and when a terminal reports `reachable: true`. On body close (and on construction-failure cleanup) `stop()` runs before usage, diagnostics, the native client and terminals close, and resolves only after an in-flight refresh settles. A refresh or report-sink failure is contained (reported once, never an unhandled rejection). No AI polling, no consumer replay. Wired only when usage exposes `credentials.refresh` and `credentials.watch` ([secret-credential-refresh](../../../../src/secret-credential-refresh.mjs)) |

| RS11 | usage native credentials -> parent provider -> `aiterm-remote-terminal status --ref <uuid>` | Wired once at assembly by `usageAssembly.credentials.setNativeProvider({status})` when both terminals and that seam exist. Each `status(ref)` runs the one-shot UID 1000 bin from aiterm-mcp >= 0.65.1 (`<package>/dist/remote-terminal-cli.js`, on the seat PATH beside `aiterm-mcp`) through the seat command entry (`createSeatProcessRunner(root)`, same seat project as terminals). Exit 0 prints one `aiterm.remote-binding-status.v1` line and exit 2 one `aiterm.remote-binding-error.v1` line; both JSON objects are returned as-is and usage validates them (ref/target/credential provider/revision/available; anything else is `SECRET_SOURCE_UNAVAILABLE`). Any other exit, signal, spawn failure or non-JSON output is `REMOTE_TERMINAL_STATUS_UNAVAILABLE`. No value or key bytes cross: status carries only ref, target and the credential revision/availability. Image before 0.65.1: the bin is missing, every status is unavailable, the handle stays unavailable and RS10 keeps refreshing |
| RS12 | bot MCP `bind_terminal_key({terminalId, ref})` -> parent -> `usageAssembly.credentials.registerNative` -> `core.registry.put` | The legitimate live caller of `registerNative` (Mika C5). `ref` is an Aiterm-held key ref (uuid). The parent reads the terminal record and passes `{ref, target: {host, user, port}}` from it, never from the caller, with scope `{terminalId, purpose: 'terminal.ssh'}`. Usage asks RS11 for the status, saves a new handle row (`state/secret-native-credentials/<handle>.json`, usage's writer) and returns `{handle, revision, available}`. The parent then sets that handle as the terminal's `sshKeyRef` through the core's `put` (which reads host trust once). Returns `{credential, terminal}` (nonsecret). Errors: `TERMINAL_NOT_FOUND` 404, `CREDENTIAL_UNAVAILABLE` 503 (no terminals or usage seam), usage's `SECRET_CREDENTIAL_INVALID` / `SECRET_SOURCE_UNAVAILABLE` as-is; on a usage failure no terminal field changes. Same bot authority as `register_terminal`. A repeat call issues a new handle and replaces `sshKeyRef`; the old handle row stays unused |
| RS13 | execution -> `ingress.seatCredential.loadTerminalKey({terminalId, memberId, ref, handle, revision})` -> parent -> `aiterm-remote-terminal credential-load` | App-set terminal keys (Trony ruling 2026-11-09, Aiterm 0.67.0). Before a remote launch on a terminal whose target carries `credential: {handle, revision}` (Crust #811), execution calls this with the target's `ref` and the launching member. The parent validates the input (terminal id, uuid ref/handle, positive integer revision) before resolving, then calls `usageAssembly.credentials.withResolved(handle, {terminalId, memberId, purpose: 'terminal.ssh', expectedRevision: revision}, consume)` (usage throws `SECRET_CREDENTIAL_STALE` 409 before any byte when the handle's revision moved) and, inside `consume`, runs `aiterm-remote-terminal credential-load --ref <ref> --terminal-id <id> --handle <handle> --revision <n> --purpose ssh-key` through the seat command entry (UID 1000) with the raw key as stdin (at most 64 KiB, unchanged). The value exists only in that call: never in execution, argv, env, a file, the PTY or a log; the key then lives only in that terminal's private ssh-agent. Exit 0 returns the `aiterm.credential-load.v1` receipt; exit 2 throws the binding error's `code` (409, DTO attached as `binding`); anything else `TERMINAL_KEY_LOAD_UNAVAILABLE` (503); bad input `TERMINAL_KEY_LOAD_INVALID` (400); no usage seam `CREDENTIAL_UNAVAILABLE`. A method on the existing `seatCredential` object, so engines that do not know it are unaffected (their `ingress` key list is unchanged). Sudo handles are never loaded here |
| RS14 | `src/remote-seat-port.mjs` -> RS01 `url` -> Aiterm `agent_launch` -> binding -> reverse forward | One owner, one carrier. `remoteSeatPort()` (`BELLTEAM_REMOTE_SEAT_PORT`, else 4183) is read only by the RS05 listener and RS01's `url`. The `url` in the launch's mcp_config is the only way the port reaches Aiterm: Aiterm (aiterm-mcp >= 0.70.3, Elegg, remote-terminal.md R8/R12) takes the container port D from that url (every mcp_config server under `/api/seat-mcp`, call-bridge included: http, host 127.0.0.1, one port, else `SEAT_FORWARD_UNAVAILABLE` not_started before any session), stores it in the terminal binding as `seat_ingress_port` and builds `ssh -R 127.0.0.1:P:127.0.0.1:D` from the binding in whichever Aiterm process holds the lock; every active Aiterm process keeps the forward (60 s takeover). No env lookup and no default; a binding without `seat_ingress_port` builds no forward until the next launch writes it. aiterm-mcp <= 0.70.2 read `BELLTEAM_REMOTE_SEAT_PORT ?? 4182` from its own env, so the body image must carry >= 0.70.3 (Dockerfile installs `aiterm-mcp@latest`). BellTeam passes the port in no env, argv or stdin. Not consumers: terminals' `aiterm-remote-terminal serve` (never builds a forward). History (2026-11-10): first the listener and Aiterm both defaulted to 4182, the diagnostics admin port; then the listener moved to 4183 and only `serve` got the variable while the launcher's Aiterm still forwarded to 4182. Both: the port was held in two places (body + Aiterm default) with no shared contract. Exit after a body swap: a seat launched before it keeps its old binding until relaunched |
| RS15 | remote seat -> RS05 listener `/api/seat-mcp/user/<name>` -> `src/remote-user-tools.mjs` relay -> `run-user-tool.mjs` (UID 1000 via `seatCommandSpec`, cwd = the Bot's container folder) | Same bearer verify and member check as the two seat paths (RS06; a fork binding is accepted as for `/mcp`). One host per (binding sessionName, name); ends on DELETE, on `activate({sessionName, ref})` (confirmed launch replacement), on full RS04 revoke without `ref` (seat closed), and with the body (`closeAll()` right after this listener closes; no host starts afterwards, [body-shutdown D](../runtime/body-shutdown.md#d-stopped-runs-and-user-tool-hosts-molly)). Every host exit destroys its stdio. An unknown session id under a valid bearer is adopted (the relay initializes a new host itself). Integration owns the HTTP relay and the parent adapter for `ingress.userTools.list(botId)`. Discovery returns only `{name, kind}` to an engine exporting `EXECUTION_REMOTE_USER_TOOLS`. [Runtime U1/U2](../runtime/README.md#seat-local-user-mcp-discovery-and-execution) own the seat-local configuration and tool host. Full specs stay inside the seat-user process. [Execution U4](../execution/remote-user-tools.md#functions) owns forwarding names in the remote launch |

Credentials survive a body restart (hashes on disk). A running remote seat keeps its MCP across a body swap because the entrance holds no stream (SM09): calls fail one by one while the body is down, and the next POST after it re-initializes (SM03).

## Single-terminal key reader at startup

| From -> to | Interface and data |
| --- | --- |
| Host Compose -> Integration | The optional `BELLTEAM_TERMINAL_KEY_HOLDER` contains exactly one registered `callerBotId`, one `terminalId` and one broker `keyName`. The standard holder remains the default when the setting is absent; its operator Bot and `terminalId` -> key names come from `shared/tools/install-config/install.json` `terminalKeys` (`src/install-config.mjs`), and without that entry there is no standard holder. A configured holder replaces it for that installation. A malformed setting leaves the configured reader unavailable and records a typed configuration error. |
| Integration -> Members and Runtime | Member lookup resolves the registered caller's project for each holder process. The existing seat-user runner uses that project as the working directory. An unavailable caller is retried by the existing holder supervisor. |
| Integration -> Execution holder -> Auth Mediation | The holder requests only the selected key alias. Broker grants and signer identity remain authoritative. The holder publishes `/tmp/bellteam-terminals/agent/isolated.sock` in the installation and closes on normal server shutdown. |
| Integration -> Terminals and Execution | Both receivers share the same [key reader port](../terminals/README.md#key-reader). Only the configured terminal uses this holder. Other terminal IDs follow their existing registry and credential paths. |

```mermaid
stateDiagram-v2
  [*] --> Default: setting absent
  [*] --> Waiting: one isolated terminal selected
  [*] --> Unavailable: malformed startup configuration
  Waiting --> Available: registered caller and grant ready
  Available --> Waiting: unexpected exit, report once per retry streak
  Unavailable --> [*]: install an updated Compose configuration
  Available --> [*]: own stop signal, no exit warning
  Waiting --> [*]: own stop signal
```

Both holder configurations use the same supervisor. Body shutdown aborts the existing seat-user command through the holder's own signal. If the runner rejects after that signal, the supervisor finishes without recording `TERMINAL_KEY_HOLDER_EXITED`. A runner rejection before the signal still produces the existing diagnostic and backs off before restarting.

## Seat credential state

```mermaid
stateDiagram-v2
  [*] --> Issued: issue before launch
  Issued --> Issued: relaunch of same session (new token current, running seat's token kept as prev until activate or first use)
  Issued --> Issued: activate(sessionName, ref) after launch succeeds (new token active, prev retired)
  Issued --> Issued: revoke(sessionName, ref) of a launch that never started (prev current again)
  Issued --> [*]: revoke(sessionName)
  Issued --> Rejected: bearer unknown / session no longer resolves to memberId
  Rejected --> Issued: next launch of that seat issues a fresh token
```

Protection: a caller cannot speak as a seat it was not launched as (privilege escalation / wrong identity), and the token is not exposed (stored hashed, private env only). A rejected request returns `400 BELLTEAM_SEAT_UNRESOLVED` (not 401/403, so Claude Code does not start an OAuth flow or cache needs-auth). Exit: execution's existing relaunch of a failed seat issues a new credential; no manual unlock.

`launchId` is not part of the binding: it is known only after the launch receipt, and today's launch header is already a runtime claim that execution compares.

## Seat kind: fork seats (SK01-SK08)

For N102's fork inquiry ([fork-inquiry](../conversation/fork-inquiry.md), BellTeam MCP row). Kiro's fork launch supplies the kind; the seat MCP enforces it server-side. Contract agreed with Kiro 2026-11-10.

Owner contract 2026-11-10 (Root rulings to Molly): 「プロジェクトフォルダ内の一切の書き込みを禁止。ファイルの書き込みのほか、プロジェクトフォルダ内にSQLなどがあればそれも更新も含めて禁止。それ以外は全て許可する。」 It covers every Bot's project folder (`/srv/bellteam/bots/*/`). A fork lists and calls every tool and reaches call-bridge like a main seat; only the BellTeam MCP calls whose server-side effect writes inside a project folder are refused.

```mermaid
flowchart TD
  Issue["RS01 remote fork credential request"] -->|"64-character fork name"| Bind["SK01 lookup: exact registered name must match requested Bot"]
  Bind -->|"authorized"| Credential["Fork credential stores full Bot ID"]
  Req["seat MCP request /mcp or /mcp/call-bridge"] --> Bound{"remote ingress binding?"}
  Credential --> Bound
  Bound -->|"kind fork (credential)"| ForkBot["from = binding.botId, must be a member"]
  Bound -->|"kind main"| Main
  Bound -->|"local (no binding)"| Reg["transport.forkSeat(X-Bellteam-Seat)"]
  Reg -->|"{botId, forkId}"| ForkBot
  Reg -->|"null / engine without forkSeat"| Main["existing seatCandidates / resolveSeatBotId (names with -fork- never resolve)"]
  Reg -->|throws| Unavail["503 EXECUTION_UNAVAILABLE (never main)"]
  ForkBot --> Path{"path"}
  Path -->|call-bridge| Bridge["relayed as for main (SK05)"]
  Path -->|/mcp| Fork["tools/list: every tool<br/>tools/call forkWritesProject: error FORK_PROJECT_WRITE_REFUSED: name<br/>recall_memory / search_knowledge: readOnly snapshot"]
  Fork -->|"internalApi, X-Bellteam-Seat = fork name"| Internal{"internal HTTP SK07: forkSeat hit?"}
  Internal -->|any method| AsBot["actor bot botId, fork executionSource"]
  AsBot -->|"POST /api/deliveries/direct|fork"| Asker["SK08 body.askerSeat = {kind:'fork', forkId}"]
  Main --> All["all tools, unchanged"]
```

| ID | From -> to | Contract |
| --- | --- | --- |
| SK01 | execution -> parent `transport.forkSeat(sessionName)` | Live registry of every running fork, local and remote: `{botId, forkId}` from launch to close, else `null`. The seat MCP asks it for local seats; the internal HTTP API asks it for both (SK07). Sync or Promise. An engine without the method has no forks. A throw is `503 EXECUTION_UNAVAILABLE`, never a main fallback |
| SK02 | `seatCandidates(name)` | A name containing `-fork-` yields no candidate, so a closed or unknown fork session is `400 BELLTEAM_SEAT_UNRESOLVED`, never main. Execution keeps `<mainSession>-fork-<12hex>` when it fits in 64 characters and otherwise uses a bounded member prefix with the same suffix shape. A compact name carries no identity on its own. RS01 matches the exact registered name to its Bot through SK01 |
| SK03 | execution -> `seatCredential.issue({..., kind:'fork'})` -> verify | Remote forks: the credential carries the kind (RS01/RS02/RS06). Revoke at close is execution's (RS04) |
| SK04 | seat MCP fork mode | `tools/list` = every `bellTeamTools` entry. `tools/call` where `forkWritesProject(name, args)` (`mcp-tools.mjs`) throws `FORK_PROJECT_WRITE_REFUSED: <name>` before any handler, refresh or internal call: always `write_member_doc`, `update_self`, `update_bot`, `set_avatar`, `set_fast_mode` (PATCH `/api/bots/:id` rewrites AGENTS.md/CLAUDE.md), `restart_session` (startup writes previous-session.md), `create_bot`, `delete_bot`, `browser_download` (saves the download into the Bot's project folder), `use_secret` (runs a command in the Bot's project; internal HTTP `/api/secret-requests/:id/use` also refuses a resolved fork with 403 `FORK_PROJECT_WRITE_REFUSED`); `remember`, `revise_memory`, `pin_memory`, `consolidate_growth`, `record_knowledge` unless `scope: 'shared'` (shared stores are outside every project). Every other call runs with `fork: true` in the tool context, so `recall_memory` / `search_knowledge` pass `readOnly: true` to memory (memory details, fork reads). Main seats are unchanged |
| SK05 | seat MCP fork mode, call-bridge path | Relayed exactly as for a main seat (the Owner allows every MCP server) |
| SK06 | fork `executionSource` | `{sourceSession: <fork session name>, source: {launch}}`, launch claim from `X-Bellteam-Launch-Id` as today |
| SK07 | seat MCP tool -> `internalApi` -> internal HTTP (`http-server.mjs`, `resolveInternalSeat`) | Read tools that call the body API (`list_models` -> `GET /api/models`, `get_settings`, `list_queued_messages` -> `GET /api/queue`) send the fork session name as `X-Bellteam-Seat`. The internal resolver keeps the main rule first; a `-fork-` name is then looked up in `forkSeat`. A hit on any method runs as `{kind:'bot', botId}` with the fork's `executionSource` (SK06); project-folder writes are refused per tool at SK04, so `sendmessage` / `ask_readonly` from a fork reach `/api/deliveries/direct|fork`. A miss is no Bot (the existing `BELLTEAM_SEAT_UNRESOLVED`); a registry throw is `503 EXECUTION_UNAVAILABLE`. `submitted-secret-caller` stays main-only |
| SK08 | internal HTTP `POST /api/deliveries/direct` and `/api/deliveries/fork` (`bindAskerSeat`) | The body's `askerSeat` is always dropped, then set to `{kind:'fork', forkId}` only when SK07 resolved a fork (execution `forkSeat` registry; remote forks are in it too), or to `{kind:'clone', cloneId, cloneNumber?}` when it resolved a clone ([clone-route](../conversation/clone-route.md)). A main seat or an unresolved caller never carries one. Consumer: N102's messenger (fork-inquiry "Messages sent by a fork seat") |
| Residual (a124, Owner decision) | local seat name on the internal listener (`resolveInternalSeat`, `/mcp`) | A local seat name (`X-Bellteam-Seat`) is a claim, not proof: every local seat runs as UID 1000 with container sudo, so a seat can name another seat. Owner decision 2026-11-15 09:50 JST (Approval Box, via Trony): accept and record; Bots of one Owner are trusted. Z21's launch-id check (#1498) was removed in Z22 under guards.remove-unnamed (Owner via Trony 2026-11-15): it gave no real protection against that residual, left a refused caller no self-exit, and broke every command schedule and shared tool that calls `:4181` by name. No other product may need a BellTeam-specific header or credential to work |

Protection (guards.named-protection): a fork must not overwrite existing state inside any Bot project folder (files, AGENTS.md, docs, memory/rag SQLite stores including -wal/-shm). Self-exit: the refusal is per call and holds no state; the asker sends work with `sendmessage` to the main seat, which is never affected.

### Parent wiring for `ask_readonly` (N102)

- `internalApi(port).deliverForkInquiry(value)` -> `POST /api/deliveries/fork` with the same body and seat header as `deliverMessage` (`executionSource` added when known). It is passed to `callConversationTool` as `deliverForkInquiry`, beside `deliverMessage`.
- The route is served by conversation's `createDeliveryApi` (`http-delivery-api.mjs`, N102), already mounted by `http-server.mjs`; the tool entry lives in `conversationTools` and is listed through `bellTeamTools` unchanged.
- `readOnlyHint: true` on `list_models`, `recall_memory`, `search_knowledge` stays as a plain MCP hint; it no longer selects the fork's tools (SK04).

## Mount (P1)

- Terminals runs as an injectable in-parent core, no child process and no new service. Crust's PR adds `export { createTerminalsCore } from './terminals/core.mjs'` to `src/bootstrap.mjs`; `createApplicationServices` receives it and calls `createTerminalsCore({ stateRoot: <root>/state, credentials, report })` once. Without it, the endpoints return `503 TERMINALS_UNAVAILABLE` and execution gets no `terminals` port.
- `stateRoot` is `<BELLTEAM_ROOT>/state` (`/srv/bellteam/state`), written by the parent UID 1001. Use `writeAtomic` from `src/json-file.mjs`; one writer per file.
- `credentials` is `usageAssembly.credentials`, usage's credential facade (Mika, C5) with system authority captured inside usage-assembly (null: opens return CREDENTIAL_UNAVAILABLE); `report` is `diagnostics.record`.
- Execution gets `ports.terminals` (the core's `connection` and `watch`, as-is) and `ports.ingress = {seatCredential: {issue, revoke}}` only when its factory declares `supportsRemoteSeats === true` (older engines reject unknown port keys). `ports.terminals.registry = {get(terminalId)}` (the core's read-only registry entry, no writer) is added only when the factory also declares `supportsTerminalsRegistry === true` (`EXECUTION_TERMINALS_REGISTRY`, Stage-4 F59); an engine without it keeps `connection`/`watch`, and one that finds no `registry.get` (older body) reads through `connection.target`. `ports.ingress.seatMcp = {seen}` (integration README SM10) is added only when the factory also declares `supportsSeatMcpSeen === true`; the runtime binds the seat MCP's `seen` into the services after it creates the seat MCP (`bindSeatMcpSeen`), and reads before that answer null.
- Child packaging (work-graph precedent) waits until terminals needs exchange without a body swap.

### Old engine never launches a terminal-bound member locally (2026-11-10, Crust/Trony F-SEAT-HOST)

Production 2026-11-10 09:33 JST: the selected execution release f0534f8b (source afa3abb5) does not declare remote seats, got no `terminals`/`ingress` ports, did not know `terminalId`, and launched the Owner's terminal member in the server folder inside the container. The new engine's own `TERMINALS_UNAVAILABLE` covers only new engine + parent without terminals.

```mermaid
flowchart TD
  Load["loadFactory(versionId)"] --> Declares{"factory.supportsRemoteSeats === true?"}
  Declares -->|yes| Ports["ports.terminals + ports.ingress (unchanged)"]
  Declares -->|no| Wrap["ports.native = Object.create(native)<br/>call() checks agent_launch only"]
  Wrap --> Launch["engine: native.call('agent_launch', {cwd: bot.project})"]
  Wrap --> Pin["pin(): Object.create(native.pin())<br/>same check on the pinned call;<br/>generation, live getters, release inherited"]
  Pin --> PinLaunch["engine operation lease: pinned.call('agent_launch', ...)"]
  PinLaunch --> Member
  Launch --> Member{"cwd is <root>/bots/<id> and<br/>bots.get(id).terminalId non-empty?"}
  Member -->|no| Native["native.call as before"]
  Member -->|yes| Refuse["throw REMOTE_SEAT_ENGINE_UNSUPPORTED<br/>effect not_started, status 503<br/>+ diagnostics.record once per refusal"]
  Refuse --> Failed["engine records that delivery failed (its own stage code)<br/>visible on that member; no container seat"]
  Failed -. exit .-> Install["a remote-capable engine is selected<br/>(next loadFactory takes the yes branch)"]
  Install --> Next["next delivery launches on the terminal"]
```

| Item | Contract |
| --- | --- |
| Protects | Connection to the wrong target: a terminal-bound member's CLI running in the server folder inside the container. |
| Exit | Selecting an engine that declares `EXECUTION_REMOTE_SEATS` (no wrap), or the Owner removing the member's `terminalId` (local launch is then correct). No timer, no manual unlock. |
| Scope | Only `agent_launch`, through `native.call` or a pinned `native.pin().call` (the old engine's operation lease, [aiterm-generation-pin](../execution/aiterm-generation-pin.md)), whose `cwd` is a registered member project with a non-empty `terminalId`. Every other native call, other members and remote-capable engines are unchanged. The member's registry entry is left as is. |
| Code | `REMOTE_SEAT_ENGINE_UNSUPPORTED`, message 「AI実行制御が古く、この席を端末で起こせません」. The old engine stores its own stage code (`BOT_LAUNCH_FAILED`/`BOT_DELIVERY_FAILED`) on the delivery; the parent's diagnostics record carries the specific code and member id. |

## Core interface the parent mounts (Crust)

`createTerminalsCore({stateRoot, credentials, report})` (Crust #771, trimmed in #792: terminals no longer reveals seat credentials) returns the members below. `seatProject` defaults to `dirname(stateRoot)` = BellTeam root, the same seat project the parent's Aiterm client uses; terminals spawns Elegg's UID 1000 `aiterm-remote-terminal` itself through `seatCommandSpec`, so no native client is passed:

| Member | Used by | Shape |
| --- | --- | --- |
| `registry.list()` / `get(terminalId)` | HTTP, MCP, `seatCredential.issue` | nonsecret projections; `get` returns null when absent. `seatCredential.issue` only checks that the terminal exists; the projection's `ingressUrl` is no longer read (Crust may drop it) |
| `registry.put(input)` / `remove(terminalId)` | HTTP, MCP | upsert by terminalId; `ingressUrl: null` clears; optional `confirmHostKey: 'SHA256:…'` confirms host trust. Validation and typed errors (`code` + `status`) are the core's |
| `reachability.check(terminalId)` | HTTP, MCP | the core's observation DTO |
| `connection` | execution `ports.terminals.connection` | passed as-is (`target`, `onAvailable` since #792); methods are the terminals/execution contract (PR #765) |
| `watch(listener)` | execution `ports.terminals.watch`, parent refresh helper | events with `terminalId`, `reachable`, `observedAt` |
| `close()` | body close | optional |

## Limits

- Seat MCP traffic and its bearer travel only inside the SSH connection Aiterm already holds; nothing listens on the LAN for remote seats (the former P1 plain-HTTP-on-LAN limit is gone). Anyone on the terminal who can reach its loopback port P still needs a valid per-launch bearer.
- The P1 Owner Mac key (`bot-c2adbe04/integrations/ssh/id_ed25519_macbook`) is a UID 1000 0600 file; the body and usage child run as UID 1001 and cannot read it. The parent does not copy or re-permission it. It stays with Aiterm (UID 1000, Elegg), which already uses it with its ssh config; the parent only asks its status (RS11) and never holds the key.
- Claude Code's `${VAR}` expansion inside `--mcp-config` headers is the same mechanism local seats use in their config file; the first remote launch on the Mac confirms it.
