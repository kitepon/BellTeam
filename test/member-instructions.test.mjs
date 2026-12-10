import assert from 'node:assert/strict'
import test from 'node:test'
import { PRECEDENCE_LINE, renderBotInstructions, renderGlobalInstructions, renderRemoteAccessNote } from '../src/members/instructions.mjs'
import { ownerInstructions } from '../src/owner-profile.mjs'
import { userRulesInstructions } from '../src/user-rules.mjs'

test('Bot rendering: job-title layer first (only when set), then bot info with 担当 and the precedence line, memory last', () => {
  const profile = { id: 'bot-a', name: '検証', profileText: '本文\n二行', personality: '性格', speechStyle: '口調', assignment: '設計', role: '役割' }
  const none = renderBotInstructions(profile, '前の会話')
  assert.ok(none.startsWith(`# 自分のBot情報\n\n${PRECEDENCE_LINE}\n\n`))
  assert.ok(none.includes('## 担当\n\n「設計」') && !none.includes('## 役職'))
  assert.ok(none.endsWith('# 前セッションの短期記憶\n\n前の会話\n'))
  const rules = 'x'.repeat(200_000) // no artificial length limit
  const titled = renderBotInstructions(profile, '前の会話', { id: 'coordinator', name: '統括', rules })
  assert.equal(titled, `# 役職（統括）\n\n${PRECEDENCE_LINE}\n\n${rules}\n\n${none}`)
  // A v8-shaped profile (position only) renders the same 担当 value.
  assert.equal(renderBotInstructions({ ...profile, assignment: undefined, position: '設計' }, '前の会話'), none)
})

test('global rendering: common, then precedence line, Owner info and user rules (4-layer order)', () => {
  const owner = { name: 'Synthetic', profile: '', xUrl: '', githubUrl: '', links: [] }
  const rules = 'fixture rule', common = '# common\n'
  assert.equal(renderGlobalInstructions(owner, rules, common), `# common\n\n${PRECEDENCE_LINE}\n\n${ownerInstructions(owner)}\n\n${userRulesInstructions(rules)}\n`)
})

test('a 統括 seat renders no coordinator-only section (the common rule roles.coordinator links the index)', () => {
  assert.ok(!renderBotInstructions({ id: 'bot-a', name: 'N', position: '統括', role: '役割' }).includes('assign-owner'))
})

test('remote access note routes Lattice chart operations through bellteam MCP lattice instead of local shell lattice', () => {
  const note = renderRemoteAccessNote({ projectRoot: 'C:\\Users\\quo\\BellTeam\\anis' })
  assert.ok(note.includes('`bellteam` MCP tool `lattice`'))
  assert.ok(note.includes('call_mcp_tool(ServerName="bellteam", ToolName="lattice", ...)'))
  assert.ok(note.includes('STORE_UNINITIALIZED'))
})
