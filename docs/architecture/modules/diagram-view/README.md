# 図面 tab data (diagram-view)

Owner: Arc Ranger Pink (bot-4943df61). Plan `bellteam/diagram-view-20270102`.

This module turns one chart's diagram snapshot and task states into the diagrams of the 図面 tab: what is in each diagram, where it is placed, how it is marked, and what changed. Apps draw what they are told. The wire format is [app-contract.md](app-contract.md) and is written only there. Function view and data flows: [module.c4](module.c4).

## Process placement

Own module child, id `diagram-view`, after the [work-graph](../work-graph/README.md) pattern: this module owns the HTTP/SSE handler, protocol, both IPC channel ends, dispatcher, entry and logic. Integration owns the facade (with the feed passthrough and the `diagrams` key), effect handlers and mount; runtime the start binary, process wrapper and locks; distribution the signed asset. No timer anywhere in the module.

## Needed from other modules

### lattice (d2): port `lattice-diagram-feed`

Defined in [lattice "Diagram feed and triggers"](../lattice/README.md#diagram-feed-and-triggers-design-for-diagram-view-diagram-view-20270102d2-flora-trigger-pending-audit-a1): `diagrams.feed`, `diagrams.build`, `onChange`. This module reads the snapshot at the `path` the feed gives and reads no Lattice store. How it uses the port:

- `repository: null` is 404 `DIAGRAM_NOT_FOUND`; an open stream is closed without `gone`. `state` `ready` counts as `pending`. `files: null` and `diagrams: null` mean no data for that task.
- The handler calls `diagrams.build` itself (in the body, so no child call waits 195 s): when the top diagram is opened, for the first stream of a chart, and on `onChange` while a stream is open. Its end is followed by one `refresh`. A call that ran into its time limit is joined again while a stream is open; one that ended `interrupted` or without an answer is asked once more, which waits for the next lattice child.
- The handler owns the build state and passes it in every call. Status: `ready` while there is a usable snapshot; without one, `building` while a build call is pending, `empty` after `none`, `failed` otherwise. `degraded: ['source']` after `failed`, `interrupted`, a failed feed read or a non-empty feed `degraded`.

## Task and part, both ways (Owner 2027-01-02)

Both come from the same feed; wire rules in [app-contract.md](app-contract.md).

- **Task to diagram** (`?task=`): the task's files or recorded diagrams are resolved by rules 1 and 2 of Marks; the result is `focus`, never a mark. The diagram is the one module touched, else the top. A task of a finished plan is not in `tasks[]`: the app does not offer the button there (audit a1 M3), and an unknown task opens the top diagram without focus.
- **Part to tasks**: a part node's `tasks` are the `tasks[]` whose files resolve to it (`state` `ready` as `pending`). A change of that list is a node change.
- **Module to tasks**: `diagram.tasks` of a module diagram are the `tasks[]` that resolve to the module (rule 1 or 2 of Marks) and to none of its parts. A change of that list is sent like `diagram.related`.
- **Card id and who**: a list item's `id` is `<plan>/<taskId>`, the chart card's id. `producer` and `lane` are passed as the feed gives them; this module resolves no member.
- **Button**: the chart card key `"diagram": true` is set by lattice (d2) when the task has non-empty `files.owns` or `diagrams`; lattice maps no paths.

### diagrams (Red): structured views in the snapshot

The snapshot gives function views and flows as Mermaid text, which has lost the element ids and cannot be laid out or marked. The model's `modules` and `connections` are not the drawn views. Needed, added to `diagrams.snapshot.v1` beside `mermaid`:

```
views: { <view or machine id>: { kind: 'index'|'module'|'flow'|'machine', module, title, file,
  nodes: [{ id, parent, title, kind, initial? }], // model element ids (ports are nodes too); for a machine kind is state | parallel | final, initial: true = entered with its parent
  edges: [{ from, to, label, answer }] } }        // from null = from any state (a transition of the machine itself)
```

- A line that stands for several connections has only the kind as its `label` (for example `wire`).
- In a flow `parent` is null (the module is no node there): the module id is the first segment of the node id, its title is in `model.modules`.
- Only the order of flow edges has a meaning. Other edges are sorted before two snapshots are compared, and their wire id does not depend on the order.

A snapshot without `views` reads as `failed`. The schema's canonical text is `diagrams/README.md` once Red builds it (b5-red-views).

## Diagrams and ids

| Diagram | Id | Content |
| --- | --- | --- |
| top | none (`index`) | view `index`: modules and external products |
| module | module id | its function view. A part node lists in `related` the flows it takes part in and the machines whose file is in its source; flows and machines of the module that belong to no part are in `diagram.related` |
| flow | view id | participants left to right by first appearance, one step per line downward, number in front of the label, lifelines as edges |
| machine | machine id | states in columns by distance from the initial states (several when the top is parallel), nested states inside a `group`; `from: null` starts at one `any` node |

## Marks

1. A task's files are its `files.owns` paths and its planned deletions (`reads` marks nothing). A path belongs to the part whose `source` covers it (an entry ending in `/` covers the directory), else to the module whose `source` covers it, else to nothing. Ports carry no mark: the feed gives no functions.
2. A task with no `owns` but recorded `diagrams` marks only the modules of those views.
3. `working` = an `in-progress` task. `planned` = a `pending` task. `changed` = a `done` task of a plan that is not finished (so it ends with the plan). `removed` = the `files.deletes` of unfinished plans cover all of the box's source, or a box that is gone from the new snapshot.
4. Roll-up: a module carries the union of its parts; an edge of a flow is `working` when both ends are; a `related` flow carries the union of its participants; a machine is marked by its file only.
5. No data, no mark. Nothing is guessed from titles or memos.

A gone box and its lines stay with `removed` while a plan that had a task on it when it disappeared is still unfinished; with no such plan it is dropped at once. A disappearance while no child was running is not seen.

## Layout

Pure and deterministic. Function views and state machines stand in one grid of at most eight equal columns, ordered by connection direction (machines: distance from the initial states; cycles broken by id order); a `group` (a module's own box, a compound state) holds an unbroken run of rows. Box size from the text length. Lines run only in the channels between rows and the gutters between columns, so none crosses a box; each level piece has its own place in a channel, so no label lies on a box or another label, also when an app lifts it just above its line. Apps centre a label on the middle of the middle segment: a line has an even number of points and that segment is the level one. Flows are a grid with lifelines. The diagram grows to hold every label. A node that has a module diagram `opens` it, also when drawn as `external`. A node that stays keeps its row and column, a new one takes a free place in its group; channel heights only grow. A diagram is laid out anew when that cannot keep its groups apart, and places saved by an older layout are dropped once.

## Flow of data

| ID | From -> to | Data |
| --- | --- | --- |
| DV1 | app -> http (body) | `GET /api/lattice/charts/:projectId/diagram/events?diagram=`, Owner only; mounted by integration, the chart handler's pattern does not match it |
| DV2 | facade -> child | root `snapshot` (one view) and `refresh` (the open views), both `{projectId, views: [{diagram, task}], build}` -> whole diagrams and status, or `unbound` / `gone`; the answer names the diagram the server picked |
| DV3 | http -> lattice (facade) | `diagrams.build`, `onChange`. child -> lattice: effect `diagrams.feed` |
| DV4 | lattice -> http | `onChange`, listened only while a stream is open; renders of one chart run one at a time and signals that arrive meanwhile become one `refresh` |
| DV5 | http -> app | `snapshot`, then `change`. The handler keeps what each stream was last sent, computes the difference and numbers `version` per stream, so a view opened from a task never changes another device's |

## State

The child keeps the last feed and snapshot of the eight charts it served last; the handler keeps only open streams. One cache file per chart, `$DIAGRAM_VIEW_STATE/<projectId>.json`, holds places and gone boxes so a restart or module exchange moves nothing; without that variable they stay in memory. It is safe to delete and is discarded when unreadable; `stateCompatibility {state:'none'}`. A new child is a new `epoch`.

## Failures

| Failure | Behaviour | How it ends |
| --- | --- | --- |
| `diagrams.feed` fails | keep the last diagram, `degraded: ['source']`; with none, status `failed` | next signal or reconnect |
| snapshot unusable (no `views`, over 16 MiB) | same | next build |
| cache file unreadable or unwritable | lay out fresh, drop gone nodes; log | next write |
| child down or exchanged | 503 `DIAGRAM_VIEW_UNAVAILABLE`; open streams close | the app reconnects |
| `repository: null` | 404 `DIAGRAM_NOT_FOUND`; open streams close without `gone` | chart bound |

Inputs from apps are only looked up: `projectId`, `diagram` and `task` (`<plan>/<taskId>`) are checked against their id patterns in the handler before they leave it, and `diagram` must be a key of the snapshot.

## Tests

`test/diagram-view.test.mjs`: marks and roll-up, layout keeps places, differences and versions, statuses, route authorization. `test/diagram-view-ipc.test.mjs`: protocol validators and a real child.
