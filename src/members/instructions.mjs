import { ownerInstructions } from '../owner-profile.mjs'
import { userRulesInstructions } from '../user-rules.mjs'

// Fixed precedence line, first line of the user-rules, job-title and bot layers (job-titles.md). Wording: rules owner (Behemoth).
export const PRECEDENCE_LINE = 'Instruction precedence: user rules (ユーザー規範) > common rules (BellTeam Common Rules) > job-title rules (役職) > bot rules (自分のBot情報, AGENTS.local.md). A lower layer never overrides a higher one.'

// The one line every composition of this Bot carries; a rules file holding it was written by BellTeam (launchContext.staticMark).
export const botIdLine = id => `あなたのBellTeam Bot IDは \`${id}\` である。`

// jobTitle: the resolved {name, rules} or null (none). The rules text goes in verbatim, with no length limit.
export function renderBotInstructions(profile, shortTermMemory = '', jobTitle = null) {
  const title = jobTitle ? `# 役職（${jobTitle.name}）\n\n${PRECEDENCE_LINE}\n\n${jobTitle.rules}\n\n` : ''
  return `${title}# 自分のBot情報\n\n${PRECEDENCE_LINE}\n\n${botIdLine(profile.id)}\n\n## 名前\n\n「${profile.name}」\n\n## プロフィール\n\n「${profile.profileText || '指定なし'}」\n\n## 性格（考え方）\n\n「${profile.personality || '指定なし'}」\n\n## 口調\n\n「${profile.speechStyle || '指定なし'}」\n\n## 担当\n\n「${(profile.assignment ?? profile.position) || '指定なし'}」\n\n## 役割\n\n「${profile.role || '指定なし'}」\n\n# 作業手順\n\n上の役割は、あなた自身が責任を持って進める担当の仕事である。役割欄は担当を短く記し、具体的な作業手順はここへ混ぜない。作業手順の詳細はこのプロジェクトの \`docs/\` に自分で置き、着手前に読む。\n\n# 前セッションの短期記憶\n\n${shortTermMemory || 'なし'}\n`
}

export function renderGlobalInstructions(owner, rules, commonRules) {
  // Common first, so a user-rules edit keeps the long common prefix stable (4-layer order).
  return `${commonRules.trimEnd()}\n\n${PRECEDENCE_LINE}\n\n${ownerInstructions(owner)}\n\n${userRulesInstructions(rules)}\n`
}

// C6: workspace docs live on the terminal; BellTeam still owns schedules and personal instructions.
export function renderRemoteAccessNote(profile, { serverDocs = false } = {}) {
  const docs = serverDocs
    ? 'This fork keeps its remote parent session working folder. For your BellTeam docs, use BellTeam MCP `list_member_docs`, `read_member_doc`, and `write_member_doc`.'
    : `This seat runs on a registered terminal with cwd = \`${profile.projectRoot}\`. Read and write your own docs directly in \`./docs/\` and keep product repositories under \`./work/\`. Treat "this project's docs/" and \`/srv/bellteam/bots/${profile.id}/docs/\` as references to the terminal's \`./docs/\`. If an expected file is missing after a seat move, check BellTeam MCP \`list_member_docs\` and \`read_member_doc\` for the server copy before recreating it.`
  return `# Remote seat\n\n${docs} BellTeam composes the server's \`AGENTS.local.md\` below; edit it with \`write_member_doc\`. BellTeam \`command\` schedules run on main-server in the server Bot project with its \`environment/env.sh\`. Memory and knowledge use the existing BellTeam memory tools. Lattice charts also live on main-server: use the \`bellteam\` MCP tool \`lattice\` (on Antigravity: \`call_mcp_tool(ServerName="bellteam", ToolName="lattice", ...)\`). The terminal's local \`lattice\` CLI cannot access these charts (\`STORE_UNINITIALIZED\`).\n`
}
