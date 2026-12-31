# 相関図 (work graph)

Owner: Arc Ranger Black (bot-c19019b6). Assigned by Trony on 2026-11-08 at the Owner's request.

This module owns the **data** of the 相関図 page only: which members are working now, and which work requests flow between them. Each app draws it natively, following the shared [behavior and visual spec](behavior-spec.md). Apple (Bell) draws first; Web (Admi) and Windows (Bell) follow.

The connections are in [module.json](module.json). The overall [function map](../diagrams/README.md), [data flow](../../data-flow.md) and [ownership](../../module-ownership.md) trace callers and providers.

## Process placement (Trony ruling 2026-11-08)

work-graph runs as its **own module child**, like the other business modules, so every change to the graph logic ships as a module-only exchange without stopping the body. The body keeps only a thin, stable part: the HTTP/SSE handler, the facade and the effect handlers over the existing public ports. Splitting follows the diagnostics pattern: the module owner (Black) owns the protocol, both IPC channel ends, the dispatcher, the core and the entry. Runtime (Molly) owns the start binary, process wrapper, locks and closed sets. Integration (Molly) owns the facade, effect handlers and mount. Distribution (Centi) signs and installs the asset.

## Function map

```mermaid
flowchart LR
  subgraph Body[body process, stable]
    API["src/work-graph/http-api.mjs (Black)<br/>GET /api/work-graph<br/>GET /api/work-graph/events"]
    Facade["work-graph-facade (Molly)<br/>subscribers, coalesce 100 ms,<br/>one call chain, refresh timer"]
    Effects["effect handlers (Molly)<br/>members.list / turns.read /<br/>queue.read / room.messages / clones.read"]
    PChan["createWorkGraphParentChannel (Black)<br/>validates effects and results"]
    Proc["work-graph-process / start.c / locks (Molly)"]
  end
  subgraph Child[work-graph child, module-only exchange]
    CChan["createWorkGraphChildChannel (Black)"]
    Disp["work-graph-dispatcher (Black)<br/>refresh / snapshot"]
    Core["core: epoch, version, last graph,<br/>responder cache, first-seen times"]
    Project["projection.mjs: projectGraph, diffGraph"]
  end
  ExecObs["execution.observation"]
  Reg["members.registry"]
  Hist["conversation.history"]
  Clones["seat-clones active-count (SC6)"]
  Apps["Apple / Web / Windows"]
  Apps -->|JSON / SSE| API
  API --> Facade
  Facade -->|root refresh / snapshot| PChan
  PChan <-->|IPC| CChan
  CChan --> Disp --> Core --> Project
  CChan -->|effect calls inside a root call| PChan
  PChan --> Effects
  Effects --> ExecObs
  Effects --> Reg
  Effects --> Hist
  ExecObs -->|invalidations| Facade
  Reg -->|invalidations| Facade
  Hist -->|invalidations| Facade
  Effects --> Clones
  Clones -->|invalidations| Facade
  Proc --> Child
```

## Data flow

| ID | From -> to | Data | Notes |
| --- | --- | --- | --- |
| W1 | providers -> facade | execution `watchCurrentTurn` and `watchQueue`; members `watch`; conversation `rooms.watch` (the scheduler command-wait signal, a54, was removed with the schedule wait itself: Owner ruling 2026-11-14, task a72) | Wake-up signals only, forwarded while at least one SSE subscriber exists. Coalesced 100 ms into one root `refresh`. No provider signals the end of a member's own work (a41 `reason.kind` `background`/`subagent`), so while the last `turns.read` saw such a member the facade re-requests a refresh every 5 s (a61) |
| W2 | facade -> child | root `refresh {}` -> `{batch, nextRefreshMs}`; root `snapshot {}` -> snapshot | All child calls run on one chain, so a snapshot never interleaves with a refresh. `nextRefreshMs` arms one timer (leave grace); the a61 own-work re-check shares it (the earlier of the two) |
| W3 | child -> parent effects | `members.list {}` -> `{members:[{id,name,color,avatarVersion,deleting}]}` | From `bots.listForClient()`. Effects are accepted only inside a pending root call. A failed read is unavailable, never an empty roster |
| W4 | child -> parent effects | `turns.read {botIds}` -> `{turns:{[id]:{state,turnId,startedAt?,summary?,summaryStatus?}}}` or `{unsupported:true}`; `queue.read {}` -> `{items:[{status,context,contextId,groupId,from,target,requestSummary,image,steered,startedAt,seat?}]}` | `state` is the member's `currentWork.state` — the same value `GET /api/bots` shows in the member list, the one execution judgement (Owner 2026-11-13 15:5x, a61; it counts the member's own work; a schedule never counts, Owner 2026-11-14, a72). `turnId`/`startedAt` from `currentTurn`; the member's `currentWork.summary`/`summaryStatus` (execution's Japanese work summary; the child puts no length bound on it, Owner ruling 2026-11-09) and `queueItems({})`; `requestSummary` is execution's once-per-request Japanese summary of the request (string or null), the raw `message` body is not passed (Owner ruling 2026-11-08). An item carrying `message` is invalid (every body is >= #692; the pre-#692 legacy acceptance was removed). Live projections, no sequence. `summary`/`summaryStatus` are optional: a parent without them yields the neutral label. Optional `seat:{kind,forkId?}` is execution's label for a running read-only fork inquiry ([fork-inquiry.md](../conversation/fork-inquiry.md), `queueItems()` rows); absent means the main seat. The facade (Molly) forwards it as given |
| W5 | child -> parent effects | `room.messages {roomId}` -> `{items:[{id,routing:{responders,status}}]}` | From `messagePage('rooms', roomId, ?limit=50)`. Silent (non-responder) room deliveries are not work requests |
| W7 | child -> parent effects | `clones.read {}` -> `{counts:{[botId]:integer>=1}}` | [SC6 `activeCounts()`](../seat-clones/README.md#sc6-active-clone-count); a Bot with no active clone has no key. `watchActiveCounts` is one more W1 wake-up signal. A rejected effect (a body without W7) or a failed read gives no counts and adds nothing to `degraded` |
| W6 | facade -> app | snapshot JSON; SSE `snapshot` then `change` batches | Owner-authenticated `/api`; internal callers 403; child unavailable 503 `WORK_GRAPH_UNAVAILABLE` |

The child holds all graph state in memory (epoch, version, last graph, responder cache, first-seen working times). A new child generation starts a new epoch; by contract clients reconnect on an epoch change and draw the new snapshot.

## Projection rules

What an edge means: a Bot-to-Bot delivery that the receiver is processing right now. BellTeam has no durable work or task id and no business completion signal (N102, 2026-11-08), so the graph shows live delivery processing, not task ownership. The edge appears when execution admits the delivery and ends when the job leaves the queue. It does not prove that the requested work finished or that a result reached the requester.

- **Edge**: a queue item with `status: 'running'`, `context` direct or room, `from` and `target` both active members, `from != target`. Room items count only if `target` is in that message's `routing.responders`; while routing is pending or the message cannot be read, the item is not an edge yet. `context: self`, items from the user, and `failed` items are not edges.
- **Fork edge** (read-only fork inquiry, [fork-inquiry.md](../conversation/fork-inquiry.md)): a queue item with `seat.kind: 'fork'` follows the same edge rules (asker `from` -> target, `id`, `label`, `state`) and adds `seat: {kind:'fork', forkId}` to the edge (`forkId` null when execution gave none). Items without `seat`, or with any other kind, are main-seat edges and carry no `seat` key. A fork edge never makes a member `working`: only the main seat's `currentTurn` does, so fork rows are not main-seat load. Its endpoints are `linked` like any edge endpoint.
- Owner rows are never edges or load (fork-inquiry.md "Owner messages"): an item whose `from` is not a known member (`from: 'user'`) is dropped, fork or not. Any future load or congestion count keeps this and counts neither Owner rows nor fork edges as main-seat load.
- Edge identity: `id = groupId + ':' + target` (durable delivery id / room message id plus receiver). `requestId = groupId`.
- Edge `state`: `running`, or `steered` once execution reports `steered: true` (accepted into the receiver's running turn).
- Edge `label` is plain Japanese for the Owner: the queue row's `requestSummary`, execution's once-per-request summary of what is being asked (Owner ruling 2026-11-08), trimmed; null or empty gives `label: null` (no chip; Owner ruling 2026-11-09: no placeholder text such as 依頼を処理中). The raw message body never reaches the child. All edges of one request (room responders) share its summary. The summary arriving emits `edge-update`.
- **Node**: a member whose `currentTurn` is `working` (`state: 'working'`, blinks), or an endpoint of a live edge while not working (`state: 'linked'`, drawn quieter, no blink). Nobody else appears, except a member in its leave grace (below).
- `working` comes only from `currentTurn` reading `working`, the same execution judgement the member list shows (`/api/bots` `currentWork.state`; Owner 2026-11-13). Any other value, `unknown` included, is not working: such a member stays only as an edge endpoint (`linked`) or leaves through the leave grace.
- `activeSince`: execution's `startedAt` when provided; otherwise the time this module first saw the member working. It is kept while the member stays on screen.
- **Active clones** (Owner 2026-12-29): a node carries `activeCloneCount` (W7 value, integer >= 1) only when the member has active clones; the key is absent otherwise. It decorates a node and never makes one: membership, `working`, `activeSince` and edges are unchanged, so a member whose main seat is idle and unlinked is not drawn even while a clone runs. A node in its leave grace takes the current count, not the one it had; the key is removed when the count is 0 or the member is gone or deleting (the value is never 0). A changed count emits `member-update`. Drawing: [behavior-spec.md](behavior-spec.md#active-clones).
- **Leave grace**: a member that stops being working and linked leaves only after 4 s. Back-to-back turns do not flash out and in. During the grace the node reads `linked` (quiet, no blink), never `working`, so the graph never shows working longer than the list. Returning to `working` within the grace emits one `member-update` with a new `activeSince`; staying `linked` emits nothing.

## Public contract

### `GET /api/work-graph`

200 → snapshot:

```json
{
  "schema": "bellteam.work-graph.v1",
  "epoch": "b5c2…",
  "version": 42,
  "at": "2026-11-08T11:02:03.120Z",
  "degraded": [],
  "nodes": [
    { "botId": "bot-c19019b6", "name": "アークレンジャー・ブラック", "color": "violet",
      "avatarVersion": "3f1a…", "state": "working", "activeSince": "2026-11-08T10:58:40.000Z" }
  ],
  "edges": [
    { "id": "85a6…:bot-c4a34a0b", "requestId": "85a6…", "from": "bot-c19019b6", "to": "bot-c4a34a0b",
      "context": "direct", "roomId": null, "label": "相関図の公開窓口を確認している",
      "state": "running", "startedAt": "2026-11-08T10:33:10.000Z" }
  ]
}
```

- A fork edge (Projection rules > Fork edge) has one more key, `"seat": { "kind": "fork", "forkId": "…" }` (`forkId` string or null). Main-seat edges have no `seat` key. The same edge object appears in `edge-start` / `edge-update`. Apps that do not know the key ignore it.

- A node with active clones has one more key, `"activeCloneCount": 1` (see Projection rules > Active clones). Total seats shown = `1 + activeCloneCount`. Apps that do not know the key ignore it.
- `color` is the member's accent name (`violet`, `rose`, `indigo`, `sky`, `mint`, `amber`); apps map it with their theme (Apple: `BellTheme.accent(_:)`).
- Avatar image: the existing `GET /api/bots/:id/avatar`, cached by `avatarVersion` (empty string = no avatar; draw the initial).
- `degraded` lists sources that failed in the last recompute: `turn`, `queue`, `members`, `responders`, or `turn-unsupported` (old execution engine). The graph keeps the last good data for a failed source. Empty means fully live.
- Errors: 401/403 as the common `/api` auth; 405 `METHOD_NOT_ALLOWED` for other methods; 503 `WORK_GRAPH_UNAVAILABLE` while the child is not serving (both routes).

### `GET /api/work-graph/events` (SSE)

- On connect: `event: snapshot`, `data` = the snapshot above.
- Then for each change batch: `event: change`, `id: <epoch>:<version>`, `data`:

```json
{ "epoch": "b5c2…", "version": 43, "at": "…", "degraded": [],
  "changes": [
    { "type": "member-enter", "node": { … } },
    { "type": "edge-start", "edge": { … } },
    { "type": "edge-update", "edge": { … } },
    { "type": "member-update", "node": { … } },
    { "type": "edge-end", "edgeId": "…" },
    { "type": "member-leave", "botId": "…" }
  ] }
```

- Order inside a batch: `member-enter`, `member-update`, `edge-start`, `edge-update`, `edge-end`, `member-leave`. An edge never references a node that is absent after the batch is applied.
- `version` increases by exactly 1 per batch within one `epoch`. A client applies a batch only when `epoch` matches and `version == last + 1`; otherwise it reconnects.
- Comment heartbeat `: hb` every 15 s. A client treats 35 s of silence as a drop.
- No replay: `Last-Event-ID` is ignored. Every connection starts with a fresh `snapshot`; the client diffs it against what it drew and animates the difference.
- A new `epoch` means the module restarted (for example, a parent restart). Versions from the old epoch are void.

## Child protocol

`src/work-graph-protocol.mjs`: `WORK_GRAPH_PROTOCOL_VERSION = 1`, `WORK_GRAPH_STATE_COMPATIBILITY = {state:'none'}`, root methods `refresh` and `snapshot` (params `{}`), the five effect methods above with exact param and result validators, controls `initialize {generation, mode: bootstrap|restore}`, `quiesce`, `resume`, `exit`, and `validateWorkGraphReady({versionId, protocolVersion, stateCompatibility})`. Only fixed error codes cross the wire.

`src/work-graph-ipc.mjs`: `createWorkGraphParentChannel(child, {generation, onEffect})` returns `{ready, request, control, reaped, dispose, snapshot}` for the common controller. `createWorkGraphChildChannel({dispatcher})` runs in the child; the dispatcher reads providers only through `effect(method, params)` bound to the current root call.

`src/work-graph-dispatcher.mjs` wraps the core (`src/work-graph/core.mjs`) and `projection.mjs`. `src/work-graph-entry.mjs` is the child entry; `scripts/probe-work-graph-runtime.mjs` checks initialize/ready/resume/quiesce/exit on the real start binary.

`src/work-graph/http-api.mjs` stays in the body: `createWorkGraphApi({facade, internal, heartbeatMs?})`, calling only `facade.snapshot()` and `facade.subscribe(send)`.

## State ownership

**Ship order**: any. The new child with an old body gets `clones.read` rejected, so it emits no `activeCloneCount` and the old body's validator never sees the key; the old child with a new body never asks. The new body's validator accepts the node key as optional.

No persistent state (`stateCompatibility {state:'none'}`). The child keeps the last graph, epoch, version, responder cache and first-seen working times in memory; the facade keeps subscribers and timers. Both are rebuilt from the provider reads after a restart or exchange. Nothing writes a file or another module's state.

## Failure handling

| Failure | Behavior | Self-exit |
| --- | --- | --- |
| A provider read throws | Keep the last good data for that source, add it to `degraded`, publish if `degraded` changed | The next W1 signal recomputes; success clears the entry |
| `currentTurn` returns `EXECUTION_REQUEST_INVALID` | `turn-unsupported` in `degraded`; nodes come only from live edges (`linked`) | Engine update; the next recompute retries |
| Subscriber socket closes | Drop the subscriber; stop watching providers when none remain | The next subscriber restarts watching |
| Child unavailable (exchange, crash) | `GET` and new SSE connections get 503 `WORK_GRAPH_UNAVAILABLE`; open streams keep the last graph | The common controller restarts or exchanges the child; the next call succeeds and the new epoch makes clients redraw |
| Parent restart or child exchange | New epoch, empty in-memory state | Clients reconnect and draw the new snapshot |

No guard refuses a request. Reads never block on another module beyond the provider call itself.

## Tests (own range)

`test/work-graph.test.mjs`: projection rules, diff order and versioning, leave grace, degraded sources, SSE framing and handler routes. `test/work-graph-clones.test.mjs`: active clone counts (W7). `test/work-graph-ipc.test.mjs`: protocol validators, effect binding to a pending root call, control sequence, and a real child over a fork IPC pipe.
