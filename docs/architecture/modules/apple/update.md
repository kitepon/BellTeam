# Update画面（商用更新の表示と実行）

[担当の正本](README.md)。Appleの利用側だけを示す。契約の正本は`src/update-center-contract.mjs`、HTTPは`/api/updates`系、Webの同じ機能はWebとの共通状態設計。公開版・比較・実行結果は本体が所有し、Appleは表示と要求だけを行う。

## 流れ

```mermaid
flowchart TD
  SSE["SSE type=updates / ready"] --> Side["AppStore.requestSideRefresh<br/>受信と別の1本にまとめる"]
  Side --> Refresh["UpdateStore.refresh<br/>GET /api/updates と保存した要求IDのGET"]
  Push["push kind=update<br/>BellUpdateRoute 3key完全一致"] -->|"タップ・接続先一致"| Open["AppStore.updatePresented=true<br/>refresh（POSTは送らない）"]
  Scene["画面表示・前面化・再接続"] --> Refresh
  Refresh --> Badge["UpdateBadge<br/>ロゴの右。update_availableだけ"]
  Badge --> View["UpdateView"]
  View -->|"対象を選ぶ"| Plan["makePlan<br/>POST /api/updates/plans"]
  Plan -->|"計画を見せる"| Exec["execute<br/>requestIdを保存してから<br/>POST /api/updates/operations"]
  Exec -->|"受付・不明"| Refresh
  Exec -->|"409など4xx"| Replan["受け付けられなかったと表示<br/>要求ID・計画IDは過去の要求に残す<br/>自動で再計画・再送しない"]
  Refresh -->|"completedなど確定"| Clear["保存requestIdを消す"]
```

## 責任と受渡し

| 段階 | 所有者と場所 | 契約 |
| --- | --- | --- |
| 応答の型 | `Core/UpdateModels.swift` | `bellteam.updates.v1`をそのままCodableにする。schemaの不一致・必須nullのキー欠落はdecode失敗＝応答不正。列挙の未知の値は`UnknownDecodable`でその項目の`unknown`として読み、画面全体は読める（新しいサーバーが値を足しても配布済みの画面を空にしない）。未知のactionまたはscopeの計画は、確認画面でアプリの言い換え（更新/戻す）を使わず、サーバーのaction・scopeの値、`impact.description`、containerRestart、targets[]をそのまま見せ、確認すれば実行できる（計画の検証はサーバーが持つ）。未知のkeyは無視し、版の比較や補完はしない |
| 状態 | `Core/UpdateStore.swift`（`AppStore.updates`） | inventory、計画、保存requestIdの照会結果、確認中の文言。サーバーの応答を正本とし、SSEや通知の内容は再取得のきっかけにだけ使う |
| 要求ID | `UpdateStore.execute` | 実行操作ごとに小文字v4のUUIDを作り、送信前に`UserDefaults`へ接続先ごと（`bellbot.updateRequestID.<origin>`）に保存する。計画IDも同じく保存する。新しい計画は、受け付け済みで進行中の更新がある間だけ取れない（`UpdateStore.canStartPlan`）。状態が分からない要求（中断を含む）があっても、利用者は別の計画を明示的に取れる |
| 確定の判定と保持 | `UpdateOperation.isSettled`・`UpdateStore.history` | サーバーの照会で確定（rejected、completed、またはphase failed。execution・verificationの値は問わない）した要求だけ保存IDを外す。phase failedはexecutionがsucceededでも確定として扱い（Aiterm状態の適用失敗はexecution succeeded・verification failed・rollback not_needed・HOST_UPDATE_AITERM_STATE_FAILED）、「更新できませんでした」とサーバーの理由を表示して、元の版が動いているとは表示しない。4xxは「受け付けられませんでした」と表示するが、要求ID・計画IDは消さずに過去の要求（`history`、端末に保存）へ移す。照会の404・認証失敗・断線は未受付と確定せず、保存IDを残して「結果を確認できません」と表示し、同じUUIDで照会し直す。新しく実行すると、確定していない前の要求は消さずに過去の要求へ移して照会を続ける。結果を確定できていない要求と同じ計画は再実行せず、利用者が取り直した別の計画（capability.supported）だけを一回実行する。手での消去、自動の再送・再計画はしない（Web版と同じ） |
| 受付の失敗 | `UpdateStore.execute` | HTTP 4xx（409は再計画が必要）は「受け付けられませんでした」と表示して計画を捨てるが、要求ID・計画IDは消さずに過去の要求へ移す。URLError・5xx・応答不正は受付不明として保存IDを残し、再送しない |
| 表示 | `Views/UpdateView.swift` | notice、各機能のname/description/current/published/comparison/changes/capability/availability、operation・previousOperationのphase/admission/execution/verification/error、計画のtargets/compatibility/impact/期限。再起動を伴う計画は確認のToggleを必須にする |
| ロゴ右の印 | `UpdateBadge`（`HomeView.header`、`DesktopWorkspaceView.sidebar`） | 見える文字の無いアイコンだけ（読上げ名「更新があります。アップデートを開く」）。iPadのsidebar幅230〜270ptでもタイトルと追加ボタンを押し潰さない。いずれかの`comparison.state == update_available`の時だけ。押すと`AppStore.updatePresented`でシートを開く（`BellBotApp.RootView`） |
| 診断 | 既存`BellDiagnostics.report` | 取得は`.read`、受付不明のPOSTは`.write`。4xxは既存規則で報告しない |
| 接続先・ログアウト | `AppStore.setServerAddress`・`signOut` | `updates.reset()`で前の接続先の表示を捨てる。保存requestIdは端末に残る |

## 標準画面（製品契約 `update-page-product-design-20261104.md`）

`Views/UpdateView.swift` の `UpdateContent`。上から、まとめの見出し（状態のアイコン・見出し・一文・主ボタン）、確認が必要な機能の帯、計画の確認、「機能」の行、更新内容、詳細の順に、iOS・Macの設定画面と同じ形の角丸のまとまり（system grouped背景）で並べる。文字だけの一覧にしない。

| 状態（`UpdateContent.status`） | 見出し | 主ボタン |
| --- | --- | --- |
| 取得中 | 確認しています | なし |
| inventoryを取得できない、比較を確認できない | 更新を確認できませんでした | 状況を確認（GET） |
| 受け付け済みで進行中 | 更新しています（段階を一文で） | なし |
| admission・phaseがunknown、照会できていない保存ID | 更新の結果を確認中 | 状況を確認（同じIDのGET）。`canStartPlan`で正式な候補がある時だけ、補助の「別の更新を選ぶ」で別の計画を明示的に取れる（同じ計画の再実行はStoreが拒む） |
| 直近の操作が失敗 | 更新できませんでした（短い案内だけ） | 更新できる対象があれば「もう一度更新する」（新しい計画を明示的に取る）、なければ状況を確認 |
| 更新できる対象がある | 1つなら「<名前>を更新できます」、複数なら「<数>つ更新できます」 | 更新する（対象が1つならその計画、複数なら短い名前の候補から選ぶ） |
| 直近の操作がcompleted | 更新しました（実際の対象名） | なし |
| すべて公開版と一致 | すべて最新です | なし |
| 全部が公開版と一致か`incompatible`（この本体に合う版がカタログにまだ無い）で、`incompatible`が1つ以上（Webの`waiting`、PR #906/#915と同じ） | 更新できるものはすべて最新です。一文は「<名前>（複数は「・」でつなぐ）は、いまの本体に合う版がまだありません。合う版が出ると、ここで更新できます。」（`Status.waiting`）。他に`unavailable`・`unknown`が1つでもあれば従来どおり「更新を確認できませんでした」 | なし |

「機能」の行（`partRow`）は機能ごとに1行：機能別のSF Symbolの色付き角丸アイコン、名前、二行目（`versionLine`）：内蔵版は「最初から入っている版」、ハッシュは見せず「<公開時刻>に公開された版」（公開中の最新版と一致する時）、または「公開中の最新版」「今の版」。最後に成功した更新（`status.latestJob`がsucceeded）の時刻が公開時刻以後の時だけ「<公開時刻>に公開された版を<更新時刻>に入れました」と言い、公開時刻より前なら「<公開時刻>に公開された版」だけにする（公開前に入れたことにしない）。公開時刻が無い時は「<版の呼び名> · <時刻> に更新」、右端に状態の印（`badge(for:)`）。印は、未確定の操作の対象でadmissionもphaseもunknownでない（見出しが「更新しています」の）時か、toneがupdatingなら「更新中」（進行中の印付き）、未確定でもadmissionかphaseがunknown（見出しが「更新の結果を確認中」）の操作の対象なら、動いているジョブが無いので「更新中」とは言わず、toneがattentionなら「失敗」、それ以外は「確認できません」、toneがattentionなら「失敗」（赤）、比較がup_to_dateなら「最新」（緑）、update_availableなら「更新あり」、incompatibleなら「使えない版」（Webと同じ）、それ以外は「確認できません」。toneがattentionの機能は、上の赤い帯（`attentionBanner`）に名前・`status.line`・`status.action`をそのまま出す。押すものは見出しの主ボタン1つだけで、すべて最新なら押すものは出さない。唯一の例外が`browser-runtime`の行（契約: [runtime/browser-runtime-update.md](../runtime/browser-runtime-update.md)、[browser README](../browser/README.md)「Managed browser runtime」）：

- 行は`browserRuntime`を持つ機能。二行目は`status.line`（サーバーの文）、印は`status.tone`だけで決める（ok「正常」、updating「更新中」、attention「要対応」）。版の比較では決めない。ブラウザを入れていない環境では行そのものが来ない。
- 「再起動する」（`restartOffer`）は、`status.actionRequired`が真で`status.action == "restart"`の間だけ。押すと`POST /api/updates/plans`へ`{scope: component, componentId: browser-runtime, action: restart}`を送り、確認の画面（「再起動の前に」「再起動する」）を経て実行する。他の機能の計画はactionを送らない。
- 版・状態・`converged`・スロット（状態と接続数）・最後の固まり（スロット・時刻・理由）・プローブは、閉じた「詳細」だけに値のまま出す。`state`・スロットの`state`の未知の値はunknownとして読み、元の文字列を詳細に見せる。

- 計画を取ったら「更新の前に」で対象名・停止の影響を見せ、再起動が要る時は確認を必須にして「更新を始める」。「やめる」は計画を閉じるだけ（`UpdateStore.discardPlan`）。
- 「更新内容」は、更新できる・失敗した時だけ、公開版の`changes`をそのまま重複なしで出す。作文しない。
- 技術情報（版・比較の理由・要求ID・計画ID・内部の符号・保持している操作結果）は、閉じた「詳細」の中だけに置く。操作の失敗やサーバーの説明（`UpdateStore.message`、`notice`、`operation.error`）も、標準面には短い案内（`heroNote`）だけを出し、元の文と符号は詳細で正確に見せる。
- 幅は最大620ptの一列にまとめ、広い画面でも横へ広げない。色はsystemの背景・前景色を使い、明暗の両方で読める。

## 更新ジョブと機能の問題（共通契約 `docs/architecture/modules/integration/update-jobs.md`）

| 項目 | Appleの扱い |
| --- | --- |
| `components[].status`（任意。契約 `apple-update-status-display-contract.md`、本体 c1a32534 / PR #545） | `UpdateComponent.PartStatus`。1つでも`status`があれば、標準画面の「機能の状態」に機能ごと1行で`name`と`status.line`をそのまま出す（言い換え・短縮・合成をしない）。`tone`がattentionの行は強調し、その下に`status.action`を出す。updatingは進行中の印を付ける。この時「ジョブの状態」は標準画面に出さず、ジョブID・raw state・符号は「詳細」だけに置く（`latestJob`のjobId/state/reason、既存の`jobs[]`一覧）。`status`だけは読めない値（未知の列挙など）をその機能のnilとして扱い、その行は従来の表示に戻す。画面全体は読める |
| `jobs[]`（inventory・operationの両方） | `UpdateJob`（`bellteam.update-job.v1`）。状態は queued/downloading/verifying/swapping/ready/failed の6つで、それ以外は`unknown`として読み、その行に`状態: unknown`と出す（画面全体は読める）。`UpdateContent.jobRecords`が今回の操作・在庫の操作・最近のジョブを`kind:jobId`で重ねずに並べる。`status`の無い旧サーバーだけ、標準画面の「ジョブの状態」に機能名・`状態: <state>`・ジョブID・失敗時の`code / message`をWebと同じ文言でそのまま出す。`status`がある時は同じ一覧を「詳細」に出す |
| `problems[]` | `UpdateProblem`。「機能の問題」に機能名・再起動の繰り返し・open/resolved、回数・集計秒数、直近の終了コード/シグナル（nullは未観測）、直近の理由を出す |
| `admission:"pending"` | 全stepの受付記録が揃う前の付帯情報。表示は「受付中」。ジョブの状態とは別で、確定扱いにしない |
| 読めない時（503 `UNREADABLE`） | inventoryを持たず、詳細に「取得エラー: <理由>」を出す。状態は作らない。`code`・`path`はBellAPIが保持しないので表示しない |
| SSE `type=updates` | 付いてくる`jobs`/`error`は読まず、既存どおりGETで読み直す（AppStoreの`requestSideRefresh`で1本にまとめる） |
| 旧サーバー | `jobs`・`problems`の無い応答はこれまでどおり表示し、2つの欄を出さない |

## SSEとpush

- SSE：現在の本体は`type=updates`（topics `["updates"]`、`all:false`）をジョブまたは読取エラーが変わった時だけ送る。`AppStore.startEvents`は`requestSideRefresh([.updates])`へ積み、受信ループでGETを待たない（共通一覧は再取得しない）。旧本体の`all:true`も更新画面だけ取り直す。`ready`（接続・再接続・前面化後の再接続）でも同じ作業へ積む。`BellEventTopic.updates`は`messages`のtopicとして届いた場合の対応。
- push：`userInfo["bellteam"]`が`server`・`kind == "update"`・`messageId`（64桁小文字hex）の3keyだけの時に`BellUpdateRoute`として受ける。余分なkey・型違い・kind違いは捨てる。`aps`は読まない。既存3種（reply/secret_request/owner_question）の解析は変えない。
- タップ：`AppStore.openPendingUpdateNotification`。ready前は保留し、ready後にserverが認証済みの接続先と一致する時だけ画面を開いてGETで確認する。不一致では開かずに1件だけ保留し（`pendingUpdateNotification`、端末の再起動は跨がない）、利用者が明示的にその接続先へ切り替えて認証しreadyになった後で開いてGETする。受信やタップで自動の切替・認証・実行はしない（ミカの契約 `docs/architecture/modules/usage/update-push.md`、git 320f69d2）。タップでPOSTは送らない。前面で届いた一致する通知はbanner/list/soundで表示する。

## 確認済みと未確認

確認済み：`UpdateCenterTests`（[試験の対応](tests.md#updatecentertestsswift)）。サーバーの有限例13種のdecode、plan→確認→operationsが保存requestId付きで1回だけ送られること、409で再送・再計画しないこと、保存requestIdでの照会、unknown・断線で成功にしないこと、SSE `updates`、push 3key、server不一致、タップでPOST 0回。

未確認：iPhone・iPad・Macの実画面での見え方、実機のpush受信、実サーバーとの接続。
