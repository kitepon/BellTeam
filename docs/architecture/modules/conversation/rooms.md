# rooms — 会話・履歴

[担当と公開契約](README.md) / [全体図](../diagrams/README.md)。章を旧詳細図から移管した。

## 部屋定義と会話の所有（ルームv2）

`RoomRegistry.create/update/normalizeRoom`が名前・目的・メンバー・**既定の宛先`defaultBotId`**・アバターを検証し、`rooms/<id>/room.json`に保存する。`defaultBotId`は手で決める。未設定または外れたメンバーは、最初のメンバー（`memberIds[0]`）へ戻る（メンバー無しはnull）。メンバー外の指定は`ROOM_DEFAULT_BOT_INVALID`。`refresh`はファイルmetadataでcacheを確認し、現在のBot台帳に照らして正規化する。MCPの参加者資格は`room-access.mjs`の公開helperを使う`callConversationTool`が持つ。MCPは部屋の管理（`list_rooms`/`get_room`/`create_room`/`update_room`/`delete_room`/`invite_to_room`/`leave_room`、作成・更新は`defaultBotId`付き）と`list_room_messages`だけである。部屋への投稿・返信・silentの道具（`sendroommessage`/`respond_to_room`）は廃止した。

**アバターを消す**（Owner指示 2026-12-06）: `PATCH /api/rooms/{id}`に`{"avatar": ""}`か`{"avatar": null}`を送ると、部屋の自前のアバターは未設定（保存値は`""`）になる。`null`は`conversation-facade`の`rooms.update`が`""`へ直してから子へ渡す（子の`room.update`の入力は`avatar: 文字列`のまま）。他の項目は変わらず、あとの更新でも未設定のまま。未設定の部屋は、一覧・取得が`avatar: ""`・`avatarVersion: ""`を返し、`GET /api/rooms/{id}/avatar`は404 `AVATAR_NOT_FOUND`を返す。クライアントはその時、`defaultBotId`のBotのアバターを出す。

部屋の代表Bot（`representativeId`）はOwner指示（2026-12-04）で廃止した。部屋の設定・削除・予定の変更は、Ownerか、その部屋の参加者のBotが行う。古いクライアントが`representativeId`を送っても、古い`room.json`に残っていても、無視する（エラーにせず、次の書き込みで消える）。

## 統合ログ（書込み時に一本へ集める）

Bot間（peer）の行の`requestSummary`（依頼の要約）も、要約の記録（`bellteam.delivery-summary.v1`）が届いた時に同じ`RoomFanIn.record`で、その配送のpeer行を同じ行IDで置き換えて部屋へ書く。経路は[delivery.md](delivery.md#bot間の依頼の要約をpeer行へ付けるpeer-summaryownerの許可-2026-12-04)。

図は[module.c4](module.c4)の`conversation_c_room_fan_in`。

行は自分の時刻の位置に入る。参加前の行の配送状態が後から変わった時と、保存期間の処理が移した回答は、画面が持つ行より前に増えるので、開いたままの会話の`?after=`には出ず、次に最初の頁か古い頁を読んだ時に出る（2027-01-02、直さない: `?after=`で古い行を返すと、配布済みのAppleアプリは末尾へ足し、次の位置がその古い行に戻る）。

- 書き手は二つ: 会話の子（自分の書き込み。dispatcherの`emit`）と、本体の持久受付（Ownerの直接発言・本体が走らせるターンの状態。`application-services`の`onMessage`→`RoomRowFanIn.records`）。
- 行は`ConversationStore.rowsOf(record)`（そのBotの画面と同じ行）から作り、`RoomFanIn.record`がそのメンバーの入っている部屋ごとに`RoomRegistry.appendEntries`で`rooms/ID/timeline.jsonl`へ一行ずつ足す。
- Bot間の受信側の行は、送信者も同じ部屋にいる時は省く（一通は一行）。
- 追記後は部屋のSSE（`timeline` + `roomIds`）で知らせる。読みは`RoomTimeline.view`で、同じ行IDの後の行が前を置き換える。部屋の履歴・recent・export・転送と引用の原本はこれを読む。

Botの発言の行（`message`/`interim`/`machine_event`で`direction: incoming`）は、読む時に`sender: {id, name}`（そのBot）を持つ（`room-timeline.mjs`の`withSender`、古い行も同じ。既にsenderがある行・Ownerの行・peer行は変えない）。クライアントは見出しをsenderから描き、無ければ`bot`へ戻る。

行は `{schema:'bellteam.room-timeline.v1', item}`。`item`はそのメンバーの通常の会話の行そのままに、`id = <botId>:<元の行ID>`、`botId`、`bot:{id,name}`を足したもの。部屋を開く読みはこの一本のログだけで、メンバー別のログを束ねない。追記は部屋ごとに直列で、保存済みの行の後に書く。失敗は診断（`CONVERSATION_ROOM_FANIN_FAILED`）に残し、元の保存は失敗にしない。`watch`はroom/schedule/timelineのstat差分をtopicへ変換する。履歴初出・inode置換・縮小・同サイズ書換えは全体通知へ、通常追記は対象roomへ。Macで親名しか来ない時は既存fileのstatで確認し、名前から対象を推定しない。監視で失敗した時も未知の変更を無視せずallを通知する。

読みは追記分を**最大8 MiBずつ**に区切り、各区切りは最後の改行までを行ごとに読んで索引へ入れ、offsetを進める（`RoomTimeline.readAppended`）。1回で全体を1つの文字列にしない：ログが512 MiB（V8の文字列上限）を超えた部屋は、初回の読み（offset 0）で`ERR_STRING_TOO_LONG`になり、`GET /api/rooms`全体が503になった（2026-12-13、room-6d9a1bb0のtimeline.jsonlが584 MiB）。1行が区切りより長い時は、その行が収まるまで区切りを倍にする。末尾の改行の無い行（書込み中）は次の読みへ残す。

索引は行の本文を持たない（`history-store.md`の`Ref`と同じ作り）：`RoomTimeline`の`TimelineIndex`は行ごとに`key`（ファイル内の`off`/`len`を持つ小さなRef）・`at`・`id`だけを持ち、表示する行は読まれた時にファイルから読んで作る（直近256行だけ残す）。読んだ本文のidがRefと違えば`ROOM_TIMELINE_INVALID`（ログが動いた）。同じ行IDの後の行は、そのRefの`off`/`len`を新しい行へ向けて表示行を捨てる（`at`が変わる時は並べ直す）。32行以下の追記（通常の追記）は、読んだ行をそのまま「表示済み」として残し（`TimelineIndex.prime`）、直後の読みで同じ行をもう一度parseしない。これで612 MBのログ（301,304行、うち`machine_event`が247,635行）を持つ部屋も、索引は行数分の小さな項目だけで済む。同じ形の631 MBのログ（30万行）で、読んで最新行を引くまでのheapは約1055 MBから約384 MB、RSSは約1277 MBから約575 MBへ下がった（計測: 2026-12-13、Node単体）。ログを増やす行の種類や流れは変えない。`messages()`（全行の配列）を求める呼び手だけが、全行を一時的に作る。

部屋一覧の副題（`GET /api/rooms`の各部屋の`summary: {text, botId, at} | null`、Owner 2026-12-04）は、部屋のメンバーの作業要約（Bot一覧の`currentWork.summary`と同じ文）のうち、`summaryStatus: current`で`summaryUpdatedAt`が最も新しいものを`roomSummary`（`http-room-api.mjs`）が選ぶ。誰も持たない時は`null`で、クライアントは従来の最新行・目的を出す。要約が変わるたび、本体は`bots`と同時に`rooms`のtopicを通知する（`application-services`の`TeamBackgroundSummary` notify）ので、メンバー一覧と同じに生きて更新される。`currentWork`は`execution`の公開の窓（`transport.currentWork`）から読み、内部は読まない。

部屋一覧の最新行（`GET /api/rooms`の`recent`）は、部屋の統合ログの最後の行のうち畳まれた機械の行（`machine_event`で`display`が`show`でないもの）を飛ばして選ぶ。表示する席の行は、Bot一覧と同じ`listRecent`でメッセージの形にする（`recentTimeline(sources, keep)`）。

旧の部屋専用ログ（`messages.jsonl`）はオーナーの指示（2026-12-04）で捨てる。`RoomRegistry.initialize`が各部屋の旧ファイルを削除する。統合ログは別名`timeline.jsonl`で、起動より前にメンバーの会話にあった行は取り込まない（新しい行から）。

### 機械席の行とOwnerカード（本体が書く）

図は[module.c4](module.c4)の`conversation_c_room_cards`。

カードは`SecretRequests`/`OwnerQuestions`の変更通知（`botIds`）で`timelineView(botId)`を読み、描画行が変わったカードだけを写す。本体は`RoomRegistry.refresh`の後、そのBotが入っている部屋へ足して、部屋のSSE（`timeline`, `roomIds`）を出す。

`MachineStream`は`onRows(botId, rows)`を持ち、取り込み・期限切れ・回答で行が変わるたびに、そのBotの画面が描く行（`machine_event`: 畳まれたツール行・質問/承認カード・語り）を渡す。省略表（omit）に入る行と考え中の行（thinking）は入れない。考え中は設定で表示が変わるため、部屋へは入れない。カードのうち部屋IDを持つもの（部屋宛の秘密入力）は従来どおり部屋の履歴へ別に出るので、ここでは部屋IDを持たない（Botの会話に出る）カードだけを写す。書き手は子（直接の行）と本体（機械席の行・カード）の二つで、同じ`timeline.jsonl`へ同じ書込みロック（`.write-lock`、`withMachineStreamWriteLock`）の下で一行ずつ追記する。行が書けない時は診断（`CONVERSATION_ROOM_FANIN_FAILED`）に残し、元の行は失敗にしない。

**範囲の限界**: 考え中の行は部屋へ入らない。デプロイより前の行は取り込まない。

## 部屋からの送信（4つの宛先）

部屋の投稿は宛先を選ぶ入口にすぎない（複数宛先の一回分の見せ方は[一回の送信は一行](#一回の送信は一行owner決定-k-vrq7g22026-12-31設計)）。宛先ごとに通常の直接送信をする（Ownerは直接のuser turn、予定は`sendmessage`）。部屋専用の返信ラウンド・silent・routing状態・Throughline文脈・部屋ごとの配送状態行は無い。配送状態が変わるとメンバーの行を部屋のログへ全体で書き直すが、`dispatching`への一歩では書かない（アプリは`queued`と同じに描くので、部屋の行は`running`まで`queued`のまま）。Botは部屋へ投稿できない（`ROOM_SENDER_INVALID`）。

| mode | 宛先 | `routedBy` |
| --- | --- | --- |
| 省略 / `default` | `room.defaultBotId` | `default` |
| `member`（`targetBotId`、旧`targets`） | 指定したメンバー（複数可、部屋のメンバーだけ） | `member` |
| `all` | `memberIds`の全員 | `all` |
| `auto` | `room-routing.mjs`のJevが選んだ一人 | `jev` / `jev-fallback` |

部屋投稿の応答は各宛先の耐久受領が保存された時点（親の`enqueueUserTurn`、`delivery:'queued'`と`delivery_id`。旧: 子の`userTurn().saved`の`running`）で返す。Ownerの宛先は子の`room.route`で決め、送信は親の耐久受領へ通す（[delivery.md](delivery.md#ownerの部屋投稿は親の耐久受領へ通すbot_awaiting_user2026-12-20)）。席が使用中でも`failed`にならず`queued`のまま届く。Ownerの部屋投稿は子から`execution.turn`を呼ばない（送信は親の耐久受領）。予定の部屋投稿（`scheduler`、子の`room.post`→`sendmessage`）の`execution.notify`だけが、根の返答より後に親へ届く。そのため親の`execution.notify`（`conversation-execution-effects.mjs`）は、`room.post`の根では新しい鍵で入り直す（#3299は入り直さず、本番の部屋投稿が`running`のまま席へ届かなかった。2026-12-04）。席が受けない／失敗する場合は配送状態行（queued→running→failed）が統合ログへ出る。直接チャットの`user.post`は従来どおり`accepted`で返す。

HTTPの`POST /api/rooms/:id/messages`（`http-room-api.mjs`、会話の所有）は本文の`mode`（`default`/`member`/`all`/`auto`）、`targetBotId`、旧`targets`をそのまま渡す。省略は`default`。返却は `{ok, room, id?, mode, recipients, routedBy, deliveries, failed?}`。`id`は最初に保存できた宛先の統合ログ行のid（`<botId>:<delivery_id>`）で、既存クライアント（iOS/Mac/Windows）が部屋の履歴と突き合わせるために読む。消さない。Ownerの部屋投稿は子の`room.route`（宛先決定だけ。`images`/`files`は持たず、AI全体停止でも止めない）で宛先を決め、保存と配送は親の耐久受領が行う。親の許可表（`conversation-ipc.mjs`）は`usage.routing.read`（`auto`のJev）の根メソッドに`room.route`を含める（含まないと`mode: auto`の投稿が`CONVERSATION_CHANNEL_INVALID`で503になる）。予定の部屋投稿は従来どおり子の`room.post`で、`execution.notify`（と`execution.background.begin`）の根メソッドに`room.post`を含める。全員が拒否された時は`postResult`が最初の拒否を`code`/`status`のまま投げ、`http-room-api.mjs`の`originFailure`が400/404/413/415を保つ。契約は[delivery.md](delivery.md#部屋の投稿は宛先を選んで通常の直接送信にするルームv2)と[flow.md](flow.md)。

`GET /api/rooms`と二つの`GET .../messages`（部屋・Bot）は、Bot一覧と同じ返し方をする（`src/http-response.mjs`の`sendList`）: 本文のhashを弱いETagにし、一致する`If-None-Match`には304、受け付けるアプリにはgzip。`cache-control: no-store`のままで、tagを送らないアプリの応答は変わらない。保つgzipは16本までで、古いページ・`ids`の読みと512 KiB超の本文は保たない（[read-light.md](read-light.md) D7）。

HTTPの`GET /api/rooms/:id/messages`は、部屋の有無を先に確かめない（2027-01-02）。ページの読み取り（会話子の`history.page`）が`authorizeRoom`で部屋の有無を確かめ、その`ROOM_NOT_FOUND`を従来と同じ`404 {"error":"ROOM_NOT_FOUND"}`で返す。それ以外の失敗は従来どおりそのまま上げる。変更前は毎回`rooms.list`（全部屋とそのアバター）を子へ問い合わせてから同じページを読んでおり、会話を1つ開いたアプリ2台で毎秒3回の読み取りが子の仕事を2倍にしていた。`POST`・部屋1件の読み書き・`/queue`は従来どおり先に`rooms.list`で確かめる。

### 自動の宛先（Jev）

`chooseRoomMember({room, message, members, defaultBotId})`は、メンバーの名前・役職（`jobTitle.name`）・担当（`assignment`、旧`position`は別名を外すまで同値で残す）・役割（`defaultBotId`は窓口・統括と印を付ける。役職ではなく部屋の既定で決まる）に照らして、オーナーのメッセージの担当が一人に決まるかを問う（`clear`）と、誰の役割かを選ぶ（`owner`）。旧「続けるか」の問いは無い。`clear`が0.6未満、所有者が不正、HTTPや例外、キー無し、メンバーが一人、自動選択の無効のどれでも、`defaultBotId`へ送る（`jev-fallback`）。止めない・捨てない。

Ownerの部屋投稿の任意`reply_to`（部屋の行のid）は、直接送信の`reply_to`として宛先へ渡る。引用の原本は部屋の統合ログの行から引く（[reply.md](reply.md)）。

## 一回の送信は一行（Owner決定 K-VRQ7G2、2026-12-31。設計）

部屋へ複数の宛先に送った一回分は、部屋の履歴で**一行**（一つの吹き出し）になる。届かなかった宛先はその行が名指しする。各メンバーの会話と、宛先ごとの耐久受領は変えない。チャート: `room-one-bubble-build-20261231`。

### 印（送信ごとに一度）

- 印は `room_send`（UUID文字列）。`postResult`と同じ公開窓口`roomSendMark(route)`（`room-messenger.mjs`）が作る。宛先が2件以上の時だけ返し、1件なら`undefined`（今と同じ行）。
- 親の`createOwnerRoomPost`が送信ごとに1回呼び、全宛先の`enqueueUserTurn`へ`roomSend`で渡す。`receive`は`from: 'user'`かつ宛先がBotの時だけ受ける（他は`MESSAGE_INPUT_INVALID`）。
- 受領の直接行`bellteam.direct-message.v1`に任意`room_send`を保存し（`validateDirectLogRecord`が許す）、`messageItem`がそのまま返す。状態の記録は変えない（元の行が持つ）。部屋のログへは今の`RoomFanIn`で写る。
- 本文や時刻の一致でまとめることはしない。
- 予定の部屋投稿に現行の呼び手は無いので、子の`room.post`は印を付けない（印の無い行は今のまま）。

### 受領を断られた宛先

断られた宛先は行が残らない。一部が受領され一部が断られた時だけ、親は断られた宛先を部屋ログへ一行足す: `roomRefusedEntry({send, refused, at})`（`room-timeline.mjs`）→ 行ID `send:<uuid>`、`item: {id, kind: 'room_send_refused', at, room_send, refused: [{target, name, code}]}`。追記は`appendRoomEntries`（同じ書込みロック）で、その後に部屋の`timeline`を通知する。この行は単独では表示しない。全員が断られた時は行もこの記録も無く、今と同じエラーを返す。

### 畳む場所: サーバーの部屋の索引

`RoomTimeline`の索引で畳む。アプリごとには畳まない。理由: 索引の一項目が一送信なので、ページ境界とカーソルが送信を割らない。実装が一つで、今の版のApple/Windowsも既にある`deliveries[]`の読みで一吹き出しになる。

- ログは今のまま（メンバーごとの行、同じ行IDは後勝ち）。控えの`Ref`に`send`を足し、索引には`send`ごとに一項目だけを置く。印の無い行は今のまま一項目。
- `send`は`Ref`を作る時に決まる: 同じ行IDの後の行は`send`を消しも足しもしない。控えから`send`なしで戻った行は、後で`room_send`付きの状態行が来ても組に入らず、次の全読みまで分かれて出る（下の「控え」の限界。二度出ることは無い）。
- 代表は、ログで最初に現れたメンバーの行。**行IDは代表の`<botId>:<deliveryId>`**、位置と`at`も代表の値で、後から行や状態が増えても動かない。これは`POST`の返す`id`（最初に保存できた宛先）と同じなので、アプリの送信中の行はそのまま突き合う。返信・引用・転送はこのIDを使い、原本は代表のメンバーの会話から今のとおり引く。
- メンバーの行が一つも無い間（記録行だけ）は索引へ置かない。
- 行が一つだけで断られた宛先も無い間（保存の途中、または宛先の一部だけがいる別の部屋）は、その行を今のまま返す（`deliveries`を持たない）。
- ある部屋に宛先の一部だけが入っている別の部屋では、そこに行がある宛先だけで畳む。

畳んだ行: 本文・画像・添付・`reply_to`・`origin`・`direction: outgoing`は代表の行のもの。宛先ごとに違う`delivery`/`delivery_error`/`deliveryTracking`/`steered`/`to_seat`は`deliveries[]`に入れ、上の階層の`delivery_error`/`steered`/`to_seat`/`botId`は置かない。上の階層の`bot`は`{id: 最初の宛先のBot, name: 全宛先の名前を`deliveries`の順に「、」でつないだもの}`（分身は`cloneName`の形「名前（分身N）」）。今の版のWindows/Linux/Androidは送信行の`bot.name`で「〜宛て」を出すので、これで宛先の表示が残る。Appleは送信行の`bot`を描かない。上の階層の`delivery`（と`deliveryTracking`）は次の全体状態をサーバーが入れる。

**全体状態**: 宛先の状態のうち、次の順で最初に当たるもの。`failed` → `unknown` → `running` → `steered` → `dispatching` → `queued` → `stopped` → `delivered`。つまり`delivered`は全宛先が`delivered`の時だけ。全体が`failed`で、失敗した宛先が全部「受付済み・完了未確認」の`deliveryTracking`を持つ時だけ、同じ`deliveryTracking`を上の階層にも入れる（断られた宛先は持たないので、混じれば付かない）。今の版のApple/Windowsは上の階層を先に読むので、未配達を「配達済み」と出さない（`unknown`/`steered`/`dispatching`は状態の文字が出ない）。

```json
{ "id": "bot-a:D1", "kind": "message", "direction": "outgoing", "room_send": "<uuid>", "delivery": "failed",
  "bot": { "id": "bot-a", "name": "A、B（分身2）、C" },
  "deliveries": [ { "target": "bot-a", "name": "A", "delivery": "delivered" },
                  { "target": "bot-b#0123456789ab", "name": "B", "delivery": "failed", "delivery_error": {},
                    "to_seat": { "kind": "clone", "clone_id": "0123456789ab", "number": 2 } },
                  { "target": "bot-c", "name": "C", "delivery": "failed", "delivery_error": {} } ] }
```

`target`は宛先アドレス（分身は`<botId>#<cloneId>`）。分身の宛先は`to_seat {kind, clone_id, number?}`を持ち、アプリはここから訳した分身名を作る（[clone-chat.md](clone-chat.md) の Speaker name）。断られた分身の宛先は記録行に`to_seat`が無いので、畳む時に`target`（`<botId>#<cloneId>`）から`{kind: "clone", clone_id}`を作る（番号なし。アプリは番号なしの表示を使う）。`name`はBotの名前。順序はログに現れた順で、断られた宛先（`delivery: 'failed'`、`delivery_error.code`はその拒否コード）は末尾。

### 画面の契約（各アプリの担当）

- 一行は一吹き出し。名指しする宛先は下の2のとおり（`unknown`は再送されないので残り続ける）。

次の版の表示（Princess決定、2026-12-31。全OS同じ）。対象は`deliveries[]`が2件以上の行で、宛先1件の送信は今のまま。

1. 宛先の行（Windows/Linux/Androidが今「A宛て」を出す所。Appleもこの行では同じ表示を出し、「→ 分身N」は出さない）。名前は`deliveries[]`の順に、`name`と`to_seat`から組む（分身はアプリ自身の分身名。上の階層の`bot.name`は使わない）。2〜3件は全員の名前「A、B、C宛て」 / "To A, B, C"。4件以上は先の2人と残りの人数「A、Bほか3人宛て」 / "To A, B +3"。タップや展開は無い。
2. 吹き出しの下に、該当者がいる組だけ一行ずつ。名前は省かず全部書き、行は折り返す。
   - `failed`: 「届かなかった相手：B、C」 / "Not delivered to: B, C"（今の「配達失敗」の危険色）
   - `unknown`: 「届いたか確認できない相手：D」 / "Delivery not confirmed: D"（控えめな色）
   - 受付済み・完了未確認の`deliveryTracking`を持つ`failed`: 「完了を確認できない相手：E」 / "Completion not confirmed: E"（控えめな色）。届かなかった相手の行には入れない
   - `stopped`: 「中断した相手：F」 / "Stopped: F"（控えめな色）
3. 時刻の横の全体状態は、今と同じく行の上の階層の`delivery`から出す。ただし2の行が一つでも出ている時は出さない（一人の未達が全員への「配達失敗」に読めないように）。
4. 区切りは日本語が「、」、他の言語はその言語の並びの区切り。全43言語。複数形が要らないよう"+N"を使う。スクリーンリーダーは同じ文を読む。
- 宛先の指定が`all`でも複数の`member`でも同じ。
- 今の版のアプリ: 一吹き出しになり、状態は上の階層の全体状態で出る。Windows/Linux/Androidは今も送信行に「A宛て」を出していて（`windows`/`linux`の`MessageCard.cs`）、畳んだ行では`bot.name`により「A、B、C宛て」になる。Appleは今、宛先の名前を出さず、分身宛ての行にだけ「→ 分身N」を出す。複数宛ての一行は上の階層に`to_seat`が無いので、この一行だけは次の版まで出ない。届かなかった宛先の名指しは次の版から。

### 互換・控え・書き出し・保存期限

- 印の無い古い行は一行ずつのまま。作り直しはしない。
- 控え`timeline.index.json`の行は`[id, at, off, len, peer, send?]`。schemaは`v1`のまま（古いbuildは6番目を読まない）。限界: 古いbuildへ戻して控えを書き直した後に新しいbuildへ戻すと、控えに入った行は次の全読みまで分かれて出る。
- 戻し: 古いbuildは`room_send`を無視して行ごとに出す。記録行は本文の無い行として出る。
- 部屋の書き出し・部屋の履歴・MCP `list_room_messages`・部屋一覧の最新行は索引を読むので一行になる（部屋一覧の最新行は`bot`を持たないOwnerの行）。`peer: 'user'`の絞り込みは変わらない。
- 保存期限（[chat-retention.md](chat-retention.md)）は機械席の行だけを消すので、印の行と記録行は残る。直接の会話の書き出しは宛先ごとの行のまま。

### 図

#### 一回の送信の流れ

図は[module.c4](module.c4)の`conversation_c_room_post`。

`room_send`の正本は`direct-messages.jsonl`の直接行。部屋ログ（親と会話の子の`RoomFanIn`が書く）は宛先ごとの行と記録行、`timeline.index.json`は`Ref`の控えで、畳みは会話の子の`RoomTimeline`の索引。読みの流れは`conversation_c_room_read`。

#### 一回の送信の状態

状態×事象（部屋の索引の、一つの`send`）:

| 部屋の索引がまだ持つもの | メンバーの行を読む | 同じ行IDの後の行を読む | 記録行を読む |
| --- | --- | --- | --- |
| その`send`の行が何も無い | 項目を作る（代表=この行） | — | 保持のみ（非表示） |
| 記録行だけ | 項目を作る | — | 記録行を置き換える |
| 項目がある | 宛先を足す（ID・位置は不変） | その宛先の状態を置き換えて描き直す | 断られた宛先を足す |

- 控えから戻しても全部読み直しても、ログ順に組むので同じID・順になる。壊れた行や書けなかった行は、その行が無いだけで、他の宛先の行は残る。

- 親が宛先の保存の途中で止まった場合: 保存できた行だけで一行になる。`POST`は応答を失う（今と同じ）。記録行の前に止まった・記録行が書けない場合は、断られた宛先の名前が出ない（診断は残す）。再送はしない。
- 再送・再開（`delivery.resume`）は同じ受領の行を使うので、同じ項目の状態が変わる。
- 新しいqueue、監視、guardは足さない。

### 実装の分担と試験

| 範囲 | 持ち主 |
| --- | --- |
| `roomSendMark`、`receive`の`roomSend`、`room_send`の保存・投影、`roomRefusedEntry`、索引の畳みと控え | N102（会話・履歴） |
| `owner-room-post.mjs`が印を渡し、断られた宛先を追記して通知する（`room-row-fan-in.mjs`/親の組立） | モリー（結合） |
| 名前の表示 | 各アプリの担当 |

親の組立の形（モリー、2026-12-31）:

- 配線: `createOwnerRoomPost`は`bots`と部屋ログの書き口、診断の口を受ける。書き口は`RoomRowFanIn`の新しい一つ（`refresh` → `appendEntries` → `timeline`通知）で、`application-services.mjs`が渡す。
- 印: `postResult`の前に一度`roomSendMark(route)`を呼び、値がある時だけ`roomSend`キーを渡す。
- 記録行: `postResult`が返った後（全員拒否は先に投げる）、`failed`があり印がある時だけ書く。`name`は宛先のBot名（分身宛ても`botId`で引く）。追記の失敗は診断に残し、`POST`は成功のまま返す。
- **`conversation-assembly.mjs`の`captureReceipt`は、`repeatable`と同じく`roomSend`を外してから検査する。** `roomSend`は親と耐久受領の間の値で、`user.post`の厳格な項目には足さない。外さないと全宛先が`MESSAGE_INPUT_INVALID`系で断られ、部屋の送信が丸ごと失敗する。`test/owner-room-post.test.mjs`の実検査の試験も同じ形（`roomSend`を除いて検査）にする。

本番の切り替えは**会話の部品が先、Bodyが後**。会話の部品だけ新しい間は印が作られないので、今と同じに出る。逆順だと、その間に宛先が断られた時、古い会話の部品が記録行を本文の無い行として出す。

試験（実装と一緒に）: 2宛先の送信が一項目になりIDが`POST`の`id`と同じ／後の状態行で位置が動かない／断られた宛先が`deliveries`に出る／`limit=1`のページが送信を割らない／控え復元と全読みが同じ結果／印の無い行は不変／宛先の一つが`dispatching`か`unknown`なら全体が`delivered`にならない／分身の宛先（断られたものを含む）が`to_seat`を持つ／上の階層の`bot.name`が全宛先の名前になる／`send`なしで控えから戻った行に`room_send`付きの状態行が来ても二度出ない。

## Room log index checkpoint (bug-6c872f8d486f-r5, design; Eternity audit CONDITIONAL_PASS at a616e773, findings 1-6 folded in)

Problem: a process that starts parses each room's whole log on its first read. Production (Enikk, 2026-12-29 06:16 JST): 25 room logs, 4,314,591,624 bytes, 1,670,355 lines (a later line with the same id replaces the earlier one, so fewer index rows); the smallest is 6.4 MB, so every room reaches the 4 MiB minimum; room-6d9a1bb0 is 1,326,549,885 bytes / 510,682 rows, first read 30,808 ms, second 2 ms; `history.recentRooms` reads the rooms one after another, so `GET /api/rooms` pays the sum (58-59 s). The client timeout is 15 s. Most of the large first read is index rebuilding, not parsing (audit measurement: 650k rows in 4,000-row `setMany` pieces 21.7 s, in one call 0.5 s).

### Two changes

1. **One `setMany` per read.** `readAppended` collects the entries of all 8 MiB pieces of one read (restored rows first) and calls `index.setMany` once at its end, also when a later line throws; `offset` moves together with that call, so offset and index never disagree. `record.item` is held only while the read has at most `ROOM_TIMELINE_PRIME` rows. This also shortens the first read after deploy, which no checkpoint can help.
2. **Checkpoint.** `rooms/<id>/timeline.index.json` is a cache of the `RoomTimeline` index, never the truth: `{schema:'bellteam.room-index.v1', ino, offset, tailHash, refs, strings}`; one ref per row id in first-appearance order (the insertion order of `state.keys`, which decides rows with equal time): `[id, at, off, len, peer, send?]` (`peer` indexes `strings`, -1 = none; `send` is the row's `room_send` string, absent without one). `readAppended` copies `at` onto the Ref, so a save reads Refs only. No message body. No port, log format, writer, or watcher topic changes (`RoomRegistry.watch` ignores other file names).

Shared with the direct-log checkpoint in `conversation-index-checkpoint.mjs`: `tailHashOf`, the sliced atomic writer (header, rows, trailing string table) and the leftover-tmp removal. Supplied by each log: schema, header fields, row encoder, well-formed check, thresholds. The direct-log format does not change.

"Well formed" for a room: schema, string `ino` and `tailHash`, integer `offset`; every ref has a string `id`, `at` a string or `null` (a row without `at` is accepted by the index today; `null` is restored as `undefined`, one test), integer `off` and `len`, `peer` inside `strings` or -1.

Flow: view `conversation_c_room_read` in [module.c4](module.c4).

The checkpoint is read at offset 0 and used only with the same inode, `offset <= size`, the same 64 KiB before `offset` and a well-formed file; otherwise the read starts empty at offset 0. The lines after `offset` are then parsed. A restored ref past the file's offset that the tail did not set again removes the file and the whole log is read. When a save is due, the tail hash comes from this read's open handle; the background save then removes old tmp files, writes slices with a turn between them, fsyncs and renames. The writers (child and body, `appendRoomEntries`) are unchanged and `timeline.jsonl` stays the truth.

### Thresholds and budget

Save due: `offset >= 4 MiB` and `offset - last saved >= max(4 MiB, min(64 MiB, offset / 16))` (constructor options). The step grows with the log, so a large index is not rewritten often, and each room's unparsed tail is below `max(4 MiB, size / 16)`, at most 64 MiB.

Budget is the sum over rooms for the first `GET /api/rooms` after a restart. With the sizes below, the tails are at most 267 MiB in total (about 6.5 s at the measured, sort-inflated 23 ms/MiB of the large room), plus restoring at most 1.67 M rows at about 2 us per row (about 3.3 s): under 10 s, estimated, not measured. Restoring one large room is one blocking turn of the child (audit: 650k rows about 1.2 s).

| Room log size (bytes) | Rooms |
| --- | --- |
| 1,327,752,405 (room-6d9a1bb0) | 1 |
| 236 MB - 430 MB | 5 |
| 119 MB - 148 MB | 7 |
| 35 MB - 70 MB | 6 |
| 6.4 MB - 32 MB | 6 |

Acceptance (production-size logs, after a restart with checkpoints present): first `GET /api/rooms` and first `GET /api/rooms/room-6d9a1bb0/messages` each under 15 s.

### State of one `RoomTimeline`

The `state` object is owned by `RoomTimeline` and replaced only inside its queue.

Whether the index comes from a checkpoint is [room-timeline-index.machine.json](../../../../src/room-timeline-index.machine.json); whether a checkpoint is being saved is [room-checkpoint-save.machine.json](../../../../src/room-checkpoint-save.machine.json). What the files do not say:

- A read takes a valid checkpoint only while nothing of the log is read (offset 0), and then parses the tail. With no, an invalid or an unreadable checkpoint it reads the log in full.
- A later read parses the new lines with one `setMany` and saves when due. Another inode, a shorter file or a same-size rewrite drops the index and reads again.
- A row that does not draw (JSON parse failure, short read or id mismatch) fails the call with `ROOM_TIMELINE_INVALID`. Only an index that came from a checkpoint becomes suspect. An open or I/O error is returned as it is and marks nothing.
- A save whose index was dropped meanwhile leaves no file; a removed room directory, a write error or a killed process renames nothing, so the old file (or none) stays.
- Before a new save, leftover `timeline.index.json.*.tmp` of the room are removed (another process may lose its own save: only time).

- The snapshot of a save is `ino`, `offset` and the refs that exist then. A ref changed in place by a later append while slices are written points past `offset`; the tail parse after a restore reads that line again and sets it.
- A [bad line](#bad-lines-in-a-room-log) does not fail a read, and a checkpoint covers it like any other bytes.
- Self-exit: the only refusal is `ROOM_TIMELINE_INVALID` from `#draw`; a wrong restored ref costs one failed call, then the file is gone. After a full read the file is not the cause, so no forced full read per request.
- Limit: the first read after deploy (and after a restart that interrupted it) has no checkpoint and parses everything once. Start time still grows with the row count.

### Tests (with the implementation)

One `setMany` per read with the same result as before (also a bad line in a later piece); restore + tail equals a full read, with rows changed before, during and after the save and equal times; wrong ref: one failed call, file gone, next read correct; draw failure during a running append read; many mid-size rooms in one `recentRooms`; leftover tmp.

## 部屋のピン留めと稼働状態（Owner 2027-01-02）

図は[module.c4](module.c4)の`conversation_c_room_pin`。Botのピン留め（[members/profiles.md](../members/profiles.md)、a480）と同じ規則にする。

### 保存

- `room.json`に任意の`pinnedAt`（ISO 8601）を足す。schemaは`bellteam.room.v1`のまま（状態互換の7値を変えない）。未ピンはキーを書かない（今のfileと同じ内容になる）。
- `normalizeRoom`は日時として読める文字列だけを残す。ISO 8601の形でないか読めない値は未ピンとして扱い、一覧を失敗させない。
- `RoomRegistry.update`は`pinned`（boolean）を受ける。`true`は`current.pinnedAt ?? now()`（再ピンで順番を変えない）、`false`はキーを消す。boolean以外は`ROOM_PINNED_INVALID`。他の項目の更新と`removeBot`は`pinnedAt`を保つ。
- `pinnedAt`を外から指定できない：`update`は今の`ROOM_UPDATE_FIELD_INVALID`、`create`は入力の`pinnedAt`を捨てる。

### 公開契約

| 入口 | 内容 |
|---|---|
| `PATCH /api/rooms/:id`（Ownerの認証済みHTTP） | `{"pinned": boolean}`。他の項目と一緒でもよい。boolean以外は親の`http-room-api`が`400 {"error":"ROOM_PINNED_INVALID"}`、`pinnedAt`を含むかobjectでない本文は`400 ROOM_UPDATE_FIELD_INVALID`で断り、何も保存しない。Bot席（内部HTTP）の`pinned`は`403 CONVERSATION_METHOD_FORBIDDEN`（親と、子の`requests.mjs`の二か所。Botの他の項目の更新は通る）。返り値の`room`は下の2項目を持つ |
| `GET /api/rooms`の各部屋、`GET /api/rooms/:id`（POST・PATCHの`room`も） | `pinned: boolean`と`pinnedAt: string \| null`を常に持つ。親が`room.pinnedAt`から作る |
| `GET /api/rooms`の並び | ピン済みが先頭で`pinnedAt`の古い順（同時刻は`id`順）。残りは今の順（`id`順）のまま |
| `GET /api/rooms`の各部屋だけ | `online: boolean`（削除中でないメンバーの誰かが`transport.runningBots`にいる）と`working: boolean`（誰かの`currentWork.state === 'working'`）。数えるメンバー（`currentWork.members`と`summary`も同じ）はメンバー一覧と同じ在籍中だけ（`bot.deleting`でなく、`bots.clientListingState`があれば`active`）。`runningBots`は全部屋のメンバーの和集合に一回だけ呼ぶ |
| Bot MCP `update_room` | 入力schemaに`pinned`を足さない。含む呼出しは今のschema検査が断る |
| SSE | 新しいtopicは無い。ピンの保存は今の`room.update`の変更通知（`rooms`を含む）で届く |

ランプの表示はメンバー一覧と同じ優先順：`working`＝赤点滅、次に`online`＝緑、どちらでもなければ灰色。稼働の変化は`rooms`でなく`bots`の通知で来るので、アプリは`bots`の通知で部屋一覧を読み直すか、名簿の状態と`memberIds`から同じ判定をする（どちらにするかはアプリ契約で決める）。

### 会話の子との境界

- `requests.mjs`の`room.update`の`changes`に`pinned: boolean`、`results.mjs`の`room`に任意の`pinnedAt`を足す。子は未ピンの部屋に`pinnedAt`を付けない。
- `conversation-facade.mjs`（integration）は変更不要：`update`は`changes`をそのまま渡し、部屋の写しは全項目を保つ。`create`は項目を選んで渡すので`pinnedAt`は通らない。

### 版の組合せと戻し

| 本体（親） | 会話の子 | 結果 |
|---|---|---|
| 新 | 新 | 全部動く |
| 新 | 旧 | 一覧・取得は`pinned:false`で動く。`pinned`のPATCHだけ子の入力検査で失敗する。ランプは親だけで作るので動く |
| 旧 | 旧（戻し。`room.json`に`pinnedAt`が残る） | 旧readerは知らないキーを捨てて読む。その部屋を旧版が書き直すとピンは消える（他の値は保つ） |
| 旧 | 新（ピン済みの部屋がある） | **旧親の閉じた返値検査が`pinnedAt`を断り、`rooms.list`が503になる**。本体を戻す時は会話の子も同じ版へ戻す |
| 旧 | 新（ピン済みが無い） | 返値は今と同じで動く（旧親はピンを保存できない） |

本体同梱（builtin）の会話の子は本体と一緒に戻る。`state/conversation-release.json`で単独の会話releaseを固定している時だけ、本体を戻す時に会話もbuiltinか対応する版へ戻す。

### 試験

ピン・再ピンで順番が変わらない・解除でキーが消える・boolean以外は400で保存無し・`create`の`pinnedAt`は捨てる・不正な保存値は未ピン・一覧の並び・他の更新と`removeBot`がピンを保つ・子の入力と返値の検査・`online`/`working`（削除中のメンバーを除く）・`update_room`が`pinned`を断る（`test/room-pin.test.mjs`）。

## 部屋予定の消化保存

図は[module.c4](module.c4)の`conversation_c_room_schedule_claim`。

members schedulerは、消化の後に停止を再確認してから一度だけ既配送する（既交換lease・停止epochの下）。保存失敗・応答不明は発行0。

`claimDue({roomId,scheduleId,expectedRevision,expectedNextRunAt,ranAt})`は現在のtupleを照合し、消化保存成功後に消化直前のscheduleを返す。`skipDue`は同じ入力/返却でlastRunAtを保持する。revision無しは0。targets整理がrevisionを変えなくても最新値を返す。有限時刻とrevisionを検証し、無効/未来/競合/消去済み予定はnull、保存失敗は例外。onceを無効にし、反復は評価時刻から次回へ進める。lastRunAtは配送成功ではなく試行消化時刻。保存後喪失の未配送はあり得るが、消化stateから発行権を作り直さない。手動runと既mark窓口は変更しない。別processのRoom writerや永続queueを増やさず、発行/停止epochはmembers/executionが所有する。

Room削除も同じmutation境界を通し、進行claimの保存完了後にdirectoryを消す。削除と保存の競合で部屋directoryを作り直さない。既schedule読取の不正/失敗を無視して削除は進めない。

## Bad lines in a room log

Production 2026-12-30: the host stopped without a shutdown; six room logs kept a run of zero bytes (the unflushed appends) directly before the next good row, on the same line, because the writer appended without looking at the tail. `readAppended` threw on that line, so `rooms.list` answered 503 for every room. Two repairs: a writer never joins a row to a fragment, and a reader never fails on one line.

**Writers.** `appendRoomEntries` and the machine stream writer append through one helper (`appendLines`, under the write lock they already hold): if the file does not end with LF, an LF goes first. The reader rule stays for lines already joined and for an older Body still writing.

**Room reader rule.** Parse the line. If it is not a row, parse again from the **last** `{"schema":"bellteam.room-timeline.v1",` in it (a row starts with these bytes, and they cannot appear inside a JSON string). What is before that point, or the whole line if there is no such row, is the bad range. A row is: that schema and a string `item.id`. The function is `roomLine`; retention uses the same one.

図は[module.c4](module.c4)の`conversation_c_room_read`。

壊れた範囲は、offsetがそこを過ぎた後、読みを待たせずに行番号を数え（自分のhandleで一度の読み）、`onCorruption`の診断`MESSAGE_LOG_INVALID {line, offset, length, reason}`と、stderrの`BellTeam room log invalid: room=ID offset=N length=N reason=R`で報告する。reasonは`nul` / `syntax` / `schema`。

| Line | First read (offset 0) | Append read | Checkpoint | Restart |
| --- | --- | --- | --- | --- |
| good row (leading spaces included: first aid of 2026-12-30) | indexed | indexed; same id replaces the earlier ref | holds its ref | restored |
| zero run, then a good row on the same line | row indexed from its own offset; zero run reported (`nul`) | same | offset passes the zero run; ref points at the row | not read again, not reported again |
| zero run or partial row alone on a line | skipped, reported (`nul` if it holds a zero byte, else `syntax`) | same | offset passes it | same |
| torn row, then a good row on the same line | row indexed; torn part reported | same | same as above | same |
| valid JSON, wrong schema or no `item.id` | skipped, reported (`schema`) | same | offset passes it; a newer reader of a new schema must remove the checkpoint | same |
| last bytes without LF (being written, or zeros left by the stop) | not consumed, not reported | judged by the rows above once LF arrives (the next append writes it) | offset stays before it | read again |
| no checkpoint, or checkpoint dropped | the whole log is read, so every bad range is reported again | - | - | - |

- Port: `new RoomTimeline(path, {onCorruption})`, passed by `new RoomRegistry({..., onCorruption})`. The conversation child gives its `diagnostic`; the in-Body assembly gives `onLogCorruption`. Without one (restore, row fan-in, which never reads) the stderr line is the only report. A report that fails never fails the read.
- The diagnostic keeps the shape the Body already accepts. Diagnostics keeps one row per code and module, so the stderr line is the only record that names the room; it passes the module stderr mask (no quotes, tokens under 40; a room id of 35 characters or more would be redacted, generated ids are `room-` and 8).
- Line numbers are counted outside the room's read queue, so `rooms.list` does not wait for them.
- A good row whose own LF was zeroed (row, zeros, row) keeps only the last row (limit).
- Rows lost from a room log are not restored by this change. A direct row is fsynced to `direct-messages.jsonl` before the fan-in, so it is still there and could be appended again (the same id replaces); a machine row was as unflushed as the room row. A row that changes later is appended again.
- The log is never rewritten by a reader. No new guard: one refusal (the failed read) is removed.

### Machine stream and retention

| Read | Line with a zero run before a record | Other bad line |
| --- | --- | --- |
| window (start, older pages), page from file, cursor, history index, `line(seq)` | the zeros are skipped (`unzeroed`: after the last NUL), the record is read | skipped silently, as before |
| retention list / export / remove, stream file | same; the export carries the record without the zeros | skipped, kept in the file |
| retention export / remove, room rows | `roomLine`: the row is found, exported without the bad bytes; removal drops its whole line | kept |

No machine stream read fails on a bad line. These reads and the stream writer run in the Body, so this part is live with the Body image, not with the conversation module alone.
