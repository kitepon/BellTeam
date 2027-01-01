# Usage: moving the state drawings into the diagram system (design for audit)

Task `bellteam diagram-system-20270101/cu2-mika-states`. This file is a plan: it is deleted with the last step and is never merged as a canonical page. Read from origin/main c34e005ac. Nothing was run; every row comes from reading the code.

Rules used (`docs/architecture/modules/diagrams/writing.md`): a module has states when what it does next depends on what happened before; a cache or a counter is not a state; start / resume / quiesce / exit belong to runtime's module controller; the first version of a machine does what the code does today, mistakes included; repairs are separate changes.

## Machines (10)

| Machine | Code | Process | Saved |
| --- | --- | --- | --- |
| `cli-install` (per AI) | `harness-cli.mjs` `HarnessCli` | usage child | no |
| `relay-send` (per push) | `push-notifications.mjs` `NotificationRelayProvider.post` | notifications child | no |
| `push-provider` (APNs and FCM each) | `push-notifications.mjs` `configure`, `fcm-notifications.mjs` | notifications child | no |
| `notifications-apply-retry` | `usage/application-features.mjs` `recover` | Body | no |
| `usage-projection` | `usage/services.mjs` `publish` / `resync` | usage child | no |
| `usage-projection-copy` | `usage/projection.mjs` `createUsageProjection` | Body | no |
| `auth-login` (per state key) | `harness-auth.mjs` `HarnessAuth` | usage child | session id in handoff and `onboarding.json` |
| `setup` | `onboarding.mjs` `Onboarding` | usage child | `onboarding.json` |
| `secret-request` (per card) | `secret-requests.mjs` `SecretRequests` | usage child | `state/secret-requests/*.json` |
| `olrw-login-run` | `usage/olrw-auth-consumer.mjs` `execute` | Body | run journal |

Saved files stay as they are; `saved` is built from their fields (writing.md, "A store that was written without a machine").

## cli-install

Two regions. The state the apps see is derived as today: no fact = `checking`; installed = `installed`; else running = `installing`, failed = `failed`, else `not_installed`.

| Region | State | Event | Next |
| --- | --- | --- | --- |
| presence | checking | PROBED installed / absent | installed / absent |
| presence | installed, absent | PROBED installed / absent | installed / absent |
| presence | any | PROBE_FAILED | unchanged |
| press | idle | PRESS | running |
| press | running | PRESS | running (the same work is returned) |
| press | running | SETTLED ok / error | idle / failed |
| press | failed | PRESS | running |

`supported` (the body cannot probe or install) is a fact about the parent, kept as data. Presses of different AIs run one at a time (a queue).

## relay-send

| State | Event | Next |
| --- | --- | --- |
| sending | ACCEPTED | done |
| sending | FAILED, repeatable and retries left | waiting |
| sending | FAILED otherwise | failed |
| waiting | ELAPSED (5, 10, 20, 40, 60, 60 s) | sending |
| waiting | STOP | failed (last error) |

A push that fails while the provider is already stopped goes to waiting and ends at once with the last error. Each call has its own 30 s limit. Replaces the drawing "Repeating a push the relay did not take".

## push-provider

| State | Event | Next |
| --- | --- | --- |
| off, active, failed | CONFIGURE | retiring (provider removed, retries stopped, in-flight pushes awaited) |
| retiring | DRAINED, disabled | off |
| retiring | DRAINED, enabled | starting |
| starting | READY | active |
| starting | START_FAILED, or no relay URL | failed |
| active | SEND_FAILED | active (the error is data, cleared by the next success) |
| broken (FCM: its state file cannot be read) | CONFIGURE | broken |

FCM differs today and keeps it: CONFIGURE with the same relay URL while active changes nothing; a failed load stays failed until the setting is saved again.

## notifications-apply-retry

| State | Event | Next |
| --- | --- | --- |
| idle | START_FAILED_TRANSIENT (only the first apply at Body start) | waiting (30 s) |
| waiting | ELAPSED, the saved setting has a newer epoch | idle |
| waiting | ELAPSED | applying |
| applying | APPLIED | idle (the error of that epoch is cleared) |
| applying | FAILED_TRANSIENT | waiting (double, at most 5 min) |
| applying | FAILED_OTHER | idle (no report) |

## usage-projection

| State | Event | Next |
| --- | --- | --- |
| synced | PUBLISH_FAILED | behind |
| behind | REQUEST (initialized, accepting, not stopped) | resyncing |
| resyncing | REQUEST | resyncing (shares the run) |
| resyncing | RESYNC_DONE, no publish failed meanwhile | synced |
| resyncing | RESYNC_DONE otherwise, or RESYNC_FAILED | behind |

## usage-projection-copy

Two regions: what readers see, and the snapshot being received.

| Region | State | Event | Next |
| --- | --- | --- | --- |
| readable | none | SEED (new generation) | seeded |
| readable | seeded | SEED same generation | seeded (row added) |
| readable | seeded | SEED another generation (the earlier child died) | seeded (earlier rows dropped) |
| readable | committed | SEED another generation | committed (readers keep the committed copy; the seed rows are held until commit) |
| readable | none, seeded, committed | COMMIT, snapshot complete | committed |
| snapshot | idle | BEGIN | staging |
| snapshot | staging | ROW | staging |
| snapshot | staging | DISCARD, or COMMIT complete | idle |
| snapshot | staging | COMMIT incomplete | staging (refused) |

## auth-login

One per state key (harness, `claude:2nd`, `harness@terminal`).

| State | Event | Next |
| --- | --- | --- |
| idle | START answered with a session id | running |
| idle | START answered without one, or (setup, `relogin:false`) already authenticated | idle |
| idle | INPUT | idle (refused `HARNESS_AUTH_NOT_RUNNING`) |
| idle | ADOPT (handoff, or setup after a restart) | running |
| running | START | the session is ended first, then as from idle |
| running | STATUS or INPUT answered authenticated | idle (the terminal is cancelled) |
| running | STATUS or INPUT answered failed, or blocked without a session id | idle |
| running | CANCEL, REMOVE | idle |
| running | CANCEL refused by Aiterm, not Claude | running (the error is returned) |
| running | REMOTE_TARGET_CHANGED | idle |

The per-key queue stays a queue (table in harness-accounts.md, no drawing). The Body's `remoteLogins` map is the binding data of a running terminal login. Replaces "Setup login: state".

## setup

| State | Event | Next |
| --- | --- | --- |
| (no file) | members exist | complete |
| (no file) | no members | select_harness |
| select_harness, authenticate | SELECT | authenticate (a running login of the old choice is cancelled) |
| authenticate | STATUS, INPUT, INSTALL settled | authenticate (auth answer is data) |
| authenticate | GUIDE_STARTED (login authenticated, guide conversation started) | ready |
| authenticate | START refused (not authenticated, no guide) | authenticate |
| ready | SELECT, INPUT | ready (refused) |
| ready | COMPLETE by the guide | complete |
| complete | COMPLETE by the guide | complete |

A stored Antigravity choice that has not started reads as select_harness after a restart. "blocked because the CLI is absent" is the auth answer, not a state.

## secret-request

| State | Event | Next |
| --- | --- | --- |
| pending | SUBMIT, CANCEL, WITHDRAW | saving (a second operation is refused `SECRET_REQUEST_CLOSED`) |
| saving | UPDATE_FAILED | the state it came from |
| saving (submit) | SAVED | submitted |
| saving (cancel, withdraw) | SAVED | cancelled |
| submitted, bot card | CANCEL, WITHDRAW | saving (value erased) |
| submitted, terminal card | SUBMIT | submitted (bound again) |
| submitted, terminal card | SUPERSEDE | superseded |
| pending, terminal card | SUPERSEDE | cancelled, superseded |
| cancelled, terminal card | SUPERSEDE | cancelled, superseded |

Notification is a second region of a Bot card: not_needed, or pending → sent / failed after a submit or an Owner cancel. A card saved with `pending` stays so after a restart. The one-shot value (`loginValues`) is data of a submitted card: taken once, lost on restart.

## olrw-login-run

One run per process, only with a root-provisioned plan.

| State | Event | Next |
| --- | --- | --- |
| new | EXECUTE | running |
| new | CLOSE | closed (`not_issued`) |
| running | URL_SHOWN, card created | awaiting_secret |
| awaiting_secret | SUBMITTED | running |
| running | AUTHENTICATED and cleaned up | complete (lock removed) |
| running, awaiting_secret | STOP (refusal, budget, 900 s, 600 s input, abort) | not_issued or unknown (lock kept) |

The loop inside `running` (status, respond, budgets) stays code; its journal records stay as they are.

## Judged not to need a machine

| Holder | Reason |
| --- | --- |
| Settings apply error per feature | the result of the last save; no event is treated differently because of it |
| Load failure of background agent, memory budget, rate-limit settings | set once at start, no event changes it |
| Setup test done (`subscription.json`), owner question answered, credential handle revoked | one set-once saved fact each; it only refuses a second time |
| Credential availability (usage and native) | the result of the last resolve or probe (a cache) |
| Update push attempt | one straight-line pass; only a restart reads `pending` as `unknown` |
| Notification buffer during an exchange | a queue; the exchange state belongs to runtime's controller |
| APNs HTTP/2 session | reused while usable, otherwise opened again by the next send |
| Promise queues, counters, caches, admission flags | not states, or the module controller's |

## Drawings without a machine (deleted in the last step; text and tables stay)

| Drawing | Why |
| --- | --- |
| app-sessions.md: server login mode, session, listed session | the code is integration's `home-login-front.mjs` and the external login-billing library; each becomes a table |
| background-agent-settings.md | one request path; no state is kept |
| harness-accounts.md: auth queue entry | a queue; the table stays |
| notification-process.md: restart and limit row | runtime's `module-child-restart.mjs`; the table under it stays |
| usage-process.md: entry states | runtime's module controller |
| support-details.md: diagnostics flowchart | diagnostics' code (Signal); handed to Signal |

## Found while reading, not repaired here

A secret or question notice that failed to send is never sent again; an FCM-only load failure has no retry; a failed OLRW run leaves `target.lock`; a CLI whose first probe fails stays `checking` with no button until something probes again.

## Steps (one pull request each, Epinel adopts)

1. Molly: the usage and notifications module payloads carry `src/diagrams/`, `xstate` and the machine files. Ships before the first release of a module that needs them.
2. Mika, one step per machine, in this order: cli-install, relay-send, push-provider, notifications-apply-retry, usage-projection, usage-projection-copy, auth-login, setup, secret-request, olrw-login-run.
3. Mika: delete the drawings without a machine and this file; the module then reads moved, 0 mismatches.

Tests for each machine: the existing tests of that code unchanged, plus one test that drives every row of its table.
