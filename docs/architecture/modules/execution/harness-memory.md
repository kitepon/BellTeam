# Harness-native memory off at every launch (designed, not built)

Owner: Kiro (execution). Common rule `memory.sources`: a seat keeps no harness-local memory. Claude is already off (`SEAT_HARNESS_MEMORY_ENV`, runtime). Grok, Antigravity and Codex get no off switch.

| Harness | Off switch of the CLI (checked 2026-12-31) | State on the server today |
| --- | --- | --- |
| Grok 1.0.122 | `--no-memory` or `GROK_MEMORY=0` (user guide 13-memory.md: beats config and remote settings, existing files stay and are not loaded) | topic memory of 16 bot seats under `~/.grok/memory-v2/workspaces` |
| Codex 0.180.0 | feature `memories` (`--disable memories`), stable, default off | `memories_1.sqlite` empty |
| Antigravity 1.6.7 | settings key `native_memory_enabled` (`--settings` for one session) or the hidden flag `--disable-memory` | neither set |

One port covers container and terminal seats without writing anyone's global CLI settings: the Aiterm `agent_launch` field `harness_memory`, which execution sends as `false` on every launch and resume. Aiterm owns the switch per CLI.

## Function

```mermaid
flowchart LR
  F1[execution: ask for harness memory off on every launch and resume] --> F2[Aiterm: start the CLI with its own off switch] --> F3[CLI: loads and writes no memory of its own]
```

## Data flow

```mermaid
flowchart LR
  E[execution launch args: container, terminal, fork, clone, resume] -->|harness_memory false, only when the inputSchema lists it| A[Aiterm agent_launch]
  A -->|launch metadata| R[resume and hibernation wake carry it]
  A --> G["grok-cli: grok --no-memory; grok-machine: grok --no-memory agent stdio"]
  A --> C["codex-cli, codex-machine: --disable memories"]
  A --> V["antigravity-cli: agy --disable-memory; antigravity-machine: agy --disable-memory acp"]
  A --> L[claude: field ignored, CLAUDE_CODE_DISABLE_AUTO_MEMORY as today]
  A --> U[cursor: no switch in help and no local memory feature found, starts as today]
  A -->|structuredContent.harness_memory = off only when the switch was passed| E
```

## State

```mermaid
stateDiagram-v2
  [*] --> NotRequested
  NotRequested --> Off: launch or fresh start with the field
  NotRequested --> Off: resume of a stopped seat with the field
  Off --> Off: resume / hibernation wake / body restart
  NotRequested --> NotRequested: seat still running, until it is stopped and resumed or started fresh
```

No file is deleted: old Grok memory stays on disk and is not loaded.

## Aiterm contract (Elegg, 2026-12-31)

Checked by Elegg on grok 1.0.122, codex 0.180.0, agy 1.6.7, cursor-agent 2026.12.29, Aiterm main `3f3b39d7`.

- Field: `agent_launch.harness_memory`, optional, only value `false`. Omitted = today's behaviour.
- Grok: the flag is refused after `agent` or `stdio`. Antigravity: `agy acp` refuses `--disable-memory` and `--settings` after `acp`.
- Saved in the launch metadata like `seat_role` and carried by resume and hibernation wake. Passing `false` when a stopped seat is resumed also turns it off and saves it. Not in `.resume.json` / `.resume-template.json`: those schemas are strict, so an older Aiterm could not read them after a rollback.
- Receipt: `structuredContent.harness_memory = "off"` only when the switch was passed to the CLI; absent = not applied.
- Never refuses a launch: no `REMOTE_AITERM_TOO_OLD` gate. An older terminal drops the field and its receipt has no `harness_memory`.

How execution tells: as for `seat_role` in `src/aiterm-client.mjs`, the field is sent only if the `agent_launch` inputSchema lists `properties.harness_memory`; for a terminal seat it reads the receipt.

Not proven yet: the CLIs accept these arguments (ACP initialize only, no turn). That memory really stays unloaded is checked in the Aiterm implementation and in k1.
