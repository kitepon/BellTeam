# Windowsアプリとの接点

担当：アニス（`bot-0d7da1c1`）。Windowsクライアント。

図の正本は[module.c4](module.c4)と`windows/`の`*.machine.json`、契約と説明は[Windowsアーキテクチャ](../../../windows-architecture.md)。WPF画面/Core/端末設定・認証/Windows通知と共通入口へ辿る。内部図は製品担当が維持し、ここへ複製しない。

本体接続はHTTP APIとSSE。連絡はBellTeamの直接会話を使う。更新センターの表示と操作は共通Update APIを使用し、端末は要求IDと結果を保持する。起動中の通知と終了中の受信は製品図に記載する。

アカウント画面と端末登録：アカウント画面は購読前でも無料の入口（購読なしで続ける）・サインアウト・アカウント削除・規約リンクを持ち、親のサインアウト失効は`DeviceRegistration`がサーバーの`api/device-roles`鍵穴で受けて最初の画面へ戻す。AIを使う操作は購読の期間内か初回設定中の案内役だけで、判定は操作のたびに行う（状態遷移と範囲は[製品図](../../../windows-architecture.md)の「起動経路と端末登録」）。Windowsは親になれない子の端末で、`login-billing`の公開API（`DesktopLocal.KeyholeSetup`・`KeyholeClient`）だけを使う。

起動の画面（最初の画面・接続先・コード入力・ログイン）は、BellTeamのアイコン1つを中央に置き、ボタンの外側に灰色の板を敷かず、入力欄の見本文字も含めて文字は白地で4.5:1以上、案内文はOS名を決め打ちしない（`ServerSetupView`）。画面の証拠は実機の実バイナリで撮り、画像はrepoに置かない（`docs/assets/windows-*`は廃止。`--render-*`の模擬描画も無い）。引数は`--install-shortcut`・`--smoke-test`・`--configure`だけ。

会話の書き出し（Windows・Linux・Android共通の`BellApi.ExportAsync`）：全体の締切は置かず、60秒の無音で失敗とする（サーバーの約束は30秒以内）。応答は保存先の隣の一時ファイルへ流し込み、全体が届き形式が`bellteam.conversation.v1`の時だけ保存先へ置き換える。失敗・中断では一時ファイルを消し、既存の保存先は変えない。

[接続情報](module.c4) / [共通の変更手順](../../module-ownership.md)
