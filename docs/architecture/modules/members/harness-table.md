# Harness table

Design of the one table of harness facts ([opencode-seat.md](../../opencode-seat.md) "Shared, not copied", Owner 2027-01-02). Task opencode-steer-parity-20270102/p0-belorta-table. Lists read on origin/main c4d932b80.

## Port
Members, port `registry`, file `src/members/harnesses.mjs` (already in that port). `HARNESS_TABLE` is a frozen object, harness id to row, data only. It lives in `src/members/harness-table.mjs`, which imports nothing, and `harnesses.mjs` re-exports it: a module with an explicit archive file list imports `harness-table.mjs`. `ALL_MEMBER_HARNESSES` (its keys) and `MEMBER_HARNESSES` (keys without `developerOnly`, unless the Body is a developer one) are derived from it; `createHarnessGate` is unchanged.

A module filters the table for the list it needs. What is a function on the wire stays in the owner's driver, keyed by harness id or by a row value; it is not in the table.

## Rows
| Field | claude | codex | grok | cursor | antigravity | opencode | gemini-web |
|---|---|---|---|---|---|---|---|
| `name` | Claude | Codex | Grok | Cursor | Antigravity | OpenCode | Gemini Web |
| `developerOnly` | | | | | | | true |
| `runsCli` (a CLI in the member's home) | true | true | true | true | true | true | false |
| `cliName` (terminal sign-in text) | Claude Code | Codex CLI | Grok CLI | Cursor CLI | null | null | null |
| `aiterm.cli` (sign-in, models, settings) | claude-code | codex-cli | grok-cli | cursor-cli | antigravity-cli | opencode-machine | null |
| `aiterm.launch` (the member's seat) | claude-code | codex-cli | grok-cli | cursor-cli | antigravity-machine | opencode-machine | null |
| `aiterm.machine` | claude-machine | codex-machine | grok-machine | cursor-machine | antigravity-machine | opencode-machine | null |
| `protocol` of the machine stream | claude | codex | acp | acp | acp | acp | null |
| `screenApproval` | true | true | false | false | false | false | false |
| `asksApprovalsOverAcp` | false | false | true | true | false | true | false |
| `autoApproveAtLaunch` | false | false | false | false | true | true | false |
| `seatMcpAtLaunch` | false | false | true | false | true | true | false |
| `machineTakesFast` | true | true | false | true | false | false | false |
| `launchSet` (key of an execution driver) | null | null | null | null | null | openCodeFuel | null |
| `hooks` | file | file | file | file | file | plugin, takes claude | null |
| `mcpEntryFrom` (product declares none) | null | null | null | null | null | claude | null |
| `maintenance` on a terminal | claude | cli | cli | cli | null | null | null |
| `authCheckAfterMaintenance` | false | true | true | false | false | false | false |
| `stdioMcpSince` (Aiterm) | any | 0.70.193 | 0.70.193 | 0.70.193 | 0.70.193 | 0.70.207 | null |
| `terminalSeatSince` (Aiterm) | null | null | null | null | null | 0.70.210 | null |
| `privateHomeOnTerminal` | false | true | false | false | false | false | false |
| `goal` | true | true | true | false | false | true | false |
| `background` | true | true | true | true | false | true | false |
| `probedByParent` (a Body older than the harness cannot answer its startup probe) | false | false | false | false | true | true | false |
| `logoutSinceAiterm` (`null`: no sign-in row) | any | any | any | any | any | `0.70.221` | null |
| `signInTerms` (message id; agreed before any sign-in) | null | null | null | null | null | auth.openCode.startTerms | null |
| `readyBySetting` (ready without sign-in while on) | null | null | null | null | null | openCodeCredit | null |
| `authProviders` (`allowed_providers` of sign-in and sign-out) | null | null | null | null | null | [google-ai-plan] | null |
| `olderUsageRefusesId` (parent sends `harness:null` to a usage child) | false | false | false | false | false | true | false |
| `extraAccounts` | true | false | false | false | false | false | false |
| `fork` | true | true | false | false | false | false | true (own port) |
| `clone` | true | true | true | true | true | true | true (own port) |
| `planMode` | true | true | false | true | true | true | false |
| `fallbackTarget` (a fallback step other than home) | true | true | true | true | true | true | false |
| `nativeCodeMode` (the CLI itself offers MCP Code Mode) | true | false | false | false | false | true | false |

Hook file places (`hooks.via = 'file'`), `home` on the server, `project` on a terminal or clone; the file shape is a runtime/terminals driver:

| | `home` | `project` |
|---|---|---|
| claude | `.claude/settings.json` | `.claude/settings.json` |
| codex | `.codex/hooks.json` (trust step) | `.codex/hooks.json` (trust step) |
| grok | `.grok/hooks/` (one file per product) | `.grok/hooks/bellteam-ratchet.json` |
| cursor | `.cursor/hooks.json` | `.cursor/hooks.json` |
| antigravity | `.gemini/config/hooks.json` | `.agents/hooks.json` |

Reasons of every "cannot", kept in the row as `why.<field>`:

| Harness and field | Reason |
|---|---|
| gemini-web: everything false or null | a browser tab, no CLI; not on a terminal |
| grok, cursor, antigravity, opencode: `fork` | Aiterm forks only claude-code and codex-cli (aiterm-mcp `src/core.ts` `FORK_UNSUPPORTED`, ADR 0140) |
| grok, antigravity, opencode: `machineTakesFast` | the machine launch takes no fast flag. A TUI launch keeps today's handling |
| antigravity: `background` | not offered ([current-work.md](../execution/current-work.md)) |
| cursor, antigravity: `goal` | the CLI has no goal |

### Code Mode
`nativeCodeMode` is a boolean in every row (`row()` default `false`, `true` on `claude` and `opencode`). It states a fact about the CLI, not whether BellTeam's gateway is switched on. Read it as `HARNESS_TABLE[id].nativeCodeMode` through port `registry`; no reader compares harness ids instead.

- `runsCli && !nativeCodeMode`: a candidate for the Code Mode gateway (the external `mcp-lazy` product). Which of these seats and servers go through it is decided in the consumer modules' designs (some stay direct).
- `nativeCodeMode`: the seat keeps its MCP servers registered directly, so two Code Mode layers never nest.
- `runsCli: false` (gemini-web): no MCP registration either way; `false` here does not ask for a gateway.

The gateway's registration, manifest, per-server `codemode: false` and rollback switch belong to their consumer modules (runtime, execution, terminals); turning the gateway off does not edit this table. The field crosses no wire and is not in `GET /api/harnesses` (`appHarnessRows` picks its fields).

Check: `test/members-harnesses.test.mjs` asserts that `claude` and `opencode` are the only rows with `nativeCodeMode: true` and every other row holds `false`; the existing same-fields test covers presence.

`module.c4` of members does not change: port `registry` already lists `harness-table.mjs`, and a field adds no part, port, wire or state. Each new reader draws its own edge to `members.p_registry` in its module's `module.c4`.

## Versions
Every published module archive carries its own copy of `src` (`scripts/module_artifact_package.py`), and so does the Body. A module reads the table it was built with; no module reads another version's table, and no new wire exists. Therefore:
- an older module keeps its own lists and behaves as before;
- the explicit file lists of `scripts/web_gateway_artifact.py` (usage, execution, seat-clones, conversation, diagnostics) hold `src/members/harness-table.mjs`; another such archive (memory, web gateway) adds it when it first imports it;
- a harness id without a row gets the caller's existing refusal, never another harness's row;
- a field the table lacks keeps today's behaviour (terminals);
- a program that runs on a terminal cannot import the table: its values go as arguments.

## Lists and what replaces them
"Derived" = a filter or lookup on the table. Where the filter adds OpenCode to a list that leaves it out today, the owner switches the list in the change that adds the OpenCode driver, never before.

| List | Replacement | Owner |
|---|---|---|
| `harness-entries.mjs` `HOOK_HARNESSES`, `HOOK_FILES` | derived: `hooks` | runtime |
| `harness-entries.mjs` `HARNESSES` | derived: `runsCli` ids; exception: `gemini` is a word of the product manifests, not a harness | runtime |
| `harness-entries.mjs` `PERSONAL_HARNESSES` | derived: `runsCli` | runtime |
| `mcp-inventory.mjs`, `run-seat-runtime.mjs` | derived: `runsCli`; the readers stay driver functions | runtime |
| `mcp-tools.mjs` `list_models` enum | derived: `runsCli` | execution |
| `seat-approvals.mjs` `HARNESSES`, `SCREEN_APPROVAL_HARNESSES`, card text | derived: `runsCli`, `screenApproval`, `name` | execution |
| `team-background-summary.mjs`, `background-summary-runner.mjs` | derived: `background` (antigravity stays readable in saved settings); argument building is a driver | execution |
| `usage/background-agent-settings.mjs` | derived: `background` | usage |
| `bot-goals.mjs` | derived: `goal` | execution |
| `execution-seat-capabilities.mjs` `RELEASED_TUI_HARNESSES`, `MCP_CONTROL_HARNESSES`, `APPROVAL_TOOL_BY_HARNESS` | derived: `aiterm.cli` of the rows it released (claude, codex, grok, cursor, antigravity); the two others are facts of what a released Aiterm offers per launch name (MCP control: claude-machine, codex-machine; approval tool: claude-code, claude-machine, codex-cli), kept as one driver map | execution |
| `running-exclusions.mjs`, `running-exclusions-mcp.mjs` | derived: `aiterm.cli` of `runsCli` rows. Saved words stay as they are | execution |
| `machine-stream.mjs` `ACP_HARNESSES` | derived: `aiterm.machine` where `protocol` is acp; the projections per protocol are drivers | execution |
| `aiterm-transport.mjs` `HARNESS`, `OPTIONAL_ACP`, `ASKING_ACP`, `MACHINE_ONLY` | derived: `aiterm.launch`, `aiterm.machine` (optional = acp and launch differs from machine), `asksApprovalsOverAcp`, machine only = launch equals machine | execution |
| `clone-seats.mjs` refusal of opencode | derived: `clone` | execution |
| `terminals/connection.mjs` `CLI_NAMES`, `NO_LAUNCH_AUTH_CHECK`, `ACP_MACHINES`, Codex home, hook-writer list; `terminals/docs-sync.mjs` hook places | derived: `cliName`, `authCheckAfterMaintenance`, `maintenance`, `privateHomeOnTerminal`, `hooks.project` | terminals |
| `terminals/products.mjs` `GATED`, `STDIO_FROM` | derived: `stdioMcpSince` | terminals |
| `seat-clones/workspace.mjs` `HOOK_FILES` | derived: `hooks.project` | execution |
| `usage/harness-cli-notice.mjs` `CLI_IDS`, `INSTALL_IDS`, `NAMES`; `harness-cli-wait.mjs` `NAMES` | derived: `probedByParent`, `runsCli`, `name` | usage |
| `onboarding.mjs` `HARNESS_KIND`, `HARNESSES`; `harness-auth.mjs` `AUTH_KIND`, `removable` | derived: `aiterm.cli`, `name`, `logoutSinceAiterm`, `extraAccounts`, `signInTerms`, `readyBySetting`, `authProviders` (usage design: [opencode-setup.md](../usage/opencode-setup.md); first setup offers the `runsCli` rows) | usage |
| `model-catalog.mjs`, `configuration-request.mjs` id to Aiterm maps | derived: `aiterm.cli` | execution |
| `user-tools.mjs` `HARNESS_ALIASES` | derived from `aiterm`; exception: gemini-web reads Claude's tools | runtime |
| `bot-registry.mjs` no plan mode for grok | derived: `planMode`; its other per-CLI profile rules (cursor effort needs a model, antigravity model names) are model facts, drivers | members |
| `members-project-files.mjs` global instruction folders | exception: each CLI has its own file rule; stays one driver in members | members |
| `agent-launch-error.mjs` machine to launch map | derived: `aiterm.machine`, `aiterm.launch` | execution |
| `harness-accounts.mjs` quota scopes, `capacity-continuation.mjs` receipts, `usage` sign-in special cases (antigravity relogin, OpenCode terms) | exception: wire facts of one provider, drivers | usage, execution |
| `approval-box-extension/origin-view.mjs` `TOOLS` | exception: Approval Box's words for where a request came from, not BellTeam harnesses | Approval Box |

## Order and check
1. Members ships the table with its derived exports (no behaviour change). `test/members-harnesses.test.mjs` checks every row has every field and a reason for each "cannot".
2. Each owner replaces its lists, in its own change, in any order.

Aiterm keeps its own table in its drivers.

## Apps
Lists read by the apps' owner on c4d932b80 (2027-01-02). Android uses the Linux shared screens and the Windows Core.

| Use | Places |
|---|---|
| member CLI, fallback steps, background AI pickers | Apple `ManagementView.swift`, `RateLimitFallback.swift` (a closed enum: an unknown id is expected to fail decoding), `BackgroundAgentSettingsView.swift`; `BellTeam.Core` `SeatControl.cs`, `RateLimitFallback.cs`, `SettingsModels.cs`; Linux `MemberEditors.cs`, `SettingsPages.cs` |
| display names | Apple `SeatApprovals.swift`, `RunningExclusions.swift`, `BotProfileComponents.swift`; Core `AvatarImages.cs`, `SeatApprovals.cs` |
| single-harness rules | no plan mode for grok; account slots for claude; limit reset for claude and antigravity; antigravity confirmation in setup; limit scope from the model prefix |
| stay in the apps | badge icon and colour, translated setup hints, goal parsers, Approval Box client names |

Apps get the list from one new read, owned by members: `GET /api/harnesses`, agreed with the app lead in opencode-shared-20270102/d3-princess-apps. The contract (fields, app rules) is `docs/architecture/app-harness-list.md` (branch princess/app-harness-list, 059d545164bd4f83a10af55135f3fd665fe1ef4a); here is only how the rows come from the table:

| Field | From the table |
|---|---|
| array order, `id`, `name`, `planMode` | row order (claude, codex, grok, cursor, antigravity, opencode, gemini-web), key, `name`, `planMode` |
| `uses` `member`, `fallbackHome` | every served row |
| `uses` `fallbackTarget`, `background` | `fallbackTarget`, `background` |

Only rows of `MEMBER_HARNESSES` that the running members child accepts are served (private read `harnesses.list`; a child older than it accepts the seven of the first release). No `firstSetup` use and no account slots. `background` for opencode is released together with execution's driver. "Claude" and "Claude Code" are both shown for one id today; `name` and `cliName` keep both.
