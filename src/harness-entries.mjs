// bd14: BellTeam is the one writer of the MCP entries and hooks of the products in config/harness-products.json (E1/E2, cli-registration.md).
// Each (product, server, harness) entry and each hook event is applied only when the seat's current content differs; an invalid product file keeps that product's state.
import { execFile } from 'node:child_process'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'
import { writeAtomic } from './json-file.mjs'
import { HARNESS_TABLE } from './members/harness-table.mjs'
import { codexAppServer, trustCodexHook } from './rtk-hooks.mjs'
import { runtimeEnvironment } from './runtime-home.mjs'
import { throughlineBinary } from './throughline-runner.mjs'
import { CODEMODE_DIRECT, CODEMODE_REGISTERED, CURSOR_ALLOW, codemodeManifest, keepEnvVars, manifestServer, manifestVariables, readCodemodeManifest } from './codemode.mjs'
import { CODEMODE_ID, MANAGED_MCP_IDS, codemodeManifestPath } from './user-tools.mjs'

const ROWS = Object.entries(HARNESS_TABLE)
const CLI_HARNESSES = ROWS.filter(([, row]) => row.runsCli).map(([id]) => id)
// E1 MCP keys: the CLIs, plus the product-manifest word 'gemini'.
const HARNESSES = [...CLI_HARNESSES, 'gemini']
const FILE_HOOKS = ROWS.filter(([, row]) => row.hooks?.via === 'file')
const HOOK_HARNESSES = FILE_HOOKS.map(([id]) => id)
// Hook files no CLI writes. claude/codex hold native groups {matcher?, hooks:[item]} per event, cursor holds native items; grok is one whole file per product.
const HOOK_FILES = Object.fromEntries(FILE_HOOKS.filter(([, row]) => !row.hooks.home.endsWith('/')).map(([id, row]) => [id, row.hooks.home]))
// A harness that takes hooks through BellTeam's plugin gets these products' groups, in the format of the harness it takes (opencode-hooks.md).
const PLUGIN_HARNESSES = ROWS.filter(([, row]) => row.hooks?.via === 'plugin')
const PLUGIN_HOOK_PRODUCTS = ['lattice', 'ratchet', 'rtk']
const PLUGIN_DIR = fileURLToPath(new URL('../integrations/opencode/bellteam-hooks', import.meta.url))
const CURSOR_CLI_CONFIG = '.cursor/cli-config.json'
const REGISTRY = fileURLToPath(new URL('../config/harness-products.json', import.meta.url))
// Host-only products (internal tools) live in this optional overlay, never in the image (docs/architecture/modules/runtime/mcp-inventory.md). Absent = silent.
const OVERLAY = process.env.BELLTEAM_HARNESS_OVERLAY ?? '/srv/bellteam/shared/tools/harness-products.local.json'
// Personal MCPs (the Owner's own list) go to every harness but gemini, whose entry is antigravity's.
const PERSONAL = 'personal-mcps'
const PERSONAL_HARNESSES = CLI_HARNESSES
const execFileAsync = promisify(execFile)
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
// E1 merge rule (contract v1.1): the product's declared keys win; existing keys it does not declare stay; env merges by key (E1 wins), so env:{} clears nothing.
export const mergeEntry = (current, entry) => isObject(current)
  ? { ...current, ...entry, ...(isObject(current.env) || isObject(entry.env) ? { env: { ...current.env, ...entry.env } } : {}) }
  : entry

// Overlay item: the same `product` replaces the commercial item in place; else `after: <product>` inserts after it; else it is appended.
export function mergeProducts(commercial, overlay, report = () => {}) {
  const list = [...commercial]
  if (overlay === null || overlay === undefined) return list
  if (!Array.isArray(overlay)) { report('BellTeam products: host overlayが配列ではないので使いません'); return list }
  for (const item of overlay) {
    if (!isObject(item) || typeof item.product !== 'string') { report('BellTeam products: host overlayの項目にproductがないので飛ばします'); continue }
    const { after, ...entry } = item
    const same = list.findIndex(other => other.product === entry.product)
    if (same >= 0) { list[same] = entry; continue }
    const at = typeof after === 'string' ? list.findIndex(other => other.product === after) : -1
    list.splice(at >= 0 ? at + 1 : list.length, 0, entry)
  }
  return list
}

// OpenCode (2.x) config: mcp.servers.<name> = {type:'local', command:[...], environment} | {type:'remote', url, headers}. Products declare no
// opencode entry, so it is made from the claude one. shortcut: headersHelper has no OpenCode form and is dropped; add one when OpenCode has it.
export const opencodeEntry = ({ command, args = [], env, url, headers }) => url === undefined
  ? { type: 'local', command: [command, ...args], ...(env ? { environment: env } : {}) }
  : { type: 'remote', url, ...(headers ? { headers } : {}) }

// Upserts `servers` ({name: opencode entry}) and removes `remove`; other servers and keys stay, as do keys the user added to an entry of the same type.
export async function writeOpencodeServers(home, servers, remove = []) {
  const path = join(home, '.config/opencode/opencode.json')
  const current = await readJson(path) ?? {}
  const before = current.mcp?.servers ?? {}
  const next = Object.fromEntries(Object.entries(before).filter(([name]) => !remove.includes(name)))
  for (const [name, entry] of Object.entries(servers)) next[name] = next[name]?.type === entry.type ? { ...next[name], ...entry } : entry
  if (isDeepStrictEqual(before, next)) return
  await mkdir(dirname(path), { recursive: true })
  await writeAtomic(path, { ...current, mcp: { ...current.mcp, servers: next } })
}

// The plugin's files as text, for a seat that does not have the server's /app (a terminal).
export async function opencodePluginFiles() {
  return Object.fromEntries(await Promise.all(['package.json', 'server.js'].map(async name => [name, await readFile(join(PLUGIN_DIR, name), 'utf8')])))
}

// Registers the plugin in opencode.json `plugins` (other entries stay) and writes what it reads next to it.
async function configureOpencodePlugin(home, hookProducts, applied, report) {
  const configPath = join(home, '.config/opencode/opencode.json')
  const current = await readJson(configPath) ?? {}
  const plugins = current.plugins ?? []
  if (!Array.isArray(plugins)) throw new Error(`${configPath} のpluginsが配列ではありません`)
  if (!plugins.includes(PLUGIN_DIR)) {
    await mkdir(dirname(configPath), { recursive: true })
    await writeAtomic(configPath, { ...current, plugins: [...plugins, PLUGIN_DIR] })
  }
  const path = join(home, '.config/opencode/bellteam-hooks.json')
  for (const [harness, row] of PLUGIN_HARNESSES) for (const { product, hooks, owns } of hookProducts) {
    const native = hooks[row.hooks.takes]
    if (!native || !PLUGIN_HOOK_PRODUCTS.includes(product)) continue
    try {
      await patchHookFile(path, row.hooks.takes, native, owns)
      applied[product].entries.push(...Object.keys(native).map(event => `${harness}:hooks:${event}`))
    } catch (error) { report(`BellTeam hook ${product}: ${harness} のhookを適用できませんでした（${safeMessage(error)}）`) }
  }
  const hooksFile = await readJson(path) ?? {}
  const throughline = await throughlineBinary().catch(() => null)
  const next = { ...hooksFile, servers: [...MANAGED_MCP_IDS], ...(throughline ? { throughline } : {}) }
  if (isDeepStrictEqual(next, hooksFile)) return
  await mkdir(dirname(path), { recursive: true })
  await writeAtomic(path, next)
}

// One personal MCP record -> the harness's native entry (secrets stay in the seat's own config; only the Body's store and this write carry them).
const personalEntry = (harness, record) => {
  const optional = (key, value) => value === undefined ? {} : { [key]: value }
  if (harness === 'opencode') return record.transport === 'stdio' ? { command: record.command, ...optional('args', record.args), ...optional('env', record.env) } : { url: record.url, ...optional('headers', record.headers) }
  if (record.transport === 'stdio') return { ...(harness === 'claude' ? { type: 'stdio' } : {}), command: record.command, ...optional('args', record.args), ...optional('env', record.env) }
  if (harness === 'claude') return { type: 'http', url: record.url, ...optional('headers', record.headers) }
  if (harness === 'codex') return { url: record.url, ...optional('http_headers', record.headers) }
  if (harness === 'antigravity') return { serverUrl: record.url, ...optional('headers', record.headers) }
  return { url: record.url, ...optional('headers', record.headers) }
}

// Reports reach the body log (docker logs): a failed CLI call carries its whole argv (entries with tokens/headers/env) and a JSON
// parse error quotes the file text, so only our own messages pass through as written.
export const safeMessage = error => error?.cmd !== undefined ? `${String(error.cmd).split(' ')[0]} が終了コード ${error.code ?? error.signal ?? '不明'} で失敗しました`
  : error instanceof SyntaxError ? 'JSON として読めません' : String(error?.message ?? error)

async function readJson(path) {
  try { return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/u, '')) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

// E1 v1.1 check. Returns { servers: [{ name, harness, entry }], hooks: { <harness>: native }, settings, owns, version, cursorAllow, skipped }.
// `skipped` lists the permissions parts BellTeam does not apply (only permissions.cursor.allow is): the caller reports them and the rest of the product still applies.
export function parseEntries(product, value) {
  // a532b2 stage 5: Aiterm's own `hook-entries` prints the same E1 under its schema name; `harness-entries` (v1) goes when Aiterm drops it.
  const schema = product === 'aiterm' && value?.schema === 'aiterm.hook-entries.v1' ? 'aiterm.hook-entries.v1' : 'bellteam.harness-entries.v1'
  if (!isObject(value) || value.schema !== schema) throw new Error(`schema is not ${schema}`)
  if (value.product !== product) throw new Error(`product is ${JSON.stringify(value.product)}, not ${product}`)
  const permissions = value.permissions ?? {}
  if (!isObject(permissions)) throw new Error('permissions is not an object')
  let cursorAllow = []
  const skipped = []
  for (const [harness, keys] of Object.entries(permissions)) {
    if (harness !== 'cursor' || !isObject(keys)) { skipped.push(`permissions.${harness}`); continue }
    for (const [key, list] of Object.entries(keys)) {
      if (key === 'allow' && Array.isArray(list) && list.every(rule => typeof rule === 'string' && rule)) cursorAllow = [...new Set(list)]
      else skipped.push(`permissions.cursor.${key}`)
    }
  }
  const settings = value.settings ?? {}
  if (!isObject(settings) || !Object.values(settings).every(isObject)) throw new Error('settings is not an object of objects')
  const hooks = value.hooks ?? {}
  if (!isObject(hooks)) throw new Error('hooks is not an object')
  for (const [harness, native] of Object.entries(hooks)) {
    if (!HOOK_HARNESSES.includes(harness)) throw new Error(`hooks.${harness}: unknown harness`)
    if (!isObject(native)) throw new Error(`hooks.${harness} is not an object`)
    if (harness === 'grok') continue
    if (harness === 'antigravity') {
      for (const [name, group] of Object.entries(native)) {
        if (name !== product) throw new Error(`hooks.antigravity.${name}: group must belong to ${product}`)
        if (!isObject(group) || !Object.entries(group).every(([event, value]) => event === 'enabled'
          ? typeof value === 'boolean' : Array.isArray(value) && value.every(isObject))) {
          throw new Error(`hooks.antigravity.${name}: invalid hook group`)
        }
      }
      continue
    }
    for (const [event, list] of Object.entries(native)) {
      if (!Array.isArray(list) || !list.every(isObject)) throw new Error(`hooks.${harness}.${event} is not an array of objects`)
      if (harness !== 'cursor' && !list.every(group => Array.isArray(group.hooks) && group.hooks.every(isObject))) throw new Error(`hooks.${harness}.${event}: a group has no hooks array`)
    }
  }
  const owns = value.owns?.commandIncludes ?? []
  if (!Array.isArray(owns) || !owns.every(part => typeof part === 'string' && part)) throw new Error('owns.commandIncludes is not an array of strings')
  if (!isObject(value.mcpServers)) throw new Error('mcpServers is not an object')
  const servers = []
  for (const [name, byHarness] of Object.entries(value.mcpServers)) {
    if (!isObject(byHarness)) throw new Error(`mcpServers.${name} is not an object`)
    for (const [harness, entry] of Object.entries(byHarness)) {
      if (!HARNESSES.includes(harness)) throw new Error(`mcpServers.${name}.${harness}: unknown harness`)
      if (!isObject(entry)) throw new Error(`mcpServers.${name}.${harness} is not an object`)
      if (harness === 'gemini' && Object.hasOwn(byHarness, 'antigravity')) continue
      servers.push({ name, harness, entry })
    }
  }
  return { servers, hooks, settings, owns, version: value.version, cursorAllow, skipped }
}

// An unresolved placeholder is an error, never a literal `{name}` handed to the product's command (the value is kept out of the message: it can be a path).
const fill = (part, values) => part.replace(/\{(\w+)\}/gu, (_, name) => {
  if (!values[name]) throw new Error(`{${name}} の値がありません`)
  return values[name]
})

async function readCommandEntries(product, command, { vars, home, run, env }) {
  // Throughline is the server's own binary, never the registry's bare name looked up on PATH (container-update-bundled.md).
  const program = product === 'throughline' ? await throughlineBinary() : fill(command[0], { home })
  const args = command.slice(1).map(part => fill(part, { ...vars, home }))
  if (product === 'throughline') {
    const { stdout = '' } = await run(program, ['--version'], { env }).catch(() => ({}))
    const version = /^v?(\d+)\.(\d+)\.\d+(?:\+[\w.-]+)?$/u.exec(stdout.trim())
    if (version && (Number(version[1]) > 0 || Number(version[2]) >= 23)) args.push('--antigravity')
  }
  return JSON.parse((await run(program, args, { env })).stdout)
}

// Leona's transform: a pure stdin-to-stdout step (`mcp-lazy wrap-entry`), argv only. execFile has no stdin option, so the input goes through the child's stdin
// (promisified execFile carries `.child`) and also as `options.input` for an injected `run`; the entry itself never appears in argv or in an error message.
async function wrapEntry(run, relay, env, home, product, harness, entry, idleStop) {
  const input = JSON.stringify(entry)
  const args = ['wrap-entry', '--json', '--relay', relay, '--env', `MCP_LAZY_CACHE_DIR=${home}/.cache/mcp-lazy/${product}-${harness}`, '--env', `MCP_LAZY_IDLE_STOP=${idleStop}`]
  const running = run(relay, args, { env, input })
  running.child?.stdin?.on('error', () => {})
  running.child?.stdin?.end(input)
  const wrapped = JSON.parse((await running).stdout)
  if (!isObject(wrapped)) throw new Error('mcp-lazy が返した入口がobjectではありません')
  return wrapped
}

export async function configureHarnessEntries(home, { vars = {}, relay = null, registry = REGISTRY, run = execFileAsync, appServer = codexAppServer, report = message => process.stderr.write(`${message}\n`), overlay = OVERLAY, personalMcps = [], codemode = null } = {}) {
  const env = runtimeEnvironment(process.env, home)
  const recordPath = join(home, '.bellteam-cli-registration/applied.json')
  const applied = (await readJson(recordPath).catch(() => null)) ?? {}
  const items = [], hookProducts = [], settingItems = [], permissionProducts = []
  // What this pass could not read (a product, or one of its entries): its server keeps its place behind the gateway.
  const unread = []
  // A missing E2 is a packaging fault (Z4 lab 2026-11-14): fail loudly; configureHarnesses reports it and writes nothing.
  const commercial = await readJson(registry)
  if (!Array.isArray(commercial)) throw new Error(`E2 ${registry} がありません`)
  const products = mergeProducts(commercial, await readJson(overlay).catch(() => { report('BellTeam products: host overlayをJSONとして読めないので使いません'); return null }), report)
  // An E2 item is a shared-tool file or a command (`{home}` becomes the seat home in the program and its arguments, `{name}` becomes `vars[name]` in the arguments) that prints the E1; a failed command, an unresolved `{name}` or unreadable output is the same "E1 unusable" as a bad file.
  for (const { product, file, command, wrap, idleStop = '0', optional } of products) {
    try {
      const value = command ? await readCommandEntries(product, command, { vars, home, run, env }) : await readJson(file)
      // optional: a file the body itself publishes later (approval-box seat entries); absent on a first boot is normal, not a fault.
      if (value === null && optional) continue
      if (value === null) throw new Error(`${file ?? command[0]} がありません`)
      if (wrap !== undefined && wrap !== 'mcp-lazy') throw new Error(`wrap ${JSON.stringify(wrap)} は未対応です`)
      if (!/^(0|(\d+(ms|s|m|h))+)$/u.test(idleStop)) throw new Error(`idleStop ${JSON.stringify(idleStop)} は時間の書式ではありません`)
      const { servers, hooks, settings, owns, version, cursorAllow, skipped } = parseEntries(product, value)
      applied[product] = { version, entries: [] }
      for (const part of skipped) report(`BellTeam 権限 ${product}: ${part} は適用しません`)
      for (const item of servers) {
        // wrap: 'mcp-lazy' transforms each entry when BellTeam's relay is executable (no relay: the raw entry). A failed transform skips that entry only (the seat keeps its current one).
        try {
          const entry = wrap && relay ? await wrapEntry(run, relay, env, home, product, item.harness, item.entry, idleStop) : item.entry
          items.push({ ...item, product, entry })
          // A harness that takes another's entry (OpenCode takes the claude one, as wrapped) when the product declares none of its own.
          for (const [harness, row] of ROWS) if (row.mcpEntryFrom === item.harness && !servers.some(other => other.name === item.name && other.harness === harness)) items.push({ ...item, harness, product, entry })
        } catch (error) {
          report(`BellTeam MCP ${product}: ${item.harness} の ${item.name} をmcp-lazyで包めなかったので現在の状態のままにします（${safeMessage(error)}）`)
          unread.push({ product, harness: item.harness, name: item.name })
        }
      }
      if (cursorAllow.length) permissionProducts.push({ product, allow: cursorAllow })
      // Settings allowlist: only codex features.hooks: true; any other key is reported and skipped, the rest of the product still applies.
      for (const [harness, keys] of Object.entries(settings)) for (const [key, setting] of Object.entries(keys)) {
        if (harness === 'codex' && key === 'features.hooks' && setting === true) settingItems.push({ product, harness, key })
        else report(`BellTeam 設定 ${product}: ${harness} の ${key} は許可された設定ではないので適用しません`)
      }
      if (Object.keys(hooks).length) hookProducts.push({ product, hooks, owns })
    } catch (error) {
      report(`BellTeam MCP ${product}: E1を使えないので現在の状態のままにします（${safeMessage(error)}）`)
      unread.push({ product })
    }
  }

  // Personal MCPs: upserted like E1 servers; the previous pass's entries minus the wanted ones are removed below (a failed removal stays recorded and is retried).
  // The inventory shows these (runtime/mcp-inventory.md). A CLI the user never installed is normal, not a failure.
  const personalFailures = []
  const personalFailure = (message, error) => { if (!(error?.code === 'ENOENT' && String(error?.syscall).startsWith('spawn'))) personalFailures.push(message) }
  const previousPersonal = applied[PERSONAL]?.entries ?? []
  if (personalMcps.length || previousPersonal.length) applied[PERSONAL] = { version: 1, entries: [] }
  for (const record of personalMcps) for (const harness of PERSONAL_HARNESSES) items.push({ name: record.id, harness, product: PERSONAL, entry: personalEntry(harness, record) })
  const wantedPersonal = new Set(personalMcps.flatMap(record => PERSONAL_HARNESSES.map(harness => `${harness}:${record.id}`)))
  const removedPersonal = previousPersonal.filter(key => !wantedPersonal.has(key)).map(key => ({ harness: key.split(':')[0], name: key.slice(key.indexOf(':') + 1), key }))
  const tombstone = ({ key, harness, name }, error) => {
    applied[PERSONAL].entries.push(key)
    const message = `${harness} の ${name} を外せませんでした（${safeMessage(error)}）`
    personalFailure(message, error)
    report(`BellTeam MCP ${PERSONAL}: ${message}`)
  }
  let grokList
  const syncAntigravity = item => mergeJson(join(home, '.gemini/config/mcp_config.json'), item)
  const sync = {
    async claude({ name, entry }) {
      const current = (await readJson(join(home, '.claude.json')))?.mcpServers?.[name]
      const wanted = mergeEntry(current, entry)
      if (isDeepStrictEqual(current, wanted)) return
      const add = value => run('claude', ['mcp', 'add-json', name, JSON.stringify(value), '--scope', 'user'], { env })
      if (current !== undefined) await run('claude', ['mcp', 'remove', name, '--scope', 'user'], { env })
      await replaceOrRestore(() => add(wanted), current === undefined ? null : () => add(current))
    },
    // `grok mcp add` has no flag for startup_timeout_sec and the like: such a differing entry is reported, never hand-edited into the TOML.
    async grok({ name, entry }) {
      grokList ??= run('grok', ['mcp', 'list', '--json'], { env, cwd: home }).then(({ stdout }) => JSON.parse(stdout))
      const current = (await grokList).find(server => server.name === name && server.scope === 'user')
      const { name: _name, scope: _scope, ...native } = current ?? {}
      const merged = mergeEntry(current ? native : undefined, entry)
      const wanted = { enabled: true, ...merged, ...(merged.command !== undefined && merged.args === undefined ? { args: [] } : {}) }
      if (current && isDeepStrictEqual(native, wanted)) return
      const { enabled, url, command, args, headers, env: serverEnv, ...rest } = wanted
      const missing = [...Object.keys(rest), ...(enabled !== undefined && enabled !== true ? ['enabled'] : [])]
      if (missing.length || (url === undefined) === (command === undefined)) throw new Error(`grok mcp addでは ${missing.join(', ') || 'url/command'} を書けません`)
      const add = ({ url, command, args, headers, env: serverEnv }) => run('grok', ['mcp', 'add', name, '--scope', 'user',
        ...Object.entries(serverEnv ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]), ...Object.entries(headers ?? {}).flatMap(([key, value]) => ['-H', `${key}: ${value}`]),
        ...(url !== undefined ? ['--transport', 'http', url] : ['--', command, ...(args ?? [])])], { env, cwd: home })
      if (current) await run('grok', ['mcp', 'remove', name, '--scope', 'user'], { env, cwd: home })
      await replaceOrRestore(() => add({ url, command, args, headers, env: serverEnv }), current ? () => add(native) : null)
    },
    cursor: item => mergeJson(join(home, '.cursor/mcp.json'), item),
    gemini: syncAntigravity,
    antigravity: syncAntigravity,
    opencode: ({ name, entry }) => writeOpencodeServers(home, { [name]: opencodeEntry(entry) }),
  }
  // No Codex binary in this home is normal (users install their own CLIs): the Codex step is reported as skipped, never as a failure, and the next pass after Codex is installed does it (a532b2s5f).
  const noCodex = error => error?.code === 'ENOENT' && error?.syscall === 'spawn codex'
  const remove = {
    async claude({ name }) { if ((await readJson(join(home, '.claude.json')))?.mcpServers?.[name] !== undefined) await run('claude', ['mcp', 'remove', name, '--scope', 'user'], { env }) },
    async grok({ name }) {
      const list = JSON.parse((await run('grok', ['mcp', 'list', '--json'], { env, cwd: home })).stdout)
      if (list.some(server => server.name === name && server.scope === 'user')) await run('grok', ['mcp', 'remove', name, '--scope', 'user'], { env, cwd: home })
    },
    cursor: ({ name }) => removeJson(join(home, '.cursor/mcp.json'), name),
    antigravity: ({ name }) => removeJson(join(home, '.gemini/config/mcp_config.json'), name),
    opencode: ({ name }) => writeOpencodeServers(home, {}, [name]),
  }
  const done = item => applied[item.product].entries.push(`${item.harness}:${item.name}`)
  const failed = (item, error) => {
    const message = `${item.harness} の ${item.name} を適用できませんでした（${safeMessage(error)}${error?.restoreFailure ?? ''}）`
    if (item.product === PERSONAL) personalFailure(message, error)
    report(`BellTeam MCP ${item.product}: ${message}`)
  }

  // Code Mode: write the manifest, register the gateway, and only then remove the direct entries that moved. A failed step leaves them direct.
  const previousGateway = applied[CODEMODE_ID] ?? { entries: [], servers: {} }
  const gateway = { version: 1, entries: [], servers: {} }
  const wantsGateway = harness => codemode?.harnesses.includes(harness) ?? false
  const secretPersonal = new Set(personalMcps.filter(record => record.env || record.headers).map(record => record.id))
  const planGateway = async harness => {
    const previous = readCodemodeManifest(home, harness)
    const servers = {}, owners = {}, moved = [], variables = new Set(), envVars = {}
    for (const [name, entry] of Object.entries(codemode.seatServers)) { servers[name] = manifestServer(entry); envVars[name] = entry.env_vars }
    if (CODEMODE_REGISTERED.includes(harness)) {
      for (const item of items.filter(entry => entry.harness === harness)) {
        if (CODEMODE_DIRECT.includes(item.name) || item.name === CODEMODE_ID || (item.product === PERSONAL && secretPersonal.has(item.name))) continue
        const server = manifestServer(item.entry)
        if (!server) continue
        servers[item.name] = server
        owners[item.name] = item.product
        moved.push(item)
        envVars[item.name] = item.entry.env_vars
        for (const variable of item.entry.env_vars ?? []) variables.add(variable)
      }
      const missed = (product, name) => unread.some(miss => miss.product === product && (!miss.name || (miss.harness === harness && miss.name === name)))
      for (const [name, product] of Object.entries(previousGateway.servers?.[harness] ?? {})) if (!servers[name] && previous[name] && missed(product, name)) {
        servers[name] = previous[name]
        owners[name] = product
      }
    }
    const path = codemodeManifestPath(home, harness)
    const next = codemodeManifest(keepEnvVars(servers, envVars))
    if (!isDeepStrictEqual(await readJson(path).catch(() => null), next)) {
      await mkdir(dirname(path), { recursive: true })
      await writeAtomic(path, next)
    }
    for (const variable of manifestVariables(servers)) variables.add(variable)
    return { path, owners, moved, names: Object.keys(servers), variables: [...variables] }
  }
  const adopt = (harness, plan) => {
    gateway.entries.push(`${harness}:${CODEMODE_ID}`)
    gateway.servers[harness] = plan.owners
    for (const item of plan.moved) { items.splice(items.indexOf(item), 1); done(item) }
  }
  const keepGateway = harness => {
    if (!previousGateway.entries.includes(`${harness}:${CODEMODE_ID}`) || gateway.entries.includes(`${harness}:${CODEMODE_ID}`)) return
    gateway.entries.push(`${harness}:${CODEMODE_ID}`)
    gateway.servers[harness] = previousGateway.servers?.[harness] ?? {}
  }
  const gatewayFailed = (harness, error) => report(`BellTeam Code Mode: ${harness} の登録を適用できなかったので直接の登録のままにします（${safeMessage(error)}）`)
  for (const harness of ['antigravity', 'cursor'].filter(wantsGateway)) {
    try {
      const plan = await planGateway(harness)
      // antigravity: execution passes the gateway at launch; only the manifest is written here.
      if (!CODEMODE_REGISTERED.includes(harness)) { adopt(harness, plan); continue }
      const path = join(home, '.cursor/mcp.json')
      const current = await readJson(path) ?? {}
      const entry = codemode.entry(harness, plan)
      if (!isDeepStrictEqual(current.mcpServers?.[CODEMODE_ID], entry)) {
        await mkdir(dirname(path), { recursive: true })
        await writeAtomic(path, { ...current, mcpServers: { ...current.mcpServers, [CODEMODE_ID]: entry } })
      }
      await appendCursorAllow(join(home, CURSOR_CLI_CONFIG), CURSOR_ALLOW)
      adopt(harness, plan)
      for (const name of plan.names) await removeJson(path, name)
    } catch (error) { keepGateway(harness); gatewayFailed(harness, error) }
  }
  // Switched off: the direct entries are written again (here and by harness-config), then the gateway goes.
  const retired = previousGateway.entries.map(key => key.split(':')[0]).filter(harness => !wantsGateway(harness))

  for (const harness of ['claude', 'grok', 'cursor', 'gemini', 'antigravity', 'opencode']) {
    for (const item of items.filter(entry => entry.harness === harness)) {
      try { await sync[harness](item); done(item) } catch (error) { failed(item, error) }
    }
  }
  for (const gone of removedPersonal.filter(({ harness }) => harness !== 'codex')) {
    try { await (remove[gone.harness] ?? (() => { throw new Error('未対応のharnessです') }))(gone) } catch (error) { tombstone(gone, error) }
  }
  const codexItems = items.filter(item => item.harness === 'codex')
  const codexGone = removedPersonal.filter(({ harness }) => harness === 'codex')
  if (codexItems.length || settingItems.length || codexGone.length || wantsGateway('codex')) {
    try {
      await appServer(env, async request => {
        const readConfig = async () => (await request('config/read', { cwd: join(home, '.codex'), includeLayers: false }))?.config ?? {}
        const read = async () => (await readConfig()).mcp_servers ?? {}
        const config = await readConfig()
        const current = config.mcp_servers ?? {}
        if (wantsGateway('codex')) {
          try {
            const plan = await planGateway('codex')
            const entry = codemode.entry('codex', plan)
            const write = (name, value) => request('config/batchWrite', { edits: [{ keyPath: /^[\w-]+$/u.test(name) ? `mcp_servers.${name}` : `mcp_servers.${JSON.stringify(name)}`, value, mergeStrategy: 'replace' }], filePath: join(home, '.codex/config.toml') })
            if (!codexMatches(current[CODEMODE_ID], entry)) {
              await write(CODEMODE_ID, entry)
              if (!codexMatches((await read())[CODEMODE_ID], entry)) throw new Error('書いた後の読み戻しが一致しません')
            }
            for (const item of plan.moved) codexItems.splice(codexItems.indexOf(item), 1)
            adopt('codex', plan)
            const registered = await read()
            for (const name of plan.names) if (registered[name] !== undefined) await write(name, null)
          } catch (error) { keepGateway('codex'); gatewayFailed('codex', error) }
        }
        for (const item of codexItems) {
          try {
            if (!codexMatches(current[item.name], item.entry)) {
              const keyPath = /^[\w-]+$/u.test(item.name) ? `mcp_servers.${item.name}` : `mcp_servers.${JSON.stringify(item.name)}`
              await request('config/batchWrite', { edits: [{ keyPath, value: item.entry, mergeStrategy: 'upsert' }], filePath: join(home, '.codex/config.toml') })
              if (!codexMatches((await read())[item.name], item.entry)) throw new Error('書いた後の読み戻しが一致しません')
            }
            done(item)
          } catch (error) { failed(item, error) }
        }
        // Codex removal: a null replace deletes the table; the read-back proves it (a failed one is a tombstone, retried next pass).
        for (const gone of codexGone) {
          try {
            if (current[gone.name] !== undefined) {
              const keyPath = /^[\w-]+$/u.test(gone.name) ? `mcp_servers.${gone.name}` : `mcp_servers.${JSON.stringify(gone.name)}`
              await request('config/batchWrite', { edits: [{ keyPath, value: null, mergeStrategy: 'replace' }], filePath: join(home, '.codex/config.toml') })
              if ((await read())[gone.name] !== undefined) throw new Error('消した後の読み戻しが一致しません')
            }
          } catch (error) { tombstone(gone, error) }
        }
        // features.hooks is set only while the key is absent (an explicit false stays false, so it is not recorded).
        for (const item of settingItems) {
          try {
            const value = config.features?.hooks
            if (value == null) await request('config/batchWrite', { edits: [{ keyPath: item.key, value: true, mergeStrategy: 'upsert' }], filePath: join(home, '.codex/config.toml') })
            if (value !== false) applied[item.product].entries.push(`${item.harness}:settings:${item.key}`)
          } catch (error) { report(`BellTeam 設定 ${item.product}: ${item.harness} の ${item.key} を適用できませんでした（${safeMessage(error)}）`) }
        }
      })
    } catch (error) {
      for (const gone of codexGone) if (!applied[PERSONAL].entries.includes(gone.key)) applied[PERSONAL].entries.push(gone.key)
      if (!noCodex(error) && (codexGone.length || codexItems.some(item => item.product === PERSONAL))) personalFailure(`codex の設定を適用できませんでした（${safeMessage(error)}）`, error)
      if (wantsGateway('codex')) keepGateway('codex')
      report(noCodex(error) ? 'BellTeam MCP: Codex が入っていないため、codex の設定を省きました' : `BellTeam MCP: Codexのapp-serverを使えませんでした（${safeMessage(error)}）`)
    }
  }

  for (const harness of retired) {
    try {
      if (harness === 'codex') await appServer(env, request => request('config/batchWrite', { edits: [{ keyPath: `mcp_servers.${CODEMODE_ID}`, value: null, mergeStrategy: 'replace' }], filePath: join(home, '.codex/config.toml') }))
      else if (harness === 'cursor') await removeJson(join(home, '.cursor/mcp.json'), CODEMODE_ID)
      await rm(codemodeManifestPath(home, harness), { force: true })
    } catch (error) {
      keepGateway(harness)
      report(`BellTeam Code Mode: ${harness} の登録を外せませんでした（${safeMessage(error)}）`)
    }
  }
  if (gateway.entries.length) applied[CODEMODE_ID] = gateway
  else delete applied[CODEMODE_ID]

  // Hooks, in E2 order; each (product, harness) is read and written alone, so a failure leaves only that file as it was.
  for (const { product, hooks, owns } of hookProducts) {
    for (const [harness, native] of Object.entries(hooks)) {
      try {
        if (harness === 'grok') await writeGrokHooks(join(home, '.grok/hooks', `${product}.json`), native)
        else if (harness === 'antigravity') await patchAntigravityHooks(join(home, HOOK_FILES.antigravity), native)
        else await patchHookFile(join(home, HOOK_FILES[harness]), harness, native, owns)
        // Codex trusts a handler by its position and hash: hooks/list is read every pass and writes only for an untrusted handler.
        if (harness === 'codex') for (const command of new Set(Object.values(native).flat().flatMap(group => group.hooks).map(item => item.command).filter(Boolean)))
          await trustCodexHook(home, join(home, HOOK_FILES.codex), appServer, env, command).catch(error => { if (!noCodex(error)) throw error; report(`BellTeam hook ${product}: Codex が入っていないため、codex のhookの信頼の設定を省きました`) })
        applied[product].entries.push(...(harness === 'grok' ? ['grok:hooks'] : Object.keys(native).map(event => `${harness}:hooks:${event}`)))
      } catch (error) {
        report(`BellTeam hook ${product}: ${harness} のhookを適用できませんでした（${safeMessage(error)}）`)
      }
    }
  }

  try { await configureOpencodePlugin(home, hookProducts, applied, report) } catch (error) {
    report(`BellTeam hook: OpenCodeのpluginを登録できませんでした（${safeMessage(error)}）`)
  }

  // Cursor permissions: append the E1 items the seat lacks (E1 order); the file is written only when something is added.
  for (const { product, allow } of permissionProducts) {
    try {
      await appendCursorAllow(join(home, CURSOR_CLI_CONFIG), allow)
      applied[product].entries.push('cursor:permissions')
    } catch (error) {
      report(`BellTeam 権限 ${product}: cursor の permissions.allow を適用できませんでした（${safeMessage(error)}）`)
    }
  }

  const before = await readFile(recordPath, 'utf8').catch(() => null)
  if (before !== `${JSON.stringify(applied, null, 2)}\n`) {
    await mkdir(dirname(recordPath), { recursive: true })
    await writeAtomic(recordPath, applied)
  }
  return { personalFailures }
}

// Patch only what the product owns: an existing item is the product's when its command equals an E1 command or contains an `owns` substring.
// The i-th existing item is replaced in place by the i-th E1 item (E1's declared fields win, the rest of the item stays; the group stays, except that a group holding only this product's items takes E1's matcher); E1 items beyond that are appended.
// More existing items than E1 items is a double registration: an error, the file stays as it was.
const owned = (item, wanted, owns) => typeof item?.command === 'string' && (wanted.some(entry => entry.command === item.command) || owns.some(part => item.command.includes(part)))

function patchGroups(groups, wanted, owns) {
  const items = wanted.flatMap(group => group.hooks.map(item => ({ group, item })))
  const found = groups.flatMap((group, at) => (Array.isArray(group?.hooks) ? group.hooks : []).flatMap((item, index) => owned(item, items.map(entry => entry.item), owns) ? [{ at, index, item }] : []))
  if (found.length > items.length) throw new Error(`既存の登録が${found.length}件あり、E1の${items.length}件に対応しません`)
  const next = groups.map(group => Array.isArray(group?.hooks) ? { ...group, hooks: [...group.hooks] } : group)
  found.forEach(({ at, index, item }, i) => { next[at].hooks[index] = { ...item, ...items[i].item } })
  // A group holding only this product's items takes E1's `matcher` (a changed E1 matcher must reach a seat that already has the hook); a group shared with user hooks keeps its own.
  found.forEach(({ at }, i) => { if (items[i].group.matcher !== undefined && found.filter(entry => entry.at === at).length === next[at].hooks.length) next[at].matcher = items[i].group.matcher })
  const added = new Map()
  for (const { group, item } of items.slice(found.length)) added.set(group, [...(added.get(group) ?? []), item])
  return [...next, ...[...added].map(([group, hooks]) => ({ ...group, hooks }))]
}

function patchItems(list, wanted, owns) {
  const found = list.flatMap((item, index) => owned(item, wanted, owns) ? [index] : [])
  if (found.length > wanted.length) throw new Error(`既存の登録が${found.length}件あり、E1の${wanted.length}件に対応しません`)
  const next = [...list]
  found.forEach((index, i) => { next[index] = { ...list[index], ...wanted[i] } })
  return [...next, ...wanted.slice(found.length)]
}

async function patchHookFile(path, harness, native, owns) {
  const current = await readJson(path) ?? {}
  const section = current.hooks ?? {}
  if (!isObject(current) || !isObject(section)) throw new Error(`${path} のhooksがobjectではありません`)
  let hooks = section
  for (const [event, wanted] of Object.entries(native)) {
    if (hooks[event] !== undefined && !Array.isArray(hooks[event])) throw new Error(`${path} の${event}が配列ではありません`)
    hooks = { ...hooks, [event]: (harness === 'cursor' ? patchItems : patchGroups)(hooks[event] ?? [], wanted, owns) }
  }
  if (isDeepStrictEqual(hooks, section)) return
  await mkdir(dirname(path), { recursive: true })
  await writeAtomic(path, harness === 'cursor' ? { version: 1, ...current, hooks } : { ...current, hooks })
}

async function patchAntigravityHooks(path, native) {
  const current = await readJson(path) ?? {}
  if (!isObject(current)) throw new Error(`${path} のhook設定がobjectではありません`)
  let next = current
  for (const [name, group] of Object.entries(native)) {
    const previous = Object.hasOwn(current, name) ? current[name] : {}
    if (!isObject(previous)) throw new Error(`${path} の${name}がobjectではありません`)
    next = { ...next, [name]: { ...previous, ...group } }
  }
  if (isDeepStrictEqual(next, current)) return
  await mkdir(dirname(path), { recursive: true })
  await writeAtomic(path, next)
}

// Same shape Approval Box's own setup wrote: `deny` is added as [] when absent; other items, `deny` and every other key keep their value and order.
async function appendCursorAllow(path, allow) {
  const current = await readJson(path) ?? {}
  const permissions = current.permissions ?? {}
  if (!isObject(current) || !isObject(permissions) || (permissions.allow !== undefined && !Array.isArray(permissions.allow))) throw new Error(`${path} のpermissions.allowが配列ではありません`)
  const have = permissions.allow ?? []
  const missing = allow.filter(rule => !have.includes(rule))
  if (!missing.length) return
  await mkdir(dirname(path), { recursive: true })
  await writeAtomic(path, { ...current, permissions: { ...permissions, allow: [...have, ...missing], deny: permissions.deny ?? [] } })
}

async function writeGrokHooks(path, native) {
  const next = `${JSON.stringify(native, null, 2)}\n`
  if (await readFile(path, 'utf8').catch(() => null) === next) return
  await mkdir(dirname(path), { recursive: true })
  await writeAtomic(path, native)
}

// The CLIs have no in-place replace: remove then add. If the add fails, the previous entry is added back through the same CLI,
// so the seat never loses the server (named protection: no data loss); the original error is still reported.
async function replaceOrRestore(add, restore) {
  try { await add() } catch (error) {
    if (restore) await restore().catch(cause => { error.restoreFailure = `; 元の登録も戻せませんでした（${safeMessage(cause)}）` })
    throw error
  }
}

async function removeJson(path, name) {
  const current = await readJson(path)
  if (current?.mcpServers?.[name] === undefined) return
  const { [name]: _gone, ...rest } = current.mcpServers
  await writeAtomic(path, { ...current, mcpServers: rest })
}

async function mergeJson(path, { name, entry }) {
  const current = await readJson(path) ?? {}
  const wanted = mergeEntry(current.mcpServers?.[name], entry)
  if (isDeepStrictEqual(current.mcpServers?.[name], wanted)) return
  await mkdir(dirname(path), { recursive: true })
  await writeAtomic(path, { ...current, mcpServers: { ...current.mcpServers, [name]: wanted } })
}

// Merge rule: only the keys E1 declares must match (env: only E1's env keys); keys E1 does not declare are the seat's and stay (upsert).
function codexMatches(current, entry) {
  if (!isObject(current)) return false
  return Object.entries(entry).every(([key, value]) => key === 'env' && isObject(value)
    ? Object.entries(value).every(([name, item]) => isDeepStrictEqual(current.env?.[name], item))
    : isDeepStrictEqual(current[key], value))
}
