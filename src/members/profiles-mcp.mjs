import { readFile, realpath } from 'node:fs/promises'
import { extname, sep } from 'node:path'
import { objectSchema } from '../mcp-schema.mjs'
import { resolveBotImagePath } from '../bot-image-path.mjs'
import { normalizeUserRules, userRulesDiff } from '../user-rules.mjs'

// A tool result may carry one image under this key. JSON.stringify skips symbols, so only the seat (seat-mcp.mjs) turns it into an MCP image block.
export const MCP_IMAGE = Symbol.for('bellteam.mcp.image')
const AVATAR_KINDS = ['small', 'large']

export const memberReadTools = [
  {
    name: 'list_bots',
    description: 'BellTeamに登録されている全BotのID、名前、役職、CLI、プロフィール、性格（考え方）、口調、役割を一覧する。',
    inputSchema: objectSchema({}),
  },
  {
    name: 'get_bot',
    description: '指定したBellTeam Botの名前、プロフィール、性格（考え方）、口調、役職、役割、アバターの有無（hasAvatar小/hasAvatarLarge大）、CLI種別を取得する。画像本体は返さず、見るにはget_avatarを使う。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 } }, ['botId']),
  },
  {
    name: 'get_self',
    description: '自分の名前、プロフィール、性格（考え方）、口調、役職、役割、アバターの有無（hasAvatar小/hasAvatarLarge大）、CLI種別を取得する。画像本体は返さず、見るにはget_avatarを使う。稼働中の設定変更に対する適用記録がある場合だけ、返却するbotにconfigurationApplicationを含める。そのstateはpendingが保存受付・適用待ち、acceptedが設定適用の受付完了、failedが適用処理の失敗（結果不明を含む）を表す。acceptedは次ターンの実モデルを測定した証明ではない。',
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
    description: 'BellTeamのオーナーについて、現在の名前、プロフィール、X、GitHub、その他の情報源を取得する。',
    inputSchema: objectSchema({}),
  },
  {
    name: 'get_user_rules',
    description: 'オーナーが全Botに課しているユーザー規範の本文を返す。正本は画面と同じ。',
    inputSchema: objectSchema({}),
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
    name: 'update_self',
    description: '自分の名前、プロフィール、性格（考え方）、口調、役職、役割、アバター、CLI、モデル、エフォートを変更する。pendingは保存受付であり現在のターンのモデルは変わらない。CLI、モデル、エフォートは設定画面と同じ経路で保存し、現在の作業終了後に適用する。適用記録はget_selfのbot.configurationApplicationで返し、stateの意味はget_selfの説明に記載する。同じCLIのモデル・エフォート変更では会話を維持し、CLI変更時だけセッションを起こし直す。',
    inputSchema: objectSchema({
      name: { type: 'string', minLength: 1, maxLength: 100 },
      profileText: { type: 'string', maxLength: 8000, description: 'プロフィール。背景・見た目・関係性。表現の見本にはしない。' },
      personality: { type: 'string', maxLength: 8000, description: '性格（考え方）。気持ち・判断・接し方に反映し、表現の見本にはしない。' },
      speechStyle: { type: 'string', maxLength: 8000, description: '口調。一人称・語尾・話し方。表現の見本にするのはこの欄だけ。' },
      position: { type: 'string', maxLength: 100 },
      role: { type: 'string', maxLength: 8000 },
      avatar: { type: 'string', maxLength: 3000000 },
      color: { type: 'string', enum: ['rose', 'indigo', 'violet'] },
      harness: { type: 'string', enum: ['claude', 'codex', 'grok', 'cursor', 'antigravity'], description: 'CLI種別。Antigravityは機械モードで動く。' },
      model: { type: 'string', maxLength: 200, description: 'モデルID。空文字でそのCLIの既定へ戻す。' },
      reasoningEffort: { type: 'string', description: 'エフォート。空文字でそのCLIの既定へ戻す。最新の候補はlist_modelsで取得する。保存時もCLIの現在の一覧で確認する。' },
    }),
  },
  {
    name: 'update_bot',
    description: '指定したBellTeam Botの名前、プロフィール、性格（考え方）、口調、役職、役割、アバター、テーマ色、CLI、モデル、エフォートを変更する。CLI、モデル、エフォートは設定画面と同じ経路で保存し、稼働中なら対象Botの現在の作業終了後に適用する。pendingは保存受付であり実適用ではない。呼出元がターンを終えるだけでは対象Botの作業は終了しない。保存されたmodelは適用済みを表さない。CLI変更はそのBotのセッションを再起動する。元へ戻す時も同じツールで元の値を渡す。',
    inputSchema: objectSchema({
      botId: { type: 'string', minLength: 1 },
      name: { type: 'string', minLength: 1, maxLength: 100 },
      profileText: { type: 'string', maxLength: 8000, description: 'プロフィール。背景・見た目・関係性。表現の見本にはしない。' },
      personality: { type: 'string', maxLength: 8000, description: '性格（考え方）。気持ち・判断・接し方に反映し、表現の見本にはしない。' },
      speechStyle: { type: 'string', maxLength: 8000, description: '口調。一人称・語尾・話し方。表現の見本にするのはこの欄だけ。' },
      position: { type: 'string', maxLength: 100 },
      role: { type: 'string', maxLength: 8000 },
      avatar: { type: 'string', maxLength: 3000000, description: '画像のdata URL。画像URLは指定しない。' },
      color: { type: 'string', enum: ['rose', 'indigo', 'violet'] },
      harness: { type: 'string', enum: ['claude', 'codex', 'grok', 'cursor', 'antigravity'], description: 'CLI種別。Antigravityは機械モードで動く。' },
      model: { type: 'string', maxLength: 200, description: 'モデルID。空文字でそのCLIの既定へ戻す。' },
      reasoningEffort: { type: 'string', description: 'エフォート。空文字でそのCLIの既定へ戻す。最新の候補はlist_modelsで取得する。保存時もCLIの現在の一覧で確認する。' },
      terminalId: { type: 'string', maxLength: 128, description: 'リモート席を動かす端末のID。list_terminalsに出ている登録済みのIDをそのまま書く（例 owner-macbook）。空文字でBellTeam内の通常の席へ戻す。projectRootを省くと端末のOSに合わせて、Macは /Users/<ユーザー>/BellTeam/<名前>、Linuxは /home/<ユーザー>/BellTeam/<名前>、Windowsは C:\\Users\\<ユーザー>\\BellTeam\\<名前> を使う。通常の席へ戻す時はprojectRootも空文字にする。形が違うとBOT_TERMINAL_ID_INVALID。' },
      projectRoot: { type: 'string', maxLength: 4096, description: 'その端末の上での、席が起動するフォルダの絶対パス。BellTeamのコンテナ側のパスではない。MacとLinuxは/で始める（例 /Users/alice/work/app）。Windowsはドライブから\\で区切って書き、/は使わない（例 C:\\Users\\alice\\work\\app）。.や..や空の区切りを含めない。端末のOSと形が違うとBOT_PROJECT_ROOT_INVALID。保存の時に端末でフォルダを確かめ、無ければFOLDER_MISSINGで断る（createFolder:trueで作って保存）。端末につながらない時は保存し、結果のfolderCheck.checkedがfalseになる。空文字で通常の席へ戻す時はterminalIdも空文字にする。' },
      createFolder: { type: 'boolean', description: 'trueでその端末にprojectRootのフォルダを作ってから保存する。フォルダが無くてFOLDER_MISSINGで断られた時に使う。' },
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
      harness: { type: 'string', enum: ['claude', 'codex', 'grok', 'cursor', 'antigravity'], description: 'CLI種別。Antigravityは機械モードで動く。' },
      profileText: { type: 'string', maxLength: 8000, description: 'プロフィール。背景・見た目・関係性。表現の見本にはしない。' },
      personality: { type: 'string', maxLength: 8000, description: '性格（考え方）。気持ち・判断・接し方に反映し、表現の見本にはしない。' },
      speechStyle: { type: 'string', maxLength: 8000, description: '口調。一人称・語尾・話し方。表現の見本にするのはこの欄だけ。' },
      position: { type: 'string', maxLength: 100 },
      role: { type: 'string', maxLength: 8000 },
      avatar: { type: 'string', maxLength: 3000000 },
      color: { type: 'string', enum: ['rose', 'indigo', 'violet'] },
      terminalId: { type: 'string', maxLength: 128, description: 'リモート席を動かす端末のID。list_terminalsに出ている登録済みのIDをそのまま書く（例 owner-macbook）。空文字でBellTeam内の通常の席へ戻す。projectRootを省くと端末のOSに合わせて、Macは /Users/<ユーザー>/BellTeam/<名前>、Linuxは /home/<ユーザー>/BellTeam/<名前>、Windowsは C:\\Users\\<ユーザー>\\BellTeam\\<名前> を使う。通常の席へ戻す時はprojectRootも空文字にする。形が違うとBOT_TERMINAL_ID_INVALID。' },
      projectRoot: { type: 'string', maxLength: 4096, description: 'その端末の上での、席が起動するフォルダの絶対パス。BellTeamのコンテナ側のパスではない。MacとLinuxは/で始める（例 /Users/alice/work/app）。Windowsはドライブから\\で区切って書き、/は使わない（例 C:\\Users\\alice\\work\\app）。.や..や空の区切りを含めない。端末のOSと形が違うとBOT_PROJECT_ROOT_INVALID。保存の時に端末でフォルダを確かめ、無ければFOLDER_MISSINGで断る（createFolder:trueで作って保存）。端末につながらない時は保存し、結果のfolderCheck.checkedがfalseになる。空文字で通常の席へ戻す時はterminalIdも空文字にする。' },
      createFolder: { type: 'boolean', description: 'trueでその端末にprojectRootのフォルダを作ってから保存する。フォルダが無くてFOLDER_MISSINGで断られた時に使う。' },
    }, ['name', 'harness']),
  },
  {
    name: 'list_member_docs',
    description: '自分のBellTeamプロジェクトにある手順書（docs/配下）とAGENTS.local.mdの一覧を返す。リモート席でもBellTeam側の正本を読む。',
    inputSchema: objectSchema({}),
  },
  {
    name: 'read_member_doc',
    description: '自分のBellTeamプロジェクトの手順書を読む。pathはAGENTS.local.mdかdocs/からの相対パス。',
    inputSchema: objectSchema({ path: { type: 'string', minLength: 1, maxLength: 4096 } }, ['path']),
  },
  {
    name: 'write_member_doc',
    description: '自分のBellTeamプロジェクトの手順書を保存する（全文置換、1MiBまで）。pathはAGENTS.local.mdかdocs/からの相対パス。足りないdocs/配下のフォルダは作る。',
    inputSchema: objectSchema({ path: { type: 'string', minLength: 1, maxLength: 4096 }, content: { type: 'string', maxLength: 1048576 } }, ['path', 'content']),
  },
]

export async function callMemberTool({ name, args = {}, from, registry, botView = bot => bot, configure, memory, ownerProfile, userRules, store, deliverMessage }) {
  if (name === 'list_bots') {
    await registry.refresh?.()
    return { bots: [...registry.values()].map(bot => ({
      id: bot.id, name: bot.name, position: bot.position ?? '', cli: bot.harness, fastMode: bot.fastMode === true, profileText: bot.profileText ?? '', personality: bot.personality, speechStyle: bot.speechStyle ?? '', role: bot.role,
    })) }
  }
  // The summary read carries hasAvatar, not up to four image bodies that botView would drop anyway (F32).
  const readSummary = id => (registry.readMemberSummary ?? registry.readMember).call(registry, id)
  if (name === 'get_bot') return { bot: botView(registry.readMember ? await readSummary(args.botId) : requireBot(registry, args.botId)) }
  if (name === 'get_self') return { bot: botView(registry.readMember ? await readSummary(from) : registry.get(from)) }
  if (name === 'get_owner_profile') return { owner: await ownerProfile.get() }
  if (name === 'get_user_rules') return { text: await userRules.get() }
  if (name === 'update_user_rules') return updateUserRules({ args, from, registry, userRules, store, deliverMessage })
  if (name === 'update_self' || name === 'update_bot') {
    const { botId, ...changes } = name === 'update_self' ? { ...args, botId: from } : args
    // CLI・モデル・エフォートは稼働中セッションへの適用が要るので、設定画面と同じ経路（supervisor）で保存と適用を行う。
    if (['harness', 'model', 'reasoningEffort'].some(key => Object.hasOwn(changes, key))) return configure(botId, changes)
    return { bot: await registry.update(botId, changes) }
  }
  if (name === 'set_avatar') {
    const botId = args.botId ?? from
    const caller = registry.get(from)
    const source = await resolveBotImagePath(caller, args.path)
    // SEC-173(c): a remote seat's own files are on its terminal; on the body it may read only inside its own project folder.
    if (caller?.terminalId) {
      const [real, root] = await Promise.all([realpath(source), realpath(caller.project)])
      if (real !== root && !real.startsWith(root + sep)) throw new Error('IMAGE_PATH_INVALID')
    }
    const mime = avatarMime(source)
    const image = `data:${mime};base64,${(await readFile(source)).toString('base64')}`
    // The registry clears the stale crop/source of the field it changes; the other slot is never in the changes.
    return { bot: await registry.update(botId, { [avatarKind(args.kind) === 'large' ? 'avatarLarge' : 'avatar']: image }) }
  }
  if (name === 'get_avatar') return getAvatar({ args, from, registry })
  // C6: always the caller's own project; `from` is the ingress-resolved botId, never an argument.
  if (name === 'list_member_docs') return { files: await registry.docs.list(from) }
  if (name === 'read_member_doc') return registry.docs.read(from, args.path)
  if (name === 'write_member_doc') return registry.docs.write(from, args.path, args.content)
  if (name === 'create_bot') {
    const bot = await registry.create(args)
    await memory?.ensureScope(bot.id, 'personal')
    return { bot }
  }
  throw new Error(`TOOL_NOT_FOUND: ${name}`)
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
// record with the diff and can revert from the history; the latest Owner message to the caller is cited when there is one.
async function updateUserRules({ args, from, registry, userRules, store, deliverMessage, now = Date.now() }) {
  if (typeof args.text !== 'string') throw Object.assign(new Error('USER_RULES_INVALID'), { code: 'USER_RULES_INVALID', status: 400 })
  const before = await userRules.get()
  const after = normalizeUserRules(args.text)
  if (after === before) return { text: before, changed: false }
  // outgoing = a from=user row, written only by user.post, which Bots lack (conversation authority); a recorded non-user author never counts.
  // Newest first: only the latest Owner message is cited, so a long log is not read whole when the store has an index.
  const mine = item => item?.kind === 'message' && item.direction === 'outgoing'
    && (item.messageAuthor?.kind ?? 'user') === 'user' && String(item.message ?? '').trim()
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
