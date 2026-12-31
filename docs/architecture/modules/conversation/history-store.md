# The direct-message store holds an index, the file is the log (mem-conversation-store)

Connects to [log-append](log-append.md) (who writes the log), [durable-receipt](durable-receipt.md) (what is dispatched from it) and [flow](flow.md). Owner: conversation / history (N102).

## Why

Production 2026-11-26 10:47 JST (heap snapshot of the conversation module, Z202): JS heap 405 MB, 316 MB of it strings, all of it the parsed `logs/direct-messages.jsonl` (309 MB). `ConversationStore.snapshot()` kept every record, and `entries()` kept a second list of them with the status applied. Message bodies were 214 MB (7,838 copies of one auto-run notice, 1,196 of a BugHub notice, the Bot role text re-sent per message); 2.5 M short strings (timestamps, Bot ids, schema names) were 102 MB. The parent body holds the same store (`DurableMessageReceipts` creates one for `onLogCorruption` / `machineRow`, and its `timelineView` serves the Owner reads), so the body carries a second copy of the same size. The log only grows.

## What stays in memory, what is read from the file

| Kept (per record, one `Ref`) | Read from the file when asked |
| --- | --- |
| `schema`, `id` (delivery id, or the words id), `at`, `from`, `target`, `bot`, `stream`, `durable`, first `delivery`, `interest` (fork inquiry or relay), `fromClone` / `toClone` (the clone id of `from_seat` / `to_seat`, for the `seat` filter of [clone-chat.md](clone-chat.md#log-filter-seat)), byte `off` and `len`. Repeated strings (ids, schema, state) are one string each. | the body of a record: `message`, `text`, identities, image / file assets, tracking, `origin`, ... |
| the latest status per delivery: `delivery`, `delivery_error`, `delivery_tracking`, `steered` (a status record is not kept as a row) | |
| the maps `byDelivery` (id → Refs), `byBot` (Bot → Refs), `interims` (Bot + words id → Ref) | |
| per Bot a `TimelineIndex` of Refs: key, `at`, `id` only | the row drawn from a Ref (`display`): the page, a cursor row, the newest row. The last 256 rows drawn per Bot stay; a status change drops the row's drawn copy (`touch`) |
| | a body is read with `readSync` on one descriptor per file generation; the last 2048 parsed bodies are kept (LRU) |

A body that no longer matches its Ref (`delivery_id` / `id` or `at` differ, short read) is `MESSAGE_LOG_INVALID` for that request. The next `snapshot()` sees the replaced or shortened file (inode, size, mtime/ctime as before) and rebuilds the index from the new file. The old descriptor is closed a minute after its state is dropped, so a request that still holds the old state can finish.

```mermaid
flowchart LR
  Log[("direct-messages.jsonl (the log, unchanged, append only)")] -->|"readAppended: 8 MB of whole lines at a time"| Parse["parse a chunk: records with offset and length"]
  Parse -->|"direct / words record"| Ref["Ref: small fixed fields + off/len"]
  Parse -->|"status record"| Status["latest status per delivery"]
  Ref --> Maps["byDelivery / byBot / interims / entries"]
  Ref --> Index["per-Bot TimelineIndex (Ref, at, id)"]
  Maps -->|"byId / durableOf / durableQueued / turnEntries / forkEntries / quote / forward / anchor"| Narrow["load(Ref): readSync + JSON.parse, LRU of bodies"]
  Index -->|"page, cursor, newest row, timeline()"| Draw["display(load(Ref), status) = row, last 256 kept"]
  Narrow --> Log
  Draw --> Log
```

## Reads and who uses them

| Method | Returns | Used by |
| --- | --- | --- |
| `timelineView(botId)` / `timelineViews(ids)` | a lazy `TimelineIndex`: `length`, `at(i)`, `indexOfId`, `get(key)` read the row from the file on demand | history page (`conversationHistoryPage`), recent, the parent's Owner reads |
| `timeline(botId)` | every row of the Bot in log order, drawn for this call and not kept | the MCP list tool, the user-rules update (a whole-history call; its cost is the Bot's history, not resident memory) |
| `byId(deliveryId)` | the direct rows of one delivery id with status | fork refusal settle, resume / close of a delivery, `runSaved` |
| `durableOf(deliveryId)`, `durableQueued()` | the durable rows of one id; every durable row still `queued` (status read from the map, only those bodies loaded). A bad line is reported and does not stop them (see below); they never read the unterminated preview | `runSaved`, `pending` |
| `turnEntries(botId, from, to)` | the Bot's rows whose `at` is in the range (index scan, bodies of the matches only) | turn reports |
| `forkEntries()` | rows flagged `interest` | the first fork sweep of a process |
| `records()`, `entries()`, `durableReceipts()` | the whole log with bodies, for this call only | tests and tools; no per-message production path calls them |

No public input, output, message id, status or ordering changes. The one visible change is cost: a page returns rows by reading them, so an `after` cursor that spans thousands of rows reads that many records (about 30 microseconds each, from the page cache) instead of copying cached items.

## Chunked first read

`readAppended` read `size - offset` bytes into one buffer (309 MB at the first read). It now reads 8 MB at a time, cuts at the last LF, applies the whole lines, and goes on; a line longer than the chunk makes the chunk double. The unterminated tail is the preview as before (display only, never execution authority); `changed` is raised once for the whole read.

## Measured (store-bench, synthetic 631 MB log of 331 k records)

| | main | this change |
| --- | --- | --- |
| heapUsed after the first full snapshot and gc | 520 MB | 100 MB |
| rss | 679 MB | 278 MB |
| first snapshot | 1.46 s | 1.32 s |
| 100 newest rows of a Bot | 0.1 ms | 1.0 ms |
| `pending()` | 48 ms | 11 ms |

The production log is half that size, so the module's 405 MB heap should fall to about 50 MB; the same file change applies to the parent body's store.

## Checkpoint (F31, Jiz phase 2)

Production 2026-12-06: 603,003 records, 385 MB (129,059 direct, 331,855 status, 139,531 interim words, 2,558 summaries); a start read all of it (about 1.7 s on the 603k-record synthetic log below, more with production's longer bodies) in both the conversation module and the body.

`direct-messages.index.json` (next to the log; `conversation-index-checkpoint.mjs`) is a cache of the index (schema `bellteam.direct-index.v2`; any other schema is ignored and the log is read in full): the Ref fields of every record before `offset`, the latest status and first summary per delivery, the bad lines found, `lines`, the log's inode and the sha-256 of the 64 KiB just before `offset`. It carries no message body and is never the truth.

```mermaid
flowchart LR
  Start["a process reads the log (first read or after a reset)"] --> Load{"checkpoint: same inode, offset within the file, same 64 KiB before offset, well formed?"}
  Load -->|"yes"| Restore["Refs, statuses, summaries, bad-line diagnostics from the checkpoint (no parsing of the old records)"]
  Load -->|"no / unreadable / absent"| Full["read the whole log, as before"]
  Restore --> Tail["read the lines after offset in 8 MB chunks"]
  Full --> Tail
  Tail --> Maybe{"log >= 32 MiB and 64 MiB past the last checkpoint?"}
  Maybe -->|"yes"| Write["write a new checkpoint in the background: slices, a turn between them, temporary file, fsync, rename"]
  Maybe -->|"no"| Done["serve reads"]
  Write --> Done
```

- Any doubt means "no checkpoint": the log is read in full. A failed or interrupted write leaves the old file and costs only the next start's time; nothing waits for it and nothing is refused because of it, so the cache is not a guard.
- Bad lines found before the offset are stored and reported again to `onCorruption`.
- The conversation module and the body each keep their own index (two processes) and may write the same file; each write is a whole file renamed into place, valid for its own offset.
- The log is not truncated, rewritten or rotated; no reader or writer contract changes. Both stores need the checkpoint of their process only through the file system.

Measured (603k-record synthetic log, 225 MB, 301k Refs; first read of one Bot's view, this host): **1,692 ms -> 1,354 ms** from cheaper index building alone (no array and Set per record, no second NUL scan, no change work on a first read), **-> about 700-780 ms** with a checkpoint (40.7 MB). Heap is unchanged (about 175 MB per process): the index still holds one Ref per record. It grows with the log, about 1.2 us per record to start with a checkpoint; a bound on memory and start time needs the log split into sealed segments, which changes the writer (Molly's) and is not part of this change.

## Self-exit of the guard

The only refusal is `MESSAGE_LOG_INVALID` from a body that moved, and it leaves by itself on the next `snapshot()`: a replaced / shortened file resets the index.

A bad line refuses nothing (removed 2026-12-30: one line kept `durableQueued` / `durableOf` refusing for every Bot, across restarts, with no self-exit). What the refusal was for, not sending a message twice, holds without it: every append, the `dispatching` claim included, is fsynced before dispatch begins, so the zeros of a host stop cannot hide a claim. The writer adds an LF before a record when the file does not end with one, so a crash fragment stays alone on its line and the next good row is read ([log-append.md](log-append.md)); the reader does not restore a row joined by other damage.

## list_messages peer and since (2026-12-17, t02a D2)

`list_messages` takes optional `peer` (a Bot id or name as `resolveBotTarget` accepts, or `user`, which covers Owner rows and interim words) and `since` (ISO time; rows at or after it). `list_room_messages` takes `since` and `peer` (a member id, or `user` for Owner rows). The filters read only in-memory index nodes (direct: Ref `from`/`target`/`at`; room: Ref `peer`/`at`, `peer` set from the row when the room log line is indexed): zero body I/O for a row that is not returned. `before` is a row id of the full sequence; `has_more` is true when a further matching row exists before the page, so both work over the filtered sequence. An unknown `before` gives an empty page.

## Room reads that stay in the child (Stage-4 F3, Eternity audit 2026-12-26: conditional pass, conditions folded in)

Problem: `list_room_messages` and a forward from a room asked the child for every room row (`history.listRoomMessages`), then kept one page or one row (300k rows: `Invalid string length`). Two new shapes of the existing `history.page` method (same authority, same history stream, same room authorisation and `rooms.refresh` as `kind:'rooms'`; `cards` is `[]`):

| `kind` | `query` (every value string or null) | Child work | Reply (one stream element) | Parent use |
| --- | --- | --- | --- | --- |
| `room-list` | `{limit, before, since, peer}` (`limit` `"1"`..`"500"`; `null` = omitted, default 100) | `newestPage` over the room index (moved unchanged from the MCP tool to `timeline-index.mjs`) | `{items:[{source:0,item}], has_more}` | `list_room_messages` |
| `room-source` | `{id}` (message id, 1..200, no NUL) | `RoomRegistry.forwardSource(roomId, id)` (one row drawn) | `{items:[{source:0,item: source}] or [], has_more:false}` | forward from a room |

```mermaid
flowchart LR
  Tool["MCP list_room_messages (parent): membership check, peer name -> id"] -->|"history.page room-list"| Child["conversation child: authorise room, rooms.refresh"]
  Fwd["parent forwardSource (application-services, integration owner)"] -->|"history.page room-source"| Child
  Child --> Index["RoomTimeline index (Ref off/len/at/id/peer)"]
  Index -->|"read returned rows only"| Log["room timeline log"]
  Child -->|"at most one page / one row"| Tool
  Child --> Fwd
```

- Unchanged: tool arguments and result, default 100 / max 500, membership check in the tool and in the child. `history.listRoomMessages` stays for the full read (export). An assembly without a conversation child (no `store.messagePage`) keeps the in-process view.
- Forward changes in one point: the parent today applies `roomForwardSource` to the raw row, so a row without `sender` (the Owner's own row) is not found; `RoomRegistry.forwardSource` (the port [forward.md](forward.md) names, already used by the child) names it `user`. `RoomTimeline.source` carries the row's images (drawn rows say `imageAsset(s)`), `file_assets` (so a file forward is refused `FILE_NOT_SUPPORTED`) and `origin` (a forward of a forward keeps the original author and drops the earlier comment), names the peer as the sender of a received peer row, and refuses cards, status rows and folded tool lines. The parent's no-child fallback uses the same `rooms.forwardSource`.
- Both kinds require a room id and `cards: []`, their `query` keys are closed, and `rooms.refresh` runs before the room authorisation.
- Failure: an unknown room or a non-member is refused as for `kind:'rooms'`; a bad `since` is refused by the tool before the call; a forward lookup failure stays `FORWARD_SOURCE_NOT_FOUND`. No state is added or persisted (`Ref.peer` is rebuilt with the index), so there is no new state transition. An old child refuses the new `kind` (`CONVERSATION_REQUEST_INVALID`): the conversation module goes live with, or before, the body that calls it.
- Limit: this change does not alter the first read of a room after a child start; that is bounded by the room log index checkpoint ([rooms.md](rooms.md#room-log-index-checkpoint-bug-6c872f8d486f-r5-design-eternity-audit-conditional_pass-at-a616e773-findings-1-6-folded-in)).

## Late rows and the acknowledgement limit (2026-12-30)

A room log is appended by both the Body and the child, so a row older than the newest one is normal. `TimelineIndex` orders and numbers only from the earliest position a change can reach (`set` and `setMany` share that path); rebuilding the whole id map per late row blocked the child past the Body's 5 s acknowledgement limit on a 620 k-row room. The limit is unchanged.

The child and the Body each write one `BellTeam loop stall:` line when their event loop stands still for 500 ms or more (start, ms, thread CPU and run-queue wait, GC, the calls started last; the Body's side is in [integration](../integration/README.md#body-loop-stall-line-bug-332bfe76b23b-r2-2026-12-30)). The line is written one timer tick after the stall, because GC entries arrive after the pause; a failed `/proc` read leaves the CPU fields empty. Module: `src/loop-stall-log.mjs` (`watchLoopStalls`, `noteOperation`).

```mermaid
flowchart LR
  Entry["conversation-entry"] --> Watch["watchLoopStalls (100 ms timer)"]
  Dispatch["dispatcher.execute"] --> Note["noteOperation"] --> Watch
  Watch -->|"stall >= 500 ms"| Log["stderr line"]
```

Line format (both processes): the module stderr record masks quoted text, redacts runs of 40 or more `[A-Za-z0-9+=_-]` and cuts at 300 characters ([module-process.md](../runtime/module-process.md) ML02, unchanged), so the line has no quotes and no JSON:

```
BellTeam loop stall: process=conversation start=2026-12-30T09:54:38.123Z ms=663 cpuMs=700 runqueueMs=38 gcMs=0 ops=room.post,history.page:room-6d9a1bb0
```

- Fields in this order; a time that cannot be read is `-`. `ms` is the time beyond the 100 ms timer interval, so the end is `start` + `ms` + 100 ms.
- `ops` is last and newest first, `method` or `method:id`, joined by commas, so the 300-character cut drops only the oldest calls. `:` and `,` end a token, so a method, a Bot or room id or a UUID stays readable; an id of 40 or more such characters is redacted.

### Memory wait or blocking call

A stall with little CPU and no run-queue wait (`ms=7977 cpuMs=70 runqueueMs=0`, 2026-12-31 10:24 JST) does not say whether the thread waited for memory or sat in a synchronous call. Two answers are added to the same line: what the thread waited on (kernel counters) and which noted call ran (names). Log only: no behaviour, limit, guard or stored state changes.

```mermaid
flowchart LR
  Sync["synchronous call in any module"] -->|"timeOperation(name, fn)"| Rec["loop-stall-log: per-process memory"]
  Async["awaited operation"] -->|"beginOperation(name) / end()"| Rec
  Dispatch["conversation dispatcher.execute"] -->|"noteOperation (unchanged)"| Rec
  Watch["watchLoopStalls (100 ms timer)"] -->|"delta per tick"| Kernel["/proc/thread-self/schedstat, stat, io; /sys/fs/cgroup/memory.pressure"]
  Watch --> Rec
  Watch -->|"stall >= 500 ms"| Log["stderr line"]
```

| Port `loop-stall-log` (provider: conversation) | Users | Input -> output | State owner | Failure |
|---|---|---|---|---|
| `watchLoopStalls({processName})` | integration (Body), conversation child; next members and diagnostics children | process name -> stop function | the watcher's unref'd timer and GC observer | an unreadable kernel file leaves only its own fields `-` |
| `noteOperation(method, params)` | conversation dispatcher | call -> nothing | last 8 calls started | none |
| `timeOperation(name, fn)` (new) | any module, through this port, around one synchronous call | `fn` -> what `fn` returns; a throw passes through | ms per name since the previous tick | adds no failure of its own |
| `beginOperation(name)` (new) | any module, around awaited work, `end()` in `finally` | name -> `end()` | open set; entries ended since the previous tick (kept only while a watcher runs) | an operation that never ends stays listed as running |

A `timeOperation` / `beginOperation` name is a fixed literal under 40 characters without spaces, `,`, `:` or quotes (`process-waits.save`): no id, path or argument; another character is written as `_`. `noteOperation` is not checked. `sync` and `running` are collected only while a watcher runs. Every field but `gcMs` is taken on the stalled tick.

Line format:

```
BellTeam loop stall: process=body start=2026-12-31T01:24:04.055Z ms=7977 cpuMs=70 runqueueMs=0 gcMs=6 majflt=5120 ioKb=20480/0 memMs=7600/900 sync=seat.spawn:7900 running=accounts.list:8010+ ops=
```

The values above are invented to show the shape.

| Field | Source, per tick difference | Scope |
|---|---|---|
| `majflt` | major page faults, `/proc/thread-self/stat` | this thread |
| `ioKb=read/write` | `read_bytes` / `write_bytes`, `/proc/thread-self/io` | this thread; page-cache hits are not counted, swap-in reads of its faults are (kernel 7.0 `submit_bio`, swap files without zswap). Bytes / 1024 |
| `memMs=some/full` | `total` of the two lines of `/sys/fs/cgroup/memory.pressure` (µs / 1000) | the whole cgroup, not this thread |
| `sync=name:ms` | `timeOperation`, summed per name, longest first, at most 3 | this process |
| `running=name:ms` | `beginOperation` entries begun no later than one interval after the previous tick and open since then; age, `+` if still open; longest first, at most 3 | this process |

- A synchronous call that blocked the loop has returned before the timer runs, so it is in `sync=` with a time near `ms`. A call that is not wrapped is not named; `running=` then shows what was in flight.
- `sync` and `running` are left out when empty. Fields up to `memMs` are under 200 characters, so the 300-character cut keeps them and the first `sync` entry; it drops from the end (`ops` first).
- Each kernel file is read on its own, before and after. Unreadable (not Linux, no cgroup v2, permission): `cpuMs=- runqueueMs=-`, `majflt=-`, `ioKb=-/-` or `memMs=-/-`. `sync`, `running` and `ops` work everywhere.
- Measured in a Bot seat container (kernel 7.0.0-56): reading `stat`, `io` and `memory.pressure` takes about 30 µs per tick.
- Nothing is persisted. A stop before the next tick loses the pending line, as now.

Reading a line with low `cpuMs` and `runqueueMs`:

| Seen | Meaning |
|---|---|
| `majflt` high | the thread waited for pages from swap or a file |
| `majflt` low, `memMs` near `ms` | memory pressure in the cgroup at that time; reclaim is likely, not proven for this thread |
| `majflt` low, `memMs` low, `ioKb` above zero | file I/O by this thread |
| all low | another wait in a synchronous call (lock, pipe, child process) |

`sync=` says where the thread was; the counters say why it waited there. Both can be true at once.
