#!/usr/bin/env python3
"""Fixed command for the Auth Mediation item `run cf-soda-intake-issue` (Sakura's seat is the only caller).

Wire contract (stdin/stdout of the run stream, one JSON object per line):
  in : {"action":"issue","recipient_public_key":<PEM RSA-3072 public key>}   (key checked before any Cloudflare call)
  out: {"sealed_pair":<base64 RSA-OAEP ciphertext>}   (SHA-256, MGF1 SHA-256, empty label; plaintext = compact UTF-8 JSON
       {"client_id":...,"client_secret":...}; the only line that carries the secret, and only sealed)
  in : {"stored":true|false}                           (Sakura's writer result)
  out: {"status":"activated","token_id":...,"client_id":...}   exit 0, after policy readback
       or {"status":<reason>[,"token_id","client_id"]}          exit 1 (nonsecret only)
Rules: one name, one year (8760h); refuse before issuing if the Books app or policy baseline differs (Cocoa's
policy_matches) or a token with the same name exists; retire only the token just created if the writer refuses or
times out; once storage is confirmed the token is never deleted here (reconcile by token_id).
Credential: the item's secret fields arrive as env CF_AUTH_KEY and CF_AUTH_EMAIL (names to match in the item).
"""
import base64
import json
import os
import select
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

BOOKS = Path('/srv/bellteam/bots/bot-3def09fa/work/kitepon-dev-business/apps/kitepon-books')
PIN = '0a60afb'  # Cocoa's merged policy/issuance flow; any other commit is refused
FOLDER = Path('/srv/bellteam/bots/bot-3def09fa/work/soda-issue-sandbox')  # shortcut: nonsecret sandbox copy; point at the real config dir when it is reachable
NAME = 'Kitepon Books soda intake'
FIRST_LINE_WAIT = 30
STORED_WAIT = 60
KEY_BITS = 3072
OAEP_MAX = KEY_BITS // 8 - 2 * 32 - 2  # RSA-OAEP SHA-256 plaintext limit
OPENSSL = ['openssl']  # shortcut: no python crypto library on the host, so the openssl CLI seals the pair; the secret goes through stdin only


class Lines:
    """Line reader on a file descriptor with its own buffer (select on a buffered text file would miss queued lines)."""
    def __init__(self, fd):
        self.fd, self.buf = fd, b''

    def readline(self, timeout):
        end = time.monotonic() + timeout
        while b'\n' not in self.buf:
            left = end - time.monotonic()
            if left <= 0 or not select.select([self.fd], [], [], left)[0]:
                return None
            chunk = os.read(self.fd, 65536)
            if not chunk:
                return None
            self.buf += chunk
            if len(self.buf) > 65536:
                return None
        line, _, self.buf = self.buf.partition(b'\n')
        return line.decode('utf-8', 'replace')


class KeyCloudflare:
    """Cloudflare API with the key and email the item hands to this process only."""
    def __init__(self, key, email):
        self.headers = {'X-Auth-Key': key, 'X-Auth-Email': email, 'Content-Type': 'application/json'}

    def api(self, path, method='GET', body=None):
        request = urllib.request.Request('https://api.cloudflare.com/client/v4' + path, method=method,
            data=json.dumps(body).encode() if body is not None else None, headers=self.headers)
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                result = json.load(response)
        except urllib.error.HTTPError as exc:
            raise RuntimeError('Cloudflare API HTTP %s' % exc.code) from None
        if not result.get('success'):
            raise RuntimeError('Cloudflare API refused')
        return result['result']


PER_PAGE = 50
MAX_PAGES = 100


def listing(cf, path):
    """Every item of a Cloudflare list: pages until a short page; more than MAX_PAGES raises (the caller refuses)."""
    items = []
    for page in range(1, MAX_PAGES + 1):
        got = cf.api('%s?per_page=%d&page=%d' % (path, PER_PAGE, page))
        items += got
        if len(got) < PER_PAGE:
            return items
    raise RuntimeError('list too long')


def parse(line):
    try:
        value = json.loads(line) if line is not None else None
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def valid_public_key(pem):
    """True only for a PEM RSA public key of exactly KEY_BITS."""
    try:
        r = subprocess.run(OPENSSL + ['pkey', '-pubin', '-noout', '-text'], input=pem.encode(), capture_output=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return False
    text = r.stdout.decode('utf-8', 'replace')
    return r.returncode == 0 and '(%d bit)' % KEY_BITS in text and 'Modulus' in text


def seal(pem, data):
    """RSA-OAEP (SHA-256, MGF1 SHA-256, empty label) of data under pem; returns base64 text. Raises on any failure."""
    fd, path = tempfile.mkstemp(prefix='k-', dir='/dev/shm' if os.path.isdir('/dev/shm') else None)
    try:
        with os.fdopen(fd, 'w') as f:
            f.write(pem)
        r = subprocess.run(OPENSSL + ['pkeyutl', '-encrypt', '-pubin', '-inkey', path, '-pkeyopt', 'rsa_padding_mode:oaep',
                           '-pkeyopt', 'rsa_oaep_md:sha256', '-pkeyopt', 'rsa_mgf1_md:sha256'], input=data, capture_output=True, timeout=10)
    finally:
        os.unlink(path)
    if r.returncode or len(r.stdout) != KEY_BITS // 8:
        raise RuntimeError('seal failed')
    return base64.b64encode(r.stdout).decode()


def run(books, cf, settings, folder, stdin, stdout, stored_wait=STORED_WAIT, first_wait=FIRST_LINE_WAIT):
    def finish(status, code=1, **extra):
        stdout.write(json.dumps({'status': status, **extra}) + '\n')
        stdout.flush()
        return code

    request = parse(stdin.readline(first_wait))
    if not request or request.get('action') != 'issue' or set(request) != {'action', 'recipient_public_key'}:
        return finish('bad_request')
    pem = request['recipient_public_key']
    if not isinstance(pem, str) or not valid_public_key(pem):
        return finish('bad_public_key')
    base = '/accounts/%s/access' % settings['account_id']
    try:
        matches = [a for a in listing(cf, base + '/apps') if a.get('domain') == settings['hostname']]
        if len(matches) != 1 or matches[0].get('name') != 'Kitepon Books':
            return finish('app_mismatch')
        if (folder / 'intake-service-token.json').exists():
            return finish('already_recorded')
        original = json.loads((folder / 'service-token.json').read_text())
        cf.api(base + '/service_tokens/' + original['id'])
        developer = books.saved_token(folder, 'developer-service-token.json')
        scoped = books.scoped_tokens(folder)
        for item in [developer] + list(scoped.values()):
            if item is not None:
                cf.api(base + '/service_tokens/' + item['id'])
        if any(t.get('name') == NAME for t in listing(cf, base + '/service_tokens')):
            return finish('duplicate_token')
        app_id = matches[0]['id']
        baseline = books.policies_for(settings, original, developer, None, scoped)
        if not books.policy_matches(cf.api(base + '/apps/' + app_id + '/policies'), baseline):
            return finish('baseline_mismatch')
    except Exception:
        return finish('check_failed')

    try:
        token = cf.api(base + '/service_tokens', 'POST', {'name': NAME, 'duration': '8760h'})
    except Exception:
        return finish('issue_failed')
    pair = json.dumps({'client_id': token['client_id'], 'client_secret': token['client_secret']}, separators=(',', ':')).encode()

    def retire(status):
        try:
            cf.api(base + '/service_tokens/' + token['id'], 'DELETE')
        except Exception:
            return finish('retire_failed', token_id=token['id'], client_id=token['client_id'])
        return finish(status)

    if len(pair) > OAEP_MAX:
        return retire('pair_too_large')
    try:
        sealed = seal(pem, pair)
    except Exception:
        return retire('seal_failed')
    stdout.write(json.dumps({'sealed_pair': sealed}) + '\n')
    stdout.flush()
    reply = parse(stdin.readline(stored_wait))
    if reply is None:
        return retire('writer_timeout')
    if reply != {'stored': True}:
        return retire('not_stored')
    # storage confirmed: from here the token is never deleted by this command
    meta = {'id': token['id'], 'client_id': token['client_id']}
    try:
        books.write_private(folder / 'intake-service-token.json', meta)
        expected = books.policies_for(settings, original, developer, meta, scoped)
        cf.api(base + '/apps/' + app_id + '/policies', 'POST', next(p for p in expected if p['name'] == NAME))
        if not books.policy_matches(cf.api(base + '/apps/' + app_id + '/policies'), expected):
            raise RuntimeError('readback differs')
    except Exception:
        return finish('policy_failed', token_id=meta['id'], client_id=meta['client_id'])
    return finish('activated', 0, token_id=meta['id'], client_id=meta['client_id'])


def main():
    sys.path.insert(0, str(BOOKS))
    head = subprocess.run(['git', '-C', str(BOOKS), 'rev-parse', 'HEAD'], capture_output=True, text=True).stdout.strip()
    if not head.startswith(PIN):
        print(json.dumps({'status': 'code_not_pinned'}))
        return 1
    from deploy import cloudflare as books
    os.umask(0o077)
    settings = json.loads((FOLDER / 'settings.json').read_text())
    key, email = os.environ.get('CF_AUTH_KEY'), os.environ.get('CF_AUTH_EMAIL')
    if not key or not email:
        print(json.dumps({'status': 'credential_missing'}))
        return 1
    return run(books, KeyCloudflare(key, email), settings, FOLDER, Lines(sys.stdin.fileno()), sys.stdout)


if __name__ == '__main__':
    sys.exit(main())
