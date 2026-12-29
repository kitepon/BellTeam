# machine-stream — a machine seat's stream-json as the chat log (a471-stream-contract, a471-askuser-n102)

Owner: N102 (conversation). Agreed with Elegg (Aiterm, `stream_read` / `stream_send`, aiterm-mcp `docs/architecture/claude-machine-stream.md`) and Kiro (execution relay, his earlier per-delivery `machine-question` design is replaced by this seat-level contract). [Module contract](README.md) / [overall map](../../feature-map.md).

Owner ruling 13 (2026-11-20 20:0x JST): the machine seat's stream-json output is passed through unchanged; the log display module (conversation) interprets every kind. Nobody guesses from a screen. A fork seat has no Owner: no reader, no events, no card (Aiterm denies a fork's question at once).

## Parts

| Part | Does | Does not |
| --- | --- | --- |
| Aiterm (Elegg) | Per launch: `stream_read` gives claude's stdout lines byte for byte; `stream_send` writes allowed input lines unchanged | interpret, reformat, name a question shape |
| execution (Kiro) | One reader per machine seat (long poll) from launch until the seat closes; hands envelopes to conversation; forwards `streamSend` lines unchanged | interpret, store events, build answers |
| conversation (N102) | Keeps the cursor, stores every line except background lines (slimmed, see Stored lines are slimmed), projects every kind into a chat-log entry, streams the change, builds the Owner's answer lines | read Aiterm or the seat itself |
| apps (Web, Apple, Windows, Linux) | Draw the entries and the card, post the answer | parse the raw line |

## Function diagram

```mermaid
flowchart LR
  Seat["claude -p (machine seat)"] --> Aiterm["Aiterm: stream_read (long poll)"]
  Aiterm --> Exec["execution: one reader per seat"]
  Exec -->|"envelope"| Port["conversation port seatStream.ingest"]
  Port --> Store["MachineStream: events log + cursor (per Bot)"]
  Store --> Project["project(line): view per kind"]
  Project --> Views["createMessageViews: extra source of the Bot page"]
  Project --> SSE["/api/events: topic timeline + botIds"]
  Project --> Cards["can_use_tool the supplier lists as waiting (state.pending): question card / approval card + push; not listed: one folded line (allowed automatically)"]
  Views --> Apps["apps draw entries and cards"]
  Apps -->|"POST /api/seat-requests/:request_id/answer"| Api["http-seat-request-api (Owner only)"]
  Api --> Store
  Store -->|"streamSend(bot, {lines})"| Exec2["execution dispatch"]
  Exec2 -->|"stream_send"| Aiterm
```

| Function | Input / output | Responsibility |
| --- | --- | --- |
| `seatStream.cursor(botId)` | to `null` or `{session, launch_id, cursor}` | Where conversation has stored up to. Execution reads on from it after a body or module restart |
| `seatStream.ingest(envelope)` | to `{status:"stored", cursor}` or `{status:"resync", cursor}` | Store the lines, advance the cursor, project, notify. Rules below |
| `MachineStream.project(line)` | raw line to entry view | The one place that knows event kinds. Unknown kinds become the `unknown` view |
| `MachineStream.page(botId, {limit, before, after, hint})` | to `{rows, skipped}` | The machine rows of one Bot page: the window, or the file below it (see The body holds a window). Replaces the whole-list `cardWindow` for this source |
| `MachineStream.line(botId, seq)`, `rowSource(botId, rowId)` | to `{seq, line}` / `{sender, at, text}` or `null` (asynchronous) | Read the stored line / the drawn row of one `seq`, from the file when it is below the window |
| `MachineStream.answer(requestId, body)` | Owner route to `streamSend` | Validate against the stored request, build the `control_response` line, send, mark answered after Aiterm accepted |
| `streamSend(bot, {lines})` | execution dispatch (screenApproval IPC form) | Owner-only caller. Execution forwards to `stream_send` and returns Aiterm's result or error as is. An old module answers `EXECUTION_REQUEST_INVALID` (503) |

## Envelope (execution to conversation)

```json
{ "botId": "bot-xxxxxxxx",
  "session": "<Aiterm session_id>",
  "launch_id": "<Aiterm launch_id>",
  "cursor_from": null,
  "cursor_after": "<launch_id>:<offset>",
  "lines": ["{\"type\":\"system\",...}", "..."],
  "state": { "state": "idle|busy|blocked|starting|exited", "reason": null,
             "pending": [ { "request_id": "...", "subtype": "can_use_tool", "tool_name": "AskUserQuestion" } ] } }
```

- `lines` are `stream_read`'s lines exactly as received (JSON text, not parsed objects). `cursor_from` is the cursor execution passed to `stream_read` (`null` = start of the launch); `cursor_after` is what it returned. Both are opaque: conversation only compares them for equality.
- Gap and restart rules of `ingest`:
  - stored cursor = `cursor_from` (or nothing is stored and `cursor_from` is `null`): store, return `stored`.
  - a different `launch_id` with `cursor_from: null`: a new launch (resume, wake, or `STREAM_CURSOR_STALE`); a new segment starts, return `stored`.
  - anything else (a replay, a gap, a stale cursor): store nothing, return `resync` with the stored cursor (`null` if none). Execution reads again from that cursor; if Aiterm says `STREAM_CURSOR_STALE` it reads from the start of the current launch with `cursor_from: null`.
- `state` only closes cards: a stored open request whose `request_id` is not in `state.pending` is closed (`expired`); `exited` closes every open request of that seat. A request whose answer is in flight (`MachineStream.busy`, between `streamSend` and the `answered` record) is never closed by `state`: the seat leaves its question as soon as it takes the answer, so the next envelope no longer lists it, and the answer attempt itself decides its end.

## Storage and cursor (atomic by structure)

`state/machine-stream/<botId>.jsonl`, one record per line, appended with one write per envelope:
`{ seq, at, session, launch_id, cursor_after, line }` — `seq` counts per Bot from 1; `line` is the line string as received except for what is [slimmed](#stored-lines-are-slimmed-feat-machine-stream-slim-i1-n102-implement); only the last record of an envelope has `cursor_after` (the others `null`). The stored cursor is the last record that has one. On load a trailing run of records without `cursor_after` (a torn write) is cut off, so the cursor and the events never disagree. Open requests are derived from the log, not stored twice.

## Codex machine stream and answers

The [published Aiterm stream contract](https://github.com/kitepon/aiterm-mcp/blob/v0.70.124/docs/architecture/codex-machine-stream.md) carries raw Codex app-server JSON-RPC through the same stream tools. [App-server notifications](https://learn.chatgpt.com/docs/app-server) identify streamed text by item and send the complete item at its end.

**Codex hook warning (Ratchet, 2026-12-02).** A `hook/completed` notification whose `params.run.entries` holds `warning` entries (Codex 0.170 `HookCompletedNotification`, `HookOutputEntry {kind, text}`; retained shape Rabbit .3 seq 6017, rule `wait-ci-in-foreground`) projects to one `system` entry titled `hook warning` whose `text` is the warning texts joined by newlines. The table shows it: `refine` gives `system` + title `hook warning` the value `show`, and `omit_except` keeps it off the `omit` list, so the Owner sees it once, in the turn that raised it, in the existing timeline (no new view, no app change). Every other `hook/completed` (no warning entry, or only `stop`/`feedback`/`context`/`error` entries) and every `hook/started` stay `unknown` and omitted as before. Ordinary completion, the stored line and the receipt are unchanged; the line is projected from the stored raw event, so paging and restart show the same row.

```mermaid
flowchart LR
  Receiver["MachineStream.supportsHarnessIdentity"] --> Gate["Parent enables harness identity when both ends support it"]
  Gate --> Exec
  Native["Aiterm stream_read: lines and segment launch"] --> Exec["Execution relay: exact session / launch / harness"]
  Exec --> Log["Conversation ingest: raw line and optional harness"]
  Log --> Projection["Conversation projection: existing machine_event views"]
  Projection --> History["Existing history and chat actions"]
  Log --> Events["Existing timeline SSE invalidation"]
```

- `MachineStream.supportsHarnessIdentity === true` declares receiver support. The parent opts in only when the active execution factory advertises the same capability. Execution then supplies the envelope's optional `harness`. `claude-machine` and `codex-machine` identify the launch that owns the lines, including replay. Explicit `null` or an unrecognized value uses the plain unknown view. An absent field is the legacy Claude relay. The stored line carries this field when present so that paging and restart use the same projection. The log cursor and public row schema stay the same.
- Codex completed assistant messages and plans use the existing words bubble. Commentary and final assistant items keep their native phase as the row subtype. Completed reasoning uses the existing thinking setting. Started tools and completed tool results use the existing tool grouping. Deltas follow the unknown/background display so text from the completed item appears once. Turn lifecycle and native errors use the existing background and result rules. Unknown or unsupported lines remain available by sequence.
- The receiving terminal needs [Aiterm 0.70.127](https://github.com/kitepon/aiterm-mcp/releases/tag/v0.70.127) or later for Codex pending cards. The public MCP receipt exposes the native method as `subtype` and a null `tool_name`, alongside the preserved method, request ID, offsets and raw line. Conversation matches the request ID in the pending snapshot and reads the method from the native line.
- With the identity-aware relay and a callback returned by the parent-supplied `getStreamSendBound()` accessor at ingest time, a supported Codex question or command/file-change approval becomes a card only when the relay says `current_launch_id === launch_id` and that launch's pending snapshot lists its exact native request ID. The line persists the card eligibility for read-back. Unsupported requests use the plain unknown view. Card IDs are stable, URL-safe and scoped by session, launch and native ID; the native ID remains internal. The existing client card shape and Owner-only route are reused.
- The answer route validates question indexes and free text, then sends `{type:"response", request_id, result}` with native question IDs and answer arrays, or `accept` / `decline` for command and file-change approvals. The app sends the existing allow/deny values. Claude's legacy payload stays intact.
- Conversation calls `getStreamSendBound()` again at submission and passes the stored `expected_launch_id` to the returned callback. If the active generation stopped supporting the bound call, the accessor returns no callback. The parent calls the distinct dispatch method `transport.streamSendBound` only when the active generation exports `EXECUTION_SEAT_STREAM_FENCED_SEND === true`, including after an engine exchange. Conversation never uses the legacy send for a bounded card. The execution port performs the fence (BellTeam #2940, Aiterm 0.70.125). Execution checks the receipt; conversation also requires one matching response item for the card's stored session/launch/request. A stale launch expires the card with the existing 409 response. The fenced route can return 503 before submission on an older receiving terminal. An unknown outcome returns 502 and follows the same request's pending state with no automatic resend.
- Acceptance records the submitted answer while the card is still pending. The card closes as answered when that request disappears from the matching launch's pending state after acceptance. If it disappears before a known acceptance, it expires. A newer launch also expires previous pending Codex cards belonging to that Bot. Codex approvals use this route because the Claude screen-approval relay is a different protocol.
## ACP machine streams (Cursor, Grok and Antigravity)

The [Aiterm 0.70.126 ACP stream contract](https://github.com/kitepon/aiterm-mcp/blob/v0.70.126/docs/architecture/acp-machine-stream.md) supplies native ACP v1 JSON-RPC and launch-local pending state. The receiving terminal needs 0.70.126 or later.

```mermaid
flowchart LR
  Native["ACP session/update, permission, prompt_completed"] --> Ingest["Conversation ingest with returned session, launch and harness"]
  Ingest --> JSONL["Raw lines + launch-local projection metadata"]
  JSONL --> Timeline["Existing history views, quote/forward, timeline SSE"]
  Native -->|exact pending request of the current launch| Card["Existing Owner approval card"]
  Card -->|selected ACP option ID + exact launch/native request| Bound["Existing generation-gated bound send"]
```

- Aiterm emits `session_opened` after loading history. Earlier replay updates stay in the raw stream and produce no duplicate bubbles. From that event onward, consecutive agent message and thought chunks accumulate into the existing words/thinking views. Tool calls, permission requests and prompt completion flush a run, and a long run emits bounded chunks. The last unfinished run is rebuilt from the retained lines on restart. Tool completion and prompt terminal status use the existing tool-result/result views.
- A named allow-once and reject-once option maps to the existing allow/deny button. The response is `{type:"response",request_id,result:{outcome:{outcome:"selected",optionId}}}`. The card and its push require the session's current launch, a listed pending request and a generation with the dedicated answer port. Permission options with persistent effects and requests with no published matching client shape remain plain raw events. A launch-bound send never falls back to the legacy port.
- The request keeps the current closed/open status wire format. A matching accepted submission plus disappearance from pending closes it, while a correlated `response_not_pending` marks it expired. The store keeps the raw event and durable prompt failure evidence. A transport-uncertain submission is recorded locally. A new explicit answer can proceed after an authoritative later snapshot of that same launch shows the request still pending. Repeated pending snapshots do not create timeline rows.

## Input lines (conversation to Aiterm, through `streamSend`)

| Input | Line conversation builds | When |
| --- | --- | --- |
| AskUserQuestion answer | `{"type":"control_response","response":{"subtype":"success","request_id":"<id>","response":{"behavior":"allow","updatedInput":{"questions":<the request's input.questions unchanged>,"answers":{"<question text>":"<label>"}}}}}` | Owner answers the card. `multiSelect`: labels joined with `", "`. Other: the free text as the value |
| Tool approval answer | `... "response":{"behavior":"allow","updatedInput":<the request's input>}` or `{"behavior":"deny","message":"..."}` | Owner presses the button of an approval card |
| user message, steer, interrupt, config | stay on the existing tools (`pty_send`, `agent_stop`, `agent_configure`) | unchanged |

If Aiterm answers `STREAM_REQUEST_NOT_PENDING`, the card becomes `expired` (the seat no longer waits).

Every write to a Bot's log (an `ingest` envelope, the `answered` record of `answer`, the `expired` records of `expire`) runs on that Bot's one chain, so `seq` is assigned and written in one order; `answer` takes `seq` only when its turn on the chain comes.

## Entry in the chat log

History row (what apps read in `items` of the Bot page and the full timeline):

```json
{ "id": "me-<seq>", "kind": "machine_event", "direction": "incoming", "at": "...",
  "message": "<one line for a plain-text app>", "sender": {"id": "bot-…", "name": "…"},
  "machine_event": { "seq": 42, "launch_id": "…", "type": "assistant", "subtype": null,
                     "view": "words|thinking|tool_use|tool_result|system|hook|result|rate_limit|approval|question|control|unknown",
                     "display": "show|fold", "fold_group": "<only when folded; the table's group for the view, default the view>", "title": "short label", "text": "<=20000 chars", "truncated": false,
                     "tool": { "id": "…", "name": "Bash", "summary": "<=200 chars" },
                     "request": { "request_id": "…", "status": "pending|answered|expired",
                                  "questions": [ { "header": null, "question": "…", "multiSelect": false, "allowOther": true,
                                                   "options": [ { "index": 1, "label": "…", "description": null } ] } ],
                                  "answers": [ { "indexes": [1], "other": null } ] } } }
```

- Large content is cut in the row (`truncated: true`); the full raw line is `GET /api/bots/:id/machine-events/:seq` returning `{seq, line}` (the stored line as is).
- `view` by kind (apps draw by `view`, never by parsing `line`):

| Stream line | view | text / extra |
| --- | --- | --- |
| `assistant` text block | `words` | the text. The same words also arrive as interim/answer rows by the existing path: the row carries `shown_elsewhere: true` (a hint only: the default table shows it too, see below). The last one of a finished turn also carries `bubble: true` (see Every words entry is a bubble) |
| `assistant` `thinking` block | `thinking` with `title: "thinking"` (`thinking (no text)` when empty) | shown open when it has text, folded when empty |
| `assistant` `tool_use` block | `tool_use` | `tool` |
| `user` with `tool_result` | `tool_result` | text of the result, cut |
| `user` text (replayed input, hook-injected) | `words` with `title: "input"` | `shown_elsewhere: true` when BellTeam saved the same message |
| `system` `init`, `api_retry`, `compact_boundary`, `status`, other subtypes | `system` | subtype in `title`, fields of interest in `text` |
| `system` `hook_started` / `hook_response` | `hook` | hook name, outcome |
| `result` | `result` | subtype, turns, cost/usage line |
| `rate_limit_event` | `rate_limit` | reset time |
| `control_request` `can_use_tool` AskUserQuestion | `question` | `request` with questions; buttons for one choice, checks for `multiSelect`, free text for Other |
| `control_request` `can_use_tool` other tool | `approval` | `tool` (`tool.summary` is the plain summary, see Tool summary), `request.status`; approve / deny while `pending`. Only when the supplier lists it as waiting; otherwise see Requests the seat answers itself |
| `control_cancel_request`, `control_response` | `control` | closes the request |
| `stream_event` | `control` | not shown by default (partial messages are off) |
| anything else, or a line that is not JSON | `unknown` | `title`: type or `not-json`, `text`: the line cut. Never dropped |

- Display rule (show / fold) is **separate from the data**: every line a page can draw is stored; `project` adds `machine_event.display` (`show|fold`) at read time from one rule table, `src/machine-display-rules.json` (key = `view`, optional refinements `title` / `is_error`; optional `fold_group`: view -> group name for the folded entries of that view). Changing the table changes what every app shows without touching stored events and without an app release. **`display` is `show` or `fold` (a table value other than `fold` is read as `show`); a kind leaves the page only through the table's `omit` list (Owner 2026-11-21 19:4x JST, see Background rows and the replayed input are not sent); the earlier policy 2026-11-20 21:0x JST 「畳むのはオッケー。消すのはダメ」 now holds for every other kind. So every stored kind is always in the Bot page and the full timeline, except `thinking` while the Owner's setting hides it (see Thinking can be shown or hidden by a setting).** **Fold view (all four apps draw it the same way)**: a `fold` entry is one collapsed line, not hidden. A tool call (its `tool_use` and `tool_result` entries, same `tool.id`) is folded into one closed line, see Tool calls fold; nothing is moved out of its place in time to do it. A tap or click opens it to the full `text` and closes it again; when `truncated` is true the opened view offers the whole raw line from `GET /api/bots/:id/machine-events/:seq`. A `fold` entry is not drawn as a separate row of the timeline; if its `tool_use` is not in the loaded page (paged away), the app draws the folded line alone at its own position. The open/closed state is the app's and is not stored. A pending question/approval card is always `show`.
- Default table (Tronie's, set 2026-11-20 21:0x JST for the Owner's first live try; to be tuned with the Owner after he has seen it live). Owner words: 「要約とかいいからさ、出してみようぜ」, 「ツールの結果は畳んで良い」, 「君が畳んだ方がいいと思うものは畳んでみて」. The rule table is `src/machine-display-rules.json`; the refinements match `view` plus `empty` / `is_error` / `title` / `status`.

| Shown open (`show`) | Folded to one openable line (`fold`) |
| --- | --- |
| the seat's words (assistant text, interim and final); thinking with text | tool use and tool result (one closed line per tool call, runs of calls one line; see Tool calls fold) |
| AskUserQuestion, plan approval and tool approval cards (always) | empty thinking, titled `thinking (no text)` |
| failures: `system` entries with an error (api_error, auth), `result` with `is_error` | `system` `init` (`start: <model>, <n> tools`); `hook_started` / `hook_response`; `api_retry`; `command_lifecycle`; other `system` subtypes |
| usage limit rejected (`rate_limit` with status `rejected`) | `rate_limit` `allowed` / `allowed_warning` |
| turn stopped or aborted (`result` that is not a normal end) | `result` on a normal end (`done: <time>`) |
| | config replies and `control_cancel_request` (the card closes; one line) and other `control` lines |
| | replayed user messages (`words` titled `input`: they duplicate a bubble BellTeam already shows) |
| | unknown kinds (the kind name is the title) |

Messages sent to the seat (Owner, Bots, schedules) are already shown by the existing bubbles; the stream's replay of them is the folded `input` line. Folded entries carry `fold_group` (the group the table gives their `view`; default the view itself): an app **may** merge consecutive folded entries of the same `fold_group` into one line (for example `hooks ×4`); opening that line opens its members. Entries with a different `fold_group`, and every `show` entry, break a group. **Background rows share one group**: the default table gives `hook`, `rate_limit`, `system`, `control`, `result` and `unknown` the one group `background`, so the hook lines of a tool use (`hook_started`, `hook_response`) and the `rate_limit` / `control` lines that arrive between them are one run, one closed line "background ×n" the Owner can open; at the end of a turn the folded `result` (`done: 2.5s`), an unknown kind such as `command_lifecycle` (its raw JSON stays inside the fold) and the `Stop` hook join the same run instead of leaving three lines (Owner 2026-11-21 01:43 JST via Tronie, a471-tune-tail; Owner 2026-11-21 01:14 JST: 「Hook の表示は畳んでくれ」; before, each `rate_limit` line cut the run of `hook` lines into several). The grouping is made here, by the table, so the four apps draw it the same way and no app changes; a `show` entry (a card, words, an error) still breaks the run. Thinking text: Claude Code's `-p` stream carries it empty by default; Aiterm's host sends `set_max_thinking_tokens {thinking_display:"summarized"}` after initialize, so the stream carries the vendor's first-person summary (1-3 sentences), not raw thinking (Elegg, measured 2026-11-20, Opus 5.5 / Sonnet 5.5 / Fable 5.2). The row `text` is cut at 20000 characters (`truncated: true`); the raw line is always available by `seq`.
- Cards: one entry per request; its `request.status` changes in place (the entry keeps its `id`/`seq` and `at`), so apps redraw from the page they re-read. The Bot page `items` use the existing paging (`before`/`after`); machine events are one more source merged by `at`.
- SSE: `/api/events` change event `{topics:["timeline"], botIds:[botId], roomIds:[]}` per stored envelope and per request status change, no body. A card that waits for the Owner (and only that) pushes through `notifications.question`; a request the seat answers itself never pushes.
- Machine events and cards belong to the Bot's direct log (`roomId` null), also when the turn started from a room.

- History page compatibility: the machine entries are one more card source of the Bot page (`history.page` `cards` is 2 or 3 long), added only when the Bot has machine entries, so a body with an older conversation module keeps working until a machine seat exists.
- Answer format verified by Elegg on the stream path (Claude Code 2.1.328): `updatedInput` = the request's input unchanged plus `answers`; single = the label, multi-select = labels joined `, `, Other = the free text; a second answer to the same `request_id` gets `STREAM_REQUEST_NOT_PENDING`.

## Answer route

`POST /api/seat-requests/:request_id/answer`, Owner only (Bot port 403), body at most 64 KiB.

```json
{ "answers": [ { "indexes": [2], "other": null } ] }
```

For an approval card the body is `{ "decision": "allow" | "deny" }`.

| Result | Meaning |
| --- | --- |
| 200 `{ "request": <request above> }` | Aiterm accepted the answer. For Codex the returned card may remain `pending` until a matching stream snapshot settles it |
| 400 `SEAT_REQUEST_ANSWER_INVALID` | does not match the request (count, index not in options, several indexes without `multiSelect`, `other` without `allowOther`, empty) |
| 404 `SEAT_REQUEST_NOT_FOUND` | no such request |
| 409 `SEAT_REQUEST_CLOSED` | already `answered` or `expired` |
| 409 `REQUEST_NOT_PENDING` | Aiterm no longer waits for it (`STREAM_REQUEST_NOT_PENDING`); the request becomes `expired`, the response carries it |
| 503 `SEAT_REQUEST_UNAVAILABLE` | old execution module (`EXECUTION_REQUEST_INVALID`) |
| 503 `STREAM_LAUNCH_FENCE_UNAVAILABLE` | The engine or remote terminal cannot guarantee a launch-bound answer. Nothing was sent |
| 502 `STREAM_SEND_OUTCOME_UNKNOWN` | Follow the same card in the stream. Conversation does not resend |
| other Aiterm errors | request stays `pending`; the Owner may try again |

## State and exit

```mermaid
stateDiagram-v2
  [*] --> auto: can_use_tool line stored, state.pending of the same envelope does not list it
  auto --> pending: a later state lists it (the state file trailed the stream line)
  auto --> [*]
  [*] --> pending: can_use_tool line stored, state.pending lists it (or the envelope has no state)
  pending --> answered: answer line accepted by Aiterm (state.pending / exited cannot close it while the answer is in flight)
  pending --> expired: control_cancel_request / not in state.pending / exited (answer not in flight) / REQUEST_NOT_PENDING
  pending --> pending: answer invalid or transport failure
  answered --> [*]
  expired --> [*]
```

The held request is Claude Code's own; BellTeam adds no timer and no refusal. `pending` always leaves by the Owner, by the seat (cancel, interrupt, turn end, exit) or by the answer attempt itself (`REQUEST_NOT_PENDING`).

## Requests the seat answers itself, and the tool summary (a471-auto-approval-noise)

Owner 2026-11-21 15:47 JST (Pepper's chat, plan mode): 「この類の通知めっちゃくる。自動で許可するなら通知いらねーよな」「あとから見て可読性が最悪」. Ruling (Tronie, all clients the same): (1) a request the seat side answers automatically never pushes and never becomes an Owner card; it stays in the timeline only as a folded background line saying it was allowed automatically, with the tool and its summary. Only a request that really waits for the Owner pushes and draws a card. (2) Every approval card, and that folded line, shows the tool name and a readable summary (the command or file), never the raw JSON.

- **How conversation knows, with no timer.** Aiterm's host answers some `can_use_tool` itself (plan mode: every tool but AskUserQuestion; ExitPlanMode; a fork's question) and never lists such a request in `state.pending`; a request that waits for a person is listed. So an envelope's request line that `state.pending` of the same envelope does not list was answered by the seat. The line record carries `auto: [request_id]` (persisted, so a restart draws the same), the request is `auto`, nothing is pushed, and the entry is drawn as `view: control`, `display: fold`, `fold_group: background`, `title: "<tool> allowed automatically"`, `text` = the plain summary (the label is `<title>: <summary>`). It has no `request` block, so no app draws a card for it; apps change nothing. An `auto` request is closed for answering (`SEAT_REQUEST_CLOSED`).
- **When the state trails the line.** Aiterm writes the stream line first and `pending` a moment later (separate writes), so a real request can be read together with a state that does not list it yet. Aiterm (Elegg, a471e-pending-before-request-line, 0.70.89) will write `pending` before the line, so a line that is read is always covered. Until then conversation does not lose the request: a later state that lists an `auto` request writes the local record `listed`, the request becomes `pending` (card with `request`) and the push goes out then. Nothing waits on a timer.
- No state in the envelope (or no `pending` array): the request waits, as before. A seat that exited (`state: exited`) expires its unanswered requests as before.
- **Tool summary.** `tool.summary` of a `tool_use` and of an approval entry is one plain line: the first present of `command`, `file_path`, `notebook_path`, `pattern` (`<pattern> in <path>` when `path` is given), `path`, `url`, `query`, `skill`, `description`, `prompt`, `plan` of the tool's input, cut to 200 characters; with none of them the compact JSON, as before. It is computed at read time, so history already stored reads the same way. Apps already draw `tool.summary`.

## Thinking can be shown or hidden by a setting, default hidden (a479-thinking-setting)

Owner 2026-11-21 18:0x JST: 「thinkingは表示、非表示を選択できるようにしよう。設定でね。デフォルトは非表示で頼む。責任範囲を間違えるなよ。ベルチームのモジュール側の仕事だぞ。」 Tronie's ruling: the BellTeam module side owns it; not Aiterm, not each client alone. This is the Owner's own choice and replaces, for `thinking` only, the earlier 「いつも全部出す」 (Thinking is always shown whole): that rule still holds for the text of a row that is shown.

- **The value** is the usage module's feature setting `thinkingDisplay` (title 「AIの考えの表示」, no fields, `enabled: true` = thinking is shown). Default `enabled: false` = hidden. It is stored and changed only through the settings contract that already exists (`GET /api/settings`, `PATCH /api/settings/thinkingDisplay` with `{enabled}`; Mika owns the module). Conversation stores no copy.
- **The decision is the conversation module's, at read time.** `MachineStream` takes `showThinking()` (reads `settings.configuration('thinkingDisplay').enabled`; a missing feature or a failed read is hidden). While it is false, entries with `view: "thinking"` are not in the Bot page, the full timeline or the Bot list preview. Stored lines never change; nothing moves: the other entries keep their place and their `seq`. The reply, forward and fold rules see no thinking row. Folded tool groups simply join, since apps merge neighbours of one group.
- **When the setting changes** the settings change reaches the body (`settings.onChange`, id `thinkingDisplay`), `MachineStream.displayChanged()` makes the page follow the new value and sends the usual timeline change event for every machine seat. Rows an open chat already holds stay until it is reopened or reloaded (the apps re-read the newest 10 rows only; see Every words entry is a bubble); nothing is pushed to remove them.
- **Clients** change nothing in the chat: they draw the page they get. The switch is a row of the server's feature list (`fields: []`, so a plain switch: title and `enabled`). A client whose features screen is built from `GET /api/settings` shows it without a release; the client owners (Rapi, Admi, Anis, Neon) check that a feature with `fields: []` is drawn as a switch on their screen.
- Not a guard: nothing is refused or stopped; the setting only chooses what is drawn.

```mermaid
flowchart LR
  Owner["Owner: settings screen switch"] --> Api["PATCH /api/settings/thinkingDisplay {enabled}"]
  Api --> Usage["usage module (Mika): stores feature thinkingDisplay, default enabled false"]
  Usage -->|"settings.onChange"| Body["body: MachineStream.displayChanged()"]
  Lines["stored lines (unchanged)"] --> Apply["MachineStream.apply: rows incl. thinking rows"]
  Usage -->|"settings.configuration('thinkingDisplay').enabled"| Show["showThinking()"]
  Apply --> View["timelineView: thinking rows left out while showThinking() is false"]
  Show --> View
  View --> Page["Bot page / SSE / list preview"]
  Body --> Page
```

## Background rows and the replayed input are not sent (a481-hide-background-input)

Owner 2026-11-21 19:4x JST: 「アプリ上の表示で background と input は表示する必要がなさそうだ。」 and 「いいよ」 to Tronie's proposal. This changes the 2026-11-20 21:0x rule 「畳むのはオッケー。消すのはダメ」 for these kinds only.

- **The table has an `omit` list** (`src/machine-display-rules.json`, same matcher as `refine`: `view`, `title`, `is_error`, `status`): `hook`, `system`, `control`, `result`, `unknown`, `rate_limit` and `words` titled `input`. `omit_except` keeps what the Owner must still see: `system` and `result` with `is_error`, `system` titled `hook warning` (a Codex hook's warning entry), and `rate_limit` with `status: rejected`. A request the seat answered itself is a `control` row (see Requests the seat answers itself), so it is left out too; a request that waits stays an approval or question card (never omitted).
- **An omitted row is in no page, no full timeline, no list preview and no SSE row.** `GET /api/bots/:id/machine-events/:seq` still reads any stored line. The rule is display only and reversible for stored lines: removing an entry from `omit` brings the rows back, except hooks and `thinking_tokens`, which are not stored. `Thinking can be shown or hidden by a setting` is a second, separate filter.
- **Nothing else changes.** Tool runs, fold counts and the answer bubbles are decided from every stored line before a row is left out: a hook line inside a tool run is no longer drawn, the run keeps its `tools` group and `fold_count` (1 per tool use). A replayed `input` is not drawn; the Owner's own message is already a saved message row.
- **Newest-10 rule**: an omitted row is never changed afterwards, so no client has to find it. The one row that changes kind is a self-answered request the host then lists as waiting (`listed`): it first is omitted, then appears as a card at its own place a few rows behind the newest, while the push is sent at once (Aiterm 0.70.89 lists it before its line, so this is the rare old-host case).
- **Clients change nothing.** They draw the page they get; a folded `background ×N` line simply no longer appears.

```mermaid
flowchart LR
  Lines["stored lines (unchanged)"] --> Apply["MachineStream.apply: tool runs, bubbles, requests from every line"]
  Apply --> Row["row entry"]
  Row --> Omit{"omit list matches and omit_except does not?"}
  Omit -->|"yes: hook, system, control, result, unknown, rate_limit, input"| Gone["in no index: not on the page, timeline, preview or SSE"]
  Omit -->|"no: words, tools, errors, rejections, cards"| Page["Bot page / SSE"]
  Lines --> Read["GET /machine-events/:seq reads any stored line"]
```

## The body holds a window, the file is the log (heap-oom-n102-machine-stream-window)

Production 2026-11-24 04:11 JST: the body died of "JavaScript heap out of memory". `initialize()` read every `state/machine-stream/<botId>.jsonl` and kept every line plus the four row indexes (`rows`, `shown`, `quiet`, `shownQuiet`) in memory: 2040 MB of files became 3272 MB of heap, and the files grew 1169 / 596 / 274 MB a day (Molly, [memory budget](../execution/memory-budget.md) "The body's own heap"). Rule: **memory is bounded per Bot by `WINDOW_RECORDS` (2000 records, the newest); older rows are read from the file when a page asks for them.** The window drops nothing stored and no row, `seq`, id, field or order changes: it is the same pages from another place. Not a guard (nothing is refused or stopped): a page that reaches below the window is slower by one read of a few MB, never refused.

**What stays in memory per Bot.** `seq`, the cursor, the four indexes and the fold map for the records of the window; the requests (see below); the stored line of a request that is still `pending` or `auto`. **What leaves memory.** The raw `records` map (the one use was re-drawing a request's row, which only a pending or auto request needs; `line(seq)` reads the file), the rows and folds below the window, an `auto` request below the window, and the `input` of a closed request below the window.

**Window edge (`floor`).** `floor` is the `seq` of the newest record that is not in memory (`0` = the whole log is in memory); the window is the records with `seq > floor`. At load `floor` is the oldest *reset record* found when reading back from the end of the file; during life it moves up when more than `2 × WINDOW_RECORDS` records are in memory (`trim`: the indexes, the folds and the closed requests below `bot.seq - WINDOW_RECORDS` leave; amortised one pass per `WINDOW_RECORDS` records). A reset record is a record with a part that is not folded or a `result` (it ends a tool run, so the run state after it needs nothing earlier); the tool run state of the window start is the state after that record. **Therefore a row has the same `fold_group` / `fold_count` whether it is built at ingest, at load or from an older page** (the fold rules read only earlier entries).

**Load.** `initialize()` reads each file from its end backwards in 1 MB blocks until the window and a reset record are in hand (the file is never read whole); a torn last line is dropped and a trailing run of records without `cursor_after` is cut, as before. The cursor and `seq` are those of the last records.

**Pages.** The Bot page reads the machine rows through `MachineStream.page(botId, {limit, before, after, hint})` (the same arguments as `cardWindow`), which answers `{rows, skipped}` exactly like `cardWindow` did on the full list, with these rules:

| Request | Served from | `skipped` |
| --- | --- | --- |
| newest page, or `before` a row inside the window | the window; when the slice reaches the window's first row and `floor > 0` it is filled with `limit` more rows read from the file before `floor` | records left out (file rows older than the filled part; `0` = none) |
| `before` a machine row with `seq <= floor`, or a `before_at` hint older than the window's first row | the file: records up to the cursor's (the cursor row included, so the child finds it), read backwards until `limit` rows are in hand and a reset record starts the run state | records left out |
| `after` | the window (a cursor older than the window gets the whole window; a client that was away for more than `WINDOW_RECORDS` records re-opens the chat, as when its cursor is unknown) | `0` |
| a cursor that is not a machine row and has no `before_at` | the window (old apps; before this change the whole list) | as above |

`skipped` counts **stored records** older than the rows returned (an upper bound of rows: one record gives zero to several rows). It is `0` exactly when the file start was reached, so `has_more` is exact where it matters; `remaining_before` of a machine seat is an upper bound (it was exact while everything was in memory). Apps use `has_more`; a page that returns almost nothing (all omitted or folded) does not end the Fill rule's loop, as stated there.

**The file index (lazy, first older read of a Bot in a process).** One pass over the file builds checkpoints (`seq`, byte offset, `at` for every 512th record) so that `seq` and a time are found without reading the file from the start, and rebuilds the table of *closed* requests below the window (an answered card keeps its answers when the Owner scrolls back; a card pending in that range is told `expired`: the live seat re-lists a request it still waits for, and the first envelope closes the others). A later read extends the index from where it stopped. The pass parses only the lines that mention `control_` and the `local` records. It costs one read of the file once per process and Bot, and only when an older page, `line(seq)` or `rowSource` of an old row is asked for; the load never waits for it.

**The file may be replaced under the body.** The history index remembers the file's inode and size. A new inode or shorter file causes the next older read to rebuild the index and closed-request table. The current in-memory window stays valid because restore preserves every live record.

### Format-specific history restore

Conversation owns `scripts/restore-machine-stream.mjs <archiveDir> <liveDir> [--apply] [--only bot-a,bot-b]`, the live JSONL writer, and the stored sequences and cursors. Runtime owns invoking maintenance and generic update/restore orchestration.

```mermaid
flowchart LR
  Stream["MachineStream: assign seq and cursor on the Bot chain"]
  Runtime["Runtime maintenance: invoke conversation restore CLI"]
  Archive["Archived JSONL"]
  Lock["Per-file SQLite write lock on stable sibling path"]
  Live["Live JSONL"]
  Backup["Replaced inode kept as .cut-<stamp>"]
  Stream -->|append one batch under lock| Lock --> Live
  Runtime -->|apply: hold same lock across plan and replace| Lock
  Archive -->|checked prefix + live tail| Live
  Live -->|link before atomic rename| Backup
  Live -->|inode change| Index["Rebuild history read index on demand"]
```

| Function | Contract |
| --- | --- |
| `withMachineStreamWriteLock(path, work)` | The stable sibling `<file>.write-lock` uses a SQLite `BEGIN IMMEDIATE` transaction solely for cross-process exclusion. A waiter retries while the lock is held. The database closes after the operation or process exit, releasing the lock. |
| `MachineStream.write` | Append one complete batch under that lock before updating the in-memory cursor and publishing timeline changes. |
| restore CLI plan | Check the archive/overlap and the first added sequence. In report mode, write nothing. |
| restore CLI apply | After a read-only preflight succeeds, take the same lock, plan again and write the archive prefix followed by each live record after the archive boundary. Keep the replaced inode and atomically replace the live path. The existing recovery pass retains a racing write using an already opened inode. Byte offsets for the checked boundary come from the last complete record, so an append after that observation cannot be mistaken for archive overlap. |

The shared lock prevents a cooperative live writer from permanently outrunning restore's inode catch-up. The lock is per Bot, so other Bots continue writing during maintenance. Live history reads continue across the atomic replacement.


**`recentRows(botId, since, limit)`** (synchronous, memory window only, no file read) returns the newest `tool_use` and `words` rows at or after `since` as `{at, text}`, oldest first (thinking and tool results excluded). The `machine.recentRows` effect (`{botId, since, limit<=20}` to `{rows}`) hands it to `ConversationStore.workInput`, which appends the newest 5 lines (these rows plus the delivery's interim words, `- ` + one line, at most 200 characters each) to the delivery status in `progress` (at most 1000 characters). A failed read leaves the status alone.

**`line(botId, seq)` and `rowSource(botId, rowId)`** read the file (through the index) and are asynchronous; `GET /api/bots/:id/machine-events/:seq` and the `machine.rowSource` effect await them. Same results and codes (`MACHINE_EVENT_NOT_FOUND`, a `null` source).

```mermaid
flowchart LR
  Env["ingest envelope"] --> Write["append to <botId>.jsonl (the log)"]
  Write --> Apply["apply: requests + rows of the window"]
  Apply --> Win["window: newest WINDOW_RECORDS records: rows / shown / quiet / shownQuiet, folds, open requests"]
  Win -->|"over 2x window: trim, floor moves up"| Win
  Load["initialize: read the file backwards: window + reset record"] --> Win
  Page["page(botId, limit, before, after, hint)"] --> Win
  Page -->|"cursor or fill below floor"| Older["older(): index -> read backwards -> render rows"]
  Older --> File["state/machine-stream/<botId>.jsonl"]
  Idx["file index: checkpoints + closed requests (lazy, once)"] --> Older
  File --> Idx
  Line["line(seq), rowSource(me-seq-part)"] --> Idx
  Win --> Rows["rows, skipped to messagePage"]
  Older --> Rows
  Rows --> Child["child timelinePage (unchanged)"]
```

```mermaid
stateDiagram-v2
  [*] --> InWindow: record applied (ingest) or loaded (tail)
  InWindow --> InWindow: request status changes: row drawn again in place
  InWindow --> OnFile: trim: seq <= floor (rows, folds, auto requests, inputs of closed requests leave)
  OnFile --> OnFile: page / line / rowSource read it (not kept)
  note right of OnFile: the record is never removed from the file; leaving memory is a move, not an end
```

Heap bound per Bot: about `2 × WINDOW_RECORDS` records of rows plus the closed requests below the window (cards only, never `auto`) plus the checkpoints (one per 512 records); it no longer grows with the file.

## Stored lines are slimmed (feat-machine-stream-slim, i1-n102-implement)

Measured on production 2026-12-29 23:2x JST (read only, sizes by kind, no content printed): `state/machine-stream` 36.8 GB in 437 files before this change, no rotation, growing about 0.9 GB a day since 2026-11-21 (heavier lately). In the 8 largest files (12.0 GB): top-level `tool_use_result` (the supplier's second copy of a tool output) 38.6 %, image blocks 15.1 % (tool output over 32000 characters is only 0.4 %, so long text is never cut), `thinking_tokens` / `hook_started` / `hook_response` 15.7 %. No page, card, quote or cursor reads any of these. Removing them leaves 30-35 % of the bytes. Audit: Eternity CONDITIONAL_PASS on fa728b71d (M1-M5 applied below).

```mermaid
flowchart LR
  Env["ingest envelope (execution)"] --> Slim["slim(line, harness)"]
  Slim -->|"kept line, smaller"| Seq["assign seq, last record carries cursor_after"]
  Slim -->|"background line: no record"| Seq
  Seq -->|"whole batch dropped: one cursor record"| File["state/machine-stream/<botId>.jsonl"]
  Seq --> File
  Old["existing file"] -->|"compact CLI: write lock, same seq, atomic rename"| File
  File --> Readers["initialize / page / line / rowSource (unchanged)"]
```

`slim` acts only on Claude lines (`harness` absent or `claude-machine`; Codex and ACP outputs are 0.2 % and stay byte for byte):

| Line | Stored as |
| --- | --- |
| `user` with `tool_use_result` | the same line without that field |
| image block inside `tool_result.content` | `{"type":"text","text":"[image omitted: N KB]"}` |
| `system` with subtype `thinking_tokens`, `hook_started`, `hook_response` | not stored |
| everything else (tool output text of any length, assistant, user text, control lines, result, not-JSON) | unchanged |

Only a line that `slim` changes is serialised again; the record keeps every other field (`harness`, `auto`) and the leading order `seq`, `type`, `at` that `head()` reads. `slim(slim(x)) = slim(x)`.

Cursor contract: unchanged. `cursor_after` moves to the last stored record; a batch with nothing left writes the existing `cursor` record, so execution never gets a `resync` from slimming.

Reader impact:

| Reader | Effect |
| --- | --- |
| Bot page, room log, quote, forward, work status | same rows; an image result shows the placeholder instead of cut base64 |
| `GET /machine-events/:seq` (the app's whole raw line) | the slimmed line: no `tool_use_result`, no image data; the whole tool output text is still there |
| `omit` table | hooks and `thinking_tokens` can no longer be brought back by editing the table |
| execution | none (it asks `seatStream.cursor` only) |
| `restore-machine-stream.mjs` | refuses a compacted live file against an unslimmed archive (`differs between archive and live`), writing nothing |

Existing files: `scripts/compact-machine-stream.mjs <liveDir> [--apply] [--only bot-a,bot-b]` applies the same `slim`. Report mode writes nothing.

**Order (required).** The body with the new ingest and load rules is live before any file is compacted: an older body stops at a compacted record with `cursor_after: null` when it cuts a torn batch. Load drops a torn trailing batch by `cursor_after === null` for both `line` and `cursor` records.

| Step of `--apply`, per file | Rule |
| --- | --- |
| 1. without the lock | slim the complete lines up to the size S seen at the start into a sibling whose name does not end in `.jsonl` (`initialize()` loads every `*.jsonl` as a Bot); a leftover sibling of an earlier run is removed first |
| 2. under `withMachineStreamWriteLock` | slim the tail after S into it (the file is append-only), fsync, keep mode and owner |
| 3. check, still locked | same record count, same `seq` sequence, same last cursor; otherwise keep the original and exit non-zero |
| 4. | rename over the live file (the history index rebuilds on the new inode) |

A record is never removed, joined or renumbered. A background record becomes a `cursor` record with the same `seq`, `at`, `session`, `launch_id`, `cursor_after` and `harness` when present (`apply` builds the stored cursor from `session` and `launch_id`; without them execution would read the whole launch again). Unreadable lines and repeated `seq` values (a torn batch dropped only in memory) are copied as they are. A rerun changes nothing. One file at a time, so the free space needed is about one slimmed file (under 1 GB). Run it as the user that owns the files (or root): it keeps each file's owner and mode, and fails that file when it cannot. Focused test: `test/machine-stream-slim.test.mjs`. The removed bytes do not come back.

The write lock is held only for the tail, so the Bot's ingest, card answers and expiry keep running while a 1-2 GB file is rewritten. A page read that straddles the rename can come back short or not-found once; the next read rebuilds the index.

Bound: a stored tool output is bounded and nothing unread is kept; the total still grows with chat activity (about 0.3 GB a day at the measured rate). A fixed total size needs a retention period that drops old rows from the Bot screen; that is an Owner decision and is not part of this design.

## Data ownership

| Datum | Owner | Lifetime |
| --- | --- | --- |
| claude's stdout lines | Aiterm stream file, per launch | until the launch's files are removed by Aiterm |
| stored events, cursor, requests | conversation, `state/machine-stream/<botId>.jsonl` (the log); the newest `WINDOW_RECORDS` records and the open requests also in body memory | the file is kept like the chat log; memory is a window of it |
| last read position of the live reader | execution memory | until the seat closes; after a restart execution asks `seatStream.cursor` |

## Tool calls fold (a471-tune-tools) and the order rule

Owner 2026-11-21 06:4x JST: 「ツールは1行に畳んで。連続したツールは2件の様に畳んで。」 and, right after: 「時系列をくずすな。」 (the same rule covers the answer bubble above).

- **Order rule (all folds).** Folding never moves an entry out of its place in time. Every entry keeps its position by `at` and `seq`; a fold line stands at the place of its first member, and its members stay inside it in their own order. A fold only joins entries that are next to each other in the timeline. An app **must not** pull an entry (for example a `tool_result`) up to sit under another one. The earlier rule "a tool_result is drawn directly under its tool_use" is withdrawn.
- **One call is one closed line; calls in a row are one closed line with a count.** The default table folds `tool_use` (it was `show`). From a `tool_use` entry on, every following folded entry (its `tool_result`, hooks, `rate_limit`, `system`, `control`, the end-of-turn `result`, `unknown`) belongs to the same **tool run** until the first entry that is `show` (words, thinking with text, a card, an error), or until the turn's `result` entry (which closes the run and is its last member). The hook lines that sit between two tools therefore do not split them. The body decides this at read time from the stored lines (it needs only the entries before, so a later entry never changes an earlier one).
- **What the entry carries.** Entries of a tool run have `fold_group: "tools"` (the table's `fold_group.tool_use`) and `fold_count`: `1` on a `tool_use` entry, `0` on the other members. Entries outside a tool run keep the table's `fold_group` and have no `fold_count` (it counts `1`).
- **The line an app draws for a run of one `fold_group`** (the app still only merges neighbours of the same group): let `n` be the sum of `fold_count` (`1` when absent) of its members. `n > 1`: the label is `<fold_group> ×<n>`, for example `tools ×2` (`background ×9` as before). `n = 1`: when the run is one entry, the entry's own line; otherwise the `message` of the member with `fold_count: 1` (the tool name). `n = 0` (a tool run cut by a bubble the body does not see): `<fold_group> ×<members>`. Opened, the line lists its members in order, each as a closed line that opens to its text (for `tool_use` the `tool.summary`).
- Tool rows still sit in the Bot list preview only when shown; since `tool_use` is folded the preview follows words and thinking.

```mermaid
flowchart LR
  Lines["stored lines in time order"] --> Apply["MachineStream.apply: tool run opens at a folded tool_use, closes at a show entry or the turn result"]
  Apply --> Row["entry: fold_group tools + fold_count (1 on tool_use, 0 others)"]
  Row --> Page["Bot page / SSE, same order as stored"]
  Page --> App["apps: merge neighbours of one group; label group x sum(fold_count); no entry is moved"]
```

## Every words entry is a bubble (a479-interim-bubble; replaces a471-tune-answer, a471-tune-reminder and a471-final-not-bubble)

Owner 2026-11-21 06:4x JST, on seeing the answer once as plain text and once as a bubble: 「これを出さない。その上で、今吹き出しになっていない最後の発言を吹き出しにする。」 Owner 18:1x JST, told that interim words like 「わかった」 stay plain lines: 「こう言うものをふきだしにして欲しいんだけども。」 So the seat's every speech is a bubble, once, in time order.

- **The duplicate is not drawn.** The turn's answer row that execution saves from the turn result (`user.complete`, labelled `stream: true`) is not on the Bot page or the full timeline (rule above, unchanged). If the old words path is still live (no `displayFromStream`), the chat shows both as before; execution's flag decides.
- **Every `words` entry carries `bubble: true`**: the assistant text of the seat, interim or final, as long as it is not the replayed `input` (`title: "input"`) and its text is not empty. It is set when the row is made, from the entry alone: no turn state, no `result`, no `Stop` hook, no `silent_turn_reminder` marker. The entry never changes afterwards, so no client has to re-read an older row (the earlier rule marked the last words at `result`, 11 rows behind the end behind Stop hooks, and the apps re-read only the newest 10 rows: a471-final-not-bubble). Nothing moves; a restart rebuilds the same rows. The `silent_turn_reminder` line stays a folded `system` entry in `background`, like every other system line.
- **Apps** draw a `words` entry with `bubble: true` as an ordinary incoming message bubble (the same look and Markdown rendering as a saved message; `**` is never shown raw), and any other `words` entry (the replayed input) as before. The app does not decide which words count; it reads `bubble`. Apps already draw exactly this; nothing changes in them.
- The Bot list preview (`recent`) is unchanged: the latest `display: show` entry.
- **The turn report check** (`turn-reports.mjs`) used `bubble` to find the turn's closing words. Every words row is a bubble now, so it takes the last words row of the turn as the final message and the earlier ones as progress notes, as before.
- **Rule for every in-place change** (kept): it must sit within the newest 10 rows of the moment it is made, because the clients re-read only the newest 10 rows on a change event; a later rule that changes an older row has to say how the clients get it. Delivery status is such a change: see [Held unfinished rows](#held-unfinished-rows-are-re-read).

```mermaid
flowchart LR
  Lines["stored lines (assistant text, ...)"] --> Apply["MachineStream.row: words, not input, not empty"]
  Apply --> Row["entry bubble: true, from the moment it is stored"]
  Row --> Page["Bot page / SSE: machine_event.bubble"]
  Page --> Apps["apps: bubble true = message bubble"]
  Row --> Report["turn report check: last words row = final, earlier = progress"]
```

## Held unfinished rows are re-read

A sent row's `delivery` (and each `deliveries[].delivery` of a room post) changes in place, however many rows follow it. Without this rule a client that re-reads only the newest 10 rows keeps 「処理中」 until it reloads. No server change: the existing `/messages` cursors are enough.

**Unfinished** = `delivery`, or any `deliveries[].delivery`, is `queued`, `dispatching`, `running`, `steered` or `unknown` (an unconfirmed send can still be reported `running` or `delivered` later, so a row that stays `unknown` for good costs one bounded page per refresh). Every other value (and a row without one) is finished.

On every refresh of a conversation (change event, reconnect, return to the app), after the existing `?limit=10` and `?after=<last held id>` reads:

1. After merging the existing reads, take each held server row (not a local echo) that is unfinished and that neither read returned.
2. `S` is the held server row right after it in the merged list. Read `<conversation>/messages?limit=10&before=<S.id>&before_at=<S.at>`. The page ends just before `S`, so it holds the unfinished row. A row already returned by such a page in this refresh needs no read of its own.
3. Upsert the returned rows by `id`. Rows of this page that are not held are inserted, in page order, right before `S`; they do not count as new messages. This page changes only rows: not `has_more`, the older-page cursor, the scroll position or the unread mark.
4. If the page does not hold the row, repeat in the same refresh: with the new successor when the page brought a row that was not held, otherwise with the next held row after `S`. Stop when the row is returned or the cursor reaches the rows of the base reads. Each step adds a row or moves the cursor forward, so it ends.

A failed extra page does not discard the merged base reads and shows no conversation error.

| Held row | Event | Next |
| --- | --- | --- |
| unfinished, within the newest 10 or after the last held id | refresh | updated by the existing reads |
| unfinished, older | refresh | read with `before=<successor>`; finished → no further reads for it |
| unfinished, older | the page does not hold it, and brought rows not held | insert them; read again in this refresh with the new successor |
| unfinished, older | the page does not hold it, and brought nothing new | read again in this refresh with the next held row after `S`; stop at the base reads' rows |
| unfinished | the read fails | unchanged; asked again on the next refresh |
| unfinished, older | `S` is no longer listed by the server (history replaced, or a thinking row after thinking display is turned off) | `before_at` cuts the machine rows at that time, so the answer is not simply the newest page: the row can still be in it, and is missed when 10 or more saved (non-machine) rows follow it. Step 4 moves on to the next `S` |

The cost is one bounded page per unfinished row outside the newest 10 (usually none or one; more only while step 4 is closing in).

Known small limit: within one dispatch `failed` can go back to `queued`. A client that reads in that instant keeps `failed` when the row is already outside the newest 10.

Client tests: 9, 10, 12 and 25 rows after the sent row; the unfinished row is the last held one and 25 rows arrive in one refresh; the first extra page brings 10 rows without it. Do **not** move the `after` cursor back to before the unfinished row instead: `after` has no limit, and a long turn would re-read all its rows on every event.

```mermaid
flowchart LR
  Event["change event / reconnect"] --> Base["?limit=10 and ?after=last"]
  Base --> Held{"held unfinished row not returned?"}
  Held -->|yes| Back["?limit=10&before=successor&before_at=successor.at"]
  Held -->|no| Done["merge by id"]
  Back -->|row not in page| Back
  Back --> Done
```

## Thinking is drawn as a bubble (a471-thinking-bubble)

Owner 2026-11-21 11:5x JST: 「Thinkingも吹き出しにして」. Today a thinking row is plain slanted text outside a bubble on Web, Windows and Linux. Same spec on all clients (Web, iPhone/Mac, Windows, Linux, Android); the Mac app is the visual reference. Only what the clients need is fixed here:

- **Which rows.** Every shown row with `view: "thinking"` (it has text; display `show`). A `thinking (no text)` row stays folded as now. No other view changes: plain written lines (`words` without `bubble`), tools and cards keep their drawing.
- **Look.** The row is drawn in the same incoming bubble container the app uses for the seat's answer bubble (`words` with `bubble: true`): same shape, colour, width, alignment, sender and time rules. Inside, the whole `machine_event.text` as in the thinking-full rule, lighter and slanted as now, so a thinking bubble cannot be mistaken for the answer. One bubble per row (no merging of rows). Order and time stay those of the row.
- **Actions: copy only.** A thinking bubble has copy (the whole text, and the selected part when the Owner selects text). It has no reply, quote-reply or forward: those stay on the answer bubbles (`bubble: true`, see the reply section), because a thinking row is the seat's working note, not a message to the Owner. The body already accepts a thinking row id for `reply_to` and `forward`, so widening later changes only the clients' gate.
- **Nothing else.** No new field, no body change, no change to the list preview, fold groups or the turn report check.

```mermaid
flowchart LR
  Row["machine_event, view thinking, display show, text whole"] --> Bubble["incoming bubble container (same as the answer), text lighter and slanted"]
  Bubble --> Copy["actions: copy only"]
  Row2["thinking (no text)"] --> Fold["folded line, unchanged"]
```

## Reply, forward, quote and copy of a bubble (a471-reply-forward-broken)

Owner 2026-11-21 10:3x JST: 「返信機能とか、転送機能とか、引用して返信とか、使えなくなってる。」 Cause found 2026-11-21 (not the read outage): a machine seat's answer is now the stream bubble (`machine_event` with `bubble: true`), and every client gates reply / forward / quote / copy on `kind` being `message`, `interim` or `schedule` (Web draws the bubble with `id: undefined`; iOS `isQuotable`, Windows/Linux `Timeline.IsQuotable` / `IsForwardable`). A `machine_event` row is none of those, so the Bot's answers lost the actions. The body already accepts the row: `reply_to` and `forward.message_id` take its id `me-<seq>-<part>` (source kind `bot`), `quoteSource` / `forwardSource` read its whole `machine_event.text` through `machine.rowSource`, and `reply_quote` locates the selected text in it. Nothing changes in the body or in the wire.

- **Client rule (same on all four).** A `machine_event` row with `bubble: true` is a message bubble, so it gets the same actions as a saved message bubble: reply, quote of a selected part, forward, copy. The id sent is the row's own `id` (`me-<seq>-<part>`; it stays the same when the row is replaced in place by the bubble mark). The text for the selected part, for copy and for the forward comment is the whole `machine_event.text` (the row's `message` is only the first line). A quote of a bubble in a reply scrolls to the row by that id.
- **Plain written lines stay without actions** (words not marked `bubble`, thinking, tool lines, cards): they are the seat's talk between tool uses, not messages. Widening this later changes only the clients' gate.
- A bubble not yet marked (turn still open) has no actions; when the mark arrives the row is replaced in place and gets them.

- **Both stores read the row (a471-reply-bubble-not-found, found 2026-11-21 12:0x JST on Tronie's seat).** The Owner's direct send is saved by the parent's durable receipts, whose conversation store had no `machineRow`, so a reply to or forward of `me-<seq>-<part>` came out as 「元の発言は見つかりませんでした」 (only the conversation child's store read the stream). The parent now hands its receipts store the same `machine.rowSource` read (`MachineStream.rowSource`), so reply, quote-reply and forward of a seat bubble resolve the speaker, time and text on the parent path too.

```mermaid
flowchart LR
  Row["machine_event, bubble: true, id me-seq-part"] --> Gate["client gate: bubble true = quotable and forwardable"]
  Gate --> Post["POST reply_to / forward.message_id = me-seq-part"]
  Post --> Child["conversation child: quoteSource / forwardSource"]
  Child --> Eff["effect machine.rowSource (parent MachineStream.rowSource)"]
  Eff --> Snap["snapshot {sender, at, text} saved on the new row"]
```

## One-line labels never carry raw JSON (a471-raw-lifecycle-row)

Seen 2026-11-21 12:35 JST on production Web (Z147) and in Anis's Windows 0.6.8 shot: a folded row labelled `command_lifecycle: {"type":"command_lifecycle","command_uuid":"...","state":"queued",...}` showed raw JSON to the Owner. Cause: the label (`message`) of a row is its title plus the first 120 characters of its text, and an `unknown` view keeps the whole raw line as its text. Rule: an `unknown` row of a JSON line has the label `<type>` or `<type>: <state>` (the first of the line's `state`, `phase` or `subtype`), a plain word, never JSON; the raw line stays in `machine_event.text` (shown when the Owner opens the folded line) and by `seq`. A line that is not JSON keeps `not-json: <its first characters>`. A `rate_limit` row (Centi's Z149 lab found it still showed JSON; a471-raw-ratelimit-row) has the label `rate limit: <status>` only; its info JSON (reset time and the like) stays in `machine_event.text`. The display table is unchanged (`unknown` is still folded into the `background` group). Body only; no client change, since the clients draw `message` as served.

## Thinking is always shown whole (a471-thinking-full)

Owner 2026-11-21 10:2x JST chose 「ア：いつも全部出す」 (「あと、thinkingの内容も貴重だよね」): every thinking row of a machine seat shows its whole text, always, on all four apps. His iPhone screenshot showed thinking cut after about 150 characters (「Then I'll get back to K」, 「with t」) with no way to open it, while the stream line carries the whole summary (939 characters in `bot-7b140b27.jsonl` seq 907).

**Cause (found 2026-11-21).** The body gives a thinking block `view: "thinking"`, not `view: "words"` with `title: "thinking"` as this document said. Web (`machine-event.js`: `view === 'thinking'` draws `text`), Windows (`MachineCards.cs`: draws `text` for `thinking`) and Linux (a shown row with `text` is drawn as a message) draw the whole `text`. iOS/Mac draws the whole `text` only for `view == "words"` (`MachineEventView.shown`) and `isThinking` is `view == "words" && title == "thinking"`, so a `thinking` row falls to the one-line label: the row's `message` (title plus the first 120 characters of the first line) with `lineLimit(3)`. Nothing is cut in the body: `text` is whole up to the 20 000-character row cut (`truncated: true`); the one-line `message` is only a summary for lists and folded lines.

**Rule (all four, one spec).**

- A shown row with `view: "thinking"` draws its whole `machine_event.text`, wrapped, never `message` and never a line limit, lighter and slanted as now. The Owner can select it. Where a row is quoted, copied or forwarded its whole `text` is used (see the reply section).
- iOS/Mac: `isThinking` is `view == "thinking"` (the old `words`+`title` test may stay as an alias), and `MachineEventView.shown` draws `text` for `words` and `thinking`. Web, Windows and Linux already draw `text`; their task is to check on a long thinking row (about 1 000 characters, several lines) that no line limit, ellipsis or max height cuts it, and to fix it if one does.
- Folded rows keep their one-line `message` with the open action; an empty `thinking (no text)` stays folded. This rule does not change which rows are shown.
- The body changes nothing and the wire stays as is. Thinking summaries are 1–3 sentences, far below the 20 000-character cut.

```mermaid
flowchart LR
  Row["machine_event, view thinking, text whole, message = first 120 chars"] --> App["app draws event.text (not message), no line limit"]
  Row --> Fold["folded line / list preview: message"]
```

## History pages of a long stream (a471-page-request-bound, a471-page-size-scrollback)

Owner 2026-11-21 10:4x–10:5x JST: scrolling back through a machine seat's log must keep up (「一回で読むログを多くしないとダメだよ。1000とか。あと、足りなくなってから読むのもダメだよ。過去ログにスクロールする動きを見て先読みしなきゃダメ。」, then 「1000はやりすぎか？ちとわからんがね。」). A machine seat writes thinking, tool and hook rows, so a page of 20 covers little time. Two parts, one contract, the same on all four apps.

**Measured.** N102 on the real page code with synthetic rows, and Tronie on production (read-only, 2026-11-21 10:46 JST; `state/machine-stream/bot-7b140b27.jsonl`: 2930 lines, 2.88 MB, line mean 983 B, p50 448 B, p95 2787 B, p99 8493 B, max 455 KB; all 13 seats: 24 240 lines, mean 1.10 KB, p50 449 B, p95 2.7 KB, p99 12.5 KB, max 767 KB; the worst 500-line window is 1.99 MB raw). The lines are the raw stream; a row's `text` is cut at 20 000 characters (`truncated: true`), so a row is at most about 20 KB however long its line is.

| Fact | Value |
| --- | --- |
| One row as the apps get it | typically 0.3 KB (tool/words) to 1.3 KB (thinking summary of 939 characters); at most about 20 KB |
| Time to build one page in the body and child | 0.3–5 ms at 800–10 000 stream rows; 42–85 ms at 100 000 stream rows. It does not depend on `limit`; it depends on how many card ids the child is handed (the 100 000-row case hands it 5 MB) |
| Size of one page | 100 rows about 30–130 KB, 500 rows about 150–650 KB typical (production mean 1.1 KB per line, so about 550 KB for 500), worst seen 2 MB raw; text compresses 4–6 times, so the worst page is about 0.4 MB on the wire |

A page carries every row whole (no per-page byte cap and no further cut): the outliers are rare single rows, and the 20 000-character row cut already bounds them.

**Decision.**

- **Server cap of `limit`: 200 → 1000** (`pageItems` and `timelinePage`). The default for a request without `limit` stays 10 (old apps). Nothing else about the page changes: newest first, `before` / `after`, `has_more`, `remaining_before`.
- **Page sizes the apps ask for: `limit=1000` for the first page and for every older page** (Owner 2026-11-21 13:4x JST: 「最新ログが、100ってのもバカみたいに少ない。もう一回で読むのは1000とかにしろよ。」; before it was 100 and 500). 1000 is the server cap. Measured on `bot-7b140b27` after Z145: `limit=1000` = 601 KB, 0.25 s, the same time as 500 (the time does not depend on `limit`); a row is about 0.6 KB. The first page is the same size as the older ones, so a long-running seat's first screen is filled at once (the Fill rule below reads further older pages only while the drawn content does not fill one screen, and then when the Owner scrolls up). The size is one constant each in an app; the Owner may lower or raise it, and it can never exceed the cap without a body change.
- **Older pages are read when the user scrolls up; the newest row is the anchor (Owner and Tronie ruling 2026-11-21: 「過去ログは上にスクロールしたら読むもの」, the newest row is the anchor, the list is laid out from the bottom; Web a471-open-newest-web, #2164).** The open shows the newest page and reads no older page in the background, except when the drawn rows do not fill one screen (a short conversation). Rule (the same in all four): while the Owner scrolls up, keep at least `max(1 screen, 2 seconds of the current upward scroll speed)` of drawn height above the top of the view (judged by what is drawn, as in the Fill rule below, never by the number of rows held; it was 3 screens before this ruling); when less is left and `has_more` is true and no older page is on its way, ask for the next one. One older request at a time; when a page arrives, check the rule again at once (a fast scroll chains pages). It stops when `has_more` is false. A failed page is tried again on the next scroll movement, not in a loop. The list is laid out from the bottom (the newest row is the reference, scroll offset 0 = newest), so an older page added above the view never moves the view: no scroll command and no height compensation is needed, and an app that cannot lay out from the bottom keeps the anchor row in place by its own means. A page is never inserted during a scroll animation of the app's own making.
- **Page request bound (body, no app change needed).** The page read no longer hands the child every card of every extra source. The parent hands only the cards that can fall inside the page: for the newest page the last `limit` cards of each source; for `before=<id>` the last `limit` cards at or before the cursor time; for `after=<id>` the cards at or after the cursor time. The cursor time is the `at` of the cursor row. The parent knows it when the cursor is a card id; for a saved message the app sends it as the new optional query value `before_at` / `after_at` (the `at` of the row it already holds). With no hint (an old app, an unknown id) the parent falls back to handing every card, as today; the read waits for the large-body slot (PR #2079), so it never fails for that. The child gets, next to `cards`, `skipped`: per source the count of older cards the parent left out, and adds it to `remaining_before` and to the has-more test. Indexes in the child's answer refer to the cards the parent sent; the parent maps them back to its own rows, so nothing else changes. The request is now at most `limit` cards per source plus counts, however long the stream grows.

- **A page counts rows, not drawn items (decision N102 after Tronie's production measurement, Z145 live 2026-11-21 11:40 JST).** Measured on `bot-7b140b27` (3 runs each, all fast): `limit` 20 = 9 KB 0.26–0.41 s, 100 = 72 KB 0.23–0.26 s, 500 = 288 KB 0.24–0.28 s, 500 with `before` and `before_at` = 316 KB 0.33–0.42 s, the same without `before_at` 0.29–0.33 s; before Z145 a page took 5.3 s (20) and 9.4 s (200). One fact came with it: the newest 500 rows of a busy machine seat cover only about 7 minutes, because thinking, tool, hook and background rows each count as one row, and the apps then fold tools and background into single lines, so 500 rows draw far fewer items. `limit` stays a count of rows. The body and child cannot count drawn items: the fold groups are merged by each app when it draws, and the child holds only card ids and times. A page is cheap (time does not grow with `limit` at these sizes, size is about 0.6 KB a row), so a long look back is reached by more pages read as the Owner scrolls up, not by a different unit. What the Owner sees is decided by the fill rule below, which counts what is drawn.
- **Fill rule (all four apps).** What is checked is what is drawn, never the number of rows held. At the open the app reads older pages (one at a time, `limit=1000`) only until the drawn content fills one screen, or `has_more` is false; it does not read ahead beyond that. After that, scrolling up decides: the app keeps reading older pages (one at a time, `limit=1000`) while the drawn height above the view is below the margin of the Prefetch rule above (`max(1 screen, 2 seconds of upward scroll speed)`), or until `has_more` is false. A page that arrives and draws almost nothing (all folded) does not end the loop while the margin is short. Pages stay 1000 (first and older) and the refresh check stays 10.

```mermaid
flowchart LR
  App["app: limit 1000 (first and older), before + before_at, prefetch"] --> Parent["parent messagePage: window the cards by cursor time"]
  Parent -->|"cards (at most limit per source) + skipped counts"| Child["child history.page: timelinePage"]
  Child -->|"items {source, index}, has_more, remaining_before"| Parent
  Parent --> App
```

## The turn report check sees the stream (a471-silent-turn-check-misfires)

Tronie 2026-11-21 (seat on machine mode since Z142): after every turn that ended with a final answer, BellTeam sent 「直前のターンでは、オーナーの会話画面に何も残りませんでした」 and the seat had to say it all again, so the Owner read each answer twice. Cause: `TurnReports.check` (`src/turn-reports.mjs`) looks for what the turn left on the Owner's screen only in the saved records (`bellteam.interim-word.v1` of the Bot and direct messages from the Bot to the Owner). A machine seat's words and its closing bubble are stream rows (`machine_event`, `view: "words"`), not saved records, so the check found nothing and asked for a report every time. Fix: the body hands the check the seat's stream rows (`MachineStream.timeline`); a shown `words` row inside the turn window counts as left on the screen: a row with `bubble: true` is the final message, the others are progress notes. Thinking, tools and folded rows do not count. A turn that left no saved record and no such row is still asked for a report. Nothing else changes: not the wire, not the clients, not the content check (Jev), which now also reads the bubble text.

```mermaid
flowchart LR
  Turn["turn end (afterTurn)"] --> Check["TurnReports.check"]
  Store["saved records: interim words, direct messages to the Owner"] --> Check
  Stream["MachineStream.timeline(botId): shown words rows, bubble = final"] --> Check
  Check -->|"nothing shown"| Ask["report request to the Bot"]
```

## Not changed

Direct and room message routes, the existing interim/answer/status rows, reply, `owner_question` and `secret_request` cards, every existing SSE topic and terminal seats stay as they are. A machine seat's turn end, answer text and steer receipts stay on the existing tools; the stream is additive for the chat log.

## Display source for a machine seat: the stream only (a471-chat-from-stream)

Owner 2026-11-20 21:1x JST: 「ツールを使ってチャットに表示するのではなく、機械のデータをログモジュール側が解釈して表示する。全てのデータに種別がついてるはず。」 For a machine seat the chat shows the seat's words, tool use, thinking and everything else from the stream rows above, interpreted by type here. The words that Aiterm's tools used to carry (`pty_observe` words between tool calls, the transcript, Throughline) are not a display source any more, so the same words no longer reach the chat twice. Terminal seats (Codex, Grok, Cursor, and a Claude seat launched the old way) keep today's path unchanged. "Machine seat" is execution's fact: the seat's own launch record says `machine: true`; conversation holds no second copy of it.

### What changes, per part

| Part | Before (machine seat) | After |
| --- | --- | --- |
| execution (Kiro) | relays words from `followInterim` as `delivery.words` (kinds interim, answer), and tells SelfTurns what it showed | does **not** relay `delivery.words` of kind interim or answer for a machine seat's own turns. Still relays: `delivery.status`, `turn.end`, `user.complete`, `delivery.words` of kind `error`, everything for a fork seat. `user.complete` gains one optional field `stream: true` (the turn ran on a machine seat). `shown.read` reports a machine seat's self-started turn answers as already shown |
| conversation, direct | `recordUserReply` saves the final answer as a message row and the page draws it | still saves it (it is the turn's result for the HTTP caller, export, the `reply_id`, push and the Bot list preview), labelled `stream: true` when `user.complete` says so; the **Bot page and the full timeline do not draw a `stream: true` row** (the stream's words row is the one drawn). It stays in the log, in `recent`/list previews, in export and in notifications |
| conversation, notified turns | the final answer of a turn started by a notification became an `interim-word` row of kind `answer` | nothing is written for a machine seat (the stream shows it) |
| conversation, relay to an asking Bot, a fork or a room | the answer text comes from the turn result | unchanged: mechanics, not display. Execution may read the answer from the stream's `result.result` instead of the transcript; that is its choice and does not change this contract |
| conversation, reply and forward of one shown row | `reply_to` / forward names a saved message id | a `machine_event` row `words` (and `tool_use`, `thinking`, any shown row) is quotable and forwardable: `reply_to` and `forward.id` accept its id `me-<seq>-<part>`; the snapshot is `{id, sender, at, text}` taken from that row (text cut as in reply.md). The saved snapshot never re-reads the stream |
| apps | draw the old words rows and the stream rows | draw the stream rows only for a machine seat (nothing to hide: the old rows are not in the page) |

```mermaid
flowchart LR
  Seat["machine seat (claude -p)"] --> Stream["stream lines (Aiterm stream_read)"]
  Stream --> Exec["execution reader"]
  Exec -->|"envelope"| Conv["conversation: machine_event rows (display)"]
  Exec -.->|"turn.end, delivery.status, user.complete {stream:true}, error words"| Mech["conversation mechanics: receipts, reply record, relays"]
  Mech --> Log["direct log: reply row labelled stream:true (not drawn)"]
  Conv --> Page["Bot page / SSE: the only words the chat draws"]
  Log --> List["recent, list preview, push, export"]
```

### Capability and compatibility (agreed with Kiro, PR #2030)

- The capability comes from conversation: the port `seatStream` carries `displayFromStream: true`, set only for an engine whose loader declares `supportsSeatStreamDisplay` (an older engine rejects unknown port keys). Only when it is true does execution (a) stop relaying `delivery.words` of kind interim / answer and the display `onAnswer` for a machine seat's own turns (kind `error` words, `delivery.status`, `turn.end`, `user.complete`, the transcript answer relay to asking Bots / forks / rooms stay), (b) add `stream: true` to `user.complete` params, (c) add `stream: true` to the `execution.shown.read` result of a machine seat's self-started turn. With an old conversation (no flag) nothing changes: the old words path, no new field. So the duplicate disappears exactly when both parts are live, never half-way.
- Conversation accepts the optional `stream: true` in `user.complete` (callbacks) and in the `execution.shown.read` result (effects). `SelfTurns` skips writing the answer when `shown.stream` is true and still consumes the shown words. The saved final-answer row gets `stream: true` and is left out of the Bot page, the full timeline and the list preview index (it stays in the log, export, the HTTP turn result and push). The Bot list preview (`GET /api/bots` `recent`) is served by the body for every app: for a machine seat it is the latest machine row the chat draws open (`display: show`, never a folded row), presented as `{kind: "message", direction: "incoming", message, image: false, at}`; with no such row it stays the latest ordinary row (a471-preview-from-stream).
- The Owner's direct turn (durable receipts -> transport.turn, no conversation delivery) has no user.complete: execution tells the same fact by calling the turn option onStreamReply() before the completion resolves, under the same displays() condition; the receipts then label the saved answer row stream:true.
- Quote and forward: `ConversationStore.quoteSource / forwardSource` resolve a `me-<seq>-<part>` id through the parent effect `machine.rowSource` (`{botId, rowId}` to `{source: {sender, at, text} | null}`).
- A seat with no running reader (fork, TUI fallback, `STREAM_UNSUPPORTED`, exited) keeps today's path: execution relays words as before and does not set `stream`. No timer, no refusal: the rule follows the reader turn by turn.

## Answers to Aiterm's open points

1. Long poll with `wait_ms` is enough; no push.
2. Yes: run with `--replay-user-messages`. Conversation stores them in order (steer and hook input appear with their `uuid`); BellTeam's own saved messages are not shown twice (`shown_elsewhere`).
3. `--include-partial-messages` stays off. Interim words come from the existing path; if the chat later needs token streaming, the `stream_event` view already exists.
4. No `ack_cursor` now: the file lives for the launch. Elegg may add it when a launch's file grows too large to keep; conversation would then ack after the batch is stored.
5. Yes: questions, multiSelect, Other and answers live in the line contents; Aiterm defines no shape.

## Tool details: edit diffs and command exit codes (t3-tool-details)

`machine_event.tool.detail` is optional and additive; the plain/folded row, ids, pagination, reply/forward and authorization are unchanged. It carries supplier facts only, computed at read time (stored lines never change), and is absent when the supplier gives none (apps draw the plain row as before; old apps ignore it).

- `{ kind: "edit", files: [{ path, old_text?, new_text?, diff?, truncated? }] }`: Claude `Edit` / `MultiEdit` / `Write` on the `tool_use` (`old_string`/`new_string`/`content` of the input); Codex `fileChange` on the completed `tool_result` (`changes[].diff`); ACP `diff` content (`oldText`/`newText`). Each text is cut at 20000 characters (`truncated: true`).
- `{ kind: "command", exit_code }`: Codex `commandExecution` completed with an integer `exitCode`. Claude and ACP supply no exit code, so none is shown.

## Room unified log (room-v2)

The rows a Bot's chat draws (`machine_event`, not omitted, not thinking) are also written, once each and replaced by id, into the unified log of every room the Bot is in: `MachineStream.onRows(botId, rows)` -> `RoomRowFanIn` -> `rooms/<id>/timeline.jsonl`; contract in [rooms.md](rooms.md). Stored lines, row ids (`me-<seq>-<part>`), display values and the page of the Bot are unchanged; in the room the id is `<botId>:me-<seq>-<part>`.

## Live tool input preview (chat-live-tool-input)

`machine_event.tool.input` is optional and additive (old apps ignore it; `tool.summary`, ids, order, fold groups and expansion are unchanged). It is the one display-safe line of the input the supplier actually gave the tool, computed at read time by the same rule and the same 200-character cut as `tool.summary` (the first of `command`, `file_path`, `pattern`... of an object, else its compact JSON). It is **absent** when the supplier gave no input (empty `{}`/`[]`, `null`, missing): an app then keeps the count. A title, a kind, a tool name, a result or a raw event is never put there.

| Harness | Source of `tool.input` | Not available |
| --- | --- | --- |
| Claude | `tool_use.input` | none |
| Codex | `commandExecution.command`; `mcpToolCall.arguments`; `fileChange` paths | an MCP call without `arguments` (`tool.summary` still holds the tool name, as before, but it is not an input) |
| ACP (Cursor, Grok, Antigravity) | `tool_call.rawInput` / the completed or failed update's `rawInput` | a `tool_call` without `rawInput` (`tool.summary` is the kind, `name` the title: neither is an input); a later in-progress `tool_call_update` carrying `rawInput` is not projected |

Active group for the collapsed header: the existing tool run (see Tool calls fold); it is the live one while its last member has no later `show` entry and no turn `result`, and the Bot is working. The header previews the `tool.input` of the newest `tool_use` in the run, and a click still expands the same run. A closed run keeps its count and order. No new signal is added.
