#!/usr/bin/env python3
"""Fixed command for the Auth Mediation item `run cf-soda-intake-issue` (Sakura's seat is the only caller).
One self-contained file: standard library + the openssl CLI. It imports no Books code and reads no worktree or sandbox.
The policy rules below are Cocoa's (kitepon-dev-business 0a60afb, deploy/cloudflare.py policies_for / policy_matches,
and docs/soda-fixed-issuer-policy.md), embedded as constants so the signed package is the whole closure.

Wire (one JSON object per line on the run stream):
  in : {"action":"issue","recipient_public_key":<PEM RSA-3072 public key>}      (key checked before any Cloudflare call)
  out: {"sealed_pair":<base64 RSA-OAEP, SHA-256, MGF1 SHA-256, empty label of compact {"client_id","client_secret"}>}
  in : {"stored":true|false}
  out: {"status":...,"token_id","client_id","evidence":{...}} (nonsecret; exit 0 only for activated / already_installed)
Statuses: activated, already_installed (nothing created), bad_request, bad_public_key, app_mismatch, baseline_mismatch,
check_failed, reconcile_policy_count, reconcile_policy_shape, reconcile_token_state, reconcile_token_without_policy,
issue_failed, pair_too_large, seal_failed, writer_timeout, not_stored, retire_failed, policy_failed, credential_missing, owner_email_missing, owner_email_mismatch.
Credential: the item's secret fields arrive as env CF_AUTH_KEY and CF_AUTH_EMAIL; env OWNER_EMAIL_FILE is the path of a file holding
the Owner address (the run item's run_file_OWNER_EMAIL_FILE); its sha256 must equal OWNER_EMAIL_SHA256, else owner_email_mismatch and
nothing is called. The code never repeats the address. Requests go only to the pinned origin and
to the approved method/path list in allowed(); redirects are refused.
"""
import base64
import hashlib
import json
import os
import re
import select
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ORIGIN = 'https://api.cloudflare.com/client/v4'
ACCOUNT = '3014a7be1b1364bb4a35dd65204c1d82'
APP_ID = 'ae1f5392-da76-44cc-89b1-f302636905ea'
APP_NAME = 'Kitepon Books'
HOSTNAME = 'books.kitepon.dev'
AGENT_TOKEN_ID = 'ad08ad4a-c374-426f-ab2b-16b9de294705'
DEVELOPER_TOKEN_ID = '013c8d89-7594-4dc1-8971-8179e00c6938'
NAME = 'Kitepon Books soda intake'
DURATION = '8760h'
OWNER_EMAIL_SHA256 = 'd02ba3a7b99b3e6d81baf5bcda408b1ac69856b2861ed3979514ed19904b4769'  # sha256 of settings.allowed_email, lowercased and trimmed (Cocoa, from production settings.json)
FIRST_LINE_WAIT = 30
STORED_WAIT = 60
KEY_BITS = 3072
OAEP_MAX = KEY_BITS // 8 - 2 * 32 - 2  # RSA-OAEP SHA-256 plaintext limit
OPENSSL = ['openssl']
PER_PAGE = 50
MAX_PAGES = 50  # Cocoa's PR #121: result_info.total_pages is the authority; more than this many pages is refused

A = '/accounts/%s/access' % ACCOUNT
UUID = r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
LIST = r'\?per_page=%d&page=\d{1,3}' % PER_PAGE
ALLOWED = [
    ('GET', re.compile(re.escape(A + '/apps') + LIST)),
    ('GET', re.compile(re.escape(A + '/apps/' + APP_ID + '/policies') + LIST)),
    ('GET', re.compile(re.escape(A + '/service_tokens') + LIST)),
    ('GET', re.compile(re.escape(A + '/service_tokens/') + UUID)),
    ('POST', re.compile(re.escape(A + '/service_tokens'))),
    ('POST', re.compile(re.escape(A + '/apps/' + APP_ID + '/policies'))),
]


def allowed(method, path, minted=None):
    if method == 'DELETE':  # only the token this run just created
        return minted is not None and path == A + '/service_tokens/' + minted
    return any(method == m and p.fullmatch(path) for m, p in ALLOWED)


def policies_expected(owner_email, soda_token_id=None):
    policies = [
        {'name': 'Kitepon Books owner', 'decision': 'allow', 'precedence': 2,
         'include': [{'email': {'email': owner_email}}], 'exclude': [], 'require': []},
        {'name': 'Kitepon Books agent', 'decision': 'non_identity', 'precedence': 1,
         'include': [{'service_token': {'token_id': AGENT_TOKEN_ID}}], 'exclude': [], 'require': []},
        {'name': 'Kitepon Books developer', 'decision': 'non_identity', 'precedence': 3,
         'include': [{'service_token': {'token_id': DEVELOPER_TOKEN_ID}}], 'exclude': [], 'require': []},
    ]
    if soda_token_id is not None:
        policies.append({'name': NAME, 'decision': 'non_identity', 'precedence': 4,
                         'include': [{'service_token': {'token_id': soda_token_id}}], 'exclude': [], 'require': []})
    return policies


def shape(policies):
    return {(p['name'], p['decision'], p['precedence'], json.dumps(p['include'], sort_keys=True)) for p in policies}


def policy_matches(actual, expected):
    return (len(actual) == len(expected) and shape(actual) == shape(expected)
            and not any(p.get('exclude') or p.get('require') for p in actual))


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


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def https_transport(key, email):
    headers = {'X-Auth-Key': key, 'X-Auth-Email': email, 'Content-Type': 'application/json'}
    opener = urllib.request.build_opener(NoRedirect)

    def send(method, path, body):
        request = urllib.request.Request(ORIGIN + path, method=method, headers=headers,
                                         data=json.dumps(body).encode() if body is not None else None)
        try:
            with opener.open(request, timeout=30) as response:
                result = json.load(response)
        except urllib.error.HTTPError as exc:
            raise RuntimeError('Cloudflare API HTTP %s' % exc.code) from None
        if not result.get('success'):
            raise RuntimeError('Cloudflare API refused')
        return result
    return send


class Cloudflare:
    """Every request passes allowed(); the transport only ever sees approved method/path pairs."""
    def __init__(self, transport):
        self.transport, self.minted = transport, None

    def api(self, path, method='GET', body=None):
        if not allowed(method, path, self.minted):
            raise RuntimeError('request not on the approved list')
        result = self.transport(method, path, body)['result']
        if method == 'POST' and path == A + '/service_tokens':
            self.minted = result['id']
        return result

    def page(self, path):
        """One approved GET list page as the whole payload (result and result_info)."""
        if not allowed('GET', path):
            raise RuntimeError('request not on the approved list')
        return self.transport('GET', path, None)


def listing(cf, path):
    """Every item of a list. result_info.total_pages of page 1 is the authority (more than MAX_PAGES raises), then every
    page is read; total_count, when given, must equal what was read. No result_info on a full page raises: it could be cut."""
    first = cf.page('%s?per_page=%d&page=1' % (path, PER_PAGE))
    items, info = list(first['result']), first.get('result_info') or {}
    pages = info.get('total_pages')
    if pages is None:
        if len(items) >= PER_PAGE:
            raise RuntimeError('list may be cut')
        pages = 1
    if not isinstance(pages, int) or pages < 1 or pages > MAX_PAGES:
        raise RuntimeError('list too long or unreadable')
    for page in range(2, pages + 1):
        items += cf.page('%s?per_page=%d&page=%d' % (path, PER_PAGE, page))['result']
    if 'total_count' in info and info['total_count'] != len(items):
        raise RuntimeError('list incomplete')
    return items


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


def soda_token_id(policy):
    """Token id of a soda policy that has exactly the include shape we create, else None."""
    include = policy.get('include')
    if (isinstance(include, list) and len(include) == 1 and isinstance(include[0], dict) and set(include[0]) == {'service_token'}
            and isinstance(include[0]['service_token'], dict) and set(include[0]['service_token']) == {'token_id'}):
        return include[0]['service_token']['token_id']
    return None


def run(cf, owner_email, stdin, stdout, stored_wait=STORED_WAIT, first_wait=FIRST_LINE_WAIT):
    evidence = {}

    def finish(status, code=1, **extra):
        stdout.write(json.dumps({'status': status, **extra, **({'evidence': evidence} if evidence else {})}) + '\n')
        stdout.flush()
        return code

    request = parse(stdin.readline(first_wait))
    if not request or request.get('action') != 'issue' or set(request) != {'action', 'recipient_public_key'}:
        return finish('bad_request')
    pem = request['recipient_public_key']
    if not isinstance(pem, str) or not valid_public_key(pem):
        return finish('bad_public_key')
    try:
        apps = listing(cf, A + '/apps')
        policies = listing(cf, A + '/apps/' + APP_ID + '/policies')
        tokens = listing(cf, A + '/service_tokens')
        evidence['lists'] = {'apps': len(apps), 'policies': len(policies), 'service_tokens': len(tokens)}
        matches = [a for a in apps if a.get('domain') == HOSTNAME]
        if len(matches) != 1 or matches[0].get('id') != APP_ID or matches[0].get('name') != APP_NAME:
            return finish('app_mismatch')
        for tid in (AGENT_TOKEN_ID, DEVELOPER_TOKEN_ID):
            cf.api(A + '/service_tokens/' + tid)
        named = [t.get('id') for t in tokens if t.get('name') == NAME]
        soda = [p for p in policies if p.get('name') == NAME]
        if len(soda) > 1:
            return finish('reconcile_policy_count')
        if soda:
            sid = soda_token_id(soda[0])
            if sid is None or not re.fullmatch(UUID, sid) or not policy_matches(policies, policies_expected(owner_email, sid)):
                return finish('reconcile_policy_shape')
            if named != [sid]:
                return finish('reconcile_token_state', token_id=sid)
            existing = cf.api(A + '/service_tokens/' + sid)
            evidence['readback'] = {'policies': len(policies), 'token': True}
            return finish('already_installed', 0, token_id=sid, client_id=existing.get('client_id'))
        if named:
            return finish('reconcile_token_without_policy', token_ids=named)
        if not policy_matches(policies, policies_expected(owner_email)):
            return finish('baseline_mismatch')
    except Exception:
        return finish('check_failed')

    try:
        token = cf.api(A + '/service_tokens', 'POST', {'name': NAME, 'duration': DURATION})
    except Exception:
        return finish('issue_failed')
    pair = json.dumps({'client_id': token['client_id'], 'client_secret': token['client_secret']}, separators=(',', ':')).encode()

    def retire(status):
        try:
            cf.api(A + '/service_tokens/' + token['id'], 'DELETE')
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
    try:
        expected = policies_expected(owner_email, token['id'])
        cf.api(A + '/apps/' + APP_ID + '/policies', 'POST', expected[-1])
        policies = listing(cf, A + '/apps/' + APP_ID + '/policies')
        tokens = listing(cf, A + '/service_tokens')
        cf.api(A + '/service_tokens/' + token['id'])
        evidence['lists'] = {'apps': evidence['lists']['apps'], 'policies': len(policies), 'service_tokens': len(tokens)}
        if not policy_matches(policies, expected) or [t.get('id') for t in tokens if t.get('name') == NAME] != [token['id']]:
            raise RuntimeError('readback differs')
    except Exception:
        return finish('policy_failed', token_id=token['id'], client_id=token['client_id'])
    evidence['readback'] = {'policies': len(policies), 'token': True}
    return finish('activated', 0, token_id=token['id'], client_id=token['client_id'])


def owner_email(environ):
    """The Owner address from the file named by env OWNER_EMAIL_FILE, or None when unset, unreadable or empty."""
    try:
        with open(environ['OWNER_EMAIL_FILE']) as f:
            return f.read().strip() or None
    except (KeyError, OSError):
        return None


def main():
    key, email = os.environ.get('CF_AUTH_KEY'), os.environ.get('CF_AUTH_EMAIL')
    if not key or not email:
        print(json.dumps({'status': 'credential_missing'}))
        return 1
    owner = owner_email(os.environ)
    if owner is None:
        print(json.dumps({'status': 'owner_email_missing'}))
        return 1
    if hashlib.sha256(owner.lower().encode()).hexdigest() != OWNER_EMAIL_SHA256:
        print(json.dumps({'status': 'owner_email_mismatch'}))
        return 1
    return run(Cloudflare(https_transport(key, email)), owner, Lines(sys.stdin.fileno()), sys.stdout)


if __name__ == '__main__':
    sys.exit(main())
