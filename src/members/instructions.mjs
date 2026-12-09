import { ownerInstructions } from '../owner-profile.mjs'
import { userRulesInstructions } from '../user-rules.mjs'

export function renderBotInstructions(profile, shortTermMemory = '') {
  return `# 自分のBot情報\n\nあなたのBellTeam Bot IDは \`${profile.id}\` である。\n\n## 名前\n\n「${profile.name}」\n\n## プロフィール\n\n「${profile.profileText || '指定なし'}」\n\n## 性格（考え方）\n\n「${profile.personality || '指定なし'}」\n\n## 口調\n\n「${profile.speechStyle || '指定なし'}」\n\n## 役職\n\n「${profile.position || '指定なし'}」\n\n## 役割\n\n「${profile.role || '指定なし'}」\n\n# 作業手順\n\n上の役割は、あなた自身が責任を持って進める担当の仕事である。役割欄は担当を短く記し、具体的な作業手順はここへ混ぜない。作業手順の詳細はこのプロジェクトの \`docs/\` に自分で置き、着手前に読む。\n\n# 前セッションの短期記憶\n\n${shortTermMemory || 'なし'}\n`
}

export function renderGlobalInstructions(owner, rules, commonRules) {
  return `${ownerInstructions(owner)}\n\n${userRulesInstructions(rules)}\n\n${commonRules}`
}

// C6: remote docs live under the seat's configured working folder.
export function renderRemoteAccessNote(profile) {
  return `# Remote seat\n\nThis seat runs on a registered terminal with cwd = \`${profile.projectRoot}\`. Read and write your own docs directly on this terminal in \`.bellteam/${profile.id}/docs/\` relative to that folder. Treat both "this project's docs/" and \`/srv/bellteam/bots/${profile.id}/docs/\` as that local directory. Only if an expected file is missing locally (e.g. after moving terminals or changing working folder), check BellTeam MCP \`list_member_docs\`/\`read_member_doc\` before recreating it from scratch. In a Git workspace, keep your docs directory out of version control through the repository's local \`.git/info/exclude\`. BellTeam keeps \`AGENTS.local.md\` on the server and includes it below when present. Keep BellTeam startup and memory files out of the terminal workspace and home. Memory and knowledge use the existing BellTeam memory tools. Lattice charts also live on the BellTeam server, never in this terminal folder: run every chart/plan/todo operation through the \`bellteam\` MCP tool \`lattice\` (on Antigravity: \`call_mcp_tool(ServerName="bellteam", ToolName="lattice", ...)\`), never the terminal's local \`lattice\` CLI (\`STORE_UNINITIALIZED\`).\n`
}
