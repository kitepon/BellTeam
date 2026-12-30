# Harness accounts: 1st/2nd slots, limit failover and return

Owner: Kiro (execution). Requested by the Owner via Trony, 2026-11-08 20:1x JST. Status: implemented (execution #674); one login per slot designed 2026-11-11 (this revision). Limit-driven only (Owner ruling 2026-11-09 06:3x JST via Trony): there are no preference rules and no 「Fableを2ndアカウントで使う」 switch.
The account registry manages Claude slots. When both slots are confirmed limited, the Execution launch policy can temporarily use an eligible target from the shared Usage settings.

Names in every UI and contract: 「1stアカウント」 (`slot: '1st'`, primary) and 「2ndアカウント」 (`slot: '2nd'`, fallback). No e-mail address is hard-coded. The Owner logs each slot in once from the app.

One login per slot (Trony request 2026-11-11, Owner: 「何度も何度もログインしてる気がするけど何で？」; the Owner's Google password change signed out the host logins on rabbit and the Mac): a slot's only login is its token file, written by the app card. It serves every seat of that slot in the container and on every Owner terminal, 1st and 2nd alike. No host login is needed. A login can be lost at any time; one new login of that slot in the app is enough for every seat (Signed out and renewal below).

## Function map

| Function | Owner | Public contact |
| --- | --- | --- |
| Slot registry: harness × slot → config root, login label, limit state | execution (this doc) | `accounts.list()`, `transport.seatAccount(botId)` |
| Slot directory preparation (shared history, separate credentials, the 1st root's first-run acknowledgement) | execution | inside `accounts.prepare(harness, slot)`; called before login and before a launch |
| MCP registration in each slot's `.claude.json` | execution, reusing `mergeMcpConfig` of harness-config | same writer, one more target path per prepared slot |
| Login per slot | usage (Mika) HarnessAuth → Aiterm `agent_auth` | HarnessAuth `start/input/status/cancel(harness, {slot})`. Every slot (1st and 2nd): Aiterm `agent_auth` with `login: "oauth_token"` + `token_file` = `accounts.prepare(...).tokenFile` = `$BELLTEAM_HOME/.bellteam-accounts/claude/<slot>/oauth-token` (Aiterm ≥ 0.70.20 runs `claude setup-token` and writes that file as the seat user, 0600; #1030; it accepts only this path form). The launch side only reads that file (Login per slot row below) |
| Limit detection | execution | wait result (trigger) + usage reading (reset time) |
| Provider-account limit (Antigravity) | execution (this doc, [section](#provider-account-limits-antigravity-2026-12-04)) | write `accounts.recordLimit({harness, slot:'1st', model, quotaGroup, resetAt, text})`, read `accounts.limitFor(harness, slot, model)`, clear `accounts.resetLimits(slot, observedLimits, harness)`; routing only in `transport.accountFallback(bot)` |
| Reflect an upstream reset | execution, called by Integration after Owner authentication | `accounts.resetLimits(slot, observedLimits, harness = 'claude')` (see the [HTTP contract](../integration/README.md#account-limit-reset) for supported harnesses): compare each observed scope and limit ID on the selected account slot inside the serialized write; return cleared scopes and the remaining limits for that slot. |
| Signed-out detection and renewal | execution | wait result `failure.category:'authentication'` (E6) is only the trigger: the slot is signed out only when its own token is rejected by the API (token probe, below) at its current mtime. Exits: the token file changes, a seat on that same token finishes a turn after the mark, or the token probe accepts the token (10-minute re-read; needs no seat on the slot) |
| Slot selection at launch / model change | execution | launch option `claudeLogin` (the slot, every slot, every launch incl. resume and fork); the seat-side launcher puts that slot's token into the CLI env |
| Failover after a limit, return after reset | execution | the account review moves the session pointer at a turn boundary; the next delivery launches it. The existing keyed capacity continuation can start the interrupted work once. |
| Temporary provider selection | execution | Opus → `gpt-6.2-sol` high, Sonnet → `gpt-6.2-sol` medium, Fable → `gpt-6.2-astra` and Haiku → `gpt-6.1-terra` at their saved efforts, via the existing `agent_launch` port when both Claude slots have confirmed limits for that model. |
| Ordinary delivery to a limit-held member | execution | `dispatch` asks `limitHeldBoundary` (Aiterm `limit_end`: last turn cut by a limit, `continued:false`, no later input) when the seat reads busy or unobservable. It cancels armed holds once (`cancelLimitHolds`, shared with `recoverMember`), then `switchAccount` selects the temporary provider and the original input is sent once to the new seat. The accepted input is recorded after `limit_end.at`, so no keyed continuation follows. A bound recovered execution (`job.execution`) keeps its seat. |
| Account-card data and slot-aware login contacts | usage (Mika) | typed auth/account-card data built from `accounts.list()` |
| Routes, private port injection, SSE, Bot DTO | Molly | `accounts.list` route, `account` in Bot items, SSE topic `settings` |
| Rendering: card rows, banner, member card | Admi (Web), Apple and Windows owners | the data contacts above |
| Per-seat config root on launch, resume and auth | Aiterm (Elegg) | E1–E3 below |
| **Claude Code private interfaces — third-party, UNOFFICIAL dependency** (bd15, Owner 2026-11-14: Claude Code offers no contracted interface for these facts) | execution only: `seatFiles` ops `prepare` / `label` / `usage` and the label stamp in `src/harness-accounts.mjs` (`EXECUTION_FILES` only) | Reads: the `~/.claude` entries it links into a slot root (`prepare`), `<root>/.credentials.json` (access token, mtime), `GET https://api.anthropic.com/api/oauth/profile` and `/api/oauth/usage` (as `claude-code`). Every other part — usage card / HarnessAuth (Mika), HTTP routes and SSE (Molly), Web / Apple / Windows clients — uses only this module's own outputs: `accounts.list()` (label, limits, `allLimited`), `accounts.prepare()` (`configurationRoot`), `accounts.json`. If a Claude Code release changes one of them, only these ops fail: label → null (card shows no e-mail), usage → `ACCOUNT_USAGE_UNAVAILABLE` (reset time null; the limit text, the 10-minute re-read and the successful-turn exit still return the slot), prepare → `ACCOUNT_ROOT_UNAVAILABLE` (that card login fails visibly) |

## Data flow

```mermaid
flowchart TD
  Owner[Owner: 設定 → AIの認証 → Claude → 1st/2ndアカウント → ログイン] --> Auth[Mika HarnessAuth slot]
  Auth -->|accounts.prepare → tokenFile of slot| AitermAuth[Aiterm agent_auth login:oauth_token: claude setup-token]
  AitermAuth --> Token[(.bellteam-accounts/claude/slot/oauth-token 0600, seat user — the slot's only login)]
  Token -->|presence + mtime| LoggedIn[loggedIn: token present and not signed out at this mtime; 1st without token = not logged in (the card shows ログイン)]
  LoggedIn --> Select
  Registry[(execution accounts.json: limit state + signed-out slots + seat slots, no secrets)] --> Select
  Bot[Bot model / harness → model scope; launch or model change] --> Select[Select slot among logged-in slots: 1st unless limited → 2nd → earliest reset; none logged in → 1st]
  Select -->|claudeLogin: slot -> seat launcher reads that token, CLAUDE_CODE_OAUTH_TOKEN in the CLI env; same 1st root; container and Owner terminals| Launch[Aiterm launch / resume E7]
  Launch --> Seat[Claude seat]
  Seat --> AuthFail[wait failure.category authentication E6]
  AuthFail -->|token probe: GET /v1/models with the slot token, seat user| Probe{401 rejected?}
  Probe -->|yes| SignedOut[mark slot signed out at the token's mtime + seat]
  Probe -->|no: 200 or not reached| RenewSeat[renew only the failed seat, slot stays usable]
  SignedOut --> Registry
  SignedOut --> Failover
  Token -->|new mtime: a new login, or the probe accepts the token, seen by the 10-min re-read; a new mtime also by list| Renew[clear signed-out entry; its seats get a new seat at next idle boundary]
  Seat -->|turn done after the mark, launched on the same slot with the same token mtime| Proven[clear signed-out entry: the token works]
  Proven --> Registry
  Seat --> Wait[wait result rate_limited / failure.category rate_limited, incl. E5 rate_limit API-error records + the seat's limit text]
  Wait --> Parse[parse scope and reset time from the limit text]
  Parse --> Mark[mark slot × scope limited until resetAt]
  Parse -->|text has no time| Usage[usage reading with that slot's token, in process: row of the same scope]
  Usage -.->|UNOFFICIAL third-party: .credentials.json token + GET /api/oauth/usage (Claude Code private), execution seatFiles only| ClaudePrivate[(Claude Code private endpoints/files)]
  Label[accounts.list label] -.->|UNOFFICIAL: .credentials.json token + GET /api/oauth/profile, execution seatFiles only| ClaudePrivate
  Auth -.->|accounts.prepare: UNOFFICIAL link copy of ~/.claude into the slot root, execution seatFiles only| ClaudePrivate
  Usage -->|resets_at| Mark
  Mark --> Registry
  Seat --> End[Aiterm pty_list limit end per seat: last_input_at, limit_end at / continued / hold armed|cancelled; the turn is closed, its watch ends]
  Seat --> Words[self-started turn: limit error word in its interim words] --> Parse
  End --> Recover[account recovery when a usable slot is free for the model: pty_key Escape once on each armed hold of the member]
  Recover -->|no seat still armed, last turn limit_end not continued, no recorded input after it| Failover[ONE continuation on the free slot: the seat is renamed to that slot when the member is on another one and the continuation's delivery launches it; old seats left as they are, holds cancelled; closed only by member DELETE]
  Recover -->|last turn continued, an input recorded after the limit end, or no limit end| Done[no message]
  Accepted[delivery accepted by Aiterm, any member input incl. the continuation; time taken before typing] --> Seen[engine memory: visible to recovery at once] --> Recover
  Seen --> Inputs[registry inputs, serialized write; a failed write is logged and rewritten with the next input] --> Recover
  Mark --> Idle[other running seats on that slot whose model is in the scope: renamed at their next idle boundary; the next delivery launches the new seat]
  Clock[timer at resetAt / usage below limit / successful turn when resetAt unknown] --> Return[slot × scope available]
  Owner -->|Confirm upstream quota reset for one Claude slot| Reset[Owner-authenticated Integration caller]
  List -->|Observed scope and limitId| Reset
  Reset -->|accounts.resetLimits selected slot and observations| Compare[Compare current observations inside registry write]
  Compare -->|Persist matched removals only| Registry
  Compare -->|After commit: existing accounts change and review| Return
  Return --> Recover
  Return --> Back[seats whose effective slot is now the 1st: switch back at next idle boundary]
  Registry --> List[accounts.list / seatAccount] --> UI[settings card, member card, both-limited banner]
```

## Shared rate-limit fallback

| Function | Public input and effect |
| --- | --- |
| Home quota and recovery | Preserve Claude's existing 1st/2nd selection and account-review timers. Start a fallback incident only when every logged-in (usable) slot has a confirmed matching limit (`bothLimited`, async; a signed-out or token-less slot is skipped, as in `resolveSlot`; no usable slot: no fallback). Return to home when the account registry reports a usable slot, at the existing idle turn boundary. |
| Shared order | Read `continuation.rateLimitFallback()` from the [Usage settings port](../usage/rate-limit-fallback.md#public-contract). Home matches exact harness/model and optional exact effort. A missing home effort matches any. The shared contract remains at most 10 patterns of 1–5 steps. Snapshot the matching ordered steps for this incident, select the next distinct configured step, and advance forward when the active step is exhausted. While the home model is still limited and the active fallback remains usable, a registry review or ordinary delivery can move the seat pointer to the first earlier eligible step in the active order at an idle boundary. The move leaves active turns and pending child deliveries alone, and the next delivery launches the recovered step on demand. Changes to the saved order take effect on the next normal delivery at an idle boundary. A cleared or unreadable setting leaves the active order in effect. The same selection works for all five harnesses in Usage settings. A repeated selection (including the home) and an exhausted tail do not loop. |
| Home quota (Antigravity account) | The Antigravity individual quota (`antigravity_acp`, `group: 'individual'`, Aiterm `0.70.146`) belongs to the account, not to a Bot or a session. A bound result of that kind from any Antigravity seat (a home or a fallback step) is recorded once in the [account registry](#provider-account-limits-antigravity-2026-12-04) as a limit of the `antigravity` account until the result's `reset_at` (else one hour). While the registry holds an unexpired limit, `accountFallback` answers the saved pattern's fallback for every Bot whose saved home harness is `antigravity`, so a delivery starts on the fallback without a call to the home. The pointer returns home at the next idle delivery after the limit is gone (expired or reset by the Owner). No per-session `until`, no second store. |
| Provider evidence | Claude's account registry supplies start and home recovery. Bound `codex_rollout`, `grok_acp` free allowance and Cursor `cursor_transcript` or `cursor_acp` exhaustion enter the shared registry on the Owner account domain; a later dispatch skips the matching pool. A bound Antigravity machine `antigravity_acp` result records either `third_party` (`third_party_quota_reached`, Aiterm 0.70.139) or `individual` (`individual_quota_reached`, Aiterm 0.70.146) in the shared account registry. The third-party limit skips non-Gemini steps and the individual account limit applies to all Antigravity steps. Launch, harness, vendor session and single outstanding input must match. Use the local pinned client or the exact explicit remote route. Generic 429, unbound CLI results, and terminal-bound routes without that metadata do not advance. |
| Temporary seat | Persist the home and selected index under the new session name in Execution's runtime launch records before moving the session pointer. Keep the member's saved harness, model, effort and speed. Wake the reserved target on demand and preserve its model and effort across engine replacement. Native histories stay with their provider. Throughline supplies the handoff. |
| Screen and fork | Classify the current temporary session from its launch record when its harness differs from the saved home. ACP screen reads use observation. ACP forks return the existing typed 409 before native launch. |
| Delivery | Preserve the existing keyed Claude limit-end continuation, including armed hold handling. An uncertain or stale completion cannot advance the session or repeat a turn. A bound terminal limit on a selected fallback moves the pointer to the next eligible step and enqueues one continuation. When the order is exhausted the pointer returns home and the chain ends. Later deliveries enter the existing rate-limit wait while all matching accounts remain limited. |

```mermaid
flowchart LR
  Limit[Claude terminal usage signal] --> Slots[Existing account priority and limits]
  Slots -->|Usable same-harness slot| Account[Existing Claude slot switch]
  Slots -->|Both scopes confirmed limited| Match[Match the saved home]
  Usage[Shared Usage settings] --> Match
  Match --> Ordered[Select next distinct configured step]
  Ordinary[Ordinary delivery at an idle boundary] -->|Saved order changed| Match
  Review[Registry review or delivery] -->|Earlier step clears in the active order| Recovered[Select first earlier eligible step]
  Recovered --> Record
  Ordered --> Record[Persist fallback on new Execution session]
  Record --> Pointer[Move session pointer at idle boundary]
  Pointer --> Wake[Existing on-demand launch and delivery]
  Pointer --> Badge[seatFallback projection and bots change event]
  Pointer --> Seat[Current session launch record]
  Seat -->|ACP harness| Observe[Screen observes and fork refuses before launch]
  Wake --> Evidence[Bound terminal evidence and matching receiver session metadata]
  Evidence -->|Bound quota: record in the account registry| Match
  Evidence -->|Fallback turn stopped| Advance[Advance to the next eligible step or return home]
  Advance -->|Next step| Continued[Queue one continuation on the normal delivery path]
  Advance -->|Exhausted order| HomePointer[Return the pointer home and end this chain]
  Pointer -->|Non-Claude home until passed| Home
  Evidence -->|Confirmed terminal exhaustion| Eligible[Apply confirmed provider quota scope]
  Eligible --> Ordered
  Slots -->|Original scope has a usable slot again| Home[Return to saved home at idle boundary]
  Home --> Pointer
```

The additive waiter field requires a matching Aiterm runtime. Claude records by credential slot and model scope. Antigravity records bound individual and third-party results. Codex rollout and Grok ACP free-allowance exhaustion record the shared one-slot account; Cursor transcript and ACP evidence (ACP source supported from Aiterm 0.70.158) record generic account exhaustion or the reported Other Models pool for the failing model. The Cursor waiter does not identify which other models share that pool, so the model-scoped row applies to all members using the observed model. Generic throttles and observations without bound terminal quota evidence do not enter the registry.

Existing temporary Codex session names remain recognizable for active-seat history and strict recovery. A new fallback is always selected from shared settings. Membership changes do not inherit a pattern pinned to a different home.

## Provider account limits (Antigravity, 2026-12-04)

Owner 2026-12-04 19:13-19:16 JST (via Trony): 「アカウントごとにレートリミットを記録しているのはClaudeが1stと2ndの切り替えの時に既にやってるよね。同じだよ。」 and a reset button for a limit the vendor lifted early. Fact that started it: 38 Bots run home `antigravity`, one Google account carries the individual quota, yet the incident and its end were per Bot session, so every other Bot first called the exhausted account.

**One source of truth: this registry** (`accounts.json`, the store that already holds Claude's 1st/2nd limits). Claude has `1st` and `2nd`; Antigravity, Codex, Grok and Cursor each use `1st` on the Owner account domain. A limit row is the existing shape `{harness, slot, scope, scopeConfirmed, since, limitId, resetAt, resetSource, text}`; for `antigravity` it is always `slot: '1st'`, `scope: 'all'` for the individual account limit (including existing rows), `scope: 'third_party'` for the Antigravity third-party pool, `resetSource: 'provider'` (the result's `reset_at`) or `'assumed'` (no `reset_at`: one hour after `since`). Codex and Grok use `scope: 'all'`; Cursor uses `'all'` or `'other_models:<model>'` for model-bound Other Models evidence. For Codex a timezone-qualified reset in the bound quota message can supply the reset time if the waiter lacks a structured value. The same `arm` timer clears each row at `resetAt`; the same load filter keeps it across restarts. Nothing else stores or copies a limit: the old per-Bot `homeQuota` map and the fallback plan's `until` are removed.

| Function | Owner | Public contact (the only ones) |
| --- | --- | --- |
| Record a limit | execution | `accounts.recordLimit({ harness, slot: '1st', model, quotaGroup, resetAt, text })` (a Claude call keeps `{harness:'claude', slot, model, text}`); called by `transport` when a bound shared-provider result ends a turn (`startHomeFallback` for a home, `advanceFallback` for a fallback step) |
| Read a limit | execution | `accounts.limitFor(harness, slot, model)`; a row counts while `resetAt` is in the future; read only by `transport.accountFallback` (routing) and `accounts.list()` (display) |
| Clear a limit | execution | `accounts.resetLimits(slot, observedLimits, harness)`: the one public clear (Claude slot or a shared-provider account), compare-and-remove inside the serialized write |
| Route a delivery: home or fallback | execution | `transport.accountFallback(bot)`, the one place that decides; `dispatch` asks it at every delivery |
| Show / clear from the apps | Integration (Molly) → clients | [Account limit reset HTTP contract](../integration/README.md#account-limit-reset) defines the legacy and exact-scope views and reset requests. Integration reads and clears limits through the execution `accounts` port. |

```mermaid
flowchart LR
  subgraph Execution
    Evidence[bound provider quota result<br/>from a home or a fallback step] -->|recordLimit provider/1st, reset time or +1 h| Registry[(account registry: Claude slots and provider quota scopes)]
    Timer[arm timer at resetAt] -->|clear| Registry
    Registry -->|limitFor| Route["transport.accountFallback(bot): the one routing decision"]
    Dispatch[dispatch: every delivery] --> Route
    Registry -->|reset or expiry| Review[Review active fallback seats]
    Review --> Route
    Route -->|"Claude home: both slots limited / Antigravity model: quota limited"| Fallback[configured fallback of the saved pattern]
    Route -->|"no applicable unexpired limit"| Home[saved home]
    Fallback --> Pointer[switchAccount: move the session pointer at an idle boundary, then seatFallback and a bots change event]
    Home --> Pointer
    Registry -->|list| List["accounts.list()"]
    Route --> Eligibility["knownLimit: confirmed live limits for effective Claude slots"]
    Eligibility --> List
    Reset["accounts.resetLimits(slot, observedLimits, harness)"] -->|compare-and-remove| Registry
  end
  subgraph Integration
    Route2["src/http-accounts-api.mjs (Molly)<br/>GET /api/accounts · POST /api/accounts/:harness/:slot/limits/reset (Owner only)"] --> List
    Route2 --> Reset
  end
  subgraph Clients
    Apps["Apple · Windows · Linux · Android settings: AI auth/switch"] -->|HTTP only| Route2
  end
```

```mermaid
stateDiagram-v2
  [*] --> none
  none --> limited: recordLimit (bound individual or third-party result): until = reset_at, else since + 1 h
  limited --> limited: another bound result while limited: the row is replaced (new limitId, later until)
  limited --> none: timer at resetAt (expired)
  limited --> none: Owner reset (observed limitId matches)
  none --> none: Owner reset with a stale or repeated observation (no-op)
```

```mermaid
stateDiagram-v2
  [*] --> Home
  Home --> Fallback: a delivery arrives while its model matches a live account or third-party limit
  Home --> Fallback: the home turn ends on a bound account or third-party result: record, move the pointer, the continuation re-inputs the text once
  Fallback --> Fallback: later deliveries while the limit lasts
  Fallback --> BoundaryWait: next provider selectable while the old seat is busy
  BoundaryWait --> Fallback: receipt retries after two seconds and the idle check permits a move
  Fallback --> Home: next idle delivery after the limit is none (expired or reset)
  Home --> Fallback: that one home try ends on a bound account or third-party result again: record again, the delivery goes to the fallback (continuation as above)
```

Routing contract: `accounts.limitFor('antigravity', '1st', model)` includes the account-wide row for all models and the third-party row only for non-Gemini models. Each row has its own timer and compare-and-clear scope, and existing account-wide rows remain readable. For every member on the shared account, `accountFallback` checks both the saved home and the current fallback step before dispatch; `nextFallback` skips limited steps and keeps Gemini eligible while only the third-party pool is exhausted. Existing idle-boundary moves select the next eligible step without provider input to the limited seat; if an alternative is selectable but the seat is still busy, dispatch answers the existing `BOT_RATE_LIMIT_WAIT` with a two-second retry (or an earlier known reset). The receipt checks the idle boundary again on that retry. When every candidate is limited, the receipt uses the provider reset or the existing account-change release. Accepted work on an existing turn is left running. Routing on a separate remote account uses its own quota evidence; the shared registry does not place holds on it.

Owner split: the registry and the `accounts` port (record, read, clear, list) are execution's; the route file `src/http-accounts-api.mjs` and the `GET`/`POST` shape are Molly's (Owner authentication, 404 for a body without `accounts`); the clients' rows and reset button follow [the HTTP contract](../integration/README.md#account-limit-reset). Re-inputting the original text needs nothing from the conversation `history` port: the failed delivery's own queue info (`message`, `from`, `fromName`) is what execution already holds ([capacity-continuation](capacity-continuation.md#continuation-with-the-original-text)).

Self-exit of the guard (a limit is a guard): it ends at `resetAt` by timer (a restart re-arms it from the registry) or by the Owner's reset; a lost `reset_at` is one hour. Named protection: calling an exhausted account for every Bot.

## Storage

| Item | Place | Notes |
| --- | --- | --- |
| 1st slot root | `$BELLTEAM_HOME/.claude` with `CLAUDE_CONFIG_DIR` unset | the config/history root of every seat; since one login per slot it is not the login of a seat that has a 1st token (its `.credentials.json` stays for the usage reading and the label; it never makes the 1st logged in: it can be present and expired, 2026-11-11) |
| 2nd slot root (login card and usage reading only) | `$BELLTEAM_HOME/.bellteam-accounts/claude/2nd/` (0711; `.bellteam-accounts/` and its `claude/` also 0711) | Used by HarnessAuth `?slot=2nd` and the usage reading under `CLAUDE_CONFIG_DIR` set to this path. Seats never run with it since 2026-11-09 (login-only, Login per slot row); it also holds the seats' `oauth-token`. Owned by the seat user; 0711 lets the engine `lstat` known names inside. |
| Credentials | `<root>/.credentials.json` (0600) | written and refreshed only by the official CLI. Only the seat-user helper reads the token, for the usage reading; it returns the usage rows only. The token is never logged, never returned, and never put in env or argv |
| Login per slot | `$BELLTEAM_HOME/.bellteam-accounts/claude/<slot>/oauth-token` (seat user, 0600) for every slot (`1st/` and `2nd/`), a long-lived `claude setup-token` token of that slot's account, written only by that slot's login card (function map row). `1st/` holds only this file; it is not a config root | Only the login passed to the CLI differs (Owner 2026-11-09 09:2x JST, the promise from the start). Every seat runs on the 1st root with the 1st config and gets its slot's `CLAUDE_CODE_OAUTH_TOKEN` in its env, in the container and on every Owner terminal (remote-seat private env; a non-Owner terminal keeps its own login, Owner ruling); nothing else differs: no `CLAUDE_CONFIG_DIR`, no `configuration_root`, no copy, no links. The token is read only by the seat-side launcher (`run-seat-aiterm-launch.mjs`, seat user) through `accountLoginEnvironment`; the engine passes only the slot name. A missing or malformed 2nd token fails that launch (`ACCOUNT_LOGIN_UNAVAILABLE`); selection never picks a slot without its token. Legacy 1st: while `1st/oauth-token` does not exist yet, the 1st launches without the variable (the container root's own login; on a terminal the host's own login, as before) when selection falls back to it because no slot is usable; it is not logged in (`loggedIn` reads only the slot's token, never the root's `.credentials.json`). It ends with the Owner's first 1st login in the card; nothing else uses it. At rest the token is also in Aiterm's own resume recipe of that seat (seat user, 0600), the same protection as the CLI's credentials file; E7 replaces it at each resume. |
| 2nd root folder | `$BELLTEAM_HOME/.bellteam-accounts/claude/2nd/` | holds the 2nd `oauth-token`; seats no longer use it as a config root. Its older contents (own `.claude.json`, links from #754, `.credentials.json` of the earlier OAuth login) stay untouched; HarnessAuth/usage may still prepare it, which changes no seat. |
| Registry | `/srv/bellteam/state/harness-accounts.json`, schema `bellteam.harness-accounts.v1` (a `rules` key from before 2026-11-09 is ignored on load and dropped at the next write) | `{ seats:{botId: slot}, limits:[{harness, slot, scope, since, limitId?, resetAt|null, resetSource:'message'|'usage'|null, text}], signedOut:[{harness, slot, since, stamp, seats:[botId], text}] }`; one entry per limited (slot, scope); an absent entry means available. `logins:{botId: stamp|null}`: the token mtime the seat's last launch or resume carried (null: legacy 1st), written with `seats` by every fresh launch, account switch and E7 resume. `signedOut:[{harness, slot, since, stamp, text}]`: one entry per slot whose token failed authentication at that mtime (a failure is checked against the seat's `logins` stamp: an older one is `stale`). `renew:[botId]`: members whose seat failed on its login and needs a new seat on a logged-in slot; removed by that seat's next recorded launch. `stops:{botId: ISO}`: the member's last stop (a limit end before it gets no continuation). `resumed:{botId:{at, deliveryId|null}}`: the one-continuation intent and claim ("One continuation" below). A `pending` key from execution dc4b63be/eb8c94a5 is ignored on load and dropped at the next write (the continuation is derived from Aiterm's limit end instead). Every change is computed from the current state inside the serialized write (two timers firing at one `resetAt` must not restore each other's entries, production 2026-11-11 22:25 JST). `scope` is `'all'` or a model family (`'fable'`, `'opus'`, `'sonnet'`, `'haiku'`). `text` is the limit line the CLI showed (no secrets). No secrets |

### Member DELETE closes every seat of the member (Trony ruling 2026-11-11)

`transport.stop(bot, version, { allSessions: true })`, called only by member deletion (`startMemberRemoval`), does not wait for the running turn: like an explicit restart (`retireSeatWork`) it advances the stop generation, waits only for issued launch/configure RPCs (a wake counts only once its `agent_launch` was issued, `BotSessionState.launchIssued`; a wake stuck before that RPC never blocks the restart or the delete, and a delivery job that the restart/stop marked stopped while it waits on such a wake ends as `BOT_STOPPED` through `untilJobStopped` (no receipt, no resend), so the seat's FIFO moves on), closes the current session and, once Aiterm confirms that close, ends the old deliveries and watch (a turn that never ends, such as Claude's first-run screen on a logged-out seat, kept the member undeletable and its queue item running: lab 2026-11-12, bot-2f66c4a2). It then closes every other live session of the member on every terminal: the 1st seat left by an account move and any earlier `<id>-<slot>-<time>` seat. Sources: remote seats from `execution-runtime-launches.json` entries whose `botId` is the member; local seats from `pty_list` rows named `<id>` or `<id>-…`. Each is closed with `pty_close` through the same routed client (a remote close also revokes that seat's credential). A seat that is already gone, or whose close fails, is logged (`BellTeam delete: seat not closed`) and does not stop the deletion; its exit is Aiterm's idle clock. Account moves, restart and configuration stops keep the 11-09 ruling (current session only); a seat an account move left closes once quiet ("Old seat exit" below).

### Identity (production regression 2026-11-08 22:0x JST)

The execution engine runs in the parent as the server user (`bellteam-server`, uid 1001). `$BELLTEAM_HOME` (`/home/bell`) and every slot root belong to the seat user (`bell`, uid 1000), and `.claude.json` / `.credentials.json` are 0600. So the engine never opens, creates or writes files there itself:

| Need | Who does it |
| --- | --- |
| `prepare` (create the root, chmod 0711, link every 1st entry and the 1st `.claude.json`, move aside what the root made itself; at login and before every launch on that slot) | seat-user helper, op `prepare` |
| `label` (the e-mail of the slot's own login, from the profile endpoint with that slot's token; the token never leaves the helper) | seat-user helper, op `label`; cached per slot until `.credentials.json`'s mtime changes (a new login) |
| usage reading (needs the token) | seat-user helper, op `usage`; returns `[{kind, model, percent, resets_at}]` only |
| `loggedIn` / token stamp | engine `lstat` of `<slot>/oauth-token` (mtimeMs is the stamp; the chain is 0711; no token = not logged in, the 1st included); when the engine cannot traverse `$BELLTEAM_HOME` (an installed home is 0700: `install.sh` runs with umask 077), seat-user helper op `stamp` (mtimeMs or null; no content). A check that fails both ways is "not logged in", so selection still returns a slot and never refuses a launch (lab 2026-11-11: every Claude launch failed `BOT_LAUNCH_FAILED` before `agent_launch` on EACCES) |
| `history` | engine `lstat`; when it cannot see, `shared` (display only) |

Seat-user helper = `seatFiles` in `src/harness-accounts.mjs`, a self-contained function run as `node -e` through the parent's existing seat runner `ports.seat.waitProcess` (sudo seat-exec, uid 1000; the same path the Aiterm wait process uses), and it prints one JSON result. No new parent port and no body swap. Without `ports.seat` (single-user development and tests), the same function runs in the engine's own process.
A failed `prepare` is `ACCOUNT_ROOT_UNAVAILABLE` (status 503), and the engine logs the underlying code. The module IPC carries the code only. HarnessAuth (usage) renders it as plain Japanese, never a raw errno.

`prepare` creates missing symlinks only and never overwrites an existing non-symlink entry (protection: overwriting existing state). If an entry is a real file, the slot is reported as `history: 'separate'` in `accounts.list()` and the Owner sees it. The slot still works: launch and login proceed, and resume finds only conversations written under that root.

## Limit detection (per slot × model scope; Owner correction 2026-11-08 20:3x JST)

A seat's model scope is the first family name found in its model id (`fable`, `opus`, `sonnet`, `haiku`; for example `claude-fable-5-1` → `fable`, the alias `opus` → `opus`). An unknown family is only affected by `'all'`. A slot is limited for a seat when it has an entry with scope `'all'` or the seat's family.

1. Trigger: a Claude wait result on a seat whose slot is S, either `outcome:'rate_limited'` (screen line in `rate_limit`) or `failure.category:'rate_limited'` (transcript 429, its line in `error`). Both are existing public wait-result fields.
   Production 2026-11-09 06:0x JST (usage credits off): the plain Fable limit is a transcript record `isApiErrorMessage:true, error:'rate_limit', apiError:'model_requires_usage_credits'`, no `apiErrorStatus`, text `You're out of usage credits. Run /usage-credits to keep using Fable 5.1 or /model to switch models.`, and Stop still fires. Aiterm 0.64.0 reports that turn `done`, so no limit is recorded from it and the seat stays on S (Kiro's own Fable seat, 19 turns 06:06–06:27 JST). E5 below makes it `failure.category:'rate_limited'`.
2. Scope from the limit text, then from usage:
   - `You've reached your Fable limit …` / `You've hit your Opus limit …`: a named family is that family;
   - `You're out of usage credits … to keep using Fable 5.1 …` (Claude Code's model-limit line, also with credits off): the named model's family;
   - `weekly limit`, `session limit`, `usage limit`, and the screen line `Usage limit reached`: `'all'`.
   If the text does not decide it, the usage reading decides it: `weekly_scoped` rows with `scope.model.display_name` give that family; `session` and `weekly_all` give `'all'`.
3. Reset time, first from the same text, at detection. The observed forms are:
   - `resets 8am (UTC)` and `resets Oct 16, 8am (UTC)`: time zone in parentheses;
   - `continuing automatically at 8am`: no zone, so the seat process's TZ applies;
   - `try again at Aug 8th, 2026 12:35 PM`.
   A time without a date is its next occurrence after the detection time in that zone; `resetSource:'message'`.
   Only when the text has no time (e.g. `You've reached your Fable limit. Run /usage-credits …`), the parent reads the usage endpoint that Claude Code itself uses (`/api/oauth/usage`, as in `scripts/claude-usage.py`) with S's token, and takes `resets_at` of the row of the same scope at 100 %; `resetSource:'usage'`. An unreadable reading leaves `resetAt:null`.
4. Leaving the limited state (the self-exit):
   - With `resetAt` known, the entry is removed at exactly that date and time by one timer, re-armed from the registry after a restart. A usage re-read can remove it earlier. If the registry write fails at that moment, the entry stays limited, one stderr line names the code, and the clear is retried every 60 s (never a hot loop).
   - While a limit is recorded, re-read usage every 10 minutes. Clear only when usage returns rows for the same slot and scope and those rows are all below 100 %. An unavailable or missing reading leaves the entry in place.
   - With `resetAt` unknown, a turn in that scope on S ending `done` also clears the entry. A usage re-read can supply `resetAt` and arm its timer.
5. A parsed time in the past or more than 8 days ahead is a mis-parse (a weekly limit resets within 7 days) and is not trusted: the usage fallback decides, else the reset is unknown. Each recorded limit writes one stderr line with the text, the zone used and the parsed time (Epinel's check), never a token.
6. `accounts.list()` does not read usage; it only reports the registry. No AI is woken and no seat is started for any of this.

## Selection, failover and return

There is no preference rule: every seat prefers the 1st (Owner ruling 2026-11-09). A family is matched on the Bot's model id or the CLI's bare alias (`fable`, `opus`, `sonnet`, `haiku`; the catalog lists Fable 5.1 as `fable`).

Usable slots = the slots that are logged in (token present and not signed out at its current stamp). Effective slot = the first usable slot (1st before 2nd) not limited for the seat's scope. If every usable slot is limited for the scope, it is the usable slot whose matching entry has the earliest `resetAt`, and an unknown reset sorts last. If no slot is usable, it is the 1st (the launch then shows the CLI's own login error; the card shows ログイン). So a signed-out 1st never keeps seats while the 2nd is logged in (Trony 2026-11-11). So a Fable-only limit on the 1st moves only Fable seats; Opus and Sonnet seats stay. A launch is never refused for limits: the seat starts, the native CLI shows the limit, and the status surfaces show it plainly.

| Event | Action |
| --- | --- |
| A seat's turn ends rate-limited on S | Record the (S, scope) entry, then run the account recovery below for the member (it moves now when another slot is free, otherwise it waits). Without changing harness or model. The old seat on S is left as it is: it cannot use S anyway, and its background processes keep running (Owner ruling 2026-11-09 08:2x JST, "1stは放置"; restart closes only the current session; member DELETE closes it with every other session of the member, see "Member DELETE" below; hibernating it was refused by Aiterm while background processes ran, production 07:49–08:17 JST). This does not need Aiterm's terminal-failure proof (`recoveryFailure`): the limit record alone starts it. If none is available, the existing CapacityContinuation (another harness) runs unchanged, and only with that proof. |
| Running seat whose slot is limited for its scope, idle or between turns | Start its new seat on the effective slot at the next turn boundary (a running turn is never stopped). Every seat in the registry is considered, also one launched by an earlier engine (the session map starts empty after a module exchange). A seat with no running terminal needs nothing: its next launch selects the slot (row below). A switch to the slot the seat already has does nothing. |
| Seat starting while the 1st is limited for its scope | Launch directly on the effective slot. This holds for every launch, the delivery-bound (execution) launch included. A member whose slot became limited while it was not running already has its new account seat name (switch below), so its next delivery launches that seat on the effective slot instead of waking the old seat. |
| Model change in place (`agent_configure`, same CLI) | Select again for the new model; if the slot differs, switch at the next idle boundary (`moveAtBoundary`). So a seat changed to Opus while the 1st is limited only for Fable goes back to the 1st, and a seat changed to Fable goes to the 2nd. |
| An (S, scope) entry ends | Each seat whose effective slot changes because of it (back to the 1st) switches at its next idle boundary. |
| A seat's turn ends `failure.category:'authentication'` (E6) on S with a token | The seat user probes S's token (`seatFiles('probe')`: `GET https://api.anthropic.com/v1/models` with that token, 20 s; the token never leaves that process; the verdict carries the mtime of the token it sent, read through one open handle). A verdict counts only for the stamp it names: a token changed before the probe read it is `unknown` for the recorded stamp. 401 at the recorded stamp = rejected: record `signedOut` for S at the token's current stamp (one stderr line with the text, never a token); S stops being usable at once: the failed seat moves exactly like a limit (new seat on the effective slot + continuation message) when another slot is usable; otherwise it stays and is added to the entry's `seats`. Other running seats on S move at their next idle boundary (same as a limit). 200, any other status or no answer = not proven: nothing is marked and only the failed seat renews on S (`stale`), with one stderr line. Legacy 1st is not marked (no stamp; today's behaviour until the 1st token exists). |
| S's token file gets a new stamp (a new login in the card), or the token probe accepts S's token | The self-exit of `signedOut`: `accounts.list()` (the card's status call and Claude auth completion read it) compares the stamp; the 10-minute re-read compares the stamp and probes the token of each entry still at its stamp (200 for that same stamp = the token works). Either removes the entry and saves. It needs no seat on S: a signed-out slot holds none, so a seat-based proof alone could never come (2026-11-14, the 2nd stayed signed out from 11-13 18:51 JST while its token answered). Even when S was never marked `signedOut` (for example a proactive re-login or an org-disabled error that did not trigger E6), `renewDue` also treats any seat on S whose recorded `logins` stamp differs from S's current token stamp as due for renewal; `accounts.list()` records the new slot stamp and emits once when stale seats exist, and `dispatch` checks `renewDue` at an idle boundary too. Its seats then get a new seat on their effective slot at the next idle boundary, also when that slot is S (renewal: a running CLI keeps the old env token, so only a new launch reads the new one). Seats that are not running read the new token at their next launch or resume (E7). |
| Fallback selection symmetry (stage2 s02) | execution | `fallbackSkip(bot, steps)` is the one skip rule for `accountFallback`, `homeAccountFallback` and `advanceFallback`: an Antigravity step matching a live quota scope, and a Claude step whose model has no usable slot (`bothLimited(step.model)`, Owner account domain only). A running Antigravity step whose account becomes limited moves to the next allowed step on the next delivery, without `refreshOrder`. An Antigravity-home member, its limit recording (`startHomeFallback`, `advanceFallback`) and its routing (`homeAccountFallback`) act only on the Owner's account domain (`ownerAccountDomain`): a non-owner remote terminal never reads or writes the container `antigravity/1st`. A Claude step of a running plan that fails with a Claude limit text naming its reset time (`recordFallbackClaudeLimit`, Aiterm `recoveryFailure` required) records that slot's limit and the plan advances; an ordinary throttle without that text keeps the selection. |
| Known-limited hold | execution | `dispatch` for a Claude-home member (or an Antigravity-home member whose model matches an active Antigravity quota limit) on the Owner's account domain, no setup test, no usable current or configured fallback step (a running step that is itself limited with no later usable step makes `accountFallback`/`homeAccountFallback` return null, never the limited step), and the home limit live (Claude: `accounts.knownLimit(model)` non-null, every usable slot has a live confirmed limit; usable = logged in; with no limit recorded on any slot `knownLimit` answers null without reading the login stamps, audit F19) throws `{code:'BOT_RATE_LIMIT_WAIT', effect:'not_started', resetAt}` before any Aiterm call (Owner 2026-12-09: do not keep calling a harness BellTeam knows is limited). `resetAt` = the earliest known reset across the home harness and every limited fallback step of the matching pattern (running plan if one runs), so recovery wakes at the provider that unblocks first (null = all unknown). `submit` returns the same typed rejection before emitting a failed status, recording failure activity, or filing a tracking diagnostic. The receipt (conversation, durable-receipt.md "Rate-limit wait") keeps the same ID queued, skips it in the drain and asks once at `resetAt`. Self-exit: `resetAt` elapses, a slot frees or logs in, a fallback step becomes available, or the Owner clears the limit: the parent calls `receipts.releaseRateLimitWait()` on every `accounts` change (application-services), and a still-limited member answers the wait again with no Aiterm call. Memory-only: a restart tries once. A seat already running (a limit hold on its own turn) is untouched. |
| Both slots limited for a scope | `accounts.list()` lists that scope in `allLimited:[{scope, earliestResetAt}]`. Mika shows it on the AIの認証 card and in the status banner. Seats keep running as described above. With confirmed limits on both slots for the member’s model, a matching pattern can supply a temporary seat to the limit-ended member through the existing keyed continuation. |
| A self-started turn (no BellTeam delivery) ends on a limit | The watch sees the limit as an `error` interim word. It records the (S, scope) entry like a wait result. Aiterm 0.70.26 closes the limit-ended turn (seat idle, span closed), so the watch ends; before it, the span stayed running and the member never moved (production 2026-11-11 21:51 JST, Elegg). |

### All slots limited: limit end and account recovery (Trony/Owner 2026-11-11/12, any number of slots; Aiterm 0.70.26 contract)

Claude Code does not end a limited turn: it keeps it (the **limit hold**) and continues the same turn on the same seat at its own reset. One Esc cancels the hold. BellTeam does not read screens for this. It reads Aiterm's **limit end** (Aiterm 0.70.26, Elegg 2026-11-12; durable from Aiterm's activity record and the Claude transcript, so it survives restarts and exchanges of either side). Every Claude agent row of `pty_list` (live and dormant, current and old seats) carries:

- `last_input_at`: ISO or null.
- `limit_end`: null, or `{ at, reset_at|null, continued, hold: 'armed'|'cancelled'|null }`. `at` is the rate_limited API error after `last_input_at`. `continued` is true once any turn record follows it (Claude Code continued by itself, or a later input). `hold` is the last CLI notice after `at`: "continuing automatically" (`armed`) or "Automatic continue cancelled" (`cancelled`).

Aiterm closes such a turn: the operation marker is cleared, the wait gives outcome `rate_limited`, seat-turns report the seat idle and its span closed (self-started turns too). So BellTeam's watch of that turn ends, `pty_key` accepts Escape, and the seat is at a turn boundary.

**Account recovery** (`moveAtBoundary` → `recoverMember`, one at a time per member). The member's seats are its `pty_list` rows (`<botId>` or `<botId>-<slot>-<base36>`); its **last turn** is the row with the greatest `last_input_at`.

**Later turn, durable** (Trony 2026-11-12): a seat that is closed has no `pty_list` row at all, so its later turns vanish from that view (production 2026-11-12 06:51 JST: Elegg's later seat `bot-c2adbe04-1st-mwcbl0hj` had no row, so his old limit row looked like his last turn and he got an unwanted continuation; f81920b8 the same after turns at 19:00 and 21:00Z). The registry therefore also keeps `inputs:{botId: ISO}`: for the engine's latest delivery to the member that Aiterm accepted (any delivery, the continuation too), the time taken right before `dispatchInOrder` types it (`#notify`). It is recorded only after acceptance, and a limit end with `at` before it has a later turn: no continuation.

- **Own limit end**: the time is taken before the input is typed, so the turn's own limit end is always after it, also when Aiterm's acceptance returns after the limit (production 2026-11-11 13:00Z: f81920b8's limit end came 0.77 s after its input). A time taken after acceptance would suppress the turn's own continuation.
- **Visibility**: `HarnessAccounts.recordInput` puts the time into the engine's memory at once (`inputAt` reads the later of memory and registry), so a review never reads a stale value while the write waits. The write is the serialized registry write. A failed write is logged (`BellTeam accounts: accepted input not written`), stays visible to this engine, and is written again with the next recorded input (every seen input newer than the registry goes with each write). A successor engine reads the registry at load, as it does for `stops` and `resumed`.
- **One clock**: `limitEnds` reads only the local `pty_list`. Those seats run in the engine's container, so the engine's time, Aiterm's `last_input_at` and `limit_end.at` (the Claude CLI's transcript record, read by Aiterm) come from one host clock. Production rows agree: f81920b8 `last_input_at` 13:00:29.584Z, `limit_end.at` 13:00:30.356Z. A remote (Owner terminal) seat has no row in that list and is not reviewed here.

| State | Action |
| --- | --- |
| No usable slot is free for the member's model | Nothing. Holds continue by themselves at their own reset; the next registry change reviews again. |
| A slot is free, and some seat of the member has `limit_end.hold === 'armed'` | `pty_key Escape` once on each such seat. The next review (or the re-list right after) sees `hold: 'cancelled'`; a seat still `armed` is never pressed again by this engine, and it is reviewed again at the next registry change. |
| A slot is free, the last turn has `limit_end` with `continued: false`, no recorded input after it (`inputs`), no claim for that `at` (below), no stop since, and no seat of the member is still `armed` | ONE continuation (intent written first, see "One continuation"): the member's seat moves to the free slot when it is on another slot (`switchAccount`; the limit-ended turn is idle, so the move only names the new seat and the continuation's delivery launches it), then the scheduler continuation message. The accepted message claims that `at` at once (its delivery id), so the rule never sends a second message for it, whatever that delivery's fate. |
| The last turn has `limit_end.continued: true`, an input recorded after its `at`, or no `limit_end` | No message (the work went on, or nothing was cut). Only the ordinary idle-boundary move applies. |
| An Aiterm without the fields (before 0.70.26) | No recovery (no screen inference); members wait for the Aiterm update. |

#### One continuation (Epinel #1100: no loss, no duplicate)

The continuation message carries its limit end, `（継続キー: <limit_end.at>）`. The registry keeps `resumed:{botId:{at, deliveryId|null}}`.

1. **Intent**: the recovery writes `{at, deliveryId: null}` before the send. An intent never suppresses a send: a crash, a preflight refusal or a quiesce between it and the send leaves the continuation due, and the next review (or the successor) sends it.
2. **Claim at the send and at the input boundary**: the recovery claims the `at` with the accepted message's delivery id right after the send (`HarnessAccounts.claimResume`). Every delivery also passes `AitermTransport.claimContinuation` before any effect (`#notify`, before `submit`): a scheduler message with a key claims that `at` for its delivery id, durably (serialized registry write); the same id passes again (the parent's redelivery of that message). A delivery for an `at` already claimed by another delivery, older than the member's newest key, or not newer than the member's last stop (`stops`, in the same serialized write: a stop after the limit end ended that work, also one written during the move), is refused there with `effect: 'not_started'` and never input. The recovery also re-checks after the move and sends nothing after an observed stop.
3. **No second message (2026-11-25, contract 4cfc0e95 corrected)**: a claim is never given back. A continuation whose delivery fails, ends `not_started` or stays unknown is the conversation queue's like any message (its failed status, the parent's redelivery of the same id); the recovery sends nothing more for that limit end. Before, a claim no live job carried was given back and the continuation sent again; a seat that could not take input (11-25 20:53-22:36Z: its close kept failing) got one more message on every review, ~340 per member on 7 members.

So exactly one continuation message exists per limit end: a send happens only while no message for it was accepted, a claim is exclusive per limit end, and inputs happen only after a claim. The message names the member's original request (`CapacityContinuation` keeps it as `origin`; a failed continuation continues the chain under its own id but never becomes the pointer). The parent's durable direct record (DurableMessageReceipts) needs no change and no new key. Its owner, conversation (N102), is one of the held members, so no cross-module contract is changed. The engine sends it as the scheduler: the continuation port runs `messenger.sendmessage` in the conversation scope `{ kind: 'scheduler' }` (application-services), like the restart summary; without it the send ran in whatever request triggered the review and was refused (`CONVERSATION_SENDER_FORBIDDEN` inside a member's request, `CONVERSATION_CONTEXT_REQUIRED` from a timer: 11-25 19:00Z to the 11-26 restart).

A claim refused as `CONTINUATION_SUPERSEDED` (typed `effect: not_started`: a replacement continuation for the same original request already owns the limit end, e.g. three limit ends in 30 s on 11-28 08:51Z, BugHub 19f8721f) is a designed refusal. It is not input, is never replayed, and files no delivery-failure diagnostic (`direct-receipt-assembly.mjs` reportOnce); the receipt stays as the transport reports it.

A handed-over (quiescing) engine stops each recovery right before each effect (`accountRecoveryAllowed`, checked again after every await: the key, the intent, the move, the send): its registry copy is stale, and the successor reviews the member (production 2026-11-12 01:14 JST: the retiring dc4b63be engine launched a second Elegg seat, `bot-c2adbe04-1st-mwcbl0hj`, after the successor's `bot-c2adbe04-1st-mwcbks54`, and took over the shared session map, so the continuation went to the second and the first stayed idle).

Triggers: engine initialize once the engine accepts work (a module exchange recovers members already limit-ended, with no manual step), every change of `limits`, `signedOut`, or an observed slot token stamp (`tokenStamps`, emitted once per slot login change when seats still carry an older `logins` stamp; inputs, intents, claims and seat records also write the registry and review nobody: a review on each write reran every member's recovery many times a minute, 11-26 OOM), and a turn that ends on an account limit (CapacityContinuation hands it to `transport.recoverAccount`). Each review reads one `pty_list`; no screen reads.

The switch names a new seat; it never stops, hibernates or resumes the old one, and it launches nothing. The new seat has a new session name, `<botId>-<slot>-<base36 time>`, stored as the Bot's `session` (`updateSession`); the member's next delivery launches it as an ordinary fresh launch (`claudeLogin` of the seat's slot). Before 2026-11-26 a member whose seat was alive got the new seat launched at once beside the idle old one: at the 19:00Z reset 50 seats launched together and the box ran out of memory (55 OOM kills). Like every fresh launch it gets the Throughline short-term memory of the previous conversation and the Bot's docs, so the work continues; the vendor conversation is a new one, because two CLIs must not write one conversation. A later fresh launch keeps an account seat's name (one that starts with `<botId>-`); any other fresh launch uses the Bot id as before. The old seat keeps its own name and is no longer the Bot's seat: deliveries, stops and observation follow the new name.

**Old seat exit (a48, Trony ruling 2026-11-13 within the Owner's 11-09 "1stは放置" and 11-07 "an idle seat may be down").** The old seat keeps running while it works: its turn, its background processes and any child it waits on are never cut. Once Aiterm sees it quiet, BellTeam closes it. Before a48 this exit was Aiterm's idle clock, and that clock never ends a BellTeam Claude seat (the login secret leaves no resume recipe, so the clock skips it). The Mac seat `bot-ed14f4f7` therefore ran from 11/11 to 11/13 beside Rapi's new seat and kept taking cross-session messages.

```mermaid
flowchart LR
  Tick["IdleSessions tick (5 min, execution engine while running)"] -->|"Bots with pending decisions known 0"| Old["transport.closeOldSeats(bots): one pty_list + runtime launches (D5)"]
  Old -->|"own session ≠ Bot's seat now, not a fork, not a dormant row"| Obs["pty_observe(session)"]
  Obs -->|"quietSession: idle, composer_ready, post_startup_process_count 0, pending_child_deliveries 0"| Close["pty_close (routed; a remote close revokes its credential)"]
  Obs -->|"working, background work, waited child, count unknown"| Keep["leave it; the next tick looks again"]
```

| Contact | Contract |
| --- | --- |
| Which seats | For each Bot, only while the installed Approval Box states its requester-wake contract (`approval-box version --json` capability `bellteam-requester-wake`, observation-details.md; bd03 2026-11-14: an open decision of a closed seat wakes its requester by sendmessage, so no per-seat count): sessions named `<botId>` or `<botId>-…` from `pty_list` rows and from `execution-runtime-launches.json` entries with that `botId`, minus the Bot's current seat (`session(bot)`), fork seats (`…-fork-<12 hex>`, closed by their own delivery) and rows Aiterm lists as dormant. The same enumeration as member DELETE. Seats left before a48 are found the same way (no record of the move is needed, so a body restart loses nothing). |
| In use | a session that BellTeam still reads (rules-relaunch.md "Seat in use") stays; the next tick looks again. |
| Quiet | `quietSession` of idle-sessions.mjs, the rule the Bot's own idle close already uses. A count Aiterm does not give is not 0, so the seat stays. Claude seats whose MCP helpers Aiterm counts as post-startup processes stay until Aiterm stops counting them (a47, Aiterm 0.70.44). |
| Close | `pty_close` through the routed client, like member DELETE. No `changeSession`: the old seat is not the Bot's seat, so the Bot's deliveries and stop generation are not touched. A failed observe or close is logged (`BellTeam old seat:`); the next tick tries again (no give-up, no new guard). |
| Self-exit | None needed: nothing is held. A working old seat is looked at again every tick and closes on the first quiet one. |

Seat name format (public contract with integration `seat-mcp`, #759): a Bot's seat is `<botId>` or `<botId>-<slot>-<base36>`, slot in `ACCOUNT_SLOTS` (`1st`, `2nd`), base36 `[a-z0-9]+`. The seat's `X-Bellteam-Seat` header is that name (`AITERM_SESSION_ID`); `seat-mcp` resolves the exact name first, then the account form to `<botId>`, and keeps the full name as `launch.session_id`. Any other suffixed name (child seats) stays unresolved. Adding a slot changes the `seat-mcp` pattern in the same release. Without this resolution an account seat has no BellTeam identity (production 2026-11-09 11:5x JST: Trony's and Black's 2nd seats got `BELLTEAM_SEAT_UNRESOLVED` on bellteam and call-bridge).

### A delivery whose turn ends at the usage limit (a526, 2026-11-23)

Production 2026-11-22 15:06:33-15:07:37Z: the 2nd account's weekly limit (both slots limited, `allLimited` until 11-25 19:00Z) ended the turns of ~21 seats at once. 11 deliveries, among them the Owner's own to Nayuta and Hansel, were recorded `failed` (`BOT_SEND_FAILED` / `BOT_LAUNCH_FAILED`) although the seat had taken the text (an `input` in its activity 1-11 s before the failure) and only the TURN stopped at the limit. The Owner re-sent them. A "failed" for a text that arrived is a give-up with no protection behind it, so it is removed.

| State of the delivery | Event | Next state | What the Owner sees |
| --- | --- | --- | --- |
| queued -> dispatching | input typed and accepted by the seat | running | the message, as sent |
| running | the turn ends `rate_limited` (wait outcome `rate_limited`, or `failure.category: rate_limited`), receipt present (input accepted), not stopped | **delivered** (was: `failed`) | the message as delivered, plus the seat's own words: 「利用上限に達したため、このターンはここで止まりました。」(a443, from the seat's record or this sentence). No 配達失敗, no re-send needed |
| running | the turn ends any other way (error, closed, not taken) | failed (unchanged) | 配達失敗 |
| not accepted | the seat could not be started or typed into | failed (unchanged) | 配達失敗 |

What keeps the work: nothing new. `recordAccountLimit` still writes the limit into the registry, Aiterm's `limit_end` (`at`, `continued: false`) on that seat still arms the one continuation, and the registry timer clearing the limit at `resetAt` (or any slot becoming free) runs `reviewAccounts` -> `recoverMember`, which sends ONE continuation message (`（継続キー: <limit_end.at>）`) to every seat whose last turn is that limit end. An Owner message that arrived while both slots were limited gets a continuation on a configured temporary seat when the limits are confirmed and a matching target is available, or on Claude when a slot becomes usable.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> dispatching
  dispatching --> running: input accepted by the seat
  dispatching --> failed: not started or not typed
  running --> delivered: turn ends normally
  running --> delivered: turn ends rate_limited (a526)
  running --> failed: turn ends in another error
  delivered --> continued: limit end seen: ONE continuation at reset or when a slot is free (recoverMember)
  continued --> [*]
  delivered --> [*]
  failed --> [*]
```

Self-exit: the limit entry clears at its `resetAt` (timer) or when a slot is logged in and not limited; the continuation then runs once per limit end (the claim at the input boundary). Named limit: a seat whose last turn did not end at a limit end Aiterm can see (no `limit_end` row) gets no continuation; its message stays answered by the limit words only.

### A cut turn of any AI (plan `bug-limit-cut-turn-resume-20261230`; audited a1, CONDITIONAL_PASS, points taken)

Before this the review resumed Claude seats only. Ruling search (2026-12-30: `docs/`, the git history of this review, the execution seat's notes, BellTeam memory and knowledge; not the chat history): no ruling that limits the resume to Claude was found. One scope line exists, in the seat notes of the 1st/2nd account work (`claude-accounts-20261108.md`, assigned by Trony on the Owner's request): 「Scope: Claude only (Codex dropped, but not Claude-only by accident)」. It is read here as the scope of the second account slot: it predates this review (2026-11-11), and the Owner's 2026-12-04 continuation already covers other AIs ([capacity-continuation.md](capacity-continuation.md#continuation-with-the-original-text)). The limit is the evidence: only Claude rows of `pty_list` carry `limit_end` (Aiterm 0.70.198). So the same review serves Codex, Grok, Cursor and Antigravity; no second mechanism. The one new thing is where their limit end is read from.

| Rule today (Claude seats only) | For every account member (Claude, or `homeAccountBot`) |
| --- | --- |
| Limit end = `limit_end` of the last turn's `pty_list` row | the later of that and the registry's `cuts[botId] = {at, deliveryId}` |
| `recordInput`, `setStopped`, `claimContinuation` only for Claude members | the same calls for all of them |
| A turn that ran later without a delivery is seen as `limit_end.continued` | for a `cuts` entry, a turn the seat-turn watch sees begin after `at` is recorded as an input (`recordInput`) |

**The cut record.** `at` is taken on entry of the turn's failure handler in `AitermTransport` and travels in the continuation context; the engine that processes the context writes the limit and the cut (`recordCut`), so a turn that ends on a retired engine is written by its successor. Written only for a bound provider limit: `failure.quotaExceeded` (any non-Claude vendor, home or fallback step), or a Claude fallback step of a non-Claude home that `recordFallbackClaudeLimit` confirmed; only on the Owner's account domain. Order: the account limit first (`recordSharedQuota`, in `recordCut`, before any idle check), then the cut. So a cut never exists without its limit, and a move refused for a busy seat leaves both. A reset time the provider did not give is one hour; hit again right after it ended, it doubles: 1, 2, 4, then 6 h (`recordLimit`, memory only).

```mermaid
flowchart LR
  Cut["turn ends on a bound provider limit"] --> Rec["registry: account limit, then cuts[botId]"]
  Rec --> Move["CapacityContinuation: startHomeFallback / advanceFallback (unchanged)"]
  Move -->|moved| Send["resume(limitEnd: at): the one keyed message"]
  Move -->|no usable seat| Wait["end of this chain; row shows the wait"]
  Wait --> Review["reviewAccounts: limits change, engine start"]
  Review --> Due{"continuationDue and (home free or a usable step)"}
  Due -->|no| Wait
  Due -->|yes| Recover["recoverMember (no armed hold): switchAccount, resume(limitEnd: at)"]
  Recover --> Claim["claimContinuation at the input boundary"]
  Send --> Claim
```

- The review's candidates include the members of `cuts`. It skips a member whose `CapacityContinuation` chain is running; that chain calls `transport.recoverAccount` when it ends without sending.
- "Home free" for a non-Claude home is `providerLimit(bot) === null`; a usable step is what `homeAccountFallback` returns. `switchAccount` on a home that never left is a no-op, so the same seat continues.
- A turn the seat runs by itself is recorded as an input only when it ends without a limit or error; while it runs the review waits, because a non-Claude recovery passes the idle boundary. A Gemini Web turn records its input like any other.
- A message that reaches a non-Claude home while its cut is unclaimed and a seat is usable claims the cut with its own delivery id and carries one line (the turn was cut, original `delivery_id`, finish what is left unless this message says otherwise); a redelivery of that id carries it again. Claude members are unchanged.
- Saves that can free a cut without a limit change (the member's harness/model/effort, the fallback list) are reviewed through `transport.reviewCutTurns(botIds?)`, which the parent calls where it releases held deliveries.
- `resume` without a kept original must not say 「一時的に利用できるAIの席」 when the member is back on its home seat: it says the limit has ended.

| State (per member) | Event | Next state | Messages sent |
| --- | --- | --- | --- |
| none | turn ends on a bound limit | cut(at) | 0 |
| none | turn ends normally, also one that did all its work | none | 0 |
| cut | a fallback step takes it at once | claimed(at) | 1 |
| cut | no usable seat | waiting | 0 |
| waiting | the limit ends (timer or Owner reset), or a step becomes usable | claimed(at) | 1 |
| waiting | the reset time was unknown: one hour passes | claimed(at); still limited = that turn ends on a limit = cut(new at) | 1 per limit end |
| cut / waiting | another message is delivered first (seat usable) | claimed(at) by that delivery, which carries the cut | 0 extra |
| cut / waiting | the seat finished a turn of its own | none (`inputs` after `at`) | 0 |
| cut / waiting | member settings or fallback list saved | reviewed; due = claimed(at) | 1 if due |
| cut / waiting | stop or member DELETE | none (`stops`; an unknown member is skipped) | 0 |
| cut / waiting | server restart or module exchange | same state (`accounts.json`); reviewed at engine start | 0 extra |
| waiting | the seat is alive | the message is typed into it | 1 |
| waiting | the seat is gone | the delivery launches or resumes it | 1 |
| claimed, `deliveryId` null (crash before the send) | review | claimed by the resend | 1 in all |
| claimed | review again, redelivery of the same id | claimed | 0 new |
| claimed | a second message for the same `at` (chain and review race) | refused at the input boundary (`CONTINUATION_SUPERSEDED`) | 0 typed |

Nothing runs twice: one `at` can be claimed by one delivery only, and a later input or stop voids it. The provider's evidence says only that the turn ended (`future_effects: unknown`), so the message keeps telling the seat to check what was done and not repeat it.

Not covered (no bound evidence, so no cut is written): a self-started turn that ends on a limit; a steered message that became its own turn (only `agent_dispatch` receipts give a bound failure); a limit Aiterm reports without quota evidence (Grok outside ACP; Antigravity outside the `individual` and `third_party` groups); a terminal that is not on the Owner's accounts; clone seats. After a body restart the continuation names the saved `delivery_id` instead of quoting the text (the text is kept in memory only). For Claude a new message that arrives first ends the cut: the seat gets that message, not a separate continuation.

Tests (f1), per AI (codex, grok, cursor, antigravity): no usable step, then the reset sends exactly one; a registry reload in between still sends exactly one; an accepted message or a stop before the reset sends none; a usable step sends one and the later review none. Claude tests stay as they are.

## Deployment order (one login per slot, cross-cutting, 2026-11-11)

1. Aiterm with E6 and E7, in the body and on every terminal (rabbit, Mac, fox; Elegg). Without E7 a hibernated seat whose recipe lacks the variable gets `AGENT_RESUME_CONFLICT` once the variable is named, and a renewed token would not reach a resumed seat.
2. Body with the launcher change (`run-seat-aiterm-launch.mjs`: `claudeLogin:'1st'` without a token file adds nothing and drops the name from a terminal's private env names).
3. Execution module (selection, signed out, `claudeLogin` for every slot, `prepare().tokenFile`), then usage (Mika: token login for the 1st card).
4. The Owner logs in the 1st once in the card (and the 2nd only if its row shows ログイン). Running seats move to the token login at their next launch or resume; nothing is restarted for it.

## Deployment order (login-only, cross-cutting)

`run-seat-aiterm-launch.mjs` (body-resident, seat user) must know `claudeLogin` before the execution module sends it: an older launcher ignores it and would start the 2nd seat with the 1st login. So: body first, then the execution module (`aiterm-client.mjs`, `aiterm-transport.mjs`, `harness-accounts.mjs`), then restart the seats that run on the 2nd. The #754 order below is superseded for seats (the link prepare is no longer used by any launch).

## Deployment order (#754, cross-cutting)

The link-based `prepare` (only the execution module ships `src/harness-accounts.mjs`; the usage module calls `accounts.prepare` through its channel, bd15 checked 2026-11-14) needs a body that no longer writes into slot roots (`writeHarnessConfig` in `src/harness-config.mjs`, body-resident, in no module payload). An older body's atomic merge into `<2nd root>/.claude.json` replaces the link with a regular file that carries the 1st `oauthAccount` (wrong-account state). So: the body with #754 goes live first, then the execution and usage modules carrying #754. Known payload consumers of `src/harness-accounts.mjs`: execution (`EXECUTION_FILES` in `scripts/web_gateway_artifact.py`, execution module.json) and usage (HarnessAuth / usage prepare). After the modules: restart the seats running on the 2nd so they read the 1st config.

## Implementation map

| Piece | Where |
| --- | --- |
| Registry, prepare, selection, limits, timers, re-read, list | `src/harness-accounts.mjs` `HarnessAccounts`, one per execution engine; `load()` at engine initialize re-arms the timers |
| Limit text parser, model family | `src/claude-limit-text.mjs` |
| Launch with the selected login, seat slot record | `AitermTransport.wakeNow`, the resume of a hibernated seat (`resumePreviouslyActive`, which also records the resumed token's stamp with `setSeat`) and the fork launch: `claudeLogin` = the seat's slot for every slot (`AitermClient.call` forwards it to the seat launcher, or reads the token itself on the local env path; `RemoteSeats.prepare` for an Owner terminal); no `configuration_root` |
| Signed out, renewal | `AitermTransport.recordAccountSignedOut` from the delivery completion (`failure.category:'authentication'`, text = `error`) → `HarnessAccounts.recordSignedOut`; stamp check in `list()` and the re-read → `reviewAccounts` renews the entry's seats |
| Limit signal → registry | `AitermTransport.recordAccountLimit` from the delivery completion (wait outcome `rate_limited` or `failure.category` `rate_limited`; text = `rate_limit` or `error`) |
| Failover | `CapacityContinuation.continue`: an account limit asks the transport for the member's account recovery (`transport.recoverAccount`); the continuation text is `CapacityContinuation.resume`. The existing harness switch stays for a capacity failure with Aiterm's terminal proof and no account limit |
| Limit end, recovery | `AitermTransport.limitEnds` (one `pty_list`: the member's Claude rows with `last_input_at` / `limit_end`), `recoverMember` (table above: `pty_key Escape` on armed holds, `HarnessAccounts.intendResume`, `switchAccount` when on another slot, `CapacityContinuation.resume` with `continuationKey`); `AitermTransport.claimContinuation` in `#notify` → `HarnessAccounts.claimResume` (also right after the send with the accepted delivery id); the accepted input in `#notify` (time taken before `dispatchInOrder`) → `HarnessAccounts.recordInput` (memory at once, then `inputs`; read by `continuationDue` via `inputAt`); a self-started turn's limit word → `HarnessAccounts.recordLimit` in `watchTurn` |
| Idle-boundary moves and return | `AitermTransport.reviewAccounts` / `moveAtBoundary` on a change of `limits` or `signedOut` and after a model change applied in place (`reconfigureNow`); it waits for the member's running turn to end, never stops it, then calls `switchAccount` (renames the seat; nothing is launched). A retired engine closes its registry timers (an old engine's timer must not write its stale registry at a later reset). **A move that ends unconfirmed (a2026-11-22, a496m)** is a give-up and so a guard: `moveAtBoundary` logs `seat move unconfirmed` and counts the member in `moveFailures`; ONE shared timer (unref'd, cleared in `close`) runs `reviewAccounts` for those members only, after `moveRetryMs` (60 s) × 2^(failures−1), at most 32 min. A move that ends without error removes the member (also a retry that finds it no longer due), so the retry stops by itself. **Slot read cost (2026-11-26, Molly #2596):** the 1st slot's token stamp is read through a seat process when the engine cannot traverse the seat home, so one review asks `effectiveSlot` once per model (the review's own memo, dropped when it ends), not once per seat: ~90 seats started ~90 processes in 7 s. The answer is not carried across reviews, so a new login is seen by the next review as before. Self-exit: the member's next move that succeeds, a change of `limits`/`signedOut`, or `close`. Before 2026-11-26 every failure reviewed every member each minute (with the write-triggered reviews, ~1,500 log lines per 10 min while the continuation send was refused). |
| Which account a seat really uses | The slot inside the seat name (`<botId>-<slot>-<base36>`) is the slot it was LAUNCHED on. A resume (`resumeRestartedSeat`, E7) keeps the name and the conversation but takes the registry slot's token into the process env, then records that slot (`setSeat`). So name and registry can differ, and the registry (= the token the process carries) is the truth: checked 2026-11-22 on the container, Nayuta's `bot-4366a50b-1st-mwoovd1e` carries the 2nd token (sha256 prefix compared, never printed); 17 live seats, all on the 2nd. Nothing compares names with the registry. |
| Display label and usage | `HarnessAccounts.label` reads the e-mail from the slot's `.credentials.json` and the usage fallback in `recordLimit` reads its OAuth token. Both slots log in with the setup-token file `oauth-token` (one login per slot, 11-11), whose token has no profile scope (`/api/oauth/profile` 403) and gets 429 on `/api/oauth/usage`; the old `.credentials.json` files are expired (1st 11-11, 2nd 11-15). So the label is null and the usage fallback is empty by design: the limit text of the seat's own turn (`recordLimit` text, `rate_limit_event`) decides scope and time. Clients already tolerate `label: null`. No code reads the expired file for a decision. |
| Successful-turn exit | `AitermTransport.accountTurnDone` on delivery completion |
| Parent Aiterm env | `AitermClient` (parent clients): `AITERM_CLAUDE_CONFIG_ROOTS` in its own env and in the seat launcher's process env, never in `env_vars`. In production the parent connection starts through the seat command (`/usr/bin/env VAR=… aiterm`), which does not carry `this.env`, so the variable is also an `env` argument there (`seatConnectionEnvironment`). Without it Aiterm rejects every 2nd-root call (`agent_auth` status/start: production 2026-11-08 22:3x JST, USAGE_OPERATION_FAILED). Parent-image source: it goes live with a body swap |
| MCP registration and settings of slot roots | nothing to copy: `writeHarnessConfig` writes the 1st `.claude.json`, which the 2nd links to (it no longer writes into slot roots: an atomic rename there would replace the link). A failed `prepare` is logged; the launch goes on with the links already there |
| Facade | `accounts.list/prepare` (dispatch), `transport.seatAccount` (project), `accounts.watch` over the queue stream (topic `accounts`) |

## Public interfaces (execution)

- `accounts.list()` → `{ harnesses:[{ harness:'claude', slots:[{ slot:'1st'|'2nd', loggedIn:boolean|null, label:string|null, history:'shared'|'separate', limits:[{scope, since, resetAt|null, resetSource}], seats:[botId] }], allLimited:[{scope, earliestResetAt|null}] }], rules: [] }`. `rules` is always empty (shortcut: kept for clients that still read it; dropped once Web, Apple and Windows remove the switch). An empty `limits` means available for every model. `label` is the e-mail the CLI itself recorded for that root's login (`oauthAccount.emailAddress` in its `.claude.json`); it is display text, not a credential. `seats` lists the Bots whose last launch used that slot (`seats` in the registry, written after each Claude launch).
- `accounts.removeLogin('claude', slot)` → `{ harness, slot, loggedIn:false }` (Owner 2026-12-06: delete the login of an authenticated slot). The seat-user op `remove` unlinks the slot's `oauth-token` and its root's `.credentials.json` (missing = already out), then the slot's signed-out mark, label and token stamp are dropped and `accounts.watch` fires. Errors `ACCOUNT_SLOT_INVALID`, `ACCOUNT_HARNESS_INVALID` (400). Seats already running keep the token in their env until they restart (a running CLI cannot be revoked from here; the token itself stays valid at the provider); a slot with no token is not logged in, so no seat is placed on it. Only Claude: the other harnesses' credentials belong to their CLIs and are removed through Aiterm (Elegg), called by HarnessAuth (Mika); the HTTP route is Molly's. Execution provides this method through the `accounts` engine (`execution-dispatcher.mjs`).
- `accounts.effectiveSlot('claude', model)` → `'1st'|'2nd'` on the `accounts` engine too (a read, also while quiescing): the parent's one-shot Claude runs (background summary) sign in with that slot's setup token (current-work.md "Summary workers"). An older engine answers `EXECUTION_REQUEST_INVALID` and the caller uses `1st`.
- Slot choice reads the slots' stamps once (audit F19): `accounts.stamps(harness)` → `{ '1st': mtimeMs|null, '2nd': … }`; an untraversable home costs ONE seat process (seat op `stamps`, a list of token paths) for all slots, not one per slot. `accounts.resolveSlot(harness, model)` → `{ slot, stamp }`; `effectiveSlot`, `selection` and `renewDue` (without `resolved`) use it, so a dispatch costs one seat process, not three. The watch listener's `force` argument (`emit(true)`: a login file added/removed) is the only change announced beyond limits, signed-out marks, seats and stamps (F21: recorded inputs, intents and claims no longer notify every terminal).
- `accounts.prepare(harness, slot)` → `{ configurationRoot, history, tokenFile }`. It is called by HarnessAuth before a login, and returns the root used for E3 and the slot's token file for `agent_auth` `token_file` (an absolute path; HarnessAuth never builds it).
- Signed-out self-exit by proof (2026-11-13, Trony: the Owner's screens asked to log in to both slots at 18:50/18:51 JST while container seats on both slots kept working). An E6 mark comes from ONE seat's authentication failure; it can be that seat's own failure (here Rapi's Mac seat relaunching at 18:50) while the token is fine. `accountTurnDone(bot)` -> `HarnessAccounts.turnSucceeded(harness, slot, model, botId)` also clears the slot's signed-out entry when that seat's recorded login stamp equals the entry's stamp (it ran the same token) and the turn ended after the entry's `since`. A seat on an older token (`stale`) or one that never recorded a login proves nothing. Protection kept: a real sign-out still shows until a seat on that token succeeds or a new login is written.
- Signed-out only on the token's own rejection (2026-11-14, Trony RE-FAILURE). Common root of 11-13 (one seat's E6 marked both slots) and 11-14 (the 2nd never cleared): the mark and its exits were inferred from seats' turns, never from the token itself, and a marked slot gets no seats, so no seat could ever prove it back. The 2nd's mark text was `Please run /login · API Error: 403 Attention Required! | Cloudflare` (a block page, not the token). The token probe decides both ways; `/v1/models` accepts a setup-token (checked 2026-11-14: 200 with each slot's token, 401 with a altered one) and costs no inference.
- `accounts.list()` slot rows also carry `signedOutAt: string|null` (the time the slot's token failed; clients may show 「ログインし直してください」; absent on older engines). `loggedIn` is false while signed out.
- `transport.seatAccount(botId)` → `{ harness, slot, preferredSlot } | null`; `preferredSlot` is always `'1st'` (same shortcut as `rules`).
- `transport.seatFallback(botId)` (sync project method, `EXECUTION_METHODS.project`) → `{ harness, model, reasoningEffort: string | null } | null`: the step the member's current fallback session runs (read from the in-memory runtime launch record of the session, so it needs no file read), `null` when the session is not a fallback session. `switchAccount` is the only place that moves the pointer (start, advance, return home), and it emits `{ topics: ['bots'], botIds: [botId] }` after the move, so clients re-read `/api/bots` and show the active fallback model (Owner 2026-12-04, yellow pill). Molly and Belorta project it as the Bot item `activeFallback` through `readSeatProjection`.
- `accounts.watch(listener)` → unsubscribe; called after every saved registry change (Molly maps it to the SSE type `settings`). Seats that move also appear on the existing `watchQueue` stream.
- Module: `src/harness-accounts.mjs` (`HarnessAccounts`, `readClaudeUsage`, `preparedAccountRoots`) and `src/claude-limit-text.mjs` (`parseLimitText`, `modelScope`).
  Both ship in the execution artifact: `EXECUTION_FILES` in `scripts/web_gateway_artifact.py` lists them (the dispatcher imports the first, which imports the second).

## Reflecting an upstream reset

`accounts.list()` supplies an opaque `limitId` per limit. New observations have a persisted ID. Existing rows derive a stable legacy ID from slot, scope and `since`; timer and usage enrichment retain the ID. Integration authenticates the Owner before calling `accounts.resetLimits(slot, observedLimits, harness)`. The slot is `1st` or `2nd`, and observations are an array of `{scope, limitId}` pairs with at most one per scope, as read from that slot. Invalid slot and observations return `ACCOUNT_SLOT_INVALID` and `ACCOUNT_LIMIT_RESET_INVALID` respectively (400).

The serialized update removes only matching observations for the selected Claude slot. After durable persistence it returns `{slot, clearedScopes, limits}`, with the scopes removed and the remaining limit projections at that update. A stale or repeated observation is a successful no-op. A new limit in the same scope has a different ID, including when recorded in the same millisecond. The normal accounts-change notification drives card refresh and account review at the existing idle boundary. Running work and accepted inputs retain their existing lifecycle.

## Gemini Web in the account list (`bug-gemini-web-settings-limit-20261228`)

The registry already records Gemini Web limits ([gemini-web seat](gemini-web-seat.md#rate-limit-and-configured-fallback)). This section makes them visible and resettable. It adds no store, no copy and no new write path.

```mermaid
flowchart LR
  Turn[gemini-web run rejects RATE_LIMITED] -->|recordLimit gemini-web/1st, model:name| Registry[(account registry)]
  Registry -->|list: gemini-web row| Exact["GET /api/accounts?limitScopes=exact"]
  Exact --> Settings[Settings: show limits, offer reset]
  Exact --> Highlight[Fallback screen: active step]
  Settings -->|observedLimits| Reset["POST /api/accounts/gemini-web/1st/limits/reset?limitScopes=exact"]
  Reset -->|accounts.resetLimits| Registry
  Registry -->|limitFor| Route[transport.accountFallback]
```

| Port | Contract |
| --- | --- |
| `accounts.list()` | One more row, always present like the other one-account providers: `{harness:'gemini-web', slots:[{slot:'1st', loggedIn:null, signedOutAt:null, label:null, history:'shared', limits, seats:[]}], allLimited}`. `limits` are the usual public rows with scope `all` or `model:<name>`. `allLimited` has one `{scope, earliestResetAt}` per limited scope; the list passes `limitFor` the bare `<name>` (the `model:` prefix removed, as `other_models:` is for Cursor), and `''` for `all`. |
| `accounts.resetLimits(slot, observedLimits, 'gemini-web')` | Takes `1st` and these scopes. Like `cursor`, it has per-model scopes, so the observation count is not capped at the Claude scope count; the duplicate and scope checks stay. A cleared limit reaches routing through the existing accounts-change review. |
| HTTP | Exact view and exact reset only ([Integration contract](../integration/README.md#account-limit-reset)). The legacy view and legacy reset do not change. An engine without the row answers reset with 404 through Integration's existing harness check. |
| Client rule: does a fallback step match a limit | For a `gemini-web` step, a limit of `gemini-web/1st` applies when its scope is `all`, or `model:` + the step's model with a leading `<digits>-` removed (`4-carbon` -> `model:carbon`). A step model of `''` or `gemini-web` matches only `all`. The scope is shown as `<name>` with the first letter capitalized (`Carbon`). |
| Client rule: where the row is shown | Limits and reset appear only on the Gemini Web row that `GET /api/harness-auth` lists. A client never creates a card from the account row alone, so a server that hides Gemini Web keeps hiding it. |

| State (`gemini-web/1st` × scope) | Event | Next / what the screens show |
| --- | --- | --- |
| clear | turn rejected RATE_LIMITED | limited; row with `resetAt` (`provider`, or `assumed` one hour) |
| limited | another rejection of the same scope | replaced by the new `limitId` and `resetAt` (an unreadable notice replaces a known time with one hour) |
| limited | Owner resets the observed `limitId` | clear; the row is gone, routing reviews the seat |
| limited | reset with an older `limitId` | stays limited (successful no-op) |
| limited | `resetAt` passes | clear (existing timer) |
| limited | Body restart | stays limited (persisted row) |
| clear while Gemini still refuses | next turn or fork | limited again from that rejection |

Known limit: Execution reads Gemini's limit only when a turn or fork runs. A limit whose notice gives no readable time (the English form, or unknown wording on a disabled item) is recorded for one hour, so after that hour the screens show no limit until the next turn records it again. A Japanese notice with a date up to 8 days ahead, which covers a weekly limit, keeps its real time. A weekly notice was seen live (production registry, 2026-12-28 21:33 JST, read by Trony): `model:carbon`, `resetSource: provider`, `resetAt: 2026-12-30T13:31:00.000Z`. A notice that neither disables the item nor matches the pattern is not detected, and is not guessed at here.

## Public HTTP (fixed 2026-11-08 by the feature owner; Admi's Web shape accepted)

| Path | Contract | Owner of the route |
| --- | --- | --- |
| `GET /api/accounts` and `?limitScopes=exact` | See [Integration’s account limit contract](../integration/README.md#account-limit-reset). The Execution list adds `knownLimited: [{scope, resetAt}]` to the Claude row for the exact response. `scope: all` considers only account-wide limits; `fable`, `opus`, `sonnet`, and `haiku` also consider the relevant family limit. An applicable family row takes precedence over `all` for that family. Only confirmed, live limits on effective logged-in slots (legacy 1st if none) count. `resetAt` is an ISO timestamp or null, with the same earliest usable slot calculation as `knownLimit`. Empty array means no applicable limit; an absent field means this engine does not supply the projection. | Molly (HTTP); Kiro (Execution list) |
| `POST /api/accounts/:harness/:slot/limits/reset` | Owner-only [observed-limit reset](../integration/README.md#account-limit-reset) through `accounts.resetLimits(slot, observedLimits, harness)`. Which harnesses and scopes the legacy and exact forms accept is defined there. | Molly (route file `src/http-accounts-api.mjs`); Kiro (`accounts` port) |
| `DELETE /api/accounts/:harness/:slot/login` (`:harness` is `claude` or `antigravity`) | Owner-only login deletion through `accounts.removeLogin(harness, slot)`; the body answers `{harness, slot, loggedIn:false}`. 403 `ACCOUNT_OWNER_REQUIRED` for internal callers, 400 `ACCOUNT_SLOT_INVALID` / `ACCOUNT_HARNESS_INVALID` (the engine takes Claude only), 404 on an engine without the method. | Molly (route file `src/http-accounts-api.mjs`); Kiro (`accounts` port) |
| `POST /api/accounts/rules` | Removed (Owner ruling 2026-11-09). An engine without `setRule` answers `EXECUTION_REQUEST_INVALID`, which the current route already maps to 404; Molly deletes the route with the next body. | Molly |
| `GET /api/harness-auth/claude?slot=2nd` | the existing harness-auth status for that slot. No `slot` means 1st, and the response is unchanged for it. | Mika |
| `POST /api/harness-auth/claude/{start,input,cancel}?slot=2nd` | the existing login flow for that slot; the body is unchanged. No `slot` means 1st. | Mika |
| Bot items (`GET /api/bots` and the Bot detail) | `account: {harness, slot, preferredSlot} \| null` from `transport.seatAccount(botId)`. It is absent on older bodies, and clients tolerate that. | Molly |
| SSE `/api/events` | `type: 'settings'` on every registry change, from `accounts.watch`. The engine's raw queue-stream topic `accounts` is internal and is not forwarded to clients. | Molly |

## What other owners add

- Elegg (Aiterm):
  Agreed by Elegg on 2026-11-08 (Aiterm 0.64.0):
  - E1 (unused by seats since 2026-11-09, login-only): `agent_launch` / `claude_agent` accept `configuration_root`. Two values are allowed:
    - the default root `$HOME/.claude`, where the seat runs with `CLAUDE_CONFIG_DIR` unset;
    - an existing directory whose realpath is a direct child of a parent listed in `AITERM_CLAUDE_CONFIG_ROOTS` (a path-delimited list) in the Aiterm MCP process env.
    BellTeam sets `AITERM_CLAUDE_CONFIG_ROOTS=$HOME/.bellteam-accounts/claude` only in the env of the parent's own Aiterm client process. Bot-side Aiterm processes do not get it, so they can use only the default root. The root is stored in the resume recipe. Anything else gets `AGENT_CONFIGURATION_ROOT_REJECTED` (protection: credentials of an unintended directory). `env_vars` containing `CLAUDE_CONFIG_DIR` together with `configuration_root` gets the same error (two sources for one value). With `remote`, the seat's own Aiterm validates against its own env.
  - E2. A cross-root resume goes only through the existing resume entry: `session_name` of a hibernated seat, or `require_existing_resume`. `configuration_root` is the only setting allowed to differ; a model, effort, cwd or env difference still gives `AGENT_RESUME_CONFLICT`. The transcript must exist at `<new root>/projects/<slug of recipe cwd>/<vendor_session_id>.jsonl`, otherwise resume is unavailable. The new recipe stores the new root, and `CLAUDE_CONFIG_DIR` null for the default. Execution's switch does not use E2 or E4 (Owner ruling 2026-11-09 08:2x JST: the old seat is left as it is and a new seat starts); both remain Aiterm capabilities.
  - E4 (agreed 2026-11-08, Aiterm 0.64.0): `pty_close {session_id, hibernate:true}` on a managed claude agent seat runs the idle-clock stopping → hibernated lifecycle on demand and returns outcome `hibernated`. The conversation, recipe and vendor session id are kept, and `agent_launch` with `session_name` + `require_existing_resume` + `configuration_root` resumes it (E2).
    - `AGENT_BUSY` while a turn, post-startup children or child deliveries run (protection: their work; exit: call again at the turn end).
    - `AGENT_HIBERNATE_UNAVAILABLE` with the reason for other non-hibernatable states; the seat is untouched.
    - Rate-limit exception: allowed when the seat's transcript has a rate-limited API error after its last input, even on the limit footer or menu; the saved recipe is used.
    - Without `hibernate`, `pty_close` is unchanged.
    - `AITERM_CLAUDE_CONFIG_ROOTS` never reaches a seat's environment.
    - `wait.error` carries the full transcript limit line, and `failure.category` matches "You've hit your <word> limit" without a 429.
  - E5 (requested 2026-11-09): a Claude transcript record with `isApiErrorMessage:true` and `error:'rate_limit'` (the CLI's own field; seen with `apiError:'model_requires_usage_credits'` and no `apiErrorStatus`) gives `failure.category:'rate_limited'` with its text in `wait.error`, also when Stop fires after it (the turn is not `done`). E4's rate-limit exception covers this record too.
  - E3. `agent_auth` accepts `configuration_root` on `start`. The auth session keeps it, and `respond`, `cancel` or `status` for that session with a different root get `AGENT_CONFIGURATION_ROOT_REJECTED`. `status` returns `account_label`: the `email` field of `claude auth status --json`, or null when not logged in or absent. No tokens anywhere.
  - No reset-time parsing is needed; execution reads it from usage.
  - E6 (agreed by Elegg 2026-11-11, Aiterm 0.70.23): the real record is `type:'assistant', isApiErrorMessage:true, error:'authentication_failed'` with no `apiErrorStatus`, text `Login expired · Please run /login` or `Not logged in · Please run /login` (CLI 2.1.310/2.1.319). Matcher in order: a rate limit or 429 stays `rate_limited`; then error kind `authentication_failed`, or `apiErrorStatus` 401, or (only for a record with neither) the text `Please run /login` / `OAuth token revoked` / `Invalid API key`. Result `failure.category:'authentication'`, the text in `wait.error`, also when Stop fires after it; `error_kind` stays `http_<status>` or null. The parent-delivery record's `category` gains the value; execution reads categories as plain strings (no closed enum).
  - E7 (agreed by Elegg 2026-11-11, Aiterm 0.70.23, body and terminals): for claude-code, `CLAUDE_CODE_OAUTH_TOKEN` is the login, not a recipe setting. A resume through `agent_launch` (`session_name` of a hibernated seat, with or without `require_existing_resume`) with `env_vars` leaves that name out of the env-name comparison on both sides; any other difference still conflicts. Named with a value: the launch value (private env line first on a terminal, then process env), stored in the new recipe. Named without a value or not named: the new recipe drops it and the seat resumes on the root's own login. `env_vars` omitted: the stored recipe unchanged. Resume values go through the same 0600 launch-env file as a fresh launch (never typed into the pane line).
    - Aiterm's own resume on `pty_send` / dispatch of a hibernated seat uses the stored recipe, so it keeps the older token. Execution's exit for that case is E6: the seat's failure finds its launch stamp older than the token file (`stale`), and only that seat gets a new seat plus the continuation message.
- Mika (usage), one login per slot (requested 2026-11-11): HarnessAuth uses the token login for every Claude slot: `login:'oauth_token'`, `token_file: prepared.tokenFile` (1st too; the 1st fallback without `accounts.prepare` keeps today's CLI login). The 「2つ目のアカウント」 wording of `HARNESS_AUTH_LOGIN_UNSUPPORTED` names the slot instead.
- Mika (usage), agreed 2026-11-08:
  - During an open slot auth session with existing credentials (accounts.list loggedIn=true or the pre-start status authenticated), usage reports waiting (認証中) with the existing account label; blocked means no credentials, and execution seat selection is unchanged.
  - HarnessAuth sessions and receipts are keyed by `(harness, slot)`; no slot means 1st, and non-Claude behavior is unchanged.
  - `slot` stays outside the strict authResponse binding, prompt digest and response object.
  - The selected slot is prepared (`accounts.prepare`) before every `agent_auth` action, and `configuration_root` is passed only privately.
  - Receipts carry `slot` and the nullable native `account_label`.
  - The typed account-card data contact covers both slot rows (login state, label, per-scope limits with reset, seats), and `allLimited`/`earliestResetAt`, all from `accounts.list()`.
- Molly (parent, common HTTP/MCP): the route for `accounts.list` (the `POST /api/accounts/rules` route is removed), private port injection, SSE topic `settings`, and `account: seatAccount(botId)` in Bot items.
- Clients (Admi for Web; the Apple and Windows owners): render the two slot rows 「1stアカウント」/「2ndアカウント」, the both-limited banner, and the seat's slot on the member card. A limit shows its scope: `'all'` as 「上限中 (HH:MMに解除)」, a family as 「Fableのみ上限中 (23:00に解除)」. Times are shown in JST (with the date when it is not today); a null reset shows as 解除時刻不明.

## Live acceptance (Owner's definition 2026-11-09 06:3x JST: a real limit, per model)

A test member (Claude, Fable) is the subject. No quota is burned on purpose and no limit text is faked.

1. Precondition: the 1st is limited for Fable for real, both slots are logged in, and E5 is live.
2. The member's first Fable turn really runs on the 1st: it was launched on the 1st, and its model is changed to Fable in place. The turn ends with the real limit record.
3. Expected: the (1st, fable) entry is recorded with the raw text and `resetAt`. A new seat of the member starts on the 2nd (old 1st seat left running), the continuation message is sent to it, and the same work completes on the 2nd from the Throughline handoff. The member card shows 2ndアカウント.
4. Change the member to Opus: it goes back to the 1st at the next idle boundary and answers there. Change it back to Fable: it goes to the 2nd.
5. At `resetAt` the entry clears, and Fable seats go back to the 1st at their next idle boundary. Record the actual time against `resetAt`.

Acceptance of the recovery (Owner 2026-11-11: 「エレグとN102は貴重な開発、試験素材。安易に回復させるなよ。」; Trony 2026-11-12: no manual continuation for anyone): after Aiterm 0.70.26 and this execution module are live, each member whose last turn is still the limit end eb8c94a5 cancelled without a continuation gets exactly one continuation: N102, bot-1f622329, bot-f81920b8, bot-fc291ae4 (their limit-ended seat is their only seat, 2026-11-12 01:15 JST). Molly (bot-39be7047) has worked on her 1st seat since, and Elegg was continued at 01:14 JST: their last turns have no limit end, so none. History: dc4b63be refused Esc on every hold (pty_key guard); eb8c94a5 cancelled all six holds and continued only Elegg (screen frame read as "continued").

## Not covered

- The limit text and the usage endpoint are Claude Code's own output, not a documented API. If a new wording or a changed endpoint gives no time, `resetAt` is null, and the 10-minute re-read plus the successful-turn exit still return the slot. The parser keeps the observed forms above as fixtures.
- A 1st without its token is not logged in (Trony/Owner 2026-11-11: the card showed 認証済み from an expired root `.credentials.json`, so the Owner believed the 1st login done while its card session still waited for the code). It is never marked signed out (no stamp). When no slot is usable the 1st is still selected and the launcher adds no login (the root's or host's own), so nothing is refused.
- A token that stops working is seen only when a seat's turn fails (E6); there is no background probe. A slot nobody uses stays shown as logged in until then.
- The label of a token slot is the root's recorded e-mail (`.credentials.json` login), not the token's account: a setup-token cannot read the profile endpoint (403, user:inference only). Display only.
- A slot logged in again under running seats (production 2026-11-09 06:04 JST, 1st changed to another account): the running seats kept answering. Which account a running seat bills until its next launch is not observable without reading tokens, so it is unverified.
- An engine handed over before this revision keeps its own registry copy and timers until it retires. While it still follows a member's turn it can try one more account move for that member from its stale copy (at most one extra seat; the member's queue and seat stay usable). Its reset timer can write its stale copy once; the running engine's next write replaces it.
- An armed hold whose Esc does not show `cancelled` is not pressed again by that engine; while it stays armed the member gets no continuation (two turns over one work), and at its reset Claude Code continues it by itself (`continued: true`, no message).
- Handover from eb8c94a5 (the live predecessor; its confirmRelease loop exits only on `transport.close`, which a handover never calls). That loop starts only right after an Esc whose cancellation was unconfirmed or unsent, which logs `limit hold cancellation unconfirmed after Esc` / `limit hold stop key not sent`, or from a loaded `stopped` entry, which eb8c94a5 never loaded: dc4b63be wrote `escaped`, and eb8c94a5 dropped it. Its waiting idle-boundary moves exist only for Claude members off the effective slot. Exchange precondition: no such line in the engine stderr since 2026-11-11 16:14:38Z, and no Claude member off the effective slot in `/api/accounts`. Also not between 18:55 and 19:05Z (a predecessor reset timer firing during the handover would write its stale registry once).
- Codex and other harnesses: no slots now. Adding them means one more root kind (`CODEX_HOME`) in `prepare`, E1–E3 for that harness, and its own limit signal.
