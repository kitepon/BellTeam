# rooms — 会話・履歴

[担当と公開契約](README.md) / [全体図](../../feature-map.md)。章を旧詳細図から移管した。

## 部屋定義と会話の所有（ルームv2）

`RoomRegistry.create/update/normalizeRoom`が名前・目的・メンバー・**既定の宛先`defaultBotId`**・アバターを検証し、`rooms/<id>/room.json`に保存する。`defaultBotId`は手で決める。未設定または外れたメンバーは、最初のメンバー（`memberIds[0]`）へ戻る（メンバー無しはnull）。メンバー外の指定は`ROOM_DEFAULT_BOT_INVALID`。`refresh`はファイルmetadataでcacheを確認し、現在のBot台帳に照らして正規化する。MCPの参加者資格は`room-access.mjs`の公開helperを使う`callConversationTool`が持つ。MCPは部屋の管理（`list_rooms`/`get_room`/`create_room`/`update_room`/`delete_room`/`invite_to_room`/`leave_room`、作成・更新は`defaultBotId`付き）と`list_room_messages`だけである。部屋への投稿・返信・silentの道具（`sendroommessage`/`respond_to_room`）は廃止した。

**アバターを消す**（Owner指示 2026-12-06）: `PATCH /api/rooms/{id}`に`{"avatar": ""}`か`{"avatar": null}`を送ると、部屋の自前のアバターは未設定（保存値は`""`）になる。`null`は`conversation-facade`の`rooms.update`が`""`へ直してから子へ渡す（子の`room.update`の入力は`avatar: 文字列`のまま）。他の項目は変わらず、あとの更新でも未設定のまま。未設定の部屋は、一覧・取得が`avatar: ""`・`avatarVersion: ""`を返し、`GET /api/rooms/{id}/avatar`は404 `AVATAR_NOT_FOUND`を返す。クライアントはその時、`defaultBotId`のBotのアバターを出す。

部屋の代表Bot（`representativeId`）はOwner指示（2026-12-04）で廃止した。部屋の設定・削除・予定の変更は、Ownerか、その部屋の参加者のBotが行う。古いクライアントが`representativeId`を送っても、古い`room.json`に残っていても、無視する（エラーにせず、次の書き込みで消える）。

## 統合ログ（書込み時に一本へ集める）

Bot間（peer）の行の`requestSummary`（依頼の要約）も、要約の記録（`bellteam.delivery-summary.v1`）が届いた時に同じ`RoomFanIn.record`で、その配送のpeer行を同じ行IDで置き換えて部屋へ書く。経路は[delivery.md](delivery.md#bot間の依頼の要約をpeer行へ付けるpeer-summaryownerの許可-2026-12-04)。

```mermaid
flowchart LR
  Save["メンバーの通常の会話に行が増える・変わる<br/>(直接/Bot間/interim/answer/配送状態)<br/>書き手は二つ: 会話の子（自分の書き込み）と本体の持久受付（Ownerの直接発言・本体が走らせるターンの状態）"] --> Rows["ConversationStore.rowsOf(record)<br/>そのBotの画面と同じ行"]
  Rows --> FanIn["RoomFanIn.record: メンバーが入っている部屋ごと<br/>子: dispatcher emit / 本体: RoomRowFanIn.records（application-servicesのonMessage）"]
  FanIn --> Skip["Bot間の受信側の行は、送信者も同じ部屋にいる時は省く(一通は一行)"]
  Skip --> Append["RoomRegistry.appendEntries<br/>rooms/ID/timeline.jsonl に一行ずつ"]
  Append --> Notify["部屋のSSE: timeline + roomIds"]
  Append --> View["RoomTimeline.view: 同じ行IDの後の行が前を置き換える"]
  View --> Read["GET 部屋の履歴 / recent / export / 転送・引用の原本"]
```

Botの発言の行（`message`/`interim`/`machine_event`で`direction: incoming`）は、読む時に`sender: {id, name}`（そのBot）を持つ（`room-timeline.mjs`の`withSender`、古い行も同じ。既にsenderがある行・Ownerの行・peer行は変えない）。クライアントは見出しをsenderから描き、無ければ`bot`へ戻る。

行は `{schema:'bellteam.room-timeline.v1', item}`。`item`はそのメンバーの通常の会話の行そのままに、`id = <botId>:<元の行ID>`、`botId`、`bot:{id,name}`を足したもの。部屋を開く読みはこの一本のログだけで、メンバー別のログを束ねない。追記は部屋ごとに直列で、保存済みの行の後に書く。失敗は診断（`CONVERSATION_ROOM_FANIN_FAILED`）に残し、元の保存は失敗にしない。`watch`はroom/schedule/timelineのstat差分をtopicへ変換する。履歴初出・inode置換・縮小・同サイズ書換えは全体通知へ、通常追記は対象roomへ。Macで親名しか来ない時は既存fileのstatで確認し、名前から対象を推定しない。監視で失敗した時も未知の変更を無視せずallを通知する。

読みは追記分を**最大8 MiBずつ**に区切り、各区切りは最後の改行までを行ごとに読んで索引へ入れ、offsetを進める（`RoomTimeline.readAppended`）。1回で全体を1つの文字列にしない：ログが512 MiB（V8の文字列上限）を超えた部屋は、初回の読み（offset 0）で`ERR_STRING_TOO_LONG`になり、`GET /api/rooms`全体が503になった（2026-12-13、room-6d9a1bb0のtimeline.jsonlが584 MiB）。1行が区切りより長い時は、その行が収まるまで区切りを倍にする。末尾の改行の無い行（書込み中）は次の読みへ残す。

索引は行の本文を持たない（`history-store.md`の`Ref`と同じ作り）：`RoomTimeline`の`TimelineIndex`は行ごとに`key`（ファイル内の`off`/`len`を持つ小さなRef）・`at`・`id`だけを持ち、表示する行は読まれた時にファイルから読んで作る（直近256行だけ残す）。読んだ本文のidがRefと違えば`ROOM_TIMELINE_INVALID`（ログが動いた）。同じ行IDの後の行は、そのRefの`off`/`len`を新しい行へ向けて表示行を捨てる（`at`が変わる時は並べ直す）。32行以下の追記（通常の追記）は、読んだ行をそのまま「表示済み」として残し（`TimelineIndex.prime`）、直後の読みで同じ行をもう一度parseしない。これで612 MBのログ（301,304行、うち`machine_event`が247,635行）を持つ部屋も、索引は行数分の小さな項目だけで済む。同じ形の631 MBのログ（30万行）で、読んで最新行を引くまでのheapは約1055 MBから約384 MB、RSSは約1277 MBから約575 MBへ下がった（計測: 2026-12-13、Node単体）。ログを増やす行の種類や流れは変えない。`messages()`（全行の配列）を求める呼び手だけが、全行を一時的に作る。

部屋一覧の副題（`GET /api/rooms`の各部屋の`summary: {text, botId, at} | null`、Owner 2026-12-04）は、部屋のメンバーの作業要約（Bot一覧の`currentWork.summary`と同じ文）のうち、`summaryStatus: current`で`summaryUpdatedAt`が最も新しいものを`roomSummary`（`http-room-api.mjs`）が選ぶ。誰も持たない時は`null`で、クライアントは従来の最新行・目的を出す。要約が変わるたび、本体は`bots`と同時に`rooms`のtopicを通知する（`application-services`の`TeamBackgroundSummary` notify）ので、メンバー一覧と同じに生きて更新される。`currentWork`は`execution`の公開の窓（`transport.currentWork`）から読み、内部は読まない。

部屋一覧の最新行（`GET /api/rooms`の`recent`）は、部屋の統合ログの最後の行のうち畳まれた機械の行（`machine_event`で`display`が`show`でないもの）を飛ばして選ぶ。表示する席の行は、Bot一覧と同じ`listRecent`でメッセージの形にする（`recentTimeline(sources, keep)`）。

旧の部屋専用ログ（`messages.jsonl`）はオーナーの指示（2026-12-04）で捨てる。`RoomRegistry.initialize`が各部屋の旧ファイルを削除する。統合ログは別名`timeline.jsonl`で、起動より前にメンバーの会話にあった行は取り込まない（新しい行から）。

### 機械席の行とOwnerカード（本体が書く）

```mermaid
flowchart LR
  Ingest["MachineStream.ingest / expire / answer<br/>(本体が機械席のstream行を持つ)"] --> Rows["rowsChanged: そのBotの画面が描く行だけ<br/>(omit済みと考え中の行は除く)"]
  Cards["SecretRequests / OwnerQuestions の変更通知(botIds)"] --> Diff["timelineView(botId): 描画行が変わったカードだけ"]
  Rows --> Body["RoomRowFanIn.rows(botId, rows)"]
  Diff --> Body
  Body --> Member["親のRoomRegistry.refresh: そのBotが入っている部屋"]
  Member --> Lock["appendRoomEntries: 機械席ログと同じ書込みロック"]
  Lock --> Unified["rooms/ID/timeline.jsonl (子の追記と同じファイル)"]
  Body --> SSE["部屋のSSE(timeline, roomIds)"]
```

`MachineStream`は`onRows(botId, rows)`を持ち、取り込み・期限切れ・回答で行が変わるたびに、そのBotの画面が描く行（`machine_event`: 畳まれたツール行・質問/承認カード・語り）を渡す。省略表（omit）に入る行と考え中の行（thinking）は入れない。考え中は設定で表示が変わるため、部屋へは入れない。カードのうち部屋IDを持つもの（部屋宛の秘密入力）は従来どおり部屋の履歴へ別に出るので、ここでは部屋IDを持たない（Botの会話に出る）カードだけを写す。書き手は子（直接の行）と本体（機械席の行・カード）の二つで、同じ`timeline.jsonl`へ同じ書込みロック（`.write-lock`、`withMachineStreamWriteLock`）の下で一行ずつ追記する。行が書けない時は診断（`CONVERSATION_ROOM_FANIN_FAILED`）に残し、元の行は失敗にしない。

**範囲の限界**: 考え中の行は部屋へ入らない。デプロイより前の行は取り込まない。

## 部屋からの送信（4つの宛先）

部屋の投稿は宛先を選ぶ入口にすぎない。宛先ごとに通常の直接送信をする（Ownerは直接のuser turn、予定は`sendmessage`）。部屋専用の返信ラウンド・silent・routing状態・Throughline文脈・部屋ごとの配送状態行は無い。Botは部屋へ投稿できない（`ROOM_SENDER_INVALID`）。

| mode | 宛先 | `routedBy` |
| --- | --- | --- |
| 省略 / `default` | `room.defaultBotId` | `default` |
| `member`（`targetBotId`、旧`targets`） | 指定したメンバー（複数可、部屋のメンバーだけ） | `member` |
| `all` | `memberIds`の全員 | `all` |
| `auto` | `room-routing.mjs`のJevが選んだ一人 | `jev` / `jev-fallback` |

部屋投稿の応答は各宛先の耐久受領が保存された時点（親の`enqueueUserTurn`、`delivery:'queued'`と`delivery_id`。旧: 子の`userTurn().saved`の`running`）で返す。Ownerの宛先は子の`room.route`で決め、送信は親の耐久受領へ通す（[delivery.md](delivery.md#ownerの部屋投稿は親の耐久受領へ通すbot_awaiting_user2026-12-20)）。席が使用中でも`failed`にならず`queued`のまま届く。Ownerの部屋投稿は子から`execution.turn`を呼ばない（送信は親の耐久受領）。予定の部屋投稿（`scheduler`、子の`room.post`→`sendmessage`）の`execution.notify`だけが、根の返答より後に親へ届く。そのため親の`execution.notify`（`conversation-execution-effects.mjs`）は、`room.post`の根では新しい鍵で入り直す（#3299は入り直さず、本番の部屋投稿が`running`のまま席へ届かなかった。2026-12-04）。席が受けない／失敗する場合は配送状態行（queued→running→failed）が統合ログへ出る。直接チャットの`user.post`は従来どおり`accepted`で返す。

HTTPの`POST /api/rooms/:id/messages`（`http-room-api.mjs`、会話の所有）は本文の`mode`（`default`/`member`/`all`/`auto`）、`targetBotId`、旧`targets`をそのまま渡す。省略は`default`。返却は `{ok, room, id?, mode, recipients, routedBy, deliveries, failed?}`。`id`は最初に保存できた宛先の統合ログ行のid（`<botId>:<delivery_id>`）で、既存クライアント（iOS/Mac/Windows）が部屋の履歴と突き合わせるために読む。消さない。Ownerの部屋投稿は子の`room.route`（宛先決定だけ。`images`/`files`は持たず、AI全体停止でも止めない）で宛先を決め、保存と配送は親の耐久受領が行う。親の許可表（`conversation-ipc.mjs`）は`usage.routing.read`（`auto`のJev）の根メソッドに`room.route`を含める（含まないと`mode: auto`の投稿が`CONVERSATION_CHANNEL_INVALID`で503になる）。予定の部屋投稿は従来どおり子の`room.post`で、`execution.notify`（と`execution.background.begin`）の根メソッドに`room.post`を含める。全員が拒否された時は`postResult`が最初の拒否を`code`/`status`のまま投げ、`http-room-api.mjs`の`originFailure`が400/404/413/415を保つ。契約は[delivery.md](delivery.md#部屋の投稿は宛先を選んで通常の直接送信にするルームv2)と[flow.md](flow.md)。

### 自動の宛先（Jev）

`chooseRoomMember({room, message, members, defaultBotId})`は、メンバーの名前・役職（`jobTitle.name`）・担当（`assignment`、旧`position`は別名を外すまで同値で残す）・役割（`defaultBotId`は窓口・統括と印を付ける。役職ではなく部屋の既定で決まる）に照らして、オーナーのメッセージの担当が一人に決まるかを問う（`clear`）と、誰の役割かを選ぶ（`owner`）。旧「続けるか」の問いは無い。`clear`が0.6未満、所有者が不正、HTTPや例外、キー無し、メンバーが一人、自動選択の無効のどれでも、`defaultBotId`へ送る（`jev-fallback`）。止めない・捨てない。

Ownerの部屋投稿の任意`reply_to`（部屋の行のid）は、直接送信の`reply_to`として宛先へ渡る。引用の原本は部屋の統合ログの行から引く（[reply.md](reply.md)）。

## Room log index checkpoint (bug-6c872f8d486f-r5, design; Eternity audit pending)

Problem: a process that starts parses a room's whole log on its first read (room-6d9a1bb0: 1.33 GB, 30.8 s first read, 2 ms second; `GET /api/rooms` 58-59 s), longer than the client's 15 s timeout. The direct-message log already has a checkpoint ([history-store.md](history-store.md#checkpoint-f31-jiz-phase-2)); room logs get the same.

`rooms/<id>/timeline.index.json` is a cache of the `RoomTimeline` index, never the truth: `{schema:'bellteam.room-index.v1', ino, offset, tailHash, strings, refs}`; one ref per row id in first-appearance order: `[id, at, off, len, peer]` (`peer` indexes `strings`, -1 = none). No message body. Read and written only by `RoomTimeline`; same module (`conversation-index-checkpoint.mjs`, which also supplies the thresholds, the tail hash, the sliced atomic writer), same validity rule. No port, log format, writer, or watcher topic changes (`RoomRegistry.watch` ignores other file names).

```mermaid
flowchart LR
  Writers["child + body: appendRoomEntries (unchanged)"] --> Log["rooms/id/timeline.jsonl (truth)"]
  Read["RoomTimeline.readAppended"] -->|"offset 0"| Load{"checkpoint: same inode, offset <= size, same 64 KiB before offset, well formed?"}
  Load -->|yes| Restore["index of every row before offset, no parse"]
  Load -->|no| Zero["offset stays 0"]
  Restore --> Tail["parse lines after offset (8 MiB pieces)"]
  Zero --> Tail
  Log --> Tail
  Tail --> Due{"offset >= 32 MiB and >= 64 MiB past the last checkpoint?"}
  Due -->|yes| Save["background: slices with a turn between, tmp file, fsync, rename"]
  Save --> File["rooms/id/timeline.index.json"]
  File --> Load
```

State of one `RoomTimeline` (owner of the state; `state` object is replaced on reset):

| State | Event | Next |
| --- | --- | --- |
| empty (offset 0) | read, valid checkpoint | indexed at checkpoint offset, then the tail is parsed |
| empty | read, no / invalid / unreadable checkpoint | full read, as today |
| indexed | read, log appended | parse the new lines; save a checkpoint when due |
| indexed | read, other inode / shorter / same-size rewrite | empty (then the rows above, same read) |
| indexed | a drawn row does not match its Ref (`ROOM_TIMELINE_INVALID`) | delete the checkpoint file, empty; this call still fails as today, the next read is a full read |
| saving | state replaced by a reset, or room removed | temporary file dropped, nothing renamed |
| saving | write error / process killed | old file (or none) stays; only the next start is slower; a left `.tmp` is overwritten by a later save or removed with the room |
| any | process restart | empty; the file on disk is judged by the rows above |

Rules:

- The snapshot taken for a save is `offset`, `ino` and the refs that exist at that moment. A ref changed in place by a later append while the slices are written points past `offset`; the tail parse after a restore reads that same line again and sets it, so the result equals a full read.
- A bad line throws before anything after it is indexed, as today; a checkpoint is saved only at the end of a read that succeeded, so it never covers a bad line.
- Self-exit: the only refusal is the existing `ROOM_TIMELINE_INVALID`. A checkpoint that passes the checks but holds a wrong ref (a rewrite before the last 64 KiB) would otherwise survive every restart, so that error removes the file.
- Limits: the first read after this change is deployed still parses the whole log once (no checkpoint exists yet), and so does a restart that interrupts that read. Start time still grows with the row count (about 1 us per row to restore), and the unparsed tail is at most about 64 MiB (about 1.5 s at the measured 30.8 s / 1.33 GB).

## 部屋予定の消化保存

```mermaid
flowchart LR
  Scheduler["members scheduler / 既交換lease・停止epoch"] --> Claim["RoomRegistry.claimDue / skipDue"]
  Claim --> Serial["同じ親RegistryのmutateSchedules"]
  Serial --> Match["現在enabled・due・revision・nextRunAt一致"]
  Match --> Save["既schedule.jsonへ消化を原子保存"]
  Save --> Snapshot["消化直前の最新snapshot / targets"]
  Snapshot --> Dispatch["members: 停止再確認後に一度だけ既配送"]
  Match --> Reject["不一致はnull / 保存失敗・応答不明は発行0"]
```

`claimDue({roomId,scheduleId,expectedRevision,expectedNextRunAt,ranAt})`は現在のtupleを照合し、消化保存成功後に消化直前のscheduleを返す。`skipDue`は同じ入力/返却でlastRunAtを保持する。revision無しは0。targets整理がrevisionを変えなくても最新値を返す。有限時刻とrevisionを検証し、無効/未来/競合/消去済み予定はnull、保存失敗は例外。onceを無効にし、反復は評価時刻から次回へ進める。lastRunAtは配送成功ではなく試行消化時刻。保存後喪失の未配送はあり得るが、消化stateから発行権を作り直さない。手動runと既mark窓口は変更しない。別processのRoom writerや永続queueを増やさず、発行/停止epochはmembers/executionが所有する。

Room削除も同じmutation境界を通し、進行claimの保存完了後にdirectoryを消す。削除と保存の競合で部屋directoryを作り直さない。既schedule読取の不正/失敗を無視して削除は進めない。
