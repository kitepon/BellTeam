# 決裁箱（Approval Box拡張）の描画

[全体図](overview.md) / [機能索引](function-index.md)。この窓は、オーナーの決裁箱（Approval Box）の**子の端末**として、埋め込みの部品 ApprovalBoxClient 0.12.0 で決裁を読み、答える（abx-child-join-apple。契約は [child-join.md](../approval-box-extension/child-join.md)・部品の面は client-component.md 0.5 の9章）。サインイン・端末の承認・決裁の読み書き・SSE・再接続は部品が持ち、この窓は部品の状態を描くだけ。BellTeam のホストは親にならない（どの席も、ほかの端末のつなぎを始めない）。BellTeam のサーバーは、決裁の中身・子の鍵・パスを見ない（工程表とのつながりの口 [/api/approvals/by-*](../approval-box-extension/contract/approvals-contract.md) は ID と状態だけ）。画面・導線・失敗の表示・文言は [screen-spec](../approval-box-extension/screen-spec.md) が正本で、ここでは Apple 側の部品と状態の持ち主だけを書く。部品は login-billing 0.26.0 のローカルの形（LocalForm・KeyholeClient、appId dev.kitepon.approvalbox）の上で子の鍵を持ち、運営のパスは使わない。IDは通信にだけ使い、画面に出さない。答えは選択肢・コメント・ファイルを1回で送れる（Owner 2026-12-06）：確認の枠にコメント欄と「ファイルを添付」があり、送る時に`ApprovalBoxLink.answer(files:)`が各ファイルを`uploadDraftAttachment`（ファイル自身のIDが冪等キー。結果不明の後の再送は同じアップロードを使う）で下書きに上げ、そのIDを`answer(attachmentIds:)`へ渡す。peer経路は下書きを受けない（`attachments_unsupported`）ので同じファイルを`answer(files:)`で渡す。20MBを超えるファイルは`too_large`で止まり、画面は上限を知らせる。送るまでのファイルは端末内にだけ持ち、サーバーの下書きの一覧・削除は使わない。

## 入口と置き場所（Owner 2026-11-16：MacとiPhoneで決裁箱が見つからない）

| 端末 | 入口（案A：左メニューの先頭の固定行） | 画面 |
| --- | --- | --- |
| iPhone | 「会話」タブのルーム一覧の上、検索欄の下の行（`HomeView`の`ApprovalsEntryRow`。一覧を畳んでも常に見える）。タブは5つのまま | `store.approvalsScreenOpen`で押し込む画面（`navigationDestination`）。詳細はsheet（大） |
| iPad | サイドバーの検索の下に固定（`DesktopWorkspaceView.sidebar`）→ `selectedTab = 6` | 詳細の列（`NavigationStack`）。幅1360pt未満はiPhoneの流れ（一覧＋sheet）。3列の判定はこの1つの境目（`ApprovalsScreen` が列の幅で測る。Macの窓も同じ） |
| Mac | 同じ固定行 → `MainWindow.bringToFront("approvals")`。窓は1つだけ、1360×860 | 窓（`WindowGroup id: "approvals"`）。1360pt以上で3列（一覧500｜詳細520｜工程とのつながり） |
| 工程表の詳細（指揮官の札） | 「決裁」ブロックの「決裁を開く」→ `AppStore.openApprovals(decision:)`（iPhoneは`approvalsScreenOpen`、iPad・Macは`approvalsRequest`を各コンテナが受ける） | その決裁の詳細を選んで開く（`ApprovalsModel.openRequest`） |
| 決裁一覧カードの「チャットを開く」（BellTeam発でメンバーが名簿にいる時だけ。外部発は出さない） | `AppStore.openConversation(.bot(botId))`（iPhoneは先に`approvalsScreenOpen=false`、Macは本体窓を前へ）→ 同期のまま `draft(for: .bot(botId)).quoteDecision(title:context:)` | その人のチャットが開き、入力欄に決裁の引用（`ApprovalQuote.quoteIntoDraft`、[screen-spec](../approval-box-extension/screen-spec.md) "Copy and quote"）が入って末尾にカーソル。送らない。決裁の詳細は開かない |
| 決裁の「工程表の工程を開く」 | `AppStore.openLatticeCard(project:card:)` → `latticeOpenRequest`＋`latticeOpenCard` | 工程表をその札の詳細で開く（`LatticeHomeView`が`.card`で受ける。iPhoneは相関図タブの工程表側、Macは工程表の窓を前へ） |

## 範囲コピー（screen-spec "Copy and quote"）

決裁の文は既存の `SelectableText`（`UITextView`）で描き、長押し・ドラッグでOSの選択とコピーを使う。札は `Button` にしない（文字の触れ方を飲み込むため）：札は `onTapGesture`、札の中の文は `onTap` で普通のタップを札へ渡す。選択肢はボタンのまま、長押し・右クリックの「コピー」で文言を写す。

## 部品と流れ（子の端末として部品が読み答える）

```mermaid
flowchart LR
  Run["App/BellBotApp.swift RootView ApprovalsRunner：前面の間 ApprovalsModel.run → ApprovalBoxLink.start（1回だけ）。読み直す＝いま生きていなければ retryNow"] --> Model
  Entry["入口（上の表）ApprovalsEntryRow：数＝pendingCount"] --> Model
  Model["Core/Approvals.swift ApprovalsModel（AppStore.approvals）<br/>gate（loading・ready・reconnecting・join・notEntitled・updateRequired）・summary・open・done・sending・notes。summary は部品が持つ決裁から数える（今日の回答・今日来た数・待ち・急ぎ・保留）"]
  Link["Core/PeerApprovals/ApprovalBoxLink.swift（ChildJoinSource を満たす）<br/>State：join・joining・live・reconnecting・notEntitled・updateRequired・adding（peer 経路で、親の決裁箱が端末の持ち込みで足すのを待つ間）。部品の @Observable（join.state・client.state・open・closed）を1回追って sync、変わるたびに追い直す"]
  Link -->|"state → gate / decisions → open・done"| Model
  Link -->|"ApprovalBoxClient（SwiftPM 0.9.1（タグ client-v0.9.1）、696c460。端末の持ち込み＝device carry入り：registry に写しの無い子が自分を申し出て、親が操作なしで受け入れる。待つ間は needsApproval(note: awaiting_parent) で、画面は文字だけ出し requestApproval は呼ばない。construct に peer: PeerConfiguration（履歴の置き場所＝Application Support/ApprovalBoxPeer・端末名・platform・Keychain service dev.kitepon.bellbot.approvalbox.peer）を渡し、サーバーの peer_channel が true の時だけ部品が peer 経路（/pc/v1）を選ぶ。鍵の登録 keys/accept・keys/leave は /v1 の下。ChildJoin.make に hostAppId＝このアプリの bundle id）：requestJoin／cancelJoin／leave・take（戻りのリンク lbr1）・start／stop・retryNow・answer／hold／unhold・attachment"| Comp["埋め込みの部品 ApprovalBoxClient（ChildJoin.make：サインイン Apple／Google・子の鍵・QR・承認待ち・読み・答え・SSE・再接続）"]
  Comp -->|"https://approval-box.kitepon.dev（auth/v1・/pc/v1・/v1）"| AB["Approval Box（Nayuta）"]
  Comp -.->|"login-billing 0.30.4（部品の依存）"| LB["LoginBilling 0.30.4：LocalForm・KeyholeClient・子の鍵（appId dev.kitepon.approvalbox）。購入なし"]
  Comp --> Link
  Link -->|"joinState(of:)：部品の JoinState → ChildJoinState"| CJ["Core/PeerApprovals/ChildJoin.swift：ChildJoinState・ポート ChildJoinSource（requestJoin／cancelJoin／leave／take）・ChildJoinView・参加コードの区画 JoinCodeBlock・接続中の ChildJoinLiveBlock・ChildJoinWords"]
  Link -->|"record(_:)：Decision → PeerDecisionRecord（変わった時だけ・添付の原本は SHA-256 を照合して端末のメモリへ）"| Rec["Core/PeerApprovals/PeerDecisionRecord.swift（画面が読む1つの形）"]
  Rec --> Model
  Model --> Screen["ApprovalsScreen：待ち／保留／済み・出どころの絞り込み（外部だけ。BellTeamの出どころは、工程とのつながりを足す時に加える）・今日の回答の輪<br/>ApprovalCard"]
  Screen -->|"札を押す"| Detail["ApprovalDetailView：背景・添付（blob を id と照合）・答えを選ぶ・指示を書いて返す・保留にする"]
  Detail -->|"answer / hold → ApprovalsModel.send → Link（ApprovalWriteOutcome）→ 部品"| Comp
  Link -.->|"結果：accepted → 結果の文（届いた）/ closedElsewhere・stale・draftKept・refused → 文を出して選びは残す。自動では再送しない。打った文と添付は accepted の時だけ消す"| Model
  Model -->|"gate = join"| CJ
  Model -->|"gate = notEntitled / updateRequired"| GateView["ApprovalGateView：文と『確かめ直す』『今すぐ試す』（retryNow）だけ"]
```

**何がどこへ移ったか（#2615）**：サインイン（Apple／Google の Web サインイン・Approval Box のパス）、端末の承認（genesis・レジストリ・承認待ちのコードと QR）、`/v1` の読み書きと SSE、peer-channel の端末の核は、すべて部品の中にある。アプリから消えたもの：`ApprovalBoxServer`・`PeerDevice`・`PeerDeviceStore`・`PeerDecisionHistory`・`ApprovalBoxLiveTests`・`ApprovalBoxServerTests`、状態 SignedOut・SigningIn・NeedsApproval・Waiting、`signIn`・`signOut`・`askForApproval`・`cancelApproval`・`cancelSignIn`、`/v1` と端末の経路の切り替え（`GET /v1/auth/config` の `peer_channel`）。`ApprovalBoxLink` の `start`・`retryNow`・`answer`・`hold` は async throws ではなくなった（答えと保留は `ApprovalWriteOutcome` を返し、投げない）。

**peer 経路（ナユタ 2026-11-28）**：Approval Box が `GET /v1/auth/config` の `peer_channel: true` を返すと、部品は決裁を /v1 でなく peer 経路（/pc/v1 のシグナリング＋端末間）で読み答える。/v1 の中身の経路が閉じた後も、鍵の登録 keys/accept・keys/leave は /v1 に残る。子の端末は鍵の参加だけでは peer のレジストリに入らず、端末の持ち込み（peer-channel 0.8.0）で親の決裁箱が操作なしで足す。コードも QR も出さない（requestApproval は呼ばない）。部品が needsApproval／waiting の間は `adding`（gate adding：文「決裁箱への追加を待っています。決裁箱のアプリが開いていると、自動で追加されます。」と「確かめ直す」＝retryNow）。peer を渡さない版は /v1 のままで、/v1 の中身が閉じると 410 gone＝updateRequired になる。

**データの持ち主**：子の鍵と接続の記録は部品が自分の Keychain（service `dev.kitepon.loginbilling.keyholes.approvalbox`・`dev.kitepon.loginbilling.local.approvalbox`）に持ち、BellTeam のサインインの置き場とは別。アプリ側のコードは鍵・パス・レジストリを持たない。この窓の決裁（`decisions`）と添付の原本（`blobs`）は、部品の `open`・`closed` から作った端末のメモリの写しで、アプリはファイルに書かない。peer 経路の部品だけが自分の履歴を Application Support/ApprovalBoxPeer に書き、peer の鍵を Keychain service `dev.kitepon.bellbot.approvalbox.peer` に持つ（アプリのコードは読まない）。画面が読むのは `PeerDecisionRecord` 1つの形。「アカウントを削除」の1段目 `removePass` は `leave()`（この端末が親のつなぎ一覧から外れる）、2段目 `deleteLocalData` は決裁と添付の写しと peer の履歴フォルダを捨てる（[account-deletion.md](account-deletion.md)）。BellTeam のサインインは別の形で、どちらにも触れない。

**状態**（child-join.md）：`join`＝つなぎ前（`joinState` が notJoined〔reason removed を含む〕・signingIn・waitingForParent〔QR・期限・参加コード〕・failed〔コードと、ある時は部品の文〕のどれかで、`ChildJoinView` が描く）。つないだ後は `joining`（まだ決裁を受け取っていない。部品は retryNow・引っ張る更新・待ち行列の再開のたびに `joining` へ戻るが、手元に決裁があるあいだ gate は `reconnecting` として最後の一覧を薄く出し続け、スピナーだけにはしない。カードが無い時だけ `loading`＝スピナー）・`live`・`reconnecting`（部品の再接続。待ち間隔は部品が持ち（1秒から2倍で60秒まで、ゆらぎ20%）、回数の上限は無い。「今すぐ試す」は `retryNow` で待っている次の1回を直ちに実行する）・`notEntitled`（「Approval Boxの契約が必要です。契約はApproval Boxのアプリで行います。」価格もボタンも無し、「確かめ直す」）・`updateRequired`（「この版では、決裁箱をまだ使えません。アプリを更新してください。」）。つなぎを外す（`leave`）と `join` に戻り、部品は stop する。BellTeam の host は子としてだけつながる：親の承認は決裁箱の親の端末が行い、この窓には承認の画面が無い（`ChildJoinView` の QR を親が読むか、参加コードを親へ貼る）。Approval Box が完成したとナユタが言うまで公開しない。

**参加コード（同じ電話が親の時）**：`waitingForParent` の QR の下に、ラベル「参加コード」・コードの文字（3行で省略）・「コードをコピー」（コピーは10分で消える）を出す。コードはサインインの証を含むので、打たせず、画面とクリップボードだけに置く。iPhone・iPad は先頭に「決裁箱で開く」（コードのリンクを開く）と電話向けの文、貼り付け欄「決裁箱でコピーしたリンクを、ここに貼り付けてください」＋「このリンクでつなぐ」を出し、QR の案内文は出さない（Android #2714 と同じ文）。Mac は QR の案内文を残し、開くボタンも貼り付け欄も無い。部品がコードを先に返さない時は、QR の案内と「参加コードを作る」を表示する。押すと子クライアントの `boundCode()` が待機中の要求のコードを作る。生成待ちの取消や画面を離れる操作では、コードの待機だけを取り消す。元の QR と親からの返事待ちは部品が保持し、「やめる」で参加を取り消す。戻りのリンク（lbr1）は、貼り付けたものも、このアプリで開いたものも `take` へ渡す（[login-billing.md](login-billing.md)「開いたリンク」）。貼ったリンクを受けない時は「このリンクではつなげませんでした。決裁箱でリンクをコピーし直して、貼り付けてください。」を出し、待ちは続く。`failed` は `other_account` が自分の文、部品の文（`local_network_denied`・`not_answering`・`unreachable_same_wifi`）があればそのまま、ほかは「つなげませんでした。もう一度つないでください。」。決裁箱の「開く」ボタンは戻りのリンクで BellTeam を開く（部品へ `hostAppId` を渡し、参加コードの戻り先をこのアプリにする。QR とコードの宛先は決裁箱のまま）。コピーと貼り付けでも戻せる。つながったかどうかは部品が返事の結果（login-billing 1.63 の `joined`＝親がこの端末を足したか）だけで決める。アプリはエラーコードから読み替えない（親の購入の証明が断られても、足されていればつながる）。

**区画「決裁箱につなぐ」（`SeatLinkSection`）は廃止する（Owner 2026-11-27、Delta の図の改め）**：つながった後の画面に、同じ名前の2つ目の欄を置かない。本体は席の接続も QR も持たない（Owner 2026-11-28、Tronie 経由：決裁箱は単体のまま、各ホストの決裁箱が自分でつながる。approval-box-extension/decision-port.md）。本体の `/api/approvals/seat-link` 系は外した。アプリは呼ばない。アプリのコード（`SeatLinkSection.swift`・`SeatLink.swift`・その試験・配線）は削除済み（Rapi、次の版から出る）。版 204 までは残るが、その区画は出ない。

出どころ（BellTeam／外部／不明）は、決裁の `source.requester_bot_id`・`requester` を、アプリが持つメンバー表（`store.bots`）の id・名前と突き合わせて端末で決める（`ApprovalOrigin.classify`、fixtures は origin-cases.json の7例）。答えが stale（409）の時は、いまの決裁に置き換えて「内容が直されました。もう一度確かめてください。」を1行出し、書いた文字は残す。`/api/approvals` の一覧・答え・保留・イベントの口は呼ばない（by-decision・by-task だけ使う）。済みの一覧の長さは部品が決める。

工程表とのつながり（a490h2r、`Core/PeerApprovals/ApprovalLinks.swift` の `ApprovalLinkResolver`）：決裁の中身は端末だけにあり、BellTeam のサーバーに聞くのは ID と状態だけ。`GET /api/approvals/by-decision?id=` が {project, plan, task, state} を返せば BellTeam の決裁（出どころ bellteam、つながりあり）、404 なら外部または未接続（破線の「つながっていません」）、それ以外の失敗は何も足さない。工程の名前と前後は、アプリが読める工程表（`/api/lattice/charts/:project`、20秒の写し）の札とエッジから描く。見つかったつながりは30秒ごとに読み直し、404は30秒後にもう一度聞く（サーバーのつなぎ込みは自分の間隔で動く）。つながりの状態は3つに分ける：まだ聞いていない（BellTeamの出どころは「工程表につなげています」。外部は「工程表とはつながっていません」）、聞いて404（BellTeamの出どころは「この決裁に合う工程は、工程表に見つかっていません」、淡い色。30秒ごとの聞き直しで見つかれば線になる）、つながり（「工程表「…」が、この回答を待っています」）。聞けなかった（404以外の失敗）時は状態を変えない（`ApprovalsModel.links`に入っているか、が「聞いた」の印で、`ApprovalDecision.linkMissing`として画面へ渡る）。工程表の詳細の「決裁を開く」は `by-task`（ID と状態だけ。件名が無い時は「決裁（待ち）」）から同じ決裁の詳細を開く。

答えたあとの文（`ApprovalText.answerBanner`）は、答えの応答で受け取った決裁の`delivery`（`/v1`の応答の値をそのまま`PeerDecisionRecord.delivery`に持つ。端末の経路はコネクタのackで`delivered`）から、画面を描く時に毎回作る（答えた時の決裁から作って保存しない）。`delivered`・`fetched`＝「答えました。◯◯に届きました。」（緑）、`waiting`＝「◯◯が会話に戻ると受け取ります。」（紫、SSEの`delivery`更新で`delivered`に変わる）、`unknown`だけ「確かめられませんでした…再開の文を貼ってください」（橙。再開の文は応答の`resume_phrase`）、まだ値が無い（無い・`pending`）時は「答えました。◯◯への届きを確かめています。」（灰色。`delivered`に変わると置き換わる）。契約は [screen-spec](../approval-box-extension/screen-spec.md) の Answer outcomes（Delta PR #2480）。届いた答えに貼る文を頼まない。

**秘密カード（`inputMode == "secret"`、Owner 2026-12-16、部品 0.12.0）**：Bot の秘密入力の依頼は決裁箱に秘密カードとして届く。詳細は選択肢・コメント・ファイル・保留の代わりに、マスクした入力欄（SecureField、目のボタンで表示／隠す）と「送信」「キャンセル」だけを出す。流れ：`ApprovalsModel.submitSecret／cancelSecret` → `ApprovalBoxLink` → 部品 `submitSecret(id, secret:, version:)／cancelSecret(id, version:)`。部品は peer 経路でも必ず /v1 で送り、鍵・本文の写し・ログを持たず、結果不明でも値を再送しない。値の持ち主は入力欄の `@State` だけで、呼ぶ前に取り出して欄を空にし（結果に関わらず）、モデル・`notes`・ログ・永続・`PeerDecisionRecord` のどこにも置かない。結果の文：受け付け＝「秘密情報を送りました。内容はこの端末に残していません。」、結果不明（`draftKept`）＝「送れたか確かめられませんでした。決裁の状態を確かめて、必要なら入力し直してください。」、版違い・別端末で済み・失敗は通常の文。済みの秘密カードは `answer.secretSubmitted` から「秘密情報を送りました（内容は保存していません）」とだけ出し、再開の文・届きの文は出さない（秘密カードは席へ中継されない）。

プッシュ通知は無い（Nayuta 2026-11-23）：決裁箱の画面は、開いている間に部品が受ける決裁を描く。Approval Box のサーバーは BellTeam アプリの通知トークンを登録も起こしもしない（送り先の topic が Approval Box のアプリ1つに固定のため）ので、通知拡張（NSE）も共有 Keychain グループも作らない。通知は Approval Box 自身のアプリが出す。

この版に入れていないもの：実機 iPhone での確認（TestFlight のビルドと Owner の Apple ID が要る）。

```mermaid
flowchart LR
  Waiting["Waiting for parent: component retains request, QR and reply wait"] -->|Generate code| Bound["ApprovalBoxClient.boundCode()"]
  Bound -->|Cancel code wait| Waiting
  Bound -->|Code| Parent["Approval Box opens the code and answers"]
  Parent -->|Normal return link| Host["BellBotApp → LocalAccount.open → ApprovalBoxLink.take"]
  Host -->|Reply to the original request| Waiting
  Waiting -->|Parent admits this device| Joined["Child joined"]
  Waiting -->|Cancel join| Closed["ApprovalBoxClient.cancelJoin() closes the request"]
```

## Answer form states (ApprovalDetailView)

State owners: `choice`, `draft`, `comment`, `files`, `secret` are `@State` of `ApprovalDetailView`; `sending` and `notes` (per decision id) are `ApprovalsModel`'s; `status` (pending / held / answered / cancelled) is the decision record's.

### As the code is now

| State (what the form shows) | Event | Next state |
| --- | --- | --- |
| Choosing (pending, choice = nil: options, "write instructions", "Put on hold") | pick an option | Confirm option |
| Choosing | write instructions | Written instruction |
| Choosing | Put on hold | Sending (the note of this id is removed) |
| Confirm option (sentence, comment, files, Answer, Stop) | Answer | Sending |
| Written instruction (TextEditor, files, Send; disabled while text and files are empty, Stop) | Send | Sending |
| Confirm option / Written instruction | Stop | Choosing (draft, comment, files, choice cleared) |
| Confirm option / Written instruction | the record is amended (new version) | unchanged (the reset on `amended` never fires: `ApprovalDecision(record:)` sets it to false) |
| Secret (inputMode = secret: field, Send, Cancel) | Send | value taken and field emptied, then Sending |
| Secret | Cancel | field emptied, then Sending |
| Sending (the whole form is replaced by the progress row; "Put on hold" is removed) | answer or hold accepted | input cleared (answer only); the record then makes it Answered or Held |
| Sending | answer or hold refused / outcome unknown / closed elsewhere / stale | the form it came from (typed input kept) with a note |
| Sending (secret) | accepted / unknown / refused / closed / stale | Secret, empty field, with a note. A refusal shows "Your answer is kept", which is not true for a secret |
| Held ("Resume") | Resume | Held with the button disabled (no progress row), then pending again, or a note |
| any pending state | the record becomes answered / cancelled | Answered / Cancelled |
| any state, detail column (Mac, iPad wide) | another decision is selected | the same view is reused: `choice`, `draft`, `comment`, `files` (and `secret`) stay and now belong to the newly selected decision. Defect: text typed for one decision can be sent to another |
| Sending for A, B selected in the detail column | A is accepted | the input shown for B is cleared |
| any state, sheet (iPhone, narrow) | sheet closed | all input dropped |
| any state | window or app closed | all input dropped; nothing is persisted |

### With the change (sending keeps the form)

Only the Sending rows change; every other row stays as above. `sending` is per decision id in `ApprovalsModel`.

| State | Event | Next state |
| --- | --- | --- |
| Choosing / Confirm option / Written instruction / Secret | a send starts | Sending: the same form, disabled as a whole; "Put on hold" stays, disabled. The progress row "答えを送っています…" is inserted under the form and an old note is removed |
| Sending | a second press, before or after the redraw | ignored (`ApprovalsModel` refuses a second send for the id; the form is disabled) |
| Sending | accepted, record not here yet | Accepted, waiting: the same form stays disabled, input not cleared |
| Sending / Accepted, waiting | the record leaves the status it was sent from, or is gone | input cleared (accepted answer only), progress removed; Answered, Cancelled or Held. The answered block replaces the form here |
| Sending | refused / outcome unknown / closed elsewhere / stale | the same form, enabled, typed input kept, with a note |
| Sending (secret) | any result | the field was emptied before the call and stays empty |
| Sending | the record is amended | stays Sending, form unchanged |
| Sending | the record becomes answered or cancelled before the result | Answered / Cancelled at once; the later result clears or keeps the input as above |
| Sending | the gate leaves ready/reconnecting (402, 401, update required), or the window crosses the wide width | the form is removed and its input dropped; the send goes on |
| Sending | the sheet or view is closed | the send goes on and its result still sets the note; the typed input is gone with the view (the failure note still says it is kept) |

The change keeps the form at the click. The swap to the answered block on acceptance remains, and the crash is not reproduced, so it is not proven fixed.

### Owner of typed input

`choice`, `draft`, `comment`, `files` belong to one decision id and are held in memory only. A typed secret is never kept. A send result touches only the input and note of its own id. These rows replace the detail-column, "Sending for A" and sheet rows above.

| State | Event | Next state |
| --- | --- | --- |
| A selected, input typed | B is selected | B's own input is shown (empty if none); A's is kept |
| B selected, A has kept input | A is selected again | A's choice, instruction, comment and files are shown again |
| A selected, secret typed | B is selected | the secret is emptied; coming back to A shows an empty field |
| sheet (iPhone, narrow) holds input for A | sheet closed, A opened again | A's input is shown again; the secret field is empty |
| the window crosses the wide width, or the gate leaves and returns | the same decision is opened | its input is shown again; the secret field is empty |
| Sending for A, B shown | A is accepted | A's input is dropped; B's input and note are unchanged |
| Sending for A, B shown | A is refused / unknown / closed elsewhere / stale | A's input is kept and A's note is set; B is unchanged |
| any state | A is no longer open (answered or cancelled) | A's input is dropped |
| any state | app closed | all input dropped; nothing is persisted |
| Sending (secret) | refused | Secret, empty field, a note saying the value was not kept and must be typed again (not "Your answer is kept") |
