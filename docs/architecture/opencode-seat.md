# OpenCode seat

Contract of the OpenCode harness across usage, runtime, execution, members, terminals, conversation and the apps. The Aiterm side is `docs/architecture/opencode-machine-adapter.md` in kitepon/aiterm-mcp.

## Scope
A feature of every distribution: no developer gate (the gate of gemini-web stays and is not part of this). It works on the main server and on registered terminals. OpenCode is a member's own harness and a step of the rate-limit fallback list like the other AIs (see "Rate-limit fallback"). Everything that is not in "What is OpenCode's own" works as on the other AIs.

Two fuels, chosen by the model. Neither needs the other.

| Fuel | Who can use it | What the user gives | Google's data terms |
|---|---|---|---|
| `credit`: Gemini API key (the lasting way) | anybody with a Gemini API key; Google bills that key's project, and a monthly credit of a Google plan is only one way to pay for it | the key, once, in the settings | Paid Services when the key's project has billing |
| `trial`: Google AI Ultra pilot | a personal @gmail.com account that pays for Google AI Ultra, 18 or older; not Pro, Workspace or a non-paying family member | a Google sign-in on each machine, again every 7 days | Unpaid Services: Google may use the content and people may read it |

## What is OpenCode's own
OpenCode is built like the other ACP seats (Antigravity, Cursor, Grok) and uses their shared code. Only these may differ: the two fuels with their key and sign-in terms, the provider list, the failure texts, and the wire call for steer. Any other difference is a defect, not a design choice. A new harness is compared with the others row by row before its design is audited.

**Shared, not copied** (Owner, 2027-01-02). The missing features below are not closed by writing the same code or one more name for OpenCode:
- One harness table holds each harness's facts: ids, names, Aiterm harness names, protocol, how hooks are installed, what it cannot do and why. BellTeam's table belongs to members (`src/members/harnesses.mjs` today holds only the ids); Aiterm keeps its own in its machine-seat drivers, because each product runs alone.
- A module derives its list from the table through one port. A list of harness names written inside a module is removed, not extended.
- A feature is on for every harness in the table. An exception is a field in that harness's row with its reason, never a check for a harness name in the feature's code.
- What differs on the wire, such as the call for steer, is one function of the harness's driver; queue, receipt and record stay in the shared host.

Differences found in the code on 2027-01-02 that are not OpenCode's own. Each is closed by its module's owner, who removes the row.

| Feature the other AIs have | Where OpenCode is left out | Owner |
|---|---|---|
| Steer | Aiterm host option `refuseBusy`; `aiterm-transport.mjs` `sendToSession` | Aiterm (Elegg), execution (Kiro) |
| Clone seats | `clone-seats.mjs` refuses `opencode` | execution (Kiro) |
| Hooks: memory (Throughline), Ratchet, RTK, Lattice | `harness-entries.mjs` `HOOK_HARNESSES`; OpenCode takes a plugin instead of a hook file | runtime (Molly) |
| MCP inventory and the list of user tools | `mcp-inventory.mjs`, `run-seat-runtime.mjs` | runtime (Molly) |
| Seat approvals | `seat-approvals.mjs` `HARNESSES` | execution (Kiro) |
| KiteTab, Agent Desktop and KiteRecall on a terminal | `terminals/products.mjs` `GATED` | terminals (Crust) |
| First setup, background agent, sign-out | `CLI_IDS`, `HARNESS_KIND`, `harness-auth.mjs` `removable`; `team-background-summary.mjs` | usage (Mika); execution (Kiro) for the background run |
| Clean-up of old conversation files | `retention/transcripts-seat.mjs` | runtime (Molly) |
| Goal (OpenCode 2.7.0 has `/goal` itself) | Aiterm has no goal adapter for it; `bot-goals.mjs` `goalHarnesses` | Aiterm (Elegg), execution (Kiro) |
| Hooks on a terminal seat | `terminals/docs-sync.mjs`, `remote-seats.mjs` | terminals (Crust), execution (Kiro) |
| Seat capabilities | `execution-seat-capabilities.mjs` keeps its own lists of harness names | execution (Kiro) |

## Google's rules (read 2027-01-01)
Sources: [guide](https://aistudio.google.com/docs/google-ai-plan-in-other-apps), [announcement](https://blog.google/innovation-and-ai/technology/developers-tools/google-ai-ultra-eligible-coding-agents/), [API terms](https://aistudio.google.com/docs/terms), [keys](https://aistudio.google.com/docs/api-key), [billing](https://aistudio.google.com/docs/billing).

| Rule | What follows here |
|---|---|
| The pilot is fixed to end on 2027-01-09; an extension is only a possibility | No date in code: Google's refusal decides. If it has ended without an extension when the release is built, the release drops the trial: provider `google-ai-plan`, the sign-in row and its texts. The key fuel does not depend on it |
| One monthly allowance over all models and apps; changing the model does not reset it | `OPENCODE_ALLOWANCE_USED` names the API key as the way on |
| Reconnect every 7 days | `OPENCODE_SIGN_IN_EXPIRED` says so |
| A connection is bound to the machine that starts it; a remote machine signs in by itself, by pasting the final 127.0.0.1 address | One sign-in per terminal; a credential is never copied |
| Work and commercial code belong on a paid API key; no confidential or personal data on Unpaid Services | Said in the sign-in text, before the user signs in |
| Only listed apps; unlisted apps, unofficial plugins and proxies can lose access for good | OpenCode is listed. BellTeam starts the unmodified official CLI, whose own sign-in and requests are used; it never reads, copies or sends the Google credential. The guide does not say whether another product may start OpenCode: an open risk of the trial only |
| Unrestricted standard keys are refused; new AI Studio keys are limited to the Gemini API | The guide of the setting asks for a key made in AI Studio |
| At a prepaid balance of 0 every key of the billing account stops (HTTP 402); limits lag by about 10 minutes | `OPENCODE_API_LIMIT_USED`; the guide asks for prepay with auto-reload off |

## Fixed names
| Item | Value |
|---|---|
| BellTeam harness id | `opencode`, shown as "OpenCode" |
| Aiterm harness for launch, configure, models and sign-in | `opencode-machine` |
| Model id | OpenCode's own full id: `google-ai-plan/<model>` or `google/<model>` |
| Fuel | the provider part of the model id: `google-ai-plan` = `trial`, `google` = `credit`; every other provider is refused. The wire values stay; users read the names below |
| Fuel name in `display_name` | trial 「<model>（Ultraお試し）」, credit 「<model>（APIキー）」 |
| Setting id | `openCodeCredit` (stays), title 「OpenCodeでGemini APIキーを使う」 |
| Aiterm launch set | `model`, `allowed_providers` = only the chosen model's provider, `env_vars` = `["GEMINI_API_KEY"]` for credit, no key name for trial, and `reasoning_effort` when the member has one. They always change together: on a resume, giving `allowed_providers` selects the replacement, then `model` is required, `env_vars` is the complete new list (omitted = none) and an omitted effort means the new model's default. A failed resume keeps the old set |

## Ports for the apps
Texts are answered in the caller's Accept-Language, like the other texts of the same route.

| Port | Contract |
|---|---|
| `GET /api/models` | key `opencode` present in every distribution. Each model has `fuel: "trial" \| "credit"` and the `display_name` above. Credit models are listed only while the switch is on. Not installed, or neither signed in nor a key: the existing error entry of that harness, with the sentence that names the way out (install; or 「AIの認証」でログインするか、Gemini APIキーを登録してください。お試しのモデルは、端末で使う時も、このサーバーでのログインが必要です。) |
| Setting read | `GET /api/settings`, item `openCodeCredit`: `enabled` (default false), `status` (`unconfigured` without a key), `fields: [{key:"apiKey", label:"Gemini APIキー", secret:true, value:"", configured, required:true}]`, `guide {steps, link}` in the existing shape. The value is never returned |
| Setting write | `PATCH /api/settings/openCodeCredit` with `{enabled?, values?: {apiKey}}`. A missing `apiKey` keeps the saved key; `""` removes it. On without a key: 400 `FEATURE_UNCONFIGURED`; removing the key while on needs `enabled:false` in the same call. Spaces and line ends around a pasted key are removed first. A value that is not printable ASCII without spaces, or over 512 characters: 400 `FEATURE_VALUE_INVALID`. Owner only: a seat gets 403 `SETTINGS_FEATURE_OWNER_ONLY` for every write, because the key spends money |
| Setting screen | the generic feature editor. It shows `guide` when the item has one, and can remove a saved secret (Windows and Linux can; Apple gains it) |
| Install and sign-in | existing `/api/harness-auth` row and routes, id `opencode`, in every distribution. `remove` stays unavailable (Aiterm has no OpenCode sign-out) |
| Data terms of the trial | `startTerms` on the row, `terms_shown` on the start; see "Google's data terms come first" |
| Sign-in on a terminal | the same routes with `?terminalId=<id>`; the terminal's list has the `opencode` row. Install stays unavailable there, as for every AI. A terminal whose Aiterm is too old gets the existing "update Aiterm" refusal |
| Failure | a conversation row, see below |

Guide steps: 1. Google AI Studioで、Gemini APIのキーを作ります。2. 料金は、キーを作ったGoogleのプロジェクトにかかります。使いすぎを防ぐには、前払いにして自動追加をオフにします。3. キーを下の欄に貼って、オンにします。4. このキーは、APIキーのモデルを選んだメンバーのAIから読めます。BellTeam専用のキーにしてください。 Link: https://aistudio.google.com/apikey.

Switching without an app: any Bot calls `update_bot {harness:"opencode", model}` for the member, or the member calls `update_self`.

**Google's data terms come first.** The `opencode` row and every snapshot of it carry `startTerms` (text, in the caller's language), here and with `?terminalId=`. An app that knows the field shows it before every start, also when nobody is signed in yet, and sends `POST .../start` with `{"terms_shown": true}` after the user agreed. A start without it is refused with 409 `HARNESS_AUTH_TERMS_REQUIRED` and starts nothing; its sentence says that the app has to be updated for the trial and that the API key works in every version. `startWarning` cannot carry this: apps skip it while the sign-in is `blocked` (= not signed in), and Windows drops it for terminals. No server state: the check is on the one request.

`startTerms`: 「Google AI Ultraに入っている個人のGoogleアカウントで許可してください。お試し枠で送った内容は、Googleが製品の改善に使い、人が読むことがあります。仕事の秘密や個人情報を扱うメンバーには、APIキーのモデルを選んでください。」 With `?terminalId=` it ends with 「お試しのモデルを選ぶには、サーバー側の「AIの認証」でもログインが必要です。」

Sign-in text shown with the URL: 「許可すると、最後に 127.0.0.1 で始まるページが開けずに止まります。それで正常です。そのページのアドレスを全部コピーして、下の入力欄に貼ってください。」 The pasted address goes to `agent_auth` with `action:"input"`; `allowed_providers` is `["google-ai-plan"]`. The address holds a one-time code: never log it.

## Failures
A failed turn adds one row to the conversation at the place of the answer: the existing interim word with `kind:"error"`, `text` = the plain message, plus the optional field `code`. Apps translate by `code`, and show `text` when `code` is missing or unknown to them; the row therefore always returns `code` for the cases below. Execution fills both from provider and `failure.reason`; conversation stores and returns `code`. The delivery status follows the existing rule: `rate_limited` = delivered, other turn errors = failed. The row exists in both cases. Four codes are new names, because published apps hold a text for the old ones that speaks of a $100 credit: `OPENCODE_PLAN_NOT_ELIGIBLE` (was `OPENCODE_TRIAL_ENDED`), `OPENCODE_API_LIMIT_USED` (was `OPENCODE_CREDIT_USED`), `OPENCODE_API_KEY_PROBLEM` (was `OPENCODE_KEY_PROBLEM`), `OPENCODE_API_KEY_OFF` (was `OPENCODE_CREDIT_OFF`). An app that does not know a code shows `text`, so every published app shows the right sentence without an update. Apps keep the old names for rows saved before.

| Provider | `failure.reason` | `code` | Message |
|---|---|---|---|
| `google-ai-plan` | `plan_not_eligible` (Google answers the same for no Ultra and for an ended pilot) | `OPENCODE_PLAN_NOT_ELIGIBLE` | このGoogleアカウントでは、Ultraお試しのモデルを使えません。Google AI Ultraに入っていないか、お試しの期間が終わっています。APIキーのモデルか、別のAIに切り替えてください。 |
| `google-ai-plan` | `allowance_used` | `OPENCODE_ALLOWANCE_USED` | Ultraお試しの今月分を使い切りました。APIキーのモデルか、別のAIに切り替えてください。 |
| `google-ai-plan` | `sign_in_required` | `OPENCODE_SIGN_IN_EXPIRED` | Googleのログインが切れました。Googleの決まりで、7日ごとにログインが必要です。AIの認証からログインし直してください。 |
| `google-ai-plan` | `provider_unavailable` | `OPENCODE_NOT_SIGNED_IN` | OpenCodeにまだログインしていません。AIの認証からログインしてください。 |
| `google` | `quota_used` | `OPENCODE_API_LIMIT_USED` | Gemini APIの残高か上限を使い切りました。Google AI Studioで確かめるか、別のモデルに切り替えてください。 |
| `google` | `sign_in_required`, `provider_unavailable`, or no saved key | `OPENCODE_API_KEY_PROBLEM` | Gemini APIキーを使えませんでした。設定の「OpenCodeでGemini APIキーを使う」で、キーを確かめてください。 |
| both | `rate_limit` (429 retries exhausted) | `OPENCODE_RATE_LIMITED` | Googleが混み合っていて、今は答えられませんでした。少し待って、もう一度送ってください。 |
| `google` | none: BellTeam refuses before sending | `OPENCODE_API_KEY_OFF` | 「OpenCodeでGemini APIキーを使う」がオフなので、送っていません。オンにするか、別のモデルに切り替えてください。 |
| both | any other error | none | `opencode.noAnswer` (usage catalog) in the Owner's language (Gemini did not answer, another model may work), a line break, then the provider's own text. The language comes through the `openCode` port's `language`, passed only to an engine that exports `EXECUTION_OPENCODE_LANGUAGE`; without it the sentence is Japanese. No `code`, so apps show this text; without the provider's words, the existing failure sentence |

On a terminal seat the two sign-in messages mean that terminal's 「AIの認証」; the existing button 「この端末で認証する」 opens it.

- 429: OpenCode retries at most 10 times, each wait at most 15 min (about 84 s in all without Retry-After, up to about 2.5 h with it), then fails with `provider.rate-limit` (-32603). During a wait the chat shows the provider's message and the next try time from `_meta["opencode/retry"]`; Stop ends it. Aiterm proves this with its mock.
- Aiterm sends `failure.reason` only for `opencode-machine`: `recoverableTurnFailure` accepts an exact key list, so other harnesses must not get a new key. For OpenCode that function returns null, so a quota of OpenCode reaches the fallback by the rule below, not by that function.

## Rate-limit fallback
`opencode` is allowed at every position of a pattern: home and target, both fuels, in every distribution ([rate-limit-fallback.md](modules/usage/rate-limit-fallback.md)). The Owner's order is the choice; nothing else asks for consent, because the trial's data terms were shown at sign-in and the key was saved on purpose.

| Contact | Contract |
|---|---|
| Choice in the apps | the models of `opencode` in `GET /api/models`, so credit models appear only while the switch is on. A saved step whose model is not listed stays shown by its id |
| Quota | `allowance_used` (`google-ai-plan`) and `quota_used` (`google`) are the quota of OpenCode. Execution records one limit in the account registry: `{harness:"opencode", slot:"1st", scope:"trial" \| "credit"}`. One scope covers every model of that fuel. Google gives no reset time, so the existing one-hour rule for a missing `reset_at` applies: after it the model is tried again |
| Not a quota | `rate_limit` (a busy Google) and every other failure never start or advance a fallback; the error row stays as under Failures |
| Home limited | the existing route for a shared provider account: go to the first usable target, continue the cut turn once, return home when the limit ends |
| Target limited | record the limit and advance to the next usable step, as for the other AIs |
| Target of `google` while the switch is off or no key is saved | the step is skipped; with no other usable step the existing limit wait applies. Saving the switch or the key asks the held messages and reviews the cut turns again |
| Launch of a target | the launch set and the fuel check use the running step's model, never the member's saved model. A saved key or switch change closes credit seats that run as a fallback too |
| Limit in the apps | an `opencode` step is limited when the registry has scope `trial` and its model starts with `google-ai-plan/`, or scope `credit` and it starts with `google/`. Shown and reset like the other limits |

State of the pool (one per fuel): `free` -- quota failure --> `limited` -- one hour, or reset by the Owner --> `free`.

## Data flow
Views: `execution_opencode_fuel`.

### The key
| Step | Owner | Contract |
|---|---|---|
| Save | usage | `shared/tools/bellteam-settings/opencode-key.json`, `{"apiKey": "...", "revision": "<random id, new at every save>"}`, mode 0600, written like `settings.json` (temporary file, then rename), before `settings.json`. If the second write fails the answer is an error and the old key file is put back. Its own file, because every older version refuses `settings.json` with an unknown field but never opens this file. A missing file means no key; an unreadable one means no key plus the setting's existing `error` |
| Keep and remove | usage | Turning the switch off keeps the key. `apiKey: ""` deletes the file. No key is written to a log, a conversation, a backup of ours or an OpenCode file |
| Start with the switch on and no key | usage | reads as off, `status: "unconfigured"`; never an unreadable settings file |
| `openCode.key()` | the parent, from usage's projection, like the `routing` key | `{ok:true, key, revision}` or `{ok:false}`; read at each use, no second copy. `revision` says nothing about the key and may be stored |
| Which key a seat runs on | execution | the launch record of a credit seat keeps `keyRevision`. The idle sweep and every send compare it with the current one, so "has to close" survives a restart and is never only in memory |
| `privateEnv {names:["GEMINI_API_KEY"], resolve}` | execution | `agent_launch` (resume included) and `agent_models`, on the launcher's stdin or in the short-lived client's memory; to a terminal on Aiterm's private line, together with the seat's MCP token. Never in argv or a log, and in no file of BellTeam. Aiterm hands it to the process through a 0600 `.launch-env` file that the launch line reads and deletes at once |

One source for every server, ours too: `geminiKey.acquire` (auth mediation F31, caller `internal:bellteam-opencode`) and runtime's `openCodeKey` port go away with this change. The switch has never been on anywhere, so nothing is migrated.

`resolve` runs only after the switch was read as on. A trial launch passes none of `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, even if the server's or the terminal's own environment has one.

## The setting

| When | What happens |
|---|---|
| the switch is turned on and no key is saved or sent with it | refused `FEATURE_UNCONFIGURED`, nothing changes |
| a save of the switch or the key | answered as soon as the files are written. Credit seats are closed afterwards in the background, so an unreachable terminal never holds the answer |

## One seat's fuel
The fuel check = provider of the model, and for `google` the switch. It runs before every launch, every resume and every real send, never only at acceptance. It is the same on the main server and on a terminal.

| When | What happens |
|---|---|
| a message to an idle seat | a trial model runs on `google-ai-plan` and no key goes into its process; a credit model with the switch on runs on `google` with the key |
| a message while a turn runs | it goes into that turn, as on every other AI (steer). No fuel check: the turn already runs on its fuel, and the words join it. Aiterm hands the text to OpenCode's own `_session/steering`. The steer receipt is the one of every ACP seat: Aiterm's host took the text. OpenCode's answer `injected` does not prove that the model read it: a text that arrives as the turn ends stays unread, and the host then starts one turn for it in the same process. `promptRequired` means the turn has just ended and the text becomes the next prompt of the same process. After Stop, a failed turn or a process exit an unread text starts nothing: it joins the next message of that conversation, so a caller that sends it again shows it to the model twice |
| a message while the seat starts or an approval is open | Aiterm's host keeps it in order and sends it when the seat takes input, as for the other ACP seats. It is never refused for being busy |
| a 429 during a turn | waits as described under Failures; ends by an answer, by the last retry or by Stop |
| a model change within one provider | `agent_configure` |
| a change to the other provider | idle seat (a credit model needs the switch on): stop, then resume the same conversation with the new set; after a change to a trial model the key is not in the new process. Busy seat: applied when the turn ends |
| a trial turn: not eligible, trial ended, allowance used or sign-in expired | error row; the next message tries again |
| a credit seat whose switch is off, or whose `keyRevision` is not the current one | idle: the process is closed, and the next message starts it again if the switch is on. Busy: the running turn finishes, then the idle sweep closes the process. State unknown (no answer, terminal unreachable): not counted as closed; the sweep tries again, and nothing is sent to the seat before it is closed or read as gone. After a Body restart the same comparison is made from the saved record |
| a credit turn ends with `OPENCODE_API_KEY_PROBLEM` | error row and the process is closed, so the next message uses the key saved by then |
| a message, also one queued earlier, for a closed credit seat while the switch is off | not sent; row `OPENCODE_API_KEY_OFF`. It ends when the switch is on or the model is a trial one |
| the Body or a seat restarts | switch from settings, model from the profile, fuel check, then resume |
| on a terminal: terminal unreachable, Aiterm too old, or OpenCode not installed there | the existing terminal launch notice, with `opencode` as the harness; the message stays queued |
| the member is moved to another machine | the existing move rule: a new conversation there. The conversation and the Google sign-in stay on the old machine |
| a resume is refused | delivery fails with the reason; never a new conversation and never the other provider. The next message tries again; the way out is another AI for the member |

## Terminals
Every terminal signs in by itself, like the other AIs; Google's guide describes exactly this for a remote machine.

- The model list is read on the main server for every member, as for the other AIs. Shortcut: trial models are offered only when the main server is signed in too; read the list per terminal when somebody needs the trial on a terminal alone. The user is told so twice: in the sentence of the model list and at the end of `startTerms` with `?terminalId=`. Credit models need only the key.
- Rules and memory go in the launch context and MCP through the seat's reverse forward, as for the other ACP seats on a terminal; BellTeam writes nothing to the terminal user's own OpenCode configuration. A terminal OpenCode seat gets no KiteTab, Agent Desktop or KiteRecall server in this version (`products.mjs` does not list it).
- A credit seat puts the key into a process on that terminal. Whoever controls the terminal's OS user can read it, as with the seat's MCP token.

## Invariants
1. No automatic move between trial and credit, except along the fallback order the Owner saved; each step is a launch of its own with its own launch set. `allowed_providers` holds only the chosen model's provider, so OpenCode's helper model and subagents stay on the same fuel.
2. Only a credit seat, and the model-list read while the switch is on, ever receive the key. It is never written to an OpenCode config or credential file.
3. The agent on a credit seat, and other seats of the same OS user, can read the key from the process. Closing the process does not take back a value already read. The protection is on the key itself, and the user is told so in the guide: a key of its own, limited to the Gemini API, on a prepaid balance without auto-reload. BellTeam cannot check these three.
4. While the switch is off no launch, resume, or send to an idle seat starts a turn on `google`. Words already accepted into a running process are finished there.
5. No trial sign-in starts before the app has shown Google's data terms: the server refuses a start without `terms_shown`, so an older app cannot pass by. An account signed in outside BellTeam, directly in the CLI, is not covered.

## Module notes
| Module | Change |
|---|---|
| members | `opencode` moves from `DEVELOPER` to `BASE` in `members/harnesses.mjs`; gemini-web stays gated |
| usage | Gate removed in `usage/http-api.mjs` (auth row and routes, member count, settings list, PATCH 404). `feature-settings.mjs`: the secret field, `opencode-key.json`, the guide. `startTerms` on the row and snapshot, and the refusal of a start without `terms_shown`. `terminalId` accepted for `opencode` in `http-api.mjs`, `channel-protocol.mjs` and the terminal's list. New texts in every language. Not in `HARNESS_KIND`/`HARNESSES` of the first setup nor in `CLI_IDS` (the startup probe uses it); the fallback validators accept `opencode` by themselves |
| usage, both halves | `projection.mjs` in the parent accepts `openCodeCredit` with no field and with `apiKey`; the Body ships before the usage module |
| execution | `model-catalog.mjs`: `servesOpenCode` goes. `opencode-fuel.mjs`: key from the `openCode` port, new names and messages. `aiterm-transport.mjs`: no `OPENCODE_REMOTE_UNSUPPORTED`; a remote launch adds the launch set and the key to the existing remote arguments; `openCodeCreditChanged` starts the closing and is not awaited by the save; `openCodeClose` treats a missing observation as unknown, not as closed; `keyRevision` in the launch record, compared in `idle-sessions.mjs` and before each send; close after `OPENCODE_API_KEY_PROBLEM`. `localSeatMcpArgs` stays for local seats. `aiterm-client.mjs`: the OpenCode branch of the launch environment is for local launches only, so a terminal gets nothing but its named private values, never this server's environment. `run-seat-aiterm-launch.mjs`: the terminal branch accepts the Gemini key among those names |
| terminals | `connection.target` accepts `opencode-machine` like the other ACP seats |
| runtime | the `openCodeKey` port goes. Unchanged: OpenCode is one entry of the "最新版を入れる" installer and runs its `postinstall.mjs` explicitly; `~/.config/opencode/AGENTS.md` holds the full common rules, because OpenCode does not expand `@AGENTS.md`; one route per MCP server, `bellteam` and `call-bridge` only through the launch, the others only through the OpenCode config |
| auth mediation | F31 goes, after the Body that no longer calls it |
| Aiterm | `opencode-machine` on a terminal: launch, resume, `agent_auth` with `allowed_providers`, and the key on the private line |
| conversation | no change |
| apps | see "Ports for the apps"; the eight failure texts and the two fuel names in every language. Apple: the feature editor shows `guide`, a saved secret can be removed, `startTerms`. Windows: the editor shows `guide`, `startTerms` also for terminals, the terminal page lists `opencode` when the server's list has it, and the shared Core gets the texts. Linux and Android: the same, after the shared Core. All editors send `enabled:false` when the saved key is removed |

Permission modes, also after a resume:

| BellTeam mode | OpenCode mode | `auto_approve` |
|---|---|---|
| Turbo | `build` | true |
| Supervised | `build` | false; the request appears as an approval |
| Plan (a separate choice, with either of the above) | `plan` | as chosen above, like the other ACP seats in `modeControlLines` |

Hooks: OpenCode has plugins instead of the hook files BellTeam writes. Throughline, Ratchet, RTK and Lattice hooks do not run on these seats in this version, also not the custom Prohibition Rules on a terminal; MCP and AGENTS.md do.

## Older apps
The server does not wait for them. In a version without this change: the trial sign-in is refused with the reason above; the key editor has no guide, but the field and its label work; the terminal page of Windows, Linux and Android has no OpenCode row; Apple can turn off or replace a saved key, not remove it. Outside Japanese, Windows shows its general error for the refusal. Everything else follows the server's list.

## Rollback
| Back to | What happens | What to do first |
|---|---|---|
| a version without OpenCode as a fallback step | A saved list holding `opencode` is invalid there: no fallback runs, the file stays. An OpenCode limit row is dropped when the account registry loads | remove the `opencode` steps from the rate-limit fallback list |
| a version that knows OpenCode behind the developer gate | It starts: the harness id and the stored switch are known, the key file is never opened. OpenCode members stay visible and can be moved to another AI; credit models answer `OPENCODE_KEY_PROBLEM` (that version's name) and terminal seats are refused | nothing |
| a version that does not know OpenCode | It refuses an unknown harness id and an unknown setting | in this order: move every `opencode` member to another AI, turn the switch off (this removes its entry from `settings.json`), then roll back |

An update that fails goes back by itself to the version before it, so it can never meet an OpenCode member that version did not already know. The key file stays through every rollback and is used again after the next update; to delete it for good, remove the key in the settings first. Order between the two halves: forward the Body first, back the usage module first, then the Body. A Body that does not know `apiKey` refuses the whole settings list of a newer usage module (`usageSettingValid` compares the number of fields), and with it settings, sign-in and secret requests; `stateCompatibility.settingsFeatures` does not catch this, because the setting ids are the same. An older conversation module skips the saved error rows that carry `code` and logs them as `MESSAGE_LOG_INVALID`.
