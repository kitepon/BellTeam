# Gemini Web seat: execution routing, stop, wait and seatStream (gw05)

Owner: Kilo (execution). Design source: [gemini-web README](../gemini-web/README.md) (Freesia; sections 2-4, 8, 9). Chart: `gemini-web-seat-20261213/gw05-kilo-execution-routing`. Harness id is **`gemini-web`** (README: the existing `gemini` is the ended Gemini CLI and is never reused).

A `gemini-web` seat has no Aiterm session: its turn runs in a browser tab driven by the gemini-web module. Execution only routes the turn to the port, keeps the same delivery callbacks as every other seat, stops it, waits for the Owner's Google login, and projects the turn's events to conversation's `seatStream`. It knows nothing of CDP, tabs or Gemini's page.

## Port `geminiWebSeat` (execution consumes, gemini-web provides)

| Function | Input -> output | Rule |
| --- | --- | --- |
| `ready(botId)` | -> `{state: 'ready' \| 'login_required', notice: string \| null}`, synchronous | Cached answer of the driver; no I/O in execution |
| `watch(listener)` | listener({botId \| null, state}) -> unsubscribe | Fires when a login finished (`ready`) or is needed again |
| `run({botId, projectRoot, text, images, files, mode, signal, emit})` | -> Promise<{text}> | One whole turn including the tool loop. `images`/`files` are local file paths execution already wrote (same temporary list as Aiterm seats). `mode` is `main` (fork seats are not routed here yet). `emit({kind, ...})` is called per event, in order: `text` {text}, `tool_use` {id, name, input}, `tool_result` {id, output}. Rejects with `code` `GEMINI_WEB_AUTH_REQUIRED`, `GEMINI_WEB_SELECTOR_BROKEN`, or `ABORT_ERR` after `stop` |
| `stop(botId)` | -> Promise<void> | Presses Gemini's stop button, drops tool calls not started, aborts running SeatFs commands (bash etc.) and lets running MCP calls finish; `run` then rejects `ABORT_ERR` |

An absent port (older parent, or developerAccessAllowed false so nothing is mounted) answers every `gemini-web` turn with `GEMINI_WEB_UNAVAILABLE` (503, `effect: not_started`, a visible failure; nothing queues forever). The parent mounts the port only for an engine that exports `EXECUTION_GEMINI_WEB_SEAT`.

## Function diagram

```mermaid
flowchart LR
  Conv[conversation / delivery: turn, notify] --> Sub[AitermTransport.submit]
  Sub -->|"bot.harness === gemini-web"| GWS[GeminiWebSeats.submit]
  GWS --> Gate{ready(botId)}
  Gate -->|login_required| Wait[BOT_AWAITING_USER reason GEMINI_WEB_LOGIN, not_started, notice on seatLaunch]
  Gate -->|ready| Run[port.run: one whole turn]
  Run -->|emit text, tool_use, tool_result| Proj[envelope to seatStream.ingest]
  Run -->|answer text| Cb[onStatus running -> onAnswer -> delivered, onTurnEnd]
  Run -->|"GEMINI_WEB_AUTH_REQUIRED before the first event or 3 s"| Wait
  Run -->|"GEMINI_WEB_AUTH_REQUIRED after it: the typed text is in the chat, so no resend"| Fail
  Run -->|other error| Fail[failed status + BugHub filing path as any delivery]
  Watch[port.watch ready] --> Clear[clear notice + emitQueue botId] --> Conv
  StopReq[AitermTransport.stop] -->|gemini-web| PStop[port.stop + abort run] --> Stopped[onStatus stopped]
```

## State (owner: execution, memory only)

| State | Where | Exit |
| --- | --- | --- |
| `running` per botId (one turn at a time; a later turn waits for the earlier one) | `GeminiWebSeats.turns` | The turn's end, failure or stop |
| `loginWaits` botId -> {action, at} | `GeminiWebSeats.waits` | `watch` ready for that bot, or a later `ready` answer of `ready` |
| stream counter per botId | `GeminiWebSeats.streams` | The body restarts (counter restarts; `seatStream.ingest` answers `resync` and execution adopts the returned cursor) |

The durable receipt owns the retry of a waiting turn (same as N2 in [cli-not-installed.md](cli-not-installed.md)): `BOT_AWAITING_USER` leaves it queued, no failed row, no filing. Exit: the Owner logs in, `watch` fires, `emitQueue` drains the same ID. No deadline. A body restart in the middle of a turn leaves the receipt unfinished and the turn is sent again (gemini-web README section 4).

## seatStream projection

Each `emit` becomes one line shaped like Claude stream-json (`{"type":"assistant","message":{"content":[{"type":"text","text":...}]}}`, `tool_use` / `tool_result` content blocks), sent through `seatStream.ingest` with `session = "gemini-web:<botId>"`, `launch_id` = one id per body run, `cursor_after = "<launch_id>:<n>"`, `harness` null (identity unknown, the legacy contract of [machine-stream.md](machine-stream.md)). A `stored` answer advances the counter, `resync` adopts the returned cursor. A failing `ingest` never fails the turn (one stderr line). Without a `seatStream` port nothing is projected and the chat is drawn from the delivery answer as for any non-machine seat.

## Models (config/models.json, model-catalog; Tronie 2026-12-13)

`config/models.json` gains a `gemini-web` entry (`efforts: []`, one default model until Freesia names the picker's choices). `LiveModelCatalog.forHarness('gemini-web')` answers it from that file (source `config`, no Aiterm call, no CLI-install wait) only when the harness list handed to the catalog contains `gemini-web`; otherwise it refuses `MODEL_HARNESS_INVALID` like any unknown harness, and `list()` without a harness leaves it out. The list is **members'** harness list (`MEMBER_HARNESSES`, which alone holds the `developerAccessAllowed` gate, gemini-web README section 6); execution imports no distribution file and the catalog option defaults to no list, so nothing is served until the parent passes members' list (Tronie's ruling 2026-12-13, Endless K1).

## Acceptance of a running turn

`submit` resolves `accepted` at the turn's first event or after 3 s, whichever is first. A `GEMINI_WEB_AUTH_REQUIRED` before that is not counted as sent and the receipt queues the same ID (the login wait above). After it the delivery **fails visibly** and is never queued again: tools may already have run (a resend would run `sendmessage` twice and put the prompt in the chat twice). The login notice is still shown, so the Owner logs in before the next message. This is the same as gemini-web README section 4 (`AwaitingLogin` is reachable only from `Acquiring`).

## Entry points other than a delivery (Endless K4)

| Entry point | For a `gemini-web` seat |
| --- | --- |
| Delivery (`submit`: turn, notify) | `port.run` (above) |
| `wakeNow` (cold launch, explicit restart, resume, model-change restart) | No Aiterm launch and no session; it returns the seat's name. Readiness (login) is judged per turn by the gate |
| `reconfigureNow`, model / effort / fast change on a `gemini-web` seat | No Aiterm `agent_configure`; nothing to apply to a process, the saved settings are read by the driver at its next turn. Answers `mode: 'configure'` with no call. A change of harness into `gemini-web` takes the restart path, whose `wakeNow` does not launch |
| `interruptMany` (owner stop) | `port.stop`; the running turns end as stopped |
| `stop` (explicit close) and member deletion (`allSessions`) | `port.stop`, the login notice and seatStream state of the Bot are dropped; no Aiterm `pty_close` (there is no session) |
| `forkInquiry` | Refused `FORK_UNAVAILABLE` reason `unsupported_harness` (409, not_started), the existing fork refusal; the gemini-web module serves no fork yet |
| `observe`, `runningBots` | A `gemini-web` seat has no Aiterm row, so it reads as not running; unchanged |

## Not in this task

Mounting the port in `application-services` and the loader flag `supportsGeminiWebSeat` (`execution-loader.mjs`, runtime/Molly, after gemini-web exists), the harness list gate (members), the model list and AI-auth display (usage), client pickers, fork seats (refused above until the gemini-web module serves them), and live verification (gw10).
