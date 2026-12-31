# Remote seats (C2 lifecycle, C7 capture)

Owner: Kiro (execution). Request: Trony, 2026-11-09 (F-SEAT-HOST, `remote-seat-plan-20261109.md`). **Owner ruling 2026-11-09 16:1x JST: ONE launch path.** Cross contracts: [terminals](../terminals/README.md) (`connection.target`, `watch`; Crust), Aiterm `agent_launch` with `terminal` + `cwd` (Elegg, next Aiterm release), seat launcher + seat credential (Molly, PR #793), members `launchContext` (Belota, #768), Throughline 0.17.0 `remote-ingest` / `remote-handoff-context` (Rivalin). P1 scope: the Owner's Mac + Claude Code.

A remote seat is the same BellTeam seat (same Bot, same session name, same delivery, same accounts logic) whose harness runs on the terminal named by `terminalId`. Its launch directory is the terminal-native `<workspaceRoot>/bots/<botId>` provisioned by Terminals (Owner ruling 2026-12-09 19:14 JST). Members derives and projects the same directory as `projectRoot` from the current terminal record. Execution launches it through **the same `agent_launch` call** as a local seat, adding the terminal target and folder. After the launch every call (`pty_send`, `pty_observe`, `pty_read`, `pty_key`, `claude_turn`, `agent_stop`, `pty_close`, the receipt's `wait_process`) is the same session call as a local seat. No routing, no bound port, no relay seat, no new queue, no second history writer.

## Function diagram

```mermaid
flowchart LR
  Conv[conversation durable receipt: queued original ID] -->|dispatch| Wake[execution wakeNow]
  Wake -->|member.terminalId empty| Launch[same agent_launch through the seat launcher]
  Wake -->|member.terminalId set| Prep[RemoteSeats.prepare]
  Prep -->|workspace terminalId, botId| Workspace[Terminals connection: provision Bot directory]
  Workspace -->|ready botDir.path and terminal revision / refusal| Prep
  D5[Recorded remote launch target] -->|same member and terminal: parent cwd for a fork| Prep
  Prep -->|target terminalId, memberId, resolved cwd, harness, workspace revision when provisioned| Term[terminals.connection.target]
  Term -->|terminal, cwd, accountOwner, codexHome for Codex (absent + codexHomeFallback when preparing failed: host CODEX_HOME) / not_started| Prep
  Prep -->|launchContext with held parent cwd for a fork| Members[members.launchContext]
  Members --> Context[Remote launch instructions]
  Context -->|Codex context over 64 KiB with a handoff| Budget[Measure a fresh composition without handoff; recompose with a UTF-8 bounded handoff]
  Context -->|"Codex remote seat, every launch (job-titles.md)"| Static["launchContext writeStatic:true: members writes the static layers to the terminal project AGENTS.md; only the dynamic part is sent"]
  Context -->|Context fits or launch has no Codex limit| Prep
  Budget --> Prep
  Prep -->|not a fork, after target: custom-rule hooks of the harness family, plus the shared hook for Claude| Hooks[connection.writeClaudeHooks / writeHarnessHooks: a failure is logged, the launch goes on]
  Prep -->|issue botId, sessionName, terminalId| Ingress[ingress.seatCredential]
  Prep -->|args + terminal, cwd, append_system_prompt, mcp_config; privateEnv names incl. CODEX_HOME when returned; claudeLogin if Owner terminal| Check[existing checkpoint again: lease, stop version, admission]
  Check --> Launch
  Launch -->|reveal credentialRef inside the launch call| Ingress
  Launch -->|stdin: launch, privateEnvNames, privateEnv| Seat[run-seat-aiterm-launch: env_vars = exactly the names]
  Seat --> Aiterm[Aiterm agent_launch with terminal]
  Aiterm -->|Exact Codex caller context input refusal before launch| Retry[Recompose without optional handoff; retry once with the same binding and credential]
  Retry --> Check
  Aiterm --> Mac[Terminal harness in resolved Bot directory, MCP over Aiterm reverse forward]
  Mac -->|Bearer seat credential| Ingress
  Term -->|watch reachable terminalId| Edge[RemoteSeats.available]
  Init["execution initialize (fresh body and engine handover; routes mapped before the first seat-turn read)"] -->|D5 remote launches: one target per terminalId, no harness = no C8| Warm[RemoteSeats.warm -> connection.target binding -> loadKey RS13]
  Warm -->|credential-load| Aiterm
  Edge -->|emitQueue botId| Conv
  Prep -->|not_started code, action| Notice[RemoteSeats.notices: botId -> launch notice]
  Launch -->|success clears| Notice
  Notice -->|transport.seatLaunch botId| DTO[Bot DTO seatLaunch -> Web/Apple member row]
  Aiterm -->|same receipts: wait_process, turn result, limit| Capture[existing completion path: history, current-work, accounts]
  Aiterm -->|SESSION_EXISTS on a prompt-free delivery wake| Reconnect["Observe the existing seat on the prepared remote route"]
  D5 -->|same Bot and target, saved launch ID when present| Reconnect
  Reconnect -->|live managed seat with matching harness| Reuse["Discard only the unused launch credential, keep the original launch time, retry delivery on the existing seat"]
  Reuse --> Capture
  Capture -->|remote session completed| C7[RemoteSeats.forward]
  C7 -->|aiterm-transcript-read as seat user| Aiterm
  C7 -->|throughline remote-ingest| TL[Throughline server store]
  TL -->|remote-handoff-context| Wake
```

## Ratchet hooks on a remote seat (rs03; F24, 2026-12-26)

Two hooks reach a terminal seat. The Owner's custom Prohibition Rules are judged on the server ([ratchet](../ratchet/README.md), F24): `remoteHooks(family)` of `integrations/ratchet/bin/bellteam-ratchet-remote.mjs` gives the native hooks of all five harness families (claude, codex, cursor, grok, antigravity). The internal host's shared-tools hook (diagram-first) stays Claude only.

```mermaid
flowchart LR
  P[RemoteSeats.prepare, not a fork] --> T[terminals.connection.target: prepares the folder and codex home]
  T --> W{family of args.harness}
  W -->|claude| C[writeClaudeHooks: shared ratchet-hook entry if E1 and shared exist, then remoteHooks claude]
  W -->|codex, cursor, grok, antigravity| H[writeHarnessHooks: harness + remoteHooks]
  P2[every prepare, forks too] --> F{terminal-side forward port P}
  F -->|remote route| R[route.url]
  F -->|terminal route, or remote ensure failed| E[Aiterm ensure_forward id = terminal.ref, to 127.0.0.1:seat port, no remote]
  R --> U[privateEnv BELLTEAM_RATCHET_URL = http://127.0.0.1:P/api/seat-mcp/ratchet]
  E --> U
  E -->|error, or no port| N[no variable: the hook warns that rules were not checked]
```

Claude: the hooks key of `<botDir>/.claude/settings.json` holds, in `PreToolUse`, the shared-tools entry (read from `/srv/bellteam/shared/tools/ratchet/current/harness-entries.json`, its container path replaced with `"<botDir.shared>/tools/ratchet-hook/bin/bellteam-ratchet.mjs"`, backslashes written as `/`) followed by the custom-rule entry. A public install (no E1 file or no shared folder) registers the custom-rule entry alone. The other families pass `remoteHooks(family)` unchanged to `writeHarnessHooks` ([terminals](../terminals/README.md) "Remote harness hooks"). The terminal user's global CLI settings are never touched.

`BELLTEAM_RATCHET_URL` carries the terminal-side port P only, never the container port: Aiterm rewrites MCP URLs, not environment values. Without P the variable is absent.

| State | Event | Next |
| --- | --- | --- |
| any | hooks written | the seat starts with them; the next launch replaces them (idempotent) |
| any | read, write or writer failure | one stderr line `BellTeam remote seat: ratchet hook not written: <botId>: <code>`; the seat starts; exit: the next launch writes again |
| no P | `ensure_forward` fails | one stderr line; the seat starts, its hook warns `[custom-rules-unavailable]`; exit: the next launch asks again |

Nothing is blocked by this step. Not verified on a real terminal: hook firing of every family. A `terminal`-route launch needs container Aiterm >= 0.70.191 for a first-time forward.

## Project rules file of a seat that left Codex (k1)

A Codex launch leaves the static layers in `<botDir>/AGENTS.md`. A later launch with another harness gets the rules in its launch context, so that file is a second, old copy that Cursor, Grok, Antigravity or Claude (through a `CLAUDE.md`) can read. The non-Codex launch removes it before `agent_launch`.

### Stale rules file: function

```mermaid
flowchart LR
  F1[members: name the line that marks a BellTeam-written file] --> F2[execution: decide a non-Codex launch of the own project removes the old file] --> F3[terminals: delete only a file holding the mark]
```

### Stale rules file: data flow

```mermaid
flowchart LR
  M[members.launchContext] -->|staticText, staticMark = the Bot ID line members renders into every composition of this Bot| P{RemoteSeats.prepare: not Codex, no forkCwd, staticMark present?}
  P -->|yes| R["try/catch: terminals.connection.removeInstructions terminalId, botId, containing = staticMark (new port, Terminals)"]
  R -->|regular file containing the mark| D[deleted]
  R -->|absent, or without the mark: a file the user wrote| K[left as it is]
  R -->|reason or thrown error| L[one stderr line, the launch goes on]
  D & K & L --> A[agent_launch]
  P -->|no| A
```

### Stale rules file: state

```mermaid
stateDiagram-v2
  [*] --> Absent
  Absent --> BellTeamWritten: Codex launch
  BellTeamWritten --> BellTeamWritten: Codex launch / removal fails / fork / restart
  BellTeamWritten --> Absent: non-Codex launch, removed
  UserWritten --> BellTeamWritten: Codex launch
  UserWritten --> UserWritten: non-Codex launch / fork / restart
```

| `<botDir>/AGENTS.md` | Codex launch (own project) | Non-Codex launch (no forkCwd) | Launch with forkCwd |
| --- | --- | --- | --- |
| absent | written | absent | unchanged |
| BellTeam-written (holds the mark) | replaced | removed; removal fails: stays, the next such launch tries again | unchanged |
| BellTeam-written, then edited by the user (still holds the mark) | replaced | removed with the edits (the mark decides) | unchanged |
| symlink, directory or file over 4 MiB | existing `writeInstructions` contract | left as it is | unchanged |
| user-written (no mark) | replaced (existing `writeInstructions` contract) | unchanged | unchanged |

No state is stored: the file content decides, so a body restart changes nothing. A members without `staticMark` or a parent without the port skips the step.

Release order: the Body (its members result validator, `src/members/protocol.mjs`, accepts an optional non-empty `staticMark`) ships before or with the members module; an older Body refuses the field and no remote seat would start.

Ports:

- `bots.launchContext` result, additive field `staticMark: string` on a remote member (Members owns the text; execution passes it through and never builds it). Contract: [members launchContext](../members/instructions.md).
- `terminals.connection.removeInstructions({terminalId, botId, containing})` → `{terminalId, botId, observedAt, reason, action?, removed?}`: the workspace layout, Git-repo guard, pinned target and node transport of `writeInstructions`; deletes only a regular file `<workspaceRoot>/bots/<botId>/AGENTS.md` whose text contains `containing` (non-empty); reasons, never throws. The remove mode has the 20 s limit of `layoutPass`; a timeout is one more reason. A symlink, a directory or a file over 4 MiB is left as it is. Contract: [terminals README](../terminals/README.md). Terminals keeps the final shape.

## Seat binding (execution-owned, existing identity)

**BELLTEAM_ROOT (remote-seat-approval-box-origin-20261218).** The Approval Box connector attaches `source.requester_bot_id` only when the seat env has both `BELLTEAM_ROOT` and `AITERM_SESSION_ID`; container seats inherit `BELLTEAM_ROOT=/srv/bellteam`, remote seats did not, so their cards fell to the 外部から tab. `RemoteSeats.prepare` now adds `BELLTEAM_ROOT` = the terminal's workspace root to `privateEnv` (names and values, like the git identity; not secret): the parent of `botDir.shared` from `connection.workspace`, else (a fork on its parent's cwd, which skips workspace) the parent of `<root>/bots/<botId>`. The split accepts `/` and `\\` so Mac (`/Users/u/BellTeam`), Linux (`/home/u/BellTeam`) and Windows (`C:\Users\u\BellTeam`) each give their native root. An old body without `workspace` and a legacy cwd outside `bots/` pass nothing (unchanged).

**Hold of a live seat (a443) never covers a hibernated record** (bug-ad25bad2bdce-r5): `AitermTransport` calls `RemoteSeats.holdLiveSeat` only for a live seat whose observed state is not `hibernated`; a hibernated remote seat takes `wake_hibernated` (state x event table in [delivery-details.md](../../delivery-details.md)).

Every remote launch passes `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in `privateEnv` so Claude Code Auto-Memory is disabled for the Bot process only, without modifying the terminal user's global CLI config or personal project memories.

| Field | Source | Notes |
| --- | --- | --- |
| `botId` | members | unchanged |
| `sessionName` | execution, today's rule | `bot-xxxx` or account seat `bot-xxxx-<1st\|2nd>-<base36>`; no terminal-specific scheme |
| `launchId` | launch receipt | 32 hex, today's `AITERM_AGENT_LAUNCH_ID` |
| `target` | `terminalId` + the actual launch `cwd` in D5, compared with the current Members `projectRoot` (`seatTarget(bot)`; `''` = local) | written into the existing launch record D5 (`execution-runtime-launches.json`: `{generation, capturedAt, harness, target, botId, launchId}`) for remote launches. Survives a body restart |
| `accountOwner` | terminals `connection.target` result at launch; terminals `registry.get` for delivery-time limit routing (no terminal I/O, read only when something is limited, audit F59; a parent without the registry port reads `target` as before) | `'owner'` = the Owner's 1st/2nd slots apply; anything else = the terminal's own Claude login |

In memory: `RemoteSeats.seats: Map<sessionName, {sessionName, botId, launchId, cursor}>`, a cache of the launch record (rebuilt from it after a body restart; the generation exchange hands the same Map over so the Throughline cursor survives it).

## Launch (`wakeNow` → `RemoteSeats.prepare` → `changeSession('agent_launch')`)

1. A nonempty `terminalId` selects remote launch even if Members cannot resolve its `projectRoot`. On a fresh launch, `terminals.connection.workspace({terminalId, botId})` provisions the layout and returns the ready `botDir.path` with its opaque `workspaceRevision`. Pass that pin to target resolution and any credential reload for this launch. If the terminal registry changes, the launch is refused before a new target can be combined with the old path. The existing terminal observer and queued-delivery drain resolve the workspace again. A missing terminal or workspace refusal stops before issuing the launch or its seat credential. When the parent does not yet expose `workspace`, the existing Terminals target validates the literal path from the profile. Then `terminals.connection.target({terminalId, memberId: botId, projectRoot: cwd, harness})` validates the native absolute path and returns `{terminal, cwd, accountOwner, codexHome?}`, including harness upkeep and (for `codex-cli` / `codex-machine`) preparation of `<workspaceRoot>/codex-home` without host `AGENTS.md` / `AGENTS.override.md`.
2. `bots.launchContext(botId, {sessionName, shortTermMemory, forkCwd?}, {membersLease})` → `{text, revision, staticText?, dynamicText?}`; members writes nothing for a remote member unless `writeStatic:true` is passed (below). `shortTermMemory` = `throughline remote-handoff-context --bot <botId> --json` on the server (empty when unavailable; the seat still starts). Aiterm accepts at most 64 KiB for Codex caller instructions, on both CLI and machine launches. On overflow with handoff memory, the same members port first composes the instructions without the handoff, then fills the remaining UTF-8 byte budget with the start of the handoff. The Owner, common and member instructions stay in the composition. If they leave no budget, a fitting composition without the handoff can launch. A base composition that exceeds the provider limit stays under the existing launch-refusal contract. For a Codex seat (CLI and machine) whenever members returns `staticText` (every launch of the seat's own project, so the file is never stale; a fork in another cwd keeps the single `text`, as members writes only the bot's own project file), execution calls again with `writeStatic: true`: members writes the static layers (global, job-title, bot) to `<workspaceRoot>/bots/<botId>/AGENTS.md` through `terminals.project.writeInstructions` and returns `{text: dynamicText, staticWritten: true}`; only that text is sent and the handoff trimming applies to the dynamic part. A write failure fails `launchContext` and the launch is not started (no partial context). A members without `staticText` keeps the behaviour above.
3. `ingress.seatCredential.issue({botId, sessionName, terminalId})` → `{url, credentialRef}` (url = `http://127.0.0.1:4183/api/seat-mcp`, `SEAT_FORWARD_UNAVAILABLE` 503 `effect: not_started` while the listener cannot bind, the same not-started code as a refused forward; Aiterm rewrites the origin to the reverse forward).
4. The transport's existing checkpoint (members lease, stop version, admission) runs again after these async steps.
5. The same `agent_launch` args plus `terminal`, `cwd` from the target result, `append_system_prompt = text`, `mcp_config = {<terminal product servers>, <user tools not named by one of them>, bellteam, call-bridge}` (order on a clash: see the MCP servers section below; user tools: one `{type:'http', url:'<url>/user/<name>'}` per user-global server of the harness from `ingress.userTools.list(botId)`, same headers; a list failure launches without them — [remote-user-tools.md](remote-user-tools.md) U4) with headers `Authorization: Bearer ${BELLTEAM_MCP_TOKEN}`, `X-Bellteam-Seat: ${AITERM_SESSION_ID}`, `X-Bellteam-Launch-Id: ${AITERM_AGENT_LAUNCH_ID}` (names only). Launch options add `privateEnv = {names: ['BELLTEAM_MCP_TOKEN', + 'CLAUDE_CODE_OAUTH_TOKEN' when the Owner's 2nd slot applies, + 'CODEX_HOME' when target returns codexHome], resolve}`. `AitermClient.call` resolves it (`seatCredential.reveal`) only inside the launch call and hands the seat launcher `privateEnvNames` + `privateEnv` on stdin (never argv, log or disk); the launcher forwards exactly those names as `env_vars` (no server PATH/HOME). The launcher still runs in the server member project; only a launch with `terminal` may have `cwd` ≠ that project. The launcher accepts a terminal `cwd` in either native absolute form (POSIX `/...` or Windows `X:\...`, `terminals/paths.mjs`); terminals already checked it against the terminal's real OS. A launcher refusal before `agent_launch` is issued (`SEAT_LAUNCH_IDENTITY` / `SEAT_LAUNCH_ARGUMENTS`) returns as `{error: {code, effect: 'not_started'}}` on stdout, so the caller keeps the code and revokes the seat credential; any later launcher failure stays an exit failure (`SEAT_PROCESS_FAILED`, outcome unknown). `reloadKey` also rejects with `TERMINAL_TARGET_CHANGED` if `fresh.codexHome !== codexHome`.
6. A returned Codex input refusal for the 64 KiB caller-context limit can retry once with the base Members instructions if the offered text was different and the base fits. With a members that returns `staticText` the static layers are already in the terminal file, so the retry sends the dynamic part without the handoff. The target, harness, credential and pre-launch admission checks stay the same. The session result log records the requested harness and caller-context UTF-8 byte count without logging instruction text or credentials. Receipt validated as today. Then `RemoteSeats.launched` caches `{botId, launchId}` and the launch record gets `target, botId, launchId`.

Every OS (Mac, Linux, Windows; Elegg/Crust 2026-11-10) uses this same launch with no per-OS branch: `cwd` is the terminal's native form (Windows `X:\...`) and passes through untouched, Aiterm picks the runtime from the terminal's actual platform, and a declared/actual mismatch is Aiterm's coded `TERMINAL_OS_MISMATCH` (a launch refusal, Launch notice). terminals' top-level `target.os` is read only for the Owner's login text (`loginAction`).

A credential issued for a launch that never issued `agent_launch` (or failed `not_started`/`not_issued`) is revoked with that issue's `credentialRef` (`seatCredential.revoke({sessionName, ref})`, RS04), keeping the running seat's token, `RemoteRoutes` entry, and user-tool hosts intact; once `agent_launch` succeeds, `seatCredential.activate({sessionName, ref})` marks the new token active, retires `prev`, and closes stale user-tool hosts (and `launched()` drops any older `remote` route only when the confirmed launch used legacy `terminal`). A seat close (`closed`, fork close) passes no `ref` and every token, route, and user-tool host of the name goes. Another seat of the same Bot under another name (account-slot move, #750/#756) is untouched until its own `pty_close`.

Wrong-target guard (kept): a remote member with no terminals/ingress ports (older parent) throws `TERMINALS_UNAVAILABLE`, `effect: not_started`. Protects: starting in the server folder. Exit: the next body start with the ports drains the same queued ID.

## Terminal products' and user tools' MCP servers across a resume (I4b, bug-remote-seat-user-tool-resume)

`target()` may return `mcpServers` (stdio definitions of KiteTab / agent-desktop / KiteRecall for claude-code, and for Codex / Grok / Cursor / Antigravity from Aiterm 0.70.193 on both the container and the terminal; [terminals README](../terminals/README.md) decides which). Execution does not look at the harness and adds no `replace` to them. On a name clash in `mcp_config` the order is (i5 Finding A): `bellteam` / `call-bridge` > the terminal's product server > the user tool served through the Body. A user tool is the server host's own definition, so sending it under a product's name would make the terminal seat drive the server's browser.

```mermaid
flowchart LR
  U[userTools.list names] -->|name not offered by the terminal| H[http seat url/user/name: runs on the server host]
  T[target mcpServers] -->|offered name, wins over a user tool| S[stdio: runs on the terminal]
  H --> C[mcp_config]
  S --> C
  B[bellteam, call-bridge: always win] --> C
```

A name the terminal does not offer (product not ready there) still comes from the user tool, as before. The set of names sent is unchanged by this order, so the resume rules below are unchanged; on the saved attempt the same order applies to the saved names.

A resume of a hibernated seat must name the same MCP servers as its launch, else Aiterm answers `AGENT_RESUME_CONFLICT` and the transport closes the record and starts fresh (the conversation is lost). Execution cannot tell before the launch whether Aiterm will resume, so the refusal is the signal.

The user tools' server names change too (the user adds or removes one, or `userTools.list` fails and the launch carries none), with the same refusal. Their definitions are BellTeam's own URLs (`<seat url>/user/<name>`, this launch's headers), so only the names are kept.

State (execution's runtime launch record, per session name), both written from the last accepted launch and kept across a Body restart:

| Field | Content | Record without the field |
| --- | --- | --- |
| `terminalMcp` | the `target()` definitions sent (`{}` when none; node paths and args only, no secrets) | `{}` |
| `userMcp` | the user-tool server names sent (`[]` when none) | this launch's names (unknown, so not replayed) |

Below, `current` / `saved` mean both sets together.

```mermaid
flowchart LR
  T[target mcpServers = current] --> L[agent_launch with current]
  L -->|accepted| R[record terminalMcp, userMcp = current]
  L -->|AGENT_RESUME_CONFLICT and saved differs from current| S[agent_launch again with saved]
  S -->|accepted| K[record terminalMcp, userMcp = saved]
  S -->|resume refusal| F[existing path: pty_close, fresh launch with current]
  L -->|resume refusal and saved equals current| F
  F -->|accepted| R
```

| State | Event | Effect | Next |
| --- | --- | --- | --- |
| first attempt (current) | accepted (fresh, or a resume with the same names) | record `current` | running |
| first attempt | `AGENT_RESUME_CONFLICT`, `saved` != `current` (by name set) | one more launch inside the same `launchWith` (so the key-reload and fresh-after-close launches are covered too), same args, `mcp_config` rebuilt with the saved names (terminal servers: current definition where the name still exists, saved definition otherwise; user tools: the URL built from the saved name); nothing was launched by the refusal | saved attempt |
| first attempt | `AGENT_RESUME_CONFLICT` with the same names, or `AGENT_RESUME_UNCONFIRMED` / `AGENT_RESUME_FAILED` | unchanged existing handling (no second attempt: a failed resume did start the CLI) | existing |
| list fails (`userTools.list`) | the session has a record | the current user names are the saved `userMcp`, not none: a resume matches at once and a fresh launch keeps its tools (their URLs do not depend on the list). No record: none | first attempt |
| saved attempt | accepted | record what was sent; the seat gets the new set at its next fresh launch | running |
| saved attempt | resume refusal | the refusal had another cause (model, settings): existing handling, whose fresh launch sends `current` | existing |
| any | other error | unchanged existing handling; the record is not written | existing |

The record is written from the arguments of the accepted launch, `{}` included, on every remote launch. Known limit: when `agent_launch` gets no answer but the seat did start, the record keeps the older names, and the conversation is lost only if the tool set changes again before the next resume.

Removal condition: every supported terminal runs Aiterm 0.70.193 or later (it keeps the seat's saved names itself), then the second attempt and `terminalMcp` / `userMcp` are removed, provided that release also keeps the names of header-carrying (user-tool) servers.

Self-exit: at most one extra attempt per launch; there is no latched state. A fork is a fresh launch and sends `current`. A tool the user adds reaches a hibernated seat at its next fresh launch, not at a resume. Local seats have no `target()` and are unchanged. A saved definition whose binary was removed, or a saved user tool that the user deleted, leaves the resumed seat with one server that does not connect; the next fresh launch drops it.

## Terminal key set from the app (R13, Aiterm 0.67.0; ruling 2026-11-09 17:3x)

A terminal whose SSH key was set from the app has no native key in Aiterm. Its `connection.target` value carries `terminal.credential = {handle, revision}` (Mika's opaque handle, Crust #811) instead of `credentialRevision`. Before `agent_launch`, `RemoteSeats.loadKey` asks the parent to load it:

```text
ports.ingress.seatCredential.loadTerminalKey({terminalId, memberId: botId, ref: terminal.ref, handle, revision})
  -> aiterm.credential-load.v1 {accepted: true, ref, handle, revision}
```

- Terminal keys through the 認証仲介 module's ssh agent (Owner ruling 2026-11-28;): for the three terminals `fox-windows`, `macbook`, `rabbit-linux` no key is loaded anywhere. `createTerminalKeyHolder` (`src/terminal-key-holder.mjs`) runs ONE long-lived `auth ssh fox,macbook,rabbit -- /bin/sh -c <holder script> terminal-key-holder /tmp/bellteam-terminals/agent/module.sock` as the seat user from the operator Bot's folder (grants "sshkey fox|macbook|rabbit sign", Sakura; standing, no TTL). The module serves an agent on `/dev/shm/auth-XXXX/agent.sock` while the command runs; the script repoints the one stable symlink at it and removes it on exit while it is still its own. The port the terminals core reads is `{owns(terminalId), available(terminalId), agentSocket(terminalId)}`: `owns` is true for those three only (anything else stays on usage), `available` = the agent lists that terminal's key (`ssh-add -l` on the stable path, shared by concurrent callers, cached 15 s, 3 s while empty; never throws), `agentSocket` = the stable path (the `identity_agent` of every pinned remote call and of the forward keeper, which never re-reads a path). `loadTerminalKey` for an owned terminal loads nothing: it answers an accepted receipt (`source: 'module-agent'`) when the agent lists the key, else `CREDENTIAL_UNAVAILABLE`.

```mermaid
flowchart LR
  Body["body start: createApplicationServices"] -->|"start(), supervise"| Holder["auth ssh fox,macbook,rabbit -- holder script&lt;br/&gt;(seat uid, operator Bot folder)"]
  Holder --> Mod["認証仲介 module (grant, audit)"]
  Mod -->|"agent.sock on /dev/shm"| Holder
  Holder -->|"ln -sf, atomic"| Link["/tmp/bellteam-terminals/agent/module.sock"]
  Terminals["terminals core"] -->|"available / agentSocket (per call)"| Port["terminal key holder port"]
  Port -.->|"ssh-add -l on the link"| Link
  Terminals -->|"remote.ssh.identity_agent = the link"| Aiterm["Aiterm pinned calls + keeper (forward id module-&lt;terminalId&gt;)"]
  Aiterm -->|"ssh"| Link
```

Protects the keys: they exist only inside the module and the agent it serves; the parent, Aiterm and every file never hold one. The holder starts with the body (`createApplicationServices`), and its script first makes the link's folder (a fresh container has no `/tmp/bellteam-terminals`; found on Z238, the first start failed on `ln`). Self-exit: a holder that exits (module restart does not end it; a container restart does) is started again with a 2 s to 30 s backoff and nothing waits for a person; while it is down `available` is false and the launch is `CREDENTIAL_UNAVAILABLE` until it is back.
- Molly #813: the parent resolves the handle through Mika (`purpose: terminal.ssh`, expected revision) and pipes the raw key to `aiterm-remote-terminal credential-load --ref R --terminal-id ID --handle UUID --revision N --purpose ssh-key` on stdin as UID1000. Execution never holds the value; it never lands on disk, argv, env, logs, MCP arguments or the PTY.
- A receipt that is not `accepted` for the same handle/revision, or any error (binding error code, `TERMINAL_KEY_LOAD_UNAVAILABLE`, `TERMINAL_KEY_LOAD_INVALID`, `CREDENTIAL_UNAVAILABLE`, Mika's stale revision), is `CREDENTIAL_UNAVAILABLE` (`not_started`); `loadKey`'s caller arms terminals' observer, and Mika's availability event (terminals `onCredentialEvent`) drains the wait.
- Native-key terminals (`credentialRevision`, no `credential`) are unchanged: no load.
- Body restart (2026-11-11, Trony re-failure): the loaded key lives only in Aiterm's private agent under the container's `/tmp`, so every body restart drops it, and Aiterm's forward keeper (R12) waits for `credential-load` before it can rebuild the seat MCP route; until then every running seat on that terminal has no BellTeam/call-bridge MCP. Before this fix nothing reloaded the key until the first launch or refused session call on that terminal (08:01 -> 08:07 JST on 2026-11-11; 04:51 -> 08:08 on 0.70.9). Now `control('initialize')` (of a fresh body, and since bug-39f23a1d88ed-r46 also of an engine handover: the key agent survives a handover but the remote route map is not exported) calls `RemoteSeats.warm(launches)`: one `connection.target` per `terminalId` found in the D5 record's remote launches (its `botId`, the recorded folder), with no harness, so terminals runs no C8 maintenance or login check (terminals README: "any other harness runs no C8") and returns the current validated binding; then RS13 `loadKey`. A logged-out CLI therefore never keeps the key out; the launch path keeps its C8 contract unchanged. So the key is loaded right after execution start and the keeper holds the forward within its next 60 s check. Failures are swallowed there (`target()` already arms terminals' observer); over-retained closed launches load a key Aiterm releases again after its idle grace. Residual window: body start -> execution init -> keeper tick (<= 60 s), Aiterm's part.
- `CREDENTIAL_NOT_LOADED` / `CREDENTIAL_REVISION_STALE` from Aiterm (agent removed after the last seat, host restart, a new key revision) are not delivery failures: on `agent_launch`, `wakeNow` loads again (fresh `connection.target`), reruns the existing checkpoint (members lease, stop version, admission) after that async reload, and launches once more only when the fresh target keeps the same intent (same `accountOwner`, `cwd`, binding `ref` and host target; only credential/trust revisions may differ). Otherwise the prepared login/options (the Owner's 2nd login is decided by `accountOwner`) would be mixed with another target, so it is `TERMINAL_TARGET_CHANGED` (`not_started`, credential revoked, terminals' observer drains it and the next wake prepares afresh); on a session call of a held remote seat, `RemoteSeats.route` reloads for that seat's terminal and issues the same call once more (`route` reads the code from Aiterm >= 0.70.5's `result._meta["aiterm/error_code"]` = `{schema: 'aiterm.error-code.v1', code}` (reason only, never the effect; `AitermClient.call` keeps it as `error.aitermErrorCode`), else from the returned text `aiterm: CODE: ...`, which stays while a 0.70.4 container relay drops `_meta`; before 2026-11-10 it read only `error.code`, so after a body swap — container restart, key agent gone — the restart's `pty_close` of a live Mac seat failed and the seat was not replaced) (Aiterm refuses before contacting the terminal, so nothing was sent). A second refusal is returned as is.

## Seat MCP route across a body restart (2026-11-13, Trony re-failure)

A remote seat outlives the body. Its CLI reaches BellTeam through four parts, and each of them is lost or changed by a body restart. The seat keeps its tools only when all four come back without a new launch:

```mermaid
flowchart LR
  CLI["seat CLI on the terminal<br/>(MCP client, holds no stream: SM09)"] -->|"POST, Bearer seat credential"| Port["terminal 127.0.0.1:P<br/>(Aiterm ssh -R, R12 keeper)"]
  Port -->|reverse forward| Listener["body 127.0.0.1:4183<br/>(remote seat listener, RS05)"]
  Listener -->|verify| Cred[("seat-credentials.json<br/>hash per session name")]
  Listener --> SeatMcp["seat MCP sessions<br/>(memory, SM01-SM03)"]
  Init["execution initialize (fresh body and engine handover)"] -->|"warm: credential-load per recorded terminal"| Key["Aiterm key agent<br/>(container /tmp)"]
  Key --> Port
```

| Part | Lost at a body restart | Comes back by | Owner |
| --- | --- | --- | --- |
| Key agent | yes (container `/tmp`) | `RemoteSeats.warm` at `control('initialize')` (R13 "Body restart") | execution |
| Forward `P` | yes (the keeper's ssh dies with the container; the terminal port refuses) | Aiterm's keeper after the key is loaded, same `P` | Aiterm |
| Listener 4183 | yes | the runtime binds it at start; `ensureFor` retries (RS01/RS05) | integration |
| Credential | no (hash on disk) | nothing to do | integration |
| Seat MCP session | yes (memory) | the seat's next POST gets 404 and its CLI initializes again (SM03) | integration |
| CLI connection | not lost: the entrance holds no stream, so the CLI has nothing to see dropping (SM09) | nothing to do; calls made while the port refuses fail one by one | integration |

Common root of the body-restart failures (11/10 forward port dead, 11/11 tools lost, 11/12-13 Neon and Anis): the entrance on the terminal is away for longer than the seat CLI keeps reconnecting, and a CLI that gave up never asks again in that conversation. The earlier repairs shortened the outage (warm, keeper lock), which cannot get it under the CLI's budget (Claude Code: 5 attempts, about 31 s; a body swap keeps the port away for about a minute). From 2026-11-12 the seat MCP held a GET stream per session, so every seat noticed the outage at once, also while idle. The route above therefore has no part whose loss the CLI can observe as a dropped connection.

Not this route: `BELLTEAM_SEAT_UNRESOLVED` is the listener's answer to a bearer it cannot verify. A seat that probes its own endpoint by hand sends the config file's literal `Bearer ${BELLTEAM_MCP_TOKEN}` and always gets it; it does not show a lost credential (Neon 2026-11-12: the row was intact, the CLI had dropped the server).

Two-phase credential lifecycle (#3215/#3216/#3217): `RemoteSeats.prepare` issues a new credential while keeping the running seat's token as `prev` (RS02) and never drops the session's `RemoteRoutes` entry or user-tool hosts before `agent_launch` succeeds. A refused or aborted launch revokes only its own `ref` (`revoke({sessionName, ref})`, RS04), a timed-out `TERMINAL_UNRESPONSIVE` launch keeps both the new token and `prev` valid, and a confirmed launch calls `activate({sessionName, ref})` to promote the new token and retire `prev`.

## Resume after the route came back (t29, 2026-11-13; Owner go on K-3T7HF8; Aiterm 0.70.41 E8/E9)

A remote seat whose CLI gave up on the BellTeam MCP while the entrance was away never asks again in that conversation (see
above). It is brought back by resuming the same conversation, which connects MCP at startup. One rule covers a body swap and a
route lost outside a swap, because both rebuild the terminal's forward.

```mermaid
flowchart LR
  Poll["SeatTurns poll: seat_turns row of a terminal-bound seat"] -->|"route_since (E9: forward keeper ready_at, null while not ready)"| Rule{"route_since later than the seat's launch (D5 capturedAt)<br/>AND seat MCP not seen since route_since (SM10)<br/>AND harness claude-code / codex-cli"}
  Rule -->|no| Keep[leave the seat]
  Rule -->|"yes, AI turn running or BellTeam work in flight"| Wait[next poll after the turn ends]
  Rule -->|"yes, idle"| Resume["transport.resumeRemoteSeat: memberOperation + configurationChanges.track<br/>pty_close {hibernate:true} -> wake (same session name)"]
  Resume -->|"prepare issues a fresh seat credential; agent_launch + terminal + cwd + env_vars (E8: the launch's values)"| Seat[same conversation, MCP connects at startup]
  Seat -->|"recordRuntimeLaunch: capturedAt = now > route_since"| Keep
  Resume -->|"AGENT_BUSY / AGENT_HIBERNATE_UNAVAILABLE (Aiterm answered, seat untouched)"| Turn["hold until the seat's next turn: a poll that sees the Bot not idle re-arms it; not reported (designed hold, 829de1dc)"]
  Turn -->|"Bot was seen working, now idle"| Rule
  Resume -->|"close hit the 60 s MCP timeout (-32001, no Aiterm answer)"| Read["read the seat once: pty_observe {session_id}"]
  Read -->|"state hibernated (Aiterm's lifecycle: the close finished)"| Woken
  Read -->|"exists:true, pane alive, no hibernated state (the seat stayed open)"| Later
  Read -->|"read failed or invalid, or still stopping (state unknown, reason agent_stopping)"| Quiet["retry after 60 s, no diagnostic yet (state unknown)"]
  Quiet --> Rule
  Resume -->|"close failed (any other code, transient, unclassified)"| Later["retry the resume after 60 s; one REMOTE_SEAT_RESUME_REFUSED diagnostic per route"]
  Later --> Rule
  Resume -->|"close ok, wake failed"| Woken["record per session {closedAt, retryAt}: drives the retry without the seat_turns row"]
  Woken -->|"60 s later, Bot idle: wake only (no second close)"| Seat
  Woken -->|"any launch after closedAt (ordinary wake, restart)"| Keep
```

| Contact | Contract |
| --- | --- |
| Trigger | Every poll that reads a terminal-bound row with `route_since` (Aiterm >= 0.70.41 on body and terminal). Older Aiterm sends no `route_since`: nothing happens (today's behaviour). Local seats have none. |
| Launch time | D5 `execution-runtime-launches.json` `capturedAt` of that session, written at every launch and resume, so it survives a body restart. No record = no resume (the seat was not launched by this execution). |
| Seen | `ports.ingress.seatMcp.seen(sessionName)` (SM10, ms, memory; empty after a body restart). A seat whose CLI reached the seat MCP after `route_since` kept its tools: no resume. An older parent without the port: the rule is off (no seen fact; resuming every seat would be wrong, Molly 11/13), so the body with SM10 and this execution may ship in either order. |
| Idle | `isIdle` (no BellTeam job) AND `currentTurn` idle AND no configuration change in flight. A working seat waits for a later poll after its turn; nothing interrupts it. |
| Resume | `pty_close {hibernate:true}` keeps the conversation; `wake` launches the same session name through the ordinary path (prepare -> fresh credential, so the running CLI never keeps a token the store forgot; Known limit above is closed for this path). Aiterm 0.70.41 resumes the hibernated seat with this launch's secret values and rewrites its caller MCP file to the current forward port. |
| Close timeout (a401b, BugHub 829de1dc, Anchor NOT COMPLETE 2026-11-18, Trony ruling) | The 60 s MCP request limit is not lengthened. A timed-out `pty_close {hibernate:true}` is an unknown outcome, not a refusal: Aiterm kept closing (Bay, fox-windows, 2026-11-18 00:00Z: the lifecycle record says hibernated 1.05 s after the report). BellTeam reads the seat once with `pty_observe`. Only Aiterm's lifecycle state `hibernated` (`pty_observe`: `exists:true`, `state:"hibernated"`, `pane_alive:false`) proves the close finished: no diagnostic, the flow goes on to the wake with `closedAt` set (the same record as a close that returned). `exists:false` or `pane_alive:false` alone prove nothing (they also appear while Aiterm is still stopping, `state:"unknown"`, reason `agent_stopping`). A seat that is plainly open (`exists:true`, pane alive, `state` not `hibernated`/`unknown`) files the diagnostic as for any failed close, with `seat=open` added to its `diagnostic_log`. Any other read (failed, invalid, still stopping) proves nothing: no diagnostic now, the retry after 60 s asks again (one report per route is kept for the first proven failure). Aiterm keeps closing after the client gave up (Elegg, 0.70.72 source: no cancellation reaches the handler); a second close behind a finished one answers `AGENT_HIBERNATE_UNAVAILABLE` (`observation_unconfirmed`), which the designed hold above already treats as "seat answered, wait for its next turn", so the retry never double-closes. Why the close takes about 60 s on Windows (Elegg, estimate): hibernate force-stops the process tree, `TERM`/`HUP` do not end a ConPTY console process (5 s grace each), and each signal starts heavy `pwsh` reads; no 60 s bound exists in Aiterm, the 60 s is BellTeam's SDK request wait. Same class as the designed-hold correction (#1564): a success is no longer reported as a failure. The delivery recovery `close_and_wake` (local or remote, [delivery-details](../../delivery-details.md)) does the same one read when its hibernate close goes unanswered: `hibernated` wakes the seat and sends once; anything else fails the delivery with nothing typed (BugHub 8c23f7cd r4). |
| Failures | No give-up. `AGENT_BUSY` and `AGENT_HIBERNATE_UNAVAILABLE` (read from `_meta["aiterm/error_code"]`) are answers about the seat itself (background work Aiterm will not kill, no resume recipe for this launch); asking again on the next poll gets the same answer, so the close is held until the seat's next turn: a poll that sees the Bot not idle (BellTeam job or a running turn) re-arms it for the next idle poll. This hold is the designed path and leaves on its own, so it files no diagnostic (2026-11-15, BugHub 829de1dc: every body restart gives each remote seat a new route, and the report reopened the case each time). Before 2026-11-13 AGENT_BUSY was retried on every idle poll, which closed an idle seat with MCP helper processes every ~5 s for ever (Rapi bot-ed14f4f7 on the Mac, `background_work_or_unknown`). A terminal that is not reachable (the reachability codes of remote-seats.mjs: `TERMINAL_UNAVAILABLE`, `UNREACHABLE`, `CREDENTIAL_*` …) is the designed wait too: retried after 60 s, no diagnostic (BugHub 829de1dc, 2026-12-09: `stage=wake reason=TERMINAL_UNAVAILABLE`; the reachability notice already tells the Owner). Any other failure (refusal, transient, unclassified): retried after 60 s while the rule still holds, one `REMOTE_SEAT_RESUME_REFUSED` diagnostic per route and stage (module `execution`, detail only in `diagnostic_log` = `bot=<id> stage=close|wake reason=<Aiterm error code or none> message=<first 300 chars>`; registered by the diagnostics module). If `pty_close` succeeded and `wake` failed, the seat is hibernated and its row may be gone, so a per-session record `{closedAt, retryAt}` (memory) drives a wake-only retry every 60 s while the Bot is idle. |
| Harness | grok / cursor have no resume: untouched. |
| Self-exit | The turn hold (named protection: Aiterm's own refusal to kill background work or a seat it cannot resume; BellTeam does not hammer it) ends when the seat runs a turn (any delivery or its own turn), when any launch moves `capturedAt` past `route_since`, or when the forward is rebuilt (new `route_since` = new key). Otherwise no guard: the resumed launch moves `capturedAt` past `route_since`, so the rule is false on the next poll. The wake record ends when our wake succeeds or when any launch of that session (ordinary wake on a delivery, explicit restart) records a `capturedAt` after `closedAt`. A body restart empties both maps: a seat left hibernated then wakes by the ordinary wake of its next delivery; a seat with a row is judged by the rule again. |

## Code Mode for every Claude seat (a442b, Tronie rulings a442b1 / a442b2, 2026-11-19)

One switch, one place: `AitermTransport.wakeNow` (main seat) and `forkInquiry` (fork seat) add `settings_env: {CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1'}` to the `agent_launch` args when the harness is `claude-code` (Aiterm >= 0.70.76 writes it into the per-launch `claude-settings.json` env on every machine and keeps it in the resume template, so a resume keeps Code Mode). Local and remote seats use the same args; no per-machine or per-seat switch and no hand edit of any settings file. Other harnesses get nothing.

```mermaid
stateDiagram-v2
  [*] --> Launch: agent_launch + settings_env
  Launch --> Seat: accepted (banner shows Code Mode)
  Launch --> Fallback: REMOTE_AITERM_TOO_OLD (terminal Aiterm < 0.70.76) or AGENT_STARTUP_BLOCKED (Code Mode first-start confirm)
  Fallback --> Seat: ONE more agent_launch without settings_env (no loop) + launch notice CODE_MODE_SKIPPED
  Fallback --> Failed: the second launch also refused: the ordinary launch failure
```

Protects: a remote seat must not stop launching because its terminal lacks the newer Aiterm or has not answered Code Mode's one-time confirm (give-up-is-a-guard). `launchWithCodeMode` is the only place that reads the two refusal names (the error code, `aitermErrorCode`, `launchRefusal.code` or the message). The credential of the first launch is reused: Aiterm refuses before any value is sent (too old) or closed the seat it created itself (blocked). Self-exit: the notice (`RemoteSeats.codeModeSkipped`: names the terminal and the one step, update Aiterm or answer the Code Mode screen once) is cleared by the next successful launch (`RemoteSeats.launched`), and that launch carries `settings_env` again. Elegg's a442h (Aiterm answers exactly that confirm when this `settings_env` was passed) removes the second cause with no change here.

## Claude machine mode (a471, Tronie plan contracts 1-3 and ruling, 2026-11-20)

Plan: /srv/bellteam/bots/bot-7b140b27/docs/plan_claude-machine-interface-20261120.md. The unmodified `claude` runs as `claude -p` with JSON lines (Aiterm's Claude adapter, Elegg). BellTeam does not read the stream and adds no second transport: delivery, steer, turn end, wake, hibernate, restart and account failover are the same calls in both modes.

One switch, one place: `claudeLaunch(harness)` in `src/aiterm-transport.mjs`, used by `AitermTransport.wakeNow` (main seat, also every wake) and `forkInquiry` (fork seat). It returns Code Mode's `settings_env` as before (kept in the resume recipe, so a later TUI wake still has it) and, for every Claude seat (a471-all-container, Owner 2026-11-21 09:29 JST: all container seats and the Mac, fox and rabbit seats), `harness: 'claude-machine'` in place of `claude-code` (Owner 2026-11-20 21:0x JST, plan ruling 14; Elegg a471-harness-split: machine mode is its own Aiterm harness, 機械Claude, a new value of `agent_launch`'s harness enum; the earlier `interface` argument is removed in aiterm-mcp 0.70.85 and is not used any more). The member's harness stays `claude` (`HARNESS: claude -> claude-code`: same login, install, apps, member data); only the value of the launch call differs, and every other argument is the same. A wake of a hibernated or vanished seat that names a harness takes that harness with the same session id (cross-mode wake, either way). The step-1 selector `MACHINE_TEST_SEATS` is deleted: the harness is on every Claude launch, local and remote, with the same args and no per-seat or per-machine switch. The seat always starts: `launchWithMachine` falls back once to `claude-code` with the `MACHINE_MODE_SKIPPED` notice when Aiterm refuses (a terminal below 0.70.85, `AGENT_MACHINE_UNAVAILABLE`, `AGENT_HARNESS_UNAVAILABLE`).

Receipts and rows of a `claude-machine` seat (agent_launch result, pty_list rows, pty_observe, dispatch and steer receipts) carry `harness: 'claude-machine'`; BellTeam's own records keep the member's `claude-code` (`seatHarnesses`, runtime launch record, current work targets), and every validator of an Aiterm value reads `claude-machine` as `claude-code` (`baseHarness`, one function in `agent-launch-error.mjs`: the seat rows of current work, the goal result's `harness` (the native goal's own `kind` stays `claude-code`, Elegg), launch errors, the limit-end rows and the `agent_configure` result, whose `provider` stays `claude`). A resume of a previously active seat (`resumePreviouslyActive`) names the harness its launch record says (`machine: true` -> `claude-machine`), so a restart never changes the mode of a seat. If the Aiterm does not list the harness (`AGENT_HARNESS_UNAVAILABLE`, a body newer than its Aiterm), the resume answers the typed `RESUME_CAPABILITY_UNAVAILABLE` like any resume Aiterm cannot do, and the existing fresh continuation wakes the seat through the one fallback above (TUI, notice).

```mermaid
stateDiagram-v2
  [*] --> Probe: agent_launch with harness claude-machine (selector seat only)
  Probe --> Fallback: the Aiterm in the container does not list claude-machine in agent_launch's harness enum (AGENT_HARNESS_UNAVAILABLE, nothing was sent)
  Probe --> Launch: listed
  Launch --> Machine: accepted, receipt harness is claude-machine
  Launch --> Fallback: REMOTE_AITERM_TOO_OLD (terminal below 0.70.85, raised before anything is sent) or AGENT_MACHINE_UNAVAILABLE (the CLI did not come up in machine mode, Aiterm closed the half-made session)
  Launch --> NotMachine: accepted but the receipt harness is not claude-machine
  Fallback --> Tui: ONE more agent_launch with harness claude-code (its own single Code Mode fallback applies) + notice MACHINE_MODE_SKIPPED
  NotMachine --> Tui: no relaunch (the seat is up); notice MACHINE_MODE_SKIPPED
  Fallback --> Failed: the second launch also refused: the ordinary launch failure
  Machine --> [*]: launch record machine true
  Tui --> [*]: launch record without machine
```

Protects: a seat must not stop launching because of the new mode (give-up-is-a-guard). `launchWithMachine` is the only place that reads the three refusal names (error code, `aitermErrorCode`, `launchRefusal.code` or the message). The probe is `AitermClient.call`'s, as for `fork_from` and `require_existing_resume`: one `tools/list` read of the container's Aiterm, the answer decides before anything is sent (an older local Aiterm would fail the call with an MCP validation error on `harness`, with no Aiterm code, so BellTeam asks the schema instead of guessing from that error). Self-exit: the notice is cleared by the next machine launch that Aiterm confirms (`machineNotices` for a local seat, `RemoteSeats` notices for a terminal seat; both are read by `seatLaunch`), and that launch asks for the machine harness again. The receipt is the truth about the mode: `structuredContent.harness: 'claude-machine'` of the launch result. The launch record (`runtime-launches.json`) carries `machine: true` only for a seat Aiterm confirmed; the Bot screen view reads it (screen-observation.md). A live or hibernated seat is never closed to change mode (contract 4).

A pending AskUserQuestion of a machine seat and the whole stream of a machine seat are relayed to the conversation as data and answered from there: [machine-stream.md](machine-stream.md).

Not in BellTeam: the minimum Aiterm version (the harness `claude-machine` needs aiterm-mcp 0.70.85 on a remote terminal, `stream_read` / `stream_send` keep their 0.70.84 gate; Aiterm's constants: a terminal below refuses with `REMOTE_AITERM_TOO_OLD` by name, the container's own Aiterm below it does not list the harness, which the probe shows, so BellTeam keeps no version constant of its own; 0.70.82 to 0.70.84 are the removed `interface` form and are never used), Code Mode inside machine mode (not available in `-p`: the test seat loses it while it runs machine), usage-limit mapping (`rate_limited` as today), asyncRewake and Stop-hook order (Aiterm).

## Reading an image the remote seat saved (a521-exec-image-read, N102 / Elegg, Aiterm 0.70.97 `image_read`)

Outbound half of seat images: a remote seat's `sendmessage` names an image file on its own terminal; conversation asks execution for the bytes (`runtime.image.read`, N102), execution reads them through Aiterm. Execution only reads: no wake, no relaunch, no delivery, nothing is stored; a missing or closed seat fails at once.

```mermaid
flowchart LR
  Conv["conversation: runtime.image.read(bot, path)"] -->|"dispatch transport.readSeatImage(bot, path, maxBytes)"| RS["AitermTransport.readSeatImage"]
  RS -->|"image_read({session_id, path, offset, length 6 MiB}) until total_bytes"| Aiterm["Aiterm: the seat's terminal"]
  Aiterm -->|"structuredContent {chunk_base64, offset, total_bytes, sha256}"| RS
  RS -->|"Buffer (whole sha256 checked, size <= maxBytes)"| Conv
  RS -->|"Error(code), mapped below"| Conv
```

| Aiterm answer | `readSeatImage` throws |
| --- | --- |
| `IMAGE_NOT_FOUND` | `IMAGE_FILE_NOT_FOUND` |
| `IMAGE_TOO_LARGE`, or `total_bytes` over `maxBytes` (checked on the first chunk, before more is read) | `IMAGE_FILE_TOO_LARGE` |
| `IMAGE_NOT_AN_IMAGE`, `IMAGE_PATH_INVALID` | `IMAGE_FILE_INVALID` |
| `IMAGE_PATH_NOT_ALLOWED` | `IMAGE_PATH_NOT_ALLOWED` |
| no session for the Bot, a closed seat or terminal, an Aiterm without `image_read`, any other error, a chunk that does not continue the read (offset, total or sha256 changed, empty chunk) | `IMAGE_REMOTE_READ_UNAVAILABLE` |
| the assembled bytes do not match the first chunk's `sha256` | `IMAGE_REMOTE_READ_UNAVAILABLE` |

Data: nothing is kept. The bytes live in the returned Buffer only (one MCP result stays under 10 MiB, so each call asks for at most 6 MiB). Not a guard: nothing is refused that Aiterm would deliver except past `maxBytes`, which the caller names (25 MiB); the call ends by itself (loop ends at `total_bytes`, every error is thrown). Cross-contract with conversation (N102): the method is absent on an engine without it, and the caller then keeps `IMAGE_REMOTE_READ_UNAVAILABLE`.

## Delivery wake finds an existing remote seat

On a prompt-free delivery wake, Aiterm's `SESSION_EXISTS` means the terminal already has that name. Execution reads the seat with `pty_observe` on the explicit prepared remote route. It resumes delivery when the saved D5 record names the same Bot, session, terminal and directory, the read confirms a live managed seat of the same base harness, and any saved launch ID agrees. Records made by older releases can lack a launch ID. The observation then supplies it. Execution revokes only the fresh credential reference issued for the rejected launch. Accepted reuse publishes the observed route, preserves the original D5 launch time, and continues through the ordinary send path and its admission checks. A different binding, an unmanaged pane or a send whose input may already have started keeps the original outcome and the existing routing entries.

## Target revision (member terminal/folder change)

Member updates reach the registry by two paths: the HTTP profile PATCH (`administration.update`) and members' MCP `update_bot`/`update_self`, which saves `terminalId`/`projectRoot` straight to the registry without execution. The delivery is the boundary both share, so the move is in `dispatch` (before the send): when the launch record's `target` of the current session differs from `seatTarget(bot)` now (terminal or folder revision, or local ↔ remote), `dispatch` observes the seat; a seat that is idle and not in use (rules-relaunch.md "Seat in use"), or absent, is closed (`pty_close`; a remote close revokes its credential) and woken on the new target through the existing `memberOperation` + `wake`, then the message is sent there. A seat whose turn is running keeps today's delivery (the same rule as the wake-first recovery: never close a running turn); the next delivery moves it. No record (launched before records existed) = unchanged. Account-slot seats on an unchanged target are not touched.

An edit to the terminal's `workspaceRoot` changes the current Members projection and uses this same idle boundary. D5 retains the actual directory of each launch. Existing session operations and key warm/reload use the recorded binding. A fork of a parent still on the same terminal uses the parent's recorded cwd. Members compares it with the current workspace and provides member-docs MCP guidance when the parent still uses a legacy checkout. Without a matching record, normal workspace resolution and Aiterm parent validation apply.

## Pending delivery while the terminal is away (Owner ruling 2026-11-09 13:38)

```mermaid
stateDiagram-v2
  [*] --> Queued: conversation saved original ID
  Queued --> Preparing: drain -> wakeNow
  Preparing --> Launched: target + context + credential + agent_launch ready
  Preparing --> Failed: not_started (terminals / members / ingress / Aiterm terminal codes): onStatus failed + remote-seat not-started proof
  Preparing --> Failed: agent_launch ended in the 60 s MCP request limit (-32001) -> TERMINAL_UNRESPONSIVE (prompt-free launch: nothing typed)
  Failed --> Queued: durable receipt sees the proof bound to this deliveryId + target (integration message-receipt.md)
  Launched --> Delivered: pty_send accepted (same ID once)
  Queued --> Preparing: terminals watch reachable -> RemoteSeats.available -> emitQueue(botId) -> drain
  Queued --> Preparing: next drain of the member's queue (its next delivery or launch; Claude auth not ready / Aiterm launch refusal)
  Delivered --> Delivered: lost SSH is not a seat end; calls by session reconnect (Aiterm)
```

Not-started codes and their exits. The delivery does call `onStatus('failed')` (history shows the attempt) and rejects; the error carries the remote-seat not-started proof below, and the durable receipt (Molly, integration) turns the same ID back to `queued` only on that proof. No timer, no AI polling, no new queue, no immediate wake: the exit column is what drains it again.

| Codes | Raised by | Exit |
| --- | --- | --- |
| `FOLDER_INSIDE_GIT_REPO`, `FOLDER_MISSING`, `FOLDER_NOT_DIRECTORY`, `FOLDER_NOT_WRITABLE`, `FOLDER_NOT_PERMITTED` | Terminals workspace preparation before a launch | The next queued drain checks and provisions the corrected workspace again. The Owner can choose a different workspace or correct permissions. |
| `TERMINAL_UNAVAILABLE`, `CREDENTIAL_UNAVAILABLE` / `CREDENTIAL_*`, `UNREACHABLE`, `CONNECTION_REFUSED`, `HOST_TRUST_STALE`, `SEAT_FORWARD_UNAVAILABLE`, `TERMINAL_TARGET_CHANGED` (R13 retry) | terminals `target()` (it arms its own observer) or Aiterm `agent_launch` after a successful target (`RemoteSeats.launchFailed` calls `terminals.connection.observe(terminalId)`, Crust) | terminals' non-AI observer → `watch` `reachable: true` → `emitQueue` for the Bots recorded under that terminal. From RS01 (listener down, `ingress.seatCredential.issue`): the parent's non-AI bind retry (30 s, only while a refused terminal waits) → first successful bind → the same `watch` `reachable: true` for that terminal (remote-seat-ingress.md RS01/RS08) |
| `TERMINAL_UNRESPONSIVE` (a443, BugHub 3beb1932 / 7681ba25 / 95f155b7) | `RemoteSeats.launchFailed`: Aiterm `agent_launch` to the terminal ended in BellTeam's 60 s MCP request limit (`-32001`, `mcp_request` call/agent_launch/unknown). Every BellTeam launch is prompt-free (`initial_prompt` not requested), so the message was not typed; whether Aiterm started a seat is unknown, so the seat credential is kept (not revoked) and the live seat is not closed. First case: rabbit-linux out of memory 2026-11-18 23:46-00:14Z, sshd accepted TCP but sent no banner; BellTeam marked a delivered task failed and closed a seat frozen mid-turn. | terminals' non-AI observer (armed as for `UNREACHABLE`) → `watch` reachable → drain, or the member's next drain. The drain is an ordinary delivery to the same session name; Aiterm refuses a second launch of a live name (`SESSION_EXISTS`), so no second seat. **Live-seat gate** (a443, Anchor's acceptance 2026-11-19): while the member holds this notice (or any reachability-class notice for its current terminal), a later delivery whose `pty_send` failed and found the seat live and not busy does NOT go on to hibernate/`pty_close` (`AitermTransport.dispatch`, next to the `turnRunning` refusal): `RemoteSeats.holdLiveSeat` answers `TERMINAL_UNRESPONSIVE` with `effect: 'not_started'`, adds the member to `wait()` and arms terminals' observer, so the delivery follows the same exits (the durable receipt requeues the ID only when no `pty_send` may have reached the CLI, `!job.inputMayHaveStarted`; otherwise it is the ordinary visible failure, still without a close). Protects: the running turn of a seat frozen by its slow host (the 23:48:51Z close of 2026-11-19 discarded it). Self-exit: terminals' reachable event clears the notice (`available`), after which the next failed send recovers as before. Scope limit: a seat frozen while its terminal answers normally (no notice) is still recovered by the close |
| Any other code terminals answers before a launch (`workspace()` / `target()` refusal with `effect: not_started`, e.g. `AITERM_FAILED`; BugHub 3beb1932 r15) | the catch of `RemoteSeats.prepare`, which runs wholly before `agent_launch`, marks it `preLaunch: true` (only there, only on an error that already carries `effect: not_started`; never in the closures `prepare` returns — `reloadKey` runs `target()` after a failed `agent_launch`). Sources: `workspace()` / `target()` (terminals), launch context / static write (members), seat credential issue (ingress); the observer edge is the exit of each. A fork gets no `wait()` / notice / observe, as today. The record of an unlisted code is the stderr `delivery failed at` line with the code and the launch notice shown to the Owner; no report is filed | `wait()` + launch notice + `terminals.connection.observe(terminalId)` → observer `reachable: true` (first probe 30 s) or a registry change → drain; also the member's next drain. A refusal that persists on a reachable terminal repeats at this pace, visible as the launch notice; nothing is given up |
| `TARGET_MISMATCH`, `HOST_KEY_MISMATCH`, `TERMINAL_NOT_FOUND` | terminals / Aiterm | the Owner's registry revision (terminals' registry-change edge emits the same `reachable: true` event) |
| `TERMINALS_UNAVAILABLE` (no ports), `SEAT_CREDENTIAL_INVALID`, `BOT_REMOTE_BINDING_MISSING`, `MEMBERS_EFFECT_UNSUPPORTED` | execution / ingress / members before any terminal contact | the next body start with the ports / the member revision (the next delivery) |
| `CLAUDE_AUTH_NOT_AUTHENTICATED`, `CLAUDE_AUTH_STATUS_UNCONFIRMED`, `CLAUDE_AUTH_STATUS_TIMEOUT` (the last only from terminals with Aiterm < 0.70.1) | Aiterm `agent_launch` on the terminal: Claude auth preflight refused before any session (`aiterm.agent-launch-error.v1`, `phase: authentication_preflight`, `effect: not_issued`, `session_created: false`; `RemoteSeats.launchFailed`, only with that exact structure as `error.agentLaunchError`). `AitermClient.call` reads it from `structuredContent` (Aiterm < 0.70.0) or `result._meta["aiterm/launch_error"]` (Aiterm >= 0.70.0, c493df6) | the next drain of the member's queue: its next delivery or launch attempt after the Owner logs in (the durable receipt drains every queued ID of the target in saved order, `durable-message-receipts.mjs` `drainTarget`). No terminals observer and no `wait()` entry: no event sees a login (Trony ruling 2026-11-10, common rule `guards.give-up-is-a-guard`) |

| Any other code with Aiterm's launch refusal (e.g. `CWD_UNAVAILABLE`: the folder is missing on the terminal; `REMOTE_AITERM_TOO_OLD`) | Aiterm >= 0.70.0 `agent_launch`: refused before any seat exists, `result._meta["aiterm/launch_error"]` = `{schema: 'aiterm.agent-launch-error.v1', harness, code, phase: 'terminal' \| 'native_create' \| 'authentication_preflight' \| 'input', effect: 'not_started' \| 'not_issued', session_created: false, action}` (codes that may have started get none). Aiterm >= 0.70.5 also answers a local fresh launch whose created session a full listing proved gone with `code: 'AGENT_LAUNCH_NOT_STARTED', phase: 'native_create'`; when it cannot prove that it answers text-only `AGENT_LAUNCH_UNCONFIRMED` (no `_meta`, unchanged handling). Aiterm >= 0.70.7 answers every refusal decided from the arguments alone (all harnesses, e.g. Codex `CODEX_MCP_SERVER_CONFLICT`) with `code: 'AGENT_LAUNCH_NOT_STARTED', phase: 'input'`. `AitermClient.call` keeps it as `error.launchRefusal` (`launchRefusal`, `src/agent-launch-error.mjs`: exact values, `code` `^[A-Z][A-Z0-9_]{0,63}$`, `action` 1-500 chars, no control characters) and sets `error.code`; `RemoteSeats.launchFailed` uses it only when its `code` is the thrown code | the same next drain of the member's queue, after the Owner fixes the folder or updates the terminal (Crust/Elegg 2026-11-10, same ruling as the row above) |

A launch error that carries no valid refusal (e.g. `aiterm/launch_error` with `phase: 'vendor_launcher'`, or no `_meta` at all) stays an unclassified failure; `AitermClient.call` keeps closed tokens only (`error.launchMeta` = code/phase/effect tokens and whether an action was present, `error.metaKeys` = the `aiterm/*` key names), and the `BellTeam delivery failed at BOT_LAUNCH_FAILED` stderr line appends them as JSON, so the next occurrence says which one it was (BugHub 3beb1932 r13). Nothing is inferred from the message text.

Without that refusal (Aiterm < 0.70.0, or a seat launcher that does not yet forward `launchRefusal` across its process boundary) `CWD_UNAVAILABLE` and `REMOTE_AITERM_TOO_OLD` stay today's visible delivery failure (not queued).

Seat launcher (Molly, runtime `cli-registration`): a remote launch runs through `run-seat-aiterm-launch.mjs`, whose fixed error projection forwards `code`, `agentLaunchError` and `launchRefusal` (re-validated by `launchRefusal()`, invalid dropped). The Claude auth row works with this execution alone; the other row needs a body carrying that launcher, and on an older body it degrades to the visible failure above.

Login screen (Aiterm >= 0.70.1, Elegg): a slow auth check now proceeds, and a logged-out Claude stops at its first screen in a created session (`aiterm.agent-launch-result.v1`, `startup: {status: 'blocked', reason: 'vendor_onboarding_required'}`). A session exists on the terminal, so it is not a not-started launch: no proof, and the delivery stays today's visible failure. It does need a visible reason: `launchFailed` sets the Launch notice `{code: 'VENDOR_ONBOARDING_REQUIRED', action: loginAction(os)}` (「<OS>のclaudeにログインが必要」, below).

Commit identity (SEC-111, 2026-11-26): a terminal seat gets the same noreply author/committer as a container seat (`BOT_GIT_IDENTITY`, `src/bot-environment.mjs`, Molly #2607). `RemoteSeats.prepare` adds `GIT_AUTHOR_NAME/EMAIL` and `GIT_COMMITTER_NAME/EMAIL` to the `privateEnv` names and values (the values are not secret; the name list is the existing mechanism that makes Aiterm forward them to the seat), so `git -c user.email=<the account line>` cannot win on any terminal. A body without `BOT_GIT_IDENTITY` adds none (a seat then behaves as before). It changes no classification, notice or queue state.

Startup screen (Aiterm >= 0.70.116, Elegg): when `agent_launch` ends in `AGENT_STARTUP_BLOCKED`, `result._meta["aiterm/launch_error"].startup_screen_excerpt` carries the last non-empty lines of the screen the seat stopped on (Aiterm masks URLs, secrets, e-mail and the launch shell line; at most 3000 chars). `AitermClient.call` keeps it as `error.startupScreenExcerpt` (`startupScreenExcerpt`, `src/agent-launch-error.mjs`: string, control characters removed, 3000 chars); `run-seat-aiterm-launch.mjs` forwards only that validated string across its process boundary; `AitermTransport` writes it once to the container log (stderr) when the launch fails. It changes no classification, notice or queue state, and is not stored in any diagnostic row (those stay screen-free). A remote terminal shows it only when its runtime is 0.70.116.

### Remote-seat not-started proof (2026-11-10, Crust / Molly)

Without it the parent wraps the invoked failure as `effect: 'unknown'` and the receipt never replays it (first real case: delivery 46427226, macbook `TARGET_MISMATCH`). Execution attaches one closed, delivery-bound field to the rejected error:

```text
error.remoteSeatNotStarted = {
  schema: 'bellteam.remote-seat-not-started.v1',
  code,        // one of the not-started codes in the table above, or any ^[A-Z][A-Z0-9_]{0,63}$ code of a preLaunch refusal (CWD_UNAVAILABLE / REMOTE_AITERM_TOO_OLD from agent_launch only with Aiterm's launch refusal; never VENDOR_ONBOARDING_REQUIRED)
  deliveryId,  // the delivery's queue groupId (= durable receipt delivery_id)
  botId,       // the target member
  terminalId,  // the terminal the launch was for
}
```

- Built by `remoteSeatNotStarted(bot, deliveryId, error)` (`src/remote-seats.mjs`) in `AitermTransport.submit`'s failure branch, next to the stale-generation marker and under the same conditions: no receipt, not stopped, `!job.inputMayHaveStarted` (no `pty_send` that may have reached the CLI), a `groupId`, a remote member, and `error.effect === 'not_started'` with a not-started code or `preLaunch: true` (set in `prepare`'s catch only, on an error that already carries `effect: 'not_started'`, never by the closures `prepare` returns). `effect` is set only by `RemoteSeats.prepare` (before `agent_launch`), `RemoteSeats.launchFailed` (Aiterm answered a not-started code) or the `TERMINALS_UNAVAILABLE` guard.
- Exact keys only, strings only; no message, host, key or path. The parent wrapper copies it unchanged (`Object.assign(..., error, {effect: 'unknown'})`).
- Parent acceptance (Molly, PR #901): no observed acceptance (with or without the saved `failed`), exact schema/keys, `code` `^[A-Z][A-Z0-9_]{0,63}$`, `terminalId` 1-128 chars, `deliveryId === record.delivery_id` and `botId === record.target` → append `queued`; no `onPending`. Anything else keeps today's `unknown`. The receipt's "unknown is never replayed" guard (duplicate input) is unchanged.

### In-flight remote delivery across a Body restart (2026-12-10, BugHub 3beb1932)

```mermaid
flowchart LR
  Saved["delivery saved + dispatching (old Body)"] --> Swap["Body swap: old attempt ends BOT_SEND_FAILED, receipt queued"]
  Swap --> Retry["new Body drains the receipt: agent_launch / send"]
  Retry -->|"terminal key not yet loaded: CREDENTIAL_UNAVAILABLE, effect not_started + remoteSeatNotStarted proof"| Requeue["status failed (history) + receipt queued; NO BugHub report"]
  Requeue -->|"key loaded / terminals observer reachable: true / next drain"| Retry
  Retry -->|"accepted"| Running["running -> delivered at turn end"]
  Retry -->|"refusal without the proof"| Report["report SERVER_DELIVERY_LAUNCH_FAILED"]
```

Cause (delivery 2925f4d9 to Rapi, 2026-12-10 22:35 JST swap): the new Body's first attempt at 13:37:02Z got `CREDENTIAL_UNAVAILABLE` (the terminal key loads after the Body starts), the receipt requeued the same ID and it ran 10 s later (13:37:12Z), but `reportOnce` (`direct-receipt-assembly.mjs`) filed the first attempt as `SERVER_DELIVERY_LAUNCH_FAILED`. A refusal that carries `remoteSeatNotStarted` is a designed wait with an exit (table above), so it files no report; the Owner-visible reason stays the launch notice. A history row that stays `running` is the steered follow of a seat whose turn has not ended; it ends with that turn. Test: `test/direct-receipt-assembly.test.mjs`.

## Send refused at the connection (2026-12-31, BugHub 8c23f7cd)

A terminal that is off can refuse SSH. When `pty_send` to a remote seat answers `CONNECTION_REFUSED` or `UNREACHABLE` with `aiterm/send_effect: not_started`, nothing was typed and there is no seat to observe, close or relaunch. A `possible` or missing send effect stays `BOT_SEND_OUTCOME_UNKNOWN` and is never requeued.

```mermaid
flowchart LR
  S["pty_send to the remote seat"] --> C{"send_effect not_started and CONNECTION_REFUSED / UNREACHABLE"}
  C -->|yes| H["RemoteSeats.launchFailed: not_started, wait(), notice, observer"]
  H --> P["remote-seat not-started proof: receipt queued, same ID"]
  P --> W["terminals reachable -> drain -> same seat"]
  C -->|"no: possible / unknown"| U["outcome unknown, never replayed"]
  C -->|"no: other refusal"| R["existing send recovery"]
```

## Launch notice for the Owner (2026-11-10, Crust / Trony)

A not-started remote launch calls `onStatus('failed')` and rejects; when the code has an exit, the rejected error carries the remote-seat not-started proof and the durable receipt puts the same ID back to `queued` ("Pending delivery" above). `CWD_UNAVAILABLE` and `REMOTE_AITERM_TOO_OLD` without Aiterm's launch refusal stay a visible delivery failure. While the ID waits queued, the history alone does not say why or what the Owner should do (first real case: macbook answered `HOST_TRUST_MISSING` → `TARGET_MISMATCH`, action "confirm the host key of 192.168.1.12"). Execution keeps the latest not-started outcome per member and projects it; it is information only and changes no queue, retry or guard. A rejection that carries the proof is a designed wait (the reachability notice tells the Owner, the exit above drains it), so it files no `SERVER_TURN_TRACKING_FAILED` / `BOT_LAUNCH_FAILED` diagnostic (BugHub 7681ba25-r14: `CREDENTIAL_UNAVAILABLE` 38 s after a Body restart was filed 12173 times). A `CWD_UNAVAILABLE` / `REMOTE_AITERM_TOO_OLD` rejection without the proof is still filed.

One owner files a delivery failure (BugHub 7681ba25 r44, r52): [delivery-failure-report.md](delivery-failure-report.md). The stderr `delivery failed at` line stays.

```text
transport.seatLaunch(botId)   (sync project method, like seatAccount)
  -> null | {code, action, terminalId, at}
```

| Field | Value |
| --- | --- |
| `code` | the not-started code (`TARGET_MISMATCH`, `TERMINAL_UNAVAILABLE`, `CREDENTIAL_UNAVAILABLE`, …; table above) |
| `action` | terminals'/Aiterm's plain next step (`error.action`, at most 500 characters) or `null`; for an Aiterm launch refusal its fixed `action` sentence; for `CLAUDE_AUTH_*` and `VENDOR_ONBOARDING_REQUIRED` the fixed Owner text 「<OS>のclaudeにログインが必要」 (`loginAction(os)`, Trony's ruling; it takes precedence over Aiterm's auth sentence). `<OS>` is `Mac` / `Windows` / `Linux` from terminals' top-level `target.os` (`macos` / `windows` / `linux`, Crust 2026-11-10), kept per terminal at the last `target`; with no `os` (a terminals module before it) it is `Mac`. Raw native text, hosts' secrets and key values never appear (terminals already drops raw native text) |
| `terminalId` | the terminal the launch was for |
| `at` | ISO time of the failure |

- Set by `RemoteSeats.notice` on every not-started remote launch: a failed `target`/context/credential step in `prepare` (including a validated launch refusal from terminals' C8 auth check, e.g. `AGENT_AUTH_REQUIRED` for codex-cli/grok-cli: notice only, no wait/observer), or Aiterm's not-started code in `launchFailed` (Claude auth preflight included), and on the login-screen failure above.
- Cleared by `RemoteSeats.launched` (the launch on the terminal succeeded), and for a reachability-class code (`TERMINAL_UNAVAILABLE`, `UNREACHABLE`, `TERMINAL_UNRESPONSIVE`, … the first row of the codes table) by terminals' reachable event for that terminal (`RemoteSeats.available`), the same event that drains the queue: the drain may reach a seat that is still running there with no launch at all (a443, rabbit 2026-11-19 00:14Z: the red line stayed after SSH came back). A drain that fails again sets it again. Read as `null` once the member is no longer bound to that `terminalId` (moved to another terminal or to local), so no stale notice remains.
- Each set/clear emits `{topics: ['bots'], botIds: []}` on the existing change stream, so Web/Apple re-read `/api/bots`. `botIds` stays empty on purpose: a change naming the Bot triggers the direct drain, which would relaunch at once and loop on the same failure.
- The generation exchange hands the Map over with the seats Map.
- Bot DTO key `seatLaunch` (same value; absent when the body or the engine has no `seatLaunch`): projected by the members list/profile next to `account`. Shown on the member row and the member's conversation header by Web (Admi) and Apple (Ziz) as a plain failure line: 「端末で起動できません：<action or code>」 (full-width colon; with neither action nor code 「端末で起動できません。」; OS-neutral, Kiro 2026-11-10: the same line serves Mac, Windows and Linux terminals with no DTO `os`; where the OS matters the `action` already names it, e.g. 「Windowsのclaudeにログインが必要」).

## Accounts (Owner rulings 2 and 4 of 13:38)

- `accountOwner === 'owner'`: today's per-model selection; every slot = `claudeLogin: <slot>` read by the seat launcher (one login per slot, `harness-accounts.md` 2026-11-11), `CLAUDE_CODE_OAUTH_TOKEN` added to `privateEnvNames`; the launcher drops that name for a legacy 1st without its token file (the host's own login, until the Owner's first 1st login in the card). No host login is needed otherwise.
- Otherwise: the terminal's own Claude login; the Owner's slot tokens are never sent.
- Switch = fresh seat on the other slot on the same terminal and projectRoot, old seat retained (`harness-accounts.md`). Limit detection is unchanged (same receipts).

## Seat liveness: `runningBots` / `isRunning` (2026-11-13, Trony)

A remote seat has no row in this Aiterm's `pty_list` (its rows live on the terminal), so before this rule `runningBots` returned every remote member as not running: `/api/bots` showed `online:false` for all 6 terminal seats while Anis worked (02:3x JST), and every `isRunning` consumer (screen key/approval `SCREEN_SEAT_ABSENT`, administration `wasRunning`, nightly restart, account switch, call-settings restart) skipped them. Required meaning: the same as a container seat, wherever it runs.

```mermaid
flowchart LR
  RB["runningBots: roster reads remote snapshot; isRunning and liveOnly may refresh"] -->|local members| List["one plain pty_list: session row present"]
  RB -->|"remote members (isRemoteBot)"| Listed["CurrentWork.listed(botId, session)"]
  Poll["SeatTurns poll (every Bot, 5 s + read): pty_list + seat_turns _meta,<br/>terminal rows relayed by Aiterm"] --> EndRead[CurrentWork.endRead]
  EndRead -->|"valid read: row for the session, or session in data.unread"| T[listed = true]
  EndRead -->|"valid read: neither"| F[listed = false]
  Listed -->|"null on roster: no observation for the current session"| Snapshot["Leave online false until a poll observes it"] --> RB
  Listed -->|"null on operational read"| Fresh["Read seatTurns for the unobserved targets"] --> EndRead
  T & F --> RB
```

| Contact | Contract |
| --- | --- |
| Meaning | Running = Aiterm holds the seat under its session name. Local: a row in the local `pty_list` (dormant rows such as `vanished`/`hibernated` included by default for `/api/bots` `online`; operational callers expecting a live CLI process — `BotAdministration`, nightly `restartLongSession`, `callBridge` reconfigure, `relockSeats` — pass `{ liveOnly: true }` to exclude `dormantSeats`). Remote: the terminal answered with a row for the session (its own list, dormant rows included), or Aiterm listed it in `unread` (`unread` names only sessions bound to a terminal, so the seat exists there; its terminal did not answer in time). |
| Freshness | For the roster, remote answers come only from the latest completed seat-turns read (5 s poll after the preceding read). Neither the initial enriched `pty_list` nor any terminal-route listing is awaited by the roster. Operational callers `isRunning` and `liveOnly` can still refresh a missing observation. Local answers use the existing independent plain `pty_list`. |
| Unread first read | `listed` stays `null` until a valid read covers this session. The roster can display the last result for the current session immediately and leaves a never-observed seat offline until a poll observes it. Fresh operational checks may read exactly the unobserved members. A failed poll leaves the previous presence result intact. |
| Unchanged | `pty_list` text parsing for local members; the members `/api/bots` field `online = running.has(id)`; released clients read it unchanged. |

Live-only (BugHub b5159a79): the relayed terminal row's `current_command` is forwarded (`viewRows`, `genericSeatData`). `CurrentWork.live` is `true` only for a valid read whose single row has a string `current_command` outside `dormantSeats`; `false` when the row is absent or dormant; `null` when unread, `unknown()`, invalidated or after a session change. `runningBots({liveOnly})` requires `live === true` for remote seats (refreshing `null` ones); an unread seat is never confirmed live, so `agent_configure` never reaches a hibernated remote seat. `resumeLostRoutes` skips dormant rows.

Implementation: `AitermTransport.runningBots` (src/aiterm-transport.mjs), `CurrentWork.listed` / `endRead` (src/current-work.mjs). Test: `test/remote-seat-running.test.mjs`.

## Capture (C7)

After a remote session's wait returns `done` / `error` / `rate_limited` (`RemoteSeats.waitProcess` wraps the same wait runner), `RemoteSeats.forward`: `aiterm-transcript-read --session S [--cursor-session ID --offset N] --max-bytes 1048576` as the seat user (`aiterm.transcript-read.v1`: whole lines through the latest Stop-recorded offset, `cursor = {claudeSessionId, offset}`) → `throughline remote-ingest --json` (stdin through a `node -e` bridge that runs the server's own Throughline binary, `throughlineBinary()` of the runtime module, passed as argv and never looked up on `PATH`; an unreadable runtime selection stores nothing, like any other failure; argv pieces of at most 96 KiB UTF-8 bytes, cut only between code points; joined they are the exact JSON) → keep `ackedCursor` in memory. `E_REMOTE_GAP` / `E_REMOTE_CONFLICT` move to `expectedCursor`; other failures keep the cursor for the next completion. At most 64 pages per completion; one pass at a time per seat. Without a `launchId` nothing is forwarded. After a body restart the cursor starts at null; Throughline's replay is idempotent.

The wait wrapper names the seat from the receipt's `session_id` (the transport passes it as the third argument of `waitProcess`). A remote seat's wait process is `ssh ... '<aiterm-wait command>'` with the command as ONE string (base64 on a Windows terminal), so `--session` is not an argument to read; before a532b2s2f only a wait whose arguments carried `--session` handed its transcript over, which a remote wait never did (Centi's lab 2026-11-24).

`forward` needs the seat's launch id for `remote-ingest`. A remote `agent_launch` result carries `launch_id: null` (terminal and remote route alike, Centi 2026-11-24), so a seat without one is observed (`pty_observe {session_id}` through the routed client: a `remote` seat carries its route, a `terminal` seat is found by Aiterm's own map) and the id is read from that. No id: nothing is read and the body log says `transcript not read: <bot> NO_LAUNCH_ID` (before a532b2s2t `forward` returned silently, so no remote seat's turn ever reached Throughline). Open on Aiterm's side: `aiterm-remote-terminal transcript-read` loses the part of a page past 64 KiB when its stdout is a pipe (process.exit before the pipe drains); Elegg fixes it, the page size stays 1 MiB because a single line longer than `--max-bytes` is refused (`TRANSCRIPT_LINE_TOO_LONG`).

A remote **fork** seat (execution/fork.md) is never in `RemoteSeats.seats`, so the wait wrapper does not forward it. `forkInquiry` calls `forward(forkSeat)` itself once, after the fork's turn (answer or failure) and before `pty_close`. That pass uses `throughline remote-ingest --fork --json` with `sessionKind: 'fork'`, `parentSessionId` = receipt `fork_of.vendor_session_id` (the value Aiterm 0.70.6 puts in the seat's `THROUGHLINE_PARENT_SESSION_ID`) and `forkId` = BellTeam forkId (= `THROUGHLINE_FORK_ID`). All three come from execution's launch receipt and registry, never from model input. Throughline >= 0.18.0 (Throughline#34) labels the session as a fork before bodies and keeps it out of `remote-handoff-context`. Throughline 0.17.0 refuses any argv other than `['--json']` with `E_REMOTE_INPUT` before reading stdin, so it stores nothing and the fork has no record there; it never becomes main memory. Main seats keep `remote-ingest --json` with no fork fields.

## Not changed

Local seats (no `terminalId`): today's path, including env forwarding. Delivery ordering, durable receipt, history writer, current-work DTO, accounts registry schema. `resumePreviouslyActive` skips remote members (the normal wake launches them on their terminal).

## P1 implementation

| Piece | Where |
| --- | --- |
| Ports | `createExecutionDispatcher`: `ports.terminals = {connection: {target, observe}, watch}`, `ports.ingress = {seatCredential: {issue, revoke, reveal, loadTerminalKey}}`, `ports.bots.launchContext`; `EXECUTION_REMOTE_SEATS = true` → loader `supportsRemoteSeats` (#773). `RemoteSeats` exists only when all three are present |
| Remote member | `isRemoteBot(bot)`, `seatTarget(bot)` (`src/remote-seats.mjs`) |
| Launch inputs | `RemoteSeats.prepare` / `launched`; `AitermTransport.wakeNow` |
| Private env | `AitermClient.call` option `privateEnv` (agent_launch with `terminal` only) |
| Target revision | `AitermTransport.seatTargetChanged` + `dispatch`; D5 record `target` |
| App-set terminal key (R13) | `RemoteSeats.target` / `loadKey` / `reloadKey`; `wakeNow` launch retry; `RemoteSeats.route` session-call retry; `RemoteSeats.warm` at `control('initialize')`, fresh body and handover (execution-dispatcher) |
| Queue on launch failure | `RemoteSeats.launchFailed` (from `wakeNow`; Claude auth preflight via `authenticationPreflightFailure`, other Aiterm refusals via `launchRefusal`, `src/agent-launch-error.mjs`; `_meta` read in `AitermClient.call`); proof `remoteSeatNotStarted` (from `AitermTransport.submit` failure branch) |
| Launch notice | `RemoteSeats.notice` / `launchNotice`; `AitermTransport.seatLaunch` (sync project method); handover `remoteNotices` |
| Distribution | `scripts/web_gateway_artifact.py` `EXECUTION_FILES` includes `src/remote-seats.mjs` (54, Molly's authorization) |
| Credential release | `RemoteSeats.route` (successful `pty_close`) |
| Queue edge | `RemoteSeats.wait` / `available` |
| Liveness | `AitermTransport.runningBots` remote branch + `CurrentWork.listed` ("Seat liveness" above) |
| C7 | `RemoteSeats.waitProcess` / `forward` / `handoffContext` |

Test: `test/remote-seats.test.mjs`; `_meta` reading: `test/auth-launch-diagnostic.test.mjs`.

## Deployment order

1. Deploy a body image from adopted #765 main (or a successor) first. It must contain the parent `AitermClient.privateEnv`, #793 seat launcher, #792 `connection.target`, #804 `connection.observe`, and the signed execution-manifest closure reader.
2. Then install the execution module containing `src/remote-seats.mjs`.
3. Live remote seats additionally require the next Aiterm release with `agent_launch`'s `terminal` argument and the `aiterm-transcript-read` CLI. Adoption or installation before that release is not a live Mac result.
