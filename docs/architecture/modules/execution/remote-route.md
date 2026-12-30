# Remote seat route carried by BellTeam (a532b2 stage 2, 2026-11-23)

Owner: execution (Kiro). Ruling: Tronie 2026-11-23, option B: BellTeam carries `remote`; Aiterm keeps no session map for it. Stage 2 ships in the SAME body train as stage 3 ([seat-view-shadow.md](seat-view-shadow.md)), all three terminals switch in that one train with a per-terminal fallback to the old `terminal` route (no one-terminal-at-a-time rollout); Centi's lab runs on that train. Related: terminals README "Terminals on Aiterm's generic remote surface" and "Stage 3" (Crust: `target()` returns `remote` + `forward` beside `terminal`; `remoteFor(terminalId)` for the route table), [remote-seat.md](remote-seat.md), [aiterm-boundary-move.md](aiterm-boundary-move.md) row 2. Aiterm side (Elegg, 0.70.111): `agent_launch` with `remote` + `remote.ssh` takes the final `mcp_config` unchanged (no seat-URL rewrite, no D->P mapping), private values travel on the private line (`env_vars`, plain headers), the remote Aiterm must be at the harness minimum and, for post_launch, 0.70.100; there is no session map for `remote`, so every later call carries the same `remote`; `ensure_forward` is called again to keep the route; `agent_stop` takes an optional `remote` for every listed id.

## Function and data flow

```mermaid
flowchart LR
  subgraph TERM["terminals (Crust)"]
    TGT["connection.target(): terminal + (remote, forward) when switched and every condition holds"]
    RF["connection.remoteFor(terminalId): remote, forward, revision | reason"]
  end
  subgraph EXE["execution (BellTeam)"]
    PREP["RemoteSeats.prepare: ensure_forward first, seat URLs with P, args remote (else terminal)"]
    LREC["launch record (D5) per session: target, route 'remote' | 'terminal'"]
    TABLE["route table: session -> {remote, forward, revision}"]
    CALL["AitermClient.call: injects remote into every call that names a session in the table"]
    VIEW["seat view read: one pty_list for local and terminal-bound seats, plus one pty_list({remote, include}) per switched terminal"]
    KEEP["forward keeper refresh: ensure_forward again for every terminal that has a remote seat"]
  end
  subgraph AT["Aiterm (stateless about routes)"]
    ENS["ensure_forward{id, to:127.0.0.1:D} -> P, ready_at"]
    LAUNCH["agent_launch remote + ssh + mcp_config unchanged + env_vars"]
    TOOLS["pty_*, agent_wait, agent_configure, agent_stop, stream_*, image_read with remote; agent_goal by session only"]
  end
  TGT --> PREP
  PREP -->|id = binding ref| ENS
  ENS -->|P| PREP
  PREP -->|explicit route for launch and collision observation| LAUNCH
  LAUNCH -->|confirmed launch or verified reuse| LREC
  LREC --> TABLE
  RF -->|after a body restart or a revision change| TABLE
  TABLE --> CALL
  CALL --> TOOLS
  TABLE --> VIEW
  VIEW --> TOOLS
  TICK["keeper timer of the engine, 5 s"] --> KEEP
  TABLE --> KEEP
  KEEP --> ENS
  PREP -.->|ensure_forward failed: terminal alone, same id, same keeper, same P| LAUNCH
```

## Rules

| Item | Contract |
| --- | --- |
| Who is in the table | A seat whose launch record says `route: 'remote'` is addressed through the table. A seat launched on `terminal` normally uses Aiterm's binding map until its next launch. After `SESSION_EXISTS`, the delivery wake may restore explicit addressing to the same terminal and directory when the recorded binding and live managed seat agree. This changes the route BellTeam uses for calls and keeps the seat's original launch time and credentials. See [Delivery wake finds an existing remote seat](remote-seat.md#delivery-wake-finds-an-existing-remote-seat). |
| Route during wake | The main-seat wake holds the prepared route outside the shared table. Launch, collision observation, and recovery close can address that route explicitly. A confirmed launch or accepted reuse publishes it. A refused or unconfirmed reuse after `SESSION_EXISTS` leaves the old session and terminal routes in place. Other issued launch errors retain the existing recovery path. |
| Launch | `prepare` takes `target()`. With `remote` present: `ensure_forward({id: forward.id, remote, to: {host: '127.0.0.1', port: D}})` (`remote` on every call, the keeper's once-a-minute call included: an id that is not a terminal binding's ref, as the module agent's `module-<terminalId>`, is known to Aiterm only through it) (D = `remoteSeatPort`), writes the seat URLs `http://127.0.0.1:P/api/seat-mcp...` itself, keeps headers as `${NAME}` templates with values on the private line (`env_vars` names), adds nothing to the names for P (the former `AITERM_SEAT_FORWARD_PORT`, whose only reader was the host door's post_launch, is removed after the door went in Z228; Tronie 2026-11-28), and passes `remote` (no `terminal`). `ensure_forward` failed: this launch uses `terminal` as today (same id, same keeper, same P), so the existing `SEAT_FORWARD_UNAVAILABLE` exit and the launch notice are unchanged |
| Every later call | `AitermClient.call(name, args)` looks the session up in the table (`args.session_id`, `args.session_ids`, `args.session_name`) and adds the same `remote`. A call that names no session, or one not in the table, is sent unchanged. `agent_stop` with several ids is split by route (ids on `remote` one call per terminal, the rest as today) because Aiterm applies one `remote` to every listed id. The generic reads of the seat view (stage 3) take the per-terminal `pty_list({remote, include})` for switched terminals; the one relayed `pty_list` keeps serving local and `terminal`-bound seats |
| After a body restart | The table is empty. An entry is rebuilt lazily at the first call for a session whose launch record says `route: 'remote'`: `remoteFor(terminalId)` (Crust; reloads the key into the per-terminal agent first when empty). Until it answers `remote`, the call WAITS, then fails with the terminal's reason if it still cannot: it never falls back to `terminal` (Aiterm holds no binding for that seat). The wait is bounded by the call's own deadline; the next call asks again |
| Revision change | `remoteFor(...).revision` (registry + host-trust revision) differs from the entry: the entry is replaced at the next call or keeper refresh (the known_hosts file name changes when the Owner confirms a new host key). terminals pushes no event |
| Keeper | A forward without a terminal binding is held by Aiterm only for 120 s from each `ensure_forward` call (a running seat does not keep it; Elegg 2026-11-23). The keeper renews it on **a timer of its own, independent of every seat read** ([Keeper states](#keeper-states)): `RemoteRoutes.keep()` calls `ensure_forward` again with the same id and the same D for every terminal that has a seat in the table and whose last *successful* call is 60 s old or more, and reads `remoteFor` first (5 s) so a changed revision replaces the entry. If no call succeeds for more than 120 s (a long body swap) Aiterm's keeper ends its ssh -R and the seats lose their BellTeam route until the next ensure (same P unless the machine's sshd still holds the old listener: then after 4 refusals a new P, which a running seat does not follow; such a seat is restarted by the existing path) |
| Close | `pty_close` / restart / session change removes the entry after Aiterm answers; a closed seat's record keeps `route` for the Throughline replay only |
| Version gate | The seat's terminal Aiterm for the launch side >= 0.70.111 (a Windows terminal >= 0.70.112) and the container >= 0.70.111, and >= 0.70.113 for the transcript read (0.70.112 cut a first-turn page over 64 KiB at 65,536 bytes; Crust's `REMOTE_ROUTE_MINIMUM` carries this) (`aiterm-transcript-read` takes the pinned-ssh flags `--host --user --port --known-hosts --host-key-alias --identity-agent` from that version) (Elegg); Crust's conditions (both >= 0.70.101, trust copy, agent identity) already decide whether `target()` returns `remote`. A condition that fails leaves `terminal` alone: nothing is refused |
| Seat launcher | `run-seat-aiterm-launch.mjs` treats a launch with `remote` like one with `terminal` (the other machine's folder, private env by name only, no `env_vars` of its own); before a532b2s2g it keyed on `terminal` alone, so the first launch on the route answered `SEAT_LAUNCH_ARGUMENTS` (Centi's rerun 2026-11-24). Aiterm 0.70.112 accepts the launch arguments of the route (checked against its `agent_launch` schema) |
| Engine allowlist | `ensure_forward` is in the engine's native allowlist (`EXECUTION_NATIVE_METHODS`, [machine-stream.md](machine-stream.md) "engine native allowlist"). Without it every launch and every keeper round answered `EXECUTION_REQUEST_INVALID` before Aiterm was called, so each launch fell back to `terminal` and no route ever entered the table (Centi's lab 2026-11-24, a532b2s2f). A test reads every `client.call('<name>')` of the route and seat readers against the list |
| Failure and fallback | Per terminal: no `remote` from `target()` -> `terminal`; `ensure_forward` failed -> `terminal` for that launch. After a `remote` launch no fallback exists (the exit of a stuck seat is the existing restart/hibernate path, which launches again and can choose `terminal`) |

No new guard: the only protection is "never fall back to `terminal` for a `remote` seat" (named: Aiterm has no binding for it, so a call without `remote` would address the wrong or no seat); its exit is the next call asking `remoteFor` again.

## Keeper states

Bug 2026-12-30 (bug-remote-forward-keeper-20261230): the only call of `keep()` came after the seat-list read, so a timed-out `pty_list` skipped the renewal and Aiterm ended the forward (`ECONNREFUSED` on every BellTeam tool of the seat). `keep()` also noted the time before the call, so one failure waited another 60 s. The seat read no longer calls it.

The timer belongs to the engine: started with the other producers (`startProducers`: initialize and resume, idempotent), stopped by `RemoteSeats.close()` (handover export and retirement). It runs through quiescing and quiesced, because the seats keep running. It never waits for, or starts after, a seat read. State per terminal:

| State | Event | Next | What happens |
| --- | --- | --- | --- |
| Stopped (no timer) | initialize or resume | every terminal in the table is Due or Held | timer starts and the first round runs at once |
| any | `RemoteSeats.close()` | Stopped | timer cleared (a later resume starts one again); a call in flight ends by itself and nobody waits for it |
| No seat | launch confirmed (`add`), `warm()`, lazy `of()` | Due, or Held if the terminal already is | `add` notes no time: only a successful keeper call does |
| Due | tick | Calling | `remoteFor` (5 s), then `ensure_forward` with a 35 s deadline (past Aiterm's own 30 s wait). No answer from `remoteFor`, or a reason other than `TERMINAL_NOT_FOUND` / `NOT_SWITCHED`: the entry the table holds is used; without one the round fails |
| Calling | tick | Calling | one call per terminal; other terminals are not held up |
| Calling | success | Held | last success = **the time this call was sent** (Aiterm writes its 120 s on receipt, before it waits for the forward); `ready_at` noted; the failure log is armed again |
| Calling | failure or deadline | Due | one body-log line per terminal until the next success; the next tick calls again |
| Held | 60 s since the last successful call was sent | Due | |
| Held, Due, Calling | last seat of the terminal removed (close, gone from its seat view) | No seat | no further calls |
| Body restart | table and times are empty | Due after `warm()` | `warm()` fills the table from the launch record; if the record cannot be read, the first call that names a session adds it (`of()`) |
| Engine exchange | old engine exports: Stopped; successor initializes | Due | at most one extra `ensure_forward` per terminal |

Arithmetic against the 120 s: due at 60 s, tick 5 s, `remoteFor` 5 s, a hung call given up after 35 s, tick 5 s: a second attempt starts by 110 s after the last successful send. A deadline does not undo a call: if Aiterm received it, the 120 s are renewed. Keeper calls are outside the engine's `pending`, so a sleeping terminal holds up no drain or exit. Production check still owed: Aiterm answers `ensure_forward` while its `pty_list` is timing out (same process and connection). Limit: a launch whose `agent_launch` alone takes longer than 120 s is not in the table yet, so nothing renews its forward until it is confirmed (as before).

## What stage 3 reads for a switched terminal

`sessions[]` of `pty_list({remote, include: ["turn", "own_work"]})` per terminal, one call per terminal per tick, the same row shape as the local ones (Elegg to confirm). The same rows offer each live machine seat its stream reader, which is how a remote seat gets it back after a body restart once its terminal answers ([machine-stream.md](machine-stream.md) "Readers after a body restart"). A terminal whose Aiterm is older than `include` returns rows without `turn`: read as not returned (the unread of today), same rule as stage 3.

## Answers from Elegg (2026-11-23) and what they change

- `wait_process` needs NO `remote` from BellTeam: a relayed call with `remote` (agent_launch, pty_send, pty_read) returns `wait_process` as `{executable: "ssh", args: [pinned ssh argv built from that remote, then the machine's own aiterm-wait command]}`; its exit code and JSON line come back unchanged; the follow flag is `--input-ref` for a machine >= 0.70.105. BellTeam's parent runs that argv as its own process, so **the identity agent socket and the known_hosts file named in `remote.ssh` must still exist while the wait runs** (the per-terminal agent and the rewritten known_hosts file are terminals' to keep; a rewrite at every target must not remove the file under a running wait: Crust to confirm).
- Calls that DO need `remote` (a seat with no binding is found only through it): pty_send, pty_read, pty_key, pty_observe, pty_close, pty_list, claude_turn, agent_configure, agent_stop (optional `remote`, one for every listed id), stream_read, stream_send (machine >= 0.70.84, else `REMOTE_AITERM_TOO_OLD`), image_read. `image_put` is the relay's own call and is never sent: `pty_send` with `image` and `remote` uploads. These are exactly the calls the injection in `AitermClient.call` covers. `agent_goal` is the exception: Aiterm has no `remote` argument on it (its strict input schema refuses the key; goal-configuration-auth-remote.md), so it is sent by `session_id` alone and never injected.
- Per-terminal `pty_list({remote, include})` rows are the same as the local ones (the machine's own Aiterm builds them; `launch_id` and `limit_end` are ordinary fields). A machine older than 0.70.108 ignores `include`: read `result.remote_version`, and missing `turn` / `own_work` means "not readable", never idle.
- Cost: every `remote` call starts a fresh Aiterm process on the machine over ssh (a binding keeps a warm one). So the seat view keeps ONE `pty_list` per machine in flight (two readers of one seat leave one with `turn: null`, the span lock) and the ssh + start time is budgeted inside the tick (a slow terminal does not delay the others; its rows stay "not read" for that tick).
- The Windows terminal (fox) runs the pinned ssh path from 0.70.112 on (before that it started `aiterm-wait` from PATH): the switch of a Windows terminal needs 0.70.112 on that machine.

## Open items

1. `route_since` of a `remote` seat (stage 3 step 2, 2026-11-26): the keeper's `ready_at`, which every `ensure_forward` answer already carries (launch, and the once-a-minute keep). `RemoteRoutes` keeps it per terminal (`readyAt`: set by the answer, deleted when the answer has none = not ready) and `views` puts it on each row of that terminal as `route_since`, so the lost-route resume (remote-seat.md "Resume after the route came back") sees `remote` seats again with the rule unchanged. No new Aiterm call (the separate `forward_status` read is not needed: the same fact, no extra ssh start). A first view before the first answer has no `route_since`: nothing happens until the next tick.
2. Crust: the known_hosts file and the agent socket survive while a wait runs (answered: yes, rename over the same path; both live under /tmp for the container's life).

## Order inside the stage

1. This design, with the answers above.
2. One implementation PR: `prepare` + route table + `AitermClient.call` injection + keeper refresh + per-terminal seat view read + launch record `route`; tests with a fake Aiterm that has no session map and a fake `remoteFor`.
3. Same train as stage 3's switch; Centi's lab on a real remote seat (launch, send, read, wait, stop, restart, body restart rebuild); Crust then switches the three terminals in that train.
