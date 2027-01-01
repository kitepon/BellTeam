# 受入済み商用イメージを内部へ反映する

オーナーのサーバーへ入れる前の確認（3 つの確認と、保存済みデータを書き換える変更の操作）と、本番用置き場へ昇格させる前の確認の区別は [AGENTS.md](../AGENTS.md) の「本番と反映」に従う。オーナーのサーバーへ入れる時は、センチが確認した対象 SHA・image を使う（配布・image 実装担当はモリー、実行判断はトロニー）。本番用置き場へは、オーナーのサーバーで使った同じ digest を昇格する。

正規入口は引き続き`scripts/deploy.sh`一回。imageを指定しない従来のbuild経路も残る。内部の停止・再作成の個別許可とメンバーの稼働条件は維持し、試験合格だけを本番実行許可とはしない。

## 開発者用の置き場と本番用への昇格

置き場は二つだけで、製品に切り替えの設定はない。開発者用は先行公開（prerelease）の更新カタログ、本番用は Latest の更新カタログ。開発者用を読むのはオーナーのサーバー（内部 Compose 差分の `BELLTEAM_UPDATE_CHANNEL: candidate`）と試験の箱だけで、利用者は本番用を読む。

### 開発者用（main へ入るたび自動）

`developer-channel.yml` が main への取り込みごとに動く。**リリースビルドは明示の `workflow_dispatch` だけ、という規則に対するオーナーの例外で、開発者用の置き場に限る**（オーナー裁定 2027-01-01、K-BYY29B）。本番用へ出す操作は手で始める。

- いまの開発者用カタログの各行が作られた commit と比べ、中身が変わった部品（本体と各部品）だけを作る。比べる対象は、部品を作る側のファイル一覧。`src` をまるごと梱包する部品は入口から名前でたどれるファイル（と、名前で呼ばれないデータ）、本体はどれかの子だけが読むファイルを除いた残り（置き場所を決められないファイルは本体を作る。`scripts/developer_channel.py`）。
- 作れた部品の行だけを差し替えて署名し、先行公開する。失敗した部品は前の行のままで、次の取り込みでもう一度作る。試験・承認・待ち時間は置かない（本体 image の作成 workflow が持つ試験はそのまま通る）。カタログ用の pull request は作らない。
- 実行は一度に一つ。待っている間に次の取り込みが重なったら、最新の一つだけが動く。
- 利用者向けの変更内容は、commit の末尾に `Release-Note: <日本語の一文>` を書いた行が、本番用の版より後の分だけ集まる。一つも無い部品は「内部の改良です。」になる。昇格は署名済みの資材をそのまま出すので、後から文面は直せない。
- 新しい部品の行は自動では増えない。増やす時は従来どおり、読める本体を先に出してから手で追加する。

### 試験した版を名指しで入れる

main への取り込みのたびに新しい候補が出るので、試験と入れ替えの間は、試した tag を名指しする（[仕組み](architecture/modules/distribution/production-first.md#naming-the-tested-catalog)）。サーバーの host で、本体 container に対して実行する。

```sh
docker exec --user 1001 <本体container> node --input-type=module -e "
import {createUpdateClients} from '/app/src/container-update-client.mjs'
const c = await createUpdateClients(), tag = process.argv[1]
console.log(await c.module.checkCatalog(tag), await c.container.checkCatalog(tag))" updates-YYYYMMDDTHHMMSSZ
```

二つとも `verified` を確かめてから入れ替える。入れ替えが終わったら、最後の tag を付けずに同じものを実行して名指しを解く。更新画面の再確認でも解ける。この機能より前の本体へ本体を替えると名指しが効かなくなるので、部品を先に替える。

### 本番用への昇格（手で始める、1 日 1 回）

開発者用で動かして確認した先行公開の tag と、昇格前の確認の記録先を指定して実行する。最新でなく、少し前の版でもよい。候補カタログは直前の候補の行を引き継ぐので、**全部の行（本体の digest と各部品の版）がオーナーのサーバーで動いているものと同じ tag だけを昇格する**。

```sh
gh workflow run promote-update-catalog.yml --repo kitepon/BellTeam --ref main -f promote_tag=updates-YYYYMMDDTHHMMSSZ -f result=<記録先>
```

作り直しも署名し直しもしない。資材の署名を確かめ、本体 image の `latest` / `preview` をそのカタログの digest へ向け、公開対象を安定版の条件で確かめてから、同じ release を Latest にする。いまの Latest より古い tag は、導入済みの更新側が拒むので止まる。途中で失敗したら同じ tag でやり直す。カタログは作成から 7 日で期限切れになる。

開発者用が動いている間、`config/update-catalog.json` は実行時に組み立てる置き場で、repo の内容は更新されない。その内容を手で公開すると、開発者用の版より古い部品を並べることになる。

## 反映前に揃えるもの

- cleanなmain checkoutと、センチが受け入れた`repo@sha256:完全digest`。候補imageのsource revision/distribution.jsonと対象Git SHAの対応、arch・CLI実版・必要な試験結果を照合する。latestタグや別の再buildを代用しない。
- [内部Compose差分](../distribution/internal/README.md)の保存先、既存HOME/data/Throughline追加bind/Cursor volume、内部profileの固定SHA/hash。imageが同じでも実効profileは内部で異なることを記録する。
- 整合したデータの復旧点と旧image、Cursor volumeを含む戻し方。処理待ち一覧の控えだけを全データbackupと呼ばない。
- 既存の稼働条件と反映担当。作業中の席を止めてquietを作らず、結果不明の配送も別に正規復旧へ渡す。

## 実行経路

通常の候補作成workflowは、各archの `server-image-ca-<arch>-<attempt>` に、CA採取に使用したlocal image IDを含む `image-built.json`、OS bundle原bytesをbase64・Node同梱根と採取Nodeの既定CAを別のPEM配列として保存した `roots.json`、push後の同image IDとRepoDigestsを含む `image-published.json` を保存する。`server-image-index-<attempt>` は登録したindexのraw JSON・source・参照を保存する。どちらもworkflowのrun/attemptに属する資料で、失敗時の不完全な資料も残る場合がある。

反映担当とセンチは、image ID・arch・source label・roots内のdistribution sourceと、公開index/各manifest/configの対応を照合して同じ製品imageへ結ぶ。OS bundleとNode同梱根の内容を判定し、必要な通常TLSと製品互換を確認してから受け入れる。資料の存在だけではCA合格やreview固有設定への互換・配備許可にならず、過去imageの不足原本を補完しない。Node同梱根のPEM配列は [tls.rootCertificates](https://nodejs.org/api/tls.html#tlsrootcertificates) の取得結果で、稼働環境の追加根や実効TLSの確認とは分ける。

`roots.json` の `nodeDefaultRootsPem` は、同じ固定local image IDから起動した採取プロセスでの [tls.getCACertificates("default")](https://nodejs.org/api/tls.html#tlsgetcacertificatestype) の原PEM配列。`nodeBundledRootsPem` は従来の同梱根として別に保持する。採取には製品設定・稼働volumeを渡さず、配備先の環境変数/起動flag/追加CA・アプリが明示するca設定や後から変更する既定根を再現するものではない。CA採取失敗を同梱根で代替せず、既workflowの失敗と不完全artifactとして扱う。通常TLSの実接続と、稼働設定に対応するCA受入は反映前に別途確認する。

受入済みdigestと観測から除く実行担当Botを環境変数へ指定し、正規入口を呼ぶ。

```sh
BELLTEAM_DEPLOY_IMAGE='ghcr.io/kitepon/bellteam-server@sha256:受入済みの完全digest' \
BELLTEAM_DEPLOY_QUIET_EXCEPT='bot-実行担当' \
sh scripts/deploy.sh
```

入口はcommitをGitHub mainへpushし、本番checkoutをff-onlyで取り込んで処理待ち一覧を控える。指定image経路は本番側で切り離した`scripts/deploy-image.sh`へ進み、次の順で一度反映する。

1. 公開compose＋内部overlayをrepo絶対pathで指定する。projectはbellteam、内部profileは同checkoutのsrc/distribution-profile.mjs。
2. 指定 digest を取得し、その image から互換の Cursor 更新 script と updater 用 compose を読み出す（a451 以降 `bellteam-update-cursor` は空の互換入口）。本体を停止しない。
3. 既存 quiet① → 互換 updater 段 → 既存 quiet② → 同 digest の compose up。再 build せず、up 時も別 image を pull しない。
4. 既存のdeployログ/exit、health、実CLI版とBot状態を返す。反映担当は実image/source/profile/永続状態も照合する。

抽出updaterは同じrepo cwd/COMPOSE_FILE/project/image/profile環境を引き継ぐ。共有update-cursor.shは書き換えず、内部adapterで既存2地点のquietを維持する。public installerのstop→Cursor→upと同じ停止順だとは説明しない。

取得・抽出・quiet①の失敗ではCursor/upを実行しない。Cursor失敗/quiet②失敗ではupしない。旧本体は入替前まで稼働するが、Cursor更新を試みた後のvolumeは変更されている場合がある。旧imageだけで全CLIが元に戻るとはせず、受入済みの復元手順を使う。結果不明時に入口を二度呼んだり、旧本文を自動で送り直さない。
