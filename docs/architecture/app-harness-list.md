# Harness list for the apps (server-app contract)

Design of opencode-shared-20270102/d3-princess-apps. Belorta's read (members, server side), accepted by Princess (apps) with two changes: no `firstSetup` use, and `planMode` added. Table: [harness-table.md](modules/members/harness-table.md). Code was read on origin/main c4d932b80; nothing here was run.

## Port
`GET /api/harnesses`, members. Same sign-in as `GET /api/models`. Derived from the harness table.

```json
{"harnesses":[{"id":"claude","name":"Claude","uses":["member","fallbackHome","fallbackTarget","background"],"planMode":true}]}
```

| Field | Meaning |
|---|---|
| array order | the display order of every picker |
| `id` | harness id |
| `name` | short name, not translated |
| `uses` | `member` (member's AI), `fallbackHome` (the AI in normal use, step 0), `fallbackTarget` (a later step), `background` (work summaries) |
| `planMode` | whether the seat has a plan mode; replaces the check for the name grok |

- Only harnesses this distribution serves, whatever is installed or signed in. Availability stays in `GET /api/models` and `/api/harness-auth`, both unchanged.
- No `firstSetup` use: `GET /api/setup` already lists its own rows, and no app would read it here.
- No account slots: the apps show them from `GET /api/accounts`.
- New fields and uses may be added; a meaning never changes.

## Rules in every app
1. **Read** once per server connection (again after a reconnect, so a server update is seen). Kept in memory only, dropped when the server or sign-in changes.
2. **No answer** (404 of an older server, a failure, an unreadable body): the app's own lists of today, with today's conditions. No error is shown. These lists are never extended again: an older server refuses what it does not know.
3. **Answer there**: a picker offers the rows with its use, in array order. The conditions on `/api/models` for `opencode` and `gemini-web` apply only under rule 2.
4. **Saved value**: always stays selectable and is sent back unchanged. If its picker does not offer it, it is shown by name; only an id without a row is marked 「終了」.
5. **Name shown**: the app's own text for an id it knows, else `name`, else the id. So no text of today changes.
6. **Default** of a new member, background choice or fallback step stays as today; if the list does not offer it, the first row.
7. **Unknown** fields and uses are ignored. A row without `id`, `name` or `uses` is skipped, not the whole list. Missing `planMode` = the app's rule of today.

Visible change: pickers that start with Codex today follow the array order. The preselected AI does not change.

## What each app changes
Android uses the Linux shared screens and `BellTeam.Core`.

| Part | Apple (Rapi) | Windows and `BellTeam.Core` (Anis) | Linux, Android (Neon) |
|---|---|---|---|
| Read and rules 1, 2, 5, 7 | one list owner beside `AppStore` | one list owner in Core | uses Core |
| Member picker | `ManagementView.swift` | `SeatControl.cs` `AllHarnesses`, App `MemberEditors.cs` | `MemberEditors.cs` with `ListedOnly` |
| Fallback | `RateLimitFallback.swift`: the closed enum `RateLimitFallbackHarness` becomes an open id | `RateLimitFallback.cs` `Harnesses`, `Choices` | `SettingsFallback.cs`, `SettingsPages.cs` |
| Background AI | `BackgroundAgentSettingsView.swift` | `SettingsModels.cs` `BackgroundAgentChoices` | `SettingsPages.cs` |
| Plan mode | `SeatCapabilitiesView.swift`; the sentence names the AI by `name` | `SeatControl.cs` `PlanSupported` | `SeatControlBar.cs` |
| Sign-in rows of a terminal | none, already the rows of `GET /api/harness-auth?terminalId=` | `TerminalsView.cs`: the rows of that answer instead of a fixed list | `TerminalsView.cs`, same |
| First setup | `OnboardingView.swift` | App `OnboardingView.cs` | `OnboardingView.cs` |

Stay in the apps: icon and colour (an unknown id gets the neutral badge), setup cues, limit scopes read from the model id, goal parsers, Approval Box client names.

## The three app changes of opencode-setup.md
- **First setup: accepted.** The `opencode` card gets a cue. While the snapshot has `startTerms` and `auth.status` is `blocked` or `failed`, the app shows two ways: an API key field (`PATCH /api/settings/openCodeCredit`, then `GET /api/setup`) and "agree and start", which shows the terms and sends `POST /api/setup/auth/start {"terms_shown":true}`. On `blocked` these take the place of `auth.message`, which speaks to apps without this screen; on `failed` the reason stays above them. Later states use today's screens. The pasted address uses the wording of the existing OpenCode sign-in.
- **Background agent: changed.** OpenCode is not added to the fixed lists. It comes with `background`, so an older server, which refuses it, is never offered it.
- **Sign-out: nothing to change**, as the design says.

## Apps already published
| Case | What happens | Judgement |
|---|---|---|
| New read | never asked for | none |
| Fallback list saved with an id the app does not know | Apple: the closed enum fails the whole read, the page shows an error and cannot save, so nothing is overwritten. Windows, Linux, Android: the id is shown as it is and saved unchanged | accepted; ends with the app update |
| Background AI `opencode` saved by a newer app | the picker marks it 「終了」 though it works | accepted; only the wording is wrong |
| `opencode` card in first setup | card without cue, then the blocked `auth.message`; no start button in setup, so the terms are never skipped | as opencode-setup.md says |
| **A goal of a new `kind`** | **every app: one unknown `kind` fails the whole `GET /api/goals` list, so the goals of all members disappear** (`NativeGoal.init` in `GoalModels.swift`, `Goal` in `GoalModels.cs`) | **not accepted; see below** |

## Goals of a new kind
Needed from execution (`bot-goals.mjs`) before any OpenCode goal is served:
- `GET /api/goals`, the goal detail and the answer of `POST /api/bots/:id/goal` send a goal of a kind other than `codex-cli`, `claude-code` and `grok-cli` only to a request with `?kinds=<kind>[,<kind>]` that names it. Any other request gets that member as today: `availability:"unsupported"` with the existing sentence, all capabilities false, `binding` null, no `goal` and no `nativeHistory`.
- The filter sits in `http-goal-api.mjs`. The goal notice event carries no goal and stays as it is.
- The wire shape of the OpenCode goal follows d1-elegg-goal. If it can be given in an existing kind's shape without inventing values, still use its own `kind`.

Apps: add the parser for that kind, send `?kinds=` with it on every goal request (GET and POST), and let an unreadable goal fail only its own row, never the list.

## Order and checks
Server and apps can ship in either order (rule 2). The `kinds` gate ships with or before the first OpenCode goal.

| Check | Where |
|---|---|
| 404, failure and broken body give today's lists; an invented id appears in each picker by its uses; an unknown saved id survives a save | focused tests in Apple and Core |
| Setup with key, with the trial, terms not agreed | each app against a real server |
| Goal list with one unknown kind shows the other members | Apple and Core tests |
| A request without `kinds` never gets a new kind | execution test |
