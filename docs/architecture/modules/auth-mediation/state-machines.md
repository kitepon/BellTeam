# Auth mediation: moving the state drawings into the diagram system (design for audit)

Task `bellteam diagram-system-20270101/am2-states`. This file is a plan: it is deleted with the last step.

Rules used (`docs/architecture/modules/diagrams/writing.md`): a module has states when what it does next depends on what happened before; a cache or a counter is not a state; start / resume / quiesce / exit belong to runtime's module controller; the first version of a machine does what the code does today, repairs are separate changes; drawings are deleted, text, rulings and tables stay.

## Verdict per drawing

| Drawing | Code | Verdict | Reason |
| --- | --- | --- | --- |
| One run (README "States") and survive attach / detach | `run.mjs` | **machine** `auth-run` | `slot.stopped`, `ended`, `killed`, `out` decide what an event does |
| Provider session (`direct-entry.mjs`, no drawing today) | `openSession` | **machine** `direct-entry-session` | `state` and `closed` decide what a frame does |
| Direct entry reservation (receiver table) | `request` / `release` | **machine** `direct-entry-reservation` | `spent`, `over`, `session` decide the final status |
| Audit import split | `audit-log.mjs` | delete, keep as a table | The only saved fact is whether `import-STAMP.source` exists; the split is straight-line code and every pass starts it again |
| Child status (README "States") | `service.mjs` | delete, keep the behaviour table | No stored state: no-token is the answer of `secret.get`, OpDegraded the result of one read, Starting / Unavailable belong to the module controller |
| Vendor request (`yui-vendor-keys.md`) | `vendor.mjs` | delete | One straight-line call, nothing stored; its faults are already a table |

No machine, existing tables stay (no drawing to delete): caller sockets (activation is computed once at body start and never changes; one connection is straight-line `await` code whose position is the state), run host connection (`hello` / `stopOnly` live for one short hello-then-request exchange), repository read, Gemini key, seat browser login (nothing stored per call), audit bounded read (a loop), item cache and held key (a cache).

## auth-run (one per run; used by the module child and by the run host)

| State | Event | Next |
| --- | --- | --- |
| starting | STOP | stop_requested |
| starting | SETUP_FAILED | ended |
| starting | SPAWNED | attached |
| stop_requested | SETUP_FAILED (includes the refusal before spawn) | ended |
| stop_requested | SPAWNED (the stop came between spawn and the listeners) | killing |
| attached | STREAM_LOST, guard survive | detached |
| attached | STREAM_LOST | killing (hangup) |
| attached | ATTACH | attached (old stream destroyed) |
| attached | STOP, TIME_LIMIT, INPUT_LIMIT | killing |
| attached, detached | CLOSED | ended |
| detached | ATTACH | attached |
| detached | STOP, TIME_LIMIT | killing |
| killing | ATTACH | killing (the end frame goes to the new stream) |
| killing | CLOSED | ended |

Every non-final state is `open-ended`: the process ends it. The time limit comes from the item, so the timer stays in the code and sends TIME_LIMIT. The one-per-item and 4-counted admission stays a lookup over the live runs. `attachRun` refusing a run that "is still starting" becomes the state check. Nothing is saved; a killed child is cleaned by `sweepStaleRuns`, unchanged.

## direct-entry-session (one per provider connection)

| State | Event | Next |
| --- | --- | --- |
| hello | PROOF_OK | listed (bound to the reservation; idle limit becomes reservation time + 30 s) |
| hello | PROOF_REFUSED (bad frame, unknown device, bad signature, wrong or missing origin) | closed |
| listed | HUMAN | listed (the reservation ends human_required) |
| listed | SELECT with the right challenge | claimed |
| listed, claimed | OTHER_MESSAGE | unchanged (the reservation ends target_mismatch) |
| hello, listed, claimed | CLOSE, IDLE_TIMEOUT, BAD_FRAME, frame after the reservation ended, eviction (unproven only), quiesce | closed |

## direct-entry-reservation (one per tuple, at most one)

| State | Event | Next (answer) |
| --- | --- | --- |
| waiting | BIND | bound |
| waiting | TIMEOUT / ABORT | ended (denied / unavailable) |
| bound | HUMAN / MISMATCH / SPEND_DENIED | ended (human_required / target_mismatch / denied) |
| bound | SPENT | spent |
| bound | SESSION_CLOSED, ABORT / TIMEOUT | ended (unavailable / denied) |
| spent | CUSTODY_FAILED | ended (unavailable) |
| spent | SENT, SEND_FAILED, SESSION_CLOSED, ABORT, TIMEOUT | ended (indeterminate) |
| spent | MISMATCH (before anything was sent: the send is then skipped) | ended (target_mismatch) |

The first end wins. The reservation is memory only; a restart drops it and the spent grant stays spent.

## Steps (one pull request each, Epinel adopts)

1. Molly: the auth-mediation payload and the run host image carry `src/diagrams/`, `xstate` and the machine files. Ships before the first module release that needs it.
2. Rai: `auth-run` machine; removes the run drawing.
3. Rai: `direct-entry-reservation` machine.
4. Rai: `direct-entry-session` machine (after 3).
5. Rai: delete the three drawings without a machine (audit split, child status, vendor request).

Tests for 2-4: the existing run and direct-entry tests unchanged, plus one test per machine that drives every row of its table.
