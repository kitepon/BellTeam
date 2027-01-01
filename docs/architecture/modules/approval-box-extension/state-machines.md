# State machines of 決裁箱拡張 (design for audit)

Temporary page: the move from hand-drawn state diagrams to machine files. Each section is deleted when its `*.machine.json` is on main; the page goes with the last one.
Source: main c34e005ac. Every first version does what the code does today, mistakes included. Repairs are separate tasks.

## Rules common to all eight

- The machine file sits beside its code, is loaded through `src/diagrams/runner.mjs`, and is listed in `module.json`. One pull request for each machine, in the order below.
- Stores keep their present format. A row machine builds `saved` from the row's fields on load and writes the same fields back (`onChange`). No migration, so an older release still reads the files (rollback).
- An event with no transition changes nothing. Where the code today throws, returns or logs in such a case, the caller keeps doing so.
- Not states: entitlement, roster and chart-card caches; the diag rate limit; the `dirty` / `recoveryOnly` work queue; the 60 s spacing of the owner scan. The parent's engine loop and the SSE heartbeat belong to other code (integration) or hold nothing.
- Packaging: the child payload list (distribution) must take `src/diagrams/definition.mjs`, `src/diagrams/runner.mjs` and this module's `*.machine.json` before the first machine reaches main. `approval-box-entries.mjs` runs in the parent and needs no payload entry.

| Order | Machine file | Replaces | Kept in |
|---|---|---|---|
| 1 | `connect.machine.json` | `connect-state.mjs` and the flags `session`, `pairing`, `connectState`, `unsaved`, `sessionInvalid` | memory; session in the usage secret store |
| 2 | `stream.machine.json` | `stream`, `backoff`, `epoch`, `fullDone`, `caughtUp`, `lastCatchUp` | memory |
| 3 | `link.machine.json` | row states of `link-plan.mjs` | links.json |
| 4 | `step.machine.json` | L20 step (`invocations`, `issuedAt`, `done`) | ops.json |
| 5 | `relay.machine.json` | relay row (`delivery`, `report`) | answers.json |
| 6 | `secret.machine.json` | secret row (`open` / `refile` / `settled`) | secret-mirror.json |
| 7 | `telling.machine.json` | `toldAt` / `count` of the owner-lane telling | owner-told.json |
| 8 | `entries.machine.json` | `inflight`, `failed` of `approval-box-entries.mjs` | memory |

## 1. connect (two parallel regions)

```mermaid
stateDiagram-v2
  state session {
    [*] --> none
    none --> saved: LOADED
    none --> unsaved: ADOPT
    unsaved --> saved: SAVED
    unsaved --> unsaved: ADOPT
    saved --> unsaved: ADOPT
    unsaved --> refused: STREAM_REFUSED
    saved --> refused: STREAM_REFUSED
    refused --> unsaved: ADOPT
    unsaved --> expired: REFUSED
    saved --> expired: REFUSED
    refused --> expired: REFUSED
    expired --> unsaved: ADOPT
    expired --> none: CONNECT, POLL_*, DISCONNECT
    unsaved --> none: DISCONNECT
    saved --> none: DISCONNECT
    refused --> none: DISCONNECT
  }
  --
  state pairing {
    [*] --> idle
    idle --> waiting: CONNECT
    waiting --> waiting: CONNECT
    waiting --> claimed: POLL_CLAIMED
    waiting --> denied: POLL_REJECTED
    waiting --> idle: POLL_ENDED, CANCEL, DISCONNECT, RELEASE
    claimed --> idle: ADOPT, CANCEL, DISCONNECT, RELEASE
    claimed --> waiting: CONNECT
    denied --> waiting: CONNECT
    denied --> idle: REFUSED, CANCEL, DISCONNECT, RELEASE
  }
```

| Region / state | Event -> next | Way out |
|---|---|---|
| session.none | stored session loaded -> saved; adopt a claimed pairing -> unsaved | open-ended: connect |
| session.unsaved | put ok -> saved; put fails -> unsaved; 401 -> expired; disconnect -> none | every later root puts again |
| session.saved | 401 -> expired; disconnect -> none; adopt -> unsaved | open-ended |
| session.expired | adopt -> unsaved; disconnect -> none | open-ended: connect |
| pairing.idle | connect -> waiting | open-ended |
| pairing.waiting | poll claimed -> claimed; rejected -> denied; delivered, expired -> idle; poll error after expiresAt -> idle; cancel, disconnect, release -> idle; connect after expiresAt -> waiting (new request) | server answer or expiry |
| pairing.claimed | next root (adopt) -> idle; cancel, disconnect -> idle | next root (the parent ticks every 2-3 s) |
| pairing.denied | connect -> waiting; cancel, disconnect -> idle | open-ended |

- A 401 on the stream only sets a flag; the next root runs the 401 transition.
- Shown state (`connection()`): session held -> connected; else waiting or claimed -> `waiting`; denied -> `denied`; else expired -> `expired`; else `not_connected`.
- `cancel` after a denial shows `not_connected`. A 401 drops a denied pairing, so the shown state is `expired`; a waiting or claimed one goes on.
- `connect` while connected starts a second pairing: a reconnect, whose claim replaces the session.
- Restart: pairing is lost; session comes from the secret store (saved) or is none. An unsaved session is lost with the process (kept as today).

## 2. stream (two parallel regions)

| Region / state | Event -> next | Way out |
|---|---|---|
| stream.closed | entitled tick with a session -> open | open-ended: tick |
| stream.open | event -> open (backoff back to first step); end or error -> waiting (owes a full catch-up); 401 -> closed (session flag); stop -> closed | server, or the 60 s idle watchdog |
| stream.waiting | delay over -> open (delay doubles, 1 s to 30 s); stop -> closed | timer |
| catchup.fullOwed | pass complete -> fresh; answered list not fully read -> fresh, full still owed; gap during the pass -> fullOwed | next entitled tick |
| catchup.fresh | gap or session change -> fullOwed; 5 min -> due | timer |
| catchup.due | pass done -> fresh; gap or session change -> fullOwed | next entitled tick |

- "Full still owed" is a second fresh state (`freshFullOwed`, 5 min -> fullOwed).
- A pass that throws changes nothing. Stop = session dropped, disconnect or release.
- Restart: closed and fullOwed; the event ring and its number start at 0.

## 3. link row

| From | Event | To |
|---|---|---|
| (no row) | pending / held, BellTeam origin or exact task label | linked |
| (no row) | answered with exact label: keeps the wait, or card already ended | answered |
| (no row) | answered and resolving, live path | answered (link, start, done in one batch) |
| linked, diverged, deferred, closed | answered; card gone or ended, resolving, or attached and keeps-waiting | answered |
| linked | answered; card pending / blocked, resolving | deferred |
| deferred | answered; card still pending / blocked | deferred (nothing written) |
| linked, deferred, diverged, answered | cancelled | closed (retire own task, or unlink an attached one) |
| linked | pending; card ended | diverged |
| any but diverged | amended, newer version | same (one note) |
| answered, closed | own `approval-k-` plan, phase not closed | same, `phaseClosed` |
| answered not attached, closed | 30 days | removed at load |
| answered attached | 30 days and a verified read shows the task ended or gone | removed by the owner scan |
| linked with `filed` | owner scan cancels the request | removed |

- Way out: linked, deferred, diverged leave by the answer or the cancel (re-read on every catch-up; deferred also by the card becoming startable). answered, closed leave by age.
- Failure: a Lattice step not proven keeps the row unchanged; the id stays queued. A chart that cannot be read writes nothing.
- Restart: rows are read from links.json.

## 4. L20 step

| From | Event | To |
|---|---|---|
| (none) | action planned | planned (saved) |
| planned | issue (invocation saved before the send) | issued |
| issued | receipt proves it | done |
| issued | refused or collision (call or receipt) | removed; the next tick plans afresh |
| issued, first send | parent proves not dispatched | planned |
| issued | no proof yet | issued (observe only) |
| issued | 15 min without proof | issued, sent again under the same operationId |
| issued, second or later send | parent proves not dispatched | stuck: issued without `issuedAt` |
| done | the whole batch proven and the row saved | removed with the batch |

- Kept as today, found while writing this table: the "stuck" row. `issue()` deletes `issuedAt` while an earlier invocation remains, so `now() - step.issuedAt >= UNKNOWN_REISSUE_MS` is never true again; only a late receipt releases it. Repair is its own bug task.
- A batch of an older decision version is settled (observe only) before the newer version starts.
- Restart: issued steps are observed, never sent blind.

## 5. relay row

| From | Event | To |
|---|---|---|
| (no row) | claim 404 | gone |
| (no row) | claim 409 not_available | yielded |
| (no row) | claim other than 200 / 403 | (no row), asked again next tick |
| (no row) | claim 200 (row saved before the send) | claimed |
| (no row) | claim 403, send accepted or permanently refused | sent (that word) |
| (no row) | claim 403, send fails otherwise | (no row), next tick |
| claimed | send accepted | reporting delivered |
| claimed | send refused, error, unknown, 20 s | reporting failed |
| claimed | restart, answer younger than 24 h | claim again (same transitions as no row) |
| reporting x | carry answered 200 / 403 / 404 / 409 | sent or failed |
| reporting x | other answer or unreachable | reporting x (next tick) |
| any | 30 days | removed |

- Way out: claimed older than 24 h is never claimed again and leaves by age.
- An answer older than the ledger or than 24 h gets no row.

## 6. secret row

| From | Event | To |
|---|---|---|
| (no row) | pending request, card created | open |
| (no row) | card not created | (no row), next scan |
| open | request no longer pending, card cancel 200 / 409 / 404 / 410 | settled |
| open | cancel unreachable or 5xx | open, next scan |
| open | answered: take 410 | refile |
| open | answered: take other failure | open (same take again) |
| open | taken, submit ok or refused as closed | settled |
| open | taken, submit fails otherwise (value dropped) | refile |
| open | card cancelled by the Owner, request cancelled or already closed | settled |
| refile | pending request, card created with attempt + 1 | open |
| settled, refile | 30 days | removed |

- Way out: open leaves by the Owner's act or by the request ending elsewhere.
- Restart between take and submit: the row is open, the next take answers 410 -> refile. The value is never stored.

## 7. telling (one per card key, also the `withdraw:` keys)

| From | Event | To |
|---|---|---|
| quiet (no record) | card must be told and the message is taken or permanently refused | told (count 1) |
| quiet | send not taken or fails | quiet, next scan |
| told | 60 min | due |
| due | taken or permanently refused | told (count + 1) |
| told, due | card no longer qualifies (scan read the chart) | removed |
| told, due | chart not read this scan | same |

- Way out: `told` has the 60 min timer; `due` leaves at the next scan that reads the chart.
- Restart: the timer is rebuilt from `toldAt`.

## 8. seat entries (two parallel regions)

| Region / state | Event -> next | Way out |
|---|---|---|
| run.idle | publish -> publishing | open-ended: 60 s interval, resync |
| run.publishing | pass done -> idle; publish without wait -> publishing (answer busy); publish with wait -> runs after this pass | the read has a 5 s limit |
| result.ok | write fails -> write_failed | open-ended |
| result.write_failed | written or unchanged -> ok; unreadable answer -> write_failed | next pass |

- Restart: idle and ok.
