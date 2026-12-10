import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'

// Closed error tokens for a diagnostic (no message text). Shared by every module that reports a failure.
export const diagnosticCauseCodes = new Set([
  'CLAUDE_AUTH_NOT_AUTHENTICATED', 'CLAUDE_AUTH_STATUS_UNCONFIRMED', 'CLAUDE_AUTH_STATUS_TIMEOUT',
  'MCP_REQUEST_TIMEOUT',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
  'ENOENT', 'EACCES', 'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET', 'UND_ERR_ABORTED',
])
export const errorTypes = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'EvalError', 'AggregateError', 'McpError'])
export const failureCode = error => error instanceof McpError && error.code === ErrorCode.RequestTimeout ? 'MCP_REQUEST_TIMEOUT' : error?.code

export function diagnosticFailureDetails(error) {
  const type = error?.constructor?.name
  const code = failureCode(error)
  const cause = failureCode(error?.cause)
  return {
    error_type: errorTypes.has(type) ? type : 'unknown',
    error_code: diagnosticCauseCodes.has(code) ? code : 'unknown',
    cause_code: diagnosticCauseCodes.has(cause) ? cause : 'unknown',
  }
}
