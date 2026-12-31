# 記憶・知識の保存と検索

本branchの実装を説明する。調査起点と確認範囲は[全体図](../diagrams/README.md)を参照。[機能図](../diagrams/README.md)から、入力のscopeがどの保存先を選び、どこまで更新された時に結果を返すかを辿る。記憶と知識の責任所有者は既存どおりで、今回DBを移動・変更していない。

## 入力から保存先まで

```mermaid
flowchart TD
  Entry["MCP / HTTP<br/>最終botId・scope・操作引数"] --> Select["SeatRuntime.memoryProfiles<br/>呼出し時に必要な台帳だけ選ぶ"]
  Select --> Child["短命の席処理<br/>許可操作を確認"]
  Child --> Validate["BellTeamMemory<br/>scope → Bot → 操作の検証"]
  Validate --> Personal["personal<br/>対象Botのproject"]
  Validate --> Shared["shared<br/>root/shared"]
  Personal --> Memory["memory/memory.db"]
  Shared --> Memory
  Personal --> Rag["rag/notes・INDEX.md・index.db"]
  Shared --> Rag
```

MCPの`runBellTeamTool`とHTTPの`createBotApi`が入口。席分離構成では`SeatRuntime.memory → call → run-seat-runtime.operate → BellTeamMemory`、分離しない構成では同じBellTeamMemoryへ直接接続する。前者も親でDBやscope検証を複製しない。

| 窓口 | 渡す台帳・検証 | 保存/返却 |
| --- | --- | --- |
| `initialize` | 全Botのid/project | sharedと各personalへ`ensureScope`。通常操作ごとには呼ばない |
| `ensureScope(botId, scope)` | sharedは0件、それ以外は対象1件 | `scopeRoot`を直接使用。独自にnormalizeScopeを追加しない |
| 通常メソッド | sharedは0件、それ以外は最終引数botIdの対象1件。未知Botは空配列 | `normalizeScope → requireBot`と各メソッドの検証順を子で保持 |
| `scopeRoot` | sharedはroot/shared、personalは台帳のproject | APIの文字列をそのままpathへ連結しない |
| `ensureMemory/ensureRag` | 検証済みscopeのdirectory | 記憶directory、知識raw/notes、INDEX初期値とDBschemaを用意 |

通常scopeの省略/nullはpersonal、不正値は拒否する。MCP/HTTPの最終引数の優先、新Botを呼出し時に見つける性質は第一段で保持した。ここをactorやURLのIDで固定する変更は認可の変更になるため、転送量整理とは分ける。

## 記憶：原文・判断・根拠を一緒に保存する

```mermaid
flowchart TD
  Operation["remember / reviseMemory"] --> Validate["scope・Bot・本文を確認<br/>DBを開く"]
  Validate --> Transaction["BEGIN<br/>原文・判断・根拠を更新"]
  Transaction --> Remember["remember<br/>同kind・同本文は既存activeを使用"]
  Transaction --> Revise["reviseMemory<br/>旧判断をsuperseded・新IDをactive"]
  Remember --> Commit["COMMIT"]
  Revise --> Commit
  Transaction -->|"更新失敗"| Rollback["ROLLBACK<br/>元エラーと失敗を保持"]
  Commit --> Close["DBを閉じる"]
  Rollback --> Close
  Close --> Return["IDと状態を返す<br/>終了失敗も捨てない"]
```

| 操作 | 実関数と内部の処理 | データ所有・失敗境界 |
| --- | --- | --- |
| 保存 | `remember` | raw_eventsを追加。同kind/本文のactiveがあればimportance最大値と時刻を更新し、そのIDへevidenceを追加。なければ新assertion |
| 改訂 | `reviseMemory` | 対象activeの存在とkindを確認。旧行をsuperseded、新行のmetadataにsupersedesId、revision原文と根拠を同transactionへ |
| 固定 | `pinMemory` | active行のmetadata.pinnedだけ更新。新記憶や新原文を作る操作ではない |
| 成長へまとめる | `consolidateGrowth` | まずrememberでgrowthを保存。その後、同じDBの元IDを順にconsolidatedへ。無いIDとpinnedは飛ばす |
| 記憶を探す | `recallMemory` → `searchMemories` | activeだけを返し、本文・kind・importance・metadataを公開。superseded/consolidatedは検索候補から外す |
| DB接続 | `openMemory/closeDatabases` | SQLite WALとschema/索引を準備。初期化・実処理・rollback・closeの失敗を保持しAggregateErrorへ結合 |
| 分身の読み取り | `recallMemory/searchKnowledge`（`readOnly: true`）→ `withStoreSnapshot` | 分身の席（seat MCP SK04）だけが渡す。プロジェクトフォルダ内は書かない（オーナー契約 2026-11-10、-wal/-shm も含む。mode=roで開いても-shmが書き換わると実測）。`memory.db`/`index.db` と `-wal` を同じ瞬間の写しとしてOSの一時フォルダへ複写し（複写の前後で ino・size・mtimeNs が変われば複写し直す）、写しは源の置き場ごとに1つ残して使い回し（源の ino・size・mtimeNs が変わった時だけ複写し直す。同じ源の読みは1本ずつ、残すのは最大4置き場）、写しを開いて検索する。無い置き場は作らず、空のメモリDBとして空の結果を返す。`ensureRag/ensureMemory` は呼ばない |

記憶1件の`status`の移り方：

| state | event | next state |
| --- | --- | --- |
| なし | `remember`（同kind・同本文のactiveなし） | active |
| active | `remember`（同kind・同本文） | active（重要度と時刻を更新し、根拠を追加） |
| active | `reviseMemory` | superseded（新しいIDの行がactive） |
| active | `pinMemory` | active（metadataの`pinned`だけ変わる） |
| active（固定なし） | `consolidateGrowth` | consolidated |
| active（固定） | `consolidateGrowth` | active |
| superseded・consolidated | `reviseMemory` / `pinMemory` | 変わらない（対象が無いとして断る） |
| 保存中の失敗 | rollback | 元のまま |

状態はDBの列だけが持ち、再起動しても変わらない。superseded・consolidatedから戻る操作はない。

`consolidateGrowth`全体は一つのtransactionではない。growth保存後に元記憶の整理で失敗しても、growthが未保存とは言えない。`remember/reviseMemory`のtransaction境界と同じ図へ潰さない。将来ここを変更するなら、重複記憶と原文/根拠の保持を記憶担当と合わせる。

## 知識：本文と検索用の索引を分ける

```mermaid
flowchart TD
  Record["recordKnowledge<br/>題名・本文・scopeを検証"] --> Note["notes/id.mdを保存"]
  Note --> Index["INDEX.mdへ項目を追記"]
  Index --> DB["documentsへupsert<br/>以前の節索引を除く"]
  Search["利用者が検索を要求<br/>searchKnowledge / recallMemory"]
  Search -->|"readOnly（分身）"| Snapshot["一時フォルダへ写す<br/>プロジェクト内は書かない"]
  Snapshot --> Sync
  Search --> Sync["検索前に必要な索引を更新<br/>ICU版・未索引の行を確認"]
  DB -.->|"知識検索の入力"| Sync
  Memory["記憶DB"] -.->|"両検索の入力"| Sync
  Sync --> FTS["語と2文字列で検索<br/>完全一致と部分一致を分ける"]
  FTS --> Results["知識は節の抜粋・行番号<br/>記憶は本文または抜粋"]
  Note --> Rebuild["明示rebuildKnowledgeIndex"]
  Rebuild --> Transaction["DB内をtransactionで再構築<br/>失敗時は旧DB内容へrollback"]
  Transaction --> DB
```

`recordKnowledge`はMarkdown→INDEX.md→documentsの順で、複数ファイル/DBをまたぐtransactionではない。途中の失敗を全て未保存と呼ばない。`rebuildKnowledgeIndex`はnotesを読んでDBだけを作り直す。MarkdownとINDEX.mdを削除する修復ではない。

| 責務 | 関数 | 処理内容 |
| --- | --- | --- |
| 保存形式 | `knowledgeMarkdown/parseKnowledgeMarkdown/appendIndex` | JSON値のfrontmatterと本文を往復、INDEXは人が辿るリンク。書込順序を所有するのはservice |
| 知識DB | `openKnowledgeDb/upsertKnowledge` | documentsが検索入力。更新時は該当documentsのsections/section_indexを無効化 |
| 索引同期 | `syncMemoryIndex/syncSectionIndex` | ICU版を含むINDEX_VERSIONを確認し、版変更時は索引再生成、通常は未索引の行/文書だけ追加 |
| 原子的な索引変更 | `inOneTransaction/indexIsCurrent/markIndexCurrent` | BEGIN IMMEDIATE→内容と版→COMMIT、rollback失敗も元例外と保持 |
| 語の作成 | `wordTokens/pairTokens/queryTokens` | NFKC/小文字化、ICUの日本語単語と2文字列、短いひらがな語の除外。外部AIやembeddingは呼ばない |
| 検索式 | `splitQuery/matchExpression` | 空query拒否、FTS式をescapeして構成。空白なしの番号/filenameはliteralとして後段判定 |
| 並びと一致 | `searchMemories/searchSections/markNearMatches/capNearMatches` | BM25と補助順、文書内は最良節1件、部分一致は最大5件。literal完全一致があれば部分を落とす |
| 節と結果 | `markdownSections/knowledgeItem/memoryItem/excerpt` | code fence内の見出しを分割に使わず、見出しの道筋・行・抜粋を作る |
| 統合検索 | `searchKnowledgeItems` | 同scopeの知識を先、長期記憶を後に結合してlimit。recallMemoryは記憶のみ。知識の項目は当たった節の本文を`body`（先頭2000字まで）でも返す。保存先の相対pathを開けない席（Gemini Web・遠隔席）が節を読むため。`excerpt/path/line`は不変 |
| 読取専用の`scope:"both"` | `recallMemory/searchKnowledge`の入口だけ | personal→shared順に各storeへ同じlimitを別々に適用（bm25の点は2つのDBで比べられない）。各項目に自分の`scope`を付け、revise/pinが別のstoreへ行かない。既定はpersonalのまま。`normalizeScope`は書込み用で`both`を通さない。fork席は4つの読取元を1回の`withStoreSnapshot`で固定順（personalの知識・記憶、sharedの知識・記憶）に写す。MCP schemaのenumはモリー（t02f）と合わせる |

検索は完全な読取専用ではなく、欠けた索引を同じscope内で作る。HTTP/MCPの呼出元へDB接続を渡さず、検索moduleには既に開いたDBだけを渡す。旧trigram索引は互換の残存物で、現検索が使うのはmemory_index/section_index。この整理で勝手に旧索引を消さない。

実装：[memory-service.mjs](../../../../src/memory-service.mjs)、[memory-search.mjs](../../../../src/memory-search.mjs)、[seat-runtime.mjs](../../../../src/seat-runtime.mjs)。参照する局所試験はmemory-service、memory-search、memory-search-integration、各database-init/write/close/transaction-error、seat-memory、knowledge-rebuild-retention。今回これらを再実行したという意味ではない。
