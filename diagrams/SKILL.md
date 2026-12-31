---
name: diagrams
description: Use for every code or design task, before you design, edit or dispatch it. How to read, change and check the function, data-flow and state diagrams of the code you touch, both in BellTeam's diagram system and by hand where a module or product is not in it yet.
---

# Diagrams of the code you work on

Run the command inside your clone: `node /srv/bellteam/shared/tools/diagrams/bin/diagrams.mjs <command>`, below `diagrams`. On a remote seat use the clone's own copy: once `npm ci --prefix diagrams`, then `node diagrams/bin/diagrams.mjs <command>`.

Every `todo ...` below is a Lattice command: `bellteam` MCP tool `lattice`, never the shell.

## 1. Before you design or edit: read

1. Run `todo start`. It shows the diagrams of the modules the task touches, their neighbours and their open findings.
2. If it shows none, or only names: `diagrams show` lists every view and machine, `diagrams show <id>` prints one. The owner of a file: `node /srv/bellteam/shared/tools/assign-owner/who-owns.mjs --repo . --file <path>`.
3. Read the same for each module that calls the code you change, and each one it calls.
4. Know before you go on: what the module is responsible for, what goes in and out, who owns the state and how it changes, who depends on it, and what happens when it fails.

For a module that is not in the system yet, read the drawings in its README too ([section 5](#5-a-module-or-product-that-is-not-in-the-system-yet)).

## 2. Change the diagram first, then the code

- Change `module.c4` or the `*.machine.json` before you code or hand out the work. How to write them: `docs/architecture/modules/diagrams/writing.md` in the BellTeam repository.
- For a new or changed port, settle its entry, input, output, owner of the state and behaviour on failure with the modules that use it, before coding. They stand in the README of the module that offers it.
- **Several steps or several owners**: the diagram change is a task of its own in front of the coding tasks. Push it to the branch the code will be built on. `diagrams check` there lists what is drawn and not coded yet: that is the work list. Diagram and code reach main in one pull request, because main refuses a drawn call that no code makes.
- **A bug in a flow or state**: add the missing step or transition to the diagram, then correct the code.
- **Outage, loss of money or data, or a security exposure**: repair at once. The diagram change goes into the same pull request.
- A change that alters no port, connection, flow or state needs no diagram change.

## 3. Each fact once, written by its owner

- `module.c4` says what a module offers, consists of and uses, and its flows. `*.machine.json` says its states; the running code loads that file. `module.json` says which files are its own. Draw nothing a second time in a README.
- Only the owner of a module writes these files. If you need a port of another module, or an `entry` on it, ask that owner; do not edit their file.

## 4. Check before the pull request

Run `diagrams check`. It lists only what your change adds. For each entry, do what the line with `->` says, or change the code. The pull request runs the same check and is refused while an entry is left.

The check cannot see the following. Keep it true yourself:

| Not checked | What you do |
|---|---|
| the order of a flow, what is passed, and what happens on failure | open each flow named under "read again" and correct it if it no longer says what the code does |
| an `injected` connection that nobody drew: a function handed in at start, or a computed `import()` | draw it when you add it, delete it when you remove it |
| state outside a machine: a flag, a timer or a saved field that decides what happens next | put it into the machine, or ask the module's owner to |
| whether `caller` and `callee` name the right function | name the one that really does it |

## 5. A module or product that is not in the system yet

`diagrams check --all --module <id>` says `moved` or `not moved, missing: ...` in its first line. A repository without `docs/architecture/house.c4` is not in the system at all.

Whatever is missing there is still kept by hand, in the same diff as the code:

- Connections and ports of a BellTeam module already belong in its `module.c4`, also before it has moved. By hand are only the data flows and states that `missing:` names.
- Write them as graphs or tables in the module's README. A state diagram is a table: state x event -> next state. It covers failure and abort, how each state ends by itself, and what happens to saved state after a restart.
- Keep one set per module, reached from the product's overall diagram. Delete what it replaces.
- When you finish, compare it with the code. If your change stays within an existing contract, name that contract in the pull request or in `todo done`.

Do not draw a new hand-made diagram where the system can hold it: the owner can write that part in `module.c4` or a machine now.

## 6. A code write is warned about or refused

The message names a command. Run that one.

| Situation | Command |
|---|---|
| you own the module and no parallel task shares the goal | draw first if something is missing and push it, then `todo diagrams set --plan <plan> --task <task> --function <ref> --data-flow <ref> --state <ref>` |
| the module is someone else's, or parallel tasks share the goal | `todo diagrams need --plan <plan> --task <task> --lane <Bot ID of the module's owner>`, with `--also <task,task>` for the parallel ones. The owner draws one set before all of them |

| `<ref>` | For |
|---|---|
| `docs/architecture/modules/<id>/module.c4#module`, the same for all three | a moved module, as it is on main. `todo start` often records it by itself |
| `[<owner/repo>@][<commit>:]<path>.c4#<view id>` | the function view, or the data-flow view, on a branch |
| `...<path>.machine.json#<machine id>`, or `...module.c4#stateless` | the states on a branch |
| `...<file>.md#<heading>` | a diagram kept by hand |

A commit must be pushed.
