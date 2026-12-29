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

import { resolve } from 'node:path'

export { resolveBotImagePath } from './bot-image-path.mjs'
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
    name: 'clone_fold_ack',
    description: '終了した分身の成果物を本体の席が取り込んだ後に閉じる。引き継ぎの本文にある cloneId を指定する。分身の作業フォルダはこの後に片付けられる。deleteBranches は未マージの clone/ ブランチも消す時だけ true。',
    inputSchema: objectSchema({ cloneId: { type: 'string', pattern: '^[0-9a-f]{12}$' }, deleteBranches: { type: 'boolean' } }, ['cloneId']),
  },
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
  ...authMediationTools(objectSchema),
  ...browserTools,
  ...showImageTools,
])

// Owner 2026-11-10: a fork seat never writes inside any Bot project folder (/srv/bellteam/bots/*/), SQL stores included.
// These tools always do (AGENTS.md/CLAUDE.md rewrite, docs, previous-session.md, project create/remove);
// the store writers only in scope personal. Everything else stays open to a fork.
// use_secret runs a command in the Bot's project.
const PROJECT_WRITERS = new Set(['clone_fold_ack', 'use_secret', 'write_member_doc', 'update_self', 'update_bot', 'set_avatar', 'set_fast_mode', 'restart_session', 'create_bot', 'delete_bot', 'browser_download'])
const PERSONAL_STORE_WRITERS = new Set(['remember', 'revise_memory', 'pin_memory', 'consolidate_growth', 'record_knowledge'])
export const forkWritesProject = (name, args = {}) =>
  PROJECT_WRITERS.has(name) || (PERSONAL_STORE_WRITERS.has(name) && args?.scope !== 'shared')

// seat-clones SC3: a clone may call only these (default deny). Schedules and process waits check its taskKeys in members;
// use_secret gets the clone folder from the resolved seat. auth_exec must name a working directory inside that folder.
const CLONE_TOOLS = new Set(['lattice', 'sendmessage', 'ask_readonly', 'list_bots', 'get_bot', 'get_self', 'get_user_rules', 'get_owner_profile', 'get_avatar',
  'list_job_titles', 'list_messages', 'list_queued_messages', 'list_rooms', 'get_room', 'list_room_messages', 'list_schedules', 'list_terminals',
  'list_shared_tools', 'read_shared_tool', 'list_member_work', 'read_member_work', 'grep_member_work', 'diff_member_work', 'list_evidence',
  'read_evidence_text', 'read_evidence_image', 'recall_memory', 'remember', 'search_knowledge', 'record_knowledge', 'read_member_doc',
  'list_member_docs', 'use_secret', 'auth_exec', 'show_image', 'start_process_wait', 'extend_process_wait', 'cancel_process_wait',
  'list_process_waits', 'set_schedule', 'remove_schedule', 'ask_owner', 'request_secret', 'cancel_secret_request', 'get_secret_request'])
export const cloneRefusal = (name, args = {}, clone) => !CLONE_TOOLS.has(name)
  || name === 'auth_exec' && !(typeof args?.cwd === 'string' && `${resolve(args.cwd)}/`.startsWith(`${clone.cloneDir}/`))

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
  if (name === 'clone_fold_ack') {
    if (context.fork || clone) throw new Error('CLONE_MAIN_MUTATION_REFUSED: clone_fold_ack')
    const seatClones = context.seatClones?.()
    if (!seatClones) throw Object.assign(new Error('SEAT_CLONES_UNAVAILABLE'), { code: 'SEAT_CLONES_UNAVAILABLE', status: 503 })
    return seatClones.foldAck({ botId: from, cloneId: args.cloneId, deleteBranches: args.deleteBranches === true })
  }
  // 認証仲介: the seat Bot ID is the one the caller resolved (no Bot ID in the arguments); fork seats are refused (secret exposure and project writes from read-only inquiries); a module that is not serving answers outcome error.
  if (Object.hasOwn(authMediationToolHandlers, name)) {
    if (context.fork) throw Object.assign(new Error('AUTH_MEDIATION_NOT_ALLOWED'), { code: 'AUTH_MEDIATION_NOT_ALLOWED', status: 403 })
    const facade = context.authMediation?.()
    if (!facade) return { outcome: 'error', error: 'the authentication module is not running' }
    return authMediationToolHandlers[name]({ args, from, authExec: input => facade.exec(input), authDirectEntry: input => facade.directEntry(input) })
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
    return callMemberTool({ name, args, from, registry, botView, configure, memory, ownerProfile, userRules, store, sharedToolsRoot: context.sharedToolsRoot,
      // Read-to-arm: a Bot's role read arms its own owner-check gates; a fork's read must not arm its parent's (members README).
      ...(context.fork || clone ? {} : { onRolesRead: (reader, botIds) => armRoleReaders(context, reader, botIds) }),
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
  if (conversationTools.some(tool => tool.name === name))
    return callConversationTool({ name, args, from, registry, messenger, store, rooms, deliverMessage, deliverForkInquiry, listQueued, sendGate: context.sendGate })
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
