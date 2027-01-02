# AI実行制御

責任者：キロ。

- [自動設定操作の閉DTO・同期snapshotと同ID読取](automatic-configuration.md)
- [元MCP invocationへ束縛した設定切替](model-handoff.md)
- [AI設定の固定（Aitermへ固定を伝える）](configuration-lock.md)
- Port `model-catalog` (`LiveModelCatalog`): `labelOf` / `watchLabels` give the catalog's `display_name` from memory, fed by every successful read. Contract and state: [members profiles](../members/profiles.md) "Model pill display label".

起動・配送実行・完了観測、モデル適用と再開、停止・session・Goal。Aiterm内部は担当外。

接続の正本は[module.c4](module.c4)。全体の[機能図](../diagrams/README.md)と[担当・変更手順](../../module-ownership.md)から、呼出元と依存先を辿る。

## 現行図と移管工程

- [会話effectの親固定adapterとauthority実終端](conversation-effects.md)

- [host内の実engine factoryと交換](host-factory.md)

- [待機outcomeと設定適用の契約](wait-contract.md)
- [配送失敗の診断を誰がどの符号で起票するか](delivery-failure-report.md)
- [会話交換のcallback・実終端参照](conversation-lifetimes.md)
- [capacityと利用上限からの新しい継続](capacity-continuation.md)
- [全体バックグラウンド要約と実行状態の投影](current-work.md)
- [旧Antigravityモデル名と、利用上限で待つことの通知（設計）](limit-wait.md)
- [members交換中の親admission・lease](members-admission.md)
- [原要求を保持する設定適用・照合](configuration-requests.md)
- [設定不明と通常配送を分離する契約](configuration-delivery.md)
- [control-details.md](../../control-details.md)
- [delivery-details.md](../../delivery-details.md)
- [observation-details.md](../../observation-details.md)
- [Seat capability observation](seat-capabilities.md)
- [Target screen reads](screen-observation.md)
- [Runtime capture at native launch (Z-b2)](runtime-capture.md)
- [Body update hold (Z-c)](update-hold.md)
- [Current-to-candidate Aiterm machine-mode compatibility](aiterm-machine-compatibility.md)
- [Aiterm generation pin per operation](aiterm-generation-pin.md)
- [Harness accounts: 1st/2nd slots, limit failover and return](harness-accounts.md)
- [AI CLI not installed: wait, notice, continue (a451)](cli-not-installed.md)
- [Remote seats: lifecycle through terminals, pending while away, capture (C2/C7)](remote-seat.md)
- [OpenCode seat: fuel check, launch set, busy refusal and failure rows](../../opencode-seat.md). `opencode-fuel.mjs` holds the fuel rules and the `openCode` port (`creditEnabled` and `key`, both from usage's projection; a credit seat's launch record keeps `keyRevision`). An OpenCode clone launches and resumes with the main seat's launch set ([clone-seats.md](clone-seats.md#opencode-clones)); fork is refused for every machine-only seat.
- [Fork port: forkInquiry / forkSeat (project-write-banned fork of the main seat)](fork.md)
- [Clone seats: SC2 launch, delivery, stop and hibernation](clone-seats.md)
- [Gemini Web seat harness (developer-only, Freesia)](../gemini-web/README.md)
- [Gemini Web seat: execution routing, stop, wait and seatStream (gw05); its prompt text is pure natural language, no container paths](gemini-web-seat.md)

上の既存詳細図は現行実装の読取資料。複数担当が含まれる章は最初の分離で当moduleへ移し、元の章を参照リンクへ置換する。内容を二つの現行図へ複製しない。図とコードの分離完了はまだ宣言していない。

## 最初の成果

公開入出力、所有データ、実装・全caller・関連試験、他担当との接点を図で確定する。自分の内部変更が他担当の内部コードや保存データの直接変更を要求しない形へ分離する。共有入口は登録/呼出だけにして、業務処理を自分のmoduleへ移す。変更した図とコード・限定検証結果を一つの差分にする。

- [Code Mode at launch](code-mode.md): which launches carry Leona's gateway entry, and what execution needs from terminals and runtime (design, not implemented).
- [Previously active conversations after box restart](restart-resume.md): Root-authorized R-resume cold-start selection, existing-resume-only admission and existing summary sender.

## Registered helper files (2026-12-10, Trony's ownership ruling, base-gaps t11)

Each file below is in `module.json` `source`; none adds a port or an import across a module boundary.

| File | What it does | Contract it stays within |
| --- | --- | --- |
| `bot-execution-errors.mjs`, `execution-error.mjs`, `returned-mcp-error.mjs`, `stop-failure-report.mjs` | typed delivery/stop errors and the Aiterm `aiterm/execution_error` projection, reduced to closed codes before any report | [wait-contract.md](wait-contract.md) (failure codes), [update-hold.md](update-hold.md) |
| `session-interruption.mjs` | confirms a session close from Aiterm's receipt for the stop button | stop in [control-details.md](../../control-details.md) |
| `launch-gate.mjs`, `memory-pressure.mjs`, `memory-budget-record.mjs` | cold-launch memory gate, cgroup reading and its record | [memory-budget.md](memory-budget.md) |
| `throughline-context.mjs` | reads the seat's Throughline turn count and last handoff for nightly restart and fresh wake | [restart-resume.md](restart-resume.md), scheduler's nightly restart |
| `ai-control-state-transfer.mjs` | validates the `bellteam.ai-control.v1` bytes (`ai-control.mjs`'s own schema) that runtime's server-state transfer carries across a swap; called by runtime only | schema owner validates its own file; runtime owns the transfer |
| `cursor-models.mjs` | strips efforts from the Cursor CLI model catalog; no src caller today (only `test/cursor-models.test.mjs`; boundary-details.md line 35) | model candidates, configuration |
| `approval-box-client.mjs` | the body's plain client of the host's Approval Box MCP: file / read / cancel cards for seat approvals, typed `UNAVAILABLE` / `REFUSED` / `GONE`, idempotent per `session_label` | Backend in [seat-approvals.md](seat-approvals.md) |
| `update-hold.mjs` | the Z-c body update hold: refuses new inputs while a swap is held, records interrupted work for the next Body | [update-hold.md](update-hold.md) |

Not registered: `execution-install-plan.mjs` is the installer plan of the execution artifact, built on runtime's `web-gateway-install-plan.mjs` (Molly) and referenced only by runtime's install-plan test and the real-boundary helper; it belongs to runtime.
