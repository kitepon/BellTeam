# Delivery failure reports filed by execution (port `execution` → diagnostics)

Owner: execution. Scope: `AitermTransport.recordDeliveryFailure` (callers: restart-resume receipt check, restart close failure, the delivery failure path of `submit`). The receipt-side reports are owned by integration ([message-receipt.md](../integration/message-receipt.md)); `reportExecutionFailure` (wait tracking, model configuration) is unchanged.

One failure has one reporter, and `SERVER_TURN_TRACKING_FAILED` means "the input was accepted and its end was then lost".

Data flow: view `execution_delivery_failure_report`.

| Caller | Accepted | Condition, first match | Code (module `queue`) |
| --- | --- | --- | --- |
| `submit`, `durableReceipt` | either | — | none: the receipt holder files every stage, including unknown outcome and accepted-then-lost |
| `submit`, other | yes | — | `SERVER_TURN_TRACKING_FAILED` |
| `submit`, other | no | `sendOutcomeUnknown(error)` | `SERVER_DELIVERY_OUTCOME_UNKNOWN` |
| `submit`, other | no | stage `BOT_LAUNCH_FAILED` | `SERVER_DELIVERY_LAUNCH_FAILED` |
| `submit`, other | no | stage `BOT_SEND_FAILED` | `SERVER_DELIVERY_SEND_FAILED` |
| `submit`, other | no | any other stage | `SERVER_DELIVERY_FAILED` |
| restart-resume receipt unconfirmed, restart close failed | no | — | `SERVER_DELIVERY_LAUNCH_FAILED` |

A turn that ended with its seat after a lost link is an ended turn ([wait-contract.md](wait-contract.md#a-seat-proven-gone-after-a-lost-link-is-a-turn-end-not-a-lost-end-bug-39f23a1d88ed-r57)): `SERVER_TURN_TRACKING_FAILED` is not filed, by `recordDeliveryFailure` either, although the status keeps its accepted / completion-unknown tracking.

"Accepted" is the same test that attaches `bellteam.delivery-tracking.v1` to the failed status (input receipt, not stopped, turn not ended). `diagnostic_log` keeps its fields (`code` = the stage) and adds `failedStep` when the thrown error names one of the closed send steps ([wait-contract.md](wait-contract.md), `failedSendStep`; the receipt holder's report carries it too, since a Gemini Web send that fails before input is accepted never reaches `delivery_completion`), the one-filing-per-delivery-and-stage key is unchanged, and the existing skips (stopped, seat awaiting its user, swap refusal, remote not-started proof, unsupported image, memory pressure) still file nothing. A refusal whose error carries an OpenCode row (`openCodeRow`: the API key switch off, a sign-in, a key, a model the seat cannot run; [opencode-seat.md](../../opencode-seat.md#failures)) files nothing either: the user is told in words how to solve it. The conversation row, the failed status and the notice to the sender stay. No new code, port, state or stored record; existing BugHub rows are not rewritten.

Timed-out Aiterm calls need no change here: MCP SDK 1.32.2 sends `notifications/cancelled` on its own request timeout. `signal` in `AitermClient.call` stays limited to `agent_wait`, whose caller stops the watch before the timeout.
