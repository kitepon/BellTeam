# Androidアプリとの接点

担当：ネオン（`bot-208dcbab`）。Androidクライアント（task a350）。

製品図の正本は[Androidアーキテクチャ](../../../android-architecture.md)。Avalonia画面（Linux版の画面部品をリンクして共用）/共通部品`windows/BellTeam.Core`（所有はアニス）/端末設定・認証と共通入口へ辿る。内部図は製品担当が維持し、ここへ複製しない。

本体接続はHTTP APIとSSE。連絡はBellTeamの直接会話を使う。画面・文言・操作の流れはMac版に揃える（Owner 2026-11-17、全プラットフォーム同一仕様）。

アプリを閉じている間の通知はFCMで届く。サーバー側の契約（端末登録API・メッセージの形・チャンネル）は[Android通知（FCM）](../usage/fcm-push.md)。クライアントの実装と図はNeon。


## アカウントの関門・子端末の取り消し・鍵穴（2026-12-13 UX修理 u08）

契約の入口と出口（詳細な図は[Androidアーキテクチャ](../../../android-architecture.md)）。
- **起動順とAI利用の門：** [modules/linux](../linux/README.md)の表（LinuxとAndroid共通）。
- **登録の読み取りと取り消し（F9、契約1.76 §11.12）：** 入口は本体の `/api/device-roles`（`keys/accept`・`keys/me`・`keys/start`）。状態の所有者は`AccountStore`（`pending-add.json`、親の開始待ち`start-parent`）。読み取りは`DeviceRoleCard.ReadEntryAsync`の1つで、本体接続の同期・役割カード・Linux版が共有する。読み取りは、本人の親ボタンが待たせた開始のほかには入口を作らない。保留の add が二度と通らない答え（`time_off`・`add_used`・`add_invalid`・`add_not_yours`・`signer_not_parent`）なら add を消し、最初の画面へ戻る時はその理由を一度だけ出す。それ以外の失敗は add を残して次の接続で送る。サインアウトとアカウント削除でも add を消す。

| 状態・出来事 | 次 |
|---|---|
| 親ボタン（`AccountCard.ParentAsync`）でPlayの購入が確かめられた | `start-parent`を置く（サーバー接続前でも残る） |
| 読み取り：保留のaddがある | `keys/accept`で送り、addと`start-parent`を消す |
| 読み取り：`keys/me` 200 | 役割を出し、`start-parent`を消す |
| 401 `not_signed_in`・`start-parent`あり・購入あり | `keys/start`（`already_in_entry`は成功扱い）→`keys/me`、`start-parent`を消す。失敗は残して次の接続で再試行 |
| 401・上以外・読み取りの前から同じ返事を持ち、保留のaddが無い | `SignOutLocal`（1回だけ）。自分の購入が無ければ最初の画面へ。未登録を返す |
| 401・上以外・返事が無い、読み取り中に返事が届いた、または保留のaddがある | 何もしない。未登録を返す（「閲覧・書き出しのみ」のまま使える） |
| 親を表示中の役割カード：5秒ごと（画面を閉じるまで。`FollowRoleAsync`） | 上の読み取りを行い、役割が変わっていれば描き直して承認の欄を閉じ、返信リンクとサインアウト件数の行を消す（親から子へは、何も押さずに切り替わる）。操作中・操作をまたいだ答えは捨てる。読み取りの失敗は今の表示のまま次の回で聞き直す。親でなくなれば聞かない |
| 未登録＋自分の購入（役割カード） | 「この端末から親として始める」（確認→`keys/start`）・「子端末として登録する」・「使える親端末から引き継ぐ」 |
| アカウントを削除 | `start-parent`と保留のaddを消す |
- **承認の欄は親だけ：** 設定の利用と課金の「別の端末を承認する」（`ApprovePanel`）は、役割カード（`DeviceRoleCard`）がサーバーから読んだ役割が親の時だけ出す（購入を持つだけでは出さない。引き継ぎ後の旧い親は購入を持ったまま子になる）。購入を持つ親の貼り付け欄は `ApprovePanel` の1つだけで、購入を持たない親は役割カードの欄を使う。サーバーにつなぐ前の関門は役割が無いので、購入を持つ端末に出す。購入の確認（`AccountStore.OwnsPurchase`）は役割の通知より先に置き、役割カードは読み取り中に届いた通知を読み取り後にもう一度読む。
- **鍵穴の接続先（F8）：** login-billing 0.31.13（契約1.76 §11.8）で、https と、loopback・私設LAN（RFC1918・リンクローカル・`.local`）の http。ほかの http はライブラリが `bad_request` で拒む。
- **Cloudflare Accessのログイン：** 従来どおりシステムのWebViewのCookie（`AccessSession`）。Linux版の転送方式（F11）はAndroidでは使わない。
- **端末ごとの文言：** 引き継ぎ画面は「どちらのアカウントでサインインしますか」（AppleまたはGoogle）、QRの有効期限を出し、待つ間は「確認しています」を出さない（F4）。最初の画面に規約・プライバシー・サポートのリンクを置く（F5）。入力欄はURL用の `TextInputOptions`（F13）。
- **描画だけの見本は置かない：** `#lbj1:render-only-sample` と、描画専用の見本画面・見本コードは製品コードに持たない。起動引数は `--configure <URL>` だけで、`--render-*`・`*Render.cs`・`Launcher.Inspector.cs`・描画専用の入口（`ForRender`）は無い（トロニー裁定 2026-12-13）。試験用の模擬サーバー（`LatticeFixture`・`ApprovalsFixture`）は試験プロジェクトにだけある。画像はgitに置かず、画面の証拠は実機の実バイナリで撮って席の作業場に残す。
- **文言：** 英語・日本語以外の41言語も、関門の「読み取り専用…」・Accessのログインの3文・引き継ぎの問い（F4）を訳してある。
- **起動画面の見た目（2026-12-13、トロニー差し戻し）：** サーバー画面とアカウントの関門は同じブランドのベルの札（88px・角丸22）を中央軸に置く（キャラ画像・左寄せは使わない）。「続ける」は丸いピルだけで、周りの灰色の板は置かない。URL欄のプレースホルダーは`TextBox.bare`の`PART_Placeholder`の半透明を外し、`Muted`（#5A5F73）で出す（白地で約6.6:1、F14）。関門の自前サーバー文は5つのハーネス（Claude Code・Codex・Antigravity・Cursor・Grok）を挙げ、Androidでは左右に余白を足す。画面の証拠は実バイナリで撮り、gitには置かない。
- **Gemini Web席（gw07c、2026-12-13）：** 開発者環境限定のハーネス `gemini-web`（[設計](../gemini-web/README.md) §7）。メンバー編集のCLI選択は、サーバーの `/api/models` が `gemini-web` を返した時だけ「Gemini Web」を出す（既にその席なら常に出す）。バッジは `HarnessBadge` の `gemini-web`。設定のAI一覧はサーバーの一覧どおりで、クライアントは出し分けない。Androidは同じLinux画面部品を共用する。表示名の共通部品 `BotProfileText.HarnessName`（Core、アニス所有）は `gemini-web` を知らないので、プロフィールの一行はIDのまま出る。
- **決裁箱のコピーと引用（2026-12-29）：** [modules/linux](../linux/README.md)と同じ。会話を開くのは`PhoneShell.OpenChatAsync`で、開いている会話にも引用を書く。画面の反映がpostされるので、カーソルを末尾に置くのもpostする。
- **分身とのチャット（2026-12-29）：** [modules/linux](../linux/README.md)と同じ。タブは`PhoneShell`の会話ページの見出しの下に置く。
- **分身の数の表示（2026-12-29）：** [modules/linux](../linux/README.md)と同じ。
- **決裁箱の秘密入力（t03c、2026-12-16）：** Linuxの決裁箱画面と同じ（Kitepon.ApprovalBox.Client 0.10.0。`input_mode: "secret"` の決裁に伏せ字の欄と「答える」「入力を断る」）。詳細は[Linuxアーキテクチャ](../../../linux-architecture.md)。

**Soft keyboard inset.** The page bottom meets the keyboard top once. `MainActivity` uses `AdjustResize`: up to Android 14 the OS shrinks the window by the keyboard, so `PhoneShell` adds nothing. On Android 15+ (targetSdk 36, edge-to-edge) the window keeps its full height, so `PhoneShell` sets the bottom margin of its root to the input pane height. On every version the focused field is then scrolled into view.

## Android tablet two-pane layout

A presentation rule inside `PhoneShell`. It adds no screen, port, stored value or model state: the same controls are placed in one or two columns. The iPad reference is `ios/BellBot/BellBot/Views/DesktopWorkspaceView.swift` (`NavigationSplitView`: list sidebar 320–420, ideal 340; conversation, settings, schedules, goals, chart, graph and approvals in the detail column).

**Width class.** `wide := Configuration.SmallestScreenWidthDp >= 600`, read on every size change of the shell. The smallest width (not the current width) keeps a phone in landscape one-column, and the soft keyboard does not change it. A split-screen or folded window narrower than 600 dp is one-column.

**State.** Both widths share the shell's existing state: `detail` (`none` / `conversation` / `settings`, held by the visibility of the conversation and settings pages), the page stack, the sheet and gallery layers, and the startup phase. The width class only decides placement.

```mermaid
flowchart LR
  size[Shell size change] --> rule{SmallestScreenWidthDp >= 600}
  rule -->|no| one[One column: the list, or the detail over it]
  rule -->|yes| two[Two columns]
  two --> side[Left: conversation list<br/>width = 40% clamped to 280–340 dp<br/>search, settings gear, entry chips, rows]
  two --> pane[Right: welcome, conversation, settings,<br/>or a page of the stack]
  one --> ws[Workspace: unchanged]
  side --> ws
  pane --> ws
  over[Startup gate, sheets, gallery, deletion result, member editor page] -->|cover both columns| two
```

| Surface | One column (phone, as today) | Two columns |
|---|---|---|
| Conversation list | Shown when `detail = none` | Always shown on the left |
| Welcome (Linux `MainWindow_BuildConversation_6` and `_7` only; `_8` and `_9` name Ctrl+K and Enter-to-send, which this shell does not have) | Not used | Right, when `detail = none` or no conversation is selected |
| Conversation, settings | Replace the list | Right. Back arrows hidden. Settings column centred, max 720 dp |
| Pages: approvals, chart, graph, schedules, goals, detailed settings, profile, screen, workspace panel | Full window | Right column only; the list stays usable. While a member editor is anywhere in the page stack (its chart buttons push the chart above it), the page layer stays full window |
| Member editor page | Full window | Full window (an unsaved draft must not be discarded by a tap in the list; the iPad editor is modal) |
| Sheets, gallery, startup views, account gate | Full window | Full window |
| Selected row | No highlight | White row for the open conversation; none while settings or welcome shows |

| State | Event | Next |
|---|---|---|
| any | Rotation, resize, fold, split-screen, keyboard attach | Recompute the width class and change only placement (margin and width); no control moves to another parent (re-parenting would destroy the workspace WebView and reload its one-time ticket address). `detail`, selection, draft, attachments, scroll position, page stack, sheet and running requests are kept |
| any detail | Row tap or notification tap on **another** conversation | Close the pages (workspace-panel open state kept, as today), `detail = conversation`, `SelectAsync`, restore the panel |
| any detail | Row tap or notification tap on the **open** conversation | Close the pages as a user close (the panel does not reopen), `detail = conversation`; messages and scroll position stay, no `SelectAsync`, no restore |
| two columns, `detail` not `settings` | Settings gear | Close the pages, `detail = settings` |
| two columns, `settings` | Settings gear | Close the pages above it; the settings page is not rebuilt (typed text and scroll stay) |
| two columns, any detail | Entry chip (approvals, schedules, goals, chart, graph) | Close the pages, push the chosen page into the right column |
| two columns, any detail | New member, New room | Sheet over both columns (the pages stay) |
| any | A page refuses to close (`SettingsWindow` while busy) | Keep `detail` and selection, show `LinuxStrings.MainWindow_Select_1`, as the Linux window does |
| any | Share intake, join link, update notification | Same result as today; in two columns the settings page or the update page appears on the right |
| any, a selector's list open | Back | Close the list; the page, sheet and unsaved draft stay |
| any, overlay open | Back | Gallery, sheet, page, gate step, in that order (unchanged) |
| one column, `conversation` / `settings` | Back | `detail = none` (the list) |
| two columns, `settings` | Back | `detail = none` (welcome) |
| two columns, `conversation` or `none` | Back | Not handled: the system leaves the app |
| any | Sign-out, account deletion, server change | Close the pages, `detail = none`, startup view (unchanged) |
| any | Language change | New shell with `reopenSettings` (unchanged); the width class is computed again |
| process restart | Launch | `detail = none`; the width class comes from the configuration. Nothing about the layout is persisted |
| any | A connection or read fails | Unchanged: the error strip spans the window under both columns |

**Rules for every change of `detail`.** Leaving `settings` always ends it (`EndSettings`), so a hidden approve panel cannot take a join link. Every change updates `PushRouter.Viewing`, so notifications are suppressed only for the conversation on screen.

**Native WebView.** The workspace panel draws above Avalonia content. While a sheet, gallery, startup view, alert or menu overlaps it, the native view is hidden and not destroyed. The page header above the panel is dropped while the finished main frame is the panel with its own × (workspace README "App frames"; `WorkspacePanelPage.HeaderHidden`); the × closes the page, and Back walks the panel's page history before closing it.

**Compact.** Approvals, chart and detailed settings keep `Compact = true` at both widths, so a resize never needs a rebuild.

`MainActivity` adds `ScreenLayout`, `SmallestScreenSize`, `Keyboard`, `KeyboardHidden`, `Navigation` and `Density` to `ConfigurationChanges`, so a fold, split-screen resize, keyboard attach or display move does not recreate the Activity (a recreation would run `BeginAfterAccountAsync` again and end on the list). The Linux and Windows layouts are unchanged.

**Device checks (tablet emulator).** Rotate and split across 600 dp with a draft, a sheet and the workspace panel open, and confirm how `SmallestScreenWidthDp` behaves in split screen; attach and detach a hardware keyboard with a draft; New member with the panel open; editor, chart, then the list; conversation to settings, then a message for that conversation must notify. Captures include exactly 600 dp (detail 320 dp).

Not included: the iPad third column (profile inspector beside the conversation). The profile stays a page.

[接続情報](module.c4) / [共通の変更手順](../../module-ownership.md)

## Platform workarounds

- `AndroidCjkFonts`: Android lists Noto Sans CJK under languages only, so the platform's CJK face is registered as the app's first font fallback. One regular face: CJK bold shows at regular weight (Avalonia 12.1.6).
- `WebViewHost`: Avalonia disposes the view it was handed before `DestroyNativeControlCore`, so it is handed a `FrameLayout` around the WebView.
