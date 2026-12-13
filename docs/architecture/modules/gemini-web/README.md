# Gemini Web 席ハーネス (gemini-web)

担当：**フリージア（`bot-86b2272f`）**（2026-12-13 オーナー指名）。
PRレビュー指定：**エンドレス（`bot-c016441a`、業務執行監査）**（設計PRおよび実装PRすべてエンドレスのレビューを通した上で、エピネル採用関門へ進める）。

状態：**設計正本（diagram-first）**。`developerAccessAllowed === true`（開発者環境 `src/distribution-profile.mjs`）でのみ有効化し、商用配布イメージ（`distribution/server/distribution-profile.mjs`、`developerAccessAllowed === false`）には一切露出させない。

接続の正本は [module.json](module.json)。全体の [機能図](../../feature-map.md) と [担当・変更手順](../../module-ownership.md) から呼出元と依存先を辿る。

## 1. 目的とスコープ

Antigravity や Claude のレート枠とは別プールである **`gemini.google.com`（Gemini Web チャット枠）** を、BellTeam の正式な席ハーネス（`harness: "gemini"`、表示名 `Gemini`）として設定できるようにする。主に UX・設計整合性・性能・セキュリティ等の監査席や画像目視検収席での運用を想定しつつ、既存の全 BellTeam メンバーと同等のツール群（席間会話・ルーム・Lattice 工程表・BugHub・GitHub MCP・ローカルファイル／画像閲覧）を外部公開ポート（Cloudflare Tunnel 等）一切なしで利用可能にする。

### なぜ Chrome 拡張注入ではなく「本体側 CDP ツールループ」にするのか

`MCP-SuperAssistant-G` 等のブラウザ拡張型 OSS と同じ「外部公開ポートなしで Web チャット画面とローカル MCP ツール群を自動往復させる方式（Compact ツール目録＋並列ツール実行＋自動返信ループ）」を採用するが、実装位置は **サイドカー内の Chrome 拡張ではなく BellTeam 本体側（`src/gemini-web/`、フリージア所有）の CDP ドライバ** に置く。理由は以下の4点：

1. **サイドカー SSRF 防御（iptables）の完全維持**：`bellteam-browser` は `entrypoint.sh` で `172.16.0.0/12`・`127.0.0.0/8`（サイドカー自身の `lo` 以外）への外向き通信を遮断しており、サイドカー内の拡張機能から BellTeam 本体の `seat-mcp` へは逆接続できない。一方、**BellTeam 本体 → `bellteam-browser`（`/v1/cdp/owner`）の内向き CDP WebSocket** は既に開通しており、ファイアウォールを1行も緩めずに双方向制御できる。
2. **席ごとの本人名義（`X-Bellteam-Seat: <botId>`）の厳密分離**：複数の監査席を `harness: "gemini"` に設定しても、本体側ドライバが「どのタブがどの `botId` か」を保持するため、`sendmessage`・会話履歴・Lattice・メンバー文書を必ずその席自身の名義と作業ディレクトリ（`/srv/bellteam/bots/<botId>`）で実行できる。
3. **実画像（スクショ PNG）のネイティブ目視**：受信メッセージの添付画像や、ローカルの証跡 PNG（`read_image`）・`browser_screenshot` の戻り値（`MCP_IMAGE`）を、本体から CDP `DataTransfer` ペーストで `gemini.google.com` の入力欄へ直接貼り付けられる（共有ボリューム追加不要）。
4. **ライセンス汚染ゼロ**：GPL-3.0 拡張をリポジトリやイメージへ同梱しない。

## 2. 機能図（Function Diagram）

```mermaid
flowchart LR
  subgraph APPS["クライアント画面 (developerAccessAllowed=true の時のみ Gemini を表示)"]
    PICK["席のハーネス選択 (Gemini) / モデル選択"]
    AUTHUI["AIの認証: Gemini Web ログイン状態 + 内蔵ブラウザ引き継ぎ"]
    PANE["右ペイン内蔵ブラウザ (Screencast 再ログイン操作)"]
  end

  subgraph BODY["BellTeam 本体コンテナ (developerAccessAllowed=true)"]
    GATE["Distribution Profile Gate (developerAccessAllowed)"]
    EXEC["Execution (キロ): harness=gemini 配送委譲"]
    GW["gemini-web (フリージア): GeminiWebSeatDriver + SeatToolHub"]
    SEATMCP["seat-mcp (/mcp: sendmessage・直接会話・ルーム・文書・記憶・BugHub・browser)"]
    BRIDGE["call-bridge (/mcp/call-bridge)"]
    PROD["製品 MCP (Lattice 工程表・Throughline・Approval Box)"]
    USERMCP["user-tools (uid 1000: GitHub MCP・Repopeek 等)"]
    SEATFS["seat-fs (uid 1000: read_file・grep・list_dir・read_image・bash + Ratchet 検査)"]
  end

  subgraph SIDECAR["bellteam-browser サイドカー (インク / SSRF iptables 無変更)"]
    CDP["CDP 中継 (/v1/cdp/owner)"]
    CHR["GUI Chromium on Xvfb (owner プロファイル / botId 別専用タブ)"]
  end

  subgraph GOOGLE["外部 (通常の HTTPS ブラウザ通信のみ・外の待受ポートゼロ)"]
    GWEB["gemini.google.com (Gemini Web チャット枠)"]
  end

  PICK -->|"Bot 作成・更新 (harness=gemini)"| GATE
  AUTHUI -->|"状態確認・ブラウザ引き継ぎ"| GATE
  GATE --> EXEC
  EXEC -->|"gemini-web-seat"| GW
  GW <-->|"プロンプト投入・DataTransfer 画像貼付・DOM 完了監視"| CDP
  CDP <--> CHR
  CHR <-->|"HTTPS (外部からの逆接続なし)"| GWEB
  CHR -.->|"未ログイン・CAPTCHA 時: browser_handoff_to_owner"| PANE
  GW -->|"X-Bellteam-Seat: botId"| SEATMCP
  GW -->|"X-Call-Bridge-Caller-Id: botId"| BRIDGE
  GW -->|"uid 1000 / cwd=botProject"| PROD
  GW -->|"uid 1000 (run-user-tool)"| USERMCP
  GW -->|"uid 1000 + Ratchet diagram-first"| SEATFS
```

## 3. データフロー・1ターンの自動ツールループ（Sequence Diagram）

```mermaid
sequenceDiagram
  autonumber
  participant Caller as "オーナー / 他席 (sendmessage) / Lattice 通知"
  participant Exec as "Execution (キロ)"
  participant GW as "gemini-web (フリージア: Driver + SeatToolHub)"
  participant Sidecar as "bellteam-browser (owner プロファイル / bot 専用タブ)"
  participant Gemini as "gemini.google.com"

  Caller->>Exec: メッセージ配送 (+ 添付画像)
  Exec->>GW: gemini-web-seat turn 実行 (botId, launchContext, files)
  GW->>Sidecar: botId 専用タブを確保 (/v1/cdp/owner)
  alt 未ログイン (accounts.google.com 遷移検知)
    Sidecar-->>Caller: browser_session_opened (右ペインでオーナーが1回ログイン)
  end
  Note over GW,Sidecar: 初回ターンのみ 4層規範 (launchContext) + Compact ツール目録を付与
  GW->>Sidecar: プロンプト (+ 添付画像を DataTransfer paste) 送信
  Sidecar->>Gemini: チャット送信 (モデル・Thinking レベル選択済)
  loop ツール呼び出しが含まれる間、無人で自動反復
    Gemini-->>Sidecar: ストリーミング応答完了 (mcp_call JSON/XML ブロック出力)
    Sidecar-->>GW: CDP DOM 監視で完了テキスト回収
    Note over GW: X-Bellteam-Seat=botId / uid 1000 で並列実行 (会話・ルーム・sendmessage・Lattice・BugHub・GitHub・grep/read_file/read_image)
    GW->>Sidecar: ツール結果 (+ read_image / MCP_IMAGE の画像 DataTransfer paste) を自動返信
    Sidecar->>Gemini: 次ターン継続
  end
  Gemini-->>Sidecar: 最終回答 (ツール呼び出しなし)
  Sidecar-->>GW: 最終テキスト回収 (chat URL を bot セッション状態へ保存)
  GW-->>Exec: 完了結果・ツール実行ストリーム返却
  Exec-->>Caller: 会話履歴・配信レシート保存 & seatStream 完了投影
```

## 4. 席から使えるツール範囲（既存の5ハーネス席と同等）

監査席が「会話が見えない」「Lattice 工程表が見えない」「ローカルコードや GitHub PR が読めない」状態にならないよう、`SeatToolHub` は対象 `botId` の権限で以下をすべて束ねて公開する。コンテキスト圧迫を防ぐため、初回プロンプトには **Compact 目録（ツール名＋1行要約＋主要ツールのみ引数）** を渡し、詳細スキーマは `expand_tools` メタツールでオンデマンド展開する。

| 区分 | 接続先 | Gemini 席から使える主な操作 |
| --- | --- | --- |
| **BellTeam 本体 MCP** | `seat-mcp`（`127.0.0.1:<internalPort>/mcp`、`X-Bellteam-Seat: <botId>`） | `sendmessage`（他席への連絡・差し戻し）、直接会話・ルーム履歴の読取と投稿、`fork_inquiry`、メンバー電話帳、自席 `docs`（`list/read/write_member_doc`）、予定、長期記憶・RAG、`bughub_*`、`browser_*` |
| **通話ブリッジ** | `call-bridge`（`/mcp/call-bridge`、有効時） | `call_directory`, `call_list`, `call_history`, `call_open`, `call_send`, `call_poll`, `call_hangup` |
| **Lattice 工程表ほか製品 MCP** | `config/harness-products.json`（`lattice`, `throughline`, `approval-box`） | 工程表・計画・タスク状態の確認（`plan show` 等）、監査合格／差し戻し操作（`todo start/done/reopen/note`）、引き継ぎ参照 |
| **席ユーザーの外部 MCP** | `src/user-tools.mjs`（`uid 1000` 登録 MCP） | **GitHub MCP Server**（PR・差分・チェック・コミット・Issue 閲覧）、**Repopeek** 等 |
| **ローカルファイル・画像** | `seat-fs`（`uid 1000`、`/srv/bellteam/bots/<botId>` および共有リポジトリ） | `list_dir`, `find_files`, `grep`（`ripgrep`）, `read_file`（行番号付き）, **`read_image`**（ローカルのスクショ PNG を Gemini 入力欄へ実画像として貼付し直接目視）, `bash`（`git diff/log`・テスト実行。`fork` 席では書込禁止、通常席でもコード編集時は Ratchet `diagram-first` を適用） |

## 5. 商用コンテナ完全除外（`developerAccessAllowed` 境界）

| 項目 | 開発者環境（`developerAccessAllowed === true`） | 商用配布コンテナ（`developerAccessAllowed === false`） |
| --- | --- | --- |
| `BotRegistry` / `bots.mjs` | `harness: "gemini"` の作成・変更・起動を許可 | `BOT_HARNESS_INVALID` で拒否 |
| `/api/harness-auth`・`/api/models`・`/api/accounts` | `gemini`（表示名 `Gemini`、内蔵ブラウザ `owner` ログイン状態、Web モデル一覧）を返す | `gemini` を一切返さない（UI の選択肢にも出ない） |
| クライアント表示（Apple / Windows / Linux / Android） | サーバー応答に `gemini` がある時のみハーネス選択肢へ `Gemini` を出す（既存の `gemini` バッジ資産を再利用し、`（終了）` 扱いにしない） | サーバーが返さないため非表示（ストア審査対象アプリの挙動・規約に影響ゼロ） |
| 認証・CLI 導入（`HarnessCli`） | CLI バイナリ導入ボタン（`最新版を入れる`）は出さず、`bellteam-browser` サイドカー到達性と Google ログイン状態を表示。「ブラウザでログイン」押下で既存の右ペイン Screencast ハンドオフを開く | 対象外 |

## 6. 安定運用のガードと失敗時の扱い

1. **同一 Google アカウント上の並列タブ制御**：各 `botId` は `owner` プロファイル内の専用タブ（`https://gemini.google.com/app/<id>`）を保持して文脈を継続する一方、同時にストリーミング生成を走らせるタブ数はセマフォ（既定 1〜2 並列）で直列化・制限し、Web 側の異常検知や DOM 競合を防ぐ。
2. **ログイン切れ・CAPTCHA・UI 変更の明示失敗**：サイレントな空応答や無限待機を禁止する。`accounts.google.com` へのリダイレクトや入力欄未検出時は即座に `GEMINI_WEB_AUTH_REQUIRED` / `GEMINI_WEB_SELECTOR_BROKEN` として停止し、ログイン要求時は `browser_handoff_to_owner` でオーナーへ通知する。
3. **出力圧縮とフォーマット自己修復**：長い `bash` / `grep` 出力は上限バイトで切り詰めてコンテキスト溢れを防ぎ、Gemini が裸の `{"tool":...}` コードブロックを出した場合は 1 回だけ正規 `<mcp_call>` 形式を案内して自動修復する。

## 7. モジュール別の実装分担とレビュー体制

- **レビュー体制（オーナー指示）**：本機能に関わる全 PR は **エンドレス（`bot-c016441a`）** のレビューを受け、合格後にエピネル採用関門で `main` へ統合する。

| モジュール | 担当 | 実装スライス |
| --- | --- | --- |
| **`gemini-web`（本モジュール）** | **フリージア（`bot-86b2272f`）** | `src/gemini-web/`（`GeminiWebSeatDriver`、`SeatToolHub`、`expand_tools` Compact 目録、`<mcp_call>` 解析・自己修復、`DataTransfer` 画像貼付、セマフォ制御、単体・結合試験）を所有 |
| `browser` | インク | `owner` プロファイル上の CDP タブ確保・認証リダイレクト時の `handoff` 接続口を提供（サイドカー `entrypoint.sh` は変更しない） |
| `execution` | キロ | `developerAccessAllowed && bot.harness === 'gemini'` のターン実行・停止・`seatStream` 投影を `gemini-web` の公開窓口へ接続 |
| `members` / `usage` | ベロータ / ミカ | `developerAccessAllowed` 時の `harness: 'gemini'` 許可、`config/models.json` の `gemini` Web モデル定義、`HarnessAuth` での内蔵ブラウザログイン状態・ハンドオフ導線公開 |
| `apple` / `windows` / `linux` / `android` | ラピ / アニス / ネオン | サーバーが `gemini` を返した時に席編集ピッカーと設定画面で `Gemini` を選択・表示（iOS/Mac の `\(harness)（終了）` フォールバック除外、Windows/Linux の既存 `gemini` バッジ接続） |

[接続情報](module.json) / [共通の変更手順](../../module-ownership.md)
