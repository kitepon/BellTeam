# Diagram management system (diagrams)

Status: **design, not built** (chart `bellteam/diagram-system-20270101`, d1, d1b, d1c). Owner: Arkranger Red (bot-3109fb01). Lattice side, by Snow White: [`dfd-diagrams-compare.md`](https://github.com/kitepon/Lattice/blob/fe1c84b55e9551bdf8d47b1d04ad1d15f7d94e99/docs/architecture/dfd-diagrams-compare.md); it is canonical for the comparison rules, this page for the model, the snapshot and the commands. Owner decision 2027-01-01: LikeC4 for function and data-flow diagrams, the XState family for state diagrams on the server and in all apps, Lattice for comparing diagram and code; "a mechanism, not effort".

One rule carries the design: **every fact is written once, in the file that is used**. A connection is written in the module's `module.c4`, and the comparison reads that file. A state machine is written in a JSON file, and the running code loads that file. Nothing is drawn a second time.

## Decisions on the points of the brief

| # | Point | Decision |
|---|---|---|
| 1 | Where it lives | In the BellTeam repository, as module `diagrams`: one self-contained directory `diagrams/` with its own `package.json` and lock. No new repository, no publishing. It imports nothing from outside its directory, so it can be split out unchanged when a second product adopts it |
| 2 | How a part is written, how the whole is composed | One `module.c4` beside each module's README. LikeC4 merges all `.c4` files under `docs/architecture` into one model; the whole view is a predicate (`include *`), so there is no list to maintain. `module.json` keeps only file ownership; `feature-map.md` and its generator are deleted |
| 3 | What is compared and where it stops | Lattice compares the exported model with the uses written in the source ([contract](#what-the-comparison-needs-from-lattice)). A pull request is refused for a mismatch it **adds**, in the required check `Feature map and ownership`. Connections the source does not name are anchored to a function at each end |
| 4 | XState version, C#, Swift, sharing | XState **v5** (stable, 5.33.5) on the server. The runner owns the timers, so v5's lost timer does not matter ([tried](#what-was-tried-2027-01-01-main-da9d2b6d)). One JSON definition is shared by server and apps, in a small portable subset, run by one thin runner per language. Order: JavaScript, C#, Swift |
| 5 | `todo diagrams set` | `<path>.c4#<view id>` and `<path>.machine.json#<machine id>`, or `<path>/module.c4#module` for all three kinds of a moved module, which `todo start` records by itself where the touched modules are certain. `file#heading` stays valid until the last module has moved |
| 6 | Data flow | Guaranteed: every hop uses a drawn connection, every store has one writing module, and every anchored function exists. Not guaranteed: order, contents, completeness, failure handling. Those need a reader ([limits](#what-is-guaranteed-and-what-needs-a-reader)) |
| 7 | Daily flow | It hangs on `todo start` and the existing pull-request check. No new step to remember; a change that alters no connection, flow or state asks nothing ([daily work](#daily-work)) |
| 8 | Order | Convert the existing connection lists by script once, then move modules smallest first, one state machine per pull request. Old diagrams are deleted in the pull request that replaces them ([order](#moving-the-modules)) |

## What was tried (2027-01-01, main da9d2b6d)

Every row was run on the seat, not read from a project page, unless it says "read".

| Question | Result |
|---|---|
| LikeC4 1.62.0 at BellTeam's size | All 36 modules, 160 ports and 208 connections converted by script: validate 0.7 s without layout, JSON export 0.7 s, web site 3.6 s. Install size 211 MB, so it must not enter BellTeam's own `package.json` (every clone would carry it) |
| Does it refuse a wrong model? | Yes: an unknown target and an element defined twice in two files both exit 1. **But** `export json` on an invalid model still exits 0 and writes a file, so validate always runs first |
| Does a flow step need a drawn connection? | No. LikeC4 accepts it, but the export shows an empty `relations` list for that step, so our check can refuse it. A reply step (`<-`) is also empty and carries `dir: back`; it is matched against the forward connection |
| LikeC4 traps | `from` is a reserved word in metadata. A port named like a module hides that module inside its parent. A module cannot be connected to its own store, so the connection starts at a part. With no Graphviz binary, layout fails while validate still says valid; `--no-use-dot` works |
| XState 5.33.5, restored **actor**: does a delayed transition fire? | No. Persist in a state with `after: 300`, restore, wait 800 ms: still in the old state. The saved snapshot holds no timer |
| XState 5.33.5, **our runner** (no actor: `transition()` returns the timer to start or cancel, the runner keeps `dueAt`) | **All 7 trace runs pass**: guards, params and event payload; timer, cancel, restart by re-entry; restart with the remaining time; two timers that fell due during downtime, in order; nested, parallel, `always`, `onDone`; order of exit, transition and entry actions |
| Does v5 check a definition? | Unknown target, missing initial state and, on restore, a deleted state are refused. An unknown key is accepted, and a missing guard fails only when its event arrives. So the runner checks keys and names at start, and `diagrams check` before main |
| XState 6.0.0-beta.16 | Not used. A restored actor keeps its timer, but it is a beta, and its JSON loader refused `onDone` on a parallel state ("Unknown key"), which v5 and the .NET version accept |
| XState for .NET 0.1.0-beta.1 (the newest on NuGet; beta.2 is tagged but not there) | **The same 7 trace runs pass** with a runner written for the test. It ships no runtime, so a runner is needed in any case. Restoring needed the package's own form for a timer event (`@event`), so its snapshot format stays inside the runner |
| SwiftXState 1.1.0 | Its JSON import serves the inspector only (read: README "Partial", guards and actions do not run), so the brief's "loads statecharts from JSON" does not hold for running code. A 35-line loader written for the test ran the same JSON file on Swift 6.4.4 for Linux, and the timer fired after a restore. The 7 trace runs were not run in Swift, and nothing ran on an Apple device |
| Mermaid from a definition | `@statelyai/graph` 2.8.0 draws the plain JSON, without implementations: guards, actions, delays, nested and parallel states all appeared |
| Lattice index quality (JavaScript) | Edges with `resolved_by = 'import'` are right per module pair (82 of 82) but not per file: 14 of 1,416 wrong and 59 missing, because an edge skips a file that only re-exports (measured by Snow White). So the comparison reads the relative text of the import: 0 wrong, 33 missing, all `export ... from`, which b2 adds. 37 of the module pairs are not drawn today |
| Connections outside the call graph | 112 of 640 server files import a process, network, worker or MCP library or call `fetch`/`WebSocket` |
| Time of one check | Seat (32 cores), about 25 s: LikeC4 and Lattice installed from an empty cache 4 s, first index 16 s (226 MB), second index brought forward 5 s (27 changed files), LikeC4 under 1 s per commit. On 4 cores (Snow White) the two index steps take 23.5 s and 6 s |
| Can changes that are not committed be compared? | Yes. The working tree is written as a commit through a separate index file: new files are included, the member's own index and files stay as they were, and `lattice sensor touched` (0.141.0) names the edited functions of that commit |
| Today's checks | `Feature map and ownership` takes 18-23 s. `Unit tests and resx parity` takes 150-220 s when code changed and about 20 s when not (8 recent pull requests). GitHub's runner is slower than the seat; b1 measures there |
| Changes on main | 385 in the last 7 days, about 55 a day |

**Do the chosen tools fit?** Yes. The server uses a stable version. Two limits remain, both in the apps: XState for .NET is a beta, and SwiftXState has one author and cannot load a definition by itself. The definitions and the test traces belong to us and use a small subset, so replacing any one library changes one runner and no diagram.

## Function diagram

```mermaid
flowchart LR
  subgraph owner["Written by each module's owner"]
    C4["module.c4: ports, parts, connections, views"]
    MJ["module.json: owner and files"]
    SM["*.machine.json: state machine"]
  end
  subgraph dia["diagrams (Red)"]
    HOUSE["house.c4: allowed kinds"]
    CLI["diagrams check / show / model / snapshot"]
    RUN["runners: JavaScript, C#, Swift"]
  end
  LK["LikeC4 (external)"]
  XS["XState family (external)"]
  LAT["Lattice comparison (Snow White)"]
  CODE["Module code, server and apps"]
  CI["Required check on a pull request (Molly's workflow)"]
  HOUSE -->|"kinds"| LK
  C4 -->|"model text"| LK
  LK -->|"validated model"| CLI
  MJ -->|"file ownership"| CLI
  SM -->|"definition"| CLI
  CLI -->|"diagrams.model.v1"| LAT
  LAT -->|"findings"| CLI
  CLI -->|"exit code and findings"| CI
  CLI -->|"diagrams.snapshot.v1, one per main commit"| HOST["BellTeam module lattice (Flora)"]
  HOST -->|"path of the snapshot"| START["Lattice: todo start"]
  HOST -->|"finding that is new on main"| OWN["Owners at both ends"]
  START -->|"views, neighbours, open findings"| MEM["Member taking a task"]
  SM -->|"loaded at start"| RUN
  XS -->|"transition()"| RUN
  RUN -->|"state, named actions"| CODE
  CODE -->|"events"| RUN
```

### Public contract

Members call one command. Seats get it from `shared/tools/diagrams/` (installed from main); CI installs `diagrams/` from the pull request itself.

| Command | Input | Returns | Fails |
|---|---|---|---|
| `diagrams check [--base <ref>]` | the working tree, uncommitted and new files included; `--base` defaults to the merge base with `origin/main` | every finding the change adds: code, file and line, what differs, what to write. Also, not as a failure: flows to read again, edges not judged. When the base has no `.c4` file (the pull request that brings the system in), nothing counts as added | 1: at least one added finding. 2: a tool could not run |
| `diagrams check --all [--module <id>]` | the working tree | every finding, grouped by module. This is the progress list of the move | always 0 or 2 |
| `diagrams show <view id or machine id>` | the working tree | Mermaid text on stdout, made at that moment and never committed. Without an id: the list of views and machines | 1: no such id |
| `diagrams model [--ref <ref>]` | a commit or the working tree | `diagrams.model.v1` JSON, for Lattice and `who-owns` | 1: the model is invalid |
| `diagrams snapshot --out <file>` | a clean checkout with the remote `origin`; the file already at that path, if there is one | [`diagrams.snapshot.v1`](#the-snapshot): commit, model, Mermaid of every view and machine, every finding, and what is new since the file it replaces. Written whole, then renamed into place | 1 or 2: the previous file stays |

State owner: none. A result depends only on the two commits and the pinned tool versions (a snapshot is an output, owned by the caller). `diagrams check` compares in one checkout of its own: it puts the base there, calls Lattice, moves the same checkout to the head and calls again, so the second call reuses the index. On a seat that checkout stays inside the clone's git directory as a cache; deleting it costs only time, and a run that finds it in use by a living process makes a temporary one.

`diagrams/package.json` pins LikeC4 and `@quolu/lattice`, so `npm ci --prefix diagrams` is the whole setup in CI, base and head are judged by the same rules, and a new Lattice version never makes somebody's pull request red.

The JavaScript runner is `diagrams/runners/js/runner.mjs`. It is the only part that runs inside BellTeam, and it imports only `xstate`.

| Runner port | Input | Returns | Fails |
|---|---|---|---|
| `createRunner(definition, {guards, actions, clock, saved, migrate, onChange, onSaveRejected})` | a parsed `*.machine.json`; functions by name | a runner | a definition outside the subset, or a guard or action with no function: throws at start, never later |
| `runner.send(event)` | `{type, ...}` | nothing. Guards and actions receive the event. Events sent from inside an action wait until the current one is finished | an event the state does not handle changes nothing |
| `runner.value`, `runner.save()` | - | the state; `{id, version, value, timers: [{state, delay, dueAt}]}` | - |

The module stores what `save()` returns in its own store; the runner never writes a file. `onChange` receives it after every step.

## Data flow

```mermaid
flowchart TD
  A["Owner edits code and its diagram in one change"] -->|"working tree"| V["1 LikeC4 validate"]
  V -->|"valid model"| H["2 House rules: flows, stores, names"]
  A -->|"*.machine.json"| M["3 Machine rules: subset, reachable, exits"]
  H -->|"model JSON, head"| L["4 Lattice compare, head"]
  BASE["Merge base commit"] -->|"model JSON and code, base"| LB["4 Lattice compare, base"]
  L -->|"findings"| D["5 Added = head minus base"]
  LB -->|"findings"| D
  H -->|"findings"| D
  M -->|"findings"| D
  D -->|"none: exit 0"| OK["Mergeable"]
  D -->|"some: exit 1, each with file, line and what to write"| A
  OK -->|"merged"| MAIN["New main commit"]
  MAIN --> S["6 Snapshot: views and all findings"]
  S -->|"views, neighbours, open findings"| ST["todo start of any task on the module"]
  S -->|"new_findings, moved modules"| FL["Module lattice (Flora)"]
  FL -->|"one message"| MSG["Owners at both ends"]
```

A mismatch already on main never stops somebody else's change, and nobody keeps an exception list. For that, a finding is identified by **the line that is missing or wrong in the diagram**, not by where the code stands. Lattice returns this identity as `key`, a list without line numbers:

| Finding | Same finding when these are equal |
|---|---|
| `connection_not_drawn` | the using module or part, the used module or part, the used file |
| `connection_not_in_code`, `unclassified` | both ends of the connection |
| `anchor_not_found`, `anchor_wrong_owner` | the port or connection, and the anchor text |
| `boundary_not_drawn` | the file |
| model and machine rules | the rule and the element, view or machine |

**Moved and renamed files.** Before the subtraction, the file names in the keys of the base are translated with git's own rename detection (`git diff -M` between the two commits). So:

| Change | Result | Intended |
|---|---|---|
| a file with an old finding moves inside its module (and part) | nothing is added | yes |
| a file moves to another module | its connections are now that module's: undrawn ones are reported as added | yes, the new owner draws them |
| a file moves that a diagram line names as anchor or entry | `anchor_not_found` is added, and the message gives the line with the new path | yes, the diagram must follow |
| a file is moved and mostly rewritten in one change, so git sees a new file | its old findings are reported as added | accepted; moving and rewriting in two changes avoids it |

The refusal exists because the Owner asked for it (a diagram that differs from the code cannot reach main). It acts on merges only (Lattice itself only reports); nothing here can stop a running server, seat or app. Exit 2 is also red in CI, since a crashed tool would otherwise pass silently; running the job again is the exit. Doubtful edges are printed as "not judged" and never refuse.

## State transitions

The commands keep no state. Two things have states: a module's move, which is derived from its files at each run and never recorded, and a runner.

| State | Event | Next state | Exit |
|---|---|---|---|
| Listed | conversion script merged (once, all modules) | Converted | - |
| Converted | owner's change removes some of the module's findings | Converted | fewer findings in `check --all` |
| Converted | the module has a function view, a data-flow view, and a machine or a `stateless` reason; none of its connections is `unclassified`; its old diagrams are gone | Moved | - |
| Moved | a change adds a finding | Moved | refused before main; the author corrects code or diagram |
| Moved | main gets a mismatch anyway (two merges that disagree, or a better rule or index) | Moved, with an open finding | the owners at both ends are told once, and every `todo start` on the module shows it until it is gone; other changes are not stopped |
| Moved | a diagram is removed or an old one comes back | Converted | the missing item is in `check --all` |

"Moved" says that the diagrams exist, not that they have no finding. Otherwise one mismatch on main would take a module out of the group whose owners are told, and `todo start` would stop recording its diagrams for everybody. The move of all modules is finished when every module is Moved **and** `check --all` is empty.

```mermaid
stateDiagram-v2
  [*] --> Resting: start, no saved state
  [*] --> Armed: start, saved timers (remaining time, overdue fires at once)
  [*] --> Resting: saved state rejected, onSaveRejected gets it
  Resting --> Armed: event enters a state with after
  Armed --> Resting: event leaves that state, timer cancelled
  Armed --> Resting: timer fires
  Armed --> Armed: event or timer enters another state with after
  Resting --> [*]: stop
  Armed --> [*]: stop, timers cleared, save() already given out
```

A saved state is rejected when its id differs, its version differs and the module gives no `migrate(saved)`, or its value names a state that no longer exists. The runner then starts at the initial state and hands the rejected save to the module, which looks at what is really running and sends the matching event. It never refuses to start.

## Daily work

| Step members already take | What happens there | Command or hook | Who builds it | On refusal |
|---|---|---|---|---|
| `todo start` | The answer shows, for each module the task touches: its function view, the flows that pass through the functions the task declared, its machines by name, one line per neighbour (direction, port, owner), and the open findings of the module and its connections. It also records `module.c4#module` as the task's diagrams when every touched module has moved and the modules are certain: from the declaration, or from a lane that owns exactly one module. Otherwise it only shows them, and the member records them with `todo diagrams set` | Lattice reads the latest snapshot and adds the text to the start answer | Snow White (Lattice); Flora (runs `diagrams snapshot` after the chart's code checkout moves to a new main commit, gives Lattice the path in `LATTICE_DIAGRAM_SNAPSHOT`, [delivers what is new](#mismatches-that-reach-main-anyway)); Red (the snapshot) | Never refuses for diagrams. An older snapshot is shown with its commit; without one, the line says so and names `diagrams show` |
| Design | The change is written first in `module.c4` or the machine file. `diagrams check` then lists what is drawn and not yet coded, which is the work list. The audit reads `git diff` of the `.c4` and `.machine.json` files and can print any view with `diagrams show` | `diagrams check`, `diagrams show` | Red | nothing is refused |
| First code write | The existing gate asks for the task's diagrams. A moved module usually has them already from `todo start`, so it stays silent. A module that has not moved works as today | existing Ratchet hook; it must accept `module.c4` as the diagram that was read | Guilty (Ratchet) | as today |
| Coding | A member may compare at any time. Changing a state means editing the machine file, and that file is the diagram | `diagrams check` (seconds after the first index) | Red, Snow White | lists findings; stops nothing |
| Before main | The comparison runs on the pull request merged with main as it is at that moment. It is skipped only when every changed file is text or a picture, the filter the unit tests already use; so a changed `.c4`, `.json` or `.csproj` always runs it | required check `Feature map and ownership` | Red (command), Molly (workflow) | the text below; the author corrects code or diagram and pushes |
| `todo done` | Nothing extra. The pull request and its merge commit are the evidence, because that check was required | - | - | - |

**Which modules a task touches**: those owning the functions it declared (`owns`, `reads`); else those of its recorded diagrams; else the modules owned by its lane. At most three are shown in full, the rest by name; diagrams beyond 32 KiB are named with their `diagrams show` command.

**What a refused member sees**:

```
diagrams check: 1 mismatch added by this change

connection_not_drawn  seat-clones -> members
  src/seat-clones/manager.mjs:41 imports src/members/registry.mjs
  Either add this line to docs/architecture/modules/seat-clones/module.c4, inside model { }:
    seat-clones.manager -[calls]-> members.p_registry
  or stop using that file.

Also, not refused:
  read again: seat_clones_dispatch (this change edits seat-clones manager.mjs#launch)
  2 edges not judged
```

When no port of the other module has its entry in that file, the text says so, lists the ports that exist and names that module's owner.

### Mismatches that reach main anyway

The check sees main as it was when it ran. Two changes that are each clean can disagree if both merge after their checks; about 55 changes reach main a day, so it has to be expected.

| Who | When | What |
|---|---|---|
| the owners of the modules at both ends | once, when the snapshot of a main commit has a finding that touches a moved module and that the snapshot before it had not | the finding, with the line to write, as a message from BellTeam's module lattice (Flora) |
| any member who starts a task on either module | every `todo start`, until it is gone | the open finding |
| anyone | any time | `diagrams check --all` |

**How it is delivered.** `diagrams snapshot` still has the file it replaces, so it writes the difference itself, file renames translated, as `new_findings`. Flora's module sends the messages and then stores that commit as delivered. It delivers a waiting snapshot before it makes the next one, so a restart loses nothing; a stop between sending and storing can repeat a message once. The very first snapshot has nothing to compare with and reports nothing as new. An owner without a `botId` in `module.json` gets no message; today that is only `apple`, and Rapi adds it when that module moves. This is not a Lattice notice: those say that a task became startable, and no Lattice command runs when main moves.

The module's owner corrects it as a bug. Modules that have not moved send no message, since they have many known findings; `todo start` and `--all` show those. A merge queue in GitHub would close the gap completely, but every merge would wait for its own check, so it is not part of this design.

## How an owner writes a module

`module.json` answers "whose file is this". It keeps `owner`, `botId`, `external`, `source`, `parentSource`, because Ratchet, Lattice's add gate and `who-owns` read it with no dependency installed. `title`, `scope`, `provides` and `uses` move to `module.c4`; `stateful` goes when the machine arrives.

```
model {
  seat-clones = module 'Seat clones' {
    description 'Parallel clones of a seat'
    p_dispatch = port 'clone-dispatch' { metadata { entry 'src/seat-clones/manager.mjs#dispatch' } }
    manager = part 'Manager' { metadata { source ['src/seat-clones/manager.mjs'] } }
    state = store 'state.json'
  }
  seat-clones -[calls]-> members.p_registry
  seat-clones -[injected]-> execution.p_clone_seats {
    metadata { caller 'src/seat-clones/manager.mjs#launch' callee 'src/execution/clone-seats.mjs#start' }
  }
  seat-clones.manager -[writes]-> seat-clones.state { metadata { caller 'src/seat-clones/manager.mjs#persist' } }
}
views {
  view seat_clones_function of seat-clones { include *, -> seat-clones -> }
  dynamic view seat_clones_dispatch {
    lattice -> seat-clones.p_dispatch 'independent task keys'
    seat-clones -> execution.p_clone_seats 'worktree path, first message'
  }
}
```

(An example of the form. The names are not checked against the code; the owner writes the real one.)

House kinds, all in `docs/architecture/house.c4`:

| Kind | Meaning | What the owner writes | How it is checked |
|---|---|---|---|
| `module`, `external` | a BellTeam module or app; another product | id = directory name | exists in both files |
| `port` | a public entry | `entry`: `path#symbol`, a whole file `path`, or a directory `path/`; one or more. A file or directory says that everything in it is public, so it is meant for shared libraries (Linux uses 72 files of the shared C# library). An external product's port has none | it exists and belongs to the module |
| `part` | an inner function block, optional | `source`: files inside the module | if a module has parts, each of its code files is in exactly one |
| `store` | saved or shared data | - | only one module has `writes` to it |
| `calls` | imports and calls it | nothing more | both directions against the index |
| `injected` | the function is handed in at start, or loaded by a computed `import()` (5 in BellTeam) | `caller`, `callee` | both functions exist, each in its own module |
| `wire` | process, HTTP, MCP, socket, worker message; the technology is the label | `caller`, and `callee` unless the target is external | as `injected`, and every file using such a library must be named by one |
| `reads`, `writes` | access to a store | `caller` | the function exists |
| `unclassified` | written only by the conversion script | the owner replaces it | always a finding. It draws nothing for the comparison, so replacing it never adds one |

A port id starts with `p_`, because of the name trap above.

### State machines

The file sits beside the code of the module that owns the behaviour. An app that shares it links the same file into its build; it is never copied.

- **Allowed keys**: `id`, `version`, `initial`, `states`, `type` (`parallel`, `final`), `on`, `always`, `after` (milliseconds), `onDone` of a nested state, `entry`, `exit`, `reenter`, `tags`, `description`, guards and actions as `{type, params}`.
- **Not allowed**: `invoke`, `context`, assignments, history, built-in `@xstate.*` actions, code in text. An action starts the work and the result comes back as an event; data stays in the module's store. These are the areas where the libraries differ or lose something (v5 loses the timers and depends on the actor, .NET leaves both to the caller), and leaving them out also keeps the diagram readable.
- **Exits**: a state that is not final has `after` on itself or a parent, or the tag `open-ended` with a `description` saying what ends it. A state nobody can reach, or with no way out, is a finding.

The three runners must give the same result for the same trace files (events and clock in; states, actions and timers out), kept in `diagrams/traces/`. That file set is the contract between languages, and the test when a library version changes. The seven runs in [What was tried](#what-was-tried-2027-01-01-main-da9d2b6d) are its first content.

## What the comparison needs from Lattice

Lattice owns the rules: which use is certain in which language, the finding codes, the libraries that open a connection, and how a reference is checked. They are in [its design](https://github.com/kitepon/Lattice/blob/fe1c84b55e9551bdf8d47b1d04ad1d15f7d94e99/docs/architecture/dfd-diagrams-compare.md#contract) and are not repeated here. Lattice never parses LikeC4 and never needs it installed.

| Port | We give | We get |
|---|---|---|
| `lattice diagrams compare --model <file> --path <checkout> --json`; needs no chart, server or seat | the model of that commit, and its checkout | findings (`code`, `key`, `module`, `connection`, `path`, `symbol`, `line`, `detail`, `write`) and `unjudged` with counts. Exit 0 with or without findings; exit 2 when it could not compare, which `diagrams check` passes on as its own 2 |
| `lattice sensor touched <from> <to>` | the two commits | the functions a change edited, for "read again" |
| `todo diagrams set` | `.c4#<view id>`, `.c4#stateless`, `.machine.json#<machine id>`, `module.c4#module` | the reference is recorded, or refused with the reason |
| `todo start` with `LATTICE_DIAGRAM_SNAPSHOT` | the snapshot file | the text of [Daily work](#daily-work). It never waits for the file and never fails because of it; without the variable Lattice works as today |

Finding codes of Lattice: `connection_not_drawn`, `connection_not_in_code`, `anchor_not_found`, `anchor_wrong_owner`, `boundary_not_drawn`, `machine_not_loaded`. Only a certain fact becomes a finding; everything else is counted as not judged.

### The model

```json
{
  "schema": "diagrams.model.v1",
  "tests": ["test/**", "**/*Tests/**"],
  "modules": [{ "id": "", "external": false, "source": [""], "parts": [{ "id": "", "source": [""] }], "ports": [{ "id": "", "entry": ["path#symbol", "path", "path/"] }] }],
  "connections": [{ "from": "", "to": "", "kind": "calls", "caller": ["path#symbol"], "callee": ["path#symbol"], "file": "", "line": 0 }],
  "machines": [{ "id": "", "module": "", "file": "" }]
}
```

`from` and `to` are full ids (`module`, `module.part`, `module.port`). A module's `source` holds `source` and `parentSource` of its `module.json`; the longest matching entry owns a file, as in `who-owns`. Test files are left out on both sides.

### The snapshot

```json
{
  "schema": "diagrams.snapshot.v1",
  "repository": "owner/repo, from the remote origin",
  "commit": "40 hex",
  "previous_commit": "40 hex, or null for the first snapshot",
  "model": { "schema": "diagrams.model.v1" },
  "modules": [{ "id": "", "botId": "", "file": "path of its module.c4", "moved": false, "functionView": "", "flows": [{ "view": "", "anchors": ["path#symbol"] }], "machines": [""], "neighbours": [{ "module": "", "direction": "in", "port": "", "botId": "" }] }],
  "mermaid": { "<view or machine id>": "text" },
  "findings": [{ "code": "", "key": [""], "modules": ["both ends"], "path": "", "line": 0, "detail": "", "write": "" }],
  "new_findings": [0]
}
```

`new_findings` holds positions in `findings`: those that touch a moved module and were not in the snapshot of `previous_commit`. `moved` is the state Moved of [State transitions](#state-transitions).

## What is guaranteed and what needs a reader

| Statement | Guarantee |
|---|---|
| Every import between server modules, and every project reference or linked file between apps, is drawn, and every drawn `calls` exists | complete, both directions. Computed and absolute imports are counted as not judged |
| Connections between parts inside the C# and Swift apps | **partly found**: the C# rule sees 38 % of the real file pairs, without a wrong one; Swift stays not judged until b2 has measured it on a Mac |
| Every process, network and MCP connection is drawn | each file that opens one must be named by a drawn connection. A second connection from an already named file can be missed |
| `injected` connections | a drawn one has both its functions. **One that is not drawn is not found** |
| A state diagram shows the running machine | complete for the machine: it is the loaded file |
| A module with hand-written state outside a machine | **not found**. The owner and the audit look for it when the module moves |
| Data-flow diagram | every hop is a drawn and checked connection; every store has one writing module |
| Order, contents, missing flows, behaviour on failure | **a reader**: the owner at each change (`check` names the flows to read again), Eternity at a design audit |

## Moving the modules

| Step | What | Who |
|---|---|---|
| 0 | Build `diagrams/`, `house.c4`, the JavaScript runner and the comparison. In one pull request, a script writes every `module.c4` from today's `provides` and `uses` (connections become `unclassified`, no new fact is added), the moved keys leave `module.json`, and `feature-map.md`, `render-feature-map.mjs` and the legacy map are deleted. From here the check runs on every pull request | Red; Snow White; Molly (workflow, packaging, `who-owns`) |
| 1 | Pilots: **work-graph** (8 files, stateless) and **seat-clones** (12 files, one real machine with a saved state, so it proves restart) | their owners, Red assists |
| 2 | **browser**, **gemini-web**: their state tables become machines. The old gate ends for a module when its `stateful` key goes | owners |
| 3 | memory, web, ratchet, diagnostics, terminals, members, workspace, approval-box-extension, usage, lattice, auth-mediation | owners |
| 4 | conversation, execution, integration, distribution, runtime: the largest, with 49 of the 95 server state diagrams | owners |
| Apps | C# runner in the shared Core library, then Linux, Android and Windows; the Swift runner, proven on an Apple device, then Apple. May start after step 1 | Princess assigns |

- **One state machine per pull request.** Its first version reproduces today's behaviour, wrong parts included; a behaviour fix is a separate change.
- **An old diagram is deleted in the pull request that replaces it.** A state diagram with no running machine behind it either becomes one or is deleted. `data-flow.md` loses each section when its last module moves, and the file goes with the last section.
- The old state-table gate (`validate-stateful-tables.mjs`) is deleted when browser and gemini-web have moved.
- Prose, rulings and port tables in a README stay. Only drawings move.

Files that change with step 0, as agreed with their owners. Each builder hands branch and commit to Epinel (i1), who opens the one pull request; Red runs the conversion script again on that branch just before it, since main moves about 55 times a day.

| Who | Files |
|---|---|
| Red (b1) | `diagrams/`, `docs/architecture/house.c4`; the conversion script and what it writes: every `module.c4`, the keys that leave `module.json`, links to `feature-map.md` in the documents; deletion of `feature-map.md`, the legacy map and `render-feature-map.mjs` with its two tests in `test/feature-map.test.mjs`. After the merge: `shared/tools/diagrams` |
| Molly (b5) | `.github/workflows/pr-main.yml`, both `who-owns.mjs` and `test/who-owns-local.test.mjs`, `package.json` and its lock (`xstate`, exact), packaging. `who-owns` reads connections from `diagrams model`; a product without `.c4` keeps the current path. When that command is missing or fails, a question about connections says so and exits non-zero instead of answering "none". File ownership needs no command |
| Guilty (b4) | the Ratchet rule "read the module's diagram first": accepts `module.c4`, or a `todo start` that showed the module |
| Flora (b3) | runs `diagrams snapshot`, gives Lattice the path, delivers `new_findings` |
| Milk | `test/workspace-browser-feature-map.test.mjs` tests only the old map and goes with it (not agreed yet) |
| Trony (i2) | the shared copy of `who-owns.mjs`, right after the merge: the old copy would answer "none" without an error |

LikeC4 (211 MB) enters neither the image nor BellTeam's own `package.json`. The diagram rules in `config/common-agents.md` are task `r1-behemoth-rules`. Each separately packaged module that loads a runner carries it and `xstate`; the existing payload gate reports a missing one.

## Risks

| Risk | What limits it |
|---|---|
| A library changes (XState for .NET is a beta; the server moves to v6 one day) | exact versions in the lock; only pure transition functions are used; the saved form is ours; an upgrade is one pull request that must pass the trace files |
| XState for .NET or SwiftXState is abandoned | the subset is small enough for an own interpreter behind the same runner contract; definitions and diagrams do not change |
| The check costs time | about 25 s on the seat and about 36 s on 4 cores; b1 measures GitHub's runner. The job grows from about 20 s and stays shorter than the unit tests that run beside it whenever code changed. Skipped when only text or pictures changed |
| Owners silence a finding with a false anchor | an anchor must exist and belong to the right module; whether it is the right function needs a reader |

## Not included

A hosted diagram site, pictures committed to the repository, tests generated from machines, a history of findings, and use by other products. Nobody asked for them; `likec4 start` already gives a browser view to anyone who wants one.
