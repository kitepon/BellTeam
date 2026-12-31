# User language: what AIs write in which language

Owner decision, 2026-12-31 22:35 JST: AIs think and talk to each other in English; what the user reads is in the language the user chooses, and that choice is an item in the app's settings. Chart: `bellteam/owner-language-20261231`.

## Rule
| Text | Language |
|---|---|
| Thinking, Bot messages, documents, code, chart details (purpose, design memo, notes, evidence) | English |
| Chat with the user, messages to the user, Approval Box requests, plan, phase and task titles | the user's language |

Fixed markers that a tool checks (for example `原因:`) stay as they are. The rule steers the AI; no code checks or rewrites what an AI wrote.

This is not the display language of the apps. That one stays per device (System or a chosen locale, sent as `Accept-Language`). The user's language is one value per server, because every Bot reads the same rules.

## Ports
| Port | Owner | Contract |
|---|---|---|
| `OwnerProfile.language` | members | `""` (not set, the default) or a locale id of `config/i18n-locales.json`. Stored in `owner/profile.json`, schema unchanged; a stored profile without the field reads as `""` |
| `GET /api/owner` | members | `owner.language`, always present in a server that supports it |
| `PATCH /api/owner` | members | accepts `{"language": "<id>" \| ""}` under the existing Owner authorization. Anything else: 400 `OWNER_LANGUAGE_INVALID`, nothing saved |
| MCP `get_owner_profile` | members | returns `language` with the other fields. No MCP tool writes it |
| Global instructions, Owner information | members | one line: the language name and id, or "not set: use the language the user writes in" |
| `config/common-agents.md`, `config/common-agents-gemini-web.md` | members (text: rules owner) | the rule above, referring to that line. No language name is written in the common rules |
| Settings item | apps | shown only when `owner.language` is present. Choices: not set, then the 43 locales by their own names. Saves through `PATCH /api/owner` with only `language` |

Item title 「AIが話す言語」, first choice 「自分が書いた言語に合わせる」, note 「会話、承認の申請、工程の表題に使います。AI同士のやりとりは英語です。作業中のAIは、その作業が終わった後の会話から変わります。」, translated in the apps' own catalogs.

## Functions
```mermaid
flowchart LR
  App[app settings item] -->|PATCH /api/owner language| Http[members: owner-http]
  Http --> Profile[OwnerProfile.update: validate, save]
  Profile --> Refresh[global instructions refresh, existing]
  Common[common rules] --> Refresh
  Refresh --> Files[each CLI's global AGENTS.md]
  Files --> Seat[every Bot: at launch, or relaunched at its next message when idle]
```

## Data flow
```mermaid
flowchart LR
  Choice[locale id] --> Store[(owner/profile.json)]
  Store -->|GET /api/owner| App[app shows the saved choice]
  Store -->|get_owner_profile| Bot
  Store -->|language line| Rules[generated global instructions] --> Bot
  Bot -->|user's language| UserText[chat, approvals, titles]
  Bot -->|English| Internal[Bot messages, docs, code, chart details]
```

## State
| State | Event | Next |
|---|---|---|
| not set | user picks a language | set: saved, instructions regenerated |
| set | user picks another one | set to the new one |
| set | user picks "match what I write" | not set |
| any | invalid value | unchanged, 400 |
| saved | regenerating the instructions fails | the existing error answer; the value stays saved and the next refresh writes it |
| saved | next message to a running seat that is idle and not in use | the seat is relaunched with the new instructions first, then gets the message: that answer is already in the new language |
| saved | message to a seat that is working or still in use | it goes on with the old instructions; the first message after that work ends is answered in the new language |

The relaunch is the existing contract `modules/execution/rules-relaunch.md`: the language line is part of the text `rulesRevision` hashes, so a changed choice changes the revision. Nothing new is built for it. If the revision cannot be read, the message is delivered on the old instructions and the next message checks again.

## Versions
- New app, old server: `owner.language` is absent, so the item is not shown.
- Old app, new server: a PATCH without `language` leaves the value as it is.
- Rollback: an older members module ignores the stored field, and drops it the next time it saves the profile. The user then picks it again after the update.

## Going live
Set the Owner's value to `ja`, then remove `voice.language` from the Owner's user rules: the common rule and the setting now carry it. Existing titles are not translated. Titles Lattice generates by itself (for example 「図を描く: …」) come from the Lattice product in Japanese and are not changed here.

## Tests
- members: default, valid, invalid and cleared value; a profile without the field; PATCH without `language`; the line in the generated instructions for set and not set.
- Clean host: choose a language, read it back in `GET /api/owner` and in the generated `AGENTS.md`; then a Bot that was already running and idle answers the next message in it and titles a new task in it; a Bot that was working changes with the first message after its work.
