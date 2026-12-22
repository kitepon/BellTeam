# Members peer work/ reader (read-only)

Owner: Belota. Why: audits and reviews read a peer Bot's working tree through MCP without shell access to another UID's files (members runs as UID 1001, work/ files belong to UID 1000). Design audits: d1-eternity-design-audit-members-mcp (CONDITIONAL_PASS, MW-01..03); batch/range/grep/metadata extension: audit-mcp-efficiency-20261222/t2.

## Function and data flow

```mermaid
flowchart LR
  Seat[seat-mcp, from = resolved botId] -->|list_member_work / read_member_work / grep_member_work / diff_member_work, botId?| Tool[profiles-mcp callMemberTool]
  Tool -->|requireBot registry botId, never user/owner/path| Reader[src/member-work.mjs]
  Reader -->|lstat each component, O_NOFOLLOW open, realpath inside work/| FS[(bot.project/work/**, read-only)]
  Reader -->|async execFile git, 15 s, fixed env and flags, literal pathspecs| Git[git diff / symbolic-ref / rev-parse]
  Reader -->|execFile rg --json, 15 s, linear-time regex| Rg[rg search]
  Reader -->|names and private-key blocks| Rule[src/member-secrets.mjs]
  Reader -->|listing / text / matches / filtered diff / coded refusal| Tool
```

## Ports (provided by members, used by seat-mcp; all `annotations.readOnlyHint = true`, `additionalProperties: false`)

| Tool | Input | Output | Failure |
| --- | --- | --- | --- |
| `list_member_work` | `botId?`, `path?` (one folder, relative to work/) | `{terminalId,path,entries:[{name,type,size,modifiedAt}],truncated}`, at most 2000 entries; secret names and symlinks skipped | `WORK_PATH_INVALID`, `WORK_ON_REMOTE_TERMINAL`, `WORK_NOT_FOUND`, `BOT_NOT_FOUND` |
| `read_member_work` | `botId?`, exactly one of `path` / `paths` (see batch input), `start_line?`, `end_line?` (only with `path`); `required: []` | single: `{terminalId,path,size,content,modifiedAt,sha256,totalLines}` (+`startLine`,`endLine` when a range was asked). batch: `{terminalId,files:[{path,size,content,modifiedAt,sha256,totalLines,startLine?,endLine?} \| {path,error:{code,message}}]}` | single throws, batch reports per file: `WORK_ARGS_INVALID`, `WORK_TOO_LARGE` (413), `WORK_NOT_TEXT` (NUL), `WORK_SECRET_REFUSED`, `WORK_PERMISSION_DENIED`, `WORK_PATH_INVALID`, `WORK_NOT_FOUND` |
| `grep_member_work` | `botId?`, `path?` (folder or file, default work/), `query` (1..1000, required), `regex?` (default false), `glob?` (<= 200), `context?` (0..20, default 0), `max_results?` (1..500, default 200) | `{terminalId,path,matches:[{path,line,text,before?,after?,lineTruncated?}],truncated,refused}` (`refused` = number of matching files withheld by the secret rule) | `WORK_ARGS_INVALID` (bad regex or glob), `WORK_GREP_TIMEOUT`, `WORK_PATH_INVALID`, `WORK_SECRET_REFUSED` (`path` itself) |
| `diff_member_work` | unchanged: `botId?`, `path` (a repo folder), `baseRef?` (default HEAD) | unchanged fields `{terminalId,repo,baseRef,files,untracked,refused:[{path,reason}],diff}` plus `branch` (string, `null` when detached), `headSha` (`null` on an unborn branch), `baseSha` (commit of `baseRef`; `null` when `baseRef` is omitted or unresolvable), `fileHashes:[{path,sha256,size}]` for every path in `files` (`sha256` and `size` `null` for a deleted file) | `WORK_ARGS_INVALID`, `WORK_NOT_A_REPO`, `WORK_DIFF_TOO_LARGE` (413), `WORK_DIFF_TIMEOUT`, `WORK_PERMISSION_DENIED`, `WORK_GIT_FAILED` |

### Batch and line-range input (shared with `read_shared_tool`)

- `paths`: 1..20 items, each `string` or `{path (required),start_line?,end_line?}` (schema `anyOf`). `path` + `paths`, neither, or top-level lines with `paths` is `*_ARGS_INVALID`.
- Lines are 1-based and inclusive; `end_line` past the end is clamped; `start_line > end_line` or `start_line > totalLines` is `*_ARGS_INVALID` for that file. `content` is the raw slice (no number prefixes); `startLine`/`endLine` give its position.
- `totalLines` counts `\n`-terminated lines plus an unterminated last line. `sha256` (64 hex), `size`, `modifiedAt` and `totalLines` always describe the whole file, and the secret checks run on the whole file even for a range.
- Ceiling: 100 MiB (`MAX_IMAGE_BYTES`, the one memory ceiling) per file and as the sum of file sizes in one call. Files are taken in order; one that would pass the sum gets `*_TOO_LARGE` and the others still return.

### grep

Runs `rg --json --no-config --no-ignore --hidden` (no symlink following; binary files skipped by rg), `-F` unless `regex`, the query after `-e`, the user glob first and the fixed excludes `!.git !node_modules !target` after it (later globs win), then re-checks every result path. A file with matches is returned only if it passes the same name, symlink, regular-file and private-key-block checks as a read. The rg output is read line by line and rg is killed at the first match past `max_results` (`truncated: true`); exit 1 is no match, exit 2 with a regex or glob message is `WORK_ARGS_INVALID`; a match line over 4096 characters is cut with `lineTruncated: true`. 15 s timeout kills rg.

## Secret rule (`src/member-secrets.mjs`, the one definition for work/, docs/evidence/ and shared tools; SEC-278)

Exports `isSecretName(segment)` and `hasPrivateKey(text)`; applied to every path segment.

- Always refused: `.git-credentials`, `.netrc`, `.npmrc`, `.pypirc`, `cookies*`, `storageState*`, `.env*`, `id_rsa*`, `id_ed25519*`, and `*.pem *.key *.p12 *.pfx *.p8 *.kdbx *.keystore *.jks`. In work/ also `.git/config` (whole path).
- Keyword names, delimited by start, end, `.`, `_` or `-` (`env`, `secret(s)`, `credential(s)`, `token(s)`, `passwd`, `password`, `api key`, `private key`, `service account`, `id_rsa`, `id_ed25519`, `kdbx`): refused unless it is the final segment, a regular file, and ends in a source or prose extension (never for a folder; the always-refused list is checked first) (`mjs cjs js jsx ts tsx py rs go java kt swift c h cpp cs rb php md`). So `token.mjs` is read; `token.json`, `credentials.json`, `service-account.json`, `mcp-token`, `config.env` and a `secrets/` folder are not. shortcut: a literal secret inside a source file is caught only by the private-key check.
- Private-key block, not a mention: a `-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----` line followed, after optional armor header or blank lines, by a Base64 line of 16+ characters. Line breaks may be real or JSON-escaped (`\\n`), and each line may carry a diff prefix or indentation. The END line is not required, so a truncated file or a diff hunk with the head of a key is still refused. A one-line literal such as `inline.includes('-----BEGIN PRIVATE KEY-----')` passes.

## Scope and diff procedure

Scope: `<project of botId>/work/**`; the folder comes from the registry record, never from an argument. Symlink components are refused.

Changed paths are enumerated first (`status --porcelain=v1 -z -uall`, or `diff --name-only -z <baseRef>`); secret names, symlinks and unreadable files (EACCES on a 0600 file of the other UID) go to `refused`; only kept paths are diffed (`:(literal)`), and a file section with a private-key block is dropped into `refused` and out of `files`/`fileHashes`. `fileHashes` hashes the working-tree file through the same O_NOFOLLOW open. `branch` comes from `symbolic-ref --short -q HEAD`, `headSha`/`baseSha` from `rev-parse --verify <ref>^{commit}`. Git runs async with a 15 s timeout, the 100 MiB buffer, `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `--no-optional-locks`, `-c safe.directory=<repo realpath>`, `-c core.fsmonitor=false`, `-c core.quotepath=false`, and `--no-ext-diff --no-textconv --no-color --no-renames`.

Protections named: secret exposure and wrong target (outside work/, symlink, gitdir escape); the rg timeout protects the members process from an unbounded search. All exit at once: the next valid call succeeds; no lock or retained state. State: none (stateless reads).
