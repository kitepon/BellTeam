# OpenCode parity: clone seats, seat approvals, background run (execution)

Design step `p2-kiro-clones` of plan `opencode-steer-parity-20270102`. Owner: Kiro (execution). Contract: [opencode-seat](../../opencode-seat.md) at `10dafee87` ("Shared, not copied"). Code read on origin/main `62d175178`, aiterm-mcp `4a41688`; measurements on OpenCode 2.7.0, 2027-01-02, against a local stand-in for the Gemini API (no real key, no Google account).

## Verdicts

| Row | Verdict |
| --- | --- |
| Clone seats | Gap. `clone-seats.mjs` `choose()` refuses the name, because a clone launch has no fuel set |
| Seat approvals | Detection and answering are **not** a gap. Only the name and reason text come from a harness list |
| Fork (分身 of `ask_readonly`) | Not an OpenCode gap: every ACP machine seat is refused |
| Background run | Gap in the run. Antigravity has none either (`current-work.md`: not offered), so the exception is a row field with its reason |

### Proof: seat approvals already work for an OpenCode main seat
1. `seat-approvals.mjs` `tick()`: a Bot is a candidate when `pendingApprovals(bot.id)` is not empty, **whatever its harness**; `HARNESSES` only adds working TUI seats.
2. `watchBot()` opens the record from the pending row before it looks at any harness name.
3. `machine-stream.mjs` `ACP_HARNESSES` holds `opencode-machine`; an approval row needs exactly one `allow_once` and one `reject_once` option.
4. OpenCode 2.7.0 sends exactly `once`/`allow_once`, `always`/`allow_always`, `reject`/`reject_once` (read in the shipped binary).
5. Aiterm `opencode-machine` asks for `edit`, `bash`, `opencode_api` unless `auto_approve` (adapter, "Approval").

Not run end to end with a real approval: the live step does it. Left from the list: the card says "opencode が" (no `REASON` entry). The table's display name closes it.

### Proof: fork is no OpenCode difference
`forkInquiry` refuses `opencode` by name **or** any seat with ACP evidence (`seatAcpEvidence`: Antigravity, and Cursor or Grok in machine mode). The name check is replaced by the row's fork reason. Aiterm itself forks only claude-code and codex-cli (`src/core.ts` `FORK_UNSUPPORTED`, ADR 0140), so a Cursor or Grok TUI seat on a terminal is refused there too.

## Facts execution takes from the shared table (p0, sent to Belorta)
Display name; Aiterm launch names (TUI, machine, machine only); takes `fast`; takes `auto_approve` at launch; asks approvals over ACP; needs seat MCP at launch; launch-set function (only OpenCode); screen approval; fork, clone and background run as "supported" or a reason. No list of harness names stays in `clone-seats.mjs`, `seat-approvals.mjs`, `team-background-summary.mjs`, `background-summary-runner.mjs` or the transport maps. Vendor adapters of the background runner stay one function per CLI, chosen by the row.

## Clone seats

### One launch set for main and clone
The main seat builds it in `wakeNow` and in the saved resume; the clone builds its own copy of the other arguments in `CloneSeats.launch`. One function replaces them:

`launchSet(use) -> { args, privateEnv, record }`

| Output | Content |
| --- | --- |
| `args` | machine harness, `fast` or not, `auto_approve` or not, seat MCP (`localSeatMcpArgs`), `allowed_providers` |
| `privateEnv` | the Gemini key for a credit model (`openCodeFuel`), read at each launch |
| `record` | `fuelModel`, `keyRevision`: what "is this seat stale" compares |

Without it a clone would also start with no `bellteam` MCP: `CloneSeats` passes `machine = null` for OpenCode to `localSeatMcpArgs`.

| Point | Behaviour |
| --- | --- |
| First wake | fuel of the running step's model (a fallback step too), before anything is prepared |
| Terminal member | `privateEnv` = `joinPrivateEnv(seat, fuel)`, as the main seat; seat-clones §10 drops OpenCode from "unsupported" |
| Resume of a hibernated row | always the whole set (model, providers, key names), from the row's model; never another provider |
| Row | adds `fuelModel`, `keyRevision`; older rows have none and are never OpenCode |
| Approval and plan modes | `applySavedModes`, already called after a launch |
| Instructions | `append_system_prompt`: Aiterm supports it for OpenCode |

### Before each input
Same function as the main seat's `openCodeBeforeSend`, on the row instead of the launch record.

| Clone state | Behaviour |
| --- | --- |
| turn running | steer into it, no fuel check (needs `i1`/`k1`; until then Aiterm answers busy and the receipt stays queued) |
| idle, credit, switch off | nothing sent; close (hibernate); held |
| idle, credit, key changed | close, then wake with the new key |
| state unknown | nothing sent (existing `CLONE_STATUS_UNKNOWN`) |

### Switch or key changed
`openCodeCreditChanged` also asks `CloneSeats`. `closeIdle` closes a stale row as soon as it is quiet, without the idle time. A busy one finishes its turn first. An unreachable terminal is not counted as closed; the next sweep tries again. Protects: a key the user removed or replaced does not stay in use.

### Failures
| Failure | Answer |
| --- | --- |
| switch off, no key, refused key, sign-in needed (before or at launch) | `CLONE_LAUNCH_HELD_SEAT`: `seat-clones` keeps the task and does not back off; receipts stay queued |
| provider that is no fuel | `CLONE_LAUNCH_FAILED` |
| turn ends with `OPENCODE_API_KEY_PROBLEM` | close the clone process, so the next input takes the saved key |
| quota (`allowance_used`, `quota_used`) | existing `recordCloneLimit` path (shared account, fuel scope) |

`CLONE_LAUNCH_HELD_SEAT` is worded "gemini-web" in the seat-clones contract (Blue): wording only, no code change there. A clone has no conversation row, so the reason of a failed turn is not shown, as for every AI. A tool approval a supervised clone asks has no screen, as for every AI (`clone-seats.md` "Known limit"); it is not changed here.

## Background run

One more adapter in `background-summary-runner.mjs`, in the existing run folder and worker pool.

| Item | Value |
| --- | --- |
| Command | `opencode run --standalone --format json --archived --title bellteam-summary --model <provider/model>[#<effort>]`, material on stdin |
| No tools | `OPENCODE_CONFIG_CONTENT = {"enabled_providers":[provider],"permission":{"*":"deny"}}` |
| Nothing of the server's | `HOME` and `XDG_CONFIG_HOME` in the run folder, empty `cwd`, project config disabled, autoupdate, free models and file watcher off |
| Credit | `GEMINI_API_KEY` in the environment from the `openCode` port; the other key names removed; data folder in the run folder. Switch off: no summary |
| Trial | `XDG_DATA_HOME` = the seat user's real one (the sign-in lives there); no key; the session is deleted on exit (`opencode session delete`) |
| Result | `text` parts, one `step_finish` with `reason: "stop"`, no `error` event; any tool event voids the text |

Measured:

| Check | Result |
| --- | --- |
| Tools sent to the model | default: 11 (`edit` … `execute`); with the deny: no `tools` field at all |
| Material on stdin, `#low` | arrives as the user input; `thinking_level: low` |
| Global `AGENTS.md` | read with the real `HOME`; **not** read with an empty `HOME` and the real data folder |
| `session delete` | removes the session ("Session not found" afterwards) |

Not measured: a trial run with a real Google sign-in (needs an Ultra account); whether `store: false` of the request also covers Google's trial terms. A killed run can leave one trial session in the data folder; Molly's clean-up of old conversation files covers it.

For Mika (p3): the choice list derives from the same field; a trial model sends members' requests and progress under Unpaid Services, so its terms belong next to that choice.

## Order and tests
After `p0` (table) and `k1` (steer). Focused tests: clone launch and resume arguments for both fuels, local and terminal; switch off and key change for a row; held codes; background adapter parse and tool event refusal. The release test opens one OpenCode clone and one supervised approval for real.
