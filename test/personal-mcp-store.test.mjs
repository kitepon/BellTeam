import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPersonalMcpStore, validatePersonalMcp, RESERVED_MCP_IDS } from '../src/personal-mcp-store.mjs'

const stdio = { id: 'my-tool', name: 'My tool', transport: 'stdio', command: 'my-mcp', args: ['--x'], env: { TOKEN: 'secret' } }
const code = input => { try { validatePersonalMcp(input) } catch (error) { return error.code } return null }

test('validate: a stdio and an http record normalise; reserved ids are 409 and every bad field is MCP_INPUT_INVALID', () => {
  assert.deepEqual(validatePersonalMcp({ ...stdio, extra: 1 }), stdio)
  assert.deepEqual(validatePersonalMcp({ id: 'web', name: 'Web', transport: 'http', url: 'https://x.example/mcp', headers: { Authorization: 'Bearer t' } }),
    { id: 'web', name: 'Web', transport: 'http', url: 'https://x.example/mcp', headers: { Authorization: 'Bearer t' } })
  for (const id of RESERVED_MCP_IDS) assert.equal(code({ ...stdio, id }), 'MCP_ID_RESERVED')
  for (const bad of [null, {}, { ...stdio, id: 'Bad Id' }, { ...stdio, name: '' }, { ...stdio, transport: 'ws' }, { ...stdio, command: '' }, { ...stdio, args: [1] },
    { ...stdio, env: { LD_PRELOAD: 'x' } }, { ...stdio, env: { NODE_OPTIONS: 'x' } }, { ...stdio, env: { BELLTEAM_ROOT: 'x' } }, { ...stdio, env: { AITERM_X: 'x' } }, { ...stdio, env: { PATH: 'x' } }, { ...stdio, env: { HOME: 'x' } },
    { ...stdio, env: { OK: 'a\0b' } }]) assert.equal(code(bad), 'MCP_INPUT_INVALID', JSON.stringify(bad))
})

test('validate: http urls are https or loopback outside the BellTeam ports; no userinfo, fragment, bad headers', () => {
  const http = url => ({ id: 'web', name: 'Web', transport: 'http', url })
  assert.equal(code(http('https://x.example/mcp')), null)
  assert.equal(code(http('http://127.0.0.1:5000/mcp')), null)
  for (const url of ['http://x.example/mcp', 'http://127.0.0.1:4181/mcp', 'http://127.0.0.1:4180/', 'http://127.0.0.1:4183/', 'https://u:p@x.example/', 'https://x.example/#f', 'ftp://x', 'nope', 5])
    assert.equal(code(http(url)), 'MCP_INPUT_INVALID', String(url))
  assert.equal(code({ ...http('https://x.example/'), headers: { 'bad name': 'v' } }), 'MCP_INPUT_INVALID')
  assert.equal(code({ ...http('https://x.example/'), headers: { X: 'a\r\nInjected: 1' } }), 'MCP_INPUT_INVALID')
})

test('store: absent is empty; replace writes 0600 atomically and list reads it back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'personal-mcps-'))
  const store = createPersonalMcpStore({ root })
  assert.deepEqual(store.list(), [])
  await store.replace([stdio])
  assert.deepEqual(store.list(), [stdio])
  assert.equal((await stat(store.path)).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(await readFile(store.path, 'utf8')), [stdio])
})
