# 会話子のchannel: 機能・データ流・状態遷移

2026-12-10。所有: N102（会話・履歴）。対象ファイルは module.json の source に載せた `src/conversation-channel.mjs`（peer）、`src/conversation-entry.mjs`（子の入口）、`src/conversation-streams.mjs`、`src/conversation-input.mjs`、`src/conversation/{callbacks,effects,native,requests}.mjs`。転送の枠（`src/module-streams.mjs`, `src/module-ipc.mjs`）と親組立（`src/conversation-ipc.mjs`, module-process）はruntime（モリー）の所有で、ここでは契約（port）としてだけ描く。

## 機能とデータ流

```mermaid
flowchart LR
  Parent[親 conversation-ipc: runtime所有] -- port: IPC endpoint --> PeerP[peer side=parent]
  Child[子 conversation-entry] -- port: IPC endpoint --> PeerC[peer side=child]
  PeerP --> Streams[module-streams: open/data/end/closed frame / runtime所有]
  PeerC --> Streams
  PeerC --> Req[conversation/requests: 要求の閉DTO検査]
  PeerC --> Cb[conversation/callbacks: callback closure]
  PeerC --> Eff[conversation/effects: 親effectの呼出]
  PeerC --> Nat[conversation/native: native実行の依頼]
  Child --> Input[conversation-input: 入力正規化]
```

## 公開 port（契約）

| port | 提供 | 使用 | 入出力 | 失敗 |
| --- | --- | --- | --- | --- |
| IPC endpoint | runtime（process/fork の ChildProcess） | peer（両側） | send(frame,cb) / on message / on disconnect | 切断は CONVERSATION_IPC_DISCONNECTED |
| peer.fail(cause) | peer | stream failure・call失敗 | cause → pending/running全拒否 → endpoint.disconnect() | 一度だけ。dead後は無視 |
| 切断の記録 | peer | 運用診断 | 子: CONVERSATION_CHILD_EXIT_ORIGIN{origin,failureCode} / 親: CONVERSATION_PARENT_PEER_FAILED{failureCode,reason} | 記録失敗は握る |
| stream write | module-streams（runtime） | peer.write | open frameのstream idは**送信順で単調増加**（受信側が id > lastReceived を要求） | 順序違反は受信側が CONVERSATION_STREAM_INVALID で切断 |

## channelの状態遷移

```mermaid
stateDiagram-v2
  [*] --> open: peer生成 (endpoint connected)
  open --> open: call / accepted / result / stream open-data-end-closed
  open --> dead: fail(cause) [stream不正・idle・peer不正・effect不正]
  open --> dead: endpoint disconnect (相手が閉じた)
  open --> closing: close(exit / exitWriter)
  closing --> dead: endpoint.disconnect()
  dead --> [*]: pending全拒否 / running解放 / onDisconnect(error)
```

- 子が dead になる原因は origin で区別する: parent_disconnect（親が閉じた）/ peer_failure（子自身が不正を検出）/ exit_control。parent_disconnect の根は親側の fail() で、親は CONVERSATION_PARENT_PEER_FAILED に原因を残す。
- 親が受信した不正frameで fail() した場合の連鎖: 受信検査 → streams.failure → peer.fail → endpoint.disconnect() → 子 parent_disconnect。
- 切断後の復帰: 親の childClosed/reaped → runtime が新世代の子を起動。会話側は自力で再接続しない。
