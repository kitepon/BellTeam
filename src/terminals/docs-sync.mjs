// Non-destructive docs/ transfer (remote-seat-workspace-hardening h01). One bundle format and ONE implementation of export/import, used as is by the
// container side and (as source text, run with `node -e` over the pinned ssh) by a terminal on Mac, Linux or Windows. Nothing is ever deleted,
// a file that differs at the destination is reported and kept as it is, a failure leaves the source untouched. Bounded: LIMITS below.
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
  const result = { written: [], same: [], conflicts: [] }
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
function writeFileAtomic(fs, path, crypto, file, data, limits) {
  if (data.length > limits.file) throw Object.assign(new Error('DOCS_TOO_LARGE'), { code: 'DOCS_TOO_LARGE' })
  try { if (!fs.lstatSync(file).isFile()) throw Object.assign(new Error('DOCS_NOT_FILE'), { code: 'DOCS_NOT_FILE' }) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const temp = path.join(path.dirname(file), `.bellteam-tmp-${crypto.randomBytes(6).toString('hex')}`)
  try { fs.writeFileSync(temp, data, { flag: 'wx', mode: 0o644 }); fs.renameSync(temp, file) } finally { fs.rmSync(temp, { force: true }) }
  return { bytes: data.length }
}

export const writeFileLocal = async (fs, path, crypto, file, data) => writeFileAtomic(fs, path, crypto, file, data, LIMITS)
export const exportLocal = async (fs, path, crypto, dir) => exportDir(fs, path, crypto, dir, LIMITS)
export const importLocal = async (fs, path, crypto, dir, bundle) => importBundle(fs, path, crypto, dir, bundle, LIMITS)

// The terminal's program: argv = <export|import> <dir>; the bundle comes in on stdin (import) or out on stdout (export), one JSON line, exit 0.
// A failure is {"error":CODE} on stdout with exit 0, so ssh's own failure (255) stays distinguishable.
export const remoteScript = mode => `const fs=require('fs'),path=require('path'),crypto=require('crypto'),L=${JSON.stringify(LIMITS)};`
  + `const ${{ export: 'exportDir', import: 'importBundle', write: 'writeFileAtomic' }[mode]}=${{ export: exportDir, import: importBundle, write: writeFileAtomic }[mode].toString()};` // only the function this mode runs: the Windows cmd line is short
  + `const fail=e=>{process.stdout.write(JSON.stringify({error:e&&/^DOCS_/.test(e.code)?e.code:'DOCS_IO_FAILED'})+'\\n')};`
  + `const dir=process.argv[2],out=r=>process.stdout.write(JSON.stringify({ok:r})+'\\n');`
  + (mode === 'export' ? `try{out(exportDir(fs,path,crypto,dir,L))}catch(e){fail(e)}`
    : mode === 'write'
      // The body arrives as "<byte count>\n<bytes>": the script answers once it has the bytes and does not wait for the end of stdin (a Windows cmd/sshd may never close it).
      ? `let b=Buffer.alloc(0),need=-1;const end=()=>process.stdin.destroy();const go=()=>{try{out(writeFileAtomic(fs,path,crypto,dir,b.subarray(0,need),L))}catch(e){fail(e)}end()};`
        + `process.stdin.on('data',d=>{b=Buffer.concat([b,d]);if(need<0){const i=b.indexOf(10);if(i<0)return;need=Number(b.subarray(0,i).toString());b=b.subarray(i+1);if(!Number.isSafeInteger(need)||need<0){fail({});return end()}}if(b.length>=need)go()});`
        + `process.stdin.on('end',()=>{if(need<0||b.length<need){fail({code:'DOCS_BUNDLE_INVALID'});end()}})`
    : `const c=[];process.stdin.on('data',d=>c.push(d));process.stdin.on('end',()=>{try{const b=Buffer.concat(c);out(importBundle(fs,path,crypto,dir,JSON.parse(b.toString()),L))}catch(e){fail(e)}})`)

// The one command line the terminal runs; the script travels base64 so no shell (sh, cmd) has anything to interpret.
export const remoteCommand = (mode, dir) => ({
  command: 'node',
  args: ['-e', `eval(Buffer.from('${Buffer.from(remoteScript(mode)).toString('base64')}','base64').toString())`, mode, dir]
})

export const SAFE_ARG = /^[A-Za-z0-9_.:\\/ @+=,~()-]+$/ // what Windows cmd is given verbatim inside double quotes (no " % ^ & | < > !)
