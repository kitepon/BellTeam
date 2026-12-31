# 受付子の状態機械：設計（監査用）

対象は`src/http-gateway.machine.json`と、それを読む`src/http-gateway-process.mjs`。動きは変えない。図の正本はmachine fileで、ここは対応だけを書く。実装の変更でこの文書は消す。

## 今のコードとの対応

| 今のコード | machine |
| --- | --- |
| `initialized=false` | `work.unread` / `reading` |
| `updating`（startとreplaceの重なり拒否） | `work`が`idle`/`unread`以外 |
| `child`の有無 | `child.absent` / `serving` |
| `closed` | `closed` |

## 保つ動き

- 拒否は今と同じ例外を返す。machineは無いイベントを黙って捨てるので、送る前に状態を見る: `GATEWAY_CLOSED`、`GATEWAY_UPDATE_IN_PROGRESS`、`GATEWAY_NOT_INITIALIZED`、`GATEWAY_ALREADY_STARTED`。
- `replace()`は`child.absent`でも受ける（`NO_CHILD`で従来順へ）。
- `close()`はどの状態からも`closed`。進行中の処理は今のAbortControllerで中断し、後から来る結果のイベントは`closed`が捨てる。
- 交換中の候補の終了は`child`を動かさない（`adopting`の生存確認が失敗にする）。
- 時間切れ（起動15秒、drain 5秒、版表ack 5秒）は各actionの中のまま。machineの`after`は使わない。
- READY_TIMEOUT / READY_PROBE_FAILED（従来順）は新版を採用して復旧へ渡す（`READY_FAILED`）。

手描きの状態図の`Replacing → Recovering: 復旧も失敗`はおおまかすぎる。今のコードで復旧が始まるのは、readyになった子が想定外に終了した時とREADY_*の失敗だけで、machineはそれに合わせる（`recover`、`CHILD_LOST`）。

## 保存と持ち主

machineは保存しない（`saved: null`）。再起動後の事実は今と同じ`state/web-gateway-release.json`。復旧の待ち時間と再試行はruntimeの`module-child-restart`が持ち、`recover`はそれを呼ぶだけ。runnerは`diagrams.p_runner`。親はBody内で動くので、web-gatewayの配布物への追加は要らない（artifactは`src/`全体を含む）。
