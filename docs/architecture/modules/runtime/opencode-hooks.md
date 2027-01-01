# OpenCode seat: hooks, MCP inventory, conversation clean-up

Design (not built). Extends [opencode-seat.md](../../opencode-seat.md), "Shared, not copied". Measured on OpenCode 2.7.0 with a local mock model, through `opencode run` and `opencode acp`; plugin types from `@opencode/plugin` 2.7.0.

## Measured
| Fact | Result |
|---|---|
| Loading | `plugins: ["<directory>"]` in `opencode.json` with `server.js` + `{"type":"module"}`; a default export `{id, setup(ctx)}` needs no dependency. A path to a single `.mjs` file did not load |
| Process | every `opencode acp` started its own `opencode serve --stdio` child, which has the seat's environment (two launches one after the other; concurrent ones not tried) |
| A prompt arrives | `ctx.session.hook('prompt')`: session id, prompt text, delivery |
| Before a model step | `ctx.session.hook('experimental.step')`: `first`, and `messages` that can be pushed. A pushed text reaches the model before the user's text and stays in history |
| Before a tool | `ctx.tool.hook('execute.before')`: a changed `input` is what runs; a thrown error stops the call and its message reaches the model |
| After a tool | `ctx.tool.hook('execute.after')`: text appended to `result.content` reaches the model |
| Turn end | `ctx.session.hook('experimental.idle')`; not run after an interrupt or a failure (plugin types) |
| Conversation | `ctx.session.context({sessionID})` returns user, assistant and tool entries |
| Tools | `shell{command,workdir}`, `read{path}`, `write{path,content}`, `edit{path,oldString,newString}` |
| MCP tools | called inside `execute`; each inner call runs the tool hooks as `<server>_<tool>` with `codemode: true` |
| Session start | no hook of its own; `session.created` is only an event |

Not measured: whether Supervised asks about the rewritten command or the original one; compaction; subagent sessions.

## One plugin, the other AIs' commands
- Source `integrations/opencode/bellteam-hooks/` (image: `/app/integrations/opencode/bellteam-hooks`). One plugin for every product.
- `harness-entries.mjs` writes, for a harness whose table row says `hooks: {via: 'plugin', takes: 'claude'}`: the plugin path into `<home>/.config/opencode/opencode.json` `plugins` (other entries stay), and the products' claude-format hook groups into `<home>/.config/opencode/bellteam-hooks.json`.
- The products whose claude hooks are taken: `lattice`, `ratchet`, `rtk`, a product list in runtime (names of products, not of harnesses). A product is added when its commands work from the fields below. An item with `asyncRewake` is never taken.

| OpenCode | Claude event | The command gets on stdin | Its answer |
|---|---|---|---|
| `prompt`, then the next `experimental.step` | `UserPromptSubmit` | `session_id`, `cwd`, `prompt` | `additionalContext` or plain stdout: pushed as a step message |
| `execute.before` | `PreToolUse` | `session_id`, `cwd` (`workdir` if given), `tool_name`, `tool_input` | `updatedInput`: replaces the input; deny or exit 2: throw the reason; `additionalContext` / `systemMessage`: held and appended in `execute.after` |

Names: `shell`→`Bash{command}`, `read`→`Read{file_path}`, `write`→`Write{file_path,content}`, `edit`→`Edit{file_path,old_string,new_string}`, `<server>_<tool>`→`mcp__<server>__<tool>` for the servers in the seat's config (longest server name first). The group's `matcher` is applied to the claude name.

The plugin is two files, `package.json` and a `server.js` with no local imports, so the two alone load. It reads `bellteam-hooks.json` beside `server.js` when there is one (a terminal seat), else the home file above (the server).

A hook that cannot start, times out or answers unreadably is reported to the log and the turn goes on. `SessionStart`, `PostToolUse` and `Stop` are not built: none of the three products uses them.

## Product owners
| Product | Change |
|---|---|
| Lattice | none: `hooks emit --host claude` ran on this input (it had nothing to say, so the injection of its words is to be checked at build) |
| Ratchet | none: its claude hook reads `tool_name` / `tool_input` |
| RTK | none: `rtk hook claude` answered `updatedInput` `rtk git status` |
| Throughline | **change needed** (bot-220e0f1b): `turn-ingest` accepts only `source: "gemini-web"`. It needs `opencode`, with its own session prefix and summarizer host. Its claude commands need a transcript file, which OpenCode has not |

## Memory
- Capture: at `experimental.idle` the plugin sends every finished turn still in `context()` to `throughline turn-ingest --json`: `threadId` = session id, `projectPath` = the session directory, `turnNumber` = completion time in epoch ms (stable across compaction, so a resend is the same row), several user texts of one turn joined. A turn cut by Stop or a failure goes with the next finished one.
- Not captured: sessions with a parent (subagents), and runs started with `BELLTEAM_OPENCODE_HOOKS=off`, which the background summary sets (execution, Kiro).
- Reading back needs nothing new: runtime already puts `throughline handoff-context --project` into the seat's rules.
- Known gap: `turn-ingest` keeps user and assistant text only, so `throughline detail` has no tool rows for OpenCode unless Throughline adds them.

## MCP inventory and user tools
- `mcp-inventory.mjs` and `run-seat-runtime.mjs` `HARNESSES` are derived from the table (the `runsCli` rows). Personal and commercial entries already reach OpenCode.
- `user-tools.mjs` `readUserMcpServers` gets an OpenCode reader: `~/.config/opencode/opencode.json` `mcp.servers`; `local` = `command[]` + `environment`, `remote` = `url` + `headers`.

## Conversation clean-up
`retention/transcripts-seat.mjs` gets an `opencode` reader like the codex one: OpenCode keeps all sessions in `~/.local/share/opencode/opencode.db`, so it reads (read-only) id, directory and last update from it, keeps what is held or outside the BellTeam root, copies with `opencode session export` for `move`, and removes with `opencode session delete --standalone <id>`, children first. The database layout and both commands on a real session are to be checked at build.

## Fields read from the shared table
[harness-table.md](../members/harness-table.md) (branch `velota/harness-table`, commit `71bc2f73d`), "Rows": `hooks` (`{via:'file', home, project}` or `{via:'plugin', takes}`), `runsCli`, `mcpEntryFrom`. Readers stay driver functions.

An older runtime has its own lists, so a newer table changes nothing for it; an older plugin never exists apart from its image.

## Terminal seats
Designed by terminals: [README](../terminals/README.md), "OpenCode rule hooks on a terminal seat" (branch `crust/d2-opencode-terminal-hooks`, commit `e85636d9d`). BellTeam writes nothing into the terminal user's OpenCode configuration; the same plugin goes into the Bot folder. Runtime's part: its `cli-registration` port (`harness-entries.mjs`) exports the two plugin file texts, which execution passes to terminals.

## Check at build
One test of the plugin with a fake `ctx` (name mapping, deny, rewrite, appended warning, turn list), and one live seat turn: a Ratchet warning, an RTK rewrite in Turbo and in Supervised, and the turn in `throughline recall`.
