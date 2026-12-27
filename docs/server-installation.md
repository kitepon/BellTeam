# アプリからBellTeamを使い始める

**日本語** · [English](https://github.com/kitepon/BellTeam/blob/main/docs/server-installation.en.md)

BellTeamのサーバーは **Mac・Windows PC・Linux** で動かします（スマホやタブレット単体ではサーバーを動かせません）。すでにサーバーが動いている場合は、アプリの接続画面へURLを入力してそのまま接続できます。

## AIにセットアップを任せる（おすすめ）

PCを操作できるAI（Claude Code・Codex・Cursor など）をお使いなら、下のURLと依頼文を渡すだけで起動まで任せられます。

```text
https://github.com/kitepon/BellTeam
これセットアップしたい
```

起動が終わってターミナルに `http://...:18891` のURLが表示されたら、アプリへ戻ってそのURLを入力し、最初に使うAIを選んでください。

<!-- MANUAL_SETUP_START -->

## 自分で進める（PCで3ステップ）

### 1. PCにDockerを入れて起動する

- **Mac**: [Docker Desktop for Mac](https://docs.docker.com/desktop/setup/install/mac-install/) をインストールして起動します。
- **Windows**: [Docker Desktop for Windows](https://docs.docker.com/desktop/setup/install/windows-install/) をインストールし、[WSL 2連携](https://docs.docker.com/desktop/features/wsl/) を有効にします（次のコマンドはUbuntuなどのWSLターミナルで実行します）。
- **Linux**: [Docker Engine](https://docs.docker.com/engine/install/)（26以降）と [Docker Compose](https://docs.docker.com/compose/install/linux/) を用意します。

すでにPCでDockerが動いている場合は、そのまま手順2へ進んでください。

### 2. BellTeamを起動する

PCのターミナル（Macは「ターミナル」、WindowsはWSLターミナル）で、次のコマンドをまとめて実行します。初回はダウンロードに数分かかります。

```sh
mkdir -p ~/bellteam-server && cd ~/bellteam-server &&
curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/compose.yaml -o compose.yaml &&
curl -fL https://raw.githubusercontent.com/kitepon/BellTeam/main/distribution/server/install.sh -o install.sh &&
sh install.sh
```

完了すると、ターミナルに接続用URLが表示されます（`qrencode` が入っている環境ではスマホ用のQRコードも表示されます）。

```text
BellTeamを起動しました。BellTeamのアプリの接続先に http://localhost:18891 を指定してください（ブラウザ版は終了しました）。
このマシンのLAN接続先候補: http://192.168.1.25:18891
```

### 3. 表示されたURLをアプリへ入力し、最初のAIを選ぶ

- **サーバーと同じMac・PCで使う場合**: `http://localhost:18891` を入力します（アプリに「このMacのBellTeamに接続」等が出ている場合はそのまま選べます）。
- **iPhone・iPad・Android・別のPCで使う場合**: 手順2で表示された `http://192.168.x.x:18891` のLAN接続先URLを入力するか、表示されたQRコードを読み取ります（LAN接続先が表示されない場合のみ、PCのWi-Fi・ネットワーク設定でIPアドレスを確認してください。スマホやタブレットに `localhost` は使えません）。

「続ける」を押したら、最初に使うAI（Claude・Codex・Grok・Cursor、環境によりAntigravity）を選んで公式サイトでログインします。ログインが終わると案内役との会話が始まり、最初のAIチームを作れます。サーバー本体と案内役との初期設定・閲覧・書き出しは無料で使えます（各AIのアカウントはご自身のものを用意し、日々のアプリ利用はアプリ内の購読案内に従います）。

## つながらないとき

- **PCとDockerの起動**: サーバーを動かすPCがスリープしておらず、DockerとBellTeamが起動しているか確認します（サーバーPCのブラウザーで `http://localhost:18891` を開いたときに「ブラウザ版は終了しました」と出ればサーバーは正常に稼働しています。接続にはBellTeamアプリを使ってください）。
- **同じWi-Fiとローカルネットワーク許可**: スマホ・タブレットとサーバーPCが同じWi-Fi（LAN）につながっているか確認し、OSからローカルネットワーク接続の許可を求められたら許可します。
- **PCのファイアウォール**: サーバーPC上では `http://localhost:18891` に応答するのに別端末からつながらない場合は、サーバーPCのファイアウォールでTCP `18891` 番ポートを許可します。

## 外出先からの接続・更新・詳細設定

BellTeamを使う間はサーバーPCとDockerを起動したままにしてください（会話や設定は `~/bellteam-server/runtime` とDockerボリュームへ自動保存され、通常の更新はアプリ内の「Update」から行えます）。

- 外出先からの接続（Cloudflare Access）や追加機能: [初回設定と追加機能ガイド](https://github.com/kitepon/BellTeam/blob/main/docs/onboarding.md)
- コマンドでの更新、`compose.override.yaml` での詳細設定、バックアップと復旧: [サーバー配布・運用手順](https://github.com/kitepon/BellTeam/blob/main/distribution/server/README.md)
