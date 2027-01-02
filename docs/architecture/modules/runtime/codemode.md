# Code Mode gateway: runtime and distribution side

Status: built on the runtime side (chart `bellteam/feat-mcp-codemode-20270102`). The gateway is the external product
`mcp-lazy-codemode` (Leona), used only through its port ([mcp-lazy](../mcp-lazy/module.c4)); its contract is
`docs/architecture/codemode.md` in `kitepon/mcp-lazy`.

## What changes

For a harness whose `HARNESS_TABLE[h].nativeCodeMode` is false (table owned by members), servers move behind one stdio MCP
`codemode`. For a native harness nothing changes. Who passes the entry:

| Container harness | Entry | Manifest |
| --- | --- | --- |
| codex, cursor | runtime, in the CLI's user config | every server below marked manifest |
| claude, opencode | none: `nativeCodeMode` is true, nothing changes | none |
| antigravity | execution, at launch ([its design](../execution/code-mode.md)); runtime registers no `codemode` for it | `bellteam`, `call-bridge` (what the launch passes today) |
| grok | none: stays direct | none |
| remote seats | execution and terminals (`d3`, `d4`) | theirs |

Antigravity keeps its other servers direct in the user config: fork and supervised seats read that config and get no
gateway, so moving a server out of it would take the server away from them. A container Grok seat without an ACP record
starts as TUI `grok-cli` with no launch `mcp_config`, so Grok's `config.toml` keeps `bellteam` and `call-bridge`, and a
gateway beside them would expose the same servers twice.

Runtime port for execution, on the existing `localSeatMcp`: `codeMode(bot, harness) -> { command, args } | null`
(`codemode.mjs#codemodeLaunch`), given only to an execution module that declares `supportsLocalSeatCodeMode`. Runtime has
written the manifest it names. `null`: the launch passes today's entries.

The gateway is used only while `mcp-lazy-codemode` is on the seat `PATH`.

## Which servers stay direct

Hooks are keyed by MCP tool names (`mcp__<server>__<tool>`). Behind `execute` those names never reach the CLI, so the hooks stop firing.

| Server | Route | Why |
| --- | --- | --- |
| `bellteam`, `call-bridge`, `lattice-code-graph`, `kitetab`, host overlay products, personal MCPs without `env`/`headers` (converted to manifest v1; an entry the gateway cannot carry, such as `headersHelper` or a header with a literal value, stays direct) | manifest | no hook or client feature depends on the tool name |
| `aiterm` | direct (unchanged) | Claude, Cursor and Codex parent-delivery hooks match its tool calls; the mcp-lazy wake stays as it is |
| `approval-box` | direct (unchanged) | its hooks match `mcp__approval-box__*` and deliver the Owner's answer (`asyncRewake`) |
| a server the seat user registered in its own CLI config | direct (untouched) | BellTeam does not own the entry |
| a personal MCP with `codemode: false` | direct | the gateway ignores it |
| a personal MCP that has `env` or `headers` | direct | its values are secrets and a manifest holds only `${NAME}` references |

Zero servers are removed. "manifest" in the table above applies to codex and cursor.

Measured 2027-01-02 (301 tools, about 336 KB): `aiterm` and `approval-box` are 37 tools, about 87 KB. The manifest covers the
other 264 tools, about 249 KB. The "2 tools, 1.5 KB" target holds only for the manifest part; moving the two hook owners behind the
gateway needs their products to change how they observe calls, and is not part of this plan.

## Manifest and registration

- One manifest per harness, `<home>/.bellteam-cli-registration/codemode/<harness>.json`, mode 0600, written atomically by the CLI
  registration writer. Seats share HOME, so a manifest is never per seat: BellTeam tokens are `${NAME}` references
  (the seat headers `${AITERM_SESSION_ID}` and `${AITERM_AGENT_LAUNCH_ID}`) that the gateway expands from the seat process
  environment. No secret value is written into a manifest.
- Stdio entries are the entries BellTeam writes today, including the `mcp-lazy` wrap, so sleeping servers stay asleep.
  Each entry is reduced to manifest v1's fields: `url` with `headers`, or `command`, `args`, `env`, `cwd`. `env_http_headers`,
  `bearer_token_env_var` and `${env:NAME}` become `${NAME}`. `limits` are `timeoutMs` 120000 and `maxTimeoutMs` 2147483647.
- A server that moved stays a tool of the seat user: `user-tools.mjs` reads the manifest beneath the CLI's own entries, and marks a
  server that stays direct `codemode: false` in `bellteam.user-tools.v1`.
- A product that cannot be read in a pass keeps its previous manifest entry.
- Antigravity's manifest is written by the same pass; nothing is registered for it.
- The `codemode` entry: `command` `mcp-lazy-codemode`, `args` `--config <manifest>`. Codex and Cursor pass only a few variables to MCP
  processes, so the entry carries the same variable list the `aiterm` entry carries which includes the two seat header variables; Cursor goes
  through `run-aiterm-mcp.mjs` to drop unresolved `${env:...}` references. Client tool timeout: the value `bellteam` has today.
- Writers: `harness-config.mjs` (the entries it writes itself) and `harness-entries.mjs` (product and personal entries). No third writer.
- Order, so a seat never loses a server: write the manifest, register `codemode`, and only then remove the direct entries that moved.
  If the manifest or the registration fails, the direct entries stay and the failure is reported like any other registration failure.
- Removal takes only entries BellTeam wrote (`MANAGED_MCP_IDS` and `applied.json`).
- Permissions: Cursor `permissions.allow` gains `Mcp(codemode:search)` and `Mcp(codemode:execute)` through the same writer as
  today's allow items. Claude, Codex and Grok seats already run without per-tool prompts. Server-side refusals are unchanged.

## Inventory

`GET /api/mcp-servers` keeps listing the real servers. `codemode` is a route, not a server of the inventory, and its name is reserved
for personal MCPs.

## Distribution

The server image installs the released `mcp-lazy-codemode` from npm next to `mcp-lazy`, unpinned like the other bundled products
(Owner 2026-11-08: bundled products are not pinned). The build runs `mcp-lazy-codemode --version`. No new state, volume or port.

## Rollback

- Switch: `BELLTEAM_CODEMODE=off` in the Body environment makes every harness take the native path: the next
  `configureHarnesses` writes the direct entries back and removes `codemode`; idle seats restart as after any MCP change.
- Rolling the Body image back: the older Body writes its direct entries again but does not know `codemode`, so that one entry
  remains and fails to start (its binary is not in the older image). The direct servers work.

## Accepted limits (audit `a1`, Trony's rulings)

- Long calls: a gateway run ends at `limits.maxTimeoutMs` 2147483647 ms (about 24.8 days, the Node timer ceiling), not the CLI's
  30 days. A run without `timeout_ms` ends after 120 s, so a long `ask_readonly` passes `timeout_ms`.
- The ratchet hooks match MCP tool names, which the CLI does not see behind `execute`. No server BellTeam ships has such a tool; a
  personal or host server that does must be registered with `codemode: false`.
- Supervised codex and cursor seats read the shared config, so one approval of `execute` covers every call of a script.
  Execution keeps its own supervised seats direct.
