// Leak scan of the tracked test fixtures.
// Contract: docs/architecture/modules/integration/README.md ("Fixture leak scan").
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const trackedFilesOf = repoRoot => execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' }).split('\n').filter(Boolean)

// SF-01: fixtures live in a public repository, so they may hold structure only. Returns the offending kinds found in one text.
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gu
const CHAT_ID = /\/app\/[a-f0-9]{10,}/gu
const QUERY_SECRET = /[?&][A-Za-z_]*(?:token|key|secret|sig|signature|auth|session|code|password|passwd|sid|cookie)[A-Za-z_]*=[^&\s"'<>]{8,}/giu
export function scanFixtureText(text) {
  const found = []
  for (const email of text.match(EMAIL) ?? []) if (!email.endsWith('@example.test')) found.push(`email ${email} (only @example.test is allowed)`)
  for (const chat of text.match(CHAT_ID) ?? []) found.push(`chat id path ${chat}`)
  for (const query of text.match(QUERY_SECRET) ?? []) found.push(`query secret ${query.slice(0, 24)}...`)
  return found
}

export async function validateFixtures(repoRoot, { trackedFiles } = {}) {
  trackedFiles ??= trackedFilesOf(repoRoot)
  const errors = []
  for (const file of trackedFiles.filter(path => path.startsWith('test/fixtures/'))) {
    for (const finding of scanFixtureText(await readFile(join(repoRoot, file), 'utf8'))) errors.push(`fixtures: ${file} holds ${finding}; scrub it`)
  }
  return errors
}
