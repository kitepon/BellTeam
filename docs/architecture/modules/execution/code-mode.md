# Code Mode at launch (execution)

Design, not implemented. Chart `bellteam/feat-mcp-codemode-20270102` d3; audit a1. Owner of this part: Kiro.
Product contract: Leona's `mcp-lazy-codemode` (`kitepon/mcp-lazy` `design/codemode-20270102` @
`18206f5b706408359050a873cc102b30410d204d`). Locked consumer contract: `bot-7b140b27/docs/mcp-codemode-design-20270102.md`.

## Which launches execution changes

Execution changes only the launches whose MCP set it already passes in `agent_launch.mcp_config`.

| Launch | Today's `mcp_config` | With Code Mode | Who makes the gateway entry |
| --- | --- | --- | --- |
| Remote seat and remote clone: claude, codex, cursor, grok, antigravity | terminal products, user tools, `bellteam`, `call-bridge` | `codemode` (+ `call-bridge` and `codemode: false` servers) | execution |
| Container antigravity | `bellteam`, `call-bridge` | `codemode` | execution |
| Container grok | `bellteam`, `call-bridge` (ACP seats only) | unchanged | nobody |
| Container claude, codex, cursor | none | none | runtime (d1, harness config) |
| `nativeCodeMode: true` (opencode) | unchanged | unchanged | nobody |
| Fork seat, local or remote | unchanged | unchanged | nobody |
| `runtimeMode: supervised` seat | unchanged | unchanged | nobody |

Runtime registers no `codemode` for container grok or antigravity (d1, `188927aa7`). The antigravity manifest holds
only `bellteam` and `call-bridge`, what the launch passes today: aiterm and the other servers stay direct in the shared
user config, which fork and supervised seats also read. Every antigravity launch, resume and clone is a machine launch,
so each one gets the launch `mcp_config`.

**Container grok stays direct.** Not every container grok seat gets the launch `mcp_config`: a seat whose launch record
does not say ACP starts as the TUI `grok-cli` (`aiterm-transport.mjs` `selectedAcp`, for example after a harness switch),
and `localSeatMcpArgs` gives it nothing. Those seats read `bellteam` and `call-bridge` from `config.toml`, so runtime
keeps them there; a gateway passed to the other grok seats would only add a second copy beside them. Passing the entry
to the TUI too would not fix the sessions already saved without it.

For claude and codex, a local fork reads runtime's user config. Keeping its unlimited `ask_readonly` wait is open in d1
(audit item B there).

- `nativeCodeMode` is read from `HARNESS_TABLE` (members, d2). No harness name is compared.
- Forks stay direct: a fork's `ask_readonly` wait has no limit (the container registration allows 30 days), and one
  `execute` ends after 600 s at most.
- Supervised seats stay direct: the Owner approves each tool call today; through `execute` one approval would cover
  every call of a script.

## The entry

```
codemode: { type: 'stdio', command, args: ['--config', <manifest path>], replace: true,
            env: { AITERM_SESSION_ID: '${AITERM_SESSION_ID}', AITERM_AGENT_LAUNCH_ID: '${AITERM_AGENT_LAUNCH_ID}',
                   BELLTEAM_MCP_TOKEN: '${BELLTEAM_MCP_TOKEN}' },   // remote only; the container has no token
            approve: true }                                          // codex, same condition as today
```

- Aiterm takes no `${NAME}` in `command` or `args`, so the path is absolute on the seat's machine.
- The manifest holds the same URLs and header references as today's entries (`Bearer ${BELLTEAM_MCP_TOKEN}`,
  `${AITERM_SESSION_ID}`, `${AITERM_AGENT_LAUNCH_ID}`). No value is written. The gateway expands them in its own
  process; Aiterm resolves the env values into its 0600 seat files, as it does for headers today.
- A server's `replace` and `approve` keys are Aiterm's, not the manifest's: they are not copied into it.
- The file is written before every launch and resume, and its name follows its content (d4), so a seat never has its
  file changed under it. claude, codex and antigravity take a new path on resume; grok and cursor keep the saved one,
  as they keep their saved server set today.
- A server marked `codemode: false` (the opt-out is d1's) stays a direct entry with its own name and is left out of the
  manifest. The `codemode` key is never sent to Aiterm, which refuses unknown keys.
- Terminal products go into the manifest with their plain `command` / `args` (no `mcp-lazy` on a terminal, d4).

## Permissions

`search` and `execute` run like any other MCP tool of a seat that is not supervised: codex gets `approve: true` on the
`codemode` entry (and keeps it on direct ones), ACP and claude seats keep today's automatic approval. Execution adds no
allowlist. Server-side guards (owner check, Owner-only refusals) stay in the servers.

## Ports execution needs

| Port | Provider | Shape |
| --- | --- | --- |
| Terminal gateway | terminals (d4, `a46ae3134398e611ee091841f1d5852966f3e782`) | `target()` receipt `codeMode?: {command, args}`; execution appends `--config <path>`. `project.writeCodeModeManifest({terminalId, botId, manifest}) -> {reason, path?}`. Execution composes the manifest (version 1). |
| Container gateway | runtime (d1) | `codeMode(bot, harness) -> { command, args } or null` on the existing `localSeatMcp` port. Runtime has written the manifest it names. null = switched off. |

No `codeMode` in the receipt, no `path`, or null means the launch carries today's direct entries: every server stays
available. The reason is logged.

## call-bridge on a terminal

A terminal has its own stdio `call-bridge`. Today the seat's entry replaces it by name (`replace: true`). Aiterm's
`mcp_config` cannot remove a server, so if `call-bridge` moved into the gateway, the terminal's own one would come back
in the seat without the seat's identity. A remote seat therefore keeps `call-bridge` as a direct entry (9 tools) and
leaves it out of the manifest.

Other same-name servers in a terminal's own config are not BellTeam's to remove. They stay direct beside the gateway,
and a user tool or product server of that name is then reachable both ways.

## Resume, switching and rollback

Aiterm resumes claude and codex with the saved server names, grok-machine and cursor-machine with the saved set
(`mcp_config` ignored), and antigravity-machine with the given set.

- The launch record (`execution-runtime-launches.json`) gets `codeMode: true` when the accepted launch carried the
  gateway. A resume builds its `mcp_config` from that record, not from the current switch.
- Switching on: a seat recorded without it resumes direct and moves to Code Mode at its next new conversation.
- Rollback: for a seat recorded with it, antigravity resumes with the direct set. The other harnesses cannot drop a
  saved gateway, so such a seat is not resumed; it starts a new conversation with the direct set. This loses the
  vendor conversation and keeps Throughline's memory.
- The existing `AGENT_RESUME_CONFLICT` retry compares recorded server names; it also takes the recorded mode.

## Places in code (own range)

| Place | Change |
| --- | --- |
| `remote-seats.mjs` `prepare` / `configFor` | Build the direct set as today, then fold it into the gateway entry through the terminal port, when the launch qualifies. |
| `aiterm-transport.mjs` `localSeatMcpArgs` | Return the gateway entry from the container port for antigravity. |
| `aiterm-transport.mjs` launch, resume, `clone-seats.mjs` | Record and reuse `codeMode`. |

## Tests (own range)

The table above per launch kind; no token value in any entry or manifest input; null port result gives today's set;
resume follows the record; rollback of a recorded seat does not resume it (antigravity excepted).

## For the audit

1. Forks, supervised seats and container grok stay direct in execution. This is narrower than "every non-OpenCode seat".
2. Rollback cannot keep the vendor conversation except on antigravity.
3. `call-bridge` stays direct on terminals.
