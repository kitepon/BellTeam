# 認証仲介 (auth-mediation)

Owner: Rai (bot-24c81542). Owner decision 2026-11-26 (JST ~19:2x): Sakura's password mediator becomes an official BellTeam module. Spec source: Sakura, `bot-a5022c62/docs/auth-mediation-module-handoff.md` and `auth-mediation-broker.md` (today's implementation). Boundary rulings: Tronie, same evening.

**Status: design only.** Nothing in this directory is code. Sakura's brokers keep running until the module is live (see [Switch-over](#switch-over)).

The connections are in [module.json](module.json). The overall [function map](../diagrams/README.md), [data flow](../../data-flow.md) and [ownership](../../module-ownership.md) trace callers and providers.

## What it does

Hands a secret to **one fixed command** and nothing else. The caller never sees the 1Password token. The item's secret values go only into the process that runs the command.

- Callers: AI Bots in the BellTeam container (their MCP tool and their own scripts), and server start/deploy steps on main-server (run by `kite`, systemd units, cron).
- Secrets: environment variables for a command (API keys, DB passwords, webhook URLs, compose secrets), stored as items in the 1Password vault `開発工場・認証仲介`.

Owner direction (2026-11-26): fully built in (no relays on rabbit, Mac or fox; servers exist only on main-server). Accepted cost: while BellTeam is down, main-server starts and deploys fail; running servers are unaffected.

## Contract kept unchanged (Sakura's rules, Tronie ruling 3)

| Rule | Detail |
| --- | --- |
| Item name = the command | The item title is the command words exactly as typed. Nothing is split or looked up. |
| Caller arguments | The words before the first `--` name and authorize the item. ARGS after `--` are appended at run time and never take part in authorization (Owner 2026-11-26). |
| Grants | Per caller identity, a list of `{command, cwd?, expires?}`. No grant, expired, or stopped means refused **before any secret read**. |
| Fields | Label `VAR` is passed as that variable. `credential` is passed as the executable's own variable (`gh` -> `GH_TOKEN`). Other fields never leave. `file:VAR` (the secret goes into a per-run 0700 temp folder, RAM when there is one, and VAR holds the path; a trailing newline is added when missing) and `ssh-key` (an OpenSSH private key goes into a per-run `ssh-agent`; the command gets `SSH_AUTH_SOCK`) leave on the two sockets and the client does the hand-over, as the old broker's client did; the folder and the agent are removed when the command ends, also on SIGINT/SIGTERM. The MCP run path takes plain `VAR` labels only and refuses an item with these labels (outcome `error`). Built 2026-11-27 for Sakura's vault deletion (Apple `.p8`, Google OAuth client JSON, the rabbit SSH key); none of the 43 first grants uses them. |
| Names collide vault-wide | Callers whose command text is equal but need different values make the command distinct with a no-op option they already use. |
| Audit | One JSON line per request: time, request id, caller, item, outcome (`granted`, `denied`, `stopped`, `unknown-caller`, `not-registered`, `error`), cache hit/miss. Never values. Added fields: `via` (`mcp`, `container-socket`, `host-socket`) and `cwd`; `op_class` (`op_failed`, `op_timeout`, `no_token`) on an `error` line whose item could not be read ([Item read outcomes](#item-read-outcomes)). |
| Admin | grant / revoke / stop / resume / show / flush / import / audit (last N audit lines, 500 at most; optional `since` (ISO time) and `match` (text the line must contain, e.g. a caller or an outcome) are applied before the cut, so an older event is reachable; `older_than` (a day) continues a search that answered `searched_back_to`, [Bounded audit read](#bounded-audit-read); `last` caps each call by itself), plus `entry.set` {path, sha256} (register the grant entry program), plus `token.set`/`token.clear` (new). `store` (writing items) stays Sakura's separate admin path and is **not** in this module (Tronie ruling 1). |

## Placement

An independent module child, like work-graph and Lattice. The module owner (Rai) owns the protocol, both IPC channel ends, the dispatcher, the core and the entry. Molly owns the parent facade, effect handlers, mount, start binary, supervision, packaging and the seat MCP registration (through `runtime.cli-registration` / harness-entries). Mika owns the secret custody port. Centi tests the product. Epinel adopts into main. Tronie ships to production.

| Piece | Where | Owner |
| --- | --- | --- |
| Child core: policy, authorization, item cache, env building, audit, token use | module child (Node), inside the BellTeam container | Rai |
| Parent facade, effects, the relay endpoint, child and relay supervision | body | Molly |
| Run host `src/auth-mediation-runhost.mjs` (runs only `run_survive` items outside the Body's lifecycle; F25) | sibling compose service `run-host`, same image, own container, uid 1001, restart independent of Body swaps | Rai writes, Molly assembles (docs/run-host-assembly-20261207.md), Tronie deploys after an Owner decision |
| Socket relay `scripts/auth-mediation/relay.py` (seat uid; owns container.sock and host.sock, reads the peer cwd, frames the line, asks the body) | seat uid 1000, started and restarted by the body | Rai writes, Molly supervises |
| Seat MCP tool `auth_exec` (schema, description, dispatch) | `src/auth-mediation/mcp.mjs`, registered by the shared MCP list | Rai writes, Molly registers |
| Client `auth` (container and main-server) | existing Python client `auth`, same JSON-lines protocol; only the socket path differs | Rai |
| Admin CLI `auth-admin` (grant/revoke/stop/resume/show/flush/token) | thin client of the admin route | Rai |
| `store` and the migration token | Sakura's `tools/auth-mediation/auth-admin store`; she calls module `flush` after it | Sakura |

## Ports provided

One exec contract with two transports (Tronie ruling on #2652), plus an admin port. Same grant check and same audit on every transport.

| Port | Transport and identity | Behavior |
| --- | --- | --- |
| **auth-exec** | **T1: MCP tool** `auth_exec {command: string[], args?: string[], cwd?: string, timeout_sec?: number}`, for Bot calls. Identity = the seat Bot ID that `resolveSeatBotId` yields (header from `AITERM_SESSION_ID`, or the remote-seat credential binding). Fork seats are refused. | **Run and return:** the module runs the command through `runtime.seat-process` in the Bot's project (`cwd` must be inside it) and returns `{outcome, exit_code, stdout, stderr, truncated}` with the secret values **redacted**. |
| | **T2a: container socket**, for scripts that need stdin, tty or long runs. Identity = peer cwd, exactly as today: the relay reads SO_PEERCRED pid -> `/proc/PID/cwd` (it runs as the seat uid, the only uid that can read a seat's cwd; the peer uid must be the seat uid), matched to the registered Bot root that contains it (the longest one; two equal matches are refused), which names the Bot ID. Narrowness is kept by the grant's own `cwd`, which must equal the peer cwd. | **Env return:** the client gets the environment for that one fixed command and execs it itself (today's client protocol, unchanged). |
| | **T2b: host socket on main-server**, `/srv/bellteam/shared/tools/auth-mediation/host.sock` (host path `/home/kite/BellTeam/runtime/data/shared/tools/auth-mediation/host.sock`), mode 0600, owner `kite` (uid 1000, created by the relay). Identity = a `unit`: the folder the client sends as `cwd`, matched exactly to a registered unit. | Env return, same JSON-lines protocol as today (`{"op":"exec","command":[...],"cwd":...}` -> `{"outcome","env"|"error"}`). The host wrapper `~/.local/bin/auth` changes only `AUTH_SOCK`. |
| **auth-admin** | Op `admin` on the container socket (below); client `auth-admin`. The Bot is found from the peer cwd like a script caller and must be in `admins` ([Per-installation owner](#per-installation-owner-f2-target-contract)). Not an MCP tool; not on the host socket. | stop, resume, show, flush, audit, token.set, token.clear, entry.set from `auth-admin`. grant and revoke (and import) only from the grant entry program once one is registered (F11, F12); `auth-admin` no longer has grant / revoke. |
| **vendor** | Caller socket op `vendor`, grant `vendor <name>`; child method `vendor` and the vendor host process. | Seals a home's vendor keys and makes fixed vendor calls with them; no opened value is returned. See [yui-vendor-keys.md](yui-vendor-keys.md). |
| **browser-login-seat** (built; the parent port is handed to the browser service alone) | Child IPC method `browserLogin.acquireForBot {botId, item, origin}` (F29). The body passes the Bot it authenticated; no seat, socket, MCP or CLI transport exists for it. | Returns the same answer as browser-login, for a login item that the Bot's own grant allows. See [Seat browser login](#seat-browser-login-f29-target-contract). |
| **repo-read** | Child IPC method `repoRead.acquire {repository}` (F30). Identity fixed to the internal caller `internal:bellteam-diagrams`; no seat, socket, MCP or CLI transport exists for it. | Returns the account's read-only GitHub token for the diagram fetch. See [Repository read](#repository-read-f30). |
| **gemini-key** | Child IPC method `geminiKey.acquire {}` (F31). Identity fixed to the internal caller `internal:bellteam-opencode`; no seat, socket, MCP or CLI transport exists for it. | Returns the Gemini API key for an OpenCode credit seat. See [Gemini key](#gemini-key-f31). |
| **browser-login** | Child IPC method `browserLogin.acquire {item, origin}` (F27). Identity fixed to the internal caller `internal:bellteam-browser`; no seat, socket, MCP or CLI transport exists for it. | Returns username, password and a computed TOTP code for the one origin the item allows. See F27. |

**Why the host identity is no weaker than today.** Today the broker reads `/proc/PID/cwd` of the peer, but any process of `kite` can `cd` into any registered folder and ask. The client-sent folder on the 0600 socket admits the same set of processes, so the check is equivalent. (Tronie accepted this on #2652.) Correction found with the relay: container seats are uid 1000 as well, so they can reach that socket too; see "Honest limit" under Socket relay.

## Direct entry (F26, target contract)

**Port** `direct-entry (auth_direct_entry on authenticated seats, status only)`. This design does not enable the operation. The only request is `{device, account, field}`, three opaque registered IDs. Reject extra keys, unknown combinations and ambiguous matches. No caller identity, URL, selector, command, input text, submit option or callback comes from the payload. No exec, relay, host or environment-return variant. Return exactly `{status}` from the terminal states below.

### Boundary: standalone OSS AutoFill client (Owner, 2026-12-13)

The Apple AutoFill Credential Provider Extension is **not** part of the public BellTeam Apple app. It is a standalone OSS developer tool, an external WSS client of F26 that connects only to the existing private ingress `/api/auth-mediation/provider` (no query, no cookies, no seat credentials). The public BellTeam Apple app carries no AutoFill extension and no AutoFill entitlement, so the provider has no part in its App Store review. F26's claim protocol and the ingress path stay unchanged: the client pins the F26 key, proves the enrolled device key and speaks the same end-to-end records, so F26 treats it as any other enrolled provider. Without an installed and enabled client, a surface returns `unavailable`.

**No approval button in auth-mediation (Owner, 2026-12-13 10:37 JST).** The module offers no approval screen, button, prompt or callback for direct entry. The one-use approval is only Sakura's grant `direct-entry <device> <account> <field>`, filed through the registered entry program. The nonsecret account label the client shows and the operator's selection in the OS AutoFill sheet are the client's own UI and carry no authority; F26 rechecks registration and the grant on selection.

```
public BellTeam Apple app (Rapi)   -- no AutoFill extension, no entitlement
standalone OSS AutoFill client --WSS /api/auth-mediation/provider--> Molly's ingress (ciphertext only) --> F26 claim port (Rai)
seat auth_direct_entry({device,account,field}) -> {status}                                          F26 <- Sakura grant (one use)
```

### Mac AutoFill target (Owner A, 2026-12-12)

The registered field denotes the password role in an Apple AutoFill invocation. The authenticated operator seat (Rapi) may focus the field, invoke AutoFill and explicitly select the registered account using ordinary UI input carrying no secret. A person is optional for these steps. Prohibit secret-bearing synthetic input, accessibility value writes, clipboard use and automatic submission.

The OS (macOS or simulated iOS) owns focus, field selection and insertion. Tronie accepted same-origin fill under Owner A. The provider cannot identify a DOM node, reserve an empty field, attest the calling app from a service identifier or prove insertion. Registrations requiring stronger guarantees remain unavailable.

**Registered Apple QA surfaces.** B5 Device Hub Safari and the Join OAuth sheet each require a provider in their own OS. For each iOS Simulator running either surface, the standalone OSS AutoFill client's iOS containing app with its embedded iOS Credential Provider Extension must be installed under this same F26 contract (never the public BellTeam Apple app). The Mac provider covers native macOS surfaces only. Evaluate Safari and the OAuth sheet separately. Each returns unavailable if its provider is missing, the surface does not offer AutoFill or Apple supplies insufficient origin evidence.

### Functions and private data flow

| Entry → owner | Input → output and state |
| --- | --- |
| Rapi → [Molly's authenticated seat transport](../runtime/auth-mediation-child.md) → Rai F1/F26 | Rapi opens the registered sign-in surface and invokes AutoFill on the focused password field. Molly rejects forks and binds the principal outside the tuple. F26 validates the schema and matches exactly one active registration. Only IDs in, status out. |
| F26 → Sakura policy → F3 | Sakura owns custody, registration and explicit one-use approval for principal, operation, tuple, revision, expected service origin and enrolled provider device key. F26 opens one expiring pending request for this selection. No standing permission, general item access or decision supplied by the caller. |
| OS → standalone OSS AutoFill client's credential provider extension → Rai's private F26 claim port | In [prepareCredentialList](https://developer.apple.com/documentation/authenticationservices/ascredentialproviderviewcontroller), use only the current system service identifiers. The extension opens an authenticated encrypted session through Molly's existing ingress to F26. Pin the service and prove possession of the enrolled device key over a fresh challenge and this session. Match a single pending request and origin before showing a nonsecret account label. The operator selects that account. No identity cache, bearer grant in the app or new host daemon. |
| F26 → extension → OS | Bind an opaque single-use challenge to that request, service, account, provider session and invocation. On explicit selection the extension answers on the same session. F26 rechecks the tuple, current decision, service and session, atomically consumes authorization before custody lookup and returns one credential only inside the end-to-end channel. Molly routes ciphertext only. The client passes ASPasswordCredential once via [completeRequest](https://developer.apple.com/documentation/authenticationservices/ascredentialproviderextensioncontext/completerequest%28withselectedcredential:completionhandler:%29). No secret in host app, seat, parent, files, argv, environment, captures, logs, errors or audit. |

### Receiver state transitions and required Apple port

| State owner | Event → transition |
| --- | --- |
| F26 idle | Invalid principal, tuple, revoked, expired, stopped, reused or changed decision → denied. Authorized → pending. No matching supported provider or unsupported surface → unavailable. |
| Extension listing / F26 pending | Require one unambiguous exact HTTPS origin from an Apple URL service identifier, comparing canonical scheme, host and effective port. No suffix match, caller URL, domain-only inference or redirect substitution. Insufficient evidence → unavailable. Wrong device, service, account or changed invocation → target_mismatch. Cancel the extension request on refusal. No credential read or grant consumption. |
| F26 pending → claimed | Recheck on selection. One claimant wins, competing or replayed claims → denied. Cancellation, disconnect, expiry or extension teardown invalidates pending state and challenge. Never rebind to another invocation. |
| F26 consumed → releasing | Known custody or channel failure before transfer → unavailable. Once transfer may have started, disconnect, cancellation, changed context or uncertain delivery → indeterminate. Discard on invalidation before calling Apple. Never restore a spent decision. |
| OS filling → Rapi | Completion of extension processing alone → indeterminate. Only independent confirmation of full entry permits entered. Only a trusted observation of authenticated state for this account and origin within the request permits verified. Neither a masked field nor a callback alone suffices. |
| Any active state → released | Challenge, consent, MFA or recovery → human_required. End automation and return the original surface to Rapi for the authorized person. Preserve indeterminate if delivery is uncertain and hand off as well. On every exit discard transient data, close the session, release the pending reservation and audit status only. No retries or replay. A new request needs fresh approval. |

**Distribution and implementation dependencies.** The standalone OSS client owns the macOS and iOS containing apps, embedded Credential Provider Extensions, device enrollment and Apple distribution; Rapi extracts it (plan direct-entry-oss-split-20261213 d05) and removes the extension from the public BellTeam Apple app (d02). Enable [AutoFill Credential Provider](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.authentication-services.autofill-credential-provider) on each app and extension with distinct bundle IDs, matching authorized profiles and extension network access. Verify entitlements on the distributed build and enable the provider in each target OS’s AutoFill settings with user consent. Confirm the intended signing channel supports each app and extension before rollout. Rapi draws the client's Apple port and Molly the private ingress before code. Rai owns F26 and its claim protocol, Sakura the custody decision, Centi product acceptance, Epinel main adoption and Tronie integration ruling and production.

**Acceptance.** With synthetic credentials on signed builds, test Rapi’s nonsecret UI path without a person on each registered surface in its target OS. Verify each surface offers the provider and supplies sufficient service evidence. Exercise missing and ambiguous identifiers, lookalike hosts, changed ports, wrong devices and accounts, stale decisions, concurrent claims, cancellation, restart, focus and same-origin field swaps, loss during transfer, human handoff and separate login verification. Assert zero reads on preflight refusal, at most one release and no secret on observable surfaces. Record what the OS fills on swaps. A wrong destination fails acceptance. A service match cannot certify same-field delivery. Keep unsupported surfaces unavailable and report gaps to Tronie. Use only status from the next authorized live handoff with Sakura and Rapi.

**Implementation (src/auth-mediation/direct-entry.mjs).** Child method `direct-entry` takes `{device, account, field, botId, via: 'mcp'}` and answers `{status}`. Sakura's registration is `policy.direct_entries["<device> <account> <field>"] = {origin, user, label, device_key}` (no secret); the one-use approval is one grant `direct-entry <device> <account> <field>` that the claim removes under the policy lock before custody is read; the credential is the item of that name, field `entry_secret`. The claim port is `openProviderSession(send)`: F26 hello signed by the key in `direct-entry-server.pem` (the extension pins it), X25519 plus the enrolled Ed25519 device signature over the transcript and origin evidence, then AES-256-GCM records with counters. Not yet wired (their lanes): Molly's WSS ingress to `openProviderSession`, the facade call and the seat `auth_direct_entry` tool, and the standalone OSS client. Enrollment verbs (admin): `entry.pubkey` (any administrator; prints the pinned F26 public key as `spki` and `raw` base64, `auth-admin entry-pubkey`), `entry.register {device, account, field, origin, user, label, device_key}` and `entry.remove {device, account, field}` (Sakura's registration: run `grant entry-register --device D --account A --field F --origin https://host --user NAME --label TEXT --device-key-file PEM --reason TEXT` or `grant entry-remove --device D --account A --field F --reason TEXT` with the registered entry program, which adds the decision record; once an entry program is set, only it may; origin must be an exact `https` origin, device_key an Ed25519 public key PEM; audit names the tuple, never the key or secret). Provider ingress child side (root calls from Molly's parent): `provider-open {handle}` stays pending for the life of the session and ends `{closed: true}` when F26 or the parent closes it; every F26 record leaves as effect `provider.frame {handle, bytes(base64)}` in order; `provider-data {handle, bytes}` delivers one inbound record (`{accepted}`: false for an unknown handle or a refused frame); `provider-close {handle}`. Handles are the parent's local integers and are never trusted from the network; a handle opened twice is refused. These calls and `direct-entry` hold no run slot; quiesce and disconnect close every session. A session that has not passed the device proof is evictable ([Provider session admission](#provider-session-admission)); a proven session closes after the reservation time plus 30 s at the latest. Without independent evidence (`observe`) a released credential answers `indeterminate`.

### Provider session admission

The ingress is unauthenticated on purpose and holds 8 sessions, refusing the ninth (Molly's `auth-mediation-provider-ingress.mjs`). F26 keeps a peer that has not passed the device proof from occupying that table: when a session opens while **6 or more** (proven and unproven together) are open, the **oldest unproven** one closes first, so ingress slots stay free for a newcomer. An unproven session also closes after 15 s (the proof is one automatic round trip). No port, frame or ingress change.

| Session state | Event → next state |
| --- | --- |
| (none) | open while fewer than 6 sessions are open, or none is unproven → unproven (hello sent) |
| (none) | open while 6 or more are open and one is unproven → the oldest unproven closes, the new one is unproven |
| unproven | valid device proof for a pending reservation, matching origin → bound (never evicted) |
| unproven | bad proof, insufficient or wrong origin (the reservation ends as above), socket loss, 15 s, evicted → closed |
| bound | claim, refusal, socket loss, reservation end, reservation time plus 30 s → closed (rules above) |
| any | quiesce, child exit → closed; a restarted child starts with none |

Eviction reads no custody, spends no approval and touches no reservation (an unproven session has none). Limit: a peer that opens 6 or more new connections within one client's proof round trip can still evict it, or meet a full ingress; unauthenticated peers cannot be told apart. Holding idle connections no longer does. With 7 or more sessions bound at once the eighth slot is shared by unproven peers, each for at most 15 s.

## Socket line protocol (container.sock and host.sock)

The protocol of today's client, kept so Sakura's client keeps working on the container socket. Sockets: `/srv/bellteam/shared/tools/auth-mediation/container.sock` (identity = peer cwd, read by the body's helper) and `.../host.sock` (0600, owner `kite` on the host). Both: **one request line, one reply line, then the server closes.**

- Framing: UTF-8 JSON object, terminated by `\n`. No byte for 10 s, invalid JSON, or an unknown `op` = reply `{"outcome":"error","error":"Bad request."}` and close; a request line over `HTTP_LINE_CEILING` = `The request is too large.`. Reply lines have no size limit below 1 MiB.
- `exec`: `{"op":"exec","command":[word,...],"cwd":"/abs/folder"}`. `command` is the words before the first `--` (1..64 words); ARGS are never sent. `cwd` is sent by every client. **Container socket:** `cwd` is ignored; the listener uses the peer's real cwd (a peer whose uid is not the seat uid, or whose cwd cannot be read, is `unknown-caller`). **Host socket:** the listener uses `cwd` as the unit folder: `resolve {command, cwd, unit: cwd, via:'host-socket'}`. Container: `resolve {command, cwd: <peer cwd>, via:'container-socket'}` (the child finds the Bot from the registered roots).
- `exec` reply: granted `{"outcome":"granted","env":{"VAR":"value",...},"cache":"hit"|"miss"}`; refused `{"outcome":"denied"|"stopped"|"unknown-caller"|"not-registered"|"error","error":"text"}`. The listener forwards the child's answer unchanged (never `exit_code`/`stdout`, which exist only on the MCP path). Client exit codes: run command's own code when granted; 2 for `error`; 1 for every other refusal; non-zero with "The authentication module is not running." when the socket is missing or the reply is not JSON.
- `admin` (container socket only; on the host socket it is `{"outcome":"error"}`): `{"op":"admin","verb":V,"args":{...}}` -> `admin {verb: V, args, cwd: <peer cwd>}`. Verbs and args: `grant` `{bot|unit, command, cwd?, expires?, decision?}`, `revoke` `{bot|unit, command, cwd?, decision?}` (`decision {id, role?, record?, need?, reason}`: required once an entry is registered, kept in the audit), `entry.set` `{path, sha256}`, `stop`/`resume` `{command}`, `flush` `{command?}`, `show` -> reply `{"outcome":"ok","policy":{...}}`, `import` `{policy: <old v1 policy.json>, host:'container'|'host'}` -> `{"outcome":"ok","count":N}`, `audit` `{last?, since?, match?, older_than?}` -> `{"outcome":"ok","lines":[audit lines],"searched_back_to"?,"error"?}` (the audit files are readable only by the body; `last` 1..500 caps each call by itself, lines are oldest to newest within a call, [Bounded audit read](#bounded-audit-read)), `token.set` `{value}`, `token.clear`. Reply `{"outcome":"ok"|"denied"|"error","error"?}`. The token value travels only in this one request line, from the operator's stdin, and is never echoed or logged.
- Key-use answers (sign, wrap, unwrap, ssh-identity, ssh-sign), refusals included, carry `request_id`: the id of that request's audit line, no secret in it. The ssh agent client prints it in its failure log line (`id <uuid>`), so one failed list/sign matches one `auth-admin audit --match <uuid>` line. A list that leaves a refused key out still answers with the zero-identity reply (success, not SSH_AGENT_FAILURE); the client logs that refusal on its own line (every agent log line starts with a UTC time to the second, `YYYY-MM-DDTHH:MM:SSZ`), `auth agent: list refused <name> [<outcome>: <text>; id <uuid>]: listed without it`. The client `scripts/auth-mediation/auth` (ssh agent, `auth ssh`, `auth ssh-stdio`) belongs to this module's ssh agent contract and is in its source list.
- The old `{"op":"flush"}` is replaced by admin `flush`.
- Clients (in the repository, installed by the operator at switch-over, not part of the module artifact): `scripts/auth-mediation/auth` (`auth exec COMMAND...` as before, `auth sign NAME [--data-file FILE|-]` (the module signs the bytes from stdin and prints the signature as base64), `auth ssh NAME[,NAME...] -- COMMAND...` (a per-run ssh agent served by the module; the command runs with `SSH_AUTH_SOCK`), and `auth http NAME METHOD PATH [-H 'Name: value'] [--data TEXT | --data-file FILE|-]` for a credentialed request: the response body goes to stdout, exit 22 for status >= 400; default socket the container one; main-server sets `AUTH_SOCK` in `~/.local/bin/auth` to the host socket path) and `scripts/auth-mediation/auth-admin`. Tests: `test/auth-mediation-clients.test.mjs`. Sakura's existing `auth` also works unchanged on the container socket (it sends no `cwd`, which that socket ignores); the host client must send `cwd`, so the main-server file is replaced at S2.

## Socket relay (Molly's finding, 2026-11-26)

The body runs as uid 1001 and cannot read a seat's `/proc/PID/cwd`, and the sockets it creates would be owned by 1001, not by the host user `kite` (uid 1000, the same uid as every seat). So a small stdlib Python relay (`relay.py`, no policy, no secret) runs as uid 1000 through the existing seat-exec path, creates `container.sock` (0666) and `host.sock` (0600) in `shared/tools/auth-mediation/` (0711), and forwards each framed request to the body over one unix socket the body owns (`/srv/bellteam/state/auth-mediation-relay.sock`) as one line `{"via":"container-socket"|"host-socket","peer":{"uid","cwd","program"?}|null,"request":<client line>}` (`program {path, sha256, sealed}` or null, added by the relay for `admin` requests only); the body replies with one line, the child's answer unchanged. The relay itself answers `Bad request.`, `unknown-caller` (peer uid is not the seat uid, or cwd unreadable) and "not running". The body endpoint maps `exec` and `admin` as in the socket protocol above (`peer.cwd` for the container socket; the client's `cwd` as the unit for the host socket; `admin` refused on the host socket). Tests: `test/auth-mediation-relay.test.mjs`.

Honest limit: every seat is uid 1000 too, so the 0600 on `host.sock` and the 0666 body socket keep out other users but **not other seats**: a seat can connect and claim a unit folder or a peer cwd. That is the same class as today's "cd into another Bot root and run auth" and as the known bypass (a seat can already read the old token file). It does not make things weaker than the Owner-held bypass, but it is not a gate against seats. It closes only with the separate decision (a dedicated uid for the module, no seat sudo).

## Per-installation owner (F2, target contract)

The image carries no administrator ID. Whoever controls the host's Docker (the person who ran `install.sh`) names the administrators of that installation in one root-owned file. The container mounts its folder **read-only**, so no seat can write it.

```mermaid
graph LR
  Owner["Owner on the host"] -->|"install.sh auth-owner --admin bot-ID --vault NAME (Molly)"| File["/run/bellteam-maintenance/auth-mediation-owner.json"]
  File -->|"read-only mount, read at every policy read"| Policy["policy.mjs (Rai)"]
  State["policy.json (persisted admins, vault, grants)"] <-->|"admin verbs"| Policy
  Policy --> Core["core.mjs: admin, authorize, item read"]
  Admin["named admin Bot: auth-admin token-set, grant"] -->|"container.sock"| Core
  Core -->|"op item get, service account token"| OP["Owner's 1Password vault"]
  Body["Body Call Bridge client"] -->|"bellteam-body caller socket: http call-bridge-mcp-bellteam"| Core
```

**File contract.** Exactly `{"admins": ["bot-xxxxxxxx"], "vault": "name"}`: 1 to 8 distinct Bot IDs (`^[a-z0-9][a-z0-9-]{0,63}$`), vault name 1 to 128 characters (not blank, no control characters, not starting with `-`). A regular file with one link, owned by root, not group/other writable, 2 to 4096 bytes, opened without following a symlink. `auth-owner` writes it `0:1001` mode `0640` by temp file and rename, so the module (uid 1001) can read it; it has a `--clear` mode, and it must not take the exclusive maintenance lock, so it works while BellTeam runs.

| Rule | Detail |
| --- | --- |
| Effective admins | persisted `policy.admins` plus the file's `admins`. In lab mode only the lab member. |
| Effective vault | the file's `vault`, else persisted `policy.vault` |
| Never persisted | `write()` stores the persisted admins and vault only (an `import` may fill an empty persisted vault), so removing an ID from the file revokes it at the next request. An item already cached keeps serving until `cache_seconds` or `flush`, also after a vault change |
| Lab | The owner file is not read |
| In-house production | No file. Its `policy.json` already holds its administrators and vault (every admin write has stored the merged list), so nothing changes. A restore from empty state uses the same file. |
| 1Password CLI | The shared wrapper `/srv/bellteam/shared/tools/onepassword/bin/op` when it exists, else the image's `/usr/local/bin/op` |
| Requirement for a public install | A 1Password account and a service account that can read the named vault. There is no other item source. |

| State | Event | Next state |
| --- | --- | --- |
| NoOwner (no file, no persisted admin) | admin verb | NoOwner, `denied` (audited) |
| NoOwner or Owned | Owner writes a valid file | Owned (next request, no restart) |
| Owned | Owner removes an ID or the file | that ID is `denied` from the next request; NoOwner if none remain |
| any | file present but malformed, not root-owned, writable or unreadable | file ignored; one `AUTH_OWNER_FILE_INVALID` line on the child's stderr (`logs/module-stderr/auth-mediation.log`, no file content) per broken state, re-armed by an absent or valid file; persisted admins keep working; a valid file takes effect at the next request |
| any | child or Body restart | same state, derived from the two files |

**Public setup, in order.**

1. The Owner creates the vault and a read-only service account in 1Password.
2. Runs `auth-owner` on the host with the ID of one Bot.
3. Gives that Bot the service account token through a secret input; the Bot passes it to `auth-admin token-set` on stdin (`use_secret`).
4. For calls, stores the item `http call-bridge-mcp-bellteam` with these fields:

   | Field | Value |
   | --- | --- |
   | `http_base` | the Bridge URL, for the bundled Compose pair `http://call-bridge:18910/mcp` |
   | `http_auth` / `http_secret` | `bearer` / the Bridge token |
   | `http_methods` | `POST,DELETE` |
   | `http_allow_headers` | `x-call-bridge-caller-id,mcp-protocol-version,mcp-session-id,mcp-method,mcp-name,last-event-id` |
   | `http_allow_plain` | `1` when `http_base` is `http://` |

5. The admin Bot grants it to the Body's caller socket:

   `grant grant --unit /srv/bellteam/shared/tools/auth-mediation/callers/bellteam-body/bellteam-body.sock --role "BellTeam body" --record "Call Bridge setup" --need standing --reason "calls" "http call-bridge-mcp-bellteam"`
6. Enters only the Bridge URL in BellTeam settings. The distribution and onboarding documents that say to put the token in settings are replaced by these steps.

**Plain http to a host name** (`http_allow_plain=1`, `http_auth=bearer` only): the name is resolved for each request, every address must be loopback or private (`127/8`, `10/8`, `172.16/12`, `192.168/16`, `::1`, `fc00::/7`), and the connection goes to the verified address. A proxy is refused.

**Needed from Molly** (parent side, packaging): remove `MODULE_FIXED_ENV_*` from `scripts/auth-mediation-start.c` and `scripts/module-start.c`; the `install.sh auth-owner` subcommand (above); ship `auth` and `auth-admin` in `scripts/package-server.mjs` and put `auth`, `auth-admin`, `grant` on the image's PATH; serve `bellteam-body` in the public compose as a Body-hosted caller socket (folder under `/srv/bellteam-auth-callers` owned by uid 1001, `BELLTEAM_AUTH_BODY_SOCKET` pointing at it), which keeps the unit name above.

## Isolated lab issuer (one registered member, one key)

For an isolated lab only. Production stays as above (`op item get`).

| Connection | Data and authority |
| --- | --- |
| Trusted lab launcher (Molly) → child | Mounts `/run/bellteam-maintenance/auth-mediation-lab.json` (root-owned, no group/other write, ≤1 KiB, exactly `{botId, item}`: an ordinarily registered lab member and one `sshkey <name>` item). No file = ordinary image. Only absence (`ENOENT`) is ordinary. A file of any other shape, or one that cannot be read (`EACCES`, any open error), stops the child and never restores other admins or `op`. Launcher condition: file `root:<server gid>` mode 0640 (or 0644) inside the 0750 `root:<server gid>` private folder the start binary already requires, so the child can always traverse it. |
| Child policy | `admins = [botId]` in lab mode: persisted and owner-file admins have no power there. The member is identified by the ordinary peer-cwd match against `members.roots` (the registry ID policy is unchanged). |
| Child item source | `op` is not used. `item get <item>` is answered from the existing custody slot (`secret.get`, set by `auth-admin token-set` on stdin, erased by `token-clear`): field `ssh_key`. Any other item name is refused (`AUTH_LAB_ITEM_REFUSED`). |
| Issue / revoke | Existing admin `grant` / `revoke` (or the registered entry) and `audit`; read back with `auth-admin show`, `audit`, and `ssh-add -l` through the lab agent. Revoke makes the next request `denied` before any secret read; `token-clear` removes the key. |

No new effect, wire method or file in the module closure: `policy.mjs` (`readLabEnrollment`, `createPolicyStore` lab admins), `service.mjs` (lab item source), `auth-mediation-entry.mjs` (reads the file once at start). Tests: `test/auth-mediation-lab-issuer.test.mjs`.

## OpenD unlock (moomoo, fixed run)

| Connection | Data and authority |
| --- | --- |
| Worker container (`live`, `japan`, `manual`) → restricted caller socket → relay → child | One socket per worker, `callers/moomoo-live|moomoo-japan|moomoo-manual/<name>.sock` (restricted 0660; the host prepares each folder for that worker's service group; nothing else mounts it). The caller identity is the socket path; the worker sends no input (`auth run moomoo-opend-unlock </dev/null`). |
| Child → fixed helper | Item `run moomoo-opend-unlock` (Sakura issues it by the existing entry): `run_argv` = `["/usr/local/bin/node","/app/scripts/auth-mediation/opend-unlock.mjs"]`, `run_stdin` = `0`, `run_stdin_prefix` = the trade password, `run_file_OPEND_RSA_KEY` = OpenD's RSA key, `run_max_seconds` = `30`, optional `run_env_OPEND_ADDR` = `host:port` (default `opend:11111`). Grants: the three caller units only. |
| Helper → OpenD | TCP to the one destination on the dedicated internal network: InitConnect (1001) and Trd_UnlockTrade (2005), JSON form, firm FUTUJP, MD5 of the password. Stdout is one line: `{"status":"unlocked"}` or `{"status":"failed","stage":"input|connect|init|unlock|closed|frame","code":N}`; OpenD's text, the password and its MD5 never leave; stderr is empty. |

The helper is a body file (`/app/scripts/auth-mediation/opend-unlock.mjs`, with the relay's caller names: a body train). Transport contract (Sakura/Quincy, 2026-12-01; the approved t9 design): OpenD's own protocol encryption as the SDK does it. InitConnect is RSA-1024 PKCS#1 v1.5 with the key shared with OpenD (`rsa_private_key`), asking `packetEncAlgo` AES-CBC; every later request is AES-CBC with the key and iv OpenD answers (PKCS#7); the header SHA-1 is over the plain body. The RSA private key is item field `run_file_OPEND_RSA_KEY` (a 0600 file on tmpfs, path in `OPEND_RSA_KEY`); without a usable 1024-bit key the helper connects to nothing and answers `stage input`, so the password is never sent unencrypted. The unencrypted form needs `run_env_OPEND_PLAIN=1` and exists only for a mock peer. Network: the dedicated `internal: true` bridge `opend_internal` (10.254.250.0/28, no published ports), destination `opend:11111`, `opend` listening on `0.0.0.0` there; the module's container must be attached to it (Molly). Tests: `test/auth-mediation-opend-unlock.test.mjs` (mock OpenD in the same JSON form).

## Body-hosted caller sockets

Production readback (Sakura, Tronie, Molly, 2026-12-01): an ordinary seat, the authorized workers and the relay are all uid:gid 1000:1000, the shared callers parent is 1000:1000 0755 (the seat sees it rw), and the Body and this module's child are 1001:1001. No file under a 1000-owned path can be kept from a seat, so callers are served by the body from a separate protected root. The body holds no caller list (SEC-323): the folders under that root are the callers.

| Piece | Contract |
| --- | --- |
| Logical identity | The legacy unit path `/srv/bellteam/shared/tools/auth-mediation/callers/<name>/<name>.sock` stays the fixed identity of each name: grants and audit are unchanged. The listener stamps it on every frame; the client's line never names it. |
| Physical socket | `/srv/bellteam-auth-callers/<name>/<name>.sock` (a new persistent bind, host `root:1001` 0750; per caller a child directory owned by 1001, its own service gid, 2750; socket 0660 by the body). A worker has that gid as a supplementary group and only its own child read-only; a seat has no such gid and cannot traverse or change the root. |
| Caller names | Every entry of the protected root that matches `^[a-z0-9][a-z0-9-]{0,63}$`. Anything else there is never served or reserved and is reported as `invalid-name` (`status().failed`, stderr). A new caller is a folder the host root prepares plus a grant; no release. |
| Activation | A caller is activated when ANYTHING exists under its name in the protected root (a directory of the body uid, but also a file, a symlink, a directory of another owner). Decided once at body start, before any listener, and kept for the process: only absence means "not activated". The root itself is checked with `lstat` first: only ENOENT means absent. A malformed child is reserved, not served, and reported (`status().failed`, one JSON line on stderr per failure). |
| Root failure (fail closed) | A protected root that exists but is not a directory (a symlink, dangling included, a file, a socket), or cannot be read or listed, hides which callers are protected. Every unit under the logical caller root is then refused on the open relay endpoint (`caller-socket` and `host-socket`), and `status().failed["."]` plus one stderr line say why. Ordinary host units, `container.sock` and `auth_exec` keep working for diagnosis. Exit: repair the root, restart the body. |
| Legacy exclusion | The open relay endpoint (`auth-mediation-relay.sock`) refuses (`unknown-caller`) every frame naming an activated caller's logical unit: while the listener is pending, after a failed bind, during restart and after stop. This covers every legacy ingress that can resolve a unit: the caller-socket line's unit and the host-socket line's cwd (its unit) for every op; the container socket identifies by the peer's cwd and never resolves a unit. The relay's own legacy socket for that name may still exist; whatever arrives over it is refused. Not activated: the legacy route is unchanged. |
| Run streams (armed first) | `run` / `http-stream` get a one-shot stream socket `state/auth-mediation-streams/runs/<uuid>.sock` (the IPC contract takes a stream only as `<folder>/runs/<uuid>.sock`; both folders 0700, socket 0600; the body and the module child are both 1001) and a byte pump. The accept handler is armed before the facade call, because the real child connects to the stream before it can answer granted (the test does the same and fails against the late-armed version). The frame is checked with the real `validateAuthMediationRequest` in the test. |
| Restart and failure | A stale socket in the protected child directory (owned by the body) is replaced at start. Each caller starts on its own: a squatting entry or a failed bind leaves that caller reserved and unserved (`status().failed`) and never stops the others. |

Host cutover per caller (deployment owns the gids): bind the protected root, create the child directories, give each worker its gid and its own child read-only, restart the Body. `bellteam-push` (the operator push relay: APNs and FCM signing) is one of them; its consumer reads the socket path from `BELLTEAM_AUTH_CALLER_SOCKET`, so the cutover sets that to `/srv/bellteam-auth-callers/bellteam-push/bellteam-push.sock` for the relay container and needs no code change there. Until its child directory exists the legacy `callers/bellteam-push` socket keeps serving Apple notifications unchanged; from activation the legacy unit is refused at every ingress. Readback with no grant and no payload: each real worker connects; an ordinary seat gets EACCES, cannot chmod or replace anything; both hold after a Body restart and a relay restart. Rollback: remove the protected child directory and restart (the caller returns to the legacy route). Limit: a process given the gid is a worker; granting it is the host's decision. Tests: `test/auth-mediation-caller-sockets.test.mjs`.

```mermaid
flowchart LR
  Host["Host root: per-caller folder, uid 1001, service gid, 2750"] --> Root["protected root"]
  Root -->|"lstat, then list, once at body start"| Body["body caller sockets (0660)"]
  Consumer["product container or unit"] -->|"request line: Caller request-line admission"| Body
  Body --> Facade["auth-mediation facade: grants by logical unit"]
  Old["consumer not moved yet"] --> Relay["relay.py legacy CALLERS (shrink only)"]
  Relay -->|"unit activated or root failed: unknown-caller"| Refused["refused"]
  Relay -->|"otherwise"| Facade
```

| State | Event | Next state |
|---|---|---|
| Any | body start, protected root absent (`lstat` ENOENT) | Legacy (nothing activated) |
| Any | body start, root unreadable, not a directory or a symlink | Fail-closed (all caller units refused) |
| Fail-closed | root repaired, body restart | derived from the folders (self-exit) |
| Legacy | folder created under a caller name, body restart | Protected (legacy unit refused) |
| Any | entry with an invalid name, body start | reported in `failed`, ignored |
| Protected | consumer still on the legacy path | Protected, consumer refused: move its mount, or remove the folder |
| Protected | body restart | Protected (socket inode replaced) |
| Protected | folder malformed or bind fails | Reserved, unserved, reported: repair, body restart |
| Protected | folder removed, body restart | Legacy if the name is still in `CALLERS`, else no socket |
| Legacy | name removed from `CALLERS`, relay start | Retired (stale `.sock` unlinked) |

## Stream admission (open streams are not counted; time is bounded)

Fault (2026-12-30, Liter): a listener cap of 8 (`MAX_STREAMS`) was shared by `run` and `http-stream`. Permanent `auth run` clients kept about half of it for ever, so short polls through `auth serve` got "busy" (502); `auth serve` refused past 16 requests (503) and listened with a backlog of 5. All three are removed. What needs protection is the Body's 64 places for root calls (an `http-stream` holds one only until its headers arrive) and the runs (the child's own rule: one live run per item, at most 4 counted).

```mermaid
flowchart LR
  C["client (MCP)"] --> S["auth serve: loopback, listen backlog 128"]
  S --> A["listener: relay.py or body caller socket (no stream count)"]
  R["auth run"] --> A
  A -->|"run"| B["body, module child (run limits)"]
  A -->|"http-stream"| B
  B --> Q["Body: 64 root calls per module, more wait in order"]
  Q -->|"header wait 40 s; 70 s for caller sockets"| U["upstream; once headers are answered the place is free and the body is piped"]
```

| Stream | Event | Next |
| --- | --- | --- |
| new `run` | item free, counted runs below 4 | Open (child's rule; else refused) |
| new `http-stream` | any | Waiting for headers (waits in the Body when 64 root calls are in flight; not refused) |
| Waiting for headers | headers arrive | Open, root place freed |
| Waiting for headers | header wait ends (below the listener's own answer wait, 45 s / 75 s, so the caller loses nothing) | Closed, place freed |
| Open | upstream end, caller hang-up (the listener passes it on as end; `auth serve` notices it at the next heartbeat), `http_stream_max_seconds` (also while a reader has stopped reading), listener gone, child exit | Closed, upstream aborted |
| listener or forwarder restart | - | every stream drops; the client asks again (nothing persisted) |

- A cost per open stream remains: two relay threads and about three file descriptors (Eternity: the host limit is 524288 files).

## Caller sockets (key use for container products)

A container product of the Owner (MMOBank's server) cannot use host.sock: that socket names the caller by a folder the client claims, so any container that could open it could claim another unit's keys. Instead the relay creates one socket per container caller, `callers/<name>/<name>.sock` under the shared auth-mediation folder (host: `/home/kite/BellTeam/runtime/data/shared/tools/auth-mediation/callers/<name>/<name>.sock`, mode 0666 so a container uid can open it, the folder 0755 so the socket survives a relay restart when only the folder is mounted). The relay names the caller by the socket (unit id = the socket's path in the BellTeam container) and forwards `{via:'caller-socket', unit, request}`; the body endpoint accepts only the key-use operations (`wrap`, `unwrap`, `sign`, `sign-digest`, `ssh-*`), `http` and `mail-send` on it, never exec or admin. The relay serves only the legacy callers in `relay.py` (`CALLERS = ("mmobank", "auctionbot", "reminderbot-public", "yuihome", "forklore-web", "forklore-mcp", "ip-mcp", "call-bridge", "x-article-mcp", "bingo", "bellteam-push", "bughub", "approval-box", "books", "bellteam-body", "moomoo-live", "moomoo-japan", "moomoo-manual", "repopeek-mcp", "repopatch-mcp", "bellteam-mcp", "odelic-bridge")`), a list that only shrinks; at start it unlinks the socket a removed name left behind. New callers are protected folders (see "Body-hosted caller sockets"); the relay reads a line in linear time (parts joined once at the newline) with one in-memory ceiling, `HTTP_LINE_CEILING` (deadlines and the per-caller byte budget: see "Caller request-line admission"), and does not count open streams ("Stream admission"); `bellteam-push` and `bellteam-body` (the BellTeam body itself, uid/gid 1001, forwarding seat MCP traffic to the call bridge with the bridge bearer through `http-stream`) are restricted: its socket is 0660 and the relay never re-chmods its folder, so the host prepares the folder once (group = the service group, setgid, 0750) and the socket inherits that group; unprepared, only the relay's uid can open it). When the list is empty the relay's caller sockets are deleted. Line protocol for key use: `{"op":"wrap"|"unwrap","name":"<key name>","data":"<base64, wrap 1..1024 bytes>","aad":"<optional, 256 chars>"}` -> `{"outcome":"granted","data":"<base64>"}` or `{"outcome":"denied"|"unknown-caller"|"not-registered"|"error","error":"..."}`.

## Caller request-line admission (SEC-342)

Bounds what one caller name can make a listener hold in memory. Applies to every **caller socket** request line: the Body-hosted ones (`src/auth-mediation-caller-sockets.mjs`) and the legacy ones of `relay.py` (still deployed: the image ships it and the Body starts it on every install with auth-mediation). `container.sock` and `host.sock` are seats' doors and keep their current rules (seats are not counted as attackers here).

Constants are owned by `src/auth-mediation-protocol.mjs`; `relay.py` repeats them and a test keeps them equal.

| Name | Value | Meaning |
|---|---|---|
| `HTTP_LINE_CEILING` | unchanged | largest single request line (the 100 MiB message ceiling as base64) |
| `CALLER_LINE_BUDGET` | 2 x `HTTP_LINE_CEILING` + 64 x `CALLER_LINE_COST` | request bytes one caller name may have held at one moment: two maximal requests fit with room for small calls |
| `CALLER_LINE_COST` | 64 KiB | the least a connection is charged while it holds a line (so about 5,900 charged connections per name) |
| `CALLER_MAX_DRAINING` | 16 | refused connections per name whose remaining input is still read |
| `CALLER_LINE_IDLE` | 10 s | no byte for this long ends the read |
| `CALLER_LINE_BASE`, `CALLER_LINE_MIN_RATE` | 30 s, 256 KiB/s | total deadline: a line with `n` bytes received must be complete within `BASE + n / MIN_RATE` (about 12.5 min for a maximal line) |

Rules:

- The budget is per caller name and per listener process. Charge = `max(bytes received, CALLER_LINE_COST)`, taken at accept and grown with each chunk. Small chunks are joined (every 64 in the Body, one growing buffer in `relay.py`), so a trickled line does not hold one object per few bytes.
- A connection whose charge would take its name over the budget is the **excess** one: it alone gets `{"outcome":"error","error":"The module is busy; try again."}`. Held connections, the budgets of other names and `container.sock` / `host.sock` are not affected. Current clients do not retry a busy answer (`auth serve` answers 502, `authHttpStream` reports `CALL_BRIDGE_UNREACHABLE`); only a name above two maximal requests meets it.
- The charge is held while the request is held: until the call behind it settles. In the Body a timeout answer to the caller, or a caller that leaves, does not release it; the facade call settling does (run / http-stream: at `granted`, after which the request is dropped and the stream is bounded as in "Stream admission"). Every exit releases it once.
- A refused connection (busy or too large) is drained for at most `CALLER_LINE_IDLE` in total (dropped bytes are never stored), then closed. At most `CALLER_MAX_DRAINING` per name are drained; past that, or when the line was already complete, the answer is sent and the connection closed at once (a client still writing a large line then sees a broken pipe).
- A deadline or idle end answers as today (`Bad request.`). Only the line read has the deadline; the answer wait is unchanged.

```mermaid
flowchart LR
  C["process behind one caller socket"] -->|"request line"| R["line reader: idle + total deadline, ceiling"]
  R <-->|"reserve / release"| B["budget ledger: caller name -> held bytes"]
  R -->|"complete line, admitted"| F["relay path or Body facade -> child"]
  R -->|"over budget: busy, over ceiling: too large, late: bad request"| C
  F -->|"one reply line, then release"| C
```

| State (one connection) | Event | Next state |
|---|---|---|
| Accepted | name has room for `CALLER_LINE_COST` | Reading (charged) |
| Accepted | no room | Draining (busy sent), or Closed past `CALLER_MAX_DRAINING` |
| Reading | chunk, name has room | Reading (charge grows, deadline moves with the size) |
| Reading | chunk, no room | Draining (busy sent, charge released), or Closed past the bound or on a complete line |
| Reading | line over `HTTP_LINE_CEILING` | Draining (`The request is too large.`, released) |
| Reading | idle or total deadline | Closed (`Bad request.`, released) |
| Reading | caller closes or socket error | Closed (released) |
| Reading | newline | Waiting for the answer (charge kept) |
| Waiting | the call settles (answer or failure) | Closed (released) |
| Waiting | Body: answer wait timed out | Closed to the caller (`Timed out.`), charge kept until the call settles |
| Waiting | `granted` for run / http-stream | Streaming (released) |
| Waiting | caller closes | Waiting (the request is still held); released when the call settles |
| Draining | newline, end of input, or `CALLER_LINE_IDLE` after entry | Closed |
| any | listener or process restart | ledger empty (memory only, nothing persisted) |

Self-exit: every charged state ends by the call settling (each has its own deadline), a line deadline or a close, and releases; a refused caller can send again once the held requests end. Protection named: an OOM kill of the Body drops every seat's work in flight (data loss).

Limits, stated: the ledger counts request bytes, not the parsed copies made while one is processed (a small constant multiple); behind the ledger all callers share the module IPC credit for queued frames (`module-ipc.mjs`, about 420 MB), so while one name holds two maximal lines another name's large line can be refused as "The authentication module is not running." (follow-up task for the IPC owner); `relay.py` cannot see when the Body's call settles, so it releases on the Body's answer or its own wait (45 s except `http`), and a request still queued behind that is bounded by the same IPC credit; drained and charged connections are bounded per name, not across all names; a name served by both listeners (protected folder and still in `CALLERS`) has one budget in each; unread **reply** bytes are outside this contract (they need a granted item).

## Function map

```mermaid
flowchart LR
  subgraph Callers
    AI["Bot AI: MCP tool auth_exec"]
    Script["Bot script: auth exec (container)"]
    Host["main-server unit: auth exec (kite)"]
    Admin["Rai: auth-admin (stop, resume, show, flush, audit, token, entry-set)"]
    Entry["Sakura: grant entry program (body-owned, scripts/auth-mediation/grant)"]
    Product["Owner's container product (MMOBank server), own caller socket"]
  end
  subgraph Body["body (stable, Molly)"]
    MCP["seat MCP + resolveSeatBotId"]
    SeatSock["container socket"]
    HostSock["host.sock (bind-mounted shared)"]
    Facade["auth-mediation facade + effects"]
    Runner["runtime.seat-process"]
  end
  subgraph Child["auth-mediation child (module-only exchange, Rai)"]
    Ident["identify: Bot ID or unit"]
    Auth["authorize: grants, expires, stopped"]
    Items["resolve item: cache (1 h) or op item get"]
    Env["build env: VAR, credential"]
    Deliver["deliver: env return or run + redact"]
    Audit["audit/ day files by retention class (F28)"]
    Policy["policy.json (grants, admins, entry)"]
    Gate["gate: grant / revoke / import only from the registered entry program"]
    KeyUse["key use: wrap / unwrap inside the module; the key is never returned"]
    Http["http: the module makes the request with the credential added; only the response leaves"]
    Mail["mail: the module logs in to the mail server and sends; only the result leaves"]
    RunClient["run client: survive items go to the run host over its control socket; stop / revoke / flush and reconcile reach it at once"]
  end
  subgraph RunHostBox["run host (own container, uid 1001, outside Body swaps)"]
    RunHost["spawn, process group, tmpfs secrets, heartbeat, reattach, cleanup, spool of end records"]
  end
  Usage["usage secrets: op read token"]
  Members["members.registry: Bot roots"]
  OP["1Password 開発工場・認証仲介 (op CLI, read-only account)"]
  AI --> MCP --> Facade
  Script --> SeatSock --> Facade
  Host --> HostSock --> Facade
  Admin --> Facade
  Entry -->|"grant / revoke + decision record, peer program checked"| Facade
  Product -->|"wrap / unwrap; the socket is its identity"| Admit["line admission: per-caller budget and deadline"]
  Admit --> Facade
  Facade <-->|IPC| Ident --> Auth --> Items --> Env --> Deliver
  Auth --> Policy
  Facade <-->|IPC| Gate --> Policy
  Gate --> Audit
  Facade <-->|IPC| KeyUse --> Auth
  KeyUse --> Items
  KeyUse --> Audit
  Facade <-->|IPC| Http --> Auth
  Http --> Items
  Http --> Audit
  Facade <-->|IPC| Mail --> Auth
  Mail --> Items
  Mail --> Audit
  Mail -->|"SMTPS / STARTTLS, password added, the item's own host"| MailServer["the mail server"]
  Http -->|"HTTPS, credential added, one allow-listed origin"| Target["the API the key belongs to"]
  Facade <-->|IPC| RunClient --> Auth
  RunClient -->|"control socket: hello, run, stop, list, drain"| RunHost
  RunHost --> Cmd["cloudflared (detached process group)"]
  Items -->|cache miss only| OP
  Items -->|token inside callback| Usage
  Ident -->|roots| Members
  Deliver -->|"run (MCP path)"| Runner
  Auth --> Audit
  Deliver --> Audit
```

## Functions

| ID | Function | Input | Output and failure |
| --- | --- | --- | --- |
| F1 | Identify | Transport identity (seat Bot ID; peer-derived Bot ID; unit folder) | A caller key `bot:<id>` or `unit:<folder>`. Unknown caller = `unknown-caller`, no secret read. |
| F2 | Split command | Words before the first `--` (item name) and ARGS | Item name = words joined by one space. ARGS never reach F3. |
| F3 | Authorize | `policy.json` re-read on every request; `stopped`; grant `{command, cwd?, expires?}` | `denied` / `stopped` before any read. `cwd` restricts a grant to a folder (used to keep today's folder-bound container grants exactly as narrow as before). |
| F4 | Resolve item | Item name; vault; in-memory cache | Cache hit: no 1Password call. Miss: one `op item get` with the read token; kept for the key's own cache period: an item field `cache_seconds` (whole seconds, 0 = never kept, at most 86400; the lower-case label never leaves the module) decided per key by what it protects (Owner 2026-11-28), else the policy's `cache_seconds` (default 3600 = 1 h, Owner 2026-11-27: a value edited in the 1Password app reaches products within an hour; the account is on Business, 50,000 requests a day and 10,000 reads an hour per token, and the 93 grants cost about 2,200 reads a day at this setting). An entry's age is judged against the **current** `cache_seconds` at every lookup, so changing the setting also changes entries already cached. For a 24 h hold (an exhausted quota) set `cache_seconds` with a no-grant `import`; no restart. 1Password says there is no such item = `not-registered`; any other read failure = `error` with a class ([Item read outcomes](#item-read-outcomes)). Either way nothing starts. |
| F5 | Build env | Cached item | Fields labelled `VAR`; `credential` to the executable's variable (table: `gh` -> `GH_TOKEN`). Other fields never leave. |
| F6 | Deliver | Env; transport | Seat MCP: run through `runtime.seat-process`, bounded output (64 KiB each of stdout and stderr, default timeout 600 s, max 3600 s), redact. Sockets: send env. |
| F7 | Redact (MCP path only) | Returned stdout/stderr and the env values (length >= 6) | Exact matches replaced by `[redacted:VAR]`. Protects the AI conversation and transcripts from secret exposure. |
| F8 | Audit | Request id, caller, item, `via`, `cwd`, outcome, cache hit/miss | One line, never values. A failed write is a diagnostic, not a refusal (see Guards). |
| F9 | Admin | Admin identity; verb; for grant / revoke / import also the peer program and the decision record (F11) | Rewrites `policy.json` atomically, audits the change, flushes the item cache (stop, revoke, store flush). |
| F11 | Grant gate | `policy.entry {path, sha256}` (registered by `entry.set`); the peer program `{path, sha256, sealed}` the relay read (A9); `args.decision {id, role, record, need, reason}` | Once an entry is registered, `grant`, `revoke` and `import` run only when the peer program is sealed (its file and every folder above it are owned by root and not group/other-writable, so no seat can edit it), its path equals `entry.path` and its sha256 equals `entry.sha256`; `grant` and `revoke` must also carry `decision.id` and `decision.reason`. Otherwise `denied`, audited, policy untouched. The module judges nothing about the decision itself; it only requires the entry and keeps the record. Without a registered entry the gate is off (a new install). |
| F12 | Grant entry program | `grant grant|revoke --bot|--unit ... --role --record --need standing|one-off --reason COMMAND` (Sakura's seat-side checks: all four fields, standing = no `--until`, one-off = `--until`) | The one program the gate accepts. Lives at `/app/scripts/auth-mediation/grant` in the image (root-owned: a seat cannot edit it); talks to the container socket itself, because the module identifies the calling process; sends `decision {id, role, record, need, reason}` with the admin request. Prints the decision id. |
| F13 | Key use (wrap / unwrap) | `keyuse {action: wrap|unwrap, name, data (base64), aad?, via?, cwd?, unit?}` (also on the host and container sockets: the caller is the unit or the Bot the transport names); item `wrapkey <name>` with field `wrap_key` (32 random bytes, base64); grant command `wrapkey <name> wrap` or `wrapkey <name> unwrap` | Same authorize and audit as F3 / F8. The key is read through F4 (its own cache period, 0 = never kept), used for one AES-256-GCM operation with `aad` authenticated, and dropped; the answer holds only `data`: base64(nonce 12 B | ciphertext | tag 16 B) for wrap, the plain bytes for unwrap. No state: the caller stores the key name beside each blob, so rotation is "unwrap with the old name, wrap with the new one". A wrong blob, `aad` or key = `error` "Cannot unwrap." (no detail). Owner ruling 2026-11-28: the broker uses keys inside itself and hands out only results; handing a key to a command as an environment variable is the defect this closes, one use at a time (the exec path stays for uses not yet moved). |
| F14 | Http (a request with the credential added inside the module) | `http {name, method, path, headers?, body?, timeoutSec?, via, cwd?, unit?}`; item `http <name>` with lower-case fields `http_base` (https origin + optional path prefix), `http_auth` (`bearer` | `basic` | `header:<Name>` | `query:<name>` | `form` | `none` | `jwt-es256` | `oauth2-password`), `http_secret`, optional `http_methods` (default GET); grant command `http <name>` | Same identify, authorize and audit as F1 / F3 / F8 (container socket, host socket or a caller socket). Item options (all lower-case, all decided by Sakura in 1Password): `http_allow_plain` = `1` allows `http://` only when the base host is an IP literal in a private range (127.0.0.0/8, 10/8, 172.16/12, 192.168/16: the credential then travels in clear on that LAN, and the item is the explicit consent); `http_passthrough_paths` (comma list of path prefixes under the base) = on those paths the module adds NO credential and forwards the CALLER's own `Authorization` header instead (a short-lived token the caller derived, such as an upload JWT; the module's key is never added there); `http_auth` = `form` with `http_form_fields` (`client_id=...&client_secret=...`) appends those fields to the caller's `application/x-www-form-urlencoded` body (OAuth token exchange); `none` = no credential is added (`http_base` may be the secret URL itself); on ANY item whose `http_base` has a path (a webhook URL), the caller's path `/` (optionally with its own query, e.g. `/?wait=true`) means exactly that URL with that query (the caller never learns the path) and the item credential, if any, is added as usual, and the URL's long path segments are scrubbed from the answer; `oauth2-refresh` (Google style: Search Console; Plaud) = the item holds `http_oauth_client_id` and `http_oauth_client_secret` (both or neither: without them the form carries only `refresh_token`, as Plaud's refresh does), `http_secret` = the refresh token, optional `http_oauth_token_url` (https, default Google's) and `http_oauth_user_agent`; one refresh at a time per item (a provider that rotates the refresh token refuses a parallel second one), the access token is kept as long as `expires_in` says (up to a day) bounded by `cache_seconds`; the module posts the refresh grant, keeps the access token in memory (renewed once on 401, bounded by `cache_seconds`), adds it as the bearer, and keeps a refresh token the provider returns in `http-tokens.json` (the item's value wins when changed); a second item with `http_capture_for` = `http <refresh item>` (and `http_auth` form carrying the client id and secret) does a re-consent code exchange: the answer's `refresh_token` is kept for the named item and shown as `[stored]`, so it never reaches the caller; `aws-sigv4` = the module signs the request with AWS Signature V4 (S3, Cloudflare R2) after the body and headers are final: `http_secret` = secret access key, `http_aws_access_key`, optional `http_aws_region` (default `auto`) and `http_aws_service` (default `s3`); the signature covers the whole body hash; a passthrough path skips it; verified against the AWS published S3 test vector; `jwt-es256` = the module signs a short-lived JWT (`http_jwt_key` PEM, `http_jwt_kid`, optional `http_jwt_iss`, `http_jwt_aud`, `http_jwt_ttl` 60..3600 s default 600, `http_jwt_claims` JSON) and sends it as the bearer; `oauth2-password` = the module posts `http_token_fields` (form text with the username and password) to `http_token_path` on the base origin, keeps `access_token` in memory only (renewed after `expires_in` minus 2 minutes, default 50 minutes) and adds it as the bearer; on HTTP 401, or HTTP 200 whose JSON has `result.statusCode` 210, it fetches a new token and repeats the request once, and returns the second answer as it is (a failed token request is `The token request failed.`; every flush, stop, revoke or token change drops the kept tokens, and the item's `cache_seconds` bounds the token's age, 0 = never kept); rotation (Threads long-lived tokens): `http_rotate_path` (e.g. `/refresh_access_token`) with optional `http_rotate_query` (fixed part, e.g. `grant_type=th_refresh_token`), `http_rotate_param` (default `access_token`) and `http_rotate_days` (default 30): before a request, when due, the module GETs that path on the base origin with the current token, and keeps the answer's `access_token` as the newest in `http-tokens.json` next to policy.json (0600, written whole by rename, one change at a time); a changed `http_secret` in the item wins (the state remembers which item value it came from) and is refreshed from at once; the base URL passes the same https / private-plain check as a request BEFORE the token is sent anywhere; a broken state file counts as none (the item's value wins, a fresh file is written) and the file is rewritten only when something changed; a failed refresh keeps the working token and tries again in an hour; the file holds a live token at rest (backups of the state folder carry a secret) and stop / revoke / flush leave it on purpose; audit lines `rotated` / `rotation-failed` carry no token; proxy (a Korean-only site through NordVPN): `http_proxy_host`, `http_proxy_port` (default 89), `http_proxy_user`, `http_proxy_password`, optional `http_proxy_discover` (an https URL whose JSON answer lists servers, least loaded first: only a `krNNN.nordvpn.com` (or `krNNN.proxy.nordvpn.com`) `hostname` is taken and used as `krNNN.proxy.nordvpn.com`, else the fixed host stays): the module speaks TLS to the proxy first (NordVPN's port 89 is an HTTPS proxy, certificate verified for the proxy host), sends CONNECT with the proxy login over that TLS, then speaks TLS to the origin through the tunnel (the proxy sees no request), GET only, the proxy login is scrubbed from every answer; `http_paths_relative` = `1` (the caller's path is read relative to the base path: on a webhook base, `/messages/<id>` is the base + `/messages/<id>`; without it a path is a full path under the base, as Stripe's `/v1/...`; the prefix check and `http_method_paths` then run unchanged, a `..` that leaves the base is refused), `http_method_paths` (`GET:/messages/,POST:/`: a method listed there may only be used under its paths, relative to the base path; a prefix ending in `/` matches by prefix, otherwise the path itself or below; an unlisted method is limited only by `http_methods`; an entry that cannot be read (no colon, unknown method, a path not starting with `/`) refuses every request of the item, so a typo never leaves a method unlimited: for a Discord webhook base, GET only under `/messages/` so the webhook object with its token cannot be read), `http_extra_headers` (JSON object, set last, the caller cannot override them) and `http_allow_headers` (comma list of further caller header names, never authorization/host/content-length). A request path that hides a separator (an encoded slash `%2f`, backslash `%5c`, NUL `%00`, dot `%2e`, question mark `%3f` or hash `%23`, any case) is refused: the server could read it differently from the module's own prefix and passthrough decision. A passthrough entry `/` makes every path passthrough (the module's credential is then never added: the item's choice); `http_allow_plain` with `127.x` reaches the module container's own loopback, so only Sakura writes such an item. The URL is `http_base` + `path` and must stay on that origin and prefix (no `..`, no scheme or host in the path, no redirect followed: a 3xx is returned as it is). Caller headers are limited to a safe list (no free-form `x-` headers except request ids); the module adds the credential, so a caller can never read it or send it elsewhere (the one exception is the internal [repository read](#repository-read-f30), F30, which hands a GitHub token to the body and to no caller). Only the response leaves: status, a few headers, the body (no count, per-image or per-call cap: full-size tool images pass; the one limit is a single ceiling per in-memory read, `HTTP_BODY_CEILING` in `auth-mediation-protocol.mjs` = the Owner-ruled message ceiling `MESSAGE_MAX_BYTES` (a 100 MiB image as base64 plus 4 MiB of JSON), written as a number because the file ships in this module's payload and pinned to the owner's number by a test; it protects the child, the body and the relay from out-of-memory (INC-OOM 2026-11-10); a request body or an upstream response over it is refused for that request alone with `The body is too large.` / `The response is too large.`, never cut, and the process keeps serving; the same body as base64 text, plus 1 MiB of JSON, is the line ceiling `HTTP_LINE_CEILING` of the relay, the caller sockets and the child IPC (`payloadLimit` of module-ipc.mjs, both channels); a request line over it gets `The request is too large.`; a line read ends when no byte arrives for a while (on caller sockets also by the size-dependent total deadline and per-caller budget of "Caller request-line admission"); `x-ratelimit-*`, `ratelimit-*` and `retry-after` headers are shown; any copy of the credential, raw or in its base64 form, replaced in the body and in the shown headers). Deadlines (Sin c5r): no fixed total deadline, so a live answer (an upstream that sends headers and then works, such as RepoPeek cloning before its body) is never cut; `timeoutSec` (default 30 s, at most 60) bounds only the wait for the response headers, and a body that sends nothing for `HTTP_IDLE_MS` (300 s) ends the call with `The request timed out.` (it protects the child's side-by-side call slots from a dead upstream); every hop that waits for the answer (the child IPC root call, the caller sockets, relay.py, the body's relay) waits up to `HTTP_ANSWER_SECONDS` (3600 s, the default life of an http-stream) so none cuts first. Owner ruling 2026-11-28: the key stays in the module; this replaces `printenv` grants whose script only calls an HTTP API. Audit: caller, `http <name>`, method, path without its query, status, outcome; never headers or bodies. Money Forward / Books shape: `http_oauth_client_auth` = `basic` sends the client id and secret as an `Authorization: Basic` header (each form-url-encoded) and only `refresh_token`+`grant_type` in the form (default `form`); `http_oauth_refresh_extra` (form-encoded, e.g. `resource=<url>`, at most 1024 printable chars) adds fixed extra fields to the refresh form after the grant fields, and an item that names `refresh_token`, `grant_type`, `client_id` or `client_secret` there is refused; a code exchange through an item with `http_capture_for` keeps BOTH the refresh token and the access token (with its expiry) for the named refresh item and shows `[stored]` for both; the stored access token serves until it expires, then the stored refresh token renews it (and drops the stale one). `http_auth` = `basic` also scrubs the base64 form of its secret from answers. |
| F15 | Sign (a signature or MAC made inside the module) | `keyuse {action: 'sign', name, data (base64 bytes to sign, at most 3 KiB), via, cwd?, unit?}`; item `signkey <name>` with lower-case fields `sign_key` (PEM private key, or the secret text for HMAC) and `sign_alg` (`ES256` `ES384` `RS256` `EdDSA` `HS256` `HS384` `HS512`); grant command `signkey <name> sign` | Same identify, authorize and audit as F13. The algorithm comes from the item, never from the caller (no algorithm confusion). Answer: the signature as base64 (ES* in the raw r||s form that JWT uses; HS* the MAC). The caller builds what is signed (a JWT signing input, a webhook body) and assembles the result; what it gets is a signature, never the key. `sign-digest` is the same for an RSA key (`sign_alg` RS256) when the caller has already hashed what it signs (a SHA-256, SHA-384 or SHA-512 digest of 32, 48 or 64 bytes, RSASSA-PKCS1-v1_5; the hash follows the length): it lets a signing tool with a remote-signer provider (Android: jarsigner and apksigner) sign files of any size without sending them and without ever seeing the keystore. Replaces the private keys and signing secrets that products read from their environment (ASC .p8, APNs, Play and Apple client assertions, webhook and session secrets). Owner ruling 2026-11-28. Audit: caller, key name, action, outcome; never the data or the signature. |
| F16 | SSH agent (the key signs inside the module) | `keyuse {action: 'ssh-identity' | 'ssh-sign', name, data? (the agent's bytes to sign, base64), flags?, via, cwd?, unit?}`; item `sshkey <name>` with the lower-case field `ssh_key` (an unencrypted OpenSSH private key: ed25519, rsa or ecdsa); grant command `sshkey <name> sign` | Same identify, authorize and audit as F13 (the audit also records the action). `ssh-identity` answers the public key blob; `ssh-sign` answers the SSH signature blob (`ssh-ed25519`, `rsa-sha2-256` / `rsa-sha2-512` by flags, `ecdsa-sha2-nistp*`). The client `auth ssh NAME[,NAME...] -- COMMAND...` makes a per-run agent socket in an owner-only folder that only forwards the two agent requests (list, sign) to the module, sets `SSH_AUTH_SOCK`, runs the command and removes the socket; the key is never in the client, a file or an environment variable. Owner ruling 2026-11-28 (ssh keys: the module serves the agent). A list or sign that fails (not granted, module unreachable) prints one stderr line without data (`auth agent: list|sign NAME: reason`), so the holder log shows it; a connect that meets a full listen queue (EAGAIN, the relay's queue is 128) waits up to 5 s instead of failing the request (found 2026-11-28: a monitor run opened dozens of agent clients at once and one sign was refused with no audit line). Limit: while the command runs it can ask for signatures, as with any agent; after it ends nothing remains. **Remote clients without a module socket (fox):** `auth ssh-stdio NAME[,NAME...]` speaks the same two agent requests (list, sign) on stdin and stdout instead of a socket, so it can be the forced command of a restricted entry key on main-server (`command="cd <a folder for this key only> && auth ssh-stdio fox-lan,fox-macbook",restrict,no-pty ...`): a forwarder on the remote machine carries the agent protocol over that ssh connection and presents it to its ssh client as an agent (a named pipe on Windows). The caller is the folder the forced command starts in, so the grants `sshkey <name> sign` go to that folder; the entry key alone opens nothing else (no shell, no forwarding) and revoking the grants stops every signature. |
| F17 | Mail send (the module logs in to the SMTP server and sends) | `mail {action: 'send', name, to[] (1..10), subject, text (32 KiB at most), html?, from_name?, reply_to?, via, cwd?, unit?}`; item `mail <name>` with lower-case fields `mail_host`, `mail_port` (465 implicit TLS, 587 STARTTLS), `mail_tls` (`implicit` | `starttls`), `mail_user`, `mail_password`, optional `mail_from` (default `mail_user`), optional `mail_allowed_to` (comma list of exact addresses, any case: when set, every `to` must be on it or the send is refused before any connection as `MAIL_REJECTED`; set but empty refuses all; for a public contact form that must never mail anyone else); grant command `mail <name> send` | Same identify, authorize and audit as F1 / F3 / F8. The sender address is always the item's (the caller may add a display name and one reply-to); every header value is checked for line breaks and every address for shape. TLS is verified against the item's host (no switch to turn it off). Answer: `{outcome: granted, message_id}` or `{outcome: error, error}` with a class the caller can act on: `MAIL_NOT_SUBMITTED` (connection, timeout or a 4xx before the message was accepted: retry is safe; every failed answer also carries `detail`, the server's status such as `smtp 535` or a fixed word, never a value from the item or the request), `MAIL_REJECTED` (a 5xx, authentication or a bad item: do not retry), `MAIL_UNKNOWN` (the connection ended after the message was sent and before the server answered: never retry). Audit: caller, `mail <name>`, recipient count, message id, outcome class; never addresses, subject, body or password. Owner ruling 2026-11-28 (mail passwords stay in the module). Read, sort and login-check follow (docs/mail-op-design-20261128.md in Rai's project). |
| F18 | Mail read (the module logs in to the IMAP server and reads) | `mail {action: 'read' (also 'sort' and 'check', F19 / F20), name, mailbox? (a folder, `*` = every folder; default INBOX), search? {unseen, since, before (YYYY-MM-DD), from, subject (printable ASCII, 100)}, order? (newest | oldest), limit? (1..50, default 20), fetch? (none | headers | text | raw), uid?, folders?, via, cwd?, unit?}`; item `mail <name>` also holds `mail_imap_port` (default 993); grant command `mail <name> read` | Same identify, authorize and audit as F17. **Read-only by construction**: every folder is opened with EXAMINE and bodies are fetched with BODY.PEEK, so nothing can be changed, \Seen included; the search is built from fixed words and validated values, never a caller's IMAP string. Answer: `folders` (name, special-use role) or `messages` (folder, uid, uidvalidity, flags with keywords, internaldate, size, and by `fetch` the headers (From To Cc Subject Date Message-ID Authentication-Results), the text, or the raw message as base64; 256 KiB per part, one message by `uid` up to 1 MiB, 2 MiB in all, `truncated` says when a cut happened). TLS is verified against the item's host. Audit: caller, `mail <name> read`, folder and message counts; never subjects, addresses or bodies. Callers: Gretel's mailbox checks, Phantom's sorter (read part). Sorting (flags, archive) and the login check follow as their own grants. |
| F19 | Mail sort (add keywords, archive; Phantom's mailbox sorter) | `mail {action: 'sort', name, uid, uidvalidity, add? (keywords), archive? (boolean), via, cwd?, unit?}`; item `mail <name>` also holds `mail_sort_keywords` (the only keywords this key may add, comma separated; none = none allowed) and `mail_sort_mailbox` (default INBOX) and `mail_sort_move_to` (`archive` = default, or `trash`); grant `mail <name> sort` (separate from read) | One message per call, in the item's mailbox only (the caller does not name it). Keywords are added with `UID STORE +FLAGS` and only from the item's list; system flags (`\\Seen`, `\\Deleted` ...) can never be set or removed, and nothing is ever removed. `archive: true` is `UID MOVE` to the one folder whose special-use is what the item's `mail_sort_move_to` names (`\\Archive`, or `\\Trash` for an item made to discard mail such as proven scams) and nowhere else: the caller cannot choose the destination, an item without the field keeps moving only to `\\Archive`, and any other value is refused (MAIL_REJECTED, nothing changed). No copy, delete, expunge or append (how long the server keeps its trash is the mailbox owner's setting). Before it acts the module checks the server: the `uidvalidity` must equal the mailbox's (a changed validity means the uid is another message), the folder list has the destination folder, CAPABILITY has MOVE, PERMANENTFLAGS has `\\*` (custom keywords persist); if any check fails nothing is changed and the answer is MAIL_REJECTED. Answer `{outcome, flagged[], moved}`. The two writes are not atomic: if the move fails after the keywords were set, the keywords stay and the answer is MAIL_REJECTED; a retry is safe (adding a keyword twice changes nothing, and an already moved uid answers "no such message"). Audit: caller, `mail <name> sort`, counts; never subjects or addresses. |
| F20 | Mail login check (Gretel's public-port probe) | `mail {action: 'check', name, protocol: 'imap993' | 'smtp465' | 'smtp587-starttls', via, cwd?, unit?}`; grant `mail <name> check` | Logs in to the item's host on that public port (normal certificate and hostname verification) and stops after the login: nothing is sent, nothing is read. Answer `{outcome, tls_verified}`. A wrong password or a failed verification is MAIL_REJECTED, a connection that does not open MAIL_NOT_SUBMITTED. |
| F21 | Gmail (the module holds the OAuth refresh token and makes the Gmail API calls) | `gmail {action: 'list' | 'get' | 'message' | 'modify' | 'send', name, q?, max_results?, page_token?, id?, format?, add_labels?, remove_labels?, to?, subject?, text?, from_name?, reply_to?, in_reply_to?, thread_id?, via, cwd?, unit?}`; item `gmail <name>` with lower-case `gmail_client_id`, `gmail_client_secret`, `gmail_refresh_token`, `gmail_add_labels` (the only label ids this key may add, comma separated) and `gmail_remove_labels` (the only label ids it may remove; default `INBOX`); optional `gmail_read_labels` (reads bound to these label ids: `list` adds them as `labelIds`; `get` and `message` answer only mail whose labels include every one, otherwise `GMAIL_REJECTED` with no body; `message` is `messages.get` with `format` raw | full | metadata | minimal and is refused unless the item has read labels; with read labels `modify` first reads the thread (`format=minimal`) and sends only if every message already carries all of them, so a close never touches mail outside the bound label (a thread that changes between the read and the modify is not covered); Google has no per-label scope, so the module enforces it); `send` (Owner ruling 2026-12-04, first caller Phantom): the item opts in with `gmail_send_from` (the account's own address; without it `GMAIL_REJECTED`) and the OAuth consent must include `gmail.send`; the module builds the message (`to` 1-10 addresses, `subject` <= 256 characters, plain `text` <= 32 KiB, optional `from_name`, `reply_to`, `in_reply_to` as `<id@host>` with `thread_id` for a reply; any CR/LF or bad address is refused before any call) and posts it once to `messages.send`; optional `gmail_allowed_to` limits recipients (exact addresses, any case; set but empty refuses all); a send that failed in flight answers `GMAIL_FAILED` with detail `unknown` (it may have gone out: never retry blind), a failed token exchange or a refusal means nothing was sent; grants `gmail <name> read` (list, get, message), `gmail <name> sort` (modify) and `gmail <name> send` (send) | Fixed calls only, on `gmail.googleapis.com` for the user `me`: `threads.list` (q <= 200 printable characters, max_results <= 50, page_token), `threads.get` (id of letters and digits, format full | metadata | minimal), `threads.modify` (add and remove label ids from the item's lists only; anything else is refused before the call), `messages.send` (see above). The module exchanges the refresh token for a short-lived access token (kept in memory until it expires, never returned) and answers with Google's status and body unchanged, so a caller's retry on a 403 rateLimitExceeded or 429 still works (the body is cut at 1 MiB). Owner ruling 2026-11-28: the OAuth secrets stay in the module. Audit: caller, `gmail <name> <read|sort|send>`, action, status; never queries, ids, addresses, subjects or bodies. First caller: Phantom's Gmail sorter. |
| F22 | Run (the module runs the item's fixed command with its secrets; the caller only pipes bytes) | `run {name, via, cwd?, unit?, stream}` to the child (the relay adds `stream`, the client line cannot); item `run <name>` with lower-case `run_argv` (JSON array, fixed), `run_env_<NAME>`, `run_file_<NAME>` (0600 file on tmpfs, path in env `<NAME>`), `run_ssh_key` (per-run ssh-agent), `run_stdin` (default on), `run_stdin_prefix` (secret first on stdin, then the caller's bytes), `run_max_seconds` (default 3600, 0 = until stopped), `run_max_bytes_in`, `run_parallel`, `run_log` = `1` (opt-in output log: while the run lives, stdout and stderr go line by line, with a UTC stamp, every item secret value replaced by `[redacted]`, plus `start` / `end` lines, to `run-sockets/.logs/<item>/current.log`; the file rotates at 1 MiB to `previous.log`, so at most 2 MiB per item; folder 0755 and file 0644 owned by the module uid, so a seat can read it; the same code writes it in the child and in the run host; a failure to log never stops the run; consumer: Nero, to attribute a cloudflared edge drop; `.logs` starts with a dot so no item folder can take the name), `run_state_dir` = `1` (env `STATE_DIR`: a persistent folder 0700 under the module's state, named after the item) and `run_socket_dir` = `1` (env `SOCKET_DIR`: a folder 0755 in `run-sockets/` which the relay makes 1777 and the host shares, so a service's unix socket there is reachable from main-server; the folder is named after the item, never after the caller); grant command `run <name>` | Same identify, authorize and audit as F1 / F3 / F8. The module refuses an item whose `run_argv` contains one of its own secret values (argv is visible to every process). The relay opens a one-shot socket `runs/<uuid>.sock` (0666 in a 0711 folder, random name), the child joins it after the grant and the caller's connection is pumped to it both ways: caller bytes -> stdin; output back as frames `tag(1) len(4, big endian) bytes` (1 stdout, 2 stderr cut at 64 KiB with every secret value replaced, 3 exit code, last, 4 heartbeat every 15 s, empty: a vanished caller is noticed when the relay's write fails, so a long-lived silent command such as cloudflared ends with its supervisor); no byte passes through the body IPC, so a 2 GB stream is a pipe. The process runs in its own process group with only PATH, HOME (its tmpfs folder) and the item's env; one run per item unless `run_parallel`; at most 4 counted runs (see Guards): an item with `run_max_seconds` = `0` and no `run_parallel` (a permanent single-instance service) takes no slot, every other run does; the listeners do not count attached clients ("Stream admission"); it ends on exit, `run_max_seconds`, input over `run_max_bytes_in`, a hang-up seen on output, or stop / revoke / flush of the item, and with the child itself: its disconnect, SIGTERM or exit stops every run and removes the run folders, and at its start the child sweeps what a hard kill left (each run folder records the command's process group and the agent with pid and start time; the sweep kills them and removes the folder). Audit: caller, `run <name>`, outcome granted; at the end `run-ended` with exit, reason, bytes in and out, seconds; never a byte of content. Client `auth run NAME < in > out` (exit code = the command's, 124/125 = stopped by the module). shortcut: stdout is not scrubbed (a fixed command's output is its product), a secret split across two stderr chunks is not scrubbed (the item owners keep secrets out of stderr), and a caller that vanishes while the command is silent is noticed at the next output or at `run_max_seconds`. |
| F23 | Http stream (the same request as F14, the response piped as it comes) | `{op:'http-stream', name, method, path, headers?, body?}` (the relay adds `stream`, as for run); same item `http <name>`, grant, path rules and credential; item option `http_stream_max_seconds` (default 3600) | Answer line first (`granted` or a refusal), then frames on the per-run stream: tag 5 `{status, headers}` (the usual shown headers plus `mcp-session-id`, `mcp-protocol-version`), tag 1 body bytes as they arrive with every secret replaced (also across chunk borders), tag 4 heartbeat, tag 3 end code. No redirect, the request body has the same ceiling as in F14. The client `auth serve NAME --listen 127.0.0.1:PORT` is a loopback HTTP forwarder for MCP streamable HTTP / SSE clients: any path under the item's base, no credential from the client, no cap on requests at a time, responses end by closing the connection. Audit: `granted` with status and `stream: true`, then `stream-ended`. An http-stream may live up to `http_stream_max_seconds` (default 3600); open streams are not counted ("Stream admission"). Any process in the container that can reach the loopback forwarder uses the item's credential for its calls: that is the design (the forwarder is the caller's own credential-free door), so run `auth serve` only where every local process may act as that client. |
| F24 | QNAP QTS session (the module logs in to a QNAP NAS and adds the session id to the caller's calls) and certificate pinning | item `http <name>` with `http_auth` = `qts-session`, `http_qts_user`, `http_secret` = the NAS password, optional `http_qts_session_seconds` (default 300, max 3600), `http_base` = the NAS origin (https; a path prefix such as `/cgi-bin` limits the calls), optional `http_pin_sha256` (colon-hex SHA-256 of the NAS certificate; with it the TLS handshake is checked against that one certificate and nothing else is trusted; a pinned item cannot use a proxy); grant `http <name>` | The module posts `user`, `pwd` = base64(password) and `remme=0` to `/cgi-bin/authLogin.cgi` on the origin, takes `<authSid>` when `<authPassed>` is `1`, keeps the session in memory for the session time, and puts `sid=<it>` into the caller's urlencoded form body (POST, any `sid` the caller sent is replaced) or, for a GET or a body of another content type (a multipart upload), into the query so the body stays byte for byte (the expired-session retry is not done for `stream` mode); an answer holding `<authPassed>0</authPassed>` (QTS answers 200 for an expired session) triggers ONE new login and a repeat of the request. No logout (sessions expire). The password, its base64 form and the sid are scrubbed from answers; the audit holds no value. Network: the host's DOCKER-USER rule drops container traffic to the NAS; a single exception for the BellTeam container to 192.168.1.3 tcp/443 is the Owner's decision (Approval Box K-FFH68F, Laplace's conditions). |
| F25 | Run host (a `run_survive` run lives outside the Body: a Body swap, a child or relay restart does not end it) | item `run <name>` with `run_survive` = `1` (requires `run_stdin` = `0`, no `run_stdin_prefix`; everything else as F22); control socket `run-host.sock` in `/srv/bellteam/state/auth-mediation/run-host-control/` (folder 0700 uid 1001 mounted only into the Body and the run host: the folder is the access check, Node has no peer uid): JSON lines, first `{op:'hello', version:1}` then `{op:'run', item, fields (run_* labels only), stream, holder}`, `{op:'stop', item}`, `{op:'list'}`, `{op:'drain'}`; answers `started` / `attached` / `refused` / `error`, `RUN_HOST_VERSION` on a protocol mismatch (loud; `stop` still works) | The child still identifies, authorizes (grant `run <name>`) and audits, reads the item and sends only the `run_*` fields; the host plans the run again (same `planRun`), refuses a command outside `/srv/bellteam/shared/tools/` and a non-survive item, spawns it (own process group, 0700 tmpfs run folder, per-run ssh-agent) and joins the relay's per-run stream (frames as F22). The stream ending does NOT kill a survive run: it detaches, output is dropped, nothing is buffered. The next `auth run` of the same holder (same caller + cwd; another holder is refused as `already in use`) ATTACHES to the live run instead of starting one. A Body swap therefore ends only the client (`auth run` exits, systemd restarts it after 5 s, it reattaches when the Body serves); the tunnel never leaves. Stop / revoke / flush / token change call `stop` on the host in the same place as the local `stopRuns` (at once, not at a restart); each time the child serves a run and once at its start it reconciles: every live run whose holder no longer holds the grant is stopped, and the host's end records (spool `ended.jsonl`, 0600, no values) are written to the audit as `run-ended` (via `run-host`). The run host starts runs with the same `startRun`, so the slot rule of F22 applies there too: permanent single-instance survive runs take no slot, timed or parallel ones are capped at 4. A survive item with no reachable host is refused (`The run host is not running.`): no fallback into the child. The host holds no 1Password token and reads no policy; it ends its runs only when it is stopped or updated itself (SIGTERM stops all, `sweepStaleRuns` at start). Protocol-changing trains swap the run host first, the Body second. Design and Sakura's five invariants: `docs/run-host-design-20261207.md` (Rai's docs). Tests: `test/auth-mediation-run-host.test.mjs` |
| F10 | Token custody | `token.set` value on stdin (via `use_secret`), `token.clear` | Stores the read-only 1Password service account token through usage secrets; the child reads it only inside a callback and passes it to the one `op` process as `OP_SERVICE_ACCOUNT_TOKEN`. |
| F26 | [Direct entry](#direct-entry-f26-target-contract) | Authenticated seat and registered device, account and field | Status only. See the receiver transitions above. |
| F27 | Browser login (the built-in browser's Google auto-relogin; internal only) | Child IPC `browserLogin.acquire {item, origin}` from the body's browser code only (Owner approved Option A, Password + optional TOTP, 2026-12-17); item `browser-login <name>` (the parent names it: `install.json` `googleLoginItem`, else `browser-login google`) with lower-case fields `username`, `password`, `allowed_origin`, `account_scope` and an optional TOTP secret: a field labeled `totp_secret` (raw Base32 or an `otpauth://totp/...?secret=` URI) or the item's native 1Password One-Time Password field (type OTP, any label, read as `totp_secret`); the caller is fixed to `internal:bellteam-browser` (policy: Sakura's unit grant for that folder name and the command `browser-login <name>`) | `{ok: true, username, password, totpCode: string \| null}` or `{ok: false, outcome: denied \| stopped \| not-registered \| origin-mismatch \| error}`. Order: item name and origin shape, then grant (before any read), then the item: `account_scope` must be `internal-browser-autologin-only` (else `denied`), `allowed_origin` must equal the requested origin (else `origin-mismatch`), `username` and `password` must exist (else `error`). With `totp_secret`, the module computes the RFC 6238 code from the child's own clock (Base32: HMAC-SHA1, 30 s, 6 digits; an `otpauth` URI: its `secret`, and its `algorithm` SHA1/SHA256/SHA512, `period` 1-300 s and `digits` 6-8 when present, else those defaults) and returns only that code; a malformed secret or URI is `error`, never a password-only answer. Audit: `{caller: 'internal:bellteam-browser', item, origin, outcome, hasTotp}`; no value of the item ever reaches the audit, an error or a log. Not reachable from `auth_exec`, `auth_direct_entry`, `auth http`, a caller socket or the container and host sockets: the relay and the MCP tools have no op that maps to it, and the facade method `browserLogin` is for the body's browser code only. |
| F30 | Repository read (the diagram gate's private fetch; internal only) | Child IPC `repoRead.acquire {repository}` from the body only; grant `repo-read <owner>` for `internal:bellteam-diagrams`; item `http github-<owner>` | `{ok: true, token}` or `{ok: false, outcome: denied \| stopped \| not-registered \| error}`; see [Repository read](#repository-read-f30). |
| F31 | Gemini key (OpenCode credit seat; internal only) | Child IPC `geminiKey.acquire {}` from the body only; grant `geminikey opencode` for `internal:bellteam-opencode`; item of the same name | `{ok: true, key}` or `{ok: false, outcome: denied \| stopped \| not-registered \| error}`; see [Gemini key](#gemini-key-f31). |
| F29 | Seat browser login | Child IPC `browserLogin.acquireForBot {botId, item, origin}` from the body only; the Bot's own grant `browser-login <name>`; item `account_scope` = `seat-browser-login` | Same answer as F27; order, outcomes and audit in [Seat browser login](#seat-browser-login-f29-target-contract). |

## Data flow

| ID | From -> to | Data | Notes |
| --- | --- | --- | --- |
| A1 | caller -> body | command words, ARGS, `cwd`, transport identity | The body resolves the seat; the child never trusts a self-declared Bot ID. |
| A2 | body -> child | `exec {caller, command, args, cwd, via}` | One root call. The child answers with env (sockets) or a run result (MCP). |
| A3 | child -> usage | `secrets.withResolved` for scope `{terminalId:'auth-mediation', purpose:'auth-mediation.op-read'}` | System-only. The value is used inside the callback and never stored by the child. |
| A4 | child -> 1Password | `op item get <item> --vault <id> --format json`, token in the `op` process environment only | Fixed executable, argument array, no shell. Stderr is matched inside the child for one thing only (1Password's "isn't an item") and never forwarded, stored or logged. |
| A5 | child -> parent effect | `seat.run {botId, cwd, argv, env}` (MCP path) | Env travels over the IPC channel only. Open item O2: the runner must take env without argv or files. |
| A6 | child -> state | `policy.json` (child writes, atomic), audit files (append; F28) | `state/auth-mediation/`, 0600. No other module reads these files. |
| A7 | child -> diagnostics | State transitions only (token missing/replaced, child restart); no values | Through `integration.diagnostics`. A failed item read is recorded in the audit (`op_class`), not here. |
| A9 | relay -> body -> child (admin only) | `peer.program {path, sha256, sealed}`: the relay reads `/proc/PID/cmdline` (`python3 /abs/script`: the script is the peer's program), hashes the file and checks that nothing seats own is on its path | Not part of the client's line; the relay's client cannot set it. Null when the peer is not `interpreter /abs/script` |
| A10 | entry program -> child | `admin grant|revoke {…, decision {id, role, record, need, reason}}` | No secret values. The audit keeps `decision` (known keys only, 500 characters each), `target`, `expires`, `grant_cwd` with the verb |
| A11 | container caller -> its caller socket -> relay -> body -> child (key use only) | `{op: wrap|unwrap, name, data, aad?}`; the relay adds `unit` = the socket's own path and `via: 'caller-socket'` | One socket per container caller (`callers/<name>/<name>.sock`, 0666, relay list in `relay.py`); a caller socket accepts wrap / unwrap / sign / http only, never exec or admin. Whoever can open that socket is that caller; mount only its folder into the product's container |
| A12 | child -> 1Password | `op item get "wrapkey <name>"` (same read as F4) | The key field `wrap_key` is lower-case, so the exec transports never return it even if someone grants exec on that item name |
| A13 | caller -> socket (container, host or caller socket) -> relay -> body -> child (http) | `{op:'http', name, method, path, headers?, body? (base64), timeout_sec?}` | One client line (64 KiB), same identity rules as exec; the answer is `{outcome, status, headers, body (base64), truncated}` or a refusal |
| A14 | caller -> socket (container, host or caller socket) -> relay -> body -> child (run) and relay <-> child on a per-run stream socket | `{op:'run', name}`; the relay adds `stream` = its one-shot socket; then raw bytes in, framed bytes out | The answer line comes first (`granted` or a refusal), then the stream; the child dials the relay's socket (the relay runs as the seat uid, the child as another uid, so the socket is 0666 in a 0711 folder with a random name) |
| A14 | child -> the API named by the item | HTTPS request, credential added inside the child | The only new outbound connection of the child; its origin is fixed by the item's `http_base`, set by Sakura in 1Password, never by the caller. The credential is read as any item (F4, its own cache period) |
| A15 | module child -> run host (survive runs only) | control socket lines `hello`, `run {item, fields, stream, holder}`, `stop {item}`, `list`, `drain` (F25) | Same host, one short connection per call, 20 s limit; folder 0700 uid 1001 is the access check; the host reads no policy and no 1Password |
| A16 | body (built-in browser) -> child -> 1Password (browser login only) | `browserLogin.acquire {item, origin}` -> `{ok, username, password, totpCode}`; the child reads `op item get "browser-login <name>"` (same read as F4) | The password and the code leave only in this one reply on the private IPC channel, to the body's browser code, which types them into the page of `allowed_origin` and keeps nothing. `totp_secret` stays in the child. |
| A17 | body (built-in browser, for a Bot's session) -> child -> 1Password | `browserLogin.acquireForBot {botId, item, origin}` -> `{ok, username, password, totpCode}`; the child reads `op item get "browser-login <name>"` (F4) | Values leave only in this reply on the private IPC channel; the body types them and keeps nothing. The seat gets a status. |
| A18 | body (diagram gate) -> child -> 1Password | `repoRead.acquire {repository}` -> `{ok, token}`; the child reads `op item get "http github-<owner>"` (F4) | The raw token leaves only in this reply on the private IPC channel. It is the one case where an `http` item's credential leaves the module. |
| A19 | body (OpenCode credit launch) -> child -> 1Password | `geminiKey.acquire {}` -> `{ok, key}`; the child reads `op item get "geminikey opencode"` (F4) | The key leaves only in this reply on the private IPC channel. |
| A8 | members -> child | Registered Bot roots (for the container socket's peer-cwd match) | `members.registry` read; nothing written. |

Secret values appear only in: the `op` process (during one `op item get`), the child's memory (cache and one request), the socket reply to a granted caller, the browser login reply on the private IPC channel (F27, F29), the repository read reply on the same channel and from there the body, the lattice child and the git environment of one fetch (F30), the Gemini key reply on the same channel and from there the body and the environment of one OpenCode credit seat (F31), and the run request to the seat runner. Never in files, argv, DTOs, logs, audit lines or diagnostics.

## Audit retention (F28, target contract; retention decided by Sakura 2026-12-29)

Problem: one append-only `audit.jsonl` reached 12.7 GB (about 150-430 MB a day, mostly call-bridge forwarder polls).

Classes, first match wins:

| Class | Lines | Kept |
| --- | --- | --- |
| `permanent` | `via` = `admin` or `direct-entry`; `outcome` = `rotated` or `rotation-failed` | forever |
| `poll` | `caller` starts `unit:/home/kite/.grokbot-bridge/forwarder-`, `item` starts `http call-bridge-mcp-`, `method` GET, `path` matches `^/v0/sessions/[^/?]+/poll$`, and (`outcome` `granted` with `status` 200, or `stream-ended`). The `stream-ended` line carries the same method and path as its request. | 7 days |
| `request` | everything else, including refusals, errors and lines that do not parse | 90 days, gzipped after 7 |

Files, in `state/auth-mediation/audit/` (0700; files 0600):

- `permanent.jsonl`, `request-YYYY-MM-DD.jsonl[.gz]`, `poll-YYYY-MM-DD.jsonl`.
- The day in a name is the UTC day the line was **written**. A line's `time` is its request's start, so it is never later than that day: expiry by file name never removes a line before its period, and a long stream's end line never lands in a closed file.
- Expiry is unlinking a whole file. No live file is renamed or rewritten.
- A power loss can leave a run of NUL bytes where an append was in flight, with the next record on the same line. Readers skip the leading NUL; the bytes stay in the file and in its copies.
- Admin verbs `token.set`, `token.clear` and `flush` write an `admin` line too (no values).
- The `audit` verb runs outside the admin queue (it writes no policy), so stop and revoke never wait behind a long read.

```mermaid
flowchart LR
  Core["core: one line per request / admin verb"] --> Class["audit-log: classify"]
  Class --> P["permanent.jsonl"]
  Class --> R["request-DAY.jsonl"]
  Class --> F["poll-DAY.jsonl"]
  Tick["child start, and first append of a new UTC day"] --> Prune["prune: gzip request > 7 d; unlink request > 90 d, poll > 7 d"]
  Prune --> R
  Prune --> F
  Verb["admin verb audit (last, since, match, older_than)"] --> Read["audit-log: read newest day first"]
  Read --> P
  Read --> R
  Read --> F
```

Port (`src/auth-mediation/audit-log.mjs`, the only owner of the files):

| Call | Input | Output and failure |
| --- | --- | --- |
| `append(line)` | the line object | Appends to its class file. A failure is today's audit failure: the request is not refused. |
| `read({last, since, match, older_than})` | as the `audit` verb; `older_than` = `YYYY-MM-DD` | The last `last` matching lines (in the part searched, [Bounded audit read](#bounded-audit-read)), ordered by `time`, from all classes, gzipped days included. A line without a readable time sorts after the line before it in its file. Permanent lines and any unsplit source (both can hold any day) are searched first; day files older than `since` are skipped; reading stops at the first older day once `last` lines at or after the current day's start are held. A file that vanished after the listing (expired, renamed) makes it list again. Any other unreadable file does not fail the verb: it answers `ok` with the readable lines and names the file in `error` (`auth-admin` prints it to stderr), so the history is never silently partial and never unavailable. |
| `maintain()` | child start, first append of a new UTC day | One pass at a time: take over `audit.jsonl`, split each pending source (one stamp after another, a kept one again), then prune. Gzip writes `.gz.tmp`, fsyncs it, renames, fsyncs `audit/`, then removes the plain file; with both present the `.gz` is read and the plain one removed. While `import-STAMP.source` exists prune skips every file of that stamp; afterwards import files expire and gzip like day files. A failure leaves the files and is written to the child's stderr; the next day or start retries. |
| `stop()` | IPC disconnect | Split and prune stop at the next chunk or file, so a module exchange never waits for them. The next start redoes an interrupted split from its source. |

Existing `audit.jsonl` (split in the background; one machine per stamp):

```mermaid
stateDiagram-v2
  [*] --> Pending: audit.jsonl present, renamed to audit/import-STAMP.source
  Pending --> Splitting: first delete every output of this stamp (.tmp, plain, .gz)
  Splitting --> Pending: child stopped or killed
  Splitting --> Kept: write error, disk full or counts differ; outputs deleted, source kept
  Kept --> Splitting: next child start or first append of a new day
  Splitting --> Verified: final files read back, lines per class add up to the source count
  Verified --> [*]: fsync audit/, remove the source, fsync audit/
```

- Split is streamed, never whole in memory. Outputs are written as `.tmp`, fsynced, renamed to `<class>-DAY.import-STAMP.jsonl` (`permanent.import-STAMP.jsonl`) and `audit/` is fsynced. DAY comes from a `time` that parses as a date, else the source's modification day. The source count is its non-empty lines; lines already past their period are counted and not written.
- While a source exists, `read` reads it and ignores that stamp's import files, so history stays complete and is never doubled.
- A rollback to an older body writes a new `audit.jsonl`; the next upgrade imports it under a new stamp. The older body cannot read `audit/`; the lines stay on disk.
- New live lines go to the day files during the split; the two never write the same file.
- Diagnostics: the child has no port to `integration.diagnostics`, so entry into Kept (`AUTH_MEDIATION_AUDIT_SPLIT_KEPT` with stamp, reason and counts, no line content), a finished split, a failed prune and a failed append (once per failure spell) are one stderr line each, which the body keeps in `logs/module-stderr/auth-mediation.log`.

Expected size at the sampled rates: poll files at most about 3 GB (7 days), request files well under 1 GB (90 days, gzip about 9:1 on the sample).

### Bounded audit read

Problem: a `match` with fewer than `last` hits reads every kept day (90 days of `request`, several GB). On 2026-12-31 every `audit --match` without `--since` ran past the client's limit (45 s), while `--since` today took 0.3 s. A read the client has given up on keeps running in the module child.

Rule: one `audit` call has a time budget of 20 s. The whole history stays reachable by further calls; no line, file or retention period changes.

| State | Event | Next |
| --- | --- | --- |
| first group | call without `older_than` | read `permanent*.jsonl`, unsplit sources and a not-yet-renamed `audit.jsonl`, then days |
| first group | call with `older_than` | read `permanent*.jsonl` again, only lines of days before `older_than`; skip unsplit sources and `audit.jsonl`; read only day files written before that day |
| days (newest first) | a day is finished and `last` lines at or after its start are held, or no older day is left | answer without `searched_back_to` |
| days | a day is finished, older days remain (none below `since`), and 20 s have passed since the call started | answer the lines held, without the permanent lines of days before that day (the next call returns them), with `searched_back_to` = that day |
| days | otherwise | read the next older day |

- The budget is checked only between days: a day is never half searched, and every call finishes at least one day, so continuing always moves back. A call can exceed the budget by one day (or by the first group).
- `older_than` selects day files by the day in the file name (the day written), so the calls of one search never read a day file twice or miss one. A permanent line belongs to the day of its `time` (without one: of the line before it, else the oldest day), so permanent lines are split over the calls the same way. Pass the same `since` and `match`, and `older_than` = the last `searched_back_to`.
- `last` caps each call by itself. Lines are oldest to newest within one call, and a continuation returns older days: a caller that joins calls sorts by `time`. A day file can hold a line with an earlier time (a stream that ended late), so the calls can overlap in time at their boundary.
- Lines of an unsplit source are searched by the first call only, within its `last`.
- An `older_than` that is not a real date `YYYY-MM-DD` answers `error`; it is not ignored.
- `auth-admin audit` gets `--older-than DAY`. When the answer has `searched_back_to`, it prints to stderr `searched back to DAY; older days were not searched. Continue with --older-than DAY`. It does not continue by itself, so one command is one bounded read of the module.
- Not covered: an index, and a search of an unsplit source that itself takes longer than the client waits (only while an old `audit.jsonl` is being split).

## Retention archive port (data-retention.md "Later kinds": `audit`; target contract)

A user who chose an archive keeps closed request day files past the 90-day expiry. This module only offers the files and remembers which were copied; runtime's retention run owns the copy and its check. Expiry, classes and the `audit` verb are unchanged, and nothing is removed by this port.

```mermaid
flowchart LR
  Run["runtime: retention run, move mode only"] -->|"list / export / remove"| Parent["parent: audit data owner (runtime)"]
  Parent <-->|"IPC roots retention.list, retention.read, retention.archived"| Log["audit-log: the only owner of audit/"]
  Log --> R["request-DAY[.import-STAMP].jsonl[.gz]"]
  Log --> M["ITEM.archived (empty marker)"]
  Run --> D["NAS or Google Drive"]
```

Item: one `request` file older than 7 days (the day in its name, UTC) and not older than 90, with no `import-STAMP.source` of its stamp pending. Waiting past day 7 means the gzipped file is what gets copied; the condition is the age, so a file that keeps failing to compress is still offered. `item_id` is the file name without `.jsonl[.gz]` (`^request-YYYY-MM-DD(.import-N)?$`, never a path), so compressing a file does not make it a new item. `poll` and `permanent` files are not items.

| Root method | Input | Output and failure |
| --- | --- | --- |
| `retention.list` | `{}` | `{items: [{item_id}]}`: items without a marker, after the appends already asked for. |
| `retention.read` | `{item_id, offset, name?}`; `name` (from the first chunk) is required when `offset` > 0 | `{name, bytes, data, eof}`: at most 256 KiB of the file's stored bytes (base64) from `offset`; `name` and `bytes` are the file name and size on disk (the `.gz` when both exist). No such item, or a `name` that is no longer the file's, is the root call's error, so two encodings are never mixed in one copy; the next run tries again. |
| `retention.archived` | `{item_id, name, bytes}`, sent only after the run has checked the copy | `{outcome}`: `archived` (marker written), `changed` (another name or size now: no marker, copied again next run), `gone` (no longer an item). |

The three roots write no audit line. Only the Body reaches them, over the child IPC: no relay socket op, no `admin` verb, and not on the facade the seat paths receive.

Contract of the parent's data owner (runtime implements it):

- `kind: 'audit'`, `moveOnly: true`. Delete mode must never reach it: there `remove` would mark a file that was not copied.
- `list` ignores `before` (`policy.days` has no `audit`, so it is an invalid date): the port decides which files are due.
- `export` reads from offset 0 to `eof`, passing the first `name` on; `proof` is `{name, bytes}`; an error ends the stream with that error.
- `remove` calls `retention.archived` and returns its outcome. `archived` is not counted as moved: the source stays.
- Limit of "keeps": the 90-day expiry never waits. If copying keeps failing until then, the file is removed without a copy, even while the retention screen says nothing was deleted.
- The archived files hold callers, item names, working folders and API paths (no secret values); the user-facing move text and the published terms have to say so before release.

| Item state \ event | list | copy checked, `archived` | gzip | age > 90 days | Body or child restart |
| --- | --- | --- | --- | --- | --- |
| Young (7 days or less) | not offered; Due on day 8 | `gone` | stays Young | - | Young |
| Import source pending | not offered; Due or Young once the split ends | `gone` | - | split drops expired lines | pending; the split restarts |
| Due | offered | Archived (`changed`: stays Due) | Due (new `name`) | file unlinked | Due |
| Archived | not offered | Archived | Archived | file and marker unlinked (the marker by the day in its own name) | Archived |

- The marker is why one file is copied once and not on each remaining day. A lost marker only means one more copy under the same stored name. After the destination is changed, files already marked stay on the old one, as moved data of other kinds does.
- A copy that fails leaves no marker; the file is offered again until it expires.

## Repository read (F30)

The diagram gate fetches private repositories of `kitepon` and `quolu` read-only (contract: chart `bellteam/feat-diagram-gate-private-repos-20261231`; the fetch itself is in the [lattice README](../lattice/README.md), "Private repositories"). This module hands the body the account's read-only token.

### Repository read: function diagram

```mermaid
flowchart LR
  Child["lattice child: fetch refused with an auth failure"] -->|effect diagrams.credential| Body["body (integration wiring)"]
  Body -->|"facade repoRead {repository}"| Port["auth-mediation child: repoRead.acquire"]
  Port --> Grant["authorize: unit internal:bellteam-diagrams, repo-read &lt;owner&gt;"]
  Grant --> Item["item http github-&lt;owner&gt; (cached read)"]
  Item --> Check["bearer item of https://api.github.com/repos/&lt;owner&gt;"]
  Check -->|"{ok, token}"| Body
  Port --> Audit["audit: repository, outcome"]
```

### Repository read: data flow

```mermaid
sequenceDiagram
  participant B as body
  participant A as auth-mediation child
  participant V as 1Password
  B->>A: repoRead.acquire {repository: "owner/name"}
  A->>A: grant and stop check, before any read
  A->>V: op item get "http github-&lt;owner&gt;" (cache miss only)
  V-->>A: item fields
  A-->>B: {ok:true, token} or {ok:false, outcome}
```

The token exists in the child (item cache), this private IPC reply, the body and lattice child memory, and the git environment of one fetch.

### Repository read: state (one request)

| State | Event | Next State |
|---|---|---|
| Requested | no grant `repo-read <owner>` | answered `denied` |
| Requested | the grant or the item is stopped | answered `stopped` (cached item flushed) |
| Requested | grant holds | Reading |
| Reading | no such item | answered `not-registered` |
| Reading | read failed, or the item is not this account's bearer token | answered `error` |
| Reading | item fits | answered with the token |

Every answer ends the request; the module keeps no state for it, so a restart needs no recovery and the caller's next call starts again. A grant takes effect on the next call; an edited token after the item's cache time (default 1 hour) or a flush.

**Entry.** Child IPC only, identity fixed to `internal:bellteam-diagrams`; no seat, socket, MCP or CLI transport. The method and its validators are in `auth-mediation-protocol.mjs` (this module). Parent (Molly, the wiring step): a facade object `createAuthMediationRepoRead({controller})` with the one method `repoRead({repository})`, separate like the F27 port and handed only to the effect `diagrams.credential`. The token must have Contents: read and Metadata: read only; Sakura confirms that on the token's own settings before the grant.

## Gemini key (F31)

An OpenCode seat on the paid credit needs the Gemini API key in its process. This module owns "may the key leave, and which item is it". The credit switch, the fuel check and the launch belong to usage, execution and runtime (`docs/architecture/opencode-seat.md`, "Key port").

### Gemini key: functions

```mermaid
flowchart LR
  Exec["execution (credit seat, switch on)"] -->|"openCodeKey()"| Body["body (runtime wiring)"]
  Body -->|"geminiKey.acquire {}"| Port[auth-mediation child]
  Port --> Grant["authorize: unit internal:bellteam-opencode, grant geminikey opencode"]
  Grant --> Item["item geminikey opencode, field gemini_api_key (cached read)"]
  Item -->|"{ok, key}"| Body
  Port --> Audit["audit: caller, item, outcome"]
  Seat["auth_exec, sockets, relay, HTTP API"] -. no path .-x Port
```

### Gemini key: data flow

```mermaid
sequenceDiagram
  participant B as body
  participant A as auth-mediation child
  participant V as 1Password
  B->>A: geminiKey.acquire {}
  A->>A: grant and stop check, before any read
  A->>V: op item get "geminikey opencode" (cache miss only)
  V-->>A: item fields
  A-->>B: {ok:true, key} or {ok:false, outcome}
```

### Gemini key: state (one request)

| State | Event | Next State |
|---|---|---|
| Requested | no grant | answered `denied` |
| Requested | the grant and item name is stopped | answered `stopped` (cached item flushed) |
| Requested | grant holds | Reading |
| Reading | no such item | answered `not-registered` |
| Reading | read failed, or `gemini_api_key` is missing or not printable ASCII | answered `error` |
| Reading | item fits | answered with the key |

Every answer ends the request; the module keeps no state for it, so a restart needs no recovery and the next launch asks again. A grant takes effect on the next call; an edited key after the item's cache time (default 1 hour) or a flush.

**Entry.** Child IPC only. The parent's facade port is separate, like `createAuthMediationRepoRead`, and handed only to the OpenCode launch. A module release without this method makes the call reject with an error code, for that call only.

**What Sakura writes.** An item titled `geminikey opencode` in the module's vault with the lower-case field `gemini_api_key`. Grant through the registered grant entry program: `unit` = `internal:bellteam-opencode`, `command` = `geminikey opencode`, no `cwd`.

**This method only** (protection: secret exposure). `resolve` answers `denied` for the command `geminikey opencode` whatever a grant says, so a wrongly given grant or a wrongly labelled field cannot hand the key to a seat through exec.

## Seat browser login (F29)

A Bot signs in to an approved site without seeing the password (Owner order 2026-12-30). The Bot calls a browser tool (browser module); the body asks this module for the credential and types it itself. This module owns the decision "may this Bot use this login on this origin" and nothing about pages. F27 (Google auto-login) is unchanged.

```mermaid
flowchart LR
  Seat[Bot seat] -->|"browser tool {sessionId, login}: status answer only"| Browser[browser: Ink]
  Browser -->|"{botId, login, origin of the live page}"| Wire[application-services: Molly]
  Wire -->|"seatBrowserLogin({botId, item, origin})"| Port[createAuthMediationSeatBrowserLogin]
  Port -->|browserLogin.acquireForBot| Child[auth-mediation child]
  Child --> Grant{"bots[botId] grant 'browser-login name'?"}
  Grant -->|yes| Item[(1Password item 'browser-login name')]
  Item --> Check[scope = seat-browser-login, origin equal]
  Check -->|"{username, password, totpCode}"| Browser
  Exec[auth_exec, sockets, relay, HTTP API] -. no path .-x Port
```

**Entry.** `browserLogin.acquireForBot {botId, item, origin}`: `botId` = the Bot the body authenticated (never a tool argument); `item` = `browser-login <login>` (`login` matches `[a-z0-9][a-z0-9._-]{0,63}`); `origin` = `https://host[:port]` of the page that will receive the typing, read by the body from the live page, never from the seat. All three are required. A separate method, not an optional `botId` on `acquire`: a missing Bot ID must not turn into the internal Google identity, and a child module without the method answers an error instead of ignoring the field. Fork seats are refused before the call, as for `auth_exec`.

**Answer.** `{ok: true, username, password, totpCode: string | null}` or `{ok: false, outcome}`. Protocol validation is the one of `browserLogin.acquire`.

| Situation | What the caller gets |
| --- | --- |
| No grant for this Bot (whether or not the item exists) | `{ok: false, outcome: 'denied'}`; nothing is read from 1Password |
| The command is stopped | `{ok: false, outcome: 'stopped'}` |
| 1Password has no such item | `{ok: false, outcome: 'not-registered'}` |
| `account_scope` is not `seat-browser-login` (every Google auto-login item) | `{ok: false, outcome: 'denied'}` |
| `allowed_origin` differs from `origin` | `{ok: false, outcome: 'origin-mismatch'}` |
| Read failed, `username` or `password` missing, bad TOTP secret | `{ok: false, outcome: 'error'}` |
| Malformed `botId`, `item` or `origin` (an `http:` page, a path) | the call rejects, `AUTH_MEDIATION_INVALID` |
| No auth-mediation module | the call rejects, `AUTH_MEDIATION_UNAVAILABLE` |
| A module release without this method | the call rejects with an error code, for that call only; the channel stays |

**What Sakura writes.** An item titled `browser-login <login>` in the module's vault, fields in lower case: `username`, `password`, `allowed_origin` (exact origin of the page where the password is typed, no path, no trailing slash), `account_scope` = `seat-browser-login`, optionally `totp_secret` or the native One-Time Password field, optionally `cache_seconds`. One item has one origin.

**Grant form.** Through the registered grant entry program (F11, F12): `bot` = the Bot ID, `command` = `browser-login <login>`, no `cwd` (a grant with `cwd` never matches here), with the decision record. Each Bot gets its own grant; `revoke` and `stop` work as for any command.

**Audit.** One line per call: `{caller: 'bot:<id>', item, origin, via: 'seat-browser', outcome, cache?, hasTotp?}`. No value of the item.

**The grant opens this method only** (protection: secret exposure). The grant has the same shape as an exec grant, so `resolve` answers `denied` for any command named `browser-login <name>`, before the grant check and before any read. Without this, a granted Bot could run `auth exec browser-login <name>` and receive any upper-case, `file:` or `ssh-key` field of the item (a native One-Time Password field with an upper-case label is one). Each refusal ends with its call; there is no state to leave.

| State (per call, nothing is stored) | Event | Next |
| --- | --- | --- |
| received | shape invalid | rejected |
| received | no grant / stopped | refused |
| granted | item missing / unreadable | refused |
| read | wrong scope / wrong origin / fields missing | refused |
| read | all checks pass | answered (values leave once) |
| any | child exit, restart, abort | the call rejects; nothing to restore; the caller may call again |

**Ports the other modules add.** The method and its validators are in `auth-mediation-protocol.mjs` (this module). Parent (Molly): facade `createAuthMediationSeatBrowserLogin({controller})` with the one method `seatBrowserLogin({botId, item, origin})`, a separate object like the F27 port; `application-services` hands it only to the browser service.

**What the module does not protect** (the browser design has to, because the guarantee here ends at the private IPC reply):

- The seat drives the same browser session, including a CDP connection. Scripts, listeners or a service worker that the seat installed before the sign-in can read what is typed on the allowed origin. The typing needs a page the seat has not scripted and cannot touch while values are in it.
- The page can navigate between the answer and the typing: check the target frame's origin again immediately before typing each value.
- A TOTP code lives about 30 s: call again right before typing the code (a second audit line; the item is cached, so no second 1Password read).
- Keep no value: not in tool answers, snapshots, screenshots, logs or errors.

## Root call admission (the child has no count of its own)

Owner ruling 2026-12-30 09:35 JST: the child's "8 root calls at once" was an excessive guard that protected nothing. The child runs every root call it accepts. The Body keeps its own admission: 64 root calls per module plus a request byte budget, the rest waiting in order (`module-ipc.mjs`).

```mermaid
flowchart LR
  P["Body: 64 root calls, request byte budget, FIFO"] --> C["child: runs every accepted call at once"]
  C --> R["reply"]
```

| Root call | Event | Next |
| --- | --- | --- |
| Accepted | - | Running |
| Running | answer, error | Replied |
| child restart | - | all calls fail; nothing persisted |

Accepted consequences:
- An MCP run holds one of the Body's 64 places until it ends (`timeoutSec` up to 3600 s). The "4 counted runs" rule of `run` is separate and stays.
- Calls that find no usable vendor session at the same moment share one login (OAuth refresh, password grant, QTS, Gmail); a failed login fails all of them, and the next call tries again.
- On a cold cache there is one `op` process per different item, at most 64 at once (`op` memory not measured).
- Memory of buffered `http` answers is not bounded by a count here.

## Child protocol (protocol v1, `src/auth-mediation-protocol.mjs`)

Root requests (all accepted calls run side by side, see "Root call admission"; admin verbs are serialized inside the child because they rewrite `policy.json`): `resolve {command[], cwd, via, args?, botId?, unit?, timeoutSec?}` (`mcp` requires `botId`) -> `{outcome, error?, env?, cache?, exit_code?, stdout?, stderr?, truncated?}` (`env` only for the two socket transports; the MCP path returns redacted run output); `admin {botId|cwd, verb, args?, program?}` (verbs grant, revoke, stop, resume, show, flush, import, audit, entry.set, token.set, token.clear; `program {path, sha256, sealed}` is the peer program the relay read) -> `{outcome, error?, count?, policy?}`; `status {}` -> `{state: 'ready'|'no-token'}`; `keyuse {action: wrap|unwrap|sign|sign-digest|ssh-identity|ssh-sign, name, data?, aad?, flags?, via?, cwd?, unit?}` (the caller is named by the transport: a caller socket's unit, the host socket's folder, or the container socket's peer folder) -> `{outcome, error?, data?}` (`data` is the only value that leaves: the wrapped blob or the unwrapped bytes, base64); `http {name, method, path, headers?, body?, timeoutSec?, via, cwd?, unit?, botId?}` -> `{outcome, error?, status?, headers?, body?, truncated?}`. `browserLogin.acquire {item, origin}` (internal caller only, F27) -> `{ok: true, username, password, totpCode}` or `{ok: false, outcome}`. `browserLogin.acquireForBot {botId, item, origin}` (F29) -> the same answer.

Effects (valid only inside a pending root call): `members.roots {}` -> `{roots:{botId: absolute root}}`; `secret.get {}` -> `{value}` or `{unavailable:true}`; `secret.put {value}` -> `{stored:true}`; `secret.erase {}` -> `{erased:true}`; `seat.run {botId, cwd, argv, env, timeoutMs}` -> `{exitCode, stdout, stderr, truncated, timedOut}` (the parent starts the command through `runtime.seat-process` with the env on the runner's stdin line, never argv or files). State compatibility `{state:'policy-v2'}`; controls initialize/quiesce/resume/exit; ready carries `versionId`, protocol version and state compatibility.

## Item read outcomes

A failed read is not a missing registration. This applies to every request that reads an item after the grant check.

```mermaid
flowchart LR
  Auth["authorize: granted"] --> Cache{"cached?"}
  Cache -->|hit| Use["use fields"]
  Cache -->|miss| Token{"read token obtained?"}
  Token -->|no| NoTok["error, op_class no_token"]
  Token -->|yes| Op["one op item get (30 s limit)"]
  Op -->|item JSON| Use
  Op -->|"stderr says: isn't an item"| Missing["not-registered"]
  Op -->|killed at the 30 s limit| Slow["error, op_class op_timeout"]
  Op -->|"any other failure, or output that is not item JSON"| Failed["error, op_class op_failed"]
```

| Port inside the module | Contract |
| --- | --- |
| `opRunner(args)` (items.mjs) | Resolves to stdout. Rejects with exactly one of five fixed errors: not found, `op_timeout`, `no_token`, `token_unreachable`, `op_failed`. Not found is `op`'s `"<name>" isn't an item`, matched after the unescaped closing quote; `op_timeout` is the kill at the limit (an output over 1 MiB is `op_failed`). The error carries no stderr, argument or value. |
| `items.get(name, vault, ttl)` | `{fields, hit}`, or `{fields, hit: true, stale}` from a held copy ([Held key](#held-key-while-the-token-cannot-be-read)); `null` only when 1Password says the item does not exist; otherwise throws the class. Requests waiting on the same read get the same result. Neither `null` nor a failure is cached; no retry. |
| Lab item source | A refused item name (`AUTH_LAB_ITEM_REFUSED`) is not found; no token is `no_token`, a failed token call `token_unreachable`. |

| Request | Item does not exist | Read failed (`C` = the class) |
| --- | --- | --- |
| exec / auth_exec, keyuse (keeps `request_id`), http, http-stream, run | `not-registered`, "This command is not registered." | `error`, "The secret could not be read (C)." |
| mail | same | `error: 'MAIL_NOT_SUBMITTED'`, `detail: 'item'` (nothing was sent; retry is safe) |
| gmail | same | `error: 'GMAIL_FAILED'`, `detail: 'item'` (no Gmail call was made) |
| browser-login, both methods | `{ok: false, outcome: 'not-registered'}` | `{ok: false, outcome: 'error'}` |
| direct-entry | `{status: 'unavailable'}` | `{status: 'unavailable'}` (unchanged: it never reported a missing registration) |

The audit line of a failed read (except direct-entry) is `outcome: 'error'` with `op_class: C`; `class` keeps its meaning (the mail / gmail code). Outcomes, response fields and protocol v1 are unchanged. Callers see the change only through `error` where they used to see `not-registered`: the client exits 2 instead of 1, `auth serve` answers 502 instead of 403, and callers that treat `not-registered` as a refusal (call-bridge stream, APNs signing) now treat a failed read as a failure.

## Held key while the token cannot be read

Cause (2027-01-01): usage was busy, `secret.get` passed its 30 s limit, was reported as `no_token`, and every item past its cache period stopped working. Sakura's rule, audited by Eternity (bellteam/bug-auth-key-lost-usage-busy-20270101/a0-eternity-audit).

**Two failures, told apart.** `secret.get` answered `{unavailable: true}` = `no_token` (custody holds none, or usage could not read its source). The call itself failed = `token_unreachable`, with one stderr line `{component: 'auth-mediation', event: 'TOKEN_READ_FAILED', code}`. Protocol v1 and effect shapes are unchanged. `status` answers `no-token` when the call fails (it is also the ready probe of a module exchange).

**A readable key stays readable for one more period.** An item past its cache period starts (or joins) the one shared re-read and waits at most 2 s, counted from the start of that read. If the read has not succeeded by then, or failed with `no_token`, `token_unreachable`, `op_timeout` or `op_failed`, the held copy answers and the read goes on; after that, requests answer at once and keep one read running until one succeeds. The age (under twice the item's own period) is judged when the answer is given. `cache_seconds` 0 is never held. Memory only. Grant and stop are checked on every request, and a request is answered from the held copy only if no flush happened since its grant check. A one-use direct-entry release never takes a held copy.

The answer to the caller still says `cache: 'hit'`; only the audit line says `cache: 'stale'`, with `op_class` = the failed read's class, or `read_running` when no read has failed yet.

### Held key: states

| State | Event | Next state |
| --- | --- | --- |
| none | read succeeds, cache period above 0 | fresh |
| none | read fails | none (the failure is answered) |
| fresh | get | fresh (cached fields) |
| fresh | cache period passes | expired |
| expired | read succeeds, period above 0 | fresh (new fields) |
| expired | read succeeds with `cache_seconds` 0 | none |
| expired | read still running after 2 s | expired (held answer, `stale`) |
| expired | read fails (`no_token`, `token_unreachable`, `op_timeout`, `op_failed`) | expired (held answer, `stale`) |
| expired | 1Password says there is no such item | none, also after a flush |
| expired | age reaches twice the period | expired (never answered; the failure is) |
| any | flush of this item, or of all (stop, revoke, `flush`, token set or clear) | none; a running read cannot fill it |
| any | flush of another name (a grant command such as `sshkey x sign`) | unchanged for later requests; a request already waiting gets no held answer |
| any | child restart | none |

`token.set` and `token.clear` flush before and after the store call, so a failing or slow store cannot keep items usable.

### Held key: data flow

```mermaid
flowchart LR
  Get["items.get"] --> Fresh{"fresh?"}
  Fresh -->|yes| Use["answer"]
  Fresh -->|no| Read["one shared re-read: secret.get, then op item get"]
  Read -->|ok| Keep["keep and answer"]
  Read -->|"2 s passed, or no_token / token_unreachable / op_timeout / op_failed"| Held{"held, under twice the period, no flush since the grant check?"}
  Held -->|yes| Use
  Held -->|no| Fail["wait for the read, or error with op_class"]
  Read -->|"isn't an item"| Gone["drop, not-registered"]
```

Exposure this adds (accepted by Sakura): a change made in 1Password that the module cannot see (value rotated, item deleted, read token revoked there) lets the old value be used for the length of the running read (up to 60 s) and, while reads keep failing, for at most one more period. `token.clear`, `stop`, `revoke` and `flush` end it at once.

## Waiting rules (timeouts)

A request that carries a command has a deadline that follows what the caller asked for; everything else stays short. MCP `resolve`: the root call lasts `timeoutSec + 30 s` (default 600 s, at most 3600 s asked); the `seat.run` effect lasts `timeoutMs + 20 s`, and the run itself ends at `timeoutMs` (abort = `timedOut`, `truncated` true). Socket `resolve`, `admin` and `status`: 60 s; `secret.*` and `members.roots`: 30 s. A run that exceeds its own deadline answers `granted` with the run's partial output and `truncated`, never "not running". (Found 2026-11-27 from a 1800 s `auth_exec` that ended after 30 s: the fixed 30 s effect timeout and the 60 s root timeout ended the call, and the parent turned that into "not running". Long runs belong on the socket client, which runs the command itself and has no deadline of its own.) A SIGKILL of the socket client leaves its temp folder and agent behind, since nothing can run then.

## State and secrets

| State | Location | Writer | Notes |
| --- | --- | --- | --- |
| Policy | `state/auth-mediation/policy.json` (0600) | child (admin verbs only) | v2: `{version:2, vault, cache_seconds, admins:[botId], bots:{<botId>:{grants:[{command,cwd?,expires?}]}}, units:{<folder>:{grants:[...]}}, stopped:[command]}` |
| Audit | `state/auth-mediation/audit/` (0700, files 0600) | child (`audit-log.mjs` only) | Append only, expired by file ([Audit retention](#audit-retention-f28-retention-decided-by-sakura-2026-12-29)). |
| Item cache | child memory | child | `cache_seconds` (default 3600), judged at lookup; after it, held for one more period while the re-read is slow or failing ([Held key](#held-key-while-the-token-cannot-be-read)); dropped on stop, revoke, flush and child restart. |
| Read token | usage secrets, module-written value (`secret-module-values/<handle>`, 0600) | usage | Replaces the two token files (container and `/home/kite/.config/bellteam-auth/op-token`). The account is limited to **reading** `開発工場・認証仲介`; the migration account stays with Sakura and is not touched by the module. |
| Vault | 1Password `開発工場・認証仲介` (`3xxfco2wefpneyykctlkxk5q5q`), 41 items today | Sakura (store) | Read-only for the module. |

## States

```mermaid
stateDiagram-v2
  [*] --> Starting
  Starting --> NoToken: policy loaded, no read token
  Starting --> Ready: policy loaded, token present
  NoToken --> Ready: token.set
  Ready --> NoToken: token.clear
  Ready --> OpDegraded: item read fails (op_failed, op_timeout)
  OpDegraded --> Ready: next miss succeeds
  Ready --> Unavailable: child exit
  NoToken --> Unavailable: child exit
  OpDegraded --> Unavailable: child exit
  Unavailable --> Starting: shared module-child-restart (1/2/4/8/16/30 s)
```

One run (F22 / F25; the slot is taken before the first await and lives only in the memory of the process):

```mermaid
stateDiagram-v2
  [*] --> Starting: slot reserved (item in use, counted runs take 1 of 4)
  [*] --> [*]: refused (item in use, or 4 counted runs)
  Starting --> Running: command spawned
  Starting --> [*]: setup fails or stop before spawn (slot released, folder removed)
  Running --> [*]: exit, time or input limit, hang-up, stop, process exit (slot released)
```

| State | Behavior |
| --- | --- |
| Ready | Normal. |
| NoToken | Cache is empty after a restart, so every miss is `error` (`no_token`); `token.set` is the exit. A token that goes unreadable while the child runs leaves held items usable for one more period ([Held key](#held-key-while-the-token-cannot-be-read)); `token.set` and `token.clear` drop them. |
| OpDegraded | Items within their cache period keep serving, and for one more period after it ([Held key](#held-key-while-the-token-cannot-be-read)); other misses answer `error` with `op_failed`, `op_timeout` or `token_unreachable` in the audit. Exit: the next miss that succeeds. |
| Unavailable | Sockets and MCP answer "the authentication module is not running"; **no client reads 1Password itself**, so a restart loop cannot burn the account limit. Exit: the shared child lifecycle restarts it, no attempt limit. |

Admin request: `Received -> Identified (admin) -> EntryChecked (grant, revoke, import only, when an entry is registered) -> Applied`, with `Refused(denied)` at either check (audited). Entry: `Unregistered -> Registered(path, sha256)` by `entry.set` (an admin; never cleared, only replaced). A changed entry program is `Registered` with a stale sha256 and every grant / revoke is refused until Rai re-registers it (`auth-admin entry-set`).

Request: `Received -> Identified -> Authorized -> ItemResolved -> Delivered`, each step able to end in `Refused(outcome)` that is audited; refusals before `ItemResolved` read no secret. Grant: `active -> expired` (by `expires`), `active -> revoked` (removed), command `stopped -> resumed`.

## Guards (what each protects, how it exits)

| Guard | Protects | Self-exit |
| --- | --- | --- |
| Refuse before any secret read: unknown caller, no grant, expired, stopped | Secret exposure to a caller that was never granted | Admin grant / resume; `expires` passing is a normal refusal, renewed by grant |
| MCP `cwd` must be a clean path (no `..`, no `//`, no trailing `/`) whose real path is inside the real path of the Bot's own project root | Running a granted command in another Bot's or a system folder (privilege escalation) | The Bot passes a folder inside its project, or none (the facade defaults to the project root) |
| Fork seats refused on the MCP tool | Secret exposure and project writes from read-only fork inquiries (seat MCP SK04) | The main seat is not a fork |
| The http operation only calls the origin and path prefix written in the item (`http_base`); the credential is added by the module; redirects are not followed; request headers are a safe list; the response never carries the credential | Secret exposure to a wrong target (a caller steering the credential to its own server) and SSRF | Sakura edits the item or the grant; a caller that needs another API gets another item. Limit: a granted caller can make any request the credential allows on that origin (that is what the grant means) |
| Per-caller request-line budget and total deadline on caller sockets ("Caller request-line admission") | Data loss: one product container filling the Body's memory would OOM-kill it and drop all work in flight (SEC-342) | Every charge is released by an answer, deadline or close; only the excess connection is told to try again |
| Unlistable protected root refuses every caller unit | Privilege escalation: an open legacy route would hand a protected caller's grants to whoever forges its name | Repair the root and restart the body; `container.sock` and `auth_exec` stay up to diagnose |
| Caller socket = caller identity for a container product; key use and http only (wrap / unwrap / sign / http), no exec, no admin; a key item field `wrap_key` never leaves the module | Secret exposure: a container with host.sock could claim any unit and read other units' keys; the master key leaving as an environment variable or file | A new container caller is one protected folder plus a grant; revoke its grant to stop it. Limit: any process on main-server that can open the socket file acts as that caller (same trust level as the host's own files; closes with the dedicated-uid decision) |
| Grant, revoke and import only from the registered grant entry program (sealed path, sha256 equal) with the decision record; `entry.set` registers it | Broker keys lent without the grant-decision check (secret exposure, privilege escalation; Owner 2026-11-27) | A changed entry program is re-registered by Rai (`auth-admin entry-set`); `entry.set` is an admin verb and is not gated, so the gate always has a way out. Limit: the gate is a rule, not a wall. Seats share uid 1000 and have sudo, and a seat can still write a frame to the body's relay socket or forge its own process title; this stops the wrong program, an edited program, a removed hook and a slip, not a deliberate forger (closes only with the dedicated uid decision). `shortcut: process identity from /proc cmdline; upgrade with the module's own uid` |
| Admin only for `admins`; the first administrators come from the root-owned owner file on a read-only mount (merged at read time, never from a request, never persisted) | Privilege escalation (a Bot granting itself secrets) | The Owner fixes the owner file on the host; a bad file is ignored, not a stop |
| Output redaction on the MCP path | Secret exposure into AI conversation and transcripts | none needed (a filter, not a stop). Limit: transformed output (encoded, split) is not caught |
| No direct 1Password read by clients when the module is down | Account limit (1000 read+write/day shared by every Bot) | Child restart by the shared lifecycle |
| Cache of 1 h (`cache_seconds`); requests for one item that arrive during its first read wait for that read (one `op item get`) | Same account limit |
| `http <name> GET` grant: GET method only (not "read only": the module cannot know whether an API writes on GET, so before issuing one Sakura checks that the item's API has no GET that writes or returns a credential); no body; no item extra headers. Full grant `http <name>` is unchanged; `stop http <name>` stops both | Privilege escalation: a reader of one API must not write through it | Sakura grants `http <name>` instead; decided per request |
| A query `method` / `_method` naming an HTTP method must be allowed by item and grant | Privilege escalation through a method override (Graph API) | Decided per request; the item or grant allows the method |
| A decoded path ending in the item's `http_rotate_path` is refused for every caller | Secret exposure: the answer would hold a new, unscrubbed token | Decided per request; the module rotates by itself |
| At most 4 counted `run` runs in one process (the module child; the run host has its own count). Counted = every run except `run_max_seconds` = `0` without `run_parallel`; those are bounded by one per item and the items the password coordinator declares. The listeners add no cap of their own | Exhaustion of processes, ssh agents and tmpfs by caller-driven short or parallel runs | A counted run ends (exit, time or input limit, hang-up, stop / revoke / flush, child exit) |
| Failed audit write does not refuse the request | Avoids stopping every start/deploy on a log problem; one `AUTH_MEDIATION_AUDIT_APPEND_FAILED` stderr line per failure spell | n/a (not a stop) |

Known limit, stated plainly: seats and the module child share one OS account, and every seat has `sudo NOPASSWD: ALL`; main-server `kite` is in the docker group. A seat can still read the module child's memory or the `op` process environment. The module removes the token **files** from both hosts (the host no longer holds a token at all) and makes the read token read-only, but it does not close that bypass. Closing it needs a separate decision (a dedicated uid for the child, and removing seat sudo), which the Owner put on hold; this design leaves a place for it (the child already holds the token only through usage secrets). On the host socket, identity is the client-sent folder because a container process cannot see host pids; the socket's 0600 mode keeps out other users, and `kite` already owns every registered folder (container seats share that uid, see Socket relay). `shortcut: client-claimed folder on the host socket; upgrade when kite loses docker-group/sudo or the child runs under its own uid.`

## Failures (today's table, mapped)

| Failure | Effect | Exit |
| --- | --- | --- |
| Module child not running | Clients refuse with "The authentication module is not running." (non-zero). Main-server starts/deploys fail; running servers unaffected | Shared child restart |
| Run host not running or restarted | `run_survive` items are refused (`The run host is not running.`), their runs end with the host; other runs and all other operations are unaffected; a Body swap alone never ends a survive run | Restart the host unit (its image updates only by a deliberate unit update) |
| Unknown caller / no grant / expired / stopped | Refused before any read; audit line | Admin grants or resumes |
| Item missing | "This command is not registered." exit 1; nothing started | Fix the item title or the grant |
| Item read failed (1Password error, timeout, no token) | "The secret could not be read (class)." exit 2; nothing started | The caller asks again later; fix the token if it persists; cache serves items read in the last hour |
| Token deleted or revoked | Every cache miss fails | `token.set` with a new token (secret input + `use_secret`); no host unit restart needed |
| 1Password account limit | Misses fail until it recovers | Cache limits reads to one per item per hour (now one host, not two) |

## Switch-over

Sakura's brokers keep running until the module is live (task `authmed-module-live`, Rai).

| Step | State | Check |
| --- | --- | --- |
| S0 | Old brokers only (container, main-server) | today |
| S1 | Module deployed. **Owner step (Approval Box):** the Owner creates the read-only service account on `開発工場・認証仲介` (1Password needs his web sign-in or his approval in the Mac app; neither Sakura nor a Bot can do it). Sakura then files the secret input card and the token goes in through `token.set`. Sakura sends each host's `policy.json` as it is (v1: `bots[].root`, `bots[].grants[[command, expires?]]`, `stopped[]`, `vault`, `cache_seconds`; no secrets inside); Rai runs `import`, mapping container folders to `bots.<id>` (every imported container grant keeps its registered folder as `cwd`, because the old broker matched the folder exactly; so no grant gets wider) and host folders to `units` | Decision equivalence: all 42 grants and the old audit logs replayed through the new authorizer give the same outcomes (no secret read) |
| S2 | Canary: one container script, then one main-server unit, moved by changing only the client's socket path (container `auth` default, host `~/.local/bin/auth` `AUTH_SOCK`). Command text does not change. Then the rest | Per caller: sha256 of each delivered value equals the old broker's (as Sakura did when moving servers) |
| S3 | Every grant served by the module. Old brokers stopped (`bellteam-auth-broker.service`, the hourly keep-alive schedule). The host `op-token` file is deleted and the container one is left with Sakura (her migration token). Rai then **asks Sakura directly** to archive the originals that are no longer read (per her ledger `auth-mediation-ledger.tsv`) | No old-socket traffic for a full day |
| Rollback | Until S3: point the client back at the old socket (the old brokers still run) | n/a |

## Verification (minimal, by the diagrams)

Unit tests with a stand-in `op`, no real 1Password: command/ARGS split; grant/expiry/stopped/cwd decisions; the 42-grant equivalence replay; cache hit/miss and flush; redaction; token states (NoToken -> Ready); identity (seat, peer, contradiction, unit); fork refusal; admin check. One probe run of the child with the stand-in `op` through the host socket. Real 1Password and production are verified at S1/S2 by the checks above.

## Requests to other owners (needed before code)

| To | Needed | Why |
| --- | --- | --- |
| Mika (usage), task on bellteam-dev-added | Add scope `{terminalId:'auth-mediation', purpose:'auth-mediation.op-read'}` to `MODULE_SCOPES` for `credentials.put/erase` and `withResolved` | Token custody (Tronie ruling 4). Today the allowlist has only the Approval Box extension |
| Molly (runtime/integration), task on bellteam-dev-added | Facade and effects (`secrets.*`, `seat.run`, `members.roots`), mount of the seat and host sockets, start/supervision, packaging, seat MCP registration through harness-entries | Parent side of an independent child |
| Molly | **O2:** can `runtime.seat-process` pass an environment to the command without argv or files? If not, add it to the port | MCP run-and-return |
| Owner (task in lane `approval-box` on bellteam-dev-added) | Create the read-only service account on `開発工場・認証仲介` (needs his 1Password sign-in or Mac app approval) | Tronie ruling 1; Sakura cannot do it |
| Sakura (asked directly, no chart task: Owner) | File the secret input card for that token; send the two `policy.json` files at S1 (container `integrations/auth-mediation/policy.json`, main-server `~/.config/bellteam-auth/policy.json`); keep `store` and call `flush` after it | Tronie ruling 1, switch-over |
| Centi | Product test at S1/S2 | Test owner |

## Not in this module

About 90 開発工場 items still read directly by Bot scripts and shared tools (`op read`/`op run`) have no fixed command; the Owner's decision on retiring them is pending (Sakura). The MCP tool could later serve them. Main-server callers still on the old path (kikoeru telemetry, kitepon.dev metrics, ServerManager sm-parent, auction-bot, approval-box admin env, 7 env files) are moved by their owners with Sakura, as today. `file:VAR` and `ssh-key` hand-over are not built.

## Implementation files (built; parent side is Molly's `authmed-parent-side`)

`src/auth-mediation/{core,policy,items,env,redact,identity,service,mcp}.mjs`, `src/auth-mediation-{protocol,ipc,dispatcher,entry}.mjs`, the existing Python client and `auth-admin`, `test/auth-mediation-*.test.mjs`.
