# Aiterm machine-mode compatibility

Execution owns the BellTeam consumer. Capability belongs to the selected or resident MCP and its public tool schema. A global installation or package publication does not change an existing seat. The general compatibility map starts from the 0.70.123/0.70.124 machine-mode transition. The Antigravity no-print receiver baseline and the published relay floors are specified below.

## Function and compatibility map

| Public boundary | Current 0.70.123 | Candidate 0.70.124 and mixed runtimes |
| --- | --- | --- |
| Launch | Claude machine when advertised, Codex TUI. Saved Bot harness, session, model, effort, terminal and working folder stay with the member. | Claude machine requires remote 0.70.85, Codex machine remote 0.70.124. A new Codex seat stays on the existing default until the separate switch. A resident machine harness is checked against the actual launch schema. A typed pre-effect refusal or the older documented no-effect return can fall back once to the corresponding TUI, keeping target, fork binding and prompt. No alternate launch follows accepted input, a launch receipt with effects, or an unknown result. |
| Delivery and wait | Normal and steered input use the existing `pty_send` receipt and pinned waiter. | Same operation, session, launch, vendor and input/turn boundary. The 0.70.124 Codex machine wait can say `codex-cli` (#102). This is never a launch mode change or a reason to replay. An unconfirmed send remains with the existing completion/reconciliation contract, including when its pane has already disappeared. |
| Observation | Claude machine is projected as Claude for CurrentWork. Codex TUI uses its typed turn/wait fields. | Normalize `codex-machine` to Codex for vendor validation. Preserve the raw harness for launch/observe and keep the Codex watch/wait receipt when the row provides it, on either local or routed seats. Missing turn evidence stays unread. A new observation generation starts its own cursor chain. |
| Fork | A fork uses the native parent session and a separate, write-banned seat. | Preserve the parent and write-ban proof on both modes. Lack of a supported fork field is a pre-input refusal. A recorded machine Codex main can fork in its own mode. A confirmed unsupported mode can use the TUI with the same fork parameters. An unknown fork launch is never issued again. |
| Resume | Strict active-seat recovery is promptless and selects the recorded runtime. Normal wake keeps a valid conversation via the public resume recipe. Existing Claude long-idle policy is unchanged. | Existing TUI and machine seats keep the recorded mode for strict resume. A new launch/cursor remains distinct from the vendor conversation ID. If strict resume cannot be issued or the saved thread is unavailable, use the existing recovery result. Do not infer missing state or replay original input. The two published state-compat manifests declare the same v1 state-root, with no reset. A body update still needs a live proof on its existing state volume. |
| Stream relay and owner answer | Existing Claude-only envelope and caller stay compatible. | The relay opts in through `seatStream.harnessIdentity` with the engine capability `EXECUTION_SEAT_STREAM_HARNESS_IDENTITY` and adds optional `harness`: exact segment's `claude-machine` or `codex-machine`, explicit null when unknown. The published read carries session, returned launch, current launch and cursor, with no harness field. Only a known identity for that exact returned launch can supply it. 0.70.124 has no conditional expected launch for `stream_send`. Release 0.70.125 adds returned-launch harness and a fenced answer. The execution port preserves the exact native request and verifies the returned binding. The MCP relay and receiving terminal both need the new contract. A successful enqueue and reader consumption are distinct from request resolution. |
| ACP selection (published 0.70.126) | Antigravity selects its machine harness. | A normal local Grok or Cursor launch selects its machine harness when public observation confirms the same seat is missing and there is no saved launch record. An unlaunched temporary fallback reservation is eligible for fresh Grok, Cursor and Codex machine selection on its exact session, including on the terminal route. A completed launch keeps its recorded mode. The registered Cursor fixture is separately scoped to its exact member, session, terminal and folder. Setup, explicit restart, and unconfirmed old seats retain their established path. An exact recorded or observed machine mode wakes in that mode. A fresh ordinary launch can fall back to its TUI only on a proved no-effect refusal. A recorded machine or the read-only fixture never falls back to a different mode. Forwarded Grok and Cursor ACP require a receiving MCP at 0.70.126 or newer. Antigravity machine support also began at 0.70.126. The no-print contract below distinguishes that original feature floor from the current relay floor. See the separate no-print compatibility contract below. |
| ACP boundaries | All three use the common relay and launch-bound response. | Cursor fixture launch uses read-only Ask. Grok relies on Aiterm's typed refusal for any explicit write scope. Screen and fork share the recorded machine classification or, when the record is absent, a public `pty_observe` for the exact session, launch and provider. Ambiguous observations preserve the TUI path. A machine seat uses `pty_observe` for liveness and returns no screen text. A machine fork is unavailable before dispatch. Strict resume keeps the saved vendor conversation with a new launch ID and cursor; a missing saved conversation remains a resume failure. Delivery uses `event_cursor` and the existing completion waiter. |
| ACP launch receipt | Aiterm `0.70.127` publishes `aiterm.agent-launch-result.v1` without a top-level `launch_id`. | A matching session and machine harness with startup `ready` and `initial_prompt: not_requested` can proceed to ordinary delivery, or finish promptless strict resume. A missing ID stays unbound. Delivery and stream responses supply their own exact launch identity. A later observation is a current-seat read and does not amend the original receipt. A wrong session/harness, unready startup, unexpected initial input, or malformed supplied ID leaves the result unconfirmed. |
| Local Antigravity and Grok MCP | The optional `localSeatMcp` port is accepted when the engine advertises `EXECUTION_LOCAL_SEAT_MCP`. | Ordinary wake and strict resume pass BellTeam HTTP and, when enabled, Call Bridge HTTP at the body's loopback seat listener. Aiterm [0.70.158](https://github.com/kitepon/aiterm-mcp/releases/tag/v0.70.158) merges enabled Grok home TOML registrations, including canonical Aiterm stdio, with the caller HTTP entries on both ACP session creation and strict resume. Caller entries take precedence by name. Aiterm expands the seat and launch header variables from the seat environment. Older Grok machine receivers use the explicit caller HTTP entries; the global TOML needs the 0.70.158 adapter. Cursor ACP reads BellTeam, Call Bridge and Aiterm from the local Cursor configuration, with the seat and launch headers expanded in the child. Local launches without the parent port retain their prior payload. Routed launches use the existing terminal binding. On 0.70.127 strict resume restores the saved caller MCP template, so a recipe created before these entries were supplied needs provider support to add them while retaining the conversation. |
| Antigravity auto approval | Ordinary writable `wakeNow` requests `auto_approve: true` for every Antigravity machine launch, including provider switches, suffixed session names, explicit restarts and terminal seats. | The launcher must advertise the Boolean. A local launcher without that field receives the existing compatible request with the field omitted. Explicit Turbo forwarding uses a 0.70.128 receiver floor on relays 0.70.128 through 0.70.130. Relay 0.70.131 requires a 0.70.130 receiver. Setup and read-only launches omit Turbo. Promptless strict recovery omits it and inherits the saved policy. Ordinary input to a saved seat reuses Aiterm’s retained recipe. |

## Data flow

```mermaid
flowchart LR
  Member[Member and saved seat] --> Select[Select harness from the member and launch record]
  Select --> Native[Public Aiterm launch and observation]
  Select -->|Antigravity member| ACP[Antigravity machine only]
  Select -->|Grok/Cursor saved mode or confirmed fresh seat| Native
  Select -->|Exact Cursor fixture| CUR[Cursor machine read-only Ask]
  CUR -->|confirmed machine receipt| State
  CUR -->|unsupported or unconfirmed| Refused
  LocalConfig[Parent loopback port and current Call Bridge setting] --> LocalMcp[Local wake and strict resume HTTP entries]
  LocalMcp --> AcpLaunch
  LocalMcp --> GrokAcp[Public Grok wake and strict resume]
  GrokConfig[Grok home TOML registration including Aiterm stdio] --> GrokAcp
  GrokAcp --> GrokSession[ACP session receives merged MCP registrations with seat headers]
  CursorConfig[Local Cursor MCP configuration] --> CursorAcp[Cursor ACP session]
  ACP -->|Ordinary writable wake| Turbo[Request Turbo for the selected seat]
  Turbo --> LaunchSchema[Actual launcher schema]
  LaunchSchema -->|Boolean available| AcpLaunch[Public Antigravity agent_launch]
  LaunchSchema -->|Boolean absent: omit field| AcpLaunch
  ACP -->|Setup or strict recovery: omit field| AcpLaunch
  AcpLaunch -->|Terminal or registered remote| AntigravityRelay[Provider version check for the launch route]
  AcpLaunch -->|Local confirmed machine receipt| State
  AntigravityRelay -->|Confirmed machine receipt| State
  AntigravityRelay -->|Typed old receiver refusal| Refused
  AcpLaunch -->|Unsupported or unconfirmed| Refused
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

## Antigravity no-print boundary

[Aiterm 0.70.130](https://github.com/kitepon/aiterm-mcp/releases/tag/v0.70.130) is the released no-print receiver baseline. Its model catalog reads `agy models` and uses an empty ACP session to identify the default. The 0.70.130 relay still uses the older feature floors, including 0.70.126 for remote machine launch without explicit Turbo and 0.70.128 for explicit Turbo. The [Aiterm 0.70.131 relay](https://github.com/kitepon/aiterm-mcp/releases/tag/v0.70.131) raises only the existing Antigravity receiver and command-host version comparisons to 0.70.130. These cover registered terminal launches, direct remote machine and explicit Turbo launches, pinned remote launches that carry named environment or MCP inputs, and fixed Antigravity CLI commands. BellTeam consumes `REMOTE_AITERM_TOO_OLD` through its existing launch result handling. No additional BellTeam version check is needed.

| Provider route | Normal BellTeam entry and remaining scope |
| --- | --- |
| Ordinary Antigravity launch | Delivery wake, provider switch, restart and setup all select `antigravity-machine`. A registered remote and the existing terminal route both keep that harness. An old receiver refusal follows the existing launch result path without a TUI launch. Ordinary `pty_send` can wake a retained machine recipe through ACP, which does not discover a TUI catalog. Strict launch recovery is local. |
| Generic routed catalog or auth | `GET /api/models` and Members' `models.read` call `agent_models` on the body runtime. The Settings auth flow opens its auth session on the body via `agent_auth`. Neither entry supplies a remote target. Both retain `antigravity-cli` as the public tool and response identifier. Explicit remote catalog or auth forwarding retains the provider's released behavior. |
| Session-only remote configuration | A model or effort change that can apply in place on a remote member uses `agent_configure` with its existing session binding. The session-only call can reach the generic relay. If the final receiver is old and resolves the seat to a historical Antigravity TUI recipe, its configuration can still reach the old catalog. Tracked configure is local. The 0.70.131 release keeps the generic relay unchanged, including other harnesses. |
| Plain remote CLI launch or legacy bound launch | The current managed launch path does not request `antigravity-cli` and does not call `remote_terminal_call`. Terminals' `remote_terminal_open` reads the connection separately from Execution's `agent_launch`. The generic Aiterm routes remain available to their direct callers. The fixed 421d deployment sidecar is historical and outside normal Execution selection. |
| Background tools and Throughline | The background summary runner supports Claude and Codex. Its print flag is Claude's. The CLI probe uses `--version`. Throughline 0.23.0 registers the Stop hook and reads the captured workspace transcript and handoff data through its own CLI. These paths do not use Antigravity print mode. |

The 0.70.131 relay retains the provider's existing cached version and launch probe behavior. Those probes do not certify a different version that could answer on a later dispatch connection. The Owner's Antigravity hold remains in force.

## Registered Fox Codex fixture

For the pre-switch trial, `wakeNow` selects `codex-machine` on a fresh normal wake of main session `bot-dbd98e1a` for the registered Codex member of the same ID, terminal `fox-windows`, and project `C:\Users\kite_\BellTeam\codex-machine-fox-fixture-20261129`. A saved launch uses the existing recorded-mode selection, and setup tests use the ordinary setup launch path. The existing terminal target and BellTeam-issued MCP bindings go through `RemoteSeats.prepare` and the usual `agent_launch` port. The receiving MCP must support `codex-machine` (Aiterm 0.70.125 or newer for this trial). A typed unsupported-mode refusal is returned to the caller. Verify the actual machine harness from the launch or observation before counting the trial as successful. Other seats retain the compatibility map above.

Evidence: Claude container and macbook/rabbit/fox at Z142 (Lattice `a471-all-container`, `a471-remotes`); Codex Linux registered fixture `bot-e3aa1952` with Aiterm 0.70.124/Codex 0.170.0 passed real MCP identity and same-launch wait (Lattice `cm-verify-registered-mcp`). Those field results do not prove a body swap, mixed-version fork, or the subsequent fleet activation. Consumer tests cover fallback effect, observation mode and strict resume. Full machine-switch and load acceptance stay in their existing tasks.
