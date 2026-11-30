# Aiterm machine-mode compatibility

Execution owns the BellTeam consumer. Baseline: container Aiterm 0.70.123. Candidate contract: published [0.70.124](https://github.com/kitepon/aiterm-mcp/releases/tag/v0.70.124), d8ad5499. Terminal runs were checked at 0.70.124. Capability belongs to the selected/resident MCP and its public tool schema. A global installation or package publication does not change an existing seat.

## Function and compatibility map

| Public boundary | Current 0.70.123 | Candidate 0.70.124 and mixed runtimes |
| --- | --- | --- |
| Launch | Claude machine when advertised, Codex TUI. Saved Bot harness, session, model, effort, terminal and working folder stay with the member. | Claude machine requires remote 0.70.85, Codex machine remote 0.70.124. A new Codex seat stays on the existing default until the separate switch. A resident machine harness is checked against the actual launch schema. A typed pre-effect refusal or the older documented no-effect return can fall back once to the corresponding TUI, keeping target, fork binding and prompt. No alternate launch follows accepted input, a launch receipt with effects, or an unknown result. |
| Delivery and wait | Normal and steered input use the existing `pty_send` receipt and pinned waiter. | Same operation, session, launch, vendor and input/turn boundary. The 0.70.124 Codex machine wait can say `codex-cli` (#102). This is never a launch mode change or a reason to replay. An unconfirmed send remains with the existing completion/reconciliation contract, including when its pane has already disappeared. |
| Observation | Claude machine is projected as Claude for CurrentWork. Codex TUI uses its typed turn/wait fields. | Normalize `codex-machine` to Codex for vendor validation. Preserve the raw harness for launch/observe and keep the Codex watch/wait receipt when the row provides it, on either local or routed seats. Missing turn evidence stays unread. A new observation generation starts its own cursor chain. |
| Fork | A fork uses the native parent session and a separate, write-banned seat. | Preserve the parent and write-ban proof on both modes. Lack of a supported fork field is a pre-input refusal. A recorded machine Codex main can fork in its own mode. A confirmed unsupported mode can use the TUI with the same fork parameters. An unknown fork launch is never issued again. |
| Resume | Strict active-seat recovery is promptless and selects the recorded runtime. Normal wake keeps a valid conversation via the public resume recipe. Existing Claude long-idle policy is unchanged. | Existing TUI and machine seats keep the recorded mode for strict resume. A new launch/cursor remains distinct from the vendor conversation ID. If strict resume cannot be issued or the saved thread is unavailable, use the existing recovery result. Do not infer missing state or replay original input. The two published state-compat manifests declare the same v1 state-root, with no reset. A body update still needs a live proof on its existing state volume. |
| Stream relay and owner answer | Existing Claude-only envelope and caller stay compatible. | The relay opts in through `seatStream.harnessIdentity` with the engine capability `EXECUTION_SEAT_STREAM_HARNESS_IDENTITY` and adds optional `harness`: exact segment's `claude-machine` or `codex-machine`, explicit null when unknown. The published read carries session, returned launch, current launch and cursor, with no harness field. Only a known identity for that exact returned launch can supply it. 0.70.124 has no conditional expected launch for `stream_send`. Release 0.70.125 adds returned-launch harness and a fenced answer. The execution port preserves the exact native request and verifies the returned binding. The MCP relay and receiving terminal both need the new contract. A successful enqueue and reader consumption are distinct from request resolution. |
| ACP selection (published 0.70.126) | Antigravity selects its machine harness. | A normal local Grok or Cursor launch selects its machine harness when public observation confirms the same seat is missing and there is no saved launch record. The registered Cursor fixture is separately scoped to its exact member, session, terminal and folder. Setup, explicit restart, and unconfirmed old seats retain their established path. An exact recorded or observed machine mode wakes in that mode. A fresh ordinary launch can fall back to its TUI only on a proved no-effect refusal. A recorded machine or the read-only fixture never falls back to a different mode. Forwarded ACP requires a receiving MCP at 0.70.126 or newer. |
| ACP boundaries | All three use the common relay and launch-bound response. | Cursor fixture launch uses read-only Ask. Grok relies on Aiterm's typed refusal for any explicit write scope. Screen and fork share the recorded machine classification for the current session, including a temporary fallback with a different harness from the saved home. Without a launch record, optional ACP modes use public `pty_observe` for the exact session, launch and provider. Ambiguous observations preserve the TUI path. A machine seat uses `pty_observe` for liveness and returns no screen text. A machine fork is unavailable before dispatch. Strict resume keeps the saved vendor conversation with a new launch ID and cursor; a missing saved conversation remains a resume failure. Delivery uses `event_cursor` and the existing completion waiter. |
| ACP launch receipt | Aiterm `0.70.127` publishes `aiterm.agent-launch-result.v1` without a top-level `launch_id`. | A matching session and machine harness with startup `ready` and `initial_prompt: not_requested` can proceed to ordinary delivery, or finish promptless strict resume. A missing ID stays unbound. Delivery and stream responses supply their own exact launch identity. A later observation is a current-seat read and does not amend the original receipt. A wrong session/harness, unready startup, unexpected initial input, or malformed supplied ID leaves the result unconfirmed. |
| Local Antigravity MCP | The optional `localSeatMcp` port is accepted when the engine advertises `EXECUTION_LOCAL_SEAT_MCP`. | Ordinary wake and strict resume pass BellTeam HTTP and, when enabled, Call Bridge HTTP at the body's loopback seat listener. Aiterm substitutes seat and launch headers when materializing the recipe. Local launches without the parent port retain their prior payload. Routed launches use the existing terminal binding. On 0.70.127 strict resume restores the saved caller MCP template, so a recipe created before these entries were supplied needs provider support to add them while retaining the conversation. |
| Antigravity auto approval | Ordinary writable `wakeNow` requests `auto_approve: true` for every Antigravity machine launch, including provider switches, suffixed session names, explicit restarts and terminal seats. | The launcher must advertise the Boolean. A local launcher without that field receives the existing compatible request with the field omitted. A registered receiving runtime below 0.70.128 returns the existing `REMOTE_AITERM_TOO_OLD` refusal before forwarding and the member queue keeps its existing exit on a later drain. Setup and read-only launches omit Turbo. Promptless strict recovery omits it and inherits the saved policy. Ordinary input to a saved seat reuses Aiterm’s retained recipe. |

## Data flow

```mermaid
flowchart LR
  Member[Member and saved seat] --> Select[Select harness from the member and launch record]
  Select --> Native[Public Aiterm launch and observation]
  Select -->|Antigravity member| ACP[Antigravity machine only]
  Select -->|Grok/Cursor saved mode or confirmed fresh local seat| Native
  Select -->|Exact Cursor fixture| CUR[Cursor machine read-only Ask]
  CUR -->|confirmed machine receipt| State
  CUR -->|unsupported or unconfirmed| Refused
  LocalConfig[Parent loopback port and current Call Bridge setting] --> LocalMcp[Local wake and strict resume HTTP entries]
  LocalMcp --> AcpLaunch
  ACP -->|Ordinary writable wake| Turbo[Request Turbo for the selected seat]
  Turbo --> LaunchSchema[Actual launcher schema]
  LaunchSchema -->|Boolean available| AcpLaunch[Public Antigravity agent_launch]
  LaunchSchema -->|Boolean absent: omit field| AcpLaunch
  ACP -->|Setup or strict recovery: omit field| AcpLaunch
  AcpLaunch -->|Confirmed machine receipt| State
  AcpLaunch -->|Unsupported, old registered receiver or unconfirmed| Refused
  Select -->|fresh normal Fox fixture wake with no recorded launch| Fox[Codex machine launch on its existing terminal route]
  Fox -->|ready receipt| State
  Fox -->|typed refusal| Refused[Return the refusal]
  Native -->|confirmed no effect on unsupported mode| Legacy[Same target and operation via TUI]
  Native -->|accepted| Queue[Same delivery and pinned completion]
  Native -->|unknown| Reconcile[Existing status and observation reconciliation]
  Native -->|session and actual launch mode| State[Execution activity and launch record]
  Native -->|stream returned launch and cursor| Relay[Execution relay]
  State -->|matching launch identity only| Relay
  Relay -->|unchanged lines and optional harness| Conversation[Conversation storage and projection]
```

Before exposing Antigravity registration or provider changes, install the Antigravity execution source and a conversation receiver that projects ACP. An older receiver can store the raw segment but cannot display ACP words or handle pending cards. The registered live trial remains part of the five-harness adoption gate.

## Registered Fox Codex fixture

For the pre-switch trial, `wakeNow` selects `codex-machine` on a fresh normal wake of main session `bot-dbd98e1a` for the registered Codex member of the same ID, terminal `fox-windows`, and project `C:\Users\kite_\BellTeam\codex-machine-fox-fixture-20261129`. A saved launch uses the existing recorded-mode selection, and setup tests use the ordinary setup launch path. The existing terminal target and BellTeam-issued MCP bindings go through `RemoteSeats.prepare` and the usual `agent_launch` port. The receiving MCP must support `codex-machine` (Aiterm 0.70.125 or newer for this trial). A typed unsupported-mode refusal is returned to the caller. Verify the actual machine harness from the launch or observation before counting the trial as successful. Other seats retain the compatibility map above.

Evidence: Claude container and macbook/rabbit/fox at Z142 (Lattice `a471-all-container`, `a471-remotes`); Codex Linux registered fixture `bot-e3aa1952` with Aiterm 0.70.124/Codex 0.170.0 passed real MCP identity and same-launch wait (Lattice `cm-verify-registered-mcp`). Those field results do not prove a body swap, mixed-version fork, or the subsequent fleet activation. Consumer tests cover fallback effect, observation mode and strict resume. Full machine-switch and load acceptance stay in their existing tasks.
