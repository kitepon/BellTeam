# 会話子のchannel: 機能・データ流・状態遷移

2026-12-10。呼出し期限と元native待ちの図は [process.md](process.md)、`fork.ask` の条件は [fork-inquiry.md](fork-inquiry.md#fork-wait-continuation-bughub-ef83d4ee-r10)。所有: N102（会話・履歴）。対象ファイルは module.json の source に載せた `src/conversation-channel.mjs`（peer）、`src/conversation-entry.mjs`（子の入口）、`src/conversation-streams.mjs`、`src/conversation-input.mjs`、`src/conversation/{callbacks,effects,native,requests}.mjs`。転送の枠（`src/module-streams.mjs`, `src/module-ipc.mjs`）と親組立（`src/conversation-ipc.mjs`, module-process）はruntime（モリー）の所有で、ここでは契約（port）としてだけ描く。

## 機能とデータ流

```mermaid
flowchart LR
  Parent[親 conversation-ipc: runtime所有] -- port: IPC endpoint --> PeerP[peer side=parent]
  Child[子 conversation-entry] -- port: IPC endpoint --> PeerC[peer side=child]
  PeerP --> Streams[module-streams: open/data/end/closed frame / runtime所有]
  PeerC --> Streams
  PeerC --> Req[conversation/requests: 要求の閉DTO検査]
  PeerC --> Cb[conversation/callbacks: callback closure]
  PeerC --> Eff[conversation/effects: 親effectの呼出]
  PeerC --> Nat[conversation/native: native実行の依頼]
  Child --> Input[conversation-input: 入力正規化]
```

## 公開 port（契約）

| port | 提供 | 使用 | 入出力 | 失敗 |
| --- | --- | --- | --- | --- |
| IPC endpoint | runtime（process/fork の ChildProcess） | peer（両側） | send(frame,cb) / on message / on disconnect | 切断は CONVERSATION_IPC_DISCONNECTED |
| peer.fail(cause) | peer | stream failure・call失敗 | cause → pending/running全拒否 → endpoint.disconnect() | 一度だけ。dead後は無視 |
| 切断の記録 | peer | 運用診断 | 子: CONVERSATION_CHILD_EXIT_ORIGIN{origin,failureCode} / 親: CONVERSATION_PARENT_PEER_FAILED{failureCode,reason} | 記録失敗は握る |
| stream write | module-streams（runtime） | peer.write | open frameのstream idは**送信順で単調増加**（受信側が id > lastReceived を要求） | 順序違反は受信側が CONVERSATION_STREAM_INVALID で切断 |

## channelの状態遷移

```mermaid
stateDiagram-v2
  [*] --> open: peer生成 (endpoint connected)
  open --> open: call / accepted / result / stream open-data-end-closed
  open --> dead: fail(cause) [stream不正・idle・peer不正・effect不正]
  open --> dead: endpoint disconnect (相手が閉じた)
  open --> closing: close(exit / exitWriter)
  closing --> dead: endpoint.disconnect()
  dead --> [*]: pending全拒否 / running解放 / onDisconnect(error)
```

- 子が dead になる原因は origin で区別する: parent_disconnect（親が閉じた）/ peer_failure（子自身が不正を検出）/ exit_control。parent_disconnect の根は親側の fail() で、親は CONVERSATION_PARENT_PEER_FAILED に原因を残す。
- 親が受信した不正frameで fail() した場合の連鎖: 受信検査 → streams.failure → peer.fail → endpoint.disconnect() → 子 parent_disconnect。
- 親effectの失敗はerror frame（`code,outcome,status`）で子へ返る。親が `effect:'not_started'` で未開始を示した失敗は `outcome:'not_accepted'` にする（frameに `effect` は足さない。pendingの証明なしの `effect` は受信側がIPC不正にする）。子はこれで分身の問い合わせ行を終える（[fork-inquiry.md](fork-inquiry.md)）。
- 切断後の復帰: 親の childClosed/reaped → runtime が新世代の子を起動。会話側は自力で再接続しない。

## 親側・復元・観測・背景報告のファイル（2026-12-10追加）

module.json の source に追加した10ファイル。いずれも会話子と親の間の契約（上の port）の内側で、新しい port は作らない。

| ファイル | 機能 | 入出力 / 状態 |
| --- | --- | --- |
| `src/conversation-parent-effects.mjs` | 親が受ける子のeffect（members・delivery・画像読取り）の実装 | effect名と検証済み引数 → 親の既存portへ。失敗は effect 失敗として子へ返す |
| `src/conversation-background-ipc.mjs` | 背景報告の親側（createConversationBackgroundParent）。独立control laneで begin/end の記録を保つ | 検証済みの背景effect（generation束縛）。不一致・切断は CONVERSATION_BACKGROUND_UNCONFIRMED |
| `src/conversation/background.mjs` | 背景報告（begin/end/完了）の台帳 | backgroundId ごとの状態。親の実終端まで保持 |
| `src/conversation-delivery-release.mjs` | delivery の release ACK の確認 | release要求 → ACK確認。未確認は CONVERSATION_DELIVERY_RELEASE_UNCONFIRMED |
| `src/conversation/observer.mjs` / `observer-parent.mjs` | 観測（observer）の project scope（tlop1.<hash>）と親側の読取り | scope → 許可された bot の self-turns 読取り |
| `src/conversation/restore.mjs` | 保存済み状態からの子の復元（既readerを使う） | 保存済み direct/room/self-turns → ready。書込みなし |
| `src/conversation/results.mjs` | 子の結果DTOの閉検証 | 結果 → 検証済み値。不正は CONVERSATION_RESULT_INVALID |
| `src/conversation/routing.mjs` | 部屋の自動宛先の判定（Jev）の呼出し | 部屋発言 → 宛先 member。失敗時は宛先なし（room-routing.mjs の契約） |
| `src/conversation/state-compatibility.mjs` | 状態互換の公開export（7key固定） | process.md「先着供給」の図が正本 |

状態遷移は channel の遷移（上）と process.md の世代分離の図に従う。この10ファイルに固有の新しい状態はない。

## 設定データのJSON（2026-12-10追加）

| ファイル | 役割 | 読む側 |
| --- | --- | --- |
| `src/conversation/probe-fixture.json` | 会話子のprobe/試験が使う固定fixture（閉DTOの代表値） | 会話の試験（dispatcher / process / ipc / delivery-anchor）。実行時の入力ではない |
| `src/machine-display-rules.json` | machine stream の表示規則の既定値 | `src/machine-stream.mjs`（会話）が import し、a481 の表示表の既定に使う |

どちらもデータだけで、port・状態は増えない。

## No acknowledgement timer (design for bug-95bbb8b629ab-r12, not built)

The 5 s `task.ack` timer in `call` (`src/conversation-channel.mjs`) is removed, the same decision as [module-ipc "Body stall"](../runtime/module-ipc.md). The `accepted` frame stays: it still gates the body of a lane call. Read from code at `cdacc78b9`; this failure has not been observed in production on this channel.

Why removed (`guards.remove-unnamed`): the timer protects no data, target, secret, privilege or existing state. Its expiry is an `unknown` failure, so it runs `fail()`: every pending call is rejected and the channel is disconnected. It fires when either loop stands still for 5 s, although the peer is alive.

It is not hung-child recovery. `fail()` only disconnects; a child whose loop never returns cannot read the disconnect, and a resumed child is not killed outside exchange and close. It stays running today too.

| Call state \ event | `accepted` read | `error` read | 5 s pass | caller deadline (`timeout` > 0) | disconnect | process restart |
| --- | --- | --- | --- | --- | --- | --- |
| issued (body not sent) | acknowledged: body is written | ended | **no change** | `result` fails `CONVERSATION_IPC_TIMEOUT`/`unknown`; **`admitted` (user.turn) fails with it** | ended (`unknown`) | lost with the channel |
| issued, caller already failed | body is still written and runs; values dropped by the caller | ended | **no change** | — | ended | same |
| acknowledged | broken envelope (as now) | ended | **no change** | as now (`result` only; native continuation as in [process.md](process.md)) | ended (`unknown`) | same |
| deadline 0 (`quiesce`, `quiesceWriter`), issued | acknowledged | ended | **no change** | no timer; the controller's drain bound ends its own wait | ended | same |

- The one added line of behaviour: a deadline that expires **before** `accepted` also rejects `task.admitted`. Without it `result.accepted` of a `user.turn` waits until disconnect, because the deadline rejects only `result`. It is the existing deadline applied to the existing second promise. An acknowledged turn is unchanged.
- `completion`, the slot and the lease are held until the result or the child's real end, as today (`fail()` does not release them).
- A hung child now stays connected: further calls fail at their deadline, and at the per-kind limit with `CONVERSATION_IPC_CAPACITY`/`not_accepted`. Today they fail on the dead channel. Neither state ends by itself.
- Caller deadlines of 5 s (`ready`, `diagnostic`, parent controls) are not changed; they do not cut the channel.

Delivery: frames do not change, so old and new halves mix. A side stops timing its peer when its own payload or image holds the new file. `CONVERSATION_IPC_ACK_TIMEOUT` stays in the exit-code lists for older children.

Code and tests to change: `src/conversation-channel.mjs`; `test/conversation-native-deadline.test.mjs` (the five second acknowledgement test becomes: both promises fail at the deadline, channel stays); `test/conversation-execution-lifetime.test.mjs` (the unacknowledged quiesce branch).
