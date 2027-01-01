# Lighter conversation reads and the 5 s check (design, body-waste-20270102/d3-n102-design)

Base: main 55e410eba. Not implemented. The retention part (D8b) is written after the 06:00 JST figures of bug-body-load-rest-20270101.

## D6: the observer check

Today: the Body calls `observation.poll` on a 5 s timer (`src/application-services.mjs`, `pollConversation`), and each poll starts `throughline observer-check` for all Bots, changed or not.

Before (2027-01-02 00:31 JST, this host, 209 Bot folders, nothing changed): 0.35-0.44 s wall, 0.46-0.52 CPU s, 87 MB peak RSS per check. One project: 0.10 s wall, 0.12 CPU s, so process start is only part of the cost. At one check per ~5.4 s that is about 16,000 checks and 8,000 CPU s a day (about 9% of one core). Not measured in the production server process itself.

Change: poll when a turn may have ended, not on a fixed 5 s.
- A seat row changes (the waiting `pty_list` feed already tells the Body): poll now, and again 5 s and 15 s later, because the Stop hook writes the Throughline record around the turn end.
- A Bot is left `pending` (read deferred): keep 5 s until it settles.
- Otherwise: one poll every 60 s. This covers a missed row change and seats whose feed is down.

Only the timer changes. `SelfTurns.poll`, its cursors and the check contract stay as they are.

Condition before the timer changes (Princess, 2027-01-02): run one short self-started turn per CLI and confirm each makes a row change. 60 s is acceptable only as a rare miss. If a CLI misses it, the quiet poll stays at 15 s (5,760 checks a day) until that is repaired.

App difference: the answer of a turn the CLI started by itself normally arrives as today; if the row change is missed it can be up to 60 s late (today about 5 s).

Limit: with many Bots working all day, rows change all the time and the saving is mostly in quiet hours (quiet: 16,000 → 1,440 checks a day). Not verified: that every short self-started turn produces a row change. The 60 s poll is the bound either way.

Owners: execution (Kiro) gives a second subscriber to the seat row change (today `startSeatFeed` has one); integration (Molly) changes the timer.

## D7: "unchanged" answers for /api/rooms and messages

Today: `GET /api/rooms`, `GET /api/rooms/:id/messages` and `GET /api/bots/:id/messages` always send the whole body with `cache-control: no-store`. `GET /api/bots` already sends a weak ETag, answers 304 and gzips (`sendList`, `src/members/profiles-http.mjs`, F10).

Change: answer these three GETs the same way (body hash as ETag, 304 on `If-None-Match`, gzip when accepted). `sendList` moves to the shared HTTP response module (`src/http-response.mjs`) so conversation does not import members.

Saves: transfer, and the app's parse and redraw. Does not save: the server's reading and building of the body (it is built to be hashed). A read that skips that needs a revision per conversation across direct rows, machine rows and cards; not proposed without a figure that says the read is the cost.

App difference: none for an app that sends no `If-None-Match`. To gain, an app keeps the last body and sends the tag (Apple: `conditional: true`; BellTeam.Core: extend the held member list to these paths). A value is never late: the tag is of the current body.

Conditions agreed with Princess (2027-01-02): `cache-control: no-store` stays; the tag is of the body for exactly that path and query; a request without a tag gets what it gets today. Apps hold only the newest page (no `before`/`after` cursor), so kept bodies stay bounded.

Before (production Body log around 2027-01-02 00:00 JST, all clients together, from Princess): `GET /api/rooms` 73-81 a minute at 77 KB; one open room's messages 229 a minute at 23 KB; about 11 MB a minute. It is a transfer saving, not a cure for app CPU (decoding was a small part in the recording on the Owner's Mac).

App steps after the server is live: Anis (BellTeam.Core: Windows, Linux, Android) and Rapi (Apple).

## D8a: writes per delivery status

The direct log does not repeat the row: a status is a small `delivery-status.v1` line (`src/conversation-writer.mjs`). The room log does: `RoomFanIn` appends the whole row, text included, on every status change. `ConversationWriter.append` fsyncs every record, interim words included.

Changes:
- No room row for the step to `dispatching`. No app draws it differently from `queued` (Apple and BellTeam.Core only count both as unfinished).
- fsync stays for a received message, a delivery status (no-replay rule, durable-receipt.md) and `kind: 'answer'` / `'error'` words. It is dropped for plain interim words and delivery summaries.

Princess confirmed no app draws `dispatching` differently. App difference: a room row stays `queued` until `running`. After a host power cut (not a process restart) the last seconds of plain interim words or a summary line can be gone; the words remain in the CLI's own record.

Before: direct log 643 MB in total. Status and word counts per day: not measured (not readable from this seat).

## D8b: retention

Read in code: `src/chat-retention.mjs` reads every room log for each Bot-day item, once for `export` and again for `remove`. Design waits for the 06:00 JST figures.

## Tests (for the implementation)

Timer: row change polls at once, quiet polls at 60 s, pending keeps 5 s. HTTP: same body → 304, changed → 200 with a new tag. Room: no row on `dispatching`, row on `running`.
