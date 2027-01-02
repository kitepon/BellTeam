import { latticeError, latticeRunReads } from '../lattice-protocol.mjs'
import { objectSchema } from '../mcp-schema.mjs'
import { recordBugLock } from './bug-lock.mjs'
import { ADD_CHECK_CODE, DONE_ROOT_CAUSE_CODE, addGate as defaultAddGate, draftLaneBots, isGeminiWeb, missingTaskKinds, taskKindRefusal, releaseAcceptanceAdvisory, todoDoneTarget, todoStartTarget, startReminder } from './add-gate.mjs'

const WAIT_FORMS_WEB = 'Link the wait instead: other AI work needs a 前工程 or a connection to the task of the other chart. An Owner decision needs an approval-box 前工程; tell the Owner in your reply. External review or a fixed time needs a schedule connection.'
const WAIT_FORMS = 'Other AI work needs a 前工程 or cross-chart task 接続. Owner judgment, device action or input needs an approval-box 前工程 and exactly one Approval Box card (request_decision). External review or a fixed time needs a schedule 接続 and no card.'

export const latticeTools = [
  {
    name: 'lattice',
    description: '工程表（Lattice）を読み書きする。工程表はプロジェクトごとに一つあり、誰でも開けて、誰でも新しく作れる。統括の工程表に従い、自分用の工程表も作ってよい。' +
      'project は工程表のID（プロジェクトID）で、英小文字・数字・ハイフンのみ、先頭は英小文字か数字、63字まで（例: bellteam）。まだ無いIDを指定すると最初の書き込みで工程表ができる。' +
      'name は画面に出る工程表の名前（1〜40字、例: Lattice組込）。工程表を作る時（plan create）だけ付ける。すでにある工程表への呼び出しに付けても無視される。名前を付け直す時だけ args を [] にして name を渡す。普通の呼び出しには name を付けない。画面にIDは出ないので、名前が無いと「作った人の工程表」と表示される。' +
      'args は lattice コマンドの引数で、最初の語は plan, todo, status, session-context, help, --help, --version のいずれか。' +
      '未完了の計画を全件読むには ["plan","list"]（BellTeam専用、name・inputなし）。result.plans に plan_key、未完了数 open_task_count、着手可能な startable_task_ids、作業中の in_progress_task_ids を返す。' +
      '例: ["session-context"]、["status"]、["plan","create","--template","--json"]（plan create の input のひな形。--json が要る）、["todo","start","--plan","p1","--task","t01"]、' +
      '["todo","note","--plan","p1","--task","t01","--message","..."]。' +
      '工程を足す（todo add は廃止。Lattice が断る）: 下書きで足す。まず ["plan","backchain","--template","--plan","p1","--json"] でひな形を取り、input に下書き（steps[]）を入れて ["plan","backchain","--dry-run","--json"] で試す（書かない。--plan が付くのは --template だけで、公開と --dry-run では plan_key を下書きに書く）。指摘（draft_findings）を見て直し、--dry-run を外して公開する。step は {before: その結果を必要とする工程, task: {task_id, title, kind, design_memo, lane, phase_id, done, reason, owns, reads}, result, after, unlink}。バグ・障害・差し戻し・脆弱性修正の工程は kind: "bug"（通常工程は "task"）を、plan create / revise / backchain のすべての工程に必ず明示する（省略は TASK_KIND_REQUIRED で拒否される）。lane・phase・設計メモ・完了条件・触るコードは todo add と同じく残る。' +
      '担当が Bot の工程を含む計画書き込み（plan create / plan revise / plan backchain。--dry-run と --template は対象外）の最初の一回は、書き込まずに TODO_ADD_OWNER_CHECK_REQUIRED が返る（担当Botごと、sendmessage と同じ二段構え）。担当の名前・担当・役割が出るので、スキル assign-owner で正しい担当か判定し、正しければ同じ入力でもう一度呼ぶと書き込まれる。先に get_bot / list_bots で担当の役割を読んでいれば（30分以内）一回目で書き込まれる。' +
      '工程には必ず設計メモ（plan の input では各 task の design_memo、下書きでは steps[].task.design_memo）を書く。空だと DESIGN_MEMO_REQUIRED で断られる。--template のひな形は設計メモが空なので、そのまま送らない。本当に計画が無い時だけ自分で NO_PLAN と書く。1件取り下げる: ["todo","retire","--plan","p1","--task","t23","--reason","..."]。' +
      '作業がぶつからないかの確かめ（witness の計画）で自分の工程が触るコードを、関数で申告する: ["todo","independence","witness","declare","--plan","p1","--task","t23","--owns","src/a.mjs#fn,src/a.mjs#Cls.method","--reads","src/b.mjs#g"]（自分の行だけ書く。全員がそろうと自動で判定し、そろうまでは waiting_for に未申告の工程が出る）。ファイルだけ（#なし）の申告はそのファイル全体を押さえるので、関数のないファイルと新しいファイルにだけ使う。まだ main に無い関数も名前で申告でき、新しい関数として残る（結果の declaration.new_names に近い名前が出るので、書き間違いがないか見る）。' +
      '前工程（同じ工程表の工程の完了を待つ）: ["todo","predecessor","add","--plan","p1","--task","t23","--after","p1/t10","--reason","..."]。他の工程表の工程を待つ時は 他条件に接続: ["todo","connect","condition","add","--plan","p1","--task","t23","--to","task:<工程表ID>/<plan>/<task>","--reason","..."]。set_schedule は、数時間〜数日にわたり再起動をまたぐ待ち（ストア審査、数日かかるnpm公開待ち）と指定時刻待ちだけに使う: template（until必須）かcommandとuntil と connect {project, plan, task} を渡し、指定時刻は kind="once"・at・command="true" と connect を渡す。非同期ジョブの確認用に、推測した遅延を kind="once" の at に置かない（誰かの作業や席の起動待ちは予定に逃がさず、その担当の lane に前工程を足す。終了コード0で接続解消・予定停止、75は次回再確認、非0や期限切れは担当レーンのBotへ一回だけ通知して予定停止）。接続は自分で ["todo","connect","condition","add","--to","schedule:<予定ID>"] と足さない（set_schedule が足す）。main-server の Body コンテナ内で走らせるコマンド（ビルド・テストなど）と、数分〜数十分で終わる外部の待ち（CI は gh run watch --exit-status を包んだ command、auto-merge設定済みPRのマージ、すぐ終わるnpm公開・URL開通の確認）を待つ時は start_process_wait {name, command, checkAfterMinutes, connect {project, plan, task}} を使う（connect は必須。その工程が in-progress なら先に todo retract。接続は本体が足すので schedule:pw-… を自分で足さない）。確認時刻を過ぎても動いていると催促が届くので、extend_process_wait か cancel_process_wait を呼ぶ。リモート席のローカルビルドは席の CLI で待つ。待っている相手の工程が既にあるならそれにつなぐ。無い時だけ、その人の lane に工程を足す。todo block is retired. ' + WAIT_FORMS +
      '優先接続: ["todo","connect","priority","--plan","p1","--task","t23","--reason","..."]。着手できたらすぐ動きたいという意思表示で、付けると、着手できるようになった時に作業中でも割り込んで知らせが届く。割り込まれて構わない時だけ付ける。付けなくても、手が空いていれば1分ごとの見回りが着手を促す（もう着手できる時は startable_now が返る。やめる時は --cancel）。' +
      '迷ったら ["help"] を呼ぶ。着手（todo start）は一回目で着手され、返事の advisory に確認事項が付く。作業の前に、スキル assign-owner で自分の担当範囲か・バグ修正なら上流原因を一次根拠で特定してから編集するかを確認し、担当外なら todo retract で取り下げて差し戻す。' +
      '設計図（機能図・データフロー図・状態遷移図）は着手の時ではなく、最初にコードを書く時に確かめられる。そろえ方は ["todo","diagrams","set","--plan","p1","--task","t23","--function","<ref>","--data-flow","<ref>","--state","<ref>"]（todo start に同じ3つを付けてもよい。<ref> は [<owner/repo>@][<40桁のcommit>:]<ファイル>#<見出し>）。枝分かれした工程や他の担当の部品なら ["todo","diagrams","need","--plan","p1","--task","t23","--lane","<描くBot ID>"]（同じ目的の並行工程は --also で足す）。記録済みの図は ["todo","diagrams","show","--plan","p1","--task","t23"]。kind: "bug" のバグ・障害修正工程の完了（todo done）は --message に①「原因: <発生メカニズムと一次根拠>」または②緊急止血のみ先行時に未完の kind: "bug" 根治工程を先に追加した上で「止血: <暫定措置> / 根治工程: <plan/task>」のいずれかが無いと TODO_DONE_ROOT_CAUSE_REQUIRED で拒否される。' +
      'input は JSON ファイルを受け取るコマンド（plan create / plan revise / plan backchain）に渡す JSON オブジェクト。そのオブジェクトを JSON.stringify した文字列でも渡せる。call_mcp_tool を経由して呼ぶ時は文字列で渡す（入れ子のまま渡すと tasks / phases / steps の中身が欠ける）。args に --input を書かない（自動で付く）。工程の lane は担当で、メンバーのBot ID（例: bot-0123abcd）を書くと画面に顔と名前が出る。オーナーの決裁待ちは lane approval-box（決裁箱）の工程にする（lane owner の工程は足さない）。lane は英数字と . _ - だけで、日本語の名前は Lattice に断られる（identifier_invalid）。それ以外の英数字はそのまま担当として出る。' +
      '結果は {exitCode, result, stdout, stderr}。result は Lattice 自身の JSON で、断られた時も通常の結果として code と next_action（次にすること。detail.next_action のこともある）が入るので、その指示に従って呼び直す。result が null の時は stdout の文章を読む。' +
      '書き込みは数十秒かかることがある。result.code が LATTICE_WRITE_PENDING なら書き込みは受け付けられていて、実行中か他の書き込みの順番待ちなので、再送せず、todo show や todo note list で確かめにも行かず（大きな計画では1回20秒・1.6GBかかる）、そのまま作業を続ける。断られたか失敗した時だけ1通のメッセージが届く（成功なら何も届かない）。',
    inputSchema: objectSchema({
      project: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$', description: '工程表のID（プロジェクトID）。' },
      name: { type: 'string', minLength: 1, maxLength: 40, description: '画面に出る工程表の名前。省略可。' },
      args: { type: 'array', items: { type: 'string' }, description: 'lattice コマンドの引数。例: ["session-context"]' },
      input: { anyOf: [{ type: 'object' }, { type: 'string', minLength: 2 }], description: 'plan create などに渡す JSON。オブジェクト、またはそれを JSON.stringify した文字列（call_mcp_tool 経由では文字列で渡す）。省略可。' },
    }, ['project', 'args']),
  },
  {
    name: 'read_diagrams',
    description: 'Read module architecture diagrams (summary, show, file ownership) and run `diagrams check` on BellTeam-bound or admitted repositories (public or private, read-only). Works on main, clone, and ask_readonly fork seats without touching any chart or repository.',
    annotations: { readOnlyHint: true },
    inputSchema: objectSchema({
      project: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,62}$', description: 'Bound chart ID (e.g. bellteam). Give project or repo.' },
      repo: { type: 'string', description: 'Admitted repository owner/name (e.g. kitepon/BellTeam). Give project or repo.' },
      action: { type: 'string', enum: ['summary', 'show', 'file', 'check'], description: 'Diagram action to perform.' },
      ref: { type: 'string', description: 'Optional branch or 40-hex commit.' },
      baseRef: { type: 'string', description: 'Optional base branch or 40-hex commit for check.' },
      modules: { type: 'array', items: { type: 'string' }, description: 'Optional module ID filter.' },
      views: { type: 'array', items: { type: 'string' }, description: 'Optional view/machine ID filter for show.' },
      path: { type: 'string', description: 'Relative POSIX file path for action="file".' },
      all: { type: 'boolean', description: 'Run `diagrams check --all`.' },
      module: { type: 'string', description: 'Optional module ID for `diagrams check --all --module`.' },
    }, ['action']),
  },
]

// input arrives as an object or as its JSON string (mediated call_mcp_tool cuts nested objects); everything after this sees the object.
function inputObject(input, web) {
  let value = input
  if (typeof input === 'string') try { value = JSON.parse(input) } catch { value = undefined }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  const refusal = latticeError('LATTICE_INVALID')
  refusal.message = web ? 'LATTICE_INVALID: the input was not readable. Send the input as one complete object.' : 'LATTICE_INVALID: input must be a JSON object, or a string that parses to one'
  throw refusal
}

// B1: the same publish with --dry-run (no write, no name, no bug lock); a failed dry run adds nothing. `plan create` has no --dry-run.
async function dryRunFindings({ lattice, from, args }) {
  const list = args.args
  if (list?.[0] !== 'plan' || list[1] !== 'backchain' || list.some(arg => ['--dry-run', '--template', '--help', '-h'].includes(arg))) return ''
  try {
    const dry = await lattice.run({ from, projectId: args.project, args: [...list, '--dry-run'], input: args.input ?? null })
    return dry?.result ? `\n\n同じ入力を --dry-run で検証した結果（何も書き込んでいません）: ${JSON.stringify(dry.result).slice(0, 3500)}` : ''
  } catch { return '' }
}
const REF_FLAGS = ['--function', '--data-flow', '--state']
// The references of `todo diagrams set` or a `todo start` that carries them.
function diagramRefs(args) {
  if (args?.[0] !== 'todo' || !(args[1] === 'start' || args[1] === 'diagrams' && args[2] === 'set')) return []
  return args.flatMap((arg, i) => REF_FLAGS.includes(arg) ? [args[i + 1]] : REF_FLAGS.some(flag => arg.startsWith(flag + '=')) ? [arg.slice(arg.indexOf('=') + 1)] : [])
    .filter(ref => typeof ref === 'string' && ref)
}

export const latticeToolHandlers = {
  // C1: DIAGRAM_* refusals arrive as { ok: false, error: { code, message } } over IPC so they never trigger onUnavailable.
  async read_diagrams({ lattice, args, signal }) {
    const result = await lattice.readDiagrams(args, signal ? { signal } : undefined)
    if (result?.ok === false && result.error) throw new Error(`${result.error.code}: ${result.error.message}`)
    return result
  },
  async lattice({ lattice, from, args, registry, addGate = defaultAddGate, clone = null, signal }) {
    const sender = registry?.get(from) ?? null, web = isGeminiWeb(sender)
    if (args.input != null) args = { ...args, input: inputObject(args.input, web) }
    // The host's own command (README "Diagram gate"): never a seat's.
    if (args.args?.[0] === 'diagrams') throw latticeError('LATTICE_COMMAND_NOT_SEAT_SURFACE')
    if (args.args?.[0] === 'todo' && args.args[1] === 'block')
      throw Object.assign(new Error(web ? `Blocking a task is retired. ${WAIT_FORMS_WEB}` : `todo block is retired. ${WAIT_FORMS}`), { code: 'LATTICE_COMMAND_NOT_SEAT_SURFACE', status: 400 })
    const noKind = missingTaskKinds(args.args, args.input)
    if (noKind.length) throw taskKindRefusal(noKind, web)
    const bots = draftLaneBots(args.args, args.input, registry)
    const start = bots.length ? null : todoStartTarget(args.project, args.args)
    const done = bots.length || start ? null : todoDoneTarget(args.project, args.args)
    let settle
    try { settle = bots.length ? addGate.admit(from, bots, sender) : null } catch (error) {
      // B1 (tool-efficiency t02c): the refusal itself carries what the caller would fetch next; the gate, its key and its consumption are untouched.
      if (error?.code === ADD_CHECK_CODE && !web) error.message += await dryRunFindings({ lattice, from, args })
      throw error
    }
    if (done && typeof addGate.admitDone === 'function') {
      const chartCards = async projectId => {
        const snapshot = await lattice.chart?.(projectId)
        if (snapshot?.projectId !== projectId || snapshot.state !== 'verified'
          || snapshot.degraded?.includes('lattice-read') || !Array.isArray(snapshot.cards))
          throw latticeError('LATTICE_UNAVAILABLE', 503)
        return snapshot.cards
      }
      // C6: one todo show says the kind and whether a cause is recorded (Lattice 0.130.0); the chart memo is read only when that is not enough. A failed show falls to the chart read, which fails closed.
      const shown = await lattice.run({ from, projectId: args.project, args: ['todo', 'show', '--plan', done.plan, '--task', done.task, '--json'], input: null }).catch(() => null)
      const info = shown?.exitCode === 0 ? shown.result : null
      // A task, plan or chart that is not there has nothing to gate: the done runs and Lattice names what is wrong.
      const absent = ['NOTE_TASK_NOT_FOUND', 'PLAN_NOT_FOUND', 'CHART_NOT_FOUND'].includes(shown?.result?.code)
      if (!absent && info?.task_kind !== 'task' && info?.has_cause !== true) {
        const own = info?.task_kind === 'bug' ? async () => [{ plan: done.plan, taskId: done.task, kind: 'bug' }] : chartCards
        try { await addGate.admitDone(done, own, web) } catch (error) {
          // The first-aid form names a follow-up task, which only the chart memo knows.
          if (error?.code !== DONE_ROOT_CAUSE_CODE || own === chartCards) throw error
          await addGate.admitDone(done, chartCards, web)
        }
      }
    }
    const params = { from, projectId: args.project, args: args.args, input: args.input ?? null, ...(args.name !== undefined && { name: args.name }),
      // The clone the MCP entrance resolved (seat-clones SC3); never a tool argument.
      ...(clone && { session: clone.sessionName }) }
    // Before a set, the host fetches the diagram stores the references name. A failure is left to Lattice's own answer,
    // with why the fetch failed beside it when that answer refuses.
    const refs = diagramRefs(args.args)
    const fetched = refs.length ? await Promise.resolve(lattice.run({ from, projectId: args.project, args: ['diagrams', 'fetch', ...refs], input: null })).catch(() => null) : null
    // Only a read takes the caller's cancel; the gate reads above never do.
    const result = await lattice.run(params, ...(signal && latticeRunReads(params) ? [{ signal }] : []))
    // A refused or failed write/start keeps the pass, so fixing and retrying is not refused twice.
    const accepted = result?.exitCode === 0 || result?.result?.code === 'LATTICE_WRITE_PENDING'
    if (accepted) {
      settle?.()
      recordBugLock({ from, project: args.project, args: args.args, result })
      const advisory = start ? startReminder(start, sender) : releaseAcceptanceAdvisory(args.args, args.input, registry)
      if (advisory) return { ...result, advisory }
      return result
    }
    const failed = (fetched?.result?.repositories ?? []).filter(row => row.exitCode !== 0).map(({ repo, code, credential }) => ({ repo, code, credential }))
    return failed.length ? { ...result, diagram_fetch: failed } : result
  },
  async read_diagrams({ lattice, args, signal }) {
    if (typeof lattice.readDiagrams !== 'function') throw Object.assign(new Error('DIAGRAM_UNAVAILABLE'), { code: 'DIAGRAM_UNAVAILABLE', status: 503 })
    const result = await lattice.readDiagrams(args, signal ? { signal } : undefined)
    if (result?.ok === false && result?.error?.code) {
      throw Object.assign(new Error(`${result.error.code}: ${result.error.message ?? ''}`.trim()), { code: result.error.code })
    }
    return result
  },
}
