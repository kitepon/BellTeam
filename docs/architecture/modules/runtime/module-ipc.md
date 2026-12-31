# 共通の有限IPCとstream

所有モリー（runtime/module.json）。既membersの低層endpointを`src/module-ipc.mjs`へ移し、業務context/DTO/actor/readyは各module固有adapterが注入する。membersは従来status集合・エラーprefixとstream無しを維持し、read pinを含む公開意味を変えない。

`createModuleEndpoint(endpoint,{validateResult,onRequest,onDisconnect,afterResponse,afterResult?,streamed=false,errorPrefix='MODULE',statusCodes?})`はcall/pending/counts/running/send/fail/reaped/close/snapshotを返す。call(kind,method,params,context,{timeout=60000,beforeSend})のPromiseは実終端`.completion`を持つ。kind別root/effect/callback64（共通MODULE_CONCURRENCY）、projection1、その他16、body16MiB/envelope64KiB/業務buffer64MiB/control1MiB、ACK5秒（撤去設計: 下の「Body stall」）、caller deadline60秒を保持する。期限/断線はpending completionを解放しない。reapedはOS/pipeと親effectの実終端を確認したcontrollerだけが呼ぶ。

`afterResult(task,value)`がPromiseを返すとmetadataをcallerへ返した後も、そのPromiseが終わるまでroot credit/実completionを保持する。大list/private snapshotの実読取・反映ACKをここへ結び、metadata ACKだけで次世代へ移らない。taskはid/kind/method/context、beforeSendで同期に登録できる。afterResponse(message,value)は返信の送信後で、exit→disconnectはここから行う。

`drainIncoming()`は受信済parent effect/callbackとafterResultの実commitを待つ。子のOS/pipe終了後も親保存が残る場合があるため、固有parent channelはこの関数を公開し、controllerはその終端後だけreapedを呼ぶ。切断後にreapedを待つoutgoing credit自体は含めず、循環を作らない。

streamed:trueのendpointは既open/data/credit/end/closed/abort/rejected/controlを同channelのstream機構へ渡し、`createModuleStreams(...,{rpcFrames:true})`はcall/accepted/resultをRPCへ渡す。未知frameは拒否する。`module-streams.mjs`は既conversation実装の共通移管で、256KiB/4credit/8stream（4はcallback/continuation予約）、履歴は同snapshot AsyncIterableの逐次JSON。既conversation-streamsは再exportだけにし同じ契約を参照する。履歴laneの総量制限無しは既意味を保ち、他body96MiB+64KiBを緩和しない。 失敗または`close()`でstreamsを閉じても`message`listenerは外さない（`disconnect`だけ外し、`dead`で以後のframeを捨てる）。同じreadに未処理frameが残る間にlistenerが0になりchannelが閉じると、Node 26のchild_processがchannel null参照の未捕捉TypeErrorで本体processを落とす（2026-11-20試験環境で1回、再現は最小scriptと`test/module-streams-close.test.mjs`）。送信側のstream idは、slotを取る瞬間に採番する（slot順=id順=open frame送出順）。待機中のcallback/continuation書込みが後続の書込みに追い越されると、受信側の`open`検査（idは厳密に増加）が落ちてchannel全体が閉じる（BugHub 4dad0d65）。受信側のopen検査はopen_shape/open_length/open_dup/open_orderの理由を持つ。不正なframeを受けて`CONVERSATION_STREAM_INVALID`にする時は、どの検査か（`check=`）とframeの`type`・key名だけ（値は残さない）をstderrの1行`BellTeam conversation stream invalid:`へ出してから閉じる（BugHub 1fc891ba。原因の追跡用で、振る舞いは変えない）。

新moduleの固定error code/outcome/statusだけをwireへ出し、statusは整数400..599。自由message/stackを送らない。legacy membersだけstatusCodes=[400,403,404,409,503]を明示し既型を保持する。Root再採否や既業務成功群の再走は加えず、新stream共存/実body終端/status保持と変更したmembers低層の境界だけを検証する。

root呼び出しは同時64を超えるか、frameがbyte予算に入らないと、拒否せず種類別root専用のFIFO待ち列で空きを待つ（BugHub ef83d4ee: 一覧画面のavatar約123件が同時に来て67件が503になった）。待ちの期限は呼び出した時刻から数えるcaller deadline（既定60秒）で、期限切れは未送信のまま`MODULE_IPC_TIMEOUT`/`not_accepted`で列を抜ける。断線・fail()は待ち全件を`MODULE_IPC_DISCONNECTED`/`not_accepted`で返す（これが待ちから抜ける道）。空きは実completion（`finish`）とissue失敗の全出口で返し、期限切れで呼び手へは失敗を返したin-flightも、実resultが来た時点で次の待ちへ空きを渡す。次の発行は1ターン後で、相手が同じ空きを解放してから送る。effect/callback/projection/control等は従来どおり上限で即拒否する（root実行中の入れ子で、待たせると同じ上限を待って詰まるため）。受け側の上限確認は変えない。

byte予算（Lattice kitepon-bellteam bug-ipc-credit-shared）: rootは `queued + size(params) + envelope <= 業務buffer - (16MiB + 64KiB)` の時だけ発行し、待てないframe（effect結果・callback・root結果）の一件分を残す。予算の総量は変えない。byteが返った時と期限切れで待ちが抜けた時も、次のturnに先頭を調べる（解放の中からは発行しない）。先頭が入らない間は後ろの小さいrootも待つ（大きいrootを飢えさせない）。待ち中のparamsは予算に数えず、上限はそれを抱える入口（auth-mediationはSEC-342の呼出元ごとの受付予算）が持つ。このためcaller socketの受付予算より先に出荷しない。

| 状態 \ 事象 | slot空き / byte空き | 期限 | 断線・fail() | result |
| --- | --- | --- | --- | --- |
| waiting | 先頭が両方に入ればissued | ended（`MODULE_IPC_TIMEOUT`/`not_accepted`）、次の先頭を調べる | ended（`not_accepted`） | — |
| issued | — | ended扱いで呼び手へ失敗（slotはresultまで保持） | ended（`unknown`） | accepted後にended |
| accepted | — | 同上 | ended（`unknown`） | ended（slotを返し次を調べる） |

rootの最後のframe（成功の結果もerror replyも）は、予算に入らなければ捨てず・失敗にせず、返す側のFIFOで空きを待つ（Eternity 2026-12-30: 上限の結果3件が同時に返ると3件目が、実行済みなのに`IPC_CAPACITY`/`unknown`になった。error replyが落ちると呼び手のroot slotが返らない）。「入る」は `queued + frame + envelope(64KiB) <= 業務buffer`で、待てない小さいframeの余地を残す。列が空でなければ、新しいrootの結果は入る大きさでも末尾に並ぶ。byteが返った次のturnに先頭から送り、列が空になるまで新しいrootを発行しない。frameの大きさは一件につき一度だけ計る。effect/callback/projectionの結果、accepted、小さいframeは従来どおりすぐ予算を調べる。待ちに期限は置かない（呼び手のcaller deadlineは呼び手側で切れ、slotはresultが届くまで残る）。

| 状態 \ 事象 | 列が空で入る | 列がある、または入らない | 他のframeのbyteが返る | 断線・fail() | process再起動 |
| --- | --- | --- | --- | --- | --- |
| rootの最後のframeあり | sending | waiting-reply（末尾） | — | ended（列に入れない） | — |
| waiting-reply | — | 据え置き | 先頭が入れば sending | 待ちをrejectしてended（operationのfinishまで走る。呼び手は`IPC_DISCONNECTED`/`unknown`） | 失う（断線と同じ） |
| sending | — | — | — | 送信callbackで解放 | 同上 |

抜ける道: 予算を持つのは未送信frame（送信callbackで返る）とdispatch待ちの受信frame（`operation()`の直後に返る）だけで、どちらも待っている結果に依存しない。相手が読まなくなった場合は断線で抜ける。
限界: 待つ結果は返す側のメモリに残る。上限はendpointあたり 64 × payloadLimit（16MiBの部品で1GiB、auth-mediationは約12.4GB = 64 × 193,054,496）と送信中のframe。auth-mediationの呼び出し元ごとの受付予算は要求のbyteを数えるので、これを抑えない。上限は置かない（相手が生きていればpipeが列を流す。http応答の上限はRaiの別の設計）。受け側の予算が結果で埋まっている間は、大きい受信rootを`not_accepted`で断り得る（何も実行していない）。呼び手側の文言（auth-mediationの「動いていない」）は各facadeが持つ。

Owner PR319により親子root/effect/callback（会話event含む）はMODULE_CONCURRENCY=64を共有する。親admissionのleaseは件数を数えない（a505b）。projection1/control・diagnostic16とstream通常4/全8は別の予約予算。業務buffer64MiBは未送信・dispatch待ちframeの予算であり、稼働中64処理の総RSS上限ではない。

## Body stall: no acknowledgement timer (design for bug-95bbb8b629ab-r12, not built)

2026-12-31 10:24 JST the Body main thread stood still for 7977 ms and two reads answered 503 `MEMBERS_IPC_ACK_TIMEOUT`. The 5 s `task.ack` timer in `call` is removed. The `accepted` frame stays: it still decides whether an error is `not_accepted` or `unknown`.

Why removed and not reordered or lengthened (common rules `guards.remove-unnamed`): the timer protects none of data loss, wrong target, secret exposure, privilege escalation or overwriting state. Its expiry only rejects the caller; the slot, the lease and the work stay as they are until the result. The caller deadline (`timeout`, default 60 s) and disconnect (`fail`) already end a call whose peer never answers.

```mermaid
flowchart LR
  Body -->|"root call"| Child["members (or any module child)"]
  Child -->|"accepted, result"| Body
  Child -->|"projection / effect call"| Body
  Body -->|"accepted, result"| Child
  Deadline["caller deadline"] -.->|"MODULE_IPC_TIMEOUT"| Body
  Deadline -.->|"MODULE_IPC_TIMEOUT"| Child
```

| Call state \ event | `accepted` read | ok `result` read | error `result` read | 5 s pass, own loop running or stalled | caller deadline | disconnect | process restart |
| --- | --- | --- | --- | --- | --- | --- | --- |
| issued | accepted | broken envelope (channel cut, as now) | ended (the error's outcome) | **no change** | caller fails `TIMEOUT`/`unknown`; slot held until result | ended (`unknown`) | lost with the channel |
| accepted | broken envelope (as now) | ended | ended | **no change** | same | ended (`unknown`) | same |
| caller already failed by deadline | accepted | ended, value dropped by the caller | ended | **no change** | — | ended | same |

Both directions are this one table, because both ends run `createModuleEndpoint`: Body -> child (the Body is stalled when its timers run before the socket is read) and child -> Body (the child is not stalled and cannot know the Body is; it now waits up to its own deadline instead of 5 s).

Change of behaviour: a peer whose event loop is hung but connected is reported after the caller deadline as `*_IPC_TIMEOUT` instead of after 5 s as `*_IPC_ACK_TIMEOUT`. This holds for every module on this endpoint. Control calls keep their own deadlines.

Delivery: wire frames do not change, so old and new halves mix. Each module payload carries its own copy of `module-ipc.mjs`; a child stops timing the Body only when its payload or image holds the new file.

Tests to change with the code: `test/members-ipc.test.mjs` (ACK and response deadlines), `test/members-read-pin-ipc.test.mjs` (deadline and closure), `test/auth-mediation-parent.test.mjs` (the `AUTH_MEDIATION_IPC_ACK_TIMEOUT` diagnostic).

## Body and child stall records (design for bug-95bbb8b629ab-r12, not built)

Port `loop-stall-log` as N102 defines it in [history-store.md](../conversation/history-store.md) "Memory wait or blocking call". Log only.

```mermaid
flowchart LR
  Http["integration http-server: /api and /mcp request start"] -->|"noteOperation('METHOD route-type')"| Port["loop-stall-log"]
  Spawn["runtime seat-process: spawn()"] -->|"timeOperation('seat.spawn')"| Port
  Body["body watcher (exists)"] --> Port
  Members["members-entry: watcher (new)"] --> Port
  Diag["diagnostics-entry: watcher (new)"] --> Port
  Port -->|"stderr line"| Logs["Body log, logs/module-stderr/*.log"]
```

| Call site | Call | Owner |
| --- | --- | --- |
| `src/http-server.mjs`, each `/api` or `/mcp` request | `noteOperation(\`${method} ${httpRouteType(url)}\`)`: fixed method and route type, no id or query | integration |
| `src/seat-process.mjs`, around `spawnProcess(...)` | `timeOperation('seat.spawn', …)` | runtime |
| `src/members-entry.mjs` | `watchLoopStalls({ processName: 'members' })` | runtime |
| `src/diagnostics-entry.mjs` | `watchLoopStalls({ processName: 'diagnostics' })` | diagnostics |

The Body does not use `beginOperation`: `running=` lists the three longest, which long-lived requests would fill. `ops=` shows the requests started last, `sync=` the synchronous call that held the thread.

Limit: only the spawn is wrapped. Another synchronous call is not named; the counters still show an I/O or memory wait. A row is added when a stall line shows it is needed. Not wrapped for this incident: `process-waits.save`, `clone-seats.save` and `bug-lock.sync` were ruled out as its cause, and `gzip` is processor work while the stall used 70 ms of processor time in 7977 ms.

Artifact closures in `scripts/web_gateway_artifact.py` that gain `src/loop-stall-log.mjs`: `diagnostics` (entry) and `EXECUTION_FILES` (holds `seat-process.mjs`); `CONVERSATION_FILES` has it already. The same change adds `uses {module:'conversation', port:'loop-stall-log'}` to `modules/diagnostics/module.json` (agreed by the diagnostics owner, 2026-12-31). The diagnostics child has no `noteOperation` call, so its `ops=` stays empty.

## Records between halves that ship apart (2026-11-18, a399)

The body image and every module payload carry their own copy of the same validator files and are swapped one at a time, so at any moment one half may be older than the other. Three trains failed on this (Z89, Z91, Z94): a closed check in the older copy refused a record of the newer half, and one refused record stopped the whole module. This section is the canonical rule for every body<->module record; module pages point here.

| Kind of message | Who reads it | Rule |
|---|---|---|
| Data record: a child's result, a projection row, the body's effect result | the half that only uses the data | Check the fields this side uses (presence, type). An unknown field is not a reason to refuse. A field a newer writer adds is optional for the reader until every shipped writer sends it. |
| Ask: a request, an effect request, a control call | the half that acts on it | Stays closed (method table, parameter names, actor). An unknown ask is refused for that one call (`not_accepted`); it never stops startup. |
| Value set (harness names, providers, states) | both | Widen the reader first, ship it, then let a writer send the new value. To drop a value: stop writing it, ship, and only then stop reading it. Stored data counts as an old writer. |
| Envelope (type, kind, id, lanes, stream frames) | both | Exact. A broken envelope means the two ends are out of step: the channel is cut and the child restarts. |

Where a refusal ends (`createModuleEndpoint`):

| Refused thing | Result | Leaves it by |
|---|---|---|
| a result value `validateResult` cannot read | that call rejects with `<PREFIX>_RESULT_INVALID` (or the validator's own code), outcome `unknown`, status 503; pending calls and the channel are untouched | the caller's own error path; the next call proceeds |
| an incoming ask `onRequest` refuses | error reply for that call | same |
| a broken envelope, size or sequence | `protocolFailure`: channel cut, child reaped | the controller's restart (module-process.md) |

Refusals that stay, and what each protects (guards.named-protection):
- secret values never enter a public record: a settings field marked secret carries an empty value, a `secret` row carries no `value` (secret exposure);
- actor and authority checks on asks (privilege escalation);
- size, count and sequence limits (the body's memory, wrong peer);
- `stateCompatibility` at install, adoption and `ready` (overwriting stored state in another format).

- a closed key list on a row the body serves as stored when a secret sits next to it (secret exposure). In usage these are the `secret`, `question`, `settings` and `credential` rows and the credential DTO results (Mika's ruling 2026-11-18): the list is the only thing between a child bug and an HTTP body. A field added to one of them needs a body that knows it, so that train carries a container row and the body goes first.

A closed key set on any other data record is none of these. It protected nothing the checks above do not, and it made a one-field addition fatal, so it is removed where this rule is applied. Applied so far (usage): the `subscription`, `onboarding`, `auth`, `event` and `credentialRecovery` rows and every result that is one of those rows (`usage/projection.mjs`), and the effect results `members.read`, `onboarding.ensureGuide`, `rooms.read` on both sides (`usage/channel-protocol.mjs`; `usage/registry-ports.mjs` keeps only the fields it uses). The other modules keep their checks until their owner next changes a record; they follow this table then.

Effect on trains: a body that has this rule reads a newer module's data records, so a module row may ship alone after it. A body older than this rule cannot be changed; a train whose changed files are in the body's import closure carries a container row and the body goes first. `test/mixed-version-start.test.mjs` starts the usage child of the published catalog row under the current body, which is that order.
