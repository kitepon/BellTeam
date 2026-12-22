# Members shared tools reader (read-only)

Owner: Belota. Why: auditors and web-model seats cannot open `/srv/bellteam/shared/tools` by file path. Design audit: audit-mcp-efficiency-20261222/t2.

## Function and data flow

```mermaid
flowchart LR
  Seat[seat-mcp, from = resolved botId] -->|list_shared_tools / read_shared_tool| Tool[profiles-mcp callMemberTool]
  Tool --> Reader[src/member-shared-tools.mjs]
  Reader -->|lstat each component, O_NOFOLLOW open, fstat mode| FS[(Body server root/shared/tools/**, read-only)]
  Reader -->|names and private-key blocks| Rule[src/member-secrets.mjs]
  Reader -->|listing / text / coded refusal| Tool
```

## Canonical location

The Body's own `<server root>/shared/tools`, passed by composition as `callMemberTool`'s `sharedToolsRoot` (default `/srv/bellteam/shared/tools`) and never taken from an argument or a Bot record. Every caller, including a remote-terminal seat, reads this canonical copy, not its terminal mirror.

## Ports (`annotations.readOnlyHint = true`, `additionalProperties: false`, no `botId`)

| Tool | Input | Output | Failure |
| --- | --- | --- | --- |
| `list_shared_tools` | `path?` (one folder relative to shared/tools; a leading `shared/tools/` is accepted; default the root); `required: []` | `{path,entries:[{name,type,size,modifiedAt}],truncated}`, at most 2000 entries; hidden entries (below) are omitted | `SHARED_PATH_INVALID`, `SHARED_SECRET_REFUSED`, `SHARED_NOT_FOUND`, `SHARED_PERMISSION_DENIED` |
| `read_shared_tool` | exactly one of `path` / `paths`, `start_line?`, `end_line?`; `required: []`; batch and range input as in [work-reader.md](work-reader.md) | single: `{path,size,content,modifiedAt,sha256,totalLines,startLine?,endLine?}`; batch: `{files:[... \| {path,error:{code,message}}]}`; max 20 items, 100 MiB per file and per call | `SHARED_ARGS_INVALID`, `SHARED_TOO_LARGE` (413), `SHARED_NOT_TEXT`, and the list codes |

## What is visible

An entry is listed or read only when all hold:

1. No symlink in any component, and a regular file or directory (so `ratchet/current` is reached by its real release path).
2. **World-readable**: every directory passed through from `shared/tools` down has `o+x`; a listed directory (the one asked for and each directory entry) has `o+rx`; a file has `o+r` (checked with `lstat`, again with `fstat` on the opened file). Listing the root needs `shared/tools` itself at `0755` (runtime's state ownership; at `0711` it answers `SHARED_PERMISSION_DENIED` while reads by path work). Credentials and state there are kept `0600`, `0700` or `0711` (`github`, `call-bridge`, `apns`, `fcm`, `bellteam-settings`, `auth-mediation`, `*/secrets/`); `apns`, `fcm` and `bellteam-settings` are owned by the Body user, so UID permissions alone would not stop it. A new tool that keeps its secrets private is excluded without a list to maintain.
3. The [secret rule](work-reader.md) on every segment and, for reads, no private-key block.

Protections named: secret exposure and wrong target. Exit: a public path succeeds on the next call; publishing a file is the tool owner's chmod. State: none.
