# Old Antigravity model names, and saying that a member waits for a limit (design)

Plan `bug-limit-wait-silent-20261230`. Read on main `eba9b3825`; execution's part is implemented on this branch; the other owners' parts are not. Audited by Eternity (a1, CONDITIONAL_PASS) with its points 1-10 taken into this text.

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

Where the rule meets other checks:

- usage applies it on read before validating the fallback record, and keeps the first of two lists that become equal (a file with both spellings must still load). On save it applies it before the overlap check, so the Owner gets the normal `DUPLICATE_HOME` answer, and compares the save result with the canonical form of what was sent (`usage/process-results.mjs`).
- execution applies it to `settings` and `fallback.home` of `runtime-launches.json` on read, and to both sides of `hibernatedStaleSettings`, so a seat hibernated under the old name keeps its conversation.

- Port: execution provides the pure function (module `src/antigravity-model-id.mjs`); members (Bellota) and usage (Mika) call it. No file is migrated; the next save writes the new spelling.
- A locked member keeps model and effort; only the spelling changes, so this is not a configuration change (no handoff, no new conversation).
- The catalog of 2026-12-30 has no family that ends in one of the suffixes.
- Not taken: matching inside `homeModelMatches`. It is one line, but the settings screens would keep showing a model their picker does not offer, and every later comparison would need the same rule.

## Part 2: say that the member waits, and until when

Execution already knows: it refuses the delivery with `BOT_RATE_LIMIT_WAIT` and `resetAt`, before anything is sent. No new alarm, no new timer. Two ports, because the sender's answer is saved before the first dispatch has refused anything:

| Port | Used by | Contract |
| --- | --- | --- |
| `transport.judgeLimitWait(botId, {cloneId})` -> `{resetAt}` or null (async) | conversation, for the queued answer | The dispatch's own rule (no usable fallback, `rateLimitHold`, `ownerAccountDomain`), judged now: no Aiterm call, no switch, no state. With `cloneId` it judges that clone (its own turn limit; before its first wake, the member's rule). The caller saves first, then asks with a short bound; error or timeout = the plain queued answer. |
| `transport.limitWait(botId)` -> `{resetAt}` or null (sync) | members, for the row | Memory of the refusals and of turns cut by a limit. |

`resetAt` is the earliest reset of the home and of the steps of **the list that applies to this member** (the running plan, else the pattern whose home matches; with none, the home alone). A refusal that only waits for the switch to a fallback carries `switching: true`.

```mermaid
flowchart LR
  T["execution: delivery refused BOT_RATE_LIMIT_WAIT<br/>or turn cut by a limit with no fallback"] --> W["limitWaits: botId -> {resetAt} (memory)"]
  W --> Row["members: Bot DTO key limitWait"] --> Apps["apps: member row and header line, in the app's language and time zone"]
  J["judgeLimitWait"] --> Ans["conversation: the queued answer carries waiting {code, resetAt}"] --> Sender["sending seat (send answer)"]
```

| State | Event | Next state |
| --- | --- | --- |
| none | delivery refused with `BOT_RATE_LIMIT_WAIT` without `switching` | waiting-held(resetAt or null); `bots` change emitted |
| none | a turn ended at a provider quota and no fallback step is usable (non-Claude) | waiting-cut(resetAt or null) |
| waiting | refused again | waiting-held(new resetAt) |
| waiting | refused while switching, or a delivery to the member is accepted | none |
| waiting | `resetAt` has passed, or the member's harness/model/effort changed (checked when read) | none |
| waiting-held | account limits changed | none; the released IDs ask again and may re-enter |
| waiting-held | the member's harness/model/effort is saved (release that member) or the fallback list is saved (release all) | none; the released IDs call `releaseRateLimitWait` and ask again in saved order; still limited = waiting-held with the new `resetAt` |
| waiting-held | no refusal for 7 h (held IDs re-ask every 6 h at most, so none is held any more: failed or removed) | none |
| waiting-cut | the member's home provider is no longer limited (checked when read) | none |
| any | engine restart | none; each held ID asks once, so a member with waiting messages re-enters |

| Where a limit makes a member wait | Covered |
| --- | --- |
| home harness limited, no usable fallback (claude, codex, grok, cursor, antigravity) | row and answer |
| Gemini Web model limited | row and answer |
| fallback pool limited while a running turn holds the seat | row and answer only when no other step is being switched to |
| non-Claude turn cut by the limit, no usable fallback | row. **Nothing resumes it**: `startHomeFallback` returns false, the continuation stops, and the limit-end review reads Claude seats only. The delivery stays "delivered" and the member is silent until somebody writes. Resuming it is outside this plan. |
| Claude turn cut by the limit | not in the row; the limit-end review resumes it |
| clone delivery held by a limit | answer only (`judgeLimitWait` with `cloneId`; the main seat may be free) |
| other waits (CLI not installed, update hold, browser, AI stopped) | unchanged, outside this plan |

- App text (four apps): 「利用上限で待っています。{time}から使えます」 (true for both kinds: nothing resumes a cut turn), without a time 「利用上限で待っています」. `{time}` includes the date (a wait can last days). A new key, not `seatLaunch`: apps prefix that line with 「端末で起動できません：」, and a server sentence cannot carry the reader's time zone.
- An older app ignores the key; the sender's answer works without any app change.
- The Owner's room post drops the answer's new key (`room-messenger.mjs`); the member row covers it. `conversation/results.mjs` has a closed key list: extend it if the answer crosses that boundary.
- A member with a limit and nobody writing to it shows nothing: nothing is waiting.

## Work by owner

| Owner | Work |
| --- | --- |
| execution (Kiro) | `antigravityModelId`; canonical launch record; list-matched `rateLimitHold`; `switching`; `limitWait` (dispatcher sync) and `judgeLimitWait` (dispatcher async) |
| members (Bellota) | apply the rule to the profile; Bot DTO `limitWait` |
| usage (Mika) | apply the rule to the fallback record (read, overlap check, save result) |
| conversation (N102) | save, then `judgeLimitWait` with a short bound; `waiting` on the queued answer |
| integration (Molly) | pass `waiting` through the seat send answer if it drops unknown keys |
| Web / Apple / Windows / Android | show `limitWait` |
| integration (Molly, `f5-molly-release-held`) | `releaseHeldOnSave` (`src/limit-wait-release.mjs`) calls `releaseRateLimitWait` on those two saves: the registry's change notice (a member whose harness, model or effort differs from the last one seen) and the saved fallback list. |

A held message is not in the queue list (`GET /api/queue`, `list_queued_messages`) on purpose: that list is what execution has handed to Aiterm, and a held message was refused before that (`effect: 'not_started'`). It waits as a `queued` receipt in the direct log.

Check: one profile with `gemini-4-neon-high` falls back; one member without a usable fallback shows `limitWait`; the first message to a limited member carries `resetAt`; an unrelated list does not change `resetAt`; a file with both spellings still loads; a seat hibernated under the old name keeps its conversation.
