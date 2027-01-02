<p align="center">
  <img src="https://raw.githubusercontent.com/kitepon/BellTeam/main/.github/og.png" width="1280" alt="kitepon.dev による BellTeam の Observed Worlds バナー画像（6OSネイティブアプリとLattice並列工程表）" />
</p>
<p align="center"><em>6つのOS向けネイティブアプリとゼロPII課金を備えた、セルフホスト型マルチAI開発組織ランタイムです。</em></p>

# BellTeam

[![Source: MIT](https://img.shields.io/badge/Source-MIT-blue.svg)](LICENSE)
[![Container: GHCR](https://img.shields.io/badge/GHCR-bellteam--server-2563eb)](https://github.com/kitepon/BellTeam/pkgs/container/bellteam-server)
[![Platforms](https://img.shields.io/badge/Apps-iOS%20%7C%20iPadOS%20%7C%20macOS%20%7C%20Android%20%7C%20Windows%20%7C%20Linux-6147d4)](#対応ネイティブクライアント6-os)

[English](README.md) · **日本語**

[製品紹介](https://bellteam.kitepon.dev/) · [最短3ステップ導入](#最短3ステップで始める) · [サーバー導入ガイド](docs/server-installation.md) · [初回設定と追加機能](docs/onboarding.md) · [現行設計](docs/current-design.md) · [ドキュメント索引](docs/README.md) · [MIT License（ソースコード）](LICENSE) · [第三者ライセンス表示](THIRD_PARTY_NOTICES.md)

BellTeam本体のソースコードはMITライセンスです。サーバーに同梱するLatticeはPolyForm Noncommercial 1.0.0で、非商用の利用は無料です。BellTeamの購読中は、BellTeamの一部として業務にも使えます（`diagrams/action.yml` による CI 上の `diagrams` PR チェック実行を含みます）。それ以外の商用利用には、別途ライセンスが必要です。

**自分のマシンと自分のAI契約で自律連携するAIチームを動かし、スマホ・タブレット・PCのネイティブアプリから会話・コード編集・ライブブラウザ引き継ぎ・決裁までまとめて監督できます。**

開発・運営：[Quo](https://x.com/QLyun35332)（[kitepon.dev](https://kitepon.dev)）

> - **自分のマシンと自分のAI契約で動かせます。** ビルド済みマルチアーキテクチャのDockerサーバー（`ghcr.io/kitepon/bellteam-server`）は、非商用なら無料で使えます。
> - **6種のAIハーネスを1つのチームに混成できます。** **Claude Code・Codex・Grok・Cursor・Antigravity・OpenCode** を役割ごとに割り当て、DM・グループルーム・自動実行予定・依存グラフ（Lattice）で連携させられます。
> - **会話の隣でワークスペースと隔離ライブブラウザを開けます。** ファイル閲覧・ETagロック付き編集・Git Diff確認・行指定の修正指示・隔離Chromiumブラウザのライブ確認と操作引き継ぎまで1画面で完結します。
> - **どのサーバーにも顧客PIIを置きません（`login-billing`）。** 持っていない個人情報は漏れません。Stripeも顧客DBも使わず、App StoreまたはGoogle Playの共通月額購読1つで全6OSのネイティブアプリを同一LANのQR確認から利用できます。

## 全体構成

```mermaid
flowchart LR
  subgraph Apps["ネイティブクライアント（6 OS）"]
    A1["iPhone / iPad / Mac"]
    A2["Android / Windows / Linux"]
  end
  subgraph Server["セルフホスト BellTeam サーバー（Docker / GHCR）"]
    GW["API & SSE ゲートウェイ<br/>13 無停止交換モジュール"]
    WS["統合ワークスペース<br/>ツリー · 編集 · Git Diff · プレビュー"]
    BR["隔離 Chromium サイドカー<br/>DOM ミラー + ライブ映像"]
    AM["認証仲介（Auth Mediation）<br/>チャットへ秘密値を出さない"]
  end
  subgraph Harnesses["常駐AI席（Aiterm経由）"]
    H1["Claude Code · Codex · Grok"]
    H2["Cursor · Antigravity · OpenCode (ACP)"]
  end
  Apps -- "LAN 直接接続または Cloudflare Access" --> GW
  GW --> WS
  GW --> BR
  GW --> AM
  GW -- "Steer・ディスパッチ" --> Harnesses
```

## 主な機能

### 1. 6種のAIハーネス混成と自律チーム連携
- **メンバーごとに最適なAIを選べます**：**Claude Code・Codex・Grok・Cursor・Antigravity**（公式 `agy acp` 接続）・**OpenCode**（Gemini のモデル）を役割ごとに混成し、ローカル席と登録済みリモート端末上で稼働させられます。初回オンボーディングではコンテナ内へ自動導入できる Claude・Codex・Grok・Cursor から開始でき、設定の「AI の認証」やメンバー編集から Antigravity を含む 5 種を管理し、利用上限時のフォールバック切替まで行えます。OpenCode は初期設定の後に、設定から追加します（[OpenCodeを使う](docs/onboarding.md#opencodeを使う)）。
- **AI同士が自律的に相談・分担します**：1対1チャットに加え、複数メンバーのルーム会話、Bot間ダイレクトメッセージ、定期・単発の自動実行予定に対応しています。Aiterm（永続端末・実行中ターンへの `Steer` 差し込み）、Throughline（セッション間の文脈引き継ぎ）、[Lattice](docs/architecture/modules/lattice/README.md)（競合境界の工程表と依存管理）、リアルタイム[相関図](docs/architecture/modules/work-graph/README.md)、人間判断を工程へつなぐ[決裁箱（Approval Box）拡張](docs/architecture/modules/approval-box-extension/README.md)が一体で動きます。
- **ルームの返信者を自動で振り分けます**：発言は全メンバーへ共有しつつ、TypeSafe（Jev）による返信者自動判定または送信時の手動指定で、必要な担当者だけが発言し他のメンバーは文脈を静かに把握します（発言履歴は Throughline の公開 `room-context --json` で直近3ターンを取得し、APIキーはリポジトリやBotへ渡しません）。

### 2. 全クライアント共通の統合ワークスペース（`workspace`）
- 会話画面のすぐ隣で、各メンバーやルーム参加メンバーのワークスペースを直接開けます（[設計正本](docs/architecture/modules/workspace/README.md)）。
- **ファイル閲覧・編集・高速検索**：Botごとのファイルツリー閲覧、ETag楽観ロック付きの直接編集、`ripgrep` 全文検索・ファジー検索に対応し、ローカル席・リモート端末席を透過中継します。
- **Git Diff と行指定の直接指示**：変更ファイル一覧（`+N/-M`）・Git Diff / Discard に加え、エディタ上の選択行やDiffハンクから抜粋付きでBotへ直接修正指示を送れます。会話内のファイルパスや `file:///...#L10` リンクからも該当行へすぐ移動できます。
- **安全な隔離プレビュー**：不透明オリジン（`sandbox`）で隔離された HTML / Mermaid / Markdown / PDF / SVG / CSV プレビューを標準搭載しています。

### 3. オンデマンド隔離ライブブラウザ（`browser`）
- 隔離された専用 Chromium サイドカー（`ghcr.io/kitepon/bellteam-browser`、`CapEff=0`・プライベート網への SSRF 送出遮断）を必要なときだけ起動し、BotのWeb調査・動作確認とオーナーの画面確認・操作引き継ぎを両立します（[設計正本](docs/architecture/modules/browser/README.md)）。
- **DOM ミラーリングとライブ映像の自動切替**：既定ではキャプチャ負荷がなくRetinaでも文字が鮮明な洗浄済み **DOM ミラーリング**で配信し、Canvas / 動画 / パスワード入力・認証画面では **ライブ映像（CDP Screencast）** へ自動で切り替えます。
- **ログイン停止回避とプロファイル分離**：認証器のないコンテナ内でパスキー画面が固まる問題を自動回避して通常のログイン画面へ進められるほか、`owner`（オーナー直接ログイン）・`shared`（共有）・`per_bot`（Bot別隔離）の3種プロファイル分離と `browser_handoff_to_owner` による操作引き継ぎに対応します。

### 4. ゼロPII課金・秘密保護・無停止更新
- **ゼロPIIのログイン・課金（[`kitepon/login-billing`](https://github.com/kitepon/login-billing) ローカル形式）**：顧客の個人情報や決済情報を自前サーバーや運営サーバーに一切置きません。サーバー本体・初期設定・会話閲覧・JSON書き出し・管理操作は無料で、各ネイティブアプリからの通常会話・予定操作は **App Store または Google Play の共通月額購読（月980円・税込、初回1か月無料、Stripe不使用）** 1つで全6OSを台数無制限に利用できます。PCや別端末は購読済みの親スマホ等と同一LAN内でQRコード（または参加コード）による直接暗号化通信を行って利用権を確認します（詳細：[購読仕様](docs/subscription.md)・[クライアント契約](docs/billing-client-contract.md)）。
- **秘密値をチャットに出さない認証仲介**：独立モジュール[認証仲介（`auth-mediation`）](docs/architecture/modules/auth-mediation/README.md)の呼び出し元別ソケットと、会話上の専用マスク入力カード（`request_secret`）により、APIキーやパスワードを会話本文・ログ・プロンプトへ一切露出させずに扱います。
- **無停止モジュール単独更新とメモリ予算制御**：業務モジュールを本体プロセス無停止で単独更新でき、ライブ席のメモリ上限やアイドル休止しきい値もアプリの設定画面から動的に管理できます。

## 最短3ステップで始める

ビルド済みコンテナ（`amd64` / `arm64`）は **GitHub Container Registry（`ghcr.io/kitepon/bellteam-server:latest`）** から認証不要で取得できます（手元でのビルドは不要です）。

1. **サーバーを起動します**（Docker Engine 26以降とDocker Composeが使える Mac / Windows WSL2 / Linux）：
   ```sh
   mkdir -p ~/bellteam-server && cd ~/bellteam-server
   curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/compose.yaml -o compose.yaml &&
   curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/install.sh -o install.sh &&
   sh install.sh
   ```
   起動に成功すると、端末には次のように接続先が表示されます：
   ```text
   BellTeamを起動しました。BellTeamのアプリの接続先に http://localhost:18891 を指定してください（ブラウザ版は終了しました）。
   iPhone・iPad・別のMacなどからは、このマシンのLANアドレスの18891番へ接続できます。
   このマシンのLAN接続先候補: http://<LAN-IP>:18891
   アプリで最初に使うAIを選び、公式サイトで認証すると、案内役との会話が始まります。
   保存設定: <path>
   ```
   ソースから一般利用者向けの public 構成を作る場合は、[設置案内の手順](distribution/server/README.md#ソースから構築する)に従ってローカルイメージを installer へ渡します（リポジトリ直下の Compose は開発者運用向けです）。
2. **ネイティブアプリから接続します**：同じPCなら `http://localhost:18891`、同一LANのスマホ・別PCなら installer 完了時に表示される `http://<LAN-IP>:18891`（またはQRコード）で接続します。
3. **最初のAIを認証してチームを作ります**：最初に使うAIを選んで公式認証を完了すると、案内役が定番テンプレート（開発・リサーチと企画・秘書・カスタム）から最初のチームとルームの作成まで案内します。

## 対応ネイティブクライアント（6 OS）

> **ブラウザ版について**：ブラウザ版 Web UI は 2026-11-22 に終了しました（[web-gateway 正本](docs/architecture/modules/web/README.md)）。サーバーのHTTP入口はネイティブアプリ向け API/SSE ゲートウェイおよびワークスペースパネル配信口として稼働し、ルートをブラウザで直接開くと終了案内（`410 Gone`）を返します。

LAN直接接続または Cloudflare Access 経由で、全クライアントが同一のAPI契約に接続します。
- **iPhone・iPad**：[App Store](https://apps.apple.com/jp/app/bellteam/id6816295589) · [BellBot](ios/BellBot/README.md)（SwiftUI。iPad版は [BellTeam for iPad](docs/ipad-app.md) の3ペイン配置＋ワークスペース／内蔵ブラウザ分割表示に対応）。
- **Mac**：[BellTeam for Mac](docs/mac-app.md)（Mac Catalyst。一覧・会話・詳細／ワークスペースのマルチペイン、キーボード操作・画像ドロップ対応。App Store審査中）。
- **Android**：[Google Play](https://play.google.com/store/apps/details?id=dev.kitepon.bellbot) · [Android アーキテクチャ](docs/android-architecture.md)（Avalonia / `BellTeam.Core`・タブレット600dp以上2ペイン分割対応）。
- **Windows**：[GitHub Releases (`windows-app`)](https://github.com/kitepon/BellTeam/releases) · [BellTeam for Windows](docs/windows-app.md)（WPF / .NET 10 `BellTeam.Core`・WebView2ワークスペース枠対応）。
- **Linux**：[GitHub Releases (`linux-app`)](https://github.com/kitepon/BellTeam/releases) · [Linux アーキテクチャ](docs/linux-architecture.md)（Avalonia / `BellTeam.Core` 共有）。

実測した設置先ごとの運用状況は [docs/current-status.md](docs/current-status.md) にまとめています。

## 安全性の既定値まとめ

| 保護領域 | 既定の動作 |
| --- | --- |
| 顧客PII・決済情報 | 自前サーバー・運営サーバーともに顧客メール・氏名・決済レシートを保存しません（`kitepon/login-billing`）。 |
| 秘密情報（APIキー・認証値） | `auth-mediation` の呼び出し元専用ソケット（`0660/2750`）と `request_secret` マスク入力カードで分離し、チャット本文・ログ・プロンプトへ出しません。 |
| 隔離ブラウザ（`browser`） | `CapEff=0`・プライベート網への SSRF 送出遮断（`iptables`）を既定で適用し、`owner` / `shared` / `per_bot` でプロファイルを分離します。 |
| ワークスペースプレビュー | HTML / SVG / PDF / Markdown を不透明オリジン（`sandbox`）で隔離表示し、ファイル編集は ETag 楽観ロックで衝突を防ぎます。 |
| 役割境界とコード編集 | 4層規範（ユーザー規範 ＞ 共通規範 ＞ 役職規範 ＞ Bot個別設定）と `who-owns.mjs` による2段階責任確認ゲート、Lattice の関数単位競合検知を適用します。 |

## 構成要素

BellTeam は [kitepon.dev](https://kitepon.dev/) エコシステムの独立したツール群を統合しています。Lattice（PolyForm Noncommercial 1.0.0、特許出願中）と Approval Box（connector は MIT、server と web は AGPL-3.0）を除き、MITライセンスです。

| ツール | 役割 |
| --- | --- |
| [Aiterm (`aiterm-mcp`)](https://github.com/kitepon/aiterm-mcp) | 永続PTYとゼロポーリング `Steer` 差し込みを備えたマルチハーネスAIランチャー |
| [Lattice (`@quolu/lattice`)](https://github.com/kitepon/Lattice) | マルチエージェント向け逆算DAG工程表と関数単位の競合境界コンパイラ（PolyForm Noncommercial 1.0.0） |
| [Throughline](https://github.com/kitepon/Throughline) | セッション間の継続記憶、ルーム文脈取得、自動引き継ぎエンジン |
| [Approval Box](https://github.com/kitepon/approval-box) | AIチーム向けの非同期・人間判断決裁ボックス（connector は MIT、server と web は AGPL-3.0） |
| [login-billing](https://github.com/kitepon/login-billing) | 6OS横断のゼロPIIストア課金とLAN QRデバイス認証ライブラリ |
| [RepoPeek](https://github.com/kitepon/repopeek-mcp) & [RepoPatch](https://github.com/kitepon/repopatch-mcp) | 最小権限のGitHub読み書きMCPペア（原子diffコミット・Draft PR作成） |

## 技術リファレンス

### 通話ブリッジの接続

通話を設定すると、BellTeam は対応ハーネス（Claude・Codex・Grok・Cursor・Antigravity・OpenCode）の全Botへ `call-bridge` MCP を登録します。各CLIは BellTeam 本体の内部入口（コンテナ内の loopback）へ HTTP で接続し、本体がメインサーバーの HTTP MCP へ中継します。Bearer 認証値は CLI 設定にも BellTeam の設定にも置かず、本体が認証仲介の呼び出し元ソケット（項目 `http call-bridge-mcp-bellteam`）へ要求を渡し、認証仲介が付けます。接続先URLは設定画面または案内役との会話で登録し、未設定時は無効になります。

着信口は `BELLTEAM_CALL_BRIDGE_SOCKET` の UNIX ソケット（既定 `/srv/bellteam/shared/tools/call-bridge/bellteam.sock`）で、BellTeam が作成し、ブリッジは親ディレクトリを `/run/bellteam` へマウントして `CALL_BRIDGE_BELLTEAM_UNIX=/run/bellteam/bellteam.sock` で接続します。通話の公開操作は `grokbot-bridge` MCP に置き、BellTeam MCP へ通話ツールを追加しません。外部の通話相手は通話ブリッジ経由の送信者として表示し、ユーザーや BellTeam Bot の ID に置き換えません。

### 自動実行予定と Bot 環境

- **自動実行**：一回・毎時・毎日・曜日指定・○日おき・○時間おき・cron 式に対応します。実行済みで次回のない単発予定は一覧に表示せず、実行記録のみ保持します。予定の内容は `prompt`（AI への指示）または `command`（AI を起こさず Bot フォルダで `sh -c` 実行）のどちらか一方とし、AI を起こす必要のない機械作業は `command` にします（`command` は失敗時のみユーザー会話へ 1 件残し、成功時は何も出しません）。予定は Bot・ルームごとに 1 ファイル（`schedule.json`）で、BellTeam 内の scheduler が解釈します（ホストの crontab は使いません）。
- **Bot 開発環境**：各 Bot はコンテナ内のパスワード不要 sudo と標準の Python・Node・Corepack・ビルド道具を使って独自環境を構築できます。`environment/setup.sh` はコンテナ起動時に AI を起こさず再実行し、`environment/env.sh` は会話用 CLI とコマンド予定へ適用します。詳細は [docs/bot-environment.md](docs/bot-environment.md) を参照してください。

### BellTeam MCP

BellTeam MCP はコンテナ内の対応ハーネス（Claude・Codex・Grok・Cursor・Antigravity・OpenCode）へ登録されます（通話 MCP は通話設定時に登録）。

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
update_self(name?, profileText?, personality?, speechStyle?, assignment?, role?, avatar?, color?)
update_bot(botId, name?, profileText?, personality?, speechStyle?, assignment?, role?, avatar?, color?, harness?, model?, reasoningEffort?)
set_avatar(path, botId?)
create_bot(name, harness, profileText?, personality?, speechStyle?, assignment?, role?, avatar?, color?)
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
list_queued_messages(botId?)
list_room_messages(roomId)
```

- メッセージ配送は宛先 Bot を定義から探し、Aiterm の `pty_send` へ直ちに渡します（セッションが無ければ起動）。実行中ターンへの差し込みと新ターン開始は Aiterm が判断し、確定回答はターン完了後に会話へ追加します。
- オーナープロフィールは `/srv/bellteam/owner/profile.json` を唯一の正本とし、アバター本体を除く最新値をセッション起動と全メッセージ配送へ自動添付します（再起動不要）。
- Bot プロフィールは `/srv/bellteam/bots/<bot-id>/bot.json`、予定は同フォルダの `schedule.json`、ルームは `/srv/bellteam/rooms/<room-id>/` に保存します。
- 永続保存の正本は Bot 固有資産 `/srv/bellteam/bots/<bot-id>/` と共有ツール `/srv/bellteam/shared/tools/<tool-id>/` の二系統のみとし、それ以外のコンテナ内パスは基盤更新で消失・上書きされる前提とします。
- チャット画像は Aiterm の `image` 引数で全ハーネスへ渡し、会話表示用の画像資産として保存します。画面上の Bot 名は `名前 役職`（役職未設定時は名前のみ）で表示します。
- 開発機で実行する場合も CLI 設定はリポジトリ内の `runtime/home`（または `BELLTEAM_HOME` の絶対パス）へ生成し、開発者のホームへ書き込みません。

### トークン・パスワードの受取

Bot は共通 MCP の `request_secret` でアプリの会話へ専用の入力カードを出せます。不要になった依頼は `cancel_secret_request` で取り下げます（入力済みなら保存値も削除）。値はチャット本文へ送らず永続領域へ保存します。詳細は [秘密情報の入力](docs/secret-input.md) を参照してください。

### 起動・AI CLI 導入・本番反映

- **新規設置**：[一般配布サーバーの installer](distribution/server/README.md) を使います。追加機能の設定は不要で、起動後にアプリから接続し、ハーネス選択・CLI 導入・公式認証・案内役との会話を行います。接続先は同一マシンなら `http://localhost:18891`、LAN 上なら `http://<LANアドレス>:18891` です。Cloudflare Access を有効にした公開ドメインでは Access JWT の署名・発行元・audience・期限を検証し、LAN 直接接続も維持します。
- **AI CLI と認証**：サーバー image には AI CLI 本体を同梱しません（a451）。初回セットアップではコンテナ内へ自動導入できる Claude Code・Codex・Grok・Cursor から最初の AI を選んで `/home/bell/.local` へ最新版を導入し、Aiterm の公開認証入口経由で公式サイトにて認証します（初期設定後は設定の「AI の認証」およびメンバー編集から Antigravity［公式 `agy acp`］を含む 5 ハーネスを管理できます。[OpenCode](docs/onboarding.md#opencodeを使う) も同じ画面から追加します）。BellTeam はハーネスごとの認証コマンドや資格情報を所有しません。Node.js・Corepack・Aiterm・Throughline・GitHub CLI・1Password CLI・mcp-lazy 等の基盤はコンテナ image 構築時に公式現行版を導入します（`Dockerfile` 参照）。
- **本番反映**：オーナーのサーバーは、更新の仕組み（`/api/updates`）で開発者用置き場からサーバーの版を入れます。入れ替え前の確認と、誰が入れてよいかは `AGENTS.md` の「本番と反映」に従います。本番側で commit は作りません。
