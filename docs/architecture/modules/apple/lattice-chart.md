# 工程表（Lattice）の描画

[全体図](overview.md) / [機能索引](function-index.md)。データの契約は [lattice module](../lattice/README.md#public-contract-apps)、画面・導線・失敗の表示・動きは [screen-spec](../lattice/screen-spec.md) が正本で、ここではApple側の部品と状態の持ち主だけを書く。数値（時間・大きさ・色）は仕様から写し、ここへ複製しない。以下のファイル名は`ios/BellBot/BellBot/`からの相対名。

## 入口

| 端末 | 入口 | 会話を開いた後の戻り先 |
| --- | --- | --- |
| iPhone | 「相関図」タブの上の切り替え「相関図 / 工程表」（`App/BellBotApp.swift` `TeamBoardTab`。タブを6つにしない） | タブ4（切り替えの状態は`@SceneStorage`で残る） |
| iPad | サイドバー下の「工程表」（⌘5）→ `selectedTab = 5`（`Views/DesktopWorkspaceView.swift`）。工程表のstackは詳細の列のstackになるので、ほかの画面もそれぞれ自分のstackで列を置き換える（相関図・会話は`stacklessDetail`を包む） | タブ5 |
| Mac | サイドバー下の「工程表」（⌘5）→ `MainWindow.bringToFront("lattice")`。工程表の窓が開いていれば前へ出し、無ければ`openWindow(id: "lattice")`で開く（窓は1つだけ。Owner 2026-11-15）。窓は1360×860で開く。大きさの上限は無い（開く大きさは新しい窓に一度だけ`requestGeometryUpdate`で頼み、`defaultSize`と上限の書き換えは使わない。[ウィンドウのサイズ指定](../../../mac-app.md#ウィンドウのサイズ指定)。下限は720×520） | 工程表の窓を残し、本体の窓を前へ（`MainWindow.bringToFront`） |
| iPad・Mac：会話の右の「AIと操作」 | そのメンバーが作った工程表（一覧の`createdBy`がそのBotで、工程が1件以上ある`counts.total > 0`もの。0件の工程表はボタンを出さない、Owner 2026-12-06）ごとのボタン（Owner 2026-11-14）。押すと`AppStore.openLatticeChart(id)`が`latticeOpenRequest`に置き、iPadは`selectedTab = 5`、iPhoneは`selectedTab = 4`（「相関図」タブ。`TeamBoardTab`が要求を受けて工程表の切り替えへ移る）、Macは`MainWindow.bringToFront("lattice")`（開いている工程表の窓を前へ、無ければ開く）。`LatticeHomeView`が`latticeOpenRequest`を受けて`path = [.chart(id)]`にし、要求を消す。一覧の読み取りは`DesktopInspector`が開いたメンバーごとに1回（`AppStore.latticeCharts(createdBy:)`）。読めない時はボタンを出さず診断へ送る。iPhoneの詳細（`ConversationDetailView`）も同じ一覧・同じボタンで、押すと詳細sheetを閉じてから開く（Owner 2026-12-06） | 上と同じ |

## 部品と流れ

```mermaid
flowchart LR
  Entry["入口（上の表）"] --> Home["Views/LatticeListView.swift<br/>LatticeHomeView：NavigationStack(path: [LatticeRoute]）<br/>一覧 → 工程表（.chart）。工程表から一覧へは .list を工程表の上へ積む（戻る＝その工程表の名前の矢印と端のスワイプ。タブ・相関図/工程表の切り替えは見えたまま）<br/>出す工程表（listed）が1枚だけなら一覧を飛ばして開く"]
  Home --> ListModel["Core/LatticeChartModel.swift<br/>LatticeChartsModel（一覧・統括のBot）<br/>listed＝counts.total が0より大きい工程表（a107。サーバーの一覧はそのまま、統括のBot・工程表の名前探しは全件）"]
  ListModel -->|"開いている間10秒ごと"| ListAPI["GET /api/lattice/charts<br/>bellteam.lattice-charts.v1"]
  ListAPI -->|"404（旧本体）→ unsupported / 認証 → failed / 503・切断 → reconnecting（一覧は残す）"| ListModel
  Home --> List["LatticeListView（listedだけ）<br/>ピン留め（統括）・すべての工程表・新しい工程表（説明だけ）<br/>絞り込み すべて/接続あり（`counts.connections`）・札は「接続 N」と、催促が入っている工程表だけ隣に「催促」のバッジ（一覧の`reminders`が`true`の時。無ければバッジなし）・検索（表示名）<br/>右上に「ブロック一覧」"]
  List -->|"ブロック一覧（.stops を積む）"| Stops["LatticeStopsView＋LatticeStopsModel（画面の@StateObject）<br/>行＝LatticeStopRow（新しいブロックが上）・行の中で2段の外す"]
  Stops -->|"開いた時・引っぱって読み直す（Macは読み直すボタン）・外すの答えの後・前面へ戻った時"| StopsAPI["GET /api/lattice/blockers<br/>bellteam.lattice-blockers.v1"]
  StopsAPI -->|"404 → old / 認証 → failed / 503・切断・形が違う → retry（1, 2, 4 … 30秒、開いている間ずっと）"| Stops
  Stops -->|"外す → このブロックを外しますか？ → 外す"| Unblock["POST /api/lattice/charts/:id/unblock {stopId}<br/>LatticeUnblockOutcome：200 removed/already-gone → 行を消す / 409 → 外せませんでした: reason / ほか → いまは外せませんでした"]
  Unblock -->|"どの答えでも"| StopsAPI
  Stops -->|"行を押す（.card を積む）"| Screen
  List -->|"札を押す"| Screen["Views/LatticeChartView.swift<br/>LatticeChartScreen(projectId)<br/>ツリー / 担当 / 過去ログ N の切り替え（@SceneStorage）"]
  Screen -->|"切り替え（選択肢はlistedだけ）・すべての工程表"| Over["一覧を工程表の上へ積む<br/>戻る → 同じ工程表（送りの位置も同じ）"]
  Screen -->|"Settings gear in tree, lanes and history"| ReminderSheet["LatticeReminderSettingsSheet<br/>Chart name, switch, saved value and recoverable errors"]
  ReminderSheet -->|"Open, reconnect, read again or toggle"| ReminderModel["LatticeRemindersModel<br/>One sheet owns the confirmed value and the current request"]
  ReminderModel <-->|"BellAPI GET and PUT (enabled only)"| ReminderAPI["/api/lattice/charts/:projectId/reminders<br/>BellTeam owns the persisted value"]
  ReminderModel -->|"Authentication failure"| LoginRecovery["AppStore.requireLogin"]
  ReminderSheet -->|"Chart missing: return to the list"| Home
  Screen --> Model["LatticeChartModel（参照型・projectId鍵）<br/>snapshot・layout・connection・completedAt・history（過去ログの頁。a457）"]
  Model -->|"SSE"| Stream["BellAPI.eventStream(path:)<br/>GET /api/lattice/charts/:id/events<br/>event: snapshot → 図を丸ごと置き換え（差分は動きで見せる）"]
  Model -->|"過去ログを開いた時だけ（a457）"| History["GET /api/lattice/charts/:id/history?limit=50&before=（前の頁のnext）<br/>bellteam.lattice-history.v1：閉じたツリーの終わった札（snapshotの cards は開いたツリーだけ）<br/>最初の頁＝開いた時、次の頁＝一覧の終わりまで送った時（before＝前の頁のnext。不透明）<br/>snapshotの history.closed が読んだ時と変わったら最初の頁を読み直す／404（旧本体）→ snapshotの札だけ・頁は読まない／503・切断・400 → 「続きを読めませんでした。」＋読み直す"]
  Stream -->|"35秒無通信・切断・503"| Retry["reconnecting：最後の図を薄くして残し<br/>1, 2, 4 … 30秒（±20%）で開いている間ずっと"]
  Stream -->|"404"| Probe["GET /api/lattice/charts/:id で見分ける<br/>LATTICE_CHART_NOT_FOUND → notFound（止める）<br/>それ以外 → unsupported（60秒ごとに確かめ直す）"]
  Stream -->|"401/403"| Login["failed（ログインが必要です。）"]
  Model --> Calc["Core/LatticeChart.swift（純粋）<br/>LatticeLayout：レーン=担当（archivedの札は除く。LatticeCard.owner：producer、無ければ書かれたlaneの文字、無ければ担当なし。統括→動きの多い順→名前順→名簿にない→書かれた担当→担当なし）、列=depth<br/>LatticeStructure（a98：ツリーの配置＝出ている札をつながりの塊ごと・列ごとに、前の工程の行の平均へ置く。旧LatticeTree・LatticeTreeLink・LatticeTreeArcを置き換える）・LatticeHistory（終わった工程のJSTの日ごと）<br/>LatticeCounts（接続＝開いている接続の数）・LatticeConnectionRow（札の`connections`と`externals[]`だけから作る接続の行。辺・`waits`は読まない）・LatticeDetail・LatticeBanner<br/>LatticeCurve・LatticeFlow（粒）・LatticeChipPlacement・LatticeDiff（新しい完了）"]
  ListModel -->|"統括のBot（createdBy）"| Model
  Calc --> Wide["広い面（sizeClass regular かつ 工程表に渡された幅が LatticeChartScreen.wideMinimum 760 以上：Mac・iPadの横向き）<br/>上の帯：一番左に「すべての工程表」のボタン（一覧を積む。iPhoneは見出しの右の同じボタン。Owner 2026-11-14）・切り替え（popover。工程表の行は最大440ptで、それより多いと行だけ縦に送る。「すべての工程表」は送りの外の下に残る）・ライブ・ツリー/担当/過去ログ N（各札は自分の文字の幅）・読み直し中・進み具合・数。1行に入らなければ進み具合と数を2行目へ（帯が工程表より広くならない）。この帯の輪は中に文字を持たず、横に done/total を書く。輪（`LatticeRing`）の中の文字はどこでも1行で、入らなければ縮める<br/>左：LatticeRail（担当の輪。押すとその担当だけ強調）<br/>中（ツリー、既定。a98）：担当と同じ盤（`LatticeChartScreen.board(tree: true)`）＝縦横に送る盤。担当のレーンと同じ札（LatticeCardView）と辺（LatticeEdgesLayer・前工程の札「前工程：◯◯」）を、レーンと名前の列なしで`LatticeLayout(LatticeStructure, size: .cards)`の位置へ置く<br/>中（過去ログ）：LatticeHistoryView＝縦に送る一覧（日の見出し→終わった工程）<br/>中（担当）：横に送る盤（レーン・札（接続のある札は「接続 N」の印）・LatticeEdgesLayer・前工程の札、右端に余白）の上に不透明な名前の列（固定。札はその下へ潜る）<br/>下：LatticeLegend＝中の列の下の帯（盤に重ねない。1行に入らなければ2行、それでも入らなければ3行。語の中では折らない）<br/>右：LatticeConnectionPanel（既定は閉じて右端のつまみ LatticeConnectionHandle＝鎖の印と接続の数。押すと開き、パネルの閉じるで畳む。左のレールの接続の印は、そのメンバーの札で開いた接続を持つ札の数）"]
  Calc --> Compact["iPhone・幅が760未満の時（サイドバーの横のiPadの縦向き。iPadでは接続を既定で畳み、見出しを押すと開く＝lattice-waits-openを共有）<br/>切り替え・数（作業中・接続・ブロック）・接続（横に送る札）・工程（見出し「工程」の右にツリー/担当/過去ログ N。各札は自分の文字の幅で、同じ行に入らなければ見出しの下の行へ。Nの桁が増えても切らない。Owner 2026-11-14）（ツリー＝a98：LatticeIconMap＝LatticeStructureの位置に担当の小さな顔（レールの顔と同じ描き方）、作業中は顔の下に題、辺は札の文字なし。顔を押すとその札（広い面と同じLatticeCardView）を顔の上に出し、札を押すと詳細 / 担当＝段ごと・担当ごと の縦の流れ / 過去ログ＝日ごとの一覧）"]
  Wide -->|"札を押す"| Detail["LatticeDetailPanel（screen-spec「詳細: layout and order」）<br/>動かない見出し（状態・題は3行まで／押すと全部・担当・会話を開く。面の半分まで）＋縦だけに送る本体（いま→終了条件→設計メモ→前後の工程（畳む）→記録。過去ログの札に`stored`があれば、終了条件・設計メモの位置に「保管先へ移した／削除した」の1行＝`LatticeCard.storedNote`）<br/>Mac・iPad：盤の上の不透明な面（幅350、中身に合わせた高さで盤の高さまで。札からmatchedGeometryEffectで育つ）<br/>iPhone：sheet（160pt・中・大、背後も操作可。高さ240未満は状態と担当を1行、題1行、会話を開くは本体の先頭）<br/>LatticeDetailHost：札がsnapshotから消えても、閉じるまで最後の内容を出す"]
  Compact -->|"札を押す"| Detail
  Detail -->|"前の工程・次の工程（取り下げた後続は次の工程に出さない。a185。次の工程の末尾には、この札の接続先を待つ他の工程表の工程＝カードの`waiters`も出す。2026-11-28、仕様は screen-spec「詳細: 次の工程 and the waiters」）"| Detail
  Detail -->|"担当が指揮官（producer owner）の札を開いた時に1回（.task(id: 札のid)。snapshotごとではない）"| Decision["LatticeChartModel.decision(for:api:)<br/>GET /api/approvals/by-task?project&plan&task（決裁箱拡張、Delta）<br/>200で形が正しい → 終了条件の下に「決裁」：題（状態＝待ち/保留/回答済み/取り下げ）。idは出さない<br/>404・401・503・切断・形違い → 何も出さない（知らせも再試行もない）<br/>決裁を開く（approvals/<decisionId>）は、アプリに決裁箱の画面が入るまで出さない"]
  Wide -->|"会話を開く"| Chat["LatticeChatOpener → AppStore.openConversation<br/>相関図の顔のタップと同じ経路"]
  Compact -->|"会話を開く"| Chat
  Wide -->|"工程へ移動"| Go["その札へ送り（ScrollViewReader）、詳細を開く"]
  Compact -->|"工程へ移動"| Go
```

## Chart reminder settings

The chart toolbar presents the same native settings sheet on iPhone and Mac. It follows the [shared screen spec](../lattice/screen-spec.md#工程表の設定) and [reminders API](../lattice/README.md#get-and-put-apilatticechartsprojectidreminders). The sheet owns its request task and last confirmed value. Closing it, changing chart identity or changing server cancels its work. The chart and its selection stay in place on ordinary dismissal.

Open, chart reconnection and the app returning to the foreground trigger a read. Manual reread replaces a pending read or its backoff. Reads retry using the chart's capped backoff, with the last confirmed value visible and editing disabled. A save sends one PUT and displays its confirmed result. A failed save shows the failure and reads back the value. A read requested during a save runs after the PUT settles. Route-level 404 leaves the chart usable and explains that this server does not support the setting. Chart-level 404 offers the chart's existing return-to-list action. Authentication failure hands off to the standard app sign-in flow. A sheet that remains open after sign-in reads again.

The global default (Owner 2026-12-05, R4) is a card on 設定 > 通知 (`LatticeReminderDefaultCard`, switch 「工程表の催促（既定）」). It uses the same `LatticeRemindersModel` without a chart ID against `GET|PUT /api/lattice/reminders/default`, with the same read, save and retry rules. A chart's own switch wins over it; the list badge shows the effective value the server sends.

## 広い面と縦の流れの選び方

`LatticeChartScreen`は`GeometryReader`で、列から渡された幅（工程表自身の幅ではない）を測り、760未満なら縦の流れにする。工程表はその幅に左寄せで置くので、それでも広い時は右の端（画面の端）へはみ出し、サイドバーの側へは出ない。広い面がその列より広いと、SwiftUIははみ出した工程表を中央に置き、iPadでは左のレールと上の帯がサイドバーの下へ入り込んで、サイドバー（メンバー・予定・相関図・工程表）へのタッチを受け取っていた（Owner 2026-11-14。凡例が1文字ずつ折れたのも、中央の列が潰れた同じ原因）。

## 工程表の名前

一覧の札・切り替え・読み上げの名前は`LatticeChartName.of`（`AppStore.latticeChartName`）：`name`、無ければ「<作った人の名簿の名前>の工程表」（`createdBy`をアプリの名簿で引く）、それも分からなければ「名前のない工程表」。`projectId`はAPIの宛先と試験の識別子（`accessibilityIdentifier`）だけで、画面と読み上げに出さない（[Display name rule](../lattice/README.md#get-apilatticecharts)）。一覧の「統括 <顔> <名前>」の行は`coordinator: true`の工程表だけに出す。

## ブロック一覧

[screen-spec「ブロック一覧」](../lattice/screen-spec.md)と[Stops契約](../lattice/README.md)をそのまま描く。入口は一覧の右上の「ブロック一覧」（Owner用のアプリなので常に出す）。戻るは端末の戻る（一覧の名前「工程表」の矢印と端のスワイプ）とEsc。

- 行（`LatticeStopRow.rows`、純粋）：`blockedAt`の新しい順。ブロックの赤の八角形・題（2行）・工程表の名前（`LatticeChartName`、`projectId`は出さない）・担当とブロックした人（`LatticePerson.stopFace`：名簿のBot→顔と名前、`owner`→指揮官のプロフィール、`bot-…`で名簿に無い→名簿にないメンバー、ほかの文字→その文字と頭文字、無し→担当なし）・理由（3行、読み上げは全文）・止めた時刻（`LatticeTime.stopTime`：今日 HH:mm / 昨日 HH:mm / M月d日 HH:mm、JST）。
- 行を押す（外す以外）：`.card(projectId, cardId)`を積み、その工程表をその札の詳細を開いた状態で出す（`LatticeChartScreen(initialCard:)`）。戻るとブロック一覧。
- 外す：行の中で「このブロックを外しますか？」・外す（`.bellPrimary`）・やめる。やめる・Esc・行の外を押すと戻る。確認に入ると読み上げの焦点は確認の外すへ移り、やめるで行の外すへ戻る（`@AccessibilityFocusState`）。送信中は外すが回る印になり、行は残る。答え（`LatticeUnblockOutcome`）：外れた・もう無い→行を0.2秒で消す（動きを減らす設定では消すだけ）、409→行の下に「外せませんでした: <reason>」、それ以外→「いまは外せませんでした。…」。どの答えでもすぐ読み直す。409の`reason`は`BellAPI`の失敗の本文（`message`→`reason`→`error`の順）から取る。
- 読み直しはタイマーで行わない（読める間）。読めない間だけ1, 2, 4 … 30秒（±20%）。読み直しは`readRequest`を変えて画面の読み取りtaskを入れ替えるので、同時に2本は走らない。
- 表示：初回は「ブロックを読んでいます…」、空は「ブロックされている工程はありません。」、`unreadCharts`があれば琥珀の1行「一部の工程表を読めませんでした。…」、retryは行を薄くして「ブロック一覧を読み直しています…」と読み直すボタン、404は「このサーバーではまだブロック一覧を使えません。」。識別子は`lattice-open-stops`・`lattice-stops`・`lattice-stop-<stopId>`・`lattice-stop-remove-<stopId>`・`lattice-stop-confirm-<stopId>`。

## 状態の持ち主

| 状態 | 持ち主 | 寿命 |
| --- | --- | --- |
| 一覧・統括のBot・一覧の接続 | `LatticeChartsModel`（`LatticeHomeView`の`@StateObject`） | 入口の画面がある間。背景へ回ると止め、戻ると読み直す |
| 1枚の図（最後に読めたsnapshot）・配置・接続・新しい完了の時刻 | `LatticeChartModel`（`LatticeChartScreen`の`@StateObject`） | その工程表を開いている間。背景へ回ると接続を閉じ、戻ると最新の一枚から描く |
| 過去ログの頁（閉じたツリーの札・メンバー・次の頁のcursor・読んだ時のclosed・読み取りの状態） | `LatticeChartModel.history`（`LatticeHistoryFeed`） | 過去ログを開いている間だけ。出る・工程表を替える・背景へ回ると捨て、旧本体の404の記憶も忘れる（キャッシュなし） |
| 詳細の決裁（決裁箱拡張の答え） | `LatticeDetailPanel`の`@State`（札のidごとに1回読む） | その札の詳細を開いている間 |
| 詳細の開いた節・題・送った位置 | `LatticeDetailPanel`の`@State`とScrollView（`.id(札のid)`：別の札は先頭・全部畳んだ形） | その札の詳細を開いている間（snapshotの更新では保つ） |
| 選んだ札・強調した担当・送り先・iPhoneの並べ方と詳細の高さ・iPhoneのツリーで顔の上に出している札（a98） | `LatticeChartScreen`の`@State`（ツリーと担当で同じものを使う＝切り替えても引き継ぐ） | 画面の間 |
| ツリー / 担当 / 過去ログ | `LatticeChartScreen`の`@SceneStorage("lattice-center")`（既定はツリー） | アプリ（シーン）を開いている間 |
| 接続を開いているか（Mac・iPad） | `LatticeChartScreen`の`@SceneStorage("lattice-waits-open")`（既定は閉じる。Owner 2026-11-14） | アプリ（シーン）を開いている間 |
| 一覧を工程表の上へ積んだか・ブロック一覧と、そこから開いた工程表（`.stops`・`.card`。別の工程表の工程へ移動する接続の行もここへ`.card`を積む） | `LatticeHomeView`の`path`（`LatticeRoute`の列） | 入口の画面がある間 |
| 会話の右から開く工程表（まだ開いていない要求） | `AppStore.latticeOpenRequest`（`String?`）。`openLatticeChart`が置き、`LatticeHomeView`が受けて消す | 受け取られるまで |
| ブロック一覧のブロック・読み取りの状態・確認中の行・送信中の行・行の下の知らせ | `LatticeStopsModel`（`LatticeStopsView`の`@StateObject`） | ブロック一覧を開いている間。背景へ回ると止め、戻ると読み直す |
| 担当の顔 | `AppStore.bots`の画像（`LatticeAvatar`）。名簿にないBotは「?」、担当なしは「–」 | アプリの名簿に従う |

## 過去ログ

`LatticeHistory`（純粋）：終わった工程（`done` / `retired`、archivedかどうかに関わらず）を`doneAt`の新しい順に、JSTの日の見出し（今日 / 昨日 / M月d日）の下へ。`doneAt`が無い・読めない工程は「日時の分からない工程」として最後。行（`LatticeHistoryView`）：状態の記号・題・担当の顔と名前（owner rule）・HH:mm（JST）。押すと詳細（ツリー・担当と同じ`select`、強調は薄くするだけ引き継ぐ）。空は「まだ終わった工程はありません。」。切り替えの表示は「過去ログ N」（N＝snapshotの`cards`の終わった工程の数＋`history.closed`。欠けていれば0。要求は要らない）。識別子は`lattice-view-history`・`lattice-history-row-<札のid>`・`lattice-history-empty`。

閉じたツリーの札（a457、サーバーのREADME「Client rules for 過去ログ」）：開いたツリーの札だけがsnapshotの`cards`に載る。`LatticeChartModel.openHistory`は過去ログを開いた時（`.task(id: center == .history && 前面)`）に最初の頁（limit 50）を読み、一覧の終わりの行（`lattice-history-more`、LazyVStackなので終わりまで送ると現れる）が現れたら次の頁（`before`＝前の頁の`next`。URLエンコード。同じ`before`は続けて頼まない）を読む。行・詳細へ渡す札は`LatticeChartSnapshot.merged`（snapshotの札＋頁の札、同じidはsnapshotが勝つ。メンバーも頁の分を足す）で、ツリー・担当・レール・数には混ぜない。並びは`LatticeHistory`の既存の規則（新しい`doneAt`順、無いものは最後でid順）。新しいsnapshotの`history.closed`が頁を読んだ時（最初の頁の`closed`）と違えば、頁を捨てずに最初の頁を読み直して置き換える（時計は使わない）。失敗（503・切断・400）は、読めた行を残して終わりに「続きを読めませんでした。」と「読み直す」（`lattice-history-failed`・`lattice-history-retry`）：同じ頁をもう一度、400の後は最初の頁から。`verified`・`last_verified`でない頁は札を持たず、エラーの行も出さない。旧本体は404：snapshotの`cards`に閉じた札が残っているのでそれだけを出し、その工程表を開いている間は頁を頼まない（過去ログを出て戻ると、もう一度試す）。詳細は頁の札のまま開く（前の工程・接続は無い）。

## 接続の行と札（a161）

接続（他条件に接続・優先接続）は辺ではなく、線・粒には一切ならない。出す場所は接続の区画（ツールバーの接続 N・レールの鎖の印・右の取っ手とパネル・iPhoneの横に送る札）と、札自身の「接続 N」の印だけ。前工程（同じ工程表の`edges`）は線のまま、辺の札は「前工程：◯◯」（◯◯＝終わりを待たれている札の担当、いなければ担当なし）で、接続のパネルには出さない。データは札の`connections[]`（開いたものだけ。`state`が無いか`open`）と`externals[]`だけ。旧本体（`connections`・`externals`・`counts.connections`が無い）は接続0・空のパネルで、エラーにしない。`waits[]`は読まない。

1行でその行だけが読める（`LatticeConnectionRow`・`LatticeConnectionRowView`、広い面のパネルもiPhoneの横に送る札も同じ。古い`since`順、時刻が無いものは最後）：つながれている工程の題＋担当の顔＋接続 N、「担当 ◯◯」（`card.owner`、無ければ担当なし）、理由（書かれたまま1行）、種類ごとの文。
- task：「この工程の完了が条件になっています」・`externals[]`の題（無ければ「ほかの工程表の工程」）・「<工程表の名前>の工程表」（無ければ「ほかの工程表」）・「つくっている」＋作り手＋状態（`externals[]`に状態が無ければ「読めていません」。作業中に分は付けない）。ボタン：会話を開く（作り手が名簿にいる時）、工程へ移動（`LatticeChartScreen.openCard`→`LatticeHomeView`が`.card(projectId, cardId)`を積み、その工程表をその札で開く）。作り手がブロックの行は赤で強調（取っ手の件数も赤）。
- schedule：「予定の結果が条件になっています」だけ（予定の名前・次の確認は未提供）。工程へ移動なし。
- priority：「<Botの顔・名前>が、着手できるようになったらすぐ動きたいと伝えています」。工程へ移動はその札へ送る。

読み上げは「「<題>」（担当 <名前>）は、」＋task「「<相手の工程>」（<工程表>）の完了が条件になっています。つくっているのは<作り手>、<状態>」／schedule「予定の結果が条件になっています」／priority「<名前>が、着手できるようになったらすぐ動きたいと伝えています」。札の印は「接続 N」（開いた接続の数）。空は「接続している工程はありません。」。

## 失敗と端の表示

screen-specの表をそのまま描く。図がある間は消さない（帯と薄さで伝える）。

| 条件 | 表示 | 自分で抜ける道 |
| --- | --- | --- |
| `state: unverified` | 琥珀の帯・「統括と話す」 | 次のsnapshot |
| `state: last_verified` | 青灰の帯（verifiedAtのJST）・図を薄く・「統括と話す」 | 次のsnapshot |
| `state: unavailable` | 閉じたつぼみの面・「一覧へ戻る」（`leave`） | 次のsnapshot |
| `degraded` | 上の帯に「最新の記録を読み直しています…」「メンバー情報を読み直しています…」 | 次のsnapshot |
| 切断・503・35秒無通信 | 「工程表に再接続しています…」・図を薄く | 上の再接続 |
| 404（見つからない） | 「この工程表は見つかりません。」・「一覧へ戻る」（`leave`：経路を空にして根の一覧へ。戻るでこの画面へは戻らない） | 利用者が戻る |
| 404（旧本体） | 「このサーバーではまだ工程表を使えません。」・「閉じる」（`leave`） | 60秒ごとに確かめ直す（一覧は10秒ごと） |
| 書かれた担当（producerが無くlaneがある） | lane の文字そのままと頭文字の顔。メンバーのレーンの後ろに自分のレーン。会話は開けない。左のレールには出さない。接続の行の担当と前工程の札も同じ決まり（接続の行＝つながれている札の担当、前工程の札＝終わりを待たれている札の担当）。[Owner on screen](../lattice/README.md#projection-rules-projectionmjs) | 本人が着手すると producer になり顔へ変わる |
| 指揮官が担当（producer/waiter が予約値 `owner`） | アプリの指揮官のプロフィール（`AppStore.owner` の名前と写真。分からない間は「指揮官」と頭文字）。生の語は出さない。会話は開けない。左のレールには出さない。メンバーと同じく自分のレーン。[Owner as an owner](../lattice/screen-spec.md) | 指揮官の名前が読めれば次の描画で名前になる |
| 名簿にない担当 | 「?」と「名簿にないメンバー」。線と状態は消さない。会話を開くは押せない（Webの`canChat`と同じ） | 名簿に入れば次のsnapshotで名前になる |

## ツリー

**a98（Owner 2026-11-14 OK「よし進めろ。」、a99で作る）。** 正本は[screen-spec「ツリー」「Structure layout」](../lattice/screen-spec.md)。ここではApple側の部品だけを書く。

- 配置：`LatticeStructure`（`Core/LatticeChart.swift`、純粋）。入力はsnapshotだけ。出ている札（`archived`でない＝担当のレーンと同じ札）を、辺でつながった塊ごとに上から（塊の最初の札のsnapshotの順。辺の無い札は最後）、列＝depth（担当と同じ）、行＝前の工程の行の平均（丸め）とその列の次の空き行の大きい方。出力は札のid → 列・行と、描く辺（両端が出ている札の`edges`）。広い面とiPhoneは同じ結果を、大きさだけ変えて描く。
- 寸法：`LatticeLayout(_ structure:, snapshot:, size:)`が列・行を枠へ直す。`.cards`＝担当の札の大きさと列の間隔（184pt）、行は行の中で一番高い札＋積みの間隔。`.icons`＝顔32pt・列96pt・行52pt（作業中の札がある行は＋32pt、題の分）。`left`（0列目の左端）と`rowBands`（行の上端と高さ）を持つ。担当のレーンの`LatticeLayout`は`left`＝名前の列の右、`rowBands`は空。
- 最古ゴール（2026-12-19）：`LatticeChartSnapshot.focus`（`{planKey, goalCardIds, cardIds}`、無ければ印なし。`goalCardIds`が無い古い本体は木だけ描く）。`oldest(_:)`が札を`LatticeOldest`（goal＝ゴールの札、tree＝木のほかの札、none）に分け、`LatticeCardView`・`LatticeRailRow`・`LatticeIconMap`の顔へ渡す。`cardIds`の全部に橙の太い枠、「◆ 最古ゴール」の札は`goalCardIds`だけ、ほかの木の札は枠線だけの「最古ゴールの木」（色だけにしない）。`LatticeEdgesLayer`には`oldestTreeIDs`を渡し、両端が木の中の辺を橙で描く。VoiceOverは`LatticeText.cardLabel(oldest:)`の先頭に「最古ゴール、」／「最古ゴールの木、」。仕様は`screen-spec.md`のCard states。
- 広い面（Mac・iPad）：担当と同じ`LatticeChartScreen.board`を`tree: true`で使う。担当のレーンと同じ`LatticeCardView`・`LatticeEdgesLayer`（線・待ちの粒）・前工程の札を、レーンの帯と名前の列なしで置く。根・まとまり・親子の箱と肘の線は描かない。押すと詳細、強調は担当と同じ。
- iPhone（と幅が760未満の時）：`LatticeIconMap`が、同じ位置に担当の小さな顔（`LatticeAvatar`、レールの顔と同じく作業中は回る弧、ブロックは赤い点。担当なしは点線の丸）を置き、作業中の札は顔の下に題（2行まで）。辺は同じ線で、札の文字は出さない。顔を押すと、その札を広い面と同じ`LatticeCardView`で顔の上に出す（上に入らない一番上の行は顔の下。`LatticeChartScreen`の`@State`）。その札を押すと詳細のsheet、ほかを押すと閉じ、別の顔を押すとそちらへ移る。
- 出す札：`archived`でない札（サーバーが付ける。決まりは[README Projection rules](../lattice/README.md#projection-rules-projectionmjs)が正本。最後の決まり（Owner 2026-11-14）：終わった札は次の札が全部終わったら消え、次の札が無い終わった札（単発か最後の札）はすぐ消える（a109）。終わっていない札は必ず出る。木はLattice 0.100.0 の `trees` が返す）。分数は札の `counted` で数える。アプリは印をそのまま使い、自分で決めない。
- 数（a96）：分数（上の帯の輪・根・まとまりの done/total）は、札の `counted` が真の札だけを数える（まだ終わりきっていない木の全部の工程、消えた札も含む）。`counted` の無い古い子では `archived` でない札を数える。
- 置き換えで消える物：`LatticeTree`・`LatticeTreeLink`・`LatticeTreeArc`・`LatticeTreeCardBox`、識別子`lattice-tree-phase-*`・`lattice-tree-root`。残す識別子：`lattice-view-tree`・`lattice-center-picker`。札は`lattice-tree-box-<札のid>`（広い面）・`lattice-tree-icon-<札のid>`（iPhone）。
- 試験：`LatticeChartTests.testStructureRowsFollowTheDependencies`（列・塊の順・行：一本道はまっすぐ、兄弟は下へ積む、合流は前の工程の行の平均、辺の無い札は最後・描く辺・読む順）、`testStructureLayoutDrawsCardsWithoutLanesAndIconsWithRoomForTitles`（寸法）、`LatticeChartUITests.testTreeBoxOpensDetailAndTheOverviewHasABackToTheChart`（iPhoneの顔→札→詳細）。

## 線の層

`LatticeEdgesLayer`はツリーと担当が共用する。線は盤を縦横とも2,048pt以下のタイルに分け、タイルごとの`Canvas`で描く（1枚の`Canvas`は盤が高いと何も描かない。iPadシミュレータ2倍で高さ約6,600ptは出て約6,980ptで消える。iPhoneは約2,500ptで出て約4,600ptで消える）。各`Canvas`はタイルの原点だけずらして同じ描画を行い、外接矩形がタイルに掛からない辺は飛ばす。線の見た目と粒の層は変えない。

- タイルの原点と大きさは位置で決まる固定値で、盤の大きさが変わると最後の行と列だけが変わる。
- 左上を基準に置く。タイルに遷移とアニメーションは付けない。各タイルは自分の枠で切り、重ねない（半透明の線は重なると濃い帯になる）。
- 層は状態を持たない。描く内容はsnapshot・layout・強調・タイルの矩形だけで決まる。

### 状態遷移（層の入力を持つ`LatticeChartModel.connection`）

粒は`live`の間だけ動く。線は最後に受けたsnapshotを描く。

```mermaid
stateDiagram-v2
  [*] --> connecting
  connecting --> live: snapshotを受信
  live --> reconnecting: 切断・35秒無通信
  connecting --> reconnecting: 接続失敗
  reconnecting --> live: snapshotを受信
  connecting --> notFound: 404 LATTICE_CHART_NOT_FOUND（終了）
  reconnecting --> notFound: 404 LATTICE_CHART_NOT_FOUND（終了）
  connecting --> unsupported: 他の404（60秒ごとに再接続）
  reconnecting --> unsupported: 他の404
  unsupported --> live: snapshotを受信
  connecting --> failed: 認証の異常（終了）
  reconnecting --> failed: 認証の異常（終了）
  live --> failed: 認証の異常（終了）
```

### 機能図

```mermaid
flowchart LR
  Board["LatticeChartScreen.board / LatticeIconMap（ツリー・担当）"] --> Edges["LatticeEdgesLayer"]
  Edges --> Tiles["タイル（2,048 x 2,048pt以下）ごとの Canvas：線と矢じり"]
  Edges --> Particles["LatticeParticles（盤全体の1枚、Core Animationの層）：粒"]
```

### データの流れ

```mermaid
flowchart LR
  Snapshot["LatticeChartSnapshot（辺）"] --> Edges["LatticeEdgesLayer"]
  Layout["LatticeLayout（札の枠、盤の大きさ）"] --> Edges
  Edges -->|"タイルの数と原点は盤の大きさから"| Canvas["タイルの Canvas（translate して draw）"]
  Edges -->|"待ちの辺の曲線"| Particles["LatticeParticles"]
```

## 札の中身

上から状態の行、題（2行まで、続きは…）、1行の注記（ブロック＝理由、作業中＝◯◯がつくっています、ほか＝担当 ◯◯／担当なし）。札の高さ（`LatticeLayout.cardHeight` 116）は3つが重ならない高さ（screen-spec「Card body」）。

## 動き

`screen-spec.md`「Motion」の数値を使う。札の状態の変化・新しい札・一覧の更新は`spring(response: 0.45, dampingFraction: 0.82)`（`LatticeChartModel.apply`と盤の`.animation(value: snapshot)`）。`LatticeEdgesLayer`の辺は`Canvas`で内容が変わった時だけ描き、前工程の粒はCore Animationの層が動かす（作業グラフと同じ作り。ブロックの辺は半分の速さ、接続中でない時と動きを減らす設定では層を外す）。間隔・移動時間・回転の数値は変えない。作業中の弧`LatticeWorkingArc`の回転もCore Animation（直径ぶんの枠を持ち、切り抜かず、層のbounds・positionを中央に置く）。粒と弧のアニメーションは`isRemovedOnCompletion = false`で、粒は内容（解決後の色を含む）が変わった分だけ作り直すので、`TimelineView`の刻みやタップで位相は戻らない。止まりの脈・着手可のレールの輪・仕事中の点（`BotPresenceDot`）の明滅はCore Animationの透明度（`View.breathing`）で、アプリは何も描き直さない。画面が変わらない間の繰り返しに`phaseAnimator`や繰り返しの`symbolEffect`は使わない（毎フレームアプリが描き直し、CPUを使い続ける）。完了は`symbolEffect(.bounce)`＋`LatticeBloom`。動きを減らす設定では粒・回転・脈・花を出さず、0.2秒の切り替えだけにする。

## 色

メンバーの色は`LatticePalette.accent(_ person:)`の一か所で決める。アバター画像の代表色（会話と同じ`AvatarTone`）を使い、画像が無いか灰色なら設定の色。指揮官と名簿にないメンバーは変えない。画像は`AppStore.bots`が`LatticePalette.roster`へ写したものを読む。作業中・着手可の文字は`readable`で、ライトは濃く・ダークは明るくして4.5:1を保つ。

`LatticePalette`はライトとダークの両方を持つ。アプリ全体は`UIUserInterfaceStyle=Light`で固定（[iOS README](../../../../ios/BellBot/README.md)）なので、実機では今はライトで出る。DEBUGの`-bellbot-color-scheme dark`は写真用。

## 試験

- `BellBotTests/LatticeChartTests.swift`：ツリーの配置（a98の後はLatticeStructure。上の「ツリー」の試験の行）・archived（描かない）・過去ログの日ごとの並び・閉じたツリーの数と頁の合流・頁の追記・失敗・旧本体の404（a457）・数（`counted`の札だけ、完了は完了＋取り下げ。a96）・レーンの順・列・詳細の次の工程にカードの`waiters`（別の工程表の待ち手。古い順、取り下げは出さない、押すとその工程表のその札。線・チップ・数には出さない）・接続の行（種類ごとの文・古い順・他の工程表の穴埋め・旧本体）と前工程の札の文・詳細（次の工程の札が渡された幅を超えない＝testFlowLayoutKeepsLongChipsInsideTheProposedWidth。a110）・帯・粒・札の置き場所・時刻・新しい完了・一覧の読み取り・止め一覧の行（並び・時刻・担当の決まり・読み上げ）と外すの答え・詳細の決裁（指揮官の札だけ聞く・状態の語・形違いは出さない。testDecisionAskedOnlyForOwnerCardsAndOnlyKnownShapesShow）。
- `BellBotUITests/LatticeChartUITests.swift`（iPhone実機、`test/helpers/lattice-ui-server.mjs`＝`BELLTEAM_LATTICE_FIXTURE_URL`）：一覧・工程表・接続・詳細のライト/ダークの写真と、未検証・最後に確認できた状態・名簿にない担当・再接続・読めない工程表。
- Chart settings UI tests use the same fixture to verify the saved switch, readback after an uncertain write, and the two distinct 404 responses.
- `BellBotUITests/LatticeTabletUITests.swift`（iPad実機、同じfixture）：縦・横で、工程表（ツリー・担当・過去ログ）を開いたままサイドバーの予定・メンバー・相関図が本物のタッチで効くこと、接続が既定で畳まれ、開いて畳めること。
- Macの写真は使い捨ての自己描画のコピーで撮る（repoに入れない）。

## 未対応（契約にデータが無いもの）

一覧の札の「いちばん長い待ち」と縮小図、工程ごとの起票者は、`bellteam.lattice-charts.v1`・`lattice-chart.v1`に項目が無いため描かない。
