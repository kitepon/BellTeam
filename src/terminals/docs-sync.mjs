// Non-destructive docs/ transfer (remote-seat-workspace-hardening h01). One bundle format and ONE implementation of export/import, used as is by the
// container side and (as source text, run with `node -e` over the pinned ssh) by a terminal on Mac, Linux or Windows. Nothing is ever deleted,
// a file that differs at the destination is reported and kept as it is, a failure leaves the source untouched. Bounded: LIMITS below.
import { deflateRawSync } from 'node:zlib'

export const LIMITS = Object.freeze({ files: 2000, bytes: 16 * 1024 * 1024, file: 4 * 1024 * 1024 })

// Self-contained on purpose: toString() of these two functions is the terminal's script (they may use only their parameters).
function exportDir(fs, path, crypto, dir, limits) {
  const files = []
  let bytes = 0, skipped = 0
  const walk = (base, rel) => {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      const name = entry.name
      const next = rel ? `${rel}/${name}` : name
      if (entry.isDirectory()) { walk(path.join(base, name), next); continue }
      if (!entry.isFile() || /[\\:*?"<>|\0]/.test(name) || name.startsWith('.bellteam-tmp-')) { skipped++; continue } // symlinks, devices and non-portable names are not transferred
      const data = fs.readFileSync(path.join(base, name))
      bytes += data.length
      if (data.length > limits.file || files.length >= limits.files || bytes > limits.bytes) throw Object.assign(new Error('DOCS_TOO_LARGE'), { code: 'DOCS_TOO_LARGE' })
      files.push({ path: next, sha256: crypto.createHash('sha256').update(data).digest('hex'), b64: data.toString('base64') })
    }
  }
  let exists = true
  try { if (!fs.statSync(dir).isDirectory()) throw Object.assign(new Error('DOCS_NOT_DIRECTORY'), { code: 'DOCS_NOT_DIRECTORY' }) } catch (error) { if (error.code !== 'ENOENT') throw error; exists = false }
  if (exists) walk(dir, '')
  return { exists, files, skipped }
}

function importBundle(fs, path, crypto, dir, bundle, limits) {
  const replace = bundle?.replace === true // tool mirror: the container's copy is canonical, so a differing file is replaced (docs/ transfers never set it)
  const result = { written: [], same: [], conflicts: [], ...(replace ? { updated: [] } : {}) }
  const valid = rel => typeof rel === 'string' && rel.length > 0 && rel.length <= 512 && rel.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:*?"<>|\0]/.test(part))
  if (!bundle || !Array.isArray(bundle.files) || bundle.files.length > limits.files) throw Object.assign(new Error('DOCS_BUNDLE_INVALID'), { code: 'DOCS_BUNDLE_INVALID' })
  let bytes = 0
  const items = bundle.files.map(file => {
    if (!file || !valid(file.path) || typeof file.b64 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)) throw Object.assign(new Error('DOCS_BUNDLE_INVALID'), { code: 'DOCS_BUNDLE_INVALID' })
    const data = Buffer.from(file.b64, 'base64')
    bytes += data.length
    if (data.length > limits.file || bytes > limits.bytes) throw Object.assign(new Error('DOCS_TOO_LARGE'), { code: 'DOCS_TOO_LARGE' })
    if (crypto.createHash('sha256').update(data).digest('hex') !== file.sha256) throw Object.assign(new Error('DOCS_BUNDLE_INVALID'), { code: 'DOCS_BUNDLE_INVALID' })
    return { rel: file.path, data, sha256: file.sha256 }
  })
  // Everything is checked before the first write: a bad bundle changes nothing.
  for (const { rel, data, sha256 } of items) {
    const target = path.join(dir, ...rel.split('/'))
    let current = null
    try { const stat = fs.lstatSync(target); current = stat.isFile() ? fs.readFileSync(target) : false } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (current === false) { result.conflicts.push({ path: rel, reason: 'NOT_A_FILE' }); continue }
    if (current) {
      const have = crypto.createHash('sha256').update(current).digest('hex')
      if (have === sha256) result.same.push(rel)
      else if (replace) { writeFileAtomic(fs, path, crypto, target, data, limits); result.updated.push(rel) }
      else result.conflicts.push({ path: rel, reason: 'DIFFERS', destinationSha256: have, sourceSha256: sha256 })
      continue
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const temp = path.join(path.dirname(target), `.bellteam-tmp-${crypto.randomBytes(6).toString('hex')}`)
    fs.writeFileSync(temp, data, { flag: 'wx' })
    try { fs.linkSync(temp, target); result.written.push(rel) } catch (error) {
      if (error.code === 'EEXIST') result.conflicts.push({ path: rel, reason: 'DIFFERS', sourceSha256: sha256 }) // appeared meanwhile: kept
      else throw error
    } finally { fs.rmSync(temp, { force: true }) }
  }
  return result
}

// Instructions file (terminals.project.writeInstructions): one regular file replaced whole by temp + rename, so a reader sees the old or the new text, never half.
// A symlink or directory at the target is refused, not followed. The same function runs on the terminal.
function writeFileAtomic(fs, path, crypto, file, data, limits, mode = 0o644) {
  if (data.length > limits.file) throw Object.assign(new Error('DOCS_TOO_LARGE'), { code: 'DOCS_TOO_LARGE' })
  try { if (!fs.lstatSync(file).isFile()) throw Object.assign(new Error('DOCS_NOT_FILE'), { code: 'DOCS_NOT_FILE' }) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const temp = path.join(path.dirname(file), `.bellteam-tmp-${crypto.randomBytes(6).toString('hex')}`)
  try { fs.writeFileSync(temp, data, { flag: 'wx', mode }); fs.renameSync(temp, file) } finally { fs.rmSync(temp, { force: true }) }
  return { bytes: data.length }
}

// terminals.project.writeCodeModeManifest: <botDir>/.bellteam/codemode/<sha256 of the text, 16 hex>.json, owner-only. The same function runs on the terminal.
// Needs writeFileAtomic beside it.
function writeCodeModeFile(fs, path, crypto, botDir, data, limits) {
  let dir = botDir
  for (const part of ['.bellteam', 'codemode']) {
    dir = path.join(dir, part)
    try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    // lstat: a linked folder on the way would put the write outside the Bot folder
    if (!fs.lstatSync(dir).isDirectory()) throw Object.assign(new Error('DOCS_NOT_DIRECTORY'), { code: 'DOCS_NOT_DIRECTORY' })
  }
  const file = path.join(dir, `${crypto.createHash('sha256').update(data).digest('hex').slice(0, 16)}.json`)
  writeFileAtomic(fs, path, crypto, file, data, limits, 0o600)
  return { path: file }
}

// terminals.connection.removeInstructions: deletes the file only when it is a regular one holding `data`, so a file the user wrote stays. The same function runs on the terminal.
function removeMarkedFile(fs, file, data, limits) {
  let stat
  try { stat = fs.lstatSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error; return { removed: false } }
  if (!data.length || !stat.isFile() || stat.size > limits.file || !fs.readFileSync(file).includes(data)) return { removed: false }
  fs.rmSync(file)
  return { removed: true }
}

// Harness hook files (terminals.project.writeClaudeHooks / writeHarnessHooks): sets ONLY `hooks` (or, with `whole`, the top-level keys given in `data`, JSON bytes), every other key stays; the same function runs on the terminal.
// A file that is not a JSON object is never overwritten. Needs writeFileAtomic beside it.
function mergeHooksFile(fs, path, crypto, file, data, limits, whole = false) {
  const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  let patch
  try { patch = JSON.parse(data.toString()) } catch { patch = null }
  if (!plain(patch)) throw Object.assign(new Error('DOCS_BUNDLE_INVALID'), { code: 'DOCS_BUNDLE_INVALID' })
  let settings = {}
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) { if (error.code !== 'ENOENT') settings = null }
  if (!plain(settings)) throw Object.assign(new Error('DOCS_SETTINGS_INVALID'), { code: 'DOCS_SETTINGS_INVALID' })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  return writeFileAtomic(fs, path, crypto, file, Buffer.from(JSON.stringify({ ...settings, ...(whole ? patch : { hooks: patch }) }, null, 2) + '\n'), limits)
}

// terminals.project.writeHarnessHooks: the hook file (or OpenCode plugin folder) of one non-Claude harness (terminals/README.md "Remote harness hooks"); the same function runs on the terminal.
// With `cloneId` the files go into that clone's folder (also 'claude'), which must exist: a write never brings a cleaned-up clone back.
// Needs mergeHooksFile, writeFileAtomic and trustCodexHooks beside it.
function writeHarnessHooksFile(fs, path, crypto, os, cp, botDir, data, limits) {
  const { harness, hooks, cloneId, plugin, servers, parts: hookFile } = JSON.parse(data.toString())
  const parts = plugin ? ['.opencode', 'plugins', 'bellteam-hooks', 'server.js'] : hookFile
  const down = cloneId ? ['work', '.clones', cloneId] : []
  const dir = path.join(botDir, ...down), file = path.join(dir, ...parts)
  // a linked folder on the way would put the write outside the Bot folder
  let at = botDir
  for (const part of [...down, ...parts.slice(0, -1)]) {
    at = path.join(at, part)
    let stat = null
    try { stat = fs.lstatSync(at) } catch (error) { if (error.code !== 'ENOENT') throw error }
    const code = stat?.isSymbolicLink() ? 'DOCS_NOT_DIRECTORY' : !stat && down.includes(part) ? 'FOLDER_MISSING' : null
    if (code) throw Object.assign(new Error(code), { code })
  }
  if (plugin) {
    // server.js last: a half set never loads
    const files = { 'package.json': plugin['package.json'], 'bellteam-hooks.json': JSON.stringify({ hooks, servers }, null, 2) + '\n', 'server.js': plugin['server.js'] }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    for (const [name, text] of Object.entries(files)) writeFileAtomic(fs, path, crypto, path.join(path.dirname(file), name), Buffer.from(text), limits)
    return { files: Object.keys(files).length }
  }
  const patch = harness === 'antigravity' ? hooks : harness === 'cursor' ? { version: 1, hooks } : { hooks }
  const written = mergeHooksFile(fs, path, crypto, file, Buffer.from(JSON.stringify(patch)), limits, true)
  return harness === 'codex' ? trustCodexHooks(cp, fs, path, os, dir, file, botDir).then(() => written) : written
}

// Codex runs a new hook only in a trusted project and with a recorded hash (its own app-server writes both; src/rtk-hooks.mjs is the container's twin).
// The seat's CODEX_HOME is <workspaceRoot>/codex-home when terminals prepared it.
function trustCodexHooks(cp, fs, path, os, dir, file, botDir) {
  const home = path.join(botDir, '..', '..', 'codex-home'), env = { ...process.env }
  if (fs.existsSync(home)) env.CODEX_HOME = home
  let config = path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml')
  try { config = fs.realpathSync(config) } catch {} // codex-home/config.toml is a link to the host file: write the file, keep the link
  const failure = code => Object.assign(new Error(code), { code })
  const child = cp.spawn('codex', ['app-server'], { env, cwd: dir, shell: os.platform() === 'win32', stdio: ['pipe', 'pipe', 'ignore'] })
  const waiting = new Map()
  let buffer = '', id = 0, gone = null
  const end = () => { gone = failure('DOCS_CODEX_UNAVAILABLE'); for (const [, pending] of waiting) pending[1](gone) }
  child.on('error', end); child.on('close', end); child.stdin.on('error', () => {})
  child.stdout.on('data', chunk => {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      let message
      try { message = JSON.parse(line) } catch { continue }
      const pending = waiting.get(message.id)
      if (pending) message.error ? pending[1](failure('DOCS_CODEX_HOOK_NOT_TRUSTED')) : pending[0](message.result)
    }
  })
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  const call = (method, params) => new Promise((resolve, reject) => {
    if (gone) return reject(gone)
    waiting.set(++id, [resolve, reject]); send({ id, method, params })
  })
  const write = edits => call('config/batchWrite', { edits, filePath: config })
  const listed = async () => ((await call('hooks/list', { cwds: [dir] }))?.data?.[0]?.hooks || []).filter(hook => hook.sourcePath === fs.realpathSync(file) || hook.sourcePath === file)
  const trusted = hook => hook.enabled && hook.trustStatus === 'trusted'
  const set = (keyPath, value) => ({ keyPath, value, mergeStrategy: 'replace' })
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000)
  return (async () => {
    await call('initialize', { clientInfo: { name: 'bellteam', version: '1' }, capabilities: { experimentalApi: true } })
    send({ method: 'initialized' })
    const current = (await call('config/read', { cwd: dir, includeLayers: false }))?.config || {}
    // an explicit features.hooks = false is the user's own setting and stays
    await write([set('projects.' + JSON.stringify(dir) + '.trust_level', 'trusted'), ...(current.features?.hooks == null ? [set('features.hooks', true)] : [])])
    const edits = (await listed()).filter(hook => !trusted(hook)).flatMap(hook => {
      const key = 'hooks.state.' + JSON.stringify(hook.key)
      return [set(key + '.trusted_hash', hook.currentHash), set(key + '.enabled', true)]
    })
    if (edits.length) await write(edits)
    const after = await listed()
    if (!after.length || !after.every(trusted)) throw failure('DOCS_CODEX_HOOK_NOT_TRUSTED')
  })().finally(() => { clearTimeout(timer); child.kill('SIGKILL') })
}

// Isolated CODEX_HOME (terminals/README.md): mirrors ~/.codex into <workspaceRoot>/codex-home without AGENTS.md or AGENTS.override.md
// so host personal rules never leak into BellTeam seats or eat Codex's 32 KiB project_doc_max_bytes budget. The same function runs on the terminal.
function prepareCodexHome(fs, path, os, targetDir) {
  const excluded = new Set(['AGENTS.md', 'AGENTS.override.md'])
  const sourceDir = path.join(os.homedir(), '.codex')
  if (path.resolve(sourceDir) === path.resolve(targetDir)) throw Object.assign(new Error('DOCS_IO_FAILED'), { code: 'DOCS_IO_FAILED' })
  fs.mkdirSync(targetDir, { recursive: true })
  for (const name of excluded) fs.rmSync(path.join(targetDir, name), { recursive: true, force: true })
  if (!fs.existsSync(sourceDir)) return { codexHome: targetDir, linked: 0, copied: 0 }
  const isWin = os.platform() === 'win32'
  let linked = 0, copied = 0
  const sourceNames = new Set()
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const name = entry.name
    if (excluded.has(name)) continue
    sourceNames.add(name)
    const src = path.join(sourceDir, name), dst = path.join(targetDir, name)
    let srcStat
    try { srcStat = fs.statSync(src) } catch { continue }
    let dstLstat = null
    try { dstLstat = fs.lstatSync(dst) } catch (error) { if (error.code !== 'ENOENT') throw error }
    if (srcStat.isDirectory()) {
      if (dstLstat) {
        if (dstLstat.isSymbolicLink()) {
          try { if (path.resolve(path.dirname(dst), fs.readlinkSync(dst)) === path.resolve(src)) { linked++; continue } } catch {}
          fs.rmSync(dst, { recursive: true, force: true })
        } else continue
      }
      fs.symlinkSync(src, dst, isWin ? 'junction' : 'dir')
      linked++
    } else if (srcStat.isFile()) {
      if (isWin && name === 'auth.json') {
        // The login secret. Codex saves it by temp file + rename, follows a symlink to the host file and refuses a hard-linked one, so on Windows it is a file symlink or nothing:
        // never a hardlink or a second copy (a rotated token would split the two logins). Without the privilege the preparation fails and the caller falls back to the host CODEX_HOME.
        const notLinked = () => Object.assign(new Error('DOCS_AUTH_NOT_LINKED'), { code: 'DOCS_AUTH_NOT_LINKED' })
        if (dstLstat) {
          if (dstLstat.isSymbolicLink()) {
            try { if (path.resolve(path.dirname(dst), fs.readlinkSync(dst)) === path.resolve(src)) { linked++; continue } } catch {}
            fs.rmSync(dst, { force: true })
          } else if (dstLstat.isFile() && dstLstat.ino && dstLstat.ino === srcStat.ino && dstLstat.dev === srcStat.dev) fs.rmSync(dst, { force: true }) // only another name of the host file
          else throw notLinked() // an unknown regular file may hold a refreshed login: not removed
        }
        try { fs.symlinkSync(src, dst, 'file'); linked++ } catch { throw notLinked() }
        continue
      }
      if (!isWin) {
        if (dstLstat) {
          if (dstLstat.isSymbolicLink()) {
            try { if (path.resolve(path.dirname(dst), fs.readlinkSync(dst)) === path.resolve(src)) { linked++; continue } } catch {}
            fs.rmSync(dst, { force: true })
          } else if (dstLstat.isFile()) {
            if (dstLstat.mtimeMs >= srcStat.mtimeMs) continue
            fs.rmSync(dst, { force: true })
          } else continue
        }
        fs.symlinkSync(src, dst, 'file')
        linked++
      } else {
        if (dstLstat) {
          if (dstLstat.isFile()) {
            if (dstLstat.ino && srcStat.ino && dstLstat.ino === srcStat.ino && dstLstat.dev === srcStat.dev) { linked++; continue }
            if (dstLstat.mtimeMs >= srcStat.mtimeMs) continue
            fs.rmSync(dst, { force: true })
          } else if (dstLstat.isSymbolicLink()) fs.rmSync(dst, { force: true })
          else continue
        }
        try { fs.linkSync(src, dst); linked++ } catch { fs.copyFileSync(src, dst); copied++ }
      }
    }
  }
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (sourceNames.has(entry.name) || !entry.isSymbolicLink()) continue
    const dst = path.join(targetDir, entry.name)
    if (!fs.existsSync(dst)) fs.rmSync(dst, { force: true })
  }
  return { codexHome: targetDir, linked, copied }
}

export const writeFileLocal = async (fs, path, crypto, file, data) => writeFileAtomic(fs, path, crypto, file, data, LIMITS)
export const mergeHooksLocal = async (fs, path, crypto, file, data) => mergeHooksFile(fs, path, crypto, file, data, LIMITS)
export const exportLocal = async (fs, path, crypto, dir) => exportDir(fs, path, crypto, dir, LIMITS)
export const importLocal = async (fs, path, crypto, dir, bundle) => importBundle(fs, path, crypto, dir, bundle, LIMITS)
export const prepareCodexHomeLocal = async (fs, path, os, dir) => prepareCodexHome(fs, path, os, dir)

// The folder pass as one command: refuses a root inside a Git work tree (nothing made), else makes whatever is missing of the Bot folder layout and
// proves each folder writable by creating a file (access() ignores NTFS ACLs and macOS TCC). Any failure answers an error and the caller runs the serial pass.
function ensureLayout(fs, path, crypto, botDir) {
  const bots = path.dirname(botDir), root = path.dirname(bots)
  for (let at = root; ; at = path.dirname(at)) {
    try { fs.lstatSync(path.join(at, '.git')); return { git: true } } catch (error) { if (error.code !== 'ENOENT') throw error } // unreadable is not absent
    if (path.dirname(at) === at) break
  }
  const dirs = [root, bots, path.join(root, 'shared'), botDir, ...['docs', 'work', 'environment', 'assets', 'assets/character-sheet'].map(name => path.join(botDir, ...name.split('/')))]
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true }) // throws on a file or a broken link in the way
    const probe = path.join(dir, `.bellteam-tmp-${crypto.randomBytes(6).toString('hex')}`)
    fs.writeFileSync(probe, '', { flag: 'wx' })
    fs.rmSync(probe)
  }
  return { dirs: dirs.length }
}

// The terminal's program: argv = <layout|export|import|mirror|write|remove|hooks|codex-home|harness-hooks|code-mode> <dir>; the bundle comes in on stdin (import/mirror/write/remove/hooks/harness-hooks/code-mode) or out on stdout (export/codex-home), one JSON line, exit 0.
// A failure is {"error":CODE} on stdout with exit 0, so ssh's own failure (255) stays distinguishable.
const REMOTE_FNS = { export: ['exportDir', exportDir], import: ['importBundle', importBundle], mirror: ['importBundle', importBundle], write: ['writeFileAtomic', writeFileAtomic], hooks: ['mergeHooksFile', mergeHooksFile], 'codex-home': ['prepareCodexHome', prepareCodexHome], 'harness-hooks': ['writeHarnessHooksFile', writeHarnessHooksFile], layout: ['ensureLayout', ensureLayout], 'code-mode': ['writeCodeModeFile', writeCodeModeFile], remove: ['removeMarkedFile', removeMarkedFile] }
export const remoteScript = mode => {
  const [fnName, fn] = REMOTE_FNS[mode]
  // only the function this mode runs: the Windows cmd line is short. 'mirror' is import that may replace a differing file, so it also carries writeFileAtomic.
  return `const fs=require('fs'),path=require('path'),crypto=require('crypto'),os=require('os'),L=${JSON.stringify(LIMITS)};`
    + `const ${fnName}=${fn.toString()};`
    + (mode === 'mirror' || mode === 'hooks' || mode === 'harness-hooks' || mode === 'code-mode' ? `const writeFileAtomic=${writeFileAtomic.toString()};` : '')
    + (mode === 'harness-hooks' ? `const cp=require('child_process');const mergeHooksFile=${mergeHooksFile.toString()};const trustCodexHooks=${trustCodexHooks.toString()};` : '')
    + `const fail=e=>{process.stdout.write(JSON.stringify({error:e&&/^(DOCS_|FOLDER_MISSING)/.test(e.code)?e.code:'DOCS_IO_FAILED'})+'\\n')};`
    + `const dir=process.argv[2],out=r=>process.stdout.write(JSON.stringify({ok:r})+'\\n');`
    + (mode === 'export' ? `try{out(exportDir(fs,path,crypto,dir,L))}catch(e){fail(e)}`
      : mode === 'layout' ? `try{out(ensureLayout(fs,path,crypto,dir))}catch(e){fail(e)}`
      : mode === 'codex-home' ? `try{out(prepareCodexHome(fs,path,os,dir))}catch(e){fail(e)}`
      : mode === 'harness-hooks' ? `const c=[];process.stdin.on('data',d=>c.push(d));process.stdin.on('end',()=>new Promise(r=>r(writeHarnessHooksFile(fs,path,crypto,os,cp,dir,Buffer.concat(c),L))).then(out,fail))`
        : `const c=[];process.stdin.on('data',d=>c.push(d));process.stdin.on('end',()=>{try{const b=Buffer.concat(c);out(${mode === 'write' ? 'writeFileAtomic(fs,path,crypto,dir,b,L)' : mode === 'remove' ? 'removeMarkedFile(fs,dir,b,L)' : mode === 'hooks' ? 'mergeHooksFile(fs,path,crypto,dir,b,L)' : mode === 'code-mode' ? 'writeCodeModeFile(fs,path,crypto,dir,b,L)' : 'importBundle(fs,path,crypto,dir,JSON.parse(b.toString()),L)'})}catch(e){fail(e)}})`)
}

// The one command line the terminal runs; the script travels deflated and base64 so no shell (sh, cmd) has anything to interpret.
// deflated, without indentation and whole-line comments: the harness-hooks script passes the Windows cmd limit (8191) otherwise
export const remoteCommand = (mode, dir) => ({
  command: 'node',
  args: ['-e', `eval(''+require('zlib').inflateRawSync(Buffer.from('${deflateRawSync(remoteScript(mode).replace(/^\s+(\/\/.*\n\s*)*/gm, '')).toString('base64')}','base64')))`, mode, dir]
})

export const SAFE_ARG = /^[A-Za-z0-9_.:\\/ @+=,~()-]+$/ // what Windows cmd is given verbatim inside double quotes (no " % ^ & | < > !)
