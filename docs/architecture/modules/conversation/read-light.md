# Lighter conversation reads and the 5 s check (design, body-waste-20270102/d3-n102-design)

Audited (a1-eternity-audit, CONDITIONAL_PASS; Trony's ruling is on k3-n102-code and k1-molly-code). D7 and D8 are implemented; D6 is in k1 (Molly), not built here; D7b is Bell's, in its own PR. Retention is not part of this design (Trony, 2027-01-02): it is internal, needs no audit, and is taken up with its figures in `bug-body-load-rest-20270101/r1-trony-judge`.

## D6: the observer check

Ruled after the audit (2027-01-02): built in k1 (Molly), woken by the existing `transport.watchCurrentTurn` instead of a new row-change port. The text below is the design as audited.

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

Change: answer these three GETs the same way (body hash as ETag, 304 on `If-None-Match`, gzip when accepted). `sendList` lives in the shared HTTP response module (`src/http-response.mjs`) so conversation does not import members. It keeps 16 gzip bodies, only of newest pages (no `before`/`after`/`ids`) up to 512 KiB; `If-None-Match` is one tag, as both apps send it.

Saves: transfer, and the app's parse and redraw. Does not save: the server's reading and building of the body (it is built to be hashed). A read that skips that needs a revision per conversation across direct rows, machine rows and cards; not proposed without a figure that says the read is the cost.

App difference: none for an app that sends no `If-None-Match`. To gain, an app keeps the last body and sends the tag (Apple: `conditional: true`; BellTeam.Core: extend the held member list to these paths). A value is never late: the tag is of the current body.

Conditions agreed with Princess (2027-01-02): `cache-control: no-store` stays; the tag is of the body for exactly that path and query; a request without a tag gets what it gets today. Apps hold only the newest page (no `before`/`after` cursor), so kept bodies stay bounded.

Before (production Body log around 2027-01-02 00:00 JST, all clients together, from Princess): `GET /api/rooms` 73-81 a minute at 77 KB; one open room's messages 229 a minute at 23 KB; about 11 MB a minute. It is a transfer saving, not a cure for app CPU (decoding was a small part in the recording on the Owner's Mac).

App steps after the server is live: Anis (BellTeam.Core: Windows, Linux, Android) and Rapi (Apple).

## D7b: one read for the held unfinished rows (`ids`)

Written by Bell (Trony ruling 2027-01-02); N102's four conditions are in. Not implemented.

Today (machine-stream.md "Held unfinished rows are re-read"): on every refresh an app reads `?limit=10` and `?after=<last held id>`, and then one `?limit=10&before=<successor>` page for each held row that is unfinished (`delivery` or any `deliveries[].delivery` is `queued`, `dispatching`, `running`, `steered` or `unknown`) and that neither read returned. The rule expected "usually none or one".

Before (Owner's server, 2027-01-02 01:00 JST, build 2f6a8a840, read log of 5 minutes and one read of the room): `GET /api/rooms/room-6d9a1bb0/messages` 1803 reads = 6.0 a second at 86 ms mean, against 0.63 `/queue` reads a second, so 9.5 message reads per refresh. In that room the newest 1000 rows cover about 10 minutes (machine rows), and 5 peer rows with delivery `running` lay 47, 332, 358, 411 and 567 rows behind the newest: members working on a peer message for minutes. Each refresh of each device was 2 + 5 reads. The count grows with the members working at once in one room and never ends for a row that stays `unknown`.

Change: one read returns all of them.

Request: `GET /api/rooms/:id/messages?ids=<id>&ids=<id>...` and `GET /api/bots/:id/messages?ids=...` (the parameter is repeated once per id, so no id needs a separator rule). For a Bot, `seat` keeps its meaning. `ids` is not combined with `limit`, `before`, `after`, `before_at` or `after_at`; such a request is refused with `400 {"error":"CONVERSATION_REQUEST_INVALID"}`, as an invalid page query is today.

Bound: 1 to 50 ids. More than 50 is refused the same way (not cut silently). An empty or over-long id is refused the same way. A client with more than 50 such rows sends them in requests of at most 50, newest rows first.

Answer: `200 {"items": [...], "by_ids": true}`.
- `items`: each found row in exactly the item shape the page gives for it now (same projection, same latest delivery status), oldest first.
- No `has_more`, no `remaining_before`: the answer has no cursor meaning and a client reads neither from it.
- An id that is not a saved message row of this conversation is simply absent: a row that is gone (history replaced, retention), an id of another conversation, a card or a machine row (those carry no delivery and are never asked for). No error, no marker per id. The client leaves the held row it asked about as it is.

Access: the check of the page for the same path, unchanged (`history.page`: the room exists and, for a Bot actor, it is a member; `404 ROOM_NOT_FOUND` as today; the same for a Bot's conversation). Ids are looked up only in the log the path names, so a row of another conversation cannot be read by guessing its id.

Server work: one child call. The rows come from the index the page already uses (history-store.md `TimelineIndex`: position by id, latest status folded in), one lookup per id. No page is cut, no card source and no machine stream is read for it, and there is no read per id inside the server.

How a client tells an old server: a server without this change ignores `ids` and answers the newest page, which has no `by_ids`. A client that gets an answer without `by_ids: true` uses none of its rows for this purpose, does today's reads (steps 2 to 4 of the rule) in that refresh, and keeps doing so without asking `ids` again until its event stream connects anew (`ready`), which is also when a swapped server is met.

Client rule (replaces steps 2 to 4; step 1 and the base reads stay):
1. After merging `?limit=10` and `?after=`, take each held server row that is unfinished and that neither read returned. None: no further read.
2. Read them with `ids` (requests of at most 50).
3. With `by_ids: true`: replace each held row that came back, by id. Nothing is inserted, nothing counts as a new message, and `has_more`, the older-page cursor, the scroll position and the unread mark do not change. A row that did not come back stays as held.
4. A failed read changes nothing and shows no conversation error; the next refresh asks again.

Kept from today's rule (Princess for all apps, 2027-01-02, agreed): the answer is dropped when the conversation, seat tab, server or sign-in changed while it was read, or while a send waits for its answer. Rows are replaced in the held list as it is when the answer arrives, not in a copy taken before the read (an older page may have arrived meanwhile). Each app keeps its existing unfinished test; a local echo is never asked for.

Cost after: 3 reads per refresh with such rows (2 without), whatever their number up to 50.

App differences:
- A finished state of an old row arrives as fast as today.
- Today's extra pages also insert rows the app does not hold when they happen to lie next to an unfinished row. That side effect ends. Rows enter the held list as before through `?after=`, the first page and the older pages. Princess: losing it is fine, because `?after=` with a known id is not capped and leaves no gap. Can a row be saved with an `at` older than rows already served, further back than the newest 10? Yes (N102, read in code, not reproduced, frequency not measured): a clone seat's word keeps its own time however late it is saved (`recordCloneTurn`, `src/durable-message-receipts.mjs`); a room log gets a row with its old time when a status changes on a row from before the member joined (`src/room-fan-in.mjs`), and retention appends moved answers with their own time (`src/chat-retention.mjs`). Rows stamped at receipt or ingest are not such a case. `?after=` does not bring them; an app gets them on its next first page or older page. A gap of its own repair, outside this change.
- An unfinished row that the server no longer lists is asked for on every refresh and never answered; that is one id in the one read (today: up to a walk of pages).

D7's tag applies to this query as to any other of the path; apps need not keep its body.

Steps and owners (Trony): server part (conversation) and Apple by Bell, N102 reviews the server, Rapi the Apple part; BellTeam.Core (Windows, Linux, Android) by Anis. The order of app and server does not matter: a new app on an old server keeps today's reads.

Inside the server the order does matter: `history.page` checks its request keys exactly (`src/conversation/requests.mjs`), so a conversation child without this change refuses `ids`. The child is released first, or in the same swap as the Body; rollback is Body first.

## D8: writes per delivery status

The direct log does not repeat the row: a status is a small `delivery-status.v1` line (`src/conversation-writer.mjs`). The room log does: `RoomFanIn` appends the whole row, text included, on every status change. `ConversationWriter.append` fsyncs every record, interim words included.

Changes:
- No room row for the step to `dispatching`. No app draws it differently from `queued` (Apple and BellTeam.Core only count both as unfinished).
- fsync stays for a received message, a delivery status (no-replay rule, durable-receipt.md) and `kind: 'answer'` / `'error'` words. It is dropped for plain interim words and delivery summaries.

Princess confirmed no app draws `dispatching` differently. App difference: a room row stays `queued` until `running`. After a host power cut (not a process restart) the last seconds of plain interim words or a summary line can be gone; the words remain in the CLI's own record.

Before: direct log 643 MB in total. Status and word counts per day: not measured (not readable from this seat).

## Tests (for the implementation)

Timer: row change polls at once, quiet polls at 60 s, pending keeps 5 s. HTTP: same body → 304, changed → 200 with a new tag. Room: no row on `dispatching`, row on `running`. `ids`: found rows in item shape with `by_ids`, a missing or foreign id absent, 51 ids and `ids` with a cursor refused, the page's access check; app: one read for many unfinished rows, fallback to today's reads when `by_ids` is absent and no second `ids` until `ready`.
