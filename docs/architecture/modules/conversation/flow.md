# flow — 会話・履歴

[担当と公開契約](README.md) / [全体図](../diagrams/README.md)。章を旧詳細図から移管した。

Mの元delivery照合は[一件readの正本](process.md#m-元deliveryの保存原本一件照合)に従う。認証済Bot本人と保存確定原本の対応だけを閉4fieldで返し、native採用の証明とorigin束縛はexecutionが所有する。

## 人がBotへ送る

流れは [module.c4](module.c4) の `conversation_a_user_send`。

1. 利用者が本文・宛先・画像を送り、HTTP受付が`BellTeamMessenger`の`enqueueUserTurn`を呼ぶ。
2. 入力と受付条件を確認して画像を準備し、利用者の発言を会話記録へ保存する。
3. `AitermTransport`へturnとcallbackを渡し、Aitermへ送信する（起動が要れば起動後に送る）。Aitermは受付と待機方法を返す。
4. `completion.accepted`で発言IDと受付状態を返し、HTTP200で答える。背景の完了追跡はHTTP応答後も続く。
5. 途中経過・配送状態を追記し、返却された方法で完了か失敗を待つ。所有するターンの回答・結果を記録する。

`enqueueUserTurn` は受付を待ち、背景の `finishUserTurn` が結果を処理する。`userTurn` は完了を待つ入口なので、HTTPの受付だけを待つ経路と置き換えない。入力拒否、画像の失敗、実行受付前後の失敗で保存済みのものが異なる。

## Bot間・通話・失敗配送の操作

| 入口 | 会話側が決めること | 実行側へ接続するもの |
| --- | --- | --- |
| sendmessage | 送信者/宛先の確認、受付、本文/画像の保存 | notify、配送metadata、進行/回答/終了callback |
| receiveCallBridge | 通話のsession/event/seqと受信内容の保存 | notify、通話metadata、同じ意味のcallback |
| resumeDelivery | 保存済みfailed/unknown配送と宛先を確認し、画像bytes・通話metadataを復元 | 同じ配送IDのnotify、recoveredExecution。明示操作はunknownも再送し得る。詳細は[復旧契約](delivery.md#saved-image-and-call-delivery-recovery) |
| closeDeliveryLaunch | 同じ適用対象の検証後、未解決の起動を閉じる | 本文の再送とは別の明示操作 |

直接通知の `onStatus/onInterim/onAnswer/onTurnEnd` の接続は同じ意味の重複である。notificationCallbacksで共通化した。保存の正本と型付き失敗の変換は[保存と実行結果の変換](README.md#保存と実行結果の変換)へ接続する。一方、利用者の回答保存には差し込み時の回答所有と重複抑止がある。部屋には参加者別の保存形式と返信者の検証がある。見た目が似ているだけで全経路を同じ処理へまとめない。

## 部屋の会話（ルームv2）

部屋は「メンバーの会話を一本にまとめた表示」と「宛先を選ぶ送信欄」だけである。部屋専用の返信ラウンド（旧room.reply / respond_to_room / silent / Throughline文脈）は廃止した。詳細は[rooms.md](rooms.md)。

流れは [module.c4](module.c4) の `conversation_a_room_post`（予定は [module.c4](module.c4) の `conversation_a_room_schedule`）。

- Ownerの部屋投稿か予定が`room.post`（mode default / member / all / auto）を呼び、宛先（`defaultBotId` / 指定メンバー / 全員 / Jev(room-routing)）を決める。
- 宛先ごとに通常の直接送信をする（Ownerは`userTurn`、予定は`sendmessage`）。記録は各メンバーの通常の直接会話ログ。
- `RoomFanIn`が書込み時に、所属する全部屋の統合ログ`rooms/ID/timeline.jsonl`（部屋ごとに一本）へ一行ずつ写し、部屋のSSE（timeline, roomIds）を出す。
- 部屋の履歴GET / recentはこの一本だけを読む。

`room.post`の返却は `{ok:true, room, mode, recipients, routedBy, deliveries:[{target,delivery,delivery_id}], failed?:[{target,code}]}`。`routedBy`は `default` / `member` / `all` / `jev` / `jev-fallback`。一人以上へ受け付けられれば成功で、全員が拒否された時だけ最初の拒否を投げる。各宛先の結果は、その宛先の通常の会話の配送状態がそのまま統合ログへ流れる。送った本文の再送はしない。

## 履歴を画面へ戻す
## 履歴を画面へ戻す

返信（`reply_to`）の引用は保存行のsnapshotをそのまま項目へ載せる。表示時に原本を引き直さない。直接は`messageItem`が運ぶ。部屋の行は各メンバーの通常の行で、`reply_to`の送り先は通常の直接送信（[rooms.md](rooms.md)）。契約は[reply.md](reply.md#history-read)。

流れは [module.c4](module.c4) の `conversation_a_history_page`、変更通知は [module.c4](module.c4) の `conversation_a_change_notice`。

| 段 | 内容 |
| --- | --- |
| 直接会話JSONL（読取専用） | LF確定行ごとにJSON/schema検証し、物理行数とbyte位置を進める。有効行は`ConversationStore`のsnapshotと索引へ。不正な確定行は[破損した直接履歴の読取](#破損した直接履歴の読取) |
| 子`history.page` | 直接・部屋の索引と、親のカード（秘密入力・質問）のid/at列から`timelinePage`で選び、履歴行とカード位置だけを返す。カード本文は親が同snapshotのまま保持する |
| 親 | 同カード本文へ復元して`webMessage`にする。既ID・順序・ページmetadataを保つ |
| `messagePage` | ここだけが任意の`ownerSecretGuide`を照会し、GET Bot/room messagesへ返す（取得失敗は既カード）。`sources` / `timeline` / `recent` / `export`には案内URLを付けない |
| 画面 | Webの選択中timeline。会話/queue/カード等の変更はSSE（topicとBot/roomのID）で知らせ、クライアントが必要な情報を再取得する |

`createMessageViews`の任意`ownerSecretGuide({requestId,botId,roomId})`は`Promise<null|{url:string}>`。Rootは認証済みOwner向けHTTPだけにusageの同じ読取関数を注入し、内部HTTPにはnullを渡す。会話はページ選択後のsecret_request行だけを複製し、`secret_request.ownerGuide = {url}`を付ける。未注入/null/取得失敗は既カードを維持する。URLのrun束縛・pending・許可/停止/期限と公式originの検証はusage、リンクの固定文言と再検証はWebが持つ。本文/保存item/索引/共通webMessage/receipt/通知/SSE payloadには追加しない。全体図は既historyとusage:auth接続を参照する。

SSEは本文全体ではなく変更通知。サーバーはtopicと対象IDをまとめて通知する。appは選択と取得理由をtimelineへ渡す。`conversation-timeline.js` が対象/token/読取順で古い結果を捨て、ページ・queue・スクロール位置を維持する。一覧cacheの順序は別で、[残る接続](../../web-final-gaps.md)に分ける。

基底では選択中の会話と関係しないSSEでも `loadMessages` を呼んでいた。現在はeventAffectsTimelineで対象を選び、refreshFromEventが必要な再取得を接続する。ただし一覧の最新活動は他の会話の変更でも更新が必要で、`loadBots` まで一緒に止める根拠にはならない。ready/all/未知形式には全体更新のfallbackを残す。

基底で重複していたConversationStoreの読取cache/索引は、組立て側のstoreをMessengerへ注入して共有した。二重writerや保存破損を修理したという意味ではない。

### 破損した直接履歴の読取

`new ConversationStore({logPath,onCorruption?})`はLFで確定した各行を既JSON/schema検証へ通す。不正行は行全体を除外し、有効な前後行を元順序で索引へ反映する。NULを削ってJSONを連結・復元しない。元ファイルのbytes/mode/mtimeは変更しない。writerの追記前検査や親の診断組立はMollyが持ち、読取に修復書込を足さない。

診断は凍結した`{code:'MESSAGE_LOG_INVALID',line,offset,length,reason}`だけ。lineは空行・不正行を含む1始まりの物理行、offsetは行頭の0始まりbyte位置、lengthは末尾LFを除くbyte長。reasonは`nul`（生NULあり）、`syntax`（JSON不正）、`schema`（既schema/配送状態検証で拒否）の固定enumで、本文・path・任意例外を含まない。callbackは同期に呼び、戻るPromiseは待たず拒否だけを捕捉する。同期throw/Promise拒否は同固定DTOをstderrへ出し、有効履歴を拒否しない。省略時も同stderr診断を使う。

読取済みoffsetは全確定行のbytes、linesは空行・不正行を含むLF数として進め、record件数と分ける。同ファイルの増分読取では同じ不正行の診断を繰り返さない。inode置換/短縮/同size内容更新は既条件で全体再構築し、新ファイルの位置で再診断する。未改行末尾は確定不正行として除外せず、従来どおり不完全JSONは保留、妥当JSONはpreview、未知schemaは行番号付き拒否。LF確定時にpreviewを重複登録せず、後続bytesでpreviewが不正行になった時も除去と全体変更通知を行う。IO失敗は従来どおり伝播する。

限定反例は`conversation-store.test.mjs`の`corruption:`群。147NULと同一行のJSONを捨てても前後行/元bytesを保持すること、byte位置/物理行、schema拒否、増分/置換、preview、診断callback故障を確認する。

## 第三者Grok CLIへの非公式な依存

オーナー裁定（2026-11-14）：第三者製品からデータを取る時は契約した窓口を作れない。機能は残し、読取りをBellTeam内の1か所に閉じ込め、第三者・非公式の依存として描く。要らなくなった時だけ消す。

| 機能 | 入力 | 出力 | 第三者の読取り | 所有 |
| --- | --- | --- | --- | --- |
| resolveBotImagePath(bot,input,{home}) | Botの`image`/`path`引数 | 読む画像の絶対パス | Grok Botの相対パスがBot projectに無い時だけ、`~/.grok/sessions/<encodeURIComponent(project)>/*/<相対パス>`の最新mtimeのfile。Grok CLIの非公開の保存形式で、版が変わると見つからなくなり得る（その時はproject側のパスを返し、画像読取りが通常の「見つからない」誤りになる） | 会話・履歴（`src/bot-image-path.mjs`だけ） |

呼出元：`mcp-conversation-tools.mjs`（sendmessage の`image`）、`members/profiles-mcp.mjs`（set_avatar の`path`、membersは関数を呼ぶだけ）。ほかのBellTeamのコードは`~/.grok/sessions/`を読まない。

解決した絶対パスは`MessageAssets` / avatarの画像読取りが読む（席の画像の流れは [module.c4](module.c4) の `conversation_a_seat_image`）。

## Aitermの公開入口 child-result（bd05c）

自主ターンの観測（self-turns）は、Throughlineの記録で`turn_start: prompt`のターンの依頼文が、Aitermが子の結果を親へ渡す文の頭で始まる時、BellTeamが配送していないターンとして回答を画面へ出す。その頭はAitermの約束（Aitermのrepo `docs/architecture/bellteam-boundary.md`「公開の入口」、0.70.58）にある`exports['./child-result']`の`CHILD_RESULT_PREFACE`からだけ読む。Aitermの`dist/`のファイル名や文字列をBellTeamへ写さない。

| 機能 | 入力 | 出力 | 読む物 | 所有 |
| --- | --- | --- | --- | --- |
| readChildResultPreface({capture}) | 今選ばれたruntimeの`runtime-aiterm-mcp`（`captureRuntime()`） | 頭の文字列。入口が無い・読めない時は`AITERM_CHILD_RESULT_UNAVAILABLE` | `<package根>/package.json`の`exports['./child-result']`（`./`で始まる文字列）→`<package根>/<値>`をimport→`CHILD_RESULT_PREFACE` | 会話・履歴（`src/self-turns.mjs`） |

選んだ版の根は実行担当（runtime）の`src/runtime-selection.mjs`の`captureRuntime()`から得る。self-turnsがこれを静的にimportするので、会話の子の固定ファイル（`scripts/web_gateway_artifact.py`の`CONVERSATION_FILES`）に`src/runtime-selection.mjs`を含める（依存はnode標準だけ）。運ぶのは会話の子と、該当する時はBODYの組込/旧source。どちらも、Aiterm 0.70.58以上のruntimeが選ばれた後か同時に配る。

1巡（poll）で`prompt`のターンに初めて当たった時に1回だけ読む。読めない巡は子の結果で始まったターンを見分けず（配送したターンと同じく既読にして出さない）、理由を1回だけ報告する。次の巡でまた読むので、入口のある版のAiterm（0.70.58以上）が選ばれれば自分で戻る。selfのターンの表示は止めない。

流れは [module.c4](module.c4) の `conversation_a_self_turn`。

## 関数と確認先

| 段階 | 主な実装 | 変更時に確認する試験 |
| --- | --- | --- |
| 人の受付/回答保存 | messenger.mjs: prepareUserTurn, enqueueUserTurn, finishUserTurn, recordUserReply | messenger, execution-source |
| 通知/復旧/通話 | messenger.mjs: sendmessage, receiveCallBridge, resumeDelivery, closeDeliveryLaunch | messenger, delivery-recovery, call-bridge-server |
| native配送と結果 | aiterm-transport.mjs: submit, dispatch / delivery-job.mjs | aiterm-transport, aiterm-send-rejection, delivery-job |
| 部屋の投稿（宛先の選択） | room-messenger.mjs（room.post） | room-messenger, room-routing |
| 部屋の統合ログ | room-fan-in.mjs / room-timeline.mjs / room-registry.mjs | conversation-store.rowsOf, room-registry |
| 自主ターンの観測 | seat-turns.mjs / self-turns.mjs / turn-reports.mjs | seat-turns, self-turns, turn-reports |
| 保存記録の読取り | conversation-store.mjs / timeline-index.mjs / http-messages.mjs | conversation-store, server-history-performance |
| 変更通知/画面更新 | http-events.mjs / application-runtime.mjs / web/app.js・conversation-timeline.js・conversation-composer.js | http-events, application-runtime, timeline-open-queue, chat-input |

実装のパスは指定がなければ `src/`、試験は `test/<名前>.test.mjs`。


## Current conversation lifecycle (Owner ruling 2026-11-07)

This replaces the conversation admission close/drain/adopt/recover ceremony described in the older sections below. Usage and diagnostics keep their own contracts. Conversation operation references retain actual target/actor/callback identity and completion facts; they do not gate new operations on a ticket, failed generation, active count, or unconfirmed outcome. The current live child receives new operations. Child loss fails only that child's pending callers with unknown outcome and records the fact; recovery never replays their business requests. Observed writer death permits the next child without waiting for native references or acceptance proofs. A planned exchange still quiesces the actual live writer before replacing it to prevent concurrent file writers.

The authenticated Bot/profile display reads the same direct JSONL read-only through the existing parent direct ConversationStore reader. Flows are in [module.c4](module.c4) の `conversation_a_history_page`.
