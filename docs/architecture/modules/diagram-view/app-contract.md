# 図面 tab: contract between server and apps

Proposed by Princess (apps), to be agreed with Pink (module `diagram-view`), 2027-01-02. Readers: Apple, Windows, Linux and Android owners, and the owner of `diagram-view`. How the server computes the data is in the module's own design. Once agreed this page is the only place for the wire format; other pages link here.

## What the user gets

On a chart bound to a repository, a fourth view 図面 next to ツリー / 担当 / 過去ログ. It opens on one top diagram. Tapping a module opens its inside. Tapping a part lists that part's related flows and state machines by name; tapping a name opens that one diagram. One diagram is on screen at a time. The screen follows the work without polling. A task's 詳細 can open the tab at that task's parts, and a part lists the tasks that touch it (Owner 2027-01-02).

## When the view is offered

The chart snapshot `bellteam.lattice-chart.v1` gets one optional key, `"diagrams": true`, when the chart is bound to a repository and the body has this API. Absent otherwise.

- **Older server**: no key, so the app shows three views and sends no request to find out.
- **Older app**: ignores the key and never calls the API.
- **Release order**: none for `diagrams`, which the body adds itself. The card key `diagram` (below) comes from the lattice child, and the body's validator refuses unknown card keys (`src/lattice-protocol.mjs`), so the body that accepts it is live before, or together with, that child.
- If 図面 was the last view used and the chart now has no key, the app shows ツリー.

## From a task: 「図面で見る」

- Tapping a task opens its 詳細 as before; no diagram opens by itself. 詳細 has the button 「図面で見る」 only when its card has `"diagram": true` (a card key of the chart snapshot, set when the task has declared files or recorded diagrams; release order above). No diagram data is read until the button is pressed. Cards of finished plans (history page) carry no `diagram` key, so the button is not offered there.
- The button opens 図面 with `?task=<card id>` and no `diagram`. The server picks the diagram: the module's, when the task touches one module, else the top one. Its first `snapshot` carries `"path": [{ "id", "title" }]`, the diagrams above it, top first (empty for the top). The app shows them by name above the diagram as the way up; they are not part of going back.
- While the user stays in this visit the app keeps `task=` on every diagram it opens. Nodes the task touches have `"focus": true` (also rolled up to a module and into `related`): an emphasis of its own (thick outline and symbol), beside the fill of the marks. Declared files focus parts; with recorded diagrams only, the module is focused.
- If nothing in the data resolves to a box, the top diagram opens with no focus and the app says that this task's parts are not on the diagrams.
- Going back from the first diagram of the visit returns to the same task's 詳細.
- Not offered: 詳細 and diagram side by side on wide screens.

## One route

`GET /api/lattice/charts/:projectId/diagram/events?diagram=<id>` (SSE). Without `diagram`, the top diagram. Same Owner authorization as the chart; 403 on the internal seat server.

The app holds one such stream, only while 図面 is visible and the app is active. Opening another diagram closes it and opens a new one. There is no separate read route: the first event is always the whole diagram, so nothing is lost between a read and a subscription.

Ids are opaque: the app URL-encodes them and never parses, builds or shows one.

### `event: snapshot`

On connect, and again on the same stream whenever a difference would not be smaller (for example a new layout).

```json
{
  "schema": "bellteam.diagram-view.v1", "epoch": "…", "version": 12, "at": "…",
  "status": "ready", "degraded": [],
  "diagram": {
    "id": "…", "kind": "index", "title": "…", "width": 1600, "height": 900,
    "nodes": [{ "id": "…", "kind": "module", "title": "…", "note": "…", "x": 40, "y": 40, "w": 220, "h": 96,
                "parent": null, "opens": "…", "related": [], "working": true, "marks": ["changed"] }],
    "edges": [{ "id": "…", "from": "…", "to": "…", "label": "…", "points": [[260, 88], [340, 88]], "working": false, "marks": [] }]
  }
}
```

- `status`: `ready`; `building` (the first data is being made; `diagram` is null and a `snapshot` follows by itself); `empty` (the repository has no diagrams; null); `failed` (no data and the last attempt failed; null). When an older good diagram exists it stays `ready`, with `"degraded": ["source"]`.
- `kind` of a diagram: `index`, `module`, `flow`, `machine`. `kind` of a node: `module`, `part`, `port`, `store`, `external`, `state`, `final`, `any`, `group`. An unknown kind is drawn as a plain box. In a machine diagram a node the machine enters together with its parent has `"initial": true`, and `any` is the one start of the transitions that leave from any state: its `title` is empty and the app writes its own words.
- **The server sends the layout.** Coordinates are layout units with the origin at the top left; the app only scales and pans. `points` is the line from `from` to `to`, arrowhead at the end. Four apps with four layout engines would give four different diagrams, and a part could not keep its place. No Mermaid text is sent.
- An edge may carry `"style"`: `answer` (dashed arrow) or `lifeline` (a thin dashed line without arrowhead, in flows; its `from` and `to` are the same participant).
- `diagram.related` (module diagrams, may be empty): flows and state machines of the module that belong to no part, same shape as a node's `related`. `diagram.tasks` (module diagrams, may be empty): the tasks that touch the module but none of its parts, same shape as a part's `tasks`; without it a module blinks and nothing inside says why. The app offers both as one list beside the diagram. A `change` carries them as its top-level keys `related` and `tasks`, each the whole new list, absent when unchanged.
- The server sizes a box for its text; the app wraps and, at the limit, ends with an ellipsis. `note` may be null, `label` may be null. Titles are the repository's own words and are not translated.
- `parent`: the `group` node that encloses this one, or null.
- `tasks`: on a part, the tasks that touch it, `[{ "id": "<card id>", "title", "producer", "lane", "state": "pending"|"in-progress"|"done" }]`, possibly empty. Pressing the part lists them (who from `producer`, else `lane`, by the owner rule of the chart; the app cannot resolve a lane to a member itself; what; state) beside `related`; tapping one opens its 詳細. A card the chart snapshot no longer holds is found in the history pages.
- `opens`: the diagram a tap opens, or null. `related`: for a part, `[{ "id", "title", "kind", "working", "marks" }]`, shown as a list on tap, without a request. A node has one or the other.

### `event: change`

`id: <epoch>:<version>`. Only what changed in the open diagram:

```json
{ "epoch": "…", "version": 13, "at": "…", "degraded": [],
  "nodes": [{ "id": "…", "…": "the whole node" }], "edges": [], "removedEdges": ["…"], "removedNodes": ["…"],
  "width": 1600, "height": 900 }
```

- A listed node or edge replaces the one with the same id, or is new. Apply in the order nodes, edges, removedEdges, removedNodes. No edge refers to an absent node after the batch.
- Apply only if `epoch` matches and `version` is the last + 1. Otherwise reconnect, which re-reads that one diagram.
- `version` counts per stream. Nothing is sent when nothing in the open diagram changed.
- A part that stays keeps `x` and `y` unless the layout has to move it; the app then animates it from the old place by its id.

### `event: gone`

`data: {}`, then the server closes: the open diagram no longer exists. The app goes one level back. The top diagram is never `gone`.

### Connection

`: hb` every 15 s; the app treats 35 s of silence as a drop and reconnects with its existing back-off. No replay. While reconnecting the last diagram stays on screen. These are the rules of the chart stream, so the apps reuse that client.

Errors before the stream: 404 `DIAGRAM_NOT_FOUND` (handled like `gone`; for the top diagram, like `empty`), 404 `LATTICE_CHART_NOT_FOUND`, 503 `DIAGRAM_VIEW_UNAVAILABLE`, 405 for other methods.

## Marks

The server decides them, also the roll-up to the parent level and to `related`. The app derives none.

- `working`: a task in progress touches it. It blinks.
- `marks`, any of: `planned` (a future task will touch it, blue), `changed` (red), `removed` (to be deleted, or gone in the new data, orange).
- With several marks the fill is the first of `removed`, `changed`, `planned`. An unknown mark is ignored.
- `working` combines with any fill. Without a mark the box blinks in the normal accent.
- A `removed` part that is gone from the repository stays in the diagram at its place until the server drops it with `removedNodes`.
- Colour is never the only sign (chart screen spec): every mark also has a small symbol, a legend, and its word in the spoken label.
- **Blinking is drawn from the device clock**, all boxes in the same phase. It causes no traffic and stops when the view is hidden. With reduced motion it is a steady thick outline.

## Way back

The app keeps the path the user took, starting at the top diagram, or at the task's 詳細 when opened by 「図面で見る」, with the zoom and position of each level. Every level can be left by: a back button that names the previous diagram, the edge swipe (iPhone, iPad), the system back gesture (Android), and Esc (Mac, Windows, Linux). Closing the list of a part returns to the diagram behind it. Leaving 図面 and coming back keeps the path while the chart is open; a new start begins at the top. The server needs to know nothing of this.

## Messages

Written by the apps in the user's language from `status` and the connection; the server sends no sentence. Building, empty, failed and unavailable each say what happened and what comes next; failed and unavailable also offer もう一度, which reconnects.

## Asked of the server side

- Opening the top diagram is the event that may start a build (Flora's trigger design). A build that ends, well or badly, always sends a `snapshot`, so `building` cannot stay for ever.
- Everything the app needs to draw one diagram is in one `snapshot`.

## Who serves it

The route is mounted by `diagram-view`, not by the chart handler.

## Left out

Search, a list of all diagrams, editing, and a history of colours. Nobody asked for them.
