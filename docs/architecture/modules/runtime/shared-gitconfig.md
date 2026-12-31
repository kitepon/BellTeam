# Shared git settings (bug-shared-gitconfig-overwritten-20270101)

Owner module: runtime (`src/bot-environment.mjs`, `src/harness-config.mjs`).

## Cause

Seats get `GIT_CONFIG_GLOBAL=<root>/shared/tools/github/gitconfig`. The variable wins over `HOME`, so a script with its own
`HOME` that runs `git config --global` writes the file every Bot shares.

## Contract

| Item | Value |
|---|---|
| Seat env | `GIT_CONFIG_SYSTEM=<root>/shared/tools/github/gitconfig`; `GIT_CONFIG_GLOBAL` is not set |
| Seat HOME | `$HOME/.gitconfig` is a link to the shared file, created when absent; an existing file or link is never replaced (it is reported and, having higher precedence, wins) |
| Own HOME | `git config --global` writes that HOME; the shared file is still read (identity, credential helper) |
| Real HOME | `git config --global` and `gh auth setup-git` write through the link to the shared file and survive a reinstall |
| Who creates the link | `ensureSharedGitConfig(root, { home })`, only when `home` is passed (configure-harnesses and write-harness-config) |
| XDG | seats keep `XDG_CONFIG_HOME`; an existing `<home>/.config/git/config` would take an own-HOME `--global` write, so it is reported, never deleted |
| Remote seats | unchanged (they never received `GIT_CONFIG_GLOBAL`) |

## Function

```mermaid
graph LR
  E[ensureSharedGitConfig] -->|defaults for missing user keys| F[(shared gitconfig)]
  E -->|link when absent| L["$HOME/.gitconfig"]
  B[baseBotEnvironment] -->|GIT_CONFIG_SYSTEM| S[seat env]
  H[harness-config AITERM_SEAT_ENV_VARS] -->|passes the name to Codex and Cursor MCP| S
  L --> F
```

## Data flow

```mermaid
graph TD
  S[seat git] -->|read: system| F[(shared gitconfig)]
  S -->|read and write: global| G["$HOME/.gitconfig"]
  G -->|real HOME: link| F
  T[script with own HOME] -->|read: system| F
  T -->|write: global| O[(own HOME/.gitconfig)]
```

## State

```mermaid
stateDiagram-v2
  Absent --> Linked: seat runtime start
  Absent --> Absent: link cannot be made (reported, shared still read)
  Linked --> Linked: seat runtime start
  Own --> Own: seat runtime start (reported, never replaced)
  OldRecord --> OldRecord: resume with saved names (old write target)
  OldRecord --> NewRecord: fresh launch
  NewRecord --> NewRecord: resume (GIT_CONFIG_SYSTEM)
```

| `$HOME/.gitconfig` | event | next |
|---|---|---|
| absent | seat runtime start | link to shared |
| link to shared | seat runtime start | unchanged |
| other file or link | seat runtime start | unchanged, reported |
| any | link cannot be made | unchanged, reported; seats still read shared through `GIT_CONFIG_SYSTEM` |

| hibernated seat record (Aiterm) | event | next |
|---|---|---|
| saved with `GIT_CONFIG_GLOBAL` (not a secret name, so its value is in the recipe) | resume with saved env names | resumes; keeps the old write target until a fresh launch |
| saved with `GIT_CONFIG_GLOBAL` | resume that sends explicit `env_vars` | the names differ: same path as any earlier seat env name change (`AGENT_RESUME_CONFLICT`) |
| saved after the change | resume | resumes with `GIT_CONFIG_SYSTEM` |

A running tmux server keeps its environment; the Body update that ships this restarts the container, which ends it.

## Verification

`test/shared-gitconfig.test.mjs`: with a temporary HOME, `git config --global` leaves the shared file unchanged and `user.name` is
still read; with the linked HOME it writes the shared file; an existing `$HOME/.gitconfig` is not replaced.
