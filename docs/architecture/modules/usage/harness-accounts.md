# Slot-aware official authentication

Owner: Mika. Base main f176b55d; execution's [account contract](../execution/harness-accounts.md) owns slots/limits/rules. This addition implements the existing Owner-authenticated harness-auth routes; Admi owns Web rendering. Molly composes the execution accounts port and public /api/accounts. L-2 source remains held.

## Function map / data flow

```mermaid
flowchart LR
  Web[Owner HTTP harness-auth + optional slot query] --> API[usage HTTP: slot enum outside strict auth input]
  API --> Facade[usage facade: retain parent context; append slot option]
  Facade --> Schema[closed auth method DTO / result validation]
  Schema --> Auth[HarnessAuth sessions and receipts by harness + slot]
  Auth --> Prepare[accounts.prepare claude / selected slot]
  Prepare --> Private[private auth.prepareAccount effect -> parent accounts port]
  Private --> Auth
  Auth --> Native[agent_auth with private configuration_root / same native binding; every prepared slot adds login oauth_token + token_file]
  Native --> Auth
  Auth --> View[public harness / slot / nullable native account_label / unchanged auth]
  Auth --> Login[private auth.listAccounts: login state and label only]
  Login --> Accounts[execution accounts.list]
  Accounts --> Login
  Login --> Auth
  Accounts --> Card[GET api/accounts / client scoped limit and seat rendering]
```

| Contact | Input / result | Contract |
| --- | --- | --- |
| Existing GET /api/harness-auth/claude | optional ?slot=1st or 2nd | no slot=1st; duplicate/invalid slot rejects before native. GET list without harness remains unchanged |
| Existing POST /api/harness-auth/claude/start,input,cancel | same optional query | existing Owner actor boundary and strict binding/prompt_digest/response body unchanged; slot is never inside that body |
| HarnessAuth status/start/cancel | (harness, options={slot?}); HTTP/facade retains existing context position and appends options | legacy callers keep their signature; standalone class also accepts options in its existing ignored context position |
| Remote-terminal login (2026-12-08 ruling, chart remote-terminal-harness-auth-20261208) | optional query `?terminalId=<id>` on GET/POST `/api/harness-auth[/:harness[/start|input|cancel]]`; facade/schema `auth.*` params `{harness, terminalId?}`; HarnessAuth state key `<harness>@<terminalId>` (slot argument `@<id>`); snapshot `{harness, terminalId, auth, reloginSupported?}` | Owner only (internal listener 403 HARNESS_AUTH_OWNER_REQUIRED); `GET /api/harness-auth?terminalId=<id>` (no harness) answers 200 `{harnesses}` with the five CLI rows (HARNESSES order, no `install`, no gemini-web; a row the local list lacks, e.g. antigravity without a local agy, is filled with defaults), while POST or any action without a harness is 400 HARNESS_AUTH_TERMINAL_INVALID; malformed/duplicate/with `?slot=`/install: 400 HARNESS_AUTH_TERMINAL_INVALID, HARNESS_AUTH_TERMINAL_SLOT_CONFLICT. Every harness incl. Claude: the terminal's own official CLI login; no accounts.prepare, no configuration_root/login/token_file, no cwd. Private `auth.call` gains `terminalId` (must equal the root's; Owner actor; a local root never names one). The PARENT resolves `terminals.connection.resolveAuthTarget({terminalId})` -> `{remote, revision, os, aitermVersion}` on EVERY call, sends `remote` to `agent_auth`, skips `client.pin()`, binds each running session_id to the revision it started on: another revision, an unseen session, or a failed resolve -> 409 HARNESS_AUTH_REMOTE_TARGET_CHANGED (nothing sent; HarnessAuth forgets the session) / 503 HARNESS_AUTH_TERMINAL_UNAVAILABLE. Antigravity relogin on a terminal: Aiterm >= 0.70.155 on every OS (`REMOTE_RELOGIN_MIN`, Elegg 2026-12-08; it is Aiterm's own gate, which answers REMOTE_AITERM_TOO_OLD below it; older terminals: 409 HARNESS_AUTH_RELOGIN_UNSUPPORTED; `respond` has no separate pre-check); the auth.call result carries `reloginSupported` for the snapshot. Texts: 5 keys `auth.terminal*` / `auth.removeTerminal` / `auth.remoteTargetChanged` in all 43 locales |
| HarnessAuth remove (Owner 2026-12-06, unified 2026-12-20) | (harness, options={slot?|terminalId?}) for all five harnesses; POST /api/harness-auth/:harness/remove[?terminalId=], Owner actor, facade/service `auth.remove` | ends a running session, then: local Claude -> private `auth.removeAccountLogin` {harness:claude,slot} (execution accounts.removeLogin deletes the slot's token file; result {harness,slot,loggedIn:false}; missing port -> 503 HARNESS_AUTH_ACCOUNTS_UNAVAILABLE); every other harness and every terminal (incl. a terminal's Claude, which uses its own CLI) -> one agent_auth `logout` (aiterm-mcp >= 0.70.153; REMOTE_AITERM_TOO_OLD or an unknown-action refusal: 409 HARNESS_AUTH_LOGOUT_UNSUPPORTED; status failed: 502 HARNESS_AUTH_LOGOUT_FAILED). Answers the snapshot of the signed-out state (blocked). auth.call allows action logout only under auth.remove |
| HarnessAuth gemini-web row (gw06b/gw06c/gw06e, 2026-12-13) | Usage learns the row by PULL, never by bootstrap (a new bootstrap key makes an older usage reject the start; Molly 2026-12-13). `GET /api/harness-auth` (Owner) asks usage method `auth.geminiWebRow` (Owner, params `{}`; result `null` or the row `{id:'gemini-web', name:'Gemini Web', members, startWarning:null, reloginSupported:false, login?}`) which asks the parent one private effect `auth.geminiWebReady` (params `{}` or `{members: true}`, only under that root method; result `{listed: boolean, login: null or {state: 'ready'|'login_required', notice: string|null}, members?: integer}`; usage's own `members.read` map never holds gemini-web (the parent drops it for old-archive compatibility, kept), so usage asks with `{members: true}` and, only then, the parent refreshes its bots registry in `usage-parent-effects.mjs` and adds `members` = the count of `gemini-web` bots. Mixed versions (the parent ships in the Body, usage in its module archive): an older usage asks `{}` and gets the old exact `listed,login`; a parent older than the flag refuses `{members: true}` (`USAGE_IPC_INVALID`/`not_accepted`), usage asks `{}` again and keeps its own count, same pattern as `auth.prepareAccount` `tokenFile`). The parent answers `listed` from its members harness list (`MEMBER_HARNESSES`, the only holder of the `developerAccessAllowed` gate) and `login` from `geminiWebSeat.ready` over the gemini-web members (any `login_required` wins; none → `ready`) through the optional `services.geminiWebReady()` (chart task gw06d, Molly). Not listed, no such function, a parent or usage that does not know the effect/method (`USAGE_EFFECT_INVALID`, `USAGE_INPUT_INVALID`/`not_accepted`) or a failed read: no row (nothing is guessed). The projection `auth` (`HarnessAuth.list()`) never holds the row; usage keeps no developer flag of its own. | no CLI: no `install`, no start/status/input/cancel/remove (`require()` refuses the id, HTTP route ids are `[a-z]+`). The row has no action: the login itself is the Owner's in the right-pane browser (gemini-web README §4) |
| HarnessAuth input | (harness, input, options={slot?}); HTTP/facade appends options after existing context | input checks only selected slot's stored session/receipt; no root from client input |
| auth.prepareAccount private effect | {harness:claude,slot,tokenFile?:true} -> {configurationRoot:absolute path, tokenFile?:absolute path} | tokenFile is returned only when the child asks with tokenFile:true, so an older usage child never sees the extra key; a body older than one-login-per-slot refuses the flag (USAGE_IPC_INVALID, not_accepted) and the child asks once more without it. | only existing auth root methods, same requested harness/slot; parent accounts.prepare owns paths and returns {configurationRoot,history}; usage projects only configurationRoot into the private auth effect. Missing accounts or any non-compatibility preparation error becomes HARNESS_AUTH_ACCOUNTS_UNAVAILABLE/503 with `アカウントの保存場所を用意できませんでした。少し待ってから、もう一度お試しください。`; only 1st with missing accounts or coded HARNESS_AUTH_ACCOUNTS_UNAVAILABLE/EXECUTION_REQUEST_INVALID falls back to native default root. |
| auth.listAccounts private effect | {} -> {harnesses:[{harness:claude,slots:[{slot,loggedIn:boolean or null,label:string or null}]}]} | Claude auth.start/status/input only; project login metadata from public execution accounts.list, without roots/limits/seats/rules. Missing/older capability is an empty list; read failures do not block native auth. |
| agent_auth private call | existing arguments + configuration_root for prepared Claude slot | before each action prepare the selected slot; Aiterm E3 owns root validation and same-session root binding. Roots never appear in public response/SSE/log |
| 2nd login = oauth-token (2026-11-11, Kiro/Centi gap; Aiterm 0.70.20, Elegg) | every Claude 2nd agent_auth action adds `login:"oauth_token"`, `token_file: <prepared 2nd root>/oauth-token` | Aiterm runs `claude setup-token` and, as the seat user, writes the token 0600 to token_file (tmp+fsync+rename); failure/cancel writes nothing. status = that file (regular, non-empty, 0600, own uid), never `.credentials.json`. The token never reaches usage, the receipt, logs or argv. A 2nd receipt without `login:"oauth_token"` (Aiterm < 0.70.20, also a terminal's Aiterm) is refused `HARNESS_AUTH_LOGIN_UNSUPPORTED`/409 and its session is not kept, never a silent `claude auth login`. A 2nd cancel forgets the local session even when native cancel fails, so an old-mode handoff session cannot block a new start. 1st is unchanged. The private auth.call effect accepts the two fields only together, only for a Claude 2nd root call (channel-protocol + parent-effects key list). Execution's "Login per slot" row (Kiro) reads the same file. |
| One login per slot (2026-11-11, Kiro PR #1048; Aiterm 0.70.20+) | every Claude agent_auth action, 1st and 2nd, adds `login:"oauth_token"`, `token_file: prepared.tokenFile` | the path comes only from execution accounts.prepare (`<HOME>/.bellteam-accounts/claude/<slot>/oauth-token`); usage validates it (absolute, no NUL) and never builds it. Compatibility: no accounts port or a coded old-engine prepare on 1st keeps the CLI login without token fields; a prepare without tokenFile (body older than PR #1048) keeps 1st on the CLI login and 2nd on the previous row's root path. The echo check and HARNESS_AUTH_LOGIN_UNSUPPORTED/409 (text names the slot: 1つ目/2つ目) apply to every slot in token mode; a failed native cancel on any Claude slot forgets the local session. The auth.call effect accepts the two fields for any Claude root call. accounts.list signedOutAt is not projected (loggedIn=false already gives the blocked re-login message; projecting it would change the listAccounts shape an older child rejects). |
| Claude public snapshot | {harness,slot,account_label,auth} | auth retains its old keys. account_label is native string or null; cancel returns auth:null/label:null. Non-Claude public response stays unchanged |

The canonical key for 1st remains its existing harness string; Claude 2nd uses claude:2nd. These are a closed representation of the (harness,slot) tuple, not a new account identifier. Existing first-slot private handoffs remain readable. Extend owned session/receipt handoff validation for the second key and nullable label/slot metadata; no credential state is serialized. Exchange/rollback with an active second-slot session requires the receiving usage implementation to support that key; Molly owns compatible module supply ordering. The first-slot old format is kept.

Without an accounts port, default/1st continues the existing native default root; 2nd returns typed unavailable before native issuance, protecting an unintended login to the first root. Installing/injecting the execution port exits that unavailability. A real preparation failure rejects either slot with the normalized unavailable error and never falls back to another root. The coded EXECUTION_REQUEST_INVALID compatibility response also falls back only for 1st. Prepared roots still require an absolute path without NUL. Non-Claude 2nd is invalid; Codex slots are out of scope.

During an open Claude auth session, a blocked native receipt is presented as waiting when that slot still has credentials, retaining the existing login label and unchanged native auth_ui/binding/prompt. Credential evidence is accounts.list loggedIn=true or the last pre-start authenticated receipt; nullable/unavailable account metadata falls back to a private per-slot loggedIn boolean in receipts. An explicit loggedIn=false clears carried evidence once the previous receipt is no longer authenticated. Native authenticated completion keeps its new label and normal close; cancel clears session/receipt evidence. No credentials means blocked, and one slot never borrows evidence or labels from another. The optional private receipt loggedIn boolean survives existing volatile handoff and never enters the public DTO.

Each operation keeps selected-slot sessions separate. cancel/start for 2nd cannot terminate 1st. The existing input binding/native identity/prompt digest and unknown-result non-replay rules remain. Operations are serialized in one queue per (harness, slot|terminal) key; keys are independent. Equal status reads that have not started share one queue entry ([Queue of one key](#queue-of-one-key)). A rejected validation/operation does not poison its queue; later explicit status/cancel/start may proceed. No automatic auth retry or replay is added.

## Queue of one key

`HarnessAuth.change()` runs the entries of one key one after another. `status` adds an entry unless the last entry of that key is a status that has not started; then the caller gets that entry's promise. `start`, `input`, `cancel` and `remove` always add their own entry. So with no change between them a key holds at most one running and one waiting status read, and every answer comes from a read that started after its caller asked, also after an operation outside this queue (`DELETE /api/accounts/claude/:slot/login` calls `accounts.removeLogin` directly). A caller waits for the rest of the current read plus one read. Without the sharing, N equal reads became N `agent_auth` calls in series, and from about 7 the last one passed the 60 s usage IPC limit (production, 2026-12-31).

| Last entry of the key | Event | Next |
| --- | --- | --- |
| none | status | status, waiting (starts at once); the caller owns it |
| none | change (start / input / cancel / remove) | change entry |
| status, waiting | status | unchanged; the caller joins and gets the same snapshot or the same error |
| status, running | status | new status entry, waiting, behind the read |
| status, waiting | it starts | status, running |
| status (waiting or running) | change | change entry appended behind the read |
| status, running | the read settles (success or failure) | none; the next status reads anew |
| change | status | new status entry behind the change |
| change | change | change entry appended |
| change | that last change settles (success or failure) | none |
| any | an entry settles while others are behind it | the next one starts; a failure does not stop the queue |
| any | usage process exit or restart | none (memory only, never in a handoff) |

```mermaid
stateDiagram-v2
  [*] --> Waiting: status, key idle or tail is a change or a running read
  Waiting --> Waiting: status joins
  Waiting --> Running: its turn
  Running --> [*]: read succeeds or fails
  Waiting --> [*]: usage process exit
  Running --> [*]: usage process exit
```

- **The 60 s limit ends one caller's wait, not the shared read.** Each caller's deadline counts from its own root call. A first caller that times out or leaves does not end its root: the parent keeps that root's authority until the real request completes (`createUsageAssembly` `start`), so the `auth.call` / `auth.listAccounts` / `auth.prepareAccount` effects of the shared read stay under the first caller's root. A joiner that came later still gets the result if it arrives within the joiner's own deadline, otherwise it gets its own timeout.
- **Self-exit.** The entry leaves the queue when the read settles. A read is a few effects in a row, and each ends by the child's own 60 s limit per effect (`src/module-ipc.mjs`). No lifetime, cache, new timeout or longer limit is added.
- **Joiners do not retry.** A failed shared read answers every joiner with that error; the next status reads anew. Joiners run no effect of their own and do not take the read over.
- **Which callers share.** Callers of `HarnessAuth.status` of the same key: the answer depends only on the key. Setup reads do not share with each other, because `Onboarding.change()` runs them in series before HarnessAuth; only a Settings read can meet one of them.

## Impact and minimal checks

Owned code: HarnessAuth; usage HTTP/facade/process schema/result/handoff; closed private effects schema and parent-effects dispatch (usage module source). Public /api/accounts and parent fallback/accounts injection are Molly-owned; native E3 and execution selection/limits stay with their owners. Add execution.accounts dependency to module.json and regenerate the overall function map. Product source and this function/DFD ship together.

Own checks cover synthetic per-slot root/action isolation, wrong-slot input rejection before native, unavailable default compatibility, query routing with strict body/context retained, closed effect/result/handoff compatibility and nullable native label. Existing native/execution/client checks are inherited; no real login, credentials, CLI settings, production or quota use.

## Unified driver, live terminal and uniform management (Owner GO 2026-12-20, chart auth-unification-live-pty-20261220)

```mermaid
flowchart LR
  Client[4 OS clients] --> Setup[/api/setup, /api/setup/auth/input/]
  Client --> Settings[/api/harness-auth/:h?slot|terminalId/]
  Setup --> Onb[Onboarding: setup state only]
  Onb --> Auth[HarnessAuth: the one driver, HARNESS_KIND table]
  Settings --> Auth
  Auth -->|auth.call: start status input respond cancel logout| Aiterm[Aiterm agent_auth]
  Auth -->|auth.prepareAccount / listAccounts / removeAccountLogin| Accounts[execution accounts]
  Aiterm -->|receipt + terminal screen redacted| Auth
```

| Contact | Contract |
| --- | --- |
| One driver | Onboarding holds only harness, guideBotId, started, complete and the persisted session id; status/start/input/cancel are HarnessAuth calls on the '1st' login of the chosen AI (same Claude oauth_token slot flow as Settings). Setup roots may use auth.prepareAccount/listAccounts/auth.call for the '1st' slot only; they never name a terminal or a relogin. `HARNESS_KIND` (onboarding.mjs) is the one id -> Aiterm kind table; `HARNESS` is its four non-Antigravity entries (control-time probe, usageKnownHarness) |
| Antigravity in select_harness | `harnesses[]` gains `antigravity` (with its dedicated-Google-account `startWarning`) only while `cli.view('antigravity')` exists; Owner GET /api/setup asks `harnessAuth.prepareAntigravity` once while the phase is select_harness. `select('antigravity')` starts a plain login (no relogin); an Antigravity choice stored before the guide conversation still reads as no choice after a restart (agy is not probed yet) |
| Live terminal | snapshot `auth.terminal` = Aiterm's `{screen,cols,rows,seq,alive,redacted}` (redacted in Aiterm), present only when Aiterm sends it; never in a handoff (services.mjs receiptKeys) and never persisted. Older clients ignore it; `auth_ui` stays |
| Live input | POST .../input (and /api/setup/auth/input) body `{session_id,text,submit?}` XOR `{session_id,key}`, key in Enter Up Down Left Right Escape Tab Backspace Ctrl+C Space, text 1..8192 without control characters; the running session id is the only gate (another id: 409 AUTH_RESPONSE_NOT_ISSUED, nothing sent; wrong shape: 409 AUTH_RESPONSE_INVALID). The legacy `{binding,prompt_digest,response}` body is unchanged. Private `auth.call` action `input` carries session_id + text/submit or key under auth.input / onboarding.input only; text/submit/key on any other action is refused |
| Self-exit | `settle()`: authenticated closes the terminal; status failed, or blocked without a session id (Aiterm's 15 min idle / 60 min cap sweep, pane gone) forgets the session id (Running -> Idle). Onboarding persists the id Aiterm still holds and clears it with it; a restart re-adopts it and the next status reads the truth |
| removable / startWarning | list rows: `removable` = this body can sign the AI out (Claude: accounts.removeLogin present); snapshots: `removable` = authenticated and removable, `startWarning` = Antigravity's account notice always, Codex's destructive notice unless Aiterm's `relogin_safety` (cached from start/status receipts, Aiterm >= 0.70.183) says non_destructive. Grok has no warning (non-destructive on abort, verified 1.0.106). Body-first rollout: the new keys are widened in process-results before a usage child sends them |

State (per key harness | claude:2nd | harness@terminalId): Idle -start-> Running; Running -input-> Running; Running -status(authenticated)-> Authenticated (terminal closed); Running -status(failed | blocked, no session)-> Idle (session forgotten, final receipt returned once); any -cancel-> Idle; any -remove-> signed out; process restart -> Idle for Settings, re-adopted for setup.

## Setup login when the slot already works

The setup login passes `relogin: false`: a working login is never restarted. Claude's token mode (`login: "oauth_token"`) makes Aiterm `start` run `claude setup-token` without looking at the token file, so HarnessAuth asks `status` first. A usage half older than its parent may have `status` refused under the setup roots; it then starts the login as before.

### Setup login: functions

```mermaid
flowchart LR
  Onb[Onboarding.select / install] -->|start relogin:false| Auth[HarnessAuth.start]
  Auth --> Status[Aiterm agent_auth status]
  Auth --> Start[Aiterm agent_auth start]
```

### Setup login: data flow

```mermaid
flowchart LR
  Token[(slot oauth-token)] --> Status[Aiterm status]
  Status -->|authenticated| Receipt[setup auth: authenticated, no session]
  Status -->|anything else| Start[Aiterm start] --> Card[setup auth: sign-in card]
```

### Setup login: state

```mermaid
stateDiagram-v2
  [*] --> Checking: start relogin false, Claude
  Checking --> Authenticated: status authenticated
  Checking --> Running: not authenticated, or status fails
  Running --> Authenticated: status authenticated
  Running --> [*]: cancel / failed
  Authenticated --> [*]
```
