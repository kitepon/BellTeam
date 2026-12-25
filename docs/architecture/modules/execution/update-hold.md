# Body update hold (Z-c, execution side)

Owner: Kiro. Design record: Kiro docs/z-c-seat-survival-design-20261107.md (section 5, 6.1). Contacts: Molly `src/body-quiesce.mjs` and the `application-runtime.mjs` lifecycle contacts; N102 room held rows (bot-c4a34a0b docs/z-c-room-hold-agreement-20261108.md).

## Functions

| ID | Function: input → output | Code |
| --- | --- | --- |
| H1 | quiesce `{requestId, deadline}` → durable hold → durable answer at once, never waiting for running work (Owner 2026-11-08: our work is long, waiting only blocks the update). Running deliveries are saved as interrupted markers and resumed after the swap → `{result:'drained'\|'deadline'}` (`deadline` = some deliveries were running; the protocol enum is unchanged). The same requestId returns the saved answer | `UpdateHold.quiesce` (execution assembly, parent-resident) |
| H2 | New input while held → `BOT_UPDATE_HOLD` (503, effect `not_started`), no native input. The gate is the deliver `check()`, which runs only before input is typed (`ports.access.assertInput`). That port is passed only to engines exporting `EXECUTION_UPDATE_HOLD_GATE` (loader `supportsUpdateHold`), because older engines reject unknown port keys. A facade guard on turn/notify/notifyReport also covers older engines; jobs already inside an older engine are not gated. Requeue (2026-11-15, BugHub 95f155b7: a direct message refused by the facade guard during the Z24 swap ended `unknown` and was never delivered): the engine gate's refusal carries the swap marker `executionError {EXECUTION_STALE_GENERATION, not_started}` (`SWAP_CODES`), which durable receipts already requeue; the facade guard's refusal keeps `effect: not_started` through the direct receipt dispatch (N102, direct-receipt-assembly) so the existing `not_started` rule saves `queued` | `UpdateHold.assertInput`; `AitermTransport` `check()`; `createExecutionFacade` The 503 is a designed hold whose self-exit is the release (H3/H4), so `http-errors` does not file it as `SERVER_HTTP_503` (a444m; every other typed 503 is still filed). A job the swap refuses before any input (marker above) is not filed as a delivery failure either (a465, BugHub 7681ba25: a launch refused 13 s before the Z122 stop; `AitermTransport` submit skips `recordDeliveryFailure`, like `reportOnce` since a447n); any other launch failure is still filed. |
| H3 | Lease exit: after the answer, the hold expires at answeredAt + 120 s (installer answer→SIGTERM ≤ 30 s). A body still alive then = aborted update → release | `UpdateHold` timer |
| H4 | Body start: a hold saved by the previous box is active from `initialize()` until `afterListenReady`; that releases it after the controller is running (R-resume reconnect already ran in `controller.start`) | `UpdateHold.initialize` / `lifecycle.afterListenReady` |
| H5 | Release → in-process hold cleared first (unconditional exit), then hold file removed (a removal failure is reported and only re-holds until the next startup release) → listeners get `{released:true}` once, only after input is admitted again. `hold.watch` → direct receipts `requestDrain`; N102 drains held room rows. `afterListenReady` starts direct receipts first; while held `executionReady` is false, so nothing drains before the release, and the drain never depends on the release settling | `UpdateHold.release` / `hold.watch` |
| H6 | SIGTERM/SIGINT first step: if a hold exists and has no answer yet, persist the interrupted markers for still-active deliveries | `lifecycle.onShutdownSignal` |

```mermaid
stateDiagram-v2
  [*] --> Serving
  Serving --> Holding: quiesce(requestId, deadline), hold saved
  Holding --> Answered: at once; running deliveries saved as interrupted, answer saved
  Answered --> [*]: SIGTERM within 120 s, box replaced
  Answered --> Serving: answeredAt + 120 s, body still alive (aborted update) → release
  [*] --> StaleHold: new box start finds a saved hold
  StaleHold --> Serving: afterListenReady → release
```

## Data

`<state>/execution-update-hold.json` (next to `configuration-intents`, written with `writeAtomic`, one write at a time in call order so an older snapshot never lands last): `{schema:"bellteam.update-hold.v1", requestId, deadline, startedAt, answeredAt|null, result|null, interrupted:[{botId, deliveryId, startedAt}]}`. The file exists only while holding. Removing it is the release.

DFD: installer → body-quiesce socket → `lifecycle.quiesce` → hold file → admission refusal → durable receipts back to `queued` (direct/user/call/scheduler; existing `not_started` rule) and room held rows (N102) → release → `onState`/`hold.watch` → existing drains redeliver in saved order.

## Guards

| Guard | Protects | Exit |
| --- | --- | --- |
| Hold refuses new input | duplicate or lost input across the box replacement | release at new-box `afterListenReady`, or answeredAt + 120 s in a body that was not stopped (aborted update) |

Limits: an active delivery is a queue item of the selected engine (`transport.queueItems`). A CLI turn that the CLI started by itself, with no delivery, is not counted as running.

## Browser-runtime restart hold (H7-H10; implemented in branch kilo/browser-hold-impl, 2026-12-19)

Source: [browser README "Managed browser runtime"](../browser/README.md) (Ink, branch `ink/browser-managed-r2` dbeced8f), BR-04: while a `browser-runtime` Update Center job drains, a turn must not fail as `BOT_DELIVERY_FAILED`. The Body stays alive through this job (only the Chromium container is recreated), so the hold of H1-H6 cannot be reused as is: its exit is the box replacement (H3 lease from `answeredAt`) and it refuses every seat. This section adds a second, scoped hold. The Body-swap hold is unchanged.

| ID | Function: input → output | Code (to build) |
| --- | --- | --- |
| H7 | `holdBrowser {jobId, leaseMs}` (parent, only from the Update Center `restart` job, before the host step) → saves `<state>/execution-browser-hold.json` `{schema:"bellteam.browser-hold.v1", jobId, startedAt, leaseUntil}` and answers at once; same `jobId` returns the saved answer. The parent passes `leaseMs` = the job budget, 180 s | `UpdateHold.holdBrowser` |
| H8 | While the browser hold exists, a delivery to a seat whose harness is `gemini-web` is refused with `BOT_UPDATE_HOLD`, by its own port key `ports.access.assertBrowserInput` (`assertInput` takes no seat, so it cannot be scoped). The parent passes the key only to an engine that exports `EXECUTION_BROWSER_HOLD_GATE` (loader flag `supportsBrowserHold`, Molly's `execution-loader.mjs`; an older engine rejects an unknown key and is simply not gated). `GeminiWebSeats.turn` calls it first, before the busy refusal, so a delivery arriving while a stopped turn unwinds gets `BOT_UPDATE_HOLD`, never `SEAT_TURN_RUNNING` (BR-N2) (503, `effect: not_started`). The refusal takes the existing `not_started` path (`GeminiWebSeats.turn` refuses before it touches `inputMayHaveStarted`), so the durable row stays `queued`: no failed row, no filing. Every other harness is not gated by this hold | `UpdateHold.assertInput`; `GeminiWebSeats.turn` |
| H9 | A `gemini-web` turn already running at H7 is not waited for (Owner rule, H1): the hold is saved first, then `transport.interruptMany` stops the seat (`port.stop`) and waits, bounded to 5 s, until `GeminiWebSeats.unwound(botId)` says the turn's `finally` has cleared `tails` and `running` (BR-N2). The stopped delivery ends with the existing stop outcome `BOT_STOPPED` (status `stopped`: not retried, not `BOT_DELIVERY_FAILED`, not filed); the hold file records it as interrupted. The Bot's next delivery after release starts a fresh turn | `UpdateHold.holdBrowser`; `AitermTransport.interruptMany`; `GeminiWebSeats.stop/unwound` |
| H10 | Release: the in-process hold is cleared first, the hold file removed, and `hold.watch` fires `{released:true, scope:'browser'}` last, once (so queued rows drain only after input is admitted again), which makes `emitQueue` drain the queued rows in saved order | `UpdateHold.releaseBrowser` |
| H11 | Body update stop (img03, 2026-12-19; Eternity/Enikk c2): `UpdateHold.quiesce` saves the body hold first (no queued row starts: H2), then stops the running gemini-web turns with `transport.interruptMany(bots, {reason:'update'})`, then answers. `onShutdownSignal` stops any still running before `services.browser.close()` (otherwise the turn dies as `BROWSER_CDP_CLOSED` → `BOT_DELIVERY_FAILED`). `GeminiWebSeats.stop` with that reason marks each job's `stopNotice` and waits (bounded, 5 s) for `job.completion`, so the stopped status is saved before quiesce answers. The turn ends `stopped` (`BOT_STOPPED`: no retry, no re-queue because its input may already be in the Gemini chat, no BugHub filing); `resolveStatus` drops `delivery_error` on a stopped row, so the reason is one interim word (kind `error`): 「BellTeamの更新で、このターンを中断しました。…」. Rows not started stay queued and drain after the swap (H4/H10). | `UpdateHold.quiesce/onShutdownSignal`; `GeminiWebSeats.stop/settled`; `AitermTransport.submit` (notice before the stopped status) |

Scope. Only `gemini-web` seats are held: they are the only seats whose turn needs the browser to run. The `builtin` browser tool is a tool call inside a turn of another harness, not a turn: its refusal is the browser module's `BROWSER_RUNTIME_UPDATING` (503, no side effect, step 2 of the browser README), and execution neither gates nor requeues it. If Ink wants Aiterm seats held for a browser job, say so: that is the broad hold of H1 and stops every Bot.

Who sets and clears. The parent (Body, Update Center job runner) is the one setter and the one clearer: `holdBrowser(jobId)` before the host step, `releaseBrowser(jobId)` when the job reaches `ready` or `failed` (browser README rows rt-update-ok, rt-update-fail-degraded, rt-update-fail-unreach all release). Execution never starts or ends a job and never reads the runtime state. Two holds can exist together (Body swap during a browser job); each is released only by its own id.

```mermaid
flowchart LR
  UC[Update Center restart job, parent] -->|holdBrowser jobId, 180 s| BH[UpdateHold: browser hold file]
  BH -->|assertInput: gemini-web seat| Ref[BOT_UPDATE_HOLD, not_started]
  Ref --> Q[durable row stays queued]
  BH -->|running gemini-web turn| Stop[interruptMany, wait unwound, BOT_STOPPED, interrupted marker]
  UC -->|job ready or failed| Rel[releaseBrowser jobId]
  Lease[leaseUntil reached] --> Rel
  Boot[Body start finds the file] --> Rel
  Rel -->|hold.watch released| Drain[emitQueue drains queued rows]
```

| Row | From | Trigger | To | Effect / exit |
| --- | --- | --- | --- | --- |
| bh-hold | BrowserHold none | holdBrowser(jobId) | BrowserHold active | file saved, answer at once; running gemini-web turns stopped (H9) |
| bh-hold-again | BrowserHold active | holdBrowser(same jobId) | BrowserHold active | saved answer returned, lease not extended |
| bh-hold-other | BrowserHold active | holdBrowser(other jobId) | BrowserHold active | refused `BROWSER_HOLD_BUSY` (409) with the holder's jobId; one browser job at a time (the Update Center admits one job per component) |
| bh-refuse | BrowserHold active | delivery to a gemini-web seat | BrowserHold active | `BOT_UPDATE_HOLD` not_started, row stays `queued` |
| bh-release-job | BrowserHold active | releaseBrowser(jobId), job ready or failed | BrowserHold none | file removed, `released` fires, queued rows drain |
| bh-release-wrong | BrowserHold active | releaseBrowser(other jobId) | BrowserHold active | ignored, answer `not_holder` |
| bh-lease | BrowserHold active | leaseUntil reached (job hung, parent alive) | BrowserHold none | self-exit: released as bh-release-job; the job record, not the hold, says the job is still running; a turn started after this fails at the browser as a visible `BOT_DELIVERY_FAILED` and is filed once, which is the accepted cost of a job that overruns its 180 s budget |
| bh-restart | BrowserHold active | Body starts and finds the file (parent restarted mid-job) | BrowserHold none | released at `afterListenReady` as H4; the Update Center ledger resumes or fails the job on its own |
| bh-release-none | BrowserHold none | releaseBrowser(any) | BrowserHold none | no-op, `not_holder` |

Named protection: the hold prevents a gemini-web turn from typing into a page of a Chromium that is about to be recreated (a lost or doubled input, BR-04). Self-exit is proven by the rows: every active state leaves through bh-release-job (the parent on every job end), bh-lease (hung job) or bh-restart (crashed parent). A browser hold does not survive a box replacement either: a Body swap has its own H1 hold, whose H4 release at the new box also removes a stale browser hold.

Contract with other modules (for the audit). Update Center (Molly, m3) calls `holdBrowser` / `releaseBrowser` from the job runner only; the browser module (Ink) refuses its own tool calls with `BROWSER_RUNTIME_UPDATING` after the hold is saved and never calls execution; gemini-web (Freesia) is unchanged: its seat is held and stopped through the existing `geminiWebSeat` port (`stop`), no new port call.
