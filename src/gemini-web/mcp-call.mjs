// Parses Gemini's <mcp_call> blocks and formats tool results back (README §3, §8).
const BLOCK = /<mcp_call>([\s\S]*?)<\/mcp_call>/gu
const BARE = /```(?:json)?\s*(\{[\s\S]*?"tool"[\s\S]*?\})\s*```/u

const toCall = value => {
  if (!value || typeof value !== 'object' || typeof value.tool !== 'string' || !value.tool) return null
  const args = value.arguments ?? value.args ?? {}
  return args && typeof args === 'object' && !Array.isArray(args) ? { tool: value.tool, arguments: args } : null
}

// -> { calls, bare, invalid }: bare = the model wrote a bare {"tool":...} block (one auto-repair hint); invalid = unparsable <mcp_call> count.
export function parseMcpCalls(text) {
  const calls = []
  let invalid = 0
  for (const [, body] of String(text).matchAll(BLOCK)) {
    let call = null
    try { call = toCall(JSON.parse(body.trim())) } catch { /* counted below */ }
    if (call) calls.push(call); else invalid++
  }
  if (calls.length || invalid) return { calls, bare: false, invalid }
  let bare = false
  const match = BARE.exec(String(text))
  if (match) { try { bare = toCall(JSON.parse(match[1])) !== null } catch { /* not a call */ } }
  return { calls, bare, invalid }
}

export const REPAIR_HINT = 'ツールを呼ぶ時は、必ず <mcp_call>{"tool":"名前","arguments":{...}}</mcp_call> の形式で出力してください。'

export const formatResult = (tool, result, limit = 20000) => {
  const text = typeof result === 'string' ? result : JSON.stringify(result)
  const cut = Buffer.byteLength(text) > limit ? Buffer.from(text).subarray(0, limit).toString('utf8') + '\n…(出力を切り詰めました)' : text
  return `<mcp_result tool="${tool}">\n${cut}\n</mcp_result>`
}

// First prompt of a chat (also after Rollover or a new chat): context, the call format, the compact catalog, and how to expand a tool (README §3).
export const buildPreamble = ({ launchContext = '', catalog = '', summary = '' }) => [
  launchContext,
  'ツールを呼ぶ時は、必ず次の形式で出力してください（1 回の返答に複数並べてよい）: <mcp_call>{"tool":"名前","arguments":{...}}</mcp_call>',
  '引数が分からないツールは、先に <mcp_call>{"tool":"expand_tools","arguments":{"names":["名前"]}}</mcp_call> で説明とスキーマを確かめてください。白紙のチャットで始め直す時は new_chat を呼びます。',
  `Tools: ${catalog}`,
  summary,
].filter(Boolean).join('\n\n')
