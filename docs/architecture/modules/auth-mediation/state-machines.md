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
| attached | STREAM_LOST (current stream), guard survive | detached |
| attached | STREAM_LOST (current stream) | killing (hangup) |
| attached | ATTACH | attached (old stream destroyed) |
| attached | STOP, TIME_LIMIT, INPUT_LIMIT | killing |
| attached, detached | CLOSED | ended |
| detached | ATTACH | attached |
| detached | STOP, TIME_LIMIT | killing |
| killing | ATTACH | killing (the end frame goes to the new stream) |
| killing | STOP, TIME_LIMIT, INPUT_LIMIT | killing (stdout resumed and SIGKILL sent again; the first reason stays) |
| killing | STREAM_LOST (current stream) | killing (the stream is dropped, so no end frame; the reason stays) |
| ended | ATTACH (the run ended while `attachRun` was connecting) | ended. Today's behaviour, kept by the first version: the answer is true and the new stream gets no frame and stays open. Fixed by its own bug task |
| killing | CLOSED | ended |

STREAM_LOST is sent only after checking that the lost stream is the current one: a replaced stream closes after the attach and is ignored. ATTACH is refused in `starting` and in `stop_requested`.

Every non-final state is `open-ended`: the process ends it. The time limit comes from the item, so the timer stays in the code and sends TIME_LIMIT. The one-per-item and 4-counted admission stays a lookup over the live runs. `attachRun` refusing a run that "is still starting" becomes the state check (both states above). Nothing is saved; a killed child is cleaned by `sweepStaleRuns`, unchanged.

## direct-entry-session (one per provider connection)

| State | Event | Next |
| --- | --- | --- |
| hello | PROOF_OK | listed (bound to the reservation; idle limit becomes reservation time + 30 s) |
| hello | PROOF_REFUSED (bad frame, unknown device, bad signature: the reservation stays waiting; wrong or missing origin: it ends, see below) | closed |
| listed | HUMAN | listed (the reservation ends human_required) |
| listed | SELECT with the right challenge | claimed |
| listed, claimed | OTHER_MESSAGE (also HUMAN and SELECT in claimed) | unchanged (the reservation ends target_mismatch) |
| listed, claimed | RESERVATION_ENDED (the main exit: every end closes the session) | closed |
| hello, listed, claimed | CLOSE, IDLE_TIMEOUT, BAD_FRAME, frame after the reservation ended, eviction (unproven only), quiesce | closed |

Both direct entry machines are `open-ended`: the timers stay in the code, because `helloSeconds` and `expirySeconds` are parameters and `after` takes only a fixed number.

## direct-entry-reservation (one per tuple, at most one)

| State | Event | Next (answer) |
| --- | --- | --- |
| waiting | BIND | bound |
| waiting | ORIGIN_MISSING (signed proof without a single origin) | ended (unavailable) |
| waiting | ORIGIN_MISMATCH (signed proof for another origin) | ended (target_mismatch) |
| waiting | TIMEOUT / ABORT | ended (denied / unavailable) |
| bound | HUMAN / MISMATCH / SPEND_DENIED | ended (human_required / target_mismatch / denied) |
| bound | SPENT | spent |
| bound | SESSION_CLOSED, ABORT / TIMEOUT | ended (unavailable / denied) |
| spent | CUSTODY_FAILED | ended (unavailable) |
| spent | SENT, SEND_FAILED, SESSION_CLOSED, ABORT, TIMEOUT | ended (indeterminate) |
| spent | MISMATCH (before anything was sent: the send is then skipped) | ended (target_mismatch) |

| ended | SPENT (the end came while the policy was being written) | ended: state and answer stay, the grant is used, nothing is sent |

After `ended (indeterminate)` following a spend, `observe()` may still turn the answer into entered, verified or human_required.

The first end wins. The reservation is memory only; a restart drops it and the spent grant stays spent.

## Remembered facts without a machine

| Code | Fact | Why no machine |
| --- | --- | --- |
| `audit-log.mjs` `maintain()` | `running` / `again` | It only merges calls: a call during a pass causes one more identical pass. The split table keeps "Kept: tried again at the next start or new day" |
| `http.mjs` token rotation | saved `next` time | A due time, compared with the clock: success and failure differ only in the next time (days, or one hour). No other behaviour depends on the earlier result |

## Steps (one pull request each, Epinel adopts)

1. Rai: delete the three drawings without a machine (audit split, child status, vendor request) and draw the `provider.frame` wire to `integration.p_auth_mediation_provider`.
2. Rai: `auth-run` machine; removes the run drawing. Molly adds `src/diagrams/`, `xstate` and the machine file to the auth-mediation payload and the run host image in the same pull request; that server image ships before the first module release that needs it.
3. Rai: `direct-entry-reservation` machine.
4. Rai: `direct-entry-session` machine (after 3).
5. Rai: bug, attach after the run ended (after 2).

Tests for 2-4: the existing run and direct-entry tests unchanged, plus one test per machine that drives every row of its table.
