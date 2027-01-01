# OpenCode in first setup, background agent and sign-out (design)

Covers the usage row of "Differences found in the code" in [opencode-seat.md](../../opencode-seat.md). Fuels, terms, key storage and failure texts are that contract's; nothing here changes them.

## Code facts
| Place | Today |
|---|---|
| `onboarding.mjs` `HARNESS_KIND`, `HARNESS`, `HARNESSES` | own list without `opencode`: setup cannot offer or select it |
| `harness-cli-notice.mjs` `CLI_IDS`, `INSTALL_IDS`, `NAMES`; `harness-cli.mjs` `PARENT_ASKED` | own lists and names. Install already serves OpenCode |
| `background-agent-settings.mjs` `backgroundHarnesses` | own list without `opencode` |
| `harness-auth.mjs`, `channel-protocol.mjs`, `usage/http-api.mjs`, `feature-settings.mjs` | add or special-case `opencode` by name (auth kind, row, member count, fallback step) |
| `harness-auth.mjs` `removable` | false: aiterm-mcp 0.70.216 refuses `logout` for `opencode-machine` |

## Lists come from the shared table
Usage keeps no list of harness names ("Shared, not copied" in opencode-seat.md). Every list above is derived from members' table (`HARNESS_TABLE` in `src/members/harnesses.mjs`, [harness-table.md](../members/harness-table.md) "Rows", branch velota/harness-table 71bc2f73d). Fields usage reads:

| Row fact | Used for | Exception and its reason |
|---|---|---|
| id, `name`, `aiterm.cli` | every list, row and wire check | none |
| `runsCli` | the CLIs first setup offers and installs | `gemini-web`: a browser tab, no CLI |
| `probedByParent` | startup probe list and setup / auth screens | `antigravity`, `opencode`: a body older than the harness cannot answer its probe at startup |
| `signInTerms` (terms message id) | sign-in never starts by itself; it needs agreed terms | `opencode`: Google's data terms must be shown before the trial |
| `readyBySetting` (setting id) | ready without sign-in while that setting is on | `opencode`: `openCodeCredit`, the API key fuel |
| `authProviders` | `allowed_providers` of sign-in and sign-out | `opencode`: `google-ai-plan` only |
| `logoutSinceAiterm` (release) | `removable` | `opencode`: an older Aiterm refuses `logout` |
| `background` | background agent choices; a stored choice stays readable | `antigravity`: not offered |
| `olderUsageRefusesId` | what the parent sends a usage child as a member's harness | `opencode`: a usage child released before it refuses the whole member list (`USAGE_MEMBERS_INVALID`) and loses settings and sign-in |

**Mixed versions.** Each module archive carries its own copy of the table, so an older module never sees a newer row. For a row with `olderUsageRefusesId` the parent keeps sending `harness:null` in `members.read` and counts those members itself for the sign-in list (as today). `onboarding.ensureGuide` is asked only by a child that knows the id, so it answers with the real one, and `Onboarding` takes the guide's harness from its saved choice, not from `members.read`.

Converted here: the lists and name checks that first setup, background agent, sign-out and the fallback step touch. Claude's account slots and Antigravity's re-login checks are not part of this step.

## First setup
| Step | Contract |
|---|---|
| Offer | every `runsCli` row is offered. For a `probedByParent` row, `GET /api/setup` in `select_harness` asks the parent; the card is listed when the install view exists |
| Select | `POST /api/setup/harness {harness}`: guide Bot and install as today. A row with `signInTerms` starts **no sign-in** (also not after install): the snapshot has `auth.status:"blocked"`, a message naming both ways, and `startTerms` |
| Way 1, API key | The existing `PATCH /api/settings/openCodeCredit {enabled:true, values:{apiKey}}` (Owner only). While the row's `readyBySetting` is on with a key, the setup snapshot answers `auth.status:"authenticated"`. `Onboarding` gets this as one injected function; the key itself is not read |
| Way 2, Ultra trial | New `POST /api/setup/auth/start {"terms_shown":true}` (Owner only). Without `terms_shown`: 409 `HARNESS_AUTH_TERMS_REQUIRED`, nothing starts. Then the existing sign-in screen and `/api/setup/auth/input` for the pasted address |
| Start | `POST /api/setup/start` as today. Effect `onboarding.startConversation`: when the guide is an OpenCode Bot without a model of a usable fuel, the parent sets the first model of `GET /api/models` `opencode` first: a `google/` one if the switch is on, else a `google-ai-plan/` one. No list: the existing catalog error sentence, and setup stays at this step |
| Saved choice | for an id an older version does not know, `shared/onboarding.json` keeps `harness:null` and an added field `addedHarness`. An older version refuses an unknown `harness` value and would lose the whole usage module after a manual rollback; it ignores an added field |

An app without the new screen shows the OpenCode card, and after selecting it the blocked sentence, which says to update the app. It starts no sign-in, so the trial terms are never skipped. The user can choose another AI.

## Background agent
The choices are the `background` rows, so OpenCode is in. Model list and efforts come from the existing `backgroundAgent.models` effect (`models.list('opencode')`), so both fuels and the switch apply without new rules. The run itself and the `backgroundAgent.probe` refusal are execution's design (p2-kiro-clones): `background-summary-runner.mjs` refuses `opencode` today. Release both together, or a saved choice produces no summary. Rollback order in opencode-seat.md gains: choose another background AI before rolling back.

The apps show Google's data terms as plain text beside a `google-ai-plan/*` choice (the conversations of every member go there); they read them from `startTerms` of the `opencode` row of `GET /api/harness-auth`. The save takes no agreement field and refuses nothing for it.

A saved choice of a harness this version does not know (left after a rollback) reads as not chosen, and `GET /api/settings` says so in `backgroundAgentNotice`; the file stays until the Owner chooses again.

## Sign-out
Needs a new Aiterm release after 0.70.216 (Elegg; verified on OpenCode 2.7.0 Linux with a dummy key sign-in, not with a real trial sign-in, macOS, Windows or a terminal).

Aiterm contract: `agent_auth {harness:"opencode-machine", action:"logout", allowed_providers:[<exactly one>]}`, no `session_id`. Aiterm lists the connections, logs out each stored credential (environment keys are not removable) and reads the list again. Answer: `blocked` with `session_id:null` once no stored credential is left (also when already signed out), else `failed`. A terminal gets the same call and needs its own minimum version.

| BellTeam | Change |
|---|---|
| `removable` | false while `logoutSinceAiterm` is `unreleased`. With a release named, usage offers it and the Body turns it off while the connected Aiterm is older; a terminal's older Aiterm meets the existing "update Aiterm" refusal |
| `channel-protocol` `auth.call` | `allowed_providers` also on `logout` |
| Confirmation | one OS user shares one sign-in: it ends for every OpenCode seat on that machine. It removes the sign-in from this machine only; nothing says Google revokes it. The API key is removed in its setting, not by sign-out |

## What the apps must change (Princess)
| Screen | Change | Apps |
|---|---|---|
| First setup | name and cue for the `opencode` card; when the snapshot has `startTerms`: an API key field (`PATCH openCodeCredit`) and an agree button that shows the terms and sends `POST /api/setup/auth/start {"terms_shown":true}`; poll as today | all four |
| Background agent | add OpenCode to the fixed harness list (`BackgroundAgentSettingsView.swift`, Windows `SettingsModels.Harnesses`, Linux and Android pickers) | all four |
| Sign-out | none: the button already follows `removable` | — |

## Ship order and checks
Table (members) and Body first, then the usage module (as opencode-seat.md). Aiterm's sign-out task (Elegg) comes after the design audit and before the `remove` change; until that release is on a machine, `removable` stays false there. Checks at build: setup select without sign-in, terms refusal, key path to start, saved-choice read back, background selection save, logout removability by Aiterm version.
