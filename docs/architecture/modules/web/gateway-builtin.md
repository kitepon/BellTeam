# Web受付固有の内蔵版戻し

Web担当の正本。固定資材のreader/配置は[runtime](../runtime/web-gateway-release.md)、Owner認可・共通排他・ledgerへの登録は[integration](../integration/README.md)が所有する。ここでは`http-gateway-process.mjs`の内蔵版選択/採用状態、`web-gateway-control.mjs`の予約境界、`web-gateway-update-adapter.mjs`の固有adapterだけを扱う。

```mermaid
flowchart TD
  Owner[Owner release POST: versionId builtin] --> Control[既control.reserve / completion]
  Parent[親: 同image distribution確認済builtinSourceCommit] --> Adapter[Web固有update adapter]
  Ledger[integration: 既共通ledger / 同UUID] --> Adapter
  Adapter -->|source一致・apply| Replace
  Control -->|finish後だけ| Replace[process.replace builtin]
  Fixed[親起動時の固定appRoot] --> Replace
  Replace --> Share[旧子へasset-version: 親が決めた内蔵版key・固定appRoot → ack]
  Share -->|ack無し・error| Fallback
  Share --> Ready[旧子の横で固定appRootからそのkeyで起動・同port reusePort・自分のprobePortでready]
  Ready --> Assets[readyの実assetVersionを既catalogへ登録]
  Ready --> Adoption[atomic採用: currentVersionId null / previous SHA又はnull]
  Adoption --> Stop[その後に旧子へclose: 既5秒drain・OS/IPC/stdio close待ち]
  Adoption --> Reload[親再起動: 明示current nullは固定appRoot]
  Reload --> Previous[previous SHAは既readerで再確認・旧asset route登録]
  Ready -->|起動又は保存失敗| Keep[新子だけ回収・旧子はそのまま配る / 成功にしない]
  Ready -->|EADDRINUSE: SO_REUSEPORT無しの子| Fallback[従来順: 旧子drain→起動、失敗は旧descriptor再確認・旧受付復旧]
```

公開制御の入力はSHA64又は文字列`builtin`だけ。任意path/command/sourceを受け取らない。`builtin`は既readerへ渡さず、親生成時の`appRoot`に固定したdescriptor `{versionId:null,appRoot,protocolVersion:1}`を使う。通常SHAは既readerのdescriptorとsourceCommit/platformをそのまま保持する。

`createWebGatewayUpdateAdapter({gateway,builtinSourceCommit,prepare})`は既current/capture/available/canRollback/prepare/applyを提供する。gatewayは同processを返すclosure、prepareは公開prepareGatewayReleaseの注入。同image distribution由来の確認済sourceSHA40を親が一度だけ渡し、controllerや公開bodyから補完しない。確認値がnull/不正なら内蔵currentは不明null、builtin戻し不可。currentは既version tuple、captureはgeneration:null/pid、availableは実process pidの有無。共通ledgerが計画/UUID/guard/成功確認を所有し、固有helperはそれを複製しない。

builtin targetのorigin/version/sourceCommit/digest:nullが確認済sourceと一致する場合だけcanRollback/prepare/applyを通し、applyは`replace('builtin')`の実Promiseを返す。別sourceや不整合targetはUPDATE_ROLLBACK_UNAVAILABLE、reader未供給はUPDATE_EXECUTOR_UNAVAILABLE。通常SHAはprepareでversion/sourceとcatalogのprotocol/platformを既条件で確認し、相違をUPDATE_TARGET_CHANGED/UPDATE_INCOMPATIBLEで拒否する。path/URLを新たに受け取らず既descriptorを起動へ転記しない。共通import/登録と親の確認済source注入はMollyが担当する。

採用記録は既schemaのまま、`currentVersionId:null`を内蔵版の明示採用として許可する。欠落/不正型/文字列builtin/未知SHAを内蔵版へfallbackしない。保存はready後・旧子停止前、失敗すれば新子だけを回収し旧子が配り続ける（従来順の時は旧子へ復旧する）。現在版の公開値はnull、操作対象はbuiltinで区別する。同版の再予約は既制御の冪等処理を使い、履歴/data/希望/ledgerを巻き戻さない。

asset catalogへnullやbuiltinという仮keyは追加しない。実子readyのassetVersionを登録する。再起動時は直前SHAの資材を再確認して旧URLへ接続する。全世代asset一覧の親再起動を跨ぐ保持は既shortcutの範囲外。

既Owner認可/内部403・finish前cancel・共通mutex/completion・prepare拒否時の旧子維持・同port・5秒drainは変更しない。親closeは交換中の旧子と新子の両方を止める（95eef79bの重ねた交換、[integration](../integration/README.md#公開web受付の二プロセス化初回差分)）。未配置Host設置や署名/実root受入は固有層から補完しない。process/control直接境界は`test/web-gateway-builtin.test.mjs`、adapter直接境界は`test/web-gateway-update-adapter.test.mjs`。人工descriptorと実子/HTTP/一時採用fileを使う。

新旧が並ぶ間、どちらの子も新旧両方の`?v=`資材を返す。旧子は新子の起動前に`asset-version`で新版（内蔵版は親が決めたkey）を版表へ足してackし、新子は旧版をassetCatalogで起動時から持つ。資材は各版の準備済みrootから返し、版を混ぜない。ackできない旧子とは重ねずに従来の順で交換するので、新しいページの資材要求が旧子で404になる時間は無い（Epinel差戻し 11/15）。

## 受付子の状態

`http-gateway-process.mjs`の`createHttpGatewayProcess`が持つ、今の動きの状態図。

```mermaid
stateDiagram-v2
  [*] --> Stopped
  Stopped --> Starting: start（採用記録を読む）
  Starting --> Serving: 子がready・/healthz 200
  Starting --> Stopped: 起動失敗・記録不正
  Serving --> Exchanging: replace（新子を横で起動）
  Exchanging --> Serving: 採用を保存して旧子を停止
  Exchanging --> Serving: 起動・保存失敗（旧子のまま）
  Exchanging --> Replacing: 版表かportを共有できない
  Replacing --> Serving: 旧子停止後に新子ready、又は旧版へ復旧
  Replacing --> Recovering: ready確認の失敗、又は復旧も失敗
  Serving --> Recovering: 子が想定外に終了
  Recovering --> Serving: 子の再起動に成功
  Stopped --> Closed: close
  Starting --> Closed: close
  Serving --> Closed: close
  Exchanging --> Closed: close
  Replacing --> Closed: close
  Recovering --> Closed: close
  Closed --> [*]
```

## 公開受付が返すもの（a487、2026-11-22、Owner「ブラウザ版を廃止しよう」「今すぐ廃止しよう」）

公式BellTeamはネイティブアプリだけになる。公開受付（`http-gateway.mjs`）はブラウザ画面を持たず、アプリが使う入口だけを通す。画面コード（`web/`）、資材表、静的配信（受付の枝、本体の`staticFile`）は撤去済み。

```mermaid
flowchart LR
  Apple[iPhone / iPad / Mac] -->|/api/*| Gate
  Win[Windows] -->|/api/*| Gate
  And[Android] -->|/api/*| Gate
  Lin[Linux] -->|/api/*| Gate
  Mon[配布・監視] -->|/healthz| Gate
  Old[古いブラウザ・ブックマーク] -->|それ以外の全path・全method| Gate
  Gate{公開受付 http-gateway} -->|/api/* と /healthz: そのまま転送| Biz[業務process 認可・応答]
  Gate -->|それ以外: 業務processに問い合わせず| Lang{Accept-Languageの最優先がja / ja-*}
  Lang -->|はい| Ja[410 text/html lang=ja 「BellTeamのブラウザ版は終了しました」<br/>x-bellteam-gateway-version]
  Lang -->|いいえ・指定なし・*| En[410 text/html lang=en 「The BellTeam browser version has ended」<br/>x-bellteam-gateway-version]
  Biz -->|API以外のpath| NotFound[404 NOT_FOUND]
```

| 経路 | 扱い | 使うクライアント |
| --- | --- | --- |
| `/api/*`（一覧・会話・SSE `/api/events`・アバター `/api/bots/:id/avatar`・添付・`/api/session`・設定・更新ほか） | 変えない（そのまま業務processへ転送） | 全ネイティブアプリ。Apple/Windows/Androidのログイン表示は`/api/session`を開き、`/`は開かない（`LoginView.swift`、`AccessLogin.cs`で確認） |
| `/api/auth-mediation/provider`（WebSocket upgradeのみ。リテラル一致、クエリなし、Cookieも座席の資格情報もなし） | そのまま業務processへ転送。認証は端から端まで子のF26が行い、受付も業務processのこの経路も判断しない。クエリ付き・別パスは410 | Rapiの拡張（プライベートなプロバイダ入口） |
| `/healthz` | 変えない | 配布・監視 |
| それ以外（`/`、`/index.html`、`/app.js`、`/sw.js`…） | 画面を返さず、410と終了のお知らせだけ。お知らせは日本語と英語の固定ページの2つで、`Accept-Language`のq値が一番高い言語（同じ値は先に書かれた方。q=0と数でないqは無視）が`ja`・`ja-*`なら日本語、それ以外は英語。どちらもtitle・iPadを含むアプリ一覧・ソースコードと https://bellteam.kitepon.dev/ へのリンクを持つ。セッション確認もファイル読みもしない。`x-bellteam-gateway-version`に受付の版を載せ、列車の反映を外から確かめられる | なし |

- 起動・版交換のready確認（`http-gateway-process.mjs`）は、新子専用のportを通じてBodyの `GET /healthz` を1回読む。利用者セッションの初期化前でも、実際の転送経路を確認できる。
- 版交換の取り決め（子への`asset-version`送信と`asset-version-ack`）は変えない。画面資材が無いので子は形だけ確かめて即ackする（旧親は従来どおり待てる）。第4引数（過去版の資材root）は読まない。
- 版交換の試験は、受付がどの版か（内蔵か署名版か）を画面の中身ではなく`x-bellteam-gateway-version`で見分ける。
- 配布: web-gateway artifactは`web/`を含まない（`module_artifact_package.py`、`package-server.mjs`）。release検証が要るのは`payload/src/http-gateway.mjs`など受付のコードで、`payload/web/assets.mjs`は要らない（既存の旧releaseに残っていても害はない）。
- 既にブラウザへ登録済みのService Worker（`/sw.js`、通知用）は更新できず残るが、画面は出ない。Web通知の送出と`webPush`設定（アプリの設定一覧にも出る）は通知/usage（ミカ）の契約で、別工程として撤去を依頼する。
