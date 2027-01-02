# Unified decision client, mutual fallback, and busy-seat DM offload (`routing-ai`)

Design for `routing-ai-and-clone-offload-20270102/d2-n102-conversation-design` (design only; no code changes in this branch).

Aligned with:
- `usage` (`routing-settings.md`, branch `mika/routing-ai-usage-design` @ `68d62b3a6aa6e2aff5a5b9416db203d5b1ca5fe1`) — owns settings schema, dual 0600 secret storage, `GET/PATCH /api/settings/routing`, and `p_routing_config`.
- `seat-clones` (`README.md` §11, branch `blue/routing-ai-seat-clones-design` @ `9bf21b6c27b9aee34c3d61fa04a27f092e890980`) — owns `p_clone_launch`, personal-chart ad-hoc plan lifecycle, `reportBack`, recursion guard, and `returnOffloadedDm` trigger.
- `integration` (`spawn_clone` MCP tool, out of scope for `conversation`).

Scope boundary: `conversation` owns the shared Decision AI HTTP client, provider adapters, mutual fallback, bounded cooldown timer, room routing wiring, busy-seat incoming `sendmessage` auto-offload in `runSaved`, and `p_clone_delivery` handlers (`deliverCloneReport`, `returnOffloadedDm`). `conversation` never stores API keys or writes settings files.

## 1. Shared decision client & provider adapters

One shared client in `src/conversation/routing.mjs` (replacing the TypeSafe-only endpoint check) exposes a single `decide({ state, questions, timeoutMs = 1500 })` interface to both `room-routing.mjs` and `durable-message-receipts.mjs`.

| Provider | Endpoint (exact allowlist) | Model | Auth header | Key rule |
| --- | --- | --- | --- | --- |
| `typesafe` | `https://api.typesafe.ai/v1/systemone` (`POST`) | `jev-latest` | `authorization: Bearer <key>` | `providers.typesafe.apiKey` |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta/decisions` (`POST`) | `gemini-decision-2` | `x-goog-api-key: <key>` | `providers.gemini.apiKey` (Paid tier only; separate from `openCodeCredit`) |

- `ConversationRouting.withRouting` allowlists **both** exact HTTPS endpoints above and rejects any other URL with `CONVERSATION_ROUTING_ENDPOINT_INVALID`, so credentials can never be sent to an arbitrary host.
- Normalized question types supported by both adapters:
  - `noul`: `{ type: "noul", instructions, criteria: { true, false } }` -> `{ noul: number }` (calibrated probability in `[0, 1]`).
  - `choice`: `{ type: "choice", instructions, criteria: { [optionId]: description } }` -> `{ choice: string }` (selected option id; callers validate membership).
- Response mapping:
  - TypeSafe adapter maps directly to/from `POST /v1/systemone` (`result.answers[id].noul` / `.choice`).
  - Gemini Decisions adapter maps the same `state` + `questions` into `POST /v1beta/decisions` with `model: "gemini-decision-2"` and `x-goog-api-key`; exact request/response field names will be verified against live Google Gemini Decisions docs before coding `i2-n102-conversation`.
- Zero-leakage rule: keys are obtained only through `usage.routing.read` inside `withRouting`, cleared in `finally`, invalidated immediately when `routing.changed` advances `epoch`, and never returned, logged, or placed in error objects.

## 2. Mutual fallback, bounded cooldown, and runtime status

For each `decide()` call:
1. Read `usage.routing.read` (fresh epoch + `priority` + `features` + configured providers).
2. Build provider order: `[priority, other]` filtered to providers with `configured && apiKey`. If empty, return `{ unavailable: true, reason: null }` (never throw into message send).
3. Skip any provider currently in `coolingDown` (unless it is the only configured provider and its cooldown timer has reached `probeDue`).
4. Call the candidate provider with `AbortSignal.timeout(timeoutMs)` (default `1500 ms`).
5. On error, classify into `usage`'s closed `fallbackReason` enum:

| Failure | `fallbackReason` | Cooldown behavior |
| --- | --- | --- |
| HTTP `402` (quota/credit exhausted) | `"quota"` | Bounded cooldown: **30 min** |
| HTTP `429` (rate limited) | `"rate_limit"` | Bounded cooldown: `Retry-After` clamped to `[10 s, 10 min]`, default **60 s** |
| HTTP `401` / `403` (auth/key invalid) | `"auth"` | Bounded cooldown: **5 min** (self-exits even without a save; immediate reset on save) |
| Timeout / `AbortError` | `"timeout"` | No cooldown (single-request fallback to secondary only) |
| HTTP `5xx` / network error / invalid JSON | `"server_error"` | No cooldown (single-request fallback to secondary only) |

- If the primary fails and the secondary is configured and not cooling down, immediately try the secondary within the same `decide()` call.
- If the secondary succeeds, record `state = "fallback"`, `activeProvider = secondary`, `fallbackFrom = primary`, `fallbackReason`, `cooldownUntil` (ISO-8601 if primary entered cooldown, else `null`).
- If both fail (or only one is configured and it fails), return `{ unavailable: true, reason }` and record `state = "unavailable"` with the last `fallbackReason` and earliest `cooldownUntil` (if any).
- Each provider's cooldown state follows [`src/conversation/routing-provider.machine.json`](../../../../src/conversation/routing-provider.machine.json):
  - Single canonical `ConversationRouting` + `routing-provider.machine.json` lives in the Body parent (C1); the `conversation` child invokes validated effects `routing.roomEnabled` and `routing.chooseRoomMember` so no raw API keys cross into the child and cooldown state stays single-owner.
  - Gemini Decisions wire schema uses `input` (serialized JSON, NOT `state`) and `noul` with `{ type, instructions }` only (folding criteria into `instructions` to avoid HTTP 400 on unknown fields). Gemini HTTP `400` with `API_KEY_INVALID` / `PERMISSION_DENIED` maps to `"auth"` (`5m` cooldown + immediate fallback); other `4xx` (`400`/`404`/`422`) map to `"request_invalid"` (single-request fallback, `lastErrorCode` recorded, no 30m billing cooldown).
  - DM offload Stage 1 **Always main** includes `image_assets`, `file_assets`, and `offload_returned_from` (no regex divert on `<plan>/<task>` substrings in peer DM prose). Stage 2 sends `{ toId, toName, toRole, excerpt }` in `recentOutbound`, `{ fromId, fromName, fromRole, excerpt }` in `incoming` (~1500 chars, no secret/attachment payloads). Stage 3 re-checks `!transport.isIdle(target)` right after `decide()`, settles the original receipt `'delivered'` on `{ accepted: true }`, and implements `returnOffloadedDm` as a durable idempotent main-lane receipt (`retract-${deliveryId}`, `offload_returned_from: deliveryId`).
  - `available` --(`COOLDOWN`)--> `coolingDown` --(`TIMER_EXPIRED`)--> `probeDue` --(`PROBE_OK`)--> `available` (or `COOLDOWN` -> `coolingDown`).
  - `RESET` (triggered by `routing.changed { enabled, epoch, resetCooldown: true }` from `usage`) transitions **every** provider immediately back to `available` and clears all timers and fallback metadata.
  - All timers call `.unref?.()`. State is memory-only: a process restart starts cleanly in `available`.
- `readRoutingRuntime()` (read-only callback injected into `usage.http-api.mjs` for `GET /api/settings/routing`) returns `{ state, activeProvider, fallbackFrom, fallbackReason, cooldownUntil }` with zero secrets and zero periodic SSE spam.
  - `state`: `"inactive"` (disabled or no keys), `"normal"` (using primary), `"fallback"` (using secondary after primary failure/cooldown), or `"unavailable"` (last attempt failed on all configured providers or all cooling down).

## 3. Room routing (`src/room-routing.mjs`)

- `chooseRoomMember({ room, message, members, defaultBotId, decide })` delegates directly to the shared decision client (keeping `fetcher`/`apiKey` compatibility only for direct unit tests).
- Sends the same two questions (`clear: noul`, `owner: choice`) with `ROUTING_TIMEOUT_MS = 1500` and `CLEAR = 0.6`.
- When `features.roomRouting === false`, `members.length < 2`, no provider succeeds, `clear < 0.6`, or `owner` is not in `members`, returns `{ botId: defaultBotId, routedBy: 'jev-fallback' }`. A room message is never held or dropped.

## 4. Busy-seat incoming `sendmessage` auto-offload (`runSaved`)

Runs inside `src/durable-message-receipts.mjs#DurableMessageReceipts.runSaved(deliveryId)` **before** marking a non-clone-addressed DM `dispatching`. If any gate says "main", or if offload fails/times out, `runSaved` falls straight through to normal main-seat dispatch with zero lost or held messages.

### Stage 1: Deterministic rules (no Decision AI call)

1. **Always main** if any of these hold:
   - `features.cloneOffload !== true` or `routing` is disabled / has no configured key.
   - `record.to_seat` is already set (addressed to a clone), `this.toMain.has(deliveryId)` (already handed back via `returnOffloadedDm`), or delivery already offloaded.
   - Sender is Owner (`from === 'user'`), or message is system / schedule / approval / reply-to-active-turn (`record.session_id`, `call_event`, `reply_to` matching active turn, `from === 'scheduler'`, `from === 'approval-box'`, etc.).
   - Target seat is not clone-capable (no `seat-clones` launch port injected, or execution reports seat unsupported).
   - Main seat is **idle** (not currently running a turn).
2. **Direct clone (skip Stage 2)** if the incoming Bot DM explicitly names another startable own-lane task (`<project>/<plan>/<task>` or `<plan>/<task>`) unrelated to the main seat's active task -> go directly to Stage 3 with `mode: "task"`.
3. Otherwise proceed to Stage 2.

### Stage 2: Minimal-context atomic Yes/No judgments

One batched call to `decide({ state, questions, timeoutMs: 1500 })` with minimal, non-secret context:
- `activeTask`: short ID/title of main seat's active task (if any).
- `currentPrompt`: ~300-char excerpt of main seat's current turn prompt.
- `recentOutbound`: last 3–5 outbound `sendmessage` summaries from main seat (`{ to, excerpt }`).
- `incoming`: `{ fromName, fromRole, excerpt }` of the incoming DM.

Three atomic `noul` questions (no "should we offload?" prompt):

| Question ID | Judgment | `true` criterion | `false` criterion |
| --- | --- | --- | --- |
| `isReplyOrReport` | Is `incoming` a reply, answer, ACK, or result/failure report to a request or wait from the main seat (see `recentOutbound` / `currentPrompt`)? | Replies to, answers, acknowledges, or reports status/failure for something the main seat asked or waited on. | Introduces a brand-new topic or request unrelated to `recentOutbound` or `currentPrompt`. |
| `touchesSameTarget` | Does `incoming` refer to, inspect, or change the same file, branch, PR, task, service, or decision target as `activeTask` / `currentPrompt`? | Mentions or depends on the same task, file, branch, PR, or decision the main seat is actively working on. | Targets a clearly different task, module, PR, or topic with no shared target. |
| `isStandaloneRequest` | Is `incoming` a self-contained new work request that another copy of this seat could carry out independently without reading the main seat's in-progress turn? | Contains enough concrete scope to start independent work on its own. | Depends on unstated context from the active turn, is pure chat/notice, or asks a quick question tied to live state. |

**Strict safety-biased truth table in code** (never in the model prompt):

| `isReplyOrReport` | `touchesSameTarget` | `isStandaloneRequest` | Outcome |
| --- | --- | --- | --- |
| `<= 0.3` | `<= 0.3` | `>= 0.7` | **Offload** -> Stage 3 (`mode: "adhoc"`) |
| Any other combination (including any value in `(0.3, 0.7)`, timeout, error, or `unavailable`) | * | * | **Stay on main** (normal `runSaved` dispatch) |

### Stage 3: Launch via `seat-clones.p_clone_launch` & `todo retract` safety valve

- Calls `seat-clones.p_clone_launch.launch(input)` matching Blue's `seat-clones/README.md` §11.1:
  - `botId`: `record.target`
  - `origin`: `"dm_offload"`
  - `mode`: `"task"` (Stage 1 direct hit) or `"adhoc"` (Stage 2 offload)
  - `task` (for `"task"`) or `adhoc: { requestId: deliveryId, title, prompt: record.message, from: record.from_identity?.name ?? record.from }` (for `"adhoc"`)
  - `reportBack`: `false`
  - `dmOffload`: `{ deliveryId }`
- If `launch` returns `{ accepted: true, cloneId, sessionName, taskKey }`:
  - Marks the delivery receipt handed off to the clone (does **not** dispatch to the main seat).
  - Records `{ cloneId, taskKey }` for audit/tracking.
- If `launch` returns `{ accepted: false, effect: "not_started" }` or throws/times out:
  - Falls through silently to normal main-seat dispatch in `runSaved` (zero dropped DMs).

### `p_clone_delivery` additions (called by `seat-clones`)

Matching Blue's `seat-clones/README.md` §11.4–11.6:

1. `returnOffloadedDm({ botId, cloneId, deliveryId, taskKey, reason, note }) -> { accepted: true }`
   - Called by `seat-clones` only when a `dm_offload` clone ended without `status === "done"` (`retracted` / `handedBack`, `usage_limit`, `kept`, `stopped`).
   - Idempotent on `deliveryId`: if already returned or unknown, handles cleanly (`accepted: true` on duplicate; `MESSAGE_INPUT_INVALID` / `BOT_NOT_FOUND` on invalid input so `seat-clones` clears `pending`).
   - Routes the original DM back to the main seat via existing `routeToMain(deliveryId, route)` with a 1-line handoff note (`[clone <taskKey> retracted: <reason>] <note>`) prepended/attached so the main seat resumes with context.
   - Calls `this.report(() => this.onPending(deliveryId))` to wake the main lane immediately.
2. `deliverCloneReport({ botId, cloneId, cloneNumber, taskKey, outcome, evidence, summary, note }) -> { accepted: true }`
   - Called by `seat-clones` when `reportBack.enabled` is true.
   - Deduplicated on `(cloneId, taskKey, outcome)`.
   - Delivers one concise report message to the parent seat (`botId`) and returns `{ accepted: true }`.

## 5. Safety guards & mixed-version behavior

| Guard | Named Protection | Self-Exit Proof |
| --- | --- | --- |
| Provider cooldown (`402`: 30m, `429`: clamped `10s–10m` / 60s, `auth`: 5m) | **Quota/rate-limit storm & repeated failing calls** | Timer expiry moves `coolingDown -> probeDue -> available`; `routing.changed { resetCooldown: true }` resets to `available` immediately; process restart resets memory state |
| Safety-biased truth table (`<=0.3`, `<=0.3`, `>=0.7`) | **Misrouting replies/reports or conflicting work to a clone** | Any uncertainty, timeout, or error defaults immediately to main seat (no hold, no retry loop) |
| `returnOffloadedDm` idempotency on `deliveryId` | **Lost or duplicated DM on clone retract** | First call routes back via `routeToMain` and wakes main lane; duplicates return `{ accepted: true }` |
| `deliverCloneReport` idempotency on `(cloneId, taskKey, outcome)` | **Duplicate completion wakes to main seat** | Re-delivery of same tuple returns `{ accepted: true }` without appending a second row |

| Mixed-version pair | Behavior |
| --- | --- |
| Old `usage` (returns only `{ enabled, epoch, apiKey }`) | Shared client treats TypeSafe as the sole provider, `roomRouting: enabled`, `cloneOffload: false` |
| Old `seat-clones` (no `p_clone_launch`) | Stage 3 gets unavailable/error and falls through cleanly to normal main-seat dispatch |
| New `seat-clones` with old `conversation` (no `deliverCloneReport` / `returnOffloadedDm`) | Per Blue §11.8, `seat-clones` keeps `pending = true` and retries on 60 s `tick` until upgraded |

## 6. Public decision port `p_decision` (connection AI check)

Design for `feat-lattice-connection-ai-check-20270102/d2-n102-conversation-design`. Flow: [module.c4](module.c4) view `conversation_e_decision_port`. The question texts and the truth table belong to `lattice`; the IPC effect `routing.decide` belongs to `integration`.

**Holder.** The port is `decide` of the one instance that the Body parent makes with `createConversationRouting` (`src/conversation-services.mjs`) and already shares with room routing and DM offload. No second instance, no new wrapper. `integration` hands only `decide` to the `lattice` side; keys, `changed` and `withRouting` are not part of the port.

**Input.** `decide(null, { state, questions, timeoutMs, feature })`

| Field | Rule |
| --- | --- |
| first argument | caller context passed to the settings read; the Body read ignores it, pass `null` |
| `state` | string or JSON-serializable object |
| `questions` | `{ id: question }`; `noul`: `{ type, instructions, criteria: { true, false } }`, `choice`: `{ type, instructions, criteria: { optionId: text } }` |
| `timeoutMs` | positive integer, per provider attempt (default 1500). With fallback one call can take twice this plus the settings read |
| `feature` | `'connectionCheck'` for this consumer. `integration` sets it; the child does not choose it |

**Output.** `{ answers: { id: { noul } | { choice } }, provider, fallback }`, or `{ unavailable: true, reason, lastErrorCode }` when routing is disabled, the feature is off, no key is configured, or every provider failed or is cooling down. `noul` is checked to be a finite number; the range is not checked.

**Errors and fail-open.** Provider failures never throw. `decide` does throw for a settings read that fails or is malformed (`CONVERSATION_ROUTING_INPUT_INVALID`), a settings save during the call (`CONVERSATION_ROUTING_STALE`), and an unsupported question or timeout. The caller of the port treats every throw as `unavailable` and lets the work continue; `integration` validates the question shape and `timeoutMs` at its IPC boundary.

**Feature flag.** `normalizeRead` accepts `features.connectionCheck` as an optional boolean: omitted (older settings, and the legacy one-key shape) means `true`; any other type is `CONVERSATION_ROUTING_INPUT_INVALID`. `enabled: false` still wins.

**Shared failover and cooldown.** `routing-provider.machine.json` runs once per provider in the one instance and has no feature dimension, so `roomRouting`, `cloneOffload` and `connectionCheck` share cooldown, priority and the runtime status of `readRoutingRuntime()`. A `429` caused by a daily scan therefore also moves room routing to the other provider; `lattice` keeps its scan concurrency bounded.

**Two rules for a shared instance.**

1. A success that arrives while the provider is `coolingDown` (a request sent before another call got `429`/`402`/auth) leaves the cooldown as it is, as the machine draws it.
2. A call whose feature is off while routing is enabled returns `unavailable` without overwriting the runtime status, which belongs to the features in use.

## 7. `caveatIntervention` and the auth-mediation route

Design for `feat-caveat-standard-tool-20270103/d2-n102-conversation-design`. Flow: [module.c4](module.c4) view `conversation_e_decision_brokered`. Questions, thresholds and the notice belong to Caveat; the trigger belongs to `execution`; the wiring belongs to `integration`. Everything of section 6 (input, output, fail-open) holds.

**Feature.** `feature: 'caveatIntervention'`. `normalizeRead` accepts `features.caveatIntervention` as an optional boolean, omitted = `true`, like `connectionCheck`; `usage` owns the saved value. The Caveat questions are `noul` only, so both provider adapters serve them unchanged.

**Two credential routes, only for this feature.** Per provider in priority order:

1. **auth-mediation** (F14 `http`, the Body's own caller socket). Items `http bellteam-decision-typesafe` (`http_auth=bearer`) and `http bellteam-decision-gemini` (`http_auth=header:x-goog-api-key`), `http_methods=POST`, `http_base` = the provider origin. The item fixes the destination; conversation sends only the path of the allowlisted endpoint. The key never enters the Body's settings read or this module.
2. **Settings key** of the same provider, when route 1 gave no provider response (no item, no grant, stopped, module down or error, deadline). A decision request changes nothing at the provider, so asking again is safe. This is the whole path of an install without 1Password.

A provider response from route 1 (any HTTP status) is that provider's answer: it is classified as today and the Settings key of the same provider is not tried. Then the next provider, then `unavailable`. A route-1 refusal starts no cooldown.

**Gate.** Route 2 keeps today's rule (`enabled` and a key). Route 1 needs no Settings key, so for this feature only the gate is `features.caveatIntervention`: `enabled: false` that only means "no Settings key" does not stop it. Switching the feature off stops both routes. `roomRouting`, `cloneOffload` and `connectionCheck` use Settings keys only, as before.

**Cooldown and status.** The two routes hold different credentials, so each (provider, route) runs its own `routing-provider.machine.json`: a bad or exhausted 1Password key never cools down room routing. `readRoutingRuntime()` reports the Settings keys only; route-1 results do not write it.

**Injected transport.** `createConversationRouting({ read, authHttp })`. `integration` provides `authHttp({ name, method, path, headers, body, timeoutMs }) -> { outcome, status, headers, body }` over the Body caller socket (op `http`, `body` base64, as the socket protocol has it) and ends the wait at `timeoutMs`. Without `authHttp`, route 1 does not exist. No new auth-mediation port is needed.

**Time.** `timeoutMs` is per attempt; four attempts are possible. A cold 1Password read takes longer than 1500 ms, and this call runs after a turn has ended, so the caller passes a longer deadline (suggested 5000 ms) and the items set `cache_seconds`.

**Focused tests for the implementation:** route 1 granted; each non-granted outcome falls back to the Settings key; no Settings key at all; route-1 `429` does not cool the Settings route; feature off; other features never call `authHttp`.
