# Gemini Web seat: execution routing, stop, wait and seatStream (gw05)

Owner: Kilo (execution). Design source: [gemini-web README](../gemini-web/README.md) (Freesia; sections 2-4, 8, 9). Chart: `gemini-web-seat-20261213/gw05-kilo-execution-routing`. Harness id is **`gemini-web`** (README: the existing `gemini` is the ended Gemini CLI and is never reused).

A `gemini-web` seat has no Aiterm session: its turn runs in a browser tab driven by the gemini-web module. Execution only routes the turn to the port, keeps the same delivery callbacks as every other seat, stops it, waits for the Owner's Google login, and projects the turn's events to conversation's `seatStream`. It knows nothing of CDP, tabs or Gemini's page.

## Port `geminiWebSeat` (execution consumes, gemini-web provides)

| Function | Input -> output | Rule |
| --- | --- | --- |
| `steer({botId, text, images, onReady})` (optional key) | -> Promise<{delivery: 'steered'}> | Hands text to the running main turn (contract: [gemini-web README](../gemini-web/README.md) "返信の途中の差し込み"). `onReady()` once, right before the submit. `GEMINI_WEB_NOT_STEERABLE`: nothing typed. Passed only to an engine declaring `EXECUTION_GEMINI_WEB_STEER = true` (`supportsGeminiWebSteer`) |
| `ready(botId)` | -> `{state: 'ready' \| 'login_required', notice: string \| null}`, synchronous | Cached answer of the driver; no I/O in execution |
| `watch(listener)` | listener({botId \| null, state}) -> unsubscribe | Fires when a login finished (`ready`) or is needed again |
| `run({botId, projectRoot, text, images, files, mode, signal, emit, model?, runtimeMode?})` | -> Promise<{text}> | One whole turn including the tool loop. `images` entries are `{ data, mime }` (base64 bytes, in memory) for every image the message carries bytes for, or a path string for an image that arrives path-only; `files` are `{ name, mime, size, data }` (`data` base64, in memory; an entry without a name or data is `FILE_INVALID` before anything is typed). Image and file bytes are never written to a temporary file by execution: the port runs as another uid (`bellteam-server`) than the seat parent, so a `/tmp` file written 0600 by the parent fails `EACCES` (2026-12-18 live probe). `mode` is `main` (fork seats are not routed here yet). `model`, `runtimeMode`: the job's live profile (Models and settings below). `emit({kind, ...})` is called per event, in order: `sent` {} (once, the page is open and signed in, the text goes in next; the acceptance point below), `text` {text}, `tool_use` {id, name, input}, `tool_result` {id, output}. Rejects with `code` `GEMINI_WEB_AUTH_REQUIRED`, `GEMINI_WEB_SELECTOR_BROKEN`, `GEMINI_WEB_REPLY_TIMEOUT`, `GEMINI_WEB_CONNECTOR_CONSENT`, `GEMINI_WEB_RATE_LIMITED`, or `ABORT_ERR` after `stop`. After `sent`, `REPLY_TIMEOUT` and `RATE_LIMITED` are [turn-end failures](wait-contract.md#turn-end-failure-public-error-fields-2026-11-09) (`turnCompleted: true`) |
| `stop(botId)` | -> Promise<void> | Presses Gemini's stop button, drops tool calls not started, aborts running SeatFs commands (bash etc.) and lets running MCP calls finish; `run` then rejects `ABORT_ERR` |

An absent port (older parent, or developerAccessAllowed false so nothing is mounted) answers every `gemini-web` turn with `GEMINI_WEB_UNAVAILABLE` (503, `effect: not_started`, a visible failure; nothing queues forever). The parent mounts the port only for an engine that exports `EXECUTION_GEMINI_WEB_SEAT`.

**Pure natural language (Owner 2026-12-17).** The turn's `text` never carries a CLI command or a container path (`/tmp/...`) that Gemini Web cannot read. Direct attachments stay: `images` / `files` carry the content to the port (the driver uploads it; only a path-only image arrives as a path), and the text lists each attached file by name, type and size only (`sendText(message, files, { paths: false })`; Aiterm seats keep the path form).

## Rate limit and configured fallback

A limited model is never replaced by another Gemini model. The seat uses the Owner's [rate-limit fallback](../usage/rate-limit-fallback.md) through the same routing as the other one-account providers ([harness-accounts.md](harness-accounts.md#shared-rate-limit-fallback)).

**Port (gemini-web).** `run` (main and fork) rejects `{code: 'GEMINI_WEB_RATE_LIMITED', model, resetAt: ISO | null, notice}`. `model` is the requested model. It is raised before the `sent` event whenever the page can tell (requested model disabled, quota notice); raised after `sent`, the text may be in the chat. Aligned with gemini-web (branch `freesia/gemini-web-ratelimit` @ f5a3403f8): after `sent` it happens only when a `CAP_CONTINUE` follow-up is refused and no earlier reply exists (with a reply the turn ends `done` with a notice and the next turn rejects before `sent`). `resetAt` is a future ISO time or null; gemini-web keeps no limit state. A requested model absent from the picker with no quota notice rejects `GEMINI_WEB_MODEL_UNAVAILABLE {model}`: not a limit, so nothing is recorded and no fallback runs; the delivery fails visibly and is not resent.

A read-back mismatch without a quota notice or a disabled item is not a limit: gemini-web raises `GEMINI_WEB_SELECTOR_BROKEN`.

**Registry.** `gemini-web` joins the account registry with the one slot `1st` and scope `model:<model>`, the version prefix removed (`4-carbon` = `carbon`; `all` for a Bot with no model). The fallback home matches the model the same way and ignores effort. `recordLimit` keeps the existing rule: a trusted future `resetAt` (at most 8 days), else one hour. Expiry clears it (existing timer). `accounts.list()` lists these limits as the `gemini-web` row, shown and reset through the exact account API ([harness-accounts.md](harness-accounts.md#gemini-web-in-the-account-list-bug-gemini-web-settings-limit-20261228)).

**Routing.** `onGeminiWeb(bot)` = home harness is `gemini-web` and the current session is not a fallback session. Every `owns(bot)` decision in `AitermTransport` (wake, configure, stop, update stop, delivery, fork, `streamDisplays`) reads it. A delivery first runs the existing pointer move (`switchAccount`) and then branches, so it never launches Aiterm for `gemini-web` itself.

| State | Event | Next state / effect |
| --- | --- | --- |
| home | `run` rejects RATE_LIMITED before `sent` | record limit; image tray forgotten (not discarded); `BOT_RATE_LIMIT_WAIT`, not_started (usable step: resetAt = now + 2 s; none: the limit's resetAt). The receipt keeps the same ID queued |
| home | `run` rejects RATE_LIMITED after `sent` | record limit; the delivery fails visibly and is never resent; a turn-end failure (`turnCompleted: true`), so no tracking failure is filed |
| home | delivery while limited, usable step | pointer to the fallback session; the delivery runs on that Aiterm seat |
| home | delivery while limited, no usable step | existing rate-limit hold until resetAt; Gemini is not called |
| fallback | delivery while limited | stays; a fallback step's own limit advances as for every provider |
| fallback | delivery or registry review after expiry, seat idle, not in use (rules-relaunch.md "Seat in use") and no dispatch or wake of this Bot in flight | pointer home; `port.run` again. The seatStream cursor moved meanwhile: the launch rotates on `resync` |
| fallback | stop, deletion, update stop | the Aiterm seat's path |
| home, fork | limited model, or `run` rejects RATE_LIMITED before `sent` | 409 `not_started`; the rejection records the limit |
| fallback session, no live plan (home model changed) | wake or restart | pointer to the home name |
| fallback | setting change other than the model | no restart |
| any | Body restart | limit and fallback record are persisted (registry, runtime launch record); an expired limit returns home |

Self-exit: every limit has a finite resetAt. Known limits of this design: the Gemini chat and the fallback seat do not see each other's turns beyond the Throughline handoff.

**Depends on usage** (plan task `t3c-mika-usage-fallback-impl`): `rate-limit-fallback` accepts `gemini-web` only when `developerAccessAllowed === true`; commercial builds stay as they are. Native settings editors (Apple, Windows, Linux, Android) offer `gemini-web` as Home (`steps[0]`) only when `/api/models` lists it (or already saved); fallback targets (`steps[1..]`) stay the five CLI harnesses.

## Function diagram

```mermaid
flowchart LR
  Conv[conversation / delivery: turn, notify] --> Sub[AitermTransport.submit]
  Sub -->|"bot.harness === gemini-web"| GWS[GeminiWebSeats.submit]
  GWS --> Gate{ready(botId)}
  Gate -->|login_required| Wait[BOT_AWAITING_USER reason GEMINI_WEB_LOGIN, not_started, notice on seatLaunch]
  Gate -->|ready| Busy{turn of this Bot in flight?}
  Busy -->|"yes, port has steer and the message has no file attachment"| Steer[Steer a delivery into the running turn: table below]
  Steer -->|refused, nothing typed| Refuse
  Steer -->|"REROUTE: the turn ended and no stop reached the job"| Sub
  Busy -->|"yes, otherwise"| Refuse[BOT_AWAITING_USER reason SEAT_TURN_RUNNING, 409, not_started: the receipt stays queued, no failed row, no filing; the turn's end emitQueue re-delivers one by one]
  Busy -->|no| Run[port.run: one whole turn]
  Run -->|emit text, tool_use, tool_result| Proj[envelope to seatStream.ingest]
  Run -->|"answer text; Gemini's own canned refusal (gw65) arrives as a notice text with state done, so the row is delivered, not failed"| Cb[onStatus running -> onAnswer -> delivered; onTurnEnd only after the seat is freed and the tray step, see Image tray]
  Sent["port's first event (sent)"] -->|"onStatus running, then accepted: never before port.run, so a receipt that saw running did start"| Cb
  Run -->|"GEMINI_WEB_AUTH_REQUIRED before the first event (the port's sent event)"| Wait
  Run -->|"GEMINI_WEB_AUTH_REQUIRED after it: the typed text is in the chat, so no resend"| Fail
  Run -->|"after sent: GEMINI_WEB_REPLY_TIMEOUT / GEMINI_WEB_RATE_LIMITED (turnCompleted)"| TurnEnd[failed status, no tracking-failure filing]
  Run -->|"BROWSER_CDP_CLOSED / BROWSER_SIDECAR_UNAVAILABLE before sent"| BWait[BOT_BROWSER_WAIT, not_started: the receipt stays queued and is asked again]
  Run -->|"other error before sent: BOT_LAUNCH_FAILED, not_started (durable row failed, resendable)"| Fail
  Run -->|other error after sent| Fail[failed status + BugHub filing path as any delivery]
  Watch[port.watch ready] --> Clear[clear notice + emitQueue botId] --> Conv
  StopReq[AitermTransport.stop] -->|gemini-web| PStop[port.stop + abort run] --> Stopped[onStatus stopped]
```

## Nothing typed yet (bug-ade188e47021-r8 / bug-39f23a1d88ed-r49)

The one input boundary is the point where words can reach Gemini: `sent` for a turn (`accept()`), `onReady` for a steer (`paste()`). `GeminiWebSeats.turn` sets `job.inputMayHaveStarted = false` and `job.deliveryStage = 'BOT_LAUNCH_FAILED'` on entry (both paths); only `accept()` / `paste()` set `true` / `'BOT_DELIVERY_FAILED'`. Cause of r8/r49: the flag was set `true` before `port.run` opened the page, so a sidecar recreated during page load ended the unsent receipt `unknown` (never resent) and filed two cases.

A transient browser loss before that boundary (`BROWSER_CDP_CLOSED`, `BROWSER_SIDECAR_UNAVAILABLE` or `BROWSER_RUNTIME_UPDATING`, main turn and steer) is thrown as `{code: 'BOT_BROWSER_WAIT', status: 503, effect: 'not_started', cause: <the browser error>}`, with one stderr line naming the browser code. Only `turn()`, which opened the tray token, forgets the tray (as in the rate-limit path); a steer shares the running turn's tray and leaves it. A fork is unchanged.

| State | Event | Effect | Next |
| --- | --- | --- | --- |
| before boundary | `sent` / `onReady` | `inputMayHaveStarted = true`, stage `BOT_DELIVERY_FAILED` | after boundary |
| before boundary | browser loss, caller holds a durable receipt | transport rethrows before any `onStatus`: no failed row, no sender notice, no filing | row `queued`, asked again with the existing 1 s..60 s backoff (`delayAsk`) |
| before boundary | browser loss, no durable receipt | usual failed status, stage `BOT_LAUNCH_FAILED` | failed |
| before boundary | other error (not login, rate limit, stop) | stage `BOT_LAUNCH_FAILED`; a durable row gets `executionError.effect = not_started`; filed once, by direct-receipt-assembly | row `failed`, resendable |
| after boundary | any error, including browser loss | unchanged: fails visibly, never resent | failed |

Self-exit: the sidecar is restarted by its container runtime and the next ask delivers the same ID; the row is in the receipt store, so a Body restart keeps it queued. While the runtime stays down the row stays `queued` (the runtime monitor shows the outage); it is never turned into a lost or duplicated message.

Ports touched: `AitermTransport` (execution) adds `BOT_BROWSER_WAIT` to the early rethrow it already has for `durableReceipt` + `BOT_AWAITING_USER`. `direct-receipt-assembly` (integration) must pass it on as `{code, effect: 'not_started'}` before `reportOnce`, next to its `BOT_RATE_LIMIT_WAIT` branch (without that branch it files and rewrites the effect to `unknown`), skips it in the `reportOnce` designed-wait guard (an Owner turn's completion rejection reaches `reportOnce` separately) and lists it in `directFailureCodes`. `DurableMessageReceipts` (conversation) needs no change: `not_started` already queues and backs off.

## Working state (the member-list dot and the 相関図 glow)

A gemini-web seat has no Aiterm observation, so `workState` never says `working` for it. `GeminiWebSeats.running` (botIds whose `port.run` is in flight; a later delivery steers into it or is refused and never starts a second `port.run`, so a Set is enough) is the one fact: `AitermTransport.runningState(botId)` answers `working` while it holds the Bot (the one running judgment of [current-work.md](current-work.md), unchanged for every other harness), and `currentWork(bot).state` follows it. Set when the turn's `port.run` starts, removed in `finally` (done, failed, login wait or stop), and each change calls `onWork(botId)` = `activity.emit({ bot: { id } })`, the same notification the Aiterm seats use. A delivery refused because a turn runs (`SEAT_TURN_RUNNING`), or refused at the login gate, is not running. A browser-runtime restart job refuses gemini-web deliveries with `BOT_UPDATE_HOLD` (not_started, row stays `queued`) through the scoped hold of [update-hold.md](update-hold.md) H7-H10. Refusing instead of waiting keeps the durable row `queued` (only `queued` rows are redelivered after a Body restart; a row held `dispatching` behind a long turn was orphaned by a swap).

## State (owner: execution, memory only)

| State | Where | Exit |
| --- | --- | --- |
| `tails` per botId (one turn at a time; a delivery arriving meanwhile is refused, not waited for) | `GeminiWebSeats.tails` | The turn's end, failure or stop; if a delivery was refused meanwhile, `emitQueue` then drains the queue |
| `loginWaits` botId -> {action, at} | `GeminiWebSeats.waits` | `watch` ready for that bot, or a later `ready` answer of `ready` |
| `steers` job -> {pasted, halted}; `mains` botId -> the main turn's job | `GeminiWebSeats.steers`, `GeminiWebSeats.mains` | The steer's end on every path; the main turn's `finally` |
| stream `(launch L, n, cursor c)` per botId | `GeminiWebSeats.streams` | `forget(botId)` (stop, deletion) or a Body restart drops it; a `resync` answer rotates it (table under seatStream projection) |

The durable receipt owns the retry of a waiting turn (same as N2 in [cli-not-installed.md](cli-not-installed.md)): `BOT_AWAITING_USER` leaves it queued, no failed row, no filing. A caller that holds a durable receipt passes `durableReceipt: true` on `turn`/`notify`/`submit` (set by the parent's direct-receipt-assembly dispatch, the only holder): for it the `not_started` `BOT_AWAITING_USER` refusal throws before any `onStatus` (no `failed` row, not even a transient one), like `BOT_RATE_LIMIT_WAIT`; calls without it (other `notify`, resume) keep the transient `failed`. The turn end still emits `emitQueue`, so the receipt re-drains. The refused job's own `release` emits a queue change flagged `awaitRefused: true` (the UI still refreshes); the parent's `queueChanged` must not re-drain on a flagged change, or an idle seat (login wait, open dialog) spins (Eternity RP-02). Exit: the Owner logs in, `watch` fires, `emitQueue` drains the same ID. No deadline. A body restart in the middle of a turn leaves the receipt unfinished and the turn is sent again (gemini-web README section 4).

## seatStream projection

Each `emit` becomes one line shaped like Claude stream-json (`{"type":"assistant","message":{"content":[{"type":"text","text":...}]}}`, `tool_use` / `tool_result` content blocks), sent through `seatStream.ingest` with `session = "gemini-web:<botId>"`, `launch_id` = the stream's launch `gw-<ms>-<seq>` (`<seq>` never repeats in one engine), `cursor_after = "<launch_id>:<n>"`, `harness` null (identity unknown, the legacy contract of [machine-stream.md](machine-stream.md)). `resync` means another writer moved the chat's cursor (the Bot ran on another harness in between): nothing was stored, so execution rotates the launch and sends the same envelope again. The returned cursor is not adopted: it belongs to the other writer's launch, which this seat never continues. A failing `ingest` never fails the turn (one stderr line). Without a `seatStream` port nothing is projected and the chat is drawn from the delivery answer as for any non-machine seat.

| Stream state | `ingest` answer | Next state |
| --- | --- | --- |
| `(L, c)` | `stored` | `(L, cursor_after)` |
| `(L, c)` | `resync` | new `L' != L`, `n` reset, `cursor_from = null`; the same envelope is sent once more (`cursor_after` under `L'`) |
| `(L', null)`, the resend | `resync` | one stderr line, rotate again to `(L'', null)`; the next envelope starts from there |

**One chat item per reply (displayFromStream, same contract as the Aiterm machine seats).** `GeminiWebSeats.displays()` is true when `seatStream.displayFromStream === true` and `seatStream.ingest` is a function (this engine's seat has no reader that can stop, so the port flag is the whole fact). When true the chat is drawn from the stream, so the turn does not call `onAnswer` (that second, `message` item ~30 ms after the stream's `machine_event` was the duplicate reply), and the completion tells `userComplete` / `onStreamReply` `{ stream: true }`; when false it falls back to `onAnswer` and `{ stream: false }`. `AitermTransport.streamDisplays(bot)` is the one helper both use (gemini-web -> `geminiWebSeats.displays()`, every other seat -> `machineStreams.displays(session)`). The turn awaits `stream.tail` after the turn-end envelope, before `onStatus('delivered')`, so the final `ingest` finishes before the completion is reported.

## Models and settings (live picker; Tronie / Freesia, Owner approval 2026-12-14)

Gemini Web's model list is the **live picker of the signed-in owner profile**, not a file. Trony's signed-in probe in genuine `Task` mode (the mode every seat turn runs in): models `4 Hydrogen` / `4 Neon` / `4 Carbon` (`bard-mode-menu-button`) and **no** `Auto` and **no** thinking level (`efforts: []` for every model), plus a `runtimeMode`. A Bot's `reasoningEffort` is never forwarded. Gemini Web has no `fast` toggle: `fastMode` stays false; `runtimeMode` `turbo` (every tool runs) / `supervised` (confirmation on mutating tools) is the same-meaning switch.

```mermaid
flowchart LR
  Owner["Owner picks model / runtimeMode (client, bot profile)"] --> Reg["bot profile: model, runtimeMode"]
  Cat["LiveModelCatalog.forHarness('gemini-web') (parent, developer gate = members' harness list)"] -->|"geminiWebSeat.listModels()"| Page["gemini-web module: reads the live picker (reserved tab, no Bot chat tab)"]
  Cat -->|"{efforts, models[{id, display_name, efforts, default_effort}], defaultModel}"| Owner
  Reg -->|"each turn: job.bot"| GWS["GeminiWebSeats.turn"]
  GWS -->|"port.run({..., model, runtimeMode})"| Page
  Page -->|"unknown model id: GEMINI_WEB_MODEL_UNAVAILABLE, nothing typed"| Fail["visible failed delivery"]
```

Contract (agreed with Freesia, gemini-web owner):

| Port call | Input -> output | Rule |
| --- | --- | --- |
| `listModels()` (parent catalog only; not an engine port key) | -> `{ models: [{ id, label, efforts: string[] }] }` (gemini-web README) | Read live from the picker; the catalog maps `label` to `display_name`, `default_effort` is null (no thinking level) and the default model is the first item; `id` = slug of the picker text; `efforts` is `[]` for every Task-mode model (the catalog still passes whatever the port lists). Rejects `GEMINI_WEB_AUTH_REQUIRED` when signed out. No file, no cache beyond the catalog's own 60 s `listCached` |
| `run({..., model, runtimeMode})` | as above | Execution forwards the job's live profile unchanged: `model` is omitted when the Bot has none (the retired one-slot placeholder id `gemini-web` counts as none); `runtimeMode` is the profile's (`turbo` default); `reasoningEffort` is not forwarded. The page switches to Task mode and selects the model before the first send of the turn. An id not in the live picker: `GEMINI_WEB_MODEL_UNAVAILABLE` before anything is typed |
| `supervised` | needs `approve({id, tool, input, mutating: true}) -> {allow, reason?}` from execution | **Not wired in this change** (the card path lives in the parent, not in the engine that calls `run`): the page module refuses a `supervised` turn visibly (`GEMINI_WEB_SUPERVISED_UNAVAILABLE`) rather than run it as `turbo`. The approval port is a separate change |

`LiveModelCatalog.forHarness('gemini-web')` answers from `listModels()` (source `gemini-web picker`, `fast: false`, `hidden: false`, no Aiterm call, no CLI-install wait) only when the harness list handed to the catalog contains `gemini-web` (`MEMBER_HARNESSES` alone holds the `developerAccessAllowed` gate, gemini-web README section 6); otherwise it refuses `MODEL_HARNESS_INVALID` like any unknown harness, and `list()` without a harness leaves it out. A signed-out picker or an absent port is `MODEL_CATALOG_UNAVAILABLE` (the Owner is asked to log in), never an empty list. The catalog reads **no file**: the production Body image excludes `config/models.json` (`publish-server-image.yml` asserts it), so the earlier read failed `ENOENT` in every production container (BugHub: Owner's model selection, 2026-12-14). The parent attaches the seat port to the catalog where it builds the seat (`application-services`).

## Acceptance of a running turn

`submit` resolves `accepted` at the turn's first event, and the first event of a turn is the port's `{ kind: 'sent' }` (emitted by the driver once the page is open and signed in, right before the first submit; it is not a chat line, `lineOf` ignores it). There is no timer: a cold signed-out tab can take longer than any bound to find itself signed out, and a 3 s bound acknowledged such a turn first (BugHub bug-39f23a1d88ed-r20, 2026-12-15 15:29 JST). A `GEMINI_WEB_AUTH_REQUIRED` before that is not counted as sent and the receipt queues the same ID (the login wait above); a browser loss before it queues the same ID too ("Nothing typed yet"). After it the delivery **fails visibly** and is never queued again: tools may already have run (a resend would run `sendmessage` twice and put the prompt in the chat twice). The login notice is still shown, so the Owner logs in before the next message. This is the same as gemini-web README section 4 (`AwaitingLogin` is reachable only from `Acquiring`).

## Steer into a running turn (Owner 2026-12-27)

A delivery that finds a main turn in flight goes to `port.steer` when the port has it and the message has no non-image file (`steer` has no file input; a message with one keeps the busy refusal). It adds no turn: `tails`, `running`, `streams` and the tray stay the running turn's, and the running turn delivers the answer. Text and images are prepared as for `run` and removed on every exit of the steer (also before a re-route). `assertBrowserInput` and the admission `check()` run before the port call. From its first step the job is in `GeminiWebSeats.steers` (`{pasted, halted}`) and carries `job.steered = true`, which `queueItem` reports as `steered` (one "処理中" indicator per turn). The main turn's job is read from `GeminiWebSeats.mains` when the steer starts.

| State | Event | Effect | Next |
| --- | --- | --- | --- |
| Unpasted | `onReady`, not halted | `pasted`, `inputMayHaveStarted`, `running = onStatus('running').then(() => accepted({delivery:'steered'}))` | Pasted |
| Unpasted | `onReady`, halted | ignored: the driver aborted its signal synchronously inside `port.stop`, so nothing is submitted after it | Unpasted |
| Unpasted | stop (Owner, update, close, delete) | marked `halted` (with the reason), **not** marked stopped; then `port.stop`, and the driver rejects the steer | Unpasted |
| Unpasted | halted before `port.steer` is called | the port is not called | Refusing |
| Unpasted | `NOT_STEERABLE`, or any rejection of a halted job | | Refusing |
| Unpasted | other error, not halted | the usual failure path with `not_started` rules (nothing typed) | Failed |
| Refusing | first | wait, at most 5 s, for the main turn's `job.completion` (its status write and release are then over, so the awaiting-user timer armed by this refusal cannot be cancelled by that release). The job stays in `steers`, so a stop during the wait still halts it | Refusing |
| Refusing | not halted, not yet re-routed, no turn in `tails` | `turn` returns `REROUTE`; `AitermTransport.submit` repeats `routeGeminiWeb`, `providerLimit` and the delivery for the same job (limit and fallback are judged again). At most once per job | the normal delivery path |
| Refusing | otherwise | `refused.add` if a turn is in `tails`; `assertBrowserInput()` and `check()` are asked and only their `BOT_UPDATE_HOLD` is thrown (the hold release drains at once); else `BOT_AWAITING_USER` / `SEAT_TURN_RUNNING` (409, not_started). Other admission refusals (AI pause) are not thrown here, so the row is not turned `stopped` | Queued |
| Pasted | resolve | await `running`, then `onStatus('delivered', null, null, {steered:true})`, return `{delivery:'steered'}` (also for an Owner `transcript` turn); no `onAnswer`, `onTurnEnd` or tray | Done |
| Pasted | stop, or rejection with `ABORT_ERR` / `GEMINI_WEB_STOPPED` / `job.stopRequested` | await `running`; `markStopped()` (an update stop also sets `stopNotice`); `stoppedError()` | Stopped |
| Pasted | other error | await `running`; that error, with `turnCompleted: true` for `GEMINI_WEB_REPLY_TIMEOUT` / `GEMINI_WEB_RATE_LIMITED` (wait-contract "Turn-end failure"); never queued again, never resent | Failed |

Self-exit: the driver settles every `steer` promise when its turn ends, by any exit, and the wait in Refusing is bounded. Until then the row is `dispatching`; a stop or a Body update leads to Refusing as above. A Queued row is re-asked at the turn's end, and at the latest by the existing 60 s awaiting-user review (the awaited release means an Owner stop can wait those 60 s). What an update stop guarantees before quiesce answers: the job has settled and its acceptance is rejected (bounded by `settled`); the receipt's `queued` write follows it and is flushed by the receipts' close. A process crash before `onReady` leaves `dispatching` = unknown, not resent (the existing durable-receipt rule).

## Image tray (IT-01, IT-04)

Tool images of one main turn (show_image, read_evidence_image) leave as ONE follow-up message at the turn's end ([integration README "Seat image tray"](../integration/README.md)). Execution consumes the port `geminiWebImageTray` = `{beginTurn(botId) -> token, flushTurn(botId, token), discardTurn(botId, token), forget(botId)}`; this engine declares `EXECUTION_GEMINI_WEB_IMAGE_TRAY = true` (execution-dispatcher; the parent mounts the port only then, `supportsGeminiWebImageTray`).

| Event in `GeminiWebSeats.turn` | Tray call |
| --- | --- |
| gate passed, before `port.run` (main only; `forkInquiry` never) | `token = beginTurn(botId)` |
| `onStatus('delivered')` returned | `completed = true` |
| `finally`: tails, mains, ends and the refused re-drain cleared | `flushTurn(botId, token)` if completed, else `discardTurn` (stop, failure, login loss); then the turn-end report step below |
| Owner turn (`transcript`) | the flush and the report step run one macrotask after the reply text is returned, so the reply row precedes the attachment row |
| flush / discard rejects | one stderr line; a delivered turn is never rejected |
| `forget(botId)` | `forget(botId)` on the tray |

The order (seat freed first) keeps the follow-up from meeting `SEAT_TURN_RUNNING`, which would strand its receipt `queued`.

### Turn-end report (`onTurnEnd`) after the tray (bug-39f23a1d88ed-r50)

`onTurnEnd` starts the turn report ([turn-reports.mjs](../../../../src/turn-reports.mjs)), which may send this seat a new delivery. The seat never calls it while the turn holds the seat, nor while the turn's image follow-up is still to be read: r50 called it before `tails` was cleared and before `flushTurn`, so the report request took the seat first and the 4-image follow-up was steered into the middle of it.

State: `GeminiWebSeats.reports` botId -> `startedAt` of the oldest delivered turn whose report has not run (data only, memory only). No callback is kept: `onTurnEnd` of a delivery that came through the conversation child is a lease call, released when its job completes, so only the current turn's own `onTurnEnd` is called, inside its `finally`.

```mermaid
flowchart LR
  D[delivered, has onTurnEnd] --> P[keep oldest startedAt] --> F[finally: free tails, mains, ends]
  F --> T[tray step]
  T -->|follow-up sent, or another turn holds the seat| K[keep pending: that turn's end takes it]
  T -->|otherwise| C[this turn's onTurnEnd with startedAt = pending, endedAt = now; clear]
```

| State | Event | Effect | Next |
| --- | --- | --- | --- |
| Empty | delivered turn with `onTurnEnd` | keep its `startedAt` (before the tray step) | Pending |
| Pending | delivered turn | the older `startedAt` stays | Pending |
| Pending | report step: `flushTurn` delivered > 0, or `tails` has the Bot | nothing is called | Pending |
| Pending | report step otherwise (`delivered: 0`, stale, `discardTurn`, no tray, rejected flush, or a turn that failed for good, before or after `sent`) | the current turn's `onTurnEnd({startedAt: pending, endedAt: now})` | Empty |
| Pending | the current turn has no `onTurnEnd` (the report request itself, an Owner turn outside saved deliveries) | nothing | Pending |
| Pending | a `transcript` turn that did not complete | nothing (conversation drops a failed turn's callback); the next delivered turn takes it | Pending |
| Pending | turn re-queued under the same ID (`BOT_AWAITING_USER` login or busy, `BOT_RATE_LIMIT_WAIT`, `BOT_BROWSER_WAIT`, `BOT_UPDATE_HOLD`), steer, fork | untouched | Pending |
| any | `stop` (Owner, update, close), a stopped turn, `forget(botId)` | dropped / not called | Empty |

An Owner turn (`transcript`) of a saved Owner delivery hands its `onTurnEnd` to the seat like any other turn (`AitermTransport.turn` forwards it); it is called after the tray step and **never awaited**, and conversation holds it until the reply row is saved ([conversation observation.md](../conversation/observation.md) "Owner turn report order"). Self-exit: the image follow-up is a delivery to this seat, and its end runs the pending report. Known limits: a follow-up that runs on a rate-limit fallback seat leaves the report pending until the next Gemini turn ends; a Body restart drops it (TurnReports' own state is memory only too).

## Entry points other than a delivery (Endless K4)

| Entry point | For a `gemini-web` seat |
| --- | --- |
| Delivery (`submit`: turn, notify) | `port.run` (above) |
| `wakeNow` (cold launch, explicit restart, resume, model-change restart) | No Aiterm launch and no session; it returns the seat's name. Readiness (login) is judged per turn by the gate |
| `reconfigureNow`, model / effort / fast change on a `gemini-web` seat | No Aiterm `agent_configure`; nothing to apply to a process, the saved settings are read by the driver at its next turn. Answers `mode: 'configure'` with no call. A change of harness into `gemini-web` takes the restart path, whose `wakeNow` does not launch |
| `interruptMany` (owner stop) | `port.stop`; the running turns end as stopped; a steer not yet pasted stays `queued` (Steer table) |
| `stop` (explicit close) and member deletion (`allSessions`) | `port.stop`, the login notice and seatStream state of the Bot are dropped, a steer not yet pasted stays `queued`; no Aiterm `pty_close` (there is no session) |
| `forkInquiry` | `GeminiWebSeats.forkInquiry` ([fork.md](fork.md) "gemini-web fork"): one stateless `port.run({mode:'fork', sessionName})` that never touches `tails`, `running`, `waits`, `streams` or `seatStream`; refused before `sent` as 409 not_started (`BOT_AWAITING_USER` on a login wait), the ACP machine refusal is unchanged |
| `observe`, `runningBots` | A `gemini-web` seat has no Aiterm row, so it reads as not running; unchanged |

## Not in this task

The harness list gate (members; the parent mounts the port in `application-services` through the loader flag `supportsGeminiWebSeat`, see runtime/execution-loader.md), the model list and AI-auth display (usage), client pickers, and live verification (gw10).
