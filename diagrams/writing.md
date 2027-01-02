# How to write and check a diagram

For the owner of a module. When to read, change and check a diagram is in [SKILL.md](SKILL.md), beside this page.

Run `diagrams <command>` inside your clone; `diagrams --help` lists the commands. Where it is not installed, for example on a remote terminal, see [Without the installed command](#without-the-installed-command).

## Start in a new repository

1. Create `docs/architecture/house.c4` at the root of the repository with this text, unchanged:

```likec4
// The kinds every module.c4 may use. Meaning and rules: the guide of the diagrams command
specification {
  element module {
    notation 'Module'
  }
  element external {
    notation 'App or other product'
    style { color muted }
  }
  element port {
    notation 'Public entry'
    style { color secondary }
  }
  element part {
    notation 'Inner function block'
  }
  element store {
    notation 'Saved or shared data'
    style { shape cylinder }
  }
  relationship calls
  relationship injected { line dotted }
  relationship wire { line solid }
  relationship reads
  relationship writes
  relationship unclassified { color red }
}

// Where a connection ends when no module here owns the other side.
model {
  system = external 'Operating system and internet' {
    p_programs = port 'other programs, for example git'
    p_internet = port 'services on the internet without a module here'
  }
}

views {
  view index {
    title 'All modules'
    include *
  }
}
```

2. For each module, a directory `docs/architecture/modules/<id>/` with two files. `module.json`:

```json
{ "owner": "name of the owner", "botId": "bot-...", "external": false, "source": ["src/example/"] }
```

   `botId` may be missing; then nobody is told of a mismatch on main. An app or product whose code is elsewhere has `"external": true` and no `source`. `module.c4` begins with `model { example = module 'Example' { description '...' } }`.

3. `diagrams check --all` lists what each module still lacks. Draw one module after the other; nothing that was there before is refused.
4. Add the [pull request check](#check-pull-requests).

- **Every path starts at the root of the repository**, also when the product lies in a directory of it: `"source": ["apps/shop/src/"]`.
- The command reads what Git tracks or would add. If `.gitignore` admits only listed paths, admit `docs/architecture/` and the `*.machine.json` files.
- Tests are left out: `test/`, `tests/`, `__tests__/`, `...Tests/`, `*.test.*`, `*.spec.*`, `*_test.*`, `test_*.py`, `conftest.py`. So are copies of outside documents below `rag/`.
- Drawings and state tables are looked for in every `.md` file except those below `rag/`, `README.md` and `README.<language>.md` at the root, and text that the product publishes to its readers: what lies below a directory named `content` or `articles`. Pages below `docs/` at the root count all the same, and so does a README anywhere but at the root. A design page under another name in `content` or `articles` is **not found**: keep it in `docs/`.
- How much is compared depends on the language:

| Language | Compared |
|---|---|
| JavaScript, TypeScript, Python | imports in both directions, connections to other processes and the network, `path#symbol`, machines |
| C#, Swift | the same, but not every use is certain; what is not is counted as "not judged" |
| C, C++, Java, Kotlin, Go, Rust, Ruby, PHP, Dart and others | `path#symbol` and machines. A connection that nobody drew is **not found** |

## The files

| File | What it says |
|---|---|
| `docs/architecture/modules/<id>/module.c4` | what the module offers, what it is made of, what it uses, and its flows |
| `docs/architecture/modules/<id>/module.json` | who owns which file. Nothing else |
| `<name>.machine.json`, beside the code | a state machine. The running code loads this file, so it is also the state diagram |

`module.json` lists every file of the module in `source`, a new machine file too.

Every fact stands in one of them. Do not draw a second picture in a README, `diagrams check` refuses it as `drawing_in_page`: `diagrams show` prints one from the files.

## Change a diagram together with the code

1. Edit `module.c4` or the machine file, and the code.
2. Run `diagrams check`. It compares your working tree, committed or not, and lists only what your change adds.
3. For each entry, do what the line with `->` says, or change the code.
4. `diagrams show` lists the views; `diagrams show <id>` prints one as Mermaid. `npx likec4@1.62.0 start docs/architecture` shows them in a browser.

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
  example.work -[wire]-> system.p_programs 'git' { metadata { caller 'src/example/work.mjs#commit' } }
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
| `module`, `external` | a module of this repository; an app or another product | `description` | it has a `module.json` with the same `external` |
| `port` | a public entry. Its id begins with `p_` | `entry`: `path#symbol`, a whole file `path`, or a directory `path/`; one or several. A file or directory says that everything in it is public, so keep that for shared libraries. A product without code here has no `entry` | the entry exists and belongs to the module |
| `part` | an inner block; optional | `source`: files or directories of the module | with parts, every code file of the module is in exactly one, also a script under `docs/` |
| `store` | saved or shared data | - | only one module writes to it |
| `calls` | imports it and calls it, or imports only its types | - | in both directions: used but not drawn, drawn but not used |
| `injected` | gets the function handed in at start, or loads it with a computed `import()` | `caller` and `callee`, each `path#symbol` (top-level code: see below) | both exist, each in its own module |
| `wire` | another process, HTTP, MCP, a socket, a worker; write which as the label, after the target: `a -[wire]-> b 'label'` | `caller`, unless your product has no code in this repository; also `callee`, unless the other side is `external` | the same, and every file that opens such a connection is the `caller` of one |
| `reads`, `writes` | uses a store | `caller` | the function exists |
| `unclassified` | made by the script that took over the old lists | replace it with one of the kinds above | always a mismatch |

- Keep the line `include *, * -> example, example -> *` of the function view as it is. The short form `example ->` leaves out every module that only you use.
- A connection starts at the module or at one of its parts. It ends at a port of another module, at a part of the same module, or at a store.
- A connection to a part or store of the same module starts at a part, also in a flow. LikeC4 refuses it from the module itself, and from a part to itself ("Invalid parent-child relationship"). So a module with a store has at least one part.
- When both ends of a process or IPC connection stand in the same part, give the side that runs in the other process its own part, for example its entry file. A part is made of whole files: when one file holds both ends, draw from its part to the part with the entry file of the other process.
- **A call that passes through another process or module.** When your own code receives it there and calls on, draw both: a `wire` to that part of yours, and from it the connection to the provider. When another module only passes it on, draw one `wire` to the module that answers, with the name of the message as its label.
- When no module owns the other side, end it at `system.p_programs` (git, tar and so on) or `system.p_internet`.
- A step of a flow needs a drawn connection of any kind. An answer is written with `<-` and needs none of its own. A step that comes in from another module needs the connection that its owner draws; until it exists, begin the flow at your own side and ask that owner.
- `caller` and `callee` name the function that really does it. The check proves that it exists, not that it is the right one. Only where top-level code does the work, as in the entry file of a process, name the file without `#symbol`; a directory is refused.
- A name after `#` is a function (also one inside another function), a class, or `Class.method`. A method of an object literal and an inherited method are not found: name the function that builds the object, or the class that defines the method.
- The `callee` is code of the module the connection ends at. When you were handed a wrapper that belongs to a third module, either end the connection at that module's port, or name the function behind the wrapper that does the work.
- **An `injected` connection that is missing is not reported**, so `0 mismatches` does not prove that all are drawn. Go through the arguments of your `create...` functions once and draw each function that comes from another module.

### When the other module has no fitting port

A port and its `entry` belong to the owner of that module; do not edit their file. To see who it is: `node /srv/bellteam/shared/tools/assign-owner/who-owns.mjs --repo . --file <path>`.

| Case | What to do |
|---|---|
| your code used that file before, and the fitting port has no `entry` yet | draw `calls` to the port and ask its owner for the `entry`. The use stays in `check --all` as a known mismatch until then; it does not stop your pull request |
| the same, but there is no fitting port | ask for the port. Do not draw to one that means something else |
| a function is handed in (`injected`) or called over a `wire`, and there is no fitting port | the same, but `check` does not remind you for `injected`: write the open port into your task until it is there |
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

The running code loads this file, so the diagram cannot say anything else. There are two ways:

- **In any language**: the program looks the next state up in the file. The machine is then [flat](#a-flat-machine-in-any-language).
- **In JavaScript or TypeScript**: [XState](https://stately.ai/docs) v5 runs it, with everything that is allowed below: `createActor(createMachine(definition).provide({ guards, actions })).start()`. An actor restored from a saved snapshot does not start its `after` timers again, so keep a deadline of your own where a restart matters.

A repository can have a runner of its own; its design page then says how to use it. In BellTeam that is `docs/architecture/modules/diagrams/README.md`, "Write a machine for the runner".

- **Allowed**: `id`, `version`, `initial`, `states`, `type` (`parallel`, `final`), `on`, `always`, `after` in milliseconds, `onDone` of a state with states, `entry`, `exit`, `tags`, `description`; in a transition `target`, `guard`, `actions`, `reenter`, `description`. A transition is always an object. A guard or action is `{ "type": "name", "params": { } }`.
- **Not allowed**: `invoke`, `context`, assignments, history, built-in `xstate.` actions. An action starts the work, and its result comes back as an event. Data stays in your store.
- **A way out**: every state that is not final has `after` on itself or a parent, or the tag `open-ended` and a `description` that says what ends it.
- A module has states when what it does next depends on what happened before, saved or only in memory: a job that runs or ends, a connection that is open or lost, a retry, a timer. A cache or a counter is not a state. A module without states writes `metadata { stateless 'the reason' }` in its `module` element.
- **A state kept by a shell script or a Python program** is a state too, for example a mark file that the next run looks at. The program loads the machine file itself; see [below](#a-flat-machine-in-any-language).

### A flat machine in any language

The program looks one thing up with the JSON reader it has: `states[state].on[event].target`. The answer is the next state or nothing. It reads nothing else, so the file may hold nothing else, or the diagram would say what the program does not do:

| Where | Allowed |
|---|---|
| the machine | `id`, `version`, `initial`, `states`, `tags`, `description` |
| a state | `on`, `"type": "final"`, `tags`, `description` |
| an event | its full name, without `*`; one transition, not a list |
| a transition | `target`, which must be there and is the plain name of a state; `description` |

`diagrams check` refuses more as `machine_not_flat` when a program of the machine's module loads it in a language other than JavaScript, TypeScript, C# or Swift. In C# and Swift it cannot tell whether a runner reads the file: without one, keep it flat yourself. The program names the file by its name, `"job.machine.json"`; the full path from the root of the repository counts as a packing list.

Two results of one check are two events, not a guard. A time limit is an event that the program sends; the state has the tag `open-ended` and says so in its `description`. A state in which the work has ended for good has `"type": "final"`.

```sh
# next <state> <event>: the state after it as job.machine.json says, or nothing; an unknown state fails
next() { node -p 'const [file, state, event] = process.argv.slice(1); require(file).states[state].on?.[event]?.target ?? ""' "$here/job.machine.json" "$1" "$2"; }
```

```python
machine = json.loads(Path(__file__).with_name('job.machine.json').read_text())
def next_state(state, event): return machine['states'][state].get('on', {}).get(event, {}).get('target')
```

- **Nothing came back**: do what the code does today. It ignores the event (`new=$(next "$state" DONE)`, then `[ -z "$new" ] || state=$new`), or it refuses it (`if new is None: raise ...`). A refusal that gets lost here is a change of behaviour that `check` cannot see.
- The shell script needs `set -e`, and the call stands alone in an assignment, as above. Otherwise an unknown state leaves the variable empty and the script goes on.
- `$here` is the absolute directory of the script. Install the machine file wherever the script is installed, and add it to that list or copy command.
- The store stays as it is. A mark file can stand for a state: read it into the name of a state at the start, and set or remove it after each step.
- Send an event only when the thing has happened: `DONE` after the work, not before. A run that breaks off then leaves the old state, and the next run tries again.

## Move a module from the old diagrams

`diagrams check --all --module <id>` prints what is missing. In this order:

1. Give each port its `entry`, and replace each `unclassified`.
2. Draw the connections it lists as not drawn. Add parts if the module is large.
3. Write one dynamic view for each data flow that the module's README, or a page it links to, describes today.
4. Write each state machine in its own pull request. The first version does what the code does today, mistakes included; a repair is a separate change. Or write `stateless`.
5. Delete the old drawings in the pull request that replaces them. Text, rulings and other tables stay; [state tables](#state-tables-in-a-page) go. A drawing of another module's code goes to that module's owner; if that module already draws it, delete it.

The module is finished when the first line says `moved` and `0 mismatches`. `moved` alone says that all three diagrams exist.

### State tables in a page

A table with a column for an event and one for a state or what comes next is a state diagram that no code runs. `diagrams check` reports it as `state_table`, by its header alone. For each one:

| What it describes | What to do |
|---|---|
| what a machine file already says | delete it |
| something the code really keeps: a field, flag, timer or saved record decides what happens next | make it a machine with today's behaviour, and delete the table |
| nothing that is kept: the answer to one request, a value worked out on each read, a rule at start | build no machine. Keep it only if it says something the code does not, as a plain table of rules ("When", "What happens"); otherwise delete it |

Do not rename the columns of a state that the code keeps: the check is silent then, and the table is as unproven as before.

## Check pull requests

On GitHub, add this file as `.github/workflows/diagrams.yml`:

```yaml
name: Diagrams
on: pull_request
permissions:
  contents: read
jobs:
  diagrams:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0 # the check compares with the target branch
          persist-credentials: false
      - uses: kitepon/BellTeam/diagrams@<commit>
```

- `<commit>` is a full commit of that public repository. It pins the command and everything it uses, so a new rule reaches you only when you change it. Make the check `diagrams` required for the target branch.
- The pull request that brings `house.c4` in passes, whatever it lists. From then on a change is refused only for what it adds.
- The check installs Lattice, which is licensed for noncommercial use. An active BellTeam subscription covers this check in your own repositories, also for business.

### Without the installed command

The same three lines serve another CI, a remote terminal and any other machine with Node 24 or later. They need the history of the target branch:

```sh
git clone -q https://github.com/kitepon/BellTeam <tool> && git -C <tool> checkout -q <commit>
npm ci --prefix <tool>/diagrams
node <tool>/diagrams/bin/diagrams.mjs check --base origin/main
```

In a clone of BellTeam itself, use its own copy: `npm ci --prefix diagrams`, then `node diagrams/bin/diagrams.mjs <command>`.

## Messages

| Message | What to do |
|---|---|
| exit 1, "added by this change" | correct the diagram or the code, as the line with `->` says |
| exit 1, `model_invalid` | LikeC4 cannot read a `.c4` file, or a `module.json` is not JSON, so nothing was compared. Correct that first |
| exit 2 | the tool could not work, for example without network at the first run. Run it again; if it stays, send the text to whoever maintains the diagrams command for you (in BellTeam: Arkranger Red) |
| "not judged" | nothing. It is only counted |
| "read again" | your change edits a function that this flow passes through. Look whether the flow still says the truth |
