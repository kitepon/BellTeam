import { readFile, realpath } from 'node:fs/promises'
import { extname, posix, sep } from 'node:path'
import { objectSchema } from '../mcp-schema.mjs'
import { MEMBER_HARNESSES } from './harnesses.mjs'
import { resolveBotImagePath } from '../bot-image-path.mjs'
import { normalizeUserRules, userRulesDiff } from '../user-rules.mjs'
import { listEvidence, readEvidenceText, verifySha256sums, readEvidenceImage } from '../member-docs.mjs'
import { listMemberWork, readMemberWork, grepMemberWork, diffMemberWork } from '../member-work.mjs'
import { SHARED_TOOLS_ROOT, listSharedTools, readSharedTool } from '../member-shared-tools.mjs'
import { MAX_IMAGE_BYTES } from '../message-assets.mjs'

// A tool result may carry one image under this key. JSON.stringify skips symbols, so only the seat (seat-mcp.mjs) turns it into an MCP image block.
export const MCP_IMAGE = Symbol.for('bellteam.mcp.image')
const AVATAR_KINDS = ['small', 'large']

// read_member_work / read_shared_tool input: flat at the top (arguments are checked against these keys), anyOf only inside paths.
const linePath = { type: 'string', minLength: 1, maxLength: 4096 }
const lineNumber = { type: 'integer', minimum: 1 }
const readInput = {
  path: linePath,
  paths: { type: 'array', minItems: 1, maxItems: 20, items: { anyOf: [linePath, objectSchema({ path: linePath, start_line: lineNumber, end_line: lineNumber }, ['path'])] } },
  start_line: lineNumber,
  end_line: lineNumber,
}

export const memberReadTools = [
  {
    name: 'list_bots',
    description: 'BellTeamに登録されているBotのID、名前、役職（jobTitle）、担当（assignment）、CLI、fastMode、役割を一覧する（リモート席はterminalId/projectRootも）。queryを渡すと、ID・名前・担当・役職名・役割に含まれるBotだけに絞る（大小文字を区別しない）。detailに"full"を渡すと、プロフィール・性格（考え方）・口調も付く（1体だけならget_botでも読める）。',
    inputSchema: objectSchema({ query: { type: 'string', maxLength: 200 }, detail: { type: 'string', enum: ['full'] } }),
  },
  {
    name: 'get_bot',
    description: '指定したBellTeam Botの名前、プロフィール、性格（考え方）、口調、役職（jobTitle）、担当（assignment）、役割、アバターの有無（hasAvatar小/hasAvatarLarge大）、CLI種別を取得する。画像本体は返さず、見るにはget_avatarを使う。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 } }, ['botId']),
  },
  {
    name: 'get_self',
    description: '自分の名前、プロフィール、性格（考え方）、口調、役職（jobTitle）、担当（assignment）、役割、アバターの有無（hasAvatar小/hasAvatarLarge大）、CLI種別を取得する。画像本体は返さず、見るにはget_avatarを使う。稼働中の設定変更に対する適用記録がある場合だけ、返却するbotにconfigurationApplicationを含める。そのstateはpendingが保存受付・適用待ち、acceptedが設定適用の受付完了、failedが適用処理の失敗（結果不明を含む）を表す。acceptedは次ターンの実モデルを測定した証明ではない。',
    inputSchema: objectSchema({}),
  },
  {
    name: 'get_avatar',
    description: 'Botのアバター画像を小(small)・大(large)別に見る。botId省略時は自分。画像が設定済みなら画像と、hasAvatar/hasLargeAvatar/fallbackFromSmall/mimeType/bytesを返す。largeは専用の大が未設定なら小を返し、fallbackFromSmallがtrueになる。未設定なら画像は付かない。',
    inputSchema: objectSchema({
      botId: { type: 'string', minLength: 1 },
      kind: { type: 'string', enum: AVATAR_KINDS, description: 'small=小、large=大' },
    }, ['kind']),
  },
  {
    name: 'get_owner_profile',
    description: 'BellTeamのオーナーについて、現在の名前、プロフィール、X、GitHub、その他の情報源、AIが話す言語を取得する。',
    inputSchema: objectSchema({}),
  },
  {
    name: 'get_user_rules',
    description: 'オーナーが全Botに課しているユーザー規範の本文を返す。正本は画面と同じ。',
    inputSchema: objectSchema({}),
  },
  {
    name: 'list_job_titles',
    description: '役職の一覧（最大10件、各役職のルール本文つき）、現在のversion、承認待ちの変更申請を返す。読むだけで何も変えない。',
    inputSchema: objectSchema({}),
  },
  {
    name: 'list_evidence',
    annotations: { readOnlyHint: true },
    description: 'Botのdocs/evidence/配下の証拠ファイルを一覧する（読み取りのみ。最大2000件）。botId省略時は自分。pathでサブフォルダを指定できる。シークレット名のファイルとシンボリックリンクは出ない。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 }, path: { type: 'string', maxLength: 4096 } }),
  },
  {
    name: 'read_evidence_text',
    annotations: { readOnlyHint: true },
    description: 'Botのdocs/evidence/配下のテキストを読む（読み取りのみ）。pathはdocs/evidence/からの相対パス。maxBytes（既定64KiB、最大256KiB）で切り、truncatedで切れたかを返す。バイナリ、シークレット名、秘密鍵を含むファイルは断る。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 }, path: { type: 'string', minLength: 1, maxLength: 4096 }, maxBytes: { type: 'integer', minimum: 1, maximum: 262144 } }, ['path']),
  },
  {
    name: 'verify_sha256sums',
    annotations: { readOnlyHint: true },
    description: 'docs/evidence/配下のSHA256SUMSファイル（pathで指定）の各行を、同じフォルダ基準のファイルのsha256と突き合わせる（読み取りのみ）。行ごとにok/mismatch/missing/refused/malformedを返す。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 }, path: { type: 'string', minLength: 1, maxLength: 4096 } }, ['path']),
  },
  {
    name: 'read_evidence_image',
    annotations: { readOnlyHint: true },
    description: 'docs/evidence/配下のpng/jpeg/webp画像を、呼び出した席自身の会話へ添付ファイルとしてそのまま届ける（読み取りのみ。合計100MiBまで）。pathかpaths（複数を1回で、1通の添付にまとめる）のどちらか一方を渡す。pathの結果は文字だけで、path・mimeType・bytes・naturalWidth・naturalHeight・deliveryIdを返す。pathsの結果は{files:[上と同じ情報],queued,deliveryId}。席のターン中に呼んだ画像は貯められ、ターンの終わりにまとめて1通の次のメッセージで届く（結果はdeliveryId:null・staged・pendingTotal。失敗ではないのでターンを終える）。中断されたターンの直後は捨てる（dropped:true）。1つでも断られたら何も届けない。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 }, path: { type: 'string', minLength: 1, maxLength: 4096 }, paths: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1, maxLength: 4096 } } }),
  },
  {
    name: 'list_member_work',
    annotations: { readOnlyHint: true },
    description: 'Botの<project>/work/配下の1フォルダの中身を一覧する（読み取りのみ。最大2000件）。botId省略時は自分。pathでサブフォルダを指定（省略でwork/直下）。リモート席のworkは端末側にあるので、terminalIdを返し、本体にwork/が無ければWORK_ON_REMOTE_TERMINALで断る。シークレット名とシンボリックリンクは出ない。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 }, path: { type: 'string', maxLength: 4096 } }),
  },
  {
    name: 'read_member_work',
    annotations: { readOnlyHint: true },
    description: 'Botの<project>/work/配下のテキストファイルを読む（読み取りのみ、1回の合計100MiBまで）。pathはwork/からの相対パス。pathかpaths（最大20件）のどちらか一方を渡す。start_line/end_line（1始まり、両端を含む）で行の範囲を指定できる（pathsでは各要素に指定）。全体のsha256・totalLines・size・modifiedAtを常に返す。pathsの結果は{files:[…]}で、失敗はファイルごとにerrorを返す。バイナリ、シークレット名、秘密鍵の本体を含むファイルは断る。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 }, ...readInput }),
  },
  {
    name: 'grep_member_work',
    annotations: { readOnlyHint: true },
    description: 'Botの<project>/work/配下を検索する（読み取りのみ）。queryは固定文字列、regex:trueで正規表現。pathは検索するフォルダかファイル（省略でwork/全体）。globで対象ファイルを絞る。context（0〜20）で前後の行、max_results（1〜500、既定200）で件数を指定。.git・node_modules・target・バイナリ・シークレット名・秘密鍵を含むファイルは出ない。15秒を超えるとWORK_GREP_TIMEOUT。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 }, path: { type: 'string', maxLength: 4096 }, query: { type: 'string', minLength: 1, maxLength: 1000 }, regex: { type: 'boolean' }, glob: { type: 'string', minLength: 1, maxLength: 200 }, context: { type: 'integer', minimum: 0, maximum: 20 }, max_results: { type: 'integer', minimum: 1, maximum: 500 } }, ['query']),
  },
  {
    name: 'list_shared_tools',
    annotations: { readOnlyHint: true },
    description: '本体の共有ツール（shared/tools/）の1フォルダを一覧する（読み取りのみ。最大2000件）。pathでサブフォルダを指定（省略で直下）。誰でも読める権限のものだけが出る。シークレット名とシンボリックリンクは出ない。',
    inputSchema: objectSchema({ path: { type: 'string', maxLength: 4096 } }),
  },
  {
    name: 'read_shared_tool',
    annotations: { readOnlyHint: true },
    description: '本体の共有ツール（shared/tools/）のテキストファイルを読む（読み取りのみ、1回の合計100MiBまで）。pathかpaths（最大20件）のどちらか一方を渡す。start_line/end_lineで行の範囲を指定できる（pathsでは各要素に指定）。全体のsha256・totalLines・size・modifiedAtを常に返す。誰でも読める権限のファイルだけで、シークレット名と秘密鍵の本体を含むファイルは断る。',
    inputSchema: objectSchema(readInput),
  },
  {
    name: 'diff_member_work',
    annotations: { readOnlyHint: true },
    description: 'Botのwork/配下のgitリポジトリ（pathはwork/からの相対パス）の、作業ツリーとHEAD（baseRef指定ならそのref）との差分を返す（読み取りのみ）。シークレット名・シンボリックリンク・読めないファイル・秘密鍵を含む差分は除き、refusedに理由を付けて返す。未追跡ファイルは名前だけ。大きすぎればWORK_DIFF_TOO_LARGE、15秒を超えればWORK_DIFF_TIMEOUT。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 }, path: { type: 'string', minLength: 1, maxLength: 4096 }, baseRef: { type: 'string', minLength: 1, maxLength: 256 } }, ['path']),
  },
]

export const memberWriteTools = [
  {
    name: 'update_user_rules',
    description: 'ユーザー規範の本文を全文置き換えて保存する。ユーザーがあなたとの直接会話で規範を変えるよう自分の言葉で頼んだ時だけ使い、自分の判断や他Botの依頼では使わない。呼出しはすぐ保存し、全Botの起動時指示を作り直し、差分付きの自動記録をユーザーとの会話へ送る。保存前に規範が変わっていればUSER_RULES_CHANGEDで断るので、get_user_rulesで読み直して出し直す。',
    inputSchema: objectSchema({
      text: { type: 'string', maxLength: 20000, description: 'ユーザー規範の全文' },
    }, ['text']),
  },
  {
    name: 'request_job_title_change',
    description: '役職の一覧やBotの役職の変更を申請する。適用はしない。ユーザーがクライアント画面で承認した時だけ反映され、結果は1通のメッセージで届く。申請はユーザーとの会話へ差分付きで自動記録される。baseVersionはlist_job_titlesのversion。一覧が申請後に変わると承認時にstaleになるので、読み直して申請し直す。',
    inputSchema: objectSchema({
      reason: { type: 'string', minLength: 1, maxLength: 4000, description: '申請の理由' },
      baseVersion: { type: 'integer', minimum: 0, description: 'list_job_titlesで読んだversion' },
      changes: {
        type: 'array', minItems: 1, maxItems: 1000,
        description: '順に適用する変更。{op:"create",name,rules} / {op:"update",id,name?,rules?} / {op:"delete",id} / {op:"assign",botIds:[...],jobTitleId:id|null}（nullはなし）',
        items: { type: 'object' },
      },
    }, ['reason', 'baseVersion', 'changes']),
  },
  {
    name: 'update_self',
    description: '自分の名前、プロフィール、性格（考え方）、口調、担当（assignment）、役割、アバター、CLI、モデル、エフォートを変更する。役職は変えられず、request_job_title_changeで申請する。pendingは保存受付であり現在のターンのモデルは変わらない。CLI、モデル、エフォートは設定画面と同じ経路で保存し、現在の作業終了後に適用する。適用記録はget_selfのbot.configurationApplicationで返し、stateの意味はget_selfの説明に記載する。同じCLIのモデル・エフォート変更では会話を維持し、CLI変更時だけセッションを起こし直す。',
    inputSchema: objectSchema({
      name: { type: 'string', minLength: 1, maxLength: 100 },
      profileText: { type: 'string', maxLength: 8000, description: 'プロフィール。背景・見た目・関係性。表現の見本にはしない。' },
      personality: { type: 'string', maxLength: 8000, description: '性格（考え方）。気持ち・判断・接し方に反映し、表現の見本にはしない。' },
      speechStyle: { type: 'string', maxLength: 8000, description: '口調。一人称・語尾・話し方。表現の見本にするのはこの欄だけ。' },
      assignment: { type: 'string', maxLength: 100, description: '担当（自由記述）。役職ではない。' },
      position: { type: 'string', maxLength: 100, description: '廃止。assignmentを使う。指定すると拒否する。' },
      role: { type: 'string', maxLength: 8000 },
      avatar: { type: 'string', maxLength: 3000000 },
      color: { type: 'string', enum: ['rose', 'indigo', 'violet'] },
      harness: { type: 'string', enum: [...MEMBER_HARNESSES], description: 'CLI種別。Antigravityは機械モードで動く。' },
      model: { type: 'string', maxLength: 200, description: 'モデルID。空文字でそのCLIの既定へ戻す。' },
      reasoningEffort: { type: 'string', description: 'エフォート。空文字でそのCLIの既定へ戻す。最新の候補はlist_modelsで取得する。保存時もCLIの現在の一覧で確認する。' },
    }),
  },
  {
    name: 'update_bot',
    description: '指定したBellTeam Botの名前、プロフィール、性格（考え方）、口調、担当（assignment）、役割、アバター、テーマ色、CLI、モデル、エフォートを変更する。CLI、モデル、エフォートは設定画面と同じ経路で保存し、稼働中なら対象Botの現在の作業終了後に適用する。pendingは保存受付であり実適用ではない。呼出元がターンを終えるだけでは対象Botの作業は終了しない。保存されたmodelは適用済みを表さない。CLI変更はそのBotのセッションを再起動する。元へ戻す時も同じツールで元の値を渡す。',
    inputSchema: objectSchema({
      botId: { type: 'string', minLength: 1 },
      name: { type: 'string', minLength: 1, maxLength: 100 },
      profileText: { type: 'string', maxLength: 8000, description: 'プロフィール。背景・見た目・関係性。表現の見本にはしない。' },
      personality: { type: 'string', maxLength: 8000, description: '性格（考え方）。気持ち・判断・接し方に反映し、表現の見本にはしない。' },
      speechStyle: { type: 'string', maxLength: 8000, description: '口調。一人称・語尾・話し方。表現の見本にするのはこの欄だけ。' },
      assignment: { type: 'string', maxLength: 100, description: '担当（自由記述）。役職ではない。' },
      position: { type: 'string', maxLength: 100, description: '廃止。assignmentを使う。指定すると拒否する。' },
      role: { type: 'string', maxLength: 8000 },
      avatar: { type: 'string', maxLength: 3000000, description: '画像のdata URL。画像URLは指定しない。' },
      color: { type: 'string', enum: ['rose', 'indigo', 'violet'] },
      harness: { type: 'string', enum: [...MEMBER_HARNESSES], description: 'CLI種別。Antigravityは機械モードで動く。' },
      model: { type: 'string', maxLength: 200, description: 'モデルID。空文字でそのCLIの既定へ戻す。' },
      reasoningEffort: { type: 'string', description: 'エフォート。空文字でそのCLIの既定へ戻す。最新の候補はlist_modelsで取得する。保存時もCLIの現在の一覧で確認する。' },
      terminalId: { type: 'string', maxLength: 128, description: 'リモート席を動かす登録済み端末のID。list_terminalsのIDを使う。保存時に端末のworkspaceRootからbots/<bot-id>を準備する。空文字でBellTeam内の席へ戻す。' },
      projectRoot: { type: 'string', maxLength: 4096, description: '旧クライアントの互換入力。起動先は端末のworkspaceRootから決まるため、この入力値は使わない。' },
      createFolder: { type: 'boolean', description: '旧クライアントの互換入力。端末ワークスペースは自動で準備する。' },
    }, ['botId']),
  },
  {
    name: 'set_avatar',
    description: 'コンテナ内の画像ファイルをアップロードし、指定したBotのアバターに設定する。botId省略時は自分へ設定する。kindで小(small、既定)と大(large)を別々の画像として設定でき、指定した側だけを変えるもう一方は触らない。切り抜きの記録は消え、画像はそのまま表示される。相対パスは呼出元Botのプロジェクトからの相対で、コンテナ上の席だけ読める（別端末の席のファイルは読めない）。',
    inputSchema: objectSchema({
      botId: { type: 'string', minLength: 1 },
      kind: { type: 'string', enum: AVATAR_KINDS, description: 'small=小（既定）、large=大' },
      path: { type: 'string', minLength: 1, description: 'PNG、JPEG、WebP、GIF画像のファイルパス' },
    }, ['path']),
  },
  {
    name: 'create_bot',
    description: 'BellTeamへ新しいBotを追加し、専用プロジェクトフォルダを作る。',
    inputSchema: objectSchema({
      name: { type: 'string', minLength: 1, maxLength: 100 },
      harness: { type: 'string', enum: [...MEMBER_HARNESSES], description: 'CLI種別。Antigravityは機械モードで動く。' },
      profileText: { type: 'string', maxLength: 8000, description: 'プロフィール。背景・見た目・関係性。表現の見本にはしない。' },
      personality: { type: 'string', maxLength: 8000, description: '性格（考え方）。気持ち・判断・接し方に反映し、表現の見本にはしない。' },
      speechStyle: { type: 'string', maxLength: 8000, description: '口調。一人称・語尾・話し方。表現の見本にするのはこの欄だけ。' },
      assignment: { type: 'string', maxLength: 100, description: '担当（自由記述）。役職ではない。' },
      position: { type: 'string', maxLength: 100, description: '廃止。assignmentを使う。指定すると拒否する。' },
      role: { type: 'string', maxLength: 8000 },
      avatar: { type: 'string', maxLength: 3000000 },
      color: { type: 'string', enum: ['rose', 'indigo', 'violet'] },
      terminalId: { type: 'string', maxLength: 128, description: 'リモート席を動かす登録済み端末のID。list_terminalsのIDを使う。保存時に端末のworkspaceRootからbots/<bot-id>を準備する。空文字でBellTeam内の席へ戻す。' },
      projectRoot: { type: 'string', maxLength: 4096, description: '旧クライアントの互換入力。起動先は端末のworkspaceRootから決まるため、この入力値は使わない。' },
      createFolder: { type: 'boolean', description: '旧クライアントの互換入力。端末ワークスペースは自動で準備する。' },
    }, ['name', 'harness']),
  },
  {
    name: 'list_member_docs',
    annotations: { readOnlyHint: true },
    description: '自分のBellTeamプロジェクトにある手順書（docs/配下）とAGENTS.local.mdの一覧を返す。リモート席でもBellTeam側の正本を読む。botIdを渡すと他のBotの一覧を読む（読み取りのみ）。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 } }),
  },
  {
    name: 'read_member_doc',
    annotations: { readOnlyHint: true },
    description: '自分のBellTeamプロジェクトの手順書を読む。botIdを渡すと他のBotの手順書を読む（読み取りのみ。省略時は自分）。pathはAGENTS.local.mdかdocs/からの相対パス。pathの代わりにpaths（最大20件）を渡すと、複数を1回で読む（{files:[{path,content,modifiedAt}|{path,error}]}）。pathとpathsは同時に渡さない。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 }, path: { type: 'string', minLength: 1, maxLength: 4096 }, paths: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 4096 } } }),
  },
  {
    name: 'write_member_doc',
    description: '自分のBellTeamプロジェクトの手順書を保存する（1MiBまで）。pathはAGENTS.local.mdかdocs/からの相対パス。足りないdocs/配下のフォルダは作る。contentは全文置換。contentの代わりにedits（{old,new}の並び、最大50件）を渡すと、今の本文のoldが丁度1か所だけある時にnewへ置き換える（0か所や複数なら何も保存しない）。contentとeditsは同時に渡さない。',
    inputSchema: objectSchema({ path: { type: 'string', minLength: 1, maxLength: 4096 }, content: { type: 'string', maxLength: 1048576 }, edits: { type: 'array', minItems: 1, maxItems: 50, items: objectSchema({ old: { type: 'string', minLength: 1 }, new: { type: 'string' } }, ['old', 'new']) } }, ['path']),
  },
]

// MCP results carry assignment and jobTitle {id,name}|null; the legacy position key and the rules text stay out (job-titles.md).
const mcpBot = bot => {
  if (!bot || typeof bot !== 'object') return bot
  const { position, ...rest } = bot
  return { ...rest, assignment: bot.assignment ?? position ?? '', jobTitle: bot.jobTitle ?? null }
}
const refused = (code, detail) => Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, status: 400 })
// No bot path writes a job title; the free-text 担当 is written as assignment only.
function refuseJobTitleInput(args) {
  if (Object.hasOwn(args, 'jobTitleId') || Object.hasOwn(args, 'jobTitle')) throw refused('BOT_JOB_TITLE_REQUEST_ONLY', 'use request_job_title_change')
  if (Object.hasOwn(args, 'position')) throw refused('BOT_UPDATE_FIELD_INVALID', 'position was renamed; use assignment')
}

export async function callMemberTool({ name, args = {}, from, registry, botView = bot => bot, configure, memory, ownerProfile, userRules, jobTitles = userRules?.jobTitles, store, deliverMessage, deliverAttachment, onRolesRead, sharedToolsRoot = SHARED_TOOLS_ROOT, clone }) {
  if (name === 'list_bots') {
    // The ingress already refreshed the registry (mcp-tools callBellTeamTool / callOwnerSeatTool).
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
    const rows = [...registry.values()].map(bot => ({
      id: bot.id, name: bot.name, assignment: bot.assignment ?? bot.position ?? '', jobTitle: bot.jobTitle ?? null, cli: bot.harness, fastMode: bot.fastMode === true, role: bot.role,
      ...(args.detail === 'full' ? { profileText: bot.profileText ?? '', personality: bot.personality, speechStyle: bot.speechStyle ?? '' } : {}),
      ...(bot.terminalId ? { terminalId: bot.terminalId, projectRoot: bot.projectRoot } : {}),
    }))
    const bots = query ? rows.filter(bot => [bot.id, bot.name, bot.assignment, bot.jobTitle?.name, bot.role].some(text => String(text ?? '').toLowerCase().includes(query))) : rows
    // A role read is the owner check the send/plan gates ask for (members/README.md "Read-to-arm").
    onRolesRead?.(from, bots.map(bot => bot.id))
    return { bots }
  }
  // The summary read carries hasAvatar, not up to four image bodies that botView would drop anyway (F32).
  const readSummary = id => (registry.readMemberSummary ?? registry.readMember).call(registry, id)
  if (name === 'list_job_titles') return requireJobTitles(jobTitles).read()
  if (name === 'request_job_title_change') return requestJobTitleChange({ args, from, registry, jobTitles: requireJobTitles(jobTitles), deliverMessage })
  if (name === 'get_bot') {
    const bot = mcpBot(botView(registry.readMember ? await readSummary(args.botId) : requireBot(registry, args.botId)))
    onRolesRead?.(from, [args.botId])
    return { bot }
  }
  if (name === 'list_shared_tools') return listSharedTools(sharedToolsRoot, args.path)
  if (name === 'read_shared_tool') return readSharedTool(sharedToolsRoot, args)
  if (name === 'get_self') return { bot: mcpBot(botView(registry.readMember ? await readSummary(from) : registry.get(from))) }
  if (name === 'get_owner_profile') return { owner: await ownerProfile.get() }
  if (name === 'get_user_rules') return { text: await userRules.get() }
  if (name === 'update_user_rules') return updateUserRules({ args, from, registry, userRules, store, deliverMessage, clone })
  if (name === 'update_self' || name === 'update_bot') {
    refuseJobTitleInput(args)
    const { botId, ...changes } = name === 'update_self' ? { ...args, botId: from } : args
    // CLI・モデル・エフォートは稼働中セッションへの適用が要るので、設定画面と同じ経路（supervisor）で保存と適用を行う。
    if (['harness', 'model', 'reasoningEffort'].some(key => Object.hasOwn(changes, key))) return configure(botId, changes)
    return { bot: mcpBot(await registry.update(botId, changes)) }
  }
  if (name === 'set_avatar') {
    const botId = args.botId ?? from
    const caller = registry.get(from)
    // A clone's relative path names a file in its own folder, not the main project's. A terminal clone's folder is on
    // its terminal, which this read cannot reach: it resolves as the main seat of that terminal does.
    const source = await resolveBotImagePath(clone && !caller.terminalId ? { ...caller, project: clone.cloneDir } : caller, args.path)
    // SEC-173(c): a remote seat's own files are on its terminal; on the body it may read only inside its own project folder.
    if (caller?.terminalId) {
      const [real, root] = await Promise.all([realpath(source), realpath(caller.project)])
      if (real !== root && !real.startsWith(root + sep)) throw new Error('IMAGE_PATH_INVALID')
    }
    const mime = avatarMime(source)
    const image = `data:${mime};base64,${(await readFile(source)).toString('base64')}`
    // The registry clears the stale crop/source of the field it changes; the other slot is never in the changes.
    return { bot: mcpBot(await registry.update(botId, { [avatarKind(args.kind) === 'large' ? 'avatarLarge' : 'avatar']: image })) }
  }
  if (name === 'get_avatar') return getAvatar({ args, from, registry })
  // Evidence reader (members/evidence-reader.md): read-only, <project of botId>/docs/evidence/**; the project folder comes from the registry.
  if (['list_evidence', 'read_evidence_text', 'verify_sha256sums', 'read_evidence_image', 'list_member_work', 'read_member_work', 'grep_member_work', 'diff_member_work'].includes(name)) {
    // The target is a registered Bot only (never user/owner/a path); work/ is <project>/work (members/work-reader.md).
    const bot = requireBot(registry, args.botId ?? from)
    const project = bot.project
    if (name === 'list_member_work') return listMemberWork(bot, args.path)
    if (name === 'read_member_work') return readMemberWork(bot, args)
    if (name === 'grep_member_work') return grepMemberWork(bot, args)
    if (name === 'diff_member_work') return diffMemberWork(bot, args)
    if (name === 'list_evidence') return listEvidence(project, args.path)
    if (name === 'read_evidence_text') return readEvidenceText(project, args.path, args.maxBytes)
    if (name === 'verify_sha256sums') return verifySha256sums(project, args.path)
    // The file is delivered as an attachment of the caller's own conversation (same delivery as show_image); the answer is metadata only, no bytes and no image block.
    if (!deliverAttachment) throw Object.assign(new Error('EVIDENCE_DELIVERY_UNAVAILABLE: this seat cannot receive an attachment'), { code: 'EVIDENCE_DELIVERY_UNAVAILABLE', status: 403 })
    if (Array.isArray(args.paths) === (args.path !== undefined) || (Array.isArray(args.paths) && !args.paths.length)) throw Object.assign(new Error('EVIDENCE_ARGS_INVALID: give exactly one of path or a non-empty paths'), { code: 'EVIDENCE_ARGS_INVALID', status: 400 })
    // Every file is checked first and the total is held to the one ceiling; nothing is delivered unless all pass.
    const items = await Promise.all((args.paths ?? [args.path]).map(path => readEvidenceImage(project, path)))
    const total = items.reduce((sum, item) => sum + item.meta.bytes, 0)
    if (total > MAX_IMAGE_BYTES) throw Object.assign(new Error('EVIDENCE_TOO_LARGE: ' + total + ' bytes is over the ' + MAX_IMAGE_BYTES + ' byte limit'), { code: 'EVIDENCE_TOO_LARGE', status: 413 })
    const describe = ({ meta }) => meta.path + ' (' + meta.naturalWidth + 'x' + meta.naturalHeight + ', ' + meta.bytes + ' bytes)'
    const message = args.paths ? items.map((item, index) => (index + 1) + '. ' + describe(item)).join('\n') : 'Evidence image ' + describe(items[0]) + ', attached.'
    const receipt = await deliverAttachment({ from: 'scheduler', target: from, message, images: items.map(({ path }) => ({ path })) })
    // An open seat turn stages the images for one follow-up at its end (staged/pendingTotal); an aborted turn drops them (dropped).
    const { staged, pendingTotal, dropped } = receipt ?? {}
    const delivery = { deliveryId: receipt?.delivery_id ?? receipt?.deliveryId ?? null, ...(staged !== undefined && { staged }), ...(pendingTotal !== undefined && { pendingTotal }), ...(dropped && { dropped }) }
    return args.paths ? { files: items.map(item => item.meta), queued: receipt?.queued ?? items.length, ...delivery } : { ...items[0].meta, ...delivery }
  }
  // C6: write is always the caller's own project (`from` is the ingress-resolved botId); list/read may name a peer's botId, validated by docs.* currentBot.
  if (name === 'list_member_docs') return { files: await registry.docs.list(args.botId ?? from) }
  if (name === 'read_member_doc') {
    if (Array.isArray(args.paths) === (args.path !== undefined)) throw refused('MEMBER_DOC_ARGS_INVALID', 'give exactly one of path or paths')
    const target = args.botId ?? from
    if (!Array.isArray(args.paths)) return registry.docs.read(target, args.path)
    if (args.paths.length < 1 || args.paths.length > 20) throw refused('MEMBER_DOC_ARGS_INVALID', 'paths takes 1 to 20 files')
    // One bad path does not lose the others; each entry says what happened to it.
    return { files: await Promise.all(args.paths.map(path => registry.docs.read(target, path).catch(error => ({ path, error: error.code ?? error.message })))) }
  }
  if (name === 'write_member_doc') {
    if (args.botId !== undefined) throw refused('MEMBER_DOC_ARGS_INVALID', 'write_member_doc writes only your own docs')
    if (!Array.isArray(args.edits)) return oneAtATime(from, args.path, () => registry.docs.write(from, args.path, args.content))
    if (args.content !== undefined || args.edits.length < 1 || args.edits.length > 50) throw refused('MEMBER_DOC_ARGS_INVALID', 'give content or 1 to 50 edits, not both')
    // Main and clone seats share docs/: read, edit and write as one step, so a second edit applies to the first one's result.
    return oneAtATime(from, args.path, async () => {
      let text = (await registry.docs.read(from, args.path)).content
      for (const [index, { old, new: next }] of args.edits.entries()) {
        const at = text.indexOf(old)
        if (at < 0) throw refused('MEMBER_DOC_EDIT_NOT_FOUND', `edit ${index + 1}`)
        if (text.indexOf(old, at + 1) >= 0) throw refused('MEMBER_DOC_EDIT_AMBIGUOUS', `edit ${index + 1}`)
        text = text.slice(0, at) + next + text.slice(at + old.length)
      }
      return registry.docs.write(from, args.path, text)
    })
  }
  if (name === 'create_bot') {
    refuseJobTitleInput(args)
    const bot = await registry.create(args)
    await memory?.ensureScope(bot.id, 'personal')
    return { bot: mcpBot(bot) }
  }
  throw new Error(`TOOL_NOT_FOUND: ${name}`)
}

// One write at a time per (Bot, doc) in this Body; a failed one does not block the next.
const docWrites = new Map()
function oneAtATime(botId, path, work) {
  const key = `${botId}/${posix.normalize(String(path))}`
  const run = (docWrites.get(key) ?? Promise.resolve()).then(work, work)
  docWrites.set(key, run)
  const drop = () => { if (docWrites.get(key) === run) docWrites.delete(key) }
  run.then(drop, drop)
  return run
}

function requireJobTitles(jobTitles) {
  if (!jobTitles) throw Object.assign(new Error('MEMBERS_UNAVAILABLE'), { code: 'MEMBERS_UNAVAILABLE', status: 503 })
  return jobTitles
}

// Files a request only; the Owner sees it as an automatic record with the server diff (same mechanism as update_user_rules).
async function requestJobTitleChange({ args, from, registry, jobTitles, deliverMessage, now = Date.now() }) {
  const { request, version } = await jobTitles.request({ requester: from, reason: args.reason, baseVersion: args.baseVersion, changes: args.changes })
  const bot = registry.get(from)
  const ownerNotice = await notify(deliverMessage, from, [
    '【自動記録】役職の変更を申請しました（クライアント画面で承認するまで反映されません）。',
    `申請したBot: ${bot?.name ?? from}（${from}）`, `時刻: ${jst(now)}`, `申請ID: ${request.id}`, `理由: ${request.reason}`,
    ...request.affectedBots.map(item => `役職が変わるBot: ${item.name}（${item.id}） ${item.from?.name ?? 'なし'} → ${item.to?.name ?? 'なし'}`),
    ...request.diff.flatMap(item => ['', `差分（${item.name}、- 変更前 / + 変更後）:`, item.lines]),
  ])
  return { requestId: request.id, state: request.state, version, ownerNotice }
}

function avatarKind(kind = 'small') {
  if (!AVATAR_KINDS.includes(kind)) throw Object.assign(new Error('BOT_AVATAR_KIND_INVALID'), { code: 'BOT_AVATAR_KIND_INVALID', status: 400 })
  return kind
}

async function getAvatar({ args, from, registry }) {
  const botId = args.botId ?? from
  const kind = avatarKind(args.kind)
  const bot = registry.readMember ? await registry.readMember(botId) : requireBot(registry, botId)
  const small = bot.avatar || '', dedicated = bot.avatarLarge || ''
  const image = kind === 'large' && dedicated ? dedicated : small
  const match = /^data:([^;]+);base64,(.+)$/u.exec(image)
  return {
    botId, kind, hasAvatar: Boolean(small), hasLargeAvatar: Boolean(dedicated),
    fallbackFromSmall: kind === 'large' && !dedicated && Boolean(small),
    mimeType: match?.[1] ?? null, bytes: match ? Buffer.from(match[2], 'base64').length : 0,
    ...(match ? { [MCP_IMAGE]: { data: match[2], mimeType: match[1] } } : {}),
  }
}

function requireBot(registry, id) {
  const bot = registry.get(id)
  if (!bot) throw new Error(`BOT_NOT_FOUND: ${id}`)
  return bot
}

function avatarMime(path) {
  const mime = new Map([
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp'],
    ['.gif', 'image/gif'],
  ]).get(extname(path).toLowerCase())
  if (!mime) throw new Error('BOT_AVATAR_INVALID')
  return mime
}

const jst = at => `${new Date(at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })} JST`

// No approval step (Owner order 2026-11-15, a150): the call saves at once. The Owner sees every save as the automatic
// record with the diff and can revert from the history; the latest Owner message to the calling seat is cited when there is one.
async function updateUserRules({ args, from, registry, userRules, store, deliverMessage, clone, now = Date.now() }) {
  if (typeof args.text !== 'string') throw Object.assign(new Error('USER_RULES_INVALID'), { code: 'USER_RULES_INVALID', status: 400 })
  const before = await userRules.get()
  const after = normalizeUserRules(args.text)
  if (after === before) return { text: before, changed: false }
  // outgoing = a from=user row, written only by user.post, which Bots lack (conversation authority); a recorded non-user author never counts.
  // A row without to_seat went to the main seat; a seat never cites what the Owner told another one.
  // Newest first: only the latest Owner message is cited, so a long log is not read whole when the store has an index.
  const mine = item => item?.kind === 'message' && item.direction === 'outgoing'
    && (item.messageAuthor?.kind ?? 'user') === 'user' && String(item.message ?? '').trim()
    && item.to_seat?.clone_id === clone?.cloneId
  let request
  if (store.timelineView) {
    const index = await store.timelineView(from)
    for (let i = index.length - 1; i >= 0 && !request; i--) if (mine(index.at(i))) request = index.at(i)
  } else request = (await store.timeline(from)).findLast(mine)
  const bot = registry.get(from)
  const diff = userRulesDiff(before, after)
  const { text } = await userRules.botUpdate(after, { before, botId: from,
    ...(request ? { instruction: { messageId: request.id, at: request.at, quote: String(request.message).slice(0, 2000) } } : {}) })
  const ownerNotice = await notify(deliverMessage, from, [
    '【自動記録】ユーザー規範を変更しました。',
    `変更したBot: ${bot?.name ?? from}（${from}）`, `時刻: ${jst(now)}`,
    ...(request ? [`直前のユーザー発言（このBotとの直接会話）: 「${String(request.message).slice(0, 500)}」（${jst(request.at)}）`] : []),
    '', '差分（- 変更前 / + 変更後）:', diff,
  ])
  return { text, changed: true, ownerNotice }
}

// The notice never undoes or blocks the save; the history file records every change.
async function notify(deliverMessage, from, lines) {
  try {
    await deliverMessage({ from, target: 'user', message: lines.join('\n') })
    return { delivered: true }
  } catch (error) {
    return { delivered: false, error: error?.code ?? error?.message ?? 'UNKNOWN' }
  }
}
