# Members evidence reader (read-only)

Owner: Belota. Contract source: Trony's Wave 2 image contract (audit-gemini-web-wave2-20261218). Why: a gemini-web seat cannot read the file system and the official connector drops MCP image blocks, so audits read evidence through four read-only MCP tools and the aggregator turns the image block into a `show_image` follow-up.

## Function and data flow

```mermaid
flowchart LR
  Seat[seat-mcp, from = resolved botId] -->|list_evidence / read_evidence_text / verify_sha256sums / read_evidence_image, botId?| Tool[profiles-mcp callMemberTool]
  Tool -->|registry.get botId .project| Reader[src/member-docs.mjs]
  Reader -->|lstat each component, O_NOFOLLOW open| FS[(bots/id/docs/evidence/**, read-only)]
  Reader -->|text / listing / digests| Tool
  Reader -->|image: checked absolute path + metadata, no bytes| Tool
  Tool -->|deliverAttachment from=scheduler target=from images:[path]| Conv[conversation messenger / message-assets]
  Tool -->|JSON text only: path, mimeType, bytes, naturalWidth, naturalHeight, deliveryId| Seat
```

## Ports (all provided by members, used by seat-mcp)

| Tool | Input | Output | Failure |
| --- | --- | --- | --- |
| `list_evidence` | `botId?`, `path?` (sub folder) | `{files:[{path,size,modifiedAt}], truncated}`, at most 2000 entries, secret-named files skipped, symlinks never followed | `EVIDENCE_PATH_INVALID`, `BOT_NOT_FOUND` |
| `read_evidence_text` | `botId?`, `path`, `maxBytes?` (default 64 KiB, max 256 KiB) | `{path,size,bytes,truncated,content,modifiedAt}` | `EVIDENCE_NOT_TEXT` (NUL byte), `EVIDENCE_SECRET_REFUSED` (name or private-key header), `EVIDENCE_PATH_INVALID` |
| `verify_sha256sums` | `botId?`, `path` of a sums file | `{path,ok,failed,results:[{name,status:ok\|mismatch\|missing\|refused\|malformed,expected,actual}]}`; names resolve relative to the sums file (a leading `./`, as `sha256sum ./*` prints, is dropped) and take the same checks; one bad entry does not stop the rest; file cap 64 MiB, 5000 entries | `EVIDENCE_TOO_LARGE` |
| `read_evidence_image` | `botId?`, exactly one of `path` or `paths[]` (png/jpg/jpeg/webp; `paths` has no count cap, at least 1; Owner 2026-12-19 "send the file as it is"). Every path is checked first and the summed bytes must fit the one ceiling below, else nothing is delivered (`EVIDENCE_ARGS_INVALID` for both/neither). `paths` queues ONE delivery with all files and a numbered body, answer `{files:[meta],queued,deliveryId}`; `path` keeps `{...meta,deliveryId}`. Mid-turn (seat image tray, [integration README](../integration/README.md)) the images are staged and leave as one follow-up at the turn's end: the answer also carries `staged`, `pendingTotal` with `deliveryId: null`; right after an aborted turn they are dropped (`dropped: true`, `queued: 0`). | The checked file is delivered as an attachment of the caller's own conversation (same delivery as `show_image`, target = caller, `images:[{path}]`, opened again with O_NOFOLLOW by message-assets). Answer: JSON `{path,mimeType,bytes,naturalWidth,naturalHeight,modifiedAt,deliveryId}` only: no bytes, no base64, no image block. Size ceiling: message-assets `MAX_IMAGE_BYTES` (100 MiB, INC-OOM 2026-11-10), the same one delivery enforces; 413 for that request only | `EVIDENCE_NOT_IMAGE`, `EVIDENCE_TOO_LARGE`, `EVIDENCE_DELIVERY_UNAVAILABLE` (no delivery channel, e.g. a fork seat: never a base64 fallback) |

Scope: `<project of botId>/docs/evidence/**`. `path` is relative to `docs/evidence/` (a leading `docs/evidence/` is accepted). Refused: empty / `.` / `..` segments, backslash, NUL, any symlink component or non-regular file, any segment refused by the shared [secret rule](work-reader.md) (`src/member-secrets.mjs`, one definition with the work/ and shared tools readers); text with a private-key block is refused the same way. `botId` is optional and read-only (default = caller); the project directory comes from the registry, never from the argument.

Protections named: secret exposure (secret-pattern refusal) and wrong target (outside-root, traversal, symlink). Both exit at once: a valid path succeeds on the next call; no lock or retained state. State: none (stateless reads).

Peer work/ tools live in work-reader.md.

Not in this module: `show_image` delivery and aggregator interception (seat-mcp / bellteam-mcp).
