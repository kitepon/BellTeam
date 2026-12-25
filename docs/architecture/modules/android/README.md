# Androidアプリとの接点

担当：ネオン（`bot-208dcbab`）。Androidクライアント（task a350）。

製品図の正本は[Androidアーキテクチャ](../../../android-architecture.md)。Avalonia画面（Linux版の画面部品をリンクして共用）/共通部品`windows/BellTeam.Core`（所有はアニス）/端末設定・認証と共通入口へ辿る。内部図は製品担当が維持し、ここへ複製しない。

本体接続はHTTP APIとSSE。連絡はBellTeamの直接会話を使う。画面・文言・操作の流れはMac版に揃える（Owner 2026-11-17、全プラットフォーム同一仕様）。

アプリを閉じている間の通知はFCMで届く。サーバー側の契約（端末登録API・メッセージの形・チャンネル）は[Android通知（FCM）](../usage/fcm-push.md)。クライアントの実装と図はNeon。


## アカウントの関門・子端末の取り消し・鍵穴（2026-12-13 UX修理 u08）

契約の入口と出口（詳細な図は[Androidアーキテクチャ](../../../android-architecture.md)）。
- **起動順とAI利用の門：** [modules/linux](../linux/README.md)の表（LinuxとAndroid共通）。
- **登録の読み取りと取り消し（F9、契約1.76 §11.12）：** 入口は本体の `/api/device-roles`（`keys/accept`・`keys/me`・`keys/start`）。状態の所有者は`AccountStore`（`pending-add.json`、親の開始待ち`start-parent`）。読み取りは`DeviceRoleCard.ReadEntryAsync`の1つで、本体接続の同期・役割カード・Linux版が共有する。読み取りは、本人の親ボタンが待たせた開始のほかには入口を作らない。

| 状態・出来事 | 次 |
|---|---|
| 親ボタン（`AccountCard.ParentAsync`）でPlayの購入が確かめられた | `start-parent`を置く（サーバー接続前でも残る） |
| 読み取り：保留のaddがある | `keys/accept`で送り、addと`start-parent`を消す |
| 読み取り：`keys/me` 200 | 役割を出し、`start-parent`を消す |
| 401 `not_signed_in`・`start-parent`あり・購入あり | `keys/start`（`already_in_entry`は成功扱い）→`keys/me`、`start-parent`を消す。失敗は残して次の接続で再試行 |
| 401・上以外・読み取りの前から同じ返事を持ち、保留のaddが無い | `SignOutLocal`（1回だけ）。自分の購入が無ければ最初の画面へ。未登録を返す |
| 401・上以外・返事が無い、読み取り中に返事が届いた、または保留のaddがある | 何もしない。未登録を返す（「閲覧・書き出しのみ」のまま使える） |
| 未登録＋自分の購入（役割カード） | 「この端末から親として始める」（確認→`keys/start`）・「子端末として登録する」・「使える親端末から引き継ぐ」 |
| アカウントを削除 | `start-parent`と保留のaddを消す |
- **承認の欄は親だけ：** 設定の利用と課金の「別の端末を承認する」（`ApprovePanel`）は、役割カード（`DeviceRoleCard`）がサーバーから読んだ役割が親の時だけ出す（購入を持つだけでは出さない。引き継ぎ後の旧い親は購入を持ったまま子になる）。購入を持つ親の貼り付け欄は `ApprovePanel` の1つだけで、購入を持たない親は役割カードの欄を使う。サーバーにつなぐ前の関門は役割が無いので、購入を持つ端末に出す。購入の確認（`AccountStore.OwnsPurchase`）は役割の通知より先に置き、役割カードは読み取り中に届いた通知を読み取り後にもう一度読む。
- **鍵穴の接続先（F8）：** login-billing 0.31.11（契約1.76 §11.8）で、https と、loopback・私設LAN（RFC1918・リンクローカル・`.local`）の http。ほかの http はライブラリが `bad_request` で拒む。
- **Cloudflare Accessのログイン：** 従来どおりシステムのWebViewのCookie（`AccessSession`）。Linux版の転送方式（F11）はAndroidでは使わない。
- **端末ごとの文言：** 引き継ぎ画面は「どちらのアカウントでサインインしますか」（AppleまたはGoogle）、QRの有効期限を出し、待つ間は「確認しています」を出さない（F4）。最初の画面に規約・プライバシー・サポートのリンクを置く（F5）。入力欄はURL用の `TextInputOptions`（F13）。
- **描画だけの見本は置かない：** `#lbj1:render-only-sample` と、描画専用の見本画面・見本コードは製品コードに持たない。起動引数は `--configure <URL>` だけで、`--render-*`・`*Render.cs`・`Launcher.Inspector.cs`・描画専用の入口（`ForRender`）は無い（トロニー裁定 2026-12-13）。試験用の模擬サーバー（`LatticeFixture`・`ApprovalsFixture`）は試験プロジェクトにだけある。画像はgitに置かず、画面の証拠は実機の実バイナリで撮って席の作業場に残す。
- **文言：** 英語・日本語以外の41言語も、関門の「読み取り専用…」・Accessのログインの3文・引き継ぎの問い（F4）を訳してある。
- **起動画面の見た目（2026-12-13、トロニー差し戻し）：** サーバー画面とアカウントの関門は同じブランドのベルの札（88px・角丸22）を中央軸に置く（キャラ画像・左寄せは使わない）。「続ける」は丸いピルだけで、周りの灰色の板は置かない。URL欄のプレースホルダーは`TextBox.bare`の`PART_Placeholder`の半透明を外し、`Muted`（#5A5F73）で出す（白地で約6.6:1、F14）。関門の自前サーバー文は5つのハーネス（Claude Code・Codex・Antigravity・Cursor・Grok）を挙げ、Androidでは左右に余白を足す。画面の証拠は実バイナリで撮り、gitには置かない。
- **Gemini Web席（gw07c、2026-12-13）：** 開発者環境限定のハーネス `gemini-web`（[設計](../gemini-web/README.md) §7）。メンバー編集のCLI選択は、サーバーの `/api/models` が `gemini-web` を返した時だけ「Gemini Web」を出す（既にその席なら常に出す）。バッジは `HarnessBadge` の `gemini-web`。設定のAI一覧はサーバーの一覧どおりで、クライアントは出し分けない。Androidは同じLinux画面部品を共用する。表示名の共通部品 `BotProfileText.HarnessName`（Core、アニス所有）は `gemini-web` を知らないので、プロフィールの一行はIDのまま出る。
- **決裁箱の秘密入力（t03c、2026-12-16）：** Linuxの決裁箱画面と同じ（Kitepon.ApprovalBox.Client 0.10.0。`input_mode: "secret"` の決裁に伏せ字の欄と「答える」「入力を断る」）。詳細は[Linuxアーキテクチャ](../../../linux-architecture.md)。

[接続情報](module.json) / [共通の変更手順](../../module-ownership.md)
