# capacity・利用上限からの継続

所有キロ、native failureとinput_id境界はAiterm担当。元本文は再送しない。

```mermaid
flowchart TD
  Wait[wait / 元dispatch receipt] --> Bound[真正terminal failureの境界を検査]
  Bound -->|legacy / steer / 別input / 未終端| Failed[既failed履歴・未知作用を保持]
  Bound -->|capacity| End[Confirmed completion and cleanup of original job]
  Bound -->|Claude account limit| Slots[Existing account recovery and home return]
  Bound -->|Optional machine quota evidence on a fallback| Quota[Compare native session on the dispatch receiver]
  Quota -->|Matching launch and single outstanding input| Next[Move the pointer at the idle boundary]
  Next -->|Next eligible configured step| Resume[Enqueue one continuation with the original text]
  Next -->|Exhausted order| Home[Return the pointer to the home seat]
  Home --> EndChain[End this continuation chain]
  Home -->|Later delivery while all matching accounts are limited| Queued[That delivery waits for a quota reset]
  Quota -->|Unbound or overlapping input| Failed
  End --> Catalog[認証済み別harness / 現catalog high候補]
  Catalog --> Configure[通常Administration.update / 保存・適用終端を待つ]
  Configure --> Close[既reconfigureで旧native close→新harness起動]
  Close --> Continue[通常Messengerで保存docs/履歴の新しい継続]
  Continue --> Guard[同停止世代・最新設定 / SDK発行前再検査]
  Continue --> Budget[探索型のcapacity回復は元episodeあたり別harness最大2回]
```

分類は固定capacity/rate_limited、真正terminalとreceiptのsession/launch/vendor/event_cursor・turn/operationを照合。Claudeはinput_idも完全一致。機械席の利用枠はカーソル・ターンとベンダーセッションを照合する。future_effects unknownと実行started/unknownを保持し、分類からnot_startedや元本文再送権を作らない。画面のみ/欠測/別会話watchは自動継続の証拠にならない。

新配送は元deliveryのfailedを変更せず、保存docs/会話から未完了の目的を確認する固定指示だけを送る。元jobのcallback/画像cleanup/lease終端を先に終える。候補は既HarnessAuth.statusとLiveModelCatalogから認証済み・high対応だけを選び、Codexは現在catalogの最新Sol、他は同catalog既定を優先。同harnessを連打せず探索型のcapacity回復は元episodeあたり別harness最大2回。catalog/認証失敗は飛ばし、設定適用失敗/不明は追加送信しない。新しいOwner仕事・設定変更・個別/全体停止・closeは古い回復を中止する。

設定保存と実適用の受付を混同しないため親内部waitForApplicationを使い、通常reconfigure Promiseを既configurationChangesへ登録して配送の発行順を保つ。親の同期admissionCheckだけを送信先へ閉包し、child DTO/履歴へ関数や内部設定を出さない。終了時はcoordinatorを閉じ、進行中の受付/設定終端を回収してからSDKを閉じる。既moduleのwriter/guardを再利用し新しい復旧UI/汎用queue/停止権限は作らない。

Claude account limits go to `transport.recoverAccount`, which tries a usable Claude slot before the [configured temporary fallback](harness-accounts.md#shared-rate-limit-fallback). The existing limit-end key limits the continuation to one new input. A matched Antigravity ACP individual quota exhaustion (`group: 'individual'`, `reason: 'individual_quota_reached'`, top-level `reset_at`, Aiterm `0.70.146`) on a saved non-Claude home calls `transport.startHomeFallback` (see [Shared rate-limit fallback](harness-accounts.md#shared-rate-limit-fallback)), then sends the one `resume` message to the new seat. Matched Codex, Cursor transcript or ACP, Grok ACP free-allowance, and Antigravity ACP quota evidence (`source: 'antigravity_acp'`, `group: 'third_party'`, `reason: 'third_party_quota_reached'`) can advance an active fallback and enqueue one continuation on each confirmed terminal quota failure. The ordered plan bounds traversal independently of the catalogue-based capacity budget. If there is no later eligible step, return the pointer home and end the chain without creating another input. A later delivery waits under the normal durable-receipt quota rule if all matching accounts are still limited. The additive Aiterm wait field is read for either terminal outcome, including Grok's ordinary error outcome; Antigravity third-party quota requires `outcome: 'rate_limited'` with the exact structured `quota_exhaustion` fields (never inferring Gemini or generic 429 limits, and never treating `reset_at` alone as recovery evidence). Only the exact dispatch receiver supplies the native session metadata, and competing input on the same seat invalidates the evidence. Provider evidence controls when the ordered policy can advance. Usage settings determine every target. Only capacity failures reach catalog-based selection.

## Continuation with the original text

Owner 2026-12-04 (via Trony): when a turn ends on a usage limit and the continuation moves to a fallback seat or another Claude slot, it re-inputs the delivery text that hit the limit, once, instead of the fixed resume message (the Owner's words were lost). A Claude limit end uses its existing key. A machine quota completion uses the matched current session and completed input. Each move to a usable alternative creates one continuation with the first delivery text in the chain. An uncertain or stale completion cannot repeat a turn.

```mermaid
flowchart TD
  Failed["transport: job ends on the usage limit<br/>continuation.failed({ bot, deliveryId, failure, accountLimit, original: { text: info.message, from, fromName } })"] --> State["CapacityContinuation state for the chain: original kept from the first failure only<br/>(a continuation message that fails again keeps the first original)"]
  State --> Move{moves to}
  Move -->|"another Claude slot / temporary seat: recoverMember"| Resume
  Move -->|"Provider home to its fallback: startHomeFallback"| Resume
  Move -->|"Active fallback to a next step: advanceFallback"| Resume
  Move -->|"Exhausted order returns home"| EndChain[End the chain]
  Resume["resume(bot, ...): one message"] --> Compose["line 1: the previous seat stopped at the usage limit partway<br/>line 2: sender (fromName or from)<br/>then the original text<br/>(+ the continuation key for a Claude limit end)"]
  Compose --> Send[messenger.sendmessage from scheduler: one delivery]
  Resume -->|no original kept: fork, system, missing| Fixed[the fixed resume message as before]
  Send --> Once[Claude key or matched fallback session: once per limit end]
```

Data: `original` is the failed delivery's own queue info held by `transport`; nothing is read from the conversation `history` port and no raw body goes anywhere new (the message goes through the same messenger path as the fixed message). The capacity path (another harness after a capacity error) keeps its fixed message that names the saved delivery.
