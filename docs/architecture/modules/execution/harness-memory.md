# Harness-native memory off at every launch (designed, not built)

Owner: Kiro (execution). Common rule `memory.sources`: a seat keeps no harness-local memory. Claude is already off (`SEAT_HARNESS_MEMORY_ENV`, runtime). Grok, Antigravity and Codex get no off switch.

| Harness | Off switch of the CLI (checked 2026-12-31) | State on the server today |
| --- | --- | --- |
| Grok 1.0.122 | `--no-memory` or `GROK_MEMORY=0` (user guide 13-memory.md: beats config and remote settings, existing files stay and are not loaded) | topic memory of 16 bot seats under `~/.grok/memory-v2/workspaces` |
| Codex 0.180.0 | feature `memories` (`--disable memories`), stable, default off | `memories_1.sqlite` empty |
| Antigravity 1.6.7 | settings key `native_memory_enabled` (`--settings` for one session) or the hidden flag `--disable-memory` | neither set |

One port covers container and terminal seats without writing anyone's global CLI settings: Aiterm `agent_launch` takes a per-launch request to start the CLI with its own cross-chat memory off, and execution sends it on every launch and resume. Aiterm owns the flag per CLI.

## Function

```mermaid
flowchart LR
  F1[execution: ask for harness memory off on every launch] --> F2[Aiterm: start the CLI with its own off switch] --> F3[CLI: loads and writes no memory of its own]
```

## Data flow

```mermaid
flowchart LR
  E[execution launch args: container, terminal, fork, clone] -->|harness_memory = false, proposed name| A[Aiterm agent_launch]
  A -->|saved launch recipe| R[resume of the same seat keeps it]
  A --> G[grok --no-memory]
  A --> C[codex --disable memories]
  A --> V[agy --disable-memory or --settings native_memory_enabled false]
  A --> L[claude: CLAUDE_CODE_DISABLE_AUTO_MEMORY, unchanged]
  A --> U[cursor: Aiterm states what it has]
```

## State

```mermaid
stateDiagram-v2
  [*] --> NotRequested
  NotRequested --> Off: launch or fresh start by a body with the field
  Off --> Off: resume / hibernation wake / body restart
  NotRequested --> NotRequested: seat already running, until its next fresh start
```

No file is deleted: old Grok memory stays on disk and is not loaded.

## Ports and failure

- `agent_launch` additive boolean (Elegg decides the name and the per-CLI switch; omitted = today's behaviour, so Aiterm alone is unchanged for other users).
- An Aiterm too old to know the field must not refuse a launch: Elegg states how execution tells (the field is sent only when the installed Aiterm accepts it).
- A CLI that has no switch starts as today; nothing is refused.
