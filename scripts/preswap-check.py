#!/usr/bin/python3
"""The check before an internal production swap (AGENTS.md "本番と反映"), as one call:
(a) the new Body starts with the module releases production holds now,
(b) one message to a real seat gets its reply,
(c) one swap, Body then modules, can be rolled back the way production rolls back: Body first, then modules.

  preswap-check.py export <state-volume> <body-image>
      On the production host. Writes a tar of the adoption records and of the releases they name to stdout.
  preswap-check.py run --dir <install dir> --new-image <repo@sha256:...> --harness <name> [--state <tar>] [--modules a,b]
      On the host of a test install that runs production's current Body and is signed in to the harness.
      Prints one line per step with its seconds and exits 0 only if every step passed.
"""
import argparse, json, os, re, secrets, subprocess, sys, tarfile, time, urllib.error, urllib.request, uuid

# src/update-module-executor.mjs "terminal": an operation ends in one of these and in no other phase.
TERMINAL = ('completed', 'failed', 'unknown')
# Production's module order, for the swap and for the rollback after the Body is back (Trony, 2027-01-01); modules not named follow.
# usage is not adopted before a swap is accepted and returns with the Body. Which rows are modules is the new image's own table:
# runtime components and the browser container are rows of the update list too, and a swap plan for them is refused.
MODULES = "import('/app/src/update-center-contract.mjs').then(module => console.log(module.updateComponents.map(([id]) => id).join(',')))"
ORDER = ('members', 'web-gateway', 'conversation', 'execution', 'diagnostics', 'auth-mediation', 'lattice', 'approval-box-extension')
# Runs as root inside the Body image, so the records (0600, uid 1001) and releases (root, 0555) keep owner and mode.
PACK = r'''
import glob, json, os, sys, tarfile
os.chdir('/v')
with tarfile.open(fileobj=sys.stdout.buffer, mode='w|') as tar:
    for record in sorted(glob.glob('state/*-release.json')):
        tar.add(record)
        ids = json.load(open(record))
        name = os.path.basename(record)[:-len('-release.json')]
        for key in ('currentVersionId', 'previousVersionId'):
            # memory runs from memory-code/<id>; the others from <component>/releases/<id>.
            for release in ('%s/releases/%s' % (name, ids.get(key)), '%s-code/%s' % (name, ids.get(key))):
                if ids.get(key) and os.path.isdir(release): tar.add(release)
'''
UNPACK = "import sys, tarfile; tarfile.open(fileobj=sys.stdin.buffer, mode='r|').extractall('/v', numeric_owner=True, filter='fully_trusted')"


class Failed(Exception):
    pass


def docker(*args, stdin=None, stdout=subprocess.PIPE):
    done = subprocess.run(('docker',) + args, stdin=stdin, stdout=stdout, stderr=subprocess.PIPE)
    if done.returncode: raise Failed('docker %s: %s' % (args[0], done.stderr.decode(errors='replace').strip()[-300:]))
    return done.stdout.decode(errors='replace').strip() if stdout is subprocess.PIPE else ''


def in_volume(volume, image, code, mode, **streams):
    docker('run', '--rm', '-i', '--user', '0:0', '--network', 'none', '-v', '%s:/v%s' % (volume, mode),
           '--entrypoint', '/usr/bin/python3', image, '-I', '-c', code, **streams)


def until(done, seconds, what, every=2):
    """Waits on a condition, never a fixed time: returns its first truthy value or fails at the deadline."""
    end = time.monotonic() + seconds
    while True:
        value = done()
        if value: return value
        if time.monotonic() > end: raise Failed('%s: not within %d s' % (what, seconds))
        time.sleep(every)


def held(path):
    """The release each component runs in production, from the records in an export."""
    with tarfile.open(path) as tar:
        return {os.path.basename(member.name)[:-len('-release.json')]: json.load(tar.extractfile(member)).get('currentVersionId')
                for member in tar if member.isfile() and member.name.startswith('state/') and member.name.endswith('-release.json')}


class Install:
    def __init__(self, directory, every=2):
        self.dir, self.every = os.path.abspath(directory), every
        with open(os.path.join(self.dir, '.env')) as env: self.env = dict(line.strip().split('=', 1) for line in env if '=' in line)
        self.base = 'http://%s:18891' % self.env['BELLTEAM_BIND_IP']
        self.project = os.path.basename(self.dir)

    def call(self, method, path, data=None, timeout=60):
        request = urllib.request.Request(self.base + path, None if data is None else json.dumps(data).encode(), method=method,
                                         headers={'content-type': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=timeout) as answer: status, body = answer.status, answer.read()
        except urllib.error.HTTPError as error:
            with error: status, body = error.code, error.read()
        except OSError: return 0, None
        try: return status, json.loads(body)
        except ValueError: return status, None

    def body(self):
        return docker('ps', '-q', '--filter', 'label=com.docker.compose.project=' + self.project,
                      '--filter', 'label=com.docker.compose.service=bellteam')

    def components(self):
        status, value = self.call('GET', '/api/updates')
        return {row['id']: row for row in value['components']} if status == 200 and value else None

    def available(self):
        rows = self.components()
        return None if rows is None else {name for name, row in rows.items()
                                          if row.get('available', (row.get('availability') or {}).get('available')) is True}

    def ready(self, needed, restarts, seconds=300):
        """Up, not restarting by itself, and every component in `needed` available."""
        def check():
            cid = self.body()
            if not cid or self.call('GET', '/healthz')[0] != 200: return False
            count = int(docker('inspect', '-f', '{{.RestartCount}}', cid))
            if count > restarts: raise Failed('the Body restarted by itself %d times' % (count - restarts))
            have = self.available()
            return have is not None and needed <= have
        until(check, seconds, 'Body healthy with %s available' % (', '.join(sorted(needed)) or 'its components'), self.every)

    def in_use(self, releases):
        """A Body that fell back to its builtin module would otherwise pass: each row must run the release production holds."""
        rows = self.components() or {}
        for name, version in releases.items():
            running = (rows.get(name, {}).get('current') or {}).get('digest')
            if version and name in rows and running != 'sha256:' + version:
                raise Failed('%s runs %s, production holds sha256:%s' % (name, running, version))

    def record(self, reference):
        path = os.path.join(self.dir, '.env')
        with open(path) as env: text = re.sub(r'(?m)^BELLTEAM_SERVER_IMAGE=.*$', 'BELLTEAM_SERVER_IMAGE=' + reference, env.read())
        with open(path, 'w') as env: env.write(text)

    def image(self, reference):
        """The Body goes in by image, as production's swap does: the installer recreates the container."""
        self.record(reference)
        with open(os.path.join(self.dir, 'install.log'), 'ab') as log:
            if subprocess.run(['sh', 'install.sh'], cwd=self.dir, stdout=log, stderr=log).returncode:
                raise Failed('install.sh failed for %s; see %s/install.log' % (reference, self.dir))

    def emergency(self, new, old):
        """The old Body comes back as in production: the emergency script of the new image, given the old digest."""
        path = os.path.join(self.dir, 'emergency-body.sh')
        with open(path, 'w') as script: script.write(docker('run', '--rm', '--entrypoint', 'cat', new, '/app/distribution/server/emergency-body.sh') + '\n')
        with open(os.path.join(self.dir, 'install.log'), 'ab') as log:
            if subprocess.run(['sh', path, old], cwd=self.dir, stdout=log, stderr=log, env={**os.environ, 'BELLTEAM_PROJECT': self.project}).returncode:
                raise Failed('emergency-body.sh failed for %s; see %s/install.log' % (old, self.dir))
        self.record(old)

    def operate(self, component, rollback=False, seconds=600):
        """One /api/updates swap or rollback. A refused plan, a refused start and every end but "completed" fail."""
        kind = 'rollback' if rollback else 'swap'
        request = {'scope': 'component', 'componentId': component, **({'action': 'rollback'} if rollback else {})}
        def planned():
            status, value = self.call('POST', '/api/updates/plans', request)
            # Right after a Body comes back the updater answers 503 for some seconds.
            return None if status in (0, 503) else (status, value)
        status, plan = until(planned, 120, '%s %s: updater answering' % (kind, component), self.every)
        if status != 200 or not plan or 'plan' not in plan: raise Failed('%s %s: plan refused (%s %s)' % (kind, component, status, json.dumps(plan)[:300]))
        status, started = self.call('POST', '/api/updates/operations', {'planId': plan['plan']['planId'], 'requestId': str(uuid.uuid4()),
                                                                       'confirmContainerRestart': component == 'container'}, timeout=200)
        if status != 202 or not started or 'operation' not in started: raise Failed('%s %s: start refused (%s %s)' % (kind, component, status, json.dumps(started)[:300]))
        request = started['operation']['requestId']
        def ended():
            status, value = self.call('GET', '/api/updates/operations/' + request)
            operation = (value or {}).get('operation') if status == 200 else None
            return operation if operation and operation.get('phase') in TERMINAL else None
        operation = until(ended, seconds, '%s %s to end' % (kind, component), self.every)
        if operation['phase'] != 'completed':
            raise Failed('%s %s ended %s: %s' % (kind, component, operation['phase'], json.dumps(operation.get('error') or operation.get('reason'))[:300]))

    def offered(self, modules):
        """Every module the update list offers, so a module a later candidate changes is never silently left out."""
        names = [name for name, row in (self.components() or {}).items()
                 if name in modules and (row.get('comparison') or {}).get('state') == 'update_available']
        return sorted(names, key=lambda name: ORDER.index(name) if name in ORDER else len(ORDER))

    def seat(self, harness):
        # Setup first, by its own state: a Bot can be created on an install that is not set up, and then never answers.
        # An install that ran this check before reads ready, and its setup calls would be refused.
        phase = until(lambda: (lambda status, setup: (setup or {}).get('phase') if status == 200 else None)(*self.call('GET', '/api/setup')),
                      120, 'setup state readable', self.every)
        if phase == 'select_harness' and self.call('POST', '/api/setup/harness', {'harness': harness}, timeout=240)[0] != 200:
            raise Failed('setup/harness refused %s' % harness)
        # shortcut: the harness install is awaited by retrying setup/start; upgrade when setup reports its own state.
        if phase != 'ready':
            until(lambda: self.call('POST', '/api/setup/start', {}, timeout=240)[0] == 200, 300,
                  'setup/start accepted (is the install signed in to %s?)' % harness, self.every)
        status, value = self.call('POST', '/api/bots', {'name': 'preswap' + secrets.token_hex(2), 'harness': harness}, timeout=240)
        found = re.search(r'bot-[0-9a-f]{8}', json.dumps(value)) if status == 201 else None
        if not found: raise Failed('seat not created (%s %s)' % (status, json.dumps(value)[:200]))
        return found.group(0)

    def reply(self, seat, seconds=420):
        """Sends one message and waits for the seat's own text. The 200 of the send only says "queued"."""
        left, right = 'PRESWAP', secrets.token_hex(3).upper()
        status, _ = self.call('POST', '/api/bots/%s/messages' % seat, {'message': '「%s」と「%s」をハイフンでつないだ文字列だけを返してください。' % (left, right)}, timeout=240)
        if status != 200: raise Failed('message to %s refused (%s)' % (seat, status))
        wanted = '%s-%s' % (left, right)
        def answered():
            status, value = self.call('GET', '/api/bots/%s/messages' % seat)
            # A Cursor seat can put a preamble in message and the reply in the event text, so both are read.
            return status == 200 and any(wanted in str(text or '') for item in (value or {}).get('items', [])
                                         for text in (item.get('message'), (item.get('machine_event') or {}).get('text')))
        until(answered, seconds, 'reply %s from %s' % (wanted, seat), self.every)


def run(options):
    lab, steps = Install(options.dir), []
    old, volume = lab.env['BELLTEAM_SERVER_IMAGE'], lab.env['BELLTEAM_SERVER_STATE_VOLUME']
    def step(name, action):
        start = time.monotonic()
        try: action()
        except Failed as error:
            print('FAIL %s after %d s: %s' % (name, time.monotonic() - start, error), flush=True)
            raise SystemExit(1)
        steps.append(name); print('ok %s %d s' % (name, time.monotonic() - start), flush=True)
    def restarts(): return int(docker('inspect', '-f', '{{.RestartCount}}', lab.body()))

    total = time.monotonic()
    # Taken before anything changes: what "every component is available" means for this install.
    needed = until(lab.available, 120, 'the update list of the old Body', lab.every)
    releases = held(options.state) if options.state else {}
    if options.state:
        def seed():
            with open(options.state, 'rb') as tar: in_volume(volume, old, UNPACK, '', stdin=tar)
            count = restarts(); docker('restart', lab.body()); lab.ready(needed, count); lab.in_use(releases)
        step('production module releases loaded into the old Body', seed)
    seat = []
    step('seat on the old Body', lambda: seat.append(lab.seat(options.harness)))
    step('reply on the old Body', lambda: lab.reply(seat[0]))
    # (a): nothing but the Body changes here, so the new Body meets exactly the releases production holds.
    step('(a) new Body starts with those releases', lambda: (lab.image(options.new_image), lab.ready(needed, 0), lab.in_use(releases)))
    swapped, left = [], []
    def modules():
        offered = lab.offered(set(docker('run', '--rm', '--entrypoint', 'node', options.new_image, '-e', MODULES).split(',')) - {'container', 'usage'})
        for name in offered if options.modules is None else options.modules: lab.operate(name); swapped.append(name)
        left.extend(name for name in offered if name not in swapped)
        lab.ready(needed, restarts())
    step('(c) modules swapped', modules)
    step('(b) reply after the swap', lambda: lab.reply(seat[0]))
    def back():
        lab.emergency(options.new_image, old); lab.ready(needed, 0)
        for name in swapped: lab.operate(name, rollback=True)
        lab.ready(needed, restarts()); lab.in_use(releases)
    step('(c) rolled back, Body then modules', back)
    step('reply after the rollback', lambda: lab.reply(seat[0]))
    print('PASS %d steps, %d s, modules swapped: %s; offered and not swapped: %s'
          % (len(steps), time.monotonic() - total, ', '.join(swapped) or 'none', ', '.join(left) or 'none'), flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest='command', required=True)
    export = commands.add_parser('export'); export.add_argument('volume'); export.add_argument('image')
    check = commands.add_parser('run')
    check.add_argument('--dir', required=True); check.add_argument('--new-image', required=True)
    check.add_argument('--harness', required=True); check.add_argument('--state')
    check.add_argument('--modules', type=lambda text: text.split(','), help='swap only these, in this order; default: every module the update list offers')
    options = parser.parse_args(argv)
    if options.command == 'export':
        try: in_volume(options.volume, options.image, PACK, ':ro', stdout=sys.stdout.buffer)
        except Failed as error: sys.exit(str(error))
    else:
        # A tag can move between the check and the swap; production takes the digest that was checked.
        if '@sha256:' not in options.new_image: sys.exit('--new-image must be pinned: repo@sha256:<digest>')
        run(options)


if __name__ == '__main__': main()
