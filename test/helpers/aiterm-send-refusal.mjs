// The pty_send isError reply of aiterm-mcp >= 0.70.184: every one carries the error code and the send effect.
// The effect here follows the fixture's own wording; BellTeam itself reads only _meta.
export const sendRefusal = (text, session = 'bot-a', resume) => {
  const code = resume?.code ?? (text.startsWith('aiterm: 画像ファイルが上限サイズ') ? 'IMAGE_TOO_LARGE'
    : /^aiterm: ([A-Z][A-Z0-9_]+)/u.exec(text)?.[1] ?? (text.includes('TUI が入力受付状態になりません') ? 'AGENT_INPUT_NOT_READY' : 'PTY_SEND_FAILED'))
  const unsent = resume ? resume.input === 'not_sent' && !('extra' in resume)
    : /送信していません|REMOTE_IMAGE_UNSUPPORTED|画像ファイルが上限サイズ/u.test(text)
  return { isError: true, content: [{ type: 'text', text }], _meta: {
    'aiterm/error_code': { schema: 'aiterm.error-code.v1', code },
    'aiterm/send_effect': { schema: 'aiterm.send-effect.v1', effect: unsent ? 'not_started' : 'possible', session_id: session },
    ...(resume ? { 'aiterm/resume_error': resume } : {}) } }
}
