# ワークスペース（workspace）

担当：ミルク（`bot-52cb0967`）。Bot ワークスペースのファイル一覧・閲覧・直接編集（ETag 楽観ロック）、`ripgrep` 全文検索・ファジーファイル検索、Git status / Diff / Discard、選択行・Diff ハンクからの Bot 直接指示送信、隔離 HTML / Markdown / Mermaid プレビュー、および全クライアント（Apple / Windows / Android / Linux）共通のワークスペース Web パネルを所有する。

上部の構成（URL欄の中に ↻ ↵、副次操作は `…`）と、アプリ枠の閉じるボタンの契約（`panel-ticket` の `hostClose`、`close=1`、`/api/workspace/panel/close` への遷移をアプリが受けて閉じる）は共通パネル README の "Compact chrome" が正本。

「変更ファイル」欄はワークスペースのトップ（ウェルカム画面）だけに出し、ファイル・内蔵ブラウザ・Diff を開くと自動で隠す（共通パネル内の規則で、4OSのアプリ側に変更はない）。

パネルの状態遷移（タブ・空状態・右端レール・変更ファイル欄）は [src/workspace/README.md](../../../../src/workspace/README.md) が正本。全体計画とデータフローは [workspace-files-and-html-preview-plan.md](../../workspace-files-and-html-preview-plan.md) を参照。接続情報は [module.json](module.json) から [全体機能図](../../feature-map.md) へ合成する。

## 公開窓口（`provides`）

| 公開窓口 | 入力 | 出力・所有 |
| --- | --- | --- |
| `workspace-http` | オーナー認証済み HTTP（`/api/workspace/tree`, `/content`, `/entry`, `/search`, `/files`（`all=1` はファイル名を 20,000 件まで返し、超えれば `truncated: true`。`query=` は全ファイルから上位を返す）, `/diff`（一覧は件数だけ、`file=` でその1件の差分）, `/git-discard`, `/instruct`） | ローカル席は `seat-process`（`uid 1000`）でファイル操作・検索・Diff を実行。リモート席は一覧・文章の閲覧・保存だけを、`terminals :: connection.runNodeOnTerminal`（macOS / Windows / Linux 共通。端末の Node でローカル席と同じ `fs-worker.mjs` を動かす）で実行し、ほかの操作は `501`。Bot への抜粋付き指示送信は席を問わず本体が行う。内部入口（Bot）は `403` |
| `workspace-panel` | `POST /api/workspace/panel-ticket` および `GET /api/workspace/panel/*` | `roomId`（任意）を受けると、conversation の `room-access`（`requireRoom`）でルームのメンバーBotを解決し、`botId` をメンバーへ限定、`GET /api/workspace/room-members?roomId=` で登録済みメンバーを返す。パネルはメンバー切替ストリップを出し、メンバーごとの開いたタブを画面内だけで保持する（保存・記憶なし）。30 秒有効・単発の起動チケットを `/api/` 限定 `HttpOnly; SameSite=Strict` 短命セッションへ交換し、T3 Code 対抗の共通 Web パネル（エディタ・Diff・プレビュー・ライブブラウザ表示枠）を配信 |
| `workspace-html-preview` | `POST /api/workspace/preview-token` および `GET /api/workspace/preview/:token/*` | 短命スコープトークンを発行し、`sandbox="allow-scripts allow-downloads"`（不透明オリジン `null`）＋ `Access-Control-Allow-Origin: *` ＋ `Referrer-Policy: no-referrer` で相対 CSS / JS / 画像を含む HTML 資料を安全に描画 |

## パネルの表示言語

パネルは、開いたアプリの言語で出す。ページを取りに来る web view は OS の言語を送るので、アプリの言語はチケットの要求から引き継ぐ。本体の変更だけで、インストール済みのアプリにも効く。

パネルのページは、その要求がどう認証されたか（ローカル運用、Cloudflare Access、cookie）に関係なく、自分で cookie のパネルセッションを引いて locale を読む。認証の判定からは受け取らない。

```mermaid
flowchart LR
  app["アプリ"] -->|"POST panel-ticket + Accept-Language（アプリで言語を選んだ時）"| ticket["起動チケット: locale | なし（30 秒・単発）"]
  ticket -->|"GET panel/open で交換"| session["パネルセッション: locale | なし（12 時間・メモリのみ）"]
  view["web view"] -->|"GET panel/ + cookie + OS の Accept-Language"| render["描画する言語を決める"]
  session -->|"locale"| render
```

| 決め方（上から順） | 描画する言語 |
| --- | --- |
| その cookie のパネルセッションが locale を持つ | その locale |
| 持たない（チケットの要求に `Accept-Language` が無い、空、またはパネルセッションが無い） | ページ要求の `Accept-Language`（これまでと同じ） |

- **言語を決める要求：** `POST /api/workspace/panel-ticket`。ヘッダーがあれば、発行時に `resolveLocale` で locale 1 つに直して持つ（対応しない言語は、ほかと同じく `ja`）。ヘッダーの文字列は保存しない。OS の言語に従う設定でヘッダーを送らないアプリは、ページ要求の言語で出る。
- **続く期間：** パネルセッションと同じ。同じページの再読み込みは同じ言語。期限切れや本体の再起動でセッションが消えたら、次のチケットで決まり直す。
- **同じ web view で開き直す：** 新しい交換が cookie を置き換えるので、後から取るページは最後に開いた時の言語になる。
- **開いている間にアプリの言語を変える：** 本体は開いているページを変えない。アプリが新しいチケットでパネルを読み込んだ時に新しい言語になる。
- **ページを保つ画面（iPad・Mac の横の枠）：** 閉じて開き直しても、保ったページをチケットなしで出すので、前の言語のまま。events の再接続、メモリ警告、追い出し、12 時間のいずれかで読み直すまで変わらない。直すには Apple アプリが、保つページのキー（`cacheKey`）に有効な言語を含める（担当はラピ、次のアプリ版）。

| 状態 | 出来事 | 次の状態 |
| --- | --- | --- |
| なし | panel-ticket（言語 L、またはなし） | チケット(L) |
| チケット(L) | 30 秒以内の `panel/open` | セッション(L)、cookie を置き換える |
| チケット(L) | 期限切れ・2 回目の交換・本体の再起動 | なし（`401`。利用者がパネルを開き直す） |
| セッション(L) | `panel/` の読み込み | セッション(L)、L で描画 |
| セッション(L) | アプリの言語を M に変える（チケット要求なし） | セッション(L)、開いたページは L のまま |
| セッション(L) | 新しいチケット(M) を同じ web view で交換 | セッション(M) |
| セッション(L) | 12 時間経過・本体の再起動・64 件超による追い出し | なし |
| なし | ほかの方法で認証されたページ要求 | なし、ページ要求の `Accept-Language` で描画 |

[接続情報](module.json) / [共通の変更手順](../../module-ownership.md)
