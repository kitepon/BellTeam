# Terminal seat memory for every AI

Design (chart `opencode-shared-20270102/d4-kiro-terminal-memory`). BellTeam's part is built (`src/remote-seats.mjs`). Not built yet: Aiterm part in b6, Throughline part in b7.

## Without the Aiterm part

A terminal seat's turns reach the Bot's startup memory only through `RemoteSeats.forward` ([remote-seat.md](remote-seat.md) C7): `aiterm-transcript-read` → `throughline remote-ingest` → `throughline remote-handoff-context` at the next launch. The server never reads the terminal's own Throughline database.

Aiterm `src/transcript-read.ts` refuses every kind but Claude (`TRANSCRIPT_UNSUPPORTED`). So on a terminal **Codex, Grok, Cursor, Antigravity and OpenCode are all affected**: nothing they say is remembered by the server. (Read from Aiterm `ef0c8a4`, Throughline `ad37252`.)

## One path

The path stays the one Claude uses. Only the reader differs per AI, and it lives in that AI's Aiterm driver. BellTeam passes what the reader returns to Throughline and names no harness.

| Seat on a terminal | Reader (Aiterm driver) | Native record it already reads |
| --- | --- | --- |
| Codex (`codex-machine`) | codex | rollout JSONL |
| Grok (TUI) | grok | `chat_history.jsonl` + `events.jsonl` |
| Cursor (TUI) | cursor | agent transcript JSONL |
| Antigravity, OpenCode, and any ACP machine seat | acp-seat (one reader) | ACP stream |
| Claude | unchanged | raw JSONL lines |

## Aiterm (b6, Elegg)

`aiterm-transcript-read` serves every agent kind through the driver's reader; no kind check in `transcript-read.ts`.

- Claude: output unchanged (`aiterm.transcript-read.v1`).
- Every other kind returns completed turns:

  ```json
  {"schema":"aiterm.transcript-turns.v1",
   "turns":[{"turnNumber":3,"user":"…","assistant":"…","completedAt":"2027-01-02T03:04:05Z"}],
   "cursor":{"conversationId":"…","offset":3},
   "more":false}
  ```

- Input flags stay `--cursor-session ID --offset N`. `ID` widens to `[A-Za-z0-9._-]{1,128}` (OpenCode ids are not UUIDs). `offset` is the last `turnNumber` already returned. A different `ID` starts from the beginning, as today.
- `conversationId` is the scope inside which a `turnNumber` is never reused or renumbered, across re-reads, resume and compaction. The driver chooses it. An ACP stream belongs to one launch, so its scope must include the launch.
- Only turns that ended with an answer. Numbers may have gaps.
- `user`: the text that was submitted, without harness or Aiterm wrappers (Cursor's and Codex's launch marker, Grok's `<user_query>`), mid-turn messages included. `assistant`: the final answer, by the rule each driver already uses for `agent_transcript`.
- `completedAt` is omitted when the native record has no time (Cursor).
- A page holds at least one turn; `more` says whether to read again.
- ACP: the stream does not hold the prompt text today, and the launch prompt's file is deleted once read. The host must record each prompt's text, the first one included.

## Throughline (b7, Liveryn)

`remote-ingest` (same `--fork` / `--clone` forms) also accepts turns:

```json
{"botId":"…","sessionName":"…","launchId":"…","conversationId":"…","turns":[…],"cursor":{"conversationId":"…","offset":3}}
```

- Stored in the same per-Bot store, one session per `(botId, conversationId)`, so `remote-handoff-context` needs no change.
- Replaying a turn is a no-op. The same `turnNumber` with other text replaces it, as the Claude path does; BellTeam replays from the start after a restart and must never get stuck.
- Answers `{status:"ready", ackedCursor: cursor}`.
- A missing `completedAt` takes the ingest time, and a replay does not move it.
- These turns carry text only: no tool detail (L3) for non-Claude terminal seats. Which host writes their L1 summaries is Throughline's choice.

## BellTeam

In `src/remote-seats.mjs` only:

- `transcript(seat)`: `--cursor-session` is `cursor.claudeSessionId ?? cursor.conversationId`, sent only when it is a non-empty string and `offset` a safe integer.
- `forwardPages`: read `entries` or `turns` and send whichever came, with its `cursor`; `more: false` ends the pass. No harness name.
- Main, clone and fork seats use the same code.
- Test: one completed terminal turn of each reader kind reaches `remote-handoff-context`. This includes that the turn's wait really passes through `RemoteSeats.waitProcess` or the fork's `forward`.

## Order

Any order is safe. A terminal with an older Aiterm answers `TRANSCRIPT_UNSUPPORTED` and behaves as today; an older BellTeam ignores a turns result.

## Rejected

Storing on the server what BellTeam delivered and what came back. It misses turns the seat starts itself and anything typed at the terminal.
