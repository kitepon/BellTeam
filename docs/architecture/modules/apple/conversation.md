# 会話・入力・履歴表示

[全体図](overview.md) / [共通状態と同期](state-and-sync.md) / [質問と認証](requests-and-auth.md) / [goal](goals.md) / [試験](tests.md)。

調査source：HEAD `afda9477bba4aaa7c8a6905100d3bacf26e47c90`（detached）。実コードの静的読取。以下のパスは`ios/BellBot/BellBot/`から。`T`は`/api/bots/:id`または`/api/rooms/:id`。本体内部と実行結果は扱わない。

## 状態と呼出し元

| 所有者 | 入力・保持・返却先 |
| --- | --- |
| `ConversationView` | HomeViewのnavigationDestination、DesktopWorkspaceView、DebugのRootViewからChatTargetを受け、`ConversationContent(target:).id(target)`を生成 |
| `ConversationContent` | timeline、queue、読取task、hasMore、送信待ち、停止結果、添付の表示用配列、選択宛先、エラー、sheet/gallery、書出し、末尾/新着を所有。名簿・routing設定・API・draftはAppStoreから取得 |
| ヘッダー（`ConversationContent`のtoolbar principal） | 名前・fastバッジ・副題。副題はRoomなら「N人のルーム」、Botなら「オンライン/オフライン」。Botの`seatLaunch.line`があれば、ナビゲーションバーの直下（上端のsafeAreaInset）に赤い1行（「端末で起動できません：…」、最大3行で折り返す。バーの幅では理由が切れるため）を足す。出どころと規則は[一覧とメンバー](members-and-rooms.md)の「起動できない理由」。Botの`limitWait.line`があれば、同じ場所に注意の色の1行（同「利用上限の待ち」）を足す |
| `AppStore.draft(for:)` → `ConversationDraft` | 宛先別の同じ参照を返す。本文、添付、宛先集合をメモリ保持。画面復帰時に添付と宛先を画面へ複製。添付代入と宛先変更は辞書内draftへ返す |
| `ConversationTimelineState` | 受信履歴とローカル送信を別に保持。可視行は受信履歴＋未照合送信。受付IDが履歴に現れるとローカル送信を除去。本文の一致では照合しない |
| `ConversationList.Coordinator` | 行ID、前回本文/queue/行素材（Botの名前・色・画像版）、既に表示した行、Markdown先読済みsource、末尾にいるか、過去取得要求の状態。一覧から親へ更新・過去取得・末尾状態をcallback。読んでいる位置は持たない（[Log layout and reading position](#log-layout-and-reading-position)） |
| `ConversationCardStates` | message ID別の質問/秘密カード状態を保持。一覧の行が画面外になっても保持。会話画面終了後まで保存する処理はない |

主な根拠：[ConversationContent](../../../../ios/BellBot/BellBot/Views/ConversationView.swift#L49)、[draft](../../../../ios/BellBot/BellBot/Core/ConversationDraft.swift#L6)、[timeline](../../../../ios/BellBot/BellBot/Core/ConversationTimelineState.swift#L4)、[表](../../../../ios/BellBot/BellBot/Views/ConversationList.swift#L17)。共通一覧・SSEからの通知の生成は[状態と同期](state-and-sync.md#sseの適用)を参照。

入力部品は`Views/ConversationInput.swift`（`ConversationInput:5`、privateな`MessageInput:69`とそのcoordinator、internalの`MessageTextView:135`）に置く。添付値`PendingImage`は`Core/ConversationDraft.swift:51`にあり、二つのinitializerは同`:56,63`。画像は`Views/ConversationImages.swift`の`ConversationGallery:5`、`MessageImages:11`、`MessageImageGallery:59`、privateな`AuthenticatedImage:146`・`conversationImageOrigin:186`・`ConversationImageCache:198`に置く。`ConversationContent`、reader、カード状態、sheet、履歴page、`MessageRow`、`PeerMessageSheet`と送信失敗の観測型は`ConversationView.swift`に残す。

## Room message avatar navigation

Flow: `apple_open` in [module.c4](module.c4).

The room header of a matched Bot reads `name（assignment）` (`Bot.roomSenderName`: the roster `name` and trimmed `position`, the member list's second line), or `name` alone when the assignment is empty; it stays on one line and truncates at the tail. An author not in the roster keeps its own title.

The room timeline matches the message author against the current bot roster. It refreshes visible rows when a represented member changes and checks membership again when the avatar is activated. Owner messages and avatars without a known bot ID offer no navigation. The avatar button uses the existing direct-conversation route. The message body keeps its text-selection and context-menu handlers.

## Machine-seat status in conversation details

The iPhone detail sheet and the Mac profile column share the “AI and controls” section. The section shows the observed seat state and availability in one row, followed by a disclosure for operation support. Both views use the same labels and render the same response. No other conversation entry point is added.

Flow: `apple_seat` in [module.c4](module.c4).

| Input | Display and ownership |
| --- | --- |
| [`bellteam.seat-capabilities.v1`](../execution/seat-capabilities.md) `seat` | The seat row shows the reported current state and temporary availability. Capability entries never determine seat liveness. |
| DTO `capabilities` | Operations show supported, unsupported, or unavailable. Unrecognized statuses are unavailable. The response does not carry per-operation readiness and the section exposes no new command from it. |
| Older body (404) or older execution generation (503 `SEAT_CAPABILITIES_UNAVAILABLE`) | The existing profile, terminal and restart controls remain available. The capability section is hidden. |
| Failure reading the capability response | Authentication uses the existing sign-in recovery. Other failures show the reason and offer immediate retry while the section retries with a bounded backoff. |
| Target or connection changes | Capability data belongs to the requested member and connection and is cleared when either changes. Reopening the details, foregrounding, reconnecting, or a change in the member’s work or online status triggers a fresh read. The reader uses the SSE connection revision (`ready`). Broad message and unknown events leave the active read and its backoff running. |

## Machine-seat controls in direct conversations

Flow: `apple_seat` in [module.c4](module.c4).

- The composer labels the roster values as saved preferences. The mode write shows that saved preferences were refreshed and directs the user to inspection for the observed result. A send acknowledgement is not an observation of the live state.
- Direct-chat composer order (top to bottom): reply bar, input, goal pill (ChatGoalBar), saved-settings strip (ChatSeatControlBar). The strip shows "Plan" or "Plan オフ" (Plan off is the standard mode) and Turbo / 確認あり as separate axes. A mode the capability contract can switch is a button with its existing result notice; one it cannot switch is plain saved status, not a disabled button. The inspection button appears only when inspection is supported. There is no persistent "seat unconfirmed" paragraph. An unset goal is a much smaller pill that keeps its tap target. The model pill shows the configured model and effort on the white background, naming the model by its catalog label when the body sends one (`modelLabel`, `activeFallback.modelLabel`; members/profiles.md "Model pill display label"); while `Bot.activeFallback` ({harness, model, reasoningEffort?}, optional on /api/bots, absent = not in fallback) is set, it shows the fallback model and effort (`Bot.modelPillText`) on a yellow background and hides the fast-mode bolt. Tapping still opens the configured-model picker.
- A running direct-chat turn is one small left-aligned line under the history: the queue item's server `workingWord` with only its trailing dots changing (no spinner, pill or bot name); a queued item reads 送信待ち. Rooms keep the named rows and stop buttons.
- A tool group stays collapsed behind its chevron. While it is the newest row of the loaded history and the seat is working, its header is the last `tool_use`'s `machine_event.tool.input` (one display-safe line); results never replace it, and without `input` the count label stays. Finished groups keep the summary and count. A room joins neighbouring `fold` rows whatever their member or `fold_group` into one closed line (`machineFolded(inRoom:)`); a shown row (words, card, peer, error) breaks the run, and the direct chat keeps its group rule. The line (`foldLabel`) is the latest command of the newest row's member while that member is working and that row is the member's newest loaded row (`endsLog(_:inRoom:)`), else the count; when the run holds several members, a command carries the member's name in front (the count does not). Opened, each row is listed with its member's name and loads its full line from that member's log.
- Capability support and observed availability together determine if the mode/inspection controls are usable. An older route, unsupported operation or stopped seat leaves the modes as plain saved values with no standing sentence; only an action's own failure (a 404 on a mode write or inspection) and a read error under retry say why, and the Grok Plan reason stays. A known unsupported route leaves chat and the existing profile editor available. Grok Plan has an explicit visible reason. Only a Claude seat with the reported MCP operation can reconnect.
- Inspection displays saved preferences and observed model, effort, provider mode, and approval policy in separate sections. A missing live field remains unverified. Refresh failure clears the old observation. On an old screen response without a machine marker, the ordinary terminal screen still polls.
- The inline editor takes the same catalog as the member editor, shares effort choices and labels and the Fast availability rule, and clears incompatible effort on a model change. Its PATCH uses the existing profile acknowledgement contract and refreshes the roster after saving. The main profile editor and its CLI reset behavior remain available on older bodies.

## Machine question input

Flow: `apple_requests` in [module.c4](module.c4).

A pending question without options and with free text allowed uses a direct answer field. Expired and answered cards still show their existing history. A missing flag keeps the older question-card behavior.

## 初回・更新・過去の取得

流れの図：[module.c4](module.c4) の`apple_open`。

[load以降](../../../../ios/BellBot/BellBot/Views/ConversationView.swift#L557)を確認した。初回のrememberは取得開始時の`conversationGeneration`が同じ時だけ書く。logout/接続先変更後の初回応答は成功・失敗とも捨てる。更新で受信履歴末尾が無い経路は最新20件とqueueを適用し、hasMoreと末尾移動を更新する。通常の差分更新はhasMoreや保存pageを更新しない。

最新の頁（`limit`だけのGET。初回と更新）と`GET /api/rooms`は`conditional`で読む。手元の本文のETagを送り、304なら手元の本文を使う（本体側は[read-light.md](../conversation/read-light.md) D7）。`before`・`after`・`ids`の読み取りは本文を持たない。会話の本文を持つのは4つまでで、超えたら古い順に捨てる（メンバー一覧とルーム一覧は残す）。

| 取得 | 成功・失敗・取消 |
| --- | --- |
| 初回 | 本文が取れればerror/初回失敗を消す。queue失敗はerrorと診断を出し本文保持。本文失敗は初回失敗を立て、空画面なら再読込ボタン。前回pageがあれば残す |
| 更新 | 新着件数を返し、過去閲覧中なら新着ボタンを表示（共通の小さなジャンプ丸：文字なしの下向き矢印の丸34ptを会話の右下・入力欄の上に浮かべ、本文の面積を奪わない。VoiceOver名は新着があれば「新着メッセージ」、無ければ「最新へ」。出る条件と押した時の動きは従来どおり、`ConversationView`の`scroll-to-latest`）。3取得の途中失敗では併合せず前回値とerrorを表示 |
| 過去 | active・hasMore・初回/過去取得中でない・先頭IDありの時に`GET T/messages?limit=25&before=:oldest`。ID重複を除いて先頭へ追加しhasMore更新。失敗は既存行保持・error/診断。deferでloadingOlder解除 |
| 認証失敗 | 各取得からAppStore.requireLoginへ返す |
| 非active・画面終了 | reader/olderTaskをcancel、reader参照とagainを消し世代を増加。非activeではloading/loadingOlderも解除。reader世代は古いtaskによるreader参照の消去を防ぐ。取消は表示・診断しない |
| loadの戻り値 | skippedSceneInactive / skippedAwaitingSend / joinedReaderReturned / startedReaderReturned。HTTP成功を示す値ではない |

過去取得（machine-stream.md「History pages of a long stream」「Fill rule」、オーナー 2026-11-21「過去の頁は上へスクロールした時だけ」）：最初の頁も過去の頁も`limit=1000`（本体の上限。更新は`refreshPage`の30件とafter）で、持っている最古の行の`id`と`at`を`before`と`before_at`（URLエンコード）で送る。過去の頁を頼むのは二つの時だけ（`ConversationList.Coordinator.prefetchIfLow`）：(1) 利用者が動かしている間に、見ている行より上の読込済みが`max(3画面, 150行, 2秒分のスクロール速度)`に満たなくなった時（`ConversationHistoryPage.needsOlder`）。(2) 描いた中身が表示域に満たず動かせない時（畳んだ行ばかりの頁。頁が読めるたびに`olderPagesRead`が増えて判定をやり直し、満たすまで読み続ける）。開いただけ・止まっているだけでは読まない。同時に頼むのは一つで、失敗は利用者が次にスクロールを始めるまで繰り返さない。過去の頁は反対の端へ足されるので、指を載せたままでも位置は動かない。`hasMore`が偽で止まる。

送信（a471-send-follow-apple）：送った吹き出しは直ちに一覧の末尾へ入り（受付前の本人発言、`ConversationTimelineState.beginSend`）、送る操作で最新の端へ移る（`scrollToBottom`）。受付後に履歴の行へ置き換わり、席の答え（思考・道具・フック・言葉の行）が届き続けても、最新の端は配置の y = 0 なので、そこに居る限り追い続ける。上を読んでいる位置から送っても同じ。

開き直し（a471-iphone-flash-jump-177）：`AppStore.conversationPages`の控えは「いま持っている最新の側」（最大`firstPage`行。`rememberPage`が最初の頁を読めた時と会話を出る時に書く）。開き直すと控えをすぐ出し、届いた最初の頁は差し替えずに`ConversationTimelineState.mergeLatestPage`で重なる所から後ろだけを足す（持っている行を消さない）。一つも重ならない時だけ頁へ入れ替え、一覧は最新の端から出し直す。控えを最初に読んだ時の頁のままにすると、開き直すたびに過去だけが出て、頁が届いてから最新へ入れ替わる（オーナー実機「12:04の行が先に出て、そこから末尾へ動く」）。更新（最新の頁の読み直し・afterの読み足し・再接続・前面復帰）も持っている行を消さない（`mergeRefresh`はidで直し、足すだけ）。

## 本文と一覧への反映

### Log layout and reading position

The list is flipped and ordered newest first, so **an older page never moves the offset**: it is appended at the far end. The collection view and every cell carry `scale(1, -1)` (cells through their layout attributes), so a cell's own coordinates are the screen's. Code: [ConversationList.swift](../../../../ios/BellBot/BellBot/Views/ConversationList.swift).

| Step | What happens |
| --- | --- |
| `ConversationContent.messages` | the folded rows, built once per `ConversationTimelineState.revision` (`FoldedRows`). The revision changes only when a row or a local send changes and is unique across states (a seat tab starts a new one), so a pass of the screen that changes no row hands the list the same array |
| `Coordinator.present` | takes the messages with their revision and the queue, oldest to newest; `MessageText.prerender` of unseen sources, and only the latest set is kept. A pass whose revision, `isRoom`, queue and row context are the ones last applied reads no row |
| `UICollectionViewDiffableDataSource` | queue, then newest first; only rows whose body, queue or row context changed are configured again, no change leaves the list untouched |
| `NewestFirstLayout` (small custom `UICollectionViewLayout`) | one column of self-sizing rows, heights cached by row id (estimate 120); layout y = 0 is the newest edge. Its corrections reach `contentOffset` as a `contentOffsetAdjustment` in an invalidation context |
| `contentOffset` | also moved by the finger, trackpad or wheel smoother, and by send, to-latest and quote jump. A distance from the newest edge of 1 pt or less is told to the parent (to-latest button) |

A custom layout is used instead of a compositional subclass: every frame and offset correction is plain arithmetic (`NewestFirstGeometry`), and UIKit applies no anchoring of its own.

| Fact | Owner |
| --- | --- |
| Reading position | `contentOffset` alone. No stored `pinned` flag, no pin after layout, no held pages |
| Newest edge | `-adjustedContentInset.top` (flipped: that inset is the visual bottom). The parent's `bottomInset` is `contentInset.top` |
| Following | Derived: nothing moving (finger, coasting, wheel, jump) and within 1 pt of the newest edge. Never stored. A wheel notch moves less than 48 pt, so a wider band would pull it back |
| Anchor | Taken only when not following: the newest visible message row that survives the update (the queue row never anchors). Its visual top edge (layout `maxY`) stays on the same screen line. A pending row swapped for the server's row is skipped as anchor by not surviving; the next older one holds |
| Offset corrections | Data update: rows measured during the apply move nothing, then one `contentOffsetAdjustment` of the anchor's `maxY` delta. Self-sizing: the height delta when the row is the anchor or newer, 0 on the older side. View height: minus the height delta, clamped |
| Writers of `contentOffset` | user scroll, `WheelScrollSmoother` (relative steps, clamped by the layout's content height), the corrections above, following (rest on the newest edge), send / to-latest, quote jump |
| Short conversation | Rows are pushed by `slack = max(0, available - rows)` and the content height is at least the available height, so it starts at the top |
| Older-page prefetch | Stored height above = `maxOffset - contentOffset`; upward speed counts user travel only (layout corrections are excluded). A failed request is asked again only after the user starts another scroll |
| Row effect | Plays on opening (newest first), and on visible rows newer than every row already shown that an update inserts. Never for a past row that scrolls into view; not for the server's row replacing a pending one (Owner 2026-12-30) |

Where the list is (following the newest edge, reading above it, moving) is read from the offset and the gesture each time and is stored nowhere. Only a jump to a quoted row is a state: `apple-quote-jump` ([quote-jump.machine.json](../../../../ios/BellBot/BellBot/Views/quote-jump.machine.json)). In the table, Jumping is its `motion.jumping`.

| Event | Following | Reading | Moving (finger / trackpad / wheel / coasting) | Jumping |
| --- | --- | --- | --- | --- |
| Open, or a page with no overlap (also a seat-tab switch) | newest edge; entrance once on the visible rows | - | - | dropped |
| Older page | appended at the far end; offset untouched | same | same; scrolling continues | jump issued again |
| New row or queue at the newest end | stays on the newest edge, row effect | anchor kept; to-latest shows new messages | anchor kept, also next to the newest edge | jump issued again |
| Pending send reconciled with the server row | stays, no effect | anchor kept, no effect | anchor kept, no effect | jump issued again |
| Row height change (streaming, group expanded, late measurement) | stays on the newest edge | older side of the anchor: nothing; anchor or newer: anchor kept | as Reading | no correction; the end of the animation lands on the target |
| View height change (keyboard, composer, window) | stays on the newest edge | rows stay on the same screen line | as Reading | retargeted at the end |
| Inset change with the same view height (attachment strip, safe area) | rests on the new newest edge | offset untouched | offset untouched | retargeted at the end |
| Width / rotation | stays on the newest edge | anchor kept while rows are measured again | as Reading | retargeted at the end |
| Switch of conversation | new list, Following | new list | motion and wheel link stop with the old list | dropped |
| Quote jump | -> Jumping | -> Jumping | stops the wheel, -> Jumping | retargets |
| Send / to-latest | stays | offset to newest edge at once, -> Following | stops motion, offset to newest edge | same |
| Drag or wheel starts | -> Moving | -> Moving | - | -> Moving |
| Motion ends | - | - | Following if within 1 pt, else Reading | - |
| Older page fails | rows kept | rows kept | rows kept | rows kept |
| Background / app restart | offset kept while the view lives; a rebuilt list opens Following | same | motion ends, then as above | dropped |

### List host: SwiftUI sizes an untransformed view

SwiftUI sets the frame of the representable's view, and UIKit leaves `frame` undefined under a non-identity transform. So that view is `ConversationListView`, a plain untransformed `UIView` whose only subview is the flipped `ConversationCollectionView`. This contract violation is not a proven cause of the build 298 freeze.

#### List host function

`makeUIView` builds the list at zero frame, flips it and puts it in the host. `ConversationListView.fitList` writes the list's `bounds.size` and `center` when they differ; `updateUIView` calls it first, then hands over rows, insets and offset requests, and the host's `layoutSubviews` calls it too, then records the host figures for `LayoutWatch` (numbers only).

#### List host data flow

| From | What | To |
| --- | --- | --- |
| SwiftUI layout | sets the frame | `ConversationListView` (identity transform) |
| `ConversationListView` | in `layoutSubviews`, `bounds.size` and `center`, only when different; `bounds.origin` is kept | `ConversationCollectionView` (scale 1, -1) |
| `ConversationList.Coordinator` | rows, insets, offset | `ConversationCollectionView` |
| `ConversationCollectionView` | layout attributes: bounds, center, transform | `ConversationCell` (scale 1, -1) |
| `ConversationListView` / `ConversationCollectionView` | host pass, host size, window size, safe area, in transition / pass, offset set | `LayoutWatch` |

| Port | Contract |
| --- | --- |
| Entry | `makeUIView` returns the host; `updateUIView` calls `host.fitList()` before anything that lays out the list, and reaches it through `host.list` |
| Host invariants | `autoresizesSubviews = false`, list `autoresizingMask = []`, no Auto Layout constraints, `list.frame` never read or written. A host resized back to zero is written too |
| Input | The host's bounds, from SwiftUI only |
| Output | The list's `bounds.size` and `center`. No `frame` of the list is written by app code or SwiftUI |
| State owner | Size: SwiftUI, then the host. Offset and insets: the list, as in the table above |
| Upward | Nothing: the host has no `intrinsicContentSize` or `sizeThatFits` from the list, so the list cannot change the host's size |
| Failure | A zero-size host gives a zero-size list, which stays hidden until its first pass with visible rows (unchanged) |

#### List host state

Not a state machine: the three words say how the size of the list compares with that of the host at that moment, and nothing remembers them.

| Event | Unsized | Fitted | Stale |
| --- | --- | --- | --- |
| Host pass or `updateUIView` | writes, -> Fitted (stays Unsized at zero size) | writes nothing | writes size and center, -> Fitted |
| SwiftUI changes the host size | - | -> Stale | stays Stale |
| Inset or offset change in the list | stays | stays: the host size does not depend on it | stays |
| View removed or app restarted | released | released | released |

The host pass writes only downward and only differences, so it cannot drive itself: a repeated pass with the same size writes nothing. `ConversationCell`s are placed by UIKit through `bounds`/`center`; their `contentView` effect transforms are set and returned to identity in the same main-thread turn (the model value is identity between turns).

Not proven until seen on screen (m1): `adjustedContentInset` and the navigation bar's scroll-edge behaviour are the same with the list one level down; reading position through keyboard and window height changes; rotation and Duo fold.

Kept behaviour: pulling more than 60 pt past the far end (the top of the history) refreshes once nothing older is left and nothing is loading (a spinner there replaces `UIRefreshControl`, which a flipped list cannot use); older pages load only while the user scrolls up or when the rows do not fill the view; `scrollsToTop` is off, so a status-bar tap does not jump to the newest edge.

Tests: `NewestFirstListTests` (arithmetic, entrance rows), `ConversationScrollUITests`. Not proven on screen: Mac wheel and trackpad direction and indicator in the flipped list; context menu preview and text selection in flipped cells; VoiceOver order; anchor correction during coasting; the far-end refresh with a trackpad.

[MessageText](../../../../ios/BellBot/BellBot/Views/MessageText.swift#L4)はEnrichedMarkdown（quolu/enriched-markdown-iosのフォーク。md4cを修正し、GFMと同じく段落の直後の行からでも表が始まる。その段落の最後の行が表の見出しになる）を使用し、改行保持、末尾余白除去、選択・通常コピー/Markdownコピー、openURL、チェック項目の変更無効を設定する。[SelectableText](../../../../ios/BellBot/BellBot/Views/SelectableText.swift#L4)はプロフィール・要求本文等の編集不可UITextView。同一本文では再代入せず選択範囲を保持し、本文/幅/displayScaleに応じて寸法をcacheする。

## 分身の行の表示

Botの直接会話の行は、読取専用の分身への問い合わせ（[契約](../conversation/fork-inquiry.md#records-and-display-spec-items-56)「Records and display」）の問い合わせ・途中の言葉・答え・中継のとき、任意の`seat:{kind:'fork',fork_id}`を持つ（中継行はさらに`in_reply_to`）。`seat`の無い行は本席の行で、表示は従来と同じ。旧本体は両方のキーを送らない。

流れの図：[module.c4](module.c4) の`apple_rows`。

| 項目 | 規則 |
| --- | --- |
| 読む値 | `seat.kind`だけ。`seat.fork_id`と`in_reply_to`は表示に使わないので読まない（キーは無視される）。`seat`が文字列・数値・配列、`kind`が文字列でない、は`kind`なしとして扱い、行を落とさない（`seatLaunch`と同じ寛容な読み方） |
| 表示 | Bot会話の吹き出しの下の時刻行（`MessageRow`）の先頭に、紫のカプセル「分身」を出す。向き（左右）は時刻行に従う。VoiceOverは「分身」。ルーム行は`seat`を持たない |
| 行の同一判定 | `MessageRow ==`は`TimelineMessage`全体を比べるので、`seat`の違いは再構成になる。履歴の併合・照合の規則は変わらない |
| 対象外 | 一覧の副題（`RecentMessage`）、相関図の分身（Black担当）、スレッド表示 |

## 下書き・添付・宛先

| 入口 | 受渡しと途中失敗・後始末 |
| --- | --- |
| 文字入力 | UIKitが文字ごとの編集を所有し`setTextFromInput`へ。空/非空、空白以外あり/なしの変化だけrevisionを発行。外部clear/送信失敗復元は同じ文字列でなければrevisionを発行しUIKitへ戻す。入力高さは1〜5行 |
| 写真 | iPhone/iPadはPhotosPicker。各itemを順にDataへ読みJPEG化し、成功分をその都度添付。途中失敗は先の成功分を残しerror。deferでselectedPhotosを空にする |
| ファイル | 全OSのfileImporterは`.item`（種類を問わない）・複数選択。画像拡張子は`PendingImage`、それ以外は`PendingFile`へ振り分け、URLドロップも同じ`attachPickedFiles`を通る。途中失敗なら以降を追加せず、ファイル読込エラーを表示。iPhoneの＋はメニュー（写真／ファイル） |
| ドロップ | 全platformでURLを受け同じ一括読取。空URL配列はfalse、読取失敗もfalseとerror |
| 貼付け | MessageTextViewはfile URLを画像より先に読む。ファイルは一括、画像itemsは復号できたものを追加し、全て失敗ならcallbackでerror。どちらも無ければ標準の文字貼付け。pasteboard状態はchangeCountでcache |
| PendingImage | file URLだけ受理。security scopeは読取後deferで解放。UIImageへ復号後、品質0.85のJPEG Dataとpreviewを保持。`PendingFile`はfile URLだけ受理し、生のバイト列・名前・拡張子から決めたMIMEを保持して`POST T/messages`の`files: [{name,mime,data}]`で送る（上限と枚数はサーバー。conversation forward.md "Files"）。履歴の`files[].name`は行にラベルで表示し、ダウンロードはこの版では持たない |
| 添付除去 | previewの×でID指定削除。画面とdraftの配列へ反映 |
| ルーム宛先（ルームv2、conversation rooms.md「部屋からの送信」） | `RoomSendMode`（default／auto／all／member）と選んだ`selectedTargets`をdraftへ保持。メニューは「デフォルト（`Room.defaultMemberId`）」「自動判定（Jev）」「全員」とメンバーの複数選択（選ぶとmember。メンバーの項目はメニューを閉じず（`menuActionDismissBehavior(.disabled)`）、外を押すと閉じる。上の3項目は選ぶと閉じる）。送信は`RoomSendMode.request`が`mode`（defaultは省略）と`targets`（memberだけ）を作り、`POST /api/rooms/:id/messages`へ渡す。送信前の宛先エラーは無い（自動判定が使えない時のdefaultへの戻りは本体が行う）。旧の返信者ラベル（routing pending/ready/failed）は描かない |
| キーボード | Mac/iPad外付けはReturn送信、Shift/Option+Return改行。iPhoneは標準keyCommands |

## 送信・受付・配送

流れの図：[module.c4](module.c4) の`apple_send`。

失敗の経路は[状態と同期の送信の節](state-and-sync.md#送信停止取消途中失敗)を正本とし、ここでは複製しない。要点は3つに分かれる。`authorizeAIUse`の認証失敗は入力を戻して`requireLogin`し、loadしない（[send](../../../../ios/BellBot/BellBot/Views/ConversationView.swift#L764)）。その他の事前失敗は入力を戻し、結果不明かどうかを問わずactiveならloadしてエラーを表示する（同772行）。POSTとackの失敗だけが`SendFailureReconcileObservation`を通り、activeかつ結果不明の時にloadする（同792行）。

本文は元の送信文＋送信中の新しい入力、画像は元の画像＋新しい画像の順に復元する。宛先は送信前に消さない。`SendFailureReconcileObservation`はload呼出しと実HTTP成功を区別して記録する。自動POST再送はない。

[BackgroundMessageSend](../../../../ios/BellBot/BellBot/Core/BackgroundMessageSend.swift#L5)はOSの実行時間が取れなければoperation taskをcancelしbackgroundSendUnavailable。期限通知ではexpiredを立ててcancelし即時finish、エラーをbackgroundSendExpiredにする。caller取消も子taskへ伝える。通常終了・失敗のdeferもfinishを通り、identifierをinvalidにして二重終了を避ける。

表示するstatusはoutgoingだけ：submitting=受付確認中、accepted=受付済み・反映待ち、queued=送信待ち、running=処理中、stopped=中断、delivered=配達済み、failed=配達失敗（赤）。ただし`TimelineMessage.completionUnknown`が真のfailedは中立表示（下の「受付後の追跡故障」）。これらの履歴値からAIの依頼全体の完了は判定しない。status集約はrouting.failedを最優先、直接deliveryがあればその値、複数deliveriesはfailed→running→queued→stoppedの順、それ以外の非空集合はdeliveredとなる。queueは`QueueItem.displayItems`の表示用整理を通し（差し込まれた配送`steered:true`は実行中ターンの「処理中」1行にまとめる）、ルームのrouting pending/failed/readyは返信者判定文言へ変換する。会話の処理中の行（`queueStrip`）は、runningの行が持つ`workingWord`（本体が選ぶClaude Codeの言葉、…なし。契約は conversation/working-word.md）を`QueueItem.workingLabel`で「Mulling…」と描く。`workingWord`の無い旧本体は従来の「処理中」。アプリは言葉の一覧も選択も持たない。機械席の答えの吹き出し（`machine_event`で`bubble: true`）は、通常の吹き出しと同じく返信・引用・転送・コピーを出す（conversation machine-stream.md「Reply, forward, quote and copy of a bubble」）：`TimelineMessage.isStreamBubble`が`isQuotable`/`isForwardable`を通し、`ConversationView.timelineRow`は全文へ差し替えた行（`me-<seq>-<part>`のid、`machine_event.text`）を返信元・引用・転送へ渡す。`bubble`でない言葉・思考・道具・カードは従来どおり操作なし。

### 受付後の追跡故障を未達へ読み替えない

契約はWebと[配送](../conversation/delivery.md)に同じ。Appleは`Delivery.deliveryTracking`と直接行の`TimelineMessage.deliveryTracking`を任意で読む。`DeliveryTracking`の復号は失敗せず、型違い・欠落はfieldなしになる。

流れの図：[module.c4](module.c4) の`apple_rows`。

| 関数 | 入力→出力 |
| --- | --- |
| `DeliveryTracking.init(from:)` / `isAcceptedCompletionUnknown`（`Core/Models.swift`） | 不正な値でも失敗せずnil fieldになる。3値が`bellteam.delivery-tracking.v1`・`accepted`・`unknown`のときだけ真 |
| `TimelineMessage.completionUnknown`（同） | 受付済み・完了未確認の判定。status が failed の行だけを見る。routing.failedは偽、直接は自分のtuple、部屋は`deliveries[]`のfailed宛先全員のtuple。部屋のトップレベル`deliveryTracking`は読まない。`status`は変えない |
| `MessageRow.statusLabel`・時刻行の色（`Views/ConversationView.swift`） ← `ConversationContent` | statusがfailedで`completionUnknown`なら、`isRoom`（会話対象が部屋）なら「完了未確認の宛先あり」、直接なら「受付済み・完了未確認」にし、赤にしない。running/queued/delivered/stoppedの扱いは変えない |

Appleには失敗理由の行がなく、他にfailedを配達失敗として読む所もない（Macも同じ`ConversationView`）。呼び出し元は`PendingSend.message`だけが`TimelineMessage`を直接組み、新fieldは既定nilのまま。

### 一回の送信は一行（部屋の複数宛先）

契約は[rooms.md](../conversation/rooms.md)の「一回の送信は一行」と画面の契約が正本。畳むのはサーバーで、Appleは届いた1行を描くだけ。新しい状態は持たない（行の更新は通常の再取得で届く）。

流れの図：[module.c4](module.c4) の`apple_rows`。

## 送信ボタンの状態

送信ボタンが押せないのは、送った要求の答えが無い間だけ（`awaitingSendResponse`）。答えの後の読み直しは止めない。

```mermaid
stateDiagram-v2
  [*] --> Free
  Free --> Waiting: 送信（本文か添付がある）
  Waiting --> Free: 受付
  Waiting --> Free: 失敗・切断・期限（本文と添付を戻す）
```

## 返信（reply_to）

契約・サーバー側の図は[reply.md](../conversation/reply.md)が正本。Appleは「選んだ1行へ返信する」「引用を描く」「引用を押して元へ移る」だけを持ち、引用は`item.reply_to`の保存済みsnapshotからだけ描く（読込済みの行から組み直さない）。範囲選択の引用は同ページ「Quoting a selected part」（a273）の契約に従う。

流れの図：[module.c4](module.c4) の`apple_send`。

| 関数・値 | 規則 |
| --- | --- |
| `ReplyReference.init(from:)`（`Core/Models.swift`） | `id`必須。`available`・`sender`・`text`・`truncated`・`image`の型違い・欠落は既定値になり、行は落ちない。`reply_to`の無い行・旧本体は`replyTo == nil`で従来どおり |
| `ReplyReference.init(quoting:senderName:)` | 本文のCRLFをLFにし、Unicodeスカラー300字で切る（超えたら`truncated`）。サーバーのsnapshotと同じ規則で、入力欄の帯と仮行にだけ使う |
| `TimelineMessage.isQuotable` | peer行・秘密/質問カード・受付前の仮行（`local-pending-`）は引用できない。kindが無いか message / interim / schedule だけ |
| `SendMessageBody.replyTo` | JSONキーは`reply_to`。返信でない送信は鍵を送らない |
| 返信の相手の寿命 | 画面のstateだけ（`draft`へは置かない）。送信で空になり、送信が確認できなかった時だけ戻す。会話を閉じると消える |
| 仮行 | `ConversationTimelineState.beginSend(replyTo:)`の仮行が同じ引用を持ち、履歴の同じ受付IDが届くと本物に替わる |
| `ConversationJump` / `Coordinator.requestJump` | `revision`が変わった時だけ動く。行がまだ入っていなければ`apply`の後に動く。強調は元の行のcontentViewを一度だけ薄く塗って消す（再構成を起こさない） |
| 選択メニュー | 本文はMarkdown（EnrichedMarkdown）で、長押しは文字の選択に使う。バブルに`contextMenu`を付けると選択が奪われるので付けない（画像だけの行を除く）。項目はフォーク`quolu/enriched-markdown-ios`の`MarkdownSelectionMenuConfig.customActions`（選んだ文字を渡す）。メニューは幅に入らない項目を次ページへ送る |
| 部分引用の送受 | `ReplyReference.part`/`rangeStart`を読む（`range`は生の本文の位置なので、強調の探索開始の目安にだけ使う）。送る`reply_quote.text`は選んだ文字全体。空白だけの選択は送らない |
| 強調 | `MarkdownHighlight(text, fromUTF16, token)`をフォークの`markdownHighlight`で渡し、表示中の本文から最初の一致（目安以降を先）を塗る。一致しなければ何もしない。数秒後に`jumpHighlight`を外し、行が作り直されても再び塗らない |
| 吹き出しのアイコン行（a301） | `BubbleActions`。吹き出し（画像だけの行は画像）の下に、右端をそろえて返信・転送・コピーの小さなアイコンを並べる（重ねる配置は一覧の高さ計算を乱し、過去へ引くと位置が飛ぶので使わない）。返信は`onReply`、転送は`onForward`（既存の`ForwardSheet`。アイコンは箱から真上に出る矢印`square.and.arrow.up`で、返信の矢印と向きが対称にならない）、コピーは本文全体を`UIPasteboard`へ（2秒チェックに変わる）。各項目は動作がある行だけ（`onReply`/`onForward`が無い仮行・カードは出ない、本文が無ければコピーは出ない）。識別子`message-reply-/forward-/copy-<id>`。長押しの選択メニューと「引用して返信」はそのまま |
| 左スワイプ（a300） | `MessageRow`の`replySwipe`。`onReply`がある行（`isQuotable`）だけ。受けは行のセル（`ConversationCell`）に付けるUIKitの`UIPanGestureRecognizer`（`LeftSwipe`）で、横が縦の1.5倍超の左ドラッグの時だけ始まる。それ以外のドラッグでは始まらないので、ログの縦スクロール・文字選択・iOS標準の右スワイプでの「戻る」はOSの判定のまま動く。行が指に付いて最大約48pt動き、56pt超で離すと`onReply`（長押しメニューの「返信」と同じ`startReply`）を一度呼んで戻る。SwiftUIの`DragGesture`は使わない（行に付けると、ログの縦スクロールが始まる角度が縦から約50°へ狭まり、右スワイプの「戻る」も止まった。a424）。Mac Catalystには付けない（マウスのドラッグが文字選択になるため） |
| 引用文の色 | 本文の引用（Markdownのblockquote）と返信の引用文・「元のメッセージを表示できません」は`BellTheme.ink`（どの色のメンバーの吹き出しでも4.5:1以上）。`muted`はアクセント色の吹き出しの上で4.5:1に届かないので使わない。アプリはライト表示だけ |
| 対象外 | Botからの返信、Bot間の行への返信、引用の連鎖 |

試験：`BellBotTests/ReplyReferenceTests`（復号・snapshot・送信本文・仮行）、`BellBotUITests/ConversationReplyUITests`（吹き出しのアイコン行の返信・転送・コピー、左スワイプで帯が出る、長押しで選択→メニュー→帯→取消→送信→引用→古い元へ移動、部分引用の送信と強調。fixtureは`test/helpers/conversation-reply-server.mjs`、環境変数`BELLTEAM_REPLY_FIXTURE_URL`）。

## 画像・gallery・cache

| 部品 | 処理と返却先 |
| --- | --- |
| MessageRow / MessageImages | 横幅（chat-width）：吹き出しは行の幅いっぱいに広げる。ルームの相手のアバターは吹き出し左上に44pt（角丸約11pt）で置く。横には名前（16.5pt太字・上）と、本文の1行目（`RoomLead`。アバター下端にそろえる）を置き、残りの行・段落・箇条書きは吹き出しの全幅で下に出す。1行目が箇条書き・コード・見出し・引用・表の時、または引用・画像・ファイル・転送・思考を伴う時は、横には名前だけを置き本文は全幅で出す。1行だけの発言は残りを出さない。送信者は`TimelineMessage.author`（`sender`、無ければ受信行の`bot`）。反対側の余白は compact 14pt／regular 22pt、一覧の左右マージンは compact 9pt／regular 18pt、吹き出しの内側の左右は compact 13pt／regular 16pt。displayedImageURLs（複数形式優先、旧imageUrlも利用）を受ける。1枚は本文の吹き出し内、複数は先頭3枚を重ね全枚数を表示。URL無しでimage=trueなら枚数label。peer行は「送った人 → 受けた人」（`TimelineMessage.peerLabel`。ログの持ち主は行の`bot.name`、直接の会話では開いているBotの名前。`direction: sent`なら持ち主が送った人、`received`なら`peerName`が送った人）の行で、その下に行の`requestSummary`（無い・空なら何も出さない）を出し（左の印は置かない）、押すと連絡sheetへ |
| MessageImageGallery | 会話の根またはpeer sheetからfullScreenCover。paths全件、選択index、原寸表示・192px thumbnail、前後循環ボタン/矢印キー・page swipe・閉じる操作を所有。拡大・保存・共有は下の「画像ビューア」 |
| AuthenticatedImage | originとpathをtask IDにしてcacheから取得。待機/画像/失敗labelを表示。catchでfailedと診断。認証失敗・取消もこのcatchを通り、この部品からrequireLoginは呼ばない |
| ConversationImageCache actor | origin＋pathでDataと進行中Taskを共有し、origin＋path＋maxPixelSizeでUIImageをcache。各NSCacheは64MiB。Data取得成功後cacheへ、失敗は進行中辞書を消してthrow。ImageIOの復号はdetached task。表示側の取消から共有取得taskをcancelする処理はない |
| 表示寸法 | 単独画像/gallery本文はnil（元画像最大辺）、重ね表示は1024、thumbnailは192。復号画像のcostはbytesPerRow×height |

メンバープロフィールの大画像とvariant編集は[設定・プロフィール](settings-and-profile.md#メンバー画像の共通部品)を参照。会話の画像cacheとは別の状態である。

## 画像ビューア

契約は[image-original](../conversation/image-original.md)。履歴の`image_urls[i]`が原寸のバイト列で、保存名は`{id}.{ext}`（URLの末尾）、型は拡張子から決める。新しい保存や取得の経路は持たず、表示で取得済みのバイト列（`ConversationImageCache`）を使う。

流れの図：[module.c4](module.c4) の`apple_images`。

| 項目 | 規則 |
| --- | --- |
| 保存名・型 | `ImageFileInfo.name(forPath:)`はURL末尾（クエリを除く）。`contentType(forName:)`は拡張子から。契約外の拡張子・拡張子なしはjpeg扱い |
| 原寸のバイト列 | `ConversationImageCache.data(path:origin:api:)`。表示と同じ取得を共有し、取得済みなら取り直さない。失敗は`できませんでした`と診断 |
| 操作中 | 帯のボタンは操作が終わるまで無効（二重実行しない） |
| 一覧の識別子 | `image-gallery-image-N`は画像本体（`UIImageView`）に付く。読み込み失敗の表示にも同じ識別子 |
| 対象外 | 画像の寸法は履歴に無く、復号した画像から読む。画像でないファイルの転送は[a279/a281](../conversation/image-original.md) |

試験：`BellBotTests/ImageViewerPartsTests`、`BellBotUITests/ConversationImageViewerUITests`（拡大→写真へ保存→ダウンロード→共有。fixtureは`test/helpers/conversation-images-server.mjs`、環境変数`BELLTEAM_IMAGE_SMOKE_URL`）。

## 転送（forward）

契約は[forward](../conversation/forward.md)。クライアントは「どの発言か」の識別子だけを送り、本文はサーバーが元の発言から組む。他のアプリからの共有拡張（`share`）は次の節。

流れの図：[module.c4](module.c4) の`apple_forward`。

| 項目 | 規則 |
| --- | --- |
| 対象 | `isForwardable`: kindが無い/message/interim/peer/schedule。カード・受付前の仮行（`local-pending-`）は不可 |
| 送る内容 | `forward.source.kind`はbot/room（今開いている会話）、`message_id`は行の`id`。コメントは`message`（空でもよい）。画像・元の本文は送らない |
| 失敗の言葉 | 404「転送する発言が見つかりません。会話を読み直してから、もう一度お試しください。」415「画像やファイルを含む発言は、まだ転送できません。」（a291まで）400「転送できませんでした。内容を確かめてください。」 |
| 行の表示 | `origin.contentStart`（Unicodeスカラー数）で`message`をコメントと内容に分ける。`origin`が無い行は従来どおり。`MessageOrigin.init(from:)`は型違い・欠落でも行を落とさない |
| サーバー対応 | 検知しない（Web・Linuxと同じ）。古いサーバーではコメントだけの通常メッセージになるので、配布は転送のサーバーが本番に出た後 |
| 対象外 | 共有拡張（別PR、承認待ち）、返信との併用、ファイルを含む発言の転送（サーバーが415） |

試験：`BellBotTests/ForwardTests`（origin復号・分割・送信本文のキー・失敗文言）、`BellBotUITests/ConversationReplyUITests`の転送2本（シート→識別子だけ送る、転送された行の印）。fixtureは`test/helpers/conversation-reply-server.mjs`。

## 共有拡張（BellTeamへ共有）

他のアプリの共有シートに「BellTeam」を出す（テキスト・URL・画像）。契約は[forward](../conversation/forward.md)の`share`。拡張は別プロセスなので、アプリの接続先とログインを、共有Keychainの1項目で受け取る（オーナー承認済み。標準のApp Group/共有Keychain方式で、中身はCloudflare Accessのクッキーと接続先URL）。拡張からはログインしない。

流れの図：[module.c4](module.c4) の`apple_share`。

| 項目 | 規則 |
| --- | --- |
| 書く側 | アプリだけ。`publishShareCredentials`が`CF_Authorization`クッキー（期限切れを除く）・接続先・購読期限を書く。書けなければ診断へ報告（拡張は案内して止まる）。`BellTeamKeychainGroup`は`$(AppIdentifierPrefix)<アプリID>.share`（Info.plistとentitlementsの`keychain-access-groups`）。Mac(Catalyst)はdata protection keychain |
| 読む側 | 拡張だけ。未ログイン・Keychainを読めない・クッキー期限切れは、アプリを開いてログインし直す案内。拡張はクッキーの更新も購読の確認もしない |
| 購読 | アプリの`authorizeAIUse`と同じ規則（サーバーが開発者モード、またはAppleの購読が有効な期限）。期限はアプリが書いた値 |
| 送らないもの | `share.app`（iOSは送信元アプリ名を渡さない）、ファイル（a289が本番に出るまで。20MiB/5個の上限は本体） |
| 部屋 | 宛先は選ばせない（mode省略のデフォルト宛先で送る） |
| 追加の権限 | 新Bundle ID `<アプリID>.ShareExtension`、Keychain共有（署名時に作られる） |

`ShareClient`のGET以外（メッセージのPOST）も、要求ごとに同じ設定・delegateの専用セッションで1回だけ送る（`BellAPI.load`と同じ。[状態と同期](state-and-sync.md)）。

試験：`BellBotTests/ShareClientTests`（本文・期限・購読・別ホスト・送り先・言葉。URLProtocolで）。未確認：拡張の通し動作（共有シートに出る・送る）と署名後のKeychain共有、Mac(Catalyst)の共有メニュー、実機。

## 個別停止・再起動・端末画面・書出し

流れの図：[module.c4](module.c4) の`apple_stop`・`apple_screen`・`apple_export`。

| 操作 | 受付・完了・失敗・後始末 |
| --- | --- |
| 個別停止 | Bot会話は対象queueにrunning/queuedがある時。ルームは参加者だけ、表示queueの同じBotの最初の該当行だけにボタン。stoppingBotIDがある間は次の停止を抑止。`POST /api/bots/:id/stop`の202/stop_sentは送付済み、200/interruptedかつsessionPreserved=trueは確認済み。Bot IDも照合する |
| 停止後 | 成功は通知文言を分け、load→共通一覧refresh。認証失敗はrequireLogin。他失敗は取消/結果不明なら未確認、その他は失敗文言、診断後load。deferで停止中を解除。再POSTなし |
| 再起動 | [ConversationDetailView.swiftの詳細](../../../../ios/BellBot/BellBot/Views/ConversationDetailView.swift#L43)とDesktopInspector.profileのonRestartが[AppStore.restartConversation(target:)](../../../../ios/BellBot/BellBot/Core/AppStore.swift#L401)を呼ぶ。共通操作はauthorizeAIUse→`POST T/restart`→APIAcknowledgement受領だけ。空要求の[EmptyBody](../../../../ios/BellBot/BellBot/Core/Models.swift#L533)はCore/Models.swiftに置く。サーバーは新しい席が立ってから200 `{restarted, session}`を返す（遠隔席は数十秒）ので、この1要求だけ要求の`timeoutInterval`を180秒にして待つ（`BellAPI.post(timeout:)`。旧本体の202 `{restarting}`も成功）。待つ間は`BotProfileAISection`のボタンが「再起動しています…」で無効（失敗とは見せない）、成功は「会話を再起動しました。」の一行（詳細もdismissしない）、失敗はサーバーのmessageを従来どおり出す。refresh・再送・稼働完了を待つ照会はない。詳細catchはlocalizedDescription、inspectorはoperationFailureMessageと`T/restart`・POST・`.write`の診断。Errorは共通操作で変換しない |
| 端末画面 | 詳細sheetまたはinspector内の[BotScreenView（Views/BotScreenView.swift）](../../../../ios/BellBot/BellBot/Views/BotScreenView.swift#L47)。bot ID/activeをtask IDにし、Bot切替時にscreen/online/errorを消す。activeで、開いた最初の1回だけ`GET /api/bots/:id/screen?history=1`（全履歴）、以後は`GET /api/bots/:id/screen`（画面末尾）を、前の取得の開始から1秒ごとに1本ずつ（重ねない。応答が1秒を超えたら待たずに次へ）取る。`ScreenScrollback`が全履歴から最初の末尾と同じ行数を外した前半に、毎回の末尾をつなぎ、変更した値だけ反映。開き直すと全履歴から取り直す。取消・URLError.cancelledは終了、認証失敗はrequireLoginで終了。それ以外は画面を残してerrorを表示し、loopは続ける（次の200でerrorを消して画面を戻す）。診断は失敗が続く間に1回だけ送り、200で次の失敗の報告を許す |
| 端末本文 | [BotTerminalTextView（Views/BotScreenView.swift）](../../../../ios/BellBot/BellBot/Views/BotScreenView.swift#L32)は選択可・編集不可。末尾28pt以内なら置換後末尾追従、過去閲覧中なら旧offsetを上限内で保持。同じ文字列は置換しない |
| 端末キー入力 | [ScreenKeyBar／ScreenInputModel（Views/BotScreenKeyBar.swift）](../../../../ios/BellBot/BellBot/Views/BotScreenKeyBar.swift)を端末の下に常時出す（契約は[screen-input](../execution/screen-input.md)）。黒い端末上のダーク配色で、決定(Enter)・取消(Escape)・Tab・中断(Ctrl-C、赤)・矢印4方向と、数字0-9を開閉する行をSF Symbol付きで並べる。1タップ＝`POST /api/bots/:id/screen/key {key}`を1回（自動再試行なし）。送信中は押したキーがスピナー、成功は1.2秒のチェックと触覚、失敗は1行の日本語（409 SCREEN_SEAT_ABSENT=席が起動していません、403=オーナーとしてログインしていません、502/その他=送れませんでした。想定外は診断へ報告）。画面の1秒更新ごとに、前回の答えに関係なく`GET …/screen/approval`を1回取り、`approval_required`の間だけ画面の上に承認バナーを出す。止まる状態は持たない（出口は次の200）：想定外の失敗は連続中1回だけ診断へ報告し次の更新でも取り、次の200で報告の印を戻す。ボタンはサーバーが返す`choices`のlabel（approve_once／deny）で、押すと`POST …/screen/approval {decision,promptDigest}`。409 SCREEN_APPROVAL_CHANGEDは通知して再GET、422 SCREEN_APPROVAL_UNSUPPORTEDはバナーを出さずキーで答えるよう案内、永続許可と自由入力は出さない。503 SCREEN_INPUT_UNAVAILABLE（旧サーバー）はバー全体を黙って隠し、承認GETは続け、次の200でバーを戻す。422は承認ボタンだけ隠し、次の200で戻す。Bot切替でModelを初期化する |
| 書出し | exportingでボタンを無効化、`GET T/export`のDataをConversationDocumentへ渡しJSON fileExporterを表示。取得失敗はerror/診断、deferでexporting解除。保存失敗もerrorへ。FileDocumentはregularFileContentsだけ読取り、DataをFileWrapperに包む。書出し後に文書状態を消す処理はない |

## ワークスペース枠（workspace-panel の利用側）

契約は [workspace](../workspace/README.md) の `workspace-panel`。アプリは薄い枠だけを持ち、閲覧・編集・Diff はサーバー配信のパネルが行う。

流れの図：[module.c4](module.c4) の`apple_workspace`。

- 表示先は `horizontalSizeClass`で決まる：compact（iPhone、iPad の狭い分割）は `ConversationView` の `.sheet`。regular（Mac Catalyst・iPad）は `DesktopWorkspaceView` が `onOpenWorkspace` を `ConversationView` へ渡し、ワークスペースボタン（`macwindow`、ツールバーの `sidebar.right` の隣）と本文のパスリンクが `workspaceRequest` を立てて `DesktopInspector`（本物の右ペイン、1:1もルームも）に出す。右ペイン上端のツールバーは `macwindow`（ワークスペースの開閉）と `sidebar.right`（右ペインの開閉）の2アイコンだけで、分節ピッカーは持たない。ワークスペースを右ペインで開いている間は詳細列のナビゲーションバーを隠して（ワークスペースの上に空の帯を作らない）、会話列の上端の見出し行（`PaneBar`：S2 だけ `sidebar.left`、名前、`macwindow`（閉じる）、書き出し、詳細（iPad のみ））が代わりを持つ。`sidebar.right` はその間出ない。ワークスペースの「閉じる」はプロフィールへ戻り、画面はプロフィールの「Botの画面を見る」から開いて「プロフィールに戻る」で戻る。`workspaceRequest` は会話（`ChatTarget`）ごとに `workspaceByTarget` へ控え、会話を替えて戻るとその会話のワークスペース（パスと `tab`）を開き直す。メンバー一覧を開くための `sidebar.left` で閉じた場合は控えを残し、手動で閉じる（`macwindow` の再押下・パネルの「閉じる」）とその会話の控えは消え、勝手には開かない（開き直しはパネルの ticket を取り直すため、パネル内で利用者が切り替えたタブは戻らず、開いた時の `tab` になる）。幅：Mac は右ペインが開いていれば会話と半分ずつ（ルームもワークスペース表示中は半分）、iPad は下の S2（幅広ワークスペース）で `.inspectorColumnWidth` を 380/640/800 にして会話とほぼ半分ずつにする（固定幅。GeometryReader で測らない）。別のパスを押すと `WorkspaceRequest` が替わり、`.id(request.id)` で開き直る。

### iPad 幅広ワークスペースの状態遷移（S2）

`DesktopWorkspaceView` だけが持つ。`wideWorkspace` ＝ iPad（Mac Catalyst を除く）かつ regular かつ `selectedTab == 0` かつ `inspectorVisible` かつ `workspaceRequest != nil`。`sidebarBeforeWorkspace` は S2 に入る前の `columnVisibility`（戻す先）。

状態の図：`apple-wide-workspace`（[wide-workspace.machine.json](../../../../ios/BellBot/BellBot/Views/wide-workspace.machine.json)）。`wide`がS2、`normal`がそれ以外。

| 操作 | 前 → 後 |
| --- | --- |
| `macwindow`・パスリンク | S0（左一覧あり・右ペイン閉）・S1（右ペイン=プロフィール）・S3（利用者が左一覧を畳んだ） → S2（左一覧を自動で畳む。会話とワークスペースが半分ずつ、レールは右端 rail=right） |
| `sidebar.left` | S2 → S0（控えを捨て、一覧を開き、ワークスペースを閉じる） |
| `macwindow`で閉じる・別の会話へ替える・regular→compact・`selectedTab`≠0 | S2 → S1など（左一覧は元の表示に戻る。元の会話へ戻ると控えから S2 に戻る） |

- 行き止まりが無い根拠：S2 を成立させる条件（regular・tab 0・右ペイン表示・workspaceRequest）のどれが崩れても `onChange(of: wideWorkspace)` が `columnVisibility` を saved に戻す。S2 の間は `detailOnly` のナビゲーション左上にシステムの切替が出ない（シミュレーターで実測）ため、会話列の見出し行に自前の `sidebar.left`（`conversation-sidebar`）を置く。押すと saved を捨て、`workspaceRequest` を nil にして `columnVisibility = .all` に戻す（S2 → S0）。端のスワイプなどでシステムが開いた場合も `columnVisibility != .detailOnly` を検知して S2 を抜ける（3 列に潰れない）。出口はすべてこの端末内の操作か size class の変化で、外部の応答を待たない。
- iPad の右ペインを `GeometryReader` で測って幅を決めてはならない：幅が動くたびに `ConversationView` が作り直され、長い会話（1000 行超）の `machineFolded` が毎回走って scene-update watchdog（0x8BADF00D）になった（build 240、iPad13,16 の実クラッシュで確認）。
- Mac Catalyst は `wideWorkspace` が常に偽で、左一覧を畳まない。
- 本文のリンクは3種がワークスペースを開く：絶対パス（2階層以上）、相対パス（`/` を1つ以上含み、既知の拡張子で終わるものだけ。`iOS/Mac`・`A/B` は対象外。サーバーが Bot の `projectRoot` で解決する）、`file:///…` の Markdown リンク（`#L10-L20` を除いた復号済みパスを開く）。
- 右ペインのワークスペースは `WorkspaceRequest.tab`（例 `browser`）をパネル URL のクエリ `tab` へ足す。ブラウザの初回セッション通知（[state-and-sync](state-and-sync.md)）が `tab=browser` で自動的に開く。
- 会話の行は `UIHostingConfiguration` のセルで、環境値を引き継がない。`openWorkspacePath` は `ConversationView` が行の中身へ明示的に渡す（渡さないと本文のパスがリンクにならない。build 241 の不具合）。
- `rail=right` は `WorkspacePanelView(rail:)` がパネル URL のクエリへ足す（iPad のみ。サーバー側が無視しても害は無い）。
- 状態は `apple-workspace-panel`（[workspace-panel.machine.json](../../../../ios/BellBot/BellBot/Views/workspace-panel.machine.json)：読込中・表示・失敗＋理由＋再試行と、ページのprocessが落ちた後の1回だけの自動の開き直し）だけ。失敗は ticket 取得の通信・応答不正・WebView の読込失敗で、再試行は ticket を取り直す。ディスクに保存する状態は増やさない。
- 右ペイン（regular幅：Mac・iPad）だけ、表示済みのパネルの画面（WKWebView）を会話ごとに最大2つメモリに残し、同じ会話へ戻った時はticketを取り直さずそのまま出す。残す時のキーは Bot・ルーム・rail と有効な表示言語（`AppLanguage.locale`）で、言語を変えた後は前の言語で読んだ画面を出さず読み直す（[workspace](../workspace/README.md)「パネルの表示言語」）。iPhoneのsheetは従来どおり。

| 残した画面の状態 | 出来事 | 次 |
| --- | --- | --- |
| なし | パネルを開き、本体がHTTP 400未満で読込を終えた（didFinish） | 残す（3つ目は最後に使ってから一番長い物を捨てる） |
| あり（画面外） | 同じ会話・rail を同じ表示言語で開く（path・tab指定なし、または同じ依頼ID `WorkspaceRequest.id`） | そのまま出す。path・tabは依頼IDが使う一度きりの移動で、復元した依頼では読み直さない |
| あり | 新しい依頼IDのpath・tab指定で開く | 捨てて読み込み直す |
| あり | 読込失敗 | 捨てる（失敗表示と再試行は従来どおり） |
| あり | WebContent終了 | 捨てて一度だけ読み直す。繰り返すなら失敗表示と再試行 |
| あり | 作成から12時間（パネルのセッション期限） | 次に開く時に捨てて読み込む |
| あり（画面外） | SSEの再接続（本体の再起動を含む）・メモリ警告 | 捨てる。画面に出している物は触らない |
| あり | requireLogin・サインアウト・接続先の変更 | 全部捨てる |
| あり | そのBot・ルームが一覧から消えた | 捨てる |

捨てる時は `stopLoading`、delegate解除、画面から外し、`about:blank` を読んで接続とメディアを止める（画面に出ている物は閉じずに保持だけをやめる）。画面外の画面はwindowから外す（`document.hidden` がtrueになりストリームが止まる。透明化では止まらない）。delegateは残した項目が強く持つ。ページのクロージャはページを弱く持ち、画面が外れる時（`dismantleUIView`→`PanelWebCache.release`）に画面を掴まないものへ替える。残していないページ（sheet、読込中に閉じた物）はその場で閉じる。

アプリの再起動で持ち越さない。パネルのセッションCookieは会話に紐づかないので、複数の画面で共有できる。
- App header (contract: [workspace](../workspace/README.md) "App frames"). `BellAPI.workspacePanelURL` appends `close=1` when the ticket says `hostClose`; `WorkspacePanelFrame` (Core/WorkspacePanel.swift) judges addresses against the opened page's origin, and `WorkspacePanelView` hides its navigation bar (title and 閉じる) only while the state is `page.ready` and the page on show is the panel with `close=1` and status < 400. Loading, failure, a dead web process, any other page and servers without `hostClose` keep the header. A kept side-pane page is judged again when shown. In the sheet the hidden header leaves a 16 pt inset in the panel's background colour, so the rounded corners do not clip the panel's buttons. The web view runs to the bottom edge (only the container safe area is ignored, so the keyboard still pushes it up) with the scroll view's automatic inset off, because the served page has no `viewport-fit=cover`. The sheet has interactive dismissal disabled: a downward drag belongs to the page (the live browser scrolls with it) and the sheet closes with the panel's button or 閉じる. A main-frame navigation to `/api/workspace/panel/close` is cancelled and runs what 閉じる ran (`onClose` / `dismiss`); the same address from an iframe or a new window is cancelled and does nothing.
- `WorkspacePathLinks.linkify`（`Core/WorkspacePanel.swift`）は `\.openWorkspacePath` が設定された `MessageText` だけで効く（会話の画面。それ以外の `MessageText` は従来どおり）。
- 試験：`WorkspacePathLinksTests`。右ペインの見え方（Mac・iPad）と実サーバーでの表示は未確認。

## Owner ↔ clone chat (center pane)

Contract: [clone-chat](../conversation/clone-chat.md). Only `ConversationView` changes; the right pane is untouched.

Flow: `apple_clones` in [module.c4](module.c4).

| State | Event | Next |
| --- | --- | --- |
| すべて (start, and every time the view is made) | tap a tab | that tab; timeline emptied and read again; the old tab's reads are cancelled; the reply target is cleared |
| any tab | send in flight | tabs disabled until the answer |
| 分身N | that clone leaves `clones` | すべて |
| 本体 | `clones` becomes empty | stays 本体, tabs hidden (same log and target as main) |
| room target includes a clone | the clone leaves `clones` | dropped; none left = default |

Speaker name ([clone-chat](../conversation/clone-chat.md) "Speaker name"): the server's `sender.name` and `peerName` carry the Japanese `（分身N）` form, so the app does not draw it. `TimelineMessage.namingClones` runs before a row is drawn, quoted or forwarded and builds "member name from the app's list + its own clone label" in these places: a clone's message and interim rows (`from_seat.number`), a received peer row from another Bot's clone (member id `peer`), and, when `clone` is present, `reply_to.sender` and `origin.from`. A member missing from the list keeps the server's name. The same pass replaces the server's two fixed Japanese names wherever a row carries their id (sender, peer, reply quote, forward origin): `scheduler` is named in the app's language (自動実行 / "Automation"), and `user` by the Owner's profile name (あなた / "You" when there is none). The app builds no notification from the list's `recent` row, and list subtitles draw no sender name.

Speaker headers show in a 1:1 while `clones` is non-empty, a clone tab is selected, or a loaded row has a clone seat on this Bot's own side (`hasOwnClone`; another Bot's clone in a peer row does not count). Only the all tab is kept in `store.conversationPages`. A failed history read keeps the usual retry; an old server sends no `clones`, so nothing changes.

## 整理候補

- **A-C1**：`ios/BellBot/BellBot/Views/ConversationView.swift:71,75,236,237,240`。添付はdraftとvisibleAttachments、宛先はdraftとselectedTargetsで保持し、表示開始と変更時に相互受渡ししている。
- **A-C2**：`ios/BellBot/BellBot/Views/ConversationView.swift:301,305`。書出しは`T/export`をGETするが、失敗診断には`T/messages`を渡している。
- **A-C3**：`ios/BellBot/BellBot/Views/ConversationView.swift:649,680,699`。AppStoreの会話page保存は初回取得の経路にあり、通常更新・過去取得は画面のtimelineを更新する。

## 未調査

- 本体の履歴保存・routing・配送・停止/再起動・export生成の内部。HTTPの応答後に実際に完了した時点。
- 実端末の背景期限、競合、画像メモリ、貼付け・drop・選択・スクロール・書出しの実動作。ビルドと試験は未実行。
- Mermaid描画結果。ラベルと参照先を静的確認した。
