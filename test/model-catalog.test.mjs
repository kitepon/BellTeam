import assert from 'node:assert/strict'
import test from 'node:test'
import { LiveModelCatalog, ModelCatalogError } from '../src/model-catalog.mjs'
import { localizingModelsResponse } from '../src/usage/http-api.mjs'

const response = (harness, id) => ({ structuredContent: {
  schema: 'aiterm.agent-models.v1', harness, source: 'CLIの一覧', harness_version: null,
  default_model: id, efforts: ['new-effort'], models: [{ id, efforts: ['new-effort'] }],
} })

test('5ハーネスを正規APIで取得し、Antigravityの個別取得にも新しい候補が反映される', async () => {
  const calls = []
  let closed = 0
  let generation = 1
  const catalog = new LiveModelCatalog({ cwd: '/run/bellteam', client: () => ({
    call: async (name, args, options) => { calls.push({ name, ...args, options }); return response(args.harness, `model-${generation}`) },
    close: async () => { closed++ },
  }) })
  const first = await catalog.list()
  assert.equal(first.codex.models[0].id, 'model-1')
  assert.deepEqual(first.antigravity.models, [{ id: 'model-1', efforts: ['new-effort'] }])
  assert.deepEqual(first.claude.efforts, ['new-effort'])
  assert.deepEqual(calls.map(call => call.harness).sort(), ['antigravity-cli', 'claude-code', 'codex-cli', 'cursor-cli', 'grok-cli', 'opencode-machine'])
  assert.ok(calls.every(call => call.name === 'agent_models' && call.cwd === '/run/bellteam'))
  // a04: only the Claude list carries the slot name; other harnesses get no login option.
  assert.ok(calls.every(call => call.harness === 'claude-code' ? call.options.claudeLogin === '1st' : call.options.claudeLogin === undefined))
  generation = 2
  const selected = await catalog.list('antigravity')
  assert.deepEqual(Object.keys(selected), ['antigravity'])
  assert.deepEqual(selected.antigravity.models, [{ id: 'model-2', efforts: ['new-effort'] }])
  assert.deepEqual(calls.at(-1), { name: 'agent_models', harness: 'antigravity-cli', cwd: '/run/bellteam', options: {} })
  assert.equal(calls.length, 7)
  assert.equal(closed, 7)
})

test('ファストモードの可否は、Aitermが返したモデルごとの項目とアカウントの理由をそのまま渡す', async () => {
  const reply = extra => ({ structuredContent: { ...response('claude-code', 'opus').structuredContent, models: [{ id: 'opus', efforts: [], fast: true }], ...extra } })
  const catalogFor = extra => new LiveModelCatalog({ client: () => ({ call: async () => reply(extra), close: async () => {} }) })

  const refused = await catalogFor({ fast_unavailable: { code: 'FAST_MODE_UNAVAILABLE', message: 'extra_usage_disabled' } }).forHarness('claude')
  assert.equal(refused.models[0].fast, true)
  assert.deepEqual(refused.fastUnavailable, { code: 'FAST_MODE_UNAVAILABLE', message: 'extra_usage_disabled' })
  assert.equal((await catalogFor({ fast_unavailable: null }).forHarness('claude')).fastUnavailable, null)
  // ファストモードを知らないAitermは項目を返さない。
  assert.equal((await catalogFor({}).forHarness('claude')).fastUnavailable, null)
  await assert.rejects(catalogFor({ fast_unavailable: 'no' }).forHarness('claude'), error => error.code === 'MODEL_CATALOG_INVALID')
})

test('一覧取得失敗はそのハーネスの理由を返し、成功した他の一覧と混ぜて代用しない', async () => {
  const catalog = new LiveModelCatalog({ client: () => ({
    call: async (_, { harness }) => {
      if (harness === 'claude-code') throw new Error('MODEL_CATALOG_UNAVAILABLE: 認証されていません')
      return response(harness, 'gpt-6.1-sol')
    }, close: async () => {},
  }) })
  const result = await catalog.list()
  assert.equal(result.claude.error.code, 'MODEL_CATALOG_UNAVAILABLE')
  assert.match(result.claude.error.message, /認証されていません/u)
  assert.deepEqual(result.claude.models, [])
  assert.equal(result.codex.models[0].id, 'gpt-6.1-sol')
  await assert.rejects(catalog.forHarness('claude'), error => error instanceof ModelCatalogError && error.code === 'MODEL_CATALOG_UNAVAILABLE')
})

test('不正なMCP応答と未知のハーネスを明示し、接続を閉じる', async () => {
  let closed = 0
  const catalog = new LiveModelCatalog({ client: () => ({
    call: async () => ({ structuredContent: { schema: 'aiterm.agent-models.v1', harness: 'codex-cli', efforts: [], models: [] } }),
    close: async () => { closed++ },
  }) })
  await assert.rejects(catalog.forHarness('codex'), error => error.code === 'MODEL_CATALOG_INVALID')
  assert.equal(closed, 1)
  await assert.rejects(catalog.list('toString'), error => error.code === 'MODEL_HARNESS_INVALID')
  assert.equal(closed, 1)
})

test('Antigravityが未導入のときは既存の一覧エラーで導入を案内する', async () => {
  const catalog = new LiveModelCatalog({
    harnessCli: { installed: () => ({ antigravity: { state: 'not_installed' } }) },
    client: () => { throw new Error('Aitermへ問い合わせてはならない') },
  })
  assert.deepEqual((await catalog.list('antigravity')).antigravity, {
    efforts: [], models: [], error: { code: 'HARNESS_NOT_INSTALLED', message: 'Antigravityがまだ入っていません。AIの認証から入れてください' },
  })
})

// boundary-details.md (a04, 2026-11-12): the Claude list is read with the seat's slot login. Only the slot name crosses; an Aiterm
// whose agent_models has no claude_login gets the old call (its own login), never a refused list.
test('agent_models carries claude_login only for a slot and only to an Aiterm that declares it', async () => {
  const { AitermClient } = await import('../src/aiterm-client.mjs')
  for (const [declared, login, expected] of [[true, '1st', '1st'], [true, undefined, undefined], [true, 'other', undefined], [false, '2nd', undefined]]) {
    const sent = []
    const client = new AitermClient()
    client.connect = async () => {}
    client.client = {
      request: async () => ({ tools: [{ name: 'agent_models', inputSchema: { properties: { harness: { type: 'string' }, ...(declared ? { claude_login: { type: 'string' } } : {}) } } }] }),
      callTool: async ({ name, arguments: args }) => { sent.push([name, args]); return { structuredContent: {} } },
    }
    await client.call('agent_models', { harness: 'claude-code', cwd: '/x' }, login ? { claudeLogin: login } : {})
    assert.equal(sent.length, 1)
    assert.equal(sent[0][1].claude_login, expected, `declared=${declared} login=${login}`)
  }
})

// boundary-details.md (a04, Trony B): a slot without its login lists once more without claude_login; no other error is retried.
test('agent_models retries once without claude_login only on CLAUDE_LOGIN_UNAVAILABLE', async () => {
  const { AitermClient } = await import('../src/aiterm-client.mjs')
  for (const [refusal, calls, ok] of [['CLAUDE_LOGIN_UNAVAILABLE: claude_login \'1st\' のoauth-tokenを読めません。', 2, true], ['AGENT_MODELS_FAILED', 1, false]]) {
    const sent = []
    const client = new AitermClient()
    client.connect = async () => {}
    client.client = {
      request: async () => ({ tools: [{ name: 'agent_models', inputSchema: { properties: { claude_login: { type: 'string' } } } }] }),
      callTool: async ({ arguments: args }) => {
        sent.push(args)
        return Object.hasOwn(args, 'claude_login') || !ok ? { isError: true, content: [{ type: 'text', text: refusal }] } : { structuredContent: { models: ['opus'] } }
      },
    }
    const call = client.call('agent_models', { harness: 'claude-code', cwd: '/x' }, { claudeLogin: '1st' })
    if (ok) assert.deepEqual((await call).structuredContent, { models: ['opus'] })
    else await assert.rejects(call)
    assert.equal(sent.length, calls, refusal)
    assert.equal(sent[0].claude_login, '1st')
    if (ok) assert.equal(Object.hasOwn(sent[1], 'claude_login'), false)
  }
})

test('each harness read logs one line: harness, start, end, ms and outcome, plus the child exit on failure', async () => {
  const lines = []
  const catalog = new LiveModelCatalog({ log: line => lines.push(line), client: () => ({
    call: async (_, { harness }) => { if (harness === 'claude-code') throw new Error('Request timed out'); return response(harness, 'm') },
    close: async () => {},
  }) })
  await catalog.list()
  assert.equal(lines.length, 6, 'opencode logs its read like the others')
  const claude = lines.find(line => line.includes('harness=claude '))
  assert.match(claude, /^model-catalog harness=claude start=\S+ end=\S+ ms=\d+ outcome=error code=UNKNOWN message="[^"]*Request timed out/u)
  assert.match(lines.find(line => line.includes('harness=codex ')), /ms=\d+ outcome=ok$/u)
})

test('F62: forHarnessCached reads one harness once a minute', async () => {
  let opened = 0, clock = 0
  const catalog = new LiveModelCatalog({ client: () => ({
    call: async (name, args) => { opened++; return response(args.harness, 'm') }, close: async () => {},
  }) })
  const options = { now: () => clock }
  await catalog.forHarnessCached('codex', options)
  await catalog.forHarnessCached('codex', options)
  assert.equal(opened, 1)
  clock = 61_000
  await catalog.forHarnessCached('codex', options)
  assert.equal(opened, 2)
})

test('F47: listCached reads Aiterm once inside the ttl (one connection per harness, not per call); list stays live', async () => {
  let opened = 0, clock = 0
  const catalog = new LiveModelCatalog({ client: () => ({
    call: async (name, args) => { opened++; return response(args.harness, 'm') }, close: async () => {},
  }) })
  const options = { now: () => clock }
  await Promise.all([catalog.listCached(undefined, options), catalog.listCached(undefined, options)])
  await catalog.listCached(undefined, options)
  assert.equal(opened, 6, 'every list, once')
  clock = 61_000
  await catalog.listCached(undefined, options)
  assert.equal(opened, 12, 'after the ttl')
  await catalog.list()
  assert.equal(opened, 18, 'list is never cached')
  await assert.rejects(catalog.listCached('nope', options), { code: 'MODEL_HARNESS_INVALID' })
})

test('labelOf answers from memory: one background read per miss, quiet for 10 minutes, none while the CLI is not ready', async () => {
  let clock = 0, reads = 0, state = 'checking', name = ' Orchestrator (Carbon) ', fail = false
  const catalog = new LiveModelCatalog({ now: () => clock, log: () => {}, harnessCli: () => ({ installed: () => ({ claude: { state } }) }), client: () => ({
    call: async () => {
      reads++
      if (fail) throw new Error('down')
      return { structuredContent: { ...response('claude-code', 'a').structuredContent, models: [{ id: 'a', display_name: name, efforts: [] }, { id: 'blank', display_name: '  ', efforts: [] }] } }
    }, close: async () => {} }) })
  const changed = [], settle = () => new Promise(resolve => setImmediate(resolve))
  catalog.watchLabels(harness => changed.push(harness))
  assert.equal(catalog.labelOf('claude', ''), null)
  assert.equal(catalog.labelOf('claude', 'a'), null); await settle()
  assert.equal(reads, 0)
  state = 'installed'
  assert.equal(catalog.labelOf('claude', 'a'), null, 'not quiet after checking'); catalog.labelOf('claude', 'a'); await settle(); await settle()
  assert.equal(reads, 1)
  assert.equal(catalog.labelOf('claude', 'a'), 'Orchestrator (Carbon)')
  assert.equal(catalog.labelOf('claude', 'blank'), null); await settle()
  assert.equal(reads, 1, 'quiet')
  clock = 600_000; fail = true
  catalog.labelOf('claude', 'gone'); await settle(); await settle()
  assert.equal(reads, 2)
  assert.equal(catalog.labelOf('claude', 'a'), 'Orchestrator (Carbon)', 'a failed read keeps the labels')
  fail = false; name = 'Renamed'
  await catalog.forHarness('claude')
  assert.equal(catalog.labelOf('claude', 'a'), 'Renamed')
  assert.deepEqual(changed, ['claude', 'claude'])
  assert.equal(catalog.labelOf('nope', 'a'), null)
})

test('a gemini-web or unknown harness label miss never reads; an asked read still feeds the labels', async () => {
  let reads = 0
  const lines = []
  const catalog = new LiveModelCatalog({ log: line => lines.push(line), harnesses: ['gemini-web'], geminiWeb: { listModels: async () => { reads++; return { models: [{ id: 'g', label: 'Gemini', efforts: [] }] } } } })
  assert.equal(catalog.labelOf('gemini-web', 'g'), null)
  assert.equal(catalog.labelOf('retired', 'g'), null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(reads, 0)
  assert.deepEqual([lines, catalog.labelQuietUntil.size], [[], 0])
  await catalog.forHarness('gemini-web')
  assert.equal(catalog.labelOf('gemini-web', 'g'), 'Gemini')
  assert.equal(reads, 1)
})

test('effort-suffixed Antigravity IDs take their family label; a listed ID wins in either order', () => {
  const family = { id: 'gemini-4-neon', display_name: 'Gemini Neon', efforts: ['medium', 'high'] }
  const listed = { id: 'gemini-4-neon-high', display_name: 'Listed', efforts: [] }
  const plain = { id: 'gemini-pro-orchestrator', display_name: 'Orchestrator (Carbon)', efforts: [] }
  for (const models of [[family, listed, plain], [listed, family, plain]]) {
    const catalog = new LiveModelCatalog({ client: () => { throw new Error('no read expected') } })
    let changes = 0
    catalog.watchLabels(() => changes++)
    catalog.holdLabels('antigravity', models)
    catalog.holdLabels('antigravity', models)
    assert.equal(changes, 1)
    assert.equal(catalog.labelOf('antigravity', 'gemini-4-neon'), 'Gemini Neon')
    assert.equal(catalog.labelOf('antigravity', 'gemini-4-neon-medium'), 'Gemini Neon')
    assert.equal(catalog.labelOf('antigravity', 'gemini-4-neon-high'), 'Listed')
    assert.equal(catalog.labelOf('antigravity', 'gemini-pro-orchestrator'), 'Orchestrator (Carbon)')
    catalog.labelQuietUntil.set('antigravity', Infinity) // an unknown ID stays unknown without a read here
    assert.equal(catalog.labelOf('antigravity', 'gemini-4-neon-low'), null)
  }
  const other = new LiveModelCatalog()
  other.holdLabels('codex', [family])
  other.labelQuietUntil.set('codex', Infinity)
  assert.equal(other.labelOf('codex', 'gemini-4-neon-medium'), null)
})

for (const [harness, name] of [['opencode', 'OpenCode'], ['antigravity', 'Antigravity']]) {
  test(`${name} not asked about yet and not installed: the install notice, in ja and en, without calling Aiterm`, async () => {
    const facts = {}
    const harnessCli = { installed: () => facts, recheck: async id => { facts[id] = { state: 'not_installed' } } }
    const catalog = new LiveModelCatalog({ harnesses: ['opencode'], harnessCli, log: () => {}, client: () => assert.fail('Aiterm was called') })
    const models = await catalog.list(harness)
    assert.deepEqual(models[harness].error, { code: 'HARNESS_NOT_INSTALLED', message: `${name}がまだ入っていません。AIの認証から入れてください` })

    let body
    const response = localizingModelsResponse({ writeHead: () => {}, end: text => { body = JSON.parse(text) } }, 'en')
    response.writeHead(200, {}); response.end(JSON.stringify({ models }))
    assert.match(body.models[harness].error.message, new RegExp(name, 'u'))
    assert.doesNotMatch(body.models[harness].error.message, /[ぁ-ん]|Couldn't get/u)
  })
}

test('opencode: callers at the same moment share one read; a changed key or a finished read asks again', async () => {
  let reads = 0, revision = 'r1'
  const client = () => ({ async call() { reads++; return { structuredContent: { schema: 'aiterm.agent-models.v1', harness: 'opencode-machine', efforts: [], models: [{ id: 'google-ai-plan/x', efforts: [] }] } } }, async close() {} })
  const openCode = { creditEnabled: async () => true, key: async () => ({ ok: true, key: 'k', revision }) }
  const catalog = new LiveModelCatalog({ client, openCode, harnessCli: { installed: () => ({ opencode: { state: 'installed' } }) }, log: () => {} })
  const first = catalog.forOpenCode(), second = catalog.forOpenCode()
  await Promise.all([first, second]); assert.equal(reads, 1)
  const old = catalog.forOpenCode()
  await new Promise(resolve => setImmediate(resolve)); revision = 'r2'
  await Promise.all([old, catalog.forOpenCode()]); assert.equal(reads, 3)
})

test('a failed list names the product, not the harness id', () => {
  assert.equal(new ModelCatalogError('MODEL_CATALOG_UNAVAILABLE', 'opencode', 'x').message, 'OpenCodeのモデル一覧を取得できません（x）')
  assert.equal(new ModelCatalogError('MODEL_CATALOG_UNAVAILABLE', 'gemini-web', 'x').message, 'Gemini Webのモデル一覧を取得できません（x）')
  assert.equal(new ModelCatalogError('MODEL_HARNESS_INVALID', 'zzz', 'x').message, 'zzzのモデル一覧を取得できません（x）')
})
