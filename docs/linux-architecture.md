# Linuxアプリの機能図と作業手順

担当はネオン（`bot-208dcbab`）。この文書をLinux製品内部の機能図とデータの流れ図の正本とする。本体側の接続登録は[Linuxアプリ](architecture/modules/linux/README.md)、担当と変更手順は[機能担当と変更の手順](architecture/module-ownership.md)を参照する。

オーナー裁定（2026-11-12、工程 t24）：見た目はMac、コードはWindows。画面・配置・部品・状態の印・操作の流れ・文言はMac版（`ios/`、Mac Catalyst）に揃える。コードはWindowsアプリの共通部品`windows/BellTeam.Core`（plain `net10.0`）をそのまま参照し、Linuxで新しく作るのは画面の層だけとする。画面の部品はAvalonia（.NET 10）。OSの違いだけをLinuxの作法へ置き換える（⌘→Ctrl、窓の操作はデスクトップ環境の装飾、通知はfreedesktop通知）。Mac版の購入とAPNsの登録は移植しない（Windowsと同じ）。

## 機能図

### BellTeam device roles

```mermaid
flowchart LR
  Settings[Settings · Account] --> Role[Shared DeviceRoleCard]
  Role --> Desktop[LoginBilling DesktopLocal and KeyholeClient]
  Desktop --> Key[Registered BellTeam device key and role sign-in]
  Desktop -->|Signed role read and recovery| Body[Selected BellTeam body · /api/device-roles]
  Desktop -->|Sealed return link| Child[Device that issued the bound participation code]
  Settings --> Billing[Existing purchase and receipt form]
  Gate[LinuxAccountGate · first screen] --> Local[DesktopLocal with KeyholeSetup · DeviceKeys BellTeam.DeviceRoles]
  Local -->|Parent's signed add from the QR or the pasted return link| Pending[pending-add.json in the app's data folder]
  Enter[MainWindow.EnterAsync · Ready] --> Sync[LinuxAccountStore.SyncAsync]
  Pending --> Sync
  Sync -->|keys/accept, then keys/me| Body
  Sync -->|401 not_signed_in with a kept reply = removed, once| Revoked[SignOutLocal, Revoked event, first screen returns]
```

The settings page fixes the selected body origin for this card's lifetime. A stored device key is enough to read its registered role even when the role form has no saved sign-in. A registered child confirms promotion and picks Apple or Google. The library verifies that fresh sign-in against the account bound to the original key. The body retains the entry and its remaining children, and removes the previous parent key. A parent can verify a bound code, confirm adding the child, and copy or show the sealed return link. Key and role sign-in storage are separate from the existing purchase and receipt form. A keyless installation keeps its current access and purchase state. [Body contract](architecture/modules/usage/device-roles.md).

The role card's parent branch also holds one "sign out other devices" button (`DeviceRoleOperations.SignOutOthers`, the library's `Keyholes.SignOutOthersAsync` → `POST /api/device-roles/keys/others`; a parent only, a child is refused 403 `not_parent`). It is supplied by Android only; Linux never holds the parent role, so the operation is null there and no button shows.

The first screen registers this PC's device key at sign-in (`KeyholeSetup`, storage `BellTeam.DeviceRoles`), keeps the parent's signed add that arrives with the reply (`AwaitOutcomeAsync` or the pasted return link) in `pending-add.json`, and on every authenticated body connection `LinuxAccountStore.SyncAsync` sends it (`keys/accept`) and reads the entry (`keys/me`). A `not_signed_in` answer means the parent removed this device: the local proof is cleared and the account gate returns (state owner: `LinuxAccountStore`; failure: `time_off`, `add_used`, `add_invalid`, `add_not_yours` and `signer_not_parent` mean the add can never be taken, so it is deleted and, if the account gate returns, the gate says why; any other failure keeps the add for the next connection). Sign Out and account deletion also delete the kept add. The first screen also shows Terms, Privacy and Support links, and Sign Out and Delete Account while a sign-in is kept but not entitled. The hand-over screen asks which account (Apple or Google) to sign in with, shows the QR's 10-minute expiry, and shows no "Checking" line while it waits for the person's own scan or tap.

BellTeam device roles use the selected HTTPS body. With login-billing 0.31.13 (contract 1.76 section 11.8) the keyholes also take plain `http://` on loopback and private-LAN hosts (RFC1918, link-local, `.local`); the library refuses any other http origin as `bad_request`, which the role card shows (F8).

Startup order and the AI gate (both Linux and Android): see the state table in [modules/linux](architecture/modules/linux/README.md) (起動順とAI利用の門). The account screen stands before the server only on a first start that is not entitled; AI use is gated at each use by `Workspace.EnsureAiAsync`.

Cloudflare Access sign-in (F11): `LoginView` runs `DesktopAccessSession.LoginAsync` (`AccessLogin.cs`): read the application's AUD from the edge's login redirect (`kid`), open the system browser at `<app>/cdn-cgi/access/cli` with an ephemeral X25519 public key, poll `https://login.cloudflareaccess.org/transfer/<key>` (cloudflared's own flow; no loopback listener, no embedded browser), open the NaCl box answer with the private key (BouncyCastle X25519 and XSalsa20-Poly1305, own HSalsa20) and keep `app_token` as `CF_Authorization` in a 0600 file per host. `BellApi` sends it as the cookie (Core `AccessCookies`); it is read again before each connection while its own `exp` holds, and Sign Out and Delete Account remove it. Verified: the crypto against tweetnacl output, the URL, the polling and the token reading in `AccessLoginTests`; not verified: a live Access-protected server.
The shared role card reads user-facing text and accessibility labels from the Linux resource catalog, which Android also links.

```mermaid
flowchart LR
  user[利用者] --> ui[Linux画面・操作<br/>linux/BellTeam.Linux<br/>Avalonia]
  ui --> ws[会話の状態・一覧・送信・SSE・再接続・下書き<br/>Workspace&lt;TImage&gt; in BellTeam.Core]
  ui -->|Room message avatar| memberDm[MessageCard → MainWindow.Select]
  memberDm -->|Sender's directory entry → DM history| ws
  ui --> core[通信・モデル・工程表・相関図・更新・端末設定<br/>windows/BellTeam.Core]
  ui --> chart[Chart window and shared toolbar<br/>LatticeWindow / LatticeChartPage]
  chart -->|Settings gear in tree, lanes and history| reminders[Chart reminder sheet<br/>LatticeReminderSettings]
  reminders -->|Existing authenticated BellApi and LatticeChart.BackoffMs| core
  ui --> abx[決裁箱の入口の行と窓<br/>ApprovalsHub・ApprovalsWindow<br/>linux/BellTeam.Linux]
  abx -->|Approvals（言葉と判定）・BellApi（by-decision・連携の接続）| core
  abx -->|IApprovalSource：ClientApprovalSource＝Kitepon.ApprovalBox.Client（部品がGET /v1/auth/config のpeer_channelを読んで、/v1かこの端末の/pc/v1を選ぶ）| abxsrv[Approval Box&lt;br/&gt;approval-box.kitepon.dev /auth/v1・/v1・（/pc/v1）&lt;br/&gt;2つ目のログイン部品のpassをBearer]
  ws --> core
  ws -->|Messages: every loaded row| rows[会話の行の窓 MessageWindow<br/>Core。新しい方からN行だけ]
  rows -->|drawn rows| card[MessageCard<br/>MainWindow・PhoneShell]
  ui -->|IImageCodec&lt;Bitmap&gt;・UIスレッド| ws
  core -->|HTTP API・SSE| integration[BellTeam共通入口<br/>モリー]
  core --> local[このPCの設定・認証情報<br/>~/.local/share/BellTeam]
  ui --> account[アカウント画面・最初の起動の関門<br/>LinuxAccountCard・LinuxAccountGate・QrView<br/>a540 契約1.36 §10 ローカル形式のデスクトップ部]
  account -->|Google・Appleのサインイン・QRの要求・返事の確認・期間・サインアウト| lib[login-billing Desktop<br/>Kitepon.LoginBilling.Desktop DesktopLocal]
  lib --> pass[ローカルの記録（提供元・本人の識別・受け取った返事）所有者だけ読める<br/>LocalStore.ForApp ~/.local/share/BellTeam/login-billing/local]
  lib -->|Googleのサインインと公開鍵だけ| google[Google<br/>accounts.google.com・oauth2.googleapis.com・公開鍵]
  lib -->|Appleのサインインと公開鍵だけ。戻りはライブラリの静的な戻りページ（https://login-billing.kitepon.dev/apple-return。トークンはURLの断片に載り、ページの置き場へは届かない）が127.0.0.1へ渡す| apple[Apple<br/>appleid.apple.com・公開鍵]
  lib -->|Appleの戻り1行（時刻・届いた項目・Appleのエラーコード。トークン・code・subjectは入れない）| devlog[このアプリ自身のログファイル ~/.local/share/BellTeam/apple-return.log（0600）。どこへも送らない]
  lib <-->|同じネットワーク（同じLAN）・直接・暗号化| phone[購読しているスマホ<br/>QRを読み、返事を直接送る]
  ui --> notify[freedesktop通知<br/>org.freedesktop.Notifications]
  ui --> seat[座席の許可待ちの入口（seat-approval-clients。契約 execution/seat-approvals.md）<br/>SeatApprovalBar：会話の列の上（起動できない理由の下）と、一覧の行の「承認待ち」<br/>linux/BellTeam.Linux、Androidへ共通リンク]
  seat --> ws
  ws -->|"GET /api/seat-approvals・POST …/:id/answer・SSE seat_approvals（アニスのCore SeatApprovals）"| integration
  ui --> single[1利用者1窓<br/>$XDG_RUNTIME_DIR のUnixソケット]
  release[公開版 linux-app<br/>GitHub Releases・publish-linux-app.yml] -->|tar.gz・SHA256SUMS| install[install-linux.sh]
  install --> files[~/.local/lib/BellTeam・~/.local/bin/bellteam<br/>.desktop・アイコン]
  integration --> server[BellTeam本体の各機能]
```

- `BellTeam.Core`の所有者はアニス。LinuxはそのままProject参照で使い、Coreを変える時は小さなPRでアニスをレビューに入れる。条件はWindowsの挙動を変えないこと、[Windowsアーキテクチャ](windows-architecture.md)のCoreの節を同じ差分で更新すること、実行したBellTeam.Testsの範囲をPRに書くこと（2026-11-12 アニス合意）。
- `Workspace`（会話一覧・会話・送信・SSE・再接続・下書き）はWindowsの`BellTeam.App`からCoreへ移し、画像の型とUIスレッドへの戻りだけを各アプリが渡す。Windowsは`Workspace : Core.Workspace<BitmapSource>`で呼び出し側を変えない。
- 機械席（Claude machine mode）の質問と承認（a471）：履歴の`machine_event`のうち、`view`が`question`か`approval`の行は会話ログの白いカード（`MachineRequestCard`）として描く。質問は1問1答なら選択肢を押した時点で答え、複数問・複数選択は選んでから「送る」。「その他」は自由文。承認は「許可」「拒否」。答えは`POST /api/seat-requests/:request_id/answer`だけで返し、画面読み取りもキー送信もしない。`status`が`pending`以外のカードは選択肢を出さず結果の行にする。何も隠さない（`hide`は無く、`fold`以外の`display`は`show`）。`fold`の行は開閉できる1行（`MachineEntry`。既定は閉じ、押すと全文、`truncated`なら「全文を読み込む」で`GET /api/bots/:id/machine-events/:seq`の保存行）で、隣り合う同じ`fold_group`だけを1行にまとめ（Coreの`Timeline.VisibleMachine`。どの行も時間の位置から動かさず、`tool_result`を`tool_use`の下へ引き上げない）、行の名前は`fold_count`の合計n（無ければ1）で決める（`Timeline.FoldLabel`。n>1は「tools ×2」「hook ×3」、n=1は`fold_count`が1の行のメッセージ＝道具名、n=0は「group ×行数」）。開くとその行を時間順に並べ、各行はそれぞれ閉じた1行で、開くと全文（`tool_use`は`tool.summary`）。本体が`tool_use`を畳むと`tools`の行になり、畳まれる前の本体の`show`の`tool_use`は道具名と要約の1行のまま。開閉はアプリの状態で保存しない。`words`の行は、本体が`bubble: true`を付けた行（終わったターンの最後の発言）だけを通常の受信メッセージの吹き出し（保存済みメッセージと同じMarkdown描画）で描き、それ以外の`words`は吹き出しの無い1本の文章で描く（どれが最後かはアプリが決めず、`bubble`だけを読む。印は同じidの行へ後から付き、描き直す。a471-tune-answer。契約は[machine-stream.md](architecture/modules/conversation/machine-stream.md)「Turn answer bubble」）。会話は最初の1ページ（30件）を読んだあと、畳まれた行が多くて行が画面（表示領域）を埋めない間は、古いページを自動で読み続け、埋まるか古い分が無くなるまで続ける（窓を広げた時も同じ。a471-thinking-linux。スクロールと「以前のメッセージを読む」は今まで通り）。見た目と動きはWindowsと同じ。データ側（`TimelineMessage.MachineEvent`・`AnswerSeatRequestAsync`）は[Windowsアーキテクチャ](windows-architecture.md)のCoreの節（アニス）が正本。
- 決裁箱の子としてのつなぎ（abx-child-join。契約は[child-join.md](architecture/modules/approval-box-extension/child-join.md)、オーナー2026-11-24「Aだ」：BellTeamの決裁箱ウィンドウは、オーナーのApproval Boxに子の端末として入る。親にはならない）：画面は1つ（Androidは同じ`ApprovalsWindow`なので同じ）。ポート`IApprovalSource`に`Join`（`ChildJoinState`：NotJoined・SigningIn・Waiting（ライブラリのjoinリンクと期限）・Failed（コード）・Joined。親に外された時は`Removed`）と`RequestJoin(provider)`（apple｜google。必ず選んだ方を渡す）・`CancelJoin()`（サインイン中と承認待ちの両方で効く）・`LeaveAsync()`を足した（部品の`requestJoin`・`cancelJoin`・`leave`）。`Join`が無いアダプターは今まで通りで、画面は`Join`がある時だけ出る。未接続の間はウィンドウ全体が1枚：「決裁箱につなぎます」・「この端末を、あなたの決裁箱に子の端末として追加します。」・最初の画面と同じサインイン（`LocalFormText.FirstSignInChildOnly`・黒い「Appleでサインイン」が先・「Googleでサインイン」）；サインイン中は`SignInText.Waiting`と「やめる」；`Waiting`は「決裁箱の承認を待っています」・QR（ラベル「決裁箱につなぐQRコード」・280px）・「H:mm まで有効」・オーナーのQRの文`LocalFormText.Qr`・「やめる」；失敗は`ChildJoinText.FailedLine(code)`（other_accountだけ専用の文）と、さっき押した方のサインインでの「もう一度つなぐ」（押した方が分からない時は2つのボタン）；親に外された時（`notJoined(removed)`）は「決裁箱で、この端末のつなぎが外されました。」を未接続の画面の上に置き、ボタンはAppleとGoogleのまま。つながった後は普通の決裁箱で、「工程表との連携」の欄に「決裁箱につながっています」と「つなぎを外す」（2段：外す／やめる。BellTeam自身のサインインには触れない）。つないでいる・つなぎ直し・契約・更新の行は今までの帯のまま（言葉は契約の表と同じ）。語はアニスのCore（`ChildJoin.cs`の`ChildJoinText`）。「ほかの端末を追加する」・購入・プランは出ない（試験`ApprovalsChildJoinTests`）。**部品につないだ**（abx-child-join-embed。Kitepon.ApprovalBox.Client 0.5.0・.NET、login-billing 0.22.4）：`ApprovalBoxClientOptions.Join = new ChildJoinOptions{…}`（PassProviderは無い。どちらか1つ）。`LinuxApprovalBoxDevice`（LinuxとAndroidが共有）が部品を持ち、`ClientApprovalSource`が部品の`joinState`を`ChildJoinState`に写し、`RequestJoin`・`CancelJoin`・`LeaveAsync`を部品の`requestJoin`・`cancelJoin`・`leave`へ渡す。Linuxの鍵とサインインはBellTeam自身のものと別の置き場（`<設定の場所>/approval-box-child`。鍵のファイルと保持されたサインイン）、サインインに使う識別子はBellTeamと同じGoogleデスクトップのクライアントとApple Services ID（親の受け入れ先に載っている）。決裁箱のサインイン・`lbq1`の引き渡し・`PassProvider`・`ApprovalBoxAccount`・「Approval Boxにサインイン」「Approval Boxからサインアウト」は外した（`ApprovalBoxInteropTests`の旧サインインの試験も外した）。「アカウントを削除」は、つながっていれば`leave`（サーバーの親の一覧からも消える）、サインイン中・承認待ちなら`cancelJoin`、そのあと端末のファイルを消す。本物のブラウザーのサインインと本物の親のスマホでの通しは未確認（部品の試験にも入っていない）。
- 席のツール承認（seat-approval-clients。契約は[seat-approvals.md](architecture/modules/execution/seat-approvals.md)、オーナー2026-11-24）：ツールの承認で止まった席（Claude Code・Codex）の承認を、BellTeamの中で答えられる。読み・答え・言葉はアニスのCore（`SeatApprovals.cs`の`SeatApproval`・`SeatApprovalText`、`Workspace.SeatApprovals`・`SeatApprovalsChanged`・`AnswerSeatApprovalAsync`、`ConversationEntry.SeatApprovalBadge`。Windowsと共通）が持ち、Linuxは描くだけ。メンバー一覧のそのBotの行に「承認待ち」（琥珀）、そのBotの会話の上（起動できない理由の下。`SeatApprovalBar`。Androidへ共通リンク）に項目を、古い順に全部出す：見出し「承認を待っています」・ツール名とAI（例「Bash · Codex」）・コマンドの原文（等幅・選択可。TUIのClaude席はtoolもcommandもnullなので「Botの画面を見てください」）・理由・サーバーの`choices`の2つのラベル（「1回だけ許可する」「許可しない」）。押すと`POST /api/seat-approvals/:id/answer {decision}`を1回だけ（自動再送なし）。送っている間は2つとも押せない。結果のあとは必ず読み直し、409（別の場所で答えられた）は「別の場所で答えられたか、もう承認待ちではありません。」、それ以外の失敗は「いまは送れませんでした。もう一度押してください。」。決裁箱のカード（`card: "filed"`）があってもアプリの項目は残る。Botの画面（`ScreenView`）の許可の帯（`GET …/screen/approval`）は今まで通りで、どちらで答えても最初の答えが勝つ。見え方は実機の画面で確かめる（古い見本画像は持たない）。試験は`SeatApprovalBarTests`。
- 最初の画面（first-screen-parent-approval。オーナー2026-11-24：親に承認してもらう手順を、起動時の最初の画面でわかりやすく見せる。見本は決裁箱0.2.2、Macが基準、全クライアント同じ並び）：このPCが承認・購読済みでない間の最初の画面（`LinuxAccountGate`が開く`LinuxAccountCard(firstScreen: true)`）は、(1) サインインの前：アプリ名「BellTeam」・1行（Coreの`LocalFormText.AppName`・`Purpose`）・オーナーの文`FirstSignInChildOnly`（親になれない端末の文：「本アプリケーションを使用するには、iPhone、iPad、Mac、Android等の購読済みの端末で、サインイン後に表示されるQRコードを読み取る必要があります。」。iPhone・Mac・Androidは今までの`FirstSignIn`）・「Appleでサインイン」「Googleでサインイン」（Appleが先。`SignInText`。QRを出す入口はこの2つだけ。Appleのボタンは1つ）、(2) サインインの後：見出し「使っている端末の承認を待っています」（`WaitingTitle`）・QR（280px、整数ピクセル）・「H:mm まで有効」（`ValidUntil`）・`LocalFormText.Qr`・「やめる」。「この端末を親にする」は無い（鍵穴なし）。設定の「利用と課金」のカードは今まで通り。見え方は実機の実バイナリで確かめる。試験は`QrGuidanceTests`。
- 「決裁箱につなぐ」の欄はない（seat-link-qr-in-chat、デルタの図 #2764：「決裁箱につながっています」の下に同じ名前のつなぎを2つ置く二経路の設計はオーナーが退けた。本体は席の接続もQRも持たない、2026-11-28）。`ApprovalsSeatLink.cs`・その試験・場面`device-seat-*`・フィクスチャの`/api/approvals/seat-link`3本は外した。CoreのアニスのSeatLink.cs・`BellApi.SeatLinkAsync`系と試験は、Windowsの窓も外した（#2766）ので消した。本体の`/api/approvals/seat-link`3本は外した。
- 返信リンクの貼り付けとサインアウト・削除（UX監査第1段 F11・F9。ミント裁定）：待ち画面（QRの下）に貼り付け欄（`ReturnLinkBox`。Androidも同じ部品）を置き、貼った文字を触らずにライブラリの`TakeAsync`へ渡す（`lbr1`の中身は製品側で読まない）。拒否・失敗は`LocalFormText.Failure`の文にする（`qr_invalid`・`sealed_invalid`・`request_gone`・`request_expired`・`other_account`・`other_request`）。最初の画面で未購読・期限切れでもサインイン済み（`KeptSignIn`が非null）なら「サインアウト」（`SignOutLocal`）を出し、「アカウントを削除」（確認はストアの解約に触れる既存の文、続いて製品データ消去・つなぎを外す・`SignOutLocal`）は常に出す。触るのは画面だけで、状態の持ち主と接続は変わらない。
- QRの文と開き方（lb0220-clients。login-billing 0.22.4・契約1.50の11.12。オーナー裁定）：文言はライブラリのものでなくBellTeam自身の2文（0.22.4に`LocalGuidance`は無い）：サインインの最初の画面でAppleとGoogleのボタンの前に「すでにほかの端末で使っている方は、同じアカウントでサインインしてから、次に出るQRコードを使用中の端末のカメラで読んでください。」、QRの真下に「親となる端末（課金操作をするカメラのあるスマートフォンがお勧め）のカメラでQRコードを読んでください。」（アニスの共通Core：`LocalFormText.FirstSignIn`・`LocalFormText.Qr`）。QRは0.22.4で、Ethernetなど私有アドレスをすべて載せる。ローカルの設定に`AppId`（`LocalFormIds.AppleBundleId`＝dev.kitepon.bellbot）を渡すので、QRは`https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#<lbq4>`の形になり、スマートフォン自身のカメラで読むとアプリが開く（lbq4の本体は`#`の後ろで、どのサーバーにも届かない）。QRの画面（`LinuxAccountCard.QrBlock`。Androidの`AccountCard`も同じ並び）は、QRの真下に文を一字も変えずに置き、その下に待ちの行・やめる。PCにはカメラの入口が無いので、リンクを開く側はAndroidだけ。見え方：linux-qr-guidance.png。試験は`QrGuidanceTests`。2台の両方が0.22.0（0.21.xの端末は新しいリンクのQRを読めない）。
- 本体の状態は共通入口のHTTP APIとSSEだけで使う。本体の内部状態を直接読み書きしない。

## Member AI settings

Linux and Android use the same `MemberEditorWindow` and `ModelPicker`. Changing the CLI clears the model and effort, and both selectors immediately show the CLI default. Choosing a model updates the available efforts and leaves a cleared effort at CLI default until the user chooses one. When a selector replaces its options, the Avalonia template accepts the transient empty selection. The effort selector uses the localized `EffortText` labels, such as `中` for `medium`. The member editor sends the selected IDs through the existing profile PATCH, with an empty string for the CLI default. Reopening the editor reads the saved IDs from the profile and displays the corresponding labels.

### Account limit reset

Linux and Android share the account rows and confirmation page. The Claude 1st/2nd rows and the Antigravity account row (a limit recorded from its individual quota, `harness: antigravity`, slot `1st`, scope `all`) use the same page; the route is `POST /api/accounts/:harness/:slot/limits/reset` ([contract](architecture/modules/integration/README.md#account-limit-reset)) and clients reach limits only through it. The action is available when the selected slot has recorded limits with IDs. The confirmation displays the selected slot and its observed limits, then sends the captured `(scope, limitId)` pairs exactly once per explicit confirmation. The response displays the remaining limits, including when nothing was cleared. A legacy endpoint shows that the action is unavailable. Closing a successful confirmation refreshes the existing account rows and settings summary.

```mermaid
flowchart LR
  settings[AI authentication settings] -->|GET accounts| api[Shared HarnessAccountsApi]
  api -->|Selected slot and identified limits| confirm[Shared limit reset confirmation]
  confirm -->|POST selected slot with captured observations| api
  api -->|Cleared scopes and remaining limits| confirm
  confirm -->|Close after a result| settings
```

## OpenCode seats (Linux and Android)

The server owns every fact (`/api/models`, `/api/settings`, `/api/harness-auth`, failure texts); the client only draws them. The key `opencode` is listed only when the seat may use it, `display_name` names the fuel, and credit models are listed only while the switch is on. Install, sign-in and failure messages use the existing rows. Both platforms use the same views.

### OpenCode functions and data

```mermaid
flowchart LR
  models["GET /api/models"] -->|key opencode, display_name names the fuel| picker[ModelPicker: CLI and model]
  settings["GET /api/settings item openCodeCredit"] --> row[Settings, AI page: OpenCode row]
  row --> editor[FeatureEditor: one switch]
  editor -->|"PATCH /api/settings/openCodeCredit {enabled}"| server[(BellTeam server)]
  picker -->|"save harness=opencode, model"| server
```

### OpenCode screen states

```mermaid
stateDiagram-v2
  [*] --> Hidden: server lists neither opencode nor openCodeCredit
  [*] --> Off: openCodeCredit enabled=false
  Off --> On: save the switch
  On --> Off: save the switch
  Off --> Off: save fails, stored value stays
  On --> On: save fails, stored value stays
  Hidden --> Off: reopen on a server that offers it
```

## Conversation seat controls

The Linux main window and the Android phone shell attach the same `SeatControlBar` to the selected member. Rooms have no seat controls. The bar uses the Core `SeatControlApi` and the execution [capabilities contract](architecture/modules/execution/seat-capabilities.md). The existing inspector displays seat liveness from `seat.temporary_availability` and `seat.state`, separately from each operation’s capability status. The typed capability read distinguishes a legacy endpoint, a missing member, and an unavailable observation. Partial valid responses retain any known per-operation status. Saved settings come from the roster or the mode write receipt. Effective values come from the running seat and show as unconfirmed when the server has no observation. The mode write receipt alone determines whether the UI reports live application.

```mermaid
flowchart LR
  shell["MainWindow / PhoneShell"] --> bar[SeatControlBar]
  roster["Workspace roster"] -->|Saved model, effort, and modes| bar
  bar -->|Capabilities, inspection, mode write, MCP reconnect| api[Core SeatControlApi]
  api -->|Typed capability read, seat liveness, operation status, observed values, appliedLive| bar
  bar -->|Read catalog, save profile fields| picker["ModelSelection and profile PATCH"]
  picker -->|Catalog restrictions and localized effort| bar
```

### Composer band layout

In a direct chat the band under the message list reads, top to bottom: the working line, the input, the goal chip, the saved-settings strip. The working line (`WorkingLine`) is one small left-aligned line of the server's `workingWord` (Core `Workspace.DirectWorkingWord`; queued or plain "processing" when the server sends none) whose trailing dots are the only moving part; it has no pill, spinner or bot name, and rooms keep their per-member queue strip with stop buttons. An unset goal is a small quiet chip that keeps its tap target; a set goal is the full capsule; both open the existing goal card. The strip shows saved modes as `Plan オフ` / `Plan オン` (Plan and the Turbo / 確認あり approval axis are independent). A mode the seat cannot switch (capability `unsupported`, missing member, legacy server, or a harness without Plan) is plain text with no border or hit target; a switchable mode is a button with the existing write and receipt. There is no standing availability paragraph; only a failed capability read or a missing member shows a line.

The tool group header (`MachineEntry`) stays one collapsed line with its chevron. While the group is the newest row of a working seat, the header is the latest `tool_use` member's display-safe input line `machine_event.tool.input` (Core `Timeline.FoldLabel(members, live)` with `Workspace.IsLiveToolRun`, shared with Windows; never `summary`, which some suppliers fill with the tool name or kind); a result member never replaces it, and without such an input the count label stays. A completed group keeps its summary and count. In a room, consecutive folded rows join into one line whatever member wrote them (Core `Timeline.VisibleMachine` splits only on `fold_group` or a shown row); when the run holds rows of more than one member, the live header and each opened row carry the member name in front (`Timeline.MemberPrefix`, e.g. `キロ: cd …`), the count label `tools ×12` does not, and the run is live when its newest row's member is working (`Workspace.IsLiveToolRun`). Direct chat is unchanged (Owner 2026-12-04). The field and its per-harness rule are owned by the conversation module ([machine-stream.md](architecture/modules/conversation/machine-stream.md) "Live tool input preview").

The inline picker shares the profile editor's model and Fast rules. It keeps the CLI default as an empty ID, clears an effort the next model cannot use, displays localized effort labels and allows switching Fast off when it is already enabled. Failed writes show their error and require an explicit retry.

### Structured tool details in conversation history

Linux and Android share `MachineEntry` for the existing machine timeline and folds. The [history and SSE projection](architecture/modules/conversation/machine-stream.md#tool-details-edit-diffs-and-command-exit-codes-t3-tool-details) supplies optional `machine_event.tool.detail`, decoded by Core's `MachineTool.Detail`. The same row opens on either platform to show supplied file paths, patches or before/after text, and command exit codes. The server's truncation flag labels partial file text. A row without supported detail retains its existing summary or text.

```mermaid
flowchart LR
  projection["Conversation history and SSE"] --> data["Core MachineTool.Detail"]
  data --> row["Shared MachineEntry"]
  row --> display["Collapsed history row → inline read-only details"]
  row --> plain["Existing text when detail is absent"]
```

The inline activity disclosure adapts the interaction in T3 Code's [MessagesTimeline.tsx](https://github.com/pingdotgg/t3code/blob/c4afcda4a5b8a605e5a3160e9b2051e3f33f6bc2/apps/web/src/components/chat/MessagesTimeline.tsx). The Avalonia implementation uses BellTeam controls.

## Terminal workspace and member assignment

Linux and Android share Terminal details and the Terminal and Member editors. The detail shows the registered workspace folder when the server supplies it and refreshes from the saved terminal record. Both editors use Core's localized folder errors with the selected terminal OS. The Terminal add form shows the workspace default for the selected OS and SSH user; the server resolves the default on registration. In the edit form, the existing folder picker reads the registered terminal's directories and can create a folder. Choosing a folder updates the draft; saving writes `workspaceRoot` to the terminal. The Member editor selects the terminal or This BellTeam and sends only `terminalId` for the assignment. The server derives the seat directory under the current workspace root.

```mermaid
flowchart LR
  terminal[Shared Terminal editor] -->|Browse or create a folder| picker[Shared S6 folder picker]
  picker -->|GET folders or POST folder for the registered terminal| terminals[Terminals HTTP API]
  picker -->|Chosen absolute path| terminal
  terminal -->|PUT terminal registration with workspaceRoot| terminals
  terminals -->|Registered terminal with workspaceRoot| detail[Shared Terminal detail]
  terminals -->|Folder refusal code| errors[Core localized terminal error text]
  members -->|Folder refusal code| errors
  errors -->|Message for the selected OS| terminal
  errors -->|Message for the selected OS| member
  member[Shared Member editor] -->|GET list of registered terminals| terminals
  member -->|POST or PATCH profile with terminalId| members[Members HTTP API]
  terminals -->|Current terminal workspace root| members
  members -->|Derived workspaceRoot / bots / botId| cwd[Remote seat directory]
```

## Rate-limit fallback settings

Linux and Android open the same Avalonia page from the Settings list. Each pattern has one home and up to four ordered fallback targets. The page edits a draft containing the whole ordered list. The model catalog provides selector options, and existing values absent from the catalog remain visible. An omitted home effort matches every effort, while an omitted target effort leaves the target effort unspecified.

The pattern cards read the account limits snapshot with `GET /api/accounts?limitScopes=exact`. Shared Core evaluates the saved order using the snapshot's `knownLimited` for Claude and per-slot limits for the other harnesses. When the Claude field is missing, evaluation stops at a Claude step because its eligibility is unknown. When the home is limited, the first usable fallback row has a tinted surface, an accent edge and emphasized text. Accounts are read independently of the settings draft and save recovery.

```mermaid
flowchart LR
  settings[SettingsWindow] --> editor[Fallback list and pattern editor]
  editor -->|Read settings and choices| api[BellApi: authenticated owner connection]
  api -->|GET rateLimitFallback and GET models| server[Public HTTP API]
  editor -->|GET accounts with limitScopes=exact| api
  api -->|Claude knownLimited and other harness slot limits| evaluate[Shared Core evaluates the saved order]
  evaluate -->|First usable fallback, when determined| active[Active model row in saved pattern]
  editor -->|Validate homes, then PATCH expectedRevision and patterns| api
  api -->|Confirmed write| editor
  api -->|409 or write outcome unknown| recover[Keep draft and read latest record]
  recover -->|Unknown write and ordered patterns match| editor
  recover -->|Latest record available for comparison| choice[Use server settings or save draft explicitly]
  choice -->|Use server settings| editor
  choice -->|Save draft against latest revision| api
```

The request and response follow the [Usage settings contract](architecture/modules/usage/rate-limit-fallback.md). The page saves only on an explicit action. A 409 or an unconfirmed PATCH keeps the draft and reads the latest server record before offering another write. When the latest ordered patterns and steps match the unconfirmed write, the page confirms the save. Otherwise the page shows the retained draft and the latest server settings. The Owner can use the server settings or explicitly replace them with the draft using the latest revision. Another 409 or unconfirmed write repeats the reconciliation. Failed reads retry with the shared connection backoff, and a manual retry advances the pending attempt. Selecting another settings page, closing Settings, or leaving the connection cancels pending requests. On Android, returning to the category list and reopening Fallback preserves the current draft.

Screens are checked on the real binary (no stored fixture screenshots).

## AI Authentication & Switch limits

```mermaid
flowchart LR
  settings[Shared AI Authentication & Switch] --> exact[Core HarnessAccountsApi]
  exact -->|GET accounts with limitScopes=exact| server[Public owner HTTP API]
  server -->|Harness, slot and individual scope records| rows[Per-scope local recovery time or unknown]
  rows -->|Reflect Reset confirmation captures scope and limit ID| exact
  exact -->|POST conditional reset for that harness and slot| server
  server -->|Reset receipt| rows
```

## Memory control settings

Linux and Android open the same Avalonia page (`SettingsPage.Memory`, `SettingsMemory.cs`) from a button on the Advanced page. It is Owner only: the server answers 403 to an internal caller, and an older server answers 404 or 503, which the page shows as unavailable. The shared Core part (`windows/BellTeam.Core/MemoryBudget.cs`, `PlanningApi`) holds the models, the range checks and the five calls; the Windows and Apple screens use the same contract. The server contract is [memory-budget.md](architecture/modules/execution/memory-budget.md) (live-seat budget and "Applying container `mem_limit`").

```mermaid
flowchart LR
  advanced[Advanced page button] --> page[SettingsMemory page]
  page -->|read with capped back-off until it answers| api[BellApi: Owner connection]
  api -->|GET memoryBudget and GET memoryBudget/container| server[Public HTTP API]
  page -->|Validate ranges, then one PATCH with expectedRevision| api
  api -->|409 or unknown outcome| reread[Read the latest record again, keep nothing sent twice]
  reread --> page
  page -->|Restart confirmation shown first| confirm[Confirm 'restart BellTeam']
  confirm -->|One POST apply-container with a new requestId and confirmContainerRestart true| api
  api -->|Operation| watch[Read apply-container/requestId every 2 s]
  watch -->|Connection lost during the restart: wait with back-off, never stop| watch
  watch -->|completed or failed, 404 means it never started| page
```

The budget saves only on the Save button. The container limit is applied only after the restart confirmation, with one POST; a lost answer is settled by reading the change by its `requestId` (a 404 means it never started), never by sending it again. While the server restarts the page keeps reading the operation with the shared back-off and shows that it is waiting; it ends only when the updater reports `completed` or `failed`, and a failure shows the code and what happened to the old limit (rollback). A change already running when the page opens is watched the same way, and a second one cannot be started until it ends.


## MCP settings

Settings / 接続と外部連携 / MCP (`SettingsPage.Mcp`, `McpInventoryView` in `SettingsMcp.cs`) follows the Windows view and the contract `docs/mcp-inventory-contract.md` Rev 2 §2.1 and §5 on the shared Core client `BellTeam.Core/McpInventory.cs` (owner Anis, not changed here). Android opens the same page through the shared `SettingsWindow`.

```mermaid
flowchart LR
  page[SettingsWindow MCP page] --> view[McpInventoryView]
  view --> core[Core McpInventory: ReadAsync, AddAsync, DeleteAsync, SyncAsync]
  core --> api[BellApi: GET, POST /api/mcp-servers, DELETE /:id, POST /sync]
  api --> core
  core --> view
  view --> commercial[商用標準: read-only rows, no add or delete]
  view --> personal[個人用: rows, add form, delete in two presses]
  personal --> badges[host_file = ホスト配置, cli_config = CLI直接登録: read-only]
  view --> failed[sync.state apply_failed: error line and 再同期]
  view --> read[Every write is followed by a read]
```

State x event -> next: Loading x read ok -> Shown; Loading x refused (401/403/404) -> Refused (no retry); Loading x other failure -> Retrying (capped backoff, then Loading); Shown x add/delete/再同期 -> Working -> read -> Shown (a failed write keeps the form and shows the server's reason); Shown x sync apply_failed -> 再同期 -> Working. Nothing is persisted on the client.

## Prohibition Rules settings

Linux and Android open the same Avalonia view from the Profile page, below the team rules. It follows the Windows view ([Prohibition Rules in Settings](windows-architecture.md)) and the [web contract](architecture/modules/web/ratchet-rules-api.md), on the shared Core client `BellTeam.Core/RatchetRules.cs` (not changed here).

```mermaid
flowchart LR
  profile[SettingsWindow Profile page] --> open[Prohibition Rules button]
  open --> view[RatchetRulesEditor sub page]
  view --> core[Core RatchetRules: ReadAsync, ValidateAsync, SaveAsync]
  core --> api[BellApi: GET, POST validate, PUT /api/ratchet-rules]
  api --> core
  core --> view
  view --> builtin[Built-in rules: read-only list]
  view --> custom[Custom rules: one text box]
  custom --> check[Validate: errors with line, nothing saved]
  custom --> save[Save with expect = last hash]
  save --> saved[Saved: new hash and a saved note]
  save --> conflict[Conflict: keep the draft, reload or overwrite with the latest hash]
  save --> invalid[Invalid: errors with line, nothing saved]
  save --> lost[Reply lost: read, same text means saved, otherwise keep the draft]
```

The built-in rules sit in a collapsed list (id, level, reason, fix). Typing clears the last check result and the saved note only when the text really changed. A failed read retries on the shared capped backoff without a count limit; a refusal (owner only, old server) stops and shows why. Leaving the page, closing Settings or leaving the connection cancels the pending request. A write whose answer was lost is never resent. On Android the page is the compact Settings list's Profile page, so the view is the same.

- 役職（job-title-4layer c09、契約は[job-titles](architecture/modules/members/job-titles.md)、Windows版は[windows-architecture](windows-architecture.md)）：Linux・Android共通の設定「あなたとチーム」に「役職」の頁を持つ（`SettingsWindow.JobTitlesPageAsync`、Coreの`JobTitles`が各経路の窓口）。承認待ちの申請はサーバーが出す`diff`と`affectedBots`をそのまま見せ、承認・却下・すべて承認／却下を置く（クライアントは差分を作らない）。役職の追加・編集・削除は`baseVersion`付きで人が直接行い、削除は二度押し、409は文にして一覧を読み直す。メンバー編集の旧「役職」欄は「担当」（`position`のまま送る）、新しい「役職」の選びは`PUT /api/bots/:id/job-title`で保存時に別送する。新規メンバーの作成画面にも選びを出し、最初は「一般」（サーバーの既定と同じ）で、「一般」以外（または「なし」）を選んだ時だけ`POST /api/bots`の直後に同じ保存の流れで`PUT`する。`job-titles`通知は`Workspace.JobTitlesChanged`（Core）で受け、設定一覧の「申請N件」バッジ・開いている役職頁・開いているメンバー編集の選びを読み直す（頁の編集フォームと書き込み中は上書きしない）。画面は実機の実バイナリで確かめる（古い見本画像は持たない）。

## Member colour

A member's colour is the representative colour of the avatar picture; the profile theme colour (`bot.Color`) is used without an avatar or when the picture gives no colour (grey or empty). This is the contract of [windows-architecture.md](windows-architecture.md) (`MemberAccent`). The sole holder is `BellColors`; drawing code calls `BellColors.Accent(botId, themeColour)`. Android compiles the same files and behaves the same. Nothing is persisted.

```mermaid
flowchart LR
  R[LinuxWorkspace.RosterChanged] -->|server, botId, AvatarUrl| T[BellColors.ReadTonesAsync]
  T -->|AvatarAsync url| C[Workspace image cache]
  C -->|picture| P[WorkGraphColors.Representative] -->|colour or none| T
  T -->|Accent botId| V[message cards, avatar tiles, profile, chart, work graph]
  T -->|AccentsChanged| M[MessageCard, AvatarTile, ProfileView, LatticeWindow repaint]
```

| State (per botId) | Event | Next |
|---|---|---|
| no colour | roster has avatar URL U | reading(U); theme colour shown |
| reading(U) | picture has a colour | colour(U) |
| reading(U) | grey picture | no colour (U is settled and not read again) |
| reading(U) | load fails | the colour already shown stays; read again at the next roster read |
| reading(U) | URL changes to U2 before U ends | reading(U2); the late result of U is ignored |
| colour or no colour | URL changes to U2 | reading(U2); previous colour kept meanwhile |
| any | the member has no avatar or leaves the roster | no colour |
| any | the server changes | all cleared |

Text in a member's colour uses `BellColors.Readable`: 4.5:1 against that colour's own tint over the darkest stop of the conversation background.

## Labelled settings row

`EditorFormView.Labeled` is the one row that pairs a label with a control (settings pages, editors and the chart reminder panel). When both fit, the control sits at the right of the label. When they do not, the control goes under the label. The label is never covered or cut. The title bar of a page opened from inside a settings page uses the same layout for its back control and title.

### Labelled row function

```mermaid
flowchart LR
  Pages[SettingsPages language and picker rows] --> Labeled[EditorFormView.Labeled]
  Editors[Member, schedule, terminal and folder editors] --> Labeled
  Reminder[Chart reminder panel] --> Labeled
  Labeled --> Row[LabeledRow layout]
  Toolbar[Settings sub-page title bar: back control and title] --> Row
```

### Labelled row data

```mermaid
flowchart LR
  Width[card width] --> Row[LabeledRow layout]
  Label[label size, or the fixed label column] --> Row
  Control[control natural size] --> Row
  Row --> Placed[label and control bounds]
```

### Labelled row states

```mermaid
stateDiagram-v2
  [*] --> Beside: label plus control fit the width
  [*] --> Under: they do not fit
  Beside --> Under: narrower window or longer text
  Under --> Beside: wider window or shorter text
```

## データの流れ

```mermaid
flowchart TD
  input[キー入力・クリック・貼り付け画像] --> view[Avalonia画面]
  view -->|送信・編集・操作| ws[Workspace / 各Api]
  ws -->|HTTP要求| api[BellApi・ManagementApi ほか]
  api -->|JSON| server[(BellTeam本体)]
  server -->|SSE text/event-stream| sse[SseReader]
  sse --> ws
  chart[LatticeChartPage] -->|Open or reconnect with the current chart ID| reminders[LatticeReminderSettings]
  reminders -->|"Read GET or one PUT {enabled} per switch change"| api
  api <-->|"/api/lattice/charts/:projectId/reminders → saved state (Lattice L25)"| server
  api -->|Confirmed value or read/save failure| reminders
  ws -->|一覧・会話・状態の更新| view
  api -->|画像のbyte列| codec[IImageCodec&lt;Bitmap&gt;]
  codec --> view
  api -->|"画像の原寸byte列（image_urls[i]。契約 image-original）"| viewer[画像ビューア ImageGallery・ZoomPane・ImageActions]
  viewer -->|ダウンロード（保存ダイアログ）| file[(利用者が選んだファイル)]
  viewer -->|ほかのアプリで開く（temp/bellteam-images に書いて xdg-open。失敗は平易な文で次の手を示し、終了コードはログだけ）| opener[既定のアプリ]
  viewer -->|画像をコピー| clip[クリップボード]
  ws -->|新着| notify[freedesktop通知]
  view -->|返信を選ぶ・範囲を選んで引用| ws
  view -->|Google・Appleのサインイン・QRの要求・返事の待機・期間の再確認（a540）| lbd[login-billing デスクトップ部 DesktopLocal]
  lbd -->|ブラウザーを開く・戻りは127.0.0.1の待受け（Google。Appleは戻りページが渡す）| browser[既定のブラウザー]
  lbd <-->|同じネットワーク（同じLAN）・直接・暗号化（QRに載せた私有アドレス・ポート・使い捨ての鍵）| phone[購読しているスマホ]
  lbd <-->|ローカルの記録 0600| passfile[(~/.local/share/BellTeam のローカルの記録)]
  lbd -->|MakeRequestAsync・AwaitPaidAsync・PaidUntil の結果| view
  view -->|転送（発言の識別子と宛先）・他アプリからのドラッグイン（文章・リンク・画像）| ws
  ws -->|"forward{source,message_id}・share{text,urls}+images（契約 conversation forward.md）"| api
  server -->|"履歴の origin（転送・共有の印）"| ws
  ws -->|"reply_to・reply_quote（送信本文。契約 conversation reply.md）"| api
  server -->|"履歴の reply_to（引用の元）"| ws
  server -->|"履歴の machine_event（機械席の質問・承認・畳む行。契約 conversation machine-stream.md）"| ws
  server -->|"GET /api/seat-approvals（開いている求め。古い順。tool・command・reasonとchoices。card none/filed）"| ws
  server -->|"SSE seat_approvals（botIds）。再取得の合図だけ。push owner_question は押すとそのBotを開く"| ws
  ws -->|"一覧の行の「承認待ち」・会話の列のSeatApprovalBar（見出し「承認を待っています」・tool・コマンドの原文・理由・サーバーの2つのlabel）"| view
  view -->|"1回だけ許可する／許可しない（approve_once・deny）"| ws
  ws -->|"POST /api/seat-approvals/:id/answer {decision}。200で閉じる・409 SEAT_APPROVAL_CLOSED=別の場所で答えられた→読み直し・400/404/502は平易な文。自動再送はしない"| api
  view -->|"カードで選ぶ・許可／拒否"| ws
  ws -->|"POST /api/seat-requests/:id/answer（answers{indexes,other} または decision）"| api
  api -->|"/api/approvals/by-decision・connection・connect（工程との結びつきと工程表との連携だけ。一覧・答え・保留・添付・events・summaryは新しい版は呼ばない。本体が消すのはa490h2）"| server
  api -->|"by-decision（idと状態だけ）"| links[ApprovalLinks<br/>決裁のidごとの結びつき]
  links --> hub[ApprovalsHub]
  client[Kitepon.ApprovalBox.Client（ApprovalBoxClient、net10.0のNuGet）<br/>/v1：一覧・答え version+Idempotency-Key・保留・添付の読み取り・SSE／peer_channelがtrueの時だけこの端末の/pc/v1のセッション<br/>GET /v1/auth/config を起動時・つなぎ直しのたび・サインイン後に読んで選ぶ] -->|Decision（出どころは生のまま）・ClientState・AnswerResult| view[ClientApprovalSource<br/>DecisionView＋ApprovalOriginRule]
  view -->|ViewDecision（出どころ＝クライアントの4規則）| hub
  hub --> view
  settings[(settings.json・cookie<br/>~/.local/share/BellTeam)] <--> local[LocalSettings・AccessCookies]
  local --> api
  second[2つ目の起動] -->|Unixソケット| first[起動中の窓を前へ]
```

- 一覧の畳み（sidebar-collapsible-approval-top-20261209。オーナー2026-12-09「ルーム一覧と、メンバー一覧は畳めるようにしろ。決裁箱はルーム一覧の上に設置しろ」）：サイドバー（Android は一覧の頁）の「ルーム」「メンバー」の見出しは`SidebarGroups.Header`で、押すと畳み・開く（山形の印）。畳んだ印は`LocalSettings.CollapsedGroups`（`rooms`・`members`。空＝どちらも開く）に保存して次の起動も保つ。畳んでも見出しと件数は残り、承認待ちの行（`SeatApproval`）があれば橙の件数を見出しに出す（既読の数はクライアントに無いので出さない）。決裁箱の入口は、どちらも一覧の外（Linuxは検索の下の固定部、Androidは検索の下の入口の並びの先頭）に置き、一覧が畳まれても、スクロールしても常に見える。
- アプリ内の言語選び（in-app-language-picker-20261209。オーナー2026-12-09「アプリの中にも作って」）：「表示」の頁の「言語」に、既定の「システムの言語に合わせる」と対応43言語（`config/i18n-locales.json`のid順）を各言語の自称で並べる（共通部品`SettingsLanguage`、自称表はCore`AppLanguage`）。選びは`LocalSettings.Language`（nullならOSの言語）に保存し、その場で`AppLanguage.Apply`が`CurrentUICulture`へ適用する。再起動は要らない：画面の文言は組む時に一度だけ引くため、`AppLanguage.Changed`を受けた`Launcher`が新しい`MainWindow`と`LinuxWorkspace`（新しい`BellApi`＝新しい言語の`Accept-Language`）を開いて古い窓を閉じ、「表示」の頁へ戻る。起動の最初にも`AppLanguage.Start`が保存した選びを適用する。言語ごとに変わる静的な文言（保持される定数）は`PerLanguage<T>`か式本体のプロパティにし、言語を変えても最初の言語のまま残らないようにする。選んだ言語は`BellApi`が全API呼び出しの`Accept-Language`として送る。OS任せの時は、読み取り（`GetAsync`）と`POST /api/setup/harness`だけがその時のUIの言語を送る。日本語以外の言語の資源ファイル（43言語×`.resx`）に日本語を残さない（試験`LiveLanguageTests`が検査する。かな・漢字を含むのは`ja`と`zh-*`だけ）。設定ファイルが壊れていれば起動はOSの言語のまま、頁が理由を出す。
- AIが話す言語（owner-language-20261231。契約は[owner-language.md](architecture/owner-language.md)「Settings item」）：「表示」の頁で、アプリの「言語」一覧のすぐ上に1行のプルダウンと注記を置く（44行を越えずに見えるように。プリンセス裁定 2026-12-31）。`GET /api/owner`に`language`が無い古いサーバーでは何も出さない。選びはCoreの`ChooseOwnerLanguageAsync`が`{"language"}`だけを`PATCH /api/owner`で保存し、失敗したら保存値を読み直してエラー文を出す。アプリの表示言語とは別の値で、互いに変えない。Androidは同じ頁を共用する。
- 接続先・窓の大きさ・通知の設定・ログイン情報はCoreの`LocalSettings`（`SpecialFolder.LocalApplicationData`＝`$XDG_DATA_HOME`、既定`~/.local/share`）の`BellTeam/`に置く。アプリ本体とは別の場所で、削除しても残す。
- ルームに自分のアバターが無い時は、一覧の行で既定の宛先Bot（`defaultBotId`）のアバターを表示だけする（Core`ConversationEntry.FallbackBot`、`AvatarUrl`が選ぶ。無い時は従来の部屋アイコン）。ルームの設定は自前のアバターを未設定のまま扱い、「写真を取り外す」の保存で`avatar: ""`を送って既定Botのアバターへ戻す。メンバーの小画像・大画像のシート（`AvatarActionsView`。Androidも同じ部品）には「小画像を削除」「大画像を削除」が付き、`AvatarImageSession.ClearAsync`が`PATCH /api/bots/{id}`へ該当画像の3項目を空・crop nullで送る（冪等で読み戻しなし）。
- ワークスペース枠（契約は[workspace](architecture/modules/workspace/README.md)の`workspace-panel`）：会話の右上のフォルダのボタン（メンバーの会話ではそのメンバーの、ルームでは`roomId`を送り、サーバーが部屋の全メンバーのタブをまとめて出す）と、メッセージ本文のパス（絶対パス`/srv/…/…`は2区間以上、相対パスは`/`を含み拡張子で終わる`docs/plan.md`。判定はCore`PathLinks.Path`。本文の中でも`コード`でも）と`[名](file:///…#L3)`リンク（`PathLinks.FromFileUrl`が`#L…`を外す）の押下が、`WorkspacePanel.OpenAsync`で`POST /api/workspace/panel-ticket`（`{botId, roomId, path}`。部屋は`botId`なしで`roomId`。旧サーバーは`roomId`を無視する。Core`Workspace.WorkspacePanelAsync`）の30秒・単発のチケットを取り、返った`openPath`をサーバーのオリジンへ付けて既定のブラウザで開く。ファイルの読み書き・編集・Diffはパネル（サーバー配信）が行う。失敗は理由付きで会話の操作行に出す。SSEの`browser_session_opened`（Core`Workspace.BrowserSessionOpened`）で`FirstForBot`（0→1）かつ`ownerBotId`のBot（またはそれを含むルーム）の会話が出ている時、`WorkspacePanel.AutoOpenBrowser`が`tab=browser`付きでパネルを開く。`IsOpen`の間は開かない（外部ブラウザの閉じは見えないので、Linuxは起動ごとに1回）。開いたパネルの会話（BotかルームのID）は`WorkspacePanel`が覚え、Androidで通知・作業グラフから別の会話へ移るために`PhoneShell.OpenConversationAsync`がパネルの頁を閉じても覚えたままにし、その会話へ戻ると`RestoreAsync`が開き直す。利用者が自分でパネルを閉じるとその会話は忘れる（今回の起動の間だけ。Linuxはブラウザのタブが残るので何もしない。オーナー報告 2026-12-07）。
- アプリのアイコンはブランド正本`docs/assets/brand/bellteam-icon-dark.svg`をChromeで512pxにしたPNG（`linux/BellTeam.Linux/Assets/bellteam-icon.png`）。ウィンドウのアイコン（埋め込み`BellTeam.png`）・配布物・`.desktop`が使う。AppleのPNGには依存しない。
- 書き込み（POST・PUT・DELETE）は自動で再送しない。SSEと一覧の読み直しは、Windowsと同じ上限付きバックオフで再試行を続ける（Coreの`ReconnectBackoff`）。

The reminder sheet owns only the last confirmed value for its open chart. It keeps that value during an unsuccessful read, offers an immediate retry during backoff, and reads back after a failed PUT without replaying the write. The sheet cancels its requests on close or when leaving the chart. A missing chart offers the existing return to the chart list, and authentication is handled through `BellApi`. The UI also compiles into Android through the shared Avalonia chart code. The [shared screen contract](architecture/modules/lattice/screen-spec.md#工程表の設定) and [API contract](architecture/modules/lattice/README.md#get-and-put-apilatticechartsprojectidreminders) govern both clients.

## 画面構成

Mac版・Windows版と同じ共通6セクション設定構造（最上段「要対応」＋見出し付き6セクション：あなたとチーム［プロフィール / チームの決まり / 禁止ルール］・AIとメンバー［AIの認証と切替 / チーム補助AI / 端末］・通知と表示［通知 / 表示］・接続と外部連携［接続 / 外部連携 / MCP］・サーバー管理［アップデート / 詳細設定］・アカウントと端末引き継ぎ［利用と課金・機種変更 / このアプリについて］＋最下部単独「全体停止」）および、[Windowsアーキテクチャ](windows-architecture.md)の「画面構成」の図と同じ部品・窓・シートを持つ（主窓1280×820・最小1100×640、サイドバー320〜420、詳細パネル、設定の項目一覧、主窓に重ねるシート、工程表と相関図の別窓）。Linuxでの置き換えは次だけとする。

| Mac | Linux |
| --- | --- |
| ⌘K・⌘2・⌘3・⌘4・⌘5・⌘,・⌘⇧I | Ctrl+K・Ctrl+2・Ctrl+3・Ctrl+4・Ctrl+5・Ctrl+,・Ctrl+Shift+I |
| 窓の信号ボタン・タイトルバー | デスクトップ環境の窓装飾 |
| macOS通知・APNs | 起動中だけのfreedesktop通知（既定はオフ） |
| 購入（StoreKit） | 「利用と課金」は案内とリンクと、契約の状態と1文（`PurchaseEntry`。購入はしない。a485） |
| Mac版の更新 | 設定の「アップデート」はBellTeam本体の更新（共通Update API）。アプリ自身の更新は導入手順の再実行 |

- 設定の「端末」は、Windowsの「このPCを追加」「このPCを確かめる」（16c）とオプション機能の案内を出さない。Coreの`ThisPc`がWindowsのOpenSSH鍵の置き場を読むためで、Linuxでは`NoThisPc`で自端末を持たない扱いにする。「通知」のスイッチは`DesktopNotifications`（`INotificationSwitch`）を切り替え、`SettingsStore.NotificationsEnabled`へ保存する。配信は`FreedesktopNotificationSink`がD-Bus（`org.freedesktop.Notifications`）で行い、通知を押すとその会話を開く。
- 利用と課金（a485。[課金クライアント契約](billing-client-contract.md)はブレディが書き換える予定で、文言は確定済み）：LinuxとAndroidでは何も購入しない。`PurchaseEntry`は`GET /api/subscription`を読み、有効な契約があれば「購読中（{購入元}）」と有効期限を、なければ「iPhone・iPad・Macで購入し、このサーバーをログインさせてください。」を1文だけ出す（`SubscriptionText.BuyOnApple`）。`isTrial`・`billingSources`・`canPurchase`・`autoRenewing`が無くても「なし」として読む。開発者サーバーは何も出さない。「再確認」は`GET /api/subscription`を読み直すだけ。Stripeの購入・確認パネル・管理の呼び出しは使わない（Coreの`CheckoutAsync`等はWindowsの工程が外すまで残る）。
- メンバーのピン留め（a480。契約は[profiles.md](architecture/modules/members/profiles.md)「ピン留め」、データ側はCoreの`Bot.PinnedAt`・`Workspace.SetPinnedAsync`で[Windowsアーキテクチャ](windows-architecture.md)のCoreの節が正本。AndroidはこのLinuxの画面をそのまま使う）：メンバーの行（`ConversationRow`）を右クリック（Androidは長押し）すると「ピン留め」／「ピン留めを外す」のメニューが出て、`PATCH /api/bots/:id {"pinned":bool}`を一度送り、一覧を読み直す（失敗は`ReportActionError`の帯に出し、自動で再送しない。同じ操作は何度送っても結果が同じ）。ピン済みの行は名前の後ろに📌を出し、並びはCoreが本体の`pinnedAt`順で先頭へ置く（クライアントで並べ替えない）。ルームの行にはメニューも印も無い。
- Member rows and the profile show the name and the position (`Guide` / `Initial setup`) as separate runs; conversation titles and the composer show the display name `Name Role` (name only when unset, [current-design.md](current-design.md)). The role card heading names the current role (parent / child), and its sign-out result line is cleared when the next approval starts.
- 追加機能の画面（a479-switch-linux）：項目（`fields`）が空の機能（`thinkingDisplay`「AIの考えの表示」）は「有効にする」のスイッチだけを描き、「必要な項目を登録してから…」の案内と空の「設定」の見出しは出さない。保存は`{"values":{},"enabled":bool}`。AndroidはこのLinuxの画面をそのまま使う。
- サーバーへのコードログイン（a485・C-04。契約は[app-sessions.md](architecture/modules/usage/app-sessions.md)の2・4章、Appleの`ServerLogin.swift`・Windowsの`ServerCodeView`と同じ仕様。LinuxとAndroidは同じ`ConnectView`）：`Workspace.ConnectAsync`が先に`GET /api/home/session`を読み（`HomeLoginApi.ProbeAsync`）、ホームの答え（`capability: "login-billing-home/1"`）なら`Workspace.SessionLoginRequired`が真になる（`GET /api/session`の`login`キーはもう無い）。ホームのサーバーで未ログイン、または保存した鍵が401で断られた時、起動画面は`ConnectView`になり、その鍵を消す。持ち主がまだ決まっていない（`bound`が偽）サーバーで鍵が無い時も、先にコードを求める。画面は「サーバーのコードで入る」の欄1つと「接続先を変更」だけで、`POST /api/home/login/console {code}`を1回だけ送る（失敗しても自動で再送せず、新しいコードで押し直す。失敗の文はCoreの`HomeLoginText.Of`）。返った鍵は1回だけなので、つぎのアプリに保存する：Linuxは`~/.local/share/BellTeam/sessions.json`（0600、サーバーごと）、Androidは`KeystoreSessionTokenStore`（Keystoreの鍵でAES-GCM）。以後すべての要求に`Authorization: Bearer`を付ける（`BellApi.SessionToken`）。503 `SESSION_STORE_UNAVAILABLE`は鍵を残して「サーバーの準備中です。」と再試行する。ログアウト（設定の「サインアウト」）は`HomeSessionEnd.EndAsync`が、`GET /api/home/sessions`で`current`の行を探して`DELETE /api/home/sessions/{id}`で自分の行だけを終わらせ、鍵を消す（拒まれても理由を出し、鍵は消す）。この処理は利用者が押した時（`HomeSessionEnd.Begin`。Androidはプッシュの登録解除を待つ前）の接続（そのクライアント・寿命・住所・鍵）だけに結び付く：読みの途中で接続先を変えた・入り直した場合、古い処理は新しい接続を通して動かず、新しい鍵を消さず（始めた時の鍵と同じ時だけ消す）、取り消しは外へ漏らさず、`false`を返して呼び出し側が新しい接続のサインアウトへ進まないようにする。旧`/api/login/*`の画面と`LoginApi`・`LoginFlow`・`LoginStatus`は廃止した。
- （取り下げ：a492のHomeConnectionによる本体サーバーへのログインは、a540でLinuxとAndroidから外した。運営のパスが無いと成り立たないため。入る道は上の「サーバーへのログイン」のコンソールのコードとアプリの追加だけ。）
- 決裁箱のピアチャネル部品（a520、第1段）：`windows/BellTeam.PeerChannel`（アニスのC#のpc/1端末部品）をプロジェクト参照し、その土台のネイティブエンジンlibdatachannel v0.24.6を`linux/native/prebuilt/linux-x64/libdatachannel.so`（SHA-256つき、レシピは`linux/native/README.md`）としてアプリの隣へ置く。Linuxの試験が、このsoが読み込めてP/Invokeの入口が出ていることを確かめる。第2段：土台を移す。`LinuxAccountAbxAccount.cs`（決裁箱用の第2のログイン部品。`DesktopLoginBilling`をもう1つ、保管は`FilePassStore.ForApp("BellTeam-ApprovalBox")`でBellTeamのものと別、ウェブのサインインだけ）、`LinuxAccountAbxDevice.cs`（`LinuxDeviceApprovals`＝Windowsの`DeviceApprovals`の移植：端末の鍵・信頼する登録簿の頭・履歴・`DeviceRuntime`。`IDeviceDecisions`もここ）、`LinuxAccountAbxFiles.cs`（鍵・履歴・画像は所有者だけ読める0600のファイル。登録簿には`platform=linux, protection=software`と書く。Secret Serviceは未対応。契約3のとおり`os_store`ではない）。ファイル名を`LinuxAccount*`にしてAndroidのビルドから外してある（AndroidのPeerChannelはまだ）。画面と通信の配線（9つの状態、`ApprovalsHub`への接続）は次の段。
- 決裁箱のピアチャネル（a520、第3段）：`ApprovalsHub`が`IApprovalSource`（決裁箱の口。第5段）とサインイン・承認依頼の状態（`SetSignIn`・`SetOffer`）を持ち、`ApprovalsWindow`の本体の上に`DeviceStrip`（`ApprovalsDeviceStrip.cs`）を1枚出す。設計書の状態ごとに文言はCoreの`Approvals.Device*`（全プラットフォーム共通）：サインインしていない（「Approval Boxにサインイン」）、サインイン中（「やめる」）、つないでいる、再接続（「今すぐ試す」）、未承認（「承認をお願いする」）、待ち（16文字のコードとQR・残り時間・「やめる」）、外された、購読が必要（「確かめ直す」）、Liveは何も出さない。配線は`LinuxAccountAbxHost.cs`の`LinuxApprovalBoxDevice`を`MainWindow`が常に作る（旗も環境変数も無い。第5段）。第4段（相互運用）：`ApprovalBoxInteropTests`（環境変数`ABX_INTEROP_URL`が無ければ何もしない）で、approval-boxのローカル開発サーバー（`packages/server`の`npm run dev:server`、peer-channel-adoption.mdの8）を相手に、このアプリの端末部品を動かす。2026-11-23に通した往復（approval-box 9e26153、新しいDEV_DATA）：①開発用の偽プロバイダーでの2つ目のログイン部品のウェブサインイン→`/pc/v1`のパス→登録簿が空なら最初の端末としてgenesisを作り`Live`、②本物のコネクタ（`approval-box pair`と`daemon`）を`dev:approve`でペアリングして登録簿をラボの端末が作り、この端末は`NeedsAdmission`で16文字のコードを出し、`dev:admit`（5.3の承認者）で承認されて登録簿v3に`platform=linux`で入り`Live`、③コネクタが出した依頼（`POST /decisions`）がこの端末に届き、端末が先頭の選択肢で答えて`ack ok`、コネクタ側の決裁が`answered`（選択肢yes）。契約ベクタ（`PeerChannelVectorTests`、アニスのファイルをそのままLinuxの試験にも取り込み、`PeerChannel`の`InternalsVisibleTo`に`BellTeam.Linux.Tests`を足した）もLinuxで3/3。未確認：実機のarm64、本番のApproval Box、画面の目視、画像つきの依頼。
- 工程表の詳細の「次の工程」は、同じ工程表の後続の後ろに、ほかの工程表で待っている工程（カードの`waiters[]`、conn-waiters-linux、トロニー裁定・オーナー了承 2026-11-28、画面の取り決めは[screen-spec.md](architecture/modules/lattice/screen-spec.md#詳細-次の工程-and-the-waiters-2026-11-28)）を並べる。Coreの`LatticeChart.Detail`が`externals[]`から行（題・工程表名・担当・状態・理由・読み上げ）を組み、`LatticeWindow.ShowDetail`が後続と同じ見た目で描き、押すと`OpenCard`でその工程表のそのカードを開く。線・接続チップ・件数には入らず、フィールドがなければ従来どおり。確認は`LatticeWindowTests.TheDetailListsWaitersOfOtherChartsOldestFirst`。
- 決裁箱はApproval Boxのクライアント（第5段。デルタの契約[client-v0.5.md](architecture/modules/approval-box-extension/client-v0.5.md)、オーナー裁定 2026-11-24：BellTeamの決裁箱は、サインインも読みも答えも、Approval Boxのアプリと同じ道で、常に行う）：画面が話す相手は`IApprovalSource`（`ApprovalSource.cs`：`Decisions`・`State`・`Changed`・`AnswerAsync(id, option|text, version)`・`HoldAsync`・`AttachmentAsync`・`Refresh`）の1つだけ。アダプターは`ClientApprovalSource`1つで、`Kitepon.ApprovalBox.Client`（.NET形の部品）の`ApprovalBoxClient`を口に写す（`LinuxApprovalBoxDevice`が部品を持つ。`/v1`の読み・答え・保留・添付・SSEと、この端末の`/pc/v1`のセッションと、その切り替え（サーバーの`GET /v1/auth/config`の`peer_channel`）は部品の中にあり、BellTeamは持たない・名前も呼ばない。待つ間隔・再試行・409の置き換え・`Idempotency-Key`も部品の仕様。「今すぐ試す」は`RetryNow`）。ネイティブエンジンが無い版（Linux arm64）は部品に`Peer = null`を渡し、`/v1`が終わると部品が`UpdateRequired`を返す。状態の画面は契約の7章：401＝「Approval Boxのサインインが終わりました。もう一度サインインしてください。」（passを捨てる）、402＝「Approval Boxの契約が必要です。契約はApproval Boxのアプリで行います。」、通信の失敗・5xx＝一覧を薄くして「つなぎ直しています」、`peer_channel`がtrueでエンジンが無い版＝「この版では、決裁箱をまだ使えません。アプリを更新してください。」。出どころ（`ApprovalOriginRule.cs`）はクライアントが4つの規則で決め、試験は契約の`origin-cases.json`を読む。BellTeam本体へは、決裁のid（`by-decision`・`by-task`）と「工程表との連携」（`connection`・`connect`）だけを尋ね、決裁の中身は本体に渡らない。新しい版は`/api/approvals`の一覧・答え・保留・events・summaryを呼ばない。メニューに「Approval Boxからサインアウト」（BellTeamのサインインは触らない）。確認済み（2026-11-24、approval-boxの開発サーバー`DEV_PC_OFFER=off`＝本番のPC_OFFER=offと同じ。`peer_channel`はfalse）：`ApprovalBoxInteropTests.TheClientReadsAndAnswersOverV1WhilePeerChannelIsOff`（`ABX_INTEROP_URL`と`ABX_INTEROP_PHASE=v1`）が、クライアントの全体（切り替え・v1アダプター）を、サインインしていない→サインイン（開発用の偽のGoogle、Kは免除）→Live→AIが出した決裁を端末が受信（出どころはラボ＝名前で一致）→答える（`version`つき）→`answered`、まで通す。未確認：本物のGoogle・Appleのサインインでの本番（AIが持てる本番のアカウントが無い。ナユタ）。
- 第3段b（2026-12-12のルート削除、a490h2n）：一覧はこの端末のセッションの帳面だけ（`ApprovalsHub.DeviceViews`。サーバーの一覧・合算の`DecisionUnion`・`ApprovalsFeed`・サーバー側の答え／保留／添付／events／summaryは使わない）。件数（入口の行・ツールバー）は端末の決裁から`DeviceSummary`が数える。決裁と工程の結びつき（バッジと「工程とのつながり」）だけはBellTeamの`GET /api/approvals/by-decision?id=`（idと状態だけ。`ApprovalLinks`が決裁のidごとに60秒を保って読み、404は「つながっていない」、それ以外の失敗は何も出さず次の変化でまた読む）。回答・保留・画像は`IDeviceDecisions`へ（回答は結果のフレームが決裁を閉じるまで「送信中」、`refused:stale_version`は「更新されました」、`unknown`は「届いたか分かりません」）。端末の状態（サインイン・承認・つなぎ直し・購読）は一覧の上の1行（`DeviceStrip`）。この端末に端末部品が無い（arm64のLinuxなど）時は、失敗画面でも再試行でもなく「この端末では、決裁箱をまだ使えません。Approval Boxのアプリで答えてください。」の1枚。ツールバーの「工程表との連携」は一覧のゲートではなく、BellTeamとApproval Boxの1つの接続（工程表への連携エンジンの権利確認用）を`GET /api/approvals/connection`の状態で出し、つなぐ（同意画面を既定のブラウザーで開き2秒ごとに読む）とはずす（`DELETE /api/approvals/connection`）の2つの操作だけを持つ。
- 決裁箱の再描画の合流（abx-v1-replay-desktop、2026-11-24）：`/v1/events`は`Last-Event-ID`なしだとアカウントの履歴の全件を起動時に流す。`ApprovalsHub`は`IApprovalSource.Changed`のたびに画面スレッドで一覧を2回作り直していた（窓を開いて250件で1イベント約300 ms）。今は`Notify`が「同時に1回、待ちは最大1件」へまとめ、リンクの読み直し（`ReadLinks`）もその1回の中で行う。
- 決裁箱のピアチャネル部品（a520、第6段で入れ替え）：C#のpc/1核・`SignalClient`・`DeviceRuntime`・/v1アダプター・切り替えは、Approval Boxのクライアント部品 `Kitepon.ApprovalBox.Client`（NuGet。対応する公開版と SHA-256 は取得スクリプトで固定する。登録簿の写しが無い端末は、待つ間に部品が自分の鍵を差し出す（端末引き継ぎ、契約0.8.1）ので、QRなしで入る。承認のコードとQRの画面は代わりの道として残る。login-billing Desktopの対応版を厳密に指定する。csproj はその版を使う。部品の持ち主はインディビリア）が持つ（子の端末としての参加も部品）。`windows/BellTeam.PeerChannel`への参照は外した。取り込みはログイン部品と同じ作法（ミントの規則）：`linux/fetch-approval-box-client.sh`がreleaseを`linux/packages-approval-box/`（git管理外）へ落としてsha256を確かめ（食い違えば消して失敗）、`linux/nuget.config`の`approval-box-client-local`だけが`Kitepon.ApprovalBox.*`を受け持ち（nuget.orgの同名は復元しない）、csprojは版を固定する。ネイティブエンジンlibdatachannel v0.24.6は部品に入っておらず、今までどおり`linux/native/prebuilt/linux-x64/libdatachannel.so`（SHA-256つき、レシピは`linux/native/README.md`）としてアプリの隣へ置く。BellTeam側に残るのは、`LinuxAccountAbxAccount.cs`（`ChildJoinOptions`：決裁箱用のログイン部品の置き場`<設定の場所>/approval-box-child`と、BellTeam自身と同じサインインの識別子。第2のログイン部品・pass・`IApprovalBoxAccount`は無い）と`LinuxAccountAbxHost.cs`（`LinuxApprovalBoxDevice`：部品のオプション、サインイン／サインアウト、承認依頼、アカウント削除の配線）。端末の鍵・信頼する登録簿の頭・履歴・画像は部品の`OwnerOnlyPeerStorage(directory, 端末名, "linux")`が所有者だけ読める0600のファイルで持つ（登録簿には`platform=linux, protection=software`。Secret Serviceは未対応。契約3のとおり`os_store`ではない）。ファイル名は今までと同じなので、既にある鍵と履歴はそのまま開く。arm64のLinuxはエンジンが無いので`Peer`を渡さず、部品は/v1のまま（`peer_channel`がtrueになったら`UpdateRequired`）。
- 決裁箱のピアチャネル（a520、第3段）：`ApprovalsHub`が`IApprovalSource`（決裁箱の口。第5段）とサインインの状態（`SetSignIn`。承認待ちのコードとQRは部品の`Waiting`状態の`Offer`で、`SetOffer`は無い。承認依頼・やめるは部品の`RequestApproval`・`CancelApproval`）を持ち、`ApprovalsWindow`の本体の上に`DeviceStrip`（`ApprovalsDeviceStrip.cs`）を1枚出す。設計書の状態ごとに文言はCoreの`Approvals.Device*`（全プラットフォーム共通）：サインインしていない（「Approval Boxにサインイン」）、サインイン中（「やめる」）、つないでいる、再接続（「今すぐ試す」）、未承認（「承認をお願いする」）、待ち（16文字のコードとQR・残り時間・「やめる」）、外された、購読が必要（「確かめ直す」）、Liveは何も出さない。配線は`LinuxAccountAbxHost.cs`の`LinuxApprovalBoxDevice`を`MainWindow`が常に作る（旗も環境変数も無い。第5段）。第4段（相互運用）：`ApprovalBoxInteropTests`（環境変数`ABX_INTEROP_URL`が無ければ何もしない）。ピアの往復（genesis・承認・答え）は部品自身の試験（kitepon/approval-box-apps `dotnet/`）が持ち、BellTeamの試験は下の第5段のv1の一周だけを持つ。
- 決裁箱はApproval Boxのクライアント（第5段。デルタの契約[client-v0.5.md](architecture/modules/approval-box-extension/client-v0.5.md)、オーナー裁定 2026-11-24：BellTeamの決裁箱は、サインインも読みも答えも、Approval Boxのアプリと同じ道で、常に行う）：画面が話す相手は`IApprovalSource`（`ApprovalSource.cs`：`Decisions`・`State`・`Changed`・`AnswerAsync(id, option|text, version)`・`HoldAsync`・`AttachmentAsync`・`Refresh`）の1つだけ。中身は`Kitepon.ApprovalBox.Client`の`ApprovalBoxClient`1つで、口の実装`ClientApprovalSource`（`ApprovalSource.cs`）が、部品の`Decisions`（開いているもの＋済み）を`DecisionView`で`ViewDecision`にし、`State`（`ClientState`）・答え（`AnswerResult`：Accepted／Conflict＝「内容が直されました。もう一度確かめてください。」で同じ版は二度送らない／AlreadyDecided・Gone＝閉じる／Unknown＝「届いたか分かりません」で同じ押し直しは同じ`Idempotency-Key`／Refused・NoSession＝やり直し）・保留・添付・`RetryNow`をそのまま渡す。部品の中に/v1のアダプター（Approval Boxの`/v1`を、2つ目のログイン部品のpassをBearerにして読む：`/me`・`/decisions`の2つの一覧・`/events`のSSE（`Last-Event-ID`で再開）・答え・保留・添付の読み取り。待つ間隔は1秒から60秒、回数の上限なし）とpeerのアダプター（この端末の`/pc/v1`のセッション。`peer_channel`がtrueでエンジンがある時だけ）があり、切り替えは部品が`GET /v1/auth/config`の`peer_channel`を起動時・つなぎ直しのたび・サインインの後に読んで決める（読めなければ使っている側のまま。無ければv1）。ホストの仕事はサインイン（`PassProvider`は第2のログイン部品のAuthorization、`PassRejected`でpassを捨てる）・サインアウト（`StopAsync`→`StartAsync`）・アカウント削除（`DeleteLocalData`）・出どころの判定だけ。状態の画面は契約の7章：401＝「Approval Boxのサインインが終わりました。もう一度サインインしてください。」（passを捨てる）、402＝「Approval Boxの契約が必要です。契約はApproval Boxのアプリで行います。」、通信の失敗・5xx＝一覧を薄くして「つなぎ直しています」、`/v1`が閉じた（410 gone）か`peer_channel`がtrueでエンジンが無い版（`UpdateRequired`）＝「この版では、決裁箱をまだ使えません。アプリを更新してください。」。出どころ（`ApprovalOriginRule.cs`）はクライアントが4つの規則で決め、試験は契約の`origin-cases.json`を読む。BellTeam本体へは、決裁のid（`by-decision`・`by-task`）と「工程表との連携」（`connection`・`connect`）だけを尋ね、決裁の中身は本体に渡らない。新しい版は`/api/approvals`の一覧・答え・保留・events・summaryを呼ばない。メニューに「Approval Boxからサインアウト」（BellTeamのサインインは触らない）。確認済み（2026-11-24、approval-boxの開発サーバー`DEV_PC_OFFER=off`＝本番のPC_OFFER=offと同じ。`peer_channel`はfalse）：`ApprovalBoxInteropTests.TheClientReadsAndAnswersOverV1WhilePeerChannelIsOff`（`ABX_INTEROP_URL`と`ABX_INTEROP_PHASE=v1`）が、クライアントの全体（切り替え・v1アダプター）を、BellTeamの席の部品（`LinuxApprovalBoxDevice`と第2のログイン部品）で、サインインしていない→サインイン（開発用の偽のGoogle、Kは免除）→Live→AIが出した決裁を端末が受信（出どころはラボ＝名前で一致）→答える（`version`つき）→`answered`、まで通す。未確認：本物のGoogle・Appleのサインインでの本番（AIが持てる本番のアカウントが無い。ナユタ）。 2026-11-24、部品0.1.0へ入れ替えた後の同じ一周（第6段、approval-boxの開発サーバー`DEV_PC_OFFER=off`、`peer_channel=false`）：SignedOut→サインイン→Live→AIの決裁を受信（出どころ＝名前で一致）→答える→`answered`が通った。peerの道は本番でも未確認のため`peer_channel=false`のまま。
- 第3段b（2026-12-12のルート削除、a490h2n）：一覧はこの端末のセッションの帳面だけ（`ApprovalsHub.DeviceViews`。サーバーの一覧・合算の`DecisionUnion`・`ApprovalsFeed`・サーバー側の答え／保留／添付／events／summaryは使わない）。件数（入口の行・ツールバー）は端末の決裁から`DeviceSummary`が数える。決裁と工程の結びつき（バッジと「工程とのつながり」）だけはBellTeamの`GET /api/approvals/by-decision?id=`（idと状態だけ。`ApprovalLinks`が決裁のidごとに60秒を保って読み、404は「つながっていない」、それ以外の失敗は何も出さず次の変化でまた読む）。回答・保留・画像は`IApprovalSource`へ（回答は閉じた決裁が一覧に届くまで「送信中」、`Conflict`は「更新されました」、`Unknown`は「届いたか分かりません」）。端末の状態（サインイン・承認・つなぎ直し・購読）は一覧の上の1行（`DeviceStrip`）。この端末に決裁箱のクライアントが無い（product.jsonに接続先が無い）時は、失敗画面でも再試行でもなく「この端末では、決裁箱をまだ使えません。Approval Boxのアプリで答えてください。」の1枚。ツールバーの「工程表との連携」は一覧のゲートではなく、BellTeamとApproval Boxの1つの接続（工程表への連携エンジンの権利確認用）を`GET /api/approvals/connection`の状態で出し、つなぐ（同意画面を既定のブラウザーで開き2秒ごとに読む）とはずす（`DELETE /api/approvals/connection`）の2つの操作だけを持つ。
- （取り下げ：a529nの端末の一覧`HomeSessionsCard`は、a540でLinuxとAndroidから外した。ホームのセッションが無いため。）
- アカウント（a540、login-billing 0.21.1・契約1.48。0.21.1はミントが受け入れた版。オーナー裁定 2026-11-23）：サーバーは一切使わない。運営も、本体による中継も置かない。AppleのサインインがPC自身で通るための静的な戻りページ（`https://login-billing.kitepon.dev/apple-return`）はライブラリの置き場のもので、本体のものではない。出てくるのはこのPCと、購読しているスマホの2台だけ。「利用と課金」の先頭に`LinuxAccountCard`を出す（Androidの`AccountCard`と同じ並び：印・題・帯1つ、状態の1文、操作）。デスクトップは購入しない。「Googleでサインインして、スマホで確認する」「iPhoneのAppleサインインで、スマホで確認する」が`DesktopLocal.MakeRequestAsync("google"|"apple")`（GoogleもAppleも、その都度PC自身がブラウザーでサインインし、そのトークンをhelloに載せる。Googleの戻りは127.0.0.1の待受け。AppleはAppleのWebサインイン：`LocalConfig.AppleServicesId`＝`dev.kitepon.bellbot.signin`（audienceにも入れる）と`AppleReturnUrl`＝上の戻りページ。戻りページがidトークンだけを127.0.0.1へ渡し、ライブラリが検証する。戻りごとに1行を`DesktopLocal.Log`へ渡す。`LinuxAccountStore`はそれをこのアプリ自身のログファイル`~/.local/share/BellTeam/apple-return.log`（0600。`AppleReturnLog`）へ1行ずつ足すだけで、時刻・届いた項目・Appleのエラーコードの行だけ。トークン・code・subjectは入らず、どこへも送らない。本人があとで読める）。購読しているスマホも同じ版0.21.1が要る（0.21.0とは合わない）。`freeAccounts`は設定しない。QR（`LocalRequest.Qr`。`QrView`がQRCoderで描く）に、要求のid・このPCの私有アドレスとポート・使い捨ての鍵が入る。購読しているスマホ（同じアカウント）が同じネットワーク（同じLAN）の中で直接返事を送り、`AwaitPaidAsync`がストアの署名つき証明を自分で確かめて`LocalPaid`（有効期限）を得る。QRの待ち時間は10分で、「やめる」か、失敗（`unreachable_same_wifi`・`other_account`・`not_paid`ほか）で終わり、次は新しいQR（自動更新はしない）。失敗の言葉はCoreの`LocalFormText.Failure(code, status, detail)`（ライブラリのエラーコード→`LocalFormOutcome`の文。`proof_invalid`・`connection_closed`・`request_invalid`などは表のとおり。`signin_failed`はAppleのエラーコード（`Detail`）だけを添えて出し、`signin_cancelled`は本人の選択なので何も出さない。`request_invalid`・`other_request`は、0.21.0以前の相手との食い違いでも出るので「相手のBellTeamが古い可能性があります。2台とも最新版に更新して…」と更新を促す）。記録は所有者だけが読めるファイル（`LocalStore.ForApp("BellTeam")`）で、表示・ログ・送信をしない。`PaidUntil()`をアプリを開くたびと前面に戻るたびに読み直し、期間が終わっていれば次のAI利用が断られ、設定の「利用と課金」から新しいQRを出す。ライブラリは1アプリに1つ（`LinuxAccountStore.Local`。値はCoreの`LocalFormIds`：BellTeamのGoogleクライアントid一覧・Desktopクライアントid・PlayのライセンスキーとAppleのバンドル・商品id。どれかが空の間は画面が「購読の接続先がまだ決まっていません。」を出す）。起動順は[modules/linux](architecture/modules/linux/README.md)の表（`MainWindow.StartAfterAccountAsync`・`LinuxAccountGate`）。記録を読めない端末は未払い扱い（fail closed）：関門は読めない理由の一行と「サインアウト」（記録を消すので、ここから復帰できる）を出す。承認する側の画面はLinuxに置かない（デスクトップは承認される側）。本体サーバーへ入る道（コンソールのコード・アプリを追加。上のサーバーへのログインの項）は変わらない。パスもアカウントの番号もホーム部品も無い（a492のHomeConnection・HomeConnectView・端末の一覧`HomeSessionsCard`は取り下げた：運営のパスが無くなったため。「アカウントを削除」は下の項のとおり残る）。GoogleのDesktop型クライアントはトークン交換にclient secretを要求する（実測：`invalid_request: client_secret is missing`）。ライブラリ0.20.1（契約1.37）の`LocalConfig.GoogleClientSecret`でそれを渡す。secretは機密ではないとGoogleが言う値だが、GitHubのプッシュ保護がコミットを拒むので、トロニーの裁定でビルド時に金庫から注入する：`BellTeam.Linux.csproj`が環境変数`BELLTEAM_GOOGLE_DESKTOP_JSON`（金庫のインストール済みアプリのJSON）からsecretだけを取り出してアセンブリのメタデータに入れ、`LinuxAccountStore`がそれを読む（gitにも、ログにも出さない。無い状態のビルドでもアプリは動き、Googleのサインインだけが`signin_failed`になる）。公開用のビルドは`scripts/package-linux-app.sh <out>`（Desktopクライアントの値は公開のビルド設定：サクラの裁定 2026-11-28、Googleはインストール型の秘密を秘密として扱わず、全アプリに入る。チェックアウトの`config/google-desktop-oauth.json`（コミットしない、`.gitignore`済み）をスクリプトが読む。環境変数が先に入っていればそれを使い、ファイルが無い時と空の時はスクリプトが止まる。認証仲介の鍵ではない）。パッケージは`linux/fetch-login-billing.sh`が版とsha256を確かめて`linux/packages-local`へ置く。実機でのGoogleサインイン・QR・返事の受け取りは未確認（オーナーのGoogle・Playの実購入が要る）。
- 購読画面（a485 節7e、Tronieの裁定）：接続したあと、LinuxとAndroidは`GET /api/subscription`の`subscription.entitlementState`を1回読む（`SubscriptionApi.PaywalledAsync`）。`none`の時だけ`StartupPhase.Paywall`（`StartupRoute.AfterConnect`の`paywalled`、ログインと失敗のあと・初期設定とアプリ本体の前）で`PaywallView`を出し、「このアプリは購読が必要です。無料で使うには、公開されているソースコードから自分でビルドしたものを使ってください。」と「再確認」「接続先を変更」を置く（ブラウザー版は廃止。Owner裁定、2026-11-22 JST、app-sessions.md 7e）。`active`・`unknown`・項目なし・読めなかった時はアプリを出す。購入の入口も課金の関門もLinuxには置かない（Androidも、店の端末になるまでPlay Billingは戻さない）。
- 初回の接続先入力画面（`ServerSetupView`）：Linuxデスクトップ起動時（Androidを除く）は読み取り専用の `GET http://localhost:18891/api/session`（1.5秒タイムアウト、画面離脱でキャンセル）を1回だけ自動プローブし、応答があれば「このPCのBellTeamに接続」ワンタップボタンを表示する（Windowsの `ServerSetupView` と同じ設計）。
- **Member AI, shared by Linux and Android.** Create/edit → `ModelPicker` → existing Members POST/PATCH with the saved harness ID. The picker offers Claude, Codex, Grok, Cursor and Antigravity. The picker and profile label Antigravity as machine-only, and the server selects the execution mode. A member notice from an older server remains read-only. The separate background summary setting continues to read `backgroundAgentNotice` from Settings.
- **Machine conversations, shared by Linux and Android.** Conversation HTTP history and timeline SSE → Core timeline projection → Avalonia words, thinking, tool and request views. All five harnesses use the same projected events. See the [machine stream contract](architecture/modules/conversation/machine-stream.md).
- AIのCLIの導入（a451。契約は[harness-cli](architecture/modules/usage/harness-cli.md)、Coreの読み方は[Windowsアーキテクチャ](windows-architecture.md)。AndroidはこのLinuxの画面をそのまま使う）：`HarnessInstallPanel`が1つのAIの`install.message`をサーバーの文のまま出し、`action`が`install`の時だけ「最新版を入れる」を出す（同じ押下が導入であり更新。Macと同じく、動かせないAI（`not_installed`・`installing`・`failed`）では主のボタン、動かせるAIでは控えめなボタンで、送っている間は「始めています…」、サーバーが入れている間は回る印を出す）。押すと`POST /api/harness-auth/:id/install`を一度だけ送り（失敗しても再送せず、`GET`で実際の状態を読む）、`busy`の間と`state`が`checking`の間は`GET …/install`を3秒から30秒までのバックオフで読み続ける（回数では止めない）。ログインが要る応答（401など）を受けたら、このパネルの読みは理由を出して止まり、ログイン後に画面が描き直されて新しいパネルが読み直す。AIの設定の各AIの行は、動かせないAI（`not_installed`・`installing`・`failed`）ではログインを読まず「未導入」などの状態とパネルを出し、動かせるかどうかが変わったら一覧を読み直す。ログインの窓は動かせないAIの間はパネルだけを出す。未導入はAIの設定の行の状態行と「要対応」の帯に、`SettingsSummary.Ai`の文で出る（帯と行は下のa452。帯が数えるのは未導入と導入失敗だけで、導入中は自分で進むので数えず、Claudeは2アカウントでも1回。トロニー裁定 2026-11-19）。初期設定は動かせないAIを選ぶとサーバーの文と「最新版を入れる」（`POST /api/setup/install`）を出し、`install`が忙しい間（`checking`を含む）3秒ごとに状態を読み（窓の無いAndroidの起動画面でも読む。`OwnerWindow.IsActive`。ログインが要る応答を受けたら読みは止まり、起動画面は`Workspace`の判定で別の画面に差し替わって`OnboardingView`は破棄される）、動かせる状態になるまで「認証を確認して始める」を押せなくする。Botの編集は選んだCLIが導入待ちならサーバーの文を「CLI」の下に出し、保存は止めない。`install`の無い本体は今まで通り。
- 設定の一覧の生きた状態（a452。Mac・Windowsと同じ仕様。正本は[設定の導線](architecture/modules/apple/settings-user-flow.md)、読み方はCoreの`SettingsSummary`）：`SettingsWindow`は設定を開いた時・主窓が前面に戻った時・頁を出た時（AIのログインの読み直しは除く）・AIのログインの窓を閉じた時・アップデート／端末の変化で全項目を読み（AIは`GET /api/harness-auth`と各AIのログイン状態、導入待ちのAIは状態を読まない。ほかは`/api/settings`・`/api/models`・`/api/user-rules`・`/api/ai-control`・`/api/updates`・`/api/terminals`）、各行の2行目の状態行と札、左上の「要対応」の帯を描き直す。帯は、この一覧に行が無い項目（仕事の要約を書くAI・1Password・チームの決まり）も数え、押すとそれを持つ頁（AIの設定・追加機能・プロフィール）へ行く。AIの行は、そのAIのログインの窓へは直接行かず、AIの設定の頁（各AIの行にログインと「最新版を入れる」がある）を開く。「稼働中に数えない処理」は、この一覧に頁が無く要対応に数えない状態なので読まない。Androidの携帯の形で一覧から外した頁（接続・利用と課金・このアプリについて・通知）の状態は出さず、帯にも数えない。頁の先頭の大きな見出しは今まで通り固定の説明文で、生きた状態は出さない。
- カードの文言（a540、ラピの最終表。トロニー裁定 2026-11-23：支払うスマホがAndroidでもよい所は「iPhone」でなく「スマホ」）：カードの題「BellTeamの購読」・状態の1文（購読はまだありません。／購読中です。（…まで））・「購読しているスマホで確認する」・注意文・「QRを出す（Google）／（Apple）」・QRの読み上げ名「確認用のQRコード」・「スマホの返事を待っています（{QRが切れる時刻}まで）」・「購読を確認しました。」・期間が終わった時の「購読の期間が終わっています。新しいQRを出してください。」・失敗の文（ライブラリのコードごと）は、すべてCore（`LocalFormText`・`StoreAccountText.Approve*`。アニスが表のとおりに置いた共通ファイル。Windowsも同じ文）で、`LinuxAccountCard`は使うだけ。表に無い「10分」の補足行は出さない。QRの切れる時刻は、QRを出した時刻の10分後（`LocalForm.ListenMinutes`）。
- 「アカウントを削除」（a540。置き場と文はラピの最終表[account-deletion.md](architecture/modules/apple/account-deletion.md)をそのまま写す。ポリ承認済み。変えてよいのは購読の1文だけ：「購読は購入したストアのものなので、この操作では解約されません。解約は購入したストアの購読の管理から行ってください。」（デスクトップは購入しない））：`LinuxAccountCard`の最後（区切り線の下、危険色のボタン1つ）に、サインインの有無にかかわらず出す。確認の題・本文・「削除する」「やめる」はカードの中。文の本体はCoreの`AccountDeletionText`（アニスの共通ファイル。Windowsも同じ文）。BellTeamはどのサーバーにも何も持たないので、削除はローカルのサインアウトと決裁箱のサインアウトだけ。実行は`AccountDeletion.Run`（MainWindow.StartAfterAccountAsyncが`DeleteAccountAsync`を入れる）で、順序はラピの表のとおり：①2つのサインアウトを両方試す（決裁箱＝`LinuxApprovalBoxDevice.DeleteLocalAsync`、BellTeamの購読の確認＝`signOutLocal`＝この端末のサインインと受け取った返事を消す。通信は要らない。通ったものは通ったまま残る）。どちらかが失敗したら止める：何にも触れず、失敗の本文だけを出す（題「アカウントの削除を終えられませんでした」、部分は「決裁箱のサインイン」「BellTeamの購読の確認」、理由は「ネットワークにつながっていません」「決裁箱の運営に届きません」「処理できませんでした」の3つ）。②両方が通った時だけ、接続（トークン・アプリのセッションの`sessions.json`・`model.SignOut`・保存した接続先）を外し、最初の画面（アカウントの関門）の上に結果の通知を1回出す（題「アカウントを削除しました」）。押し直すと残りだけをやり直す。ほかの端末のサインインは止めない。サーバーの会話と設定、決裁箱のアカウントは残る。
- AIの設定のClaudeの行は、枠名が「1つ目のアカウント」「2つ目のアカウント」（`AccountText.SlotName`）、上限は1行（`AccountText.LimitLine`。「上限中・M/D HH:mmに戻ります（いまは2つ目で動いています）」）、使っているメンバーは人数だけを出す（`AccountText.UsersLine`。Botの`account`から「いまN人がこのアカウントで動いています」、古い本体は「N人が使用」。名前もidも並べない。[settings-user-flow](architecture/modules/apple/settings-user-flow.md) B20。Windowsと同じ読み）。
- 工程表の過去ログ（a457。契約は[Lattice](architecture/modules/lattice/README.md)の`history`と画面仕様の過去ログ、読み方はCoreの`LatticeHistoryFeed`・`LatticeChart.WithHistory`。AndroidはこのLinuxの画面をそのまま使う）：スナップショットの`cards`は開いたツリーだけで、閉じたツリーの終わった工程は`GET /api/lattice/charts/:id/history`から、**過去ログを開いた時だけ**読む（開いた時に1頁（limit 50）、一覧の末尾までスクロールしたら`next`で次の頁）。切り替えの数は`cards`の終わった工程＋`history.closed`で、要求は要らない。同じidはスナップショットの札を採り、頁の人物は名簿に足す。`history.closed`が開いている間に変われば頁を捨てて先頭頁を読み直し、過去ログを離れる・工程表を替える・閉じると頁を捨てる（保存しない）。頁が読めなければ今ある行を残し、末尾に「続きを読めませんでした。」と「読み直す」を出し、1, 2, 4 … 30秒で自動に読み直し続ける（読み直すは待たずに今すぐ）。404（古いサーバー）はその工程表では以後頁を求めず、スナップショットの行だけを出す。詳細は頁の札のまま開き、前の工程は出さない。ツリー・担当・数・段・線は今まで通り。
- 工程表一覧の催促バッジ（chart-nudge-badge-linux、オーナー 2026-11-27。AndroidはこのLinuxの画面をそのまま使う）：`GET /api/lattice/charts`の各行の`reminders`（Lattice L25。スナップショットとSSEには無いので、一覧を読み直した時に変わる）が`true`の工程表のカード（ピン留めも「すべての工程表」も）に、接続バッジの左（間6px）へ鐘の「催促」バッジを出す（紫の文字と12%の紫の地、左右9px・上下4px。ラピのApple版が基準）。`false`と項目なしは出さない（Core `LatticeChartSummary.Reminders`→`LatticeListItem.Reminders`、描画は`LatticeWindow.ListCard`。読み上げは「、催促オン」）。
- 参加のコードとlogin-billing 0.26.0（lb-0251-join-code-linux-android・abx-same-phone-join-android、オーナー 2026-11-27 K-A9DW3Q、契約1.60/1.61）：QRの横に、ライブラリの出す参加のコード（親アプリへのリンク。本人確認のトークンを含むので貼り付けて使う）を選べる文字とコピーのボタンで出す。出す場所は2つで、BellTeam自身のアカウントカード（`LinuxAccountCard`、`request.Code`、`parentAppId` は `dev.kitepon.bellbot`）と、決裁箱の参加画面（`ApprovalsChildJoin`、部品0.6.0の`JoinState.Code`、親は決裁箱アプリ）。コードが無ければ出さない。決裁箱の参加の失敗は、部品の`JoinState.Words`（local_network_denied・not_answering・unreachable_same_wifiのライブラリの文）をそのまま出す（other_accountだけ自前の文）。描画は`JoinCodeView`（AndroidはこのLinuxの画面部品を共有）。子の参加したかどうかはライブラリの結果（login-billing 0.26.0・契約1.63の`LocalOutcome.Joined`＝親のaddを受け取ったか）を読む。ストア証明の断り（not_this_app・product_unknown）の読み替えは持たない（Android自前の`AndroidChildJoinForm.Request.AcceptAsync`は`AwaitOutcomeAsync`を読み、addがあれば送り、無ければ断りの文字列（なければadd_missing）で失敗する。Linuxは部品0.7.0が同じ読み方をする）。電話（Android。`JoinCodeView.OpenOnThisPhone`をMainActivityが入れる）では決裁箱の参加画面の最初の操作が「決裁箱で開く」（同じスマートフォンの決裁箱のApp Linkでコードを開く）で、説明文は同じスマートフォンとほかの端末の両方を書き、PCの「QRを読んでください」の文は出さない。PCは開くボタンもその文もそのまま。Androidだけ、承認側（`ApprovePanel`）にコードの貼り付け欄、`ReturnLink`のリンクを開く・コピー、原因の文（`LocalWords.Ja`）があり、待つ側（アカウントカードと決裁箱の参加）は戻りリンク（lbr1）を`JoinLink.Takers`から`LocalForm.TakeAsync`へ渡す。
- 工程表の窓の「接続」パネルは（Windowsのa161・Appleのa165と同じ。カードの`connections`の開いた項目だけが行になり、他条件に接続・優先接続は線にしない。前工程は線のまま「前工程：◯◯」の札、接続のあるカードは「接続 N」の札、数の帯は作業中・接続・ブロック、メンバーの列と一覧の札も接続の数。Coreの`LatticeChart.ConnectionRows`・`OpenConnections`、行の「工程へ移動」は別の工程表の工程なら`LatticeWindow.OpenCard`でその工程表の詳細を開く。task a166-linux）、Mac版と同じく既定で閉じて右端のつまみ（つなぎの印と件数。作り手がブロック中の行があれば件数を赤）にし、つまみで開いてパネルの閉じるで畳む。開閉はアプリを開いている間だけ`LatticeChartPage.WaitsOpen`が覚える（保存しない）。上の帯は「切り替え・ライブ・ツリー/担当/過去ログ N」と「進み具合・数」の2つのまとまりで、1行に入らない幅では後ろのまとまりを2行目へ送る（Owner 2026-11-14、task a75）。進み具合の輪の数は、3桁でも輪の内側に収まる大きさへ縮める。
- 工程表の窓の一番左上は切り替えのボタン（戻る矢印・工程表の名前・下向きの印）で、押すと一覧（すべての工程表）へ1回で移る。一覧は縦に送る1枚の画面で、工程表が何枚でも全部選べる。Mac版の切り替えの小窓（行が440ptを超えると送る）と左上の「すべての工程表」ボタンは、Linuxでは切り替え自体が一覧を開くため足さない（Windowsと同じ。task a88）。一覧と「工程表が1枚だけならそれを開く」は、一覧の`counts.total`が0の工程表を数えず出さない（Coreの`LatticeChart.Shown`。Owner 2026-11-14、task a107）。本体の一覧は全部を保ったまま読み、会話の右の欄のボタンと工程へ移動はその工程表も開く。10秒ごとの読み直しは、画面に出る内容（一覧の項目・状態の文・戻り先の名前）が変わった時だけ描き直し、描き直してもスクロールの枠は同じ物を残すので、読んでいる位置は変わらない。
- UX監査第1段 F13（Windows・Macにあって欠けていた3つ。AndroidはLinuxの画面をそのまま使う）：(1) 工程表一覧の見出しに「ブロック一覧」を足し、`LatticeStopsPage`（`GET /api/lattice/blockers`・`POST …/unblock`、計算は共有の`LatticeStops`）を窓の1ページとして開く。行は止めた順（新しい順）で、外すは行の中で「やめる／外す」の2押し、答えが何であれ一覧を読み直す。読めなかった時は1・2・4…30秒で自動に読み直し、404は古いサーバーの文、ログイン切れはその文を出す。状態は保存しない。(2) 詳細設定に「稼働中に数えない処理」を足し、`SettingsWindow`の1ページ（`SettingsPage.Exclusions`、`GET/DELETE /api/running-exclusions`、計算は共有の`RunningExclusions`）として開く。外すは行内の2押し・1回だけ送り、読み直す。承認待ちの提案は押せない行。(3) 予定カードには生のシェルコマンドを出さず（プロンプトだけ）、予定の編集の「コマンドを表示して編集」へ畳む（空なら開く）。状態の持ち主と接続は変わらない。
- 会話の右の欄の「AIと操作」には、そのメンバーが作った工程表（一覧の`createdBy`）ごとに「工程表「名前」を開く」のボタンを出し、押すと工程表の窓でその工程表を開く（Mac a91、task a93）。一覧はメンバーを表示するたびに1回だけ読む（`MemberCharts`。`ProfileView`と、インスペクターを持たないAndroidのメンバー編集頁が使う）。工程が0件（`counts.total`が0）の工程表のボタンは出さない（Owner 2026-12-06。`counts`の無い古い本体では出す）。古い本体（404）とログインが必要な時はボタンを出さない。それ以外の失敗は「工程表の一覧を読めませんでした。再試行しています…」と出し、Coreの`ReconnectBackoff`の間隔で読めるか別のメンバーを表示するまで読み直す。
- 作業中の行の言葉（a471-spinner-words。契約は[working-word.md](architecture/modules/conversation/working-word.md)）：`/api/queue`の`running`の行が持つ`workingWord`（サーバーが一覧から1配達に1語を選ぶ。アプリは一覧も選択も持たない）をCoreの`QueueItem.WorkingWord`が読み、会話の下の処理中の行を「名前 · Mulling…」と描く（`QueueItem.Line`。`queued`の行は「送信待ち」のまま、言葉が無い＝古いサーバーは今まで通り「処理中」）。Linuxの画面はWindowsと同じCoreの文を使い、変更は無い。
- 機械席のbubble行の返信・転送（a471-reply-forward-broken。契約は[machine-stream.md](architecture/modules/conversation/machine-stream.md)「Reply, forward, quote and copy of a bubble」）：`bubble: true`の`machine_event`行は保存済みの吹き出しと同じく返信・引用して返信・転送・コピーを出す（Coreの`Timeline.IsQuotable`／`IsForwardable`）。送る識別子はその行の`id`（`me-<seq>-<part>`）で、引用・コピー・転送の文は`TimelineMessage.QuoteText`＝`machine_event.text`の全文（`message`は先頭の1行だけ）。`bubble`でない`words`・thinking・道具・カードは今まで通り何も出さない。本体の変更は無い。
- 機械席のthinking行（a471-thinking-full-linux。契約は[machine-stream.md](architecture/modules/conversation/machine-stream.md)「Thinking is always shown whole」）：`view: "thinking"`の表示行は、他の吹き出しと同じ`BuildRow`で`machine_event.text`を全文描く。`MarkdownView`と`CappedRow`に行数制限・省略・高さの上限はなく、40行・約2000字でも切れないことを`ThinkingFullTests`で確かめた。Linuxの変更は無く、確認だけで閉じた。
- 機械席のthinking行は吹き出し（a471-thinking-bubble-linux。契約は[machine-stream.md](architecture/modules/conversation/machine-stream.md)「Thinking is drawn as a bubble」、Coreの`Timeline.IsThinkingBubble`）：答えの吹き出しと同じ`BuildRow`の箱に、行の`text`全文を薄い色（`BellTheme.Muted`）の斜体で入れる。アクションはコピーだけで（`MessageCard.CopyText`は行の`text`全文、選んだ部分は右クリックのコピー）、返信・引用して返信・転送は答えの吹き出しだけに残す。Androidは同じ`MessageCard`を使う。`ThinkingFullTests`が確かめる。
- 会話の上の「以前のメッセージを読む」ボタン（a471-linux-android-older-button）：置かない。Mac・iOS・Webには無く、Windowsも#2104で外した。古い分は先読み（`MainWindow.PrefetchOlderAsync`、スクロールの動きから）だけで読み、読むかどうかは描いた高さで決め（`HistoryPaging.NeedsOlderPage`の3引数、a471-fill-drawn-linux）、畳んだ行ばかりの頁でも続け、最初の頁を読んだあとにもう一度確かめる。読みに失敗したら次のスクロールでまた読む。`ScrollbackTests`が、読む履歴が残っていてもボタンが出ないことを確かめる。
- フォールバック中のモデル表示（fallback-badge-linux-android）：Coreの`Bot.ActiveFallback`（サーバーの`activeFallback`。無い・nullは通常）がある間、席の操作帯のモデルのボタン（`SeatControlBar.PillText`）は黄色の背景と琥珀色の枠で、フォールバック先のモデルと強さを出す。無い時は従来の白いボタンで設定のモデルを出す。押すと開くモデル設定は同じ。Androidは同じ`SeatControlBar`を使う。`SeatControlBarTests`が確かめる。
- 吹き出しの横幅（chat-width-linux-android）：ダイレクトでも部屋でも、吹き出しの左右の余白を詰めて横幅を使う。部屋の相手の行は、吹き出しの左上に送り主のアバター（44・角丸は幅の約1/4）を置く。右の高さ44の列は、上に名前（16.5・太字。送り主がBotで担当があれば`<名前>（<担当>）`。見出しは名簿`MemberEntry`の`Bot.RoomHeader`（Core、Windowsと共通。`displayName`は「名前 担当」なので使わない）。1行で、入らなければ末尾を省略）、下の縁に本文の最初の段落（Core`Timeline.SplitLead`（Windowsと共通）。リスト・コード・見出し・引用・表で始まる本文は分けず、名前だけが並ぶ）を揃え、残りは吹き出しの全幅で続ける。反対側の空きは窓で24、Androidで14、吹き出し内側の左右は13。Androidは会話一覧の外側の左右も8。`MessageCard.BuildRow`が正本で、Androidは同じ`MessageCard`を使う。
- 見ている行が動かないこと（a471-scroll-jump-linux）：最新を追っていない間（上へ読み戻している間）は、各`MessageCard`が、見えている領域を持つ`ScrollViewer`へ自分をスクロール固定の候補として登録する（`RegisterAnchorCandidate`）。古い頁が上に足された時も、上の行の高さが変わった時（画像が読めた・畳みが開いた）も、見ている行は動かない。以前は、頁を読む前の位置を覚えて読んだあとに戻していたため、読んでいる間にスクロールを続けると、その分だけ引き戻されていた（`LoadOlderPreservingPositionAsync`の手計算は廃止）。`ScrollJumpTests`が4つの場面（頁の読み込み・読みながらのスクロール・上の行の高さの変化・下に新着）で1px以内を確かめる。Androidは同じ`MessageCard`と同じ読み込みの形を使う。
- 会話は最新行を錨にして並ぶ（a471-open-newest-linux。四つのクライアントで同じ契約：開く・新着・送った吹き出し・取り直し・ウィンドウへ戻る、のどれにもスクロール命令と追いつきの動きを要さず、古い頁は表示を動かさず上に入り、上へ読み戻している間は何も動かない）：会話の列`NewestColumn`（`MainWindow.messageColumn`）が追従状態`Following`を持ち、`Following`の間は、`ScrollContentPresenter`が`Extent`・`Viewport`の変化を知った瞬間（描画の前のレイアウトの繰り返しの中）に`Offset`を末尾へ置く（`SetCurrentValue`。直接代入するとテンプレートのバインドが隠れ、`ScrollViewer`側の`Offset`が届かなくなる）。最初の枠から最新が下にあり、`BottomFollower`の33px刻みの追いつきと、後から`SnapToEnd`を呼ぶ方式は廃止した（`BottomFollower.cs`も削除。Androidの`PhoneShell`も同じ`NewestColumn`を使う）。`Following`は、読む人が`Offset`を末尾から離すと（ホイール・キー・ドラッグ・引用へのジャンプ）終わり、末尾へ戻る・会話を開く・送る（Coreの`ScrollToBottom(true)`）・「最新へ」で始まる。`Following`でない間の新着は「最新へ」ボタンの名前を「新着メッセージ」に変えるだけで、見ている行は動かさない。このボタンは文字のない小さな円（40）の下矢印で、会話の右下・入力欄のすぐ上に浮かぶ（latest-jump-circle。Appleと同じ見た目。Androidも同じ形）。`ScrollFollowTests`が、開いた最初の枠が最新・新着と送った行が同じ描画で最新・読み戻し中は下の新着も上の古い頁も1px以内で動かず、末尾へ戻れば追従に戻ること、読み戻している途中で送っても（Coreの`ScrollToBottom(true)`）送った吹き出しが同じ描画で最新に入り以後の行も追うこと（a471-send-follow）を確かめる。`ScrollViewer.ScrollToEnd()`は使わない（呼ぶとビューが末尾へ吸い付く）。
- 会話の行の窓（Linux・Android共通、Windowsの`MessageWindow`と同じ部品をCoreで使う）：`Workspace.Messages`は読んだ行を全部持ち、一覧が部品を作るのは新しい方からN行だけ（Nは5から5ずつ増える）。引用した行が遠い時は、その行の周りだけを描く（契約は[Windowsアーキテクチャ](windows-architecture.md)の「Window around a quoted row」）。Linux・Androidの画面の側は`NewestColumn`が持つ：`HasNewer`の間は末尾を最新と扱わず、下が1画面に満たなければ1歩ずつ`GrowNewer`し、「最新へ」・開く・送るは先に`ShowNewest`を呼ぶ。引用の押下は両方とも`NewestColumn.Reveal`を通る。

  | 出来事 | N と描く行 |
  |---|---|
  | 会話を開く・切り替える（`Messages`が空になる） | N=5に戻る。画面が埋まるまで下の「過去ログの読み込み」の繰り返しがNを増やす |
  | 新しい行が末尾に届く・取り直し（最新に追従中） | Nは変わらない。新しい方からN行へずれる。同じ行は部品を作り直さない |
  | 読み戻し中（追従していない。`NewestColumn.Following`が偽）に行が届く | いちばん上の描いた行を残し、下に足す（画面が`SetFollowing(false)`を呼ぶ） |
  | 最新へ戻る（追従が真に戻る） | 次の描画で新しい方からN行へ詰める |
  | 上へ読み戻して、表示の上の描いた分が足りない | 隠れた行があればN+5。無くなって`HasMore`なら古いページを1つ読む |
  | 古いページが届く・読み込みが失敗する | Nは変わらない（失敗は`ConnectionError`。次のスクロールで続ける） |
  | 引用のタップで隠れた行へ移る | その行が入る大きさまでNを広げ、追従をやめてから移る（Androidは引用のタップで移らない） |
  | 会話が画面に出ていない（別のページを開いている） | 行を足さず、読みもしない |
  | 画面を閉じる・言語を替えて作り直す | 窓は`Messages`の購読を外す。Nは保存しない |

- 過去ログの読み込み（a471-scrollback。契約は[machine-stream.md](architecture/modules/conversation/machine-stream.md)「History pages of a long stream」、Coreの`HistoryPaging`・`Workspace.LoadOlderAsync`は[Windowsアーキテクチャ](windows-architecture.md)が正本）：最初のページも古いページも`limit=1000`（Coreの`HistoryPaging.FirstPageLimit`・`OlderPageLimit`。古いページは`&before=<id>&before_at=<そのidの行のat>`付き）。最新の頁の取り直しは`limit=10`（Coreの`Workspace.RefreshMessagesAsync`）。`MainWindow`が`ScrollChanged`・表示領域と大きさの変化・最初の読み込みの終わりから`PrefetchOlderAsync`を動かし、表示の上に読み込み済みの分が`HistoryPaging.NeedsOlderPage`（描いた高さで1画面と、上向きのスクロール速度の2秒分の大きい方。行の数では判断しない。速度は0.5秒止まれば0。11/21裁定で3画面から1画面）に満たず`HasMore`が真なら次のページを読む。開いた直後（最新に追従していて何もスクロールしていない間）は、この余白ではなく`HistoryPaging.NeedsFirstScreen`（描いた行が1画面に満たない間だけ）で読む。読み込みは同時に1件で、1ページごとに描画と入力へ譲り、届くたびにまた確かめる。行が増えない（失敗を含む）と止まり、次のスクロールで再び読む。最初の表示の後に、スクロールが無いまま古いページを背景で読むことはしない（`ReadOlderAfterFirstPaintAsync`は廃止）。行が上に足されても、見ている行は各`MessageCard`のスクロール固定が保つ（下の「見ている行が動かないこと」）。再接続・取り直しでも保たれる（Coreの再接続は開いている会話と読んだ行を残す）。画面が埋まらない短い最初のページもこの規則で埋まる（a471-thinking-linux）。
- 機械席の画面（a471。契約は[画面の観測](architecture/modules/execution/screen-observation.md)、計画はKiroの`plan_claude-machine-interface-20261120`の契約6）：`GET /api/bots/:id/screen`の応答の`machine`（真偽値。機械モードで起動したClaudeの席だけ`true`、端末の席は`false`、無ければ`false`として今まで通り）をCoreの`Workspace.ScreenMachine`が持つ（画面を開くたびに`false`から読み直す）。`true`の間、`ScreenView`は鍵のバー（取消・Tab・決定・中断・矢印・数字）を出さず、画面の文字と状態行は今まで通り出す。許可の帯は今まで通り`GET …/screen/approval`の読みだけで動き、求めが来ている間だけ帯を単独で出す。
- 会話の画像を押すと窓いっぱいの画像ビューア（`ImageGallery`。task a278、Mac a275に倣う）が開く。画像は契約`image-original`の`image_urls[i]`（原寸のまま）を1回だけ読み、ホイール（ポインターの位置を中心に拡大）・ピンチで拡大（フィットの1〜8倍、フィット以下には縮めない）、拡大中はドラッグで動かし、ダブルクリックでフィット⇔等倍（等倍が2倍未満なら2倍）に切り替え、`+` `-` `0`でも操作できる（`ZoomView`が計算。ピンチは`PinchGestureRecognizer`でタッチ操作の実機確認はまだ）。右上の3つのボタンが「ダウンロード」（Ctrl+S。保存ダイアログで、名前はURL末尾に画像の型の拡張子を合わせたもの）、「ほかのアプリで開く」（Ctrl+O。`$TMPDIR/bellteam-images/`へ原寸を書き`xdg-open`。失敗は「開けるアプリが見つかりません。ダウンロードして開いてください」と平易に示し、xdg-open名と終了コードは標準エラーのログにだけ出す）、「画像をコピー」（Ctrl+C）。LinuxにはOS共通の共有シートが無いため、共有はこの2つで代える。結果と失敗は画面下の帯に出し、握りつぶさない。
- Cloudflare Accessのブラウザーでのログイン（WindowsはWebView2）はLinuxにまだ無い。ログインが必要な接続先では、その旨と「接続先を変更」を出す。LANのHTTP接続には要らない。
- 返信（task a272。契約は[reply.md](architecture/modules/conversation/reply.md)、Windowsのa271と同じCore：`ReplyReference`・`StartQuote`・`CancelQuote`・`JumpToAsync`・`ScrollToMessage`）：吹き出しの右下の下に常に見える小さな3つのアイコン（返信・転送（箱から真上へ出る矢印。返信の矢印と見分けるため。a310）・コピー。a304、Owner 2026-11-17、全プラットフォーム共通の仕様。コピーは発言の全文）の返信か、本文の右クリック「返信」「引用して返信」（選んだ範囲だけ。1つの段落の中だけで、段落をまたぐ選択は最初の段落）で、入力欄の上に「◯◯への返信／◯◯の発言の一部への返信」の帯を出す（×で取り消し。送信できたら空にし、失敗したら下書きと一緒に戻す）。送った行は本文の上に引用の箱を出し、押すと元の行へ移って短く光らせる。範囲の引用は元の本文の中で見つかれば選択の色で3秒塗る（見つからなくても移動はする）。元が消えている時は固定文「元のメッセージを表示できません」だけで押せず、範囲の引用なら保存された抜粋の下にその固定文を出す。引用は履歴の`reply_to`の保存済みの写しだけから描き、読み直して結び直さない。引用の箱は不透明の`#E6E2F8`（白の上のViolet薄塗り。Windowsと同じ）で、名前は`Violet`、本文と注記は`Muted`（吹き出しの色によらず4.5:1以上。`ReplyTests`が確かめる）。
- 決裁箱の答え（ab-linand、2026-12-06、Kitepon.ApprovalBox.Client 0.9.0、SHA-256 f532ac2f…03e3。Androidも同じ画面と部品）：選択肢・コメント・添付を1回の答えで送る。`IApprovalSource.AnswerAsync(…, attachmentIds)`が`option_id`＋`text`＋`attachment_ids`を運び、添付は答えの下書きとして`UploadDraftAsync`／`DeleteDraftAsync`で決裁箱側に置く（1つ20MB、画像と文書だけ。拒否は`refused:too_large`・`refused:unsupported_type`として画面に出す）。選択肢を選ぶ段にコメント欄とファイルの添付・外すが並び、「選ばずに、指示を書いて返す」でも添付できる。部品の添付の口はV1だけで、ピアの道では`Refused("attachments_unsupported")`（ナユタ裁定）。BellTeamの拡張部品（デルタ #3470）の経路は通らない。
- 決裁箱の秘密入力（t03c、2026-12-16、Kitepon.ApprovalBox.Client 0.10.0、SHA-256 dfcc3d97…758d。Androidも同じ画面と部品）：`input_mode: "secret"`の決裁は選択肢を持たず、詳細の「答える」の段に、伏せ字の欄（「秘密の値」。「表示」「隠す」で切り替え）と「答える」「入力を断る」を出す（選ぶ・指示を書く・添付は出さない）。口`IApprovalSource`に`IsSecret(id)`と`AnswerSecretAsync(id, secret?, version)`を足し、`ClientApprovalSource`が部品の`Decision.IsSecret`と`ApprovalBoxClient.AnswerSecretAsync(decision, secret)`（/v1だけ。`{version, secret}`か`{version, secret_cancelled:true}`。ピアの道は`Refused("secret_unsupported")`）へ渡す。値の持ち主は画面の1つの`TextBox`だけ（同じ決裁の再描画では同じ欄を使い、別の決裁・戻る・送信後は空にして捨てる）で、ログ・ファイル・履歴・`ViewDecision`には置かない。送ったあとは結果（Accepted／Refused／Unknown／Conflict）によらず欄を空にし、やり直しは打ち直す。答え済みの秘密の決裁は選択肢の代わりに「秘密の値を入力しました」の1行（値は部品も持たない。`DecisionAnswer.SecretSubmitted`）。BellTeam本体の`/api/approvals`は通らない（Web・Appleは別の経路）。部品は`Decision.InputMode`と`AnswerSecretAsync`をインディビリアが0.10.0で足した（工程 t03c0）。試験は`ApprovalsSecretTests`。
- 更新画面のブラウザ行（n1、2026-12-19、設計は[ブラウザ](architecture/modules/browser/README.md)「Managed browser runtime」P3・[browser-runtime-update.md](architecture/modules/runtime/browser-runtime-update.md)。Androidも同じ画面）：サーバーの`bellteam.updates.v1`の部品`browser-runtime`（種別`companion`）を、一覧の1行で出す。行の下の1文はサーバーの`status.line`（版の比較は出さない）、右の札は更新中（再起動の仕事が動いている間）だけ。「再起動」は`status.actionRequired`が真で`status.action`が`restart`の時だけ（`UpdateScreen.Restartable`）、押すと`PlanAsync("browser-runtime", "restart")`で計画を取り、既存の確認カード（`PlanWording`の再起動の文）を通ってから実行する（更新の候補・判定・変更点には入らない：`UpdateScreen.Updatable`）。版・状態・スロットごとの状態・直近の詰まり・疎通は、閉じた「詳細」の中の`component.Runtime`（`components[].browserRuntime`、Coreのレニエント読み。無い・壊れていれば行だけ）。Coreはアニス所有（a2c、222dda1e7）で、Linuxは読むだけ。
- AIのバッジ（`HarnessBadge`、AndroidはLinuxと共通）：「AIと操作」の先頭と、設定の「AIの認証」の各行に、AIごとの独自の色と図柄の角丸タイルを出す（antigravity `#6147D4` 上向き矢印の円／claude `#D97757` 放射／codex `#10A37F` `</>`／gemini `#3B82F6` ひし形／grok `#1F2937` 稲妻／cursor `#0EA5E9` ポインタ／それ以外 `#6147D4` チップ）。他社の標章は使わない（Owner、案A）。
- 端末のAIログイン（remote-terminal-harness-auth t11、2026-12-08。AndroidはLinuxの画面を共有）：設定「端末」の詳細に「AIの認証」の節を足し、5つのAI（claude・codex・grok・cursor・antigravity）ごとに`HarnessAuthenticationWindow.OpenForTerminalAsync`を開く。窓は既存のAI認証画面（`AuthUI`の選択・コード貼付・キー入力）のまま、`HarnessAuthenticationApi`の全呼出しに`?terminalId=`を付ける（`?slot=`とは同時に送らない）。応答の`terminalId`が違えば取り込まず、`reloginSupported`は端末ごとの再ログイン可否として行の出し分けに使う。409（`HARNESS_AUTH_RELOGIN_UNSUPPORTED`・`HARNESS_AUTH_REMOTE_TARGET_CHANGED`）と503（`HARNESS_AUTH_TERMINAL_UNAVAILABLE`）はサーバーが言語に合わせた文をそのまま見せ、実行中の状態を解いて開始をやり直せる形に戻す。窓を閉じる時、実行中のログインは`cancel`で終わらせる（端末に届かなければ端末側が捨てる）。会話の上の赤い起動通知（`SeatLaunchBar`、Linux/Android共通。Androidはログインの通知だけ出す）が`AGENT_AUTH_REQUIRED`・`CLAUDE_AUTH_NOT_AUTHENTICATED`・`VENDOR_ONBOARDING_REQUIRED`で、`seatLaunch.terminalId`を持つ時は「AIの認証」ボタンを足し、その端末とメンバーのAIのログイン画面を直接開く（SSH・PowerShellに触れない）。新しい文言はなく、既存の「AIの認証」を使う（資源は変えない）。
- AIの認証の削除（auth-del-linand、2026-12-06。AndroidはLinuxの設定画面を共有）：ClaudeのログインずみのスロットごとにAIの認証の行へ「認証を削除」を出し、確認（「動いている席は再起動するまで今の認証を使い続けます」）ののち`AccountLogin.RemoveAsync`（Owner専用`DELETE /api/accounts/claude/:slot/login`、契約は[harness-accounts.md](architecture/modules/execution/harness-accounts.md)）を呼び、結果を1行出して一覧を読み直す。404は旧本体として「この版の本体では認証を削除できません」と出し、ほかのAIは本体がClaudeだけを受けるため出さない。
- AIの認証のミニ端末（auth-unification-live-pty t7、2026-12-21。AndroidはLinuxの画面を共有）：認証のスナップショットに`terminal`（Aiterm伏字済みの公式CLIの画面）がある時、初期設定（`OnboardingView`）と設定「AIの認証」（`HarnessAuthenticationWindow`）の両方が同じ`LiveTerminalPanel`を出す：等幅の画面（Aitermは表示域の全行を返すので前後の空行を落とし、文字が無い間は枠を出さない。AndroidはCLIのブロック文字が欠字になるのでASCIIに置き換える）、いつでも使える入力欄（Enterは`submit:true`、空のEnterはEnterキー）、キー10個（Enter・Up・Down・Left・Right・Escape・Tab・Backspace・Ctrl+C・Space）。入力は`session_id`つきで`POST /api/setup/auth/input`・`/api/harness-auth/:h/input`へ送る（Coreの`AuthenticationInput.Body`、Windowsと共通）。入力欄とキーは`AuthenticationState.CanType`の間だけ、失敗した認証は最後の画面を読み取り専用で残す。`url`・`user_code`は画面の上の手がかりで、無くても入力は止めない。`terminal`が無い時は従来の`auth_ui`のまま。読み取りは認証が開いている間（`AuthenticationState.InProgress`：`waiting`、または`session_id`・`auth_ui.binding`のある`blocked`）、端末表示中は1秒ごと、画面の文字だけが変わった時は入力欄の焦点を奪わず差し替える。`removable`が`false`の行にはClaudeの「認証を削除」を出さず、スナップショットの`startWarning`（null＝再認証は非破壊）を再認証の確認に使う。初期設定のAI一覧は`GET /api/setup`の`harnesses[]`をそのまま並べる（Androidも同じ画面なので、antigravityなどは自動で現れる）。
- 決裁箱の一覧カードからチャットへ（abx-chat-linand、2026-12-06。AndroidはLinuxの画面を共有し、`openChat`は`PhoneShell.OpenChatAsync`）：BellTeamのメンバー（名簿にいる`Requester.BotId`）の決裁カードの出どころの行の右に、そのメンバーのチャットを開くボタンを出し、押すとカードは選ばずにその会話を開く。名簿にいない相手と外部の決裁には出さない。
- 転送と共有（task a284。契約は[forward.md](architecture/modules/conversation/forward.md)、Core：`MessageOrigin`・`ForwardSource`・`Workspace.ForwardAsync`・`ShareContent`・`Workspace.ShareAsync`・`Timeline.OriginParts/OriginMark/ForwardRefusal/ShareRefusal`はWindowsのa283と共通）：吹き出しの右下の転送アイコンと本文の右クリック「転送」で、転送のシート（`DestinationSheet.Forward`：転送する発言を会話と同じMarkdown描画で数行に切った抜粋、転送先＝サイドバーと同じ行（アイコン・名前・要約）をルーム／メンバーの見出しで分けて並べ、選んだ行はサイドバーの選択と同じ見た目、任意のコメント）が開く。送るのは発言の識別子とコメントだけで、中身はサーバーが写す。画像つきの発言はa291まで415で、平易な文で断る。履歴の`origin`のある行は、印（「転送・名前・時刻」「共有・アプリ名」）、Ownerのコメント（`content_start`までを吹き出しの本文）、内容を引用の箱で描く。Linuxには共通の共有シートが無いため、他のアプリから会話の上へ文章やリンクをドラッグして入れると共有のシート（`DestinationSheet.Share`。開いている会話が既定の宛先）が開き、リンクだけならURL、混じっていれば文章全体として送る（`ShareDrop.Parse`）。ファイルのドロップは下書きに添付する（画像以外も。選択ダイアログも種別を絞らず、画像以外は`files[]`で送り、下書きにはファイル名の札を出す）。入力欄への文章のドロップは従来どおり文字として入る。Linuxの共有は会話へのドラッグインだけとし、「BellTeamで開く」（`.desktop`の関連付け）は作らない（Owner・トロニー裁定 2026-11-16）。
- ルームv2の画面（task room-v2-client-linux-android-neon。データ側と契約はCore・[rooms.md](architecture/modules/conversation/rooms.md)、Windowsアーキテクチャのルームv2の節が正本。AndroidはこのLinuxの画面をそのまま使う）：宛先の帯のメニューは「デフォルト・自動判定・全員」とメンバーのチェック（`Workspace.SetSendMode`・`ToggleReplyMember`）、行の見出しは`TimelineMessage.RoomMember`（Ownerの行は`ReplyTarget.RoomRowTo`）。部屋の編集（`RoomEditorView`）の「デフォルト送信先（統括）」は、チェックしたメンバーから選び、選ばない間は`Room.DefaultBotId`のまま（未設定なら先頭のメンバーを示す）。外したメンバーが既定なら空に戻す。保存は`RoomSettings.DefaultBotId`を`defaultBotId`で送る。

- 外部のアドレスを開く処理は`ExternalLink.Launch`の一か所（既定は.NETのシェル実行＝xdg-open）。シェルの無いアプリ（Android）が`Opener`を差し替えるための窓口で、Linuxの動作は変わらない。

## Main window column widths

The window may be 900 px wide. The sidebar, a 5 px splitter, the conversation and the detail panel must fit in that width at every sidebar size, so the sidebar's maximum follows the window width and the panel.

### Column functions

```mermaid
flowchart LR
  Fit[Keep the four columns inside the window] --> Limit[Limit the sidebar width]
```

### Column data

```mermaid
flowchart LR
  Width[window width] --> Rule["sidebar max = clamp(width - 5 - conversation min 290 - panel 280 or 0, 320, 420)"]
  Panel[panel shown] --> Rule
  Drag[splitter drag] --> Sidebar[sidebar column]
  Rule --> Sidebar
```

### Column states

```mermaid
stateDiagram-v2
  [*] --> PanelHidden
  PanelHidden --> PanelShown: panel toggled on or a selection opens it, limit recomputed
  PanelShown --> PanelHidden: panel toggled off, page or no selection, limit recomputed
  PanelShown --> PanelShown: window resized, limit recomputed
  PanelHidden --> PanelHidden: window resized, limit recomputed
```

## 画面の文言（多言語対応 第1段）

この変更が触るのは**画面に出る文言の置き場（UIの文言資源）だけ**である。機能・入出力・データと状態の持ち主・接続・失敗の扱いは変わらず、Coreの公開APIと返す文言も同じ（日本語の出力は1バイトも変わらない）。

- 画面の文言はコードに書かず、.NETの資源ファイル（`.resx`）に置く。原文は日本語（既定の言語＝`NeutralResourcesLanguage("ja")`）。コードは型付きの取り出し口を呼ぶ：Core（`windows/BellTeam.Core/Resources/Strings.resx`＋`CoreStrings`）、Linuxの画面（`linux/BellTeam.Linux/Resources/Strings.resx`＋`LinuxStrings`。Androidも同じ画面部品なので同じ資源を取り込む）、Android固有（`android/BellTeam.Android/Text/Strings.resx`＋`AndroidStrings`）。取り出し口は`scripts/i18n`が作る生成物で、文言を直す時は`.resx`を直す。
- 言語はOSの設定に従う（`CultureInfo.CurrentUICulture`。アプリ内の言語選択は置かない）。他の言語の訳は`Strings.<言語>.resx`として足す（第2段）。足されるまでは、どのOSの言語でも日本語が出る。
- 日付・時刻・数値は`CurrentCulture`の書式で出す。書式の型（`H:mm`・`M/d`・`yyyy/M/d H:mm`など）は資源（`Pattern_*`、`*_Date_*`）に置き、言語ごとに訳せる。日本語OSの出力は今までと同じ。JSTで見せる所（`LatticeChart.FormatJst`など）は時刻帯をJSTのままにし、型だけを資源にした。
- 文言を組み立てる連結・補間は、`{0}`・`{1}`の書式文字列（`string.Format`）にした。各項目の`<comment>`に、`{n}`の中身、使われている場所（ファイル・行・メンバー・受け取る部品と隣の数値）、日本語の文字数を`scripts/i18n --annotate`で書く（訳す側が枠に収める手がかり。実測の幅は含まない）。
- 他言語は`Strings.<文化>.resx`（`config/i18n-locales.json`の42言語）を各原文の隣に置く。`node scripts/i18n/translate.mjs <Strings.resx>`が`docs/i18n-glossary.md`に沿って機械翻訳し（書式`{n}`・URLの一致を検査、書いてある行は再実行で保つ）、`LocaleParityTests`が全言語・全キー・書式の一致を見る。表示言語はOSの`CurrentUICulture`だけで決まり、言語の選択画面はない。サーバー導入の手引きは日本語以外で`docs/server-installation.en.md`を出す。Androidは`BellTeam.Android.csproj`がLinux側の衛星資源もリンクする。
- 比較・照合に使う日本語（比較の相手、正規表現など）は文言ではなくデータなので、`scripts/i18n/allowlist.txt`に理由つきで置く。新しい日本語の文字列がコードに入ると`NoHardCodedTextTests`が失敗する（置き場は資源か、許可表）。
- 見た目は変えない：変更の前後で実機の画面を比べる。`--render-*`の模擬描画と画像の証拠は廃止した（トロニー裁定 2026-12-13）：画面の証拠はリリース版の実バイナリを実際に操作して撮り、gitには置かない。

## 導入と更新

導入も更新も、ターミナルで次の1行を実行する（x64・arm64のLinux、通常の利用者、管理者権限・.NET・ソースの取得は不要）。

```sh
curl -fsSL https://github.com/kitepon/BellTeam/releases/download/linux-app/install-linux.sh | sh
```

- 接続先を一緒に保存する時は末尾を`| sh -s -- --server-url http://サーバーのLANアドレス:18891`にする。省略すると既存の設定を保持し、初回起動時に入力する。導入後に起動しない時は`--no-launch`。
- 更新は同じ1行をもう一度実行する（BellTeamを閉じてから）。設定とログイン情報は`~/.local/share/BellTeam`にあり、更新でも削除でも残る。
- 削除は`| sh -s -- --uninstall`。本体・起動用リンク・アプリ一覧の登録だけを消す。

installerは公開版`linux-app`から、このCPUの`BellTeam-linux-<x64|arm64>.tar.gz`（.NET同梱）と`SHA256SUMS`を取り、照合してから`~/.local/lib/BellTeam`へ置き、`~/.local/bin/bellteam`とアプリ一覧の`~/.local/share/applications/bellteam.desktop`を登録する。取得できない・照合が合わない時は何も入れずに理由を出して終わり、もう一度実行すれば取り直す。開発者はソースから`scripts/install-linux.sh --from-source`で同じ導入を行える（.NET 10 SDKが要る）。

導入と削除が置き換え・削除するのは、このinstallerが置いた物だけとする（既存の別の物を上書き・削除しないため）。本体のフォルダは印のファイル`.bellteam-installer`を持つ（印が無い最初の版の配置`BellTeam`と`bellteam.png`も含む）こと、`~/.local/bin/bellteam`は導入した本体へのシンボリックリンクであること、`bellteam.desktop`は導入した本体を`Exec=`で起動することで見分ける。どれかが別の物なら、何も変えずにその場所を名指しして終了する。利用者がその物を別の場所へ移すか不要なら消して、もう一度実行すれば進む。

## 公開

公開は`.github/workflows/publish-linux-app.yml`を既定ブランチで手動実行する（担当はネオン）。Linuxの試験を通してから`scripts/package-linux-app.sh`で2つのCPUの配布物・`SHA256SUMS`・`install-linux.sh`を作り、GitHubの公開版`linux-app`（タグも同名で、公開した版のcommitへ動かす）の中身を置き換える。題名に`linux/BellTeam.Linux`の`Version`を出す。版はWindowsと同じく手で上げる：利用者に見える変更を公開する時は同じPRで`Version`を上げ、設定の「アプリの版」が新旧で変わるようにする（0.1.0の再公開を繰り返さない。a324）。導入済みのアプリに新しい版を知らせる仕組み（アプリ自身の更新通知）はWindows・Macにも無い共通の未定仕様で、今は利用者が導入の1行を再実行して取る。ロゴ横の「Update」バッジと設定の「アップデート」はBellTeam本体の更新で、アプリ自身の版は扱わない。公開の実行（トロニー裁定 2026-11-23）：CIのシークレットは無い（オーナーのGitHubトークンはカードの外にある）ため、公開はネオンの席から行う。手順はワークフローと同じ：`linux/fetch-login-billing.sh`でピン留めの`Kitepon.LoginBilling.Desktop`（sha256照合つき）を`linux/packages-local`へ、`linux/fetch-approval-box-client.sh`でピン留めの`Kitepon.ApprovalBox.Client`を`linux/packages-approval-box`へ置き、`dotnet test linux/BellTeam.Linux.slnx -c Release`、`scripts/package-linux-app.sh dist`（Googleのデスクトップ用クライアントのJSONはコミットしないビルド設定の`config/google-desktop-oauth.json`にあり、CIには置かないので、CIのワークフローではなくこの席で行う）、`gh release upload`／`gh release edit`（`--latest=false`）。ワークフローの取得の一手（`LOGIN_BILLING_READ_TOKEN`）は、あとでトークンができた時のために残す。本番のWorker（ブレッディ）が`product.json`に入るまで、ストア用・ローリング用の公開はしない（それまでmainのビルドはテストWorkerを向く）。この公開版は「Latest」にしない。「Latest」は本体の更新カタログが使い（`scripts/container-update-host.py`）、カタログの選び方は`updates-`で始まるタグだけを読むため、`linux-app`はカタログに混ざらない。

### App release functions

```mermaid
flowchart LR
  Bump[Raise Version in the Linux and Android csproj] --> Test[Linux tests]
  Test --> Pack[package-linux-app.sh: x64 and arm64]
  Test --> Aab[android/build-release.sh: signed AAB]
  Pack --> Rolling[Replace GitHub release linux-app]
  Aab --> Play[Google Play upload, owned by Cielo]
```

### App release data

```mermaid
flowchart LR
  Main[main commit with the raised Version] --> Pack[packages, SHA256SUMS, install-linux.sh]
  Main --> Aab[AAB, versionCode = build time]
  Secrets[untracked Google client JSON, upload key, google-services.json] --> Pack
  Secrets --> Aab
  Pack --> Rolling[release linux-app, titled with Version]
  Aab --> Play[Google Play track]
```

### App release states

```mermaid
stateDiagram-v2
  [*] --> Bumped: version-only commit
  Bumped --> Verified: tests and builds pass
  Bumped --> Bumped: failure, fix and rebuild
  Verified --> Merged: main PR
  Merged --> Published: publish from the seat or Play upload
  Merged --> Merged: publish failure, rerun
  Published --> [*]
```

## まだ無いものと計画

```mermaid
flowchart LR
  subgraph G1[Cloudflare Accessのログイン]
    a1[ログインが必要と判定<br/>StartupRoute.SignIn] --> a2[既定のブラウザーでAccessのログインを開く<br/>xdg-open]
    a2 --> a3[ログイン後のtokenを<br/>127.0.0.1の一時的な待受けで受け取る]
    a3 --> a4[AccessCookiesへCF_Authorizationとして入れる<br/>~/.local/share/BellTeamへ保存]
    a4 --> a5[BellApiのcookieで接続を再開]
  end
  subgraph G2[このPCを追加 16c]
    b1[Core IThisPcにOSごとの実装を足す<br/>アニスのレビュー] --> b2[Linux: /etc/ssh/ssh_host_*_key.pub・sshdの稼働・ネットワークの一覧]
    b2 --> b3[設定の「端末」に「このPCを追加」「このPCを確かめる」を出す]
  end
```

- Cloudflare Accessのログイン：今はログインが必要な接続先でその旨と「接続先を変更」を出すだけで、LANの外からは使えない。WindowsはWebView2の中でログインしてcookieを取り出す。Linuxは埋め込みのブラウザーを持たないため、既定のブラウザーでログインし、Accessがログイン後に渡すtokenを手元の一時的な待受けで受け取る方式を計画する（`cloudflared access login`と同じ受け渡し）。受け取り方はAccess側の実際の動きで確かめてから作る。
- このPCを追加（16c）：Coreの`ThisPcSystem`がWindowsのOpenSSHの鍵の置き場を読むため、Linuxは`NoThisPc`で出していない。Coreの`IThisPc`にLinuxの実装（ホスト鍵の公開鍵・sshdの稼働・インターフェースの一覧）を足すPRをアニスのレビューで出し、Windowsの動きは変えない。

## 開発と確認

```sh
dotnet build linux/BellTeam.Linux.slnx -c Release
dotnet test linux/BellTeam.Linux.slnx -c Release
```

試験は窓を表示しない。実画面での受け入れは、GNOME（Wayland）の実画面で導入手順から起動して行う。
