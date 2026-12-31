# How to write and check a diagram

For the owner of a module. The contract behind it is in [README.md](README.md). A complete example is this module itself: [module.c4](module.c4).

Run the command inside your clone: `node /srv/bellteam/shared/tools/diagrams/bin/diagrams.mjs <command>`, below written as `diagrams`. On a remote seat use the clone's own copy: once `npm ci --prefix diagrams`, then `node diagrams/bin/diagrams.mjs`. When to read, change and check a diagram is in the skill [`diagrams`](../../../../diagrams/SKILL.md).

## The files

| File | What it says |
|---|---|
| `docs/architecture/modules/<id>/module.c4` | what the module offers, what it is made of, what it uses, and its flows |
| `docs/architecture/modules/<id>/module.json` | who owns which file. Nothing else |
| `<name>.machine.json`, beside the code | a state machine. The running code loads this file, so it is also the state diagram |

`module.json` lists every file of the module in `source`, a new machine file too.

Every fact stands in one of them. Do not draw a second picture in a README: `diagrams show` prints one from the files.

## Change a diagram together with the code

1. Edit `module.c4` or the machine file, and the code.
2. Run `diagrams check`. It compares your working tree, committed or not, and lists only what your change adds.
3. For each entry, do what the line with `->` says, or change the code.
4. `diagrams show` lists the views; `diagrams show <id>` prints one as Mermaid. `npx likec4 start docs/architecture` shows them in a browser.

The same check runs on the pull request. A change that alters no connection, flow or state asks nothing of you.

## Write module.c4

```
model {
  example = module 'Example' {
    description 'One sentence: what it is responsible for'

    p_start = port 'start' { metadata { entry 'src/example/entry.mjs#start' } }

    work = part 'Work' { metadata { source ['src/example/entry.mjs', 'src/example/work.mjs'] } }
    storage = part 'Storage' { metadata { source 'src/example/storage/' } }
    jobs = store 'jobs.json'
  }

  example.work -[calls]-> example.storage
  example.work -[calls]-> members.p_registry
  example.work -[injected]-> conversation.p_reply {
    metadata { caller 'src/example/work.mjs#finish' callee 'src/conversation/reply.mjs#reply' }
  }
  example.storage -[writes]-> example.jobs { metadata { caller 'src/example/storage/file.mjs#save' } }
}

views {
  view example_function of example {
    title 'Example'
    include *, * -> example, example -> *
  }

  dynamic view example_job {
    title 'A job from start to answer'
    lattice -> example.p_start 'task id'
    example.work -> example.storage 'the job'
    example.storage -> example.jobs 'saved'
    example.work -> conversation.p_reply 'result'
    example.work <- conversation.p_reply 'accepted or refused'
  }
}
```

The names are invented. The id of a module is the name of its directory. The id of a view is unique in the whole house, so begin it with the module.

### Kinds

| Kind | Meaning | You write | What is checked |
|---|---|---|---|
| `module`, `external` | a BellTeam module; an app or another product | `description` | it has a `module.json` with the same `external` |
| `port` | a public entry. Its id begins with `p_` | `entry`: `path#symbol`, a whole file `path`, or a directory `path/`; one or several. A file or directory says that everything in it is public, so keep that for shared libraries. A product without code here has no `entry` | the entry exists and belongs to the module |
| `part` | an inner block; optional | `source`: files or directories of the module | with parts, every code file of the module is in exactly one |
| `store` | saved or shared data | - | only one module writes to it |
| `calls` | imports it and calls it | - | in both directions: used but not drawn, drawn but not used |
| `injected` | gets the function handed in at start, or loads it with a computed `import()` | `caller` and `callee`, each `path#symbol` (top-level code: see below) | both exist, each in its own module |
| `wire` | another process, HTTP, MCP, a socket, a worker; write which as the label | `caller`; also `callee`, unless the other side is `external` | the same, and every file that opens such a connection is the `caller` of one |
| `reads`, `writes` | uses a store | `caller` | the function exists |
| `unclassified` | made by the script that took over the old lists | replace it with one of the kinds above | always a mismatch |

- Keep the line `include *, * -> example, example -> *` of the function view as it is. The short form `example ->` leaves out every module that only you use.
- A connection starts at the module or at one of its parts. It ends at a port of another module, at a part of the same module, or at a store.
- A connection to a part or store of the same module starts at a part, also in a flow. LikeC4 refuses it from the module itself, and from a part to itself ("Invalid parent-child relationship"). So a module with a store has at least one part.
- When both ends of a process or IPC connection stand in the same part, give the side that runs in the other process its own part, for example its entry file.
- When no module owns the other side, end it at `system.p_programs` (git, tar and so on) or `system.p_internet`.
- A step of a flow needs a drawn connection of any kind. An answer is written with `<-` and needs none of its own. A step that comes in from another module needs the connection that its owner draws; until it exists, begin the flow at your own side and ask that owner.
- `caller` and `callee` name the function that really does it. The check proves that it exists, not that it is the right one. Only where top-level code does the work, as in the entry file of a process, name the file without `#symbol`; a directory is refused.

### When the other module has no fitting port

A port and its `entry` belong to the owner of that module; do not edit their file. To see who it is: `node /srv/bellteam/shared/tools/assign-owner/who-owns.mjs --repo . --file <path>`.

| Case | What to do |
|---|---|
| your code used that file before, and the fitting port has no `entry` yet | draw `calls` to the port and ask its owner for the `entry`. The use stays in `check --all` as a known mismatch until then; it does not stop your pull request |
| the same, but there is no fitting port | ask for the port. Do not draw to one that means something else |
| your change uses a file of that module for the first time | the port with its `entry` must be there: agree on it with the owner before, or use a port that exists |

## Write a state machine

```json
{
  "id": "example-job",
  "version": "1",
  "initial": "idle",
  "states": {
    "idle": {
      "tags": ["open-ended"],
      "description": "ends when START arrives",
      "on": { "START": { "target": "running", "guard": { "type": "hasRoom" } } }
    },
    "running": {
      "entry": [{ "type": "launch" }],
      "on": { "DONE": { "target": "idle" }, "FAILED": { "target": "idle", "actions": [{ "type": "report" }] } },
      "after": { "600000": { "target": "idle", "actions": [{ "type": "stop" }] } }
    }
  }
}
```

```js
import definition from './job.machine.json' with { type: 'json' }
import { createRunner } from '../diagrams/runner.mjs'

const runner = createRunner(definition, {
  guards: { hasRoom: event => event.count < 3 },
  actions: { launch: event => start(event.job), stop: () => kill(), report: event => tell(event.error) },
  saved: await readSaved(),                     // null at the first start
  onChange: saved => writeSaved(saved),         // after every step
  onSaveRejected: (saved, reason) => adopt(saved, reason), // look at what really runs and send the matching event
})
runner.send({ type: 'START', job, count })
```

- **Allowed**: `id`, `version`, `initial`, `states`, `type` (`parallel`, `final`), `on`, `always`, `after` in milliseconds, `onDone` of a state with states, `entry`, `exit`, `tags`, `description`; in a transition `target`, `guard`, `actions`, `reenter`, `description`. A transition is always an object. A guard or action is `{ "type": "name", "params": { } }`.
- **Not allowed**: `invoke`, `context`, assignments, history, built-in `xstate.` actions. An action starts the work, and its result comes back as an event. Data stays in your store.
- **Guards and actions** get `(event, params)`: the event that started the step, `{ "type": "after", "state", "delay" }` for a timer, or `{ "type": "start" }`.
- **A way out**: every state that is not final has `after` on itself or a parent, or the tag `open-ended` and a `description` that says what ends it.
- **Raise `version`** when a saved state of the old definition no longer fits, and pass `migrate(saved)`, which returns `{ value, timers }`. Without it such a save is rejected and the machine starts at `initial`.
- A module has states when what it does next depends on what happened before, saved or only in memory: a job that runs or ends, a connection that is open or lost, a retry, a timer. A cache or a counter is not a state. A module without states writes `metadata { stateless 'the reason' }` in its `module` element.
- **The first machine in a module**: `xstate` is in the root `package.json`. If the module is packaged on its own, its payload also needs `src/diagrams/` and the machine file; the packaging gate names what is missing, and Molly (distribution) owns those lists.

## Move a module from the old diagrams

`diagrams check --all --module <id>` prints what is missing. In this order:

1. Give each port its `entry`, and replace each `unclassified`.
2. Draw the connections it lists as not drawn. Add parts if the module is large.
3. Write one dynamic view for each data flow that the module's README, or a page it links to, describes today.
4. Write each state machine in its own pull request. The first version does what the code does today, mistakes included; a repair is a separate change. Or write `stateless`.
5. Delete the old drawings in the pull request that replaces them. Text, rulings and tables stay. A drawing of another module's code goes to that module's owner; if that module already draws it, delete it.

The module is finished when the first line says `moved` and `0 mismatches`. `moved` alone says that all three diagrams exist.

## Messages

| Message | What to do |
|---|---|
| exit 1, "added by this change" | correct the diagram or the code, as the line with `->` says |
| exit 1, `model_invalid` | LikeC4 cannot read a `.c4` file, or a `module.json` is not JSON, so nothing was compared. Correct that first |
| exit 2 | the tool could not work, for example without network at the first run. Run it again; if it stays, send the text to Arkranger Red (bot-3109fb01) |
| "not judged" | nothing. It is only counted |
| "read again" | your change edits a function that this flow passes through. Look whether the flow still says the truth |
