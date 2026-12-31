# Terminals

Owner: Crust (bot-9741b319). Assigned by the Owner on 2026-11-09 at 13:44 JST.

**P0 contracts adopted by Trony; P1 implemented on the ONE launch path** (registry + launch target + reachability + C8 maintenance, see [P1 implementation](#p1-implementation-2026-11-09-one-launch-path)). Aiterm launches every seat, local or terminal; terminals hands execution the terminal target. Terminals are macOS, Windows and Linux ([Windows and Linux terminals](#windows-and-linux-terminals)), each with the four harnesses `claude-code`, `codex-cli`, `grok-cli`, `cursor-cli` (Owner via Root, 2026-11-10; Antigravity removed 2026-11-17, a353; C8 below).

Canonical connections: [module.json](module.json), [overall function map](../diagrams/README.md), [overall data flow](../../data-flow.md#proposed-remote-terminal-seats-p0), [ownership rules](../../module-ownership.md). Request: Trony's `remote-seat-plan-20261109.md`, F-SEAT-HOST. This module owns terminal registration, SSH/sudo secret references, host trust records, reachability, sudo-use receipts, C8 terminal CLI upkeep (every harness) and the **terminal target execution passes to Aiterm**. Execution owns the seat lifecycle and delivery; Aiterm owns the SSH connection and native PTY transport. A transport carries data; it is never a relay AI seat.

## Function diagram

```mermaid
flowchart LR
  UI[Authorized terminal management via common HTTP/MCP]
  Registry[terminals.registry: target metadata and secret handles]
  Check[terminals.reachability: observed target availability]
  Connect[terminals.connection: terminal launch target]
  Privilege[terminals.privilege: scoped sudo use and receipt]
  State[(Terminal registry and nonsecret sudo receipts)]
  Secrets[usage.settings: proposed secret-input resolution extension]
  Native[aiterm.native: proposed remote PTY adapter]
  Exec[execution: launch / send / stop / wake / account relaunch]
  Mac[Registered Mac: process starts with cwd = projectRoot]
  UI --> Registry
  Registry <--> State
  Check --> Registry
  Check --> Connect
  Exec -->|terminalId, memberId, projectRoot, harness| Connect
  Connect --> Registry
  Connect -->|opaque credential handles| Secrets
  Secrets -->|binding ref + revision| Connect
  Connect -->|terminal target + cwd + accountOwner| Exec
  Exec -->|agent_launch terminal + cwd, session_id calls| Native
  Check -->|transient probe, C8 commands| Native
  Native <-->|PTY and process observations| Mac
  Exec -->|bound sudo operation| Privilege
  Privilege --> Secrets
  Privilege --> Native
  Privilege --> State
```

`uses` names existing provider envelopes, not already implemented remote methods. The secret resolver is a proposed extension under usage.settings, where the secret resolver and one-time values are documented ([secret-credentials](../usage/secret-credentials.md)); Mika and Trony must settle its exact typed method. Elegg must settle the remote adapter under aiterm.native. Incoming dependencies from execution, UI/common entry and members are proposed below; their owners add their own `uses` as they implement the adopted contracts. Their descriptors are unchanged in this PR.

## Owned state and public projections

Proposed durable store: `<stateRoot>/terminals.json`, one terminals-owned writer, with ordinary atomic-save behavior. A failed save returns its real error and preserves the prior registry; it is never reported as successful. This is a new terminal store, not a second member registry.

| Field / state | Meaning and owner |
| --- | --- |
| `terminalId` | Stable registry key, assigned by terminals; no separate remote-seat ID scheme |
| `host`, `user`, `port`, `os` | Explicit SSH target; port 1..65535, OS initially `macos`. Host/user are structured fields, never shell fragments |
| `workspaceRoot` | Per-terminal BellTeam remote folder owned by terminals (Owner ruling 2026-12-09 19:14 JST; user-configurable in Terminal settings across all apps). Defaults when omitted/empty: macOS `/Users/<user>/BellTeam`, Linux `/home/<user>/BellTeam`, Windows `C:\Users\<user>\BellTeam`. Mirrors `/srv/bellteam/` (`bots/<bot-id>/` and `shared/`) |
| `accountOwner` | Target account domain: product Owner or that terminal's owner; set with registration, never inferred from a host name. Other people's machines cannot receive the product Owner's Claude credentials |
| `sshKeyRef`, optional `sudoKeyRef` | Opaque handles issued by Mika's secret input. Mika retains the underlying `op://<vault id>/<item id>/<field>` or stored-value reference. Terminals never stores the resolved value or parses/resolves `op://` itself |
| Trusted SSH host identity and target revision | Nonsecret known-host identity for the registered host; target/key-reference changes invalidate cached connections. Registration/bootstrap of that identity is part of C3 below; a scan alone is not trusted identity |
| Last reachability observation | In-memory per terminal, on list/get as `lastCheck` `{reachable, reason, action?, checkedAt}` or null ([last check](#last-check-on-the-list-trony-request-2026-11-11)); a past success is not current readiness or CLI startup proof |
| Live connection resources | Owned by terminals; underlying remote PTY/native resources owned by Aiterm. Execution holds an opaque scoped reference, never an SSH key or a mutable registry object |
| Sudo-use receipts | `<stateRoot>/terminal-sudo.jsonl`: terminal/member/seat identity, operation correlation, requested/started/completed timestamps, outcome. No secret, stdin, environment or arbitrary command/output body. Record every use, including failure; record audit failure separately without pretending no use occurred |

General list/get projections contain target metadata, configured/missing credential indicators and reachability observations. Secret handles are only available to authorized registry/resolver consumers; no key value, raw 1Password reference, account token or transport secret appears in public JSON, screen text, transcripts, diagnostics or git. Deleting a terminal removes its metadata and closes its connections; Mika owns credential-reference disposal. Members referencing a removed terminal retain their member data and pending input; the interface reports the missing binding instead of silently selecting another target.

Members owns `terminalId` and absolute `projectRoot` on each member. Execution owns session identity, effective account slot, limits, actual turns and active-seat references. Mika owns secret source selection/resolution and reference revisions. Conversation owns saved messages/history; memory owns personal/shared memory and knowledge. Terminals writes none of those private stores.

## Proposed public interface (`provides`)

These names define P0 responsibilities, not implemented route or wire names. All calls carry the existing authenticated caller context; a JSON member/seat claim is not authority.

| Port | Input -> result | Limits and side effects |
| --- | --- | --- |
| `registry` | List/get; register/update explicit target fields and opaque key handles; remove by terminalId -> saved nonsecret target projection or real save/validation error | API/MCP first in P1; Web/Apple UI in P2. Existing member fields without terminalId keep the local path. No probing or SSH connection as a side effect of a read |
| `reachability` | `check(terminalId)` -> dated reachable/unreachable observation with a fixed nonsecret reason | Uses connection's same SSH target, trust and credential path. A successful check authenticates the target, then releases the probe resources; it does not launch Claude. Offline, asleep and unreachable are availability observations, not proof that a seat vanished |
| `connection` | `target({terminalId, memberId, projectRoot, harness})` -> terminal target + cwd + accountOwner, or a classified not-started error | Superseded by the ONE launch path ruling (see P1): validate current target revision, trust, credential binding and absolute cwd; execution passes the target to Aiterm's own launch, which starts the process with cwd already set and binds later calls by session. A nonexistent/inaccessible directory cannot fall back to home or a later `cd` |
| `privilege` | Bound connection + member/seat identity + requested sudo operation -> actual result and nonsecret use receipt | Resolve optional sudo key only for this use, with no approval wait. No key supplied means ordinary SSH-user execution; never silently fall back to root or another credential. Optional sudo does not gate ordinary seat launch |

`seatBinding` is execution's existing native seat/session identity and launch context, augmented with terminalId/projectRoot binding, not a new terminal-generated identity. Native handles and authorization stay opaque inside their owners. If the module runs as a child, common effects retain those resources and only typed references cross IPC; no Promise/callback/credential is serialized into a business DTO. Terminals' internal source/protocol and tests will be owned here; common mounting/controller and artifact supply remain Molly/Centi contracts, following the [work-graph precedent](../work-graph/README.md#process-placement-trony-ruling-2026-11-08). P0 does not prescribe another long-lived service or install helper.

## Data flow

| ID | From -> to | Payload and return / persistence |
| --- | --- | --- |
| T01 | Authorized app -> common entry -> terminals.registry | Explicit target + Mika-issued credential handles -> saved metadata/indicators; no secret values through registry JSON |
| T02 | App secret input -> Mika | 1Password reference first when connected; stored secret-input value remains optional fallback. Same choice applies to SSH, sudo and account login. Mika returns an opaque handle and change notification |
| T03 | Members -> execution -> terminals.connection | Member ID, terminalId, absolute projectRoot, existing seat identity, selected slot/account domain. Members supplies launch instructions directly to execution; terminals does not generate them |
| T04 | Terminals -> Mika -> private consumer | Handle + target/member/purpose context -> resolved SSH/sudo value for only the bound consumer. Mika may use server `op` or terminal-local `op` under its own contract; terminals never runs `op` |
| T05 | Terminals -> execution -> Aiterm -> registered terminal | Terminal target (binding ref, structured SSH target, trust and credential revisions) -> Aiterm's authenticated connection at launch; errors expose fixed categories, not raw secret-bearing output |
| T06 | Execution -> Aiterm launch with terminal target -> Claude | Start with cwd = projectRoot, folder's own rules, launch-time BellTeam instructions, MCP connection/identity and selected target-owner account slot. No generated AGENTS/CLAUDE/MCP configuration writes to the user's repository or home |
| T07 | Remote seat -> SSH reverse forward -> container-loopback seat MCP -> existing providers | Authenticated existing seat identity -> messages, scoped memory/knowledge and proposed member-scoped docs operations; replies return directly to that seat. No relay seat |
| T08 | Aiterm remote capture -> execution -> conversation/current-work | Terminal output/transcript and native turn references -> existing history append/current-work paths, bound to member + seat + turn + delivery where present. History persistence ACK and current-work projection remain distinct; no second terminals history writer |
| T09 | Availability observer -> execution -> existing pending delivery | Reconnection/ready event -> resume delivery of original saved IDs. Message acceptance remains durable while the machine sleeps; terminals introduces no new delivery queue |
| T10 | Seat sudo request -> terminals.privilege -> Mika/Aiterm -> receipt | Target-scoped sudo use, no approval wait -> every-use audit and actual result. Credentials use non-echoing private input and are absent from PTY capture |

Resolved values exist only during the private consumer operation, never in argv, general environment dumps, command echo, launch recipes, persistent PTY metadata or retry logs. Elegg/Mika must define a private channel that is excluded from PTY capture before credentials are injected. Drop references and close that channel after use/error/disconnect; each new connection resolves current handles again. An unclassified native error is not safe to print verbatim. Already-present SSH keys in P1 use Mika's resolved credential capability; terminals does not open an arbitrary secret file supplied in a public request.

## State and required protections

```mermaid
stateDiagram-v2
  [*] --> Registered
  Registered --> Resolving: launch/check desired
  Resolving --> Connecting: credential consumer ready
  Connecting --> Connected: target authenticated
  Connected --> Registered: operation ends / connection released
  Connecting --> Unreachable: terminal asleep / network unavailable
  Connected --> Unreachable: transport lost
  Unreachable --> Resolving: network or target availability event
  Resolving --> CredentialUnavailable: resolution or private channel unavailable
  CredentialUnavailable --> Resolving: credential/channel revision or secret-source availability event
  Connecting --> TargetMismatch: trusted target or cwd binding fails
  TargetMismatch --> Resolving: authoritative target/member/trust revision after Owner action
  Connected --> PrivilegedUse: bound sudo requested and credential ready
  PrivilegedUse --> Connected: result and audit recorded, secret channel released
  Connected --> SudoUnavailable: sudo credential unavailable
  SudoUnavailable --> Connected: ordinary seat work continues immediately
  SudoUnavailable --> PrivilegedUse: credential revision and still-desired sudo use
```

| Protection | Explicit protected asset and scope | Automatic exit; no sticky manual unlock |
| --- | --- | --- |
| Secret exposure | SSH/sudo/account values cannot enter registry, public API, transcript, logging or wrong-account target. Private resolution/transport capability required only for that credential-bearing operation | Destroy transient channel on completion/error; a valid credential/channel revision or secret-source availability event (for example, 1Password becoming reachable again) re-evaluates the still-desired connection. Ordinary app/message acceptance continues. Secret values are never used as a denial-state key |
| Wrong target | Registered SSH host/user/port, trusted host identity, member's terminal/folder and seat binding. Prevent sending input or credentials to a different target; no silent target substitution or home-directory fallback | Surface the mismatch to the Owner in plain words with a concrete corrective action that creates a target/member/trust revision (for example, confirm the new host key). That revision invalidates the old binding and automatically re-resolves a still-desired launch against the current authoritative fields; never stall silently. No blind host-key acceptance, fallback directory or persistent "unknown" lock |
| Privilege escalation | SSH identity and target-owner account boundary; only explicitly requested sudo uses the optional sudo reference. Product Owner Claude tokens never go to a non-Owner machine | Ordinary unprivileged work continues immediately. A corrected credential/account-domain revision re-evaluates the desired authorized operation; neither sudo nor an Owner approval is a prerequisite for ordinary launch |

These are narrow protections requested in the plan. Terminal absence does not reject a saved message. Existing receipt drain retains delivery intent; a non-AI connection/availability observer emits recovery and re-arms after disconnect/restart, without waking an AI on every check. A lost/ambiguous native command result is recorded and reconciled/re-applied by existing execution rules, never made a terminal lock. The observer cadence and wake mechanism belong to C2/C3; no periodic AI polling or new durable queue is proposed.

## Cross contracts adopted by Trony

| ID / owner | Required contract and concrete decision |
| --- | --- |
| C1 Belorta / members | Add terminalId/projectRoot to create/edit and registry projections; validate the absolute folder for its target OS. Keep local members compatible. Deliver common/Owner/member rules, AGENTS.local content and short-term handoff as launch context. Preserve the user's folder/home rules byte-for-byte; no generated instruction/config file there. Members owns field/instruction revisions and notices that trigger execution rebind |
| C2 Kiro / execution | Use terminals.connection for remote start/stop/wake/reconnect/control and retain seat identity/binding across observation and MCP. Start directly in projectRoot. Preserve original pending delivery while asleep; availability resumes the existing drain. Extend existing per-model 1st/2nd account selection to the **terminal owner's** account domain: fresh seat on switch, same terminal/folder, old seat retained under existing policy. No product Owner token on another person's terminal; member terminal/folder changes require a fresh bound launch |
| C3 Elegg / Aiterm | Define remote SSH/PTY adapter requests/results under native: structured target + trusted host binding, private credential injection excluded from capture, exact initial cwd, launch instructions/MCP options in memory, launch/read/send/observe/stop and connection-loss/ready events. No nested relay AI; all connection/reconnection originates in terminals. Define how first trusted SSH identity is obtained and revised without trusting an unauthenticated scan, and how terminal-local credentials/op can be consumed privately |
| C4 Molly / common + runtime | LAN-reachable authenticated MCP endpoint and launch-time configuration; bind existing full seat identity to member/terminal/folder using trusted caller context, rather than treating a supplied header as proof. Reuse existing account-seat name resolution. Remote seat receives only its ordinary member authority. Own stable facade/effect composition, controller/exchange mount and connection observation plumbing; settle the no-home/no-repo configuration channel with Elegg |
| C5 Mika / secret input | One input accepts op:// or stored value for every slot, including account login; 1Password displayed first when connected, fallback retained. Mika alone validates/resolves and owns source/handle/revision, availability notifications, private value lifetime and failure categories. Terminal consumers receive only the resolved value/capability and never its source. Resolve on server or terminal-local op as appropriate without giving terminals another secret store |
| C6 Belorta / lead; Biscuit / memory | Keep canonical Bot docs and AGENTS.local under BellTeam's existing member project, memory/knowledge in existing server stores and handoff in the existing context provider. Remote member accesses its docs through a proposed member-scoped MCP file interface (Molly mount, members file owner), memory through existing scoped memory MCP, handoff at launch. Launch context names these locations/access methods. No full home/project sync, no second remote memory DB, no instruction files in the user's repo/home. Exact docs read/write/list methods and access boundary require their owners' diagrams |
| C7 Kiro / lead; Elegg / native, N102 / conversation history, Rivalin / Throughline | Kiro coordinates Elegg, N102 and Rivalin to capture terminal-side transcript/completion/limit events at source, stream or resume-read from an existing native cursor, bind to existing seat/turn/delivery references and feed existing history writer/current-work projection. Reconnect catches up without replaying a delivered business input or duplicating history. Terminal stores no history copy. Exact cursor/ACK and handoff capture need the provider/consumer diagrams; current observer support does not prove remote transcript support |
| C8 Crust / lead; Elegg / transport; Centi / product test | Crust owns terminal maintenance through terminals.connection, with Elegg providing transport and Centi owning product testing. Terminal Claude Code must track the official latest release, without version pinning. Propose native setup/update before a fresh launch and the existing non-AI maintenance path, never replacing a running CLI. Report actual installed/update outcome; update-network failure preserves the installed executable and pending work rather than becoming a new launch guard. Define installation ownership/path preserving user CLI/config. The container's DISABLE_AUTOUPDATER convention alone cannot keep a remote CLI current. **2026-11-10 (Owner via Root, Kiro request): C8 covers every harness** (`claude-code`, `codex-cli`, `grok-cli`, `cursor-cli`) with the same rules, **2026-11-30: `antigravity-machine` on a switched terminal runs no CLI command on the terminal (C8 skipped, `loggedIn` null, no `agy`, no auth check) and returns the pinned remote input + forward id from the open itself, with strict host key and the existing Aiterm version floors (0.70.113).** Plus a logged-in check whose definite "no" is a named not-started reason (`CLI_LOGIN_REQUIRED`, below) |
| C9 Admi/Web, Ziz/Apple, Centi/product test | P2 registry screen and member terminal/folder plus key-reference input via Mika. C1-C5 power P1 API/MCP first: Owner Mac, no sudo, existing key. Rebuild Ziz as a remote seat after all four Owner completion conditions are met, including remote account switching. P3 validates remote slot switch, sudo every-use recording and non-Owner credential isolation, then public LAN installation/add-member test. Windows/Linux and other CLIs stay subsequent scope |

All four Owner rulings are carried above: asleep input retained; terminal owner's Claude account on non-Owner terminals; sudo available without approval wait with every use recorded; Mac + Claude first. C1-C9 are adopted P0 contracts; their remote methods remain unimplemented. This document changes no peer's ownership or existing deployment restrictions.

## Scope of verification and later acceptance

### P1 implementation (2026-11-09, ONE launch path)

Trony ruling (Owner, 2026-11-09 16:1x JST): one launch path from the start. Aiterm's existing `agent_launch` (and `claude_agent` / `codex_agent` / `grok_agent`) takes an optional `terminal` target + `cwd` (Elegg, accepted shape below); execution (Kiro) uses that same call for every seat, and send/wait/transcript go through Aiterm by `session_id` like any local seat. terminals no longer wraps a live session: no `open`/`close`/bound `native`/`wait`. Remote seat MCP rides Elegg's SSH reverse forward (R12, terminal `127.0.0.1:P` stable per terminal) to Molly's container-loopback ingress.

Settled peer contracts: Kiro #765 (execution uses `connection.target` + `watch`), Elegg aiterm-mcp remote-terminal.md (binding ref, `serve` tools, launch `terminal` argument), Mika #772 (native credential union `{nativeKeyRef, revision}`), Molly #767 (in-parent mount), Belorta #768 (member terminalId/projectRoot).

```mermaid
flowchart LR
  Molly[common entry #767: HTTP /api/terminals, MCP *_terminal] -->|list/get/put/remove, check| Core[core.mjs createTerminalsCore]
  Core --> Reg[registry.mjs]
  Reg <-->|writeAtomic| D10[(stateRoot/terminals.json)]
  Reg -->|nonsecret change terminalId,revision| Conn[connection.mjs]
  Exec[execution #765] -->|target terminalId,memberId,projectRoot,harness| Conn
  Conn -->|internal record| Reg
  Conn -->|native-key withResolved for check/C8, terminalId+memberId+purpose| Mika[usage credentials C5]
  Mika -->|nativeKeyRef + revision only, inside callback| Conn
  Conn -->|terminal ref,target,trustRevision,credentialRevision + cwd + accountOwner| Exec
  Exec -->|agent_launch terminal + cwd, then session_id calls| Aiterm[local Aiterm: routes the seat to the terminal]
  Aiterm -->|bound SSH, R12 reverse forward for seat MCP| Mac[Owner Mac: claude in projectRoot]
  Conn -->|any of the 5 harnesses: C8 cli_version, cli_update or cli_install, then cli_auth_status for codex-cli/grok-cli, each with harness; claude-code keeps claude_*| Proc[remote-process.mjs: transient aiterm-remote-terminal serve]
  Proc -->|open answers remoteVersion; serve answers the container's own version; remote older but it opened: launch goes on, provision once in the background| Conn
  Exec -->|observe terminalId after a launch connectivity failure| Probe
  Probe[non-AI availability observer: check retry] --> Conn
  Core -->|self-check at start + after each registry change, observation only| Conn
  Conn -->|lastCheck per terminal, in memory| Core
  Conn -->|check: open then close| Proc
  Proc --> Mac
  Mika -->|watchCredentials available| Conn
  Conn -->|available terminalId| Core
  Core -->|watch terminalId,reachable,observedAt| Exec
  Core -->|TERMINAL_TARGET_MISMATCH + action| Diag[diagnostics.record]
```

| Port (`provides`) | P1 method | Result / classified failure |
| --- | --- | --- |
| mount | `createTerminalsCore({stateRoot, credentials, report, seatProject?, keyReader?})`, exported from `src/bootstrap.mjs` (`keyReader`: [key reader](#key-reader), default none) | `{registry, reachability, connection, maintenance, watch, close}`; `credentials` may be null until Mika's facade lands (targets are then `CREDENTIAL_UNAVAILABLE`). An extra `seatCredentials` option from the mount is ignored (no secret passes through terminals any more) |
| `registry` | `list()`, `get(id)` (null if absent), `put(input)`, `remove(id)`; `ingressUrl` removed (Molly #793: seat MCP target is the container origin Aiterm rewrites; a legacy stored value is dropped on read, an input value is rejected) | Nonsecret projection with `lastCheck` (last check or null, in memory; see [last check](#last-check-on-the-list-trony-request-2026-11-11)) and `maintenance` (last `claude-code` C8 outcome or null, in memory; shape unchanged for Web/Apple); errors `{code, status, message}`: `INVALID_TERMINAL` 400, `TERMINAL_NOT_FOUND` 404, `TERMINAL_EXISTS` 409, `HOST_KEY_FINGERPRINT_MISMATCH` 409, `INVALID_TERMINAL_STORE` 500. Messages name the field, its expected form and the next action, and never echo the submitted value |
| `registry` | `put({..., confirmHostKey: 'SHA256:...'})` | Owner's "confirm the new host key" (only after a changed key): Aiterm's `trust-confirm` scans once and writes only on an equal fingerprint, then the new trust revision is stored. Without it, a record with no trust gets first-use trust (below) |
| first-use trust (accept-new) | save, SSH key applied, `check` — whenever the record has a binding and no `hostTrust` | Like OpenSSH `StrictHostKeyChecking accept-new` (Owner ruling 2026-11-11): bind the trust Aiterm already holds for the binding (never overwritten); if none, `ssh-keyscan -t ed25519` the target once, pass that fingerprint to `trust-confirm` (Aiterm's own scan must be equal) and store the revision. Scan or confirm failure leaves `hostTrust` missing (next save/check retries). Only a later key change stops (`HOST_KEY_MISMATCH` -> `TARGET_MISMATCH`, the Owner confirms the new key) |
| `connection` | `resolveAuthTarget({terminalId})` -> `{remote, os, accountOwner, revision, aitermVersion}` or `{reason}` ([harness auth](#resolve-the-pinned-remote-for-harness-auth-owner-approved-2026-12-07-jst)); `target({terminalId, memberId, projectRoot, harness})` | `{terminal: {ref, target: {host, user, port}, trustRevision, credentialRevision}, cwd: projectRoot, accountOwner: 'owner' / 'terminal-owner'}`. Execution passes `terminal` + `cwd` unchanged to Aiterm's launch and applies the Owner's 1st/2nd slot login only when `accountOwner === 'owner'`. Or `{code, effect:'not_started', reason?, action?}` with code `TERMINAL_UNAVAILABLE` / `CREDENTIAL_UNAVAILABLE` / `TARGET_MISMATCH` / `AGENT_AUTH_REQUIRED` (C8 `cli_auth_status` answered logged-out for `codex-cli` / `grok-cli`; carries `launchRefusal` in Aiterm's own launch-refusal shape, phase `input`, so execution reads it like Aiterm's refusal; exit = the member's next drain, see C8) |
| `connection` | `observe(terminalId)` (no result) | Execution calls it when Aiterm's launch, after a successful `target`, answers a connectivity code (`UNREACHABLE`, `SEAT_FORWARD_UNAVAILABLE`, `HOST_TRUST_STALE`, `CREDENTIAL_*`, `TERMINAL_UNAVAILABLE`). Arms the same non-AI observer as a failed `target` (same backoff, idempotent while armed, `TERMINAL_NOT_FOUND` ends it, inert after dispose); its exit is the `available` event. `HOST_KEY_MISMATCH` / `TARGET_MISMATCH` wait for the registry-change edge instead |
| `connection` | `onAvailable(listener)` -> unsubscribe | `listener({terminalId})` when the terminal is usable again (core republishes it on `watch`) |
| `reachability` | `check(terminalId)` | `{terminalId, observedAt, reachable, reason, action?}`; opens and closes one transient remote process, never launches. Every check on the current record (press, observer, self-check) becomes that terminal's `lastCheck` |
| `maintenance` (C8) | `last(terminalId, harness = 'claude-code')` | `{terminalId, harness, observedAt, before, after, outcome:'current'/'updated'/'failed', loggedIn: true/false/null, aiterm?: {before, after, outcome:'current'/'updated'/'failed'/'unknown'}}` (`loggedIn` is null for harnesses Aiterm checks itself at launch; `aiterm` = the terminal's own Aiterm version before and after this launch's upkeep, additive) |
| watch | `watch(listener)` | `{terminalId, reachable, observedAt}` for execution's pending drain and Molly's surfaces |

Aiterm launch argument (Elegg accepted, next aiterm-mcp release): `terminal` is strict (unknown keys, missing fields or a target differing from the binding -> `TERMINAL_INVALID` / `TARGET_MISMATCH`, never a local fallback); `cwd` is required with it (absolute path on that terminal, else `CWD_UNAVAILABLE` before any session); first scope `harness: claude-code` (others `TERMINAL_HARNESS_UNSUPPORTED`). Revisions are checked at launch; later calls bind by `session_id`.

Rules the code enforces:

- Native mapping (check and C8 processes): `HOST_TRUST_MISSING` / `HOST_TRUST_STALE` / `HOST_KEY_MISMATCH` / `HOST_KEY_FINGERPRINT_MISMATCH` -> `TARGET_MISMATCH`; `CREDENTIAL_UNUSABLE` / `CREDENTIAL_REVISION_STALE` / `AUTH_FAILED` / `CREDENTIAL_NOT_LOADED` / `CREDENTIAL_REQUIRED` -> `CREDENTIAL_UNAVAILABLE` (aiterm-mcp 0.67.0: a handle key must be loaded by `credential-load` on stdin before an open; for a secret-backed launch, execution (#814) calls the parent ingress.seatCredential.loadTerminalKey port (#813) with metadata only; the parent resolves inside Mika's expectedRevision-bound callback and sends the key only on stdin. Terminals resolves its own check/C8 key through Mika's callback, rechecking generation/dispose immediately before that load); `UNREACHABLE` / `REMOTE_AITERM_*` / `CONNECTION_LOST` / anything unclassified -> `TERMINAL_UNAVAILABLE`. Only the code, Elegg's plain `action` and the host appear; raw native text is dropped. Every `TARGET_MISMATCH` from `target` is recorded through `report` with its action so the Owner sees it.
- Missing `hostTrust`, a non-absolute `projectRoot` or a missing `memberId` -> `TARGET_MISMATCH` before any process starts. `accountOwner` is returned from the registry, not asserted by the caller.
- Aiterm holds credential and trust in UID1000. For native keys, Mika's callback gives only `{nativeKeyRef, revision}`; the binding ref and revisions are public metadata. Secret-backed targets carry only `{handle, revision}`; execution (#814) calls the parent `loadTerminalKey` port (#813), which resolves inside Mika's revision-bound callback and sends key bytes only on credential-load stdin. A raw key string in a target is refused as `CREDENTIAL_UNAVAILABLE`; each `target` resolves again.
- `HOST_TRUST_STALE`: terminals re-reads Aiterm's status and stores the new trust revision; that registry change emits `available` and execution re-targets.
- Exits (no sticky state): a failed `target` for availability or credential records the terminal as wanted. Mika's `{available:true}` event for its handle, a registry change, or a successful observer `check` emits `available`. The observer is an in-process timer that runs `check` only while some wanted terminal is not yet usable (30 s, doubling to 5 min), stops on success or removal, and never wakes an AI.
- Staleness and lifecycle (`target` and `check` alike):

```mermaid
stateDiagram-v2
  [*] --> Reading: target / check (captures terminal generation before the registry read)
  Reading --> Resolving: record read, generation unchanged, not disposed
  Resolving --> Connecting: Mika binding resolved, generation unchanged, not disposed
  Connecting --> Running: process connected, generation unchanged, not disposed (C8 commands or probe)
  Running --> Closing: commands done
  Running --> Discarding: registry change or dispose; checked before each C8 command, so no later command starts
  Reading --> Discarded: registry change or dispose during the await
  Resolving --> Discarded: registry change or dispose during the await
  Connecting --> Discarding: registry change or dispose while connect was pending
  Discarding --> Discarded: session closed (awaited), no command runs, no C8 record written
  Closing --> [*]: session closed (awaited); target returned only if still current
  Discarded --> [*]: TERMINAL_UNAVAILABLE not_started / check reachable:false (registry change already emitted available)
  Closing --> LoginRequired: target only, C8 cli_auth_status answered false (codex-cli/grok-cli; null/error passes)
  LoginRequired --> [*]: AGENT_AUTH_REQUIRED not_started (launchRefusal phase input), delivery stays queued, no observer armed
  LoginRequired --> Reading: Owner logs in, member's next delivery or launch drains the queue and calls target again
```

  `dispose()` (core `close()`) stops the observer, marks the core disposed and waits for every in-flight `target` / `check` through its discard-close. After dispose nothing starts, no C8 command or record write begins, and the observer cannot be re-armed.
- C8: on `target` with any of the four harnesses (`claude-code`, `codex-cli`, `grok-cli`, `cursor-cli`; any other harness runs no C8, Aiterm answers it at launch; exception: `antigravity-machine` on a switched terminal runs no CLI command on the terminal (C8 skipped, `loggedIn` null, no `agy`, no auth check) and returns the pinned remote input + forward id from the open itself, with strict host key and the existing Aiterm version floors (0.70.113).), before returning, over one transient process: version, then update (or the official install when no CLI answers), then version. `claude-code` uses `claude_version` / `claude_update` / `claude_install` (Aiterm keeps them as aliases, so terminals on any Aiterm work); the other four use Aiterm >= 0.70.9 `cli_version` / `cli_update` / `cli_install` with `{harness}` -> `{op, harness, exit_code, version, output_tail}` (an older terminal answers `REMOTE_AITERM_TOO_OLD`, recorded as `failed`; the launch itself then refuses the same way). Concurrent launches on one terminal **and harness** share the run (per registry generation); a finished run is not reused, so each fresh launch updates again. The outcome is kept for `maintenance.last(terminalId, harness)`; the registry projection's `maintenance` stays the `claude-code` record (shape unchanged for Web/Apple). A failed update never vetoes the target, the installed CLI stays, running CLIs are untouched, and no version is pinned. An unreachable terminal is reported as `TERMINAL_UNAVAILABLE` (the launch could not start either).
- C8 login check (Kiro / Elegg 0.70.9): Aiterm's launch already refuses a logged-out `claude-code` and `cursor-cli` before any session (`AGENT_LAUNCH_NOT_STARTED`, `_meta` launch_error code `AGENT_AUTH_REQUIRED`, phase `input`), so terminals adds no second check for them. `codex-cli` and `grok-cli` have no launch preflight and would stop at their login screen, so for those two C8 ends with `cli_auth_status {harness}` -> `{op, harness, logged_in}` (never the CLI's output). Only a definite `logged_in: false` refuses the target: an error carrying code `AGENT_AUTH_REQUIRED`, `effect:'not_started'`, `harness`, `action` and `launchRefusal` = `{schema:'aiterm.agent-launch-error.v1', harness, code:'AGENT_AUTH_REQUIRED', phase:'input', effect:'not_started', session_created:false, action}`, the same shape execution already reads from Aiterm's refusal. Caller contact (Kiro #984): execution's `RemoteSeats.prepare` turns this validated refusal into the Owner's Launch notice (notice only, no wait/observer; [remote-seat.md](../execution/remote-seat.md) Launch notice), and its existing not-started proof requeues the same delivery. Action text: 「<OS>の<CLI名>にログインが必要です。ログインした後に送ったメッセージから起動します」 (CLI名: Codex CLI / Grok CLI). `AUTH_STATUS_UNCONFIRMED`, `CLI_NOT_INSTALLED`, `REMOTE_AITERM_TOO_OLD`, a timeout or a non-boolean answer is `loggedIn: null` and never vetoes. Named protection: a launch into a logged-out CLI sits at its login screen, so the delivery would be lost in a stuck session instead of queued. Self-exit: no observer sees a login, so terminals does **not** arm the availability observer for it; execution keeps the delivery queued and the member's next drain (its next delivery or launch after the Owner logs in) calls `target` again, which re-runs `cli_auth_status` and passes. Known limit (Elegg): `codex login status` can read an expired Codex login as logged in; that launch then stops at Codex's login screen as before 0.70.9.
- Known limit (inherited, P3): the Owner's 2nd-slot login is supplied by execution at launch; terminals no longer reads any login.

- Misuse resistance (Owner 2026-11-09 「AIが使い方を間違えないように」): the MCP tool descriptions (`src/terminals-mcp.mjs`, member `terminalId`/`projectRoot` in `src/members/profiles-mcp.mjs`) state each field's meaning and form, that keys are given only as a 1Password reference or through the secret input card (never in an argument or message), that `projectRoot` is an absolute path on that terminal, and what each error means with its next action. The registry rejects malformed input with a message naming the field, its expected form and the next action, never echoing the value; a ref field holding something key-like (`-----BEGIN`, `op://`, `ssh-ed25519` ...) is refused with the secret-input instruction.

Test double for execution: `test/helpers/terminals-native-double.mjs` (`fakeConnection` with `target`/`onAvailable`, plus `fakeNative` / `fakeSecrets` for the ports terminals consumes).

#### Key setting from the app (Trony ruling 2026-11-09)

Gap found by Admi: Owner HTTP had no key route, `bind_terminal_key` takes an Aiterm-held UUID the Owner never sees, Mika's `credentials.bind` had no live caller, and `target` accepted only a native key. Adopted route, owner terminals (HTTP + registry):

```mermaid
sequenceDiagram
  participant App as Owner app (Admi / Ziz)
  participant T as terminals HTTP + registry
  participant M as Mika credentials
  participant E as execution (Kiro)
  participant P as parent application services (Molly)
  participant A as Aiterm UID1000 (Elegg)
  App->>T: POST /api/terminals/:id/keys/ssh|sudo
  T->>A: ssh, no binding yet: register --host --user --port (keyless; native terminals reuse the native binding ref)
  T->>M: requestTerminalKey({terminalId, purpose, label}) (Owner origin, botId null)
  M-->>T: {secretRequest: {id, label, inputOptions}}
  T->>T: store sshKeyRequest / sudoKeyRequest (projection sshKeyPending / sudoKeyPending)
  T-->>App: {secretRequest: {id, label, inputOptions}}
  App->>M: existing secret dialog -> POST /api/secret-requests/:id/submit (1Password reference first)
  M->>M: bind(requestId, {terminalId, purpose}) -> handle
  M-->>T: watchCredentials {terminalId, purpose, handle, revision, available, reason, requestId}
  T->>T: only when requestId is the pending request: store sshKeyRef / sudoKeyRef + keySource 'secret', clear the request (registry change -> available)
  Note over T,M: start: for a pending request, credentials.current({terminalId, purpose}) recovers a missed event
  App->>T: DELETE /api/terminals/:id/keys/ssh|sudo
  T->>M: unbind(handle, {terminalId, purpose}) then clear ref, source and request
  Note over T,E: target carries only binding and credential metadata
  E->>P: ingress.seatCredential.loadTerminalKey({terminalId, memberId, ref, handle, revision})
  P->>M: withResolved(handle, {terminalId, memberId, purpose: terminal.ssh, expectedRevision: revision})
  M-->>P: key inside the revision-bound callback only
  P->>A: credential-load through seat runner stdin
  A->>A: per-terminal private ssh-agent
```

Pending-key lifecycle (per terminal and kind). Every read-then-write on one terminal (put, remove, key request/apply/remove) runs in one per-terminal order, and each key write is conditional inside the registry writer:

```mermaid
stateDiagram-v2
  [*] --> NoKey
  NoKey --> Pending: POST keys/kind -> request id R stored (conditional on unchanged host/user/port; else 409 TERMINAL_CHANGED)
  Configured --> Pending: POST again (key stays until the new card binds)
  Pending --> Pending: POST again -> new id R2 replaces R (a late R is ignored)
  Pending --> Configured: event or current() with requestId == pending R -> ref + keySource secret, request cleared
  Pending --> NoKey: DELETE -> unbind(ref or null = scope cancel of pending cards) + clear; a late R is ignored
  Configured --> NoKey: DELETE -> Mika unbind, then clear ref/source/request
  Pending --> Retarget: host/user/port changed -> request, bindingRef and hostTrust cleared; late R ignored
  Configured --> Retarget: host/user/port changed -> bindingRef and hostTrust cleared; a native ssh key (Aiterm binding to the old target) is cleared and unbound, a card key stays
  Retarget --> Pending: POST keys/ssh -> new keyless Aiterm binding for the new target, then confirmHostKey
```

`confirmHostKey` together with a target change is refused (confirm the new target after its binding exists). A trust rebind from the observer is conditional on the record revision it read. `core.close()` stops taking events, then joins startup reconciliation and every in-flight key operation before the mount closes the credential provider. Key kinds are only the own keys `ssh` / `sudo`; events apply only with `requestId` equal to the pending request (Mika adds `requestId` to the event and `current`).

| Item | Contract |
| --- | --- |
| Registry fields | `sshKeyRef` / `sudoKeyRef` (Mika handles), `keySource` / `sudoKeySource`: `terminal-native` (Owner terminals, Aiterm-held key registered through Mika's registerNative; the default for a ref without a source) or `secret` (set through the secret card). op vs stored is never recorded. `bindingRef`: Aiterm's public binding (target + known_hosts + trust). `sshKeyRequest` / `sudoKeyRequest`: the pending secret request. All of these except the refs are internal: `put` refuses them from a caller. A native key bound through `bind_terminal_key` clears `keySource` and a pending ssh request. Projection: `sshKeyConfigured`, `sudoKeyConfigured`, `keySource`, `sudoKeySource`, `sshKeyPending`, `sudoKeyPending`; never a handle, key, password or op:// reference |
| `target` | `terminal-native`: `{ref: nativeKeyRef, target, trustRevision, credentialRevision}` as today. `secret`: `{ref: bindingRef, target, trustRevision, credential: {handle, revision}}` (no credentialRevision). `sudoCredential: {handle, revision}` when a sudo key is set. The target carries metadata only. For a secret key, execution (Kiro #814) calls the parent `ingress.seatCredential.loadTerminalKey` port (#813) before launch; the parent resolves the handle inside Mika's `withResolved` callback at `expectedRevision` and sends key bytes only on the seat runner stdin to Aiterm `credential-load` (aiterm-mcp 0.67.0). Execution never receives or resolves key bytes. |
| Check / C8 | Same target data through `remote_terminal_open`; its `target` is exactly `{host, user, port}` (Aiterm's input is strict: an extra key such as `os` fails SDK validation, 2026-11-10 macbook). An uncoded tool error is `REMOTE_TERMINAL_CALL_FAILED` (-> `TERMINAL_UNAVAILABLE`), never `REMOTE_AITERM_UNAVAILABLE`, so it starts no provision. Before its own open terminals loads a handle key the same way: Mika's `withResolved` callback (context `expectedRevision` = the handle revision in the target, Mika's contract as Molly #813 uses it; a changed revision loads nothing) pipes the value to `aiterm-remote-terminal credential-load --ref --terminal-id --handle --revision --purpose ssh-key` on stdin (never argv, never kept); a failed load is `CREDENTIAL_UNAVAILABLE`, exited by Mika's availability event |
| HTTP (Owner) | `POST /api/terminals/:id/keys/{ssh,sudo}` -> `{secretRequest}`; a non-empty body is `400 KEY_IN_REQUEST_REFUSED` (the key goes only into the card). `DELETE` -> `{terminal}`. Errors: `INVALID_KEY_KIND` 400 (use ssh or sudo), `TERMINAL_NOT_FOUND` 404, `CREDENTIAL_UNAVAILABLE` 503 (secret input not mounted), `TERMINAL_UNAVAILABLE` 503 (Aiterm could not create the binding) |
| Mika contract | `credentials.requestTerminalKey({terminalId, purpose, label, os?})` (`os` only with `terminal.login`, picks the card text per OS, Mika #1060), `watchCredentials` event `{terminalId, purpose, handle, revision, available, reason, requestId}`, `current({terminalId, purpose})` -> `{handle, revision, available, requestId}`, `unbind(handle | null, {terminalId, purpose})` (null = scope cancel), `credential(handle, context)`. Purposes `terminal.ssh` / `terminal.sudo` (Mika aliases of ssh-key / sudo-key) |
| Exits | A submitted key emits a registry change -> `available`. DELETE leaves the terminal registered; `target` then answers `CREDENTIAL_UNAVAILABLE` reason `SSH_KEY_UNSET` with action "set the SSH key of terminal X" until a new key is set |

#### Self-service registration and assignment (Trony request 2026-11-10, design)

Windows app added 2026-11-11 (Trony ruling: the Windows app reproduces the Mac app, Anis W-MAC 16c): it adds and attests its own PC through the same S1/S2/S4 routes; differences in the Windows app table below.

Gap found on Apple 1.0.6 (122) and Web (Ziz `owner-steps.md`): a normal user cannot finish without internal knowledge. (1) Remote Login must already be on, unstated. (2) The chosen key's public key must already be in the Mac's `~/.ssh/authorized_keys`. (3) Host trust needs `ssh-keygen -lf` typed in Terminal. (4) The member folder must already exist, unchecked. Found while drawing this: (5) the Mac must already have Aiterm's remote side (`aiterm-mcp` and its runtime), else `REMOTE_AITERM_UNAVAILABLE`; (6) a folder under Desktop/Documents/Downloads is refused to SSH processes by macOS privacy (TCC) unless Remote Login's "full disk access for remote users" is on.

Rule: the Owner finishes with only what the screens offer. No Terminal command, no key file or `op://` knowledge, no hidden precondition. Wrong-target protection stays (Aiterm writes trust only when its own scan equals a fingerprint obtained over an authenticated channel); the person no longer carries the fingerprint by hand. No secret value appears on a screen, in chat or in a terminals field. Key choice stays as ruled (K-R3VC55): pick from 1Password (Mika #836) or paste; no generated key, no pairing command.

```mermaid
flowchart LR
  MacApp[Apple app running on that Mac / Rapi] -->|S1 this-Mac facts: host, user, Remote Login on/off, default folder| Form[Add / edit terminal screen: Rapi, Admi, Anis]
  MacApp -->|S2 attest terminalId + host-key SHA256 read on the Mac itself| H[terminals HTTP]
  WinApp[Windows app running on that PC / Anis] -->|S1 this-PC facts: host, user, OpenSSH Server listening on/off, default folder| Form
  WinApp -->|S2 attest terminalId + host-key SHA256 read on the PC itself| H
  Form -->|PUT target| H
  H --> Reg[registry]
  H -->|trust attest| Conn[connection]
  Conn -->|trust-confirm --ref --fingerprint: scan, write only on equal| A[Aiterm UID1000 / Elegg]
  Conn -->|first use, no trust held: ssh-keyscan fingerprint -> trust-confirm| A
  Form -->|POST keys/ssh, card picker or paste| Mika[Mika credentials]
  H -->|POST check| Chk[reachability.check]
  Chk -->|open; refused / timeout / AUTH_FAILED / REMOTE_AITERM_*| A
  Chk -->|REMOTE_AITERM_UNAVAILABLE or TOO_OLD: provision before MCP open, then reopen| A
  Chk -->|evidence reason + action: CONNECTION_REFUSED, AUTH_FAILED, ...| Form
  Form -->|POST authorize-key: one-time Mac login password card| Mika
  Mika -->|S4 password once, inside withResolved, stdin only| Conn
  Conn -->|authorize-key --ref: password auth over trusted host, append the loaded key's public key| A
  Editor[Member editor: Ziz, Admi] -->|save terminalId + projectRoot| Mem[members / Belorta]
  Mem -->|S5 folder inspect / create| Fold[terminals.folder]
  Fold -->|path_status, make_dir over the bound SSH| A
  A --> Mac[(Registered Mac)]
```

Screen flow (one path for Apple, Windows and Web; the app on that machine fills and confirms what it can). Everything below written for the Mac app holds for the Windows app on that PC, with the Windows differences in the table after the flows (os `windows`; the Owner text names the OS through `label(os)`):

1. 端末を追加. On that Mac's Apple app, 「このMacを追加」 fills host (primary LAN IPv4), user, port 22, 自分の端末. If Remote Login is off (loopback port 22 refused), the screen says so and offers 「共有設定を開く」 (`x-apple.systempreferences:com.apple.Sharing-Settings.extension`). On Web/iPhone the form states the precondition in one line with the same words.
2. 保存. The Mac app attests its host key at once (S2). Registered elsewhere, an untrusted terminal's detail says 「このMacでBellTeamアプリを開くと、自動で確かめます」 (only for `HOST_TRUST_MISSING`: S2 attests untrusted terminals only, so a changed key (`HOST_KEY_MISMATCH` / `HOST_TRUST_STALE`) gets the fingerprint step on a Mac too, action 「<host> のMacを確かめてください。Webの「端末」でこの端末の指紋を確かめて…」) and the Mac app offers 「このMacを確かめる」 (one press) for a terminal whose host is one of its own addresses. The manual fingerprint sheet stays only under 「ほかの方法」 for a Mac without the app.
3. SSH鍵 → 設定する → 1Passwordの鍵から選ぶ (or paste). Then つながるか確かめる runs automatically.
4. Check result in plain words with one button. Reasons are evidence, not diagnoses, so the screen offers the likely fix without asserting the cause: `CONNECTION_REFUSED` → 「Macのリモートログインがオンか確かめてください」 + 共有設定を開く (Mac app); `AUTH_FAILED` → 「この鍵がまだMacに入っていないかもしれません」 + 「このMacにこの鍵を入れる」 → one-time card 「このMacのログインパスワード（1回だけ使い、保存しません）」; Aiterm missing/old → provisioned automatically, no button; `UNREACHABLE` → 「Macが起きていて、同じネットワークにあるか」.
5. Member editor → 動かす場所 = terminal. フォルダ is prefilled `/Users/<user>/BellTeam/<member slug>` and changed only through the folder picker (S6 below); typing a path is a hidden fallback. On save, a missing folder returns `FOLDER_MISSING` with 「このフォルダを作って保存」; a permission-refused folder (TCC is one possible cause) returns `FOLDER_NOT_PERMITTED` with 「Macがこのフォルダを開かせてくれません。Desktop/書類/ダウンロードの外を選ぶか、リモートログインの『フルディスクアクセス』をオンにしてください」.

| Flow | From -> to | Payload / protection |
| --- | --- | --- |
| S1 | Apple app on the Mac (Windows app on the PC: see Windows app row) -> its own form | Local facts only (IPv4 list, `NSUserName`, loopback TCP 22). Nothing secret. Editable; the server stores only what is saved |
| S2 | Apple app on the Mac, or Windows app on the PC -> `POST /api/terminals/:id/trust {fingerprint}` (Owner session) -> connection -> Aiterm `trust-confirm` | `SHA256:` of the Mac's ed25519 host key, read on the Mac itself (sandbox read of `/etc/ssh/ssh_host_ed25519_key.pub` or a loopback SSH handshake to 127.0.0.1:22, Ziz's choice). Same authority as today's manual sheet. Aiterm scans from the server and writes only on equality, so another machine answering that address gets `HOST_KEY_FINGERPRINT_MISMATCH` (「このアドレスで答えているのは、このMacではありません」) |
| S3 | check -> Aiterm open / `provision` | Open signature unchanged. Evidence codes passed through as reasons: `CONNECTION_REFUSED` (new, distinct from `UNREACHABLE` timeout), `AUTH_FAILED`. `REMOTE_AITERM_UNAVAILABLE` / `TOO_OLD` -> `aiterm-remote-terminal provision --ref R`: a trusted, key-authenticated SSH bootstrap before any MCP open that installs a product-owned user-local runtime (macOS arm64/x86_64: Node + Aiterm + tmux with libraries; no Homebrew/npm/sudo on the Mac), staged and smoke-tested before activation, running seats and the previous install preserved -> `{schema:"aiterm.remote-provision.v1", ref, result:"PROVISIONED"/"ALREADY_CURRENT", version}`, then one reopen |
| S4 | App -> `POST /api/terminals/:id/keys/ssh/authorize` -> Mika one-shot request -> terminals `withResolved` once -> Aiterm `authorize-key --ref` stdin | Requires current trust (refused with `HOST_TRUST_MISSING` before any password is asked) and a loaded key. Aiterm reads the password as raw UTF-8 stdin until EOF, uses one password-only attempt against the trusted host (strict binding known_hosts; no keyboard-interactive fallback), appends the public key of the key it holds for that ref when absent (`~/.ssh` 0700, `authorized_keys` 0600) -> `{schema:"aiterm.remote-key-authorization.v1", ref, result:"AUTHORIZED"/"ALREADY_AUTHORIZED"}`; failures exit 2 with `aiterm.remote-binding-error.v1` codes, including `PASSWORD_REJECTED` / `PASSWORD_AUTH_DISABLED` and distinct trust/key/network/write codes. The password is never stored, never in argv or logs; Mika discards it after the single consume |
| S5 | Members save -> `terminals.folder({terminalId, path, create?})` -> Aiterm `path_status` / `make_dir` | Absolute path on that terminal. Aiterm `remote_terminal_command({op:"path_status"|"make_dir", path})` (absolute only; make_dir = mkdir -p then fresh status) -> `{op, exists, directory, writable}`; EPERM/EACCES (an inaccessible parent included) -> `FOLDER_NOT_PERMITTED`, never "missing". terminals maps to `FOLDER_MISSING` (false/false) / `FOLDER_NOT_DIRECTORY` (true/false) / `FOLDER_NOT_PERMITTED` / `TERMINAL_UNAVAILABLE`. `create` runs only on the Owner's press. An unreachable terminal does not block the save: members saves and marks the folder unchecked; launch keeps `CWD_UNAVAILABLE` as the final guard |

Windows app on that PC (Anis, W-MAC 16c; same routes, no Aiterm change; the S4 card text comes from Mika's per-OS message):

| Step | Windows app (os `windows`) | Difference from the Mac app |
| --- | --- | --- |
| S1 「このPCを追加」 | host = primary LAN IPv4; user = `Environment.UserName` (the local account name OpenSSH logs in with, e.g. `kite_`; a Microsoft-account PC still uses this local name); port 22; os `windows`; 自分の端末 | Domain accounts (`DOMAIN\user`) are not prefilled: the field stays editable and empty, since the SSH user form is the domain admin's choice |
| S1 server check | Loopback TCP 127.0.0.1:22 refused -> 「OpenSSH サーバーがオンになっていません」 + 「オプション機能を開く」 (`ms-settings:optionalfeatures`), text as `REMOTE_LOGIN.windows` (add OpenSSH Server, start the 「OpenSSH SSH Server」 service) | Loopback success does not prove LAN reach (Windows Firewall); step 4's check is the proof, and its `UNREACHABLE` action names Windows |
| S2 attest | `SHA256:` of the PC's ed25519 host key, read on the PC itself: `C:\ProgramData\ssh\ssh_host_ed25519_key.pub` or a loopback SSH handshake to 127.0.0.1:22 (Anis's choice) -> `POST /api/terminals/:id/trust {fingerprint}` | Same route, same results table. Another device's detail for an untrusted `windows` terminal says 「<host> のWindowsを確かめてください。そのWindowsでBellTeamアプリを開くと、自動で確かめます」 (only `HOST_TRUST_MISSING`, like the Mac); the app offers 「このPCを確かめる」 for a terminal whose host is one of its own addresses |
| S4 key authorize | terminals passes `os: 'windows'`; Mika's card says 「このPCのログインパスワード（1回だけ使い、保存しません）。Microsoftアカウントでサインインしているときは、そのパスワードです（PINではありません）。」 (Mika #1060; Linux 「このLinuxの…」, Mac unchanged; the app tells the card by purpose `terminal.login`) | Aiterm writes an Administrators member's key to `C:\ProgramData\ssh\administrators_authorized_keys`, others to `~\.ssh\authorized_keys` (Windows and Linux terminals row) |
| Folder | Default `C:\Users\<user>\BellTeam\<member slug>`; the app may use its native folder dialog for 「このPC」 (same `X:\` paths) | No Full Disk Access text (macOS only) |

S2 route (step 3, first part; Ziz builds against it): `POST /api/terminals/:id/trust {fingerprint: "SHA256:<43 base64>"}` (Owner session; any other body field is refused).

| Result | Meaning / screen action |
| --- | --- |
| 200 `{terminal}` | Trusted. When the terminal has no Aiterm binding yet (no key set), terminals first creates and saves the keyless binding for this target (a failed scan is retried on it; the later key setting reuses it) |
| 400 `INVALID_TERMINAL` | Not a `SHA256:` fingerprint, or extra fields |
| 404 `TERMINAL_NOT_FOUND` | No such terminal |
| 404 (no JSON `code`) | Older body without this route: keep the manual sheet |
| 409 `HOST_KEY_FINGERPRINT_MISMATCH` | Aiterm's own scan of host:port did not present this key: another machine answers that address. Nothing is written |
| 409 `TERMINAL_CHANGED` | host/user/port changed meanwhile; attest again |
| 503 `TERMINAL_UNAVAILABLE` | Aiterm could not bind or scan now (Mac asleep/unreachable once Aiterm reports an empty scan as `UNREACHABLE`); retry later |

No MCP tool: only the app on that Mac or PC can read the fingerprint, so an AI has nothing truthful to pass. `trust-confirm` exit 2 is read as its one JSON line and only `code` is kept (`UNREACHABLE` / `REMOTE_AITERM_UNAVAILABLE` -> 503, anything else -> 409); the existing `PUT confirmHostKey` shares this mapping.

Step 3 terminals contracts (rest; built against Elegg's accepted contract and Mika #855, runnable once Elegg's release is live):

```mermaid
sequenceDiagram
  participant App as App (Ziz / Admi)
  participant T as terminals HTTP + core
  participant M as Mika credentials
  participant A as Aiterm UID1000
  App->>T: POST /api/terminals/:id/keys/ssh/authorize (empty body)
  T->>T: needs hostTrust (else 409 HOST_TRUST_MISSING, no card) and an SSH key (else 409 SSH_KEY_UNSET)
  T->>M: requestTerminalKey({terminalId, purpose: terminal.login, label, os})
  T-->>App: {secretRequest} (pending login request kept in memory with the binding ref and generation)
  App->>M: existing secret dialog submit (paste only)
  M-->>T: watchCredentials {purpose: terminal.login, handle, requestId}
  T->>T: only the pending requestId, same generation; else unbind(handle) and drop
  T->>A: card key: credential-load (as check does)
  T->>M: withResolved(handle, {terminalId, memberId: null, purpose: terminal.login}) once
  M-->>T: password inside the callback (Mika revokes the handle first)
  T->>A: authorize-key --ref R, password on stdin
  A-->>T: AUTHORIZED / ALREADY_AUTHORIZED, or exit 2 code
  T->>T: keyAuthorization {requestId, outcome, observedAt} on the projection; success emits available
  App->>T: GET terminal until keyAuthorizationPending is false, then POST check
```

| Port / route | Contract |
| --- | --- |
| `POST /api/terminals/:id/keys/ssh/authorize` -> `core.keys.authorize(id)` | Body must be empty (`KEY_IN_REQUEST_REFUSED` otherwise). 200 `{secretRequest}`; 404 `TERMINAL_NOT_FOUND`; 409 `HOST_TRUST_MISSING` (action: 「このMacを確かめる」 first; no password is asked); 409 `SSH_KEY_UNSET`; 503 `CREDENTIAL_UNAVAILABLE`. A new POST replaces the pending request (Mika drops the old value). Projection: `keyAuthorizationPending` (true from the POST until the outcome is recorded; a repeated event is not consumed twice), `keyAuthorization: {requestId, outcome, observedAt}` (memory only; outcome `AUTHORIZED` / `ALREADY_AUTHORIZED` only from a valid Aiterm receipt (`schema: aiterm.remote-key-authorization.v1`, `ref` equal to the binding used, `result` one of those two); an exit 0 with any other or unreadable output is `AUTHORIZATION_UNCONFIRMED` (try again; the password was consumed) / `PASSWORD_REJECTED` / `PASSWORD_AUTH_DISABLED` / `TERMINAL_CHANGED` / `TERMINAL_UNAVAILABLE` / `CREDENTIAL_UNAVAILABLE` / Aiterm's other code). After a restart the pending request is gone and Mika's login handle is revoked: the app asks again |
| `POST /api/terminals/:id/folder {path, create?: true}` -> `core.folder({terminalId, path, create})` | `path` absolute, no trailing `/`, no `..` (400 `INVALID_PATH`). 200 `{terminalId, path, observedAt, exists, directory, writable, reason}`; `reason` null when usable, else `FOLDER_MISSING` / `FOLDER_NOT_DIRECTORY` / `FOLDER_NOT_WRITABLE` / `FOLDER_NOT_PERMITTED` / `TERMINAL_NOT_FOUND` / the check's reasons (`TERMINAL_UNAVAILABLE`, `CONNECTION_REFUSED`, `AUTH_FAILED`, ...) with `action`. Availability is a reason, never an HTTP error, so members can save an unchecked folder. `create` runs `make_dir` then reports fresh status. Same transient process as check (credential load, provision) |
| check reasons and actions | `CONNECTION_REFUSED` (new) -> `TERMINAL_UNAVAILABLE` with reason kept. Every terminals-owned `action` and secret-card `label` is Japanese, because the Owner reads it as is (for example `CONNECTION_REFUSED`: 「Macの「システム設定 > 一般 > 共有」で「リモートログイン」がオンか確かめてから…」, `AUTH_FAILED`: 「この鍵がまだMacに入っていないかもしれません…」, labels 「端末 <id> のSSH鍵 / sudoパスワード / Macのログインパスワード」). The same reason/action reach `target` failures |
| provision | In every transient process (check, folder, C8 before a launch): an open answering `REMOTE_AITERM_UNAVAILABLE` / `REMOTE_AITERM_TOO_OLD` runs `aiterm-remote-terminal provision --ref R` once (key already loaded), then reopens once (the terminal cannot open at all, so nothing waits on a launch that could not happen). A failed provision keeps the original reason; the next check retries. **Before a launch (C8) it also runs when the open succeeded but the terminal's Aiterm is older than the container's, in the background: the launch never waits for it** (see [Keep the terminal's Aiterm at the container's version](#keep-the-terminals-aiterm-at-the-containers-version-trony-ruling-2026-11-19)) |

No MCP tool for authorize or folder: the password goes only into the card, and members calls `folder` itself on save.

Guards added and their exits: `CONNECTION_REFUSED` (protects nothing; availability) exits on the next check once the Mac accepts SSH. `AUTH_FAILED` (credential to wrong target) exits on `AUTHORIZED` / `ALREADY_AUTHORIZED` or a new key. Authorize without trust (secret exposure: a password to an unverified host) exits on S2 trust. `FOLDER_*` (wrong folder) exits on a created/changed folder revision. No new sticky state.

Owner split and order:

| # | Owner | Part | Depends on |
| --- | --- | --- | --- |
| 1 | Crust | This design (README + overall DFD RT18-RT21) | — |
| 2a | Elegg | Accepted counter-contract (`/srv/bellteam/bots/bot-c2adbe04/docs/aiterm-self-service-contract-20261110.md`): `CONNECTION_REFUSED`; `authorize-key --ref`; `path_status` / `make_dir`; pre-MCP `provision --ref` with a self-contained macOS runtime (replaces today's `brew install tmux` setup); `trust-confirm` answers `UNREACHABLE` on an empty scan | 1 |
| 2b | Mika | Accepted, PR #855: `requestTerminalKey({terminalId, purpose:'terminal.login', label})`, paste only; value held only in usage memory; `withResolved` revokes the handle first and consumes once (a second call gets `SECRET_REQUEST_CLOSED` / `SECRET_CREDENTIAL_REVOKED` before any value); `PASSWORD_REJECTED` or a usage restart needs a new request | 1 |
| 2c | Ziz | Feasible, no new dependency: S1 (getifaddrs IPv4, `NSUserName`, loopback 22 probe) and S2 by a loopback SSH handshake that stops after key exchange and verifies the ed25519 signature over H (the sandbox denies reading `/etc/ssh`). A failed signature posts nothing and falls back to the manual sheet. Builds against the S2 route | 1, S2 route |
| 3 | Crust | terminals: `POST :id/trust` (#856), `POST :id/keys/ssh/authorize`, `folder` port + HTTP, reason/action mapping, provisioning in transient processes | 2a, 2b |
| 4 | Belorta | Member save calls `terminals.folder`; default folder; `FOLDER_*` passthrough | 3 |
| 5 | Admi (Web), Ziz (Apple) | Screens: precondition line, reason actions, authorize button + card, trust auto-attest / 「このMacを確かめる」, folder prefill + create | 3, 4 (2c for Apple) |
| 6 | Trony / Centi | Body cut, product acceptance on a Mac with Remote Login off and an unauthorized key, then the Owner's real run | 5 |

Kiro (execution) and Molly (mount) need no change: launch already refuses a missing cwd, routes live in `http-terminals-api.mjs` / `terminals-mcp.mjs`. Skipped on purpose: Bonjour discovery of Macs. TOFU was skipped here at first; reversed by the Owner ruling 2026-11-11 (first-use trust row in the port table): the manual sheet is only for a changed key.

#### Folder picker (S6, Owner request 2026-11-10 09:4x JST, design)

Owner: 「リモートフォルダ指定を、テキスト入力させるのやめてくれ。」 The member editor's フォルダ for a terminal is chosen on screen from that terminal's real folders, not typed. One public route for every client; screens own the picker.

```mermaid
flowchart LR
  Editor[Member editor picker: Admi Web, Ziz Apple] -->|S6 GET /api/terminals/:id/folders?path=| H[terminals HTTP]
  H --> L[core.folders -> connection transient process]
  L -->|remote_terminal_command list_dirs path? / credential load, provision as check| A[Aiterm UID1000 / Elegg]
  A --> Mac[(Registered terminal)]
  Editor -->|新しいフォルダ: POST :id/folder path=current/name, create| H
  Editor -->|chosen path as projectRoot on save| Mem[members save, S5 check unchanged]
  MacApp[Apple app on that same Mac] -.->|may use its native folder panel instead| Editor
```

| Route / port | Contract |
| --- | --- |
| `GET /api/terminals/:id/folders[?path=<abs>]` -> `core.folders({terminalId, path})` | `path` omitted = the terminal user's home. Else absolute, no trailing `/` (except `/`), no `..`; at most one `path` query (400 `INVALID_PATH`). Always 200 otherwise, like `folder`: `{terminalId, observedAt, home, path, parent, entries: [{name, path}], truncated, reason, action}`. `reason` null = listed: `entries` are the subfolders only (a symlink to a folder counts; names starting with `.` left out), ordered by name, at most 500 (`truncated: true` past that); `parent` = dirname, null at `/`. Otherwise `entries: []` and `reason` = `FOLDER_MISSING` / `FOLDER_NOT_DIRECTORY` / `FOLDER_NOT_PERMITTED` (that folder), `TERMINAL_NOT_FOUND`, or the check's availability reasons (`TERMINAL_UNAVAILABLE`, `UNREACHABLE`, `CONNECTION_REFUSED`, `AUTH_FAILED`, `HOST_TRUST_MISSING`, `CREDENTIAL_UNAVAILABLE`, ...) with the same `action` (one full Japanese sentence; absent for reasons terminals has no fix for, then the screen shows only its own sentence). A folder command that fails on a reached terminal keeps Aiterm's own code as `reason` (for example `COMMAND_FAILED` when the terminal's `aiterm-remote-terminal` is missing, rabbit 2026-11-11) with an `action` that says the terminal was reached and its Aiterm could not run the folder command; it is never reported as `TERMINAL_UNAVAILABLE`, and `folder` (S5) does the same, so members saves it unchecked; `home` null when unknown. Read only; same transient process as `folder` |
| Aiterm (Elegg, released in aiterm-mcp 0.70.0) | `remote_terminal_command({op: "list_dirs", path?})` -> `{op, home, path, exists, directory, entries: [{name}] \| null, truncated}`; `home` = the SSH user's home; a missing folder or a file answers `exists` / `directory` false with `entries: null` (-> `FOLDER_MISSING` / `FOLDER_NOT_DIRECTORY`), never an empty list; permission refusals -> `FOLDER_NOT_PERMITTED` as for `path_status`. Needs 0.70.0 on both sides: a terminal on an older Aiterm answers `REMOTE_AITERM_TOO_OLD`, which runs the existing `provision` once (server >= 0.69.0) and reopens |
| Create | Existing `POST /api/terminals/:id/folder {path: <current>/<name>, create: true}`, then list `<current>` again and select the new folder. The picker refuses an empty name, `/`, `.`, `..` and more than 255 bytes before sending |

Screen rules (Admi Web, Rapi Apple, Anis Windows):

1. フォルダ shows the chosen path read-only with 「フォルダを選ぶ」. Typed input only under 「ほかの方法 > パスを入力」.
2. The picker opens at the terminal user's home: current path on top, 「上へ」 (hidden at `/`), one row per subfolder (tap opens it), 「このフォルダにする」, 「新しいフォルダ」 (name field + 作る).
3. A `reason` shows its `action` as one plain sentence with 「もう一度」; offline / unreachable (`TERMINAL_UNAVAILABLE`, `CREDENTIAL_UNAVAILABLE`, `TARGET_MISMATCH` and the availability reasons) says the terminal is not reachable now (no empty list that looks like "no folders"); a reached-terminal command failure shows its `action` alone, without the unreachable sentence. `FOLDER_NOT_PERMITTED` on a row's folder (for example macOS privacy on Desktop/書類/ダウンロード) shows the same sentence as S5.
4. The Apple app on that same Mac may use its native folder panel for 「このMac」 (same paths).
5. Acceptance: 360 px shots of the picker: list, subfolder, create, offline.

No new guard or state: listing writes nothing; an unreachable terminal is a reason with an exit on the next press. Save keeps S5 (`folder` check, `CWD_UNAVAILABLE` at launch).

| # | Owner | Part | Depends on |
| --- | --- | --- | --- |
| 1 | Crust | This design (README S6 + overall DFD RT22) | — |
| 2 | Elegg | `list_dirs` in the next Aiterm release: DONE in aiterm-mcp 0.70.0 (terminal side too, via provision) | 1 |
| 3 | Crust | `GET :id/folders` + `core.folders` + double, tests | 1, 2 contract |
| 4 | Admi (Web), Ziz (Apple) | Picker per the screen rules, 360 px shots | 3 (double first) |
| 5 | Trony / Centi / Molly | Body cut + Aiterm release on the server, Owner run | 2, 3, 4 |

#### Registry

`src/terminals/registry.mjs:createTerminalRegistry({stateRoot, onChange?})` owns `<stateRoot>/terminals.json` using the existing `writeAtomic` helper. `terminalId` is either supplied as a lowercase slug at registration (for example `owner-macbook`, matching Mika's handle context) or generated. Methods: `list()`, `get(terminalId)`, `register(record)`, `update(terminalId, patch)`, `remove(terminalId)`. An internal `target(terminalId)` returns a cloned target with credential handles to the connection core only. The public get/list/mutation return excludes handles and exposes configured indicators. Records contain terminalId, host, user, port (default22), os (`macos`), accountOwner (`owner` or `terminal-owner`), optional sshKeyRef (opaque UUID; a terminal is registered first and its key bound later through Molly's `bind_terminal_key`, until then `target` is `CREDENTIAL_UNAVAILABLE` reason `SSH_KEY_UNSET`), optional sudoKeyRef, hostTrust (`{provider, revision}` public nonsecret trust-provider reference), and increasing revision. A missing hostTrust is a target requiring trust enrollment, not implicit trust. No arbitrary private path or raw op:// belongs in this DTO.

Register/update validate exact fields and types before saving; unknown terminal returns null on read and a classified missing error on update. No implicit target substitution. Mutations serialize, load the current store, atomically save a copied next state, then publish one nonsecret change event; save failure preserves prior state and produces no success event. Re-reading on each operation allows corrected source state to recover without a sticky initialization failure. Remove is idempotent and emits only when a record was actually removed. The connection core subscribes to authoritative registry changes to close stale resources/re-evaluate desired bindings; registry never reads secret files, probes a terminal or launches a seat.

Diagram delta: management -> registry validation -> existing atomic JSON writer -> D10 metadata -> nonsecret change -> connection invalidation. Internal target read -> connection -> Mika's private resolved callback -> native adapter. `hostTrust` is a provider reference, while actual trusted host keys/capabilities remain process-local. P1 native and secret signatures will be bound to their owners' returned contracts before their implementation.

P0 checks only descriptor/public-port references, generated function-map consistency, local links and correspondence between this diagram and the overall proposed DFD. No runtime tests, key resolution, terminal connection, sudo, account login or deployment are part of this docs PR.

Implementation must cover terminal registry round-trip and write failure; private-channel/credential redaction; trusted host and exact cwd binding; sleep/reconnect using the same pending receipt; initial folder + BellTeam rule loading; direct MCP seat identity; target-owner 1st/2nd relaunch; sudo-use receipt; and transcript/history/current-work recovery. Each owner tests only its changed boundary once; inherit peer verification. The product completion is the Owner's four conditions, followed by Ziz's rebuild, not merely successful SSH or this P0 PR.

### Windows and Linux terminals (2026-11-10, Owner-approved order via Root)

Goal: a Bot set to a Windows or a Linux terminal with harness `claude-code` launches there exactly like the Mac seat (folder rules, BellTeam instructions + seat MCP, delivery incl. wake of a dead seat, answer, `restart_session`), registered by the Owner through the normal Web/API steps. Live targets: **fox** (Windows, 192.168.1.11, user `kite_`, an Administrators member) and **rabbit** (Linux desktop, 192.168.1.5, user `kite`). No CI or test ever runs on the Owner's Mac. Other harnesses follow after this (parked branch `feat/terminals-c8-all-harness`).

```mermaid
flowchart LR
  Owner[Owner: Web 端末 / API register_terminal os] -->|os macos/linux/windows| Reg[registry.mjs: os enum, per-OS path rule, sudo key only for macos/linux]
  Reg --> Conn[connection.mjs]
  Conn -->|open/command: path in the terminal's native form| Proc[remote-process.mjs: transient aiterm-remote-terminal serve]
  Proc -->|Elegg: provision + serve per OS| Term[terminal: macOS / Linux x64,arm64 / Windows x64 OpenSSH]
  Conn -->|target result adds top-level os, login text only| Exec[execution, Kiro: same agent_launch on every OS]
  Exec -->|agent_launch terminal + cwd native form| Aiterm[Aiterm, Elegg: tmux on macOS/Linux, process runtime on Windows; R12 seat forward]
  Aiterm --> Term
  Conn -->|action text names Mac / Windows / Linux| Surfaces[Web Admi / Apple Rapi]
```

| Item | Rule (terminals owns unless named) |
| --- | --- |
| `os` | Registry accepts `macos` / `linux` / `windows`; the Owner declares it. Elegg (agreed 2026-11-10): `remote_terminal_open` takes an optional `os` **sibling** of the strict `target`; terminals sends it only for `linux` / `windows` (an older strict Aiterm keeps serving macOS). Aiterm probes the real platform before connecting, returns `platform`, and refuses a mismatch as `TERMINAL_OS_MISMATCH` (also from `agent_launch`) -> terminals `TARGET_MISMATCH` with the action 「…登録したOSと違うOSでした。Webの「端末」でOSを直してください」 (named protection: connection to the wrong target; exit: the Owner corrects `os` -> registry change -> `available`). |
| Paths | `macos` / `linux`: POSIX absolute (`/...`). `windows`: drive-absolute native form `X:\...` (backslash; `X:\` is the root, `/` separators are refused so one form travels). All: no `..` segment, no NUL, no trailing separator except the root, at most 1024 characters. Folder picker parent/children are joined with the terminal's separator; entry names never contain `/`, `\` (windows also `:`) or NUL. `projectRoot`, `cwd` and every `path_status` / `make_dir` / `list_dirs` path use this form (Elegg returns the same form). |
| `target` result | Adds top-level `aitermVersion` (string, only when the C8 upkeep open of this same call, on the same selected route, read the receiver's actual Aiterm version; absent otherwise, never a probe, gate or error; the version before any background update) and top-level `os` (outside the strict `terminal` object, which stays `{ref, target:{host,user,port}, trustRevision, ...}`); execution reads it only for the login text (Kiro #970). |
| Privilege | `linux`: the existing `sudoKeyRef` + sudo-use receipts (sudo credential handed to Aiterm as on macOS). `windows`: no sudo; privilege is the registered account's own rights (an Administrators member's OpenSSH session is already elevated), so a `sudoKeyRef` on a `windows` record is refused as `INVALID_TERMINAL` (input validation, it would never be used). |
| Owner text | Every terminals `action` names the terminal's OS (`Mac` / `Windows` / `Linux`) and gives that OS's step: `CONNECTION_REFUSED` macOS 「リモートログイン」, Windows 「設定 > システム > オプション機能」で OpenSSH サーバーを追加し sshd サービスを開始, Linux openssh-server を入れて sshd を開始. `FOLDER_NOT_PERMITTED`'s Full Disk Access text is macOS only. |
| Key authorize | Same self-service route (login password only in Mika's card). Elegg: on Windows an Administrators member's key goes to `C:\ProgramData\ssh\administrators_authorized_keys` (OpenSSH default), others to `~\.ssh\authorized_keys`. |
| Aiterm remote (Elegg, agreed 2026-11-10) | `serve` runs on the BellTeam side; on the terminal Aiterm runs `aiterm-mcp --private-env-stdin`, the folder/smoke subcommands, `aiterm-wait` and the provision/authorize scripts. **0.70.7 Linux**: portable provision + Linux x64/arm64 assets (same `PROVISION_*` codes), `os`/`platform`/`TERMINAL_OS_MISMATCH`, `claude_*` with the official `install.sh` + `~/.local/bin` PATH fix, `agent_launch` on tmux, R12 seat forward. **0.70.8 Windows** (Windows-specific owner per Root's assignment, Black by Elegg's role line): PowerShell bootstrap/assets, platform detection, native `X:\` paths for folder ops/home/cwd, `install.ps1`, Administrators key to `C:\ProgramData\ssh\administrators_authorized_keys` with its ACL, a Windows keeper for R12. `sudoCredential` is never read by Aiterm on any OS. |
| Execution (Kiro, agreed 2026-11-10, #970) | Same agent_launch on every OS; reads `target.os` only for the login text (「Windows/Linux/Macのclaudeにログインが必要」, Mac when `os` is absent). |
| Members (Belorta #966, agreed) | Own form check per the bound terminal's `os` (no import of `paths.mjs`; members is a separately released child), from `terminals.read` -> `{user, os?}` (`os` only when not `macos`); wrong form -> `BOT_PROJECT_ROOT_INVALID` before `terminals.folder`. Default folder: macos `/Users/u/BellTeam/s`, linux `/home/u/BellTeam/s`, windows `C:\\Users\\u\\BellTeam\\s`. Terminals rechecks its full rule at `folder` and at launch. |
| Web (Admi) / Apple (Rapi) / Windows app (Anis) | OS choice at registration; texts from `action`; Apple must decode `os` linux/windows without breaking. The Windows app adds this PC itself and attests its host key ([Self-service registration](#self-service-registration-and-assignment-trony-request-2026-11-10-design)). |

User steps (public, standard Docker/Host): Windows: enable OpenSSH Server and start `sshd` (Automatic); Linux: install `openssh-server`, `systemctl enable --now ssh`. Then in BellTeam Web 端末: add (OS, host, user, port) -> confirm the host key fingerprint -> 「この端末にこの鍵を入れる」 with the login password -> 確かめる -> member: this terminal, folder from 「フォルダを選ぶ」, harness Claude Code. Claude Code itself is installed and kept current by C8; the Owner's account login is supplied by execution's slot (accountOwner owner).

## Last check on the list (Trony request 2026-11-11)

Owner order 11/11 (settings redesign): each item shows its state without a press. Web (Admi, W82) and Apple (Rapi, B6) read the server's last check instead of a result held only in the screen that pressed 届くか確かめる. Overall DFD RT23.

| Item | Contract |
| --- | --- |
| Field | `lastCheck` on every `registry.list()` / `get()` item (HTTP `GET /api/terminals`, `GET /api/terminals/:id`, MCP `list_terminals`). Additive; no other field changes |
| Shape | `null` = 未確認 (never checked since start, or the record changed since). Otherwise `{reachable: true, reason: null, checkedAt}` = つながる, `{reachable: false, reason, action?, checkedAt}` = つながらない. `reason`/`action` are the same as `check`'s (MCP `check_terminal` list). `checkedAt` is ISO UTC: that check's `observedAt`, or the time of the open inside it (a few ms later; the newest wins) |
| Recorded by | `connection.check` itself: the Owner's press (`POST /api/terminals/:id/check`, `check_terminal`), the non-AI observer, and the server's own check. Also every successful open of the current record for any purpose (C8 upkeep before a launch, folder check/picker) records `{reachable: true}` at that time (Trony 11/13: a terminal in use showed the start-up failure). The newest `checkedAt` wins, so a slow check that started earlier never hides a later open. A check that crossed a registry change is not recorded (it describes the old record) |
| Server's own check | Once per registered terminal after start (after key reconciliation), and once after each registry change of that terminal (register, edit, key, trust). Coalesced per terminal: a change during a running self-check runs one more after it. Observation only: no first-use trust, no `watch` event; the press keeps both. No AI wake |
| Failed check exit | Any failed check (self, press, observer) arms the existing non-AI observer (`want`: re-check after 30 s, doubling to 5 min) unless its exit is a registry change (`TARGET_MISMATCH`, `SSH_KEY_UNSET`, `BINDING_UNSET`; that change runs the self-check). The observer ends when a check reaches the terminal (available event), the terminal is removed, or the server stops. A credential-available event for the terminal's key ends the observer and runs one check. So a failure from the start-up minute (body S 2026-11-13 14:03Z: CREDENTIAL_UNAVAILABLE while the usage child came up) is replaced within about 30 s |
| Cleared | A registry change (and removal) drops the old result at once (`null`) until the self-check ends; a server restart starts every terminal at `null` (in memory only; nothing new on disk) |
| Not claimed | `lastCheck` is a past observation: a later sleep of a reachable terminal shows only on the next check or failed use. A screen shows `checkedAt` with it. A press still returns the fresh observation directly |

State: `null` --start or registry change--> self-check --> `{reachable, ...}`; any later check or open on the current record --> new `{reachable, ...}`; `{reachable: false}` (not registry-fixed) --observer re-check--> ... --> `{reachable: true}` (observer ends); registry change --> `null` (and one self-check). No guard: nothing is refused or stopped.

## Keep the terminal's Aiterm at the container's version (Trony ruling 2026-11-19)

Z110 turned Code Mode on for every Claude seat, but Aiterm refuses it on a terminal older than 0.70.76 (`REMOTE_AITERM_TOO_OLD`, checked inside `agent_launch`), so remote seats started without it. Nothing updated the Owner's Mac (0.70.74): `provision` ran only when the open failed at Aiterm's old fixed minimum. Ruling: terminals keeps every remote terminal at the container's Aiterm; no hand updates by host owners.

| Item | Contract |
| --- | --- |
| Versions | Terminal's: `remoteVersion` in the `remote_terminal_open` answer (`aiterm-mcp` >= 0.65). Container's: the version the same `aiterm-remote-terminal serve` process reports as its MCP server (`serverInfo.version`, the container's installed Aiterm). Both are read from the open that C8 already makes; no new process, no file read |
| When | In C8 (`maintain`, before every fresh launch of any of the five harnesses), right after the open succeeded. Not in check, folder or picker (a press never installs software) |
| Rule | Remote < container (numeric `x.y.z`) and the open succeeded -> the terminal can launch the seat on the Aiterm it has, so C8 and the launch go on at once on that open and `provision --ref R` starts in the background (not awaited by the launch, no close, no reopen); the next launch opens the new version. Only when the open itself fails with `REMOTE_AITERM_UNAVAILABLE` / `REMOTE_AITERM_TOO_OLD` (the terminal cannot launch at all, below Aiterm's own minimum) is provision awaited before the reopen, as before. Equal or newer, or either version unreadable: nothing runs (an unknown version never starts an install). No pin: the container's version is the target, so a newer Aiterm in the container moves every terminal on its next launch |
| Failure | A stalled or failed background provision never holds or vetoes a launch (a stalled download used to hold a seat's launch up to 20 minutes). Aiterm's own minimum check still refuses what it must, with its own code. The next launch retries once the failed run has ended. A failed reopen of the awaited (cannot-launch) path is the usual classified failure |
| Concurrency | One provision per terminal at a time: a launch that finds one running (another harness, or the next launch while a slow download runs) joins it and starts no second, so two installs never run on one Mac. No launch waits for it, except the cannot-launch path above |
| Evidence | `maintenance.last(terminalId, harness).aiterm = {before, after, outcome, reason?}`: `current` (equal or newer), `updating` (provision started or joined in the background; `after` = `before` until it ends), `updated` (the background run ended; `after` = the version it reports), `failed` (it ended failed or still older; `reason` = its error code when it has one), `unknown` (a version unreadable). The background run completes the stored evidence of the launches that started or joined it, so one launch each on a terminal shows the result on the next read, and the next launch shows `current` at the new version. Additive on the existing projection; Web/Apple unchanged |
| Not changed | Aiterm's own minimum checks, host trust, credentials, the open-failure provision, running seats (provision keeps them and the previous install, per Elegg's contract) |

State: terminal Aiterm older --launch C8--> launch goes on at once (`updating`), provision runs in the background --> newer (`updated`), next launch `current`; provision fails or stalls --> same Aiterm (`failed`), launches are never held, the next launch retries. Guard: none added (no refusal; the exit is the next launch). Protected: nothing is refused; the only write is the existing, staged `provision` on a terminal whose key and host trust are already verified.

## Terminals on Aiterm's generic remote surface (Tronie ruling a532, task a532b4, stage 0 design 2026-11-23)

Plan and ruling: Crust's plan `docs/a532b4-remote-terminal-move-plan.md` (Crust's project docs), reviewed by Elegg and accepted by Tronie 2026-11-23; this section is the BellTeam-side contract of that plan. Principle: Aiterm only drives a machine over SSH, standalone; refs, revisions, trust decisions, the credential agent, the seat route and the wording are BellTeam's, so they live here. Today Aiterm holds them (`remote-terminal.ts`, about 575 of 2,624 lines by function role, Elegg's count). This section draws the target. **No behaviour changes in stage 0.**

```mermaid
flowchart LR
  Reg[terminals.registry: target, key handles, host identity]
  Trust[terminals.trust: known_hosts material per terminal + revision, first use, Owner confirm]
  Agent[terminals.credential: one ssh-agent per terminal, key bytes only from Mika's callback]
  Conn[terminals.connection: target = remote + ssh options + forward ids, per-terminal input switch]
  Exec[execution remote-seats: final mcp_config with http://127.0.0.1:P, session names]
  subgraph Aiterm[Aiterm, generic: drive a machine over SSH]
    Remote[remote input + caller-given ssh options]
    Fwd[ensure_forward / release_forward / forward_status: detached keeper, lock, grace, P, ready_at]
    Tools[tools by session: launch, send, read, wait, transcript, image, path ops, CLI ops]
    Install[install-key, install-Aiterm: neutral names]
  end
  Host[(terminal host: remote Aiterm, seat)]
  Reg --> Trust
  Reg --> Conn
  Trust -->|known_hosts file path, revision| Conn
  Agent -->|stable agent socket path| Conn
  Conn -->|remote + ssh options + forward ids| Exec
  Exec -->|ensure_forward id = terminal ref, to 127.0.0.1:D -> P, ready_at| Fwd
  Exec -->|agent_launch remote + ssh + mcp_config final| Tools
  Remote --> Tools
  Tools <-->|ssh with the caller's pinned options| Host
  Fwd <-->|ssh -N -R 127.0.0.1:P:127.0.0.1:D| Host
  Conn -->|install key / install Aiterm with the Owner's one-time password on stdin| Install
  Install --> Host
```

| Piece | Owner after the move | Contract |
| --- | --- | --- |
| Host trust per terminal | terminals (`terminals.trust`) | One known_hosts file per terminal under terminals' state (0600, public host-key lines only) and its revision `sha256:<digest>`; first use accepts a new key (as the Owner's accept-new ruling today), a changed key stops, never re-first-used. The files and revision are the host identity README already lists as terminals' state; Aiterm gets the file path in `ssh.known_hosts_file` and the alias in `ssh.host_key_alias` |
| Credential agent | terminals | One private ssh-agent process per terminal (UID1000); key bytes come only from Mika's callback on stdin and never reach disk; the socket path is stable across keeper restarts (the detached keeper restarts ssh on its own) and goes to Aiterm as `ssh.identity_agent`. Dies with the container: the existing "load once per terminal that has a recorded seat after a body restart" step reloads it |
| Binding check and revisions | terminals | Replaces T1: the revision of the trust file and of the key are checked by terminals before it hands the input out; Aiterm no longer checks refs |
| Seat route | terminals + execution | execution calls `ensure_forward({id: <terminal ref>, remote, to: {host: 127.0.0.1, port: D}})` before the launch, receives P and `ready_at`, writes the seat URLs `http://127.0.0.1:P/api/seat-mcp...` itself and passes them as final `mcp_config`; headers stay `${NAME}` templates with values on Aiterm's private-env channel (kept generic). `route_since` of a seat = `forward_status.ready_at` read through Aiterm's `pty_list` as today. `id` = the existing binding ref at first, so the call joins the keeper, lock and P a running seat already uses: no second keeper, no new P, no seat touched |
| Launch input | terminals returns, execution passes unchanged | `remote: {host, user, port, ssh: {known_hosts_file, host_key_alias, identity_agent, strict_host_key: true}}` where `terminal: {ref, target, os?, trustRevision, credentialRevision}` is returned today. Sent only when both Aiterms carry the surface (the container's schema refuses an unknown field; an older terminal Aiterm strips it silently) |
| Self-service | terminals + Aiterm | install-key (the Owner's password on stdin, only once) and install-Aiterm stay in Aiterm under neutral names, called with the same `ssh` options; the card flow and the words are terminals' / Mika's |
| Wording | terminals | The Japanese actions and `TERMINAL_*` codes move here; Aiterm keeps typed codes and `aiterm/launch_error` structure. `remote-seats.mjs` already classifies them |

State of each terminal's input: `terminal` (today) --switch recorded in terminals' state after a check and C8 ran on `remote` for that terminal--> `remote`; any failure of the switch or of a later `remote` operation on that terminal --fallback--> `terminal` for that terminal. Switch order: the Mac first, then rabbit, then fox. A seat that runs keeps its forward and P at every step (same keeper, same id); a launch that cannot get P launches nothing new and is drained by the existing observer. Guard: none added; the exit of the per-terminal switch is the fallback.

Stages (plan, Tronie): 0 this section and RT25; 1 Aiterm additive release (Elegg: `remote.ssh`, forward tools, `export --ref R`, neutral install names; `terminal` untouched); 2 terminals copies the registry material (known_hosts lines, alias, revision) from `export` and creates the agent, reading nothing of Aiterm's files; 3 check and C8 on `remote`; 4 launches on `remote` (with execution's seam); 5 self-service; 6 Aiterm drops the old input only after the three terminals ran a real period and Tronie confirms. Existing tests already pin the observable contract the stages must keep: `terminals-connection.test.mjs` (target shape, C8, lastCheck, evidence), `terminals-remote-process.test.mjs` (what terminals reads from Aiterm's open/status), `remote-seats.test.mjs` (launch args, refusal classes, notices), `terminals-self-service.test.mjs`; Aiterm pins its own results (R18/R19 fields, status, P stability, `route_since`) in its repo.

### Stage 2: host trust copy and the per-terminal credential agent (Tronie go 2026-11-23; design)

Tronie's conditions: diagrams first, in both products; key material stays in the per-terminal agent and is never printed or logged; Aiterm's store stays the live path until a later stage switches it. Aiterm's side of the connection is drawn in Aiterm's `remote-terminal.md` (R26-R29: `aiterm-remote export --ref R`, `ensure_forward`, `remote.ssh`). Nothing a seat uses changes in stage 2.

```mermaid
flowchart LR
  Open[connection.withProcess: the open already reads remote_terminal_status]
  Copy[trust.copy: aiterm-remote export --ref R, run as UID1000 through the seat process runner]
  Reg[(terminals.json: terminal.trustCopy)]
  File[trust.file: known_hosts for one terminal, written when a call needs it, stage 3]
  Load[connection.loadKey: Mika's callback, key bytes on stdin]
  Agent[credential.agent: one ssh-agent per terminal, UID1000, socket under /tmp]
  Aiterm[Aiterm: binding store and its own credential agent, still the live path]
  Open -->|trust revision differs from the copy or no copy| Copy
  Copy <-->|aiterm.remote-binding-export.v1: public host-key lines, alias, fingerprints, trust revision| Aiterm
  Copy --> Reg
  Reg --> File
  Load -->|credential-load, as today| Aiterm
  Load -->|ssh-add - on stdin, best effort| Agent
```

| Piece | Contract |
| --- | --- |
| `trust.copy(terminal)` | Runs once per terminal and registry generation, in the background of the C8 open that saw a different trust revision (or no copy), joined by every other launch of that terminal, never awaited by a launch, never vetoing it (the same shape as the Aiterm provision, a442j). Calls `aiterm-remote export --ref <binding ref>` through the seat process runner (UID1000, the way `credential-load` and `provision` already run). The answer must be `schema: "aiterm.remote-binding-export.v1"` with the asked `ref`, a `known_hosts_lines` array of at most 8 public host-key lines (`<host-pattern> <type> <base64>`, no private key text), `host_key_alias`, `fingerprints` and `trust_revision` (`sha256:<64 hex>`); anything else is `failed` and nothing is stored. It reads no file of Aiterm's, and no key, handle or key path is in the answer |
| `terminal.trustCopy` | Stored in `terminals.json` by the one registry writer: `{ref, alias, lines, fingerprints, revision, copiedAt}`. Public data only (the host identity this README already lists as terminals' state). The copy follows Aiterm's trust: a host key Aiterm accepted or the Owner confirmed is copied once its revision changes; a changed key still stops in Aiterm today and is never accepted by this copy on its own, never re-first-used. Registry change of the terminal (host, user, port) clears it, like `lastCheck` |
| Evidence | `maintenance.last(terminalId, harness).trust = {revision, outcome}`: `current` (copy equals Aiterm's revision), `copied` (this run stored it), `failed` (+ `reason` = Aiterm's code). Read by stage 3 (terminals' own switch decision) and by whoever debugs it; no screen shows it |
| `credential.agent(terminal)` | One `ssh-agent` per terminal, started as UID1000 by the seat process runner (`ssh-agent -a <socket>`, daemonizing; the same way Aiterm's keeper already outlives its starter), socket `/tmp/bellteam-terminals/agent/<terminalId>.sock` (directory 0700 made by UID1000). `/tmp` and the key both end with the container, which is the key agent's life today (R13 "body restart" reload). A live agent is detected with `ssh-add -l` (exit 0 or 1 = alive, 2 = none) and reused, so the socket path is stable across keeper restarts and body restarts within a container life. Not killed on removal: its keys are deleted (`ssh-add -D`) and the socket path is left; an idle agent costs nothing |
| Key load | In `connection.loadKey`, after the existing `credential-load` into Aiterm succeeded, the same bytes from Mika's callback are fed to `sh -c 'SSH_AUTH_SOCK=$1 exec ssh-add -' sh <socket>` on stdin (the seat runner takes no env, so the socket path is the only argument). The key never reaches argv, env, a file or a log; the error keeps only a code and never `ssh-add`'s text. A failure is best effort: it never fails `loadKey`, the launch or the check; it is recorded as `agent: failed` in the evidence. A revision change deletes the loaded identity first (`ssh-add -D`), then adds the new key |
| Protections | Named: the SSH key (bytes only in Mika's callback, ssh-add's stdin and the agent's memory), the wrong target (nothing in stage 2 connects anywhere; the copy is public lines), the Owner's trust decision (copied, never created). No guard is added: every failure leaves the live path (Aiterm's store) untouched, and the next C8 open retries |
| Not in stage 2 | No seat, launch, check or forward uses the copy or the agent yet (stage 3 switches the check and C8 for one terminal at a time with fallback). Aiterm's binding store, `terminal` input and keeper are unchanged |

State: no copy --C8 open, status revision seen--> copying (background) --valid export--> `trustCopy` = Aiterm's revision (`current` on the next open); invalid or failed export --> no change, `failed` + reason, the next open retries once the run ended. Registry change --> copy cleared. Agent: none --first key load--> started and loaded; loaded --revision change--> `ssh-add -D`, loaded again; agent gone (container restart) --next key load--> started again. Self-exit of every failure state: the next open or key load. 

### Stage 3: the new launch input beside `terminal` (Tronie order 2026-11-23: one BellTeam change with execution's stage 2; design 2026-11-23)

The contract of the switch between Aiterm's two inputs for a terminal's launch. The seam with execution (Kiro, a532b2 stage 2) is stated here, not only in a plan: `RemoteSeats.prepare` is the one caller of `connection.target`.

| Item | Contract |
| --- | --- |
| Switch | `terminal.launchInput`: `'remote'` or absent (= `terminal`, today). Set only by terminals through `core.launchInput.set(terminalId, input)`, reached by the MCP tool `set_terminal_launch_input({terminalId, input: remote\|terminal})` (the coordinator and terminals' owner; no Owner screen). It is internal data (a registry change like any other: a switch re-targets the terminal once). Tronie's ruling B (2026-11-23): all three terminals are switched in the one body train that carries execution's route table (no one-at-a-time rollout), each with its own fallback to `terminal`; any terminal is reversible at any time: `terminal` removes the field |
| Target result | Always today's `terminal` target. For a switched terminal whose conditions hold, beside it: `remote: {host, user, port, ssh: {known_hosts_file, host_key_alias?, identity_agent, strict_host_key: true}}` and `forward: {id, to: {host: "127.0.0.1"}}` with `id` = the binding ref (so `ensure_forward` joins the keeper, lock and P a running seat already uses). An engine that does not know `remote` ignores it and launches as before; execution that knows it prefers it and falls back to `terminal` when `ensure_forward` fails (same id, same keeper, same P) |
| Conditions (all, else `terminal` alone) | The terminal's Aiterm (the open's `remoteVersion`) and the container's are both >= 0.70.113 on every OS (0.70.112 cut a transcript page over 64 KiB at 65,536 bytes; execution's route over the remote input reads the transcript and waits over the pinned ssh: Kiro's #2429, `remote-route.md`; the surface itself began in 0.70.101); `trustCopy` exists and equals the host trust revision the registry holds and the binding ref; the key is a handle key (the bytes reach the agent; a native key file stays in Aiterm and keeps `terminal`); the per-terminal agent answers and holds an identity (`ssh-add -l`); the known_hosts file of that revision exists. Which one failed is in the evidence: `maintenance.last(...).input = {outcome: remote\|terminal, reason?}`, reason `UNSUPPORTED`, `AITERM_TOO_OLD`, `TRUST_COPY_MISSING`, `KEY_NOT_IN_AGENT`, `AGENT_EMPTY` or `TRUST_FILE_FAILED`. `input` is absent for a terminal that is not switched |
| known_hosts file | `/tmp/bellteam-terminals/trust/<terminalId>.<revision16>.known_hosts` (slug kept, else hashed), written as UID1000 through the seat runner with the public lines of `trustCopy` on stdin (mode 0600 in a 0700 directory); the revision is in the name, but the file is never reused by name: it is rewritten from `trustCopy` at every target (tmp, then mv), and the directory must be this user's own and mode 700 (`stat`), else `TRUST_FILE_FAILED` and the terminal keeps `terminal` (Epinel, #2422: a planted file would pin the wrong host key); lost with the container and rewritten at the next target |
| Agent directory | Before an agent is started or a socket trusted, `/tmp/bellteam-terminals/agent` must be this user's own and mode 700 (`stat`), else `AGENT_START_FAILED`, no agent is started and no key is sent (Epinel, #2421, #2422). All seats run as UID1000 and can use the socket, as Aiterm's keeper already allows |
| Seat-side facts for execution | the seat URLs are written by execution with the P that `ensure_forward` returns (no `AITERM_SEAT_FORWARD_PORT` any more: its only reader, the host door, is gone); headers stay `${NAME}` templates. Aiterm must take the final `mcp_config` unchanged on the `remote` input (Elegg, task a532b2s2e) before any terminal is switched |
| `connection.remoteFor(terminalId)` | Tronie ruling B: execution's `AitermClient.call` carries `remote` on every later call of a switched seat (Aiterm keeps no session map for `remote`) through one route table, filled at launch and rebuilt from here after a body restart. `remoteFor` returns `{remote, forward, revision}` or `{reason}` by terminal id at any time: no launch, no C8, no member. Reasons: `TERMINAL_NOT_FOUND`, `NOT_SWITCHED`, `TRUST_COPY_MISSING`, `KEY_NOT_IN_AGENT`, `AGENT_EMPTY`, `TRUST_FILE_FAILED`, `UNSUPPORTED`, or a classified credential code. The agent dies with the container, so an empty agent gets the key again first (the same Mika callback as a launch) and the answer is built only when it then holds an identity; the caller never falls back to the binding for a seat that was launched on `remote`. The Aiterm version gate is not repeated (an existing seat passed it at launch). The paths are deterministic: the known_hosts file is `/tmp/bellteam-terminals/trust/<terminalId>.<revision16>.known_hosts` (the same path for the same trust revision; each target or `remoteFor` rewrites it with `mv` over the same name, so the path never disappears and the content is the same lines) and the agent socket `/tmp/bellteam-terminals/agent/<terminalId>.sock` is stable (the agent is never stopped by terminals; a socket is removed only when no agent answers). `ssh` needs both only while it connects, so a wait that is running is not affected; both exist whenever a new wait starts, for the life of the container. Overlapping calls for one terminal share one run (one agent reload, one answer). `revision` = `<registry revision>:<host trust revision>` changes when the Owner confirms a new host key (the known_hosts file name carries it): refresh the entry when it differs; no event is pushed |
| Not in this change | The check, C8 and folder commands stay on the binding and `aiterm-remote-terminal serve` until Aiterm exposes their neutral equivalents on `remote` (asked of Elegg); `terminal` and the bindings stay until Tronie confirms stage 6 |

State (switched together in one train, each terminal on its own conditions): each terminal `terminal` --`set_terminal_launch_input remote`--> `remote` requested (`launchInput: 'remote'`) --every condition holds at a target--> launches get `remote` beside `terminal`; any condition fails at a target --> that launch gets `terminal` alone (reason in the evidence) and the next target tries again; `set ... terminal` --> back to today. No guard is added: nothing is refused or stopped; the exit of every unmet condition is the next target (the agent is loaded by the next key load, the copy by the next C8 open).

### Which calls the launch switch gates (Stage-4 Section 8 note 1, 2026-12-26)

`launchInput` chooses the **seat route** only: `remote`/`forward` beside the launch target and `connection.remoteFor`. Terminals' own one-shot pinned-ssh operations have no second path, so they do not depend on it; like harness auth they ask `remoteForNow(terminalId, {direct: true})`: no switch, a missing or stale trust copy is made and awaited, an empty agent gets the key again.

```mermaid
flowchart LR
  Route["seat route: target remote/forward, remoteFor"] --> Gate{launchInput = remote?}
  Gate -->|no| Off["NOT_SWITCHED / terminal input"]
  Gate -->|yes| Asm[assembleRemote]
  Direct["direct: docs.sync, tool mirror, writeInstructions, writeClaudeHooks, writeHarnessHooks, codex-home, runOnTerminalStdin, runNodeOnTerminal, resolveAuthTarget"] --> Copy["trust copy made if missing or stale (awaited)"] --> Asm
  Asm --> Ssh[pinned ssh]
```

| State of the terminal | Direct call | Exit |
| --- | --- | --- |
| switched or not, handle key, trust copy current | runs over pinned ssh | - |
| trust copy missing or stale | copied first, then runs; a failed copy answers `TRUST_COPY_MISSING` | next call copies again |
| agent empty (body restart) | key loaded, then runs; a failed load answers `AGENT_EMPTY` | next call loads again |
| native key file (`keySource: 'terminal-native'`) | `KEY_NOT_IN_AGENT`: Aiterm holds the key, no pinned-ssh operation can use it, so remote Codex launch (`writeInstructions`) fails there | the key is set through the secret card (`keySource: 'secret'`) |

No registry field, no new guard: this removes a refusal. A file operation's answer keeps its own reasons; `NOT_SWITCHED` is no longer one of them.

### Stage 5: check, C8 and folder commands on the pinned-ssh CLIs (Elegg R31, aiterm-mcp 0.70.112; design 2026-11-23)

Aiterm now offers the check/C8/folder operations on `remote`+`ssh` as two one-shot CLIs of `aiterm-remote` (each prints ONE JSON line; a failure is one `aiterm.remote-binding-error.v1` line, exit 2): `probe` -> `{remoteVersion, platform}` (what `remote_terminal_open` returned) and `command --op OP [--harness H] [--path-base64 B]` -> exactly the object `remote_terminal_command` returned (`cli_version|cli_install|cli_update|cli_auth_status` with a harness, the `claude_*` aliases, `path_status`, `make_dir`, `list_dirs`), with the same version gates and error codes; the flags are `--host --user --port --known-hosts FILE [--host-key-alias A] --identity-agent SOCK`. No connection is kept between calls. This moves terminals' own check, C8 and folder commands off the binding and `aiterm-remote-terminal serve`, the last functional use of the `terminal` binding besides provision and authorize-key (stage 6's condition).

| Item | Contract |
| --- | --- |
| Switch | `terminal.maintainInput`: `'remote'` or absent (= the binding path, today). Internal; set through `set_terminal_launch_input({terminalId, input, scope: 'maintenance'})` (`scope` absent = `launch`, the launch input of stage 3). A separate switch from the launch input on purpose: C8 runs before every launch, so a fault in this path must be reversible without touching the launch input |
| Session | `native.connectRemote({remote})` (`remote-process.mjs`) returns the same shape `connect` returns (`remoteVersion`, `localVersion`, `command(op, args)`, `close()`), so `withProcess`, C8, the check and the folder commands, the classification of codes and the Aiterm-version evidence are unchanged. `localVersion` is the container's own Aiterm version (the `version` of its installed package, public metadata). A path travels as `--path-base64`; an op outside the ten above is `COMMAND_INVALID`; an answer that is not `{remoteVersion: string, platform: macos\|linux\|windows}` is `REMOTE_AITERM_UNAVAILABLE`; a failure keeps the CLI's own code only (never its text) |
| Conditions (decided before the connection) | The container's Aiterm >= 0.70.113 (`REMOTE_ROUTE_MINIMUM`, one gate for the launch input and these CLIs; the CLIs exist from 0.70.112) and the launch input's own preconditions that do not depend on a launch: `trustCopy` equal to the registry's trust revision and binding ref, a handle key held by the per-terminal agent (the key is loaded by the same `loadKey` that runs first in `withProcess`), and the known_hosts file. Same `assembleRemote` as the launch input and `remoteFor` (one definition). The terminal's version is not checked in advance: the CLIs return `REMOTE_AITERM_TOO_OLD` / `REMOTE_AITERM_UNAVAILABLE` like the binding path, and C8's existing step (provision, then open once more) runs unchanged, with the same input |
| Fallback | Per terminal and per call: when a condition does not hold the binding path opens as before and `maintenance.last(...).maintain = {outcome: 'binding', reason}` (`AITERM_TOO_OLD`, `AGENT_EMPTY`, `TRUST_COPY_MISSING`, `KEY_NOT_IN_AGENT`, `TRUST_FILE_FAILED`, `UNSUPPORTED`); `{outcome: 'remote'}` when the CLIs were used. Once connected over the CLIs the call is not repeated over the binding (no second ssh attempt on an unreachable terminal): its error is classified like the binding path's. `maintain` is absent for a terminal that is not switched |
| Not in stage 5 | `authorize-key` stays on the binding until `install-key` is wired; `provision` uses `aiterm-remote install-aiterm` with the same pinned flags whenever `maintainRemote` selects `remote` (falling back to `provision --ref` on the binding path); the transcript read (execution, `aiterm-transcript-read` with the same pinned flags) is Kiro's; `terminal`, the bindings and `serve` stay until Tronie confirms stage 6 |

State: a terminal `binding` --`set_terminal_launch_input maintenance remote`--> `remote` requested --each C8/check/folder call whose conditions hold--> pinned-ssh CLIs; a condition that fails --> that call on the binding (reason in the evidence), the next call tries again; `set ... maintenance terminal` --> back to today. No guard is added: nothing is refused or stopped; every exit is the next call.

## Key reader

A terminal's SSH key held by the 認証仲介 module's ssh agent; the key never reaches this parent, Aiterm's store or a file (Owner ruling 2026-11-28, replacing the loader of 2026-11-27). Mika's `onepassword` source needs a service account and BellTeam has none. Design of the route: Kiro's `terminal-keys-module-agent-20261128.md`; execution owns the holder and the port.

```mermaid
flowchart LR
  Body[body mount: createApplicationServices terminalKeyReader] -->|keyReader option| Core[createTerminalsCore]
  Core --> Conn[connection.resolveBinding / loadKey / assembleRemote]
  Conn -->|available terminalId| Reader[keyReader port, Kiro]
  Conn -->|agentSocket terminalId, on every call| Reader
  Reader --> Holder[execution holder: auth ssh ... -- holder]
  Holder --> Mod[認証仲介 module: agent with the keys]
  Conn -->|remote.ssh.identity_agent = that socket| Aiterm[Aiterm remote calls]
  Aiterm -->|ssh, agent signs| Term[terminal]
  Conn -.->|no key bytes, no Mika call, no credential-load| Mika[usage secrets]
```

| Piece | Contract |
| --- | --- |
| Port (Kiro owns it) | `{owns(terminalId): boolean (sync), available(terminalId): Promise<{available, revision >= 1}> (never throws; available = the holder is up and this terminal's key is listed), agentSocket(terminalId): string | Promise<string> (the module agent's SSH_AUTH_SOCK; one stable path, the holder repoints it)}`. A port without `agentSocket` is the loader of 2026-11-27: `{..., load({terminalId, memberId, ref, handle, revision})}`; terminals then keeps calling `load` from `loadKey` and uses Aiterm's per-terminal agent as before |
| Scope | Only a terminal with `keySource: 'secret'` that the reader `owns`, and only its `terminal.ssh` key. The optional sudo key, login passwords and every other terminal stay on Mika as before. No registry field changes: `sshKeyRef` stays the label, `bindingRef` the binding |
| `resolveBinding` | The gate `credential.available` comes from `keyReader.available` (a handle `{handle: sshKeyRef, revision, available}`), not Mika. Not available -> `CREDENTIAL_UNAVAILABLE` as today |
| `loadKey` | A no-op for an owned terminal whose port has `agentSocket`: nothing is loaded into Aiterm or an agent (the key already sits in the module's agent). Without `agentSocket` it calls `keyReader.load(...)` and a failure is `CREDENTIAL_NOT_LOADED` |
| `assembleRemote` | The one seam of launch, check, C8, folder and `remoteFor`. With `agentSocket`: "agent held" is `keyReader.available` (false -> `AGENT_EMPTY`) and `identity_agent` is `keyReader.agentSocket` read on every call; a throw or a non-string answers `AGENT_EMPTY`. The forward id is `module-<terminalId>`, not the binding ref: Aiterm's keeper ignores `remote` when the id is a registered binding's ref and then uses that binding's (empty) agent. Without `agentSocket` everything is as before (Aiterm's agent, forward id = binding ref) |
| Binding path | Aiterm's own binding holds no key for an owned terminal, so a launch or open that falls back to the `terminal` input fails `CREDENTIAL_UNAVAILABLE` (fail closed); the owned terminals are switched to `remote` for launch and maintenance |
| Protections | Named: the SSH key (never in this parent). No guard is added; a dead holder makes `available` false and the next launch or check asks again, which ends the state when execution's supervisor restarts the holder |

## User-facing text in the caller's language (Owner ruling 2026-12-09 JST: no untranslated Japanese in server answers)

The `action` texts (reachability, folder, trust, login-required, key steps) and the secret-request labels were Japanese only. Japanese stays the source text (`src/terminals/messages/ja.json`, what AIs read through MCP and what answers without an `Accept-Language`); the other 42 locales of `config/i18n-locales.json` sit beside it as `messages/<id>.json` with the same keys and placeholders. Code asks for a key (`message(key, values)`); nothing user-facing is hardcoded in `connection.mjs` / `core.mjs`.

| Piece | Contract |
| --- | --- |
| Files (module.json `source`) | `src/terminals/messages.mjs` (`message`, `localizeText`, `localizeValue`, the loaded `catalogs`) and the catalogs `src/terminals/messages/<locale>.json`; the only importers are `src/http-terminals-api.mjs` (the HTTP edge) and `test/terminals-i18n.test.mjs`; it imports usage's `resolveLocale` (the one locale resolver). No state and no port of its own |
| Owner HTTP `/api/terminals/*` | `Accept-Language` selects the locale (usage's `resolveLocale`, the one locale resolver). Every string of a response body that equals a Japanese catalog text (exactly, or as a template whose values are filled) is answered in that locale; names, hosts and Aiterm text are untouched. A thrown error's `action` is restored the same way before it leaves |
| Secret-request labels | `keys.request(id, kind, locale)` and `keys.authorize(id, locale)` build the label the Owner sees in Mika's secret card in the caller's locale at request time (a stored label is not rewritten later) |
| Not covered | The MCP tool descriptions of `terminals-mcp.mjs` are instructions for AIs, not an app answer |
| Check | `test/terminals-i18n.test.mjs`: all 43 locales have the same keys/placeholders and no Japanese (zh-* checked for kana), no Japanese is hardcoded in the code, and `Accept-Language: en` answers and thrown actions contain none |

## Resolve the pinned remote for harness auth (Owner approved 2026-12-07 JST; Tronie remote-terminal-harness-auth)

usage's `/api/harness-auth` takes an optional `terminalId`; its parent effect asks terminals for a validated target and gives it to Aiterm's `agent_auth(remote=...)` (official CLI login for all five harnesses). usage never holds hosts or credentials. C8 is unchanged (install/update and the launch preflight); the Settings auth status comes only from `agent_auth(remote, action='status')`.

```mermaid
flowchart LR
  Use[usage: harness-auth, Owner session, terminalId] -->|resolveAuthTarget terminalId| Res[terminals.connection.resolveAuthTarget]
  Res --> Remote[remoteForNow auth: pinned known_hosts + per-terminal or module agent socket, no launch switch; one shared run per terminal]
  Remote -->|copy missing or older than the registry's trust revision| Copy[trust.copy: export --ref R, awaited]
  Copy --> Remote
  Res -->|probe: remote Aiterm absent or older than the container's| Prov[provision over the pinned remote, in the background]
  Res -->|aiterm-remote probe| Term[the registered terminal]
  Res -->|remote os accountOwner revision aitermVersion, or reason| Use
  Use -->|agent_auth remote| Aiterm[Aiterm]
```

| Piece | Contract |
| --- | --- |
| Call | `connection.resolveAuthTarget({terminalId}) -> {remote, os, accountOwner, revision, aitermVersion} \| {reason}`. `remote` = `remoteFor`'s object (`{host, user, port, ssh: {known_hosts_file, host_key_alias?, identity_agent, strict_host_key: true}}`), `revision` = `remoteFor`'s, `os`/`accountOwner` from the registry, `aitermVersion` = the receiver's version from one `aiterm-remote probe` (closed before returning) |
| Conditions | A handle key in the per-terminal or module agent, the host trust the registry holds, a reachable probe and a version >= 0.70.113 (`REMOTE_ROUTE_MINIMUM`). **Not** `launchInput`: that switch chooses a seat's launch input, and harness auth has no other route than `remote`, so a newly registered terminal (key set, check passed) can sign in |
| Trust copy | When `trustCopy` is missing or does not match the binding ref and the registry's trust revision, this call runs stage 2's `trust.copy` (shared per terminal) and waits for it, then reads the record again. A failed export answers `TRUST_COPY_MISSING` and the next call tries again. Aiterm's trust already at a newer revision (`TRUST_REVISION_CHANGED`) is rebound into the registry first, so the next call succeeds |
| Concurrent calls | Calls for one terminal share one run (its own map, so `remoteFor` of an unswitched terminal still answers `NOT_SWITCHED`): one agent reload, one probe, one answer |
| Old or absent remote Aiterm | The existing provision (one per terminal) starts in the background over the pinned `remote` (the module agent's key has no other route) on a provision code, or when the probed version is older than the container's. Below the minimum the answer is `AITERM_TOO_OLD` (absent: `TERMINAL_UNAVAILABLE`) and the next call after the update succeeds; at or above it the answer is returned at once |
| Reasons (fixed, no native text) | `TERMINAL_NOT_FOUND`, `TRUST_COPY_MISSING`, `TRUST_FILE_FAILED`, `KEY_NOT_IN_AGENT`, `AGENT_EMPTY`, `CREDENTIAL_UNAVAILABLE`, `TERMINAL_UNAVAILABLE` (also a failed probe, dispose or a registry change meanwhile), `AITERM_TOO_OLD` |
| Protections kept | Host, user, port, known_hosts file and agent socket come from the registry and the host trust; the caller supplies only the terminal id. Key bytes are never in the answer. No new registry field; launch, check, C8, folder, `remoteFor` (still `NOT_SWITCHED` for an unswitched terminal) and `runOnTerminalStdin` are unchanged. The copy is the public host trust Aiterm already holds for this binding: nothing is trusted here that the Owner or the first-use rule did not. `antigravity` (`antigravity-machine`) keeps C8 skipped; whether its login needs `agy` installed on the terminal is Aiterm's (Elegg), not decided here |

## Terminal products: KiteTab and agent-desktop upkeep (I4, isabel-commercial-integration.md sections 4, 7, 8)

`terminals.connection` owns installing and checking the two products on a registered terminal. It starts near the end of `target()`, **after C8 has settled** (both may reload the per-terminal ssh agent), and is **never awaited**: a launch is never delayed or refused by it. It is not in `track()`, so `dispose()` does not wait for it (as `provisionOnce`, `copyTrustOnce`).

### Terminal products: data flow

```mermaid
flowchart LR
  Exec[execution] -->|target terminalId harness| T[connection.target]
  T -->|after C8, not awaited, one run per terminal| U[product upkeep]
  U -->|one pinned-ssh node script: pins| S[terminal: BellTeam npm prefix, self-checks, lock file]
  K["KiteTab Chrome add-on: native host folder (kitetab setup, not BellTeam)"] -->|host config.json version, read only| S
  O["a KiteTab relay already running (not BellTeam's to install)"] -->|endpoint file + proof upgrade, read only| S
  S -->|one JSON line: state per product + absolute paths| M[("stored result: terminal-products.json")]
  M --> L[registry projection products / maintenance.products]
  M -->|ready products, harness that accepts stdio| T
  T -->|receipt field mcpServers| Exec
  Exec -->|merged first in this launch's mcp_config, execution's change| A[Aiterm: parses caller mcp_config] --> Seat[seat on the terminal]
```

| Port | Contract |
| --- | --- |
| `maintenance.products(terminalId)` and the registry projection field `products` | `null` before a run, else `{observedAt, running, kitetab: {state, reason?, action?, note?, version?}, agentDesktop: {…}}`; `state`: `unknown` / `ready` / `needs-person` / `failed`; `action` is the translated next step (`messages.mjs`, as `lastCheck`). Shown by `list_terminals` and the Web / Apple terminal screens (their owners' change) |
| `target()` receipt `mcpServers` (new, optional) | `{kitetab: {command: <node>, args: [<our kitetab.mjs>, 'mcp']}, 'agent-desktop': {command: <our native binary; Linux: our agent-desktop-session script>, args: ['mcp']}}`, agent-desktop when its stored state is `ready`; KiteTab when its stored state is `ready` (with the add-on, `ready` does not need Chrome to be open: the client reads the endpoint file on every start). Only for a harness whose Aiterm parser accepts a stdio server: `claude-code` always; `codex-cli`, `codex-machine`, `grok-cli`, `grok-machine`, `cursor-cli`, `cursor-machine`, `antigravity-cli`, `antigravity-machine` only when the container's and the terminal's Aiterm are both >= 0.70.193 (older ones refuse the whole launch; unknown counts as older). No user harness config on the terminal is written |
| Merge (execution) | On a name clash `bellteam` / `call-bridge` win over these servers, and these win over a same-name user tool served through the Body ([remote-seat](../execution/remote-seat.md)); no `replace`. **A resume keeps the server names saved at that seat's launch; only a fresh launch takes a new set** (Aiterm answers `AGENT_RESUME_CONFLICT` when the names differ). Execution does not merge until it does this |
| Stored result | A result stored by an earlier program form is ignored. The last finished run (states, versions, absolute paths; nothing secret) is kept in `<stateRoot>/terminal-products.json` with the `host`/`user`/`port`/`os` it was made on (not in `terminals.json`: a previous version would reject the whole store). No revision bump, no event. Ignored when `host`, `user`, `port` or `os` differ; deleted when the terminal is removed, so a body restart does not take the tools from the next seat |
| Pins | the higher of the Body's `KITETAB_VERSION` and `1.0.2` (the client copy a seat runs: `kitetab mcp`); agent-desktop `1.4.1` |
| Transport | pinned direct ssh only (`runRemote`). No direct remote: `unknown` with that reason (for example `KEY_NOT_IN_AGENT`) |

| Step | Rule | Failure |
| --- | --- | --- |
| Lock | exclusive file `~/.bellteam/products/lock` holding the pid and start time; a dead pid frees it, and so does an age over 10 minutes. The npm child is limited to 8 min, the ssh call to 10 | a live holder: answer `busy`, the stored state stays |
| Node | Node >= 22 | `failed: NODE_TOO_OLD` |
| Install | `npm install -g --prefix ~/.bellteam/products <name>@<pin>` when the copy **in that prefix** differs (on Windows npm runs as `node npm-cli.js`). The person's own global packages are never read or changed; no sudo | `failed: NPM_INSTALL_FAILED`; the old copy stays |
| KiteTab service | **BellTeam never installs, starts, restarts or rewrites a KiteTab relay service on any OS** (Owner 2026-12-30: the only AI route into Chrome is KiteTab's add-on in its tab group; the 0.2 relay uses Chrome's debugging port). An existing service or relay is left as it is; `kitetab setup` of the add-on retires 0.2 services | |
| KiteTab add-on | set up = the native host folder's `config.json` says version >= `1.0.0`: Linux `$XDG_DATA_HOME` or `~/.local/share`, then `kitetab/host`; macOS `~/Library/Application Support/KiteTab/host`; Windows `%LOCALAPPDATA%\KiteTab\host`. Written by `kitetab setup` before the extension is loaded or agreed to, so it says set up, not working. The endpoint checked is its `stateFile` | |
| KiteTab self-check | our `kitetab --version` = pin, then the rows below. The proof is an upgrade to `/devtools/browser/<unused scope>/close` with `X-KiteTab-Nonce` answered by a valid `X-KiteTab-Proof` | |
| add-on set up, the endpoint answers the proof and says mode `extension` | `ready` | |
| add-on set up, nothing answers | `ready` with note `KITETAB_OPEN_CHROME`. `kitetab mcp` 1.0.2 stays up without an endpoint file, so a seat started while Chrome is closed keeps KiteTab | |
| add-on set up, an endpoint without mode `extension` answers (an old relay holds it) | not handed out | `needs-person: KITETAB_ADDON` |
| no add-on `config.json`, or older | not handed out, whatever relay runs. BellTeam never asks a person to turn remote debugging on | `needs-person: KITETAB_ADDON` |
| agent-desktop command, Linux | an ssh login (upkeep, and a seat started over it) has no `DISPLAY` / `WAYLAND_DISPLAY`; only the systemd user manager holds them. So the upkeep writes `~/.bellteam/products/agent-desktop-session` (sh): when both are unset it takes `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`, and (only if unset) `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR` from `systemctl --user show-environment`, seeding `XDG_RUNTIME_DIR=/run/user/<uid>` first because a harness may scrub its MCP children's environment (read at every start, so a re-login is followed; no `eval`), then `exec`s the native binary. Written atomically on every Linux upkeep. That script is the `command` handed to a seat and the one self-checked. No graphical login: nothing is set | |
| agent-desktop self-check | the handed-out command's `status` accessibility `granted` and `list-windows` succeeds; on Windows and Linux the list is not empty (macOS may simply have no window open) | `needs-person: ACCESSIBILITY` / `needs-person: NO_DESKTOP_SESSION` |

| State (terminal) | Event | Next |
| --- | --- | --- |
| no run | `target()` | same stored result, `running: true` |
| running | a second `target()` | joins the run |
| running | the run finishes | per product: ready / needs-person(reason) / failed(reason); `running: false`; stored |
| running | the run itself fails (ssh, 10 min, unreadable answer, `busy`) | the previous states kept, the reason shown; none before: `failed: TERMINAL_UNAVAILABLE`, or `unknown: BUSY` for `busy` (the terminal did answer). The next `target()` runs again |
| any | `host` / `user` / `port` / `os` change or removal | dropped (a stale run's answer too). BellTeam uninstalls nothing |
| running | body restart | the stored result stays; the script on the terminal may go on and holds its lock |
| resumed seat | terminal states changed since its launch | keeps its saved server names |

No guard is added: every outcome only records, and the next launch retries (self-exit).

Real terminals, 2026-12-28, read only: on the Mac (macOS 27.3) `agent-desktop status` over ssh answers accessibility `granted` and TCC holds that grant for `/usr/libexec/sshd-keygen-wrapper`, not for agent-desktop. On Windows the same `status` answers `granted` but `list-windows` over ssh is empty while the user is logged in on the console (ssh runs outside that desktop session); on Linux `list-windows` over ssh answers `PLATFORM_NOT_SUPPORTED` (no display). So `status` alone does not prove Ready. The check runs under sshd and the tool under the seat's process tree: I5 compares both from a real seat on the Mac before `ready` is relied on.

### Terminal products: functions

```mermaid
flowchart TD
  U["product upkeep (products.mjs)"] --> I["install the pinned copies in the BellTeam prefix (products-remote.cjs)"]
  U --> C["check each product: KiteTab, agent-desktop, KiteRecall"]
  U --> R["keep the last result; word the next step (messages.mjs)"]
  R --> H["hand ready MCP servers to a launch"]
```

### Terminal products: states

```mermaid
stateDiagram-v2
  [*] --> NoRun
  NoRun --> Running: target()
  Running --> Running: second target() joins
  Running --> Stored: run finishes (ready / needs-person / failed per product)
  Running --> Stored: run fails or busy (previous states kept with the reason)
  Running --> NoRun: body restart, no earlier result
  Stored --> Running: next target()
  Stored --> NoRun: host, user, port or os change, or removal
```

## Terminal products: KiteRecall (I6, isabel-commercial-integration.md sections 5, 7)

Same upkeep run, lock, port, stored result and projection as KiteTab / agent-desktop above; this adds the product `kiterecall` to them. It runs after KiteTab in the same script. **Terminals only**: there is no server harness entry, because the Body cannot read a Chrome History.

KiteRecall is used through its own public surfaces, set up as its README says, because its entry commands (`open` / `keep`) are a CLI a seat reaches by PATH and its skill: an MCP server alone cannot open a page.

```mermaid
flowchart LR
  U[product upkeep script] --> Q{"uv found"}
  Q -->|no| N1[needs-person UV_MISSING]
  Q -->|yes| I["install or keep: ours / the person's own / removed by the person"]
  I --> P{"kiterecall resolves on the seat's PATH"}
  P -->|no| N3[needs-person KITERECALL_PATH]
  P -->|yes| K{"set up: kiterecall install with KITERECALL_HOME = its default"}
  K -->|no| N2[needs-person TYPESAFE_KEY]
  K -->|yes| H["kiterecall harness install, one harness at a time"]
  H --> S["history readable, KiteTab ready, PATH kitetab >= 1.0.0"]
  S --> R[ready / needs-person]
```

| Port | Contract |
| --- | --- |
| projection field `products.kiterecall` | same shape as the other products; `note` on every state except `failed`: page titles, host and path (and, on `keep`, masked page text) are sent to TypeSafe with the user's own key |
| receipt `mcpServers.kiterecall` | `{command: <absolute kiterecall>, args: ['mcp']}`, same harnesses as above, when its state is `ready` (otherwise KiteRecall, finding no endpoint, would start a `kitetab relay` that uses the debugging port). Execution's resume rule (i4b) covers the new name |
| Pin | `0.5.1` (SEC-349 is in 0.4.1 and later), the GitHub source archive of commit `e1f0b6a2188b1c45a1543b1c1bc681c606a74fbe`, installed with the constraints of its `uv.lock` carried beside the pin. `0.5.1` is the first release that names the KiteTab 1.0 add-on setup |
| Secrets | BellTeam ships, reads and stores no TypeSafe key. The person writes their env file and runs `kiterecall install --typesafe-env <file>` |

| Step | Rule | Failure |
| --- | --- | --- |
| uv | looked up on the seat's PATH, then `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`. BellTeam does not install uv | `needs-person: UV_MISSING` |
| Ownership | **Ours** = the marker `~/.bellteam/products/kiterecall` exists **and** `uv tool list --show-version-specifiers` shows our archive as the source. Ours is installed when not the pin. Anything else is the person's own and never replaced (older than the pin: `needs-person: KITERECALL_OLD`). Marker but no tool = the person removed it: nothing is installed (`needs-person: KITERECALL_REMOVED` with the command that brings it back) | `failed: KITERECALL_INSTALL_FAILED` |
| Seat PATH | Aiterm's rule: the login shell's PATH (`$SHELL -lc env`) on macOS / Linux, the user's PATH on Windows. uv's tool bin directory reaches a seat only through it; BellTeam edits no profile | `needs-person: KITERECALL_PATH`, action `uv tool update-shell` |
| kitetab | KiteRecall finds `kitetab` on PATH only, and with a `kitetab` older than `1.0.0` starts `kitetab relay` when no endpoint answers (Chrome closed), which uses the debugging port; with `1.0.0` or later it starts none. None there: a link (Windows: `kitetab.cmd`) to our copy in uv's tool bin directory, only when our copy is >= `1.0.0`; an earlier link to our older copy is removed; a person's file is never touched | PATH's kitetab < `1.0.0` or none, or KiteTab not `ready`: `needs-person: KITETAB_ADDON`, not handed out |
| Set up | only KiteRecall's own settings count: `kiterecall install` without an argument, with `KITERECALL_HOME` set to the product default (parent of `phonebooks` in `kiterecall status`; confirmed supported by its owner). jev-bookmarks settings are never migrated by BellTeam. It proves a key is written, not that it works | `needs-person: TYPESAFE_KEY` |
| Skill | only once set up. First time: `harness install <name>` for each detected harness; later only where installed and not current, so a removed skill stays removed. A foreign skill or no harness is not a failure | |
| Self-check | `kiterecall status` `history_readable`, then the kitetab row above | `needs-person: CHROME_HISTORY` / `KITETAB_ADDON` |

Without the add-on and without a running relay, a KiteRecall the person runs by hand may still start a relay of its own: that is KiteRecall's behaviour, not something BellTeam starts or hands to a seat.

State transitions are those of the upkeep run above. Terminal removal uninstalls nothing (`kiterecall uninstall`, `uv tool uninstall kiterecall` stay valid).

## Terminal workspace root and container-mirrored Bot layout (Owner ruling 2026-12-09 19:14 JST)

Supersedes per-member folder selection: the Owner configures **one BellTeam remote folder (`workspaceRoot`) per registered terminal** in the Terminal settings UI, and members select only `terminalId` (`''` = container seat, `<terminalId>` = remote seat on that terminal). Under `workspaceRoot`, the remote terminal mirrors the container `/srv/bellteam/` hierarchy identically.

```mermaid
flowchart LR
  App["Terminal settings UI (Web / Apple / Windows / Linux / Android)"] -->|"PUT/POST /api/terminals (workspaceRoot?, default <home>/BellTeam) + S6 folder picker"| Term["terminals.registry + connection"]
  Mem["Member settings UI / MCP"] -->|"terminalId only (legacy projectRoot absorbed)"| P4["members: derive projectRoot = <workspaceRoot>/bots/<botId>"]
  P4 -->|"terminals.read -> {os, user, workspaceRoot}"| Term
  Exec["execution wakeNow"] -->|"connection.target + idempotent bot-dir init"| Term
  Term -->|"existing path_status(.git ancestor walk) + make_dir(<workspaceRoot>/bots/<botId>/{docs,work,environment,assets/character-sheet})"| Host["Terminal filesystem: <workspaceRoot>/bots/<botId>/ and <workspaceRoot>/shared/"]
```

| Item | Contract |
| --- | --- |
| `workspaceRoot` on `terminals.json` | Optional on register/update; stored and projected on `list()` / `get()` (HTTP `/api/terminals*` and MCP `list_terminals` / `register_terminal`). When omitted or empty, resolved from `os` and `user`: macOS `/Users/<user>/BellTeam`, Linux `/home/<user>/BellTeam`, Windows `C:\Users\<user>\BellTeam`. Validated with `isTerminalPath(os, workspaceRoot)` (400 `INVALID_TERMINAL` on mismatch). Changing `workspaceRoot` increments terminal `revision` and triggers re-targeting of bound seats at the next idle boundary |
| Terminal UI (all clients) | Web, Apple, Windows, Linux, and Android expose the BellTeam remote folder (`workspaceRoot`) field on the Terminal add/edit screen, prefilled with the OS default above and selectable via the existing S6 folder picker (`GET /api/terminals/:id/folders` + `POST /api/terminals/:id/folder`, or native Mac panel when editing local Mac). Member editors remove per-Bot folder selection and 409 `FOLDER_MISSING` retry loops |
| Container-mirrored layout | Under `<workspaceRoot>`, BellTeam provisions `<workspaceRoot>/bots/<botId>/` (`cwd` of the remote seat) with `docs/`, `work/`, `environment/`, `assets/`, `assets/character-sheet/`, plus `<workspaceRoot>/shared/` when multi-Bot shared tools (`shared/tools/<tool-id>/`) are used on that terminal. Product repositories are cloned or referenced under `work/` (never enclosing `<workspaceRoot>` or `bots/<botId>/`) |
| Git-worktree collision guard & boundary | `workspaceRoot` (and its ancestor chain) must NOT lie inside an existing Git working tree: `BellTeam/src/terminals/` walks `parentPath(os, dir)` from `workspaceRoot` up to root and calls existing generic Aiterm `path_status({ path: childPath(os, dir, '.git') })`, refusing with `FOLDER_INSIDE_GIT_REPO` (localized action instructing the user to choose a non-repository folder) if any `.git` exists. Because no ancestor Git tree exists, no empty `git init` is needed inside `bots/<botId>/`; `terminals.connection` idempotently creates `<workspaceRoot>/bots/<botId>/{docs,work,environment,assets,assets/character-sheet}` and `<workspaceRoot>/shared/` via existing generic `make_dir` (`aiterm-mcp` stays unchanged per `a532`) |
| Port `workspace` (implemented) | `core.workspace({terminalId, botId?})` / `POST /api/terminals/:id/workspace {botId?}` -> `{terminalId, observedAt, workspaceRoot, reason, action?, botDir?}`. One session: walks `workspaceRoot` and every ancestor with `path_status(<dir>/.git)`; any hit -> `reason: FOLDER_INSIDE_GIT_REPO` (localized `action`, 43 locales) and nothing is made. Else with `botId` (`[A-Za-z0-9_-]{1,64}`, else 400 `INVALID_BOT_ID`) `make_dir` in parent-first order: `workspaceRoot`, `bots`, `shared`, `bots/<botId>`, `docs`, `work`, `environment`, `assets`, `assets/character-sheet`; `botDir: {path, docs, work, environment, assets, characterSheet, shared, ready}` (`ready` only when every one exists and is writable, else `FOLDER_MISSING` / `FOLDER_NOT_DIRECTORY` / `FOLDER_NOT_WRITABLE`). Idempotent (launch and startup repeat it); availability is a reason, never a throw; no `botId` = the Git guard only. The registry itself never reaches the host, so register/update only validate the path form (400 `INVALID_TERMINAL`) With `botId` the guard and the folders run as one command ("One-command folder pass"). |
| Workspace pin (r03c) | Every `workspace` answer carries `workspaceRevision`, an opaque 16-hex digest of `[terminalId, registry revision, effective workspaceRoot, connection generation, host, user, port, os]` read at the start of that run (the generation counts every registry change including removal, so a terminal removed and registered again under the same ID, whose revision restarts at 1, never accepts an old pin; it resets on a process restart, which also drops Execution's in-memory pin). `workspace({..., workspaceRevision?})` and `target({..., workspaceRevision?})` refuse a pin that no longer applies with `reason: TERMINAL_TARGET_CHANGED` (workspace, before the terminal is opened) / thrown `code: TERMINAL_TARGET_CHANGED` (target, before any new target is returned; added to `CONNECTION_CODES`). Omitting the pin keeps today's behavior (legacy sessions, fork parents). Execution passes the receipt's pin to `target` and reuses it on credential reload. A registry change while `workspace` runs (generation check before and after every `path_status` / `make_dir`) ends the run with `TERMINAL_UNAVAILABLE`: `botDir.ready` is never true for the old workspace |
| Rollback of a stored `workspaceRoot` | A previous version's stored-record validator rejects the unknown field `workspaceRoot` and the whole `terminals.json` becomes `INVALID_TERMINAL_STORE`. Before swapping a previous version in: `node -e "const f=process.argv[1],fs=require('fs'),d=JSON.parse(fs.readFileSync(f));for(const r of d.terminals)delete r.workspaceRoot;fs.writeFileSync(f,JSON.stringify(d))" <stateRoot>/terminals.json` (stop writers first; keep a copy). Nothing else is lost; each terminal returns to the OS default root, so re-enter custom roots after rolling forward. The new version reads a stripped or older store unchanged (`test/terminals-self-service.test.mjs` rollback test) |
| Event `watchWorkspaceRoot` (implemented) | `core.watchWorkspaceRoot(listener) -> unsubscribe`; `listener({terminalId})` runs after the registry write for a terminal whose effective `workspaceRoot` (stored, or the OS/user default) changed, a newly registered terminal, or a removed one (a removed terminal reads `registry.get -> null`). Unrelated edits and an unchanged root do not notify. Separate from `core.watch` (reachability), whose semantics are unchanged; a throwing listener never blocks others or the write. Members re-derives `projectRoot` from `registry.get` on it |
| Derived `projectRoot` & compatibility | Members and all read/launch paths (`GET /api/bots*`, `launchContext`, `seatTarget`, `bot-image-path`, workspace file links, and `runOnTerminalStdin`) dynamically derive `projectRoot = childPath(os, childPath(os, currentTerminal.workspaceRoot, 'bots'), botId)` from the terminal's current `workspaceRoot` rather than trusting any stale stored `bot.json.projectRoot`, so editing `terminal.workspaceRoot` immediately propagates to projections and flips `bindingRevision` at the next idle boundary without breaking live clients |

### One-command folder pass (F61 / F98, bug-0a8125e875ae)

A full folder pass as `path_status` / `make_dir` calls is 13 remote commands, each its own `aiterm-remote` run (platform probe, version read, the op): about 4.4 s each on a Windows terminal, so a first launch after a body restart took about 61 s and passed the 60 s members IPC limit. `workspace` with a `botId` therefore does the whole pass in **one** pinned-ssh command, on the first call and on every repeat.

```mermaid
flowchart LR
  W[workspace terminalId botId] -->|open session: check and aiterm evidence, as today| S[session]
  S -->|one ssh: node layout script, botDir| T[terminal: .git on workspaceRoot and every ancestor, then nine folders: mkdir + probe file]
  T -->|ok| R[ready receipt, pin remembered]
  T -->|inside a Git work tree| G[FOLDER_INSIDE_GIT_REPO, nothing made]
  T -->|no verdict: no direct remote, ssh / node / folder failure, timeout| P[serial path_status / make_dir pass in the same session: names the FOLDER_* reason]
```

| Script answer | Meaning |
| --- | --- |
| `{ok:{dirs}}` | no `.git` from `workspaceRoot` up to the drive root, and each of `workspaceRoot`, `bots`, `shared`, `bots/<botId>`, `docs`, `work`, `environment`, `assets`, `assets/character-sheet` is a folder where a probe file can be created |
| `{ok:{git:true}}` | a `.git` exists there; checked before anything is made |
| anything else (an unreadable ancestor counts) | no verdict: the serial pass runs, its Git guard first |

No `cwd` under the workspace root (it may be gone), 20 s limit, the pin re-checked before and after. No port, receipt, reason code or caller changes.

The connection remembers, per `terminalId` + `botId`, the `workspaceRevision` of the last ready receipt (memory only). Only the writers read it: `writeInstructions`, `writeClaudeHooks`, `writeHarnessHooks` skip the folder pass, read the record and pin again and write (`docsRun` re-verifies the pin right before the ssh).

| State | Event | Next |
| --- | --- | --- |
| unknown | `workspace({terminalId, botId})` ends ready (after the session closed with no registry change) | remembered |
| remembered | registry change of that terminal, dispose (body restart) | unknown |
| remembered | a `workspace({terminalId, botId})` answer with a reason, a failed or thrown write, `TERMINAL_TARGET_CHANGED` | unknown (the next write runs `workspace` first) |
| remembered | a write refused before any ssh (`KEY_NOT_IN_AGENT`, `UNSUPPORTED`, input too large) | unchanged |

`workspace` without a `botId` neither reads nor changes the memory and keeps the serial Git guard.

Kept: the Git guard runs on every `workspace` before any write; wrong-target pin; the receipt shape. A native-key terminal (`KEY_NOT_IN_AGENT`) has no pinned ssh for the script, so it runs the serial pass. `codex app-server` still runs on every Codex hook write: measured 2026-12-27 on Linux (Codex 0.177.3, 10 repeats) the whole hook script took 87-106 ms median against 25-27 ms for node alone, under the 200 ms threshold, so there is no digest skip.

## Run on the Bot's own terminal, secret on stdin (Owner approved Option A 2026-12-03 JST; Tronie remote-use-secret)

`use_secret` used to run inside the container, so a remote seat (for example a Bot on Rabbit needing `adb`) could not hand a user-entered secret to a command on its own terminal. `connection` gains one call; usage (Mika) calls it for a Bot whose members profile has a `terminalId`.

```mermaid
flowchart LR
  Use[usage: use_secret, Bot with terminalId] -->|runOnTerminalStdin botId terminalId cwd command args stdin timeoutMs| Run[terminals.connection.runOnTerminalStdin]
  Run -->|botId: terminalId, projectRoot| Members[members registry, read only lookup memberTerminal]
  Run --> Remote[remoteForNow direct: pinned known_hosts + module agent socket]
  Run -->|ssh -T pinned options, command line without secret; stdin = the value| Term[the Bot's registered terminal, cwd = projectRoot]
  Term -->|exitCode stdout stderr| Run
```

| Piece | Contract |
| --- | --- |
| Call | `runOnTerminalStdin({botId, terminalId, cwd, command, args[], stdin, timeoutMs}) -> {exitCode, stdout, stderr}`, on `connection` (usage `uses`: terminals :: connection). `command`/`args` carry no secret; `stdin` is the value. Output cap 1 MiB (as the local path); `timeoutMs` default and maximum 10 min |
| Guardrail 1 | The value goes only to the stdin of the one `ssh` process. Never argv, env, a file, a log, a receipt or an error. Output is not scanned here: usage masks it as on the local path |
| Guardrail 2 | The terminal must be the one members holds for `botId` (`memberTerminal(botId) -> {terminalId, projectRoot}`, read only), `terminalId` must equal it and `cwd` must equal its `projectRoot`; otherwise `TERMINAL_NOT_REGISTERED` before any key or connection is touched. The host, user, port, known_hosts file and agent socket come from the registry, never from the caller. No arbitrary host or directory |
| Guardrail 3 | Nothing existing changes: a new function on the same factory, no registry field, no change to launch, check, C8, folder. It does not need `launchInput` ("Which calls the launch switch gates") |
| Errors (fixed codes, no secret text) | `COMMAND_INVALID`, `TERMINAL_NOT_REGISTERED`, `TERMINAL_OS_UNSUPPORTED` (windows: its shell quoting is different, not built), `TERMINAL_UNAVAILABLE` (agent empty, trust missing, native key file, ssh exit 255), `TERMINAL_TIMEOUT`, `OUTPUT_TOO_LARGE`. A nonzero exit of the command itself is a result, not an error |
| ssh | `ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<copied trust> -o IdentityAgent=<agent socket> -o IdentitiesOnly=no -o ForwardAgent=no -o ClearAllForwardings=yes -p <port> <user>@<host> -- "cd '<cwd>' && exec '<command>' '<arg>'..."`; every word single-quoted. Shortcut: macOS/Linux POSIX shells only; windows when a Windows terminal needs it |

## Workspace file operations on the Bot's terminal: `connection.runNodeOnTerminal` (w1, 2026-12-30)

The workspace panel reaches a member on another terminal through this port on macOS, Windows and Linux. `runOnTerminalStdin` stays as it is for `use_secret` (secret on stdin, Windows refused): its command line cannot carry a script on Windows and its answer stops at 1 MiB. Consumer: workspace (`uses` terminals :: connection).

```mermaid
flowchart LR
  WS[workspace fs-backend: its own Node program, request embedded as a literal] -->|runNodeOnTerminal botId terminalId cwd program timeoutMs maxBuffer| Port[terminals.connection.runNodeOnTerminal]
  Port -->|botId: terminalId, projectRoot| Members[members registry, read only lookup memberTerminal]
  Port --> Remote[remoteForNow direct: pinned known_hosts + module agent socket]
  Port -->|ssh -T pinned options, line: node -; stdin: chdir cwd + program| Term[the Bot's registered terminal]
  Term -->|exitCode stdout stderr| Port
```

| Piece | Contract |
| --- | --- |
| Call | `runNodeOnTerminal({botId, terminalId, cwd, program, timeoutMs, maxBuffer}) -> {exitCode, stdout, stderr}`. `program` is CommonJS source for the terminal's Node; the port runs `node -` with the program on stdin. It encloses `process.chdir(<cwd>)` and the program in one function closed at the very end, so a program cut by a lost connection is a syntax error and never runs in part. The caller embeds its request in the program (`JSON.stringify`) alone on its own line; nothing of it is on the command line, so no shell reads it. `stderr` may hold file text (node prints the failing source line): neither side logs it or shows it. An answer without the program's own JSON line means node is missing or the program failed; a program must not exit 255 (read as unreachable) |
| Limits | `program` maximum 16 MiB; `maxBuffer` default 1 MiB, maximum 24 MiB, stdout and stderr together; `timeoutMs` default 20 s, maximum 10 min; `ConnectTimeout=10`. Above a limit is a fixed code, never a cut answer |
| Terminal guard | The same inner function as `runOnTerminalStdin`: the terminal must be the one members holds for `botId`, `terminalId` equal to it and `cwd` equal to its `projectRoot`, else `TERMINAL_NOT_REGISTERED` before any key or connection. Named protection: wrong target. Exit: the caller passes the member's current record. Paths the program opens are the caller's to check; the port adds no file rule |
| Errors \(fixed codes\) | `COMMAND_INVALID`, `TERMINAL_NOT_REGISTERED` and a remote that is not ready mean nothing ran (`effect: 'not_started'`). `TERMINAL_TIMEOUT`, `OUTPUT_TOO_LARGE` and `TERMINAL_UNAVAILABLE` after ssh started mean the effect is unknown (`effect: 'unknown'`): the program may have finished or may still be running. The port never repeats a run; the caller reads the state back before it repeats a change. A nonzero exit is a result: a missing folder (chdir) or a program error is exit 1 |
| State | None. No registry field, receipt or file of terminals; launch, check, C8 and the other ports are unchanged |

State: request -> guard refuses (end) \| remote not ready (`TERMINAL_UNAVAILABLE`, end; the next request asks again) \| ssh run -> answer, timeout, overflow or unreachable (end). Nothing persists across requests or restarts.

Measured 2026-12-30 on fox (Windows, PowerShell 7, Node 24.23.0) with that ssh line: a 7 MB program on stdin ran and its 3,000,000 Japanese and emoji characters hashed the same as locally; a 2.1 MB UTF-8 answer came back intact, including quotes and `% ^ & | < > !`. The line and wrapper then wrote, read, listed and removed files in a folder whose name has spaces, a quote and Japanese; a missing folder was exit 1 and ran nothing.

## Impact: workspace provisioning, pin and root event (#3857 / r03b-r03c)

```mermaid
flowchart LR
  Mem["members / Execution (callers)"] -->|"workspace({terminalId, botId?, workspaceRevision?})"| WS["connection.workspace"]
  Mem -->|"target({..., workspaceRevision?})"| TG["connection.targetNow"]
  WS --> OF["onFolder: registry.target, guard (pin), one session"]
  OF -->|"path_status .git up the chain, make_dir bots/botId layout + shared"| Host["terminal filesystem"]
  Reg["registry.put/update/remove"] -->|"onChange {terminalId, revision, removed, workspaceRootChanged}"| Core["core.onChange"]
  Core -->|"generation bump"| WS
  Core -->|"watchWorkspaceRoot({terminalId})"| Mem
  Reg -->|"projection.workspaceRoot (stored or OS default)"| Mem
```

| Function | Reads | Writes / answers | Failure impact |
| --- | --- | --- | --- |
| `registry.validate` / `projection` | `workspaceRoot`, `os`, `user` | 400 `INVALID_TERMINAL`; projects the effective root | previous versions cannot read the new field (see rollback row) |
| `connection.workspace` (new) | registry record (`registry.target`), host via `path_status` / `make_dir` | `{workspaceRoot, workspaceRevision, reason, botDir}` | `FOLDER_INSIDE_GIT_REPO`, `TERMINAL_TARGET_CHANGED`, `TERMINAL_UNAVAILABLE` are reasons, never throws except `INVALID_BOT_ID` |
| `connection.targetNow` | optional `workspaceRevision` | throws `TERMINAL_TARGET_CHANGED` before a target is returned | callers that omit the pin are unchanged |
| `core.onChange` / `watchWorkspaceRoot` | registry event | notifies listeners after the write; reachability `watch` untouched | a throwing listener is isolated |

Callers: Members (projection refresh, provisioning at assign/startup), Execution (`workspace` then `target` with the pin), HTTP `POST /api/terminals/:id/workspace`. State owner: terminals (`terminals.json`); no new store.


### Folder command failures after the terminal was reached (bug-0a8125e875ae r15)

`onFolder` (folder, folders, workspace, workspaceRoot check) opened the session and then a command failed. The answer is a reason, never a throw.

```mermaid
flowchart LR
  Run[run: session.command in onFolder] -->|transport or timeout code, or no string code| Un[TERMINAL_UNAVAILABLE + action naming the code + want terminalId while current]
  Run -->|FOLDER_NOT_PERMITTED, path and other coded command failures| Keep[that code, folder action, as before]
  Un --> Obs[observer: check, 30 s doubling to 5 min]
  Obs -->|reachable| Edge[availability edge: queued deliveries retry]
```

| Failure of a command on the open session | Answer | Next state |
| --- | --- | --- |
| `REMOTE_CALL_TIMEOUT` (Aiterm >= 0.70.186), `AITERM_FAILED` (Aiterm's catch-all; older Aiterm reports its 60 s MCP timeout this way), `CONNECTION_FAILED`, `CONNECTION_LOST`, `CONNECTION_REFUSED`, `UNREACHABLE` | reason `TERMINAL_UNAVAILABLE` + `action` = `folder.aitermFailed` naming the native code (execution: not started, the message stays queued) | `wanted` (observer) -> reachable -> edge -> not wanted; a registry change or dispose also leaves |
| an error without a string code (the SDK's numeric `McpError`, a plain throw) | reason `TERMINAL_UNAVAILABLE`, no action | same |
| `FOLDER_NOT_PERMITTED`, `PATH_INVALID`, `PATH_UNAVAILABLE`, `INVALID_PATH`, and every other code (`COMMAND_FAILED`, `REMOTE_TERMINAL_CALL_FAILED` = the terminal answered without a code, `REMOTE_AITERM_*`, ...) | the code, as before | unchanged: the observer is not armed |

The code names are Aiterm's (its `remote-terminal.md` error table). Invariants: (a) "no string code" includes a numeric code (`CODE.test` is the discriminator); (b) `want(terminalId)` is armed only while the run is `current()`, as `check` does, so a failure that crossed a registry change or dispose arms nothing.

A command that keeps timing out while the open succeeds is retried once per availability edge (30 s first delay), with no added guard: each round is one delivery attempt.

## Remote harness hooks: `project.writeHarnessHooks` (F24)

Execution registers the custom-rule hook of a remote Codex, Cursor, Grok or Antigravity seat (ratchet/README.md, F24); the hook command and its output format are ratchet's (`remoteHooks(harness)`). Claude keeps `project.writeClaudeHooks`.

```mermaid
flowchart LR
  Ex[execution: RemoteSeats] -->|"writeHarnessHooks {terminalId, botId, harness, hooks}"| P[terminals.connection]
  P --> WS["workspace: layout + git guard + pin (skipped while the pin is remembered)"]
  P -->|"pinned ssh node -e, mode harness-hooks"| F["terminal: the harness's hook file"]
  F -->|codex only| A["terminal: codex app-server (CODEX_HOME = workspaceRoot/codex-home when present)"]
  A --> C["that CODEX_HOME config.toml: features.hooks, project trust, trusted_hash of this file's handlers"]
```

| `harness` | File on the terminal | Keys set (every other key stays) | What makes the CLI run it |
| --- | --- | --- | --- |
| `codex` | `<botDir>/.codex/hooks.json` | `hooks` | project trust and a persisted hook trust, both written here. `--dangerously-bypass-hook-trust` is not used |
| `cursor` | `<botDir>/.cursor/hooks.json` | `version: 1`, `hooks` | project hooks of the trusted folder |
| `grok` | `<botDir>/.grok/hooks/bellteam-ratchet.json` | `hooks` | folder trust; the launch already passes `trust_project: true` |
| `antigravity` | `<botDir>/.agents/hooks.json` | the named groups of `hooks` (`ratchet`) | workspace hooks of the seat's cwd (also under `agy acp`) |

All four files are in the Bot folder (Eternity, 2026-12-26): no host hook file is read or written. A linked hook folder (`.codex`, `.cursor`, `.grok`, `.grok/hooks`, `.agents`) is refused (`DOCS_NOT_DIRECTORY`), a non-regular hook file too (`DOCS_NOT_FILE`). The `codex app-server` child is killed after 30 s.

Contract: a `harness` outside the four, a bad id or a non-object `hooks` is 400 `INVALID_PROJECT_HOOKS`. Answer `{terminalId, botId, harness, observedAt, reason, action?, bytes?}`; failures are reasons, never throws: the `writeClaudeHooks` set plus, for Codex, `DOCS_CODEX_UNAVAILABLE` (no `codex` on the terminal) and `DOCS_CODEX_HOOK_NOT_TRUSTED` (refused, not listed or not trusted after the write). The content is never logged or stored.

| State (the terminal's files; nothing is kept in the body) | Event | Next |
| --- | --- | --- |
| no file | write ok | registered (Codex: file, then trust) |
| registered | next launch | replaced; trust rewritten only when the handler is not trusted |
| any | ssh, node or codex failure; an invalid existing JSON | unchanged, or written but untrusted; execution logs one line and the seat starts without the rule; exit: the next launch writes again |

Codex trust is written to the `config.toml` of the seat's CODEX_HOME (on macOS/Linux a link to the host file) at its real path (the link stays), through Codex's own `config/batchWrite`; only keys scoped to the Bot folder are added (plus `features.hooks = true` when absent; an explicit false stays).

Evidence (Linux, 2026-12-26, a marker-file hook per CLI): Codex 0.177.3 ran a project hook only after project trust and `trusted_hash` written through `app-server` (also end to end through this port's script); Grok 1.0.106 ran `<project>/.grok/hooks/*.json` only in a trusted folder; agy 1.6.4 ran `<cwd>/.agents/hooks.json` in print mode and under `agy acp`. **Not verified**: any real terminal, Cursor at all, macOS and Windows.

## Save-time workspaceRoot check and docs/ transfer (remote-seat-workspace-hardening h01)

```mermaid
flowchart LR
  Put["register_terminal / PUT /api/terminals/:id (workspaceRoot changed)"] --> Chk["core.save -> connection.checkWorkspaceRoot"]
  Chk -->|"path_status .git up the chain + root"| Host["terminal filesystem"]
  Chk -->|"409 FOLDER_INSIDE_GIT_REPO / FOLDER_NOT_DIRECTORY, nothing saved"| Put
  Sync["docs.sync({botId, from, to}) (h02/h03/h07)"] --> WS["connection.workspace (layout + git guard)"]
  Sync -->|"export: read-only"| Src["source docs/ (container botsRoot or terminal)"]
  Sync -->|"import: add missing only"| Dst["destination docs/"]
  Src -.->|"bundle JSON, bounded"| Dst
  Sync -->|"pinned ssh: node -e script (base64), stdin/stdout"| Host
```

| Item | Contract |
| --- | --- |
| Save-time check | In `core.save`, when `workspaceRoot` is given, differs from the stored effective root and the target (host/user/port/os) is unchanged, `connection.checkWorkspaceRoot({terminalId, workspaceRoot})` walks the root and every ancestor with `path_status(<dir>/.git)` and probes the root itself. `.git` found -> throws `FOLDER_INSIDE_GIT_REPO` (status 409, localized `action`); the root exists as a file -> `FOLDER_NOT_DIRECTORY` (409). Nothing is saved on refusal. Any other outcome (asleep, no key, unreachable, new registration whose key is not bound yet) is a reason only: the save goes through unchecked, and `workspace` repeats the `.git` guard at provisioning. It creates nothing |
| `core.docs.sync({botId, from, to})` | `from` / `to` are `"container"` or a terminal id, different, `botId` `[A-Za-z0-9_-]{1,64}` (else 400 `INVALID_DOCS_SYNC`). Container docs = `<botsRoot>/<botId>/docs` (`botsRoot` option, default `/srv/bellteam/bots`); terminal docs = `<workspaceRoot>/bots/<botId>/docs`, made first by `workspace` (so a root inside a Git work tree gets no files). Answer `{botId, from, to, observedAt, reason, sourceExists, sourceFiles, skipped, written[], same[], conflicts[]}`; failures are reasons, never throws: `FOLDER_INSIDE_GIT_REPO`, `TERMINAL_NOT_FOUND`, `TRUST_COPY_MISSING` / `KEY_NOT_IN_AGENT` / `AGENT_EMPTY` / `TRUST_FILE_FAILED` (direct remote), `DOCS_TOO_LARGE`, `DOCS_BUNDLE_INVALID`, `DOCS_NOT_DIRECTORY`, `DOCS_IO_FAILED`, `DOCS_NODE_UNAVAILABLE` (non-zero exit: no `node` on the terminal's PATH, or a shell that is not cmd/sh), `TERMINAL_TIMEOUT` (5 min), `OUTPUT_TOO_LARGE` |
| Non-destructive | Export only reads. Import writes a file only when it is missing (temp file + hard link, so a file that appeared meanwhile is not replaced); same content is `same[]`; different content stays as it is and is listed in `conflicts[]` with both SHA-256; nothing is ever deleted or overwritten; the whole bundle is validated (relative `/`-separated names, no `..`, no `\ : * ? \" < > |`, SHA-256 match, limits) before the first write. Symlinks, devices and non-portable names are skipped and counted in `skipped` |
| One terminal state | The `workspace` receipt's `workspaceRevision` pin is re-verified against a fresh registry read when the side is resolved and again right before the ssh (after the native target was built), and after an export before its files are imported; a registry change, other host/user/port/os or root in between answers `TERMINAL_TARGET_CHANGED` with no ssh and no files. Receipt shape unchanged |
| `core.project.writeInstructions({terminalId, botId, body})` | Replaces `<workspaceRoot>/bots/<botId>/AGENTS.md` on one registered terminal (Members effect `terminals.project.writeInstructions`, a lease-held parent effect; used for Codex remote launches whose static instructions exceed the 64 KiB argv limit, job-titles.md). Same `workspace` layout + Git-repo guard, same pinned target (`workspaceRevision` re-verified before the ssh: `TERMINAL_TARGET_CHANGED`) and same `node -e` transport (`write` mode, body on stdin as raw bytes) as `docs.sync`. The file is replaced whole by temp file + rename (a reader sees the old or the new text); a symlink or directory at the path is refused (`DOCS_NOT_FILE`), the body is at most 4 MiB bytes (`DOCS_TOO_LARGE`). Answer `{terminalId, botId, observedAt, reason, action?, bytes?}`: failures are reasons (`FOLDER_INSIDE_GIT_REPO`, `TERMINAL_NOT_FOUND`, `TERMINAL_UNAVAILABLE`, `TRUST_COPY_MISSING`, `KEY_NOT_IN_AGENT`, `AGENT_EMPTY`, `TRUST_FILE_FAILED`, `DOCS_NODE_UNAVAILABLE`, `DOCS_*`), never throws; a bad id or non-text body is 400 `INVALID_PROJECT_INSTRUCTIONS`. The body is never logged or stored by Terminals The folder pass is skipped while the pin is remembered ("One full folder pass per terminal state"). |
| `terminals.connection.removeInstructions({terminalId, botId, containing})` | Deletes `<workspaceRoot>/bots/<botId>/AGENTS.md` on one registered terminal only when it is a regular file whose bytes contain `containing` (non-empty; Execution passes the members `staticMark`, [remote seat](../execution/remote-seat.md)). Absent, a symlink, a directory, a file over 4 MiB or one without the text is left as it is (`removed: false`). Same `workspace` layout + Git-repo guard, pinned target and `node -e` transport as `project.writeInstructions` (script mode `remove`, the text on stdin); the delete command has a 20 s limit (`TERMINAL_TIMEOUT`). Answer `{terminalId, botId, observedAt, reason, action?, removed?}`; failures are reasons, never throws, bad arguments are 400 `INVALID_PROJECT_INSTRUCTIONS`. A later Codex launch writes the file again |
| `core.project.writeClaudeHooks({terminalId, botId, hooks})` | Merges ONLY the top-level `hooks` key into `<workspaceRoot>/bots/<botId>/.claude/settings.json` on one registered terminal (project scope: the file lives in the Bot's own folder, the host user's `~/.claude` is never read or written; Execution's remote seat registration calls it, remote-seat.md). `hooks` must be a plain JSON object (else 400 `INVALID_PROJECT_HOOKS`). Same `workspace` layout + Git-repo guard, same pinned target and `node -e` transport as `project.writeInstructions` (script mode `hooks`, the hooks JSON on stdin). On the terminal: a missing file or folder is created; an existing file is parsed and every other key is kept as it is, `hooks` is replaced whole by the given object; an existing file that is not a JSON object is left untouched (`DOCS_SETTINGS_INVALID`); the result is replaced whole by temp file + rename (`DOCS_NOT_FILE` for a symlink or directory, `DOCS_TOO_LARGE` over 4 MiB). Answer `{terminalId, botId, observedAt, reason, action?, bytes?}`; failures are reasons, never throws, a bad id or non-object `hooks` is 400 `INVALID_PROJECT_HOOKS`. The content is never logged or stored by Terminals The folder pass is skipped while the pin is remembered, as for `writeInstructions`. |
| Bounds | At most 2000 files, 16 MiB in total, 4 MiB per file; larger = `DOCS_TOO_LARGE` with nothing transferred |
| Transport | The container reads/writes its own folder. A terminal runs `node -e <script> export|import <docsDir>` over the pinned `ssh` of `native.runRemote` (known_hosts file + module agent socket, as `runOnTerminalStdin`); the script is the same source text as the container's code (`src/terminals/docs-sync.mjs`), travels base64 so neither sh nor cmd interprets it, and talks JSON on stdin/stdout. A Windows terminal answers in whatever its OpenSSH DefaultShell is (stock cmd; fox-windows: PowerShell 7), so the line is the form both read alike: `node -e "<script>" <mode> "<path>"` (plain words bare, others in double quotes, no `cd`, no `&&`, no quoted command name; the script and paths are absolute so the start folder does not matter); a word with `" % ^ & | < > ! $` or a backtick is refused (`COMMAND_INVALID`). No Aiterm change; the terminal needs `node` on PATH (Aiterm itself needs it). A terminal to terminal sync is export on A, import on B through this process. On a macOS/Linux terminal the ssh shell is non-interactive with a bare PATH (macbook: no `/opt/homebrew/bin`), so for the command `node` `runRemote` first runs `export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"` (the user's own PATH stays first). A nonzero exit is `DOCS_NODE_UNAVAILABLE` only for 127 (no node found), otherwise `DOCS_IO_FAILED`; ssh itself failing is `TERMINAL_UNAVAILABLE`.

### Impact (function map / DFD)

| Function | Reads | Writes / answers | Failure impact |
| --- | --- | --- | --- |
| `core.save` (changed) | stored record, candidate root | 409 refusal before the registry write | unreachable terminals save unchecked as before |
| `connection.checkWorkspaceRoot` (new) | host `path_status` | reason only | none beyond the refusal |
| `connection.docsSync` (new) | both docs folders | adds missing files to the destination | partial import is possible only per file and is idempotent on rerun; the source is never changed |
| `connection.writeInstructions` (new) | `workspace` layout, registry pin | one `AGENTS.md` on the terminal, replaced whole | a failed write leaves the old file; the caller (members `launchContext`) maps a reason to its existing not-started launch |
| `connection.removeInstructions` (new) | `workspace` layout, registry pin, that `AGENTS.md` | deletes it when it holds the text | a failed removal leaves the file; the caller (Execution) logs the reason and launches anyway |
| `connection.writeClaudeHooks` (new) | `workspace` layout, registry pin, existing `<botDir>/.claude/settings.json` | that one file's `hooks` key, file replaced whole | a failed write leaves the old file; invalid existing JSON is never overwritten; the caller (Execution) maps a reason to its existing not-registered state |
| `remote-process.runRemote` (changed) | optional `os` | Windows line valid in cmd and PowerShell (no `cd /d`, no quoted command), `COMMAND_INVALID` for unsafe words | POSIX callers other than `node` (`runOnTerminalStdin`) unchanged byte for byte; `node` gets the extra PATH dirs |

Callers: members/Execution seat moves (h02/h03/h07) call `core.docs.sync`; members `launchContext` (job-title-4layer i04) calls `core.project.writeInstructions`; the terminal settings save path calls the check. State owner: terminals; no new store.

## Shared tool mirror (remote-assign-owner-skill t01)

Common rule storage.persistent-places: a shared tool lives at `<workspaceRoot>/shared/tools/<tool-id>/` on every terminal. The container's `/srv/bellteam/shared/tools/<tool-id>` stays canonical; the terminal copy is a read-only mirror of it.

```mermaid
flowchart LR
  Call["MCP mirror_terminal_tool({terminalId, toolId}) / core.tools.mirror"] --> Val["validate ids (400 INVALID_TOOL_MIRROR)"]
  Val --> WS["connection.workspace (layout + git guard, no botId)"]
  Val -->|"exportLocal, bounded"| Src["container sharedRoot/tools/toolId"]
  WS -->|"workspaceRevision pin"| Run["docsRun mirror mode (import that replaces)"]
  Src -.->|"bundle JSON"| Run
  Run -->|"pinned ssh: node -e script (base64), stdin/stdout"| Dst["terminal workspaceRoot/shared/tools/toolId"]
  Dst -->|"who-owns --repo (home)/Developer/BellTeam"| Seat["remote seat reads SKILL.md, runs who-owns"]
```

| Item | Contract |
| --- | --- |
| `core.tools.mirror({terminalId, toolId})` | `terminalId` a registered terminal (slug), `toolId` `[a-z0-9][a-z0-9-]{0,62}` (else 400 `INVALID_TOOL_MIRROR`). Source = `<sharedRoot>/tools/<toolId>` in the container (`sharedRoot` option, default `/srv/bellteam/shared`); destination = `<workspaceRoot>/shared/tools/<toolId>` made by `workspace` first (a root inside a Git work tree gets no files). Answer `{terminalId, toolId, observedAt, reason, sourceExists, sourceFiles, skipped, written[], updated[], same[]}`; failures are reasons, never throws: the `docs.sync` set (`FOLDER_INSIDE_GIT_REPO`, `TERMINAL_NOT_FOUND`, `TERMINAL_TARGET_CHANGED`, `DOCS_TOO_LARGE`, `DOCS_BUNDLE_INVALID`, `DOCS_NODE_UNAVAILABLE`, `TERMINAL_TIMEOUT`, ...) plus `TOOL_MISSING` when the container has no such tool directory; a code thrown by the transfer keeps its own name (`DOCS_*`, `TERMINAL_TIMEOUT`, `OUTPUT_TOO_LARGE`, `COMMAND_INVALID`, e.g. an oversize tool folder is `DOCS_TOO_LARGE`), and only an error without such a code is `TERMINAL_UNAVAILABLE`; the same rule holds for `docs.sync` and `project.writeInstructions`/`writeClaudeHooks` |
| Container wins | Same bundle, bounds, transport and pinned target as `docs.sync`. The terminal script runs in `mirror` mode (the import script plus `writeFileAtomic`; `docs.sync` keeps its `import` script without it) and adds a missing file and replaces a file that differs (temp file + rename, a reader sees the old or the new text, never half); same content is `same[]`. A file only the terminal has is left alone (nothing is deleted). A directory in the way is reported as a conflict with nothing written |
| Product clone for `who-owns` | Terminals ships no product clone. who-owns needs a git clone of the product and fetches `origin/main` itself; each registered terminal already has its own at `<home>/Developer/BellTeam` (measured 2026-12-10: macbook, rabbit-linux and fox-windows, origin kitepon/BellTeam). A remote seat passes that path as `--repo`; the mirror carries no manifests |
| PATH on a Linux/macOS terminal | the non-interactive ssh shell of a terminal gets `$HOME/.local/lib/node-v24/bin` and `$HOME/.local/bin` after the user's own PATH, next to the Homebrew dirs, so the `node` script runs on rabbit-linux (measured: node only under `~/.local/lib/node-v24/bin`, so every docs transfer there was `DOCS_NODE_UNAVAILABLE`) |

Impact (function map / DFD): `connection.toolsMirror` (new) reads the container tool folder and the terminal's mirror; writes only `<workspaceRoot>/shared/tools/<toolId>` on that terminal; failure leaves the previous mirror (per-file atomic, idempotent on rerun). `docs-sync.importBundle` gains an optional `replace` flag (default off; `docs.sync` receipts and its terminal script mode `import` keep their shape). The Windows `mirror` line measured 5358 chars and ran on fox-windows (PowerShell 7, empty bundle, exit 0), under the cmd limit of 8191. `remote-process.runRemote` PATH line gains two dirs for the command `node`. State owner: terminals; no new store.

## Isolated `CODEX_HOME` for remote Codex seats

Prevents a host user's personal `~/.codex/AGENTS.md` (or `AGENTS.override.md`) from leaking into BellTeam remote Codex seats or consuming Codex's 32 KiB `project_doc_max_bytes` budget ahead of `<workspaceRoot>/bots/<botId>/AGENTS.md`, while preserving the host's personal `~/.codex` untouched and keeping Codex authentication, config, and session transcripts (`sessions/`) shared.

```mermaid
flowchart LR
  Exec["execution RemoteSeats.prepare"] -->|"target({terminalId, memberId, projectRoot, harness: codex-cli|codex-machine, workspaceRevision?})"| Target["terminals connection.targetNow"]
  Target -->|"pinned ssh: node -e script codex-home <workspaceRoot>/codex-home"| Host["terminal filesystem: <workspaceRoot>/codex-home"]
  Host -->|"symlink (POSIX) / junction + hardlink (Windows; other files may be copied) / file symlink for auth.json ~/.codex/* except AGENTS.md & AGENTS.override.md"| CodexHome["isolated CODEX_HOME (auth.json, config.toml, sessions/, ...; no global AGENTS)"]
  Target -->|"terminal, cwd, accountOwner, codexHome (or codexHomeFallback: reason, no codexHome)"| Exec
  Target -->|"one diagnostic TERMINAL_CODEX_HOME_FALLBACK per episode"| Diag["diagnostics.record"]
```

| Item | Contract |
| --- | --- |
| Trigger & scope | In `connection.targetNow`, when `harness` is `codex-cli` or `codex-machine` and `native.runRemote` is available with a pinned `remote`, Terminals runs `docs-sync.mjs` (`codex-home` mode) against `<workspaceRoot>/codex-home` before returning the target. Non-Codex harnesses are untouched |
| Mirroring rules | Creates `<workspaceRoot>/codex-home`, actively removes `AGENTS.md` and `AGENTS.override.md` inside it, and mirrors every other top-level entry from `os.homedir()/.codex`: directories as symlinks on POSIX or directory junctions on Windows (no Admin/Developer Mode needed, so `sessions/` writes directly to `~/.codex/sessions` for Aiterm transcript read and resume); files as symlinks on POSIX or hardlinks (falling back to mtime-checked copy on cross-drive `EXDEV`/`EPERM`) on Windows. If a file inside `<workspaceRoot>/codex-home` (such as an OAuth-refreshed `auth.json`) is a regular file newer than `~/.codex`, the newer file is kept; dangling links are pruned |
| Port output & failure contract | `target()` adds `codexHome: "<workspaceRoot>/codex-home"` to its existing return object (no new IPC port). A preparation error (`DOCS_NODE_UNAVAILABLE`, `DOCS_IO_FAILED`, `DOCS_AUTH_NOT_LINKED`, ssh failure) does not refuse the seat: no named protection applies (guards.named-protection; the host AGENTS.md is the Owner's rules and the project AGENTS.md wins on conflict). `target()` returns no `codexHome` and adds `codexHomeFallback: <reason>`, the seat launches with the host CODEX_HOME, and Terminals reports one `TERMINAL_CODEX_HOME_FALLBACK` diagnostic (`cause_code` = the reason) per episode, until the reason clears or changes. Self-exit: every `target()` (each launch and wake) prepares again, so the first success returns `codexHome` and clears the fallback. A registry change in flight is still `TERMINAL_UNAVAILABLE` (wrong-target protection, as before). Execution's `reloadKey` compares `codexHome` only when both the launch and the fresh target have one. Measured 2026-12-10 on fox-windows (PowerShell 7): the `codex-home` line is 4955 chars (cmd limit 8191). Run into a temp dir from an elevated ssh session and again from a non-elevated one (Medium integrity, a scheduled task with the limited run level; Developer Mode on): 82 entries, 37 junctions, `auth.json` a file symlink to the host file, no `AGENTS.md` / `AGENTS.override.md`, host `~/.codex` unchanged (83 entries); in the same Medium session a Codex-style save (resolve the link, write a temp file, rename over the target) left the link a symlink and the host file the only copy of the new content. The temp links were removed with `rmdir` on each junction |

| Function | Reads | Writes / answers | Failure impact |
| --- | --- | --- | --- |
| `docs-sync.prepareCodexHome` (new) | `os.homedir()/.codex` entries | `<workspaceRoot>/codex-home` links/copies without `AGENTS.md` / `AGENTS.override.md` | host `~/.codex` is never modified; failure returns `DOCS_IO_FAILED`; on Windows `auth.json` is a file symlink to the host file (Codex saves it by temp file + rename, follows a symlink and refuses a hard-linked file, so the rename lands on the host file and there stays one login); a symlink that cannot be made (no Developer Mode or privilege) is `DOCS_AUTH_NOT_LINKED` and the seat takes the fallback; `auth.json` is never hardlinked or copied, a hardlink left by an earlier build is replaced, an unknown regular file is never removed (fails instead) |
| `connection.targetNow` (changed) | `harness`, `workspaceRootOf(record)`, pinned `remote` | adds `codexHome` to the target answer | a failed preparation returns `codexHomeFallback` and the host CODEX_HOME is used (one diagnostic); only a registry change in flight is `TERMINAL_UNAVAILABLE` |

Callers: Execution (`RemoteSeats.prepare` forwards `codexHome` as `CODEX_HOME` in `privateEnv`). State owner: terminals (`<workspaceRoot>/codex-home`, derived from `~/.codex`); no new store.
