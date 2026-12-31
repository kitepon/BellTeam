# Windowsアプリの機能図と作業手順

担当はアニス（`bot-0d7da1c1`）。この文書をWindows製品内部の機能図の正本とする。本体側の接続登録は[Windowsアプリ](architecture/modules/windows/README.md)、担当と変更手順は[機能担当と変更の手順](architecture/module-ownership.md)を参照する。

## 現在の接続と所有

```mermaid
flowchart LR
  user[利用者] --> app[Windows画面・操作<br/>BellTeam.App]
  app --> core[通信・モデル・SSE・下書き・端末設定<br/>BellTeam.Core]
  core -->|HTTP API・SSE| integration[BellTeam共通入口<br/>モリー]
  core --> local[このPCの設定・認証情報]
  app --> toast[Windows通知]
  integration --> server[BellTeam本体の各機能]
```

画面、端末での操作と通知、接続先・窓・通知設定、端末の認証情報はWindowsアプリが扱う。会話、メンバー、予定、利用設定など本体の状態は共通入口を通じて利用する。画面の具体的な機能と端末設定は[Windowsアプリ](windows-app.md)を参照する。接続登録上の本体公開窓口は統合の `HTTP/MCP` で、現行Windows実装が利用するのはHTTP APIとSSEである。本体の内部状態を直接読み書きしない。

会話履歴の `deliveryTracking` は本体が受付の根拠を保存・投影し、Windowsは既知の値だけを表示する。履歴のない値や未知の値は従来の表示を維持する。配送の状態名はMacの7状態に合わせ、メッセージ自身の値の上へ完了未確認を重ねる（ルームの行も各メンバーの直接会話の行そのものなので、直接会話と同じ規則）。

ルームv2（契約は[rooms.md](architecture/modules/conversation/rooms.md)）：ルームの履歴は各メンバーの通常の会話の行を一本に集めた統合ログで、行は`bot:{id,name}`を持つ。Windowsは`TimelineMessage.RoomMember`（`bot`、無ければ`sender`）で行の持ち主を決め、受信の行には名前とアバター、送信の行には「名前宛て」を出す。入力欄の送信先は`RoomSendMode`の4つで、デフォルト（`room.defaultBotId`＝統括。外れていれば最初のメンバー）・自動判定（Jev）・全員・メンバーを選んだ個別。`Workspace.SetSendMode`が既定・自動・全員を選び、メンバーを1人でも選ぶと個別（`mode:"member"`＋`targets`）になる。`POST /api/rooms/:id/messages`には`mode`を付け、自動判定が使えない時のdefaultへの戻しはサーバーが決める（クライアントは設定を読まない）。ルームの編集は「デフォルトの送信先」（`defaultBotId`。空は最初のメンバー）を持つ。ルーム宛ての予定と、返信者の判定中・失敗の表示は無くなった。予定の担当はメンバーだけで、一覧の`room`の源は読み捨てる。

## Room bubble sender line

```mermaid
flowchart LR
  row[Room timeline row: sender bot id] --> card[MessageCard]
  roster["Workspace.Bots (GET /api/bots: name, assignment)"] --> card
  card --> line["name（assignment） — name only when assignment is empty; one line, ellipsis"]
```

Rows from a non-member and outgoing rows keep the name the row carries. A server without `assignment` sends the same value as `position`.

## OpenCode choice and credit switch

Contract: bot-7b140b27:docs/opencode-harness-contract.md (audited). Windows decides nothing: the server says whether the seat may use OpenCode, which models exist and why one fails.

### OpenCode function

```mermaid
flowchart LR
  Picker[Model pickers: member editor and seat bar] -->|catalog has opencode| Name[Core BotProfileText.HarnessName = OpenCode]
  Picker -->|display_name already names trial or credit| Model[Model list]
  Page[Settings AI page] -->|/api/harness-auth row id opencode| Auth[existing sign-in row]
  Page -->|/api/settings lists openCodeCredit| Switch[existing fieldless feature switch]
  Approval[Seat approval entry] -->|harness opencode| Name
```

### OpenCode data flow

```mermaid
flowchart LR
  Server[BellTeam server] -->|GET /api/models: key opencode only when allowed| Picker[ModelSelection]
  Server -->|GET /api/settings item openCodeCredit| Switch[Settings AI page]
  Switch -->|PATCH /api/settings/openCodeCredit enabled| Server
  Server -->|failure codes OPENCODE_* with a plain message| Screen[message shown as received]
```

### OpenCode state

| State | Event | Next state |
|---|---|---|
| not offered | catalog lists opencode | offered in the CLI picker |
| not offered | catalog lacks opencode, stored choice is opencode | stored choice stays selected, shown as before |
| offered | catalog reread without opencode | not offered |
| switch hidden | settings list has no openCodeCredit | switch hidden |
| switch off (default) | user turns it on, PATCH succeeds | switch on; credit models listed on the next catalog read |
| switch on | user turns it off, PATCH succeeds | switch off |
| switch off or on | PATCH fails | unchanged, error shown |

A failure row's optional `code` is read by Core (`TimelineMessage.Message`): the eight contract codes show the app's own text in its language (every app reads the row there, so copy, quote and reply use it); any other row keeps the server's text.

OpenCode is never a rate-limit fallback target or a background-agent choice; remote terminals do not offer it.

## System sender names (the automatic runner and the Owner)

The server names its two fixed senders in Japanese (`src/member-identity.mjs`: id `scheduler` = 自動実行, id `user` = ユーザー). Core names them from the id, for Windows, Linux and Android. The server and the API are unchanged.

### System sender function

```mermaid
flowchart LR
  row["history row: peer, sender.id, reply_to.sender, origin.from (id + name)"] --> ws["Core Workspace: PeerName, QuoteSender, ForwardedFrom, StartQuote"]
  text["Core catalog: Member_Scheduler (43 locales)"] --> ws
  owner["Workspace.OwnerName (profile name, else the catalog's You)"] --> ws
  ws --> ui["row label, message view, reply quote, forward origin"]
```

### System sender data flow

```mermaid
flowchart LR
  id{"id of the named sender"}
  id -->|a clone| clone["member name + clone label (clone-chat.md)"]
  id -->|scheduler| auto["Member_Scheduler"]
  id -->|user| me["OwnerName"]
  id -->|other| server["the server's name"]
```

### System sender state

No state is kept or added: the name is built each time it is drawn.

| State | Event | Next state |
| --- | --- | --- |
| drawn | language or Owner profile changes, then redraw | drawn with the new name |
| drawn | row without an id (older server) | drawn with the server's name |
| any | app restart | same rule, nothing persisted |

## Room list preview (Windows, Linux, Android: Core)

### Room list preview function

```mermaid
flowchart LR
Rooms[GET /api/rooms recent.message] --> Preview[Core RecentMessage.Preview: drop Markdown marks, one line] --> Row[Room row subtitle]
```

### Room list preview data flow

```mermaid
flowchart LR
Message[recent.message, Markdown as written] --> Kind{peer or empty?}
Kind -->|yes| Fixed[localized fixed text]
Kind -->|no| Plain[Markdig plain text, lines joined by one space]
Plain -->|nothing left| Raw[message as written, lines joined]
Fixed --> Sub[ConversationEntry.Subtitle]
Plain --> Sub
Raw --> Sub
```

A room summary, a room purpose and a member's work label are not messages and are shown as given. The server contract and the conversation view do not change.

### Room list preview state

No state of its own: the value is computed from the latest room read on every redraw.

| State | Event | Next state |
| --- | --- | --- |
| rows shown | rooms read succeeds | rows shown, preview recomputed |
| rows shown | rooms read fails or app stops | rows shown as before; a restart reads again |

## Machine seat controls in member conversations

```mermaid
flowchart LR
  Member[Selected member conversation] --> Bar[Windows SeatControlBar]
  Bar -->|GET seat-capabilities| Api[Shared SeatControlApi over HTTP]
  Bar -->|GET seat-inspection / POST seat-control| Api
  Bar -->|GET models / PATCH bot| Api
  Api -->|Capability status and seat liveness| Available[Native controls and seat detail panel]
  Read[Conversation timeline HTTP and SSE] -->|Optional machine_event.tool.detail| Timeline[MachineEntry tool details]
  Api -->|Saved preference and live submission result| Saved[Saved values and submission feedback]
  Api -->|Observed effective fields| Effective[Verified values or unavailable]
  Api -->|Model catalog| Picker[ModelSelection and EffortText]
```

Room conversations have no seat controls. An older server without the capability
endpoint keeps regular chat and profile editing available. The seat panel shows a compatibility notice when the capability route is absent. Mode writes and the detailed inspection read use the evidence for their corresponding operations. Grok also lacks
Plan, and the Fast toggle uses the same catalog rule as the member editor.
Changing the model preserves the effort only while the new model offers it.
The bar distinguishes saved preferences from observed effective values. A live
submission receipt is displayed separately from a later inspection. Asynchronous
results belong to the selected conversation and are discarded when it changes.

The shared capability DTO includes seat liveness. Linux and Android use the typed read on that same API to distinguish legacy routes, missing members, and unavailable observations. The Windows bar uses the same typed read. In the seat panel, liveness and support for each operation appear separately from saved preferences and observed effective values.

Machine stream rows keep their existing fold behavior. When the public [tool details contract](architecture/modules/conversation/machine-stream.md#tool-details-edit-diffs-and-command-exit-codes-t3-tool-details) supplies details, the row can show a command exit code or expand file changes alongside the original timeline text. The collapsible diff interaction is adapted from the [T3 Code diff interaction](https://github.com/pingdotgg/t3code/blob/c4afcda4a5b8a605e5a3160e9b2051e3f33f6bc2/docs/user/diffs.md); the WPF implementation is native BellTeam code.

The shared fallback client retains the existing revision-based HTTP contract.
Windows has no fallback editor under Settings → AI.

## Sidebar list refresh: conditional read and incremental rows (Stage-4 F71, F49)

```mermaid
flowchart LR
  SSE[event stream] --> R[Workspace.RefreshAsync]
  R -->|"GET /api/bots?avatar=omit + Accept-Encoding: gzip + If-None-Match"| API[server members/profiles-http: ETag, gzip, 304]
  R --> A["all: ConversationEntry per target (held instance reused when content is equal)"]
  A -->|"Filter: Remove / Insert / Move / Replace only"| E[Workspace.Entries]
  E --> W[Windows ListBox] & L[Linux and Android rebuild on CollectionChanged]
```

The held list body is owned by one `BellApi` instance (memory only, one entry per `/api/bots` path). The server contract is the existing one; no request or response shape changes.

| State | Event | Next state / effect |
|---|---|---|
| none | GET, 200 with ETag | held (etag, body); parse and return |
| none | GET, 200 without ETag (older server) | none; parse and return |
| held | GET with If-None-Match, 304 | held; parse the body held when the request was sent |
| held | GET, 200 with ETag | held (new etag, new body) |
| held | GET, 200 without ETag | none |
| held | non-success status, timeout, cancel | held unchanged; the error and the one timeout retry are as before |
| any | `ClearCache` (sign-out, `BellApi` disposed, session token changed), app restart | gone |

A held body is per path: exactly `/api/bots` or `/api/bots?…`, never `/api/bots/{id}/…`. The 304 is handled before the sign-in check (a 3xx otherwise means "sign in again"). `BellApi` asks for gzip on these reads only and decompresses when `Content-Encoding` says so.

A 304 means the server built the body for this request and its hash equals the held one, so a held body can never show another account's list. Concurrent reads: the last 200 wins.

Rows: content equality is record equality of the `ConversationEntry` (Bot and room included), with the two arrays it holds (room member ids, seat approval choices) compared by content.

| Row on screen | Refresh or search result | Effect |
|---|---|---|
| held | equal content, same place | same instance, no notification |
| held | equal content, other place | Move |
| held | changed content | Replace (moved first if needed) |
| selected | replaced, or inserted again (search) | `Selected` is raised after, so the list restores its selection |
| none | new target | Insert |
| held | target gone or filtered out | Remove |

The Windows sidebar's fold state (`SidebarFold`) is read from its file once and then held in memory.

## Member list without profile texts (Stage-4 r2 F71 client side)

The server contract is owned by the members module: `GET /api/bots?profile=omit` leaves out the keys `profileText`, `personality`, `speechStyle`, `role`; `GET /api/bots/:id` returns them; the client adds `avatar=omit` there (this read only), so the image bodies are not sent. The default `GET /api/bots/:id` is unchanged, and an older server ignores the query. Absent means "not loaded", never blank. A server that ignores `profile=omit` returns them in the list.

```mermaid
flowchart LR
  L["Workspace.RefreshAsync"] -->|"GET /api/bots?avatar=omit&profile=omit"| S[members server]
  Sel["Workspace.SelectAsync (member)"] -->|"GET /api/bots/:id?avatar=omit"| S
  Sel --> C["profiles: botId -> four texts (memory, Core)"]
  C --> M["entry.Bot = list item + held texts"]
  L --> M
  M --> V["Windows / Linux / Android profile views (only when Bot.ProfileLoaded)"]
```

Port: `Bot.ProfileLoaded` is false while the four texts are absent (they then read as ""); profile views draw the text cards only when it is true. The member editor already reads the full `GET /api/bots/:id` and saves from that, so an absent key is never written back.

| State (per member) | Event | Next state / effect |
|---|---|---|
| none | list item carries the texts (older server) | none; drawn from the list; no detail read |
| none | member opened, texts absent | loading; one `GET /api/bots/:id?avatar=omit` |
| loading | 200 | held; the four texts are merged into the row, `Selected` raised |
| loading | error or timeout | none; the error is shown as an action error; opening again retries |
| held | list refresh | held texts merged into the new row (an unchanged row keeps its instance) |
| held | member opened again, or a management save read the list again for the selected member | held; read again, replaced on 200 |
| held, not selected | a management save read the list again | none; read when opened |
| any | sign-out or another connection, app restart | none |

A detail answer is applied only on the connection that asked for it, to the member it names (never to another selection's row).

## Shared row window (Stage-4 F5)

`BellTeam.Core.MessageWindow` is public because Windows, Linux and Android draw the same conversation rows. A view that never calls `SetFollowing` gets a plain newest-rows window.

```mermaid
flowchart LR
  S["Workspace.Messages (Core, owns the rows)"] -->|CollectionChanged| M["Core.MessageWindow: newest N rows, same instances"]
  M -->|ItemsSource| W[Windows] & L[Linux] & A[Android]
  W & L & A -->|"Grow / Include / SetFollowing / Detach"| M
```

Port: constructed per view on `Workspace.Messages`; `Step`, `HasHidden`, `Grow()`, `Include(item)`, `SetFollowing(following)`, `Detach()`. State (window size, following) is owned by the instance. A view calls `SetFollowing(false)` while the reader is away from the newest row and `true` when back (Windows: on every scroll change).

| State | Event | Next state |
|---|---|---|
| size N | `Grow` | max(N, rows drawn) + Step |
| size N | `Include(row)` older than the window | size reaching that row |
| any | source empty (reset or last row removed) | Step, following |
| following, size N | other source change | N, the newest N rows of the source |
| not following | other source change | N, rows from the current top row to the newest: the top row is never dropped |
| not following | `SetFollowing(true)` | following, trimmed to the newest N rows |

### Window around a quoted row (Stage-4 r2 F96)

A quote jump 500 rows back drew every row from the target to the newest (Windows 3.8-4.1 s, Linux 3.1-3.2 s). A far jump draws only the rows around the target. The window then has two states: **tail** (the table above; its end is the newest row) and **range** (first and last drawn row held by instance; newer rows are held but not drawn).

Port changes (the rest is unchanged): `Include(item)` may enter range; `HasHidden` = held rows above the first drawn one; new `HasNewer` (range only), `GrowNewer()`, `ShowNewest()`. `Reach` = 40 rows.

| State | Event | Next state / effect |
|---|---|---|
| tail | `Include(row)` drawn | unchanged |
| tail | `Include(row)` within `Reach` of the newest | tail, size reaching that row |
| tail or range | `Include(row)` hidden and farther than `Reach` | range: `Step` rows before it, the row, `2 * Step` rows after it |
| range | `Include(row)` drawn | unchanged |
| range | `Grow` | range, `Step` more rows above |
| range | `GrowNewer` not reaching the newest | range, `Step` more rows below |
| range | `GrowNewer` reaching the newest | tail, size = rows from the first drawn row to the newest (nothing above the view is dropped); following unchanged |
| range | `Include(row)` within `Reach`, not drawn | tail, size = rows from the row to the newest + `Step` |
| range | `ShowNewest` | tail, `Step`, following |
| range | rows appended, inserted or replaced in the source | range between the same first and last instances; if one left the source, the nearest surviving drawn row takes its place |
| range | no drawn row survives, or source empty | tail, `Step`, following |
| any | `SetFollowing` | stored; it only shapes the tail state |

Self-exit: range ends by scrolling down (`GrowNewer`), by "latest" or sending (`ShowNewest`), by switching conversation (source empty), and with the view (`Detach`); it is never persisted.

View obligations (all three apps): while `HasNewer`, the bottom of the drawn rows is not the newest end. The view keeps its row anchor there, calls `GrowNewer` while less than one screen is drawn below (the Fill rule, downward; also right after a jump), and shows the "latest" control. "Latest", sending and opening call `ShowNewest` before following the newest end. Windows: `BottomAnchoredScroller` asks the window for `HasNewer`; while it is true neither a layout pass nor a scroll to the bottom turns into "at the newest", and the scroll keeps its row anchor.
| any | `Detach` (view closed) | stops following; the view drops it |

## メンバーの色（オーナー 2026-12-30）

メンバーの色は、アバター画像の代表色。アバターが無い、または色が取れない（白黒）時だけプロフィールのテーマ色。持ち主は`MemberAccent`だけで、描く側は`MemberAccent.Of(botId, テーマ色)`を使う（吹き出し・見出し、アバター下地、プロフィール、工程表の札・線・粒・左の列・ツリー・詳細、稼働図）。文字に使う時は`MemberAccent.Ink`（自分の色を薄く敷いた地に対し4.5:1）。Ownerと名簿にないメンバーの扱い、ブロックの赤、最古ゴールの橙、完了の灰、色の設定欄は変えない。保存する状態はない。

```mermaid
flowchart LR
  R[Workspace 名簿の読み直し<br/>RosterChanged] -->|botId と AvatarUrl| M[MemberAccent]
  M -->|AvatarAsync url| C[Workspace 画像cache]
  C -->|画像| P[WorkGraphColors.Representative] -->|色または無し| M
  M -->|Of / Changed| V[画面: 会話・アバター・プロフィール・工程表・稼働図]
```

| 状態（botIdごと） | 出来事 | 次 |
|---|---|---|
| 色なし | 名簿にアバターURL U | 読込中(U) |
| 読込中(U) | 色が取れた | 色あり(U) |
| 読込中(U) | 白黒 | 色なし(U確定。読み直さない) |
| 読込中(U) | 読めない | 直前の色のまま、次の名簿読みで再試行 |
| 色あり・色なし | URLがU2へ | 読込中(U2)。直前の色のまま |
| どれでも | アバターやメンバーが無くなる | 色なし |
| どれでも | 接続先が替わる | 全部消す |
| 読込中(U) | U以外の古い結果 | 捨てる |

## 画面構成（Mac版と同じ構成）

工程W-MAC（オーナー指示 2026-11-08）で、Windowsの画面をMac版（main `f62a4286`の`ios/`、Mac Catalyst）と同じ構成へ作り直す。下の2つの図は作り直し後の構成で、各PRがこの図に沿って画面を置き換える。差分と進み具合は[差分一覧](windows-mac-parity-gaps.md)に置く。OSの違いだけをWindowsの作法へ置き換える（⌘→Ctrl、窓の操作ボタン、タイトルバー）。Mac版の購入とAPNsの登録は移植しない。「利用と課金」は案内とリンクだけ、「通知」は起動中の通知の切替だけを置く（トロニー裁定 2026-11-08）。

```mermaid
flowchart LR
  subgraph Main[主窓 1280×820・最小1100×640]
    Sidebar[サイドバー 幅320〜420<br/>BellTeam・＋▾ メンバーを追加/ルームを作成<br/>Updateバッジ（更新がある時だけ）<br/>検索 Ctrl+K<br/>ルーム・メンバーの行: アバター57.6・2行の今の仕事・起動できない理由の赤い行（メンバーだけ）・在席の点・ファスト<br/>予定 Ctrl+2・ゴール Ctrl+3・相関図 Ctrl+4・工程表 Ctrl+5・設定 Ctrl+,<br/>N人オンライン・利用者名]
    Detail[詳細の領域]
    Status[接続状態の帯]
  end
  Sidebar -->|行を選ぶ| Conversation
  Sidebar -->|予定| Schedules[予定のページ]
  Sidebar -->|ゴール| Goals[ゴールのページ]
  Sidebar -->|設定| Settings
  Sidebar -->|相関図 Ctrl+4| WorkGraphWindow[相関図の別窓 題名「相関図」・最小480×360・1つだけ（2回目は前へ出す）<br/>窓が見えている間だけ新着を受け取る・毎フレームの描画<br/>メンバーのクリック・Tabと矢印で選んでEnter・Spaceで本体の窓を前へ出してその会話を開く<br/>線へのホバーで待っている札・ホイールで箱の中の文を送る<br/>読み上げ: メンバーと依頼の要素]
  Sidebar -->|決裁箱（一覧の一番上の固定の行）| ApprovalsWindow[決裁箱の別窓 題名「決裁箱」1360×860・最小1000×600・1つだけ（2回目は前へ出す）<br/>一覧（待ち／保留／済み・出どころ すべて／BellTeam／外部・急ぎ→期限→古い順）｜詳細（答えを選ぶ→その場の確認→答える・選ばずに指示を書いて返す・保留にする・添付・経過）｜工程とのつながり<br/>未接続は「決裁箱につなぐ」（ブラウザで同意→待つ）・契約なし／切れ／旧本体／再接続の各画面<br/>窓が見えている間だけ読み、何も保存しない]
  Sidebar -->|工程表 Ctrl+5| LatticeWindow[工程表の別窓 題名「工程表」1360×860・最小900×600・1つだけ・Windows 11ではMica<br/>一覧（統括をピン留め・進み具合の輪・動いているメンバー・接続N・新しい工程表の説明・題の横にブロック一覧）→ 工程表（1枚だけなら一覧を飛ばす）<br/>ブロック一覧（全部の工程表のブロックを新しい順・行に担当/理由/ブロックした人と時刻・外すは行の中で一度確かめる・行を押すとその工程表と詳細・読み直すとF5・Escは確認を閉じるか一覧へ）<br/>上の帯（一番左に「すべての工程表」のボタン→一覧（Appleと同じ。Owner 2026-11-14）・切り替え→一覧・ライブ・ツリー/担当/過去ログ Nの切り替え（各札は自分の文字の幅）・進み具合（輪の中の数は入らなければ60%まで縮める）・作業中/接続（開いている接続の数）/ブロック。1行に入らなければ進み具合と数を2行目へ）・一覧から元の工程表へ戻る（工程表名の戻るボタン・Esc）・帯（未検証・最後の確認＋統括と話す）・左のメンバーの列（押すと強調）<br/>終わった工程（archived）はツリーと担当に描かず、過去ログ（終わった工程をJSTの日ごと・新しい順、押すと詳細）に並べる。閉じたツリーの終わった工程はsnapshotに無く（a457）、過去ログを開いた時だけGET /api/lattice/charts/{id}/historyで1ページ目、一覧の末尾までスクロールで次のページを読んで並べる（末尾に読み込み中の行、失敗は「続きを読めませんでした。」と読み直す）。切り替えの件数＝snapshotの終わった工程＋history.closed。中央はツリー（既定。工程表→まとまり→工程をparentで入れ子、箱を押すと詳細、依存は箱の右の弧）か、担当ごとのレーン（担当＝producer、無ければ工程表に書かれたlaneの文字、無ければ担当なし）×depthの列・前工程の辺の粒と札「前工程：◯◯」・開いた接続のある札の「接続 N」・右の接続（既定は閉じて右端のつまみ＝リンクの印と件数、作り手がブロック中の行があれば件数を赤。押すと開き、見出しの閉じるで畳む。他条件に接続と優先接続の行だけで、線にはしない。会話を開く・工程へ移動）・札から育つ詳細（Esc。Ownerの札は決裁箱拡張の決裁の題と状態を終了条件の下に。決裁を開くは決裁箱の画面がアプリに入るまで出さない）<br/>窓が見えている間だけ読む。失敗の表示はscreen-specの表のまま]
  Sidebar -->|Updateバッジ| UpdateSheet[Updateシート]
  Detail --> Conversation[会話<br/>帯・メンバーの起動できない理由の上端の行・吹き出し（分身の印）・受付確認中の仮の吹き出し・配送状態・Bot間の連絡・画像<br/>秘密入力（ラベルだけ・鍵の行・状態の札）・問い（選択肢は1行に1つ・番号つき・全幅、主ボタン「送る」、警告つきの失敗行）・機械席の出来事の行（`kind=machine_event`。a471-askuser、conversationの[machine-stream](architecture/modules/conversation/machine-stream.md)が正。`view`で描き、生の行は読まない。何も隠さない（`hide`は無く、`fold`以外の`display`は`show`。`shown_elsewhere`は目印だけ。`words`の行は本体が`bubble: true`を付けた行（終わったターンの最後の発言。Coreの`MachineEvent.Bubble`）だけ通常の受信吹き出しで描き、他は吹き出しの無い文章。a471-tune-answer）。`fold`の行は開閉できる1行（既定は閉じ、押すと全文、`truncated`なら「全文を読み込む」で`GET /api/bots/:id/machine-events/:seq`の保存行）で、隣り合う同じ`fold_group`だけを1行にまとめ（Coreの`Timeline.VisibleMachine`・`Expand`。どの行も時間の位置から動かさず、`tool_result`を`tool_use`の下へ引き上げない。a471-tune-tools）、行の名前はCoreの`Timeline.FoldLabel`（`fold_count`の合計n。n>1は「tools ×2」、n=1は`fold_count`が1の行の道具名、n=0は「group ×行数」）、開くと各行が閉じた1行で並び、押すとその全文（`tool_use`は`tool.summary`）が開く（Windowsの`MachineEntry`は`FoldLabel`で名前を決め、複数行の行は中を`Fold`で入れ子にする）。開閉はアプリの状態で保存しない。`question`は問ごとに番号つきの選択肢と「その他」の文章欄、1問・単一選択は押すだけで送り、複数問・複数選択は主ボタン「送る」。`approval`は「許可」「却下」。どちらも`POST /api/seat-requests/:id/answer`、`pending`の間だけ操作でき、結果は`request.status`を読み直して描く）・処理中の帯と止める<br/>入力欄の上の帯（読み返している間は「最新へ」、新着があれば「新着メッセージ」。矢印アイコンつき・本文に重ねない）<br/>返信先・ゴールのカプセル（言い切りの文。ゴール機能の無いメンバーには出さない。読めない時は一文と「状態を更新」と閉じた詳細）・入力欄]
  Detail --> Inspector[詳細パネル Ctrl+Shift+I<br/>メンバー: 大画像（左下に重ねた84の小画像・白縁と影）・名前と役職の2行・オンライン・オフラインの札・AIと操作（AIのアイコン・名前・CLIの既定かの一行、モデル・エフォート・アカウント・ファストの札、主ボタン「Botの画面を見る」、枠なしの再起動は待つ間「再起動しています…」。「Botの画面を見る」の下に、そのメンバーが作った工程表（一覧の`createdBy`）ごと（工程が0件の工程表は出さない: `counts.total`が0。`counts`が無ければ出す。Owner 2026-12-06）の「工程表「名前」を開く」ボタン。一覧は開いたメンバーごとに1回読み、読めなければボタンを出さずtraceへ。押すと工程表の窓でその工程表（`IInspectorHost.OpenLatticeChart`→`LatticeWindow.OpenChart`。Owner 2026-11-14）・プロフィール（担当する仕事・性格・考え方・口調・背景・見た目・関係性の色付きカード。120字を超えると4行で畳み「続きを読む」）・全幅の「メンバーを編集」<br/>ルーム: 共有する仕事・参加メンバー（顔34・名前と役職の2行・矢印）・全幅の「ルームを編集」]
  Inspector --> Screen[Botの画面<br/>1秒ごと・キーバー（機械席は出さない）・許可の帯]
  subgraph Settings[設定 項目一覧300＋ページ（共通6セクション見出し＋最上段「要対応」＋最下部単独「全体停止」。各行は題名・いまの状態の一行・札）]
    SA[要対応の帯<br/>失敗・ログインし直す・確認できません・更新あり・停止中を一覧の最上段に集める<br/>押すとその項目（AIの認証はそのAI・スロットの認証画面）]
    S1[あなたとチーム: プロフィール / チームの決まり / 禁止ルール]
    S2[AIとメンバー: AIの認証と切替（認証・フォールバック） / チーム補助AI（仕事の要約を書くAI・返信者の自動選択 routing）] --- ST[端末 16a]
    S2 --- GW[フォールバックの「普段使う」(steps[0])だけ、/api/models に gemini-web がある時か保存済みの時に Gemini Web を選べる。切り替え先は5つのCLIのまま]
    S4[通知と表示: 通知（端末通知・サーバーの通知送信 notifications） / 表示（会話の開き方・言語・AIの思考表示 thinkingDisplay）]
    S5[接続と外部連携: 接続（接続先・ログイン・外部接続 cloudflare） / 外部連携（1Password・通話連携 callBridge）]
    S8[サーバー管理: アップデート / 詳細設定（稼働中に数えない処理 a65・メモリ制御・診断連携 diagnostics）]
    S7[アカウントと端末引き継ぎ: 利用と課金・機種変更（ミント契約1.68/1.69準拠） / このアプリについて]
    S10[全体停止（最下部単独）]
  end
  subgraph Sheets[主窓に重ねるシート 720×540〜820×680]
    MemberSheet[メンバーを追加] --- RoomSheet[ルームを作る・編集<br/>参加メンバー（外す行）・名前や役職で探す・すべてのメンバーから選ぶ（加える行）・デフォルトの送信先] --- GoalSheet[ゴールの編集] --- ScheduleSheet[予定の追加・編集<br/>コマンドは「コマンドを表示して編集」に畳む・空なら開く・等幅・8行まで]
    ImageSheet[小画像・大画像の操作] --- Crop[切り抜き 680×520] --- PeerSheet[メンバー間の連絡] --- SecretSheet[秘密の入力<br/>会話のカードと端末の鍵から開くモーダル窓 720幅]
    TerminalSheet[端末を追加・編集 16a<br/>ID・ホスト・ユーザー・ポート・OS・持ち主] --- HostKeySheet[ホスト鍵 16a<br/>端末で読んだ指紋を入れる]
  end
  ST -->|端末を追加・編集| TerminalSheet
  ST -->|詳細「ほかの方法」| HostKeySheet
  ST -->|鍵の「設定する」「設定し直す」・「この端末にこの鍵を入れる」| SecretSheet
  Inspector -->|メンバーを編集| MemberWindow[メンバー編集の別窓 1120×900]
  Conversation --> Gallery[画像の閲覧<br/>主窓いっぱいの黒い覆い・×・n / N・‹ ›・64のサムネイル]
  Conversation --> Corner[窓の右上の紫の丸いボタン<br/>詳細パネル・会話を書き出す]
  UpdateSheet -.同じ内容.- S8
```

起動の画面（Mac版RootViewと同じ段階）。接続できなかった時は、失敗の画面（Mac版のConnectionFailureView：「BellTeamにつながりません」・接続先のホスト・主ボタン「もう一度試す」・「接続先を変更」・生のエラーを畳んだ「詳細」）を出したまま自動で接続し直す。「もう一度試す」は失敗の画面を残したまま「接続しています…」と読み替えて押せなくし、「接続先を変更」は先に「接続先を変更しますか？」の確認を出す（取り消せば何も変えない）。待ち時間は共通の再接続の段階（すぐ→1→2→4→8→15秒、以後15秒。各±20%）で、認証が必要・画面を離れる・接続先の変更・ログアウト・窓を閉じる時だけ止まる。「もう一度試す」はすぐに1回つなぐ（段階は戻さない）。つながるか認証が必要になれば段階を最初に戻す。

```mermaid
flowchart LR
  Launch[起動] -->|保存した接続先がない| Setup[BellTeamを始める<br/>ローカルサーバー localhost:18891 の自動検出・ワンタップ接続・接続先の入力・導入ガイドのシート（AIに任せるカード・URLと依頼文をコピー）]
  Launch -->|ある| Opening[BellTeamを開いています]
  Setup -->|続ける| Opening
  Opening -->|GET /api/session が失敗| Failure[BellTeamにつながりません<br/>接続先・もう一度試す（接続しています…）・接続先を変更（確認つき）・詳細]
  Opening -->|認証が必要| SignIn[ログイン<br/>ログインして始める→ログインのシート]
  Opening -->|GET /api/setup が ready 以外| Onboarding[初期設定<br/>AIの選択・認証・3秒ごとの状態確認]
  Opening -->|GET /api/setup が ready| Workspace[会話の画面]
  Failure -->|もう一度試す：すぐ| Opening
  Failure -->|自動：すぐ→1→2→4→8→15秒| Opening
  Failure -->|接続先を変更：確認のあと| Setup
  SignIn -->|ログインできた| Opening
  Onboarding -->|認証を確認して始める| Workspace
  Onboarding -->|接続先を変更| Setup
  Workspace -->|新着の接続が切れた・つながらない| Banner[下部の帯<br/>自動で再接続（すぐ→1→2→4→8→15秒）<br/>再接続・接続先]
  Banner -->|新着が届いた| Workspace
  Workspace -.いつでもログインが必要になる.-> SignIn
```

```mermaid
flowchart LR
  subgraph App[BellTeam.App 画面]
    A1[サイドバー]
    A2[会話・詳細パネル]
    A3[Botの画面]
    A4[ゴール<br/>カプセルの文と失敗の一文はCoreのGoalPillText。読取の失敗はErrorTextに書かずReadError（閉じた詳細だけ）]
    A5[予定]
    A6[設定の各ページ<br/>行の一行・札・要対応の帯はCoreのSettingsSummaryが決め、SettingsWindowが開いた時・前面に戻った時に読む]
    A7[Update]
    A8[相関図の窓<br/>WorkGraphWindow・WorkGraphCanvas・WorkGraphText<br/>毎フレームの描画・入力・読み上げ。状態は持たない]
    A13[決裁箱の窓 a183・abx-client-v1<br/>ApprovalsHub（子参加のポートIChildJoinと、ApprovalSource（`ClientApprovalSource`＝Kitepon.ApprovalBox.Clientの上に載せた窓の口）と、決裁ごとの工程のつながりの引き（ApprovalLinks）を持ち、出どころの規則（Core ApprovalOriginRule、名簿はWorkspace）をかけて、入口の行と窓へ知らせる）・ApprovalsEntryRow・ApprovalsWindow・ApprovalsPage・ApprovalsLook<br/>描画・入力・読み上げ。言葉と規則はCoreのApprovals、状態の保存はしない（出どころの選びはアプリを開いている間だけ）]
    A12[工程表の窓<br/>LatticeWindow・LatticeChartPage・LatticeStopsPage（ブロック一覧）・LatticeReminderSheet/LatticeReminderModel（工程表の設定）・LatticeTreeView・LatticeBoard・LatticeViews<br/>描画・入力・読み上げ・動き。図の状態はLatticeChartFeedが持つ<br/>LatticeFixtureは--render-latticeの描画用の模擬サーバー（本番では使わない）]
    A9[秘密の入力の窓 14<br/>SecretInputWindow（会話のカードから開くモーダル）<br/>1Passwordから選ぶ・読み出す / ここに入力する・貼り付ける<br/>一回だけの値（1Passwordを出さない・ログインは「パスワードを渡す」、ほかは「渡して続ける」）・検索欄・一覧<br/>欄は送信・閉じる・窓が非アクティブで消す]
    A10[Settings → Terminals<br/>TerminalEditorView owns the workspaceRoot draft and disables the outer Save while the S6 picker is open<br/>TerminalsModel owns the saved list and reachability]
    A11[Member editor → Terminal<br/>MemberTerminalSection selects terminalId; Members derives the Bot directory]
  end
  subgraph Core[BellTeam.Core 通信とモデル]
    C1[Workspace&lt;TImage&gt;・MessageItem・BellApi<br/>一覧・会話・送信・SSE・下書き<br/>画像はIImageCodec、最初のページの描画後はafterFirstRenderをアプリが渡す（WindowsはWorkspace : Workspace&lt;BitmapSource&gt;とContextIdle）<br/>メンバーのseatLaunch・configurationApplicationと行のseatは寛容に読む（不正な型は無しとして扱い、一覧・履歴を壊さない）]
    C2[ManagementApi<br/>メンバー・ルーム・画像・書き出し・再起動（待ち180秒）・停止・モデル候補（display_name）<br/>メンバーのterminalId・projectRoot（応答にある本体だけ送る）とcreateFolder（その保存の本文だけ。保存結果の照合には入れない）]
    C3[ScreenInputModel<br/>キー・許可の送信と確認]
    C4[GoalsApi]
    C5[PlanningApi]
    C6[SettingsApi<br/>所有者・規範・追加機能（guide・connectionは寛容に読む）・AIの認証・仕事の要約・全体停止]
    C9[HarnessAccountsApi<br/>Exact limits for every harness and account slot; observed-limit reset<br/>AccountLogin.RemoveAsync deletes an authenticated Claude slot login]
    C10[WorkGraphModel・WorkGraphSimulation<br/>相関図の図の状態・シミュレーション・札の置き場所・入れ替え・clearance・当たり判定<br/>永続状態なし。文字の測り方は画面から受け取る]
    C14[LatticeChart・LatticeChartFeed・LatticeApi<br/>工程表の計算（web/lattice-chart-model.jsの移植：一覧に出す工程表（LatticeChart.Shown＝shownCharts。分母0は一覧・切り替え・一枚だけ開く判定から外す、a107。メンバーの工程表ボタンは全件）・名前・レーン・ツリー（LatticeChart.Tree＝layoutTree）・過去ログ（LatticeChart.History・HistoryCount・WithHistory、閉じたツリーのページはLatticeHistoryFeedが過去ログを開いている間だけ持つ、a457）・待ちの文・詳細・帯・粒・差分）<br/>開いている工程表1枚の最後のsnapshotと接続の状態。永続状態なし<br/>LatticeStops（web/lattice-stops.jsの純粋部分の移植：止めの行・新しい順・顔の規則・時刻・読み上げ・外すの答えの仕分け）]
    C7[UpdateCenter]
    C8[LocalSettings<br/>接続先・窓・通知・会話の開き方・要求ID]
    C11[SecretRequestApi・SecretInputModel 14<br/>inputOptions・oneTimeは寛容に読む（型違いは無し）<br/>onepassword-items（404は旧本体）・検索と絞り込み・文言・送信の本文]
    C12[TerminalsApi・TerminalsModel<br/>Terminal reads workspaceRoot; TerminalDraft sends a user-entered override or an explicit reset<br/>TerminalFolderPickerModel reads and creates remote folders via S6<br/>Terminal checks, SSH key setup and local PC registration]
    C16A[Approvals・ApprovalsApi・ApprovalsV1・ApprovalOriginRule 決裁箱（a183-gate-core-neon、Linuxの決裁箱a184が先に使う）<br/>決裁の型は寛容に読む（追加項目は無視、不明な値は「その他」）<br/>Approvals＝web/approvals-model.jsの移植（失敗の種類・札・つながりの一行・済みの日付まとめ・答えの確認文・届いた文・工程とのつながり・数え方（SummaryOf）・入口）<br/>ApprovalsV1＝Approval Boxの/v1のDecision（snake_case）をViewDecisionへ読む（純粋）、ApprovalOriginRule＝出どころの4規則（contract/fixtures/origin-cases.json）<br/>ApprovalsApi＝工程表との連携の接続だけ（GET /connection・POST・DELETE /connect・DELETE /connection）。BellApi.RawAsyncで本文を読んで返す（ログインが切れた時だけ401）]
    C15[RunningExclusions a65<br/>一覧と提案を寛容に読む（scopeは"all"かBot IDの配列）・行の文・設定の一行と札]
    C13[ThisPc 16c<br/>IThisPc：このPCの事実を読む入口（試験は差し替える）<br/>ThisPcFacts：主なIPv4・ドメインのアカウントか・ホストがこのPCか<br/>HostKeyFile：ssh_host_ed25519_key.pubから指紋<br/>ThisPcTrust：結果の一行]
  end
  PC[("このPC<br/>ネットワークの設定・127.0.0.1の22番・<br/>ProgramData\ssh\ssh_host_ed25519_key.pub")]
  A1 --> C1
  A2 --> C1
  A2 -->|"Room message avatar: HeaderMember ID → Workspace.MemberEntry → SelectAsync → member DM"| C1
  A2 --> C2
  A3 --> C3
  A4 --> C4
  A5 --> C5
  A6 --> C6
  A6 --> C15
  A6 --> C9
  A6 --> C8
  A7 --> C7
  A8 --> C10
  A12 --> C14
  A13 --> C16A
  A13 -->|"工程表で見る・工程表の工程を開く・前後の工程（MainWindow.ShowLattice → LatticeWindow.OpenCard）"| A12
  A13 -->|"一覧カードの「チャットを開く」（依頼者が名簿にいるBellTeamメンバーの決裁だけ。外部の決裁には出さない。ApprovalsHub.OpenChat → MainWindow.OpenFromLatticeAsync）"| A2
  A12 -->|"決裁を開く（Ownerの札の詳細。ApprovalsHub.Show → 決裁箱の窓でその決裁の詳細）"| A13
  A12 -->|"アバター（既存の画像キャッシュ）・名簿の名前（作った人の工程表）"| C1
  A12 -->|"工程表の設定（上の帯の歯車→シート。LatticeReminderModelが、開いた時と再接続のたびにGET、スイッチ1回につきPUT {enabled}だけ）: GET・PUT /api/lattice/charts/{id}/reminders（BellApi）。保存された値は本体が持ち、窓は最後に確かめた値と今の1件の要求だけを覚える（保存しない）。全体設定の「詳細設定」ページの「工程表の催促（既定）」は同じLatticeReminderModelをprojectIdなしで使い、GET・PUT /api/lattice/reminders/defaultを読み書きする（個別の値が常に勝つ）"| API
  A12 -->|"会話を開く・統括と話す（MainWindow.OpenFromLatticeAsync）"| A2
  Inspector -->|"メンバーの工程表ボタン（MainWindow.OpenLatticeChart）"| A12
  A2 -->|"秘密のカード「安全な入力欄を開く」"| A9
  A9 --> C11
  A6 --> A10
  A10 --> C12
  A2 -->|"メンバー編集（別の窓・追加のシート）"| A11
  A11 --> C12
  A11 -->|"保存の本文にterminalId・projectRoot"| C2
  A10 -->|"このPCを追加：IPv4・ユーザー・22番の応答"| C13
  C12 -->|"このPCを確かめる：ホスト鍵の指紋（追加の保存後に1回・一覧を読んだ時に未信用でこのPCのホスト・詳細のボタン）"| C13
  C13 -->|"読むだけ。書かない・秘密を扱わない"| PC
  A10 -->|"鍵の依頼（botId:null）を窓へ渡す"| A9
  A8 -->|"アバター（既存の画像キャッシュ）"| C1
  C1 -->|"/api/session・bots（currentWork・seatLaunch・configurationApplication）・rooms・messages（seat）・queue・events"| API[共通入口 HTTP API・SSE]
  C2 -->|"/api/bots・rooms・avatar・avatar-large・export・restart（応答は新しい席が立ってから。要求の待ちは180秒、再送しない）・stop・models（display_name。選ぶ値と保存する値はid）"| API
  C3 -->|"/api/bots/{id}/screen・screen/key・screen/approval"| API
  C4 -->|"/api/goals・/api/bots/{id}/goal"| API
  C5 -->|"/api/schedules"| API
  C6 -->|"/api/owner・user-rules・settings・settings/{id}（onePasswordは{enabled, values:{token}}を1回だけ送る。応答のsettingで結果を決め、成功後に/api/settingsを読み直す。tokenは画面に戻さず、記録しない）・settings/backgroundAgent・harness-auth（Claudeは?slot=2nd）・ai-control"| API
  C7 -->|"/api/updates・plans・operations"| API
  C9 -->|"GET /api/accounts?limitScopes=exact; POST /api/accounts/:harness/:slot/limits/reset?limitScopes=exact"| API
  C10 -->|"GET /api/work-graph/events（BellApi.WorkGraphEventsAsync。snapshot・changeの名前付きイベント。35秒無音・切断・読めない応答は再接続、404は60秒ごとに確かめ直す、ログインが必要なら止まる）"| API
  C14 -->|"GET /api/lattice/charts（開いている間10秒ごと。404は旧本体）・GET /api/lattice/charts/{id}/events（BellApi.EventStreamAsync。snapshotごとに置き換え。35秒無音・切断・503は図を残して1, 2, 4 … 30秒で再接続し続ける、404はLATTICE_CHART_NOT_FOUNDなら見つからない・それ以外は旧本体で60秒ごとに確かめ直す、ログインが必要なら止まる）・GET /api/lattice/charts/{id}/history?limit=50&before=（a457。過去ログを開いた時に1ページ目、末尾までスクロールで次のページ、history.closedが変わったら最初から読み直す。過去ログを離れると捨てる。404は旧本体で、その工程表では以後読まない。失敗は行を残して1, 2, 4 … 30秒で読み直し続け、読み直すで直ちに）・GET /api/lattice/blockers（ブロック一覧を開いた時・読み直す・外すの答えのあと・窓が前面に戻った時だけ。503・通信・読めない応答だけ1, 2, 4 … 30秒で読み直し続ける、404は旧本体、ログインが必要なら止まる）・GET /api/approvals/by-task?project&plan&task（決裁箱拡張。producerがownerの札の詳細を開いた時に一度だけ。200で形の正しい答えだけ決裁の欄、それ以外は何も出さず読み直さない）・POST /api/lattice/charts/{id}/unblock（本文は{stopId}だけ。200 removed/already-goneは行を消す、409は行に理由、それ以外は行に「いまは外せませんでした」。自動で再送しない）"| API
  C11 -->|"GET /api/secret-requests/{id}/onepassword-items（{items:[{title,vault,reference}]}。404は旧本体で入力欄だけ）・POST …/submit（{value}か{source:onepassword,reference}。op://で始まらない参照は送らない）・POST …/cancel（{}）。値は専用POSTだけで、一般の欄・ログ・例外へ出さない"| API
  C16A -->|"GET /api/approvals/connection・POST・DELETE /api/approvals/connect・DELETE /api/approvals/connection（工程表との連携）・GET /api/approvals/by-decision?id=（工程のつながりのIDと状態だけ。404はつながっていない）・GET /api/approvals/by-task（決裁IDと状態）"| API
  C15 -->|"GET /api/running-exclusions（{entries, pending}。404は旧本体で一行の案内、503 RUNNING_EXCLUSIONS_UNAVAILABLE・通信の失敗は理由を出して1, 2, 4 … 30秒で読み直し続ける）・DELETE /api/running-exclusions/{id}（Ownerが外す。1回だけ送り、答えにかかわらず一覧を読み直す。404 RUNNING_EXCLUSION_NOT_FOUNDはもう無い）"| API
  C12 -->|"GET /api/terminals（404・405は旧本体、503 TERMINALS_UNAVAILABLEは失敗で前の一覧は残す）・GET・PUT・DELETE /api/terminals/{id}（PUTは登録・編集とconfirmHostKey）・POST …/check・POST・DELETE …/keys/{ssh,sudo}（本文は空）・POST …/keys/ssh/authorize（本文は空）・GET …/folders[?path=]（pathなしは端末のユーザーのホーム。読むだけ。404はTERMINAL_NOT_FOUND以外・405が旧本体）・POST …/folder（{path, create:true}。1回だけ）・POST …/trust（本文は{fingerprint}だけ。16c）。書き込みは自動で再送しない"| API
```

- 状態の所有：会話・メンバー・予定・ゴール・追加機能・全体停止など本体の状態は、共通入口のAPIだけで読み書きする。Windowsが持つのは、このPCの設定（接続先・窓・起動中の通知・会話の開き方・Updateの要求ID）とログイン情報だけ。
- 新しいCoreの窓口（`ScreenInputApi`・`GoalsApi`・`SettingsApi`の追加分）は、Mac版が使う同じAPIを呼ぶ。サーバーの変更は要らない。
- 個別チャットの入力欄まわり（chat-composer-compact）：ゴールのカプセルと保存設定の帯（SeatControlBar）は入力欄の直下に置く。ゴールが未設定のカプセルは小さな控えめの1つ（タップ先は保つ）。保存設定は「Plan オフ／Plan」と「Turbo／確認あり」を独立の2軸で出し、席が切り替えられる時（`mode_selection`が supported、Planは Codex など対応する席）だけボタン、それ以外は押せない形にせず値だけの文字にする。常設の「現在使えません」の段落は出さず、対応状況を読めなかった時の一文と再読込だけを出す。稼働中の行は、個別チャットでは左寄せの小さな文字1行（サーバーの`workingWord`＋末尾の点だけが1〜3で変わる。背景・スピナー・メンバー名は無し）、部屋では今まで通りメンバー名つきの行と停止ボタン。
- 機械席のツール実行グループの見出し（chat-live-tool-input、契約は[machine-stream.md「Live tool input preview」](architecture/modules/conversation/machine-stream.md)）：畳んだまま既存のシェブロンで開く。実行中の最新グループ（席が稼働中で、グループの後ろに表示行・結果・別のツール呼び出しが無い。`Workspace.IsLiveToolRun`）だけ、見出しに最後の`tool_use`の`machine_event.tool.input`の一行を出し、件数は出さない。入力が無ければ件数のまま。終わったグループは通常の要約と件数。結果の行は入力を置き換えない。`tool.summary`は入力の代わりに読まない。展開は同じメンバーを順に出す。ルームでは、隣り合う畳み行はメンバーに関係なく1本にまとまる（`Timeline.VisibleMachine`は`fold_group`だけで決める。表示行・名前の行は途切れさせる）。行の中にメンバーが2人以上いる時だけ、実行中の見出しは最新の`tool_use`のメンバー名を前に付け（「キロ: cd …」。`Timeline.MemberPrefix`）、展開した各行にも名前を付ける。実行中かどうかは最新の行のメンバーが稼働中かで決める（`Workspace.IsLiveToolRun`）。件数の見出し（「tools ×12」）に名前は付けない。個別チャットは変わらない（Owner 2026-12-04）。
- `Workspace`（一覧・会話・送信・SSE・再接続・下書き）と`ConversationEntry`・`ActivityRow`・`MemberChoice`・`AttachmentPreview`・`MessageItem`はCoreに置き、WindowsとLinuxで共有する。Windowsは`BellTeam.App.Workspace : Workspace<BitmapSource>`で呼び出し側を変えず、画像は`WpfImageCodec`、最初のページの吹き出しの`Opening`はContextIdleで下ろす（`MessageCard`がLoadedで読むため、通常の優先度のPostでは足りない）。在席の点は`PresenceTone`をWindowsの`PresenceBrushConverter`が色にする。「仕事中」（`ConversationEntry.Working`）は`/api/bots`の`currentWork.state == "working"`だけで決め、相関図と同じ源にする（配達の列`/api/queue`は会話の「処理中」の行だけに使う。`running`の行の`workingWord`は`QueueItem.WorkingWord`が持ち、あれば「名前 · Mulling…」、無ければ従来の「処理中」と描く（[working-word.md](architecture/modules/conversation/working-word.md)）。機械席の`bubble: true`の行は`Timeline.IsQuotable`／`IsForwardable`が通し（a471-reply-forward-broken、[machine-stream.md](architecture/modules/conversation/machine-stream.md)）、引用・コピー・転送の文は`TimelineMessage.QuoteText`（`machine_event.text`の全文）を使う。予定や自分の続きで始まったターンには処理中の配達が無いため）。添付する画像ファイルの25MBの上限と形式の判定はCoreの`ImageFile`。設定の置き場`SettingsStore.UserDirectory`は`SpecialFolderOption.Create`で求める（Windowsの`%LOCALAPPDATA%`は常にあるので動きは同じ。Linuxで`~/.local/share`がまだ無い時に、作業フォルダからの相対の場所へ書かないため）。アプリのログイン（a485。契約は[app-sessions.md](architecture/modules/usage/app-sessions.md)の節7）：Coreは`HomeLoginApi`（`GET /api/home/session`の探索と`POST /api/home/login/console`）、`ISessionTokenStore`、`BellApi.SessionToken`（全要求に`Authorization: Bearer`）、`Workspace.Login`（探索の結果）・`SessionLoginRequired`（ホームの契約がある本体）を持つ。旧の`LoginApi`・`LoginFlow`（`/api/login/*`の開始・ポーリング）は本体から無くなった道で、Linux・Androidの画面が移るまでCoreに残る（audit-c04-dotnet-login）。503 `SESSION_STORE_UNAVAILABLE`は「サーバーの準備中です。」で再試行し鍵を消さない。`SubscriptionText.BuyOnApple`はブレディの確定文。Windowsの画面と鍵の保存（DPAPI）はアニス（a485-windows）で、既存の`CheckoutAsync`等とAccess系は残す。ピン留め（a480。契約は[profiles.md](architecture/modules/members/profiles.md)「ピン留め」）：`Bot.PinnedAt`（`GET /api/bots`の`pinnedAt`。無い・nullはピンなし）と`ConversationEntry.Pinned`を持ち、`Workspace.Filter`は部屋の次にピン済みを`pinnedAt`の古い順（同時刻は`id`順）で先頭へ、残りを従来の最近順に並べる。書込みは`ManagementApi.SetPinnedAsync`＝`PATCH /api/bots/:id {"pinned":bool}`だけで、`Workspace.SetPinnedAsync`が送ったあとに一覧を読み直す（並びは本体の`pinnedAt`から来る）。Windowsの画面（a480-pin-windows）：メンバーの行（`MainWindow.xaml`の一覧テンプレート）を右クリックすると「ピン留め」／「ピン留めを外す」（`ConversationEntry.PinMenuText`）のメニューが出て、`MainWindow.Pin_Click`が`Workspace.SetPinnedAsync`を一度だけ呼ぶ（失敗は`ReportActionError`の帯に出し、自動で再送しない）。ピン済みの行は名前の後ろに📌（`ConversationEntry.PinBadge`）を出し、ルームの行にはメニューも印も無い（`Row_ContextMenuOpening`が止める）。並びはCoreが決め、画面は並べ替えない。Linuxの画面は[Linuxアーキテクチャ](linux-architecture.md)。
- サイドバーの並びと畳み（sidebar-collapsible-approval-top、Owner 2026-12-09）：左の列は上から、検索・決裁箱の入口（`ApprovalsEntryRow`。いつも一番上で、畳めない）・ルーム一覧・メンバー一覧。ルームとメンバーは同じ`ListBox`の2つのグループで、見出しを押すと畳み、開く（左に開閉のシェブロン、右に件数。畳んでも件数は見出しに残る。会話ごとの未読の数はアプリに無いので、出すのは件数だけ）。畳みの状態は`SidebarFold`が`SettingsStore.UserDirectory`の`sidebar-fold.json`にグループの種類ごと（ルーム／メンバー）に保存し、既定は両方とも開いている。`LocalSettings`はCoreでLinuxと共有のため触らない。見出しはキーボードでも押せ、保存に失敗したら理由を帯に出す。
- 役職（job-title-4layer c08、契約は[job-titles](architecture/modules/members/job-titles.md)）：設定「あなたとチーム」に「役職」の頁を持つ（`SettingsWindow.JobTitlesPageAsync`、Coreの`JobTitles`が各経路の窓口）。承認待ちの申請はサーバーが出す`diff`と`affectedBots`をそのまま見せ、承認・却下・すべて承認／却下を置く（クライアントは差分を作らない）。役職の追加・編集・削除は`baseVersion`付きで人が直接行い、409（`JOB_TITLES_STALE`／`JOB_TITLES_CHANGED`／`JOB_TITLE_REQUEST_DECIDED`）は文にして一覧を読み直す。メンバー編集の旧「役職」欄は「担当」（`position`のまま送る。サーバーは`position`と`assignment`のどちらも受け、旧サーバーも`position`を読む）で、新しい「役職」の選び（`PUT /api/bots/:id/job-title`）はプロフィール保存の前に別の呼び出しで書く。`jobTitleId`を返さない旧サーバーでは選びを出さない。作成画面にも同じ「役職」の選びを置く（`GET /api/job-titles`が答えた時だけ出し、初期は一般。`POST /api/bots`のあと、選びが一般と違う時だけ作られたidへ`PUT /api/bots/:id/job-title`を同じ保存の中で書く。割り当てだけ失敗した時はメンバーが出来ているので、画面の外で知らせて二重に作らない）。変更通知の話題`job-titles`はGoalEventsの許可表に入れた。実際の形はサーバーの固定データ（test/fixtures/job-titles、Core`JobTitles`）どおり：`affectedBots[].from/to`は`{id|null,name}|null`、`diff`は`[{op,id|null,name,lines}]`、一括決定の失敗は`results[].error:{code,status}`（`ok`キー無し）、変更通知は`type`を持たない`{"all":false,"topics":["job-titles"],…}`で、`topics`に`job-titles`があれば`Workspace.JobTitlesChanged`を出す。
- アプリ内の言語（in-app-language-picker、Owner 2026-12-09）：設定の「表示」に「言語」を持つ。選べるのは「システムの設定に従う」（既定、空）と`config/i18n-locales.json`の43言語（`dotnet`のid、各言語の自分の名前）。選んだidは`SettingsStore.UserDirectory`の`language.txt`だけに保存する（`LocalSettings`はCoreでLinuxと共有のため触らない）。起動時は`AppLanguage.Load`が、選ぶと`AppLanguage.Apply`が`CurrentUICulture`と`DefaultThreadCurrentUICulture`へ入れる。選んだ直後に`MainShell.ReplaceAsync`が同じ`Workspace`のまま主窓を作り直し（ほかの窓は閉じ、設定・決裁箱・Lattice・作業グラフは開いていたものを開き直す）、再起動は要らない。作り直す窓は旧窓がつないだ`Workspace`の購読を外す（`MainWindow.Reloading`）。言語で変わる文言は、静的な欄に溜めず、使う時に資源から読む。`Accept-Language`は`AppLanguage.Api`が作る`BellApi`（App内の4か所）の`DelegatingHandler`が、選んだ言語がある時だけ全要求へ付け、選ぶとすぐ効く。システムのままなら付けない。保存に失敗したら理由を帯に出し、選択を元へ戻す。端末の言語に合わせる時の書き込みは`Accept-Language`を送らない。例外は`POST /api/setup/harness`と全ての読み取り（Coreの`GetAsync`）で、その時の`CultureInfo.CurrentUICulture`を送る（案内役Botの文面や、AIの認証・切替、未設定のオーナー名などサーバーが書く文がこの要求の言語で返るため。Windows・Linux・Android共通のCore `BellApi`）。サーバー導入手順は日本語と英語の2版で、同梱する本文と開くURL（`product.json`の`serverGuideUrl`／`serverGuideUrlEn`）を`AppLanguage.ServerGuideDocument`／`ServerGuideUrlKey`が選ぶ（日本語のUIだけ日本語版）。
- 会話の添付（att-win、2026-12-06）：ファイル選択に種別の絞り込みはない。`ImageFile.ReadAsync`は画像でないファイルを`application/octet-stream`として読み（1つ20MiBまで）、`BellApi.SendAsync`は`image/*`を`images`へ、それ以外を`files:[{name,mime,data}]`へ分けて送る（契約は[forward.md「Files」](architecture/modules/conversation/forward.md)。1回5つまで・20MiBはサーバーが413で守る）。画像でない添付の下書きにはプレビューが無く、ファイル名のチップを出す。履歴に載る送信済みファイルの表示・ダウンロードはこの変更に含めない。
- 会話の過去ページ（a471-thinking-windows。仕様は全クライアント共通）：最初の読み込みは`GET …/messages?limit=30`、古い分は`before`で上へスクロールした時に読む。それだけだと、最初の30件で画面が埋まらない（折りたたみ行が多い・窓が大きい）時にスクロールできず、古い分にある考えた要約や道具の行が出ない。そこで、最初の画面も次の「過去ログの読み込み」の先読みと同じ1つのループ（`MainWindow.PrefetchOlderAsync`。a471-fill-drawn-windowsで`FillViewportAsync`をこれに一本化した）が埋める：会話が表示されていて、`HasMore`が真で、読み込み中でなく、描いた中身が表示の上に足りない（短い一覧は表示の上が0なので足りない）間、`LoadOlderPreservingPositionAsync`を繰り返す。`Loading`が偽に戻った時・`MessageScroll`の大きさが変わった時（窓の拡大）・スクロールした時に動き、足りるか`HasMore`が偽になれば止まる。読み込みが失敗した時は`Workspace.ConnectionError`に出して止め、既存の再接続・スクロールで続ける。1ページごとに`Messages`が増えるので、同じページを読み続けることはない（`VisibleMachine`は何も隠さない）。
- 過去ログの読み込み（a471-scrollback。契約は[machine-stream.md](architecture/modules/conversation/machine-stream.md)「History pages of a long stream」、仕様は全クライアント共通）：最初のページも古いページも`limit=1000`（オーナー13:4x「100は少ない。1回で1000読め」。サーバーの上限と同じ。本番で601KB・0.25秒）、古いページは`limit=1000&before=<id>&before_at=<そのidの行の at>`（Coreの`HistoryPaging.FirstPageLimit`・`OlderPageLimit`・`BeforeAt`。数は1行ずつ）。古いページの読み込み（`Workspace.LoadOlderAsync`）は同時に1件で、読んでいる間に呼ばれた側はその読み込みを待ち、`Loading`を立てない（先読みで送信ボタンを止めない）。先読みは`MainWindow`が`ScrollChanged`から決める：表示の上に**描いた中身**が`HistoryPaging.NeedsOlderPage`（1画面・今の上向きのスクロール速度の2秒分の大きい方。11/21裁定で3画面から1画面。更新の取り直しは`limit=10`。Coreの`NeedsFirstScreen`は開いた直後に描いた行が1画面に満たない間だけ読む判断で、`MainWindow.NeedsOlder`が、最新の端に錨がある間（開いた直後・スクロールしていない間）は`NeedsFirstScreen`（`MessageList`の描いた高さが表示に満たない間だけ。それ以上は先読みしない）、利用者が上へ動かした後は`NeedsOlderPage`を使う。持っている行数では測らない。a471-fill-drawn：畳まれた行だけの頁はほとんど何も描かないので、行の数は画面の埋まり具合を表さない）に満たず、`has_more`が真なら次のページを読み、届くたびにまた確かめ（速いスクロールはページが続く。ページの間に描画と入力へ譲る。畳まれた行だけの頁が届いても止まらず、足りるか`has_more`が偽になるまで続ける）、読み込みが失敗するか、ページが届かず先頭の行も変わらなければ止まり次のスクロールで再び読む（畳まれた行だけの頁は先頭の連続行に合流して行数は増えないが、先頭の行のIDは変わるので止まらない）。最初の表示の後の背景読みは無い（Fill rule：開いた時は1画面が埋まるまで、それ以後はスクロールが決める）。会話の一覧は**最新の行を錨にして下から並べる**（a471-open-newest。全クライアント共通の契約。`BottomAnchoredScroller`が`MessageScroll`の中身で、`IScrollInfo`を持つ）：見ている位置は「最新の端」か「ある1行とその上端の距離」のどちらかの錨で、配置のたびにその錨の位置へ置く。スクロールの指示も追いかけのアニメーションも使わない。会話を開く・新しい行・送った吹き出し・再取得・窓の戻り・過去ページが上に足される・行が伸びる、のどれも、最新の端に錨がある時はそのまま最新が見え、1行に錨がある時は見ている行が動かない。錨が動くのは利用者自身の操作（ホイール・バー・キー）だけで、最新の端まで戻れば最新を追う状態に戻る。`Workspace.ScrollToBottom(true)`（開く・送る）と「最新へ」は`FollowNewest`、引用ジャンプは`Reveal`（その行を中央の錨にする）、読み返し中の新着は`ScrollToBottom(false)`が「新着メッセージ」の帯を出す。スクロールバーには通常の上端基準の位置を見せるので、`HistoryPaging.NeedsOlderPage`は`VerticalOffset`をそのまま使える。止まった後の上向きの速度は0として扱う（0.5秒）。`OlderRowsAdding`／`OlderRowsAdded`は共通Coreに残るが、Windowsは使わない（錨が位置を保つ）。描く行は新しい側の`MessageWindow.Step`行（5行）だけ（F5。1000行の頁を全部組むと開くのに数秒止まった）：`MainWindow`の`MessageList`は`Workspace.Messages`そのものでなく、その末尾を参照で映す`MessageWindow`を見る。先読みは、持っているが描いていない行（`HasHidden`）があれば1歩ずつ（`Grow`）描き、無くなってからサーバーへ古いページを頼む（判断の式は上と同じ。ページの大きさ`limit=1000`は変えない）。引用ジャンプは先に`Include`で対象の行を描く。会話の上に「以前のメッセージを読む」ボタンは置かない（Mac・Webと同じ。読む入口はスクロールの先読みだけで、失敗は`ConnectionError`に出て、再接続かスクロールで続ける）。
- 下に届いた行の追従（a471-scroll-smooth → a471-open-newest で置き換え）：最新の端に錨がある間は、届いた行は同じ配置で最新が見える。`DispatcherTimer`による追いかけのアニメーションと`MainWindow.FollowEnd`・`StopFollowing`・`ScrollToBottomNow`は廃止した（上の「最新の行を錨にして下から並べる」を参照）。
- 再接続しても読んでいる場所を保つ（a471-scroll-jump。トロニー経由のオーナー指摘）：`Workspace.ConnectAsync`は、会話を開いていて接続先が今と同じ（`api.Origin`が同じ）なら、開いている会話・持っている行・`HasMore`・送信の仮表示（`pendingSends`）・返信先・メンバー一覧を消さず、`selection`だけ新しい接続につなぎ直す。最後のロスター読み込みが、いつもの取り直しと同じ併合（`RefreshMessagesAsync`＝和集合、10件を超える分は`after`で補う）で新しい行を足すので、見ている行は動かない。会話を開いていない時と別のサーバーへつなぐ時は、これまでどおり空から始める。会話を選び直す・送る時は別の経路で、そこで初めて入れ替わる。再接続の間は`StartupHost`の「開いています」ページが窓を覆うが、会話は後ろにそのまま残る。
- 機械席のthinking（a471-thinking-full。契約は[machine-stream.md](architecture/modules/conversation/machine-stream.md)「Thinking is always shown whole」、仕様は全クライアント共通）：`view: "thinking"`で出す（`display`が`show`、文がある）行は、`machine_event.text`の全文を、行数の制限も省略も高さの上限も無く折り返して描く。a471-thinking-bubble（契約は同じ文書の「Thinking is drawn as a bubble」）で、描く入れ物は回答の吹き出しと同じ受信の吹き出しになった：`MessageCard.Render`が`Timeline.IsThinkingBubble`（共通Core）の行を、`machine_event.text`を本文にした普通の受信の吹き出しとして作り、文字は薄く斜め（`UpdateRow`が`Source`のあとに`Document`へ当てる）。1行に吹き出し1つ、順序と時刻は行のまま。操作はコピーだけ（アイコンもコピーのみ。返信・引用して返信・転送は`IsQuotable`が行をそのまま読むので出ない）。コピーは行の`text`全文。1行の`message`は畳んだ行と一覧の要約だけに使う。文の無い`thinking (no text)`は畳んだ1行のまま（`MachineEntry`）。
- 機械席のターンの答え（a471-tune-answer。契約は[machine-stream.md](architecture/modules/conversation/machine-stream.md)「Turn answer bubble」、仕様は全クライアント共通）：`machine_event`の`view`が`words`で`bubble: true`の行（本体が付ける、終わったターンの最後の発言）だけを、`MessageCard.Render`が通常の受信メッセージの吹き出し（`BuildRow`・`UpdateRow`、保存済みメッセージと同じ`MarkdownView`なので`**`は生で出ない。本文は行の`text`）で描く。それ以外の`words`は今まで通り`MachineEntry`の吹き出しの無い文章。どれが最後かはアプリが決めず、`Bubble`だけを読む。印はターンの終わりに同じidの行へ後から付くので、カードは行のidに「吹き出しか」を足した形で作り直す。コピーは行の本文（`text`）を使う。返信・引用して返信・転送・コピーは、`bubble: true`の行だけ通常の吹き出しと同じに出す（a471-reply-forward。Coreの`Timeline.IsQuotable`／`IsForwardable`、文は`QuoteText`。`UpdateRow`のアイコン表示は描画用の写し（`machine_event`を外したもの）でなく、届いた行`Message`で判定し、転送シートの抜粋も`QuoteText`）。印の無い`words`・thinking・道具・カードは何も出さない。
- 相関図の窓はWindowsの状態を何も保存しない。描画中の図はWorkGraphModelだけが持ち、窓を閉じたら捨てる。窓を閉じるか最小化している間は新着を受け取らず、開き直すと新しいsnapshotを今の図と突き合わせて動かす。接続が替わる（ログインし直し・接続先の変更）と、その接続の新着へ取り直す。窓は描いている図の接続先（`WorkGraphWindow.Origin`）を持つ。同じ接続先へのつなぎ直しは図を残して新しいsnapshotと突き合わせ、別の接続先になったら図を捨てて空の図から始め、その接続先の最初のsnapshotで埋まる。接続先の違う図のメンバーを押しても会話は開かず、その時点で図を捨てて今の接続先の新着へ取り直す。
- 決裁箱の窓（[決裁箱拡張 screen-spec](architecture/modules/approval-box-extension/screen-spec.md)、a183、[client-v0.5](architecture/modules/approval-box-extension/client-v0.5.md)）。BellTeamの決裁箱は**Approval Boxのクライアント**（トロニーの裁定 2026-11-24）：窓はポート`IApprovalSource`（状態・決裁の一覧・答え・保留・添付・更新・つなぎ直し）だけを見て、`/v1`も`/pc/v1`も名指さない。ポートの後ろは1つだけ：`ClientApprovalSource`が、Indivilia（Approval Box）のパッケージ`Kitepon.ApprovalBox.Client`の`ApprovalBoxClient`（0.1.3、`windows/packages-approval-box`（専用のソース。同じフォルダだとNuGetが1つのソースにまとめてしまうので分ける）にsha256 `9a640e71…1163`で固定。契約はkitepon/approval-box-appsの`docs/client-component.md`）を包む。道の選びも`/v1`のアダプタ（一覧・答え・保留・添付・SSE・状態・バックオフ）もpc/1核も、パッケージが持つ：`GET /v1/auth/config`の`peer_channel`を起動時・つなぎ直しのたび・サインインのあとに読み、`true`ならpc/1核、`false`か項目なしなら`/v1`。BellTeamが渡すのは、`Join`（`ChildJoinOptions`＝この端末が決裁箱へ子の端末として入る。パッケージ0.5.4。`PassProvider`は渡さない）、`Transport`（試験用）、`Peer`（`DpapiPeerStorage`＝端末鍵・履歴・画像をDPAPIで封じる）。`Join`は、状態の置き場`approval-box-child`（BellTeamのlogin-billingの置き場・端末の履歴とは別）、audience（BellTeamのGoogle・Appleのclient id）、GoogleのDesktopクライアント、AppleのServices IDと戻りページ、ブラウザーの開き方（既定はシステムブラウザー）を持つ。パッケージの`Decision`（出どころの規則なし、`Source`は生）は`ClientApprovalSource`が画面の`ViewDecision`に写し、`ClientState`は画面の`RuntimeState`に（Joining＝Connecting、Reconnecting＝Retrying、NeedsApproval・Waiting＝NeedsAdmission、UpdateRequired＝この版では使えない）、`AnswerResult`は画面の`SendOutcome`の言葉に（Accepted＝ok、Conflict＝refused:stale_version、AlreadyDecided＝refused:already_decided、Unknown＝unknown、Refused＝refused:コード、Gone、NoSession）写す。答えの本文は`version`と`Idempotency-Key`つきで、無い項目は送らない（サーバーのスキーマはnullを400で拒む）。pc/1核は`peer_channel`が`false`の間は作られず、動かない。端末の部品を入れる環境変数`BELLTEAM_APPROVAL_BOX_DEVICE`は無くなった。サインインは窓の子参加（上の「決裁箱の窓の子参加」）で、BellTeamのサインインとは別、購入はしない。参加が済むと（`joined`）`Start`でパッケージが`peer_channel`を読む。BellTeamのサーバーに引くのは2つだけ：決裁ごとの工程のつながり（`GET /api/approvals/by-decision?id=`、IDと状態だけ。`ApprovalLinks`が60秒の新しさで読み、404は「この決裁に合う工程は、工程表に見つかっていません」（エンジンの答えとして覚え、30秒おきに聞き直す。読む前と読めなかった時は「工程表につなげています」のまま）、読めない時はバッジなし）と、1本の「工程表との連携」（`GET /api/approvals/connection`・`POST /connect`・`DELETE /connect`・`DELETE /connection`）。BellTeamのサーバーの`/api/approvals`の一覧・summary・events・答え・保留・添付は、新しい版は呼ばない（無くなっても失敗の画面は出さない）。出どころ（BellTeam／外部／不明）はクライアントで決める（`ApprovalOriginRule`、4規則）。言葉・札・つながり・数え方（`Approvals.SummaryOf`）・答えの確認文はCoreの`Approvals`が決める。窓は`ApprovalsHub`を使い、保存はしない。ソースの変更は、画面へ最大500ミリ秒に1回まとめて知らせる（最初の1回はすぐ、残りは最新の状態を読む1回。起動時は`Last-Event-ID`なしで口座の履歴全体がイベントで再生され、イベント1件ごとに画面を作り直すと本線を塞ぐため。abx-v1-replay-desktop）。入口は左メニュー一番上の固定の行（数・急ぎは稲妻、0の時は「待っている決裁はありません」）で、数は出どころの絞り込みに関係なく全部。一覧は待ち／保留／済み、出どころは既定「すべて」で何も隠さず、絞った間は「外部の決裁 N件を隠しています。」を出す。答えは選ぶ→その場の確認→答える：確認の「答える」だけがソースへ送り（Returnだけでは送らない）、送信中は「答えを送っています…」。版が変わっていれば（409）決裁を最新に差し替えて「内容が直されました。もう一度確かめてください。」（入力は残し、自動では答えない）、届いたかは届きました／会話に戻ると届きます。保留・保留を戻すも1回送り、失敗はその下に一行。状態は一覧の上の1枚の帯で、決裁は消さない：つながっていない＝子参加の画面（窓全体。「決裁箱につなぎます」…）、契約（`/v1`の402、`/me`の`plan`が`expired`）＝「Approval Boxの契約が必要です。契約はApproval Boxのアプリで行います。」と「確かめ直す」（価格・購入・レシートは出さない）、親に外された（401）＝「決裁箱で、この端末のつなぎが外されました。」を未接続の画面の上に（鍵とサインインはパッケージが消す）、通信・5xx・429＝前の画面のまま「つなぎ直しています」と「今すぐ試す」（1, 2, 4 … 60秒、上限なし）。「工程表との連携」は、ツールバーのボタンで列の代わりに開く小さなパネル：状態を`GET /api/approvals/connection`で読み、「決裁箱につなぐ」はモジュールが返したhttpsの同意ページをブラウザで開いて待ち、つながっている間は「つなぎを外す」（二段）。一覧の前提ではない。添付は一覧にサムネイルだけ（png/jpeg/gif/webpで、大きさとsha256が本文と合うものだけ描く）。画面に決裁・Bot・工程のIDは出さない。工程表の詳細（Owner（lane approval-box）の札）の「決裁を開く」でこの窓がその決裁の詳細を開く（`by-task`は決裁IDと状態だけを返し、題名は無くてもよい）。最小幅は1000（3列を保つ）。
- 決裁箱の答え（ab-win、2026-12-06）：選択肢・コメント・添付を1回の答えで送る（Kitepon.ApprovalBox.Client 0.9.0、SHA-256 f532ac2f…03e3）。`IApprovalSource.AnswerAsync(…, attachmentIds)`が`option_id`＋`text`＋`attachment_ids`を運び、添付は答えの下書きとして`UploadDraftAsync`／`DeleteDraftAsync`で決裁箱側に置く（1つ20MB、画像と文書だけ。拒否は`refused:too_large`・`refused:unsupported_type`として画面に出す）。選択肢の横に書いたコメントは、選んだ選択肢と一緒に送る。BellTeamの拡張部品（デルタ #3470）の経路は通らない。
- 決裁箱の秘密入力（t03b、2026-12-16、Kitepon.ApprovalBox.Client 0.10.0、SHA-256 dfcc3d97…758d）：`ViewDecision.IsSecret`（部品の`Decision.IsSecret`）のカードは選択肢の代わりに、伏せ字の入力欄（表示の切替つき）・「答える」・「入力しない」を出す。値は`IApprovalSource.AnswerSecretAsync(id, secret)`で1回だけ送り（`null`は入力しない）、入力欄は結果にかかわらず送信の直前に空にする。値はこの画面のメモリ以外のどこにも置かず、ログにも出さない。答え済みの行は「秘密を送りました」（`SecretSubmitted`）。ピア経路は`refused:secret_unsupported`を返し、画面は「送れませんでした」を出す。
- 工程表の窓（[lattice screen-spec](architecture/modules/lattice/screen-spec.md)）はWindowsの状態を何も保存しない。一覧は`LatticeWindow`、開いた1枚の最後のsnapshotと接続は`LatticeChartFeed`だけが持ち、窓を閉じる・最小化する・一覧へ戻ると読むのを止める。接続先が替わると一覧から始め直す。画面の文字と読み上げに`projectId`・Bot ID・符号・パスを出さない（工程表の名前は`LatticeChart.ChartName`）。王冠と「統括」は`coordinator: true`の工程表だけ。名簿にない担当は「?」と「名簿にないメンバー」で、会話を開くは押せない。担当は[lattice README](architecture/modules/lattice/README.md)の「Owner on screen」どおり`LatticeChart.Owner`一つで決める（レーン・接続の欄・詳細が同じ規則）。書かれたlaneの文字は頭文字の顔と文字だけで、メンバーの後ろに自分のレーンを持ち、左の列に出ず、会話を開けない。札の本文は状態の行・題（2行まで）・一行の注記を縦に積み、注記は題に重ならない。ツリー／担当／過去ログと、接続の欄を開いているか（既定は閉じる。Owner 2026-11-14）は、アプリを開いている間だけ覚え（保存しない）。進み具合の分数（上の帯の輪・ツリーの工程表とまとまりの完了数）は`counted`の工程だけで数える（終わりきっていない木の工程すべて、描かない工程も含む。終わりきった木はどこにも数えない。`counted`が無い古い子では archived でない工程。Owner 2026-11-14、a96。[lattice README](architecture/modules/lattice/README.md)のProjection rules）。作業中・接続・ブロックの数は変わらない（接続＝終わりきっていない木の工程が持つ、開いている接続の数）。工程へ移動・前後の工程は描かれていない工程でも詳細を開く。producerの予約値`owner`は指揮官で、窓が各snapshotへ載せたOwnerのプロフィール（Workspace.Ownerの名前と`/api/owner/avatar`、読めるまでは「指揮官」と頭文字）で描き、自分のレーンを持ち、左の列に出ず、会話を開けない、詳細・強調・選んだ工程の位置は切り替えても残る。Ownerの札（producerが`owner`）の詳細は、開いた時に一度だけ決裁箱拡張へ`GET /api/approvals/by-task`を聞き（snapshotごとには聞かない）、200 `{decisionId, status, title}`なら終了条件の下に「決裁」と題（待ち／保留／回答済み／取り下げ）を出す。404・401・503・通信・形違いは何も出さず読み直さない（次に詳細を開くとまた聞く）。決裁のIDは出さない。決裁を開くは、決裁箱の窓（a183）をその決裁の詳細で開く（R3、screen-specの「詳細 of an Owner-lane card」）。接続の欄（a161）は札の`connections`（開いているものだけ。`waits[]`・辺は使わない）だけから作り、古い順に並べる。行は単独で読める形（接続している工程と担当・理由の一行→種類の文）。task＝ほかの工程表の工程（「この工程の完了が条件になっています」→題→工程表→つくっている人と状態、会話を開く・工程へ移動）、schedule＝「予定の結果が条件になっています」（ボタンなし）、priority＝「◯◯が、着手できるようになったらすぐ動きたいと伝えています」（工程へ移動だけ）。ほかの工程表の工程（snapshotの`externals[]`）は文字だけで描き（題、無ければ「ほかの工程表の工程」と「<工程表の名前、無ければほかの工程表>の工程表」、読めていない状態は「読めていません」）、接続は担当にもツリーにも線を引かず、欄と札の「接続 N」だけに出す。その工程へ移動はその工程表をその工程の詳細で開く（ブロック一覧の行と同じ`LatticeWindow.OpenCard`）。詳細の前の工程・次の工程は同じ工程表の辺だけで、次の工程は取り下げた工程を出さない（続きではない。a185、Webと同じ。前の工程は変えない）。次の工程の同じ見出しの下、辺の続きのあとに、札の`waiters[]`（ほかの工程表で、この札の完了を接続で待つ工程。Tronie 2026-11-28。`ref`は`externals[]`の項目。無い・空なら何も出さない旧本体）を古い順に並べる（Neon版のCore `LatticeChart.Detail`の`Waiting`、#2826。取り下げた工程は出さない）。行は題・「<工程表の名前>の工程表」・つくっている人と状態・理由の一行で、読み上げは「次の工程：「題」（工程表）、状態」。辺・線・接続の札・数には入れず、押すとその工程表をその工程で開く（`LatticeWindow.OpenCard`）。前工程の辺の札は「前工程：◯◯」（◯◯＝辺の始まりの工程の担当、無ければ担当なし）。強調は札と、その担当の接続（担当・つくっている人・優先接続を伝えた人）だけを残し、辺は両端のどちらかが担当の札なら残す。画面の状態遷移は[lattice screen-spec](architecture/modules/lattice/screen-spec.md)の状態図に従う。最古ゴール（Owner 2026-12-19、a3）：Coreの`LatticeSnapshot.Focus`（`{PlanKey, GoalCardIds, CardIds}`。線は`snapshot.focus`のまま、無い・null・`goalCardIds`が無い古い本体は印なし／木だけ）を`LatticeChart.Oldest`が札ごとに goal／tree／なしへ分け、ツリー・担当の札（`LatticeLook.MarkOldest`）に橙の太い枠と上辺の「◆ 最古ゴール」（goalだけ）／「最古ゴールの木」を描き（ツリーの札は一行なので、文は札の上の行間に持ち上げて題に重ねない）、読み上げの先頭に同じ文を付ける。両端が木の中の辺は橙の太線。色だけにしない。動きを減らす設定（Windowsのアニメーション効果オフ）では粒・回転・脈・花を出さない。ブロック一覧（`LatticeStopsPage`）は開いている間だけ読み、読めている間はタイマーで読まない。外すの答え（行の消去・理由・後で）は行ごとに出し、次の外すまで残す。消える行は200 msで薄れる（動きを減らす設定では即座）。色はライトだけ（アプリ全体と同じ）。工程表の設定（[lattice screen-spec](architecture/modules/lattice/screen-spec.md#工程表の設定)、Linux・Appleと同じ入口と文）：上の帯の歯車（読み上げ名「工程表の設定」、ツリー・担当・過去ログのどれでも、図が読めない時も出る）が工程表の上に1枚のシート「工程表の設定」を開く（背景は暗くし、タブはシートの中を回る）。工程表の名前、スイッチ「1分ごとの催促」（読み込み中・保存中は押せない）、値の「オン／オフ／未確認」、補足の文、状態の行。開いた時と再接続のたび（ライブに戻った時）に `GET /api/lattice/charts/{id}/reminders` で保存値を読み、スイッチを押すと値を決めた1回の `PUT`（本文は `{enabled}` だけ）を送り、サーバーが返した値を出す。応答は schema `bellteam.lattice-reminders.v1`・同じprojectId・真偽値だけを受ける。PUTが失敗したら「設定を保存できませんでした。」を出し、書き直さずにGETで本体の値を確かめ直す（不確かな書き込みの突き合わせ）。読めない時は最後に確かめた値を残し、理由と「再試行します。」を出して 1, 2, 4 … 30秒で読み続け（上限なし）、「読み直す」で待ちを直ちに終える。route全体の404（`NOT_FOUND`）は「このサーバーでは催促の設定を変更できません。」で、工程表は使えるまま・再試行しない。工程表の404（`LATTICE_CHART_NOT_FOUND`）は「この工程表は見つかりません。」と「一覧へ戻る」。401などはサインインの文、403（コード付き）は権限の文と「読み直す」。閉じる（ボタン・Esc）はどの状態でも効き、同じ工程表に戻る。工程表を離れる・窓を隠す・接続先が替わるとシートは閉じ、要求も捨てる。一覧の催促バッジ（chart-nudge-badge-windows、オーナー 2026-11-27）：`GET /api/lattice/charts`の各行の`reminders`（Coreの`LatticeChartSummary.Reminders`→`LatticeListItem.Reminders`。スナップショットとSSEには無く、一覧を読み直した時に変わる）が`true`の工程表の札（ピン留めも「すべての工程表」も）に、`LatticeWindow.ListCard`が「接続 N」の左へ「催促」の札（鈴の絵と文字、紫の字と12%の紫の地、左右9・上下4、接続との間6px、12pt太字。Apple版 ラピの基準、トロニー承認 2026-11-27）を出す。`false`と項目なしは出さない。札の読み上げは「、催促オン」。確認は`--render-lattice list-nudge`。
- メンバーを開くと`MainWindow.OpenFromWorkGraphAsync`が、通知と同じ会話の開き方（`OpenConversationAsync`）で本体の窓の会話を開く。相関図の窓は残る。
- 分身の名前（clone-chat.md「Speaker name」）：サーバーが組んだ日本語の名前は描かず、Coreがメンバー一覧の名前と席の番号からアプリの言語で組む（`CloneChat.Sender`＝会話・ルーム・受けたBot間連絡の行、`CloneChat.Marked`＝引用と転送の`clone`の印、`MessageNotification.FromRecent`＝ルームの通知）。一覧に無いメンバーで行に素の名前も無ければサーバーの名前のまま（既知の限界）。状態は持たない。
- メンバーの状態の行（W-MAC 17）：Coreは`/api/bots`の`seatLaunch`・`configurationApplication`と`messages`の`seat`を、型の違う値を「無し」として読む（`MemberState.cs`）。画面は、サイドバーの行と会話の上端に赤い「端末で起動できません：…」、メンバー編集の「AI」の最後に状態の印付きの1行、時刻の前の「分身」の札を出す。モデル候補は`display_name`（空ならid）を見せ、選ぶ値と保存する値はid。再起動は1回だけ送り、待ちは180秒。新しい状態の保存は無い。
- 設定の作り直し（W-MAC 20、Mac #1114。正本は[設定の導線](architecture/modules/apple/settings-user-flow.md)）：項目・題名・順・旧来の一行はCoreの`SettingsPages`、各項目のいまの状態の一行と札（灰・緑・紫・橙）と要対応はCoreの`SettingsSummary`（認証の段階は`AuthenticationProgress`、決まりの読み分けは`UserRules.cs`。`SECTION <topic>`の見出しの下に`RULE <id>`を札の題として並べ、`; KEYWORD:`で続く節と`EXCEPT`も別の節に分け、全ての節を札つきで出す。`NEVER`は赤、`EXCEPT`は橙）が決める。`SettingsWindow`は設定を開いた時と主窓が前面に戻った時に全項目を読み（AIの認証は`GET /api/harness-auth`・`/api/accounts`・各AIの状態、ほかは`/api/settings`・`/api/models`・`/api/user-rules`・`/api/ai-control`・`/api/updates`・`/api/terminals`）、読み終えるたびに左の行・要対応の帯・開いているページの先頭を描き直す。Updateの新着（`UpdatesChanged`）と端末の一覧の変化でも描き直す。要対応の行はその項目へ、AIの認証はそのAI・スロットのログインの窓へ直接行く。通知は、Windowsが端末の登録をせず起動中だけ通知するので、Macの4状態のうち「届きます」「未登録」（と登録の失敗）だけを使う。「利用と課金」はアプリ内で購読を売らないので旧来のWindowsの一行のまま。接続先を変える前に確認を出す。「このアプリについて」は版だけ。
- AI Authentication & Switch reads one exact account snapshot for all harnesses. Each slot displays each scope and its recovery date/time in the device time zone, or a localized unknown time. Reflect Reset confirms the harness and slot and sends the observed scope/ID pairs unchanged, once. The result is shown before the accounts are read again. A failed read offers a read retry. The [HTTP contract](architecture/modules/integration/README.md#account-limit-reset) owns the scopes and reset semantics.
- AIのCLIの導入状態（a451。契約は[harness-cli](architecture/modules/usage/harness-cli.md)、サーバーはミカ）：Coreは`GET /api/harness-auth`の各項目の追加項目`install`を`HarnessCliInstall`として読み（無い本体は`null`＝動かせるものとして扱う）、`GET|POST /api/harness-auth/:id/install`（`HarnessAuthenticationApi.InstallStatusAsync`・`InstallAsync`）と`POST /api/setup/install`（`SetupApi.InstallAsync`。契約の「onboarding」はこの`/api/setup`）を呼ぶ。文（`message`）と状態はサーバーのまま出し、アプリは判断しない。`state`が`not_installed`・`failed`のAIだけを`SettingsSummary.Ai`が「<AI>がまだ入っていません」「<AI>を入れられませんでした」で要対応に数え（`installing`は自分で進むので、`checking`・`installed`は更新の失敗があっても数えない。Claudeは2アカウントでも1回。トロニー裁定 2026-11-19）、行は`HarnessRowState.FromInstall`で「最新版を入れる」を出す。ログインの操作は`installed`の時だけ出す。
- Gemini Webの行（gw06b/c/e、バグ bug-gemini-web-auth-status-404-20261220）：`GET /api/harness-auth`の行が`login {state: ready|login_required, notice}`を持つ時（Coreの`HarnessAuthenticationOption.Login`／`Inline`）、状態はその行だけから決める（`AuthenticationProgress.FromLogin`：ready＝認証済み、login_required＝ログインが必要＋noticeの文、知らない値＝確認できません）。`GET /api/harness-auth/gemini-web`は呼ばず（契約で404）、インストール状態も読まず、ログイン画面へ入る道（行の押下・要対応の経路）も無い。`login`の無い行は従来どおり。
- 利用と課金（a485。Windowsでは何も売らない。a336・a360のStripeの購入入口`PurchaseEntry`は廃止）：ページは案内文の下に、買う場所を言う文（「Windowsでは購入できません。iPhone・iPad・MacのBellTeamアプリで購入し、その端末からこのサーバーにログインしてください。Androidはまだ購入できません。」）と、サーバーの`GET /api/subscription`の状態行（Coreの`SubscriptionText.StateLines`。有効期限・無料期間）だけを出す。読めなければ理由を帯に出す。購入・購読の管理・解約のボタンは無い。Coreの`SubscriptionApi`・`SubscriptionText`はLinux・Androidの画面が使うので残る（その撤去は各画面の担当）。
- サーバーへのログインは無い（a540、オーナー2026-11-23）：ホーム部品（`HomeConnect`・ホームのセッション一覧・サーバーのトークン）はWindowsから外した。サーバーにつなぐのは接続先のアドレスだけで、Cloudflare Access配下の接続先だけがWebログイン（`LoginView`・`AccessLoginView`）を使う。Coreの`LoginApi`・`LoginFlow`・`ISessionTokenStore`・`HomeSessions`はLinuxの流用元として残る（Windowsは呼ばない）。
- 最初の画面・サインインの入口は次の1項のとおり（a540）：入口の専用画面（`SignInView`）は無く、アカウントのカードがその役を持つ。
- **最初の画面（first-screen-parent-approval。オーナー2026-11-24：親に承認してもらう手順を、最初の画面でわかりやすく見せる。決裁箱0.2.2が手本）**：承認されていない端末（`AccountStore.Paid`が無い）は、`AccountGateView`が`FirstScreenView`を出す。サインイン前：アプリ名「BellTeam」、1行の目的（`LocalFormText.Purpose`）、オーナーの文`LocalFormText.FirstSignInChildOnly`（親になれない端末だけの文。Windows・Linux。オーナー2026-11-24、F5で改訂（MacはQRを読めないため参加コードの貼り付けを案内）：「本アプリケーションを使用するには、iPhone、iPad、Androidの購読済みの端末でサインイン後に表示されるQRコードを読み取るか、Macの購読済みのアプリにサインイン後に表示される参加コードを貼り付けて、承認してください。」。iPhone・Mac・Androidは従来の`FirstSignIn`）、「Appleでサインイン」（黒、先）と「Googleでサインイン」（既存の`SignInText`）。押すとブラウザーでサインインし（待つ間は「ブラウザーでサインインしています…」と「やめる」だけ。タブを閉じてもアプリには何も届かないため）、サインインできたら：「使っている端末の承認を待っています」（`WaitingTitle`）、QR（ライブラリのJoinリンク、280px）、「H:mm まで有効」（`ValidUntil`、回るスピナー）、オーナーのQRの文`LocalFormText.Qr`、Windowsだけのファイアウォールの案内、「やめる」。AppleのサインインはQRの前に1回だけ（決裁箱の「2回出る」は避ける）。購入はWindowsに無く、「この端末を親にする」も出さない（鍵穴なし）。承認され期間が分かったら、従来のカード（サーバーにつなぐ）に切り替わる。設定の「利用と課金」は従来のまま。
- 決裁箱の窓の子参加（abx-child-join、[child-join.md](architecture/modules/approval-box-extension/child-join.md)、Ownerの裁定 2026-11-24）：BellTeamの決裁箱の窓は、OwnerのApproval Boxの**子の端末**としてつながる（iPad・Macと同じ。親にはならず、他の端末を足さず、購入しない）。窓はポート`IChildJoin`（Approval Box部品の`joinState`と`requestJoin`・`cancelJoin`・`leave`＝`JoinAsync(provider)`・`CancelJoin`・`LeaveAsync`）だけを見て、`signIn/signOut`は持たない。`ApprovalsHub.Join`があるとき、窓はつながるまで`ChildJoinView`（1つの画面）を出し、一覧の列は出さない：`NotJoined`＝題「決裁箱につなぎます」・「この端末を、あなたの決裁箱に子の端末として追加します。」・最初の画面と同じサインイン（`LocalFormText.FirstSignInChildOnly`、Apple・Google）、サインイン中＝`SignInText.Waiting`とやめる、`Waiting`＝題「決裁箱の承認を待っています」・QR（ライブラリの参加リンク、ラベル「決裁箱につなぐQRコード」）・「H:mm まで有効」・参加コード（login-billing 0.25、Ownerの裁定 2026-11-27：QRのすぐ下＝640pxの窓でもスクロールなしで見える位置に、選べる読み取り専用の文字と「コードをコピー」を1行で。その下にQRの文（`LocalFormText.Qr`）、貼り付け欄は見本文字を1回だけ出す枠線つきの欄。部品の`JoinState.Code`＝決裁箱のアプリ宛て（`parentAppId`）に作った参加リンクで、中に本人の証明が入るのでコピー以外へは出さない。ライブラリがコードを渡さない時（鍵つきの要求。Windowsは常にこれ）は、QRのすぐ下に「参加コード」（`ChildJoinText.CodeLabel`）のボタンを出し、押した時だけ`BoundCodeAsync`（`IChildJoin.BoundCodeAsync`／本体のQRは`LocalRequest.BoundCodeAsync`）で作ってコピー用の文字と「コードをコピー」に替える（契約1.60・1.70 11.12、Linux・Androidと同じ）。やめる操作はQRを待たせたまま、同じQRの再描画では作ったコードを保つ。文言の`ChildJoinText.CodeLead`・`CodeLabel`・`CopyCode`は仮で、ラピの表が出たら合わせる）・やめる、`Failed`＝「つなげませんでした。もう一度つないでください。」（`other_account`だけ自分の文。ローカルネットワークの3つの原因＝`local_network_denied`・`not_answering`・`unreachable_same_wifi`は、部品の`JoinState.Words`（ライブラリの文をそのまま）を出す。コードは出さない）・もう一度つなぐ、親に外された（`notJoined(removed)`、サインインも鍵も消えた出直し）＝「決裁箱で、この端末のつなぎが外されました。」を未接続の画面の上に出し、操作はApple・Googleのボタン。サインイン中は`signingIn(provider)`（`requestJoin(provider)`は`apple`か`google`を取る）。つながったあと（`Joined`）は通常の決裁箱で、「工程表との連携」の窓に1行目「決裁箱につながっています」と「つなぎを外す」（外す／やめる）、2行目に「AIの許可待ちを決裁箱へ送る」。部品の`joining`・`reconnecting`・`notEntitled`・`updateRequired`は一覧の上の1枚の帯（つないでいます…／つなぎ直しています＋今すぐ試す／Approval Boxの契約が必要です…＋確かめ直す／この版では、決裁箱をまだ使えません…＋今すぐ試す）。言葉はCoreの`ChildJoinText`。部品（.NET 0.8.4。参加のポートは従来どおり。0.8.0が0.7.0を置き換えたときの変更：登録に端末が無い時（`needsApproval`・`not_verified`）、peer経路の部品がQRなしで`device.offer`を送り、親の`device.admitted`で入る＝端末の持ち込み（device carry、peer-channel契約0.8.1）。親は`approver`の端末が30秒待ってから自分で作る。持ち込みの無いサーバーは0.5.3の承認待ち画面のまま。公開メンバーの追加は無く、窓の側の呼び出しは変わらない。0.7.0は0.6.2を置き換え：ライブラリ0.26.0（契約1.63）を固定で要り、子の参加が付いたか（`joined`）はライブラリの結果`LocalOutcome {joined, add, paid, refused}`（`take`・`AwaitOutcomeAsync`）を部品が読む。購入の証明の拒否は部品の中で扱われ例外にならない。Windowsは`not_this_app`・`product_unknown`などを自分で読み替えず、`JoinState`だけを見る（Tronieの裁定 2026-11-27）。「同じWi-Fi」の文は0.6.2で「同じネットワーク（同じLAN）」になった（オーナー2026-11-24：有線のPCも含むためWi-Fiという表現は誤り）。0.6.1は、親の返事の購入の証明を断っても、追加が付いていれば子の追加を送る修理＝rule 1.57）を入れた：`ApprovalBoxDevice.Attach`が`ClientChildJoin`（`IChildJoin`の実装）を`ApprovalsHub.SetJoin`で渡す。旧サインイン（`ApprovalBoxAccount`・`lbq1`のハンドオフ・`PassProvider`・窓の「Approval Boxにサインイン」）は無くなった。出荷はNayutaの「Approval Boxは完成」のあとに1つの版で行う。
- 最初の画面（a540、7d。ライブラリのC#デスクトップ部品`Kitepon.LoginBilling.Desktop`（契約1.66）。Windowsはログインの部品を0.31.2に上げた（契約1.73、画面の配置の正本は[screen-placement.md](https://github.com/kitepon/login-billing/blob/v0.31.2/docs/screen-placement.md)。Windowsは親になれないので、最初の画面は子の道だけ：親のボタンも、Layer 1の親の警告も、設定・復旧の操作も置かない。AppleとGoogleの2つを並べ、押すと`MakeRequestAsync`を1回だけ呼び、QRの横に読み取りの案内の一文とコピーできるコードを出す。サインインの待ちと貼り付けの確認の間はスピナーを出し、押したボタンの結果の文はそのボタンのすぐ下、同じカードの中に出す。0.31.0・0.31.1・0.31.2のデスクトップ部品は版の数字だけの変更（0.31.2はAndroid側の同じ提供元の子の受け入れの修理で、契約A1で全製品の版をそろえた）。オーナー：PCは親にならない。`RecoverParentAsync`・`AnswerReplacementCodeAsync`・`handOver`・`KeyholeClient.StartAsync`が消え、Windowsは使っていない）。決裁箱の子クライアント0.8.4はDesktop 0.30.3以上を要る（固定ではない）。版と公開パッケージのSHA-256は2つとも上の設定に置く。版と公開パッケージのSHA-256は [NuGet 設定](../windows/nuget.config) に置く。機種変更時も、購読済み端末で最初の画面のQRを承認したあと、本体が公開している認証方式で元の接続先につなぐ。以下の0.24.1の記述は経緯：0.24.1は鍵穴サーバー部のSEC-113の修理（契約1.59：ブラウザーのadmitは、そのブラウザー自身の同意つきだけ。0.24.0のlbw1 QRは使えない）で、Windowsは鍵穴を持たないので呼び出しは変わらない。決裁箱の部品0.5.4がこの版を固定で要った。0.24.0は、承認された子の端末の店の証明をホストが断っても、親が`device_refused`を出さなくする（0.5.2の既知の穴が消えた。契約1.57・1.58）。0.23.1はWindowsの昇格していないユーザーでCNGの鍵が作れなかった不具合の修理で、子の参加が`add_missing`で終わっていた原因。契約1.53：アプリが読んだQRの文字列を自分で照合しない。Windowsにはカメラも読み取りも無いので切り替える所は無い。契約1.51。QRにはプライベートアドレスが入り、5つ以上ある時は既定ルートのアドレスを先頭にする（Dockerのブリッジなどでも届くアドレスが落ちない））。契約1.40：サインインが残っていない端末では`PaidUntil()`は「なし」を返す。1.46：AppleのサインインをPC自身がブラウザーで行う。1.47・1.48：鍵穴は設定しない（`LocalKeyholes`なし）。`freeAccounts`（1.43）は設定しない。Appleの店の規則は`Sandbox = true`（Coreの`LocalFormIds.AppleAcceptsSandbox`。TestFlight・App Reviewの購入も、購読しているiPhoneの購入として受ける。オーナー裁定 2026-11-24：fox 0.8.6がiPhone 199のTestFlight購入を`sandbox_refused`で断った。Playのライセンス試験の購入に当たる旗はライブラリに無い）。電話側も0.21.1であること（0.21.0以前の電話とは取引が成り立たない））、`windows/nuget.config`のpackages-local）：`StartupRoute.Initial(savedServer, signedIn)`には、受け取った期間がまだ続いている（`AccountStore.Paid`）かを渡し、続いていないか接続先が無ければ`StartupPhase.Account`、続いていて接続先があれば`Checking`。`Account`は`AccountGateView`：カード「BellTeamの購読」（言葉はラピの表そのまま、`LocalFormText`。Mac版が基準で、全OSで同じ）に「QRを出す（Apple）」と「QRを出す（Google）」の2つのボタン（Appleが先、Mac版と同じ。押すまで何も開かない。入口の`SignInView`は無い）、押すと`AccountView.StartAsync(provider)`が`DesktopLocal.MakeRequestAsync(provider)`を呼ぶ（Google：ライブラリがGoogleのサインインをそのブラウザーで行ってから待ち受けを始める。Apple：契約1.46のとおりPC自身がAppleでサインインする。ライブラリがシステムのブラウザーでAppleのサインイン（`appleid.apple.com/auth/authorize`、client_idはBellTeamのServices ID `dev.kitepon.bellbot.signin`）を開き、Appleはライブラリの戻りページ`https://login-billing.kitepon.dev/apple-return`（このServices IDに登録済み）へ返し、ページがトークンだけをPCのループバック（127.0.0.1）へPOSTする。PCがAppleの鍵でそのトークンを確かめ（audienceはServices IDだけ）、そのあとQRと待ち受けを始める。Googleと同じく押すたびにブラウザーが開く。電話はもうPCのAppleのサインインを運ばない）。`LocalRequestView`がQR（読み上げは「確認用のQRコード」）・「スマホの返事を待っています（{時刻}まで）」・ファイアウォールの案内（Windowsだけの追加）・やめるを出す。状態の行は「購読はまだありません。」「購読中です。（{日時}まで）」。購読しているスマホが同じネットワーク（同じLAN）で直接返事を返し、ライブラリの`AwaitPaidAsync`がPC自身で確かめて`LocalPaid`（いつまで）を返すと、`サーバーにつなぐ`が出る（保存済みの接続先があれば`ConnectAsync`、無ければ`ServerSetupView`）。失敗は`LocalFormText.Failure`の表の文（赤）と、もう一度「QRを出す（Google）」で、やめるも同じ。ラピの表との違いは1つだけで、同じネットワーク（同じLAN）につながらない時は契約のとおり「プライベート ネットワーク」にする一文を足す。期間が終わった端末は次の起動で新しいQRになる（自動更新は無い）。`AccountStore`がアプリで1つの`DesktopLocal`を持ち（設定は`LocalFormConfig`：Coreの`LocalFormIds`の公開ID、Appleの根はライブラリの組み込み、受け入れるaudienceはBellTeamのGoogleクライアントID7つとAppleのアプリID（`LocalFormTests`が7つの全部を確かめる）、Desktop Googleクライアントの秘密は公開のビルド設定（サクラの裁定 2026-11-28：インストール型のクライアントの秘密はGoogleも秘密として扱わず、全アプリに入る。認証仲介の鍵ではない）：foxのクローンの`config\google-desktop-oauth.json`（コミットしない。`.gitignore`済み）を`scripts/install-windows.ps1`と`scripts/package-windows-app.ps1`が読み、環境変数`BELLTEAM_GOOGLE_DESKTOP_SECRET`経由でアセンブリのメタデータへ入れ、ログには出さない）、サインインの記録と受け取った期間はライブラリがこのWindowsユーザーの保護された置き場に持つ（アプリのコードは見ない）。`AccountView`は設定の「利用と課金」にも入り、再確認・サインアウト・「アカウントを削除」を持つ。Windowsは購入しない。AppleのIDのiPhoneで承認する道は「QRを出す（Apple）」（上）で、PC自身にAppleのサインインは無い。「アカウントを削除」（Rapiの最終の表、`AccountDeletionText`、店の文だけWindows用）は、決裁箱のサインインと端末データ・通知・Webログイン・`SignOutLocal`・保存した接続先の順に消し、続けて最初の画面と結果を1回出す。サーバーには何も持たないので、サーバーの手順は無い。
- 「アカウントを削除」（a485、App Reviewの要件。置き場と文の正本はラピの[account-deletion.md](architecture/modules/apple/account-deletion.md)）：設定の「利用と課金」の`AccountView`の最後に、区切り線の下の破壊的なボタン「アカウントを削除」を1つ出す（Workerの接続先がある時だけ。サインインしていなくても出す。最初の画面の`AccountGateView`には置かない）。押すと`SettingsWindow.AskDeleteAccount`が`ConfirmationWindow`（題・本文・「削除する」/「やめる」。文はCoreの`AccountDeletionText`で、サブスクの2文だけWindows向け：購入した先の購読の管理から解約）を出し、「削除する」で`MainWindow.DeleteAccountAsync`が次の順に行う：サーバーのセッション終了（`EndHomeSessionAsync`。通信を伴う唯一の手順）→決裁箱（`ApprovalBoxDevice.DeleteLocalDataAsync`＝2つ目のライブラリのsignOutのあと、端末の鍵・レジストリの写し・履歴・添付を厳密に消す）→`home.bin`の記録（`AccountStore.ForgetHome`）→通知の登録→Webログイン（`DesktopAccess`）→ライブラリの`SignOutAsync`（パス・K・印・端末一覧。0.18.9は端末のパスを消し、オフラインでも戻って`SignOutResult`（`Delivered`／`NotDelivered`）を返す。どちらも削除の失敗ではなく、結果は使わない。残る失敗は`pass_store_unavailable`だけで、`ReasonOf`が「処理できませんでした」にする）→保存した接続先→最初の画面（`StartupPhase.Account`）に戻し、結果の題と本文を1回だけ出す（`ShowResult`）。結果は全手順が例外なく戻った時だけ出す。失敗した手順があればそこで止まり、「アカウントの削除を終えられませんでした」と、消せなかった部分と3つの理由のどれか（ネットワークにつながっていません／ログインの運営に届きません／処理できませんでした。`MainWindow.ReasonOf`）、つながる場所でもう一度押すと続きから終えること、を出す（画面は動かさず、あとの手順は進めない。各手順は繰り返しても安全）。文はR2（ミントの読み、ラピ・ポリ確定）で、運営に残るのは止めたパスのランダムな番号と、ほかの端末をすべて止めた時のアカウントの番号と時刻だけで、どちらも最長14日。ほかの端末は止めない。
- 実プロバイダー試験用のブラウザー（a523h、real-path-tests 1.26）：Webサインインは既定でシステムブラウザーを開く。環境変数`BELLTEAM_TEST_CHROME_PROFILE`がディレクトリを指す時だけ、`TestBrowser.Open`がそのディレクトリを`--user-data-dir`にした別のChromeで開く（オーナー自身のプロファイルに触れないため。Chromeが無ければサインインは失敗し、システムブラウザーへは戻らない）。呼び出しは`AccountView.SignInAsync`（BellTeam）、`ApprovalBoxAccount.SignInAsync`（Approval Boxの2つ目）、決裁箱の子のjoin（`ApprovalBoxDevice`の公開コンストラクターが`TestBrowser.Open`を渡す。a540-sim-windows 2026-11-27：これが無くて、子のjoinのGoogleサインインだけオーナーのChromeで開いた）の3か所。
- 購読の関門は無い（a540）：サーバーは課金について何も確かめず、アプリはサーバーの購読状態（`/api/subscription`の`entitlementState`）を読まない。この端末の購読は、上の最初の画面で受け取った期間だけが決める。`SubscriptionApi.PaywalledAsync`・`StartupPhase.Paywall`はCoreにLinuxの流用元として残るが、Windowsの`StartupRoute.AfterConnect`は常に`paywalled`なしで呼ぶ。
- サーバーへのコードログイン（audit-c04-dotnet-login、C-04。契約は[app-sessions.md](architecture/modules/usage/app-sessions.md)の2・4章、Appleの`ServerLogin.swift`と同じ仕様）：`GET /api/session`は`{authenticated, authMode}`だけを返し、ログイン契約の有無は本体の`GET /api/home/session`（`{capability: "login-billing-home/1", bound, enforced}`）が言う。`Workspace.ConnectAsync`は先にこの探索を読み（`HomeLoginApi.ProbeAsync`。404・Accessの拒否・ホームの答えでない応答だけが「ホームではない」＝null、接続の失敗と503は呼び出し元の失敗）、`Login`を探索から作る。未認証でホームなら、持ち主が決まっていない（`bound: false`）本体でトークンを持たない時も、`NeedsLogin`にして「サーバーに入る」へ進む（最初のコードが持ち主を決める）。`StartupPhase.SignIn`は、ホームの本体なら`ServerCodeView`（コード欄・「コードで入る」・「接続先を変更」）、そうでなければ従来の`LoginView`（Access）。`MainWindow.SubmitCodeAsync`が`POST /api/home/login/console {code}`を1回だけ送り（自動再送しない。コードは1回きり）、返ったトークンを`DpapiSessionTokenStore`（`SettingsStore.UserDirectory`の`session-tokens`、サーバーのアドレスごとに1ファイル、DPAPI・現在のユーザー）へ保存して、同じアドレスにつなぎ直す。つなぎ直しの`BellApi`は保存されたトークンを`Authorization: Bearer`で送る（`App.xaml.cs`の`apiFactory`。共有の窓も同じ）。拒否の文は`HomeLoginText.Of`（`LOGIN_CODE_INVALID`・`NOT_OWNER_ACCOUNT`・`AUDIENCE_UNKNOWN`・`SETUP_CODE_REQUIRED`・`LOGIN_RATE_LIMITED`・`SESSION_STORE_UNAVAILABLE`など）。サインインの画面に戻る時（`ShowSignIn`）は、本体が確かに断ったトークンとして消す（503は`NeedsLogin`にならず、トークンを残して再試行）。サインアウトは、窓が`GET /api/home/sessions`で自分の行（`current`）を見つけて`DELETE /api/home/sessions/{id}`を送り（失敗は帯に出す）、トークンを消す。アカウントの削除はすべてのサーバーのトークンも消す。
- ローカル形式の画面（a540、login-billing契約1.36 §10「The local form」。オーナー2026-11-23。画面と言葉。段階1はPR #2428）：サーバーを使わない。参加するのはこのPCとスマホの2台だけで、PCがQR（`makeRequest`）を出し、購読しているスマホが同じネットワーク（同じLAN）で直接返事を返し、PCが`accept`で自分で確かめて「いつまで有効か」を得る。Coreの`LocalFormOutcome`（Paid・NoPurchase・AnotherAccount・SameWifi・PrivateNetwork・Refused・Ended）、`LocalFormText`（言葉。仮の文言）、`LocalForm.NeedsNewRequest`（期間が終わった時・まだ無い時は新しいQR）。`LocalRequestView`（App）はQR画面（`QrView`、待ち時刻、ファイアウォールの確認、やめる）と、終わった試みの文・もう一度のボタンを描くだけで、`MakeRequestAsync`・待受け・`AwaitPaidAsync`は上の`AccountView`がライブラリへつなぐ。Windowsは購入しない。AppleもGoogleもPC自身がブラウザーでサインインし（契約1.46。設定は`LocalConfig.AppleServicesId`と`AppleReturnUrl`、Services IDはaudienceにも入れる）、その後でQRを出す。Appleがエラーを返した時は、そのエラーコードをその場の失敗の文に添える（`signin_failed`の`Detail`。トークン・コード・識別子は出さない）。2台のバージョンが合わない時（`request_invalid`・`other_request`。0.21.1はQRのハッシュと追加のnonceを変えた）は、Coreの`LocalFormText.OutdatedPeer`で「2台とも最新版に更新」と伝える。本人のキャンセルは何も出さず、サインインしていないスマホ（`signin_required`）には専用の1文を出す。ブラウザーのサインインを待つ間は「やめる」を出し続ける（ブラウザーのタブを閉じてもアプリには何も届かないので、これが無いとボタンが全部止まる）。QRは、ライブラリが作るJoinリンク（契約1.49。`LocalConfig.AppId = dev.kitepon.bellbot`、`https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#lbq4:…`。lbq4の本文はfragmentに入るのでどのサーバーにも届かない）で、スマホ自身のカメラがBellTeamを開く（Appleのassociated domain・AndroidのApp Linkは各アプリ側）。`QrView`はこの長い文字列を、1モジュールが整数ピクセル（3以上、全体で約280）の鮮明な四角で描き（実測：299文字のリンクが切り出した画像からOpenCVで読み戻せる）、QRの横にBellTeam自身の文`LocalFormText.Qr`（オーナーの文。契約1.50で0.22.1がライブラリの`LocalGuidance`を外した。Coreに置いて全クライアント同じ）「親となる端末（課金操作をするカメラのあるスマートフォンがお勧め）のカメラでQRコードを読んでください。」を一字も変えずに置く。最初のサインインの画面では、リードの下・Apple／Googleのボタンの前に`LocalFormText.FirstSignInChildOnly`（Windowsは親になれないので、従来の`FirstSignIn`「すでにほかの端末で使っている方は…」ではなくこの文）を置く。鍵穴（1.47〜）は使わないので「この端末を親にする」は出さない。ライブラリが戻りごとに渡す1行（時刻・戻ってきた項目・Appleのエラーコード。トークン・Appleのコード・識別子は入らない。契約1.46、ミント・トロニー裁定2026-11-24）は、`AccountStore.WriteAppleReturnLine`がこの端末のアプリのローカルデータ（`%LOCALAPPDATA%\\BellTeam\\apple-return.log`）へ1行追記する。どこへも送らず、他の保存場所は作らない（書けなくてもサインインは止めず、トレースに残す）。1回のサインインごとに1行なので、大きさの管理はしない（shortcut: 肥大したら回転を足す）。Wi-Fiが「パブリック」の時の文は `PrivateNetwork`。QRを出して返事を待つ間の注記（2画面とも）は `NetworkNotes.Lines()`：ファイアウォールの確認（`Firewall`）、Windowsのネットワーク一覧（INetworkListManager）が接続中のネットワークをパブリックと分類している時だけ、ネットワークを「プライベート」に変える手順（`PublicNetwork`。パブリックだとスマホの返事の受信が落ちる。オーナーのfoxで実被弾）、セキュリティソフトで許可する一文（`Blocked`。ESETなど、検出はできないので常に出す）。一覧が読めない時は`PublicNetwork`を出さずトレースに残す（助言なので待ち受けは止めない）。
- 起動経路と端末登録（Cecil Phase-1 F9・F10、チャートphase1-ux-repairs-20261213/u09）：`StartupRoute.Initial`は保存済みサーバーがあれば購読の有無によらず`Checking`へ進む（無ければアカウント画面）。アカウント画面（`AccountGateView`・`FirstScreenView`）は購読前でも「購読なしで続ける」（`ConnectFromAccount`。初期設定中の案内役との会話・閲覧・書き出しは無料）と、この端末にサインインが残る間（購読切れ・失効を含む。`DesktopLocal.KeptSignIn()`、読めない記録も含む）の「サインアウト」「アカウントを削除」、利用規約・プライバシー・サポートのリンク（URLの正本は`services/subscriptions/product.json`）を持つ。「購読なしで続ける」は画面を移るだけで、AIを使う権利は下の「AI利用の門」が決める。親の「ほかの端末をサインアウト」の失効は`DeviceRegistration`が受ける：返事を受けた`LocalOutcome.Add`を`pending-add.json`に保管→サーバーへ接続した直後、主窓が前面へ戻った時、共有の窓が接続した後（`DeviceRegistration.SyncQuietlyAsync`）に`KeyholeClient.SendAddAsync`で登録し、登録済みなら`MeAsync`を問い、`401 not_signed_in`ならパスを捨ててアカウント画面へ戻る（鍵が無い端末の`not_signed_in`（status 0）・通信失敗は何も変えない）。keyholesはHTTPSと、loopback・私設LANのhttp（login-billing 0.31.13）。保管中のaddの状態遷移：なし --返事を受けた--> 保管中。保管中 --accept成功--> なし。保管中 --acceptの確定した拒否（`time_off`・`add_used`・`add_invalid`・`add_not_yours`・`signer_not_parent`・`bad_request`）--> `MeAsync`を問う：鍵が登録済み → なし（何も出さない）／`401 not_signed_in` → なし、パスを捨てて最初の画面へ戻り、参加ボタンの下に理由を1文（`signer_not_parent`はその文、他は「待ち時間が過ぎた。新しいQRを」）／答えなし → 保管中のまま（次の接続で同じ確認）。保管中 --通信失敗・その他の拒否--> 保管中（次の接続で再送）。保管中 --サインアウト--> なし。
- AI利用の門（login-billing 1.76 B1/D1.5）：状態もモードも持たず、AIを使う操作のたびに`Workspace.EnsureAiAsync(botId)`が判定する。Windowsアプリは主窓と共有の窓の`Workspace.Paid`に`AccountStore.Paid`（読めない保存は未購読）を渡す。LinuxとAndroidは各自の門を持ち、`Paid`の既定は常にtrue。

  | 判定の入力 | 結果 |
  |---|---|
  | 購読の期間内 | 通す |
  | 未購読・期限切れ・保存を読めない、宛先が初回設定中（`complete`でない）の案内役Bot | 通す |
  | 上以外（部屋、他のBot、予定、`/api/setup`を読めない） | 何も送らず、理由・購読の場所・無料の範囲を示す`LocalForm_AiRefused`を出し、入力を残す。次の操作でもう一度判定する |

  | 門を通る操作 | 宛先 |
  |---|---|
  | 送信・転送・共有 | 送り先（部屋は案内役にならない） |
  | 質問への回答・端末の依頼への回答・秘密の入力の送信 | 依頼したBot（開いている会話ではない）。辞退と端末の鍵の依頼は通さない |
  | 席の再起動 | そのBot |
  | 予定の実行・保存 | 宛先なし（購読だけ） |

  閲覧・書き出し・停止・初回設定・設定・決裁箱は門の外。
- 1Password連携の設定（W-MAC 15、20で独立した項目）：設定の「1Password」の行に状態の札（連携中・未連携・失敗）と平易な失敗の文を出し、開くと専用のページになる。状態・結果の一行・`ops_`の検査・https限定の案内リンクはCoreの`OnePassword.cs`。`guide`・`connection`は型の違う値を「無し」として読み、旧本体・崩れた本体でも一覧を壊さない（`onePassword`項目が無ければ何も足さない）。tokenは`PasswordBox`で、保存後も戻さず、ページを離れる・窓が非アクティブになる時に消す。保存は`PATCH /api/settings/onePassword`を1回だけ送り（自動再送なし）、応答の`setting`だけで結果の一行を決め、成功後に一覧を読み直してバッジを更新する。
- 秘密の入力の窓（W-MAC 14）：`inputOptions.onePasswordAvailable`の時だけ入力方法を出し、1Passwordを上・既定にする（`preferred:'stored'`なら入力側が既定）。言い方は値の出どころだけを言う（1Passwordから選ぶ／読み出す、ここに入力する／貼り付ける）。保存するかどうかは欄の下の注意文だけが言う。`terminal.login`と`oneTime`は1Passwordを出さず、送信はログインが「パスワードを渡す」（Macと同じ）、`oneTime`が「渡して続ける」。`terminal.ssh`・`terminal.sudo`は`onepassword-items`の一覧から選ぶ（sudoは`/password`で終わる参照だけ。検索欄は題名・保管庫名、選択が外れたら解除）。`terminal.ssh`の入力は改行を保つ複数行の欄。値の欄と選択は、送信の直前・閉じた時・窓が非アクティブになった時に消す。検索語は秘密でなく送らない。状態と文言は`SecretInputModel`（Core）、窓は描くだけ。
- 設定の「端末」（W-MAC 16a。契約は[terminals](architecture/modules/terminals/README.md)、Macは[apple/terminals](architecture/modules/apple/terminals.md)）：一覧は`GET /api/terminals`で、404・405（旧本体）は一行の案内、503 `TERMINALS_UNAVAILABLE`などの失敗は理由と「もう一度読み込む」で、読めていた一覧がある間は一覧を残して一行の注意だけを足す。詳細は接続先・確認結果・ホスト鍵・鍵・Claude Codeの更新（C8）・登録を消す。確認結果の理由の文（`CONNECTION_REFUSED`・`AUTH_FAILED`・`UNREACHABLE`ほか）はサーバーの`action`があればそれを、無ければOSごとの文（Mac・Windows PC・Linuxマシン）を出す。「ホスト鍵を確かめる」は確認結果がホスト鍵の理由の時（16cでは、このPCのホスト鍵のファイルを読めなかった時も）だけ「ほかの方法」の中に出し、指紋は`SHA256:`＋43文字で検査して`PUT /api/terminals/{id} {confirmHostKey}`（Macの手入力のシートと同じ。`POST …/trust`は16cの自分のホスト鍵の確かめ）で送る。鍵の行（SSH鍵・sudo鍵。sudo鍵は`os`がwindowsの端末では出さない）は`POST・DELETE …/keys/{ssh,sudo}`（本文は空）で、返った依頼（`botId:null`）を秘密の入力の窓で開く。`AUTH_FAILED`の「この端末にこの鍵を入れる」は`POST …/keys/ssh/authorize`（本文は空）→`terminal.login`の窓→`GET /api/terminals/{id}`を1秒ごと（上限なし。詳細を離れると止める）→結果の文、鍵が入ったら確かめを自動で1回。確かめ結果と導入の待ちはこのアプリの中だけで、`Workspace.Terminals`が接続ごとに持ち、つなぎ直し（接続先の変更を含む）とログアウトで空に戻す。書き込み（PUT・DELETE・POST）は自動で再送しない。
- 設定の「メモリ制御」（詳細設定の中の子ページ。契約は[memory-budget.md](architecture/modules/execution/memory-budget.md)の Runtime settings、Core型はMemoryBudget.cs・PlanningApiの5呼出し）：Owner専用。席のメモリ（上限GB・早期休止%・保留%・休むまでの分）は`GET/PATCH /api/settings/memoryBudget`で、値は`MemoryBudgetValues.Problem()`で送る前に確かめ、PATCHは1回だけ（衝突409・結果不明は読み直す）。コンテナ上限は`GET .../container`の`supported`が真の時だけ入力を出し、確かめの窓のあと`POST .../apply-container`をクライアントのrequestIdつきで1回だけ送り、`GET .../apply-container/{requestId}`を2秒ごとに読んで再起動で切れる間は待つ（失敗時は戻しの結果を出す）。読み込みの失敗は上限つきバックオフで読み直し続ける。Linuxの`SettingsMemory.cs`と同じ流れ。
- 設定の「稼働中に数えない処理」（a65。契約は[execution current-work「Owner read and remove (a62)」](architecture/modules/execution/current-work.md)）：承認済みの処理と、承認箱の答えを待つ提案を並べる。処理は「<exe> <args>」、子の席は「<harness>の子の席」、対象は「全員」か`/api/bots`の名前（無ければ「名簿にないメンバー」）、日時はJST。外すはOwnerの操作で、確かめの窓のあと1回だけ`DELETE`し、結果にかかわらず読み直す。提案には押すものを置かない（加えるのはメンバーの提案を承認箱で承認した時だけ）。外す提案には理由を出さない（届く理由は加えた時のもの）。設定の一覧の行は件数と承認待ちの数。旧本体（404）は一行の案内、読めない時は理由と自動の読み直し。
- **Remote workspace and member binding.** Settings → Terminals reads the effective `workspaceRoot` on the terminal record. The add form displays the terminal OS and user default and accepts an override. An existing terminal can choose its workspace folder with S6 (`GET /api/terminals/{id}/folders` and one explicit `POST …/folder` for creation). The picker disables the outer Save while open and writes the chosen path into the draft. The terminal PUT includes `workspaceRoot` only after a change or explicit reset, so connection edits leave the setting with the server, including a stored override that equals the old default. Clearing the field restores the server default. S6 uses the saved connection and its SSH credentials. Member create and edit bind by `terminalId` (empty for this BellTeam). Members projects the derived `projectRoot` from the terminal workspace and provisions the Bot directory. See [Terminals](architecture/modules/terminals/README.md) and [Members C1](architecture/modules/members/remote-seat.md#c1-member-binding-updated-per-owner-ruling-2026-12-09-1914-jst-terminal-workspaceroot--derived-botsbotid).
- このPCを追加・このPCを確かめる（W-MAC 16c。契約は[terminals「Windows app on that PC」](architecture/modules/terminals/README.md#self-service-registration-and-assignment-trony-request-2026-11-10-design)、MacのS1・S2は[apple/terminals](architecture/modules/apple/terminals.md)）：端末の追加の最初の区に「このPCを追加」を置く（新規のときだけ）。押すとOSをWindows、ホストをこのPCの主なIPv4（既定ゲートウェイのあるアダプターを先に、127.とリンクローカルの169.254.を除く）、ユーザーを`Environment.UserName`（ローカルのアカウント名。マイクロソフトアカウントのPCも同じ。ドメインのアカウントは`DOMAIN\user`を入れず空のままにして一行で知らせる）、ポート22、持ち主を自分の端末にし、`127.0.0.1:22`へTCPでつないで答えを見る（拒否＝「OpenSSH サーバーがオンになっていません」と「オプション機能を開く」＝`ms-settings:optionalfeatures`、それ以外の失敗は「確かめられませんでした」でオフとは言わない）。欄はあとから直せる。127.0.0.1に答えてもLANから届くとは限らない（ファイアウォール）ので、届くことの証明は「つながるか確かめる」のまま。ホスト鍵の指紋は`C:\ProgramData\ssh\ssh_host_ed25519_key.pub`を読んで`SHA256:`＋43文字にし（ファイルが無い・読めない・ed25519でない・形が違うときは理由を一行で出し、何も送らず、「ほかの方法」の指紋入力を出す）、`POST /api/terminals/{id}/trust`へ`{fingerprint}`だけを送る。送るきっかけは3つで、それぞれ1回だけ送り、自動で再送しない：①「このPCを追加」で保存した直後、②一覧を読んだ時に未信用の端末のホストがこのPC（このPCのネットワークのIPv4・IPv6のアドレス、127.0.0.1・::1、localhost、マシン名）のとき（接続ごとに端末ごと1回）、③ホストがこのPCの端末の詳細の「このPCを確かめる」。結果は一行：200は一覧の端末を置き換え、409 `HOST_KEY_FINGERPRINT_MISMATCH`は「このアドレスで答えているのは、このPCではありません」（何も書かれない）、409 `TERMINAL_CHANGED`は「もう一度押してください」、503 `TERMINAL_UNAVAILABLE`は「あとでもう一度」、`TERMINAL_NOT_FOUND`以外の404（旧本体）は何も言わず、ほかは符号の文。結果の一行と確かめ中は`TerminalsModel`が持ち、このアプリの中だけ。別のPCの未信用の端末の詳細は、確かめ結果のサーバーの案内（`HOST_TRUST_MISSING`のとき「<host> のWindowsを確かめてください。そのWindowsでBellTeamアプリを開くと、自動で確かめます」）をそのまま出す。


- 端末と鍵の値はこのPCに置かない。鍵・パスワードは秘密の入力カードから本体へ送るだけで、一般の欄やログへ書かない。

- 端末のAIログイン（2026-12-08 裁定、チャートremote-terminal-harness-auth-20261208、契約は[harness-accounts](architecture/modules/usage/harness-accounts.md)）：設定「端末」の詳細に「AIのログイン」（5つのAI）を置き、押すと同じ`HarnessAuthenticationWindow`が`HarnessAuthenticationApi(api, terminalId)`で`?terminalId=`付きの`/api/harness-auth/:id[/start|input|cancel]`を呼ぶ（`?slot=`とは併用せず、導入の操作は出さない）。応答は`terminalId`が自分の端末と一致する時だけ受け、一致しない（`?terminalId=`を知らない古い本体の自分のログイン）ものは断る。`reloginSupported`は端末ごとに読み、falseなら始めるを出さない。409 `HARNESS_AUTH_RELOGIN_UNSUPPORTED`・`HARNESS_AUTH_REMOTE_TARGET_CHANGED`（始めた状態を捨てる）と503 `HARNESS_AUTH_TERMINAL_UNAVAILABLE`はサーバーの文をそのまま出して「状態を更新」を残す。画面を離れる（戻る・閉じる）時、始めた認証が開いていれば`cancel`を1回送る。起動通知`seatLaunch`が`AGENT_AUTH_REQUIRED`で`terminalId`を持つ時は、会話上部の通知に「この端末でログインする」を出し、設定の端末の詳細を経ずにそのAIのログイン画面へ行く。実装は`TerminalDetailView`・`SettingsWindow.OpenTerminalLoginAsync`・`MainWindow.SeatLogin_Click`・`SeatLaunch.NeedsTerminalLogin`。
- 公式ログインの案内（`AuthenticationGuide`、improve-server-setup-guide-20261227。Yanの仕様 §3–4）：初回設定（`OnboardingView`）、設定の「AIの認証」、端末のAI認証（`HarnessAuthenticationWindow`）が同じ部品を使う。状態の所有者はサーバーの認証（`auth`・`auth_ui`・`terminal`）で、部品は表示と入力の取り次ぎだけを持つ。出口は従来と同じ `…/auth/input`（`InputAsync`・`RespondAsync`）で、APIの形は変えない。

| 観測した状態 | 案内カード | ターミナル欄（`terminal`があるときだけ置く） |
| --- | --- | --- |
| `paste_code` | 1 公式サイトを開く・URLをコピー → 2 コード欄・ペースト・送る。送信は`terminal`が入力可なら端末へ1行、そうでなければ型付きの返答 | 閉じる |
| `device_code` | 1 確認コードをコピー → 2 公式サイトを開いて入力（完了待ち） | 閉じる |
| `open_url`・`waiting` | 公式サイトを開く・URLをコピー・完了待ち | 閉じる |
| `select` | 選択肢のボタン | 閉じる |
| `complete` | 完了待ちの表示 | 閉じる |
| `auth_ui`なし | URLと利用者コードの手掛かりだけ | 開く |
| `unavailable`・`status=failed` | サーバーの理由 | 開く |
| 送信の失敗 | 理由を表示し、状態を更新するまで再送しない | 変えない |

利用者が欄を開閉したら、自動の開閉が切り替わる状態変化まで保つ。再起動・画面の開き直しでは部品は何も持ち越さず、サーバーの状態から描き直す。入力中のコードは、状態が変わる・窓が非アクティブになる・画面を閉じると消す。
- AI CLIの導入（a451、正本は[harness-cli](architecture/modules/usage/harness-cli.md)）：`GET /api/harness-auth`の各AIの`install`をそのまま読み、Windowsは状態を判断しない。AIの認証の各行と、そのログイン画面は`install.message`をサーバーの言葉のまま出し、`action`が`install`の時だけ「最新版を入れる」を出す（同じ押下が更新）。押すと`POST /api/harness-auth/:id/install`を1回送り、`busy`か`checking`の間`GET`を3秒ごとに読む（読み取りの失敗は理由を出して間隔を倍にし30秒を上限に続ける）。入っていない・入れている・失敗の間はログインの読み取り（サーバーが409 `HARNESS_NOT_INSTALLED`で断る）も操作も出さず、入ったらログインを1回読む。`not_installed`・`failed`は設定ホームの要対応に数え（`installing`と`checking`は自分で進むので数えない。Claudeは2アカウントでも1件）、そのAIの画面へ行く。初回導入は選んだAIが未導入なら一文と「最新版を入れる」（`POST /api/setup/install`。サーバーが導入の後にログインを始める）を出し、導入中は`GET /api/setup`を3秒ごとに読む。Botの編集のAIは、選んだCLIが動けない（`not_installed`・`installing`・`failed`）時だけ、橙の一文と灰色の「設定の「AIの認証」で入れられます。」を出す。一文の色・主ボタン・「始めています…」（押下の`POST`が飛んでいる間だけ）・スピナーはMacの`CLIInstallSection`と同じで、`InstallLook`と`HarnessCliInstall.Warns`が持つ。実装は`HarnessInstallRunner`・`HarnessAuthenticationWindow`・`SettingsPages`・`OnboardingView`・`ModelPicker`。
- 失敗の扱い：理由を表示する。接続の失敗（起動の失敗の画面と新着のSSE）は、Mac・Webと同じ段階で自動に再接続する。新着は、切れた時（「更新の接続が切れました。再接続しています。」）と、つながらない・429・5xx（「更新へ接続できません。再接続しています。」）で続け、30秒を超えて保てた接続の後は段階を最初に戻す。止めるのは認証が必要・取り消し・ログアウトの時だけで、形式の異常など想定外の失敗も理由を添えて再接続を続ける。その他の操作の失敗（送信など）は自動で繰り返さない。例外はMac版と同じ定期の読み取り（Botの画面と許可の確認は1秒ごと、AIの認証待ちは3秒ごと）で、表示している間だけ動かす。

## 返信（選んだメッセージ・選んだ範囲への返信。a271）

契約は[conversation reply.md](architecture/modules/conversation/reply.md)（N102。範囲の引用は「Quoting a selected part」）。直接会話とルームで同じ。Windowsが持つのは、選ぶ・引用を描く・飛ぶ・`reply_to`を送る、の4つだけで、引用の文はサーバーが保存した`reply_to`の写しだけから描く（読み込み済みの行から作らない）。

```mermaid
flowchart TD
  subgraph App[BellTeam.App]
    Btn[MessageCard: 行の「返信」ボタン・右クリックの「返信」「引用して返信」<br/>「引用して返信」は本文の選択があるときだけ有効で、選んだ文を QuoteSelection として渡す<br/>押下 = Workspace.StartQuote(行, 選択)]
    Draw[MessageCard: 吹き出しの上端に引用<br/>送り主名・本文（範囲なら選んだ部分。切れていれば…）・画像のみは「（画像）」<br/>available=false は固定の一行「元のメッセージを表示できません」で押せない（範囲の返信は保存された抜粋の下にその一行）]
    Bar[MainWindow 入力欄の上の引用の帯<br/>送り主名への返信・本文の1行・×でCancelQuote]
    Jump[MainWindow.ScrollToMessageRow<br/>行を縦の中央へ置き、MessageCard.Flashで光らせる<br/>範囲なら選んだ文を表示中の本文から探して3秒だけ塗る（見つからなければ塗らず、移動だけ）]
  end
  subgraph Core[BellTeam.Core]
    Quote[Workspace.Quote = 下書きの選択<br/>ConversationDraft.Quote・Selection 会話ごと・送信開始で空・失敗で戻る]
    Send[Workspace.SendAsync → BellApi.SendAsync replyTo・selection<br/>replyToが無い時は鍵を送らない。reply_quote {text} は選択がある時だけ（startは描画後の本文から生の位置が分からないので送らない）]
    Echo[PendingSend.ReplyTo 仮の吹き出しの引用<br/>ReplyReference.Local 300字で切る]
    Read[TimelineMessage.ReplyTo ← ReplyReferenceReader<br/>part・range{start,end}も読む。型違い・idなしは返信ではない扱いで行を落とさない]
    JumpTo[Workspace.JumpToAsync quote<br/>読込済みならScrollToMessage、なければ before で古い順に読み、has_more が偽になれば「元のメッセージは見つかりません」]
  end
  Server[(本体 POST .../messages {message, reply_to}<br/>GET .../messages の行 reply_to)]
  Btn --> Quote --> Bar
  Quote --> Send --> Server
  Send --> Echo --> Draw
  Server --> Read --> Draw
  Draw -->|引用を押す| JumpTo --> Jump
```

```mermaid
flowchart LR
  Pick[選んだ行 TimelineMessage] -->|StartQuote: 引用できる行だけ| Draft[ConversationDraft.Quote・Selection 会話ごと]
  Draft -->|送信開始 DraftContent.Quote・Selection| Body[POST本文 reply_to = Quote.Id<br/>reply_quote = 選んだ全文（あれば）]
  Draft -->|同じ写し| Echo[仮の吹き出し]
  Body --> Server[本体が写しを保存]
  Server -->|履歴の行 reply_to| Row[TimelineMessage.ReplyTo]
  Row --> Card[MessageCard の引用]
  Echo -.->|受理IDの行が届くと置き換わる| Row
  Draft -.->|送信の失敗| Draft
```

- 引用できる行：種別が`message`・`interim`・`schedule`で、秘密・問いのカードと仮の吹き出しは除く。ルームの送信先の個別選択（`ReplyMembers`・誰へ送るか）とは別物で、名前も分ける（`Quote`・`StartQuote`）。
- 範囲の返信：選んだ文は入力欄の帯・仮の吹き出しに300字で切って出し、送るのは全文（1〜10000字）。履歴の`reply_to.text`は本体が切って保存した選択部分で、`range`は生の本文の位置なので描画済みの本文では使わず、文を探して塗る（Mac・Webと同じ決まり）。元が消えた範囲の返信は保存された抜粋に固定の一行を添える。
- 古い本体は`reply_to`を知らない。履歴に鍵が無ければ引用は出ず、送った鍵は無視される（契約のCompatibility）。
- Coreの公開名を変えたのでlinux/BellTeam.Linuxもビルドして確かめる。LinuxのUI（a272）はこのCoreの上に載る。

## 画像ビューア（拡大・保存・共有。a271の後のa277）

契約は[conversation image-original.md](architecture/modules/conversation/image-original.md)（N102）。サーバーは何も増やさず、履歴の`image_urls[i]`が元のバイトをそのまま返す（`Content-Disposition`に保存名）。Windowsは既存の全面ギャラリー（`ImageGallery`）へ、拡大・移動・保存・共有だけを足す。

```mermaid
flowchart TD
  Msg[会話の画像 RemoteImages<br/>押す = MainWindow.ShowGallery] --> Gal[ImageGallery 全面の黒い覆い<br/>× ・ n / N ・ 保存 ・ 共有 ・ 前へ次へ ・ サムネイルの列]
  Gal --> Pane[ZoomPane 表示中の1枚<br/>ホイール／ピンチ = ポインタを中心に拡大 ・ 拡大中のドラッグ／タッチ = 移動 ・ ダブルクリック = 全体と2.5倍の切替<br/>キー + − 0 = 中心で拡大・縮小・全体]
  Pane --> Zoom[Core ImageZoom 倍率1〜8・移動量は画像のはみ出しの範囲に収める]
  Gal -->|保存| Save[SaveFileDialog 名前は画像のURLの最後の部分 → 元のバイトを書く → 結果の帯]
  Gal -->|共有| Share[元のバイトを一時ファイルへ → WindowsShare（DataTransferManagerの窓用入口）→ Windowsの共有シート]
  Gal --> Bytes[Workspace.ImageAsync path<br/>GET /api/message-images/owner/file 元のバイト]
  Save --> Bytes
  Share --> Bytes
```

```mermaid
flowchart LR
  Server[(本体 画像ファイル<br/>元のバイト・Content-Type・保存名)] -->|GET image_urls i| Bytes[Workspace.ImageAsync]
  Bytes --> Decode[ImageCodec 全寸法で復号] --> Pane[ZoomPane 表示]
  Bytes --> Disk[保存先 利用者が選んだファイル]
  Bytes --> Temp[一時 %TEMP%\BellTeam\share\保存名] --> Sheet[Windowsの共有シート]
```

- 保存・共有の失敗は理由を帯に出す（赤）。保存の取消（ダイアログを閉じる）は何も出さない。保存名の拡張子は画像の種類のまま変えない。
- 共有の一時ファイルは名前を固定して上書きする（残りは`%TEMP%`が掃除する）。共有シートは窓の外のWindowsの部品で、画面の確認は実機で行う。
- Coreの追加は`ImageZoom`（拡大の計算だけ）。Linuxは同じ計算を使ってよい（a278）。

## 転送（選んだ発言を別の担当・ルームへ。a283の前半）

契約は[conversation forward.md](architecture/modules/conversation/forward.md)（N102）。Windowsが持つのは、転送する発言と転送先を選ぶ・`forward`を送る・履歴の`origin`を描く、の3つだけで、中身の複写はサーバーがする。共有先（他のアプリからBellTeamへ共有）は後半で、方式の裁定（決裁箱 K-TRQYQF）を待つ。

```mermaid
flowchart TD
  subgraph App[BellTeam.App]
    Btn[MessageCard: 行の「転送」ボタン・右クリックの「転送」<br/>押下 = MainWindow.ShowForwardSheet]
    Sheet[ForwardView（シート ISheetSave） 転送する発言の抜粋・転送先の一覧（全メンバーとルーム）・コメント（任意）<br/>転送ボタンで ForwardAsync・断られたら理由を赤で出して閉じない]
    Draw[MessageCard: originのある行<br/>吹き出しの上端に「転送 · 送り主 · 時刻」または「共有 · アプリ名」<br/>コメントは通常の本文・内容は左線の引用ブロック（content_startで分ける）]
  end
  subgraph Core[BellTeam.Core]
    Fwd[Workspace.ForwardAsync 開いている会話の発言だけ<br/>BellApi.SendAsync forward = {source{kind,id}, message_id}<br/>転送先が開いていれば読み直す]
    Read[TimelineMessage.Origin ← MessageOriginReader kind forward・share以外や型違いは普通のメッセージ]
    Words[Timeline.ForwardRefusal 415 FILE_NOT_SUPPORTED = 画像つきはまだ転送できない ・404 FORWARD_SOURCE_NOT_FOUND ・413 ・400]
    Parts[Timeline.OriginParts / OriginMark / IsForwardable]
  end
  Server[(本体 POST .../messages {message=コメント, forward}<br/>GET .../messages の行 origin)]
  Btn --> Sheet --> Fwd --> Server
  Server --> Read --> Draw
  Fwd --> Words --> Sheet
  Draw --> Parts
```

```mermaid
flowchart LR
  Pick[選んだ発言 TimelineMessage の id と会話] -->|ForwardSource kind id messageId| Req[POST本文 forward]
  Comment[コメント] -->|message| Req
  Req --> Server[本体が複写し message = コメント + 空行 + 内容 と origin を保存]
  Server -->|履歴の行 origin・content_start| Row[TimelineMessage.Origin]
  Row --> Split[OriginParts: コメントと内容に分ける]
  Split --> Card[MessageCard の本文と引用ブロック]
```

- 転送できる行：種別が`message`・`interim`・`peer`・`schedule`で、秘密・問いのカードと仮の吹き出しは除く。サーバーが画像つきの発言の転送を断る間（a290/a291まで）は、415を「画像つきの発言はまだ転送できません。本文だけを新しいメッセージとして送ってください。」と言い換えて出す。
- 古い本体は`forward`を知らず無視する（コメントだけの普通のメッセージになる）。転送を見せる条件は、サーバーの公開後にこのアプリを配ることで守る（契約の公開順）。
- Coreの公開名の追加なのでlinux/BellTeam.Linuxもビルドして確かめる。LinuxのUI（a284）は同じCoreの上に載る。

## 共有先（他のアプリからBellTeamへ共有。a283の後半）

契約は[conversation forward.md](architecture/modules/conversation/forward.md)「Share-in」。方式はオーナーの裁定（決裁箱 K-TRQYQF、2026-11-16）で**疎パッケージ**：導入フォルダ（`%LOCALAPPDATA%\Programs\BellTeam`）はそのままに、識別だけを持つ小さなパッケージを登録してWindowsの共有シートへBellTeamを出す。受け取るのはテキスト・URL・画像で、画像ではないファイルは本体が断る間（a289まで）は外して知らせる。

```mermaid
flowchart TD
  Inst[scripts/install-windows.ps1 の最後（-SkipShareTarget で省ける。Windows SDKが無ければ入れ方を警告して登録しない）] --> Reg
  Reg[scripts/register-windows-share-target.ps1<br/>実行のたびに新しい自己署名の証明書 CN=BellTeam を作る → 管理者の確認で前のCN=BellTeamの信頼を外して新しいものを信頼へ入れる（この1回だけ管理者）<br/>windows/Packaging/AppxManifest.xml を makeappx で固め signtool で署名 → 署名の直後に鍵と利用者の保管庫の証明書を消す → Add-AppxPackage -ExternalLocation 導入フォルダ]
  Reg --> Pkg[(疎パッケージ BellTeam.Windows 識別だけ・windows.shareTarget Text/URI/Bitmap/StorageItems)]
  Other[他のアプリの「共有」] --> Sheet[Windowsの共有シート] -->|BellTeamを選ぶ| Pkg
  Pkg -->|BellTeam.exe を共有の起動で開く| Start[App.OnStartup<br/>ShareActivation.ReadAsync AppInstance.GetActivatedEventArgs<br/>識別が無い通常の起動は例外 → null で何も変わらない]
  Start -->|共有の起動だけ| Win[ShareWindow 内容の抜粋・共有先の一覧・コメント（任意）・共有<br/>主窓も単一起動の引き継ぎも使わず、窓を閉じるとプロセスも終わる]
  Win --> Core[Core Workspace.ShareAsync → BellApi.SendAsync share{app,text,urls} と images]
  Core --> Server[(本体 POST .../messages)]
  Win -.->|断られたら理由を赤で出して閉じない| Win
```

```mermaid
flowchart LR
  Data[DataPackageView<br/>Text・WebLink・StorageItems・Bitmap・ApplicationName] --> Read[ShareActivation<br/>文章・http(s)のURL（20個まで）・画像（png/jpeg/webp/gif・20MiBまで）]
  Read -->|読めない・画像ではない| Skip[数えて外す → 窓に「Nつ外しました」]
  Read --> Content[ShareContent + ImageAttachment[]]
  Content --> Post[POST message=コメント, share, images] --> Row[履歴の行 origin kind share]
```

- 共有の起動は、識別（疎パッケージ）が無いと起きない。登録していない端末では共有シートにBellTeamは出ず、通常の起動は何も変わらない。登録の解除は`-Unregister`で、パッケージと一緒に端末の信頼（`Cert:\LocalMachine\TrustedPeople`のCN=BellTeam）も外す（管理者の確認がもう一度出る）。署名の鍵は署名の直後に消す（署名の後は誰も鍵を使わない）。端末が信頼する証明書の鍵を利用者の保管庫に残すと、そのPCで利用者として動く全てのプロセスが、このPCが信頼するパッケージへ署名できてしまうため。登録し直すと新しい証明書を作り、前の信頼を同じ管理者の確認で入れ替える。中断で鍵が残っても、次の実行と`-Unregister`が消す。
- 受信の規則（t2、2026-12-21。QRの返事とApproval Boxの子参加の返事は、このPCがLAN上のランダムなTCPポートで待ち受けて受ける。`BellTeam.exe`の受信許可の規則が無いとWindowsファイアウォールがスマホの接続を落とす。foxで、規則なし＝同じLANの別機からの接続がタイムアウト、Private・TCP・このexeの許可規則＝すぐ接続、と切り分けた）：`scripts/install-windows.ps1`が導入の最後に`register-windows-firewall.ps1 -Exe <導入先のBellTeam.exe>`を呼び、Privateネットワークだけの受信許可規則「BellTeam」を作る（管理者の確認は1回。同じ規則があれば確認なし。Publicには作らない）。断っても導入は済み、アプリはWindows自身の初回の確認で動く。アンインストールは同じスクリプトの`-Remove`で規則を外す（外せなくても続ける）。スクリプトは公開zipにも入る。
- 導入の入口は`scripts/install-windows.ps1`で、最後に登録を呼ぶ（管理者の確認は同じ1回。`-SkipShareTarget`で登録を省くと、共有先が出ないだけで他は変わらない）。アンインストールは導入フォルダへ写した登録スクリプトの`-Unregister`を呼んで、パッケージと信頼を外す。
- 窓の接続先とサインインは主窓と同じ保存場所（`SettingsStore`・`DesktopAccess`）から読む。接続先が無い・接続できない時は理由を出す。
- Windows SDK（makeappx・signtool）が要る。無い端末では、登録スクリプトが入れ方を言って止まり、導入スクリプトは登録を行わず入れ方を警告する（アプリの導入は成功のまま）。
- Coreの追加は`ShareContent`・`BellApi.SendAsync(share)`・`Workspace.ShareAsync`・`Timeline.ShareRefusal`。LinuxにWindowsの共有先に当たるものは無い（a284は別の方式）。

## 席のツール承認（seat-approval-clients。Kiroの契約 [seat-approvals.md](architecture/modules/execution/seat-approvals.md)、オーナー2026-11-24）

ツールの承認プロンプトで止まった席（Claude Code・Codex）の承認は、BellTeamの中で答えられる。全クライアントで同じ項目・同じ2つのボタン・コマンドは逐語。Core（Linuxと共有）が読み・答え・言葉を持ち、Windowsは描くだけ。

```mermaid
flowchart LR
  Srv[BellTeamサーバー<br/>GET /api/seat-approvals・POST …/:id/answer・SSE topic seat_approvals] --> Api[BellApi<br/>GetSeatApprovalsAsync・AnswerSeatApprovalAsync<br/>Core]
  Api --> Ws[Workspace<br/>SeatApprovals: 古い順の一覧・RefreshAsyncが毎回読み直す（SSEのどのイベントでも）<br/>AnswerSeatApprovalAsync: 答え→読み直し<br/>ConversationEntry.SeatApproval: 一覧の札<br/>Core]
  Ws --> Row[メンバー一覧の行<br/>「承認待ち」の札（琥珀）]
  Ws --> Bar[SeatApprovalBar 選んでいるBotの画面の上<br/>見出し・ツール名・コマンド（等幅・選択可・逐語）・理由・「1回だけ許可する」「許可しない」<br/>App]
  Bar -->|答える| Ws
  Srv -->|カードがあってもアプリの項目は残る・pushは既存のowner_question| Push[タップでそのBotを開く]
```

- **読み**: `GET /api/seat-approvals` は `{approvals:[{id,botId,botName,harness,tool,command,reason,since,choices,card}]}`（古い順）。`command`は秘密を伏せ字にして2000字まで。TUIのClaude席は`tool`と`command`がnullで、「Botの画面を見てください」と出す。読めない（503・古い本体の404・失敗）時は項目なし（一覧の更新自体は失敗にしない）。
- **答え**: `POST …/:id/answer {decision: approve_once|deny}`。ボタンの文字はサーバーの`choices`をそのまま（1回だけ許可する／許可しない）。200＝答えた。409 `SEAT_APPROVAL_CLOSED`＝別の場所で答えられたか、もう無い（最初の答えが勝つ）：「別の場所で答えられたか、もう承認待ちではありません。」と出して読み直す。400・404・502・通信断＝「いまは送れませんでした。もう一度押してください。」（答えは自動では再送しない）。送っている間は2つとも押せない。どの結果のあとも読み直す。
- **見える所**: メンバー一覧のそのBotの行に「承認待ち」の札、そのBotの画面の上に承認の項目（そのBotの分を古い順に全部）。決裁箱のカード（`card: "filed"`）があっても、アプリの項目は残る。
- **言葉の置き場**: Coreの`SeatApprovalText`（Linux・Androidと同じ）。Macが見た目の基準。Windowsの見え方は（`BellTeam.exe --render-preview`の人工データ。左の行に「承認待ち」、会話の上に項目）。

## 「決裁箱につなぐ」の区画（seat-link）は廃止した

オーナー2026-11-27（Deltaの図の改め、seat-link-qr-in-chat）：つながった後の窓に同じ名前のつなぎを置かない。2026-11-28：本体は席の接続もQRも持たない（決裁箱は単体、各ホストの決裁箱が自分でつながる）。つながった後の窓に、同じ名前のつなぎを2つ並べる区画（QR・「コード」・「確認コード」・つなぎ方の2文・期限・「やめる」）は置かない。Windowsは `ApprovalsWindow` の区画と、本体の `/api/approvals/seat-link*`（本体側は外した）の読み書き（`OpenLinkAsync` の読み、`StartSeatLinkAsync`・`StopSeatLinkAsync`・2秒ごとの見張り）、描画の場面 `link-seat-waiting`、窓の試験3本を外した。窓の「工程表との連携」パネル（つなぎを外す・決裁箱につなぐ〔同意ページ〕）と、「決裁箱につながっています」の行は今まで通り。Coreの `SeatLink.cs`（`SeatLinkText`・`SeatLinkApi`）はLinuxがまだ使うので、Linuxの区画を外す時にネオンが一緒に外す。

## peer-channel（決裁箱の端末部品。a498）

```mermaid
flowchart LR
  approvals[決裁箱の画面・回答<br/>BellTeam.App: ClientApprovalSource] --> pc[pc/1端末部品<br/>パッケージ Kitepon.ApprovalBox.Client の PeerChannel/<br/>（0.9.0から。BellTeam.PeerChannelはLinux・Androidだけが参照）]
  pc --> hpke[Hpke: 封筒の封印と開封<br/>pc1の1スイートだけ]
  pc --> sig[SignalClient・DeviceSession<br/>/pc/v1の合図と署名済みフレーム]
  pc --> rtc[Native.cs P/Invoke<br/>データチャネル peer-channel/1]
  rtc --> dll[datachannel.dll<br/>libdatachannel v0.24.6・ビルド済み]
  keys[DpapiPeerStorage: 端末鍵・履歴・画像<br/>DPAPI・パッケージ] --> sig
  sig --> server[決裁箱サーバー 合図のみ・中身なし]
  server -->|POST /pc/v1/turn の urls| ice[IceServers: 契約11の選別<br/>最初のSTUN1つ + UDPのTURN先頭2つ<br/>名前はIPv4に解決]
  ice --> rtc
  repo[(windows/native/prebuilt/win-x64<br/>datachannel.dll + .sha256)] -->|BellTeam.App.csprojが複写| dll
  build[build-libdatachannel.ps1<br/>開発者の機械でだけ実行] -.->|更新時にだけ置き換え| repo
  install[install-windows.ps1] -->|SHA-256を照合して<br/>アプリの隣へ置く| dll
```

**0.9.0から、Windowsのアプリはこの核を自分では持たない**：パッケージ`Kitepon.ApprovalBox.Client`（Indivilia）の`PeerChannel/`（同じ核を名前空間だけ替えて引き継いだもの。挙動は変えていない）を使い、`windows/BellTeam.PeerChannel`はLinux・Androidが経路で参照している間だけ残る（ネオンが移った時に、その試験とともに消す）。以下は、その核の説明。

BellTeam.PeerChannel（net10.0、OS非依存。LinuxのNeonも使う）は peer-channel 契約0.5.8（kitepon/peer-channel 2df08c1）の端末側をC#で持つ。段階は、1) HPKE（RFC 9180 mode_base、DHKEM(P-256,HKDF-SHA256)/HKDF-SHA256/AES-256-GCMの1スイートだけを.NET標準の暗号部品で実装。新しい依存なし）→ 2) 契約のテストデータ全件（バイト列・鍵・名簿・封筒・フレーム）→ 3) WebRTC・シグナリング・承認（`SignalClient`・`DeviceSession`。TSのコネクタ相手の通し試験は `PC_E2E_FILE` を指した時だけ動く `PeerChannelE2eTests`。運転役 `DeviceRuntime` の通し試験は `PC_E2E_RUNTIME_FILE` と `windows/BellTeam.Tests/e2e/harness-rt.mjs`（先頭に手順）で動く `DeviceRuntimeE2eTests`）→ 4) 決裁箱画面の接続替え（デルタの設計 a490e の合流後）。段階1は、RFC 9180の既知値、`pc1-hpke.json`と`pc1-envelope.json`の全件、C#で封印した出力をTS側（hpke-js 1.10.1）が開けること、をアイリの受け入れ前の条件にする。テストデータは `windows/BellTeam.Tests/fixtures/peer-channel/` に固定commitのまま置く。端末鍵（署名鍵・封印鍵）は核が作り、`DpapiPeerStorage`（パッケージ。BellTeamのDPAPIのentropyのまま）が DPAPI（CurrentUser・固有のentropy）で `%LOCALAPPDATA%\BellTeam` のファイルに封じる（名簿の保護区分は `os_store`）。読めないファイルは鍵が無いものとして新しい鍵を作る。

**パスの終わりと中継の拒否（契約0.5.8 signaling 第2・3章）**：署名ソケットをサーバーが4401 `pass_ended` で閉じたら、ネットワーク切れではなくサインアウトとして扱う（`SignalSocket.CloseCode`、`DeviceSession` が `Error("pass_ended")` を出す）。`POST /pc/v1/turn` が権利の無いパスを拒むと403で、本文の `error` に製品の not_entitled コードが入る（`TurnRefusedException.Code`）。BellTeamの決裁箱画面には端末の取り外し画面が無いので、SEC-086（取り外し・紛失の時に、その端末が `added_by` の鎖でつないだ有効な鍵を全て並べて同じ手順で外せるようにする）は、その画面を足す時に適用する。

**署名ソケットの受信と回復（audit-pr2924、データの流れ）**：`SignalSocket.OpenAsync`は接続だけを行い、読み取りの輪は持ち主が`Message`と`Closed`をつないだあとに`SignalSocket.Start()`で始める（つなぐ前に届いた枠や閉じが捨てられないため。呼び手は`DeviceRuntime`・`DeviceSession`・`DeviceAdmission`の3つで、いずれも`Start()`を呼ぶ）。`DeviceRuntime.RunAsync`は`join`の送信中にサーバーの拒否（`not_entitled`・`no_entitlement`）が届いても、`Connecting`のときだけ`Live`にする（`gate`の中で`Watch`の`NotEntitled`と並べる）ので、拒否は状態として残る。`Refresh`は`NotEntitled`・`SignedOut`のとき待っているソケットへ`RefreshRequested`を渡し、輪は待たずにすぐつなぎ直す（`attempt`は0に戻る）。読み取りの輪が例外で終わっても`Closed`は必ず1回出る。`DeviceSession`は`Closed`で待っている`signalWaiters`を`socket_closed`で終わらせ、`JoinAsync`が待ち続けない。SSE側（`BellApi.EventsAsync`）は60秒どの行も来なければ`StreamEnded`で終え、`Workspace`の上限つきバックオフの再接続に任せる。

**中継（TURN）の選び方（契約0.5.7 第11章、ナユタ 2026-11-22）**：libjuiceは名前の最初のアドレスだけにつなぎ、TURNは2つまで、中継はUDPだけなので、`IceServers.Select`（`WebRtc.cs`。TSの`iceServers`の移植）が `POST /pc/v1/turn` の `urls` から、最初の `stun:` を1つと、UDPの `turn:`（`transport=tcp`は除く）の先頭2つだけを取り、それぞれのホスト名をIPv4に解決して（IPv4が無い時だけIPv6。解決できない名前は外す。解決は2秒で打ち切る）libdatachannelのICEサーバーに渡す。

**datachannel.dll の届け方（トロニー裁定 2026-11-22）**：利用者の機械ではビルドしない（MSVC・vcpkgは要らない）。WebRTCは libdatachannel v0.24.6（commit 6b1e2e62）を `Native.cs` のP/Invokeで呼ぶ。ビルド済みの `datachannel.dll`（x64。OpenSSL 3.6.5を静的に含み、Visual C++ ランタイムだけを要する）を `windows/native/prebuilt/win-x64/` に **SHA-256（`datachannel.dll.sha256`）と一緒にリポジトリへ置く**。Windows用のCIがまだ無いため（既存のCIはLinuxとサーバーだけ）、リポジトリ内の置き場にしている。CIができたら、固定ソースからそこでビルドしてリリースへ添付する形に替える。置き換えるのは、ピン（libdatachannel・5つのサブモジュール・vcpkg 2026.10.16・OpenSSL）を上げる時だけで、`windows/native/build-libdatachannel.ps1`（開発者の機械でだけ実行。MSVC・CMake・Ninja・vcpkgが要り、固定commit以外は停止）が `prebuilt/win-x64` へDLLと `.sha256` を書く。ビルドは同じバイト列を再現しないので、置き換えたcommitの `.sha256` が正本になる。`BellTeam.App.csproj`（パッケージは本体を持たない）が `prebuilt/win-x64/datachannel.dll` をビルド出力と`dotnet publish`の出力へ複写し（`win-arm64`のpublishには複写しない）、`scripts/install-windows.ps1` が publish の直後に、複写された `datachannel.dll` のSHA-256を `.sha256` と照合して一致しなければ導入を止め、一致すればアプリの他のファイルと同じ手で導入先へ置く。**win-arm64 にはDLLが無い**（x64のDLLはarm64のプロセスに読めない）：導入は警告を出し、決裁箱の端末部品はarm64では動かない（arm64のビルドが要る時に別途）。`PeerChannelNativeTests`（同一プロセスの2接続がデータチャネルで往復する）はこの複写されたDLLでP/Invokeを確かめる。同梱するのは libdatachannel（MPL-2.0）、libjuice（MPL-2.0）、libsrtp・usrsctp（BSD）、plog・nlohmann/json（MIT）、OpenSSL（Apache-2.0）で、ソースは上のピンのcommitから取れる。
### 決裁箱画面の接続替え（段階4、a498。デルタの設計 v0.2 §3〜§5、peer-channel-v0.2.md）

決裁箱の画面（`ApprovalsWindow`・入口の行 `ApprovalsEntryRow`・`ApprovalsHub`）は、ポート`IApprovalSource`を通して決裁を読む。ソースは`ClientApprovalSource`で、道（`/v1`かpc/1核）の選びはパッケージの`ApprovalBoxClient`が`peer_channel`を読んで行う。決裁の中身はBellTeamのサーバーには渡らない（Ownerの裁定 2026-11-21）。工程表とのつながりに要る、IDと状態だけの引きは、BellTeamのサーバーの `/api/approvals/by-task`・`by-decision` を使い、1本の接続は「工程表との連携」（`/connection`・`/connect`）だけで行う。

```mermaid
flowchart LR
  win[ApprovalsWindow・入口の行<br/>BellTeam.App] --> hub[ApprovalsHub<br/>画面スレッドへの通知]
  hub --> src[ClientApprovalSource<br/>BellTeam.App: Decision→ViewDecision・ClientState→RuntimeState・AnswerResult→SendOutcome]
  src --> cli[ApprovalBoxClient<br/>パッケージ: 道の選び・/v1のアダプタ・pc/1核・状態・再接続]
  dev[ApprovalBoxDevice<br/>BellTeam.App: クライアントの組み立て・サインイン・削除] --> cli
  dev --> acc[ApprovalBoxAccount<br/>login-billingの2つ目の部品: PassHeader・Transport・DropPass]
  cli -- "PassProvider / PassRejected / Transport" --> acc
  cli --> store[(DpapiPeerStorage: 端末鍵・履歴・画像<br/>DPAPI・%LOCALAPPDATA%\\BellTeam)]
  win --> link[工程表のつながり: BellTeamサーバー<br/>by-task / by-decision（IDと状態だけ）]
  cli --> abx[決裁箱サーバー /v1（今）・/pc/v1（peer_channelがtrueの時）]
  cli <-.->|peer_channelがtrueの時: DTLSのデータチャネル| con[AIのPCのコネクタ]
```

```mermaid
flowchart TD
  AB[決裁箱サーバー /v1] -- "一覧・SSE・answer（version・Idempotency-Key）" --> C[ApprovalBoxClient（パッケージ）]
  C -- "Decision（正規化・Source生）" --> M[ClientApprovalSource]
  M -- "ViewDecision" --> W[画面: 一覧・詳細]
  W -- "答え {option_id|text, version}、保留" --> M
  M --> C
  C -- "AnswerResult" --> M
  M -- "SendOutcome" --> W
  W -. "決裁のID" .-> L[BellTeamサーバー: つながりの引き（IDと状態だけ）]
```

- **移行期の規則は終わった（デルタ 2026-11-24、client-v0.5）**: 読み方は`ApprovalSource`の1つの口で、`peer_channel`が`false`の間は`/v1`、`true`になったらpc/1核（Approval Boxのアプリと同じ規則）。旧経路との和集合・出どころのタグ・BellTeamのサーバーの一覧・答え・保留・events・添付は使わない。デバイス側の `no_entitlement` は NotEntitled として出す。
- **所有と入口**: 決裁の状態の持ち主はパッケージの`ApprovalBoxClient`（peerの道では`DecisionBook`）。画面は `ViewDecision`（既存の `Approvals` モデル）を受けるだけで、ID・署名・バージョンの扱いは持たない。
- **接続の維持**: 画面の有無に関わらず、サインイン済みの間はパッケージが接続を保つ。`join` で待ち（wait）が来たらダイヤルし、切れたら 1・2・4…30秒の上限つきバックオフで回数の上限なしに自動で再接続する。手動の再試行は待機中の次の試行を直ちに行う（並列は増やさない）。サインアウト・接続先の変更・`pass_ended`（4401）では旧処理を終える。`not_entitled`・名簿が確かめられない状態は、理由を出して待つ（自動で変わらないので）。
- **端末の状態の見え方（デルタの設計 peer-channel-signin.md §2・§3、文言は契約）**: 状態は SignedOut・SigningIn・Joining・NeedsApproval・Waiting・NotEntitled・Live・Reconnecting。`RuntimeStatus` との対応は、Connecting＝Joining、Retrying＝Reconnecting、NeedsAdmission＝NeedsApproval、SignedOut（`SignedOutException` と `pass_ended`）、NotEntitled（`join` の `no_entitlement`）、Live。SigningIn（2つ目のライブラリ＝ベースが決裁箱の `/auth/v1` の別インスタンス）と Waiting（2台目の承認 5.3 の起動側）は別の工程で足す。決裁箱のpassは、BellTeamのサインインとは別の保管場所（別名の `FilePassStore`）にだけ置き、BellTeamのサーバー・記録・ログへ出さない。
- **失敗の見え方**: 接続できない間は最後の一覧を薄くして理由と手動再試行を出す。答えの送信が失敗しても決裁の状態は変えず、同じボタンをもう一度出す。結果が分からない送信は「不明」と出す。
- **端末の履歴**: 受けた request と result を端末にだけ保つ（契約10.1）。保管期間の設定は端末側。他の端末にしか届かなかった決裁は、この端末に無いことがある（Ownerの許容済み）。
- **この段でやらないこと**: 端末の取り外し画面（SEC-086は画面を足す時）、コネクタの追加の承認画面（BellTeamのサーバーの常駐 daemon は、Ownerのスマホで一度だけ承認する。Nayutaの手順）、サーバー側の報告（D7b。経路は設計の Q5 で決まってから）。端末の追加の承認（5.3）の画面は、この端末が2台目の時に必要になるので別の工程で行う。
- **決裁箱への子参加（child-join.md、パッケージ0.5.3）**: 決裁箱の窓はOwnerのApproval Boxの子の端末としてつながる。サインインはこの端末自身（AppleかGoogle、親のiPhoneと同じアカウント）で、鍵はパッケージのDesktop形（Windows CNGの鍵）で、状態は`approval-box-child`に置く。BellTeamのlogin-billing（`AccountStore`）とは混ぜない。`ApprovalBoxDevice`（常に有効）が、パッケージの`ApprovalBoxClient`・`ClientChildJoin`・画面（`ApprovalsHub`）をつなぐ。アカウント削除では、この端末が決裁箱から外れ（leave）、端末のファイルが消える。
- **承認（5.3 の起動側）**: NeedsApproval から「承認をお願いする」で `DeviceAdmission` が `verify.open`（QRの秘密と打ち込む秘密の2つ）→ `pc1-join`（platform は windows、protection は os_store）→ `pc1-admit` の確認 → 名簿のスナップショットを採用、までを行う。画面は Waiting（コード・QR・読み方・残り時間・やめる）。承認が済むと基点を保存して接続を試し直す。
- **添付（リクエストの画像）**: 台帳は添付の名前だけを持ち、実体はパッケージが`DpapiPeerStorage`で封じて1枚1ファイル（名前はblobのSHA-256）に置く。画面は端末の決裁なら端末から読み、旧経路の決裁なら今までどおりサーバーから読む。
- **検証**: 純粋な部分（`ApprovalsV1`・`ApprovalOriginRule`・`Approvals.OpenOrder`・`Approvals.SummaryOf`）は単体の試験（出どころは`contract/fixtures/origin-cases.json`を読む）。`ClientApprovalSource`は模擬のApproval Box（HttpMessageHandler）の上のパッケージのクライアントで試す：決裁の写し（Coreの`ApprovalsV1.Parse`と同じ結果）、答え（版・nullの項目なし・409はstale）、通行証なし・401・402の状態、状態と答えの言葉の対応。道の選び・再接続・SSEの再開・pc/1核の試験はパッケージ側（kitepon/approval-box-apps）が持つ。`ClientChildJoinTests`は本物の0.5.0の参加（サーバーなし、開く先は試験の側）：未接続、Appleで始めるとブラウザーがAppleへ開き`signingIn`、やめるで戻る。親の許可までの通しは、ナユタの試験の親が来るまで行っていない。`BellTeam.PeerChannel`の試験（`PeerChannel*Tests`・`Device*Tests`ほか）は、Linux・Androidが移るまで残る。本物のコネクタ daemon との通しは、承認の流れ（ナユタの実験用の承認役はコネクタ専用）の都合でまだ行っていない。決裁箱の窓は`ApprovalsFixture`（工程のつながりと連携の接続だけを答える模擬サーバー、場面：main・connected・waiting・gone・unreadable）と模擬のソース（`ApprovalsFixture.Demo`）で、`ApprovalsWindowTests`が通す。
- **サーバーの答えが無い・読めない時**（デルタ、a490h2）：BellTeamのサーバーの一覧・答え・保留・添付・eventsは、新しい版は呼ばない。端末が「つなぎ直し中」の行は、ランタイム自身の理由（例外文）を出さず、固定の1行「つなぎ直しています」だけを出す（client-v0.5 §7）。


## Choice rows in the settings column

A settings row with a label and a list (`ChoiceRow` in `SettingsUi.cs`: app language, the AI language, the background AI's CLI, model and effort, data retention). The settings detail column is about 250 px in the narrowest window, so the list goes under the label when both do not fit. Choosing and saving stay with each caller.

### Choice row function

```mermaid
flowchart LR
  Page[settings page] -->|label, list| Row[ChoiceRow: placement only]
  Row --> Side[label left, list right]
  Row --> Under[label above, list below]
```

### Choice row data flow

```mermaid
flowchart LR
  Width[column width] --> Fit{"label width + 16 + 220 <= width"}
  Label[label natural width] --> Fit
  Fit -->|yes| Side[one line, list 220 to 360 px]
  Fit -->|no| Under[two lines, full width]
```

### Choice row state

No stored state: the placement follows the width at every layout pass.

```mermaid
stateDiagram-v2
  Side --> Under: column narrows or label grows
  Under --> Side: column widens
```

## 画面の文言（多言語対応 第1段）

この変更が触るのは**画面に出る文言の置き場（UIの文言資源）だけ**である。機能・入出力・データと状態の持ち主・接続・失敗の扱いは変わらず、Coreの公開APIと返す文言も同じ（日本語の出力は1バイトも変わらない）。

- 画面の文言はコードにもXAMLにも書かず、.NETの資源ファイル（`.resx`）に置く。原文は日本語（既定の言語＝`NeutralResourcesLanguage("ja")`）。コードとXAMLは型付きの取り出し口を呼ぶ：Core（`windows/BellTeam.Core/Resources/Strings.resx`＋`CoreStrings`）、App（`windows/BellTeam.App/Resources/Strings.resx`＋`AppStrings`。XAMLは`{x:Static i18n:AppStrings.Key}`）。取り出し口は`scripts/i18n`が作る生成物で、文言を直す時は`.resx`を直す。
- 言語はOSの設定に従う（`CultureInfo.CurrentUICulture`。アプリ内の言語選択は置かない）。他の言語の訳は`Strings.<言語>.resx`として足す（第2段）。足されるまでは、どのOSの言語でも日本語が出る。
- 日付・時刻・数値は`CurrentCulture`の書式で出す（型は資源の`Pattern_*`など。第1段のCoreの分）。
- 文言を組み立てる連結・補間は`{0}`・`{1}`の書式文字列にした。各項目の`<comment>`に、使われている場所（ファイル・行・部品）と、その部品の幅・折り返し・文字の大きさの指定、日本語の文字数を`scripts/i18n --annotate`で書く（コードの分と、XAMLの属性の分）。レイアウトは言語によって変えず、訳す側がこの枠に収める（オーナー裁定2026-11-28）。
- 比較・照合に使う日本語は文言ではなくデータなので`scripts/i18n/allowlist.txt`に置く。`ApprovalsFixture.cs`などの試験・描画用の見本データ（`*Fixture.cs`）は画面の文言ではないので許可表で外す。新しい日本語の文字列がコードに入ると`NoHardCodedTextTests`（`windows/BellTeam.App`も対象）が失敗する。
- 見た目は変えない：変更の前後で実機の画面を比べる。`--render-*`の模擬描画は廃止した（Cecil Phase-1 F1、2026-12-13）：画面の証拠はリリース版の実バイナリを実際に操作して撮る。

## 変更時の手順

変更前に[全体図](architecture/modules/diagrams/README.md)からこの図、呼出元と接続先の図へ辿り、機能・入出力・状態所有・接続・失敗の扱いを確認して図の変更要否を決める。全caller、データ、test、fixture、設定、exportまで影響範囲を確認する。必要な図と接続情報はコードと同じ差分で更新し、図を変えない場合は既存図に収まる理由を変更説明に記す。全体図の生成と直接境界の検証は[共通手順](architecture/module-ownership.md)に従う。

## 更新センター

入口は、一覧の見出しのUpdateバッジ（更新がある時だけ。押すとUpdateシート）と、設定の「アップデート」ページ。Mac版と同じ内容を両方に出す。Updateシートはメイン窓の中の重ね表示（暗い背景、中央のカード、最小720x540・標準820x680、窓に収まる大きさ）で、題名「アップデート」と「閉じる」を持ち、Escでも閉じ、開くたびに読み直す。新しい最上位窓は作らない。シートと設定のページは同じ部品（`UpdateContent`）を使い、状態と文言の対応は`BellTeam.Core`の`UpdateScreen`に置く。状態は、確認中・確認できない・更新中・結果確認中・失敗・更新済み・更新あり・すべて最新・待ち・不明の10種で（待ち＝Macの`Status.waiting`：すべての機能が確認済みの公開版と一致か`incompatible`で、`incompatible`が1つ以上。「更新できるものはすべて最新です」と、合う版がまだ無い機能の名前を出す。`incompatible`の機能の状態バッジは「使えない版」）、上段のカード、確認が必要な機能の帯、機能の一覧（版と状態バッジ）、更新内容、ジョブの状態（旧サーバーだけ）、機能の問題、閉じた「詳細」の順に出す。更新中は主ボタンを出さず、同じ要求IDを5秒ごとにGETで読む。更新センターは更新の有無、提供された変更内容、現在必要な操作を先に示し、対象ごとの状態と診断情報は利用者が開く詳細に置く。機能「browser-runtime」（ブラウザ実行環境）は更新せず再起動だけを扱う：更新の判定・候補・更新内容には入れず、行の`browserRuntime`（状態・スロット・最後の詰まり）は閉じた詳細にだけ出し、再起動ボタンは行の`status.actionRequired`が真で`action`が`restart`の間だけ出す（計画は`action: "restart"`、Bodyは再起動しない）。状態・計画・影響・実行結果の正本は[共通入口](architecture/modules/integration/README.md)のUpdate API。Windowsは計画の内容を見せ、明示操作で固定planを実行し、requestIdを保持して同じ要求を照会する。結果が不明な操作を成功へ変えず、自動再送しない。

更新対象が複数ある場合は利用者が対象を選び、単独または共通APIの全体計画を取得する。計画の対象と影響を確認してから実行する。処理中・結果不明・失敗・検証済み完了を区別し、結果不明の要求は同じIDで照会する。通常画面では内部識別子や版のハッシュを表示せず、提供された分かりやすい公開版だけを示す。変更内容がなければ欄を出さない。

人工データを使う非表示の実画面previewは設定のページ（混在）、すべて最新、Updateシート、最小幅、最小幅の詳細。画面は固定fixtureを表示し、実環境の更新を示さない。

起動中の更新通知は共通inventoryの `notificationCandidates` だけを使用し、同じ接続先と機能の最新digestを端末に保持して重複を抑止する。既存のWindows通知設定とToastを使い、押すと同じ接続先の更新センターを開く。受信による更新POSTはしない。アプリを閉じている間の通知は扱わない（オーナー判断 2026-11-08）。

```mermaid
flowchart LR
  Logo[ロゴ右のUpdate状態] --> Center[Windows更新センター]
  Center -->|一覧・計画・実行・同ID照会| API[共通Update API]
  API -->|updatesイベント| Center
  Center --> IDs[このPCの接続先ごとの要求ID]
```


## Prohibition Rules in Settings

```mermaid
flowchart LR
  Rules[Settings / Rules page] --> Editor[Prohibition Rules view]
  Editor -->|GET| Core[Shared Core RatchetRules client]
  Core -->|builtin rules read-only; custom text and hash| Editor
  Editor -->|POST validate with the draft| Core
  Core -->|ok or errors with line| Editor
  Editor -->|Explicit save with expect = last hash| Core
  Core <-->|GET, POST validate, PUT /api/ratchet-rules| Web[web ratchet-rules-api]
  Core -->|Saved with new hash| Editor
  Core -->|Conflict with current hash| Choice[Keep the draft: read latest or save over it with that hash]
  Core -->|Invalid with errors| Editor
  Core -->|Lost reply| Verify[Read: same text means saved, otherwise keep the draft]
  Choice --> Editor
  Verify --> Editor
```

The Rules page has a Prohibition Rules button. The sub page shows the built-in
rules read-only (id, level, reason, fix) and one text box for the custom rules,
with Validate and Save. The shared client (`BellTeam.Core/RatchetRules.cs`) maps
the three answers a save can get (Saved, Conflict, Invalid) and throws
`BellApiException` for the rest; Linux and Android call it as is. Typing clears
the last check result. A failed read retries on the capped backoff without a
count limit; a refusal (owner only, old server) stops. A write whose answer was
lost is never resent: the view reads the rules and compares. The [web contract](architecture/modules/web/ratchet-rules-api.md)
owns validation, the hash and persistence.

## MCP inventory in Settings

```mermaid
flowchart LR
  Page[Settings / MCP page] --> View[McpInventoryView]
  View -->|GET| Core[Shared Core McpInventory client]
  Core <-->|GET, POST, DELETE /api/mcp-servers, POST /sync| Body[Body mcp-inventory API, Owner only]
  Core -->|items + sync| View
  View -->|Commercial section: rows only| Rows[read-only rows]
  View -->|Personal section: add form, delete with a second press| Core
  Core -->|every write is followed by GET| View
  View -->|sync.state apply_failed| Resync[Sync again: POST /sync]
```

State x event -> next state: Loaded x add/delete/sync -> Working -> Loaded (always re-read); Working x failure -> Loaded with the mapped message (MCP_ID_RESERVED, MCP_ID_CONFLICT, MCP_NOT_EDITABLE, MCP_NOT_FOUND, 400/422 text); Loaded x read failure -> retry on the capped backoff (a 401/403/404 stops). The list shows what the server holds; env and header values are never read back (key names only). The shared client (`BellTeam.Core/McpInventory.cs`) is used as is by Linux and Android; the contract is owned by [mcp-inventory-contract](https://github.com/kitepon/bellteam) Rev 2 §2.1 and §5.

## Rate-limit fallback in Settings

```mermaid
flowchart LR
  AI[Settings / AI] --> Editor[Fallback settings]
  Editor -->|GET /api/models| Catalog[Existing model catalog]
  Editor -->|GET /api/accounts?limitScopes=exact| Accounts[Exact harness limits and Claude knownLimited]
  Accounts -->|Claude eligibility and other harness limits| Resolver[Shared Core ordered step resolver]
  Editor -->|Saved pattern steps| Resolver
  Resolver -->|First usable fallback after a limited home| Highlight[Highlighted model row]
  Editor -->|GET| Api[Shared Core fallback HTTP client]
  Api -->|Saved revision and ordered patterns| Editor
  Editor -->|Apply pattern edits to local draft| Draft[Ordered patterns and steps]
  Draft -->|Explicit save with expectedRevision| Api
  Api <-->|GET or PATCH /api/settings/rateLimitFallback| Usage[Usage settings]
  Api -->|Conflict or unconfirmed write| Review[Read latest and compare with draft]
  Review -->|Use latest or explicitly save against latest revision| Editor
```

The first step matches the regular AI. Its omitted effort means any effort.
Later steps are tried in list order and an omitted effort leaves it unspecified.
The editor keeps up to ten patterns and five steps per pattern. Title, selection
labels and edit/apply flow follow the Mac reference. The draft belongs to the
open settings page. On entry, the editor reads the exact account snapshot.
The first usable fallback step is highlighted only when the home step is limited,
and only for patterns already saved on the server. Claude steps use Execution's
`knownLimited`: the matching family or `all` means the step is limited. An empty
array means there is no confirmed limit. An older response without the field
leaves the highlight unset if the resolver reaches a Claude step. Slot limit rows
still supply the quota display and reset observations.
An ambiguous write is checked by reading; no write is
automatically repeated. The [Usage contract](architecture/modules/usage/rate-limit-fallback.md)
owns validation, revisions and persistence.

- 手で貼る戻りリンク（F11、Mintの裁定）：参加待ちのQR（`LocalRequestView.ShowRequest`）に貼り付け欄を置く。貼った文字は解釈せず `DesktopLocal.TakeAsync(text)` へそのまま渡し、`LocalOutcome.Paid` なら待ち（`AwaitPaidAsync`）を終えて支払い済みにする。拒否は `LocalFormText.Failure`（qr_invalid・request_gone・other_account など）の文で出す。
- 画面に出す例外の文（F22）：`UserError.Text(exception)` だけを通す。日本語の文はそのまま、.NETやネットワークの英語の文は一つの平易な文（`Audit_GenericError`）にする。
- 共有先への登録（F13）：`register-windows-share-target.ps1` はWindows SDKの makeappx で署名付きの疎パッケージを作り、証明書を信頼するUACが一度要る。公開版の導入（`-FromRelease`）はどちらも持たないので登録せず、導入の終わりにその旨を出す。登録はソースの取得先からの導入だけ。

- 性能（Jizの第2段監査 F4/F6/F13/F14/F15）：`Workspace.ListenAsync` は事件ごとに一覧を読み直さず、実行中の更新があれば次の一回にまとめる（`RequestRefresh`、同時に走るのは一つ。失敗は流れを閉じて再接続の道へ。まとめた次の一回は直前の読み取りの1秒後に始める、`RefreshSpacing`）。`BellApi.GetAsync` の読み取りは1回15秒（`ReadTimeout`、書き出しは30秒）で、切れた使い回しの接続で時間切れになったGETは新しい接続で一度だけ送り直す（Apple #4057、BugHub 52b5ec54。窓に戻した時は流れを張り直さない：`PauseListening`/`ResumeListeningAsync`を呼ぶ所はWindowsに無く、`Activated`は目標の帯だけ読み直す）。`RefreshAsync` の六つの読み取りは並べて走らせる。`Timeline.VisibleMachine` は折りたたみ行を一度だけ組む。メッセージの画像は表示幅の二倍で復号して `Workspace.ThumbnailAsync` に64件まで共有し、サインアウトと新しい接続で空にする（ギャラリーは原寸のまま）。席の画面（`OpenScreenAsync`）は機械席なら一度だけ読み、窓を最小化している間は読まない（`ScreenReading`）。F5（会話一覧の仮想化）は別の変更とする。

## Old data settings (data retention)

Contract: [data-retention.md](architecture/modules/runtime/data-retention.md) "Settings screen and HTTP". Owner-only. The server owns the policy, destinations, run state and every secret; the app keeps only an unsaved draft in memory.

```mermaid
flowchart LR
  H["SettingsWindow.ReloadHomeAsync"] --> C["Core Retention client"]
  V["RetentionView (SettingsPage.Retention)"] --> C
  C -->|"GET /api/retention, PUT /policy, POST /destination"| S["server"]
  H -->|"404 / 503: row hidden"| N["sidebar row"]
```

| Port | Contract |
| --- | --- |
| entry | Windows sidebar row before 詳細設定. Shown only after a read answers 200; hidden again on 404/503/403. Not in Core `SettingsPages.Sections` (Linux and Android add their own entry). |
| read | `{policy, destinations, lastRun, waiting}`. Only the kinds in `policy.days` and the destinations in `destinations` are shown. |
| save | `PUT policy` with the draft: delete → `destination:null`; Google Drive / NAS → `mode:move`. Followed by a read. Disabled while no choice is selected. No confirmation dialog. |
| NAS setup | server, share, folder, user, password (`PasswordBox`, cleared after the request and on leaving the page, never stored or logged). 90 s. Does not select the destination. |
| Drive sign-in | `POST destination {kind:drive}`; show the code and URL; read again every 5 s while `signIn` is present and the page is open. |
| failure | A first read failure shows its text and a reload button. A later read failure keeps the screen and the draft and shows its text. A refused write shows the contract's reason text (422) or the editor failure text; the draft stays. |

| State \ event | read ok | read 404/503/403 | read other error | edit | save / setup sent | reply ok | reply refused | leave page / restart |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Loading | Shown (draft = saved policy) | Hidden row, page says unavailable | Failed | - | - | - | - | gone |
| Failed | (reload button) Loading | | | - | - | - | - | gone |
| Shown | Shown (draft kept) | Hidden row, page says unavailable | Shown (draft and 5 s reads kept, error text) | Shown (draft changed) | Sending | - | - | draft and password dropped |
| Sending | - | - | - | - | - | apply the 200 reply, then read → Shown (after save: draft = saved policy; after setup: draft kept); a failed read still ends in Shown with its text | Shown with reason | request cancelled; the server keeps what it accepted |

The draft choice is `none` when `policy` is null or a `move` policy names a destination the server does not offer; nothing is selected and 保存 is disabled until a choice is made. With `policy:null` the draft has no days (no period rows) until a reply brings them.

`Sign-in waiting` is Shown with `destinations.drive.signIn`: each 5 s read replaces the server facts and keeps the draft; it ends when `signIn` disappears (ready, denied, expired, or `not_configured` after a server restart) or the page is left.

Screen text: title 古いデータ. Choices 削除（既定）/ Google Drive / NAS, then one period row per offered kind, the design table's delete or move text (plus chat, and in move mode workdirs), and 保存. While `waiting` is `no_choice` the delete/move text is replaced by the `no_choice` text. `lastRun` shows time, removed, moved, failed count and, when `blocked`, the `unavailable` text with its reason. A destination that is not ready shows its reason under its own setup form. When the `lattice` kind is offered, its note (data-retention.md "lattice (archived plans)") stands under the period rows.

工程表の詳細: a history card with `stored` (screen-spec L31, set by the server) shows one line in place of 設計メモ and 終了条件. No new state or action.

## Settings save (SettingsStore.Save)

`SettingsStore` (Core, shared by Windows, Linux and Android) owns `settings.json`. Entry: `Save(LocalSettings)`. Failure: the original exception reaches the caller; nothing is swallowed.

| State \ event | ok | replace refused (`UnauthorizedAccessException`), under 500 ms since the first refusal | refused, 500 ms passed | any other error | process ends |
| --- | --- | --- | --- | --- | --- |
| Writing `settings.json.tmp` | Replacing | - | - | throw | old file kept |
| Replacing (`File.Move` overwrite) | done | wait 10 ms, Replacing | throw | throw | old or new file, never a partial one |

Why the replace waits: on Windows another process can hold the file for a moment and Windows signals no release (FOX probe: 61 refusals in 400,000 saves, all cleared within 28 ms). Only this step repeats.
