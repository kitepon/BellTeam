# OpenCode seat

Contract of the OpenCode harness across usage, runtime, auth mediation, execution, members, conversation and the apps. The Aiterm side is `docs/architecture/opencode-machine-adapter.md` in kitepon/aiterm-mcp.

## Scope
Main-server seats, developer profile only (same parent-side gate as gemini-web). OpenCode is a member's own harness: never a rate-limit fallback target, no automatic continuation, not a background-agent or first-run choice. Remote terminals are out: the trial credential is bound to the machine that signed in.

## Fixed names
| Item | Value |
|---|---|
| BellTeam harness id | `opencode`, shown as "OpenCode" |
| Aiterm harness for launch, configure, models and sign-in | `opencode-machine` |
| Model id | OpenCode's own full id: `google-ai-plan/<model>` or `google/<model>` |
| Fuel | the provider part of the model id: `google-ai-plan` = `trial`, `google` = `credit`; every other provider is refused |
| Aiterm launch set | `model`, `allowed_providers` = only the chosen model's provider, `env_vars` = `["GEMINI_API_KEY"]` for credit, no key name for trial, and `reasoning_effort` when the member has one. They always change together: on a resume, giving `allowed_providers` selects the replacement, then `model` is required, `env_vars` is the complete new list (omitted = none) and an omitted effort means the new model's default. A failed resume keeps the old set |

## Ports for the apps
| Port | Contract |
|---|---|
| `GET /api/models` | key `opencode` present only when the seat may use it. Each model has `fuel: "trial" \| "credit"`, and `display_name` is 「<model>（お試し）」 or 「<model>（100ドル枠）」, answered in the caller's Accept-Language like the other texts of this route. Credit models are listed only while the switch is on |
| Switch read | `GET /api/settings`, item `openCodeCredit`, title 「OpenCodeで100ドル枠を使う」 (in the caller's Accept-Language like the other settings), no fields, `enabled` (default false). Absent without developer access |
| Switch write | `PATCH /api/settings/openCodeCredit` with `{"enabled": true \| false}`. Refused without developer access, by the same parent-side gate as gemini-web. Owner only: a seat gets 403 `SETTINGS_FEATURE_OWNER_ONLY`, because the switch spends paid credit |
| Install and sign-in | existing `/api/harness-auth` row and routes, id `opencode`; row and routes behind the same gate |
| Failure | a conversation row, see below |

Switching without an app: any Bot calls `update_bot {harness:"opencode", model}` for the member, or the member calls `update_self`.

Sign-in text shown with the URL: 「Googleで許可すると、最後に 127.0.0.1 で始まるページが開けずに止まります。それで正常です。そのページのアドレスを全部コピーして、下の入力欄に貼ってください。」 The pasted address goes to `agent_auth` with `action:"input"`; `allowed_providers` is `["google-ai-plan"]`. The address holds a one-time code: never log it.

## Failures
A failed turn adds one row to the conversation at the place of the answer: the existing interim word with `kind:"error"`, `text` = the plain message, plus the new optional field `code`. Apps translate by `code`, and show `text` when `code` is missing or unknown to them; the row therefore always returns `code` for the cases below. Execution fills both from provider and `failure.reason`; conversation stores and returns `code`. The delivery status follows the existing rule: `rate_limited` = delivered, other turn errors = failed. The row exists in both cases.

| Provider | `failure.reason` | `code` | Message |
|---|---|---|---|
| `google-ai-plan` | `plan_not_eligible` | `OPENCODE_TRIAL_ENDED` | お試しの期間が終わりました。別のAIかモデルに切り替えてください。 |
| `google-ai-plan` | `allowance_used` | `OPENCODE_ALLOWANCE_USED` | お試しの今月分を使い切りました。別のAIかモデルに切り替えてください。 |
| `google-ai-plan` | `sign_in_required` | `OPENCODE_SIGN_IN_EXPIRED` | Googleのログインが切れました。AIの認証からログインし直してください。 |
| `google-ai-plan` | `provider_unavailable` | `OPENCODE_NOT_SIGNED_IN` | OpenCodeにまだログインしていません。AIの認証からログインしてください。 |
| `google` | `quota_used` | `OPENCODE_CREDIT_USED` | 100ドル枠を使い切りました。別のモデルに切り替えてください。 |
| `google` | `sign_in_required`, `provider_unavailable`, or auth mediation gives no key | `OPENCODE_KEY_PROBLEM` | 100ドル枠の鍵を使えませんでした。鍵の設定を確かめてください。 |
| both | `rate_limit` (429 retries exhausted) | `OPENCODE_RATE_LIMITED` | Googleが混み合っていて、今は答えられませんでした。少し待って、もう一度送ってください。 |
| `google` | none: BellTeam refuses before sending | `OPENCODE_CREDIT_OFF` | 「OpenCodeで100ドル枠を使う」がオフなので、送っていません。オンにするか、お試しのモデルに切り替えてください。 |
| both | any other error | none | the provider's own text, unchanged |

- 429: OpenCode retries at most 10 times, each wait at most 15 min (about 84 s in all without Retry-After, up to about 2.5 h with it), then fails with `provider.rate-limit` (-32603). During a wait the chat shows the provider's message and the next try time from `_meta["opencode/retry"]`; Stop ends it. Aiterm proves this with its mock.
- Aiterm sends `failure.reason` only for `opencode-machine`: `recoverableTurnFailure` accepts an exact key list, so other harnesses must not get a new key. For OpenCode that function returns null, which is the wanted result: no automatic continuation.

## Functions
```mermaid
flowchart LR
  App[Apps / update_bot] --> Members[members: harness id, developer gate]
  App -->|developer gate| Usage[usage: install row, sign-in, openCodeCredit]
  Usage -->|cli.install| Runtime[runtime: installer, AGENTS.md, shared MCP servers]
  Usage -->|"agent_auth opencode-machine, google-ai-plan"| Aiterm
  Members --> Exec[execution: catalog, launch, resume, fuel check]
  Usage -->|openCodeCredit| Exec
  AuthM["auth mediation: geminiKey.acquire"] -->|IPC| Runtime
  Runtime -->|"openCodeKey() in memory"| Exec
  Exec -->|"launcher stdin: privateEnv GEMINI_API_KEY"| Launcher[seat launcher / short-lived Aiterm client]
  Launcher -->|"model + allowed_providers + env_vars, per-seat MCP headers"| Aiterm[Aiterm: opencode-machine]
  Aiterm --> OC[opencode acp]
  Aiterm -->|"stream, outcome, failure.reason"| Exec
  Exec -->|"error row: text + code"| Conv[conversation]
```

## Data flow
```mermaid
flowchart LR
  Profile[("members: harness, model")] -->|model id| Check{execution: fuel check}
  Settings[("usage: openCodeCredit")] -->|on or off| Check
  Queue[("BellTeam queued receipt")] -->|message, sent only to an idle seat| Check
  Check -->|"trial: model, allowed_providers, no key name"| Launch[Aiterm launch or resume]
  Key[("auth mediation: Gemini API key")] -->|in memory, only while on| Check
  Check -->|"credit: model, allowed_providers, GEMINI_API_KEY on stdin"| Launch
  Check -->|"credit while off: OPENCODE_CREDIT_OFF"| Rows
  Launch --> Seat["opencode acp"]
  Seat --> Data[("OpenCode data directory: conversation, Google sign-in")]
  Seat -->|"answer, retry wait, provider + failure.reason"| Rows[("conversation rows: text, code")]
  Rows --> App[Apps]
```

### Key port
| Step | Owner | Contract |
|---|---|---|
| `geminiKey.acquire {}` | auth-mediation | child IPC method built like `repoRead.acquire`: fixed internal caller `internal:bellteam-opencode`, no seat, socket, MCP or CLI transport. Returns `{ok:true, key}` or `{ok:false, outcome}`. The key custodian files the key and the grant |
| `openCodeKey()` | runtime | hands that result to execution in memory. No cache, file or log |
| `privateEnv {names:["GEMINI_API_KEY"], resolve}` | execution | `AitermClient.call` today allows it only for terminal or remote `agent_launch`, and `run-seat-aiterm-launch.mjs` refuses it for a local launch. Widen both for harness `opencode-machine` only: local `agent_launch` (resume included) and `agent_models`. The value travels on the launcher's stdin or in the short-lived client's memory, never in argv, a file or a log |

`resolve` runs only after the switch was read as on. A trial launch passes none of `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, even if the server's own environment has one.

## State: one seat's fuel
The fuel check = provider of the model, and for `google` the switch. It runs before every launch, every resume and every real send, never only at acceptance.

| State | Event | Next |
|---|---|---|
| trial, idle | message | runs on `google-ai-plan`; no key in its process |
| credit, idle, switch on | message | runs on `google` with the key |
| any, busy | message | nothing is typed: Aiterm refuses the seat with `AGENT_SEND_BUSY` (`send_effect: not_started`; also before the seat is ready and while an approval is open), BellTeam keeps the message under its own queued receipt and sends it after the turn, with a new fuel check |
| busy | 429 | waits as described under Failures; ends by an answer, by the last retry or by Stop |
| any | model change, same provider | `agent_configure` |
| trial, idle | change to a credit model, switch on | stop, then resume the same conversation with the credit set |
| credit, idle | change to a trial model | stop, then resume the same conversation with the trial set; the key is not in the new process |
| any, busy | change to the other provider | applied when the turn ends |
| trial | trial ended, allowance used or sign-in expired | error row; the next message tries again |
| credit, idle | switch turned off | the process is closed and stays closed |
| credit, busy | switch turned off | the running turn finishes, then the process is closed |
| credit, closed, switch off | message, also one queued earlier | not sent; row `OPENCODE_CREDIT_OFF`. Leaves by switch on or by a trial model |
| any | Body or seat restart | switch from settings, model from the profile, fuel check, then resume |
| resume refused | | delivery fails with the reason; never a new conversation and never the other provider |

## Invariants
1. No automatic move between trial and credit. `allowed_providers` holds only the chosen model's provider, so OpenCode's helper model and subagents stay on the same fuel.
2. Only a credit seat, and the model-list read while the switch is on, ever receive the key. It is never written to an OpenCode config or credential file.
3. The agent on a credit seat, and other seats of the same OS user, can read the key from the process. Closing the process does not take back a value already read. The protection is therefore on the key itself: restricted to the Gemini API, in its own project, with a hard spend limit in force. The hard limit is the Prepay account with auto-reload off: auto-reload stays off, because the monthly cap can overshoot for about 10 minutes and resets each month. The switch stays off until all three are in force. A leaked key can still use up the shared balance, which also stops the narration key. If the value ever appears in a conversation, log or tool output, tell the key custodian (Sakura), who replaces it. Accepted by Sakura for the first version on 2026-12-31; calling Gemini through the auth-mediation HTTP route is a later improvement.
4. While the switch is off no turn starts on `google`.

## Module notes
- **usage**: feature ids are also listed in `usage/services.mjs`, `projection.mjs`, `process-schema.mjs` and `state-compatibility.mjs`; follow `thinkingDisplay` so old and new module versions still start together. Do not add `opencode` to the first-setup `HARNESS_KIND`/`HARNESSES` or to `CLI_IDS`, which also validates fallback steps.
- **runtime**: OpenCode is one more entry of the "最新版を入れる" installer; run its `postinstall.mjs` explicitly. Write `~/.config/opencode/AGENTS.md` with the full common rules: `~/.claude/CLAUDE.md` holds only `@AGENTS.md`, which OpenCode does not expand. One route per MCP server: `bellteam` and `call-bridge` only through the launch, the other shared servers only through the OpenCode config.
- **execution**: extend `localSeatMcpArgs` to `opencode-machine` for the per-seat headers. Permission modes, also after a resume:

| BellTeam mode | OpenCode mode | `auto_approve` |
|---|---|---|
| Turbo | `build` | true |
| Supervised | `build` | false; the request appears as an approval |
| Plan (a separate choice, with either of the above) | `plan` | as chosen above, like the other ACP seats in `modeControlLines` |

- **conversation**: read `opencode-machine` as an ACP harness in machine-stream; show the retry wait; store `code` on the error row.
- **Aiterm**: busy refusal, resume with a new launch set, `env_vars` on `agent_models`, the retry end and its reason, proof that the subagent tool cannot write on a read-only seat.
- Hooks: OpenCode has plugins instead of the hook files BellTeam writes. Throughline, Ratchet, RTK and Lattice hooks do not run on these seats in this version; MCP and AGENTS.md do.

## Rollback
Older versions refuse an unknown harness id and an unknown setting. In this order: move every `opencode` member to another AI, remove the stored `openCodeCredit` key, then roll back. An older conversation module skips the saved error rows that carry `code` and logs them as `MESSAGE_LOG_INVALID`.
