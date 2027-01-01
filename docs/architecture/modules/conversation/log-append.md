# 直接会話ログの追記境界

[会話の保存責任](README.md#保存と実行結果の変換)と[全体図](../diagrams/README.md)に接続する。Owner指定のクラッシュ恒久修理はモリーが親/writerを持ち、読取固有部品はN102が持つ。

追記の順序: 呼び出し元(Messenger、状態・途中発言のcallback)の追記を同じwriterで直列化し、同じFDの末尾1byteを確認して、非LF末尾ならLFを足す(元のbytesは変えない)。1recordのJSON＋LFを追記し、fsync（種別の無い途中の言葉と`delivery-summary.v1`だけは省く。受け取ったmessage、配送状態、`answer`/`error`の言葉、`appendDurable`は必ずfsync）・closeした後で、既存のonMessage(保存後の通知)を呼ぶ。不正な確定行はConversationStoreが局所診断する。流れは[module.c4](module.c4)の view `conversation_d_log_append`。

公開I/Oは既`append(record) -> Promise<void>`のまま。保存前のJSON化失敗・末尾読取失敗・write/fsync/close失敗はrejectし、onMessageへ到達しない。通知の同期throwは既保存を取り消さずrejectする。どの失敗も次の追記queueを永久拒否にしない。同writer以外の第二writerは生成せず、module交換の既writer lockを維持する。

既JSONLは切詰め・上書き・NUL除去しない。完全JSONだがLF無しの末尾はLFで確定し、途中JSON/NULの末尾もそのまま独立行にする。前後の有効記録を維持し、不正記録を有効なJSONへ推測変換しない。確定不正行の扱いと本文を含まない診断は読取側の契約で定める。HTTP/MCPの入力schema・既message ID・配送結論・通知の宛先は変えない。fsyncするrecordは保存済みと通知する前の永続化を要求する。省くrecordは、機械の停電（processの再起動ではない）で末尾の数秒分が失われ得る（言葉はCLI自身の記録に残る）。fsyncは停電時のストレージ機器の保証までは代替しない。

通常親のcreateConversationServicesはonLogCorruptionを同Diagnostics.recordへ接続する。親の耐久受領（DurableMessageReceipts）のStoreも同じonLogCorruptionを受ける：application-services→createDirectReceiptAssembly→DurableMessageReceipts→`new ConversationStore({logPath,onCorruption})`（a126、2026-11-15。親の書出し・Owner出力の読取りで見つけた不正行がstderrだけに残っていた）。固定MESSAGE_LOG_INVALID/codeと物理line/offset/length/reasonだけを保存し、本文/自由例外は渡さない。診断の拒否はStoreが同固定DTOのstderrへ退避し、有効履歴の取得を止めない。子processでも既定stderr診断は保持する。

2026-11-06の[耐久受領](durable-receipt.md)では直接writerを親安定実体へ移す。子は同親effectへ追記し、同ファイルの第二writerを作らない。既append/fsync/通知の順序とRoom writerは維持する。
