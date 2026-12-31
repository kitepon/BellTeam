# Gemini Web 席ハーネス (gemini-web)

担当：**フリージア（`bot-86b2272f`）**（2026-12-13 オーナー指名）。
PR レビューとマージは、エピネルの採用関門と、本番担当トロニーの確認で行う。

状態：**設計正本（diagram-first）**。ハーネス id は **`gemini-web`**（表示名 `Gemini Web`）。既存の id `gemini`（Gemini CLI、終了扱い）とは別物で、再利用しない。

接続の正本は [module.json](module.json)。全体の [機能図](../../feature-map.md) と [担当・変更手順](../../module-ownership.md) から呼出元と依存先を辿る。

オーナー承認（G7）：開発者環境で、オーナー個人の Google アカウントの `gemini.google.com` を自動操作する。起動文脈（4 層規範）・会話・コード・スクリーンショットが Google の消費者向けサービスへ送られ、利用規約上の扱いのリスクはオーナーが負う。**承認：オーナー本人が 2026-12-13 16:07（JST）に承認済み（Approval Box、開発者環境で個人アカウントを自動操作してよい。危険は本人が負う）。**

**凍結中（2026-12-15 23:23 JST、オーナー指示）**：擬似 MCP（`<mcp_call>` / `<mcp_result>` の貼り戻しによるツール実行）は止めた。Google Gemini Web の利用規約・アカウント BAN の危険と、定型の拒否文でスレッドが汚れる問題を避けるため。公式に公開する BellTeam MCP コネクタの設計が決まるまで、`createDriver` / `createGeminiWebSeat` の `pseudoMcp` は既定で `false`。`false` のとき：(1) 最初のプロンプトは起動文脈と Throughline 要約だけで、呼び出し形式・Compact 目録・`expand_tools` の案内は付けない。(2) 返答は `<mcp_call>` を解析せず、そのまま最終回答として返す（実行も `<mcp_result>` / `REPAIR_HINT` の貼り戻しも、ループもしない）。(3) `hubFor`（seat-mcp・call-bridge・user-tools・SeatFs の起動）は呼ばない。変わらないもの：起動文脈と要約、`/new`、モデル選択・Task モード、working→idle、ログイン待ち、`restart_session`、Rollover。下の §2〜§5・§8 のツール関連の記述（ループ、SeatToolHub、SeatFs、`runtimeMode` の防御）は、`pseudoMcp: true` の旧経路（試験とコネクタ設計の足場としてだけ残す）の説明で、本番では動かない。

**公式コネクタの @ メンション（2026-12-16 08:16 JST、オーナー確認）**：Gemini Web が公式 BellTeam MCP コネクタを見失わないよう、席が送る各メッセージの先頭に、正確な文字列 `@Bellteam Mcp`（大文字小文字と空白もこのとおり。`@BellTeam-MCP` ではない）と空白 1 つを付ける。付けるのは、Gemini が答えるメッセージ（長文を分けて送るときは、最後の「答えてください」の部分）だけで、「OK とだけ返して」の途中の部分には付けない。`createDriver` / `createGeminiWebSeat` の `connectorMention` で変えられ（既定 `CONNECTOR_MENTION`）、空文字なら付けない。**各席は自分の `botId` を `seatId` として明示する**（オーナー判断 2026-12-17 00:08 JST：コネクタは 1 つ、`BELLTEAM_DEFAULT_SEAT` は廃止、`BellTeamMCP` は `seatId` 必須）。メンションの直後に、中立な括弧書きの注記 `(seatId: <botId>)` を付ける（gw44、オーナー承認 2026-12-17、案 B：命令口調の英文を先頭に積むと、Gemini Web の外側の拒否フィルタが定型の断り文を返す。実機 Eternity 2026-12-17 18:02Z）（メンションを付けるメッセージにだけ。空文字でメンションを切れば、これも付けない）。**Gemini Web へ送る文は自然な文章だけにする**（オーナー承認 2026-12-17 14:20 JST、K-QXGJ22）：コマンド、`[...]` 形式の指示見出し、命令口調の定型は一切送らない（コードの引用は可）。Gemini はそれらを道具の実行指示とみなして定型の断り文を返す。席ごとに自分の `botId` が入るので、複数の gemini-web 席が互いの名前で話さない。擬似 MCP の凍結とは独立で、プロンプトの本文やツール案内は増やさない。ページ側に @ のチップ化の操作は無く、文字としてコンポーザへ貼る（チップに変わるかは実機で未確認）。

## 1. 目的とスコープ

Antigravity や Claude のレート枠とは別プールの **`gemini.google.com`（Gemini Web チャット枠）** を、BellTeam の席ハーネス `gemini-web` として使えるようにする。監査席・画像目視検収席を想定し、席間会話・ルーム・Lattice・BugHub・GitHub MCP・ローカルファイル／画像閲覧を、外部公開ポートなしで使えるようにする。

### 本体側 CDP ツールループにする理由

ブラウザ拡張型 OSS と同じ「Web チャットとローカルツールの自動往復」を、サイドカー内の拡張ではなく **本体側 `src/gemini-web/` の CDP ドライバ** に置く。

1. **SSRF 防御の維持**：サイドカーは `entrypoint.sh` で `172.16.0.0/12`・`127.0.0.0/8` への外向きを遮断する。本体 → サイドカー（`/v1/cdp/<slot>`）の内向き CDP は既に開通しており、iptables は変更しない。
2. **席本人名義のツール実行**：ドライバが botId とタブを対応づけ、ツール呼び出しは必ずその席の名義（`X-Bellteam-Seat: <botId>`）と作業ディレクトリで行う。
3. **実画像の目視**：`read_image` と `browser_screenshot` の画像を CDP `DataTransfer` で入力欄へ貼る。
4. **ライセンス汚染なし**：GPL-3.0 拡張を同梱しない。

### 分離の範囲（G6）

ツール呼び出しは席ごとの名義で分かれる。一方、Gemini 席のタブは、席ごとの Xvfb + Chromium スロット（`gemini-<botId>`、Google ログインのプロファイルはディスクに残る）にある（PR #4475）。席は 10 分間 CDP 呼び出しが無いと止められ、次の `acquire` で `/app` から起動し直される。毎回のターンの最初に、保存したチャット URL を開き直すので、同じチャットが続く。道具が長く走る間は 60 秒ごとに `ping` して、スロットが止まらないようにする（gw57）。Gemini 席のタブは `browser-gemini-tab` が自前の表で持ち、Bot 向けのセッション表には入れない（[browser の契約](../browser/README.md)）。これは分離の保証ではない。既存の `browser_open`（`profileMode: owner`、`src/browser/mcp.mjs:12,77`）は、どの Bot にも `owner` プロファイルの新しいセッションを開かせ、チャット URL へ移動させられる。この既存の境界は変えない。席どうしのチャット履歴は共有される前提で運用する。

## 2. 機能図（Function Diagram）

```mermaid
flowchart LR
  subgraph APPS["クライアント画面（サーバーが gemini-web を返した時だけ表示）"]
    PICK["席のハーネス選択 / モデル選択"]
    AUTHUI["AIの認証: Google ログイン状態"]
    PANE["右ペイン内蔵ブラウザ（再ログイン操作）"]
  end

  subgraph BODY["BellTeam 本体"]
    MEM["members: harness 一覧（実行時ゲート）"]
    PROF["distribution: distribution-profile（読み取りのみ）"]
    EXEC["execution (キロ): turn 配送・停止・seatStream"]
    GW["gemini-web (フリージア): Driver / SeatToolHub / SeatFs / SessionStore"]
    SEATMCP["seat-mcp (integration HTTP/MCP)"]
    BRIDGE["call-bridge (MCP /mcp)"]
    LAT["lattice (lattice-seat)"]
    AB["approval-box (connector /v1)"]
    RAT["ratchet (bellteam-ratchet.mjs diagramIssue / bugLockIssue / bugLockCommandIssue / prCommandIssue)"]
    SEATP["runtime (seat-process / user-tools)"]
  end

  subgraph BRO["browser (インク)"]
    TAB["browser-gemini-tab: acquire / cdp / release / requestOwnerLogin"]
  end

  subgraph SIDECAR["bellteam-browser サイドカー（無変更）"]
    CHR["席ごとの Chromium スロット（プロファイルはディスクに残る）"]
  end

  GWEB["gemini.google.com"]

  PICK --> MEM
  PROF --> MEM
  AUTHUI --> EXEC
  EXEC -->|"gemini-web-seat: run / steer / stop / ready / watch / listModels"| GW
  GW -->|"acquire(botId) -> cdp"| TAB
  TAB <--> CHR
  CHR <-->|"HTTPS"| GWEB
  TAB -.->|"requestOwnerLogin"| PANE
  GW -->|"起動文脈と版: {text, rulesRevision}"| INS["members: instructions (launchContext)"]
  GW --> SEATMCP
  GW --> BRIDGE
  GW --> LAT
  GW --> AB
  GW --> RAT
  GW --> SEATP
  GW -->|"context CLI: turn-ingest / handoff-context"| TLN["throughline"]
```

呼出の向き：execution → gemini-web → 各ポート。ブラウザと Google へ触れるのはドライバだけ。

## 3. データフロー：1 ターンの自動ツールループ

```mermaid
sequenceDiagram
  autonumber
  participant Exec as "execution"
  participant GW as "gemini-web"
  participant Tab as "browser-gemini-tab"
  participant Gemini as "gemini.google.com"

  Exec->>GW: run(botId, text, images, files, mode)
  Note over GW: members の launchContext から、起動文脈 text とその版 rulesRevision を一度に読む。保存したチャットの版が違えば、そのチャットを捨てて空のチャットから始める（gw-turn-rules）
  GW->>Tab: acquire({botId}) -> {tabId, cdp}
  Note over GW: SessionStore にチャット URL（`/app/<chatId>` の形のものだけ）があれば開き直し、入力欄と過去の応答が描画し終わるまで待つ。チャット URL が無ければ launchContext と Compact 目録を付ける
  Note over GW: run が model / reasoningEffort を持つとき：Task モードにし、ピッカーでモデルを選ぶ（下の「モデル選択・Task モード・runtimeMode」）。指定のモデルで実行できないときは、何も貼らずに失敗にする（下の「上限とモデルの守り」）
  GW->>Gemini: cdp: 添付ファイルをアップロード欄へ + 入力 + DataTransfer 画像貼付 + 送信
  Note over GW: 凍結中は、このループに入らず最初の返答をそのまま最終回答にする（冒頭の「凍結中」）
  loop 応答に mcp_call が含まれる間（pseudoMcp: true のときだけ）
    Gemini-->>GW: cdp: DOM 完了監視で応答テキスト
    Note over GW: SeatToolHub が席名義で並列実行（出力は上限バイトで切詰め）
    GW->>Gemini: ツール結果（+画像）を自動返信
  end
  Gemini-->>GW: 最終回答
  GW-->>Exec: 完了結果（応答完了時に `location.href` を読み直し、`/app/<chatId>` の形なら SessionStore へ保存）
```

### 呼び出し形式と目録（プロンプトの契約）

- 初回と Rollover・新チャットの最初のプロンプトには、起動文脈と Compact 目録（ツール名のみ）に加えて、**呼び出し形式** と、`expand_tools` の使い方を必ず付ける。呼び出しは、**コードブロック（```）の中に** `<mcp_call>{"tool":"名前","arguments":{...}}</mcp_call>` を置く形にする（1 回の返答に複数可）。Gemini Web は、コードブロックの外の本文を CommonMark として描画し、引数の `_`・`*`・引用符・`<...>` を変える（D2）。コードブロックの中は `<pre><code>` にそのまま入る。
- **返答の読み取り**：ページ側は返答ノードの本文を、`<pre>` を ``` で、インラインの `<code>` を ` で囲み直して読む（`innerText` は `<code>` の囲みを落とす）。解析（`parseMcpCalls`）は、コードブロックの外のインラインコード（` で囲んだ範囲）を読み飛ばす。説明文の中の `<mcp_call>` の例が本物の呼び出しとして実行されるのを防ぐ（D1）。コードブロックの中、またはコードブロックの外に直接書かれた `<mcp_call>` は、これまでどおり呼び出しとして読む。JSON が読めないときは、描画が付けた `\_` などの不正なエスケープを外して、もう一度だけ読む（後方互換）。
- `expand_tools({ names: ["tool", ...] })`：SeatToolHub の組み込みツール。指定したツールの `description` と `inputSchema` を返す。スキーマは MCP バックエンド（`tools/list` の `description`・`inputSchema`）と SeatFs が保持する。
- `new_chat()`：SeatToolHub の組み込みツール。`SessionStore` の chat URL を消し、空の新しいチャットで続ける。同じ効果を、席への入力のいずれかの行頭の `/new` でも起こせる（オーナーや他席が監査を白紙から始めるため。Bot からの DM は先頭に宛名の行が付くので、先頭ではなく行頭で見る）。
- execution へ出す `emit` の形（最初に `{ kind: 'sent' }` を 1 回、ページが開いてログイン済みで最初の文を入れる直前に。execution の受理点で、チャット行にはならない）：`{ kind: 'tool_use', id, name, input }` と `{ kind: 'tool_result', id, output }`。`id` は 1 回の呼び出しごとに一意で、use と result で同じ値。`output` は文字列（画像は貼付した旨の文だけで、画像本体は載せない）。
- 画像：`read_image` などが返した画像は、**その次の 1 回の送信にだけ**貼る。以降のループでは貼り直さない。

### 決まりが変わった時のチャットの入れ替え

起動文脈が Gemini に渡るのは、空のチャットの最初の 1 回だけである。そのため、続きのチャットは、始めた時の決まりのまま答え続ける。

| 項目 | 契約 |
| --- | --- |
| 版 | members の `launchContext` が `text` と同じ組み立てから返す `rulesRevision`（[rules-relaunch.md](../execution/rules-relaunch.md) と同じ値。共通・ユーザー規範とオーナー情報・役職・Bot の静的な層。短期記憶は含まない）。別に `profile.rulesRevision` を呼ばない |
| 受け渡し | `geminiLaunchText`（`src/gemini-web-mount.mjs`、runtime＝モリーの持ち物）は `{ text, rulesRevision }` を返し、`seat-port` は両方を `driver.run`（`launchContext`、`rulesRevision`）へ渡す。mount の変更と gemini-web の変更は同じ main の採用に入れる |
| 記録 | `SessionStore`（分身は `CloneStore`）の `rules`：今のチャットの起動文脈を組み立てた時の `rulesRevision`。起動文脈を付ける時に必ず書く（新規・`/new`・`new_chat`・Rollover・送り直し） |
| 判定 | 配送の先頭だけ。保存した chat URL があり、`rulesRevision` が読めて、`rules` と違う（`rules` が無い古い記録も違うとする） |
| 動作 | `gw-turn-rollover` と同じ：chat URL を捨て、起動文脈と Throughline の引き継ぎを付けた空のチャットで、届いた依頼を送る。fork は毎回空なので関係しない |
| 切らないもの | 走っている turn と、その途中の往復・差し込みは今のチャットのまま。次の配送で入れ替える。配送の無い席は起こさない |
| 出口 | 空のチャットを始めると `rules` が今の版になり、同じ版では繰り返さない。送る前に失敗した配送は保存した値が残り、次の配送がもう一度入れ替える。版が返らない時は入れ替えず、今までどおり送る |

`rules` の無い既存の記録は、この変更が本番に入ったあとの最初の配送で 1 回だけ入れ替わる（会話は Throughline の引き継ぎで続き、古いチャットは Google 側に残る）。

### モデル選択・Task モード・runtimeMode（gw12、オーナー承認済みの設計。実機のオーナープロファイルで確認）

ポート（execution が使い、gemini-web が提供）：`listModels({ botId? })`（`botId` は付けても使わない。オーナープロファイルは 1 つなので、いつも予約した 1 枚のタブで読み、Bot の会話タブには触れない） -> `{ models: [{ id, label, efforts }] }`、`run({ ..., model, reasoningEffort, runtimeMode })`。`config/models.json` も固定の一覧も持たない。

- **画面の変更（gw23、2026-12-15 12:31 JST の実機）**：Google が `/app` のモード選択を変えた。Chat / Task の切替ボタンは無くなり、ピッカー（`button[data-test-id="bard-mode-menu-button"]`）を開くと、項目は `div[role="menuitemradio"][data-test-id^="bard-mode-option-"]`（`aria-checked="true|false"`、`data-mode-id` は無く、`<modeId>` は `data-test-id` の接頭辞の後ろ）になった。項目は `自動モード`（題名が先）と、`説明\n4 Hydrogen` / `4 Neon` / `4 Carbon`（説明が先）。選択中の項目の文字には先頭に `check_small`（アイコンの文字）が付く。gemini-web は両方の形（新：`role="menuitemradio"` + `bard-mode-option-`、旧：`gem-menu-item[data-mode-id]`）を読む。`modelOf` は先頭のアイコン文字を捨て、`N 名前` の形の部分をモデル名とする。`自動モード` はモデルではないので `listModels` / `configure` の対象に数えない（Task モードの 3 モデルだけ）。切替ボタンが無いので `ensureTask` は何もしない（ハイドレーション待ちはピッカーの出現でも終わる）。
- **返信の画面の変更（gw23、同日）**：新しい画面には `model-response` 要素も `.markdown` も無い。返信は `section[data-test-id="model-response"]` で、直下の 1 つ目の `div` が本文、2 つ目の `div` が操作ボタン（`thumb_up` / `thumb_down` / `refresh` / `content_copy` / `more_horiz`）。`SEL.reply` はこの `section` と従来の `.markdown` の両方に当たり、`data-bt-seen` の印も両方に付く。`TEXT_OF` は読む前に、複製の `button` / `[role=button]` / `mat-icon` を取り除く（ボタンのアイコン文字が返信に混ざらない）。
- **画面の事実（旧：Task モード、サインイン済み）**：Chat / Task の切替は `button.gem-segmented-button-action`（文字 `Chat` / `Task`、選択中は `aria-pressed="true"`）。**2026-12-20 16:56 JST の本番では `button[role="tab"]` + `aria-selected`** に変わっていた（状態表 `gw-task-role-tab`）。ピッカーは `button[data-test-id="bard-mode-menu-button"]`、開くと `div[data-test-id="bard-mode-desktop-gem-menu"]` の中に `gem-menu-item[role="menuitemradio"][data-mode-id]`（`data-test-id="bard-mode-option-<modeId>"`、選択中は `aria-checked="true"`）が `4 Hydrogen` / `4 Neon` / `4 Carbon` の 3 つ。項目の文字は `説明 | 4 | Hydrogen` の形。Task モードには `自動モード` も `思考レベル` も無い（Chat モードには両方あるが、gemini-web は使わない）。メニュー外の `button[role="menuitem"]`（アップロード）は項目に数えない。
- **`id` と `label`**：項目の文字を `|` または改行で割り、**先頭の 1 つ（言語ごとの説明文）を捨てた残り**を空白でつないだものが `label`（例 `4 Carbon`。実機の文字は 2 行 `説明\n4 Carbon` で、3 つに割れる形 `説明 | 4 | Carbon` も同じ結果になる）。割った後ろにある `New` / `新機能` のバッジは `label` に入れない。`id` は `label` の小文字・空白を `-` にした slug（`4-carbon`）で、言語に依らない。`data-mode-id` は不透明な値なので外へ出さず、選ぶときの目印にだけ使う。Task モードの `efforts` は常に `[]`。
- **描画待ち（hydration）**：空の `/app` では、入力欄が出てもモード切替とピッカーはまだ描画されていない（実機：`picker: null, segments: []` や、Task に切り替わらず Chat の `自動モード` が一覧に出た）。そこで、空の `/app` を開くときは入力欄に加えてピッカーが出るまで待ち（上限つき）、`Task` 切替の確認とピッカーを開く前にも、それぞれ要素が出るまで待つ（空の `/app` でだけ切替ボタンを待つ。開いたチャットは切り替えられないので待たない）。待っても出ないときだけ、切替は無いものとして進み、ピッカーは `GEMINI_WEB_SELECTOR_BROKEN` にする。モデル一覧（`listModels`、`GET /api/models` の経路）は会話の turn のように待たない：ページの待ちは短く（全体の期限の半分）、入力欄が描画されないときは画面の状態（URL・タイトル・本文の先頭）つきで `GEMINI_WEB_SELECTOR_BROKEN` にし、全体にも期限（30秒）を付けて `GEMINI_WEB_MODELS_TIMEOUT` にする（gw16：本番で 60 秒以上止まった）。送信（`send`）も、開いた直後や切替の直後に入力欄が描画し直されて一瞬無いことがあるため、入力欄が出るまで待ち（上限10秒）、それでも出ないときだけ `GEMINI_WEB_SELECTOR_BROKEN` にする（gw16：再起動直後の最初の turn で実機が失敗した）。
- **`listModels`**：予約した 1 枚のタブ（Bot の会話タブではない）を `acquire` し、`/app` を開いて、ログイン切れなら `GEMINI_WEB_AUTH_REQUIRED`。Task を選び、ピッカーを開いて項目を読み、閉じる。読めなければ `GEMINI_WEB_SELECTOR_BROKEN`。キャッシュは持たない（キロのカタログが 60 秒持つ）。
- **`run` の設定（Configuring）**：チャットを開いたあと最初の送信の前（Rollover・`new_chat` で開き直したあとも）に、(1) 毎回、Task が選択中でなければ `Task` を押す（切替ボタンが無い＝開いたチャットは切り替えられないので、そのまま進む）。`model` が来たときは続けて (2) ピッカーを開き、`id` が一致する項目が `aria-checked` でなければ押し、ピッカーの選択が変わったことを読み直す、(3) 指定のモデルが上限中・項目に無い・選べないときは、警告 1 行を `console.warn` に出してメニューを閉じ、失敗にする（下の「上限とモデルの守り」）。`reasoningEffort` がそのモデルの `efforts` に無いだけのときは、警告のみで進める（Task モードに思考レベルは無く、守るものが無い。gw56）。`model` が来ないときは、ピッカーに触れない（`reasoningEffort` だけが来たときは、いま選択中のモデルの `efforts` で確かめる）。項目の文字は `|` または改行で割る（画面の文字の区切りは実機で未確認のため、どちらでも読めるようにする）。押す操作は CDP の本物のマウス入力で行い、確認で変わっていなければページ内の `click()` を 1 回試す。
- **`runtimeMode`**：gemini-web が動かすのは **`turbo`（既定）だけ**で、全ツールをそのまま実行する（Ratchet と `bug-cause-lock` は従来どおり働く）。承認を待つ `supervised` は作らない。`supervised` が来たときは、変更を伴うツール（`SeatFs` の `bash` / `write_file` / `edit_file`、および MCP の `readOnlyHint` が無いツール）が 1 つでも 1 回の応答に入っていれば、その応答のツールを**1 つも実行せず** `GEMINI_WEB_APPROVAL_UNAVAILABLE` でターンを失敗させる（`turbo` として黙って実行しない。多重の防御として残す）。読み取りだけのツール（`list_dir` / `find_files` / `grep` / `read_file` / `read_image` / `expand_tools` / `new_chat`）は実行する。

### 上限とモデルの守り（gw73、オーナー指示）

守るもの：**指定と違うモデルでの実行**（監査席が Carbon の上限中に黙って Helium で走る）。`model` の無い turn は何も調べない。

ポートの失敗（`run` が投げる `Error`。`seat-port` はそのまま execution へ渡す。イベントは増やさない）：

| `code` | フィールド | 条件 |
| --- | --- | --- |
| `GEMINI_WEB_RATE_LIMITED` | `model`（要求した id）、`resetAt`（未来の ISO 8601 か `null`）、`notice`（画面の上限の文か `null`） | 下の `gw-pick-limited` / `gw-pick-limited-unknown`（押した後の読み直しで上限が出た場合を含む） |
| `GEMINI_WEB_MODEL_UNAVAILABLE` | `model` | 指定のモデルが項目に無く、上限の表示も無い（`gw-pick-unavailable`） |
| `GEMINI_WEB_SELECTOR_BROKEN` | `model` | 押し直しても選ばれず、上限の表示も無い（`gw-pick-readback`。上限とは扱わない） |

- **`sent` との前後**：この turn の `{ kind: 'sent' }` より前に投げたら、何も入力していない（execution は同じ依頼を代わりの実行先へ回してよい）。後なら道具が動いた可能性があるので、送り直さない。
- **`resetAt`**：上限の文 `上限は [M月D日 ]H:MMにリセットされます` を、**ブラウザの時間帯**で読む（ページ内の `new Date(...)`。実機 2026-12-20 17:01 JST の画面が「12月20日 8:31」で、UTC 表示だった）。年は今の年（1 日より前になるなら翌年）、日付が無ければ今日（1 分より前に過ぎていれば明日。1 分以内の過ぎは `null`）。読めない形や過去の時刻は `null`。英語の上限の文（`limit … reset …`）も上限と扱い、`resetAt` は `null`。
- **出口**：gemini-web は上限の状態を持たない。どの turn もピッカーを読み直すので、上限が解ければその turn は通る。`resetAt`（`null` なら冷却時間）まで別の実行先を使うのは execution の持ち物。
- **turn の途中**：続きの往復（`CAP_CONTINUE`）を送る前にも `configure` を呼び直す。ここで上の失敗になり、前の往復の返信があれば、それまでの往復の返信をつないで「（Gemini の <model> で続きを実行できなかったため、ここまでの返信です。）」を足し `done` で返す（次の turn が `sent` の前に失敗する）。返信が無ければそのまま投げる。
- shortcut: 1 回の生成の途中や道具ループの往復の間に上限に達した場合は見ない。実機で黙った切り替えが見えたら、返信後の読み直しを足す。

### Throughline との引き継ぎ（gw75、オーナー指示 2026-12-24。gw15c の「Throughline を使わない」を置き換える）

Web の席には CLI のフックが無いので、gemini-web が自分で書き、自分で読む。使うのは Throughline の公開 CLI（`turn-ingest` は 0.26.0 から。契約は Throughline の `docs/architecture/turn-ingest.md`）だけで、どちらも runtime の共通 Throughline runner（[契約](../runtime/container-update-bundled.md#throughline-run-by-the-server-bughub-abf1b020a986-r6)：server 自身の実体を席ユーザー・設置 root・`environment: 'base'` で起こす。Bot の `PATH` と `environment/env.sh` は使わない）で 10 秒の期限つきで呼ぶ。`projectPath` / `--project` は席の project（代わりの CLI 席と同じ）。

```mermaid
flowchart LR
  GW["gemini-web driver"] -->|"turn-ingest --json（stdin: turn_ingest.v1）"| TL["Throughline DB"]
  TL -->|"handoff-context --sessions recent"| GW
  TL --> CLI["代わりの CLI 席（フォールバック）"]
  CLI -->|"Throughline のフック"| TL
  GW <-->|"outbox / ingested"| SS["session.json"]
  Rows["BellTeam の会話（summary）"] -.->|"Throughline が空・失敗のとき"| GW
```

- **書く**：fork でない turn が返信を返すたびに、`{ threadId: chat URL の chatId, turnNumber: SessionStore の turns（保存され、増えるだけ）, user: 届いた依頼の本文（`/new` を除く。起動文脈・引き継ぎは含めない）, assistant: 返信, completedAt }` を `outbox` に積み、古い順に 1 件ずつ送る（最初の一時的な失敗で止める）。上限で続きを実行できなかった返信も積む。`/new` を除くと本文が空なら `user` は `(attachment)`（画像あり）か `/new`。停止・失敗した turn、断り文の通知、chatId の無いチャットは積まない。
- **結果**：`ready` なら外して `ingested = threadId`。`E_TURN_INPUT` / `E_TURN_CONFLICT` / `E_TURN_PROJECT` は送り直しても通らないので、警告 1 行を出して外す。それ以外（`E_TURN_STORE`、起動失敗、期限切れ、0.25.0 の「知らないコマンド」）は残し、次の turn の始め（文脈を読む前）と終わりに送り直す。捨てるのは stderr が `turn_ingest.v1` の上の 3 コードの時だけ。`outbox` は新しい 20 件まで（shortcut: 長く止まると古い分を失う）。どの失敗も配送は失敗にしない。`reset(botId)` は `outbox` と `turns` を残し、`ingested` / `bridgedFrom` は消す。
- **読む（新しいチャット）**：6 つの入り口の `summary(botId)` は `handoff-context --project <project> --json --disclosure silent --sessions recent` の `context`。空か失敗なら、親が渡す BellTeam の会話の要約（いまの `summary`）を使う。
- **読む（フォールバックからの復帰）**：保存したチャットを開き直したとき、`ingested` がその chatId で `outbox` が空なのに、`handoff-context` の `sessionId` が `gemini-web:<chatId>` でなければ、別の実行先がそのあと働いている。`context` を依頼の前に 1 回付ける。execution からの合図は要らない。付けた依頼が貼られる時に `bridgedFrom = <sessionId>@<lastTurnAt>` を保存し、同じ値なら付けない（記録できる返信で `ready` になれば消す）。空のチャットへ入れ替える時は、付けた文脈を外して元の依頼から組み直す。
- fork（`ask_readonly`）は書かない。

## 4. 状態遷移図（G5）

状態の持ち主：

| 状態 | 持ち主 | 置き場所 |
| --- | --- | --- |
| タブ表 Map<botId, targetId>、CDP 接続 | browser | メモリ（本体再起動で消える。孤児タブは既存のスロット掃除が閉じる） |
| botId ごとの chat URL・使用量（文字数・通算の往復数 `turns`・今のチャットの往復数 `chatTurns`）・今のチャットの決まりの版 `rules` | gemini-web `SessionStore` | 席の project 内 `<botProject>/.gemini-web/session.json`（席ごとに 1 ファイル）。読み書きは runtime `seat-process`（席ユーザー）で行い、本体プロセスは触らない |
| fork の停止の鍵・タブ | gemini-web `driver`（`stops` は fork では `sessionName` 鍵）・`browser`（`acquireFork` のタブ） | メモリのみ。`SessionStore` には何も書かない。終われば `finally` で消える |
| 分身の記録（chat URL・`rules`・`addendum`・`task`・`recent`） | gemini-web `CloneStore` | `<cloneDir>/.gemini-web/session.json`。本体再起動で残り、`stop` で消える |
| 走っている分身の turn（`sessionName` ごと。BUSY と停止を決める） | gemini-web `seat-port` | メモリのみ。最初の await の前に登録し、turn の終わりで消える |
| Google ログイン状態 | Google（Chromium の cookie） | gemini-web は読むだけ。`ready` として公開 |
| 待機中の turn | execution の永続レシート（`cli-not-installed.md` と同じ列） | execution |
| 前面 UI ロック（1 つ、全タブで共有） | gemini-web（`createForegroundLock`） | メモリ。前面で行う短い CDP 入力の区間（`Page.bringToFront` + マウス・キー入力）だけを 1 つずつにする。turn の数は制限しない |

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Preparing: run(turn)（seat-port が起動文脈と画像を読む。driver にはまだ turn が無い）
  Preparing --> Acquiring: driver.run（停止の信号が立っていない。席ごとに専用タブで、同時に何本でも動く）
  Preparing --> Idle: stop（driver.run を呼ばずに ABORT_ERR。何も送らず保存しない）
  Acquiring --> AwaitingLogin: ログインページへ遷移を検知
  Acquiring --> Configuring: タブ確保・チャット URL 復元
  Configuring --> Sending: Task モード + モデル選択済み（model が無ければ Task だけ）
  Configuring --> Failed: 指定のモデルが上限中・項目に無い・選べない（何も貼らない）
  Failed --> Idle: 状態を残さない（次の turn がピッカーを読み直す）
  AwaitingLogin --> Acquiring: watch が ready を通知（オーナーがログイン）
  AwaitingLogin --> Acquiring: 自動ログイン成功（停止の信号が立っていない）
  AwaitingLogin --> Idle: stop（自動ログインの前なら始めずに ABORT_ERR。実行中なら終了を待って ABORT_ERR。開き直さず、オーナーのログイン画面も開かない）
  Sending --> Waiting: 入力・送信
  Waiting --> ToolRun: 応答に mcp_call
  ToolRun --> Sending: ツール結果を返信
  Waiting --> Failed: supervised で承認の関数が無いまま変更を伴うツール（APPROVAL_UNAVAILABLE、何も実行しない）
  Waiting --> Rollover: 長すぎるチャット
  Waiting --> NewChat: new_chat ツール
  Idle --> NewChat: 入力の行頭の /new
  Idle --> Rollover: 次の配送の先頭で、保存したチャットの決まりの版が今と違う（gw-turn-rules）
  Idle --> Rollover: 次の配送の先頭で chatTurns が 20 以上（gw-turn-rollover）
  NewChat --> Sending: chat URL を消し、空のチャット + 起動文脈 + `summary(botId)` で開始
  Rollover --> Sending: 新チャット + 起動文脈 + `summary(botId)` で再開
  Waiting --> Done: 最終回答
  Waiting --> Failed: SELECTOR_BROKEN / TAB_GONE の再取得も失敗
  Sending --> Stopping: stop
  Waiting --> Stopping: stop
  ToolRun --> Stopping: stop
  Stopping --> Idle: 停止ボタン + 未開始ツール破棄 + 実行中の SeatFs コマンドを中止（MCP ツールは完了待ち）
  Done --> Idle
  Failed --> Idle
```

- **ログイン切れ（`GEMINI_WEB_AUTH_REQUIRED`）**：turn を止めて捨てない。`cli-not-installed.md` と同じ「待つ・知らせる・続ける」にする。
  0. **自動の再ログイン（gw41、オーナー承認 Option A）**：席の入口は任意の `ensureGoogleLogin({ botId }): Promise<{ ok, reason }>`（`browser-gemini-tab` が渡す。`botId` はその席の ID。成功の理由は `logged_in` / `already_signed_in`、それ以外は `ok: false`。無ければ使わない）を受ける。`run` が `awaiting_login` になったら、オーナーへ渡す前に **ログイン切れ 1 回につき最大 1 回だけ** `ensureGoogleLogin()` を呼ぶ（ループしない）。`ok: true` なら同じ turn をもう一度開き直して続ける（`GEMINI_WEB_AUTH_REQUIRED` も配達失敗も出ない）。`ok: false`（`totp_required` / `captcha_or_human_required` / `credentials_unavailable` / `failed`）、例外、または関数が無いときは、下の 1. へ進む。**試行済みの印は自分で消える**（gw45、2026-12-18、`guards.self-exit`）：**`listModels` の自動ログインは 30 秒の中で待つ**（gw63→gw64、2026-12-19：`GET /api/models` が自動ログイン待ちで 32〜125 秒かかった。原因は自動ログインではなく、タブ作成の詰まり〔閉じたソケット、#4551 で修正〕だった。一覧は 30 秒の予算 1 つ（`listBudgetMs`）で答える。`awaiting_login` なら、予約タブの自動ログインを 1 本だけ始め〔実行中は新しく始めない〕、同じ 30 秒の中で待つ。通れば残り時間で読み直し、最初の呼び出しがモデルを返す。30 秒を過ぎたら `GEMINI_WEB_AUTH_REQUIRED` を返し、ログインは背景で続く。ログインの実行中に来た呼び出しは、そのログインを残り時間の範囲で待つだけで、タブには触らない〔`driver.listModels` の `Page.navigate` が `accounts.google.com` の入力中のタブを引き戻すため〕。自動ログインが失敗した・使えない・冷却中のときだけ、オーナーのログイン画面を開く）。印は席ごと（`botId` が鍵。`listModels` の予約タブ `gemini-web-models` もその 1 つ）で、別の席の試行・成功・`loginDone` が自分の印を作ったり消したりすることはない（gw67、2026-12-19 21:13Z：全席で 1 つの印だったため、Ingrid の 13 秒前の試行がミランダの冷えたタブの自動ログインを飛ばし、配送が `GEMINI_WEB_AUTH_REQUIRED` で落ちた。席ごとに別の Chromium プロファイルを持つので、各席が自分で試す必要がある）。一覧の失敗が席の turn の自動ログインを止めることもない。各印は、(1) ログインが通った（`awaiting_login` でない結果が出た、または `loginDone`）、(2) `waitLogin` が解決または拒否された（オーナーが済ませた、またはタブが無くなった）、(3) 冷却時間 `retryAfterMs`（既定 60 秒）が過ぎた、のどれかで消える。守るのは、人の操作が要る失敗のまま Google のログインを連続で叩かないことだけで、サーバー再起動まで席が締め出されることはない（実機 2026-12-18 00:32Z〜01:01Z：失敗した `listModels` の印で、29 分後の Eternity の turn が 0ms で自動ログインを飛ばした。gw64 でも `listModels` の印は turn の印と別のまま）。`ensureGoogleLogin` が `ok` でないとき、理由の列挙値だけを `console.warn('[gemini-web] google auto-login:', reason)` に出す（`reason` が無ければ `failed`、例外なら `threw`。秘密・URL・本文は出さない）。
  1. gemini-web は `ready()` を `{ state: 'login_required', notice }` にし、`requestOwnerLogin({botId})` でオーナーへ右ペインを開く。
  2. execution は N2 と同じく `BOT_AWAITING_USER`（reason `GEMINI_WEB_LOGIN`）で turn を永続レシートに残す。
  3. オーナーがログインすると、ドライバがタブの URL 変化を見て `watch` を `ready` で発火し、execution が既存の queue edge で turn を流し直す。待ち続ける期限は設けない。
- **サイドカー・本体の再起動（ループ途中）**：タブ表は消えるが chat URL は `SessionStore` に残る。turn は execution の永続レシートが未完了のまま残るので、再起動後に流し直す。ドライバは `acquire` → chat URL を開き直し、同じ turn を再送する。`shortcut: 再起動前に実行済みのツール（sendmessage 等）は再実行され得る、実害が出たら tool call id の記録を足す`。
- **driver の外で届いた停止（本体と fork）**：`driver.stop` が止められるのは登録済みの turn だけなので、`seat-port.run` は `signal` を正本にする。`driver.run` を呼ぶ直前（起動文脈と画像の読み込み後、自動ログイン後の呼び直しを含む）と、自動ログインを始める直前と、そこから戻った直後に `signal.aborted` を見て、立っていれば `ABORT_ERR` で終わる。確認と `driver.run` の登録の間に await は無いので、それ以後の停止は `signal` の listener から `driver.stop` に届く。分身は同じことを自分の記録（`seat-port` の entry）で行う。listener の `driver.stop` の失敗はその場で受ける（abort の listener が返した失敗は未捕捉例外になり、Body 全体が落ちる。実行役の停止は自分の `port.stop` で同じ失敗を受け取る）。
- **停止ボタン（ループ途中、gw49）**：`stop` を受けたら、実行中の turn の停止の信号を立て（`open` / `configure` / `send` / `awaitReply` の待ちはすぐ `GEMINI_WEB_STOPPED` で終わり、`run` は `{ state: 'stopped' }` を返す）、Gemini の停止ボタンを押し、始めていないツール呼び出しを捨て、実行中の SeatFs のコマンド（bash など）は seat-process の中止の合図で止める。実行中の MCP ツール呼び出しは完了を待つ。結果は返信せず Idle へ。
- **新しいスレッドの引き継ぎ（どの入り口でも同じ）**：新しいチャットを始める 6 つの入り口（初回、保存した URL が空の `/app` に落ちた、`SessionStore` の使用量が上限を超えた・Gemini が長さを理由に応答を拒んだ・今のチャットが 20 往復に達した Rollover〔保存した URL も捨てる〕、行頭の `/new`、`new_chat` ツール、再開したチャットの最初の送信が許可カード・固まった生成で止まった貼る前の入れ替え〔gw69〕）は、すべて同じ最初のプロンプト（起動文脈（members の `launchContext`。短期記憶は空で渡す）+ Compact 目録 + `summary(botId)`）で始める。`/new` だけ要約を省く、といった差は付けない。`summary(botId)` の中身は「Throughline との引き継ぎ」。上限値は実装時に実測して決める。
- **明示のリセット（`reset(botId)`）**：ドライバと `seat-port` が持つ、親だけが呼ぶ入口（`listModels` と同じく `exactPort` には載せず、execution は呼ばない）。`stop(botId)` で走っている turn を止め、その turn が終わるのを待ってから、`session.json` の `chatUrl`・`chars`・`chatTurns` を消す（`turns` と `outbox` は残す）。次の turn は空のチャットを起動文脈 + `summary(botId)` で始める。`restart_session` の明示の再起動だけが使い、本体の再起動のあとの再開（保存した chat URL を開き直す）やモデルの変更には影響しない。
- **画像の入口（`images`、g0e）**：`seat-port.run` の `images` は、`{ data, mime }`（`data` は base64、`mime` は `image/png` / `image/jpeg` / `image/webp`）か、従来のファイルのパス文字列。`{ data, mime }` はそのままドライバへ渡す（呼び出し側は席のユーザー `uid` で書いた一時ファイルを `seat-port` が別の `uid` で読めず、全部の画像送信が `EACCES` になった。実機 2026-12-18 09:51Z）。パス文字列は従来どおり `readFile` して `{ data, mime: 'image/png' }` にする。`gemini-page.send` は `images` に `{ data, mime }` と、従来の base64 文字列（`image/png` 扱い）のどちらも受け、貼る `File` の型と拡張子を `mime` に合わせる（`image/png` → `image-N.png`、`image/jpeg` → `image-N.jpg`、`image/webp` → `image-N.webp`。ほかの `mime` は `image/png`。`N` は貼る順の 1 から。同じ名前の複数枚は Gemini の添付欄で 1 枚にまとまった。base64 は最初から大きさを決めた配列へ展開し、Send ボタンを待つ回数は 50 回（10 秒）に 1 枚ごと 30 回（6 秒）を足す。10 枚で 60 秒。状態の遷移は変わらない）。状態の遷移は変わらない（状態表の変更なし）。
- **添付ファイルの入口（`files`、gw-attach）**：画像でない添付は `seat-port.run` の `files: [{ name, mime, size, data }]`（`data` は base64 の中身）で受ける。本体と分身が同じ形。パスは受け取らない（実行役の一時ファイルは 0600 で、ポートの `uid` では読めない。画像の g0e と同じ）。`steer` はファイルを持たない（実行役がターンの終わりを待つ）。
  - ドライバは画像と同じく、そのターンの応答を求める送信（分割送信では最後のパート）に一度だけ付ける。
  - `gemini-page.send` はスレッドが空いた後、本文を入れる前に、`+`（`aria-label` に「アップロード / Upload」）のメニューの「ファイルをアップロード / Upload files」を押す。入力欄の `input[type=file]` は DOM に無いので、その間だけ `HTMLInputElement.prototype.click` を差し替えて受け取り、OS の選択画面を開かせず、`data` から作った `File` を `input.files` に入れて `change` を送る（終わったら `click` は元に戻す）。`multiple` でない入力は 1 件ずつ。札は、ファイル名を `aria-label` に含む新しい要素（削除ボタン）で、上限つきで待つ。CDP の追加の口もディスクの一時ファイルも使わない。
  - ファイル名は信用しない：改行と制御文字は空白にし、200 字まで、空なら `file`。同じ名前は `名前 (2).拡張子` にする（g0e と同じく、Gemini は同じ名前を 1 枚にまとめる）。
  - 初回のアップロードで出る利用規約の確認画面は「同意する」を押さない（オーナーの判断）。「キャンセル」して、添付できなかった扱いにする。
  - アップロード中は送信ボタンが押せないので、待つ回数を 1 件につき 150 回（30 秒）足す。本文が空なら `(attachment)` を入れる（空の入力欄では送信を確かめられない）。
  - 添付できなかった時（項目や入力が見つからない、札が出ない）は、ターンを止めずに送る。本文の末尾へ `（添付ファイル「<名前>」は、この画面に添付できませんでした。中身は読めていません）` を足し、`console.warn` を 1 回出す。実行役の文は「添付されています」と言うので、この 1 行がないとモデルが読んだふりをする。`data` の無い要素も同じ扱い。状態の遷移は変わらない。
  - 実機で確かめたこと（2026-12-31、ログイン済みの一時チャット）：「ファイルをアップロード」の選択画面から渡した `.txt` は添付欄に札が出て、Gemini が中の語を答えた。未確認：ページ内から `input.files` を入れる方法と、テキスト以外の形式（配備後の実機で確かめる）。合成の貼り付けは `.txt` を受け取らない（gw10）。
- **送信の確認（`send`）**：送信が実際に Gemini へ届いたことを確かめる（gw10n：2 ターン目で `send()` が空の入力欄に対し 1.7 秒で `ok` を返し、新しい応答が始まらないまま待った。実機の警告行 `{count:3, baseline:3, busy:false}` が根拠）。(1) 貼り付け後に入力欄が空なら `execCommand('insertText')` で本文を入れ直す。(2) 送信したあと、入力欄が空になるまで最大 5 秒待つ（停止ボタンが見えるだけでは送信済みとしない：残った停止ボタンが、送れていない送信を成功に見せた、gw49）。空にならなければ `GEMINI_WEB_SELECTOR_BROKEN: send not submitted {…}` で失敗し、空振りの待ちに入らない。
- **送信は入力欄の Enter で行う（実機の CDP プローブで確認済み、gw10p）**：2 ターン目の実機の記録（`probe-gemini-turn2.mjs`、sidecar ソケット経由）。貼り付けは入力欄に入り（`len: 31`、`hasFocus: true`）、見える有効な `Send message` ボタンも現れる（`disabled: false`、`topInsideSend: true`）。しかし、そのボタンへの本物の CDP マウス入力（`mouseMoved` + `mousePressed` + `mouseReleased`）でも送信されない（`len: 31`、`stop: false`）。一方、入力欄をクリックしてから CDP `Input.dispatchKeyEvent` の `keyDown`（`key`/`code: Enter`、`windowsVirtualKeyCode: 13`、`nativeVirtualKeyCode: 13`、`text: '\r'`）と `keyUp` を送ると、すぐ送信される（`len: 0`、`stop: true`）。gw10o が失敗したのは、`rawKeyDown` に `text: '\r'` と `nativeVirtualKeyCode` が無く、入力欄もクリックしていなかったため。`send()` は、`Page.bringToFront`、入力欄の中心のクリック、`keyDown` + `keyUp` の順で送るのを主経路にする（`src/browser/drivers.mjs` のキー入力と同じ形）。
- **送信ボタンの押下は二番手**：主経路で入力欄が空にならなければ、見えていて（幅・高さが正、`offsetParent` あり）有効な（`disabled` / `aria-disabled` / クラス名の `disabled` でない）`SEL.send` ボタンの中心を CDP のマウス入力（`mouseMoved` + `mousePressed` + `mouseReleased`）で押す。`Input.*` が使えない CDP ハンドルでは、ページ内の `click()` に戻す（`shortcut: Input.* の無いハンドルでは合成クリックで、効かない可能性がある。そのようなハンドルは今は無い`）。単一タブの CDP ハンドルは `Target.*` だけを拒否するので `Input.*` は通る（`src/browser/drivers.mjs` の `cdpForTarget`）。それでも送れなければ、失敗の前に `console.warn('gemini-web: send not submitted', {mouseErr, keyErr, prep, topEl, inputText, bodyTail})` を 1 回、切り詰めずに出し（`topEl` はボタン中心の `elementFromPoint` の `outerHTML` 先頭 160 字、`bodyTail` はページ本文の末尾 300 字）、`send not submitted {…}` で失敗する。
- **新しい応答の見分け（E4）**：`send()` が、送信前にある応答ノードすべてに `data-bt-seen="1"` を付ける。`awaitReply()` は `:not([data-bt-seen])` の応答ノードだけを読む。ノード数の差（baseline）は使わない（描画の間引きでずれ、前のターンの応答を読むため）。未読のノードが現れたとき、または停止ボタンが現れた（生成が始まった）ときを、新しい応答が始まったと見る（実機でも、送信直後に `stop: true` になる）。新しい応答が見えないまま 60 秒たつと、`console.warn` で `{ count, busy, href, lastTextLen }` を 1 回出し、timeout のエラーにも同じ状態を入れる。
- **確定の条件（E1・E3）**：確定するのは、未読の応答ノードの本文が `trim()` で空でなく、`settleMs` 変わらなかったときだけ。空の本文では確定しない（Task モードの途中経過は `.markdown` を使わないため、停止ボタンが一瞬消えると空文字を完了とみなしていた）。空の間は待ち続け、上限は `replyTimeoutMs` だけにする（gw30：コネクタの許可カード「…の使用を許可しますか？／今回のみ許可／常に許可」が出ると、人が押すまで生成中のままなので、`awaitReply` はすぐ `GEMINI_WEB_CONNECTOR_CONSENT` で失敗する（gw47：押せる `常に許可` / `Always allow` だけ自動で押す。下の表）。答えのない許可カードがページに残ったまま送らない（gw43、オーナー承認 2026-12-17 14:20 JST、案 b：チャットの自動切替は無し。自動の「常に許可」は gw47 で再採用した）：`send` は貼る前に、見えて有効な許可ボタン（`今回のみ許可` / `常に許可`）を探し、あれば、gw47 の表のとおり自動で許可してから送る（許可できなければカードの文言を付けて、何も送らずに `GEMINI_WEB_CONNECTOR_CONSENT` で失敗する）。カードが残ったスレッドへ送ると、Gemini は未解決の道具呼び出しのまま定型の断り文を返し、配達は「成功」に見えて何も実行されない（実機 2026-12-17：Enikk のチャット b4c8444b717a4018、`sendmessage` のカードが未回答のまま 2 回の催促に断り文）。カードはオーナーが押せば消えるので、その後の送信は通る（自己復帰）。gw40 の「履歴のカードに印を付けて無視する」は廃止した（印は返信ノードにだけ付ける）。`awaitReply` は、見えて有効な許可ボタンが出た時点で、gw47 の表のとおり自動で許可する（許可できなければ失敗する、gw30）。`send` は貼る前に入力欄を全選択削除し、失敗した送信の残りが次の本文に混ざらないようにする。上限の数え始めは最後に進みがあった時刻（gw49：進み = 応答ノード数・返信の本文の長さ・`model-thoughts` の長さの変化、または自動許可の押下。停止ボタンが見えているだけでは数え直さない）。本物の長い思考は `model-thoughts` が増え続けるので打ち切られず、固まったページに残った停止ボタンは `replyTimeoutMs` で終わる。上限で打ち切ると次の送信が停止ボタンに当たって送信ボタンを見失うので、残った停止ボタンは下の表のとおり片付ける）（gw21：遅いモデル 4-carbon は、停止ボタンが無いまま空の `.markdown` を出して処理する。30 秒の `emptyMs` で打ち切ると、健全な生成を失敗にした。ページ内にエラーを示す目印は見つかっていないので、早期失敗は置かない）。生成中の判定（`busy`）は、停止ボタンに加え `[aria-busy="true"]` も見る（実機の 4-carbon の生成中で確認）。`.processing-state-visible` は見ない：完了済みの返信ノードに付いたまま残り（実機の待機中のチャットで 10 個）、常に生成中と判定して返信が確定しなくなる（gw22）。
- **生成中の判定は返信ノードに絞る（gw25）**：`busy` をページ全体で見ると、見えない停止ボタンや、無関係な `aria-busy="true"`（読み込み中の一覧など）が残っているだけで、完了した返信が確定せず 10 分待った（実機：返信は完了し `thumb_up` などが見えているのに `busy: true`）。`busy` は、(1) **見えている**停止ボタン（幅・高さが正で `visibility` が `hidden` でない）、または (2) 未読の返信ノード自身・その子孫・その祖先の `aria-busy="true"`、のどれかだけとする。さらに、未読の返信ノードの中に `thumb_up` ボタン（完了後にだけ出る操作列）があれば、その返信は完了とみなし、`aria-busy` は無視する。このとき停止ボタンが見えたままなら残り物（ghost）で、本文が `settleMs` 変わらなければ `awaitReply` は停止ボタンを 1 回押して本文を返す（gw49、実機 2026-12-18：返信は完了し `thumb_up` あり・`aria-busy` なしなのに停止ボタンが 25 分残った）。
- **待ちの途中のログアウト（E2）**：`awaitReply()` は、`accounts.google.com` への遷移に加え、ログイン切れの検知と同じ未ログイン判定（`/app` の Sign in）でも `''` を返し、ドライバが `awaiting_login` にする。gw10m の「古い応答ノードが描画から外れる」という仮説は、この診断の行（`count` が `baseline` のまま `busy: false`）で否定された。実際の原因は、送信されていなかったこと（gw10n、gw10p）。
- **チャット URL の保存**：Gemini は送信後に SPA の `pushState` で `/app/<chatId>` へ移るので、応答完了のたびに `location.href` を読み直す。ルート `/app`（`<chatId>` なし）は空のチャットを開くだけなので保存せず `chatUrl: null` とし、次のターンは起動文脈（preamble）を付けて始める。
- **保存したチャットを開く（`open(url)`）**：タブがすでに同じ `/app/<chatId>` にあり入力欄があるときは `Page.navigate` しない（再読込は描画中のチャットを空の `/app` に落とすことがある）。開いた結果の URL の `<chatId>` が保存した URL と同じときだけ「再開」とし、違う（空の `/app` に落ちた）ときは保存した `chatUrl` を捨てて新規扱いにするので、起動文脈（preamble）を付け直して送る。
- **長いメッセージ（分割送信）**：Gemini の入力欄は長い貼り付けの末尾を落とし、合成した貼り付けでは `.txt` ファイルも受け取らない（gw10 実機：37,817 字の初回プロンプトが届かなかった）。そこでドライバは、1 回の送信が `MAX_PASTE_CHARS`（15,000 字）を超えるとき、行の切れ目で分けた複数のパートを**同じチャットに順に**送る。最後以外のパートには、普通の文の見出し（`This is part i of N of one long message. Please do not answer yet, just say OK.`）を付け、応答（`OK`）を待って捨てる。最後のパートには `This is the last part, part N of N. The message is complete, so please answer it now.` の見出しを付け、その応答を通常の応答として扱う（ツール呼び出しの解析もこの応答に対して行う）。画像は最後のパートに付ける。途中で停止されたら残りのパートは送らない。`shortcut: 15,000 字は推定、gw10 の実機で上限を測って置き換える`。
- **送信ボタンのポーリング**：`SEL.send` は固定待ちではなく、現れて有効になるまで最大 10 秒ポーリングし、現れなければ `GEMINI_WEB_SELECTOR_BROKEN`。
- **ログイン後の待ち（`waitLogin`、gw24）**：オーナーがログインしたあと、Google はタブを `myaccount.google.com/security-checkup?continue=…gemini.google.com…` のような中間ページへ移すことがある。そこは `/app` でもサインイン画面でもないので、`loginRequired()` を見張るだけでは待ちが終わらず、席は `login_required` に残っていた。`page.waitLogin()` が、一定の間隔でタブを見て、(1) `accounts.google.com`（サインイン・2 段階認証）は触らない、(2) それ以外の `*.google.com`（中間ページ）は `https://gemini.google.com/app` へ戻す、(3) `gemini.google.com` で未ログインのままなら `reloadMs`（既定 20 秒）ごとに 1 回再読込する（ログイン済みの cookie を取り込む）、(4) 未ログインでなくなったら終わる。Google 以外のホスト（会社の SSO など）は、サインインの途中かもしれないので触らない。`assemble` は自前のループを持たず `page.waitLogin()` を呼ぶ。
- **ログイン切れの検知**：`accounts.google.com` への遷移に加え、`gemini.google.com` の未ログイン画面も `GEMINI_WEB_AUTH_REQUIRED` にする。未ログインの `/app` は入力欄と Chat/Task 切替を描画したまま「Sign in」を並べる（実機の DOM で確認）ので、入力欄の有無では判定しない。`accounts.google.com` へのリンク、または表示が `Sign in` / `ログイン` だけのリンク・ボタンがあれば未ログインとする。`open()`・`loginRequired()` が同じ判定を使い、Task を押す前（`configure` / `listModels` の前）に `awaiting_login` を返す。万一 `configure` が `GEMINI_WEB_SELECTOR_BROKEN` で失敗しても、再判定で未ログインなら `awaiting_login` を返す（未ログインで Task を押すとランディングへ遷移して切替が消えるため）。
- **復元したチャットの描画待ち**：`readyState` が complete でも Angular はまだ描画していない。入力欄が現れ、既存の応答数が `settleMs` 変わらなくなるまで待ってから送る（古い応答を新しい応答と取り違えない）。応答の取得は Thinking モデルの `model-thoughts` を除き、最終回答だけを読む。
- **UI 変更（`GEMINI_WEB_SELECTOR_BROKEN`）**：空応答や無限待機にせず Failed とし、BugHub 提出と execution への失敗返却（既存の失敗経路）にする。

### コネクタ許可カードの検出と自動許可（gw46・gw47：日本語と英語）

許可ボタンは、見えて有効な `button` のうち、`innerText` を `trim()` した全体が次のどれかに一致するもの（大文字小文字は無視）。`今回のみ許可` / `常に許可` / `Allow once` / `Always allow`。拒否側（`許可しない` / `Don't allow`）は数えず、決して押さない。加えて、`data-test-id="confirmation-primary-button-0"` の見えて有効なボタンも許可ボタンとして数える。実機 2026-12-27：BellTeam の `request_decision` のような慎重な操作は `data-card-style="draftApproval"` のカード（`許可しない` / `許可する`、`常に許可` なし）になり、文言だけの検出では見落として、カードの文章が返信として会話に出ていた。このうち自動で押すのは BellTeam 自身のカードだけ（下の自動許可）で、ほかのコネクタのカードは `GEMINI_WEB_CONNECTOR_CONSENT` で失敗する。回答済みのカードはボタンが `disabled` なので数えない。検出は `CONSENT_ALL` 1 か所で、`send` と `awaitReply` が同じ式（`CONSENT_OF`）を使う。

自動許可（gw47、オーナー承認 2026-12-18 15:25 JST `K-V8SEGH`：前回中止した「自動の常に許可」を再採用。Gemini Web は、ツールを「許可」にしてあっても確認カードを出す）：押すのは、見えて有効な `常に許可` / `Always allow` と、BellTeam 自身の `draftApproval` カードの `許可する` / `Allow`（オーナー承認 2026-12-27 20:33 JST `K-DFC5SH`。Gemini の確認は毎回飛ぶ。英語の文言は実機で未確認）だけ。後者は、`data-test-id="confirmation-primary-button-0"` で、`data-card-style="draftApproval"` の確認カード内にあり、カードの見出し（本文と詳細の外にある最初の `h3`）が `Bellteam Mcp`（`CONNECTOR_NAME`）と完全に一致する場合に限る。ボタンを `scrollIntoView` で画面内に入れ、`foreground` の中で CDP の実マウス（`isTrusted: true`）で押す。`今回のみ許可` / `Allow once` しか無いカードは押さない（自動許可の対象外）。押すたびに `[gemini-web] connector consent auto-allow` を 1 行出す。1 つの turn で押す回数に上限は置かない（gw68：実機 BugHub 7681ba25 で、別々の 11 枚目のカードが「上限」で失敗した。各カードは 1 回で消えていた）。止めるのは 1 枚のカードだけ：押す前にボタン要素の `data-bt-allow-clicks` を読み、すでに 2 以上なら（同じ要素が 2 回押しても残っている）押さずに失敗にする（要素に付けるので、`awaitReply` の別の巡回をまたいでも数え続ける）。押すたびに、そのボタンに `data-bt-allow-press` の連番を付け、消える・無効になる・見えなくなるのを待つのは、そのボタンだけ（次のカードが積まれていても、それを答えとはみなさない）。ボタンの位置は、`foreground` の中で `Page.bringToFront` のあとに `scrollIntoView`（`block: center`・`behavior: instant`）してから読み、実マウスを押す直前の位置にする（隠れていた・スクロールで外れていたタブの古い位置を押さない。gw69）。押した後は `send` / `awaitReply` の外側の巡回へ戻り、残ったカードはそこで改めて見る。ページが巡回のたびにボタン要素を作り替えても終わるように、`awaitReply` は、同じカード（進みの署名と文言が同じ）への押下が 2 回続いたら、押下を進みとして数え直さない（`replyTimeoutMs` で終わる）。カードの文言（`CONSENT_OF`）は、ボタンから最大 6 段まで祖先をたどり（`BODY` / `MAIN` / `SECTION` では止める。ただし確認カードの `section` は読み、失敗の診断に見出しのコネクタ名が出る）、`?` / `？` を含む最初の祖先の文を使う。空の祖先は飛ばし、600 文字を超える祖先で止め、見つからなければボタンの文言にする（ボタンが見えている間は空にならない）。

### 停止の信号と、消えない停止ボタン（gw49）

実機（Eternity、2026-12-18 07:23Z〜07:49Z）：返信は終わっている（`thumb_up` あり、`aria-busy` なし）のに、Gemini が停止ボタンを画面に残した。`awaitReply` は停止ボタンが見えるたびに期限の基準時刻を戻していたため 26 分以上止まり、`driver.stop()` が停止ボタンを押して消えても、`awaitReply` は停止の信号を見ないので、空の本文を 10 分待ち続けた。

- **停止の信号**：`driver.run()` は、ページに `useSignal(stop.abort.signal)` を渡す（終了時に `null` に戻す）。信号が立つと、`open` / `configure` / `send` / `awaitReply` の待ち（`sleep`・`until`・ページ内の評価）はすぐ `GEMINI_WEB_STOPPED` で終わり、`driver.run()` は `{ state: 'stopped' }` を返す。`stop()`（停止ボタンを押す）は信号が立ったあとも動く。
- **進み具合**：`awaitReply` が期限の基準時刻を戻すのは、進みがあったときだけ。進み = 応答ノード数・返信の本文の長さ・`model-thoughts` の長さのどれかが変わったとき、または自動許可を押したとき。停止ボタンが見えているだけでは戻さない（返信ノードがある DOM が固まったまま停止ボタンが残っても `replyTimeoutMs` で終わる）。例外は、停止ボタンが見えていて返信ノードがまだ 1 つも無いとき（gw52）：長い思考・ツールの実行中で、判定する返信が無いので、見えている間は戻し続ける（実機 2026-12-18 12:53Z：この状態が 10 分続いたあとに答えが来た）。モデル選択のあとのメニューを閉じる Escape は、前面に出してから送る（`Page.bringToFront`。隠れた席のタブではキーが効かず、メニューが約 2 分開いたままだった）。選択の読み戻しで目的のモデルが選ばれていないときは、ピッカーの項目とタブの `visibilityState` を 1 行ログに出す（原因は調査中）。
- **貼る瞬間の競合（r50）**：貼る前の待ちは 1 つの巡回で、「空きを見る → 貼る側がもう一度確かめて貼る」の 2 回の画面の呼び出しの間にカードや生成が現れたら、失敗にせず同じ巡回へ戻る。`afterStop`（自分の停止の直後）は、貼る側の確認が busy でも消さない。許可カードを見た時は今までどおり消す（カードの後の生成は本物で、残った停止ボタンではない）。
- **残った停止ボタン（ghost）**：未読の返信が終わっている（`thumb_up` あり・`aria-busy` なし）のに停止ボタンが見えている状態。

### 返信の途中の差し込み（Steer、オーナー指示 2026-12-27）

実機の確認（2026-12-27 16:03 JST、**未ログイン**の Gemini Web・Chat・自動モード、コネクタなし）：生成中も入力欄には打てるが、送信ボタンは停止ボタンに替わり、Enter を押しても送られない。本文の生成中に停止を押すと途中の返信はチャットに残り（"You stopped this response"）、同じチャットの次の送信はその内容を踏まえて答える。**未確認**：ログイン済みの Task モードと `@Bellteam Mcp`。そのため、道具の実行中や思考中には停止を押さない（下の gw-steer-defer）。

**port**（gemini-web が提供）：`steer({ botId, text, images, onReady }) -> Promise<{ delivery: 'steered' }>`。走っている本体（main）の turn に文を渡す。

- `onReady()` は差し込む文を送る直前に 1 回呼ぶ（r50）。位置は `foreground` の callback の最初の 2 文で、`try` より前：停止の信号が立っていれば `GEMINI_WEB_STOPPED`、そうでなければ `onReady()` を同期で呼ぶ（間で何も await しない）。`bringToFront`・入力欄の押下・Enter・代わりのクリックはすべてその後。これより後は送ったかもしれないので、呼び出し側は待ち行列に戻さない。これより前の失敗は、入力欄に文が残っていても何も送っていない（次の `send` が全選択削除する）。
- 解決は、`page.send` が入力欄が空になったことを確かめた後だけ。
- `GEMINI_WEB_NOT_STEERABLE`（何も送っていない。待ち行列に残す）：走っている main の turn が無い（fork だけを含む）・turn が終わりに入った・停止や失敗やログイン切れで、何も送らないまま `onReady` より前に終わった・文の行頭に `/new` がある（turn の後に配り直し、空のチャットで始める）。
- `onReady` より後の失敗は、そのエラーで拒む（成功にしない・送り直さない）。
- `images` のパス文字列は `seat-port` が `run` と同じく読み、`{ data, mime }` にする。

**ドライバ**：turn ごとに `steers`（未送の差し込み。メモリのみ）を持つ。

- 停止を押すのは、答えを待つ往復（分割送信の「OK」の往復は除く）で、未送があり、**返信の本文が流れている最中**（新しい返信ノードがあり、本文が空でなく、生成中で、許可カードなし）だけ。1 回押し、停止ボタンが消えるのを最大 3 秒待って本文を読み直す。
- 次の往復の文：止めた場合は先頭に自然な文 `（返信の途中で次のメッセージが届いたので、いったん止めました。）` を置き、未送の文を届いた順に空行でつなぐ。画像は届いた順に全部つなぐ。
- 返信が自然に終わった時に未送があれば、turn を返さず次の往復にする（上限の続き `CAP_CONTINUE` の代わりにもなる）。
- 続きの往復（差し込み・`CAP_CONTINUE`）では、`maxChars` による空のチャットへの切り替えをしない（前の文脈が無くなるため。次の配送の先頭で切り替わる）。
- 差し込みがあった turn の最後の本文は、空でない往復の返信を順に全部、空行でつなぐ（差し込みの無い上限の続きは今までどおり）。`text` の emit は今までどおり turn の終わりに 1 回。
- Throughline の記録は 1 件。依頼は元の文と、**送った**差し込みの文だけをつなぐ。
- 自己復帰：状態はメモリだけで、turn の終わり（どの出口でも）で未送はすべて解決か拒否になる。

**execution / runtime 側に必要なこと**（持ち主はキロとモリー。この設計はそれぞれの工程で反映する）：

- execution は `EXECUTION_GEMINI_WEB_STEER = true` を出し、`geminiWebSeat` port の任意の鍵 `steer` を受ける。runtime の `exactPort` は、その旗がある engine にだけ `steer` を渡す（古い engine は未知の鍵を断る。image tray と同じ形）。
- 差し込みの job は `run` と同じ `sendText`・画像の準備と後片付けをする。`onReady` で `inputMayHaveStarted`・`running`・`accepted({ delivery: 'steered' })`、解決で `delivered`（`steered: true`）。`transcript` の呼び出しは `{ delivery: 'steered' }` を返し、`onTurnEnd` と tray は呼ばない。
- `NOT_STEERABLE` は `BOT_AWAITING_USER`（409・not_started・`SEAT_TURN_RUNNING`）にする。その時点で前の turn がもう終わっていれば、`refused` に足すだけにせず配り直しを起こす（足すと取り残される）。
- 停止（Owner・更新）は、まだ貼っていない差し込みの job を `stopped` にしない（待ち行列に残す）。

### 分身（clone mode、seat-clones SC2b）

親の契約は [seat-clones](../seat-clones/README.md)（SC2 `runClone` / `stopClone`、SC2b）。gemini-web が持つのは「分身 1 体 = 記録 1 件 + 走っている turn が最大 1 つ」だけで、起動の台帳・順番待ち・休眠と消滅の判定は execution、分身の身分の解決と道具の可否（分身に断るのは `browser_*` だけ）は seat-mcp が持つ。遷移は下の状態遷移表の `gw-clone-*` だけが定める。

```mermaid
flowchart LR
  EXEC["execution (キロ)\nrunClone / sendClone / stopClone"] -->|"run({mode:'clone', botId, sessionName, cwd, text, images, files, addendumPrompt?})"| GW["gemini-web"]
  EXEC -->|"stop({sessionName, botId, cwd})"| GW
  GW -->|"席ユーザーで読み書き・削除"| REC["<cwd>/.gemini-web/session.json\n{chatUrl, chars, turns, chatTurns, rules, addendum, task, recent}"]
  GW -->|"acquireFork({botId, forkId: sessionName}) → 1 turn → close"| TAB["分身のタブ"]
  TAB -->|"@Bellteam Mcp (seatId: sessionName)"| MCP["seat-mcp（生きた分身の台帳で解決）"]
  GW -->|"ログイン切れで main の turn が無い時だけ"| MAIN["main のタブ（自動ログイン / Owner の画面）"]
```

**port**（`run` と `stop` の引数を足すだけ。port の鍵は増やさない）：
- `run({ mode: 'clone', botId, sessionName, cwd, text, images, files, addendumPrompt?, signal, emit, model?, reasoningEffort? }) -> { text }`。起動（`runClone`）は `text = initialPrompt` と `addendumPrompt`、続きの配達は `addendumPrompt` なし。`resume` の旗は要らない（記録に chat URL があれば続き、無ければ空のチャット）。`envOverrides` は受け取らない。受理は今の `run` と同じ `sent` の emit。`cwd` は `<project>/work/.clones/<12hex>`（それ以外は `GEMINI_WEB_CLONE_CWD_INVALID`：記録の削除が本体の記録に届かないようにする）。
- 拒否（どれも 409 / 503・not_started・何も開かない）：`GEMINI_WEB_CLONE_BUSY`（execution が並べる）・`GEMINI_WEB_CLONE_GONE`（記録も `addendumPrompt` も無い。execution は `CLONE_GONE` にする）・`GEMINI_WEB_CLONE_RECORD_UNREADABLE`（無い以外の読み取り失敗）。
- `stop({ sessionName, botId, cwd })`：走っている turn を止め、最後の保存まで待って、`<cwd>/.gemini-web` ごと消す。冪等。`30 秒`で終わらない（`GEMINI_WEB_CLONE_STOP_TIMEOUT`）・消せない時は拒否して記録を残す（execution は `unknown`）。文字列を渡す `stop(botId)` は今のまま。

**main との違い**：停止・`callCount`・seatId の鍵は `sessionName`。タブは turn ごとに開いて閉じる。最初の一文に seatId の注意（文脈にある親の botId を写さない）を付ける。Throughline は読まず書かない。BellTeam の会話の要約も付けない。steer は受けない。凍結中の擬似 MCP の道具は `cwd` を作業場所にし、`X-Bellteam-Seat: sessionName`。`call-bridge` も main と同じく付ける（`X-Call-Bridge-Caller-Id` は botId、`X-Bellteam-Seat` は sessionName）。

**引き継ぎ（分身の記憶）**：記録は `task`（起動の `initialPrompt`。消さない）と `recent`（配達の文と返信。新しいものから合計 12,000 字まで）を持つ。分身の空のチャットはどれも 起動文脈 + `addendum` + `task` + `recent` で始める。

**他の行の適用**：`gw-send-*`・`gw-allow-*`・`gw-wait-*`・`gw-turn-rollover`・`gw-turn-rules`・`gw-send-rollover`・`gw-stuck-exit`・上限の続き（`gw-wait-capped`）は分身にも適用する。`gw-steer-*`・`gw-mem-*`・`gw-reset` は適用しない。

**seat-mcp に必要なこと**（持ち主はモリー）：分身の道具呼び出しは Bot ではなく `sessionName` で数え、分身が生きている間は数を捨てない（数えないと上限の続きが働かない）。

### 送信・待機・停止の状態遷移表（正本、gw46〜gw49）

`send`（貼る前の待ちを含む）・`awaitReply`・停止を 1 つにまとめた表。上の文章は用語と根拠で、遷移はこの表だけが定める。状態：`Opening`（ページを開いて整える）、`Sending`（貼る前の待ち）、`AllowWait`（許可を押した後の待ち）、`Submitting`（貼って送った直後）、`Waiting`（`awaitReply`）。終端：`Idle` / `Done` / `Failed` / `Stopped` / `AwaitingLogin`。どの非終端の状態にも、停止・時間切れ・失敗の出口の行がある。各行の `Test ID` は `test/gemini-web*.test.mjs` の題名に書いてある（CI の機械検査）。`fixture-*` は `test/fixtures/gemini-web/` の構造だけの DOM（`consent-card-jp` / `consent-card-en` / `finished-reply-ghost-stop` / `composer-ready` / `mode-picker` / `signed-out-landing`）に本番の式（`CONSENT_OF` / `ALWAYS_BTN` / `BUSY_OF` / `FINISHED_OF` / `ITEMS_OF` / `SEGMENT_TASK` / `SIGNED_OUT` / `REPLY_NEW` / `SEL.*` と実物の `send()`）を当てて確かめる（`fixture-no-pii` が、実在のメール・チャット ID・トークン・クエリ付き URL が入っていないことを確かめる）。`module.json` の `stateful.terminals` が終端、`stateful.watch` が表の更新を求めるコードの範囲。

<!-- stateful-table:start -->
| Row ID | State | Event | Next State | Exit/Abort | Test ID |
| --- | --- | --- | --- | --- | --- |
| gw-send-allow | Sending | 押せる `常に許可` / `Always allow`、または BellTeam の `許可する` つきのカードがある | AllowWait | なし（押す：スクロール＋実マウス） | gw47-send-auto-allow, fixture-jp-consent, fixture-en-consent, fixture-draft-approval |
| gw-send-card-stuck | Sending | 押せるボタンが無い（`今回のみ許可` だけ、または BellTeam 以外の `許可する`）／同じボタン要素が 2 回押しても残る（`data-bt-allow-clicks` が 2）。再開したチャットの最初の送信ではない（空のチャット、または 2 回目以降の送信） | Failed | `GEMINI_WEB_CONNECTOR_CONSENT`（何も貼らない・失敗。turn は `gw-stuck-exit` へ） | gw47-stuck-card, gw68-stuck-element, gw69-orphan-rollover |
| gw-send-rollover | Sending | 再開したチャット（保存した chat URL がある・この turn でまだ何も送っていない）の最初の送信（長文なら先頭の 1 つ目）が `GEMINI_WEB_CONNECTOR_CONSENT` または `GEMINI_WEB_REPLY_TIMEOUT` で失敗した（本体の入れ替えで残った効かない許可カード、固まった生成） | Opening | 停止の信号が立っていれば `Stopped`。そうでなければ停止ボタンを 1 回押し（失敗は無視）、保存した chat URL を捨て（`chars` も 0）、空のチャットを開いてログインを確かめ、`configure` し、起動文脈つきの最初のプロンプトで同じ 1 通を割り直して送る。空のチャットは再開ではないので、2 回目は入れ替えない（失敗はそのまま `Failed`）。`onSent` は送る直前（`onReady` と同じ時点）に 1 回だけ鳴らす | gw69-orphan-rollover |
| gw-fork-run | Idle | `port.run({ mode: 'fork', sessionName })`（`ask_readonly` の分身。`execution` が渡す。`sessionName` が無ければ `GEMINI_WEB_FORK_NAME_REQUIRED` で即失敗） | Opening | 親の turn・`SessionStore`（`load` / `save` しない）・親のタブには触れない。`geminiTab.acquireFork({ botId, forkId: sessionName })` の新しいタブで空の `/app` を開き、起動文脈 `launchContext(botId)` + `summary(botId)` を付けて 1 通だけ送る。送る文は `@Bellteam Mcp (seatId: <sessionName>) <fork 用の注意> …`（注意は、文脈にある親の botId を seatId に写さないよう自然な文で言う）。`callCount` と `seatCue` は `sessionName` で数える。終わり（成功・失敗・停止）はどれもフォークのタブを `finally` で閉じる | gw-fork-run |
| gw-fork-login | Opening | fork のタブが未ログインの表示（`awaiting_login`） | Failed | `GEMINI_WEB_AUTH_REQUIRED` を即座に投げる。`triedAt`・`ensureGoogleLogin`・`requestLogin`・`waitLogin`・`ready` / `login_required` の通知には触れない（親のタブと親の席のログイン状態を乱さない） | gw-fork-login |
| gw-fork-stop | Opening / Sending / Waiting | fork の停止（`port.run` の `signal` が立つ） | Stopped | `driver.stop(sessionName)`。停止の鍵（`stops`）は fork では `sessionName`、親では `botId` で、親の turn は止まらない。`port.run` は `ABORT_ERR` | gw-fork-stop, gw-fork-stop-key |
| gw-stop-early | Opening | `port.run` の `signal` が `driver.run` の外で立つ（main と fork。起動文脈と画像の読み込み中、または `awaiting_login` のあとの自動ログインの前後） | Stopped | `ABORT_ERR`（`driver.run` を呼ばない・何も送らず保存しない。自動ログインは、まだなら始めず、実行中なら終了を待つ。オーナーのログイン画面は開かない） | gw-stop-early |
| gw-stop-reject | Opening / Sending / Waiting | `signal` の listener が呼んだ `driver.stop` が失敗する（CDP が閉じた・時間切れ） | Stopped | 失敗は listener で受ける（未捕捉例外にせず Body を落とさない。実行役の停止は自分の `port.stop` で同じ失敗を受け取る） | gw-stop-reject |
| gw-send-busy | Sending | 返信が生成中（停止ボタンが見え、直前の返信の本文か思考が変わる） | Sending | なし（待つ。貼ると停止ボタンが送信ボタンの場所を取る） | gw48-send-busy-entry |
| gw-send-ghost | Sending | 停止ボタンが残っている（直前の返信が `thumb_up` あり・`aria-busy` なしで終わり、本文と思考が `settleMs` 変わらない） | Sending | なし（停止ボタンを押す・最大 2 回） | gw49-send-ghost-stop, fixture-ghost-stop |
| gw-send-timeout | Sending | `send` の開始から `replyTimeoutMs` を過ぎても空きにならない | Failed | `GEMINI_WEB_REPLY_TIMEOUT`（thread still busy・時間切れ） | gw48-send-timeout |
| gw-send-stop | Sending | 停止の信号が立つ（貼った後の `foreground` の順番待ちの間を含む） | Stopped | `GEMINI_WEB_STOPPED`（待ちはすぐ終わる・`onReady` を呼ばず何も送らない） | gw49-send-stop-signal, gw50-lock-stop |
| gw-send-idle | Sending | 空き（カードなし・停止ボタンなし）で、貼る側の確認（同じ画面の呼び出しの中で、印を付ける前）もカードなし・停止ボタンなし | Submitting | なし（応答ノードに印→入力欄を全選択削除→貼る→送信ボタンを確かめる→`onReady`→Enter） | gw48-send-busy-entry, gw50-ready-fallback |
| gw-send-race | Sending | 空きを見た直後、貼る側の確認で生成中または許可カードあり（r50：BugHub 7681ba25、空きの 101ms 後に生成が始まった） | Sending | 何も貼らず、印も付けず、`onReady` も呼ばない。`pollMs` 待って貼る前の待ちに戻る（自動許可・残った停止ボタンの扱いも同じ）。出口は `gw-send-timeout`（期限は `send` の開始から数えたまま。戻っても延びない）・`gw-send-stop`・`gw-send-card-stuck` | gw48-paste-race |
| gw-send-attach | Sending | 空きになり、`files` があり、この `send` でまだ添付していない（gw-attach） | Sending | なし（前面で `+` → アップロード項目 → 入力へ `File` → 札を待つ。上限つき）。停止の信号は `gw-send-stop`。この後は `gw-send-idle` / `gw-send-race`（戻っても添付し直さない） | gw-send-attach |
| gw-send-attach-fallback | Sending | 添付できない（`data` が無い・ボタンや項目や入力が無い・利用規約の確認画面・札が出ない） | Sending | 止めない（残ったメニューは Escape で閉じ、本文に添付できなかった旨を足して送る） | gw-send-attach-fallback |
| gw-allow-gap | AllowWait | 許可の直後（停止ボタンがまだ描画されていない隙間） | AllowWait | なし（空きと見ない。空きが `settleMs` 続くまで待つ） | gw48-post-allow-gap |
| gw-allow-followup | AllowWait | 再開した生成の途中で次のカードが出た | AllowWait | なし（同じ自動許可で押し、空きの計時をやり直す） | gw48-followup-card |
| gw-allow-idle | AllowWait | 空きが `settleMs` 続いた | Submitting | なし | gw48-post-allow-gap |
| gw-allow-timeout | AllowWait | `replyTimeoutMs` を過ぎても空きにならない | Failed | `GEMINI_WEB_REPLY_TIMEOUT`（thread still busy・時間切れ） | gw48-send-timeout |
| gw-allow-stop | AllowWait | 停止の信号が立つ | Stopped | `GEMINI_WEB_STOPPED`（1 秒未満） | gw49-allow-stop-signal |
| gw-sub-ok | Submitting | 入力欄が空になった | Waiting | なし | gw49-verify-emptied |
| gw-sub-fail | Submitting | 入力欄に本文が残る（停止ボタンの有無に関わらず）。ボタンでの再試行でも残る | Failed | `GEMINI_WEB_SELECTOR_BROKEN`（send not submitted・失敗） | gw49-verify-emptied |
| gw-sub-stop | Submitting | 停止の信号が立つ | Stopped | `GEMINI_WEB_STOPPED` | gw49-driver-stopped |
| gw-wait-allow | Waiting | 押せる `常に許可` / `Always allow`、または BellTeam の `許可する` のカードが出た（1 turn に何枚でも） | Waiting | なし（押す→進みとして上限を数え直す。同じカードの 2 回目までで、3 回目以降は数え直さない） | gw47-await-allow, gw47-bellteam-approval, gw68-many-cards, fixture-jp-consent, fixture-en-consent |
| gw-consent-nobox | Waiting | 許可カードのボタンが開閉の動き中で、幅はあるが高さが 0（約 200ms。BugHub 7681ba25 r34、マリアン 2026-12-20 11:08:04Z で 194ms・押下 0 回の失敗。`send` の貼る前の待ちでも同じ） | Waiting | 何も押さず、押した回数にも数えない（カードの探し方も押す前の確認も、幅・高さが正で `visibility` が `hidden` でない、という同じ 1 つの判定）。`awaitReply` は `pollMs` 待ってから見直す。箱ができたら、その同じ画面の呼び出しの中で押下回数を数えて押す（2 回押して残れば `gw-wait-card-stuck` のまま） | gw72-consent-box |
| gw-wait-card-stuck | Waiting | 同じボタン要素が 2 回押しても残る／押せるボタンが無い | Failed | `GEMINI_WEB_CONNECTOR_CONSENT`（失敗。turn は `gw-stuck-exit` へ） | gw47-stuck-card, gw47-draft-approval, gw68-stuck-element, gw69-stuck-exit-consent |
| gw-wait-card-replaced | Waiting | 巡回のたびにボタン要素が作り替えられ、同じカード（署名と文言が同じ）への押下が 2 回続く | Failed | `GEMINI_WEB_REPLY_TIMEOUT`（押下を進みとして数え直さないので `replyTimeoutMs` で終わる） | gw68-replaced-card |
| gw-wait-progress | Waiting | 進みがあった（ノード数・本文の長さ・`model-thoughts` の長さの変化） | Waiting | なし（上限の数え始めを今に戻す） | gw49-progress-limit |
| gw-wait-timeout | Waiting | 返信ノードが 1 つ以上ある状態で、進みが無いまま `replyTimeoutMs` 経過（停止ボタンが見えていても） | Failed | `GEMINI_WEB_REPLY_TIMEOUT`（reply timeout・時間切れ） | gw49-frozen-stop-timeout |
| gw-stuck-exit | Failed | `gw-send-timeout` / `gw-allow-timeout` / `gw-wait-timeout` で終わった turn（コード `GEMINI_WEB_REPLY_TIMEOUT`）、または `gw-send-card-stuck` / `gw-wait-card-stuck` で終わった turn（コード `GEMINI_WEB_CONNECTOR_CONSENT`。gw69：効かない許可カードが残ったチャットを毎回開き直さない）。時間切れの方は（gw66 で `GEMINI_WEB_SELECTOR_BROKEN` から分けた：Gemini が終わらせなかった時間切れで、画面の部品の故障ではない。停止はコードだけで判定し、文言は見ない） | Idle | 停止ボタンを 1 回押し、保存した chat URL を捨てる（`chars` も 0）。次の turn は `gw-newchat` と同じく空のチャットを起動文脈つきで開く。固まったスレッドを開き直して毎回 10 分待つ出口なしを断つ（本番 2026-12-19 08:31 の reply timeout のあと、次の配送は 08:41 まで `thread still busy` で待って失敗した。gw62） | gw62-stuck-thread-exit, gw69-stuck-exit-consent |
| gw-wait-busy-nonode | Waiting | 停止ボタンが見えていて、返信ノードがまだ 1 つも無い（長い思考・ツールの実行中） | Waiting | なし（上限の数え始めを今に戻す。終わらせるのは停止の信号か、生成が止まったあとの `noReplyMs`） | gw52-busy-no-node |
| gw-wait-never-started | Waiting | 送信（入力欄が空になった）のあと、停止ボタンも返信ノードも許可カードも一度も現れないまま `neverStartedMs`（90 秒）経過（本番 2026-12-24 14:08 JST：10 分間 `count: 0, busy: false` のまま。BugHub 7681ba25 r42） | Failed | `GEMINI_WEB_REPLY_TIMEOUT`（generation never started。途中で止まった `reply timeout` と文言で区別する。送り直さない。turn は `gw-stuck-exit` へ） | gw74-never-started |
| gw-wait-done | Waiting | 本文が空でなく、生成中でなく、`settleMs` 変わらない | Done | なし（本文を返す） | gw20-wait-done |
| gw-pick-no-version | Opening | ピッカーの項目名に版番号が無い（本番 2026-12-19: `説明\nCarbon`・Auto は題が先）／席の設定が `4-carbon` | Opening | 名前は「最後の行が大文字始まりの 1 語」の項目だけをモデルとして読む（id は `carbon`）。席の id は先頭の `数字-` を外して比べるので `4-carbon` は Carbon に当たる。Task の切り替えが無いページは何もしない（gw60） | gw60-no-version |
| gw-task-role-tab | Opening | 空の `/app` の Chat / Task の切替が `button[role="tab"]`（選択中は `aria-selected="true"`。本番 2026-12-20 16:56 JST の実画面。旧形は `button.gem-segmented-button-action` + `aria-pressed`）で、Task が選ばれていない | Opening | 切替ボタンは両方の形を探し、`aria-selected` か `aria-pressed` が `true` で Task と見る。選ばれていなければ押し、切り替わらなければ `GEMINI_WEB_SELECTOR_BROKEN`（`Task mode did not switch`）。切替が画面に 1 つも無いときだけ何もしない（開いたチャット） | gw70-task-role-tab |
| gw-ja-model-names | Opening | 日本語の画面のピッカーが Task のモデルを現地語の名前（実機 `ヘリウム`）で出す | Opening | `modelOf` が `ハイドロジェン`/`水素`・`ヘリウム`・`カーボン`/`炭素`・`ネオン` などを英語名（`Hydrogen`・`Helium`・`Carbon`・`Neon`）に直し、席の設定 `4-carbon` と `listModels` の id がそのまま合う。表に無い名前は見えたままの名前にする。実機の項目（2026-12-20 17:01 JST、トロニー採取）は `check_small\n日々の暮らしをサポート\nNew\nヘリウム`（版番号なし）。短い時間の上限を使い切ったモデルは名前の行が `上限は 12月20日 8:31にリセットされます` に替わるので、その行は名前に数えず、残った説明（`詳細な分析` = Neon、`コードと複雑な作業` = Carbon。`日々の暮らしをサポート` は Hydrogen から Helium に替わったので当てない）でモデルを決める（`shortcut`：説明の対応は実機の対で 2 つだけ）。一部のモデルが上限でも、ほかのモデルは一覧から落とさない。選べなかった時の警告 `model not selected` は項目ごとの文字（60 字まで）も出す | gw70-ja-model-names |
| gw-models-bglogin | Opening | `listModels` が `awaiting_login` を見て、予約タブの自動ログインが 30 秒の中で通った | Done | 自動ログインは 1 本だけ（印は一覧用。冷却 `retryAfterMs`）。残り時間で読み直してモデルを返す（実行中の別の呼び出しはタブに触れず、そのログインを待つだけ。gw64） | gw64-models-background-login |
| gw-models-bglogin-fail | Opening | `listModels` が `awaiting_login` を見て、自動ログインが 30 秒を過ぎた・失敗した・無効・冷却中 | Failed | `GEMINI_WEB_AUTH_REQUIRED`（30 秒超過のログインは背景で続く。失敗・無効・冷却中はオーナーのログイン画面を開く。gw63/gw64） | gw45/gw64, gw64-models-background-login |
| gw-login-retry | AwaitingLogin | 自動ログインが使える席で、その席自身の前回の試行から（印は席ごと。別の席の試行や成功は、この席の印を作らず、消さない。gw67） `retryAfterMs`（60 秒）が過ぎた（試行がまだ無い場合も） | Opening | `ready()` が `ready` を返し、次の配送が `run` に届いて自動ログインを再試行する（成功なら `loginDone` で解除、失敗ならまた待つ。60 秒の間は `login_required` のまま連打しない。gw61） | gw61-login-retry, gw67-per-seat-mark |
| gw-wait-capped | Waiting | 返信が終わり、この往復で席が呼んだ道具が 10 回以上（`callCount`、下限値）、または返信ノードが無いまま `noReplyMs` が過ぎ（`gw-wait-noreply` の `noReply` 印）この往復の道具が 1 回以上（RepoPeek など数えない道具で 10 回に届かなくてもよい。ログイン画面・停止信号・旧方式（pseudoMcp）・`callCount` 無しは除く） | Sending | 同じチャットへ中立な続き文を 1 通送る（Gemini の 1 ターンの上限は画面に出ない。実測：4-neon で 11 回、4-carbon で 22 回） | gw54-cap-followup, gw-noreply-cap |
| gw-wait-capped-end | Waiting | 返信が終わり、続きの往復が 10 回未満、または `callCount` が無い（続きの回数に上限は無い） | Done | なし（続きが道具 0 回で「終わった」とだけ答えたときは、その前の中身のある返信を返す。空の往復（返信ノード無しの打ち切り）は前の返信を消さず、空文字を保持しない。続きが道具を呼んだときは、その前の返信と続きの返信を空行でつないで返す（gw65: 前の返信が落ちて締めの 1 行だけが届いた）。ターンの終わりに `[gemini-web] turn end` を 1 行ログに出す） | gw54-cap-followup-end, gw65-held-kept |
| gw-wait-refused | Waiting | 返信が終わり、続きの往復が無く、この往復の道具呼び出しが 0 回で、返信が 200 字以内かつ Gemini の定型の断り文（`大規模言語モデルとして…学習中`。実測 2026-12-20 01:03:54 JST、5.9 秒・道具 0 回） | Done | `{ state: 'done', text: GEMINI_REFUSAL_NOTICE }`（「（Geminiがこの依頼への返答を断りました。Googleの定型の断り文で、メンバーの返答ではありません。言い方を変えて送り直してください。）」。配送は成功でターンも走ったので失敗の行にしない。断り文そのものは `[gemini-web] turn end` の `refused` に残す。チャットは保存し、自動で再送しない。道具を呼んだ返信、長い返信、続きの返信は判定しない。gw65） | gw65-refusal, gw65-refusal-not |
| gw-tool-keepalive | Waiting | 旧方式（pseudoMcp）で、返信にあった道具呼び出しの実行中に 60 秒が経つ（道具が終わる、または停止の信号が立つまで） | Waiting | 60 秒ごとにタブへ `ping`（席のブラウザスロットは 10 分間 CDP 呼び出しが無いと止められるため）。道具が終わる・停止・失敗で止める | gw57-keepalive |
| gw-wait-ghost | Waiting | 返信は終わっている（`thumb_up` あり・`aria-busy` なし）が停止ボタンが残り、本文が `settleMs` 変わらない | Done | なし（停止ボタンを 1 回押して本文を返す） | gw49-await-ghost-stop, fixture-ghost-stop |
| gw-wait-noreply | Waiting | 生成を見たあと止まり、返信ノードが 1 つも無いまま `noReplyMs`（20 秒）経過し、この往復の道具呼び出しが 0 回（または `callCount` 無し・旧方式） | Failed | `GEMINI_WEB_SELECTOR_BROKEN`（no reply after generation ended・時間切れ。例外に `noReply: true` を付け、トレースに `thoughts` を含める。道具が 1 回以上なら `gw-wait-capped` へ進む） | gw49-no-reply, gw-noreply-cap |
| gw-wait-login | Waiting | 未ログインの表示 | AwaitingLogin | なし（`''` を返し、ドライバが `awaiting_login` にする） | gw20-wait-login |
| gw-wait-stop | Waiting | 停止の信号が立つ（`driver.stop`） | Stopped | `GEMINI_WEB_STOPPED`（1 秒未満）→ `run` は `{ state: 'stopped' }`。`page.stop()` は信号のあとも動く | gw49-stop-signal |
| gw-idle-recover | Idle | 次の turn（失敗後にカードが残ったチャットは `gw-stuck-exit` で捨てているので、保存した chat URL は無い。捨て損ねて残っていた場合は、最初の送信が `gw-send-rollover` で入れ替える） | Opening | なし（空のチャットを開き直して表に従って通る。オーナーがカードを押した後でも同じ） | gw43-self-recover, gw69-orphan-rollover |
| gw-open-ok | Opening | ページが開き、ログイン済みで、モデルと Task が整った | Sending | なし | gw50-turn-loop |
| gw-open-login | Opening | 未ログインの画面、または未ログインで Task を押して配置が崩れた | AwaitingLogin | なし（`awaiting_login` を返す） | gw50-open-login, gw50-configure-login |
| gw-mem-new | Opening | 新しいチャットで始める | Sending | `handoff-context` の文脈を最初のプロンプトに付ける | gw75-handoff-new |
| gw-mem-return | Opening | 保存したチャットを開き直し、`ingested` が一致・`outbox` が空で、最新の `sessionId` が別 | Sending | 文脈を依頼の前に 1 回付ける | gw75-handoff-return |
| gw-mem-read-fail | Opening | `handoff-context` が失敗・期限切れ・空 | Sending | 新しいチャットは BellTeam の会話の要約、開き直しは何も付けない（turn は続ける） | gw75-handoff-fallback |
| gw-mem-ingest | Waiting | fork でない turn が返信を得た | Done | `outbox` に積んで共通 Throughline runner で送り、`ready` なら外す | gw75-ingest |
| gw-mem-ingest-keep | Waiting | `turn-ingest` が一時的に失敗・期限切れ | Done | `outbox` に残して返信はそのまま返す | gw75-ingest-keep |
| gw-mem-ingest-drop | Waiting | `E_TURN_INPUT` / `E_TURN_CONFLICT` / `E_TURN_PROJECT` | Done | 警告して外し、返信はそのまま返す | gw75-ingest-drop |
| gw-pick-limited | Opening | `model` があり、対象の項目が上限の表示を持つか `disabled` / `aria-disabled="true"`（選択中の項目でも。`check` より先に見る） | Failed | `GEMINI_WEB_RATE_LIMITED`（何も押さず何も貼らない） | gw73-quota-notice, gw73-disabled |
| gw-pick-limited-unknown | Opening | 対象が項目に無く、説明文からモデルを読めない上限中の項目がある | Failed | `GEMINI_WEB_RATE_LIMITED`（`notice`・`resetAt` はその項目の文） | gw73-quota-unmapped |
| gw-pick-unavailable | Opening | 対象が項目に無く、上限中の項目も無い | Failed | `GEMINI_WEB_MODEL_UNAVAILABLE` | gw73-unknown-model |
| gw-pick-readback | Opening | 対象を押して読み直し、選ばれていなければもう 1 回だけ押しても選ばれず、上限の表示も `disabled` も無い（上限が出たら `gw-pick-limited`） | Failed | `GEMINI_WEB_SELECTOR_BROKEN`（model read-back mismatch） | gw73-readback |
| gw-cap-limited-held | Waiting | 続きの往復の前の `configure` が失敗し、前の返信がある | Done | それまでの返信をつなぎ、続きを実行していない旨を足して返す | gw73-cap-held |
| gw-cap-limited-empty | Waiting | 同じ失敗で、前の返信が無い | Failed | `configure` の失敗をそのまま投げる（`GEMINI_WEB_RATE_LIMITED` など） | gw73-cap-empty |
| gw-open-stop | Opening | 停止の信号が立つ | Stopped | `GEMINI_WEB_STOPPED`（何も送らない） | gw50-open-stop |
| gw-open-fail | Opening | 入力欄やピッカーが描画されない（セレクタ不一致） | Failed | `GEMINI_WEB_SELECTOR_BROKEN`（何も送らない・失敗） | gw50-open-fail |
| gw-open-blank | Opening | 保存したチャットが空の `/app` に落ちた（期限切れなど） | Sending | なし（保存した URL を捨て、新規扱いで起動文脈を付けて送る） | gw10h-resume-saved-chat |
| gw-wait-tools | Waiting | 返信にツール呼び出しがある | Sending | なし（ツールの結果を同じチャットへ送り返す。停止・上限は上の行） | gw50-turn-loop |
| gw-boot-resume | Idle | 本体・サイドカーの再起動のあと、または次の turn（`SessionStore` に保存した chat URL があり、`chatTurns` が 20 未満で、`rules` が今の版。違う時は `gw-turn-rules`、20 以上は `gw-turn-rollover` が先） | Opening | なし（保存した URL を開き直し、起動文脈なしで同じ turn を送り直す） | gw10h-resume-saved-chat |
| gw-newchat | Idle | 行頭の `/new`、`new_chat` ツール、または使用量が上限を超えた Rollover | Opening | なし（chat URL を捨て、起動文脈と要約を付けて空のチャットで始める） | gw15b-new-thread |
| gw-turn-rollover | Idle | 配送の始まりで `chatTurns` が 20（`maxTurns`）以上（オーナー指示 2026-12-25：長いチャットは毎回の読み直しで利用枠を使う） | Opening | chat URL を捨て（`chars` と `chatTurns` は 0）、起動文脈と `summary(botId)` を付けて空のチャットで始める。見るのは配送の先頭だけ：1 通の中の往復（分割・上限の続き）の途中では切り替えないので、配送 1 回で 20 を超えることはある。`chatTurns` は返信を受けた往復ごとに 1 増え、空のチャットに移るたびに 0 に戻る。`turns`（Throughline の `turnNumber`）は増え続ける。保存の前に失敗・停止した配送は保存した値が残り、次の配送がもう一度切り替える。`chatTurns` の無い古いファイルは 0 から数える。限界：`outbox` に未記録の往復が残っていても切り替える（指示どおり）。その分は新しいチャットの引き継ぎに入らない | gw76-turn-rollover |
| gw-turn-rules | Idle | 配送の始まりで、保存した chat URL があり、今の `rulesRevision` が読めて、`rules` と違う（`rules` が無い記録も含む） | Opening | chat URL を捨て（`chars` と `chatTurns` は 0）、今の起動文脈と `summary(botId)` を付けて空のチャットで始め、`rules` を今の版にする。走っている turn は切らない | gw-turn-rules |
| gw-reset | Idle | 親が `reset(botId)` を呼ぶ | Idle | なし（走っている turn を停止して終わるのを待ち、保存した chat URL を消す） | gw15b-reset |
| gw-steer-interrupt | Waiting | 未送の差し込みがあり、返信の本文が流れている最中（新しい返信ノードあり・本文が空でない・生成中・カードなし） | Sending | 停止ボタンを 1 回押し、消えるのを最大 3 秒待って途中の本文を控える（停止したノードに Gemini が出す通知の行 `stop_circle` + `停止しました` / `You stopped this response` は本文から除き、残りが空なら途中の返信は無し。停止の失敗は次の `gw-steer-ghost` と `gw-send-timeout` が出口） | gw80-steer-interrupt |
| gw-steer-defer | Waiting | 未送の差し込みがあるが、返信ノードが無い・本文が空（道具の実行中・思考中）・許可カードあり | Waiting | 停止は押さない（出口は今までの `gw-wait-*`。時間切れは `GEMINI_WEB_REPLY_TIMEOUT`） | gw80-steer-defer |
| gw-steer-natural | Waiting | 返信が自然に終わり、未送の差し込みがある | Sending | turn を返さず、未送の文を次の往復で送る | gw80-steer-natural-end |
| gw-steer-ghost | Sending | 止めた後も停止ボタンが残る | Sending | 残り物として扱い停止ボタンを最大 2 回押す（`thumb_up` が無くても）。消えなければ `gw-send-timeout` | gw80-steer-ghost |
| gw-steer-sent | Submitting | 差し込みの文で入力欄が空になった | Waiting | `steer` を `steered` で解決 | gw80-steer-sent |
| gw-steer-send-fail | Submitting | `onReady` の後の送信の失敗 | Failed | turn と同じエラーで `steer` を拒む（`GEMINI_WEB_SELECTOR_BROKEN` ほか。送り直さない） | gw80-steer-send-fail |
| gw-steer-unsent | Waiting | 未送の差し込みがある turn に停止の信号が立つ・失敗する | Stopped | `steer` は `GEMINI_WEB_NOT_STEERABLE`（何も送っていない） | gw80-steer-unsent |
| gw-clone-run | Idle | `run({ mode: 'clone' })`。記録があるか `addendumPrompt` がある | Opening | 記録を保存してから分身のタブを開く。chat URL があれば続き、無ければ空のチャットに引き継ぎを付ける。chat URL はページに現れた時と続きの往復ごとに保存し、返信で `recent` を足してタブを閉じる。失敗・時間切れは main と同じコード | gw-clone-run, gw-clone-memory |
| gw-clone-gone | Idle | 記録も `addendumPrompt` も無い／記録が読めない | Failed | `GEMINI_WEB_CLONE_GONE` / `GEMINI_WEB_CLONE_RECORD_UNREADABLE`（何も開かない） | gw-clone-gone |
| gw-clone-busy | Opening / Sending / Waiting | 同じ `sessionName` の `run` | Waiting | 後から来た方を `GEMINI_WEB_CLONE_BUSY` で拒否（走っている turn はそのまま） | gw-clone-busy |
| gw-clone-login | Opening | 分身のタブが未ログイン | Opening | main の turn が走っていれば `GEMINI_WEB_AUTH_REQUIRED` で終わる。無ければ main のタブを開いて自動ログイン → 駄目なら Owner の画面（Bot ごとに 1 つずつ）。通れば 1 回やり直す | gw-clone-login |
| gw-clone-stop | Opening / Sending / Waiting | `signal` の停止、または `stop({ sessionName, botId, cwd })`（起動文脈の読み込み中を含む） | Stopped | `ABORT_ERR`。`signal` は記録を残し、`stop` は turn の終わりを待って記録を消す | gw-clone-stop, gw-clone-stop-early |
| gw-clone-stop-timeout | Stopped | `stop` から 30 秒で turn が終わらない／記録が消せない | Failed | `stop` を拒否して記録を残す（execution は `unknown` にして後でもう一度呼ぶ） | gw-clone-stop-timeout |
<!-- stateful-table:end -->

## 5. 席から使えるツールと出どころ（G4）

`SeatToolHub` は初回プロンプトに Compact 目録を渡し、詳細スキーマは `expand_tools` で展開する。

| 区分 | 出どころ（port） | 操作 |
| --- | --- | --- |
| 本体 MCP | integration `HTTP/MCP`（`seat-mcp`、`X-Bellteam-Seat`） | sendmessage、会話・ルーム、文書、記憶・RAG、BugHub、予定 |
| 通話ブリッジ | bridge `MCP /mcp/call-bridge`（`X-Call-Bridge-Caller-Id` + `X-Bellteam-Seat`） | call_* |
| Lattice | lattice `lattice-seat` | 工程表・todo |
| Approval Box | approval-box `connector /v1 (HTTP)` | 決裁の申請・参照 |
| 外部 MCP（GitHub 等） | runtime の user-tools。`gemini-web` の登録元は席の `.claude.json`（runtime（モリー）の `src/user-tools.mjs` へ `HARNESS_ALIASES['gemini-web'] = 'claude'` を 1 行足す依頼を別タスクで出す）。登録が無ければ既存どおり `USER_TOOL_NOT_CONFIGURED` | run-user-tool |
| ローカルファイル・画像 | **gemini-web 自身の `SeatFs`**（workspace の `workspace-http` はオーナー専用で Bot は 403 のため再利用しない）。runtime `seat-process`（uid 1000、cwd=botProject）で実行 | list_dir, find_files, grep(rg), read_file, read_image, bash, write_file, edit_file |

`SeatFs` のファイル読取・コマンド・画像読取は、すべて runtime `seat-process`（席ユーザー、uid 1000、席自身の環境）で実行する。本体プロセス（uid 1001）は席の project のファイルを読み書きせず、シェルも起動しない。席ユーザーの外部 MCP サーバー（user-tools）も同じ特権入口（`bellteam-seat-exec`）から席ユーザーとして起動する。

`SeatFs` の書き込み：`write_file({ path, content })` は席ユーザーのまま作成・上書きし（親ディレクトリも作る）、`edit_file({ path, old_text, new_text })` は `old_text` がちょうど 1 か所のときだけ置き換える（0 か所・2 か所以上はエラーで、何も書かない）。どちらも書く前に `diagramIssue(path)` と `bugLockIssue(path)` を確かめ、指摘があれば書かずにその文面を返す（`bash` の書き込み先の確認は従来のまま増やさない）。同じ呼び出しで複数のゲート（`diagram-first`・`bug-cause-lock`・`commandIssue`）が失敗する時は、最初の1件で止めず全件を改行区切りの1つの拒否文で返す（Ratchet README 8d。1件ならこれまでと同じ文面）。**書き込みの内容は `noteRead` に渡さない**（本文に README の名前が入っただけで diagram-first が読んだことにならないようにする）。

`MCP` の結果に画像（`type: 'image'` のブロック、例 `browser_screenshot`）があるときは、`mcp-backend` が捨てずに画像として返し、ドライバが `read_image` と同じく **次の 1 回の送信にだけ**貼る（本文の文字は今までどおり結果に残す）。

`SeatFs` の二つの制限：
- **Ratchet kind:"bug" 事前ロック**：Lattice が `<席の project>/.bellteam/bug-cause-lock.json` に書く未記録原因のロックを、`SeatFs` の `bash` が書き込む先（`>` `>>` `tee` `sed -i`）ごとに `bugLockIssue(file)`、コマンド全体に `bugLockCommandIssue(command)` で確かめ、ロック中の製品コードなら実行せずその文面を返す。`bindRatchet` が席の project を第3引数で受け、読む場所をその席のものにする（本体プロセスの `BELLTEAM_PROJECT` は使わない）。関数が入っていない Ratchet では無いものとして素通りし、ファイルが無い・壊れている・別席のものならロック無し（Ratchet 側の規則どおり）。`commandIssue()` の判定より前に確かめる。
- **Ratchet diagram-first**：CLI のフックに頼れないので、書き込みになり得る `bash` の前に `bellteam-ratchet.mjs` の `diagramIssue()` を直接呼び、指摘があれば実行せずその文面を返す。`bash` のコマンドは `commandIssue()` と `prCommandIssue()`（`gh pr create` / `gh pr merge` の検証。どちらか入っていれば、先に指摘したほうの文面を返す）の順に確かめる（`bindRatchet`、`ratchet` の設計図に合わせる）。
- **bash の時間切れ**：`bash` は任意の `timeout_sec`（既定 180、上限 1800。数でない・0 以下は 180、1800 超は 1800）を取る。`SeatFs` が `AbortSignal.timeout` を作り、turn の停止信号と合成して seat-process に渡す（プロセスグループごと終了）。時間切れで終わったら例外にせず `timed out after <N>s (pass timeout_sec up to 1800 for long builds)` を結果として返し、AI が続けられるようにする。停止ボタンによる中止は従来どおり turn を止める。
- **fork 席**：`port.run({ mode: 'fork', sessionName })` で動く（`ask_readonly` の分身。`src/gemini-web-mount.mjs` の `exactPort` は変えない。execution が `mode: 'fork'` を配送する経路は `f3` が足すまで `FORK_UNAVAILABLE`）。状態表の `gw-fork-*` が正本：空の `/app` を fork 専用のタブで開き、`SessionStore` は読み書きせず、停止・`callCount`・`seatId` の鍵は `sessionName`、ログイン切れは親に触れず `GEMINI_WEB_AUTH_REQUIRED`、タブは `finally` で閉じる。`SeatFs` の `mode: 'fork'` は、書き込みのツール（`bash` / `write_file` / `edit_file`）を目録に載せず読み取りツールだけを出す形を持つが、いま使う呼び出しは無い。fork を配送するときに使う。

## 6. 開発者環境限定（G2）：実行時ゲート

`src/gemini-web/` と `config/models.json` の `gemini-web` 項目は共有の `src/`・`config/` ツリーにあり、商用配布物にも入る。商用で出さない仕組みは、実行時の `developerAccessAllowed === false`（配布物では `distribution-profile.mjs` が置き換わる）だけである。この境界は「コードが無い」ことではなく「全入口で隠し、拒否する」ことで成り立つ。profile ファイルを書き換えたホストでは有効になる。配布物からの除外やその検査は作らない。

`developerAccessAllowed` は distribution の公開窓口 `distribution-profile`（定数の読み取りのみ）から members が読み、members の harness 一覧だけがゲートを持つ。下の入口は同じ一覧を読む。

| 入口 | 商用（`false`）での動き |
| --- | --- |
| `src/members/protocol.mjs:21` の検証 | 一覧から作る。`gemini-web` は `BOT_HARNESS_INVALID` |
| `src/bots.mjs:12`（seed 読み込み）と `src/bot-registry.mjs:31`（登録・復元） | 構造の検証だけ（`ALL_MEMBER_HARNESSES`）。入力のゲートは下の「members 子の問い合わせ」 |
| members 子（公開された members archive）の create・preview・update | 子は自分の `distribution-profile`（公開版は `false`）を信用しない。入力が自分の一覧に無い `gemini-web` の時だけ、親へ private effect `harnesses.read {}` → `{ harnesses: [...] }` を 1 回問い、成功だけを子の世代の間キャッシュする。親の答えに無ければ `MEMBERS_INPUT_INVALID`（400）。問い合わせの失敗はキャッシュせず、その要求だけを失敗させる。親が先に新しくなる順（Body → members）を前提にし、親へ新しい bootstrap/initialize の key は送らない |
| `src/members/profiles-mcp.mjs` の enum（create_bot, update_self, update_bot） | 同じ一覧から作る。`gemini-web` は選択肢に出ない |
| `src/bots.mjs:12`（`config/bots.json` 読み込み時の harness 一覧） | 同じ一覧から作る。商用の `config/bots.json` に `gemini-web` の席があれば `BOT_HARNESS_INVALID` |
| `list_models`・`/api/models`・`/api/harness-auth`・`/api/accounts` | 同じ一覧を読み、`gemini-web` を返さない |
| 保存済み状態の復元・取り込み | 構造の検証だけ（既知の全 id）。ゲートは入力（create・update）にだけ掛け、保存済みの `gemini-web` 席が原因で members 子が起動できなくなる経路を作らない |
| クライアント（Apple / Windows / Linux / Android） | サーバーが返した時だけ `Gemini Web` を出す |

## 7. 既存の `gemini` id の消費者（G3）

`gemini-web` は新しい id なので、`gemini`（CLI）の消費者は変えない。

| 消費者 | `gemini-web` での扱い |
| --- | --- |
| `src/harness-entries.mjs` `HARNESSES`、`config/lattice-harness-entries.json` | 載せない（席のツールは `SeatToolHub` が束ねるので設定ファイルへの同期が要らない） |
| `config/models.json` | 既存項目は触らず、`gemini-web` 項目を足す |
| usage `harnessCli`（AIの認証） | CLI 導入ボタンは出さない。`ready()`（サイドカー到達性と Google ログイン）を表示 |
| クライアントの `gemini` バッジ / 「（終了）」 | `gemini` のまま。`gemini-web` は別 id として `Gemini Web` を出す |

## 8. 失敗時の扱い

- `GEMINI_WEB_AUTH_REQUIRED`：第 4 章の待つ・知らせる・続ける。
- `GEMINI_WEB_SELECTOR_BROKEN`：Failed（第 4 章）。画面の部品が見つからない・送信が通らないときだけ。送信・停止ボタンは入力欄の枠の中だけで探す。枠は、サインアウトの画面では `input-area-v2`、サインイン中の画面では `form`（`data-test-id` が `send-button` / `stop-button` のボタン）（ページ全体のラベル部分一致は、「送信」「Stop」を含むノートブック名のボタンに当たる）。
- `GEMINI_WEB_REPLY_TIMEOUT`（gw66）：Gemini が返信を終わらせなかった（`reply timeout`、送信前に `thread still busy`、送信後に生成が始まらない `generation never started`）。Failed になり、固まったスレッドは停止ボタンを 1 回押して保存した chat URL を捨てる（`gw-stuck-exit`。`GEMINI_WEB_CONNECTOR_CONSENT` で終わった turn も同じ。gw69）。再開したチャットの最初の送信がこの 2 つで止まったときは、失敗にせず空のチャットで送り直す（`gw-send-rollover`）。次の turn は空のチャットで始まる。
- `GEMINI_WEB_RATE_LIMITED` / `GEMINI_WEB_MODEL_UNAVAILABLE`：第 3 章「上限とモデルの守り」。指定と違うモデルでは実行しない。
- `GEMINI_WEB_APPROVAL_UNAVAILABLE`：`supervised` なのに承認の関数が無いまま、変更を伴うツールが呼ばれた。何も実行せずに Failed。
- 並列：同時に動く turn の数は制限しない（席ごとに専用のタブを持ち、`awaitReply()` の待ちもツールの実行も重なってよい）。重なると困るのは、タブを前面に出して本物のマウス・キーを送る短い区間だけなので、**前面 UI ロックを 1 つ**（`createForegroundLock`、全タブで共有）置き、`Page.bringToFront` + マウス・キー入力（`send()` の Enter・ボタン押下と送信確認、`configure()` / `listModels()` のモード切替・ピッカー操作とメニューを閉じるキー）の区間を 1 つずつにする。入力欄への貼り付け、`open()` の待ち、`awaitReply()`、ツールの実行は**ロックの外**で、ロックは入力が済んだらすぐ放す。`stop()` は DOM の停止ボタンをページ内で押すだけなのでロックを待たない（別のタブがロックを持っていても止まる）。席の数の上限は置かない（タブは席ごとに `acquire` で 1 枚、`release` するまで残る。サイドカーの 1 タブあたりの使用量は実機で測っていない）。
- 出力の整形：長い `bash` / `grep` の出力は上限バイトで切り詰める。裸の `{"tool":...}` は 1 回だけ正規形式を案内して自己修復する。

## 9. 実装分担

| モジュール | 担当 | 内容 |
| --- | --- | --- |
| `gemini-web` | フリージア | `src/gemini-web/`（Driver、SeatToolHub、SeatFs、SessionStore、`<mcp_call>` 解析、試験） |
| `browser` | インク | `browser-gemini-tab`（`src/browser/gemini-tab.mjs`、本 PR のマージ後） |
| `execution` | キロ | `harness === 'gemini-web'` の turn・停止・待機（`BOT_AWAITING_USER`）・`seatStream` を `gemini-web-seat` へ接続 |
| `members` | ベロータ | harness 一覧（ゲート）と `distribution-profile` の読み取り |
| `distribution` | モリー | `distribution-profile` 窓口（読み取りのみ） |
| `runtime` | モリー | user-tools の `gemini-web` 別名 1 行 |
| 各クライアント | ラピ / アニス / ネオン | サーバーが `gemini-web` を返した時の選択・表示 |

[接続情報](module.json) / [共通の変更手順](../../module-ownership.md)
