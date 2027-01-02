import { readCurrentWork, readCurrentWorkBinding } from './current-work-contract.mjs'
import { usageTools, usageToolHandlers } from './usage/mcp-tools.mjs'
import { bugHubSecurityTools } from './bughub-security.mjs'
import { objectSchema, assertKeys } from './mcp-schema.mjs'
import { conversationTools, callConversationTool } from './mcp-conversation-tools.mjs'
import { sendGate as defaultSendGate } from './conversation/send-gate.mjs'
import { addGate as defaultAddGate } from './lattice/add-gate.mjs'
import { botScheduleTools, scheduleToolHandlers } from './members/schedules-mcp.mjs'
import { processWaitTools, processWaitToolHandlers } from './members/process-waits-mcp.mjs'
import { memberReadTools, memberWriteTools, callMemberTool } from './members/profiles-mcp.mjs'

import { randomUUID } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { resolveBotImagePath } from './bot-image-path.mjs'
export { resolveBotImagePath }
import { deleteBotTool, runDeleteBotTool } from './members/deletion.mjs'
import { terminalTools, callTerminalTool } from './terminals-mcp.mjs'
import { latticeTools, latticeToolHandlers } from './lattice/mcp.mjs'
import { runningExclusionTools, callRunningExclusionTool } from './running-exclusions-mcp.mjs'
import { authMediationTools, authMediationToolHandlers } from './auth-mediation/mcp.mjs'
import { browserTools, callBrowserTool } from './browser/mcp.mjs'
import { showImageTools, callShowImage } from './mcp-show-image.mjs'

const ROOM_DEFINITION_READERS = new Set(['get_room', 'create_room', 'update_room', 'delete_room', 'invite_to_room', 'leave_room', 'list_room_messages'])

export const bellTeamTools = Object.freeze([
  {
    name: 'list_models',
    description: 'BellTeam内蔵のCLIが今返すモデルとエフォートをAitermから取得する。harness省略時は5種すべて。取得に失敗したCLIはerrorに理由を返す。AIのターンは起こさない。',
    inputSchema: objectSchema({ harness: { type: 'string', enum: ['claude', 'codex', 'grok', 'cursor', 'antigravity'] } }),
    annotations: { readOnlyHint: true },
  },
  ...usageTools(objectSchema),
  ...memberReadTools,
  {
    name: 'remember',
    description: '会話から残すべき事実、好み、方針、仕事、関係、思い出、成長を長期記憶へ保存する。scope省略時は自分だけのpersonal。sharedは全Botで共有される。',
    inputSchema: objectSchema({
      content: { type: 'string', minLength: 1, description: '記憶する内容' },
      kind: { type: 'string', enum: ['fact', 'preference', 'policy', 'task', 'config', 'incident', 'relationship', 'episode', 'growth'] },
      scope: { type: 'string', enum: ['personal', 'shared'] },
      importance: { type: 'integer', minimum: 1, maximum: 10 },
    }, ['content']),
  },
  {
    name: 'recall_memory',
    description: '長期記憶を検索する。scope省略時は自分だけのpersonalで、共通記憶はsharedを明示した時だけ検索する。bothは個人と共通を1回で探し、各結果のscopeを見て更新先を選ぶ。',
    inputSchema: objectSchema({
      query: { type: 'string', minLength: 1 },
      scope: { type: 'string', enum: ['personal', 'shared', 'both'] },
    }, ['query']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'revise_memory',
    description: '自分の既存記憶を新しい内容へ更新し、古い記憶を履歴として残す。',
    inputSchema: objectSchema({
      id: { type: 'string', minLength: 1 },
      content: { type: 'string', minLength: 1 },
      kind: { type: 'string', enum: ['fact', 'preference', 'policy', 'task', 'config', 'incident', 'relationship', 'episode', 'growth'] },
      scope: { type: 'string', enum: ['personal', 'shared'] },
      importance: { type: 'integer', minimum: 1, maximum: 10 },
    }, ['id', 'content']),
  },
  {
    name: 'pin_memory',
    description: '人格形成に残す重要な思い出を、長期記憶内で固定または解除する。',
    inputSchema: objectSchema({
      id: { type: 'string', minLength: 1 },
      pinned: { type: 'boolean' },
      scope: { type: 'string', enum: ['personal', 'shared'] },
    }, ['id']),
  },
  {
    name: 'consolidate_growth',
    description: '複数の過去の思い出を、AIが作った一つの成長記憶へ統合する。固定済みの思い出は残す。',
    inputSchema: objectSchema({
      memoryIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
      content: { type: 'string', minLength: 1 },
      scope: { type: 'string', enum: ['personal', 'shared'] },
      importance: { type: 'integer', minimum: 1, maximum: 10 },
    }, ['memoryIds', 'content']),
  },
  {
    name: 'record_knowledge',
    description: '再利用する調査、仕様、手順、設計知識をMarkdown置き場と検索索引へ同時登録する。scope省略時はpersonal。sharedは全Botで共有される。',
    inputSchema: objectSchema({
      title: { type: 'string', minLength: 1 },
      content: { type: 'string', minLength: 1 },
      source: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      confidence: { type: 'string' },
      scope: { type: 'string', enum: ['personal', 'shared'] },
    }, ['title', 'content']),
  },
  {
    name: 'search_knowledge',
    description: '個人またはBellTeam共通のナレッジ（RAG）と長期記憶を検索する。scope省略時はpersonalで、共通はsharedを明示した時だけ検索する。bothは個人と共通を1回で探し、各結果のscopeを見る。',
    inputSchema: objectSchema({
      query: { type: 'string', minLength: 1 },
      scope: { type: 'string', enum: ['personal', 'shared', 'both'] },
    }, ['query']),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'restart_session',
    description: 'BotのAIセッションを終了し、現在のCLI設定とMCP設定を読み直して起動する。新しいセッションの起動まで待って結果を返し、できなかった時は理由を返す（前のセッションを閉じられなかった時は起動しない）。botId省略時は自分。',
    inputSchema: objectSchema({ botId: { type: 'string', minLength: 1 } }),
  },
  {
    name: 'set_fast_mode',
    description: 'BotのCLIのファストモード（応答を速くする設定。利用枠を多く使い、Claudeでは別払いになる）を切り替える。botId省略時は自分。稼働中なら現在の作業の後に適用する。CLIやモデルが対応していない時と、そのCLIのアカウントで使えない時（Claudeは別払いが有効な時だけ使える）は、保存せずに理由を返して断る。適用できなかった時は元の値へ戻す。今の値はget_selfのfastModeで確かめる。',
    inputSchema: objectSchema({
      enabled: { type: 'boolean', description: 'trueで有効、falseで無効（通常の速度）。' },
      botId: { type: 'string', minLength: 1 },
    }, ['enabled']),
  },
  deleteBotTool,
  ...memberWriteTools,
  ...botScheduleTools,
  ...processWaitTools,
  ...conversationTools,
  ...bugHubSecurityTools,
  ...terminalTools,
  ...latticeTools,
  ...runningExclusionTools,
  {
    name: 'restore_work_folder',
    description: '保存先へ移された自分の作業フォルダ work/<name> を戻す。移された跡には work/<name>.moved.md がある。同じ名前のフォルダがある時は上書きせず断る。',
    inputSchema: objectSchema({ name: { type: 'string', minLength: 1, description: 'work/ 直下のフォルダ名' } }, ['name']),
  },
  {
    name: 'spawn_clone',
    description: 'メインの席から分身（clone）を起動し、自分のレーンの既存タスク（mode: "task"）または個人チャートの一時タスク（mode: "adhoc"）を委譲する。分身・forkからの再帰呼び出しとOwner席は拒否される。',
    inputSchema: objectSchema({
      mode: { type: 'string', enum: ['task', 'adhoc'], description: 'task: 既存タスク、adhoc: 一時タスク。' },
      project: { type: 'string', minLength: 1, description: 'mode=task 時の project ID。' },
      plan: { type: 'string', minLength: 1, description: 'mode=task 時の plan key。' },
      task: { type: 'string', minLength: 1, description: 'mode=task 時の task ID。' },
      note: { type: 'string', description: 'mode=task 時の引き継ぎメモ（任意）。' },
      title: { type: 'string', minLength: 1, description: 'mode=adhoc 時のタスク題名。' },
      prompt: { type: 'string', minLength: 1, description: 'mode=adhoc 時の依頼内容。' },
      reportBack: { type: 'boolean', description: 'mode=adhoc 時に結果を本体へ報告するか（既定 true）。' },
      requestId: { type: 'string', minLength: 1, description: 'mode=adhoc 時の冪等リクエストID（省略時は自動生成）。' },
    }, ['mode']),
  },
  ...authMediationTools(objectSchema),
  ...browserTools,
  ...showImageTools,
])

// Owner 2026-11-10: a fork seat never writes inside any Bot project folder (/srv/bellteam/bots/*/), SQL stores included.
// These tools always do (AGENTS.md/CLAUDE.md rewrite, docs, previous-session.md, project create/remove);
// the store writers only in scope personal. Everything else stays open to a fork.
// use_secret runs a command in the Bot's project.
const PROJECT_WRITERS = new Set(['use_secret', 'write_member_doc', 'update_self', 'update_bot', 'set_avatar', 'set_fast_mode', 'restart_session', 'create_bot', 'delete_bot', 'browser_download', 'browser_sign_in'])
const PERSONAL_STORE_WRITERS = new Set(['remember', 'revise_memory', 'pin_memory', 'consolidate_growth', 'record_knowledge'])
export const forkWritesProject = (name, args = {}) =>
  PROJECT_WRITERS.has(name) || (PERSONAL_STORE_WRITERS.has(name) && args?.scope !== 'shared')

// seat-clones SC3 (Owner 2026-12-30): a clone has its main seat's authority. The one exception: a Bot has one browser,
// and a clone would close the main seat's page.
export const cloneRefusal = name => name.startsWith('browser_')

// 長期記憶の1件は1つの話にする（2026-10-14 オーナー裁定）。直すたびに前の版へ足して伸びるので、長い物は拒まずに、返りで分ける様に知らせる。
const MEMORY_SPLIT_NOTICE_CHARS = 2000

function withMemoryLengthNotice(memory, content) {
  const length = typeof content === 'string' ? content.trim().length : 0
  if (length <= MEMORY_SPLIT_NOTICE_CHARS) return { memory }
  return {
    memory,
    notice: `この記憶は${length}字ある。1件は1つの話にして、${MEMORY_SPLIT_NOTICE_CHARS}字を超える時は分ける。手順・仕様・調べた結果はrecord_knowledgeへ置き、記憶には出来事と結末を残す。`,
  }
}

// 画像本体（data URL）は1枚で十万文字を超え、CLIの道具の上限を超える。返事では本体を外し、有無と取得先だけを返す。
function withoutAvatarBody(value, avatarUrl) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'avatar')) return value
  const { avatar, avatarLarge, avatarSource, avatarLargeSource, ...rest } = value
  const has = image => typeof image === 'string' && image !== ''
  return { ...rest, hasAvatar: has(avatar), ...(Object.hasOwn(value, 'avatarLarge') ? { hasAvatarLarge: has(avatarLarge) } : {}), ...(has(avatar) && avatarUrl ? { avatarUrl } : {}) }
}

export async function callBellTeamTool({ internalUrl = '', ...context }) {
  const result = await runBellTeamTool(context)
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  const shaped = { ...result }
  if (shaped.bot) shaped.bot = withoutAvatarBody(shaped.bot)
  if (shaped.owner) shaped.owner = withoutAvatarBody(shaped.owner, internalUrl && `${internalUrl}/api/owner/avatar`)
  if (shaped.room) shaped.room = withoutAvatarBody(shaped.room)
  if (Array.isArray(shaped.rooms)) shaped.rooms = shaped.rooms.map(room => withoutAvatarBody(room))
  return shaped
}

// The singletons are what the conversation and lattice handlers fall back to when composition injects none.
function armRoleReaders({ sendGate = defaultSendGate, addGate = defaultAddGate }, from, botIds) {
  sendGate.armRead?.(from, botIds)
  addGate.armRead?.(from, botIds)
}

// A terminal clone's folder is in the terminal's path form (Windows or posix); the file is read there, never on the Body.
export function terminalCloneImagePath(cloneDir, input) {
  const path = /^[A-Za-z]:/u.test(cloneDir) ? win32 : posix
  if (typeof input !== 'string' || !input) throw new Error('IMAGE_PATH_INVALID')
  if (path.isAbsolute(input)) return input
  const relative = path.normalize(input)
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) throw new Error('IMAGE_PATH_INVALID')
  return path.join(cloneDir, relative)
}

async function runBellTeamTool(context) {
  const { name, arguments: args = {}, from, registry, botView = bot => bot, bugHubSecurity, messenger, store, rooms, memory, ownerProfile, userRules, scheduledMessage, deliverMessage, deliverForkInquiry, listQueued, restart, remove, configure, getModels } = context
  const clone = context.clone ?? null
  const tool = bellTeamTools.find(item => item.name === name)
  if (!tool) throw new Error(`TOOL_NOT_FOUND: ${name}`)
  assertKeys(args, Object.keys(tool.inputSchema.properties))
  // The members port's cached view already holds every committed roster change; only a stale view re-reads (audit P2 F7: a full rebuild per tool call).
  await (registry.readCached ?? registry.refresh).call(registry)
  if (!registry.get(from)) throw new Error(`BOT_NOT_FOUND: ${from}`)
  // list_rooms refreshes inside its handler and sendmessage inside RoomMessenger; tools that never read rooms skip it (conversation README).
  if (ROOM_DEFINITION_READERS.has(name)) await rooms?.refresh?.()

  if (name.startsWith('bughub_')) {
    if (!bugHubSecurity) throw new Error('BUGHUB_SECURITY_NOT_CONFIGURED')
    return bugHubSecurity({ name, args, from })
  }
  if (name === 'get_self') {
    const result = await callMemberTool({ name, args, from, registry, botView, configure, memory, ownerProfile, userRules })
    const bot = requireBot(registry, from)
    return { ...result, bot: { ...result.bot, currentWork: readCurrentWork(context, bot), currentWorkBinding: readCurrentWorkBinding(context.currentWorkBinding, bot) } }
  }
  if (name === 'list_models') return getModels(args.harness)
  // 認証仲介: the seat Bot ID is the one the caller resolved (no Bot ID in the arguments); fork seats are refused (secret exposure and project writes from read-only inquiries); a module that is not serving answers outcome error.
  if (Object.hasOwn(authMediationToolHandlers, name)) {
    if (context.fork) throw Object.assign(new Error('AUTH_MEDIATION_NOT_ALLOWED'), { code: 'AUTH_MEDIATION_NOT_ALLOWED', status: 403 })
    const facade = context.authMediation?.()
    if (!facade) return { outcome: 'error', error: 'the authentication module is not running' }
    return authMediationToolHandlers[name]({ args, from, authExec: input => facade.exec(input), authDirectEntry: input => facade.directEntry(input) })
  }
  if (name === 'restore_work_folder') {
    // A fork is a read-only inquiry; the name is checked again where it becomes a path.
    if (context.fork) throw Object.assign(new Error('RETENTION_RESTORE_NOT_ALLOWED'), { code: 'RETENTION_RESTORE_NOT_ALLOWED', status: 403 })
    return context.retention.restoreWorkFolder(from, args.name)
  }
  if (name === 'spawn_clone') {
    const callerSession = context.callerSession ?? from
    if (clone || context.fork || /-clone-[0-9a-f]{12}$/u.test(callerSession) || String(callerSession).includes('-fork-')) {
      throw Object.assign(new Error('CLONE_RECURSION_REFUSED'), { code: 'CLONE_RECURSION_REFUSED', status: 403, effect: 'not_started' })
    }
    const clones = typeof context.seatClones === 'function' ? context.seatClones() : context.seatClones
    if (!clones || typeof clones.launch !== 'function') {
      throw Object.assign(new Error('SEAT_CLONES_UNAVAILABLE'), { code: 'SEAT_CLONES_UNAVAILABLE', status: 503, effect: 'not_started' })
    }
    if (args.mode === 'task') {
      if (!args.project || !args.plan || !args.task) throw Object.assign(new Error('CLONE_LAUNCH_INVALID'), { code: 'CLONE_LAUNCH_INVALID', status: 400, effect: 'not_started' })
      if (args.title !== undefined || args.prompt !== undefined || args.requestId !== undefined) throw Object.assign(new Error('CLONE_LAUNCH_INVALID'), { code: 'CLONE_LAUNCH_INVALID', status: 400, effect: 'not_started' })
      return clones.launch({
        botId: from, callerSession, origin: 'manual', mode: 'task',
        task: { project: args.project, plan: args.plan, task: args.task, ...(args.note !== undefined ? { note: args.note } : {}) },
        ...(args.reportBack !== undefined ? { reportBack: args.reportBack } : {}),
      })
    }
    if (!args.title || !args.prompt) throw Object.assign(new Error('CLONE_LAUNCH_INVALID'), { code: 'CLONE_LAUNCH_INVALID', status: 400, effect: 'not_started' })
    if (args.project !== undefined || args.plan !== undefined || args.task !== undefined || args.note !== undefined) throw Object.assign(new Error('CLONE_LAUNCH_INVALID'), { code: 'CLONE_LAUNCH_INVALID', status: 400, effect: 'not_started' })
    return clones.launch({
      botId: from, callerSession, origin: 'manual', mode: 'adhoc',
      adhoc: { title: args.title, prompt: args.prompt, requestId: args.requestId ?? randomUUID() },
      reportBack: args.reportBack ?? true,
    })
  }
  if (runningExclusionTools.some(tool => tool.name === name)) return callRunningExclusionTool({ name, args, from, registry, runningExclusions: context.runningExclusions?.() })
  // The tray sends with the main seat's turn; a clone's images go back to the clone at once.
  const tray = clone ? null : typeof context.imageTray === 'function' ? context.imageTray() : context.imageTray
  const send = scheduledMessage ?? (value => messenger.sendmessage(value))
  const followUp = clone ? value => send({ ...value, target: `${from}#${clone.cloneId}` }) : send
  if (name === 'show_image') return callShowImage({ args, from, fork: context.fork, tray, deliverMessage: followUp })
  if (browserTools.some(tool => tool.name === name)) return callBrowserTool({ name, args, from, browser: typeof context.browser === 'function' ? context.browser() : context.browser })
  if (terminalTools.some(tool => tool.name === name)) return callTerminalTool({ name, args, terminals: context.terminals, terminalKeys: context.terminalKeys })
  if ([...memberReadTools, ...memberWriteTools].some(tool => tool.name === name))
    return callMemberTool({ name, args, from, registry, botView, configure, memory, ownerProfile, userRules, store, sharedToolsRoot: context.sharedToolsRoot, ...(clone && { clone }),
      // Read-to-arm: a Bot's role read arms its own owner-check gates; a fork's read must not arm its parent's (members README).
      ...(context.fork ? {} : { onRolesRead: (reader, botIds) => armRoleReaders(context, reader, botIds) }),
      deliverMessage: deliverMessage ?? (value => messenger.sendmessage(value)),
      // read_evidence_image sends the checked file the way show_image does; a fork seat cannot receive a follow-up (no delivery -> EVIDENCE_DELIVERY_UNAVAILABLE).
      ...(context.fork ? {} : { deliverAttachment: tray ? input => tray.stageDelivery(input) : followUp }) })
  if (Object.hasOwn(scheduleToolHandlers, name)) return scheduleToolHandlers[name]({ registry, from, args, fork: context.fork, ...(clone && { clone }) })
  if (Object.hasOwn(processWaitToolHandlers, name)) return processWaitToolHandlers[name]({ processWaits: context.processWaits, from, args, fork: context.fork, ...(clone && { clone }) })
  if (Object.hasOwn(usageToolHandlers, name)) return usageToolHandlers[name]({ ...context, args })
  if (Object.hasOwn(latticeToolHandlers, name)) {
    if (!context.lattice) throw Object.assign(new Error('LATTICE_UNAVAILABLE (cause FACADE_ABSENT)'), { code: 'LATTICE_UNAVAILABLE', status: 503, cause: 'FACADE_ABSENT' })
    // from is the seat resolved by seat-mcp (a fork resolves to its parent Bot), never a tool argument.
    return latticeToolHandlers[name]({ lattice: context.lattice, from, args, registry, fork: Boolean(context.fork), ...(clone && { clone }), ...(context.addGate && { addGate: context.addGate }), ...(context.signal && { signal: context.signal }) })
  }
  if (conversationTools.some(tool => tool.name === name)) {
    // A clone's relative image path names a file in its own folder, not the main project's.
    const bot = registry.get(from)
    const image = clone && name === 'sendmessage' && args.image
      ? bot.terminalId && bot.projectRoot ? terminalCloneImagePath(clone.cloneDir, args.image) : await resolveBotImagePath({ ...bot, project: clone.cloneDir }, args.image) : null
    return callConversationTool({ name, args: image ? { ...args, image } : args, from, registry, messenger, store, rooms, deliverMessage, deliverForkInquiry, listQueued, sendGate: context.sendGate })
  }
  if (name === 'remember') return withMemoryLengthNotice(await memory.remember({ botId: from, ...args, sourceRef: 'mcp' }), args.content)
  if (name === 'recall_memory') return memory.recallMemory({ botId: from, ...args, ...(context.signal && { signal: context.signal }), ...(context.fork ? { readOnly: true } : {}) })
  if (name === 'revise_memory') return withMemoryLengthNotice(await memory.reviseMemory({ botId: from, ...args }), args.content)
  if (name === 'pin_memory') return { memory: await memory.pinMemory({ botId: from, ...args }) }
  if (name === 'consolidate_growth') return { memory: await memory.consolidateGrowth({ botId: from, ...args }) }
  if (name === 'record_knowledge') return { knowledge: await memory.recordKnowledge({ botId: from, ...args }) }
  if (name === 'search_knowledge') return memory.searchKnowledge({ botId: from, ...args, ...(context.signal && { signal: context.signal }), ...(context.fork ? { readOnly: true } : {}) })
  if (name === 'restart_session') {
    const botId = args.botId ?? from
    requireBot(registry, botId)
    return restart(botId)
  }
  if (name === 'set_fast_mode') {
    const botId = args.botId ?? from
    requireBot(registry, botId)
    // 稼働中セッションへの適用が要るので、モデル・エフォートと同じく設定画面と同じ経路（supervisor）で保存と適用を行う。
    return configure(botId, { fastMode: args.enabled })
  }
  if (name === 'delete_bot') return runDeleteBotTool({ registry, from, arguments: args, remove })
  throw new Error(`TOOL_NOT_FOUND: ${name}`)
}

// The Owner seat (seat-mcp OWNER_SEAT, Bearer bridge only): the three tools that need no Bot identity. Everything else is refused, never guessed.
export const ownerSeatTools = Object.freeze(['sendmessage', 'list_bots', 'list_messages'].map(name => bellTeamTools.find(tool => tool.name === name)))
export async function callOwnerSeatTool({ name, arguments: args = {}, registry, messenger, store }) {
  if (!ownerSeatTools.some(tool => tool.name === name)) throw Object.assign(new Error(`OWNER_SEAT_TOOL_REFUSED: ${name} needs a Bot seat name (X-Bellteam-Seat: bot-xxxx)`), { code: 'OWNER_SEAT_TOOL_REFUSED', status: 403 })
  assertKeys(args, Object.keys(ownerSeatTools.find(tool => tool.name === name).inputSchema.properties))
  await (registry.readCached ?? registry.refresh).call(registry)
  if (name === 'list_bots') return callMemberTool({ name, args, registry })
  if (name === 'list_messages') return callConversationTool({ name, args, registry, store })
  if (args.target === 'user') throw new Error('USER_TO_USER_NOT_ALLOWED')
  if (args.image) throw new Error('OWNER_SEAT_IMAGE_UNSUPPORTED')
  return messenger.sendmessage({ from: 'user', target: requireBot(registry, args.target).id, message: args.message })
}

function requireBot(registry, id) {
  const bot = registry.get(id)
  if (!bot) throw new Error(`BOT_NOT_FOUND: ${id}`)
  return bot
}
