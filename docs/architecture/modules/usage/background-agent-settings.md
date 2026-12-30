# 全体の背景要約agent設定

所有ミカ。Rootの単一背景agent契約に接続する設定取得/保存/検証だけを持つ。主agentの要約記述・実行/結果writer・各Botプロフィールは変更しない。

```mermaid
flowchart LR
  UI[Owner設定画面] --> API[usage HTTP / 同Owner認証]
  API --> Writer[背景設定の唯一usage writer / CAS]
  Writer --> Model[親の既models.list / harness限定]
  Writer --> File[既設定directory内background-agent.json一件]
  Writer --> Projection[同generation settings row / record]
  Projection --> Read[private configuration Promise]
  Writer --> Changed[保存後の同record callback]
  Changed --> Execution[キロの単一backgroundSummary.configure]
  Read --> Execution
```

公開GET /api/settingsは既settings6項目を保ち、backgroundAgent:{revision:null|UUID-v4,selection:null|{harness,model,reasoningEffort}}を追加する。Owner PATCH /api/settings/backgroundAgentはexpectedRevision/harness/model/reasoningEffort厳密4key。変更時新UUID、同値不変、競合409、model個別efforts検証、モデル一覧障害は保存0。空effortはmodelがefforts無しの時だけCLI既定を表す。モデル/資格の代替はしない。

shared/tools/bellteam-settings/background-agent.jsonはschema/revision/selectionの閉record、0600/既atomic writerを用いる。既settings.jsonの6feature形式を変更しない。初期missingは未設定、破損は専用不足として保持し上書きしない。破損や背景実行の不足で親の主業務を停止しない。read-only restoreからファイル新規作成・AI起動を行わない。

usageのsettings rowに任意backgroundAgent又は固定backgroundAgentErrorを私有投影する。旧rowは既6項目読取を維持し、新設定private getterは未供給503。保存後callback失敗でも保存値/新revisionを保持する。保存済み変更は既settings SSEで再GETへ案内する。キロは起動/結果保存前のfresh revision照合・旧process完了まで次起動0を所有する。

閉methodsはsettings.backgroundAgent（非秘密read）/settings.updateBackgroundAgent（Ownerのみ）。閉親effectsはbackgroundAgent.models({harness})→当該model id/efforts、backgroundAgent.changed({configuration:record})→null実completion。同root request/actor/generationへ束縛し、任意native methodやpathを渡さない。親のmodels一実体・servicesReady後のconfigure・private getter注入はモリー。新parent/usageと閉validatorを一組で供給し、P2/state2一致だけで旧moduleの新接点対応を主張しない。

### Refusal by the account's plan (design)

`cursor-agent models` also lists models the account's plan refuses (Plus, 2026-12-30: `grok-4.7-low` is listed, a run answers `ActionRequiredError: Model unavailable on Plus`), so only a run can tell. The plan is never guessed from names.

```mermaid
stateDiagram-v2
  [*] --> Validate: PATCH
  Validate --> Kept: same selection (no probe)
  Validate --> Probe: changed, listed model and effort
  Probe --> Refused: execution answers refused=true
  Probe --> Saved: refused=false (answered, failed for another reason, effect missing, or 20 s passed)
  Refused --> [*]: 400 BACKGROUND_AGENT_MODEL_UNAVAILABLE, previous selection kept
  Saved --> [*]: 200
  Saved --> Notice: a real run of this revision is refused
  Notice --> Saved: a run succeeds, or a new selection
```

Closed parent effect `backgroundAgent.probe({harness,model,reasoningEffort})` (only under `settings.updateBackgroundAgent`, equal to its input) returns `{refused:boolean}`. The parent effect owns the limit: it passes `AbortSignal.timeout(20000)` (pool wait included) to execution's `backgroundSummary.refused(selection,{signal})` and answers false when it fires, so the CLI process ends too. 20 s because Windows cancels the whole PATCH at 30 s. execution runs cursor only, once, on a fixed short text with no user data, and is true only for `BACKGROUND_SUMMARY_MODEL_UNAVAILABLE`. A probe that is missing, rejected (older parent) or failing counts as not refused. Protection: a working selection is not overwritten by one that can never write. No state is kept, so every later PATCH probes afresh.

A probe can miss (first cursor run about 23 s, full pool, plan change after saving), so real runs are reported too: execution exposes `backgroundSummary.refusedRevision()` (memory only, read-only; null after a successful run or a new selection), integration passes `backgroundSummary` to the usage HTTP API, and `GET /api/settings` adds the existing string field `backgroundAgentNotice` (`backgroundAgent.modelRefused`) while that revision is the saved one; the 400 uses `backgroundAgent.modelUnavailable`, which says the previous choice is kept. iOS, Windows and Linux already show it.

要約未設定はnull/nullで起動0、設定保存200は要約生成や一覧反映の成功と区別する。資格不足・実行非対応と自動生成のcurrentWork投影はキロ正本を参照する。UI三項目/候補の保持・保存失敗時のGET・revision競合をWeb/Apple/Windowsが同じ契約で扱う。
