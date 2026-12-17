import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const URL_GEMINI_WEB = new URL('../config/common-agents-gemini-web.md', import.meta.url)
const URL_CLI = new URL('../config/common-agents.md', import.meta.url)

test('common-agents-gemini-web.md is concise pure natural language with zero CLI commands, flags, paths, or backticks', async () => {
  const text = await readFile(URL_GEMINI_WEB, 'utf8')
  const cliText = await readFile(URL_CLI, 'utf8')

  assert.ok(text.length >= 4_000 && text.length < cliText.length, `unexpected byte size: ${text.length}`)
  assert.ok(!text.includes(cliText.slice(0, 200)), 'must not copy the CLI DSL preamble')

  // Strictly forbid backticks, CLI flags, filesystem paths, shell utilities, and pseudo-command syntax
  assert.doesNotMatch(text, /`/u, 'must contain zero backticked command or code tokens')
  assert.doesNotMatch(text, /(?:^|\s)--[a-z]/imu, 'must contain zero CLI long flags')
  assert.doesNotMatch(text, /\/(?:srv|app|home|tmp|usr|etc|var)\b|~\//u, 'must contain zero local filesystem paths')
  assert.doesNotMatch(
    text,
    /\b(?:git|grep|sed|awk|python|python3|powershell|bash|zsh|chown|chmod|sudo|umask|gh|curl|wget|npm|npx|node|rtk|testgate|throughline|aiterm|lattice-sensor-init|call_mcp_tool)\b/iu,
    'must contain zero CLI or shell command names',
  )
  assert.doesNotMatch(text, /\[BellTeam\b|RULES bellteam\.common|STORE_UNINITIALIZED/u, 'must contain zero CLI DSL or bracket tags')
  assert.doesNotMatch(
    text,
    /\b[a-z_][a-z0-9_]*\((?:\s*["'{)]|\s*[a-zA-Z_][a-zA-Z0-9_]*\s*[:=])/u,
    'must contain zero function-call pseudo-commands',
  )

  // Core BellTeam norms must all be present in natural language
  for (const heading of [
    '# BellTeam Common Rules for Gemini Web Seats',
    '## Turns, Conversation Visibility, and Project Charts',
    '## Identity, Voice, and Seat Attribution',
    '## Roles, Ownership Boundaries, and Member Documents',
    '## Project Charts and Task Execution',
    '## Waiting Without Stalling',
    '## Root-Cause Fixes and End-to-End Completion',
    '## Messaging, Volume Discipline, Collaboration, and Secrets',
    '## Owner Decisions and User Rules',
    '## Design Diagrams and Module Boundaries',
    '## Safety Guards',
    '## Verification, Cleanup, Character Sheets, Memory, and Lean Engineering',
  ]) {
    assert.ok(text.includes(heading), `missing section heading: ${heading}`)
  }
})
