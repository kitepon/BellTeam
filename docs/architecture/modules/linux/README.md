# Linuxアプリとの接点

担当：ネオン（`bot-208dcbab`）。Linuxクライアント。

機能図とデータの流れは[module.c4](module.c4)（`diagrams show`）。画面と操作の決まりは[Linuxアーキテクチャ](../../../linux-architecture.md)。共通部品`windows/BellTeam.Core`の所有はアニス。Androidが取り込む画面部品はポート`linux.p_shared`で、Androidは`linux/BellTeam.Linux/Shared/*.cs`を全部コンパイルする。Androidと共通の`.cs`だけをそこへ置く。

本体接続はHTTP APIとSSE。連絡はBellTeamの直接会話を使う。見た目はMac版、コードはWindows版の共通部品を使う（2026-11-12 オーナー裁定）。


## アカウントの関門・子端末の取り消し・鍵穴（2026-12-13 UX修理 u08）

契約の入口と出口（詳細は[Linuxアーキテクチャ](../../../linux-architecture.md)）。
- **起動順とAI利用の門（login-billing 1.76 D1.5、Windowsと同じ。LinuxとAndroid共通）：** アカウントの画面は下の表の時だけ出る。AIを使う操作は、そのたびに`Workspace.EnsureAiAsync`が判定する（表は[Windowsアーキテクチャ](../../../windows-architecture.md)の「AI利用の門」。`Workspace.Paid`はLinuxが`!NeedsAccount()`、Androidが`AccountStore.Paid()`＝記録した期間またはこの端末のPlayの購入）。

  | 条件 | 画面と動き |
  |---|---|
  | 起動／アカウント削除後、保存済みサーバーなし、未購読 | アカウントの画面（サーバーの用意の説明と「購読なしで続ける」）→どちらの出口もサーバー画面 |
  | 起動、保存済みサーバーあり、または購読中（公開ソースのビルドは購読中と同じ） | そのまま接続／サーバー画面 |
  | 接続後、初期設定の完了 | 作業画面（購読を問わない） |
  | 親の取り消し、購読なし | アカウントの画面（「読み取り専用で会話を見る・書き出す」）→接続へ戻る |
  | 未購読で送信などAIを使う操作（初回設定中の案内役は除く） | 何も送らず「購読はまだありません。」、下書きは残る |

  画面の購読が有効になると「購読なしで続ける」「読み取り専用」は消え、「サーバーにつなぐ」だけになる。関門にはサインインが残る間だけサインアウトと「アカウントを削除」を置く。
- **子端末の取り消し（F9）：** 入口は本体の `/api/device-roles`（`keys/accept`・`keys/me`）。状態の所有者は`LinuxAccountStore`（鍵 `BellTeam.DeviceRoles`、保留の add は `pending-add.json`）。本体接続のたびに保留の add を送り、自分の項目を読む。401 `not_signed_in` で受けた返事が残っていれば「親にほかの端末としてサインアウトされた」ので、`SignOutLocal` して最初の画面へ戻る（1回だけ。返事が無い端末は未登録のまま閲覧・書き出しを使える）。読み取りは`DeviceRoleCard.ReadEntryAsync`（Androidと共有、読み取りの決まりは[modules/android](../android/README.md)）。保留の add が二度と通らない答え（`time_off`・`add_used`・`add_invalid`・`add_not_yours`・`signer_not_parent`）なら add を消し、最初の画面へ戻る時はその理由を一度だけ出す。それ以外の失敗は add を残して次の接続で送る。サインアウトとアカウント削除でも add を消す。
- **鍵穴の接続先（F8）：** login-billing 0.31.13（契約1.76 §11.8）で、https と、loopback・私設LAN（RFC1918・リンクローカル・`.local`）の http。ほかの http はライブラリが `bad_request` で拒む。
- **Cloudflare Accessのログイン（F11）：** システムブラウザと cloudflared 標準の転送サービス（`login.cloudflareaccess.org/transfer/<公開鍵>` のポーリング、NaCl箱の復号）。loopbackの受け口も埋め込みブラウザも使わない。`app_token` を `CF_Authorization` として0600のファイルに保つ（`DesktopAccessSession`）。
- **端末ごとの文言：** 引き継ぎ画面は「どちらのアカウントでサインインしますか」（AppleまたはGoogle）、QRの有効期限を出し、待つ間は「確認しています」を出さない（F4）。最初の画面に規約・プライバシー・サポートのリンクを置く（F5）。入力欄はURL用の `TextInputOptions`（F13）。
- **描画だけの見本は置かない：** `#lbj1:render-only-sample` と、描画専用の見本画面・見本コードは製品コードに持たない。起動引数は `--configure <URL>` だけで、`--render-*`・`*Render.cs`・`Launcher.Inspector.cs`・描画専用の入口（`ForRender`）は無い（トロニー裁定 2026-12-13）。試験用の模擬サーバー（`LatticeFixture`・`ApprovalsFixture`）は試験プロジェクトにだけある。画像はgitに置かず、画面の証拠は実機の実バイナリで撮って席の作業場に残す。
- **文言：** 英語・日本語以外の41言語も、関門の「読み取り専用…」・Accessのログインの3文・引き継ぎの問い（F4）を訳してある。
- **起動画面の見た目（2026-12-13、トロニー差し戻し）：** サーバー画面とアカウントの関門は同じブランドのベルの札（88px・角丸22）を中央軸に置く（キャラ画像・左寄せは使わない）。「続ける」は丸いピルだけで、周りの灰色の板は置かない。URL欄のプレースホルダーは`TextBox.bare`の`PART_Placeholder`の半透明を外し、`Muted`（#5A5F73）で出す（白地で約6.6:1、F14）。関門の自前サーバー文は5つのハーネス（Claude Code・Codex・Antigravity・Cursor・Grok）を挙げ、Androidでは左右に余白を足す。画面の証拠は実バイナリで撮り、gitには置かない。
- **Gemini Web席（gw07c、2026-12-13）：** 開発者環境限定のハーネス `gemini-web`（[設計](../gemini-web/README.md) §7）。メンバー編集のCLI選択は、サーバーの `/api/models` が `gemini-web` を返した時だけ「Gemini Web」を出す（既にその席なら常に出す）。バッジは `HarnessBadge` の `gemini-web`。設定のAI一覧はサーバーの一覧どおりで、クライアントは出し分けない。Androidは同じLinux画面部品を共用する。表示名の共通部品 `BotProfileText.HarnessName`（Core、アニス所有）は `gemini-web` を知らないので、プロフィールの一行はIDのまま出る。上限時の切り替えの設定は、Coreの `RateLimitFallback.Choices` に従い「普段使う」(steps[0]) の時だけ Gemini Web を選べて（サーバーが返すか保存済みの時）、切り替え先は5つのCLIとOpenCode（モデルの一覧は `/api/models` の `opencode`）。Gemini Web が普段の時は、切り替え先へ押し下げる上下移動を止める。
- **決裁箱の秘密入力（t03c、2026-12-16）：** `input_mode: "secret"` の決裁は、答えの段に伏せ字の欄と「答える」「入力を断る」を出す。口は `IApprovalSource.IsSecret` / `AnswerSecretAsync`、部品は Kitepon.ApprovalBox.Client 0.10.0（/v1だけ。ピアは `secret_unsupported`）。値は画面の欄の1つだけが持ち、送信後は結果によらず空にする。Androidは同じ画面を共用する。詳細は[Linuxアーキテクチャ](../../../linux-architecture.md)。
- **更新画面のブラウザ行（n1、2026-12-19）：** サーバーの更新の部品 `browser-runtime`（種別 `companion`）を1行で出し、「再起動」は `status.actionRequired` が真で `action` が `restart` の時だけ。版・スロット・直近の詰まりは閉じた「詳細」の中。Coreの計画と読み取りはアニス所有（a2c）。詳細は[Linuxアーキテクチャ](../../../linux-architecture.md)。
- **最古ゴールの木（n2、2026-12-19）：** Coreの `LatticeSnapshot.Focus`（アニス a3、配線は不変）から `LatticeChart.Oldest` が goal／tree／なしを返し、盤面と木の札に橙の太枠と「最古ゴール／最古ゴールの木」の札、木の内側の線に橙を描く（色だけにしない）。ツリーの札は高さ32pxで中に余地が無いので、札の文字は上の隙間へ持ち上げて置き（`MarkOldest` の `lift`）、札のボタンは切り取らない（`ClipToBounds = false`）。Androidは同じ画面部品を共用する。
- **チームの決まりの表示（2026-12-20）：** 設定の「チームの決まり」は、Coreの `UserRulesDocument`（アニス所有、Windowsと同じ契約）で `SECTION <topic>` の見出し、`RULE <id>` を札の題、全項目をバッジ付きで出し、下に全文の編集欄を置く。`NEVER` は赤、`EXCEPT` は橙、`FACT`/`WHY`/`PURPOSE` は紫、ほかは灰。
- **古いデータ（s6c、2026-12-30）：** 設定の「サーバー管理」の「古いデータ」（`SettingsPage.Retention`、`SettingsRetention.cs`）は、Coreの `Retention`（アニス所有）で[データ保持](../runtime/data-retention.md)の「Settings screen and HTTP」を描く。`GET /api/retention` が404・503なら入口を出さず、Google Driveはサーバーが返す時だけ。確認ダイアログは置かない。期間の行は「Settings contract」の組に分けて出し（移す：「保存先へ移すもの」「コピーせずに消すもの」／消す：「消すもの」「対象外（消しません）」で、作業フォルダの期間は選べないが保存する）、`throughline` の注記は両方の方式で赤。サーバーが返さない種類の行は出さない。サーバーが `days.lattice` を返す時は「完了済みの工程」の行と説明を出し、保存期間で詳細とメモを外した過去ログの工程（カードの `stored`）は、工程表の詳細で行き先を1行で出す（[screen-spec L31](../lattice/screen-spec.md)）。Androidは同じ頁を共用する。
- **MCP設定（t3d、2026-12-20）：** 設定の「接続と外部連携」の「MCP」（`SettingsPage.Mcp`）は、Coreの `McpInventory`（アニス所有、契約 `docs/mcp-inventory-contract.md` Rev 2 §2.1）で `GET/POST /api/mcp-servers`・`DELETE …/:id`・`POST …/sync` を呼ぶ。商用標準（変更不可）と個人用を分けて並べ、個人用は追加フォームと削除（2押し）、`host_file` は「ホスト配置」、`cli_config` は「CLI直接登録」の札で読み取り専用、`sync.state` が `apply_failed` の時だけエラー行と「再同期」を出す。Androidは同じ`SettingsWindow`の頁を共用する。
- **決裁箱のコピーと引用（2026-12-29）：** 契約は[screen-spec「Copy and quote」](../approval-box-extension/screen-spec.md)。文字は `ApprovalsCopyText.cs` の `CopyText` で描く。何も選ばないクリック・タップはカードのボタンへ渡し、タッチで選んだ時は「コピー」を出し、長押しは単語を選ぶ。キーと文字が同じ部品は描き直しでも使い回し、選択を保つ。チャットを開くボタンは、相手の会話が選ばれた時に Core の `Workspace.QuoteDecision` でその相手の下書きへ書き、送らない。Androidは同じ画面部品を使う。
- **工程表の詳細（2026-12-29）：** 契約は[lattice screen-spec「詳細: layout and order」](../lattice/screen-spec.md)。`LatticeDetailPanel.cs` が、固定の見出しと縦にだけ流れる本文を持つ。パネルは開いた工程が変わるまで使い回し、開閉・スクロール位置・選択を保つ。再描画でフォーカスを戻す時は `RequestBringIntoView` を止め、戻した部品へ本文が流れないようにする。工程が消えても最後の表示を残す。長い文は `CopyText` で選んでコピーできる。Androidは同じ部品を使い、戻るキーは先に詳細を閉じる（`LatticeWindow` の `IPageBack`）。置き場所は `LatticeChartPage.PlaceDetail` が決める：盤が424未満ならレールと接続を含む段全体を覆い、段の高さが340未満（横向きの電話）なら上の操作列を含むページ全体を使う。Androidは戻る1回をEscキーと`BackRequested`の両方で届けるので、`LatticeWindow`と`ApprovalsWindow`はAndroidではEscを処理せず、`GoBack`だけが一段戻る。
- **狭い画面の担当：** 工程表の幅（画面ではなくチャート自身）が760未満の時、担当は盤の代わりに縦の一覧（接続、続けて工程を段ごと／担当ごと）を `LatticeTaskList.cs` で描き、メンバーの列と接続のつまみは出さない（Appleのcompactの担当と同じ）。760以上は盤のまま。AndroidとLinuxで同じ部品を使う。ツリーと過去ログは幅で変わらない。
- **分身とのチャット（2026-12-29）：** 契約は[conversation/clone-chat.md「Apps」](../conversation/clone-chat.md)。状態（タブ・送信先・話者名）はCoreの `Workspace` が持ち、`SeatTabs.cs`（会話ログの上のタブと「送信先」の行）と `MessageCard`（1対1でも分身がいる間はルームと同じ話者の見出し）が描くだけ。対象は中央の会話だけで、右の欄は変えない。ルームの宛先一覧は `ReplyTargetButton` がCoreの一覧をそのまま出す。Androidは同じ部品を共用する。
- **相関図の時計（2026-12-31）：** 契約は[相関図の「Clock and frame rate」](../work-graph/behavior-spec.md)。`WorkGraphView` の `DispatcherTimer` は `moving` で1/30秒、`working` で1/15秒で刻み、`still` では止める。1枚描くたびにCoreの `ClockState` で選び直し、変化の適用・接続の変化・大きさ・ポインタ・フォーカス・巻き・アバターの読込・「動きを減らす」設定（Androidは復帰時）で1枚起こす。Androidは同じ部品を使う。
- **分身の数の表示（2026-12-29）：** 契約は[相関図の「Active clones」](../work-graph/behavior-spec.md)。文字 `×<total>` はCoreの `CloneCount` が作り、メンバー一覧は`ConversationRow`が名前の前の札、相関図は`WorkGraphView`が重ねアバターと3人以上の札を描く。Androidは同じ部品を共用する。

[接続情報](module.c4) / [共通の変更手順](../../module-ownership.md)
