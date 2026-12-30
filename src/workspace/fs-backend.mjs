import { fileURLToPath } from 'node:url'
import { runWorkspaceWorkerOp } from './fs-worker.mjs'

const WORKER_PATH = fileURLToPath(new URL('./fs-worker.mjs', import.meta.url))

// Remote Python helper for SSH-connected remote terminals (macOS / Linux / Windows with python3).
const REMOTE_PY_SCRIPT = `
import base64, hashlib, json, os, subprocess, sys, uuid
req = json.loads(sys.stdin.buffer.read().decode("utf-8") or "{}")
op, p = req.get("op"), req.get("payload") or {}
def err(code, status, msg, **extra):
    print(json.dumps({"ok": False, "error": {"code": code, "status": status, "message": msg, **extra}}))
    sys.exit(2)
try:
    if op == "tree":
        target = os.path.abspath(p["path"])
        if not os.path.isdir(target): err("WORKSPACE_NOT_FOUND", 404, "Directory not found")
        names = os.listdir(target)
        if not p.get("showHidden", True): names = [n for n in names if not n.startswith(".")]
        items = []
        for n in names[:500]:
            fp = os.path.join(target, n)
            st = os.lstat(fp)
            t = "symlink" if os.path.islink(fp) else ("dir" if os.path.isdir(fp) else "file")
            items.append({"name": n, "path": fp, "type": t, "size": st.st_size if t == "file" else 0, "mtimeMs": int(st.st_mtime * 1000)})
        items.sort(key=lambda x: (0 if x["type"] == "dir" else 1, x["name"]))
        print(json.dumps({"ok": True, "data": {"path": target, "items": items, "truncated": len(names) > 500}}))
    elif op == "read":
        target = os.path.abspath(p["path"])
        if not os.path.isfile(target): err("WORKSPACE_NOT_FOUND", 404, "File not found")
        raw = open(target, "rb").read(8 * 1024 * 1024 + 1)
        if len(raw) > 8 * 1024 * 1024: err("FILE_TOO_LARGE", 413, "File exceeds 8 MiB")
        etag = "sha256:" + hashlib.sha256(raw).hexdigest()
        is_bin = b"\\x00" in raw[:8192]
        st = os.stat(target)
        print(json.dumps({"ok": True, "data": {"path": target, "content": None if is_bin else raw.decode("utf-8", "replace"), "encoding": "binary" if is_bin else "utf8", "mime": "text/plain; charset=utf-8", "size": len(raw), "etag": etag, "isBinary": is_bin, "mtimeMs": int(st.st_mtime * 1000)}}))
    elif op == "write":
        target = os.path.abspath(p["path"])
        out = p["content"].encode("utf-8")
        cur_etag = None
        mode = None
        if os.path.exists(target):
            mode = os.stat(target).st_mode & 0o777
            old = open(target, "rb").read()
            cur_etag = "sha256:" + hashlib.sha256(old).hexdigest()
        exp = p.get("expectedEtag", "__skip__")
        if not p.get("force") and exp != "__skip__" and exp != cur_etag:
            err("FILE_MODIFIED", 409, "File modified concurrently", currentEtag=cur_etag)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        tmp = os.path.join(os.path.dirname(target), f".bellteam-ws-{uuid.uuid4().hex}.tmp")
        with open(tmp, "wb") as f: f.write(out)
        if mode is not None: os.chmod(tmp, mode)
        os.replace(tmp, target)
        st = os.stat(target)
        print(json.dumps({"ok": True, "data": {"ok": True, "path": target, "size": len(out), "etag": "sha256:" + hashlib.sha256(out).hexdigest(), "mtimeMs": int(st.st_mtime * 1000)}}))
    else:
        err("REMOTE_OP_UNSUPPORTED", 501, f"Operation {op} is not yet supported on remote SSH seat")
except SystemExit:
    raise
except Exception as e:
    err("WORKSPACE_REMOTE_FAILED", 500, str(e))
`.trim()

function unwrapWorkerOutput(stdout) {
  const line = String(stdout ?? '').trim().split('\n').pop()
  let parsed
  try { parsed = JSON.parse(line) }
  catch { throw Object.assign(new Error('Invalid workspace worker response'), { code: 'WORKSPACE_WORKER_INVALID', status: 502 }) }
  if (parsed?.ok) return parsed.data
  const e = parsed?.error ?? {}
  throw Object.assign(new Error(e.message ?? e.code ?? 'Workspace worker error'), {
    code: e.code ?? 'WORKSPACE_FAILED',
    status: e.status ?? 500,
    ...(e.currentEtag !== undefined ? { currentEtag: e.currentEtag } : {}),
    ...(e.currentContent !== undefined ? { currentContent: e.currentContent } : {}),
  })
}

export function createWorkspaceBackend({ bots, seatRun = null, terminals = () => null } = {}) {
  async function resolveBot(botId) {
    await bots?.refresh?.()
    if (!botId) {
      const first = bots ? [...bots.values()][0] : null
      if (!first) throw Object.assign(new Error('No bot available'), { code: 'BOT_NOT_FOUND', status: 404 })
      return first
    }
    const bot = bots?.get(botId)
    if (!bot) throw Object.assign(new Error(`Bot not found: ${botId}`), { code: 'BOT_NOT_FOUND', status: 404 })
    return bot
  }

  function botDefaultRoot(bot) {
    return bot?.projectRoot || bot?.project || '/srv/bellteam'
  }

  // signal stops a local seat process (its whole group, rg included) or the in-process op; a remote run finishes on its own.
  async function execute(bot, op, payload = {}, { signal } = {}) {
    if (bot?.terminalId) {
      const termService = typeof terminals === 'function' ? terminals() : terminals
      if (!termService?.connection?.runOnTerminalStdin) {
        throw Object.assign(new Error('Remote terminal service unavailable'), { code: 'TERMINAL_UNAVAILABLE', status: 503 })
      }
      // shortcut: terminals caps the answer at 1 MiB and refuses Windows; a larger cap and Windows are terminals' port to add.
      const res = await termService.connection.runOnTerminalStdin({
        botId: bot.id,
        terminalId: bot.terminalId,
        cwd: bot.projectRoot,
        command: 'python3',
        args: ['-c', REMOTE_PY_SCRIPT],
        stdin: JSON.stringify({ op, payload }),
        timeoutMs: 20_000,
      }).catch(error => {
        // terminals throws a fixed code without an HTTP status
        throw Object.assign(error, { status: { TERMINAL_OS_UNSUPPORTED: 501, OUTPUT_TOO_LARGE: 413 }[error.code] ?? 503 })
      })
      return unwrapWorkerOutput(res.stdout)
    }
    if (seatRun) {
      const res = await seatRun(process.execPath, [WORKER_PATH, op], {
        input: JSON.stringify(payload),
        acceptNonzero: true,
        signal,
        maxBuffer: 24 * 1024 * 1024,
      })
      return unwrapWorkerOutput(res.stdout)
    }
    return runWorkspaceWorkerOp(op, payload, { signal })
  }

  return {
    resolveBot,
    botDefaultRoot,
    execute,
  }
}
