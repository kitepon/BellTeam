# Chat history in the retention run (`chat` owner)

Contract of the run and of the owner port: [data retention](../runtime/data-retention.md) (runtime). This file is conversation's side: `src/chat-retention.mjs`.

Flow: view `conversation_d_chat_retention` in [module.c4](module.c4). A removal tells `MachineStream.forget(botId, seqs, roomIds)`, which drops the rows from memory and sends the timeline SSE.

| Port | Behaviour |
| --- | --- |
| `list({before})` | `<botId>.<YYYY-MM-DD>` for every whole UTC day before `before` that has a removable record |
| `export(item)` | `<day>.jsonl`: the removable records as stored, then `{"room":id,"row":...}` for each room log line of those records. `proof.hash` (sha256 of those bytes) is set when the stream has been read |
| `remove(item, {proof})` | `gone` (nothing removable), `changed` (bytes differ from `proof`; nothing removed) or `removed` |

Kept, although past the period: the records of a pending request (in use), the Bot's last record (the next `seq` continues from it) and its last record with `cursor_after` (without it execution would read the whole launch again).

| State \ event | remove | ingest | crash / restart |
| --- | --- | --- | --- |
| stored | rooms rewritten first, then the Bot's log | appends | stored |
| rooms rewritten, log not | finishing the log | waits for the write lock | next run lists the day again; the records are still there and are copied again |
| removed | `gone` | appends | removed; the first record in the file is the start of the history |

A rewrite copies the file without the lock (it is append-only), then takes `withMachineStreamWriteLock` for the tail and an atomic rename, so writers wait only for the tail. `seq` is never renumbered, so row ids, cursors and page cursors of the remaining rows are unchanged. Direct messages, cards and saved images are not part of this kind.

Focused test: `test/chat-retention.test.mjs`.

Lines a host stop damaged (zero bytes in front of a record): the writer adds an LF before appending to a file that does not end with one, and every read skips the zeros. Table: [rooms.md](rooms.md#machine-stream-and-retention).
