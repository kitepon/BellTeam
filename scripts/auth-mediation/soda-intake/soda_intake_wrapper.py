#!/usr/bin/env python3
"""Signed-body entry of the item `run cf-soda-intake-issue` (README F22; Sakura's seat is the only caller).
It runs Nero's fixed issuer (soda_intake_issuer.py) over Cocoa's pinned policy code (deploy/*.py, commit 40dcb4d) and nothing else: no worktree, no sandbox, no HEAD check. Every byte it imports is
listed below by sha256 and checked before the first import; the Cloudflare account, Access app, baseline tokens and the one addition are constants here; every API call passes a fixed allow-list
(Cocoa's soda-fixed-issuer-policy.md plus GET listings for the full duplicate check). Item fields (run_env_*): CF_AUTH_KEY, CF_AUTH_EMAIL (the Cloudflare credential), SODA_OWNER_EMAIL (the Owner address of
baseline policy 2, kept out of the source). run_state_dir=1 gives STATE_DIR: the nonsecret ids and the record that stops a second issue live there.
"""
import hashlib
import json
import os
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
PINNED = {
    'soda_intake_issuer.py': 'af6ae86e787a107b2754c54d7f0337f967af0d6045af41bfca502cee10b29073',
    'deploy/cloudflare.py': '9f5e513d16ca9f598a8d2d0d0781203eb8484a74cf107d26aebd7bd8ad22ae29',  # kitepon-dev-business 40dcb4d apps/kitepon-books/deploy/cloudflare.py (paginated GET lists)
    'deploy/credentials.py': '547211d4473652945ebd5efdb59962143fc274fbcf1b94ffc987a506031ca3c5',
}
ACCOUNT = '3014a7be1b1364bb4a35dd65204c1d82'
APP = 'ae1f5392-da76-44cc-89b1-f302636905ea'
HOSTNAME = 'books.kitepon.dev'
AGENT_TOKEN = 'ad08ad4a-c374-426f-ab2b-16b9de294705'
DEVELOPER_TOKEN = '013c8d89-7594-4dc1-8971-8179e00c6938'
NAME = 'Kitepon Books soda intake'
UUID = r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
QUERY = r'(?:\?(?:per_page|page)=[0-9]{1,3}(?:&(?:per_page|page)=[0-9]{1,3})?)?'
BASE = '/accounts/%s/access' % ACCOUNT


def pinned_ok():
    try:
        return all(hashlib.sha256((HERE / name).read_bytes()).hexdigest() == digest for name, digest in PINNED.items())
    except OSError:
        return False


class Guarded:
    """Every Cloudflare call of the issuer goes through here; anything outside the fixed list is refused before it leaves."""
    def __init__(self, inner):
        self.inner, self.created = inner, None

    def api(self, path, method='GET', body=None):
        if method == 'GET' and body is None and (
                re.fullmatch(re.escape(BASE) + '/apps' + QUERY, path)
                or re.fullmatch(re.escape(BASE) + '/apps/' + APP + '/policies' + QUERY, path)
                or re.fullmatch(re.escape(BASE) + '/service_tokens' + QUERY, path)
                or re.fullmatch(re.escape(BASE) + '/service_tokens/' + UUID, path)):
            return self.inner.api(path, method, body)
        if method == 'POST' and path == BASE + '/service_tokens' and body == {'name': NAME, 'duration': '8760h'} and self.created is None:
            token = self.inner.api(path, method, body)
            self.created = token['id'] if isinstance(token, dict) and re.fullmatch(UUID, str(token.get('id'))) else None
            return token
        if method == 'POST' and path == BASE + '/apps/' + APP + '/policies' and self.created and body == {
                'name': NAME, 'decision': 'non_identity', 'precedence': 4,
                'include': [{'service_token': {'token_id': self.created}}], 'exclude': [], 'require': []}:
            return self.inner.api(path, method, body)
        if method == 'DELETE' and self.created and path == BASE + '/service_tokens/' + self.created and body is None:
            return self.inner.api(path, method, body)
        raise RuntimeError('call outside the fixed list')


def seed_state(folder):
    """The nonsecret baseline ids, written once from the constants (an existing file must say the same)."""
    for name, token in (('service-token.json', AGENT_TOKEN), ('developer-service-token.json', DEVELOPER_TOKEN)):
        path = folder / name
        if path.exists():
            if json.loads(path.read_text()).get('id') != token:
                return False
        else:
            path.write_text(json.dumps({'id': token}))
    return True


def main():
    sys.dont_write_bytecode = True
    if not pinned_ok():
        print(json.dumps({'status': 'code_not_pinned'}))
        return 1
    sys.path.insert(0, str(HERE))
    os.umask(0o077)
    key, email, owner = os.environ.get('CF_AUTH_KEY'), os.environ.get('CF_AUTH_EMAIL'), os.environ.get('SODA_OWNER_EMAIL')
    if not key or not email or not owner or not re.fullmatch(r'[^@\s]+@[^@\s]+', owner):
        print(json.dumps({'status': 'credential_missing'}))
        return 1
    state = os.environ.get('STATE_DIR')
    if not state or not Path(state).is_dir():
        print(json.dumps({'status': 'state_missing'}))
        return 1
    folder = Path(state)
    if not seed_state(folder):
        print(json.dumps({'status': 'state_mismatch'}))
        return 1
    import soda_intake_issuer as s
    from deploy import cloudflare as books
    settings = {'account_id': ACCOUNT, 'hostname': HOSTNAME, 'allowed_email': owner}
    return s.run(books, Guarded(s.KeyCloudflare(key, email)), settings, folder, s.Lines(sys.stdin.fileno()), sys.stdout)


if __name__ == '__main__':
    sys.exit(main())
