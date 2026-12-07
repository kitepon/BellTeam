# BellTeam

<img src="docs/assets/brand/bellteam-icon-dark.svg" width="76" alt="BellTeam" align="right" />

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Container: GHCR](https://img.shields.io/badge/GHCR-bellteam--server-2563eb)](https://github.com/kitepon/BellTeam/pkgs/container/bellteam-server)
[![Platforms](https://img.shields.io/badge/Apps-iOS%20%7C%20iPadOS%20%7C%20macOS%20%7C%20Android%20%7C%20Windows%20%7C%20Linux-6147d4)](#対応ネイティブクライアント6-os)

[English](README.md) · **日本語**

[製品紹介](https://kitepon.dev/products/bellteam/) · [最短3ステップ導入](#最短3ステップで始める) · [サーバー導入ガイド](docs/server-installation.md) · [初回設定と追加機能](docs/onboarding.md) · [現行設計](docs/current-design.md) · [ドキュメント索引](docs/README.md) · [MIT License](LICENSE)

**自分のマシンと自分のAI契約で「自律連携するAIのチーム」を持ち、スマホ・タブレット・PCから会話・コード編集・ブラウザ操作・決裁まで監督できる自己ホスト型のAIチーム運用基盤。**

開発・運営：[Quo](https://x.com/QLyun35332)（[kitepon.dev](https://kitepon.dev)）

## 主な強み

### 1. 5種のAIハーネス混成と自律チーム連携
- **メンバーごとに最適なAIを選択**：**Claude Code・Codex・Grok・Cursor・Antigravity**（公式 `agy acp` 接続）を役割ごとに混成して常駐・リモート端末上で稼働できます（初回オンボーディングではコンテナ内へ自動導入できる Claude・Codex・Grok・Cursor から開始し、設定の「AI の認証」やメンバー編集から Antigravity を含む 5 種を管理・利用上限時のフォールバック切替まで行えます）。
- **AI同士が自律的に相談・分担**：1対1チャットに加え、複数メンバーのルーム会話、Bot 間ダイレクトメッセージ、定期・単発の自動実行予定に対応。Aiterm（永続端末・実行中ターンへの Steer 差し込み）、Throughline（セッション間の文脈引き継ぎ）、[Lattice](docs/architecture/modules/lattice/README.md)（競合境界の工程表と依存管理）、リアルタイム[相関図](docs/architecture/modules/work-graph/README.md)、人間判断を工程へつなぐ[決裁箱（Approval Box）拡張](docs/architecture/modules/approval-box-extension/README.md)が一体で動きます。
- **ルームの返信者制御**：発言は全メンバーへ共有しつつ、TypeSafe（Jev）による返信者自動判定または送信時の手動指定で、必要な担当者だけが発言し他のメンバーは文脈を静かに把握します（発言履歴は Throughline の公開 `room-context --json` で直近 3 ターンを取得し、API キーはリポジトリや Bot へ渡しません）。

### 2. 全クライアント共通の統合ワークスペース（`workspace`）
- 会話画面のすぐ隣で、各メンバーやルーム参加メンバーのワークスペースを直接開けます（[設計正本](docs/architecture/modules/workspace/README.md)）。
- **ファイル閲覧・編集・検索**：Bot ごとのファイルツリー閲覧、ETag 楽観ロック付きの直接編集、`ripgrep` 全文検索・ファジー検索に対応（ローカル席・リモート端末席を透過中継）。
- **Git Diff と行指定の直接指示**：変更ファイル一覧（`+N/-M`）・Git Diff / Discard に加え、エディタ上の選択行や Diff ハンクから抜粋付きで Bot へ直接修正指示を送れます。会話内のファイルパスや `file:///...#L10` リンクからも該当行へ即ジャンプします。
- **安全な隔離プレビュー**：不透明オリジン（`sandbox`）で隔離された HTML / Mermaid / Markdown / PDF / SVG / CSV プレビューを標準搭載しています。

### 3. オンデマンド隔離ライブブラウザ（`browser`）
- 隔離された専用 Chromium サイドカー（`ghcr.io/kitepon/bellteam-browser`、`CapEff=0`・プライベート網への SSRF 送出遮断）を必要なときだけ起動し、Bot の Web 調査・動作確認とオーナーの画面確認・操作引き継ぎを両立します（[設計正本](docs/architecture/modules/browser/README.md)）。
- **DOM ミラーリング＋ライブ映像のハイブリッド配信**：既定ではキャプチャ負荷がなく Retina でも文字が鮮明な洗浄済み **DOM ミラーリング**で配信し、Canvas / 動画 / パスワード入力・認証画面では **ライブ映像（CDP Screencast）** へ自動切替します。
- **ログイン停止回避とプロファイル分離**：認証器のないコンテナ内でパスキー画面が固まる問題を自動回避して通常のログイン画面へ進められるほか、`owner`（オーナー直接ログイン）・`shared`（共有）・`per_bot`（Bot 別隔離）の 3 種プロファイル分離と `browser_handoff_to_owner` による操作引き継ぎに対応します。

### 4. 「持っていないものは漏れない」ゼロPII課金・秘密保護・無停止更新
- **ゼロPIIのログイン・課金（`login-billing` ローカル形式）**：顧客の個人情報や決済情報を自前サーバーや運営サーバーに一切置かない方針を採用しています。サーバー本体・初期設定・会話閲覧・JSON 書き出し・管理操作は無料で、各ネイティブアプリからの通常会話・予定操作は **App Store または Google Play の共通月額購読（月 980 円・税込、初回 1 か月無料、Stripe 不使用）** 1 つで全 6 OS を台数無制限に利用できます。PC や別端末は購読済みの親スマホ等と同一 LAN 内で QR コード（または参加コード）による直接暗号化通信を行って利用権を確認します（詳細：[購読仕様](docs/subscription.md)・[クライアント契約](docs/billing-client-contract.md)）。
- **秘密値をチャットに出さない認証仲介**：独立モジュール[認証仲介（`auth-mediation`）](docs/architecture/modules/auth-mediation/README.md)の呼び出し元別ソケットと、会話上の専用マスク入力カード（`request_secret`）により、API キーやパスワードを会話本文・ログ・プロンプトへ一切露出させずに扱います。
- **無停止モジュール単独更新とメモリ予算制御**：業務モジュールを本体プロセス無停止で単独更新でき、ライブ席のメモリ上限やアイドル休止しきい値もアプリの設定画面から動的に管理できます。

## 最短3ステップで始める

ビルド済みコンテナ（`amd64` / `arm64`）は **GitHub Container Registry（`ghcr.io/kitepon/bellteam-server:latest`）** から認証不要でそのまま取得されます（手元でのビルドは不要です）。

1. **サーバーを起動する**（Docker Engine 26 以降＋Docker Compose が使える Mac / Windows WSL2 / Linux）：
   ```sh
   mkdir -p ~/bellteam-server && cd ~/bellteam-server
   curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/compose.yaml -o compose.yaml &&
   curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/install.sh -o install.sh &&
   sh install.sh
   ```
   ソースから一般利用者向けの public 構成を作る場合も、[設置案内の手順](distribution/server/README.md#ソースから構築する)に従ってローカルイメージを installer へ渡します（リポジトリ直下の Compose は開発者運用向けです）。
2. **ネイティブアプリから接続する**：同じ PC なら `http://localhost:18891`、同一 LAN のスマホ・別 PC なら installer 完了時に表示される `http://<LANアドレス>:18891`（または QR コード）で接続します。
3. **最初の AI を認証してチームを作る**：最初に使う AI を選んで公式認証を完了すると、案内役が定番テンプレート（開発／リサーチ・企画／秘書／カスタム）から最初のチームとルームの作成まで案内します。

## 対応ネイティブクライアント（6 OS）

> **ブラウザ版について**：ブラウザ版 Web UI は 2026-11-22 に終了しました（[web-gateway 正本](docs/architecture/modules/web/README.md)）。サーバーの HTTP 入口はネイティブアプリ向け API/SSE ゲートウェイおよびワークスペースパネル配信口として稼働し、ルートをブラウザで直接開くと終了案内（410）を返します。

LAN 直接接続または Cloudflare Access 経由で全クライアントが同一 API 契約に接続します：
- **iPhone・iPad**：[BellBot](ios/BellBot/README.md)（SwiftUI）。iPad 版は [BellTeam for iPad](docs/ipad-app.md)（Mac 版と同じ画面構成で広さに応じて 3 ペイン配置＋ワークスペース／内蔵ブラウザ分割表示）。
- **Mac**：[BellTeam for Mac](docs/mac-app.md)（Mac Catalyst）。一覧・会話・詳細／ワークスペースのマルチペイン、キーボード操作・画像ドロップ対応。
- **Android**：[Android アーキテクチャ](docs/android-architecture.md)（Avalonia / `BellTeam.Core`・Linux UI 共有、Google Play 配信）。
- **Windows**：[BellTeam for Windows](docs/windows-app.md)（WPF / .NET 10 `BellTeam.Core`、WebView2 ワークスペース枠対応）。
- **Linux**：[Linux アーキテクチャ](docs/linux-architecture.md)（Avalonia / `BellTeam.Core` 共有）。

最後に実測した設置先ごとの運用状況の案内は [docs/current-status.md](docs/current-status.md) に置きます。

## 通話ブリッジの接続

通話を設定すると、BellTeam は対応ハーネス（Claude・Codex・Grok・Cursor・Antigravity）の全 Bot へ `call-bridge` MCP を登録します。各 CLI は BellTeam 本体の内部入口（コンテナ内の loopback）へ HTTP で接続し、本体がメインサーバーの HTTP MCP へ中継します。Bearer 認証値は CLI 設定にも BellTeam の設定にも置かず、本体が認証仲介の呼び出し元ソケット（項目 `http call-bridge-mcp-bellteam`）へ要求を渡し、認証仲介が付けます。接続先 URL は設定画面または案内役との会話で登録し、未設定時は無効になります。

着信口は `BELLTEAM_CALL_BRIDGE_SOCKET` の UNIX ソケット（既定 `/srv/bellteam/shared/tools/call-bridge/bellteam.sock`）で、BellTeam が作成し、ブリッジ側は親ディレクトリを `/run/bellteam` へマウントして `CALL_BRIDGE_BELLTEAM_UNIX=/run/bellteam/bellteam.sock` で接続します。通話の公開操作は `grokbot-bridge` MCP に置き、BellTeam MCP へ通話ツールを追加しません。外部の通話相手は通話ブリッジ経由の送信者として表示し、ユーザーや BellTeam Bot の ID に置き換えません。

## 自動実行予定と Bot 環境

- **自動実行**：一回・毎時・毎日・曜日指定・○日おき・○時間おき・cron 式に対応。実行済みで次回のない単発予定は一覧に表示せず、実行記録のみ保持します。予定の内容は `prompt`（AI への指示）または `command`（AI を起こさず Bot フォルダで `sh -c` 実行）のどちらか一方とし、AI を起こす必要のない機械作業は `command` にします（`command` は失敗時のみユーザー会話へ 1 件残し、成功時は何も出しません）。予定は Bot・ルームごとに 1 ファイル（`schedule.json`）で、BellTeam 内の scheduler が解釈します（ホストの crontab は使いません）。
- **Bot 開発環境**：各 Bot はコンテナ内のパスワード不要 sudo と標準の Python・Node・Corepack・ビルド道具を使って独自環境を構築できます。`environment/setup.sh` はコンテナ起動時に AI を起こさず再実行し、`environment/env.sh` は会話用 CLI とコマンド予定へ適用します。詳細は [docs/bot-environment.md](docs/bot-environment.md) を参照。

## BellTeam MCP

BellTeam MCP はコンテナ内の対応ハーネス（Claude・Codex・Grok・Cursor・Antigravity）へ登録されます（通話 MCP は通話設定時に登録）。

```text
sendmessage(target, message, image?)
list_bots()
get_bot(botId)
get_self()
get_owner_profile()
get_user_rules()
restart_session(botId?)
set_fast_mode(enabled, botId?)
delete_bot(botId?)
update_self(name?, profileText?, personality?, speechStyle?, position?, role?, avatar?, color?)
update_bot(botId, name?, profileText?, personality?, speechStyle?, position?, role?, avatar?, color?, harness?, model?, reasoningEffort?)
set_avatar(path, botId?)
create_bot(name, harness, profileText?, personality?, speechStyle?, position?, role?, avatar?, color?)
set_schedule(kind, prompt | command, at? / expression?, timezone?, botId?)
list_schedules(botId?)
remove_schedule(id, botId?)
list_messages(botId)
list_rooms()
get_room(roomId)
create_room(name, memberIds, purpose?)
update_room(roomId, name?, purpose?, representativeId?, memberIds?)
delete_room(roomId)
invite_to_room(roomId, botId?)
leave_room(roomId, botId?)
sendroommessage(room, message, image?, targets?)
list_queued_messages(botId?)
list_room_messages(roomId)
set_room_schedule(roomId, kind, prompt, at? / expression?, timezone?, targets?)
list_room_schedules(roomId)
remove_room_schedule(roomId, id)
```

- メッセージ配送は宛先 Bot を定義から探し、Aiterm の `pty_send` へ直ちに渡します（セッションが無ければ起動）。実行中ターンへの差し込みと新ターン開始は Aiterm が判断し、確定回答はターン完了後に会話へ追加します。
- オーナープロフィールは `/srv/bellteam/owner/profile.json` を唯一の正本とし、アバター本体を除く最新値をセッション起動と全メッセージ配送へ自動添付します（再起動不要）。
- Bot プロフィールは `/srv/bellteam/bots/<bot-id>/bot.json`、予定は同フォルダの `schedule.json`、ルームは `/srv/bellteam/rooms/<room-id>/` に保存します。
- 永続保存の正本は Bot 固有資産 `/srv/bellteam/bots/<bot-id>/` と共有ツール `/srv/bellteam/shared/tools/<tool-id>/` の二系統のみとし、それ以外のコンテナ内パスは基盤更新で消失・上書きされる前提とします。
- チャット画像は Aiterm の `image` 引数で全ハーネスへ渡し、会話表示用の画像資産として保存します。画面上の Bot 名は `名前 役職`（役職未設定時は名前のみ）で表示します。
- 開発機で実行する場合も CLI 設定はリポジトリ内の `runtime/home`（または `BELLTEAM_HOME` の絶対パス）へ生成し、開発者のホームへ書き込みません。

## トークン・パスワードの受取

Bot は共通 MCP の `request_secret` でアプリの会話へ専用の入力カードを出せます。不要になった依頼は `cancel_secret_request` で取り下げます（入力済みなら保存値も削除）。値はチャット本文へ送らず永続領域へ保存します。詳細は [秘密情報の入力](docs/secret-input.md) を参照。

## 起動・AI CLI 導入・本番反映

- **新規設置**：[一般配布サーバーの installer](distribution/server/README.md) を使います。追加機能の設定は不要で、起動後にアプリから接続し、ハーネス選択・CLI 導入・公式認証・案内役との会話を行います。接続先は同一マシンなら `http://localhost:18891`、LAN 上なら `http://<LANアドレス>:18891` です。Cloudflare Access を有効にした公開ドメインでは Access JWT の署名・発行元・audience・期限を検証し、LAN 直接接続も維持します。
- **AI CLI と認証**：サーバー image には AI CLI 本体を同梱しません（a451）。初回セットアップではコンテナ内へ自動導入できる Claude Code・Codex・Grok・Cursor から最初の AI を選んで `/home/bell/.local` へ最新版を導入し、Aiterm の公開認証入口経由で公式サイトにて認証します（初期設定後は設定の「AI の認証」およびメンバー編集から Antigravity［公式 `agy acp`］を含む 5 ハーネスを管理できます）。BellTeam はハーネスごとの認証コマンドや資格情報を所有しません。Node.js・Corepack・Aiterm・Throughline・GitHub CLI・1Password CLI・mcp-lazy 等の基盤はコンテナ image 構築時に公式現行版を導入します（`Dockerfile` 参照）。
- **本番反映**：commit してから `scripts/deploy.sh` 一回で行います。コンテナ再起動で Bot 全員が停止するため、**実行前に必ずオーナーの許可を取ります**。GitHub `main` への push、本番での `git merge --ff-only`、ビルドまたは受入済み digest の反映、`healthz`・CLI 版・Bot 稼働数の確認までを行い、失敗時はコンテナを入れ替えません。
