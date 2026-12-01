import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const RELAY = new URL('../scripts/auth-mediation/relay.py', import.meta.url).pathname

// The relay's uid is every seat's uid. A guarded caller (folder given to another group by the host) must refuse that uid at the kernel; a folder still in the relay's own group keeps today's modes.
// Run as a non-root user: root bypasses file modes.
test('guarded caller socket: owner class gets nothing, so the relay uid (every seat) is refused; an unprepared folder keeps the old modes; a restart replaces the socket', { skip: process.getuid() === 0 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'guarded-'))
  const script = [
    'import importlib.machinery as m, importlib.util as u, os, socket, stat, sys, threading, time',
    'spec = m.SourceFileLoader("relay", sys.argv[1]); mod = u.module_from_spec(u.spec_from_loader("relay", spec)); spec.exec_module(mod)',
    'base = sys.argv[2]',
    'def mk(name): d = os.path.join(base, name); os.makedirs(d, mode=0o750); os.chmod(d, 0o2750); return os.path.join(d, name + ".sock")',
    'def start(path, mode=0o660): threading.Thread(target=mod.serve, args=("caller-socket", path, mode, path), daemon=True).start(); time.sleep(0.3)',
    'def connect(path):',
    '    s = socket.socket(socket.AF_UNIX); s.settimeout(2)',
    '    try: s.connect(path); return "connected"',
    '    except PermissionError: return "EACCES"',
    '    finally: s.close()',
    'mode = lambda p: stat.S_IMODE(os.stat(p).st_mode)',
    'def peek(p):  # the owner cannot even stat inside a guarded folder: open it for a moment, as the relay does',
    '    d = os.path.dirname(p); was = mode(d); os.chmod(d, 0o2700); m = mode(p); ino = os.stat(p).st_ino; os.chmod(d, was); return oct(m), oct(was), ino',
    'out = {}',
    '# unprepared: folder group == the relay group -> today\'s behaviour',
    'plain = mk("moomoo-live"); start(plain); out["plain"] = [oct(mode(plain)), oct(mode(os.path.dirname(plain))), connect(plain)]',
    '# prepared: the host gave the folder another group (simulated: the relay believes its own gid is a different one)',
    'real = os.getgid(); mod.os.getgid = lambda: real + 1',
    'guarded = mk("moomoo-japan"); start(guarded); c = connect(guarded); p1 = peek(guarded); out["guarded"] = [p1[0], p1[1], c]',
    'first = p1[2]',
    'start(guarded); c = connect(guarded); p2 = peek(guarded); out["restart"] = [p2[0], p2[1], c, p2[2] != first]',
    'books = mk("books"); start(books); c = connect(books); out["books"] = [peek(books)[0], c]',
    'other = mk("mmobank"); start(other, 0o666); out["other"] = [oct(mode(other)), connect(other)]',
    'import json; print(json.dumps(out), file=sys.__stdout__)',
  ].join('\n')
  const r = spawnSync('python3', ['-I', '-c', script, RELAY, dir], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1))
  assert.deepEqual(out.plain, ['0o660', '0o2750', 'connected']) // unchanged until the host prepares the group
  assert.deepEqual(out.guarded, ['0o60', '0o2070', 'EACCES']) // the relay uid itself is refused
  assert.deepEqual(out.restart, ['0o60', '0o2070', 'EACCES', true]) // a restart opens the folder, replaces the socket, closes it again
  assert.deepEqual(out.books, ['0o60', 'EACCES'])
  assert.deepEqual(out.other, ['0o666', 'connected']) // a caller outside the guarded list is untouched
})
