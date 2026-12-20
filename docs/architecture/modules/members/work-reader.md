# Members peer work/ reader (read-only)

Owner: Belota. Why: audits and reviews read a peer Bot's working tree through MCP without shell access to another UID's files (members runs as UID 1001, work/ files belong to UID 1000). Design audit: d1-eternity-design-audit-members-mcp (CONDITIONAL_PASS, MW-01..03).

## Function and data flow

```mermaid
flowchart LR
  Seat[seat-mcp, from = resolved botId] -->|list_member_work / read_member_work / diff_member_work, botId?| Tool[profiles-mcp callMemberTool]
  Tool -->|requireBot registry botId, never user/owner/path| Reader[src/member-work.mjs]
  Reader -->|lstat each component, O_NOFOLLOW open, realpath inside work/| FS[(bot.project/work/**, read-only)]
  Reader -->|async execFile git, 15 s, fixed env and flags, literal pathspecs| Git[git diff on a kept path set]
  Reader -->|listing / text / filtered diff / coded refusal| Tool
```

## Ports (provided by members, used by seat-mcp; all `annotations.readOnlyHint = true`)

| Tool | Input | Output | Failure |
| --- | --- | --- | --- |
| `list_member_work` | `botId?`, `path?` (one folder, relative to work/) | `{terminalId, path, entries:[{name,type,size,modifiedAt}], truncated}`, at most 2000 entries; secret names and symlinks skipped | `WORK_PATH_INVALID`, `WORK_ON_REMOTE_TERMINAL` (bot has a terminalId and no work/ here), `WORK_NOT_FOUND`, `BOT_NOT_FOUND` |
| `read_member_work` | `botId?`, `path` | `{terminalId,path,size,content,modifiedAt}`, whole file up to 100 MiB (`MAX_IMAGE_BYTES`, the one memory ceiling), no smaller character cap | `WORK_TOO_LARGE` (413), `WORK_NOT_TEXT` (NUL), `WORK_SECRET_REFUSED`, `WORK_PERMISSION_DENIED`, `WORK_PATH_INVALID` |
| `diff_member_work` | `botId?`, `path` (a repo folder), `baseRef?` (default HEAD) | `{terminalId,repo,baseRef,files,untracked,refused:[{path,reason}],diff}` | `WORK_ARGS_INVALID` (baseRef starts with `-` or `:` or has odd characters), `WORK_NOT_A_REPO` (.git missing, symlink, or a gitdir: file leaving work/), `WORK_DIFF_TOO_LARGE` (413), `WORK_DIFF_TIMEOUT`, `WORK_PERMISSION_DENIED`, `WORK_GIT_FAILED` |

Scope: `<project of botId>/work/**`; the folder comes from the registry record, never from an argument. Refused names (any segment): `.git/config`, `.git-credentials`, `.netrc`, `.npmrc`, `.pypirc`, `cookies*`, `storageState*`, `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.kdbx`, `*.keystore`, `*.jks`, `id_rsa*`, `id_ed25519*`; files holding a private-key header; any symlink component.

Diff procedure: changed paths are enumerated first (`status --porcelain=v1 -z -uall`, or `diff --name-only -z <baseRef>`); secret names, symlinks and unreadable files (EACCES on a 0600 file of the other UID) go to `refused`; only kept paths are diffed (`:(literal)`), and a file section with a private-key header is dropped into `refused`. Git runs async with a 15 s timeout, the 100 MiB buffer, `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `--no-optional-locks`, `-c safe.directory=<repo realpath>`, `-c core.fsmonitor=false`, `-c core.quotepath=false`, and `--no-ext-diff --no-textconv --no-color --no-renames`.

Protections named: secret exposure and wrong target (outside work/, symlink, gitdir escape). Both exit at once: a valid path succeeds on the next call; no lock or retained state. State: none (stateless reads).
