# Old Antigravity model names, and saying that a member waits for a limit (design)

Plan `bug-limit-wait-silent-20261230`. Read on main `eba9b3825`; nothing below is implemented yet.

## Why the old name stayed

| Fact | Evidence |
| --- | --- |
| Aiterm 0.70.196 (2026-12-29) lists Antigravity as families with `efforts[]` (`gemini-4-neon`); older `<family>-<effort>` IDs stay accepted at launch | aiterm-mcp CHANGELOG; `resolveAntigravityModel` |
| Nothing rewrites a stored model ID: a name changes only when somebody selects a model again | members registry and usage fallback store keep the string as saved; [members profiles](../members/profiles.md) "Effort-suffixed Antigravity IDs" fixed only the label and left `model` unrewritten on purpose |
| The fallback list and newer selections hold the family; Bei and Novel still hold `gemini-4-neon-high` | production reading by Trony, 2026-12-30 (member files are not readable from this seat; that the others were re-selected after 0.70.196 is an inference) |
| Execution compares the two strings exactly, so the pattern is not found and the messages wait | `homeModelMatches` / `configuredFallback`, `src/aiterm-transport.mjs` |

## Part 1: one rule, applied where a stored name is read

```mermaid
flowchart LR
  Rule["execution: antigravityModelId(model, effort)<br/>-> {model, reasoningEffort}"]
  P[(member profile)] --> M[members: profile read and save] --> Rule
  F[(rate-limit-fallback.json)] --> U[usage: record read and save] --> Rule
  L[(runtime-launches.json fallback home)] --> E[execution: launch record read] --> Rule
  M & U & E --> Cmp[existing exact comparisons, unchanged]
```

| Input (harness `antigravity` only) | Result |
| --- | --- |
| `<family>-<s>`, s in low/medium/high/xhigh/max (Aiterm's own suffix set), effort set | `<family>`, the saved effort (Aiterm launches the saved effort over the suffix, so the launch is unchanged) |
| the same, effort empty | `<family>`, `s` |
| any other ID (`gemini-pro-orchestrator-neon`, a family) | unchanged |
| any other harness | unchanged |

- Port: execution provides the pure function (module `src/antigravity-model-id.mjs`); members (Bellota) and usage (Mika) call it. No file is migrated; the next save writes the new spelling.
- A locked member keeps model and effort; only the spelling changes, so this is not a configuration change (no handoff, no new conversation).
- The catalog of 2026-12-30 has no family that ends in one of the suffixes.
- Not taken: matching inside `homeModelMatches`. It is one line, but the settings screens would keep showing a model their picker does not offer, and every later comparison would need the same rule.

## Part 2: say that the member waits, and until when

Execution already knows: it refuses the delivery with `BOT_RATE_LIMIT_WAIT` and `resetAt`, before anything is sent. Keep that value and hand it on; no new alarm, no new timer.

```mermaid
flowchart LR
  T["execution: delivery refused BOT_RATE_LIMIT_WAIT"] --> W["limitWaits: botId -> {resetAt, at} (memory)"]
  W --> Port["transport.limitWait(botId) -> {resetAt} | null"]
  Port --> Row["members: Bot DTO key limitWait"] --> Apps["apps: member row and header line, formatted in the app's language and time zone"]
  Port --> Ans["conversation: the queued answer carries waiting {code, resetAt}"] --> Sender["sending seat (send answer) and Owner"]
```

| State | Event | Next state |
| --- | --- | --- |
| none | delivery to the member refused with `BOT_RATE_LIMIT_WAIT` (not the 2 s "switching to the fallback" retry) | waiting(resetAt or null); `bots` change emitted |
| waiting | refused again | waiting(new resetAt) |
| waiting | a delivery to the member is accepted | none |
| waiting | `resetAt` has passed (checked when read) | none; the receipt's own timer asks again and may re-enter |
| waiting | accounts changed (limit cleared, slot or fallback free), or the member's harness/model changed | none; the released IDs ask again and may re-enter |
| any | engine restart | none; each held ID asks once, so a member with waiting messages re-enters |

| Where a limit makes a member wait | Covered |
| --- | --- |
| home harness limited, no usable fallback (claude, codex, grok, cursor, antigravity) | row and answer |
| Gemini Web model limited | row and answer |
| fallback pool limited while a running turn holds the seat | answer and row only when no other step is being switched to |
| clone delivery held by a limit | answer only (the main seat may be free) |
| other waits (CLI not installed, update hold, browser, AI stopped) | unchanged, outside this plan |

- App text (four apps): 「利用上限で待っています。{time}に再開します」, without a time 「利用上限で待っています」. A new key, not `seatLaunch`: apps prefix that line with 「端末で起動できません：」, and a server sentence cannot carry the reader's time zone.
- An older app ignores the key; the sender's answer works without any app change.
- A member with a limit and nobody writing to it shows nothing: nothing is waiting.

## Work by owner

| Owner | Work |
| --- | --- |
| execution (Kiro) | `antigravityModelId`; canonical fallback home in the launch record; `limitWaits` and `transport.limitWait` (dispatcher sync method) |
| members (Bellota) | apply the rule to the profile; Bot DTO `limitWait` |
| usage (Mika) | apply the rule to the fallback record |
| conversation (N102) | `waiting` on the queued answer |
| integration (Molly) | pass `waiting` through the seat send answer if it drops unknown keys |
| Web / Apple / Windows / Android | show `limitWait` |

Check: one profile with `gemini-4-neon-high` falls back; one member without a usable fallback shows `limitWait` and the sender's answer carries the same `resetAt`.
