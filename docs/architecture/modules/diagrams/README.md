# Diagram management system (diagrams)

Owner: Arkranger Red (bot-3109fb01). Chart `bellteam/diagram-system-20270101`. How to write a diagram: [writing.md](writing.md). The diagrams of this module: [module.c4](module.c4). Lattice side, by Snow White: [`dfd-diagrams-compare.md`](https://github.com/kitepon/Lattice/blob/v0.142.6/docs/architecture/dfd-diagrams-compare.md); it is canonical for the comparison rules, this page for the model, the snapshot and the commands. Owner decision 2027-01-01: LikeC4 for function and data-flow diagrams, the XState family for state diagrams on the server and in all apps, Lattice for comparing diagram and code; "a mechanism, not effort".

One rule carries the design: **every fact is written once, in the file that is used**. A connection is written in the module's `module.c4`, and the comparison reads that file. A state machine is written in a JSON file, and the running code loads that file. Nothing is drawn a second time.

## Decisions on the points of the brief

| # | Point | Decision |
|---|---|---|
| 1 | Where it lives | In the BellTeam repository, as module `diagrams`: one self-contained directory `diagrams/` with its own `package.json` and lock. No new repository, no publishing. The runner that products load is `src/diagrams/`, because the image and every component package take `src/` and not `diagrams/`. The two directories import nothing else of BellTeam, so other products use them from here ([design](#use-in-any-repository)) |
| 2 | How a part is written, how the whole is composed | One `module.c4` beside each module's README. LikeC4 merges all `.c4` files under `docs/architecture` into one model; the whole view is a predicate (`include *`), so there is no list to maintain. `module.json` keeps only file ownership; `feature-map.md` and its generator are deleted |
| 3 | What is compared and where it stops | Lattice compares the exported model with the uses written in the source ([contract](#what-the-comparison-needs-from-lattice)). A pull request is refused for a mismatch it **adds**, in the required check `Feature map and ownership`. Connections the source does not name are anchored to a function at each end |
| 4 | XState version, C#, Swift, sharing | XState **v5** (stable, 5.33.5) on the server. The runner owns the timers, so v5's lost timer does not matter ([tried](#what-was-tried-2027-01-01-main-da9d2b6d)). One JSON definition is shared by server and apps, in a small portable subset, run by one thin runner per language. Order: JavaScript, C#, Swift |
| 5 | `todo diagrams set` | `<path>.c4#<view id>` and `<path>.machine.json#<machine id>`, or `<path>/module.c4#module` for all three kinds of a moved module, which `todo start` records by itself where the touched modules are certain. `file#heading` is for a product outside the system |
| 6 | Data flow | Guaranteed: every hop uses a drawn connection, every store has one writing module, and every anchored function exists. Not guaranteed: order, contents, completeness, failure handling. Those need a reader ([limits](#what-is-guaranteed-and-what-needs-a-reader)) |
| 7 | Daily flow | It hangs on `todo start` and the existing pull-request check. No new step to remember; a change that alters no connection, flow or state asks nothing ([daily work](#daily-work)) |

## What was tried (2027-01-01, main da9d2b6d)

Every row was run on the seat, not read from a project page, unless it says "read".

| Question | Result |
|---|---|
| LikeC4 1.62.0 at BellTeam's size | All 36 modules, 160 ports and 208 connections converted by script: validate 0.7 s without layout, JSON export 0.7 s, web site 3.6 s. Install size 211 MB, so it must not enter BellTeam's own `package.json` (every clone would carry it) |
| Does it refuse a wrong model? | Yes: an unknown target and an element defined twice in two files both exit 1. **But** `export json` on an invalid model still exits 0 and writes a file, so validate always runs first |
| Does a flow step need a drawn connection? | No. LikeC4 accepts it, but the export shows an empty `relations` list for that step, so our check can refuse it. A reply step (`<-`) is also empty; it is matched against the forward connection |
| LikeC4 traps | `from` is a reserved word in metadata. A port named like a module hides that module inside its parent. A module cannot be connected to its own store, so the connection starts at a part. With no Graphviz binary, layout fails while validate still says valid; `--no-use-dot` works |
| XState 5.33.5, restored **actor**: does a delayed transition fire? | No. Persist in a state with `after: 300`, restore, wait 800 ms: still in the old state. The saved snapshot holds no timer |
| XState 5.33.5, **our runner** (no actor: `transition()` returns the timer to start or cancel, the runner keeps `dueAt`) | **All 7 trace runs pass**: guards, params and event payload; timer, cancel, restart by re-entry; restart with the remaining time; two timers that fell due during downtime, in order; nested, parallel, `always`, `onDone`; order of exit, transition and entry actions |
| Does v5 check a definition? | Unknown target, missing initial state and, on restore, a deleted state are refused. An unknown key is accepted, and a missing guard fails only when its event arrives. So the runner checks keys and names at start, and `diagrams check` before main |
| XState 6.0.0-beta.16 | Not used. A restored actor keeps its timer, but it is a beta, and its JSON loader refused `onDone` on a parallel state ("Unknown key"), which v5 and the .NET version accept |
| XState for .NET 0.1.0-beta.1 (the newest on NuGet; beta.2 is tagged but not there) | **The same 7 trace runs pass** with a runner written for the test. It ships no runtime, so a runner is needed in any case. Restoring needed the package's own form for a timer event (`@event`), so its snapshot format stays inside the runner |
| SwiftXState 1.1.0 | Its JSON import serves the inspector only (read: README "Partial", guards and actions do not run), so the brief's "loads statecharts from JSON" does not hold for running code. A 35-line loader written for the test ran the same JSON file on Swift 6.4.4 for Linux, and the timer fired after a restore. The 7 trace runs were not run in Swift, and nothing ran on an Apple device |
| Mermaid from a definition | `@statelyai/graph` 2.8.0 can draw the plain JSON. The allowed subset is small enough to draw it ourselves in about 40 lines, so it is not a dependency |
| How LikeC4 marks an answer (`<-`) | `isBackward` of the parsed step. The `dir: back` of a computed step follows the layout and says nothing about it |
| Can somebody who has not seen the system use it? | Tried with an AI that got only [writing.md](writing.md) and the module `work-graph`. It wrote ports, parts, connections and two flows. What it could not do or found unclear is corrected in the page, the messages and the rule for parts below |
| LikeC4 `include -> x ->` and `include *, -> x, x ->` | leave out a neighbour that only x uses: `x ->` adds no element that is not in the view yet. `include *, * -> x, x -> *` shows all (0 of 277 left out; 87 with the short form) |
| Lattice index quality (JavaScript) | Edges with `resolved_by = 'import'` are right per module pair (82 of 82) but not per file: 14 of 1,416 wrong and 59 missing, because an edge skips a file that only re-exports (measured by Snow White). So the comparison reads the relative text of the import: 0 wrong, 33 missing, all `export ... from`, which b2 adds. 37 of the module pairs are not drawn today |
| Connections outside the call graph | 112 of 640 server files import a process, network, worker or MCP library or call `fetch`/`WebSocket` |
| Time of one check | Seat (32 cores), about 25 s: LikeC4 and Lattice installed from an empty cache 4 s, first index 16 s (226 MB), second index brought forward 5 s (27 changed files), LikeC4 under 1 s per commit. On 4 cores (Snow White) the two index steps take 23.5 s and 6 s |
| Can changes that are not committed be compared? | Yes. The working tree is written as a commit through a separate index file: new files are included, the member's own index and files stay as they were, and `lattice sensor touched` (0.141.0) names the edited functions of that commit |
| Today's checks | `Feature map and ownership` takes 18-23 s. `Unit tests and resx parity` takes 150-220 s when code changed and about 20 s when not (8 recent pull requests). GitHub's runner is slower than the seat; b1 measures there |
| Changes on main | 385 in the last 7 days, about 55 a day |

**Do the chosen tools fit?** Yes. The server uses a stable version. Two limits remain, both in the apps: XState for .NET is a beta, and SwiftXState has one author and cannot load a definition by itself. The definitions and the test traces belong to us and use a small subset, so replacing any one library changes one runner and no diagram.

## Function diagram and data flow

`diagrams show diagrams_function`, `diagrams show diagrams_check` and `diagrams show diagrams_snapshot` print them from [module.c4](module.c4). Around them:

| Who | Gives | To |
|---|---|---|
| owner of a module | `module.c4`, `module.json`, `*.machine.json` | `diagrams` commands |
| `diagrams` commands | `diagrams.model.v1` and a checkout | Lattice comparison (Snow White) |
| Lattice comparison | findings | `diagrams` commands |
| `diagrams check` | exit code and findings | required check on a pull request (Molly's workflow) |
| `diagrams snapshot` | `diagrams.snapshot.v1`, one for each main commit | BellTeam module lattice (Flora) |
| module lattice | the path of the snapshot; findings that are new on main | Lattice `todo start`; the owners at both ends |
| `*.machine.json` and XState | definition, next state | runner (`src/diagrams/`) |
| runner | state, named actions | the module that loaded it, which sends the events |

### Public contract

Members call one command. Seats get it from `shared/tools/diagrams/` (installed from main); CI installs `diagrams/` from the pull request itself. `diagrams/install.sh` places and updates the shared copy, and the skill in a folder of its own as `shared/tools/diagrams-skill/SKILL.md` (source: [`diagrams/SKILL.md`](../../../../diagrams/SKILL.md)). An install without that copy gets the skill text from the image ([module runtime](../runtime/README.md)), marked `.bellteam-bundled`; `install.sh` removes the marker, so the image's copy never replaces the newer one. The command is installed for the server's Linux and is too large for the tool mirror (about 360 MB, limit 16 MB), so a remote seat runs `diagrams/` of its own clone. The skill is small: after each install that changes it, mirror `diagrams-skill` to every registered terminal (MCP `mirror_terminal_tool`), so a remote seat opens it at `<workspaceRoot>/shared/tools/diagrams-skill/SKILL.md`, also when it works on another product.

| Command | Input | Returns | Fails |
|---|---|---|---|
| `diagrams check [--base <ref>]` | the working tree, uncommitted and new files included; `--base` defaults to the merge base with `origin/main` | every finding the change adds: code, file and line, what differs, what to write. Also, not as a failure: flows to read again, edges not judged. When the base has no `.c4` file (the pull request that brings the system in), nothing counts as added | 1: at least one added finding. 2: a tool could not run |
| `diagrams check --all [--module <id>]` | the working tree | every finding, grouped by module, with those of no module at the end, and what each module still has to move | 1: the diagrams are invalid. 2: a tool could not run |
| `diagrams show <view id or machine id>` | the working tree | Mermaid text on stdout, made at that moment and never committed. Without an id: the list of views and machines | 1: no such id |
| `diagrams model [--ref <ref>]` | a commit or the working tree | `diagrams.model.v1` JSON, for `who-owns` | 1: the model is invalid, or the commit has no `.c4` file |
| `diagrams snapshot --out <file>` | `HEAD` of a clone with the remote `origin`; the file already at that path, if there is one | [`diagrams.snapshot.v1`](#the-snapshot): commit, model, Mermaid of every view and machine, every finding, and what is new since the file it replaces. Written whole, then renamed into place | 1 or 2: the previous file stays |

State owner: none. A result depends only on the two commits and the pinned tool versions (a snapshot is an output, owned by the caller). `diagrams check` compares in one checkout of its own: it puts the base there, calls Lattice, moves the same checkout to the head and calls again, so the second call reuses the index. On a seat that checkout stays inside the clone's git directory as a cache; deleting it costs only time, and a run that finds it in use by a living process makes a temporary one.

`diagrams/package.json` pins LikeC4 and `@quolu/lattice`, so `npm ci --prefix diagrams` is the whole setup in CI, base and head are judged by the same rules, and a new Lattice version never makes somebody's pull request red. LikeC4 (211 MB) enters neither the image nor BellTeam's own `package.json`.

The JavaScript runner is `src/diagrams/runner.mjs` with `definition.mjs` beside it. They are the only part that runs inside BellTeam, and they import only `xstate`. Each separately packaged module that loads a runner carries it and `xstate`; the payload gate (`test/business-artifact.test.py`) reports a missing one for the modules it names.

| Runner port | Input | Returns | Fails |
|---|---|---|---|
| `createRunner(definition, {guards, actions, clock, saved, migrate, onChange, onSaveRejected})` | a parsed `*.machine.json`; functions by name | a runner | a definition outside the subset, or a guard or action with no function: throws at start, never later |
| `runner.send(event)` | `{type, ...}` | nothing. Guards and actions receive the event; for a timer it is `{type: "after", state, delay}`, at the start `{type: "start"}`. Events sent from inside an action wait until the current one is finished | an event the state does not handle changes nothing. An action that throws stops no other effect: the state is reached, its timers run and it is saved, then `send` throws that error |
| `runner.stop()` | - | nothing; clears the timers, later events are ignored | - |
| `runner.value`, `runner.save()` | - | the state; `{id, version, value, timers: [{state, delay, dueAt}]}` | - |

The module stores what `save()` returns in its own store; the runner never writes a file. `onChange` receives it after every step.

**Shell and Python have no runner.** Such code loads the same file with the JSON reader it has and looks one thing up: `states[state].on[event].target`. The answer is the next state or nothing, and with nothing the program decides, as its code does today: ignore the event, or refuse it. A state that is not in the file is an error. The program decides which event happened, does the work, keeps the time and stores the name of the state.

It reads nothing else, so its machine is **flat**:

| Where | Allowed |
|---|---|
| the machine | `id`, `version`, `initial`, `states`, `tags`, `description` |
| a state | `on`, `"type": "final"`, `tags`, `description` |
| an event | its full name, without `*`; one transition, not a list |
| a transition | `target`, which must be there and is the plain name of a state; `description` |

`diagrams check` refuses anything more as `machine_not_flat`, because the program would pass over it without a word and the diagram would be wrong. It looks at the `.sh` and `.py` files of the machine's own module, tests left out. One that names the machine by its full path in the repository only lists it, for example for packing; any other naming (`$here/job.machine.json`) loads it. Then the machine must be flat, also when JavaScript, C# or Swift runs it too: their runners can run a flat one.

## Data flow

`diagrams check` reads the merge base and the working tree as two commits, applies its own rules to both, and asks Lattice to compare each with its code. What the head has and the base has not is what the change adds. None: exit 0. Some: exit 1, each with file, line and what to write.

A mismatch already on main never stops somebody else's change, and nobody keeps an exception list. For that, a finding is identified by **the line that is missing or wrong in the diagram**, not by where the code stands. Lattice returns this identity as `key`, a list without line numbers:

| Finding | Same finding when these are equal |
|---|---|
| `connection_not_drawn` | the using module, the used module, the used file. Inside one module: the two parts and the file. Parts do not count between modules, so dividing a module into parts adds nothing |
| `connection_not_in_code`, `unclassified` | both ends of the connection |
| `anchor_not_found`, `anchor_wrong_owner` | the port or connection, and the anchor text |
| `boundary_not_drawn` | the file |
| our own rules, on model, flows and machines | the rule and the element, connection, view or state it is about |
| `state_table`, `drawing_in_page` | the page, and the number of the table or drawing among those of its kind there |
| `model_invalid` (LikeC4 refuses the text, or a `module.json` is not JSON) | the file and the message |

With an invalid model nothing can be compared. When main itself is invalid (two merges that define the same thing), a change is judged only by the errors it adds, so the repair and everybody else's work can still merge.

**Moved and renamed files.** Before the subtraction, the file names in the keys of the base are translated with git's own rename detection (`git diff -M` between the two commits). So:

| Change | Result | Intended |
|---|---|---|
| a file with an old finding moves inside its module (and part) | nothing is added | yes |
| a file moves to another module | its connections are now that module's: undrawn ones are reported as added | yes, the new owner draws them |
| a file moves that a diagram line names as anchor or entry | `anchor_not_found` is added, and the message gives the line with the new path | yes, the diagram must follow |
| a file is moved and mostly rewritten in one change, so git sees a new file | its old findings are reported as added | accepted; moving and rewriting in two changes avoids it |

The refusal exists because the Owner asked for it (a diagram that differs from the code cannot reach main). It acts on merges only (Lattice itself only reports); nothing here can stop a running server, seat or app. Exit 2 is also red in CI, since a crashed tool would otherwise pass silently; running the job again is the exit. Doubtful edges are printed as "not judged" and never refuse.

## State transitions

The commands keep no state. Whether a module has moved is worked out from its files at each run and never recorded. The states a runner goes through are those of its definition.

**A module has moved** when it has a function view, a data-flow view, and a machine or a `stateless` reason; and none of its connections is `unclassified`. Until then `check --all` names what is missing, with the pages that still draw by hand; when one of these is undone later, the module counts as not moved again.

**A finding on a moved module** that a change adds is refused before main, and the author corrects the code or the diagram. When main gets one anyway (two merges that disagree, or a better rule or index), the owners at both ends are told once, and every `todo start` on the module shows it until it is gone; other changes are not stopped.

**A diagram in a page** is such a finding, because nothing notices when it is no longer true: a Mermaid block is `drawing_in_page`, a table of states and events `state_table`. Of a table only the header is read: one cell names an event, and the same or another cell a state or what comes next. Both count on the pages of a moved module and on pages that no module owns, not on those of a module that has not moved, nor in copies of outside documents below `rag/` and the README files at the root. A drawing does not make a module not moved: that is no finding, so nothing would refuse it. A pull request that changes only text skips the check, so either can reach main that way; the owner is then told like for any other finding. States or flows drawn with plain text and arrows are **not found**.

A product whose code is elsewhere (its `module.json` lists no code file, tests aside) has only ports here, needs no `entry` on them and no `caller` on its connections, and counts as moved when none of its connections is `unclassified`.

"Moved" says that the diagrams exist, not that they have no finding. Otherwise one mismatch on main would take a module out of the group whose owners are told, and `todo start` would stop recording its diagrams for everybody.

| When | What the runner does |
|---|---|
| it starts without a saved state | enters the initial state and starts its `after` timers |
| it starts with saved timers | goes on with the remaining time; an overdue timer fires at once |
| it starts with a saved state that is rejected | as without one; `onSaveRejected` gets the save and the reason |
| a state with `after` is entered or left | starts or cancels its timers |
| a timer fires | goes to the state it leads to |
| `stop()` is called | ends; the module holds the last save |

A saved state is rejected when its id differs, its version differs and the module gives no `migrate(saved)`, its value names a state that no longer exists, or it holds a timer its state does not have. After `migrate`, a timer that is new in this version is armed with its full time. The runner then starts at the initial state and hands the rejected save to the module, which looks at what is really running and sends the matching event. It never refuses to start.

## Daily work

| Step members already take | What happens there | Command or hook | Who builds it | On refusal |
|---|---|---|---|---|
| `todo start` | The answer shows, for each module the task touches: its function view, the flows that pass through the functions the task declared, its machines by name, one line per neighbour (direction, port, owner), and the open findings of the module and its connections. It also records `module.c4#module` as the task's diagrams when every touched module has moved and the modules are certain: from the declaration, or from a lane that owns exactly one module. Otherwise it only shows them, and the member records them with `todo diagrams set` | Lattice reads the latest snapshot and adds the text to the start answer | Snow White (Lattice); Flora (runs `diagrams snapshot` after the chart's code checkout moves to a new main commit, gives Lattice the path in `LATTICE_DIAGRAM_SNAPSHOT`, [delivers what is new](#mismatches-that-reach-main-anyway)); Red (the snapshot) | Never refuses for diagrams. An older snapshot is shown with its commit; without one, the line says so and names `diagrams show` |
| Design | The change is written first in `module.c4` or the machine file. `diagrams check` then lists what is drawn and not yet coded, which is the work list. The audit reads `git diff` of the `.c4` and `.machine.json` files and can print any view with `diagrams show` | `diagrams check`, `diagrams show` | Red | nothing is refused |
| First code write | The existing gate asks for the task's diagrams. A moved module usually has them already from `todo start`, so it stays silent. A module that has not moved works as today | existing Ratchet hook; it must accept `module.c4` as the diagram that was read | Guilty (Ratchet) | as today |
| Coding | A member may compare at any time. Changing a state means editing the machine file, and that file is the diagram | `diagrams check` (seconds after the first index) | Red, Snow White | lists findings; stops nothing |
| Before main | The comparison runs on the pull request merged with main as it is at that moment. It is skipped only when every changed file is a picture, a `.txt` or `LICENSE`; so a changed page (`.md`), `.c4`, `.json` or `.csproj` always runs it | required check `Feature map and ownership` | Red (command), Molly (workflow) | the text below; the author corrects code or diagram and pushes |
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

**How it is delivered.** `diagrams snapshot` still has the file it replaces, so it writes the difference itself, file renames translated, as `new_findings`. Flora's module sends the messages and then stores that commit as delivered. It delivers a waiting snapshot before it makes the next one, so a restart loses nothing; a stop between sending and storing can repeat a message once. The very first snapshot has nothing to compare with and reports nothing as new. An owner without a `botId` in `module.json` gets no message. This is not a Lattice notice: those say that a task became startable, and no Lattice command runs when main moves.

The module's owner corrects it as a bug. Modules that have not moved send no message, since they have many known findings; `todo start` and `--all` show those. A merge queue in GitHub would close the gap completely, but every merge would wait for its own check, so it is not part of this design.

## Writing rules

The skill [`diagrams`](../../../../diagrams/SKILL.md) says when to read, change and check a diagram, for every member; the common rule only names it. [writing.md](writing.md) is the canonical text for owners: files, kinds, flows, state machines, the move, messages. `docs/architecture/house.c4` defines the kinds. The reasons behind the rules:

- `module.json` keeps `owner`, `botId`, `external`, `source`, `parentSource`, because Ratchet, Lattice's add gate and `who-owns` read it with no dependency installed. `stateful` goes when the machine arrives.
- A state machine may not use `invoke`, `context`, assignments, history or built-in actions: there the libraries differ or lose something (v5 loses the timers and depends on the actor, .NET leaves both to the caller). Leaving them out also keeps the diagram readable.
- An app that shares a machine links the same file into its build; it is never copied.
- The runners of all languages must give the same result for the same trace files (events and clock in; states, actions and timers out) in `diagrams/traces/`. That file set is the contract between languages, and the test when a library version changes.

## What the comparison needs from Lattice

Lattice owns the rules: which use is certain in which language, the finding codes, the libraries that open a connection, and how a reference is checked. They are in [its design](https://github.com/kitepon/Lattice/blob/fe1c84b55e9551bdf8d47b1d04ad1d15f7d94e99/docs/architecture/dfd-diagrams-compare.md#contract) and are not repeated here. Lattice never parses LikeC4 and never needs it installed.

| Port | We give | We get |
|---|---|---|
| `lattice diagrams compare --model <file> --path <checkout> --json`; needs no chart, server or seat | the model of that commit, and its checkout | findings (`code`, `key`, `module`, `connection`, `path`, `symbol`, `line`, `detail`, `write`) and `unjudged` with counts. Exit 0 with or without findings; exit 2 when it could not compare, which `diagrams check` passes on as its own 2 |
| `lattice sensor touched <from> <to>` | the two commits | the functions a change edited, for "read again" |
| `todo diagrams set` | `.c4#<view id>`, `.c4#stateless`, `.machine.json#<machine id>`, `module.c4#module` (only for the commit of the snapshot) | the reference is recorded, or refused with the reason |
| `todo start` with `LATTICE_DIAGRAM_SNAPSHOT` | the snapshot file | the text of [Daily work](#daily-work). It never waits for the file and never fails because of it; without the variable Lattice works as today |

Finding codes of Lattice: `connection_not_drawn`, `connection_not_in_code`, `anchor_not_found`, `anchor_wrong_owner`, `boundary_not_drawn`, `machine_not_loaded`. Only a certain fact becomes a finding; everything else is counted as not judged. A `calls` to a port without an `entry` is not judged either (`port_without_entry`), so a module can move before its neighbours.

### The model

```json
{
  "schema": "diagrams.model.v1",
  "tests": ["test/**", "**/*Tests/**"],
  "modules": [{ "id": "", "title": "", "description": "", "external": false, "source": [""], "parts": [{ "id": "", "source": [""] }], "ports": [{ "id": "", "title": "", "entry": ["path#symbol", "path", "path/"] }], "stores": [{ "id": "" }] }],
  "connections": [{ "from": "", "to": "", "kind": "calls", "caller": ["path#symbol", "path"], "callee": ["path#symbol", "path"], "file": "", "line": 0 }],
  "machines": [{ "id": "", "module": "", "file": "" }]
}
```

Every `id`, `from` and `to` is a full id (`module`, `module.part`, `module.port`, `module.store`). A `caller` or `callee` without `#symbol` is a file whose top-level code does the work. `callee` is empty for a `wire` to an external product and for `reads` and `writes`. A module's `source` holds `source` and `parentSource` of its `module.json`; the longest matching entry owns a file, as in `who-owns`. Test files are left out on both sides.

### The snapshot

```json
{
  "schema": "diagrams.snapshot.v1",
  "repository": "owner/repo, from the remote origin",
  "commit": "40 hex",
  "previous_commit": "40 hex, or null for the first snapshot",
  "model": { "schema": "diagrams.model.v1" },
  "modules": [{ "id": "", "botId": "", "file": "path of its module.c4", "moved": false, "functionView": "", "flows": [{ "view": "", "anchors": ["path#symbol", "path"] }], "machines": [""], "neighbours": [{ "module": "", "direction": "in", "port": "", "botId": "" }] }],
  "mermaid": { "<view or machine id>": "text" },
  "findings": [{ "code": "", "key": [""], "modules": ["both ends"], "path": "", "line": 0, "detail": "", "write": "" }],
  "new_findings": [0]
}
```

`new_findings` holds positions in `findings`: those that touch a moved module and were not in the snapshot of `previous_commit`. `moved` says whether the module [has moved](#state-transitions).

## Use in any repository

Status: design of `diagrams-commercial-20270102/d1-red-design` (Owner order 2027-01-02 11:49 JST), waiting for audit `a1-eternity-audit`; no code yet. Until `i1-red-diagrams` is on main, the sections above describe what runs. The same step then updates them and deletes this line.

The goal: Books, OLT, every other product and a customer's project use the same command with the same rules. There is **no configuration file**. Everything a repository would have to configure can be read from it, and a setting would be a second place for the same fact.

### Where the diagrams are

Always `docs/architecture/` at the root of the repository, as in BellTeam (ruling of Trony, 2027-01-02): `house.c4`, and `modules/<id>/` with `module.json` and `module.c4`. Every path in them starts at the root. A repository that keeps its product in a directory writes that in `source`: Books lists `apps/kitepon-books/books/`. So nothing has to be searched or configured, and Ratchet, `who-owns`, Lattice and Git all read the same paths.

Books' `.gitignore` admits only listed paths, and the command reads only what Git would track. Books must admit `docs/architecture/` there first; until then `check` says that there is no `.c4` file.

### What is no longer fixed to BellTeam

| Place | Now | Then |
|---|---|---|
| test files (`TESTS` in `model.mjs`) | three patterns of BellTeam | `**/test/**`, `**/tests/**`, `**/__tests__/**`, `**/*Tests/**`, `**/*.{test,spec}.*`, `**/*_test.*`, `**/test_*.py`, `**/conftest.py`. No setting; add one when a product keeps its tests where none of these matches |
| code files (`CODE`) | JavaScript, TypeScript, Python, C#, Swift | also C, C++, Objective-C, Java, Kotlin, Go, Rust, Ruby, PHP, Dart, Scala and Lua. Without it a C++ module counts as "no code here", so it is `moved` with no diagram at all. `rag/` is left out, as for pages |
| a flat machine is required | when `.sh` or `.py` loads it | when any language loads it that has no runner here: all except JavaScript, TypeScript, C# and Swift |
| texts of the command | name `docs/architecture/modules/diagrams/writing.md` | name the `writing.md` beside the command by its real path |
| `house.c4` | notation "BellTeam module", title "BellTeam: all modules" | "Module", "All modules". Its text stands in `writing.md` for a new repository to copy, and a test keeps BellTeam's own file equal to it |

### Commands

The five commands, their inputs, schemas and exit codes stay, with one exception: `snapshot` in a repository without a `.c4` file says so, writes nothing and ends with **exit 0** (today 1, without a word). The caller then needs no test of its own for such files.

### How it is installed

There is one command, `/usr/local/bin/diagrams`, a link to `/app/diagrams/bin/diagrams.mjs` in the server image (Molly). `SKILL.md` and `writing.md` lie in `diagrams/`, and the image places both in `shared/tools/diagrams-skill/`. `writing.md` moves there from this directory; its links into BellTeam's source become plain text or examples.

- **`diagrams/install.sh` and the shared copy `shared/tools/diagrams/` are deleted**, and nobody looks there any more. They existed because the image did not have the command. Two copies could judge the same change differently, and every caller would need a rule which one wins.
- **Consequence for BellTeam**: a seat's command is as old as the running image, while a pull request is checked by its own `diagrams/`. They differ only between a change to the tool and the next image. Whoever needs the newest runs `node diagrams/bin/diagrams.mjs` in the clone after `npm ci --prefix diagrams`.
- **LikeC4**: `likec4` is replaced by `@likec4/language-services` with `jiti`, same version 1.62.0. It is the same parser without the web site. See the measurements below.
- **Lattice**: `compare.mjs` keeps its path `diagrams/node_modules/@quolu/lattice`. In the image that may be a link to the copy of module lattice, as long as its version is not older than the one in `diagrams/package.json`.
- **Remote terminal**: the skill is mirrored as today. The command is not installed there; the pull request check gives the same answer, and `writing.md` names the two lines that run it locally.

### Check in another repository's pull requests

`diagrams/action.yml` is a composite GitHub action of three steps: Node, `npm ci --prefix "$GITHUB_ACTION_PATH"`, and `check --base "origin/$GITHUB_BASE_REF"`. Another repository needs this one file:

```yaml
name: Diagrams
on: pull_request
permissions: { contents: read }
jobs:
  diagrams:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@<commit>
        with: { fetch-depth: 0, persist-credentials: false }
      - uses: kitepon/BellTeam/diagrams@<commit of the BellTeam release>
```

- BellTeam's repository is public, so a private repository can use it, and nothing has to be published. The commit pins command, LikeC4 and Lattice together; a new rule never turns somebody's pull request red by itself.
- Another CI runs the same three commands: clone BellTeam at that commit, `npm ci --prefix <clone>/diagrams`, `node <clone>/diagrams/bin/diagrams.mjs check --base <target branch>`.
- The pull request that brings `house.c4` in passes, whatever it lists. From then on only what a change adds is refused, so a product can draw module by module.
- This address is the only mention of `kitepon/BellTeam` in the shipped texts. It says where the tool comes from and binds no chart or project.
- BellTeam's own workflow keeps calling `diagrams/` of the pull request, so a change to the tool is checked by itself.

### State machines outside BellTeam

The file format and its checks are the same. The runners are not offered to other products: nobody has asked, and each would be a library with versions to support. A product has two ways, and `writing.md` shows both: a flat machine, looked up in one line in any language, or in JavaScript XState itself, which loads the file. C# and Swift code without our runner must keep its machine flat by itself; the check cannot tell whether a runner reads it.

### What other modules change

Each was reproduced on 2027-01-02 on a copy of the repository named.

| Owner | What is wrong today | Change |
|---|---|---|
| Lattice, `diagram-compare.mjs` (Snow White) | **Python**: `from pkg.b.m import f` in `src/pkg/a/m.py` is looked for only beside the file and at the root of the repository. The drawn and true call is refused as `connection_not_in_code` (small `src/` layout) | `pythonTargets` looks in every directory above the file, nearest first |
| same | **Machine loaded by C++**: refused as `machine_not_loaded`, because C++ is no program file there (OLT) | the languages of the table above count as C# does: a file of the machine's module with `"<name>.machine.json"`; `.ps1` as Python and shell do |
| runtime, `who-owns.mjs` (Molly) | looks for the command only in the shared copy and in the repository | `<repo>/diagrams/bin/diagrams.mjs` if there, else `/usr/local/bin/diagrams`. No support for directories or settings is needed |
| execution, `module.c4` (Kilo) | three callers of `execution -> system.p_programs` are files in `runtime-live-delivery-adoption/test/`, which the wider patterns rightly call tests | delete these three callers |

Module lattice (Flora) starts `/usr/local/bin/diagrams snapshot` in its clone and needs neither a flag for directories, nor a search for `.c4` files, nor the fallback to the shared copy. Ratchet changes nothing.

### What was measured (2027-01-02)

A prototype with the test patterns and the languages above, run on copies:

| Repository | Result |
|---|---|
| BellTeam, main cb9474b94 | 37 of 37 moved; 4 findings: the three callers above, and one file below `rag/`, which the design leaves out |
| Books, two trial modules with `source` below `apps/kitepon-books/` | Python imports between `server.py`, `client.py`, `app.py` and `books/` are compared, drawn and not drawn; nothing in `tests/` is reported |
| OLT, two trial modules | C++ anchors are checked, a wrong one is refused with the nearest name. `#include` is **not** compared: the connections are counted as not judged (`unsupported_language`) |
| `@likec4/language-services` in place of `likec4` | the same model and the same pictures for BellTeam; `node_modules` 208 MB instead of 357 MB. Of these, about 140 MB (Lattice, `tree-sitter-wasms`, `web-tree-sitter`, XState) are in the image already, so about 67 MB are new |

### Limits a new product must know

- In C++ and the other languages without import rules, `check` proves that ports, callers and machines exist. It does not find a connection that nobody drew. `check` counts these as not judged.
- A new Mermaid drawing or state table is refused on every page that a moved module or nobody owns, except below `rag/` and the README files at the root, also in a tutorial. Draw it in `module.c4`, or show a picture file.
- Lattice is licensed for noncommercial use. BellTeam's README allows business use "as part of BellTeam" during a subscription. Whether that covers a customer's CI runner, which installs Lattice from npm, is for the Owner to say before customers are told to use the action.

### Tests of `i1-red-diagrams`

The existing tests stay. New: a Python product below `apps/one/` with its tests in `apps/one/tests/` (check, show, snapshot); no `.c4` file (`snapshot` exit 0 without a file); a C++ module that is not `moved` without diagrams, and its machine that must be flat; `house.c4` equal to the text in `writing.md`. The action runs once in a test repository against the branch before the hand-over.

## What is guaranteed and what needs a reader

| Statement | Guarantee |
|---|---|
| Every import between server modules, and every project reference or linked file between apps, is drawn, and every drawn `calls` exists | complete, both directions. Computed, absolute and aliased imports are counted as not judged |
| Connections between parts inside the C# and Swift apps | **partly found**: the C# rule sees 38 % of the real file pairs, Swift the same or less, both without a wrong one |
| Every process, network and MCP connection is drawn | each file that opens one must be named by a drawn connection. A second connection from an already named file can be missed |
| `injected` connections | a drawn one has both its functions. **One that is not drawn is not found** |
| A state diagram shows the running machine | complete for the machine: it is the loaded file, and one that no program file loads is refused (`machine_not_loaded`; not judged when the code puts the name together at run time). Shell and Python read only a flat one, which `check` enforces. **Not found for the flat rule**: a file name put together at run time, a loader that writes the full repository path, a script of another module, PowerShell, and a program without the ending `.sh` or `.py` |
| A module with hand-written state outside a machine | **not found**. The owner and the audit look for it |
| Data-flow diagram | every hop is a drawn and checked connection; every store has one writing module |
| Order, contents, missing flows, behaviour on failure | **a reader**: the owner at each change (`check` names the flows to read again), Eternity at a design audit |

## Risks

| Risk | What limits it |
|---|---|
| A library changes (XState for .NET is a beta; the server moves to v6 one day) | exact versions in the lock; only pure transition functions are used; the saved form is ours; an upgrade is one pull request that must pass the trace files |
| XState for .NET or SwiftXState is abandoned | the subset is small enough for an own interpreter behind the same runner contract; definitions and diagrams do not change |
| The check costs time | about 25 s on the seat, about 65 s when Lattice's index is built for the first time, and about 36 s on 4 cores. GitHub's runner is measured by the first pull request that runs the check. The job grows from about 20 s and stays shorter than the unit tests that run beside it whenever code changed. Skipped when only pictures, `.txt` or `LICENSE` changed |
| Owners silence a finding with a false anchor | an anchor must exist and belong to the right module; whether it is the right function needs a reader |

## Not included

A hosted diagram site, pictures committed to the repository, tests generated from machines, and a history of findings. Nobody asked for them; `likec4 start` already gives a browser view to anyone who wants one.
