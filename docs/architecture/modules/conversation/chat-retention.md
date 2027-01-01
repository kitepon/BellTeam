# Chat history in the retention run (`chat` owner)

Contract of the run and of the owner port: [data retention](../runtime/data-retention.md) (runtime). This file is conversation's side: `src/chat-retention.mjs`.

Flow: view `conversation_d_chat_retention` in [module.c4](module.c4). A removal tells `MachineStream.forget(botId, seqs, roomIds)`, which drops the rows from memory and sends the timeline SSE.

| Port | Behaviour |
| --- | --- |
| `list({before})` | `<YYYY-MM-DD>` for every whole UTC day before `before` on which any Bot has a removable record; it also indexes the room logs |
| `export(item)` | `<day>.jsonl`: for each Bot `{"bot":id}` and its removable records as stored, then `{"room":id,"row":...}` for each room log line of those records. `proof.hash` (sha256 of those bytes) is set when the stream has been read |
| `remove(item, {proof})` | `gone` (nothing removable), `changed` (bytes differ from `proof`; nothing removed) or `removed` |

**One item is a day of all Bots, not of one Bot.** A removal cuts rows out of whole room logs and reads the direct log, both gigabytes or hundreds of megabytes, so those costs are paid once per day. The room logs are indexed once per run (the seq range of each Bot in each 4 MiB block, extended with what is appended later and remade by a rewrite), so `export` reads only the blocks that hold the item's rows. Reading whole logs inside `export` left the NAS copy idle past rclone's 60 s.

Kept, although past the period: the records of a pending request (in use), the Bot's last record (the next `seq` continues from it) and its last record with `cursor_after` (without it execution would read the whole launch again).

| Where a `remove` is | A new row | After a crash or restart |
| --- | --- | --- |
| not begun (saved answers are marked first, then the rooms, then the Bot's log) | is appended | nothing changed |
| rooms rewritten, log not yet | waits for the write lock while the log is finished | the next run lists the day again; the records are still there and are copied again |
| finished (a second `remove` answers `gone`) | is appended | the removal stays; the first record in the file is the start of the history |

A rewrite copies the file without the lock (it is append-only), then takes `withMachineStreamWriteLock` for the tail and an atomic rename, so writers wait only for the tail. `seq` is never renumbered, so row ids, cursors and page cursors of the remaining rows are unchanged. Direct messages, cards and saved images are not part of this kind.

## The saved answer of a removed turn

A machine seat's final answer is also a saved direct message labelled `stream: true`, which no page draws while the stream row is drawn ([machine-stream.md](machine-stream.md)). The message is kept, so `remove` makes it drawn before its row goes:

- The answer carries no row id. Its row is a `words` row of the same Bot within 15 minutes of it, holding its text or a part of it (the two are written in either order). It is drawn when every such row is gone with this removal; an answer with no such row is drawn when its own day is removed. A row that is kept (the Bot's last record) keeps its answer undrawn until a later run removes it.
- Its id is appended to `logs/direct-messages.moved-answers.jsonl`. `ConversationStore` reads that file with the log, so the Bot page, the full timeline and later room rows draw the saved message at its own time.
- Room reads use the room log only, so the answer is appended there, as the member row, in the rooms that held rows of the removed records.

The direct message itself and the row forms the apps read are unchanged.

Focused test: `test/chat-retention.test.mjs`.

Lines a host stop damaged (zero bytes in front of a record): the writer adds an LF before appending to a file that does not end with one, and every read skips the zeros. Table: [rooms.md](rooms.md#machine-stream-and-retention).
