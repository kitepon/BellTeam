// The program one terminal runs for the KiteTab / agent-desktop upkeep (README "Terminal products"). It travels on stdin of `node - <kitetab pin> <agent-desktop pin> <codemode pin>`
// and prints one JSON line: {busy:true} or {kitetab, agentDesktop, codemode, kiterecall}. It installs only into ~/.bellteam/products; the person's own packages and services are left alone.
'use strict'
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), crypto = require('crypto'), childProcess = require('child_process')

const INSTALL_MS = 8 * 60_000, LOCK_MS = 10 * 60_000

// KiteRecall pin and its uv.lock (`uv export --locked --no-dev --no-emit-project --no-hashes`): a new pin changes all three together.
const RECALL = '0.5.1'
const RECALL_ARCHIVE = 'https://github.com/kitepon/kiterecall/archive/'
const RECALL_SOURCE = `${RECALL_ARCHIVE}e1f0b6a2188b1c45a1543b1c1bc681c606a74fbe.tar.gz`
const RECALL_LOCK = `anyio==4.15.1
certifi==2026.10.18
filelock==4.3.0
h11==0.16.0
h2==4.4.1
hpack==4.2.0
httpcore==1.0.9
httpx==0.28.1
hyperframe==6.1.0
idna==3.20
typing-extensions==4.16.0 ; python_full_version < '3.15'
websockets==15.0.1
`
// The first KiteTab whose only way into Chrome is its add-on. Nothing older is set up, handed to a seat, or linked for KiteRecall:
// an older `kitetab relay` (which KiteRecall starts when no endpoint answers) uses Chrome's debugging port.
const ADDON_MINIMUM = '1.0.0'
// An ssh login, and a harness that scrubs its MCP children's environment, have no display: the systemd user manager holds the desktop session's.
// The loop reads a here-document, not a pipe, so its exports reach the exec in dash.
const SESSION = [
  '#!/bin/sh',
  'if [ -z "${DISPLAY-}${WAYLAND_DISPLAY-}" ]; then',
  '  if [ -z "${XDG_RUNTIME_DIR-}" ] && [ -d "/run/user/$(id -u)" ]; then export XDG_RUNTIME_DIR="/run/user/$(id -u)"; fi',
  '  while IFS= read -r line; do',
  '    value=${line#*=}',
  '    case $value in \\"*\\") value=${value#?}; value=${value%?} ;; esac',
  '    case ${line%%=*} in',
  '      DISPLAY) export DISPLAY="$value" ;;',
  '      WAYLAND_DISPLAY) export WAYLAND_DISPLAY="$value" ;;',
  '      XAUTHORITY) export XAUTHORITY="$value" ;;',
  '      DBUS_SESSION_BUS_ADDRESS) [ -n "${DBUS_SESSION_BUS_ADDRESS-}" ] || export DBUS_SESSION_BUS_ADDRESS="$value" ;;',
  '      XDG_RUNTIME_DIR) [ -n "${XDG_RUNTIME_DIR-}" ] || export XDG_RUNTIME_DIR="$value" ;;',
  '    esac',
  '  done <<EOF',
  '$(systemctl --user show-environment 2>/dev/null)',
  'EOF',
  'fi',
  ''
].join('\n')
const older = (a, b) => { const x = String(a).split('.').map(part => parseInt(part, 10) || 0), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== y[i]) return (x[i] || 0) < y[i]; return false }

async function upkeep(pins, deps = {}) {
  const { platform = process.platform, arch = process.arch, home = os.homedir(), env = process.env, execPath = process.execPath, nodeVersion = process.versions.node,
    exec = (command, args, options = {}) => childProcess.spawnSync(command, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, ...options }) } = deps
  const win = platform === 'win32', mac = platform === 'darwin'
  const prefix = path.join(home, '.bellteam', 'products')
  const modulesOf = at => win ? path.join(at, 'node_modules') : path.join(at, 'lib', 'node_modules')
  const modules = modulesOf(prefix)
  const childEnv = { ...env, [win ? 'Path' : 'PATH']: path.dirname(execPath) + path.delimiter + (env.PATH || env.Path || '') }
  const run = (command, args, options) => exec(command, args, { env: childEnv, ...options })
  const ok = result => Boolean(result) && result.status === 0
  const read = file => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
  const json = text => { try { return JSON.parse(text) } catch { return null } }
  const installed = (name, at = prefix) => json(read(path.join(modulesOf(at), name, 'package.json')))?.version ?? null

  fs.mkdirSync(prefix, { recursive: true })
  const lock = path.join(prefix, 'lock')
  const take = () => { try { fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' }); return true } catch (error) { if (error.code !== 'EEXIST') throw error; return false } }
  if (!take()) {
    const held = json(read(lock))
    // A dead holder frees it, and so does age: after a reboot its pid may belong to an unrelated long-lived process.
    let alive = Boolean(held) && Date.now() - held.at < LOCK_MS
    if (alive) try { process.kill(held.pid, 0) } catch (error) { alive = error.code === 'EPERM' }
    if (alive) return { busy: true }
    fs.rmSync(lock, { force: true })
    if (!take()) return { busy: true }
  }
  try {
    const major = Number(nodeVersion.split('.')[0]), old = { state: 'failed', reason: 'NODE_TOO_OLD' }
    if (major < 22) return { kitetab: old, agentDesktop: old, codemode: old, kiterecall: await kiterecall(false) }
    const install = (name, pin, at = prefix) => {
      if (installed(name, at) === pin) return { changed: false, ok: true }
      const args = ['install', '-g', '--prefix', at, `${name}@${pin}`]
      const result = win ? run(execPath, [path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...args], { timeout: INSTALL_MS }) : run('npm', args, { timeout: INSTALL_MS })
      return { changed: true, ok: ok(result) && installed(name, at) === pin }
    }
    // KiteRecall last: it links to the kitetab copy installed just before.
    const tab = await kitetab(install), desktop = agentDesktop(install), gateway = major < 24 ? old : codemode(install)
    return { kitetab: tab, agentDesktop: desktop, codemode: gateway, kiterecall: await kiterecall(tab.state === 'ready') }
  } finally { fs.rmSync(lock, { force: true }) }

  async function kitetab(install) {
    const done = install('kitetab', pins.kitetab)
    const version = installed('kitetab')
    if (!done.ok) return { state: 'failed', reason: 'NPM_INSTALL_FAILED', ...(version ? { version } : {}) }
    const dir = path.join(modules, 'kitetab'), cli = path.join(dir, 'bin', 'kitetab.mjs')
    const base = { version, command: execPath, args: [cli, 'mcp'] }
    if (String(run(execPath, [cli, '--version']).stdout ?? '').trim() !== pins.kitetab) return { state: 'failed', reason: 'NPM_INSTALL_FAILED', version }
    // Set up = `kitetab setup` put the add-on's native host here. Chrome may be closed. BellTeam never installs or starts a relay.
    const host = json(read(path.join(hostDir(), 'config.json')))
    if (!host?.version || older(host.version, ADDON_MINIMUM)) return { state: 'needs-person', reason: 'KITETAB_ADDON', ...base }
    const endpoint = json(read(host.stateFile || env.KITETAB_STATE_FILE || path.join(home, '.config', 'kitetab', 'endpoint')))
    if (!endpoint || !await relayAnswers(endpoint)) return { state: 'ready', note: 'KITETAB_OPEN_CHROME', ...base }
    // An old relay holding the endpoint would be what a seat reaches.
    if (endpoint.mode !== 'extension') return { state: 'needs-person', reason: 'KITETAB_ADDON', ...base }
    return { state: 'ready', ...base }
  }

  function hostDir() {
    if (win) return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'KiteTab', 'host')
    if (mac) return path.join(home, 'Library', 'Application Support', 'KiteTab', 'host')
    return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'kitetab', 'host')
  }

  function agentDesktop(install) {
    const done = install('agent-desktop', pins.agentDesktop)
    const version = installed('agent-desktop')
    if (!done.ok) return { state: 'failed', reason: 'NPM_INSTALL_FAILED', ...(version ? { version } : {}) }
    const binary = path.join(modules, 'agent-desktop', 'bin', `agent-desktop-${platform}-${arch}${win ? '.exe' : ''}`)
    if (!fs.existsSync(binary)) return { state: 'failed', reason: 'NPM_INSTALL_FAILED', version }
    // Written on every Linux run, so a terminal that already has the pin gets it too.
    const command = platform === 'linux' ? sessionLauncher(binary) : binary
    const base = { version, command, args: ['mcp'] }
    const status = json(run(command, ['status']).stdout)
    if (!status?.ok) return { state: 'failed', reason: 'SELF_CHECK_FAILED', ...base }
    if (status.data?.permissions?.accessibility?.state !== 'granted') return { state: 'needs-person', reason: 'ACCESSIBILITY', ...base }
    // status alone says granted in an ssh session that has no desktop; only the window list shows it. macOS may simply have no window open.
    const windows = json(run(command, ['list-windows']).stdout)
    if (!windows?.ok || (!mac && !windows.data?.length)) return { state: 'needs-person', reason: 'NO_DESKTOP_SESSION', ...base }
    return { state: 'ready', ...base }
  }

  // One folder per pin, never overwritten: the gateway of a running seat loads its files from disk.
  function codemode(install) {
    const name = 'mcp-lazy-codemode', at = path.join(prefix, 'codemode', pins.codemode)
    if (!install(name, pins.codemode, at).ok) return { state: 'failed', reason: 'NPM_INSTALL_FAILED' }
    const dir = path.join(modulesOf(at), name), bin = json(read(path.join(dir, 'package.json')))?.bin
    const relative = typeof bin === 'string' ? bin : bin?.[name]
    if (!relative) return { state: 'failed', reason: 'SELF_CHECK_FAILED', version: pins.codemode }
    const base = { version: pins.codemode, command: execPath, args: [path.join(dir, relative)] }
    // it answers "mcp-lazy-codemode <version>"
    if (String(run(execPath, [...base.args, '--version']).stdout ?? '').trim().split(' ').at(-1) !== pins.codemode) return { state: 'failed', reason: 'SELF_CHECK_FAILED', ...base }
    return { state: 'ready', ...base }
  }

  function sessionLauncher(binary) {
    const file = path.join(prefix, 'agent-desktop-session')
    fs.writeFileSync(`${file}.tmp`, `${SESSION}exec '${binary.replace(/'/g, "'\\''")}' "$@"\n`)
    fs.chmodSync(`${file}.tmp`, 0o755)
    fs.renameSync(`${file}.tmp`, file)
    return file
  }

  // The PATH a seat gets on this terminal, by Aiterm's own rule: the login shell's on POSIX, the user's on Windows.
  function seatPath() {
    if (win) return env.Path || env.PATH || ''
    const found = String(run('/bin/sh', ['-c', '"${SHELL:-/bin/sh}" -lc env </dev/null 2>/dev/null | sed -n "s/^PATH=//p" | tail -n 1']).stdout ?? '').trim()
    return found || env.PATH || ''
  }

  function onPath(name, dirs) {
    for (const dir of dirs) for (const suffix of win ? ['.exe', '.cmd', '.bat'] : ['']) {
      const file = path.join(dir, name + suffix)
      if (path.isAbsolute(dir)) try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file } catch {}
    }
    return null
  }

  async function kiterecall(tabReady) {
    const seat = seatPath().split(path.delimiter)
    const local = path.join(home, '.local', 'bin')
    const uv = onPath('uv', [...seat, local, '/opt/homebrew/bin', '/usr/local/bin'])
    if (!uv) return { state: 'needs-person', reason: 'UV_MISSING', note: 'TYPESAFE' }
    const failed = { state: 'failed', reason: 'KITERECALL_INSTALL_FAILED' }
    const uvBin = String(run(uv, ['tool', 'dir', '--bin']).stdout ?? '').trim()
    // A link an earlier upkeep made to our older copy would let KiteRecall start an old relay. A person's own file is never touched.
    const mine = win ? path.join(prefix, 'kitetab.cmd') : path.join(prefix, 'bin', 'kitetab')
    const link = uvBin && path.join(uvBin, win ? 'kitetab.cmd' : 'kitetab')
    const ourCopy = installed('kitetab'), oldCopy = !ourCopy || older(ourCopy, ADDON_MINIMUM)
    const linked = () => { try { return win ? read(link)?.includes(`"${mine}"`) : fs.readlinkSync(link) === mine } catch { return false } }
    if (uvBin && oldCopy && linked()) fs.rmSync(link, { force: true })
    const listed = run(uv, ['tool', 'list', '--show-version-specifiers'])
    if (!uvBin || !ok(listed)) return failed
    const found = /^kiterecall v(\S+)(.*)$/m.exec(listed.stdout)
    const marker = path.join(prefix, 'kiterecall')
    const marked = json(read(marker))
    const reinstall = `uv tool install ${RECALL_SOURCE}`
    // Ours = we recorded installing it and uv still shows our archive as its source. Anything else is the person's own.
    const ours = Boolean(found && marked && found[2].includes(RECALL_ARCHIVE))
    if (!found && marked) return { state: 'needs-person', reason: 'KITERECALL_REMOVED', installer: reinstall, note: 'TYPESAFE' }
    let version = found?.[1]
    if (found && !ours && older(version, RECALL)) return { state: 'needs-person', reason: 'KITERECALL_OLD', installer: `${reinstall} --force`, version, note: 'TYPESAFE' }
    if (!found || (ours && version !== RECALL)) {
      const lock = path.join(prefix, 'kiterecall-constraints.txt')
      fs.writeFileSync(lock, RECALL_LOCK)
      if (!ok(run(uv, ['tool', 'install', '--constraints', lock, RECALL_SOURCE], { timeout: INSTALL_MS }))) return failed
      version = RECALL
      fs.writeFileSync(marker, JSON.stringify({ ...marked, version }))
    }
    const command = path.join(uvBin, win ? 'kiterecall.exe' : 'kiterecall')
    if (!fs.existsSync(command)) return failed
    const base = { version, command, args: ['mcp'], note: 'TYPESAFE' }
    const person = (reason, installer) => ({ state: 'needs-person', reason, ...(installer ? { installer } : {}), ...base })

    // KiteRecall looks kitetab up on PATH only. Ours is linked beside it when the seat has none; an existing one is never overwritten.
    let kitetabFile = onPath('kitetab', seat)
    if (!kitetabFile && !oldCopy) {
      if (!fs.existsSync(mine)) return { ...failed, reason: 'NPM_INSTALL_FAILED' }
      if (!fs.existsSync(link)) if (win) fs.writeFileSync(link, `@call "${mine}" %*\r\n`); else { fs.rmSync(link, { force: true }); fs.symlinkSync(mine, link) }
      kitetabFile = onPath('kitetab', seat)
    }
    if (onPath('kiterecall', seat) === null) return person('KITERECALL_PATH', 'uv tool update-shell')
    const kitetabVersion = kitetabFile ? String((win ? run('cmd', ['/d', '/c', kitetabFile, '--version']) : run(kitetabFile, ['--version'])).stdout ?? '').trim() : ''

    const status = () => json(run(command, ['status']).stdout)
    const report = status()
    if (!report?.phonebooks) return { ...failed, ...base, state: 'failed' }
    // With KITERECALL_HOME set to its own default, the check counts KiteRecall's settings only and never migrates jev-bookmarks.
    if (!ok(run(command, ['install'], { env: { ...childEnv, KITERECALL_HOME: path.dirname(report.phonebooks) } }))) return person('TYPESAFE_KEY', 'kiterecall install --typesafe-env <file>')
    // A person's removed skill stays removed: every detected harness once, later only an outdated copy. A foreign skill is left alone.
    const first = !marked?.skills
    for (const [name, harness] of Object.entries(report.harnesses ?? {}))
      if (harness.installed ? !harness.current : first && harness.detected) run(command, ['harness', 'install', name])
    if (first) fs.writeFileSync(marker, JSON.stringify({ ...json(read(marker)), skills: true }))
    if (!report.browser?.history_readable) return person('CHROME_HISTORY')
    if (!tabReady || !/^\d+\.\d+\.\d+/.test(kitetabVersion) || older(kitetabVersion, ADDON_MINIMUM)) return person('KITETAB_ADDON')
    return { state: 'ready', ...base }
  }

}

// An upgrade on the /close path never opens Chrome, so it raises no Allow prompt. The proof shows it is our relay, not whatever took the port;
// a relay older than 0.1.2 has no proofKey and answers with the close frame alone.
function relayAnswers(endpoint) {
  return new Promise(resolve => {
    let url
    try { url = new URL(endpoint.url) } catch { return resolve(false) }
    const nonce = crypto.randomBytes(16).toString('hex')
    const request = http.request({ host: '127.0.0.1', port: url.port, path: `/devtools/browser/bellteam-check-${nonce.slice(0, 8)}/close`, timeout: 3000,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'), Authorization: `Bearer ${endpoint.token}`, 'X-KiteTab-Nonce': nonce } })
    request.once('upgrade', (response, socket) => {
      socket.on('error', () => {})
      const proof = response.headers['x-kitetab-proof']
      const expected = endpoint.proofKey ? crypto.createHmac('sha256', Buffer.from(endpoint.proofKey, 'hex')).update(nonce, 'ascii').digest('hex') : null
      if (expected) { socket.destroy(); return resolve(proof === expected) }
      const done = answer => { socket.destroy(); resolve(answer) }
      socket.setTimeout(3000, () => done(false))
      socket.once('data', data => done(data[0] === 0x88 && data.length >= 4 && data.readUInt16BE(2) === 1000))
    })
    request.once('response', response => { response.resume(); resolve(false) })
    request.once('timeout', () => request.destroy())
    request.once('error', () => resolve(false))
    request.end()
  })
}

if (module.id === '[stdin]') upkeep({ kitetab: process.argv[2], agentDesktop: process.argv[3], codemode: process.argv[4] })
  .then(answer => process.stdout.write(JSON.stringify(answer) + '\n'), () => process.exit(1))
else module.exports = { upkeep, relayAnswers }
