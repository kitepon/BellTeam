# Code Mode at launch (execution)

Design, not implemented. Chart `bellteam/feat-mcp-codemode-20270102` d3; audit a1. Owner of this part: Kiro.
Product contract: Leona's `mcp-lazy-codemode` (`kitepon/mcp-lazy` `design/codemode-20270102` @
`18206f5b706408359050a873cc102b30410d204d`). Locked consumer contract: `bot-7b140b27/docs/mcp-codemode-design-20270102.md`.

## Which launches execution changes

Execution changes only the launches whose MCP set it already passes in `agent_launch.mcp_config`.

| Launch | Today's `mcp_config` | With Code Mode | Who makes the gateway entry |
| --- | --- | --- | --- |
| Remote seat and remote clone: claude, codex, cursor, grok, antigravity | terminal products, user tools, `bellteam`, `call-bridge` | `codemode` (+ `call-bridge`, below) | execution |
| Container grok, antigravity | `bellteam`, `call-bridge` | `codemode` | execution |
| Container claude, codex, cursor | none | none | runtime (d1, harness config) |
| `nativeCodeMode: true` (opencode) | unchanged | unchanged | nobody |
| Fork seat, local or remote | unchanged | unchanged | nobody |
| `runtimeMode: supervised` seat | unchanged | unchanged | nobody |

Runtime must not also register `codemode` in the container's grok or antigravity user config: the seat would get two
gateways. Their servers (aiterm and the rest) move into the manifest that execution's entry names.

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
- The path is stable per seat (Bot, kind, clone). The file is rewritten before every launch and resume, so a changed
  forward port reaches a resumed seat.

## Ports execution needs

| Port | Provider | Shape |
| --- | --- | --- |
| Terminal gateway | terminals (d4) | `(bot, seatKey, mcpServers) -> { command, args } or null`. Writes manifest v1 on the terminal. null = no gateway there (artifact missing, Aiterm below stdio support). |
| Container gateway | runtime (d1) | `(bot, harness) -> { command, args } or null`. The manifest holds `bellteam`, `call-bridge`, aiterm and every other server this seat has today. Carried on the existing `localSeatMcp` port. null = switched off. |

null means the launch carries today's direct entries: every server stays available. The reason is logged.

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
| `aiterm-transport.mjs` `localSeatMcpArgs` | Return the gateway entry from the container port for grok and antigravity. |
| `aiterm-transport.mjs` launch, resume, `clone-seats.mjs` | Record and reuse `codeMode`. |

## Tests (own range)

The table above per launch kind; no token value in any entry or manifest input; null port result gives today's set;
resume follows the record; rollback of a recorded seat does not resume it (antigravity excepted).

## For the audit

1. Forks and supervised seats stay direct. This is narrower than "every non-OpenCode seat".
2. Rollback cannot keep the vendor conversation except on antigravity.
3. `call-bridge` stays direct on terminals.
