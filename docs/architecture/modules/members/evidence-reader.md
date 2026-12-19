# Members evidence reader (read-only)

Owner: Belota. Contract source: Trony's Wave 2 image contract (audit-gemini-web-wave2-20261218). Why: a gemini-web seat cannot read the file system and the official connector drops MCP image blocks, so audits read evidence through four read-only MCP tools and the aggregator turns the image block into a `show_image` follow-up.

## Function and data flow

```mermaid
flowchart LR
  Seat[seat-mcp, from = resolved botId] -->|list_evidence / read_evidence_text / verify_sha256sums / read_evidence_image, botId?| Tool[profiles-mcp callMemberTool]
  Tool -->|registry.get botId .project| Reader[src/member-docs.mjs]
  Reader -->|lstat each component, O_NOFOLLOW open| FS[(bots/id/docs/evidence/**, read-only)]
  Reader -->|text / listing / digests| Tool
  Reader -->|image: meta + base64| Tool
  Tool -->|JSON text + MCP_IMAGE symbol| Seat
```

## Ports (all provided by members, used by seat-mcp)

| Tool | Input | Output | Failure |
| --- | --- | --- | --- |
| `list_evidence` | `botId?`, `path?` (sub folder) | `{files:[{path,size,modifiedAt}], truncated}`, at most 2000 entries, secret-named files skipped, symlinks never followed | `EVIDENCE_PATH_INVALID`, `BOT_NOT_FOUND` |
| `read_evidence_text` | `botId?`, `path`, `maxBytes?` (default 64 KiB, max 256 KiB) | `{path,size,bytes,truncated,content,modifiedAt}` | `EVIDENCE_NOT_TEXT` (NUL byte), `EVIDENCE_SECRET_REFUSED` (name or private-key header), `EVIDENCE_PATH_INVALID` |
| `verify_sha256sums` | `botId?`, `path` of a sums file | `{path,ok,failed,results:[{name,status:ok\|mismatch\|missing\|refused\|malformed,expected,actual}]}`; names resolve relative to the sums file (a leading `./`, as `sha256sum ./*` prints, is dropped) and take the same checks; one bad entry does not stop the rest; file cap 64 MiB, 5000 entries | `EVIDENCE_TOO_LARGE` |
| `read_evidence_image` | `botId?`, `path` (png/jpg/jpeg/webp; up to message-assets `MAX_IMAGE_BYTES` (100 MiB), the one ceiling that protects the body process from out-of-memory, INC-OOM 2026-11-10; no other size cap, ruling 2026-12-19) | JSON `{path,mimeType,bytes,naturalWidth,naturalHeight}` plus an MCP image block (`MCP_IMAGE`) | `EVIDENCE_NOT_IMAGE`; over the ceiling: `EVIDENCE_TOO_LARGE` (413, that request only) |

Scope: `<project of botId>/docs/evidence/**`. `path` is relative to `docs/evidence/` (a leading `docs/evidence/` is accepted). Refused: empty / `.` / `..` segments, backslash, NUL, any symlink component or non-regular file, any segment matching the secret pattern (`.env`, secret(s), credential(s), token(s), password, api key, private key, id_rsa, id_ed25519, kdbx, .pem/.key/.p12/.pfx/.keystore/.jks). `botId` is optional and read-only (default = caller); the project directory comes from the registry, never from the argument.

Protections named: secret exposure (secret-pattern refusal) and wrong target (outside-root, traversal, symlink). Both exit at once: a valid path succeeds on the next call; no lock or retained state. State: none (stateless reads).

Not in this module: `show_image` delivery and aggregator interception (seat-mcp / bellteam-mcp).
