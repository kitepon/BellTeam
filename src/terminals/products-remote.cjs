// The program one terminal runs for the KiteTab / agent-desktop upkeep (README "Terminal products"). It travels on stdin of `node - <kitetab pin> <agent-desktop pin>`
// and prints one JSON line: {busy:true} or {kitetab, agentDesktop}. It installs only into ~/.bellteam/products; the person's own packages and services are left alone.
'use strict'
const fs = require('fs'), os = require('os'), path = require('path'), net = require('net'), http = require('http'), crypto = require('crypto'), childProcess = require('child_process')

const INSTALL_MS = 8 * 60_000, LOCK_MS = 10 * 60_000

// KiteRecall pin and its uv.lock (`uv export --locked --no-dev --no-emit-project --no-hashes`): a new pin changes all three together.
const RECALL = '0.4.1'
const RECALL_ARCHIVE = 'https://github.com/kitepon/kiterecall/archive/'
const RECALL_SOURCE = `${RECALL_ARCHIVE}bab3ea7b7ff1e3f14a21f9a89aaa36e6292aee59.tar.gz`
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
const RELAY_MINIMUM = '0.1.3' // KiteRecall refuses an older kitetab and asks an older running relay to stop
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
    relayPort = 9223, // the package installers' default port
    exec = (command, args, options = {}) => childProcess.spawnSync(command, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, ...options }) } = deps
  const win = platform === 'win32', mac = platform === 'darwin'
  const prefix = path.join(home, '.bellteam', 'products')
  const modules = win ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules')
  const childEnv = { ...env, [win ? 'Path' : 'PATH']: path.dirname(execPath) + path.delimiter + (env.PATH || env.Path || '') }
  const run = (command, args, options) => exec(command, args, { env: childEnv, ...options })
  const ok = result => Boolean(result) && result.status === 0
  const read = file => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
  const json = text => { try { return JSON.parse(text) } catch { return null } }
  const installed = name => json(read(path.join(modules, name, 'package.json')))?.version ?? null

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
    if (Number(nodeVersion.split('.')[0]) < 22) { const old = { state: 'failed', reason: 'NODE_TOO_OLD' }; return { kitetab: old, agentDesktop: old, kiterecall: await kiterecall() } }
    const install = (name, pin) => {
      if (installed(name) === pin) return { changed: false, ok: true }
      const args = ['install', '-g', '--prefix', prefix, `${name}@${pin}`]
      const result = win ? run(execPath, [path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...args], { timeout: INSTALL_MS }) : run('npm', args, { timeout: INSTALL_MS })
      return { changed: true, ok: ok(result) && installed(name) === pin }
    }
    // KiteRecall last: it links to the kitetab copy installed just before.
    const relay = await kitetab(install), desktop = agentDesktop(install)
    return { kitetab: relay, agentDesktop: desktop, kiterecall: await kiterecall() }
  } finally { fs.rmSync(lock, { force: true }) }

  async function kitetab(install) {
    const done = install('kitetab', pins.kitetab)
    const version = installed('kitetab')
    if (!done.ok) return { state: 'failed', reason: 'NPM_INSTALL_FAILED', ...(version ? { version } : {}) }
    const dir = path.join(modules, 'kitetab'), cli = path.join(dir, 'bin', 'kitetab.mjs')
    const base = { version, command: execPath, args: [cli, 'mcp'] }
    if (String(run(execPath, [cli, '--version']).stdout ?? '').trim() !== pins.kitetab) return { state: 'failed', reason: 'NPM_INSTALL_FAILED', version }
    const endpointFile = env.KITETAB_STATE_FILE || path.join(home, '.config', 'kitetab', 'endpoint')
    const endpoint = () => json(read(endpointFile))
    const port = () => { try { return Number(new URL(endpoint().url).port) } catch { return 0 } }
    const service = serviceOf(dir)
    // 0 (any free port) cannot be taken. A port our relay answers on is not taken either.
    const taken = async number => number > 0 && await listens(number) && !await relayAnswers(endpoint())
    const wanted = env.KITETAB_PORT ? Number(env.KITETAB_PORT) : relayPort
    const macService = busy => ({ state: 'needs-person', reason: 'KITETAB_MACOS_SERVICE', installer: `${busy ? 'KITETAB_PORT=0 ' : ''}sh '${path.join(dir, 'deploy', 'macos', 'install.sh')}'`, ...base })
    const serviceFailed = { state: 'failed', reason: 'KITETAB_SERVICE_FAILED', ...base }
    let found = service.find()
    // A relay a person runs by hand is used as it is; anything else on the port would leave a new service crash-looping.
    const byHand = !found && await relayAnswers(endpoint())
    if (!found && !byHand) {
      const busy = await taken(wanted)
      if (mac) return macService(busy)
      if (!service.install(busy ? { KITETAB_PORT: '0' } : {})) return serviceFailed
      found = service.find()
    }
    // Only a service that runs our copy is ever started, restarted or rewritten.
    const mine = found?.ours && found.enabled
    let moved = false
    if (mine && !found.running) {
      if (await taken(found.port)) {
        if (mac) return macService(true)
        if (!service.install({ KITETAB_PORT: '0' })) return serviceFailed
        moved = true
      } else service.start()
    } else if (found?.ours && found.running && (done.changed || (endpoint()?.version && endpoint().version !== pins.kitetab)) && port() && !connected(port())) service.restart()
    // A relay just (re)started writes its endpoint file a moment later.
    const answers = async () => {
      for (let attempt = 0; attempt < 10; attempt++) {
        if (await relayAnswers(endpoint())) return true
        await new Promise(resolve => setTimeout(resolve, deps.waitMs ?? 500))
      }
      return false
    }
    let answered = await answers()
    // Another program took our fixed port. `running` is not asked: a crash-looping service shows it while it retries.
    if (!answered && mine && !moved && await taken(found.port)) {
      if (mac) return macService(true)
      if (!service.install({ KITETAB_PORT: '0' })) return serviceFailed
      answered = await answers()
    }
    if (!answered) return { state: 'failed', reason: 'KITETAB_RELAY_NOT_RUNNING', ...base }
    if (!await debugging()) return { state: 'needs-person', reason: 'CHROME_REMOTE_DEBUGGING', ...base }
    return { state: 'ready', note: 'ALLOW_ON_FIRST_USE', ...base }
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

  function sessionLauncher(binary) {
    const file = path.join(prefix, 'agent-desktop-session')
    fs.writeFileSync(`${file}.tmp`, `${SESSION}exec '${binary.replace(/'/g, "'\\''")}' "$@"\n`)
    fs.chmodSync(`${file}.tmp`, 0o755)
    fs.renameSync(`${file}.tmp`, file)
    return file
  }

  async function debugging() {
    const chrome = env.KITETAB_CHROME_DIR || (mac ? path.join(home, 'Library', 'Application Support', 'Google', 'Chrome') : win ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data') : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'google-chrome'))
    const port = Number(String(read(path.join(chrome, 'DevToolsActivePort')) ?? '').split(/\r?\n/)[0])
    return Boolean(port) && listens(port)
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

  async function kiterecall() {
    const seat = seatPath().split(path.delimiter)
    const local = path.join(home, '.local', 'bin')
    const uv = onPath('uv', [...seat, local, '/opt/homebrew/bin', '/usr/local/bin'])
    if (!uv) return { state: 'needs-person', reason: 'UV_MISSING', note: 'TYPESAFE' }
    const failed = { state: 'failed', reason: 'KITERECALL_INSTALL_FAILED' }
    const uvBin = String(run(uv, ['tool', 'dir', '--bin']).stdout ?? '').trim()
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
    if (!kitetabFile) {
      const mine = win ? path.join(prefix, 'kitetab.cmd') : path.join(prefix, 'bin', 'kitetab')
      const link = path.join(uvBin, win ? 'kitetab.cmd' : 'kitetab')
      if (!fs.existsSync(mine)) return { ...failed, reason: 'NPM_INSTALL_FAILED' }
      if (!fs.existsSync(link)) if (win) fs.writeFileSync(link, `@call "${mine}" %*\r\n`); else { fs.rmSync(link, { force: true }); fs.symlinkSync(mine, link) }
      kitetabFile = onPath('kitetab', seat)
    }
    if (onPath('kiterecall', seat) === null || !kitetabFile) return person('KITERECALL_PATH', 'uv tool update-shell')
    const kitetabVersion = String((win ? run('cmd', ['/d', '/c', kitetabFile, '--version']) : run(kitetabFile, ['--version'])).stdout ?? '').trim()
    if (!/^\d+\.\d+\.\d+/.test(kitetabVersion) || older(kitetabVersion, RELAY_MINIMUM)) return person('KITETAB_OLD', 'npm install -g kitetab@latest')
    // KiteRecall would ask a relay older than that to stop; a person's running relay is never stopped on our behalf.
    const endpoint = json(read(env.KITETAB_STATE_FILE || path.join(home, '.config', 'kitetab', 'endpoint')))
    if (endpoint?.url && (!endpoint.proofKey || older(endpoint.version, RELAY_MINIMUM)) && await relayAnswers(endpoint)) return person('KITETAB_OLD', 'npm install -g kitetab@latest')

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
    if (!await debugging()) return person('CHROME_REMOTE_DEBUGGING')
    return { state: 'ready', ...base }
  }

  // A unit, task or key written before 0.2.1 names no port: the relay's 9223.
  function fixedPort(written) { const digits = /\d+/.exec(written ?? '')?.[0]; return digits === undefined ? relayPort : Number(digits) }

  function serviceOf(dir) {
    const relay = path.join(dir, 'relay.mjs')
    if (mac) {
      const label = 'dev.kitepon.kitetab', plist = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`), target = `gui/${process.getuid?.() ?? 501}/${label}`
      return {
        find() {
          const text = read(plist)
          if (text === null) return null
          const printed = run('launchctl', ['print', target])
          // The installer keeps the port in the forced command of its loopback key (the plist has none).
          const keys = read(path.join(home, '.ssh', 'authorized_keys')) ?? ''
          const forced = /^.*command="([^"]*)".* kitetab-loopback$/m.exec(keys)?.[1] ?? ''
          return { ours: text.includes(dir), enabled: ok(printed), running: /state = running/.test(printed.stdout ?? ''), port: fixedPort(forced.match(/'[^']*'/g)?.[3]) }
        },
        install: () => false,
        start: () => run('launchctl', ['kickstart', target]),
        restart: () => run('launchctl', ['kickstart', '-k', target])
      }
    }
    if (win) {
      const ps = (args, options) => run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], options)
      const stopRelay = `Stop-ScheduledTask -TaskName kitetab -ErrorAction SilentlyContinue; Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${relay.replace(/'/g, "''")}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`
      return {
        find() {
          const task = json(ps(['-Command', "$t = Get-ScheduledTask -TaskName kitetab -ErrorAction SilentlyContinue; if ($t) { @{ args = [string]$t.Actions[0].Arguments; state = [string]$t.State; enabled = [bool]$t.Settings.Enabled } | ConvertTo-Json -Compress }"]).stdout)
          return task ? { ours: task.args.includes(dir), enabled: task.enabled, running: task.state === 'Running', port: fixedPort(/--port \S+/.exec(task.args)?.[0]) } : null
        },
        install: extra => ok(ps(['-File', path.join(dir, 'deploy', 'windows', 'register-task.ps1')], { timeout: 120_000, env: { ...childEnv, ...extra } })),
        start: () => ps(['-Command', 'Start-ScheduledTask -TaskName kitetab']),
        restart: () => ps(['-Command', `${stopRelay}; Start-ScheduledTask -TaskName kitetab`])
      }
    }
    const unit = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user', 'kitetab.service')
    const systemctl = (...args) => run('systemctl', ['--user', ...args])
    return {
      find() {
        const text = read(unit)
        return text === null ? null : { ours: text.includes(dir), enabled: ok(systemctl('is-enabled', 'kitetab')), running: ok(systemctl('is-active', 'kitetab')), port: fixedPort(/--port \S+/.exec(text)?.[0]) }
      },
      install: extra => ok(run('sh', [path.join(dir, 'deploy', 'linux', 'install.sh')], { env: { ...childEnv, ...extra } })),
      start: () => systemctl('start', 'kitetab'),
      restart: () => systemctl('restart', 'kitetab')
    }
  }

  // Unknown counts as connected: a restart would close other seats' connections.
  function connected(port) {
    if (win) { const out = run('netstat', ['-ano', '-p', 'tcp']); return !ok(out) || out.stdout.split('\n').some(line => { const f = line.trim().split(/\s+/); return f[1] === `127.0.0.1:${port}` && f[3] === 'ESTABLISHED' }) }
    if (mac) { const out = run('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:ESTABLISHED']); return Boolean(String(out.stdout ?? '').trim()) || (out.status !== 0 && out.status !== 1) }
    const out = run('ss', ['-Htn', 'state', 'established', `( sport = :${port} )`])
    return !ok(out) || Boolean(out.stdout.trim())
  }
}

function listens(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const end = answer => { socket.destroy(); resolve(answer) }
    socket.setTimeout(2000, () => end(false))
    socket.once('connect', () => end(true))
    socket.once('error', () => end(false))
  })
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

if (module.id === '[stdin]') upkeep({ kitetab: process.argv[2], agentDesktop: process.argv[3] })
  .then(answer => process.stdout.write(JSON.stringify(answer) + '\n'), () => process.exit(1))
else module.exports = { upkeep, relayAnswers }
