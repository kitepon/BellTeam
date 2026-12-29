# 相関図（work graph）の描画

[全体図](overview.md) / [機能索引](function-index.md)。データの契約と動きの仕様は [work-graph module](../work-graph/README.md) と [behavior-spec](../work-graph/behavior-spec.md) が正本で、ここではApple側の部品と状態の持ち主だけを書く。数値（力・時間・大きさ・色）は仕様から写し、ここへ複製しない。以下のファイル名は`ios/BellBot/BellBot/`からの相対名。

## 部品

```mermaid
flowchart LR
  Nav["iPhone/iPad: タブ 相関図<br/>Mac: サイドバーの相関図 → MainWindow.bringToFront(work-graph)<br/>開いていれば前へ、無ければopenWindow（窓は1つだけ）"] --> View["Views/WorkGraphView.swift<br/>TimelineView(.animation, paused: still または背景) + Canvas<br/>空・再接続中・一部欠落・未対応の表示"]
  View --> Model["Core/WorkGraphModel.swift<br/>WorkGraphModel（参照型・botId鍵）<br/>描画中の図・シミュレーション・接続状態"]
  Model --> Stream["BellAPI.eventStream(path:)<br/>GET /api/work-graph/events"]
  Stream --> Model
  Stream -->|"snapshot.edges[] と edge-start / edge-update の edge"| Decode["WorkGraphEdge.init(from:)<br/>seat は任意・寛容に読む：seat.kind == fork の object だけ fork（forkId は文字列かnull）<br/>seat が無い・型が違う・未知のkind・forkId が文字列でない → 無し（本体の席の辺。読み込みは壊れない）"]
  Decode -->|"fork あり"| Fork["WorkGraphEdge.isFork<br/>baseDash = 6pt 線・4pt 隙間（本体の席は実線）<br/>chipText = 「分身：」＋label（labelがnull・空なら札なし）"]
  Fork -->|"baseDash（被覆と導線の2本とも。butt端）"| View
  Fork -->|"chipText（測る文＝描く文）"| Chips
  Model --> Sim["WorkGraphSimulation（純粋）<br/>力学・入退場・点滅位相・流れの点"]
  Model -->|"毎コマ（step、衝突の前）"| Clear["WorkGraphModel.clearanceForces<br/>関係ないメンバーの四角（アイコン＋描く名前、6pt広げる）を<br/>線と、ふさがれた札から押し出す（kc 0.003）<br/>線の両端は逆の押し、自分の端に当たる札は線を伸ばす"]
  Chips -->|"札の大きさ（Chip.size）"| Clear
  Model -->|"30コマごと（step末尾）"| Uncross["WorkGraphModel.bestSwap(_:_:clear:)<br/>直線の線の交差と、関係ないメンバーの四角（広げない）を通る線を各1回と数え、最も減る2人（同数は並び順の先）の位置と速度を入れ替える<br/>αは変えない"]
  Uncross -->|"入れ替えた2人: glideFrom・glideAt"| Look["WorkGraphModel.appearance<br/>描く位置はglideFromから新しい位置へ（enter曲線）<br/>動きを減らす設定は200msの出て入る"]
  Look --> View
  View -->|"名前ごとに3ptのcanvas色の縁取り（8方向の同じ文字）を先に描く"| Halo["WorkGraphView.drawNode"]
  View --> Avatar["AvatarView（Canvas symbols）<br/>GET /api/bots/:id/avatar?v=avatarVersion"]
  View -->|"毎フレームの線・指しているメンバー・Macのポインタが乗る線"| Chips["WorkGraphModel.layoutChips<br/>札をlatch frameで一度だけ作り辺の終わりまで残す<br/>置き場所（位置tと側。85個。札の枠を4pt広げた範囲を描画範囲Dの内側へ滑らせてから障害物を調べる。Dより高い札はOversize＝空きspotなし）・blocked・指した札・待つ札の見せ方（peek。Oversizeは高さDの箱で文を送る）<br/>名前の置き場所（下→上→隠す）と見せるメンバー"]
  Drawable["WorkGraphModel.drawable（描画範囲D）<br/>安全域・タブを除き四方24pt内側"] -->|"D"| Chips
  Drawable -->|"札の最大幅 = min(180pt, D幅 − 8pt)"| Measure["WorkGraphView.chipSize(_:maxWidth:)<br/>折り返して高さが決まる（行の高さ16pt）<br/>文の欄の幅は textColumn(札の幅) = 札の幅 − アイコン − 22pt。測る時も描く時（drawTag）も同じ欄"]
  Measure -->|"札の大きさ（折り返しで高くなればOversizeになる）"| Chips
  Wheel["Mac: PeekScrollCatcher<br/>窓のトラックパッド・ホイール（触れる操作は受けない）"] -->|"scrollPeek(by:at:) ポインタが最前面のOversizeの箱の中"| Chips
  Press -->|"iPhone: updatePress(scrollsPeek:) 箱の中で始めた縦のドラッグ。メンバーの範囲で始めた押下は送らない"| Chips
  View -->|"押下・指した位置"| Hit["WorkGraphModel.hit(at:)<br/>メンバー（44pt四方以上）＞札＞blockedの札＞線"]
  Hit -->|"member: botId（押した時に決める）"| Press["WorkGraphPress<br/>10pt未満・500ms未満ならタップ<br/>500ms以上は長押しで開かない<br/>@State（取消・終了・scene喪失でnilへ戻る）"]
  Hit -->|"chip / edge"| Chips
  Press -->|"タップ（10pt未満・500ms未満）の押した位置"| Tap["WorkGraphModel.tap(at:)<br/>tappedEdge: 線→その辺 / 見せている札→そのまま / それ以外→消す"]
  Tap -->|"iPhone/iPad: tappedEdge"| Chips
  Press -->|"ChatTarget.bot(botId)"| Route["AppStore.openConversation<br/>通知のタップと同じ会話の経路"]
  Route --> Chat["iPhone/iPad: 会話タブのConversationView<br/>戻ると相関図のタブへ（縮んだiPadは一覧の列へ戻る操作で）"]
  Route --> Main["Mac: 相関図の窓は残し<br/>MainWindow.bringToFrontで本体の窓を前へ（無ければ開く）"]
```

| 部品 | 持つもの | 持たないもの |
| --- | --- | --- |
| `WorkGraphModel` | 描画中のnodes/edges（botId・edge id鍵）、epoch/version、各nodeの位置・速度・入退場の開始時刻、熱α、接続状態（接続中・再接続中・degraded・未対応）、再接続の待ち時間。各edgeの札（`Line.chip`：置いたt・現れた時刻・nullへ戻った時刻・最後の文）と、最後のフレームの札の層（`chips`）と線（タップ判定用）、iPhone/iPadで線をタップして札を見せている辺（`tappedEdge`）。札の大きさ（`Chip.size`、`layoutChips`が毎コマ書く。clearanceが読む）。最前面にあるOversize chipの文の送り（`peekScroll`）。描くものが無く退場・線の消える動きも終わった印（`still`、Published。`step`が次の回で立て、変化を当てる`finish`が倒す）。生きているメンバー数（`liveCount`、bodiesが変わるまで覚える）と名前の文字幅（`nameWidth`、名前ごとに一度測る） | 永続状態（無い）。HTTPの再試行の判断以外の通信 |
| `WorkGraphSimulation` | 1フレームの力計算と積分、入退場の補間、点滅の不透明度、流れの点の位置 | 状態の保持（引数で受けて返す） |
| `WorkGraphView` | 1つのTimelineViewと1つのCanvas。描画順は辺→blockedの札→node（名前を含む）→重ならない札→指している札。札の文の測定（`chipSize(_:maxWidth:)`、文と幅ごとに一度だけ測って覚える。最大幅は`chipMaxWidth(in:)`）と描画（Oversize chipは箱の中で文を送って切る）。Macのスクロール受け（`PeekScrollCatcher`）。アクセシビリティ要素の一覧。押下中の`WorkGraphPress`（`@State`。押している間だけtrueの`@GestureState`が戻る時に消す）とMacのポインタ位置（hover） | 位置・札の置き場所の計算（モデルが持つ）。会話を開く画面遷移（`AppStore.openConversation`が持つ） |
| `WorkGraphPress` | 押した位置・時刻・押した時のbotId・10pt以上動いたか・今の指の位置（iPhone/iPadの札を出す位置）。タップの判定（`isTap`：10pt未満・500ms未満。メンバーも線も同じ） | 図の状態（押した後の変化を見ない） |

## 流れ

| 段階 | 処理 |
| --- | --- |
| 開く | 画面が見えてactiveの間だけ`GET /api/work-graph/events`を開く。最初の`snapshot`で描画中の図を置き換える（2回目以降の接続ではbotId/edge idで差分を取り、両方にあるnodeは位置を保つ） |
| 変更 | `change`はepochが一致し`version == 前回 + 1`の時だけ順に適用。それ以外（欠番・新epoch・解釈失敗）は接続を閉じて取り直す |
| 入退場 | member-enterは画面外の決まった角度から飛び込み、member-leaveは中心から外へ飛び去る。leave開始後のnodeは力を出さない |
| 辺 | edge-startで線が依頼元から伸び、その後に点が依頼元から依頼先へ流れる。edge-endで薄れて消える |
| 分身の辺 | work-graph README「Projection rules > Fork edge」、behavior-spec.md「Edges and the flow effect > Fork edges」。`seat: {kind: "fork", forkId}`を持つ辺（読み取り専用の分身への問い合わせ）。経路・流れ・矢じり・steeredの見た目・始まりと終わり・札の置き場所は本体の席の辺と同じで、違うのは2点だけ。土台の線（被覆7ptと導線2.5ptの2本）を破線（6pt線・4pt隙間。丸い端だと隙間が埋まるので端は平ら）にする。札の文は「分身：」＋`label`の1つの文として折り返し、測る（`chipText`）。`label`がnullなら札なし（破線だけが分身の印）。分身の辺は`working`にしない：`working`はサーバーが送る`node.state`だけで決まり、クライアントは辺から導かない。`seat`が無い辺は本体の席。`seat`が読めない形（型違い・未知のkind・文字列でない`forkId`）でも辺は本体の席として読み、図は壊れない |
| 交差の解消 | behavior-spec.md「Uncrossing swaps」。`step`の末尾で、進めたコマ数（`dt × 60`）が30たまるごとに1回。開いた線（`endedAt`なし）で両端が退場中でないものを、A→BもB→Aも1本の直線として`crossings`/`bestSwap`（layout-sim.mjsの写し）に渡す。2本が端を共有すれば交差に数えない。線を持つ人を含む組ごとに、入れ替えて減る交差を数え、1以上減る中で最大の1組（同数はbotId順の先）の`position`と`velocity`を入れ替える（αは変えない）。減る組が無ければ入れ替えない。入れ替えた人は`glideFrom`（入れ替え前の描いた位置）と`glideAt`を持ち、`appearance`が700msでenter曲線に沿って新しい位置へ滑らせる。入場中の人は`glideFrom`を持たず、入場の補間のまま新しい位置へ向かう。動きを減らす設定では滑らせず、200msの前半は元の位置で消え、後半は新しい位置で現れる。線と札は描いた位置に従う |
| clearance | behavior-spec.md「Clearance」、layout-sim.mjsの写し。`step`が毎コマ、ばね・斥力の後・積分の前に`clearanceForces`の力を足す（αで掛ける）。メンバーの四角＝アイコンの正方形と描く名前の文字の四角（`placeName`。隠れた名前は含めない）の合併。線の押しは開いた線ごと（A→BとB→Aは1本、二人で1回）、札の押しと線の伸びは札を持つ依頼ごと（A→BとB→Aの札はそれぞれ働く）に行う。両端でない退場中でないメンバーCについて、線がCの四角（6pt広げる）に入れば、Cを線の最近点から押し出し（kc = 0.003）、両端は逆向きに`1−t`・`t`で受ける（Cの中心が線の真上なら線の法線）。札がふさがれていれば（`layoutChips`が書いた`Chip.size`で、全spot（85個）が自分の端を含む全メンバーの四角にふさがる）、`t = 0.5`中心の札の四角（4pt広げる）がCの四角（広げない）に触れる時、Cを札の中心から押し出し両端は半分ずつ。ふさがれた札が自分の端に触れていれば両端を線に沿って離す。札を持たない線（`label`なし・消え際）は札の力が無い。衝突・境界・札の置き場所は変えない |
| 熱 | 変更を適用した時と大きさが変わった時にα=1。毎フレーム減衰し、下限で漂い続ける |
| 切断 | 通信の失敗・終了、または35秒無通信。最後の図を残し、点滅と流れを止め、彩度を落として`再接続中…`を出す。直ちに、その後1,2,4,8,15,15…秒（±20%）で再接続し、開いている間は諦めない |
| degraded | 空でない間は図を出したまま`一部の情報を取得できていません`を出す |
| 未対応 | 旧サーバーで404の時は`このサーバーでは相関図をまだ使えません`を出し、60秒に1回だけ確かめ直す（速い再試行はしない）。本体が入れ替わって次のsnapshotが届いたら描き始める。止まるのは取消と認証失敗（出口はログイン）だけ |
| 読めない応答 | 図を残して`相関図の応答を読めませんでした。再接続しています…`を出し、同じ待ち時間で再接続を続ける |
| 背景 | iOSで背景へ回る、Macで窓を閉じる時は接続を閉じる。戻ったら接続し、snapshotとの差分を描く |
| メンバーのタップ | behavior-spec.md「Tap or click on a member」。押した時に`member(at:)`でbotIdを決める（描画と同じ`frames`の位置、アイコンと名前の各四角を44pt四方まで広げる）。タップ判定の順は`hit(at:)`の メンバー＞重ならない札＞blockedの札＞線 で、メンバーの範囲で始まった押下は上に札があってもメンバーへ行く。10pt未満の移動・500ms未満で離したら、そのbotIdで`AppStore.openConversation(.bot(botId))`。500ms以上は長押しで開かない（別の長押しジェスチャは持たない）。退場中のnodeも押せ、離すまでに消えても開く。削除済みBotは会話側の通常の扱い。押下の記録は`@State<WorkGraphPress?>`で持つ（ジェスチャのコールバックから`@GestureState`を読まない）。新しい押下かどうかは位置でなく、記録がnilかどうか（`WorkGraphModel.updatePress`が、nilなら押した位置でbotIdを決める）。取り消された押下はonEndedに来ないが、押している間だけtrueの`@GestureState`（`pressing`、`.updating`でtrueにする）が取消でも終了でもfalseへ戻り、`onChange(of: pressing)`が記録を消すので古い押下は次へ残らない（同じ位置に別のメンバーがいればそちらを開く）。離す時はonEndedが記録を読んで使い、すぐ消す。最初の標本が結合されて既に10pt以上動いていても、動いた扱い。見えなくなる・scenePhaseが変わる時はMacのポインタ（hover）と押下の記録を消す。時刻は描画と同じ`WorkGraphModel.now`（`Date`）で測る（`DragGesture.Value.time`もDateだが、押下と離しで同じ時計を使うため使わない）。iPhone/iPadは会話タブへ移り、その会話から戻ると相関図のタブへ帰る（iPhoneは`chatPath`が空になった時、縮んだiPadは`NavigationSplitView`が一覧の列へ戻った時に`AppStore.returnFromConversation`）。タブを離れた相関図は接続を閉じ、戻ると再接続して差分を描く。Macは相関図の窓を残し、本体の窓を前へ出す（閉じていれば`openWindow(id: "main")`で開く。前へ出せなかった時は相関図の窓に理由を出す）。ポインタを重ねるだけでは開かない |
| 札 | behavior-spec.md「Edges」。`layoutChips`が毎フレーム、始まった順（サーバーの`startedAt`、同時なら線のID順、`labelOrder`）に処理する。latch frame（`label`があり、両端の入場700ms・動きを減らす設定で200msが終わった最初のフレーム。退場中・もういない端は終わった扱い）で札を一度だけ作る。配置slotを得た札は、最初に置いた時から辺の終わり（線と一緒に300ms）まで表示を続ける。混んだ図（開いた依頼が10本超）でも線が120pt未満でも、配置済み札が3秒で消えたり、指した時だけ現れたりしない。空きslotを待つ札は配置済みとは別で、下記のhover/tap中だけ一時表示する。文が変われば折り返しだけ変わる。`label`がnullへ戻れば300msで消える。置き場所（`WorkGraphModel.chipSpots`。layout-sim.mjsの`chipSpots`）は位置`t`と側の組85個で、`t = 0.5, 0.45, 0.55, 0.4, 0.6, … 0.1, 0.9`の17位置を中央に近い順に、位置ごとに中心・上（札の下端が点）・下（上端が点）・左（右端が点）・右（左端が点）の順で試し、最初の空きを取る。上下左右は線が直でも曲でも画面の向き。中心は従来の札（線の上に浮いて尖りで点を指す）、ほかの側は点に縁を当てた札で尖りは描かない（`chipFrame(at:size:side:)`）。障害物は、アイコンの四角・描いている名前の文字の四角（`nameText`。不透明度0の名前と隠れた名前は除く）・先に置いた札（blockedも含む）で、どれも4pt広げて判定する。退場中（Leave、600ms）のメンバーのアイコンも名前も障害物ではない（札は無視する）。空くまでは描かず、最初に出る時は200msで現れる。今のspot（`Chip.t`と`Chip.side`）が空いていれば動かさず、ふさがれば最初の空きへ、どこも空かなければ今のspotのままblocked（線のすぐ上・メンバーと名前と重ならない札の下に描く。空けば戻る）。描いた札は隠さない。指す位置はMacがポインタ、iPhone/iPadは押している指（タップと長押し）。指した札は一番上に描く。空きが無く待つ札（描いていない札）は、Macでは線へポインタを重ねている間、iPhone/iPadでは線をタップしてから次の別のタップまで、`t = 0.5`に一番上（`chips.above`）へ描き、そうでなくなれば待つ状態へ戻る（置き場所は取らず、ほかの札の障害物にもならない）。開いた線だけが対象で、`peek`で渡す辺が`endedAt`済み・`label`がnullなら出さない。タップ（`isTap`）は押した位置の`hit(at:)`で決める：線ならその辺へ見せる札を移す（別の線なら移る）／見せている札そのものは動かさない／メンバー・空いた所・ほかの札は消す。メンバーのタップは従来どおり会話を開く。描いている札（`t`あり）には線のタップで何も足さない（指した時の最前面は従来どおり）。**画面内（On screen）**：札の最大幅は`min(180pt, D幅 − 8pt)`（`WorkGraphView.chipMaxWidth(in:)`。Dは`WorkGraphModel.drawable`）。各spotの枠（`chipFrame(at:size:side:within:)`）を4pt広げた範囲を、障害物を調べる前にDの内側へ必要なだけ縦横別々に滑らせる（`intoArea`。layout-sim.mjsの`intoArea`/`slide`。収まっていれば動かさない）。滑らせた枠が、そのspotの場所（障害物の判定・「空いていれば保つ」・描画）で、blockedの札と`t = 0.5`のpeekにも同じ。中心の札の尖りは、先を線の点に向けたまま根元を札の下端に沿ってずらし、角の丸み（9pt）と根元の半幅（5pt）の内側で止める（`tailBase`）。尖りを含む範囲もDに収まる。ほかの側の札に尖りは無い。**Oversize chip**：4pt広げた札がDより高い（`isOversize`）と滑らせても収まらず、空きspotを持たない。待つ札は描かず、描いていた札が折り返しで高くなれば今のspotのままblockedで、広げた上端をDの上端に当てて同じ列に残る。指し見せ（Macのポインタ、iPhone/iPadの線のタップ・指）は高さがちょうどD（4pt広げて）の箱をDの上端に出し、中の文を`PlacedChip.scroll`ぶん上へ送って見せる。開く時は1行目（scroll 0）で、`0…文の高さ − 箱の高さ`の範囲で送れるので最後の行まで読める。送りは最前面にある間だけ`peekScroll`が持ち、外れれば捨てる。Macは窓のトラックパッド・ホイール（`PeekScrollCatcher`の`scrollPeek(by:at:)`。ポインタが箱の中の時だけ）、iPhone/iPadは箱の中で始めた縦のドラッグ（`updatePress(scrollsPeek:)`。メンバーの範囲で始めた押下はメンバーへ行き送らない。10pt以上動けばタップではないので開いた箱は閉じない）。札を持つ辺、latch frame、85個の並び、フェード、blockedの描画順、`hit`の順、線・メンバー・名前、clearanceの押し（`t = 0.5`の札の枠。滑らせない）は変えない |
| 名前 | The text is drawn centred in its slot and, unless the member is leaving, the slot slides sideways so the text stays inside the visible canvas (4pt margin). behavior-spec.md「Edges」末尾。`frames(_:at:)`が毎コマ（Webと同じく固定せず）決める。下の名前の文字の四角が、他のメンバーのアイコンを4pt広げた四角（退場中のメンバーは除く。入場中は描いた大きさ）に重なるなら、顔の上（アイコンの上端から6pt離す）へ移る。上も重なるなら隠す（`nameHidden`。不透明度0と同じく`nameText`がnilで、札の障害物にならない）。隠れた名前を見せるのは、Macのポインタを重ねたメンバー・iPhone/iPadで指を置いている（長押しを含む）メンバーだけで、`layoutChips(reveal:)`へ`hit(at:)`が返したメンバーを渡す。見せる間は下の位置に描き、障害物にもなる。名前の欄の位置（隠れた名前は下のまま）が押せる範囲で、隠れた名前の欄の押下もメンバーへ行く（`hit(at:)`の順は変えない） |

アクティブクローン（behavior-spec.md「Active clones」）：nodeの`activeCloneCount`（省略可）があれば、`drawNode`が同じアバターを右上へ`0.14×S`ずらして不透明度0.7で1枚だけ後ろに描き、手前に画面地色の2pt枠を付け、アバターが半透明で後ろの1枚が透けないよう地色で下塗りする。合計3以上は手前の右下角に`×N`の札を名前より上に描く。どちらもnodeと同じ不透明度・大きさ・彩度で動く。配置・衝突・タップ範囲・点滅の輪は変えない。アクセシビリティのラベル末尾に`、×N`を足す。変化は`member-update`で届く。

## 仕様との違い（Owner指示、2026-11-08）

- 配置・大きさはbehavior-spec.mdの改訂（描画範囲Dで正規化した力、各軸の広がりに合わせた重力、`S×2.2`の衝突、人数による縮小）と同じ式で、`WorkGraphModel.step`に写している。数値は仕様と[layout-sim.mjs](../work-graph/layout-sim.mjs)が正本。
- 線とアイコンを重ねない：以前のApple独自の押し出し（`S/2+10pt`の円、位置を直接動かす）は、behavior-spec.md「Clearance」の力（`clearanceForces`）に置き換えた。
- 稼働中の点滅の輪（Owner裁定 2026-12-04 K-W93RW2）：色は線・会話の窓と同じ`AvatarTone`（`WorkGraphView.tone`。アバター画像の代表色、画像が無ければ`bot.color`）。色の設定画面は設ける気がない。
- 演出（Owner）：線は依頼元の会話の窓の色（`AvatarTone`、アバター画像からの代表色）を濃くした電線（淡い被覆7pt＋導線2.5pt）。中を同じ色相の明るい筋（破線16/30pt）が90pt/sで依頼元から依頼先へ走る。光はぼかさず太さの違う2本で描く。依頼の文は封筒の印・依頼元の色の左帯と縁・線を指す尖りの付いた白い札。札は最大180pt幅で、文は切らずに折り返し、行の高さ16ptで行数ぶん伸びる（behavior-spec.md、Owner裁定 2026-11-09）。封筒は1行目の高さに置く。
- 描画は1秒30回（TimelineViewのminimumInterval）。毎表示フレームと毎フレームのぼかしで、Mac 115の相関図がCPUを94%使った。
- 時計を止めるのは、描くものが無い時（`still`：生きたメンバー・退場中のメンバー・消えかけの線がどれも無い。仕様「Empty state」No animation）と、窓が背景に回った時（`scenePhase == .background`。Macは最小化・隠す）だけ。メンバーがいる間は仕様どおり動き続ける（α下限0.04のゆるい漂い・点滅・流れの点）ので止めない。変化が届けば`finish`が`still`を倒し、そのコマから動かす。
- 毎コマの重さ（Mac 137で相関図を開いたままCPU 20〜28%）：名前の文字幅と札の大きさを毎コマ測り直し、`liveCount`を名前の置き場所ごとに数え直していた。測った値は文が同じなら同じなので覚えて使い、描く絵は変えない（トロニー 2026-11-13）。
- 札の表示と置き場所は仕様（「Edges」）どおりで、上の「札」の行に書いた。札の形（線の上に浮かせ、下の尖りで線を指す）だけがApple独自で、置き場所の判定は尖りを含む範囲で行う。`label`がnull（要約がまだ無い）の線は札を出さない（読み上げは`<依頼元>から<依頼先>へ依頼`）。
- 応答を読めない時は`相関図の応答を読めませんでした。再接続しています…`を出したまま再接続を続け、読めるsnapshotで消える（止めるには保護の名前と自力の出口が要る、トロニー裁定）。欠番・新epochは仕様どおり取り直す。

## 配置

- iPhone/iPad: 予定・ゴール・相関図・設定の順のタブ（`AppStore.selectedTab`）。全画面。
- Mac: サイドバーの`相関図`ボタンが`WindowGroup("相関図", id: "work-graph")`を開く。最小480×360pt、大きさ変更可。本体の窓は`WindowGroup(id: "main")`で、載せた窓のsessionを`MainWindow.sessionID`に覚える。
- アクセシビリティ: 各メンバーの要素は描いたアイコンの位置に置き、ボタンの役割・ヒント`チャットを開く`・実行で同じ経路を開く。

## 試験

- `BellBotTests/WorkGraphModelTests.swift`: 変更の適用順・欠番での取り直し・snapshot差分で位置を保つ・leaveの猶予なし（サーバー側の責任）・力学1ステップの不変条件（境界・衝突）・札の文の折り返し（行の高さ16pt）・札を置く順（`startedAt`の古い順）。
- 同ファイル（時計）: メンバーがいる間と退場0.6秒の間は`still`が立たず、退場と線の消える動きが終わったコマの次に立ち、変化が届くと倒れる（`testClockStopsOnlyAfterTheLastLeaveAndRestartsOnChange`）。
- 同ファイル（分身の辺）: `seat`がforkの辺を読む（forkId文字列・null・無し）・`seat`なしは本体の席・型違い／未知のkind／文字列でないforkIdの`seat`は無しとして読み辺は壊れない（snapshotとedge-startの両方）・`chipText`が「分身：」＋labelで、本体の席は`label`のまま・labelがnull・空なら札なし（分身の辺でも）・分身の辺を含むsnapshotでメンバーの`working`が変わらない・`baseDash`が分身だけ6pt/4pt・札を測る文と描く文の欄の幅が同じ（`textColumn`で測った高さが`chipSize`の高さと一致する）。
- 同ファイル（札）: latch frameは`label`と両端の入場の終わりを待つ（動きを減らす設定は200ms、退場中の端は終わった扱い）・混んだ図（11本）でも短い線（120pt未満）でも3秒後・60秒後も出続け、辺の終わりに300msで消える・空きが無い札は期限なく待ち、空いたコマで200msで現れる・文の変更は測り直しだけ、nullへ戻ると300msで消える・空いている間は今のspotを保ち、ふさがれた時だけ最初の空きへ移る・置き場所は85個で並びと側の寄せがlayout-sim.mjsの`chipSpots`/`chipBox`と一致し、中心がふさがれた時の行き先（上・下・左・右）と同じ線の5本の広がり方がsimと同じ手順の値に一致する・描いている名前とアイコンには重ならない・不透明度0の名前は障害物にならず、見えたらふさがれて移る・退場中のメンバーのアイコンも名前も障害物でない・空きが無ければ今のspotのままblocked、空けば戻る・タップの順（メンバー＞札＞blockedの札＞線、上に札があってもメンバー）。
- 同ファイル（名前）: 下が他のアイコンに重なる名前は顔の上へ移る・上下とも重なる名前は隠れて障害物にならず、その欄の押下はメンバーへ行く・指している間だけ見えて札がよけ、ほかのメンバーを指しても見えない。
- 同ファイル: タップ範囲の44pt四方・10pt/500msの境目・線/札/空いた所で開かない・押した時のbotIdを退場後も保つ・取り消された押下の後の同じ位置の新しい押下は新しいメンバーを開く・最初の標本が10pt以上動いていれば動いた扱い・400〜500msの押下はタップで500ms以上は開かない・相関図から開いた会話で戻ると相関図のタブへ帰る（縮んだiPadの`returnFromConversation`を含む）。
- 同ファイル（待つ札）: 待つ札の線をタップすると`t = 0.5`で最前面に出て置き場所は取らず、空いた所のタップで待つ状態へ戻る・別の線のタップで見せる札が移る（見せている札そのもののタップは動かさない）・メンバーのタップは線に奪われず見せている札を消す・終わった辺は押せず見せない・Macは線にポインタが乗る間だけ見せる・`isTap`の10pt/500msの境目。
- 同ファイル（clearance）: layout-sim.mjsの`segmentHitsBox`/`nodeBox`/`chipAt`と、1コマの押しの向きと大きさ・ふさがれた札が自分の端に触れた時の線の伸び・`bestSwap`が線の通過を1交差に数えること・`nameHeight`の効きを同じ配置で実行して得た値と一致する。同じ二人の逆向きの依頼の札がどちらも働く（片方の札にだけ触れるメンバーも押される）。
- 同ファイル（交差の解消）: layout-sim.mjsの`crossings`/`bestSwap`を実行して得た値を写した固定の配置（交差する正方形・減らない配置・同数の組・退場中を除く・5人全結合の交差が0にならない）で、数と選ばれる組が一致する・`step`が30コマごとに1組だけ入れ替えて位置と速度を渡しαは変えない・入れ替えた人の描いた位置が連続して700msで新しい位置に着く・動きを減らす設定は200msの出て入る。
- 同ファイル（画面内）: layout-sim.mjsの自己検査と同じ配置（左端に沿う線の中心の札がt = 0.5で右へ滑りx0 = Dの左端・縦そのまま、Oversizeが空きspotを持たずblockedで上端がDの上端・同じ列・描く札1枚）・滑らせるのは外へ出る時だけ（収まる5つの側は動かず、1pt出れば1pt戻る）・最大幅が180ptとD幅 − 8ptの小さい方・滑らせた後も尖りの根元が丸みの内側で先が線の点を指す・Oversizeの指し見せが高さD・1行目から開き最後の行まで送れ外れれば捨てる・iPhoneのドラッグで送りメンバーから始めた押下は送らない。札の試験は図の外に置いた線をDに収めるため、Dを大きく取る（`bigArea`）。
- `BellBotUITests/WorkGraphTapUITests.swift`（iPhone）: fixtureの相関図でハルを押すとハルの会話が開き、戻ると相関図のタブへ帰る。fixtureのURLは`TEST_RUNNER_BELLTEAM_WORK_GRAPH_FIXTURE_URL`。
- 描画の画面写真は`test/helpers/work-graph-server.mjs`（契約どおりのsnapshotとchangeを流すfixture。長い依頼の文2本と`label`がnullの線を含む）で撮る。分身の辺は`/test/reset?mode=fork`の後に起動する（通常の辺1本と`seat.kind: fork`の辺1本。`-bellbot-preview-work-graph`で相関図を開く）。
