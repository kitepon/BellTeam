#!/usr/bin/env python3
"""Socket relay of the authentication module. Runs as the seat uid (1000), because only that uid can read a seat's cwd
and can own the main-server user's host.sock. It frames one request line per connection, adds the peer's identity,
asks the body over one unix socket and returns the body's one reply line unchanged. It holds no policy and no secret."""
import hashlib, json, os, signal, socket, stat, struct, sys, threading, time, uuid

DIR = os.environ.get("AUTH_RELAY_DIR", "/srv/bellteam/shared/tools/auth-mediation")
BODY = os.environ.get("AUTH_RELAY_BODY", "/srv/bellteam/state/auth-mediation-relay.sock")
SEAT_UID = int(os.environ.get("AUTH_RELAY_SEAT_UID", "1000"))
READ_SECONDS, BODY_SECONDS = 10, 45
HTTP_ANSWER_SECONDS = 3600  # op http waits this long for the answer: no fixed total deadline (src/auth-mediation-protocol.mjs HTTP_ANSWER_SECONDS, a test keeps them equal)
# One ceiling per in-memory read of a line: it protects this relay from out-of-memory (INC-OOM 2026-11-10; Trony ruling 2026-12-19, "Image path guards"). The same number as
# src/auth-mediation-protocol.mjs HTTP_LINE_CEILING (a test keeps them equal): the Owner-ruled message ceiling (100 MiB image as base64 + 4 MiB JSON) as base64 plus 1 MiB.
# A line over it is refused for that request alone ("The request is too large."); the relay keeps serving.
MAX_REQUEST = MAX_REPLY = -(-(-(-(100 << 20) // 3) * 4 + (4 << 20)) // 3) * 4 + (1 << 20)
# Caller-socket request-line admission (README "Caller request-line admission", SEC-342): the same numbers as src/auth-mediation-protocol.mjs (a test keeps them equal).
CALLER_LINE_COST = 64 << 10
CALLER_LINE_BUDGET = 2 * MAX_REQUEST + 64 * CALLER_LINE_COST  # request bytes one caller may hold at once
CALLER_LINE_IDLE, CALLER_LINE_BASE, CALLER_LINE_MIN_RATE, CALLER_MAX_DRAINING = 10, 30, 256 << 10, 16
SOCKETS = (("container-socket", "container.sock", 0o666), ("host-socket", "host.sock", 0o600))
# Legacy caller sockets: callers/<name>/<name>.sock, and whoever can open one is that caller. This list only shrinks (a test holds it to the 2026-12-25 snapshot):
# a new caller is a protected folder the body serves (src/auth-mediation-caller-sockets.mjs), never a relay socket.
CALLERS = ("mmobank", "auctionbot", "reminderbot-public", "yuihome", "forklore-web", "forklore-mcp", "ip-mcp", "call-bridge", "x-article-mcp", "bingo", "bellteam-push", "bughub", "approval-box", "books", "bellteam-body", "moomoo-live", "moomoo-japan", "moomoo-manual", "repopeek-mcp", "repopatch-mcp", "bellteam-mcp", "odelic-bridge")
# A caller whose socket only its own service account may open: socket 0660 and the folder is NOT re-chmodded (the host prepares it once: group = the service group, setgid, 0750;
# a socket made there inherits that group). Unprepared, the folder is 0750 owned by the relay's uid: only that uid can open it.
RESTRICTED = {"bellteam-push": 0o660, "bellteam-body": 0o660, "moomoo-live": 0o660, "moomoo-japan": 0o660, "moomoo-manual": 0o660}  # moomoo-*: the OpenD unlock run, one socket per worker container (host prepares each folder: group = the worker's service group)


# Open run streams are capped at 8 (not on the http image path; each holds a module child stream slot).
MAX_STREAMS = 8
streams = threading.BoundedSemaphore(MAX_STREAMS)


class TooLong(ValueError):
    pass


class Busy(ValueError):
    def __init__(self, complete=False):
        super().__init__("busy")
        self.complete = complete


ledger = threading.Lock()
held, draining = {}, {}  # per caller: request bytes held, refused connections still being drained


class Charge:
    """What one connection holds of its caller's budget."""

    def __init__(self, unit):
        self.unit, self.size = unit, 0

    def grow(self, size):
        with ledger:
            more = max(size, CALLER_LINE_COST) - self.size
            if more <= 0:
                return True
            used = held.get(self.unit, 0)
            if used + more > CALLER_LINE_BUDGET:
                return False
            held[self.unit] = used + more
            self.size += more
            return True

    def release(self):
        with ledger:
            if self.size:
                held[self.unit] -= self.size
                self.size = 0


def read_line(conn, limit, seconds, charge=None):
    line, size, started = bytearray(), 0, time.monotonic()  # one growing buffer: a trickled line holds no object per chunk
    while True:  # only the new chunk is scanned: re-joining per chunk is quadratic
        wait = seconds  # idle timeout: no bytes for this long ends the read; a big line on a slow link is not cut
        if charge:  # a caller socket also has a total deadline that grows with the bytes received
            left = started + CALLER_LINE_BASE + size / CALLER_LINE_MIN_RATE - time.monotonic()
            if left <= 0:
                raise ValueError("slow")
            wait = min(seconds, left)
        conn.settimeout(wait)
        chunk = conn.recv(65536)
        if not chunk:
            raise ValueError("closed")
        size += len(chunk)
        if size > limit:
            raise TooLong()
        end = chunk.find(b"\n")
        if charge and not charge.grow(size):
            raise Busy(end >= 0)
        line += chunk if end < 0 else chunk[:end]
        if end >= 0:
            return line


def drain(conn):
    try:
        conn.shutdown(socket.SHUT_WR)
        conn.settimeout(1)
        for _ in range(64):
            if not conn.recv(65536):
                break
    except OSError:
        pass


def reply(conn, obj):
    conn.sendall(json.dumps(obj).encode() + b"\n")


def refuse(conn, unit, error, complete=False):
    """Answers a refused caller. At most CALLER_MAX_DRAINING refused connections per caller are read on (bytes dropped) so it can read the answer; past that, closed at once."""
    try:
        reply(conn, {"outcome": "error", "error": error})
    except OSError:
        return
    with ledger:
        if complete or draining.get(unit, 0) >= CALLER_MAX_DRAINING:
            return
        draining[unit] = draining.get(unit, 0) + 1
    try:
        conn.shutdown(socket.SHUT_WR)
        until = time.monotonic() + CALLER_LINE_IDLE
        while (left := until - time.monotonic()) > 0:
            conn.settimeout(left)
            chunk = conn.recv(65536)
            if not chunk or b"\n" in chunk:
                break
    except OSError:
        pass
    finally:
        with ledger:
            draining[unit] -= 1


def peer_of(conn):
    pid, uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    return uid, os.readlink(f"/proc/{pid}/cwd"), pid  # shortcut: pid can be reused between accept and readlink (same as the old broker); upgrade with pidfd


def program_of(pid):
    """The peer's program: argv[1] of 'interpreter /abs/script', its sha256, and whether no seat can edit it (the file and every folder above it are
    owned by someone else than the seat uid and are not group/other-writable). None when the peer is not that shape.
    shortcut: argv is the peer's own to rewrite and seats share uid 1000; upgrade with the module's own uid."""
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            argv = f.read().split(b"\0")
        path = os.path.realpath(argv[1].decode()) if len(argv) > 2 and argv[1].startswith(b"/") else None
        if not path:
            return None
        sealed, here = True, path
        while True:
            st = os.stat(here)
            sealed = sealed and st.st_uid != SEAT_UID and not st.st_mode & 0o022
            if here == "/":
                break
            here = os.path.dirname(here)
        with open(path, "rb") as f:
            return {"path": path, "sha256": hashlib.sha256(f.read()).hexdigest(), "sealed": sealed}
    except (OSError, UnicodeDecodeError):
        return None


def pump(src, dst):
    """Copies bytes until src ends, then tells dst there is no more (write side shut). Used both ways of a run's stream."""
    try:
        while True:
            chunk = src.recv(65536)
            if not chunk:
                break
            dst.sendall(chunk)
    except OSError:
        pass
    try:
        dst.shutdown(socket.SHUT_WR)
    except OSError:
        pass


def open_run_listener():
    """A one-shot socket the module child joins (it runs as another uid): mode 0666 in a 0711 folder, a random name nobody can list."""
    folder = os.path.join(DIR, "runs")
    os.makedirs(folder, mode=0o711, exist_ok=True)
    os.chmod(folder, 0o711)
    path = os.path.join(folder, str(uuid.uuid4()) + ".sock")
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(path)
    os.chmod(path, 0o666)
    s.listen(1)
    return s, path


def handle(conn, via, unit=None):
    with conn:
        charge = Charge(unit) if unit else None
        try:
            serve_line(conn, via, unit, charge)
        finally:
            if charge:
                charge.release()


def serve_line(conn, via, unit, charge):
    busy = "The module is busy; try again."
    try:
        if charge and not charge.grow(0):
            return refuse(conn, unit, busy)
        request = json.loads(read_line(conn, MAX_REQUEST, CALLER_LINE_IDLE if charge else READ_SECONDS, charge))
        if not isinstance(request, dict):
            raise ValueError("not an object")
    except Busy as e:
        charge.release()  # before the refusal is drained
        return refuse(conn, unit, busy, e.complete)
    except TooLong:
        if charge:
            charge.release()
            return refuse(conn, unit, "The request is too large.")
        reply(conn, {"outcome": "error", "error": "The request is too large."})
        drain(conn)  # read and drop what the client still sends, so closing does not reset the connection before it reads the answer
        return
    except (ValueError, OSError):
        return reply(conn, {"outcome": "error", "error": "Bad request."})
    peer = None
    if via == "container-socket":
        try:
            uid, cwd, pid = peer_of(conn)
        except OSError:
            uid, cwd, pid = -1, "", 0
        if uid != SEAT_UID or not cwd.startswith("/"):
            return reply(conn, {"outcome": "unknown-caller", "error": "The caller is not registered."})
        peer = {"uid": uid, "cwd": cwd}
        if request.get("op") == "admin":
            peer["program"] = program_of(pid)
    listener = path = None
    held_stream = False
    try:
        answer_seconds = HTTP_ANSWER_SECONDS if request.get("op") == "http" else BODY_SECONDS
        body = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        body.settimeout(answer_seconds)
        for wait in range(50):  # a full queue on the body socket answers EAGAIN at once on a socket with a timeout (same as the client's ask()); wait up to 5 s
            try:
                body.connect(BODY)
                break
            except BlockingIOError:
                if wait == 49:
                    raise
                time.sleep(0.1)
        with body:
            frame = {"via": via, "peer": peer, "request": request}
            if unit:
                frame["unit"] = unit  # the caller socket's own path: its identity
            if request.get("op") in ("run", "http-stream"):
                if not streams.acquire(blocking=False):
                    return reply(conn, {"outcome": "error", "error": "The module is busy; try again."})
                held_stream = True
                listener, path = open_run_listener()  # the module child joins this socket; the client's line cannot name it
                frame["stream"] = path
            body.sendall(json.dumps(frame).encode() + b"\n")
            line = read_line(body, MAX_REPLY, answer_seconds)
        request = frame = None  # answered: the request is no longer held
        if charge:
            charge.release()
        conn.sendall(line + b"\n")
        if listener and json.loads(line).get("outcome") == "granted":
            listener.settimeout(10)
            other, _ = listener.accept()
            other.settimeout(None)
            conn.settimeout(None)
            up = threading.Thread(target=pump, args=(conn, other), daemon=True)
            up.start()
            pump(other, conn)  # until the module ends the run
            other.close()
    except (OSError, ValueError) as e:
        reply(conn, {"outcome": "error", "error": f"The authentication module is not running ({type(e).__name__}: {e})."})  # the reason (closed, timed out, refused) shows in the caller's log
    finally:
        if held_stream:
            streams.release()
        if listener:
            listener.close()
            try:
                os.unlink(path)
            except OSError:
                pass


def bind(path, mode):
    if os.path.exists(path):
        os.unlink(path)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(path)
    os.chmod(path, mode)
    s.listen(128)  # a burst of ssh clients (a monitor run opens dozens at once) must not overflow the queue
    return s


def drop_retired(folder):
    """Unlinks the socket a removed caller left behind: nobody listens, but a permission probe would still call it writable."""
    try:
        entries = os.listdir(folder)
    except FileNotFoundError:
        return
    for name in entries:
        if name in CALLERS:
            continue
        path = os.path.join(folder, name, name + ".sock")
        try:
            st = os.lstat(path)
            if stat.S_ISSOCK(st.st_mode) and st.st_uid == os.getuid():
                os.unlink(path)
        except FileNotFoundError:
            pass
        except OSError as e:  # one leftover must not keep the relay from starting
            print(f"auth-mediation relay: could not remove {path}: {e}", file=sys.stderr, flush=True)


def serve(s, via, unit=None):
    while True:
        conn, _ = s.accept()
        try:
            threading.Thread(target=handle, args=(conn, via, unit), daemon=True).start()
        except RuntimeError as e:  # no thread for this one connection: it is closed and the socket keeps accepting
            print(f"auth-mediation relay: no thread: {e}", file=sys.stderr, flush=True)
            conn.close()


def main():
    os.umask(0o077)
    os.makedirs(DIR, mode=0o711, exist_ok=True)
    os.chmod(DIR, 0o711)
    # run-sockets: where a run item that asks for it (run_socket_dir) puts its service socket so the host can reach it; the child makes its own sub-folder here (sticky, like /tmp)
    os.makedirs(os.path.join(DIR, "run-sockets"), mode=0o1777, exist_ok=True)
    os.chmod(os.path.join(DIR, "run-sockets"), 0o1777)
    # runs: the per-run stream sockets (open_run_listener); made at start too, because the run host unit binds this folder and a fresh install has none until the first run (Centi's lab finding)
    os.makedirs(os.path.join(DIR, "runs"), mode=0o711, exist_ok=True)
    os.chmod(os.path.join(DIR, "runs"), 0o711)
    paths = [os.path.join(DIR, name) for _, name, _ in SOCKETS]
    callers = [os.path.join(DIR, "callers", name, name + ".sock") for name in CALLERS]
    for name, path in zip(CALLERS, callers):  # folders 0755 (a container mounts the caller's folder, so the socket survives a relay restart)
        folder = os.path.dirname(path)
        os.makedirs(folder, mode=0o750 if name in RESTRICTED else 0o755, exist_ok=True)
        os.chmod(os.path.dirname(folder), 0o755)
        if name not in RESTRICTED:
            os.chmod(folder, 0o755)
    paths += callers
    drop_retired(os.path.join(DIR, "callers"))

    def stop(*_):
        for p in paths:
            try:
                os.unlink(p)
            except OSError:
                pass
        os._exit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    # bind every socket before "ready": a caller that waits for the line must find all of them (binding inside the threads raced it)
    for (via, _, mode), path in zip(SOCKETS, paths):
        threading.Thread(target=serve, args=(bind(path, mode), via), daemon=True).start()
    for name, path in zip(CALLERS, callers):
        threading.Thread(target=serve, args=(bind(path, RESTRICTED.get(name, 0o666)), "caller-socket", path), daemon=True).start()
    print("auth-mediation relay ready", flush=True)
    signal.pause()


if __name__ == "__main__":
    main()
