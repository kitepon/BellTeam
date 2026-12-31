---
name: assign-owner
description: Decide who must do a piece of work before sending a request and on receiving one, from the product's own module map or the members' role fields.
---

# Who owns this work

1. Name the work concretely: which files or interface, and which user-visible outcome.
2. If the product has module manifests (`docs/architecture/modules/*/module.json` with `owner` and `source`; interfaces and connections are in `module.c4` beside it, or in `provides` / `uses` in a product without those files), ask them instead of memory:
   `node <this folder>/who-owns.mjs --repo <clone of the product> --file <path>` (also `--port <name>`, `--module <id>`, `--all`).
   The owner is the module that holds the file or provides the interface.
3. Otherwise compare the work with each member's role (`list_bots`).
4. Sending: send only to that owner. Receiving: if the work is yours and has a Lattice chart task, run `todo start` on it before doing the work (`todo retract` if you then find a blocker; diagrams are asked for at the first code write, where the warning or refusal names the owning module and the command: `todo diagrams set` if you own that module and the task is not branched, else `todo diagrams need` so its owner draws one set for the goal); if the work is not yours, reply once to the sender with the right owner. If nobody or more than one owns it, ask your coordinator; never settle it between members.
