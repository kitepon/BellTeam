import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { scanFixtureText, validateFixtures } from '../scripts/validate-fixtures.mjs'

test('fixtures: the scan rejects real emails, chat ids and query secrets, and allows @example.test', () => {
  assert.deepEqual(scanFixtureText('{"data-identifier":"user@example.test","href":"https://accounts.example.test/signin"}'), [])
  assert.match(scanFixtureText('someone@gmail.com').join('\n'), /email someone@gmail.com/u)
  assert.match(scanFixtureText('https://gemini.google.com/app/4c2fe8a968d50040').join('\n'), /chat id path/u)
  assert.match(scanFixtureText('https://x.example.test/a?token=abcdef123456').join('\n'), /query secret/u)
  assert.deepEqual(scanFixtureText('https://x.example.test/a?page=2&mode=dark'), [])
})

test('fixtures: a tracked fixture with a real-looking email is refused by name; files outside test/fixtures/ are not read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fixtures-'))
  try {
    await mkdir(join(root, 'test/fixtures'), { recursive: true })
    await writeFile(join(root, 'test/fixtures/leak.html'), '<a>someone@gmail.com</a>')
    assert.match((await validateFixtures(root, { trackedFiles: ['test/fixtures/leak.html', 'src/absent.mjs'] })).join('\n'), /fixtures: test\/fixtures\/leak\.html holds email someone@gmail\.com/u)
  } finally { await rm(root, { recursive: true, force: true }) }
})
